import { z } from 'zod';
import type { Config } from '../config.ts';
import { hears, isMember, wasThere, type AgentProfile, type Conversation, type ConversationState, type Quoted } from '../conversation/conversation.ts';
import type { AgentCard, Role } from '../conversation/events.ts';
import { derivedId, Rejection, type Backbone, type StoredEvent, type Viewer } from '../core/index.ts';
import { isCurrency } from '../payments/money.ts';
import { payment, refunded, type PaymentState } from '../payments/payment.ts';
import { verify } from '../webhooks/signature.ts';
import { personId } from './auth.ts';
import { HttpError, type HttpServer } from './server.ts';

const text = z.string().trim().min(1).max(8_000);
/** Short texts that end up inside other texts: no line breaks, nothing invisible. */
const line = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\p{C}\u2028\u2029]*$/u, 'may not contain line breaks or invisible characters');
const person = z.object({ id: personId, name: line(100) });
const PAGE = 50;

/**
 * Commands go in here, events come out of the WebSocket. A command answers with the position (`seq`) its event has
 * in the stream; whoever follows the stream will see it pass.
 */
export function addRoutes(http: HttpServer, { backbone, conversation, agents, config }: { backbone: Backbone; conversation: Conversation; agents: readonly AgentProfile[]; config: Pick<Config, 'SUPPORT_TEAM' | 'PROVIDER_WEBHOOK_SECRET'> }): void {
  const actor = (viewer: Viewer) => `user/${viewer.id}`;

  /** The state of a conversation, for people who are in it. To everybody else it does not exist. */
  async function open(id: string, viewer: Viewer): Promise<{ seq: number; state: ConversationState }> {
    const found = await backbone.state(conversation, id);
    if (!isMember(found.state, viewer.id)) throw new HttpError(404, 'not_found', 'There is no such conversation, or you are not part of it.');
    return found;
  }

  /** The message somebody is answering, if they could hear it at all. */
  async function quoted(id: string, seq: number, state: ConversationState, viewer: Viewer): Promise<Quoted> {
    const [event] = await backbone.log.readStream(backbone.pool, conversation.stream(id), seq - 1, 1);
    const message = event?.seq === seq && event.type === 'message.posted' ? (event.data as Quoted & { author: { kind: 'person'; id: string; name: string } }) : undefined;
    const visible = message && wasThere(state.members[viewer.id], seq) && (hears(message, viewer.id) || state.members[viewer.id]!.role === 'operator');
    if (!visible) throw new HttpError(404, 'not_found', 'The message you are answering is not there.');
    return { seq, author: message.author.id, to: message.to, asks: message.asks };
  }

  const card = ({ id, name, about }: AgentProfile): AgentCard => ({ id, name, about, kind: 'hosted' });

  // --- Conversations -------------------------------------------------------------------------------------------------

  http.route('POST /v1/conversations', z.object({ title: line(200), with: z.array(person).max(50).default([]), agent: z.boolean().default(true) }), async ({ viewer, key, body }) => {
    // The id follows from the key, so a repeated request finds the conversation it has already created.
    const id = derivedId('conversation', actor(viewer), key);
    // In this order: the team keeps its role, whatever the customer writes into `with`.
    const members = new Map<string, { id: string; name: string; role: Role }>(body.with.map((m) => [m.id, { ...m, role: 'member' }]));
    if (body.agent) for (const m of config.SUPPORT_TEAM) members.set(m.id, { ...m, role: 'operator' });
    members.set(viewer.id, { id: viewer.id, name: viewer.name, role: body.agent ? 'customer' : 'member' });
    // The team and the person's name may be others the next time. What makes it the same request is what was sent.
    const { seq } = await backbone.command(conversation.cmd(id, 'create', { title: body.title, members: [...members.values()], agents: body.agent ? [card(agents[0]!)] : [] }), { actor: actor(viewer), key, said: body });
    return { status: 201, body: { id, seq } };
  });

  http.get('/v1/conversations', async ({ viewer }) => {
    // The list is a projection and may lag. Wait a moment, so that a conversation created just now is on it.
    await backbone.caughtUp('inbox', 1_000);
    const { rows } = await backbone.pool.query<{ id: string; title: string; role: string; closed: boolean; last_seq: number; last_at: Date; read_seq: number | null }>(
      `select i.conversation_id as id, i.title, m.role, i.closed, greatest(i.last_seq, m.last_seq) as last_seq, greatest(i.last_at, m.last_at) as last_at, r.seq as read_seq
         from inbox_members m join inbox i using (conversation_id) left join read_positions r on r.conversation_id = m.conversation_id and r.user_id = m.user_id
        where m.user_id = $1 order by greatest(i.last_at, m.last_at) desc limit 100`,
      [viewer.id],
    );
    return { body: { conversations: rows.map((r) => ({ id: r.id, title: r.title, role: r.role, closed: r.closed, lastSeq: r.last_seq, lastAt: r.last_at, unread: r.last_seq > (r.read_seq ?? 0) })) } };
  });

  /**
   * One conversation as it is now, and the position from which to follow it. Read from the log itself: a projection
   * could be a little behind, and what lies between it and the position would never be shown to anybody.
   */
  http.get('/v1/conversations/:id', async ({ viewer, params }) => {
    const { seq, state } = await open(params.id!, viewer);
    const stream = conversation.stream(params.id!);
    const [{ rows: last }, newest, { rows: reads }] = await Promise.all([
      backbone.pool.query<{ id: string }>('select id from events where stream = $1 and seq = $2', [stream, seq]),
      page(params.id!, state, viewer, seq + 1),
      backbone.pool.query<{ user_id: string; seq: number }>('select user_id, seq from read_positions where conversation_id = $1', [params.id]),
    ]);
    const { role } = state.members[viewer.id]!;
    return {
      body: {
        id: params.id,
        title: state.title,
        seq,
        lastEventId: last[0]!.id,
        me: { id: viewer.id, role },
        closed: state.closed,
        agents: Object.entries(state.agents).flatMap(([id, a]) => (a.spans.at(-1)?.to === null ? [{ id, name: a.name, kind: a.kind, about: a.about }] : [])),
        members: Object.entries(state.members).flatMap(([id, m]) => (isMember(state, id) ? [{ id, name: m.name, role: m.role }] : [])),
        // Those that work in private for somebody else are none of this person's business.
        runs: Object.entries(state.agents).flatMap(([agent, { run }]) => (run && (run.circle === null || role === 'operator' || run.circle.includes(viewer.id)) ? [{ id: run.id, step: run.step, agent }] : [])),
        held: Object.entries(state.calls).flatMap(([callId, c]) => (c.status === 'held' && role !== 'member' ? [{ callId, summary: c.summary, ...(role === 'operator' ? { why: c.why, tool: c.tool, input: c.input } : {}) }] : [])),
        ...newest,
        reads: Object.fromEntries(reads.map((r) => [r.user_id, r.seq])),
      },
    };
  });

  /** `older`: where to go on reading backwards, even if this person may not see anything on this page. */
  async function page(id: string, state: ConversationState, viewer: Viewer, before: number): Promise<{ messages: unknown[]; older: number | null }> {
    const { rows } = await backbone.pool.query<{ seq: number }>(
      `select seq from events where stream = $1 and type = 'message.posted' and seq < $2 order by seq desc limit ${PAGE}`,
      [conversation.stream(id), before],
    );
    const events: StoredEvent[] = [];
    if (rows.length > 0) events.push(...(await backbone.log.readStream(backbone.pool, conversation.stream(id), rows.at(-1)!.seq - 1, rows[0]!.seq - rows.at(-1)!.seq + 1)));
    const messages = events
      .filter((e) => e.type === 'message.posted')
      .map((e) => ({ seq: e.seq, at: e.at, data: conversation.live!.view(state, e as never, viewer) }))
      .filter((m) => m.data !== undefined);
    return { messages, older: rows.length < PAGE ? null : rows.at(-1)!.seq };
  }

  http.get('/v1/conversations/:id/messages', async ({ viewer, params, query }) => {
    const { seq, state } = await open(params.id!, viewer);
    const before = z.coerce.number().int().positive().default(seq + 1).parse(query.get('before') ?? undefined);
    return { body: await page(params.id!, state, viewer, before) };
  });

  const say = z.object({
    text,
    disappearsAfterSeconds: z.number().int().min(1).max(30 * 86_400).nullable().default(null),
    /** Ids of people and agents. Left out: everybody, or the same people as the message that is answered. */
    to: z.array(z.string().max(100)).min(1).max(60).nullable().optional(),
    /** The position of the message this answers. */
    replyTo: z.number().int().positive().nullable().default(null),
  });
  http.route('POST /v1/conversations/:id/messages', say, async ({ viewer, key, params, body }) => {
    const { state } = await open(params.id!, viewer);
    const { seq } = await backbone.command(
      conversation.cmd(params.id!, 'post', {
        text: body.text,
        key,
        disappearsAfterMs: body.disappearsAfterSeconds === null ? null : body.disappearsAfterSeconds * 1_000,
        ...(body.to === undefined ? {} : { to: body.to }),
        quoted: body.replyTo === null ? null : await quoted(params.id!, body.replyTo, state, viewer),
      }),
      { actor: actor(viewer), key, said: body },
    );
    return { status: 201, body: { seq } };
  });

  http.route('DELETE /v1/conversations/:id/messages/:messageId', z.unknown(), async ({ viewer, key, params }) => {
    await open(params.id!, viewer);
    const { rows } = await backbone.pool.query<{ seq: number; author: { kind: string; id: string } }>(
      `select seq, data->'author' as author from events where stream = $1 and type = 'message.posted' and data->>'messageId' = $2`,
      [conversation.stream(params.id!), params.messageId],
    );
    if (!rows[0]) throw new HttpError(404, 'not_found', 'There is no such message.');
    const { seq } = await backbone.command(conversation.cmd(params.id!, 'deleteMessage', { messageId: params.messageId!, seq: rows[0].seq, authorId: rows[0].author.kind === 'person' ? rows[0].author.id : '' }), { actor: actor(viewer), key });
    return { body: { seq } };
  });

  http.route('POST /v1/conversations/:id/members', person.extend({ role: z.enum(['member', 'operator']).default('member') }), async ({ viewer, key, params, body }) => {
    await open(params.id!, viewer);
    const { seq } = await backbone.command(conversation.cmd(params.id!, 'addMember', body), { actor: actor(viewer), key });
    return { status: 201, body: { seq } };
  });

  http.route('DELETE /v1/conversations/:id/members/:userId', z.unknown(), async ({ viewer, key, params }) => {
    await open(params.id!, viewer);
    const { seq } = await backbone.command(conversation.cmd(params.id!, 'removeMember', { id: params.userId! }), { actor: actor(viewer), key });
    return { body: { seq } };
  });

  /** Not an event. Only the furthest position counts, so a second device that lags cannot move it back. */
  http.route('POST /v1/conversations/:id/read', z.object({ seq: z.number().int().positive() }), async ({ viewer, params, body }) => {
    const { seq: newest } = await open(params.id!, viewer);
    const seq = Math.min(body.seq, newest);
    const { rowCount } = await backbone.pool.query(
      `insert into read_positions as r (conversation_id, user_id, seq) values ($1, $2, $3)
       on conflict (conversation_id, user_id) do update set seq = excluded.seq where r.seq < excluded.seq`,
      [params.id, viewer.id, seq],
    );
    if (rowCount) backbone.wake.signal({ stream: conversation.stream(params.id!), kind: 'read', data: { userId: viewer.id, seq } });
    return { status: 204 };
  });

  http.route('POST /v1/conversations/:id/runs/:runId/cancel', z.unknown(), async ({ viewer, key, params }) => {
    await open(params.id!, viewer);
    const { seq } = await backbone.command(conversation.cmd(params.id!, 'cancelRun', { runId: params.runId! }), { actor: actor(viewer), key });
    return { body: { seq } };
  });

  http.route('POST /v1/conversations/:id/calls/:callId/decision', z.object({ decision: z.enum(['approved', 'denied', 'withdrawn']), note: z.string().trim().max(500).nullable().default(null) }), async ({ viewer, key, params, body }) => {
    await open(params.id!, viewer);
    const { seq } = await backbone.command(conversation.cmd(params.id!, 'decideTool', { callId: params.callId!, ...body }), { actor: actor(viewer), key });
    return { body: { seq } };
  });

  // --- Payments ------------------------------------------------------------------------------------------------------

  const describePayment = (id: string, p: PaymentState) => ({
    id,
    status: p.status,
    amount: p.amount,
    currency: p.currency,
    refunded: refunded(p),
    description: p.description,
    conversationId: p.conversationId,
    refunds: Object.entries(p.refunds).map(([refundId, r]) => ({ id: refundId, amount: r.amount, status: r.status })),
  });

  /** 202: we have taken note of it. Whether the money moves is known later, and is told by events. */
  http.route(
    'POST /v1/payments',
    z.object({ amount: z.number().int().positive().max(1_000_000_000), currency: z.string().refine(isCurrency, 'is not a currency code'), description: line(200), conversationId: z.string().nullable().default(null) }),
    async ({ viewer, key, body }) => {
      if (body.conversationId) await open(body.conversationId, viewer);
      const id = derivedId('payment', actor(viewer), key);
      const { seq } = await backbone.command(payment.cmd(id, 'create', { customerId: viewer.id, ...body }), { actor: actor(viewer), key });
      return { status: 202, body: { id, seq } };
    },
  );

  http.get('/v1/payments', async ({ viewer }) => {
    await backbone.caughtUp('payment_list', 1_000);
    const { rows } = await backbone.pool.query('select id, amount, refunded, currency, description, status, created_at from payment_list where customer_id = $1 order by created_at desc limit 100', [viewer.id]);
    return { body: { payments: rows } };
  });

  async function openPayment(id: string, viewer: Viewer): Promise<PaymentState> {
    const { state } = await backbone.state(payment, id);
    if (state.status === 'none' || (!viewer.staff && state.customerId !== viewer.id)) throw new HttpError(404, 'not_found', 'There is no such payment.');
    return state;
  }

  http.get('/v1/payments/:id', async ({ viewer, params }) => ({ body: describePayment(params.id!, await openPayment(params.id!, viewer)) }));

  http.route('POST /v1/payments/:id/refunds', z.object({ amount: z.number().int().positive(), reason: z.string().trim().min(1).max(500) }), async ({ viewer, key, params, body }) => {
    await openPayment(params.id!, viewer);
    if (!viewer.staff) throw new HttpError(403, 'not_allowed', 'Please ask support for a refund.');
    const refundId = derivedId('refund', actor(viewer), key);
    const { seq } = await backbone.command(payment.cmd(params.id!, 'requestRefund', { refundId, ...body, requestedBy: actor(viewer), approvedBy: viewer.id }), { actor: actor(viewer), key });
    return { status: 202, body: { id: refundId, seq } };
  });

  // --- News from the payment provider --------------------------------------------------------------------------------

  const news = z.object({
    type: z.enum(['charge.succeeded', 'charge.failed', 'refund.succeeded', 'refund.failed']),
    data: z.object({ id: z.string(), reference: z.string(), charge: z.string().optional(), code: z.string().optional() }),
  });

  /**
   * Answers 200 as soon as the news is stored, and only then: otherwise the provider sends it again. News about
   * something unknown is kept for a person to look at. It means that money has moved and we do not know why.
   */
  http.route(
    'POST /hooks/provider',
    z.unknown(),
    async ({ headers, raw }) => {
      if (!verify(config.PROVIDER_WEBHOOK_SECRET, headers, raw)) throw new HttpError(401, 'bad_signature', 'The signature does not fit.');
      const webhookId = headers['webhook-id'] as string;
      const parsed = news.safeParse(JSON.parse(raw));
      if (!parsed.success) return { status: 200, body: { ignored: true } };
      const { type, data } = parsed.data;
      const outcome = { outcome: type.endsWith('succeeded') ? ('succeeded' as const) : ('failed' as const), providerId: data.id, ...(data.code ? { code: data.code } : {}) };
      const paymentId = type.startsWith('charge.') ? data.reference : (data.charge ?? '');
      const command = type.startsWith('charge.') ? payment.cmd(paymentId, 'recordCharge', outcome) : payment.cmd(paymentId, 'recordRefund', { refundId: data.reference, ...outcome });
      // Part of the story that began with the payment, not a new one.
      const { rows } = await backbone.pool.query<{ correlation_id: string }>('select correlation_id from events where stream = $1 and seq = 1', [payment.stream(paymentId)]);
      try {
        await backbone.command(command, { actor: 'provider/payments', key: webhookId, ...(rows[0] ? { correlationId: rows[0].correlation_id } : {}) });
      } catch (error) {
        if (!(error instanceof Rejection) || error.status !== 404) throw error;
        await backbone.pool.query(`insert into unmatched_webhooks (id, source, body) values ($1, 'payment provider', $2) on conflict do nothing`, [webhookId, raw]);
        backbone.logger.error('the payment provider reports something we know nothing about', { webhookId, type });
      }
      return { status: 200, body: { ok: true } };
    },
    'open',
  );

  // --- Health --------------------------------------------------------------------------------------------------------

  http.get('/healthz', async () => ({ body: { ok: true } }), 'open');
  http.get(
    '/readyz',
    async () => {
      await backbone.pool.query('select 1');
      const refused = [...backbone.consumers.refused].map(([name, why]) => `${name}: ${why}`);
      return { status: refused.length > 0 ? 503 : 200, body: { ok: refused.length === 0, refused } };
    },
    'open',
  );
}
