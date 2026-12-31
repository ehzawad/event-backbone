import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { z } from 'zod';
import { describe, faultOf, Rejection, type Logger, type Viewer } from '../core/index.ts';
import { readToken } from './auth.ts';

export interface Request<B = unknown> {
  params: Record<string, string>;
  query: URLSearchParams;
  body: B;
  /** Fires when the caller has hung up. */
  signal: AbortSignal;
  /** The body as it arrived, for checking signatures. */
  raw: string;
  headers: IncomingMessage['headers'];
  viewer: Viewer;
  /** Names this request: sending it again with the same key does nothing twice. */
  key: string;
}

export interface Reply {
  status?: number;
  /** Sent as JSON. */
  body?: unknown;
  /** Sent piece by piece as server-sent events, for answers that take their time. */
  events?: AsyncIterable<string>;
}

interface Route {
  method: string;
  pattern: RegExp;
  names: string[];
  /** `open` routes check for themselves who is calling. */
  access: 'open' | 'user';
  maxBody: number;
  schema: z.ZodType | undefined;
  handle: (request: Request<never>) => Promise<Reply>;
}

const MAX_BODY = 64 * 1024;
const PER_SECOND = 20;
const BURST = 60;

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly headers: Record<string, string>;
  constructor(status: number, code: string, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

/** Just enough of a web framework: routes, sign-in, validation, and one place that turns errors into answers. */
export class HttpServer {
  readonly #routes: Route[] = [];
  readonly #options: { authSecret: string; allowedOrigins: readonly string[]; logger: Logger };
  readonly #budgets = new Map<string, { left: number; at: number }>();
  readonly server: Server;

  constructor(options: { authSecret: string; allowedOrigins: readonly string[]; logger: Logger }) {
    this.#options = options;
    this.server = createServer((request, response) => void this.#answer(request, response));
  }

  /** `route('POST /v1/things/:id', schema, handler)`. Anything that changes something needs an Idempotency-Key. */
  route<S extends z.ZodType>(path: string, schema: S, handle: (request: Request<z.output<S>>) => Promise<Reply>, access: Route['access'] = 'user', maxBody = MAX_BODY): this {
    const [method, pattern] = path.split(' ') as [string, string];
    const names: string[] = [];
    const source = pattern.replace(/:(\w+)/g, (_, name: string) => (names.push(name), '([^/]+)'));
    this.#routes.push({ method, pattern: new RegExp(`^${source}$`), names, access, maxBody, schema, handle: handle as Route['handle'] });
    return this;
  }

  get(path: string, handle: (request: Request) => Promise<Reply>, access: Route['access'] = 'user'): this {
    return this.route(`GET ${path}`, z.unknown(), handle, access);
  }

  async #answer(incoming: IncomingMessage, response: ServerResponse): Promise<void> {
    const headers: Record<string, string> = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
    const { origin } = incoming.headers;
    if (origin && this.#options.allowedOrigins.includes(origin)) {
      Object.assign(headers, { 'access-control-allow-origin': origin, vary: 'origin' });
      if (incoming.method === 'OPTIONS') {
        response.writeHead(204, { ...headers, 'access-control-allow-methods': 'GET, POST, DELETE', 'access-control-allow-headers': 'authorization, content-type, idempotency-key', 'access-control-max-age': '600' }).end();
        return;
      }
    }
    let status = 200;
    let body: unknown;
    const gone = new AbortController();
    response.once('close', () => gone.abort());
    try {
      const reply = await this.#dispatch(incoming, gone.signal);
      ({ status = 200, body } = reply);
      if (reply.events) return await this.#stream(response, headers, reply.events);
    } catch (error) {
      const answer = this.#explain(error, incoming);
      status = answer.status;
      body = { error: { code: answer.code, message: answer.message } };
      Object.assign(headers, answer.headers);
    }
    response.writeHead(status, { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) });
    response.end(body === undefined ? undefined : JSON.stringify(body));
  }

  async #stream(response: ServerResponse, headers: Record<string, string>, events: AsyncIterable<string>): Promise<void> {
    response.writeHead(200, { ...headers, 'content-type': 'text/event-stream', 'x-accel-buffering': 'no' });
    response.flushHeaders();
    try {
      for await (const event of events) response.write(event);
      response.end();
    } catch (error) {
      // Too late for a proper answer. Breaking off is one the other side understands.
      this.#options.logger.warn('an answer broke off', { error: describe(error) });
      response.destroy();
    }
  }

  async #dispatch(incoming: IncomingMessage, signal: AbortSignal): Promise<Reply> {
    const url = URL.parse(incoming.url!, 'http://localhost');
    if (!url) throw new HttpError(400, 'invalid_request', 'This is not a proper address.');
    const candidates = this.#routes.filter((r) => r.pattern.test(url.pathname));
    const route = candidates.find((r) => r.method === incoming.method);
    if (!route) throw candidates.length > 0 ? new HttpError(405, 'wrong_method', 'This address does not take this method.') : new HttpError(404, 'not_found', 'There is nothing here.');

    let viewer: Viewer = { id: '', name: '', staff: false };
    if (route.access === 'user') {
      const token = /^Bearer (.+)$/.exec(incoming.headers.authorization ?? '')?.[1];
      const user = token ? readToken(this.#options.authSecret, token) : undefined;
      if (!user) throw new HttpError(401, 'not_signed_in', 'Send a valid token as "Authorization: Bearer …".');
      viewer = { id: user.id, name: user.name, staff: user.staff };
      this.#spend(viewer.id);
    }

    let values: string[];
    try {
      values = route.pattern.exec(url.pathname)!.slice(1).map(decodeURIComponent);
    } catch {
      throw new HttpError(400, 'invalid_request', 'The address is not properly encoded.');
    }
    const params = Object.fromEntries(route.names.map((name, i) => [name, values[i]!]));
    const raw = incoming.method === 'GET' ? '' : await readBody(incoming, route.maxBody);
    const key = String(incoming.headers['idempotency-key'] ?? '');
    if (route.access === 'user' && incoming.method !== 'GET' && (key.length < 8 || key.length > 200)) {
      throw new HttpError(400, 'idempotency_key_missing', 'Send an Idempotency-Key header of 8 to 200 characters. Use a new one for each new action, and the same one when you repeat a request because you got no answer.');
    }
    let json: unknown;
    try {
      json = raw ? JSON.parse(raw) : {};
    } catch {
      throw new HttpError(400, 'invalid_json', 'The body is not valid JSON.');
    }
    const body: unknown = route.schema ? route.schema.parse(json) : json;
    return route.handle({ params, query: url.searchParams, body: body as never, raw, signal, headers: incoming.headers, viewer, key });
  }

  /** A few requests per second for each person, with some room for bursts. */
  #spend(id: string): void {
    const now = Date.now();
    const budget = this.#budgets.get(id) ?? { left: BURST, at: now };
    budget.left = Math.min(BURST, budget.left + ((now - budget.at) / 1_000) * PER_SECOND) - 1;
    budget.at = now;
    this.#budgets.set(id, budget);
    if (this.#budgets.size > 10_000) for (const [k, b] of this.#budgets) if (now - b.at > 60_000) this.#budgets.delete(k);
    if (budget.left < 0) throw new HttpError(429, 'too_many_requests', 'Slow down a little.', { 'retry-after': '1' });
  }

  #explain(error: unknown, incoming: IncomingMessage): HttpError {
    if (error instanceof HttpError) return error;
    if (error instanceof Rejection) return new HttpError(error.status, error.code, error.message);
    if (error instanceof z.ZodError) return new HttpError(400, 'invalid_request', error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
    const fault = faultOf(error);
    const id = randomUUID();
    this.#options.logger.error('request failed', { id, method: incoming.method, path: incoming.url?.split('?')[0], fault, error: describe(error) });
    if (fault !== 'event') return new HttpError(503, 'try_again', 'This could not be done right now. Send the same request again, with the same Idempotency-Key.', { 'retry-after': '1' });
    return new HttpError(500, 'internal', `Something went wrong here. Reference: ${id}`);
  }
}

async function readBody(incoming: IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of incoming as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > max) throw new HttpError(413, 'too_large', `The body is larger than ${max} bytes.`, { connection: 'close' });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
