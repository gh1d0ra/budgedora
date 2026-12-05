# 🐉 Budgedora

[![CI](https://github.com/gh1d0ra/budgedora/actions/workflows/ci.yml/badge.svg)](https://github.com/gh1d0ra/budgedora/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/server-TypeScript-3178c6)
![Cloudflare Workers](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers%20%2B%20D1-f38020)

A super simple, multi-account expense tracker. Type an amount, tap a bucket, done.

**▶ Try it:** [budgedora.igorrash.workers.dev](https://budgedora.igorrash.workers.dev). Press **Try the demo** for your own private copy
with 3 years of made-up spending (deleted after a day). API docs: [`openapi.json`](https://budgedora.igorrash.workers.dev/openapi.json).

| Add | Import a statement | Ask a question | Reports |
|---|---|---|---|
| ![Add an expense](docs/screenshots/add.png) | ![Statement import review](docs/screenshots/import.png) | ![Plain-English question](docs/screenshots/ask.png) | ![Reports](docs/screenshots/reports.png) |

<p align="center"><img src="docs/screenshots/sign-in.png" alt="Sign-in page with the Try the demo button" width="640"></p>

**Tech stack:** TypeScript · Cloudflare Workers · D1 (SQLite) · KV · Node.js 22+ (`node:sqlite`) · vanilla JS front end ·
OpenAPI 3.1 · `node:test` · Playwright · k6 · GitHub Actions · Terraform · MCP (Model Context Protocol)

## How it's built

- **Serverless:** a TypeScript API on **Cloudflare Workers**, with **D1** (SQLite) for data, **KV** for backups and a **cron trigger** for daily snapshots.
- **One API, two runtimes:** the API is a pure `(Request, Db) → Response` function. It runs on Workers in production and on Node's
  built-in `node:sqlite` locally and in tests, through a four-method DB adapter.
- **Private statement import:** bank PDFs, CSVs and Amazon order history are parsed **in the browser** (self-hosted pdf.js).
  Only the rows you approve reach the server.
- **Public demo:** every visitor gets a private, throw-away account filled with made-up data in two SQL statements (`json_each`), rate-limited and cleaned up daily.
- **API contract:** an OpenAPI 3.1 spec; TypeScript types are generated from it, and contract tests validate every response (Ajv).
- **Gradual releases:** CI applies D1 migrations, smoke-tests the new version at its own URL, sends it 10% of traffic, then promotes it or rolls back automatically. Each PR gets a preview on a separate database.
- **Observability:** per-request metrics in Workers Analytics Engine (latency, status, D1 queries and rows read, version), structured logs, `/api/health`, and targets checked by `scripts/metrics.ts`.
- **Infrastructure as code:** Terraform for D1 and KV (existing resources imported); Wrangler for the code.
- **Security:** PBKDF2 passwords, lockout and per-IP throttling, HttpOnly sessions, a JSON-only CSRF guard, and a strict CSP with no `eval`.
- **Tested and shipped by CI:**
  - 70+ unit, API, contract and demo tests (`node:test`) and Playwright browser tests on desktop and phone sizes, plus a k6 load test;
  - GitHub Actions runs the type check, tests, spec check and a Worker build on every push, then releases `main` gradually.
- **No front-end framework:** vanilla JS with no build step. Server-side TypeScript runs directly on Node 22.18+ by stripping the types.

## Architecture

```
Browser (vanilla JS SPA; bank statements parsed in the browser)
   │  JSON over HTTPS, HttpOnly session cookie
   ▼
Cloudflare Worker  src/worker.ts   security headers, metrics, daily cron
   ├── /api/*  → handleApi(Request, Db)   src/api.ts  ──► D1 (SQLite)
   ├── /mcp    → MCP server               src/mcp-http.ts (access tokens)
   └── else    → static assets            public/
Cron 04:17 UTC → gzip snapshot of D1 ──► KV (backups)
```

- **`src/api.ts`** is the whole JSON API: a pure `(Request, Db) → Response` function. It runs unchanged on the Worker
  (D1 adapter) and on the local Node server and in tests (`src/sqlite-db.ts`, `node:sqlite`).
- **`src/worker.ts`** is the production entry point: routing, security headers, Analytics Engine metrics and the backup cron.
- **`public/`** is the single-page app: `statements.js` parses bank files locally, `smart.js` answers plain-English questions.
- **`mcp/`** and **`src/mcp-http.ts`** expose expenses and budgets to AI assistants over the Model Context Protocol.

### Database design

SQLite (Cloudflare D1 in production). Money is stored as integer cents, and every query on user data is scoped by `user_id`.

| Table | Key columns | Relations |
|---|---|---|
| `users` | `id`, `email` (unique, case-insensitive), `pass_hash` (PBKDF2), `failed_logins`, `locked_until`, `deleted_at` (soft delete), `is_demo` | — |
| `sessions` | `token`, `user_id`, `expires_at` | → `users` |
| `buckets` | `id`, `user_id`, `name`, `icon`, `color`, `monthly_budget`, `sort`, `archived` | → `users` |
| `expenses` | `id`, `user_id`, `bucket_id`, `amount` (cents; negative = refund), `date`, `note` | → `users`, `buckets` |
| `budgets` | PK (`user_id`, `bucket_id`, `month`), `amount` | → `users`, `buckets` (per-month override) |
| `api_tokens` | `id`, `user_id`, `name`, `token_hash` (SHA-256), `last_used_at` | → `users` |
| `reset_tokens` | `token_hash`, `user_id`, `expires_at`, `used_at` | → `users` |
| `login_attempts` | `ip`, `at` | standalone (per-IP throttling) |

Schema: [`src/schema.sql`](src/schema.sql); changes ship as numbered files in [`src/migrations/`](src/migrations/).
An ER diagram is in the [architecture overview](docs/architecture.md#data-model).

Read more: [architecture overview](docs/architecture.md) (diagrams, data model, request flow),
[design decisions](docs/decisions/), [releases](docs/release.md), [observability](docs/observability.md) and the [threat model](docs/threat-model.md).

Inspired by the best parts of YNAB / Goodbudget (envelope-style **buckets** with optional monthly budgets),
Monarch / Copilot (clean reports, month-to-date pace) — minus the bank syncing and complexity.

## Features

**Fast entry**
- Big amount field with math (`45.20+12` → $57.20)
- One-tap bucket grid showing this month's spend and budget bar per bucket
- Today / Yesterday chips or any date
- ✨ Auto-picks the bucket from your note (learns from your history: “Costco” → Groceries)
- ✨ Typing an amount you've used before (e.g. 15.49) offers “Netflix · Entertainment” in one tap
- Undo after every save

**Reports** (any period: this/last month, 3/12 months, this/last year, any year or month, all time)
- KPIs with a fair “vs same point last period” comparison
- ✨ Insights: month-end projection, biggest movers, over-budget alerts, unusual expenses, recurring charges
- Donut by bucket, monthly stacked bars, cumulative month-vs-last-month line
- Year-over-year chart, **years × months** heatmap (click to drill in), **buckets × months** grid
- Biggest expenses, spending by weekday

**Ask in plain English** — e.g.
`groceries last year` · `restaurants vs groceries 2025` · `car/gas 2025 vs 2024` · `top expenses in march` ·
`average monthly utilities` · `how many times restaurants last 3 months` · `netflix` · `costco since 2024` · `over 200 this year` · `q2 2025`

**Accounts** — each login has its own buckets and data (PBKDF2-hashed passwords, HttpOnly session cookies).
Default buckets: Groceries, Restaurants, Household, Car/Gas, House insurance/tax + HOA, Utilities,
Education, Giving, Health/Beauty, Clothes, Entertainment, Vacation. Rename, recolor, reorder, budget or archive any of them.

**Budget** — set an *expected* amount per bucket for every month (default) and override any single month
(e.g. Vacation in July). See expected vs actual with **Remaining** and **Over budget** per bucket and in total,
copy last month's plan, and a year table (Expected · Actual · Over budget · Remaining · Net) like a yearly budget sheet.

**Refunds** — negative amounts (or the ↩ Refund toggle) subtract from a bucket.

**Data** — import **bank / card statements**: American Express (CSV or Excel), Chase and Wells Fargo (CSV, card or checking),
or their PDF statements (read in the browser with a self-hosted pdf.js), or any bank's CSV / QFX / OFX — several files at once. Card payments, transfers and income are skipped, re-imported
transactions are detected, and buckets are guessed from your history, merchant names and the bank's category; you review
every row before saving. Also import your **Excel budget** (one sheet per month, one column per category; read in the browser and
reviewed before saving), CSV export/import (`date,bucket,amount,note`).

## Security

- Passwords: PBKDF2-SHA256 (100k iterations), constant-time compare, same timing for unknown emails.
- Account lockout: 5 wrong passwords in a row → locked 15 min, doubling on each further miss (max 24 h); reset on success.
  Plus 30 attempts / 15 min per IP across all accounts.
- Sessions: random 256-bit tokens in HttpOnly, SameSite=Lax, Secure cookies; 60 days; password change/reset signs out other devices.
- Access tokens for programs such as Claude (Settings → Access tokens): stored only as a hash, limited to reading data and
  changing expenses and budgets, revoked by a password change. They sign in to the MCP server at `/mcp` ([mcp/README.md](mcp/README.md)).
- CSRF: state-changing requests must be JSON. XSS: all user text is escaped; strict Content-Security-Policy (no inline scripts, no eval),
  plus X-Frame-Options, nosniff, HSTS, no-referrer, Permissions-Policy.
- Password reset: the family admin creates a one-time link (24 h, only its hash is stored). Admins are listed in the
  `ADMIN_EMAILS` Cloudflare secret (`npx wrangler secret put ADMIN_EMAILS`), so no email address is kept in the repo.
- Account deletion: 3-step confirmation; soft delete — the account is hidden and signed out, all data kept; the admin can restore it.
- The admin panel shows account names, status and counts — never anyone's expenses.

## Backups

1. **Cloudflare D1 Time Travel** — point-in-time restore of the whole database (built in).
2. **Daily snapshots in KV** (cron 04:17 UTC): `daily/…` kept 35 days, `monthly/…` forever; admin "Back up now" → `manual/…` kept 180 days.
3. **Weekly export to this PC** — `scripts/install-backup-task.ps1` registers a Windows task (Sundays 8 PM) running
   `scripts/backup-local.ps1` → `Documents\Budgedora Backups\budgedora-YYYY-MM-DD.sql` (newest 52 kept).

Restore from a snapshot (upserts; `--user` restores just one account):

```bash
wrangler kv key list --binding BACKUPS --remote
wrangler kv key get --binding BACKUPS "daily/2026-11-24.json.gz" --remote > snap.json.gz
node scripts/snapshot-to-sql.ts snap.json.gz restore.sql [--user someone@example.com]
wrangler d1 execute budgedora --remote --file=restore.sql
```

## Run it

Requires **Node.js 22.18+** for local runs: Node runs the TypeScript files directly and has SQLite built in, so no `npm install` or build step is needed to run it.

```bash
npm start            # http://localhost:3000
npm run seed         # optional: demo account demo@budgedora.test / demo1234 with 3 years of data
```

The server side (`server.ts`, `src/*.ts`, `scripts/*.ts`) is **TypeScript**; the browser code in `public/` is plain JavaScript.

## Tests

```bash
npm install            # once: dev tools only (TypeScript, Playwright)
npm run check          # type-check the Node side and the Worker side
npm test               # unit + API tests (node:test, in-memory SQLite) — a few seconds
npx playwright install chromium   # once
npm run test:e2e       # browser tests: desktop + phone, against a throw-away local server
```

| Suite | What it covers |
|---|---|
| `test/statements.test.ts` | AMEX / Chase / Wells Fargo CSV, OFX and PDF parsing, year rollover, totals check, skip rules, bucket guesses, duplicates, Amazon matching |
| `test/smart.test.ts` | plain-English questions, periods, the amount calculator, suggestions, recurring charges |
| `test/contract.test.ts` | every response validated against `public/openapi.json`; every documented operation exercised |
| `test/demo.test.ts` | demo accounts: data, isolation, restrictions, per-IP limit, clean-up, excluded from backups and the admin list |
| `test/api.test.ts` | sign-up and sessions, lockout and IP throttling, CSRF guard, isolation between accounts, CRUD, import and export, admin reset and restore, snapshots |
| `e2e/app.spec.ts` | sign up → add an expense → import an AMEX statement → ask a question; try the demo; in Chromium (desktop and Pixel 7) |
| `load/api.k6.js` | k6: 25 people signing in, loading their data and adding expenses at once (local server only) |

All fixtures are made up; no real statements are stored in the repo.

**CI/CD:** [`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on every push and pull request:
- the type check and unit tests on Node 22 and 24;
- a Worker bundle check;
- the Playwright tests.

On `main` it then releases gradually (`scripts/release.ts`: migrate, smoke-test, 10% canary, promote or roll back), and
pull requests get a preview link. Both need the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repository secrets and
are skipped with a notice until they're added. See [docs/release.md](docs/release.md).

Environment variables: `PORT` (default 3000), `DATA_DIR` (default `./data`, where `budgedora.db` lives).

## Deployment

- **CI/CD:** GitHub Actions ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)). The `deploy` job runs only on pushes to
  `main`, and only after the type check, unit/contract tests, Worker build and Playwright tests have passed.
- **Release:** `scripts/release.ts` applies D1 migrations, uploads the new version, smoke-tests it, sends it 10% of traffic,
  then promotes it to 100% or rolls back.
- **GitHub repository secrets:** `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.
- **Cloudflare Worker secret:** `ADMIN_EMAILS` (`npx wrangler secret put ADMIN_EMAILS`).
- **Manual deploy:** `npm run deploy` (all at once) or `node scripts/release.ts` (gradual, same as CI).

## Production: Cloudflare Workers + D1

Live at **https://budgedora.igorrash.workers.dev** (free tier is plenty for a family).

```bash
npm i -g wrangler && wrangler login      # once
wrangler d1 create budgedora             # once — put the id in wrangler.toml
npm run cf:db:init                       # once — creates the tables (safe to re-run)
wrangler kv namespace create budgedora-backups   # once — put the id in wrangler.toml
wrangler secret put ADMIN_EMAILS            # once — family admin email(s), comma-separated
npm run deploy                           # every update
```

Add a demo account with ~3 years of made-up expenses to the live site (re-running resets it):

```bash
node scripts/demo-sql.ts someone@example.com theirpassword "Name" demo.sql
wrangler d1 execute budgedora --remote --file=demo.sql
```

Database changes: `npx wrangler d1 migrations apply budgedora --remote` (the release script does this). See [docs/release.md](docs/release.md).

## Structure

```
src/api.ts           the JSON API (shared by Workers and Node)
src/api-types.ts     types generated from public/openapi.json (npm run api:types)
src/demo.ts          made-up data for the public demo and the seed scripts
public/openapi.json  the API contract (OpenAPI 3.1)
src/worker.ts        Cloudflare Worker entry (D1 + static assets + /mcp)
src/mcp-http.ts      the MCP server over HTTP at /mcp (access tokens)
mcp/                 the MCP server: tools, stdio entry, smoke test and a learning guide
src/sqlite-db.ts     node:sqlite version of the DB adapter (local server + tests)
src/schema.sql       database schema (fresh installs)
src/migrations/      schema changes for existing databases
server.ts            local Node server (node:sqlite)
wrangler.toml        Cloudflare config
tsconfig*.json       type checking (Node side, Worker side)
test/                unit + API tests and made-up fixtures
e2e/                 Playwright browser tests (playwright.config.ts)
scripts/             release, metrics, D1 baseline, seeding and backup tools
infra/               Terraform for D1 and KV
load/                k6 load test
docs/                architecture, decisions, release, observability, threat model, screenshots
.github/             CI/CD workflow and Dependabot
public/index.html    the single-page app
public/app.js        UI (entry, history, reports, settings)
public/smart.js      periods, natural-language questions, insights, suggestions
public/statements.js bank / card statement and Amazon order parsing
public/app.css       styles (light + dark)
scripts/seed-demo.ts local demo data
scripts/demo-sql.ts  demo account for the live database
scripts/backup-*.ps1 weekly local backup + task installer
scripts/snapshot-to-sql.ts  restore a KV snapshot
```
