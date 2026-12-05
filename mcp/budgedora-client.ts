// A small client for the Budgedora HTTP API, used by the MCP server's tools.
//
// How it signs in, in order of preference:
//   - with an access token (bdg_…, created in Budgedora's Settings), it sends `Authorization: Bearer …` on
//     every request. This is how the remote server at /mcp works: it passes on the token its caller sent;
//   - with an email and password, it signs in (POST /api/login) and keeps the session cookie (`sid`);
//   - with neither, it creates a throw-away demo account with ~3 years of made-up spending (POST /api/demo).
// If a session expires (401), it signs in again and retries the request once. A token can't be renewed,
// so a 401 with a token is an error.
//
// Types come from src/api-types.ts, which is generated from public/openapi.json, so the MCP server
// breaks at type-check time (npm run check) if the API contract changes.

import type { components, operations } from '../src/api-types.ts';

export type Bucket = components['schemas']['Bucket'];
export type Expense = components['schemas']['Expense'];
export type Budget = components['schemas']['Budget'];
export type User = components['schemas']['User'];
export type Data = components['schemas']['Data'];
export type NewExpense = components['schemas']['NewExpense'];
export type MonthPlan = operations['setMonthPlan']['requestBody']['content']['application/json'];

export type SignIn =
  | { token: string }
  | { email: string; password: string }
  | { demo: true };

export interface ClientOptions {
  /**
   * How to send a request. Defaults to the global fetch. The remote server passes one that calls the API
   * in the same process, so a tool call doesn't make a second trip over the network.
   */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

export class BudgedoraError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export class BudgedoraClient {
  readonly baseUrl: string;
  readonly signIn: SignIn;
  readonly #fetch: (url: string, init: RequestInit) => Promise<Response>;
  #sid = '';

  constructor(baseUrl: string, signIn: SignIn, options: ClientOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.signIn = signIn;
    this.#fetch = options.fetch ?? ((url, init) => fetch(url, init));
  }

  /** Who the server signs in as, for the server's startup log. */
  get mode(): string {
    if ('token' in this.signIn) return 'an access token';
    if ('email' in this.signIn) return `account ${this.signIn.email}`;
    return 'a new demo account';
  }

  me(): Promise<User> {
    return this.#request<User>('GET', '/api/me');
  }

  data(): Promise<Data> {
    return this.#request<Data>('GET', '/api/data');
  }

  addExpense(expense: NewExpense): Promise<Expense> {
    return this.#request<Expense>('POST', '/api/expenses', expense);
  }

  /** Deletes one expense. Throws BudgedoraError with status 404 if it does not exist (or is not this account's). */
  async deleteExpense(id: number): Promise<void> {
    await this.#request<operations['deleteExpense']['responses'][200]['content']['application/json']>('DELETE', `/api/expenses/${id}`);
  }

  /** Sets (or, with amount null, clears) expected amounts for one month. Returns that month's whole plan. */
  setMonthPlan(plan: MonthPlan): Promise<Budget[]> {
    return this.#request<Budget[]>('PUT', '/api/budgets', plan);
  }

  async #startSession(): Promise<void> {
    const res = 'email' in this.signIn
      ? await this.#send('POST', '/api/login', { email: this.signIn.email, password: this.signIn.password })
      : await this.#send('POST', '/api/demo', {});
    if (!res.ok) throw new BudgedoraError(`Could not sign in to Budgedora: ${await errorMessage(res)}`, res.status);
    const sid = res.headers.getSetCookie().map((c) => /^sid=([^;]*)/.exec(c)?.[1]).find(Boolean);
    if (!sid) throw new BudgedoraError('Budgedora signed in but sent no session cookie', res.status);
    this.#sid = sid;
  }

  async #request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const usesToken = 'token' in this.signIn;
    if (!usesToken && !this.#sid) await this.#startSession();
    let res = await this.#send(method, path, body);
    if (res.status === 401 && !usesToken) {
      await this.#startSession();
      res = await this.#send(method, path, body);
    }
    if (!res.ok) throw new BudgedoraError(await errorMessage(res), res.status);
    return (await res.json()) as T;
  }

  async #send(method: string, path: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    // Budgedora's CSRF guard only accepts state-changing requests sent as JSON, even ones with no body (DELETE).
    if (method !== 'GET') headers['Content-Type'] = 'application/json';
    if ('token' in this.signIn) headers.Authorization = `Bearer ${this.signIn.token}`;
    else if (this.#sid) headers.Cookie = `sid=${this.#sid}`;
    try {
      return await this.#fetch(this.baseUrl + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) {
      throw new BudgedoraError(`Could not reach Budgedora at ${this.baseUrl} (${(e as Error).message}). Is it running?`, 0);
    }
  }
}

async function errorMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: string };
    if (body.error) return body.error;
  } catch {
    // not JSON
  }
  return `HTTP ${res.status}`;
}
