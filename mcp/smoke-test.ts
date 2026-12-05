// End-to-end check of the MCP server, written as an MCP *client*. Two ways to reach the server:
//   node mcp/smoke-test.ts          starts server.ts the way Claude Code does (a child process speaking MCP over stdio)
//   node mcp/smoke-test.ts --http   talks to Budgedora's own /mcp endpoint over Streamable HTTP, with an access token
// Either way it lists the tools and calls each one, then reads the resource and the prompt.
//
// Run with Budgedora running. BUDGEDORA_URL (default http://localhost:3000) says where; the other variables are passed
// through to the stdio server. With --http and no BUDGEDORA_TOKEN, it starts a demo account and creates a token in it.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { fileURLToPath } from 'node:url';

const baseUrl = (process.env.BUDGEDORA_URL || 'http://localhost:3000').replace(/\/+$/, '');
const http = process.argv.includes('--http');
let failed = 0;

/** A demo account with an access token in it, made through the API like the Settings page does. */
async function demoToken(): Promise<string> {
  const demo = await fetch(`${baseUrl}/api/demo`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const cookie = demo.headers.getSetCookie().find((c) => c.startsWith('sid='))?.split(';')[0];
  if (!cookie) throw new Error(`Could not start a demo account: HTTP ${demo.status} ${await demo.text()}`);
  const res = await fetch(`${baseUrl}/api/tokens`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ name: 'MCP smoke test' }),
  });
  if (!res.ok) throw new Error(`Could not create a token: HTTP ${res.status} ${await res.text()}`);
  return ((await res.json()) as { token: string }).token;
}

let transport: Transport;
if (http) {
  const token = process.env.BUDGEDORA_TOKEN || (await demoToken());
  // Over HTTP the token is the only way in: check the door before walking through it.
  const post = (headers: Record<string, string>) =>
    fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
  const noToken = await post({});
  check(noToken.status === 401 && /Bearer/.test(noToken.headers.get('www-authenticate') ?? ''), `/mcp without a token: ${noToken.status}, asks for a Bearer token`);
  check((await post({ Authorization: `Bearer bdg_${'0'.repeat(64)}` })).status === 401, '/mcp with a wrong token: 401');
  check((await fetch(`${baseUrl}/mcp`, { headers: { Authorization: `Bearer ${token}` } })).status === 405, '/mcp GET: 405 (stateless server)');
  transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
} else {
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('./server.ts', import.meta.url))],
    env: { ...process.env } as Record<string, string>,
    stderr: 'inherit',
  });
}
const client = new Client({ name: 'budgedora-smoke-test', version: '0.1.0' });
await client.connect(transport);

const { tools } = await client.listTools();
console.log(`${http ? `HTTP ${baseUrl}/mcp` : 'stdio'}. Tools: ${tools.map((t) => t.name).join(', ')}\n`);
async function call(name: string, args: Record<string, unknown> = {}, expectError = false) {
  const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const body = res.content.map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');
  const ok = Boolean(res.isError) === expectError;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(args)}\n${body.split('\n').slice(0, 8).join('\n')}\n`);
  return res;
}

await call('list_buckets');
await call('spending_summary', { groupBy: 'month', from: '2026-01-01' });
const pace = await call('month_pace');
if (!pace.structuredContent) { failed++; console.log('FAIL month_pace returned no structuredContent\n'); }

// Exercise 1: monthly bills are not extrapolated at the daily rate.
type PaceRow = { bucket: string; spent: number; projected: number; billsDue: number };
type Pace = { month: string; daysElapsed: number; daysInMonth: number; buckets: PaceRow[] };
function check(ok: boolean, what: string) {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}\n`);
}
const now = pace.structuredContent as Pace;
// In the demo data, HOA is paid on the 1st of every month: on day 4 it is $250 for the month, not $250 × 31/4.
const hoa = now.buckets.find((r) => r.bucket.startsWith('House insurance'));
if (hoa && now.daysElapsed < now.daysInMonth) {
  const naive = (hoa.spent / now.daysElapsed) * now.daysInMonth;
  check(hoa.projected < naive - 1, `month_pace counts the HOA bill once: projects ${hoa.projected}, not ${naive.toFixed(2)}`);
}
check(now.buckets.every((r) => r.projected >= r.spent - 0.01 || r.spent < 0), 'month_pace never projects less than already spent');
// A finished month has nothing left to project or pay.
const [y, m] = now.month.split('-').map(Number);
const lastMonth = `${m === 1 ? y - 1 : y}-${String(m === 1 ? 12 : m - 1).padStart(2, '0')}`;
const past = (await call('month_pace', { month: lastMonth })).structuredContent as Pace;
check(past.buckets.every((r) => r.billsDue === 0 && Math.abs(r.projected - r.spent) < 0.01), `month_pace for ${lastMonth} projects what was spent`);

// Exercise 2: set_budget, called twice with the same values (idempotent), then cleared.
const groceries = () => (pace.structuredContent as Pace).buckets.find((r) => r.bucket === 'Groceries');
const groceriesBudget = async () => {
  const res = await call('month_pace');
  return ((res.structuredContent as Pace).buckets.find((r) => r.bucket === 'Groceries') as { budget: number | null } | undefined)?.budget;
};
const defaultBudget = (groceries() as { budget: number | null } | undefined)?.budget ?? null;
await call('set_budget', { bucket: 'groceries', amount: 1234 });
await call('set_budget', { bucket: 'groceries', amount: 1234 });
check((await groceriesBudget()) === 1234, 'set_budget twice leaves Groceries at 1234 this month');
await call('set_budget', { bucket: 'groceries', amount: null });
check(((await groceriesBudget()) ?? null) === defaultBudget, `set_budget null puts Groceries back to its default (${defaultBudget})`);
await call('set_budget', { bucket: 'groceries', amount: -5 }, true);

