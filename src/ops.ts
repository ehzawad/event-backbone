import { randomBytes } from 'node:crypto';
import { createApp, partsFrom } from './app.ts';
import { readConfig } from './config.ts';
import { Backbone, describe, newId, Ops } from './core/index.ts';
import { personId } from './http/auth.ts';
import { Sessions } from './sessions/sessions.ts';

// For the person on duty. Uses the database directly: whoever may do that may do this, and there is no admin page on
// the network that somebody could find.

const HELP = `npm run ops -- <command>

  overview                      is everything keeping up?
  parked                        events a consumer could not handle, and why
  redrive <consumer> [stream]   try them again, after the cause has been fixed
  skip <consumer> <stream> <seq>
                                give up on the event that blocks a stream
  tasks                         tasks that are stuck, or are being tried again and again, and why
  retry <task>                  have another go at one of them now
  rebuild <projection>          throw a read model away and build it again from the log
  forget <consumer>             remove what is left of a consumer that is no longer in the code
  trace <event or trace id>     everything that followed from one request
  audit                         check the whole log: no gaps, and every saved state is what its events add up to
  unmatched                     news from the payment provider about something we know nothing about
  webhook add <url> [type …]    send events to another system; prints the secret it needs
  webhook list | remove <url>
  session add <id> <name> <about>
                                let an AI session that runs elsewhere take part; prints the token it needs
  session list | remove <id>
  take-back                     run older code on purpose, after newer code has been here`;

type Row = Record<string, unknown>;

async function run({ backbone, agents }: { backbone: Backbone; agents: readonly { id: string }[] }, [command, ...args]: string[]): Promise<unknown> {
  const ops = new Ops(backbone);
  const need = (n: number, what: string) => args[n] ?? fail(`missing: ${what}`);
  switch (command) {
    case 'overview': {
      const { consumers, tasks, ...rest } = await ops.overview();
      console.table(consumers.map((c) => ({ consumer: c.name, behind: c.behind, 'oldest (s)': Math.round(c.oldestUnhandledSeconds), 'streams parked': c.parkedStreams, 'need a person': c.needsPerson, refused: c.refused ?? '' })));
      console.table(tasks.map((t) => ({ task: t.kind, ready: t.ready, running: t.running, failed: t.failed, 'tried often': t.struggling, stuck: t.stuck, 'overdue (s)': Math.round(t.overdueSeconds) })));
      return rest;
    }
    case 'parked':
      return table((await ops.parked()).map((p) => ({ consumer: p.consumer, stream: p.stream, seq: p.seq, type: p.type, attempts: p.attempts, state: p.dead ? 'given up' : 'will retry', waiting: p.waiting, error: p.last_error })));
    case 'redrive':
      return `${await ops.redrive(need(0, 'consumer'), args[1])} stream(s) will be tried again now`;
    case 'skip':
      return (await ops.skip(need(0, 'consumer'), need(1, 'stream'), Number(need(2, 'seq, as shown by parked')))) ? 'skipped' : 'this event does not block that stream, so nothing was skipped';
    case 'tasks':
      return table([...(await ops.stuckTasks()), ...(await ops.struggling())]);
    case 'retry':
      return (await ops.retryTask(need(0, 'task id'))) ? 'it is due now' : 'there is no such task waiting';
    case 'rebuild':
      return `${await backbone.consumers.rebuild(need(0, 'projection'))} events handled`;
    case 'forget':
      await ops.forget(need(0, 'consumer'));
      return 'forgotten';
    case 'trace': {
      const id = need(0, 'event or trace id');
      const { rows } = await backbone.pool.query<{ correlation_id: string }>('select correlation_id from events where id::text = $1 or correlation_id = $1 limit 1', [id]);
      const story = await ops.trace(rows[0]?.correlation_id ?? id);
      const start = story.events[0]?.at.getTime() ?? 0;
      table(story.events.map((e) => ({ 'after (ms)': e.at.getTime() - start, stream: e.stream, seq: e.seq, type: e.type, actor: e.actor })));
      return table(story.tasks.map((t) => ({ task: t.kind, status: t.status, attempts: t.attempt, error: t.last_error ?? '' })));
    }
    case 'audit': {
      const result = await ops.audit();
      if (result.problems.length > 0) process.exitCode = 1;
      return result;
    }
    case 'unmatched':
      return table((await backbone.pool.query<Row>('select id, source, body, received_at from unmatched_webhooks order by received_at')).rows);
    case 'webhook':
      if (args[0] === 'add') {
        // A misspelt type would never match anything, and nobody would notice.
        for (const type of args.slice(2)) if (!backbone.log.registry.get(type)) fail(`There is no event type ${type}.`);
        const secret = `whsec_${randomBytes(24).toString('base64')}`;
        await backbone.pool.query('insert into webhook_endpoints (id, url, secret, types) values ($1, $2, $3, $4)', [newId(), new URL(need(1, 'url')).toString(), secret, args.slice(2)]);
        return `added. Its secret, shown only now: ${secret}`;
      }
      if (args[0] === 'remove') {
        const { rowCount } = await backbone.pool.query('delete from webhook_endpoints where url = $1', [new URL(need(1, 'url')).toString()]);
        return rowCount ? 'removed' : fail('There is no such endpoint, so it still gets everything. See: npm run ops -- webhook list');
      }
      return table((await backbone.pool.query<Row>('select url, types, created_at from webhook_endpoints order by created_at')).rows);
    case 'session': {
      const sessions = new Sessions(backbone.pool);
      if (args[0] === 'add') {
        const id = personId.parse(need(1, 'id'));
        if (agents.some((a) => a.id === id)) fail('Somebody else has this id.');
        const token = await sessions.add({ id, name: need(2, 'name'), about: need(3, 'about: what the others should know about it') });
        return `added. Its token, shown only now:\n\n  ${token}\n\nAdd it to an MCP client as an HTTP server at <address of the API>/mcp, with the header "Authorization: Bearer <token>".`;
      }
      if (args[0] === 'remove') return (await sessions.remove(need(1, 'id'))) ? 'removed; its token does not work any more' : fail('There is no such session.');
      return table((await sessions.all()).map((s) => ({ id: s.id, name: s.name, about: s.about, 'last seen': s.seenAt?.toISOString() ?? 'never' })));
    }
    case 'take-back':
      return `taken back: ${(await ops.takeBack()).join(', ') || 'nothing'}. Restart the workers.`;
    case undefined:
      return HELP;
    default:
      return fail(HELP);
  }
}

function table(rows: object[]): string {
  if (rows.length === 0) return 'none';
  console.table(rows);
  return `${rows.length} row(s)`;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

try {
  const config = readConfig();
  const { conversation: _, agents, ...app } = createApp(config, partsFrom(config));
  const backbone = await Backbone.open({ url: config.DATABASE_URL, app, connections: 2, justLooking: true });
  console.log(await run({ backbone, agents }, process.argv.slice(2)));
  await backbone.close(0);
} catch (error) {
  fail(describe(error));
}
