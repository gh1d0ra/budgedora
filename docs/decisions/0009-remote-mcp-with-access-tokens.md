# 0009 — A remote MCP server at /mcp, signed in with personal access tokens

**Status:** accepted

## Context
Budgedora has an MCP server (`mcp/`) so Claude can read spending and add expenses. Over stdio it needs a local Node
process and a password or a demo account in environment variables. Serving MCP from Budgedora itself removes the local
process, but then remote clients need a way to sign in that isn't the browser's HttpOnly session cookie.

Claude on the web and on phones only connects to remote servers that sign in with OAuth (or not at all). Claude Code,
and most other clients, can also send a fixed `Authorization` header.

## Decision
- **Personal access tokens.** A signed-in user creates named tokens in Settings (`POST /api/tokens`). A token is
  `bdg_` + 256 random bits, shown once; only its SHA-256 is stored (like reset links). It is revoked by hand, by a
  password change or reset, and with the account.
- **Least privilege.** A token works only on `TOKEN_ROUTES` in `src/api.ts`: read data, and add, change or delete
  expenses and month budgets. Everything about the account (password, deletion, tokens, admin, export, import, buckets)
  answers 403 to a token. A token is never an admin.
- **One endpoint, stateless.** `/mcp` (`src/mcp-http.ts`) serves Streamable HTTP with the SDK's web-standard transport
  and JSON responses. Each POST builds a new `McpServer`, answers, and is discarded, so it works the same on any
  Worker isolate and on Node.
- **The same tools, through the same API.** The tools in `mcp/budgedora-mcp.ts` serve both stdio and HTTP. Over HTTP
  their `BudgedoraClient` calls `handleApi` in-process with the caller's token, so every tool call passes the same
  authentication, scoping and validation as any API request.

## Consequences
- Claude Code (and any client that can send a header) uses Budgedora with one command and no local process.
- Claude on the web and on phones can't use it yet: that needs OAuth (for example Cloudflare's
  `workers-oauth-provider`), a possible next step on top of this.
- Tokens don't expire on their own. "Last used" (to the hour) in Settings helps spot ones to revoke.
- The MCP SDK and Zod are now runtime dependencies, and the Worker bundle grew to about 270 KB gzipped.
- Each tool call reads `/api/data` (all of the account's data). Fine at family scale; a big account would want
  narrower API reads.
