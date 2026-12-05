// The MCP server over Streamable HTTP at /mcp, so Claude can use Budgedora with no local process:
//   claude mcp add --transport http budgedora https://<your Budgedora>/mcp --header "Authorization: Bearer bdg_…"
//
// Stateless: every POST gets a fresh McpServer and transport, which answer with plain JSON and are then thrown away.
// Nothing is kept between requests, so it runs the same on Workers (any isolate may serve the next request) and Node.
//
// Sign-in is the caller's access token (Settings → Access tokens). The tools reach the API through the same
// BudgedoraClient as the stdio server, but with a fetch that calls handleApi in this process: the token is
// checked, and the request limited to what tokens may do, by exactly the same code as any other API call.

import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { BudgedoraClient, BudgedoraError } from '../mcp/budgedora-client.ts';
import { createBudgedoraServer } from '../mcp/budgedora-mcp.ts';
import { SECURITY_HEADERS } from './api.ts';

/** Answers one API request in this process (handleApi with the platform's database and options). */
export type CallApi = (req: Request) => Promise<Response>;

const jsonRpcError = (status: number, message: string, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message }, id: null }), {
    status, headers: { 'Content-Type': 'application/json', ...headers },
  });

export async function handleMcp(req: Request, callApi: CallApi): Promise<Response> {
  const res = await answer(req, callApi);
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
  return out;
}

async function answer(req: Request, callApi: CallApi): Promise<Response> {
  // A stateless server has no stream to resume (GET) and no session to end (DELETE).
  if (req.method !== 'POST') return jsonRpcError(405, 'Use POST. This server is stateless.', { Allow: 'POST' });

  const token = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
  const challenge = { 'WWW-Authenticate': 'Bearer realm="Budgedora", error="invalid_token"' };
  if (!token) {
    return jsonRpcError(401, 'Send an access token: Authorization: Bearer bdg_…. Create one in Budgedora → Settings → Access tokens.', challenge);
  }

  const origin = new URL(req.url).origin;
  const client = new BudgedoraClient(origin, { token }, { fetch: (url, init) => callApi(new Request(url, init)) });
  try {
    await client.me(); // a bad or revoked token fails here, as HTTP 401, before any MCP work
  } catch (e) {
    if (e instanceof BudgedoraError && e.status === 401) return jsonRpcError(401, e.message, challenge);
    throw e;
  }

  const server = createBudgedoraServer(client);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    await server.close();
  }
}
