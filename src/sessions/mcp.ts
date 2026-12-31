import { z } from 'zod';
import { describe, faultOf, Rejection } from '../core/index.ts';
import type { Backbone } from '../core/index.ts';
import { HttpError, type HttpServer } from '../http/server.ts';
import { Bus, DESCRIPTIONS, inputs, INSTRUCTIONS, type BusParts, type ToolName } from './bus.ts';
import type { Session } from './sessions.ts';

// The Model Context Protocol over HTTP: how AI sessions of different makers call tools on a server. Each request stands
// for itself, so it does not matter which API process gets it, or whether one was restarted in between.

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const READING = new Set<ToolName>(['who', 'history', 'wait']);

const request = z.looseObject({ jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.number()]).optional(), method: z.string().optional(), params: z.looseObject({}).optional() });
const toolCall = z.looseObject({ name: z.string(), arguments: z.unknown().optional(), _meta: z.looseObject({ progressToken: z.union([z.string(), z.number()]).optional() }).optional() });

const tools = (Object.keys(inputs) as ToolName[]).map((name) => ({
  name,
  description: DESCRIPTIONS[name],
  inputSchema: (({ $schema: _, ...schema }) => schema)(z.toJSONSchema(inputs[name], { io: 'input' })),
  // Everything here may be repeated if an answer gets lost, see `Bus`.
  annotations: { readOnlyHint: READING.has(name), idempotentHint: true, destructiveHint: name === 'close', openWorldHint: !READING.has(name) },
}));

/** 1 and "1" are two different requests. */
const requestName = (id: unknown) => JSON.stringify(id);
const result = (id: unknown, value: unknown) => ({ jsonrpc: '2.0', id, result: value });
const failure = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const content = (value: unknown, isError = false) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 1) }], ...(isError ? { isError } : {}) });

export function addSessions(http: HttpServer, backbone: Backbone, parts: Omit<BusParts, 'backbone'> & { allowedOrigins: readonly string[] }): Bus {
  const bus = new Bus({ backbone, ...parts });

  /** What went wrong, in words the model on the other side can do something with. */
  function explain(error: unknown): unknown {
    if (error instanceof Rejection) return content(error.message, true);
    if (error instanceof z.ZodError) return content(`The input does not fit: ${error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}`, true);
    backbone.logger.error('a session could not be served', { fault: faultOf(error), error: describe(error) });
    return content('This could not be done right now. Try the same again in a moment; it will not be done twice.', true);
  }

  /** The answer begins at once and is kept alive: nobody holds a silent connection open for ten minutes. */
  async function* waiting(me: Session, id: unknown, args: unknown, token: string | number | undefined, signal: AbortSignal): AsyncGenerator<string> {
    const lines: string[] = [];
    let wake = () => {};
    let n = 0;
    const event = (data: object) => `event: message\ndata: ${JSON.stringify(data)}\n\n`;
    const push = (line: string) => (lines.push(line), wake());
    let over = false;
    push(': waiting\n\n');
    void Promise.resolve()
      .then(() => bus.wait(me, inputs.wait.parse(args ?? {}), requestName(id), signal, () => push(token === undefined ? ': still here\n\n' : event({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: ++n, message: 'Nobody has written yet' } }))))
      .then(content, explain)
      .then((value) => {
        over = true;
        push(event(result(id, value)));
      });
    while (!over || lines.length > 0) {
      if (lines.length === 0) await new Promise<void>((r) => (wake = r));
      else yield lines.shift()!;
    }
  }

  http.route(
    'POST /mcp',
    z.unknown(),
    async ({ headers, body, signal }) => {
      // A web page that is open in somebody's browser has no business here.
      if (headers.origin && !parts.allowedOrigins.includes(headers.origin)) throw new HttpError(403, 'not_allowed', 'Not from this page.');
      const token = /^Bearer (.+)$/i.exec(headers.authorization ?? '')?.[1];
      const me = token ? await bus.enter(token) : undefined;
      if (!me) throw new HttpError(401, 'not_signed_in', 'Send the token of a session as "Authorization: Bearer …". `npm run ops -- session add` makes one.');
      const parsed = request.safeParse(body);
      if (!parsed.success) return { status: 400, body: failure(null, -32600, 'This is not a single JSON-RPC message.') };
      const { id, method, params = {} } = parsed.data;
      if (method === 'notifications/cancelled' && params.requestId !== undefined) await bus.cancel(me, requestName(params.requestId));
      // Notifications, and answers to questions we never ask.
      if (id === undefined || method === undefined) return { status: 202 };
      switch (method) {
        case 'initialize': {
          const wanted = String(params.protocolVersion ?? '');
          return { body: result(id, { protocolVersion: VERSIONS.includes(wanted) ? wanted : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: 'event-backbone', version: '0.1.0' }, instructions: INSTRUCTIONS }) };
        }
        case 'ping':
          return { body: result(id, {}) };
        case 'tools/list':
          return { body: result(id, { tools }) };
        case 'tools/call': {
          const call = toolCall.safeParse(params);
          if (!call.success || !(call.data.name in inputs)) return { body: failure(id, -32602, 'There is no such tool.') };
          const name = call.data.name as ToolName;
          if (name === 'wait') return { events: waiting(me, id, call.data.arguments, call.data._meta?.progressToken, signal) };
          return { body: result(id, await bus.call(me, name, call.data.arguments).then(content, explain)) };
        }
        default:
          // Newer clients first ask for something newer, and go back to the old way when they are told no.
          return { body: failure(id, -32601, `There is no method ${method}.`) };
      }
    },
    'open',
    256 * 1024,
  );
  return bus;
}
