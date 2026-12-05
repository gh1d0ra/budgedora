# Budgedora MCP server

An [MCP](https://modelcontextprotocol.io) server that lets Claude read your Budgedora spending and add expenses. Ask Claude Code
*"are we on track this month?"*, *"what did we spend at Costco this year?"* or *"add $42 of groceries from Trader Joe's"*, and it
calls Budgedora's API for you.

Two ways to reach it: **locally over stdio** (Claude Code starts `node mcp/server.ts`), or **remotely over HTTP** at Budgedora's
own `/mcp`, signed in with an access token, with nothing to run on your computer.

It is also a small, complete example to learn MCP from: about 700 lines, with a client for an existing API, seven tools, a
resource, a prompt, structured output, error handling, two transports and an end-to-end test.

## Run it

All commands run in the repo root (`npm install` once, as for Budgedora itself):

```powershell
npm start                      # Budgedora at http://localhost:3000, with /mcp
npm run mcp:smoke              # starts the stdio server, lists its tools and calls each one
npm run mcp:smoke -- --http    # the same checks against http://localhost:3000/mcp, with an access token
```

With no account settings, the server creates a **throw-away demo account** with about 3 years of made-up spending (Budgedora
deletes it after a day), so you can try everything without touching real data.

| Variable | Default | |
|---|---|---|
| `BUDGEDORA_URL` | `http://localhost:3000` | Where Budgedora runs. The live site works too, but each run uses up one of its demo accounts (10 per network per day). |
| `BUDGEDORA_TOKEN` | unset | An access token (`bdg_…`) from Budgedora → Settings → Access tokens. The safest way to use a real account. |
| `BUDGEDORA_EMAIL`, `BUDGEDORA_PASSWORD` | unset | Sign in to a real account with its password instead. |

The smoke test with `--http` makes its own demo account and token unless `BUDGEDORA_TOKEN` is set.

### Use it from Claude Code

The repo root has a [`.mcp.json`](../.mcp.json), so Claude Code started in this folder offers the `budgedora` server and asks you
to approve it the first time. Check with `/mcp` inside Claude Code. To add it yourself instead:

```powershell
claude mcp add budgedora -- node mcp/server.ts
```

### Use it remotely

Budgedora serves the same server at `/mcp` (Streamable HTTP). In Budgedora, open **Settings → Access tokens**, create a token,
and copy the command it shows, which looks like this:

```powershell
claude mcp add --transport http budgedora https://<your Budgedora>/mcp --header "Authorization: Bearer bdg_…"
```

A token can only read your data and add, change or delete expenses and budgets; it can't touch your account, password or
other tokens. Revoke it in Settings (changing your password revokes them all). Claude on the web and on phones can't connect
yet: they need OAuth sign-in, which `/mcp` doesn't offer (see [ADR 0009](../docs/decisions/0009-remote-mcp-with-access-tokens.md)).

### Poke at it by hand

The [MCP Inspector](https://github.com/modelcontextprotocol/inspector) is a web page for calling a server's tools yourself:

```powershell
npm run mcp:inspect
```

## How it works

```
local:   Claude Code ──MCP over stdio──▶ mcp/server.ts ─┐
                                                         ├─ budgedora-mcp.ts ─ budgedora-client.ts ──▶ Budgedora API ──▶ SQLite / D1
remote:  Claude Code ──MCP over HTTP───▶ /mcp ──────────┘   (7 tools,           (token, password      (same checks for
                     + access token     src/mcp-http.ts      1 resource,          or demo)              every caller)
                                                             1 prompt)
```

- **One server, two transports.** `createBudgedoraServer(client)` in `budgedora-mcp.ts` registers everything. `server.ts`
  connects it to stdio; `src/mcp-http.ts` connects it to HTTP. The tools don't know which one they're behind.
- **stdio.** Claude Code starts `node mcp/server.ts` as a child process and talks JSON-RPC over its stdin and stdout. That is
  why the server must never `console.log`: stdout belongs to the protocol. Logs go to stderr (`console.error`).
- **Streamable HTTP, stateless.** Each POST to `/mcp` gets a new server and transport (`sessionIdGenerator: undefined`, JSON
  responses), which are thrown away afterwards. Nothing is kept between requests, which suits Workers, where any isolate
  may answer the next request. GET and DELETE answer 405: there is no stream to resume and no session to end.
- **Tools** are registered with `server.registerTool(name, { description, inputSchema, annotations }, handler)`. The SDK turns the
  Zod `inputSchema` into the JSON Schema Claude sees, and validates every call against it before your handler runs.
- **Descriptions are prompts.** Claude picks tools only from their names and descriptions, so they say *when* to use the tool
  (`list_buckets`: "call this first when you need bucket names").
- **Errors the model can act on.** A failed call returns `isError: true` with a sentence Claude can recover from, not a stack trace.
  `add_expense` with an unknown bucket answers with the list of real bucket names, so Claude can retry or ask you.
- **Annotations** (`readOnlyHint`, `destructiveHint`, …) are hints to the client, for example so it can skip asking permission for
  read-only tools. They are not security: the API still checks everything.
- **Structured output.** `month_pace` also returns `structuredContent`, checked against its `outputSchema`, for clients that want
  data and not prose.
- **Types from the API contract.** `budgedora-client.ts` imports its types from `src/api-types.ts`, which is generated from
  `public/openapi.json`, and `npm run check` type-checks `mcp/` too. A change to the API that breaks the server fails the check.

| Tool | Reads or writes | Use |
|---|---|---|
| `list_buckets` | reads | Buckets with this month's spending and budget |
| `search_expenses` | reads | Individual expenses (with ids) filtered by dates, bucket, note text and amount |
| `spending_summary` | reads | Totals between two dates, by bucket or by month |
| `month_pace` | reads | Spent so far against budget, with a projection to month end |
| `add_expense` | writes | Record an expense or refund |
| `set_budget` | writes (idempotent) | Set or clear one month's budget for a bucket |
| `delete_expense` | deletes (destructive) | Delete one expense by id, after the user confirms |

| Resource | Use |
|---|---|
| `budgedora://month/{YYYY-MM}` | Every expense in that month as CSV (id, date, bucket, amount, note). In Claude Code, type `@` and pick `budgedora:budgedora://month/2026-11` to attach it. |

| Prompt | Use |
|---|---|
| `monthly_review` (`month`, optional) | Budget versus actual, the three biggest changes from the month before, one cut to make. Run `/budgedora:monthly_review` in Claude Code. |

## Exercises, in order

Each one teaches one more part of MCP. Run `npm run mcp:smoke` (and `npm run mcp:smoke -- --http`) after each, and add a check
for what you built.

1. ✅ **Make `month_pace` smarter.** It used to project a once-a-month bill (HOA, Internet) as if it repeated daily, so on day 4
   Utilities read "$1,646, over pace". Now `monthlyBills()` finds bills (same bucket and note exactly once in each of the last
   3 months); they count once, and bills not paid yet are added at last month's amount (`billsDue`). *Teaches:* tool output is
   only as useful as the logic behind it, and Claude repeats whatever you tell it. *Still to improve:* a bucket with nothing
   spent yet projects $0 (Groceries on day 4), and twice-a-year bills like property tax are still extrapolated.
2. ✅ **Add `set_budget`.** Wraps `PUT /api/budgets` to set (or, with `null`, clear) one month's expected amount for a bucket,
   and answers with the old and new amount. It is marked `idempotentHint: true`, because setting the same budget twice changes
   nothing, so a client may safely retry it; `add_expense` is not, because a retry adds a second expense. A negative amount
   never reaches your handler: the SDK checks the Zod schema first and answers with an input validation error.
3. ✅ **Add `delete_expense`.** Wraps `DELETE /api/expenses/{id}` and is marked `destructiveHint: true` (no undo). Three
   lessons came with it:
   - **The model needs a way to name things.** `search_expenses` now starts each line with the expense id (`#123`), or Claude
     would have nothing to pass to `delete_expense`.
   - **Hints are advisory; the description does the persuading.** The annotation tells the client this can't be undone, but
     what makes Claude show you the expense and wait for a yes is the sentence in the tool's description saying so.
   - **Read the API's rules, not just its types.** Budgedora's CSRF guard refuses non-GET requests not sent as JSON, even a
     DELETE with no body, so the client now sends `Content-Type: application/json` on every non-GET request.
4. ✅ **Expose a resource.** `budgedora://month/{month}` is registered with `server.registerResource` and a `ResourceTemplate`,
   and returns that month's expenses as CSV. *Teaches:* resources are data the user or app attaches; tools are actions the model
   chooses. The template has three parts:
   - **`list`** names the concrete resources worth showing: the 12 most recent months with expenses.
   - **`complete`** suggests values while you type: `2026` → `2026-12`, `2026-11`, …
   - **The read callback** gets the URI's variables, already parsed. A bad month throws, and the client gets a protocol error;
     there is no `isError` for resources, because no model is waiting to recover from it.

   CSV has its own trap: a note like `Smoke, "quoted"` must become one quoted field (`"Smoke, ""quoted"""`), or the columns shift.
5. ✅ **Add a prompt.** `server.registerPrompt('monthly_review', …)` returns a ready-made request: review a month (default: last
   month) against budget, call out the three biggest changes from the month before, and suggest one cut. In Claude Code it is
   the slash command `/budgedora:monthly_review`. *Teaches:* the third kind of MCP feature. Tools are chosen by the model,
   resources by the user or app; prompts are templates the user runs, and the model then does the work with the tools.
   - **A prompt can carry data.** Its second message embeds the month's CSV, built by the same `monthCsv()` as the resource, so
     the model has the individual expenses without an extra tool call.
   - **Arguments are strings, and can complete.** `month` is wrapped in `completable()`, so typing `2025-0` suggests
     `2025-01` to `2025-09`. The Zod regex still rejects `march` before the callback runs.
6. ✅ **Go remote.** Budgedora serves MCP itself at `/mcp`, on the Worker and on `npm start`. *Teaches:* a remote server is
   mostly an authentication problem.
   - **Who is calling?** A browser session cookie is HttpOnly and can't be handed to a program, so Budgedora now has **personal
     access tokens**: created in Settings, shown once, stored as a SHA-256 hash, and limited to the API routes the tools need
     (`TOKEN_ROUTES` in `src/api.ts`). A token can't change the password, delete the account, export, or make more tokens.
   - **Reject early, in HTTP.** `/mcp` checks the token before any MCP work and answers a missing or bad one with `401` and
     `WWW-Authenticate: Bearer`, which is how clients know to ask for credentials.
   - **Reuse the API, don't bypass it.** Over HTTP the tools use the same `BudgedoraClient`, with a `fetch` that calls
     `handleApi` in the same process. Every tool call passes the same token check, scoping and validation as any API request.
   - **Refactor for two transports.** The tools moved into `createBudgedoraServer(client)`, and the client learned token
     sign-in and a pluggable `fetch`.

   *Still to do:* OAuth, so Claude on the web and on phones can connect (Cloudflare's `workers-oauth-provider` is the usual
   route on Workers).

## Files

- [`budgedora-mcp.ts`](budgedora-mcp.ts): the tools, resource and prompt (`createBudgedoraServer`)
- [`server.ts`](server.ts): serves them over stdio
- [`../src/mcp-http.ts`](../src/mcp-http.ts): serves them over HTTP at `/mcp`, signed in with an access token
- [`budgedora-client.ts`](budgedora-client.ts): signs in (token, password or demo) and calls the Budgedora API
- [`smoke-test.ts`](smoke-test.ts): an MCP client that runs every tool end to end, over stdio or `--http`
