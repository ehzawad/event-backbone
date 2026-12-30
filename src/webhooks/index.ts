import { defineReactor, defineTask, GiveUp, on, RetryAfter, type EventType } from '../core/index.ts';
import { postOutside } from './send.ts';
import { signedHeaders } from './signature.ts';

/**
 * Tells other systems what has happened. This is how anything that is not part of this code base takes part: a CRM,
 * a Slack bridge, another team's service.
 */
export function defineWebhooks(options: {
  events: readonly EventType<string, any>[];
  /** Internal hosts that may be called all the same, as `host:port`. For development. */
  allowHosts: readonly string[];
}) {
  const allowHosts = new Set(options.allowHosts);

  const deliver = defineTask<{ endpointId: string; stream: string; seq: number }, null>({
    kind: 'webhook.deliver',
    concurrency: 16,
    attempts: 14,
    backoff: { firstMs: 2_000, maxMs: 4 * 3_600_000 },
    timeoutMs: 15_000,
    // The receiver recognises a repeat by `webhook-id`.
    whenLost: 'retry',
    async run({ endpointId, stream, seq }, ctx) {
      const { rows } = await ctx.db.query<{ url: string; secret: string }>('select url, secret from webhook_endpoints where id = $1', [endpointId]);
      if (!rows[0]) throw new GiveUp('the endpoint has been removed');
      // Loaded now and not when the task was made: if the message was deleted while the receiver was down, it is not
      // sent out hours later.
      const [event] = await ctx.events(stream, seq, seq);
      const body = JSON.stringify({ id: event!.id, type: event!.type, stream, seq, at: event!.at.toISOString(), data: event!.data });
      const status = await postOutside(rows[0].url, signedHeaders(rows[0].secret, ctx.id, body), body, { signal: ctx.signal, allowHosts });
      if (status === 410) throw new GiveUp('the receiver does not want this any more (410)');
      if (status === 429) throw new RetryAfter(60_000, 'the receiver asks us to slow down');
      if (status < 200 || status >= 300) throw new Error(`the receiver answered ${status}`);
      return null;
    },
  });

  const reactor = defineReactor({
    name: 'webhooks',
    handlers: [
      on(options.events, async (event, { db }) => {
        const { rows } = await db.query<{ id: string }>('select id from webhook_endpoints where cardinality(types) = 0 or $1 = any (types)', [event.type]);
        return rows.map((endpoint) => deliver.with({ endpointId: endpoint.id, stream: event.stream, seq: event.seq }));
      }),
    ],
  });

  return { tasks: [deliver], consumers: [reactor], migrations: [{ name: 'webhooks/001', sql: SQL }] };
}

const SQL = `
create table webhook_endpoints (
  id         uuid        primary key,
  url        text        not null unique,
  secret     text        not null,
  -- Empty: all of them.
  types      text[]      not null default '{}',
  created_at timestamptz not null default now()
);
`;
