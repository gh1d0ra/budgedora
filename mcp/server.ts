// Budgedora MCP server over stdio: Claude Code (or Claude Desktop, or the MCP Inspector) starts this as a child
// process and talks MCP over its stdin and stdout. The tools themselves are in budgedora-mcp.ts; the same server
// is also served over HTTP at /mcp by Budgedora itself (src/mcp-http.ts).
//
// Run:   node mcp/server.ts   (or npm run mcp)
// Config (environment variables):
//   BUDGEDORA_URL       where Budgedora runs (default http://localhost:3000, i.e. `npm start`)
//   BUDGEDORA_TOKEN     an access token from Budgedora's Settings (bdg_…), or:
//   BUDGEDORA_EMAIL     \ sign in to this account with a password.
//   BUDGEDORA_PASSWORD  /
//   With none of these, it uses a throw-away demo account with made-up data.
//
// stdout belongs to the MCP protocol: never console.log here. Log with console.error (stderr).

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { BudgedoraClient, type SignIn } from './budgedora-client.ts';
import { createBudgedoraServer } from './budgedora-mcp.ts';

const { BUDGEDORA_URL, BUDGEDORA_TOKEN, BUDGEDORA_EMAIL, BUDGEDORA_PASSWORD } = process.env;
const signIn: SignIn = BUDGEDORA_TOKEN
  ? { token: BUDGEDORA_TOKEN }
  : BUDGEDORA_EMAIL && BUDGEDORA_PASSWORD
    ? { email: BUDGEDORA_EMAIL, password: BUDGEDORA_PASSWORD }
    : { demo: true };
const client = new BudgedoraClient(BUDGEDORA_URL || 'http://localhost:3000', signIn);

await createBudgedoraServer(client).connect(new StdioServerTransport());
console.error(`Budgedora MCP server ready: ${client.baseUrl}, signing in with ${client.mode}`);
