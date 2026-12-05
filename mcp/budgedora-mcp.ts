// The Budgedora MCP server's tools, resource and prompt, independent of how it is reached:
//   - mcp/server.ts serves it over stdio, for Claude Code running on your computer;
//   - src/mcp-http.ts serves it over Streamable HTTP at /mcp, from the Worker and from `npm start`.
// Both call createBudgedoraServer() with a BudgedoraClient that knows how to reach the API and sign in.

import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { completable } from '@modelcontextprotocol/sdk/server/completable.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { BudgedoraClient, Bucket, Data, Expense } from './budgedora-client.ts';

// ---------------------------------------------------------------- helpers

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-\d{2}$/;
const pad = (n: number) => String(n).padStart(2, '0');
const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => ymd(new Date());
const daysInMonth = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(y, m, 0).getDate();
};
const round2 = (n: number) => Math.round(n * 100) / 100;
/** The month `k` months before `month` (YYYY-MM). */
const monthsBefore = (month: string, k: number) => {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(y, m - 1 - k, 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
};

function money(data: Data) {
  const f = new Intl.NumberFormat('en-US', { style: 'currency', currency: data.user.currency });
  return (n: number) => f.format(n);
}

/** The month's expected amount for a bucket: that month's plan if set, else the bucket's default. */
function budgetFor(data: Data, bucket: Bucket, month: string): number | null {
  const plan = data.budgets.find((b) => b.bucketId === bucket.id && b.month === month);
  return plan ? plan.amount : bucket.monthlyBudget;
}

/**
 * Monthly bills: expenses with the same bucket and note exactly once in each of the 3 months before `month`
 * (Internet, Netflix, HOA). Groceries at Costco repeat too, but several times a month, so they are not bills.
 * Returns bill key (bucketId + note) -> the amount it had last month.
 */
function monthlyBills(data: Data, month: string): Map<string, number> {
  const months = [1, 2, 3].map((k) => monthsBefore(month, k));
  const seen = new Map<string, number[]>(); // key -> count per month, for months[0..2]
  const lastAmount = new Map<string, number>();
  for (const e of data.expenses) {
    const i = months.indexOf(e.date.slice(0, 7));
    const key = billKey(e);
    if (i < 0 || !key) continue;
    const counts = seen.get(key) ?? [0, 0, 0];
    counts[i]++;
    seen.set(key, counts);
    if (i === 0) lastAmount.set(key, e.amount);
  }
  const bills = new Map<string, number>();
  for (const [key, counts] of seen) if (counts.every((c) => c === 1)) bills.set(key, lastAmount.get(key)!);
  return bills;
}

const billKey = (e: Expense) => (e.note.trim() ? `${e.bucketId}:${e.note.trim().toLowerCase()}` : '');

function findBucket(data: Data, name: string): Bucket | undefined {
  const n = name.trim().toLowerCase();
  const live = data.buckets.filter((b) => !b.archived);
  return live.find((b) => b.name.toLowerCase() === n) ?? live.find((b) => b.name.toLowerCase().includes(n));
}

function bucketNames(data: Data): string {
  return data.buckets.filter((b) => !b.archived).map((b) => b.name).join(', ');
}

function describeExpense(e: Expense, fmt: (n: number) => string, bucketName: Map<number, string>): string {
  return `${e.date}  ${fmt(e.amount).padStart(11)}  ${bucketName.get(e.bucketId) ?? 'Unknown'}${e.note ? `  (${e.note})` : ''}`;
}

const text = (s: string): CallToolResult => ({ content: [{ type: 'text', text: s }] });
const fail = (s: string): CallToolResult => ({ content: [{ type: 'text', text: s }], isError: true });

/** Runs a tool body and turns any thrown error into an MCP tool error the model can read and react to. */
async function guard(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (e) {
    return fail((e as Error).message);
  }
}

/** A new MCP server whose tools act through `client`. */
export function createBudgedoraServer(client: BudgedoraClient): McpServer {
  const server = new McpServer({ name: 'budgedora', version: '0.2.0' });

  // ---------------------------------------------------------------- tools

  server.registerTool(
    'list_buckets',
    {
      title: 'List buckets',
      description:
        'List the spending buckets (categories) with what has been spent in each this month and its monthly budget. ' +
        'Call this first when you need bucket names, for example before add_expense.',
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () =>
      guard(async () => {
        const data = await client.data();
        const fmt = money(data);
        const month = today().slice(0, 7);
        const lines = data.buckets
          .filter((b) => !b.archived)
          .map((b) => {
            const spent = data.expenses.filter((e) => e.bucketId === b.id && e.date.startsWith(month)).reduce((s, e) => s + e.amount, 0);
            const budget = budgetFor(data, b, month);
            return `${b.icon} ${b.name}: ${fmt(spent)} spent this month${budget != null ? ` of ${fmt(budget)} budget` : ', no budget'}`;
          });
        return text(`Buckets for ${data.user.name} (${data.user.currency}), month ${month}:\n${lines.join('\n')}`);
      }),
  );

  server.registerTool(
    'search_expenses',
    {
      title: 'Search expenses',
      description:
        'Find individual expenses, newest first. All filters are optional and combine with AND. ' +
        'Dates are YYYY-MM-DD. Refunds have negative amounts. Each line starts with the expense id (#123), which delete_expense needs.',
      inputSchema: {
        from: z.string().regex(DATE).optional().describe('First day to include, YYYY-MM-DD'),
        to: z.string().regex(DATE).optional().describe('Last day to include, YYYY-MM-DD'),
        bucket: z.string().optional().describe('Bucket name, or part of it'),
        text: z.string().optional().describe('Words to look for in the note'),
        minAmount: z.number().optional(),
        maxAmount: z.number().optional(),
        limit: z.number().int().min(1).max(200).default(25).describe('Most expenses to return'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      guard(async () => {
        const data = await client.data();
        const fmt = money(data);
        let bucketId: number | undefined;
        if (args.bucket) {
          const b = findBucket(data, args.bucket);
          if (!b) return fail(`No bucket matches "${args.bucket}". Buckets: ${bucketNames(data)}`);
          bucketId = b.id;
        }
        const words = args.text?.toLowerCase();
        const hits = data.expenses
          .filter((e) =>
            (!args.from || e.date >= args.from) &&
            (!args.to || e.date <= args.to) &&
            (bucketId === undefined || e.bucketId === bucketId) &&
            (!words || e.note.toLowerCase().includes(words)) &&
            (args.minAmount === undefined || e.amount >= args.minAmount) &&
            (args.maxAmount === undefined || e.amount <= args.maxAmount))
          .sort((a, b) => (a.date === b.date ? b.id - a.id : a.date < b.date ? 1 : -1));
        if (!hits.length) return text('No expenses match.');
        const name = new Map(data.buckets.map((b) => [b.id, b.name]));
        const shown = hits.slice(0, args.limit);
        const total = hits.reduce((s, e) => s + e.amount, 0);
        const rows = shown.map((e: Expense) => `#${e.id}  ${describeExpense(e, fmt, name)}`);
        return text(
          `${hits.length} expense${hits.length === 1 ? '' : 's'} match, totalling ${fmt(total)}` +
            `${hits.length > shown.length ? `; showing the newest ${shown.length}` : ''}:\n${rows.join('\n')}`,
        );
      }),
  );

  server.registerTool(
    'spending_summary',
    {
      title: 'Spending summary',
      description:
        'Total spending between two dates, grouped by bucket or by month. Defaults to this month so far, grouped by bucket. ' +
        'Use it for questions like "what did we spend on groceries last year" or "which month was most expensive".',
      inputSchema: {
        from: z.string().regex(DATE).optional().describe('First day, YYYY-MM-DD (default: first of this month)'),
        to: z.string().regex(DATE).optional().describe('Last day, YYYY-MM-DD (default: today)'),
        groupBy: z.enum(['bucket', 'month']).default('bucket'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      guard(async () => {
        const data = await client.data();
        const fmt = money(data);
        const from = args.from ?? `${today().slice(0, 7)}-01`;
        const to = args.to ?? today();
        if (from > to) return fail(`"from" (${from}) is after "to" (${to}).`);
        const inRange = data.expenses.filter((e) => e.date >= from && e.date <= to);
        const name = new Map(data.buckets.map((b) => [b.id, b.name]));
        const groups = new Map<string, number>();
        for (const e of inRange) {
          const key = args.groupBy === 'bucket' ? (name.get(e.bucketId) ?? 'Unknown') : e.date.slice(0, 7);
          groups.set(key, (groups.get(key) ?? 0) + e.amount);
        }
        const total = inRange.reduce((s, e) => s + e.amount, 0);
        const rows = [...groups]
          .sort((a, b) => (args.groupBy === 'bucket' ? b[1] - a[1] : a[0] < b[0] ? -1 : 1))
          .map(([k, v]) => `${k}: ${fmt(v)}${total ? ` (${Math.round((v / total) * 100)}%)` : ''}`);
        return text(`Spending ${from} to ${to}: ${fmt(total)} across ${inRange.length} expenses.\n${rows.join('\n') || 'Nothing spent.'}`);
      }),
  );

  // This tool also returns structured data (structuredContent, checked against outputSchema), which
  // clients can use directly instead of parsing the text.
  const paceRow = z.object({
    bucket: z.string(),
    spent: z.number(),
    budget: z.number().nullable(),
    projected: z
      .number()
      .describe('Expected spending at month end: monthly bills at their usual amount, everything else at the current daily rate'),
    billsDue: z.number().describe('Monthly bills not yet paid this month, at last month’s amounts (included in projected)'),
    status: z.enum(['no budget', 'on track', 'over pace', 'over budget']),
  });

  server.registerTool(
    'month_pace',
    {
      title: 'Month-to-date pace',
      description:
        'For a month (default: this month), compare what each bucket has spent so far with its budget and project the end-of-month ' +
        'total. Monthly bills (the same note once a month for the last 3 months, like Internet or HOA) count once at their usual ' +
        'amount, even if not paid yet; other spending is projected at the current daily rate. ' +
        'Use it for "are we on track this month?" questions.',
      inputSchema: {
        month: z.string().regex(MONTH).optional().describe('YYYY-MM (default: this month)'),
      },
      outputSchema: {
        month: z.string(),
        daysElapsed: z.number(),
        daysInMonth: z.number(),
        total: paceRow,
        buckets: z.array(paceRow),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      guard(async () => {
        const data = await client.data();
        const fmt = money(data);
        const now = today();
        const month = args.month ?? now.slice(0, 7);
        const dim = daysInMonth(month);
        const elapsed = month < now.slice(0, 7) ? dim : month > now.slice(0, 7) ? 0 : Number(now.slice(8, 10));
        if (!elapsed) return fail(`${month} hasn't started yet.`);
        const row = (bucket: string, spent: number, projected: number, billsDue: number, budget: number | null) => {
          const status: z.infer<typeof paceRow>['status'] =
            budget == null ? 'no budget' : spent > budget ? 'over budget' : projected > budget ? 'over pace' : 'on track';
          return { bucket, spent: round2(spent), budget, projected: round2(projected), billsDue: round2(billsDue), status };
        };
        const bills = monthlyBills(data, month);
        const buckets = data.buckets
          .filter((b) => !b.archived)
          .map((b) => {
            const expenses = data.expenses.filter((e) => e.bucketId === b.id && e.date.startsWith(month));
            const spent = expenses.reduce((s, e) => s + e.amount, 0);
            // Bills already paid count as they are; the rest of the spending is extrapolated at the daily rate.
            const billsPaid = expenses.filter((e) => bills.has(billKey(e))).reduce((s, e) => s + e.amount, 0);
            // Bills not seen yet this month are still to come, at last month's amount (none once the month is over).
            const paidKeys = new Set(expenses.map(billKey));
            const billsDue =
              elapsed < dim
                ? [...bills].filter(([k]) => k.startsWith(`${b.id}:`) && !paidKeys.has(k)).reduce((s, [, amount]) => s + amount, 0)
                : 0;
            const projected = ((spent - billsPaid) / elapsed) * dim + billsPaid + billsDue;
            return row(b.name, spent, projected, billsDue, budgetFor(data, b, month));
          })
          .filter((r) => r.spent !== 0 || r.budget != null || r.billsDue !== 0);
        // Compare like with like: the total's budget covers only budgeted buckets, so its spending does too.
        const sum = (rows: typeof buckets, f: (r: (typeof buckets)[number]) => number) => rows.reduce((s, r) => s + f(r), 0);
        const budgeted = buckets.filter((r) => r.budget != null);
        const total = budgeted.length
          ? row('Budgeted buckets', sum(budgeted, (r) => r.spent), sum(budgeted, (r) => r.projected), sum(budgeted, (r) => r.billsDue),
              round2(sum(budgeted, (r) => r.budget ?? 0)))
          : row('All buckets', sum(buckets, (r) => r.spent), sum(buckets, (r) => r.projected), sum(buckets, (r) => r.billsDue), null);
        const structured = { month, daysElapsed: elapsed, daysInMonth: dim, total, buckets };
        const line = (r: typeof total) =>
          `${r.bucket}: ${fmt(r.spent)} spent${r.budget != null ? ` of ${fmt(r.budget)}` : ''}, heading for ${fmt(r.projected)}` +
          `${r.billsDue ? ` (incl. ${fmt(r.billsDue)} of bills still due)` : ''} — ${r.status}`;
        return {
          content: [{ type: 'text', text: `${month}, day ${elapsed} of ${dim}.\n${line(total)}\n\n${buckets.map(line).join('\n')}` }],
          structuredContent: structured,
        };
      }),
  );

  server.registerTool(
    'add_expense',
    {
      title: 'Add expense',
      description:
        'Record one expense in a bucket. Use a negative amount for a refund. If you are not sure of the bucket name, call list_buckets first. ' +
        'This writes to the user’s data: confirm the amount and bucket with the user when they are unclear.',
      inputSchema: {
        amount: z.number().refine((n) => n !== 0, 'Amount cannot be zero').describe('Amount in the account currency; negative for a refund'),
        bucket: z.string().min(1).describe('Bucket name (case-insensitive; part of a name works if it is unambiguous)'),
        date: z.string().regex(DATE).optional().describe('YYYY-MM-DD (default: today)'),
        note: z.string().max(200).optional().describe('Short description, e.g. the shop'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (args) =>
      guard(async () => {
        const data = await client.data();
        const bucket = findBucket(data, args.bucket);
        if (!bucket) return fail(`No bucket matches "${args.bucket}". Buckets: ${bucketNames(data)}`);
        const e = await client.addExpense({ amount: args.amount, bucketId: bucket.id, date: args.date ?? today(), note: args.note ?? '' });
        return text(`Added ${money(data)(e.amount)} to ${bucket.icon} ${bucket.name} on ${e.date}${e.note ? ` (${e.note})` : ''}. Expense id ${e.id}.`);
      }),
  );

  // Setting the same budget twice leaves the same result, so this tool is idempotent: a client may retry it
  // safely after a timeout. Compare add_expense, where a retry would record the expense twice.
  server.registerTool(
    'set_budget',
    {
      title: 'Set budget',
      description:
        'Set how much is expected to be spent in a bucket in one month (default: this month), or clear it with amount null so the ' +
        'bucket falls back to its default monthly budget. Affects only that month. Tell the user the old and new amount afterwards.',
      inputSchema: {
        bucket: z.string().min(1).describe('Bucket name (case-insensitive; part of a name works if it is unambiguous)'),
        amount: z.number().min(0).nullable().describe('Expected amount for the month in the account currency, or null to clear'),
        month: z.string().regex(MONTH).optional().describe('YYYY-MM (default: this month)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (args) =>
      guard(async () => {
        const data = await client.data();
        const fmt = money(data);
        const bucket = findBucket(data, args.bucket);
        if (!bucket) return fail(`No bucket matches "${args.bucket}". Buckets: ${bucketNames(data)}`);
        const month = args.month ?? today().slice(0, 7);
        const describe = (n: number | null) => (n == null ? 'no budget' : fmt(n));
        const before = budgetFor(data, bucket, month);
        const plan = await client.setMonthPlan({ month, items: [{ bucketId: bucket.id, amount: args.amount }] });
        const after = plan.find((b) => b.bucketId === bucket.id)?.amount ?? bucket.monthlyBudget;
        const why = args.amount == null ? ` (cleared; back to the bucket's default${bucket.monthlyBudget == null ? ', which is none' : ''})` : '';
        return text(`${bucket.icon} ${bucket.name}, ${month}: ${describe(before)} → ${describe(after)}${why}.`);
      }),
  );

  // destructiveHint tells the client this can't be undone, so it should ask the user before running it.
  // The hint is advisory: the client decides what to do with it, and the API still checks ownership.
  server.registerTool(
    'delete_expense',
    {
      title: 'Delete expense',
      description:
        'Permanently delete one expense by its id (from search_expenses). There is no undo. Before calling, show the user the ' +
        'expense (date, amount, bucket, note) and get their clear go-ahead; never delete several expenses from one vague request.',
      inputSchema: {
        id: z.number().int().positive().describe('Expense id, as shown by search_expenses (#123 → 123)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    (args) =>
      guard(async () => {
        const data = await client.data();
        const expense = data.expenses.find((e) => e.id === args.id);
        if (!expense) return fail(`There is no expense #${args.id} (already deleted, or a wrong id). Use search_expenses to find it.`);
        await client.deleteExpense(expense.id);
        const name = new Map(data.buckets.map((b) => [b.id, b.name]));
        return text(`Deleted expense #${expense.id}: ${describeExpense(expense, money(data), name)}.`);
      }),
  );

  // ---------------------------------------------------------------- resources
  //
  // Tools are actions the *model* chooses to take. Resources are data the *user or app* chooses to attach: in Claude Code,
  // type @ and pick budgedora:budgedora://month/2026-11 to put that month's expenses into the conversation.
  // A ResourceTemplate is a family of resources with a parameter in the URI; `list` names the useful ones and
  // `complete` suggests values while the user types.

  /** Months that have expenses, newest first. */
  const monthsWithExpenses = (data: Data) => [...new Set(data.expenses.map((e) => e.date.slice(0, 7)))].sort().reverse();

  /** One CSV field: quoted when it contains a comma, quote or line break, with quotes doubled (RFC 4180). */
  const csvField = (v: string | number) => {
    const s = String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };

  server.registerResource(
    'month-expenses',
    new ResourceTemplate('budgedora://month/{month}', {
      list: async () => {
        const data = await client.data();
        return {
          resources: monthsWithExpenses(data)
            .slice(0, 12)
            .map((m) => ({ uri: `budgedora://month/${m}`, name: `Expenses ${m}`, mimeType: 'text/csv' })),
        };
      },
      complete: {
        month: async (value) => monthsWithExpenses(await client.data()).filter((m) => m.startsWith(value)),
      },
    }),
    {
      title: 'Expenses for a month',
      description: 'Every expense in one month (YYYY-MM) as CSV: id, date, bucket, amount, note. Oldest first.',
      mimeType: 'text/csv',
    },
    async (uri, { month }) => {
      const m = String(Array.isArray(month) ? month[0] : month);
      if (!MONTH.test(m)) throw new Error(`"${m}" is not a month; use YYYY-MM, e.g. budgedora://month/${today().slice(0, 7)}`);
      return { contents: [{ uri: uri.href, mimeType: 'text/csv', text: monthCsv(await client.data(), m) }] };
    },
  );

  /** Every expense in a month as CSV, oldest first. Shared by the resource and the monthly_review prompt. */
  function monthCsv(data: Data, month: string): string {
    const name = new Map(data.buckets.map((b) => [b.id, b.name]));
    const rows = data.expenses
      .filter((e) => e.date.startsWith(month))
      .sort((a, b) => (a.date === b.date ? a.id - b.id : a.date < b.date ? -1 : 1))
      .map((e) => [e.id, e.date, name.get(e.bucketId) ?? 'Unknown', e.amount.toFixed(2), e.note].map(csvField).join(','));
    return ['id,date,bucket,amount,note', ...rows].join('\n') + '\n';
  }

  // ---------------------------------------------------------------- prompts
  //
  // A prompt is a ready-made request the *user* picks: Claude Code shows it as the slash command
  // /budgedora:monthly_review (MCP prompts are named /<server>:<prompt>). The server only builds the messages;
  // the model then does the work, calling tools as usual. Prompt arguments are always strings.

  server.registerPrompt(
    'monthly_review',
    {
      title: 'Monthly spending review',
      description: 'Review one month (default: last month): budget versus actual, the three biggest changes from the month before, and one cut to make.',
      argsSchema: {
        month: completable(z.string().regex(MONTH).optional().describe('YYYY-MM (default: last month)'), async (value) =>
          monthsWithExpenses(await client.data()).filter((m) => m.startsWith(value ?? '')),
        ),
      },
    },
    async ({ month }) => {
      const m = month ?? monthsBefore(today().slice(0, 7), 1);
      const before = monthsBefore(m, 1);
      const data = await client.data();
      return {
        description: `Spending review for ${m}`,
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text:
                `Review our spending for ${m}. The month's expenses are attached as CSV.\n\n` +
                `1. Call month_pace with month "${m}" and say, bucket by bucket, how we did against budget.\n` +
                `2. Call spending_summary from ${before}-01 to ${before}-${daysInMonth(before)} and compare with ${m}: ` +
                `call out the three biggest changes and, using the CSV, the expenses that explain them.\n` +
                `3. Suggest one specific cut for next month, with how much it would save.\n\n` +
                `Keep it short: a table for step 1, three bullets for step 2, one paragraph for step 3. Don't change any data.`,
            },
          },
          {
            // An embedded resource: the same CSV as budgedora://month/{month}, sent along with the request.
            role: 'user',
            content: { type: 'resource', resource: { uri: `budgedora://month/${m}`, mimeType: 'text/csv', text: monthCsv(data, m) } },
          },
        ],
      };
    },
  );

  return server;
}