await call('search_expenses', { bucket: 'groc', limit: 3 });
await call('add_expense', { amount: 12.5, bucket: 'groceries', note: 'MCP smoke test' });
const found = await call('search_expenses', { text: 'MCP smoke test' });

// Exercise 3: delete_expense removes the expense just added, and a second delete is an error the model can read.
const del = tools.find((t) => t.name === 'delete_expense');
check(del?.annotations?.destructiveHint === true, 'delete_expense is marked destructive');
const idText = found.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
const id = Number(/#(\d+)/.exec(idText)?.[1]);
check(Number.isInteger(id), `search_expenses shows the expense id (#${id})`);
await call('delete_expense', { id });
const after = await call('search_expenses', { text: 'MCP smoke test' });
check(after.content.some((c) => c.type === 'text' && c.text === 'No expenses match.'), 'the deleted expense is gone');
await call('delete_expense', { id }, true);
await call('add_expense', { amount: 5, bucket: 'no such bucket' }, true);

// Exercise 4: the budgedora://month/{month} resource template.
const { resourceTemplates } = await client.listResourceTemplates();
check(resourceTemplates.some((t) => t.uriTemplate === 'budgedora://month/{month}'), 'the month resource template is listed');
const { resources } = await client.listResources();
check(resources.length > 0 && resources[0].uri === `budgedora://month/${now.month}`, `resources list recent months, newest first (${resources.length})`);
const readCsv = async (month: string) => {
  const { contents } = await client.readResource({ uri: `budgedora://month/${month}` });
  return 'text' in contents[0] ? contents[0].text : '';
};
const csv = (await readCsv(lastMonth)).trimEnd().split('\n');
const lastMonthCount = Number(/^(\d+) expense/.exec(
  ((await client.callTool({ name: 'search_expenses', arguments: { from: `${lastMonth}-01`, to: `${lastMonth}-31`, limit: 1 } })) as CallToolResult)
    .content.map((c) => (c.type === 'text' ? c.text : '')).join(''),
)?.[1]);
check(csv[0] === 'id,date,bucket,amount,note' && csv.length - 1 === lastMonthCount,
  `budgedora://month/${lastMonth} has a header and all ${lastMonthCount} expenses (${csv.length - 1} rows)`);
// A note with a comma and quotes must survive as one CSV field.
await call('add_expense', { amount: 1, bucket: 'groceries', note: 'Smoke, "quoted"' });
const line = (await readCsv(now.month)).split('\n').find((l) => l.endsWith('"Smoke, ""quoted"""'));
check(Boolean(line), `notes are CSV-escaped: ${line}`);
if (line) await call('delete_expense', { id: Number(line.split(',')[0]) });
const { completion } = await client.complete({
  ref: { type: 'ref/resource', uri: 'budgedora://month/{month}' },
  argument: { name: 'month', value: now.month.slice(0, 4) },
});
check(completion.values.length > 0 && completion.values.every((v) => v.startsWith(now.month.slice(0, 4))),
  `completion suggests months for "${now.month.slice(0, 4)}" (${completion.values.length})`);
const bad = await client.readResource({ uri: 'budgedora://month/march' }).then(() => null, (e: Error) => e.message);
check(Boolean(bad), `a bad month is an error: ${bad}`);

// Exercise 5: the monthly_review prompt.
const { prompts } = await client.listPrompts();
const review = prompts.find((p) => p.name === 'monthly_review');
check(review?.arguments?.some((a) => a.name === 'month' && !a.required) === true, 'monthly_review is listed with an optional month');
const got = await client.getPrompt({ name: 'monthly_review' });
const attached = got.messages[1]?.content;
check(got.description === `Spending review for ${lastMonth}` && got.messages[0]?.content.type === 'text',
  `monthly_review defaults to last month (${got.description})`);
check(attached?.type === 'resource' && 'text' in attached.resource && attached.resource.text === (await readCsv(lastMonth)),
  'monthly_review embeds the same CSV as the resource');
const march = await client.getPrompt({ name: 'monthly_review', arguments: { month: '2026-03' } });
const marchText = march.messages[0]?.content.type === 'text' ? march.messages[0].content.text : '';
check(marchText.includes('from 2026-02-01 to 2026-02-28'), 'monthly_review compares with the month before (Feb 2026 has 28 days)');
const promptCompletion = await client.complete({ ref: { type: 'ref/prompt', name: 'monthly_review' }, argument: { name: 'month', value: '2025-0' } });
check(promptCompletion.completion.values.length === 9, `the prompt's month argument completes (2025-0 → ${promptCompletion.completion.values.length} months)`);
const badPrompt = await client.getPrompt({ name: 'monthly_review', arguments: { month: 'march' } }).then(() => null, (e: Error) => e.message);
check(Boolean(badPrompt), `a bad month is an error: ${badPrompt}`);

await client.close();
console.log(failed ? `${failed} check(s) failed` : 'All checks passed');
process.exit(failed ? 1 : 0);
