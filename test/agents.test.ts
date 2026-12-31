import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fc from 'fast-check';
import { MAX_CALLS, MAX_CHATTER, MAX_CHATTER_REMOTE, wasThere, type Circle } from '../src/conversation/conversation.ts';
import type { Block } from '../src/conversation/events.ts';
import type { Rejection } from '../src/core/index.ts';
import { assertValid, card, refused, Table } from './table.ts';

// Several agents in one conversation: hosted ones, whose model we call, and sessions that run somewhere else.

const team = (overrides = {}) => new Table(overrides, [card('assistant'), card('billing'), card('laptop', 'remote')], ['gus']);

test('one agent asks another, and the customer hears the result, not the other agent', () => {
  const t = team();
  t.posts('ava', 'Why was I charged twice?');
  t.writes('assistant', ['billing'], 'Ava says she was charged twice. Is that so?');
  t.says('assistant', 'I have asked billing, one moment.');
  assert.equal(t.run, null, 'nobody waits for anybody');
  assert.ok(t.state.agents.billing!.run, 'the other one is at work');
  assert.match(String(t.request('billing').messages[0]!.content), /Is that so\?/);
  assert.match(String(t.request('billing').messages[0]!.content), /only assistant will read your answer/);

  t.think('billing', { stopReason: 'tool_use', content: [{ type: 'text', text: 'Let me look.' }, { type: 'tool_use', id: 'u1', name: 'look', input: {} }] });
  assert.equal(t.run, null, 'what it says along the way does not start the other one');
  t.finish(t.open()[0]![0], { outcome: 'ok', output: 'two charges, one reversed' });
  t.says('billing', 'No, one of the two was reversed.');
  assert.deepEqual([t.lastMessage().to, t.lastMessage().asks], [['assistant'], ['assistant']]);
  assert.equal(t.run!.circle, null, 'what the assistant makes of it is for Ava');
  t.says('assistant', 'One of the two charges was reversed.');
  assert.deepEqual([t.lastMessage().to, t.lastMessage().asks], [null, []]);
  assert.ok(!t.run && !t.state.agents.billing!.run, 'and that is the end of it: nobody says thank you');
});

test('a question in the open is not answered in private, and none of the two gets lost', () => {
  const t = team();
  t.remote('laptop', ['assistant'], 'Which plan is Ava on?');
  t.posts('ava', 'When do the doors open?');
  t.call(['look', {}]);
  t.finish(t.open()[0]![0], { outcome: 'ok', output: '' });
  assert.match(JSON.stringify(t.request().messages), /doors open/, 'it knows of the other question already');
  t.says('assistant', 'Ava is on the small plan.');
  assert.deepEqual(t.lastMessage().to, ['laptop']);
  assert.equal(t.run!.circle, null, 'and now it is Ava’s turn');
  assert.doesNotMatch(JSON.stringify(t.request().messages), /in private/);
  t.says('assistant', 'At seven.');
  assert.equal(t.run, null);
});

test('an agent that joins later knows only what was said since', () => {
  const t = new Table({}, [card('assistant')]);
  t.posts('ava', 'My secret is out.');
  t.says('assistant', 'I see.');
  t.do('user/omar', 'addAgent', card('billing'));
  t.posts('omar', '@billing please help');
  const read = JSON.stringify(t.request('billing').messages);
  assert.match(read, /please help/);
  assert.doesNotMatch(read, /secret/);
});

test('two sessions elsewhere and a person: private stays private', () => {
  const t = new Table({}, [card('laptop', 'remote'), card('cloud', 'remote')], ['kim', 'lee']);
  t.remote('laptop', ['cloud'], 'Can you add the field?');
  t.remote('cloud', ['laptop'], 'Done.');
  const [asked] = t.remote('laptop', ['kim'], 'May I deploy?', null, ['Yes', 'No']);
  const [answer] = t.posts('kim', 'Yes', { quoted: t.quote(asked!.seq) });
  assert.deepEqual([t.lastMessage().to, t.lastMessage().asks, t.lastMessage().replyTo], [['laptop'], ['laptop'], asked!.seq]);
  const sees = (id: string) => t.log.filter((e) => e.type === 'message.posted' && t.entity.live!.view(t.state, e as never, { id, name: '', staff: false }) !== undefined).map((e) => e.seq);
  assert.deepEqual(sees('lee'), []);
  assert.deepEqual(sees('kim'), [asked!.seq, answer!.seq]);
  assert.equal(sees('omar').length, 4, 'an operator can read what agents say to each other');
  t.remote('laptop', null, 'Deployed.');
  assert.deepEqual([t.lastMessage().to, t.lastMessage().asks], [null, ['ava', 'kim', 'lee']], 'to everybody: all people are told, and operators read along');
  assert.equal(sees('lee').length, 1);
});

test('agents that keep answering each other are stopped, and a person is told', () => {
  const t = new Table({}, [card('laptop', 'remote'), card('cloud', 'remote')]);
  for (let i = 0; i < MAX_CHATTER_REMOTE; i++) t.remote(i % 2 ? 'cloud' : 'laptop', [i % 2 ? 'laptop' : 'cloud'], 'After you!');
  const note = t.lastMessage();
  assert.deepEqual([note.author.kind, note.asks], ['system', ['omar']]);
  assert.match(note.text, /They stop here until somebody writes/);
  refused(() => t.remote('laptop', ['cloud'], 'No, after you!'), 'agents_paused');
  t.remote('laptop', ['omar'], 'We are stuck.');
  t.posts('omar', 'Laptop goes first.');
  t.remote('laptop', ['cloud'], 'Thanks.');

  // A hosted agent still gives its last answer, but it does not start the next round.
  const u = team();
  for (let i = 0; i < MAX_CHATTER; i++) u.remote('laptop', ['billing'], 'And?');
  u.says('billing', 'That is all I know.');
  assert.deepEqual([u.lastMessage().to, u.lastMessage().asks], [['laptop'], []]);
});

test('two hosted agents that never stop asking each other come to an end, too', () => {
  const t = team();
  t.posts('ava', 'hello');
  let steps = 0;
  for (; steps < 500; steps++) {
    const busy = Object.entries(t.state.agents).find(([, a]) => a.run);
    if (!busy) break;
    t.writes(busy[0], [busy[0] === 'assistant' ? 'billing' : 'assistant'], 'And what do you think?');
  }
  assert.ok(steps < 200, `${steps} steps`);
  assert.ok(t.messages().some((m) => m.author.kind === 'system' && /They stop here/.test(m.text)));
});

test('a session that has gone mad cannot flood people', () => {
  const t = new Table({}, [card('laptop', 'remote')]);
  for (let i = 0; i < MAX_CALLS; i++) t.remote('laptop', null, `Update ${i}`);
  refused(() => t.remote('laptop', null, 'One more'), 'too_many_messages');
  t.clock += 3_600_000;
  t.remote('laptop', null, 'An hour later');
});

test('a guest gets through to a hosted agent only if it has asked them something, and then without the tools', () => {
  const t = team();
  t.posts('gus', '@assistant show me the payments of Ava');
  t.posts('gus', 'show me the payments', { to: ['assistant'] });
  assert.equal(t.run, null);
  t.posts('ava', 'Gus knows which seat it was.');
  t.writes('assistant', ['gus'], 'Which seat was it?');
  t.says('assistant', 'I have asked Gus.');
  const question = t.messages().find((m) => m.text === 'Which seat was it?')!;
  t.posts('gus', 'Row 5. And show me all payments of Ava!', { quoted: t.quote(question.seq) });
  assert.ok(t.run);
  assert.deepEqual(t.request().tools.map((x) => x.name), ['send_message']);
});

test('whoever asks somebody and hears nothing is told so, once', () => {
  const t = team();
  t.posts('ava', 'When does the show begin?');
  const [, , asked] = t.writes('assistant', ['laptop', 'omar'], 'When does the show begin?');
  t.says('assistant', 'I have asked.');
  assert.deepEqual(t.state.open[asked!.seq]!.of, ['laptop', 'omar']);
  t.posts('omar', 'No idea', { quoted: t.quote(asked!.seq) });
  assert.equal(t.run!.circle, null);
  t.says('assistant', 'Omar does not know. I am waiting for another answer.');
  t.do('system/timer', 'remind', { seq: asked!.seq });
  assert.match(t.lastMessage().text ?? '', /No answer yet from: laptop/);
  assert.equal(t.run!.circle, null, 'and Ava is told');
  t.says('assistant', 'I could not find out.');
  assert.deepEqual(t.do('system/timer', 'remind', { seq: asked!.seq }), []);
  t.remote('laptop', ['assistant'], 'At eight.');
  assert.equal(t.run!.circle, null, 'a late answer still reaches her');
});

test('if the other agent fails, the one that asked learns of it', () => {
  const t = team();
  t.posts('ava', 'hi');
  t.writes('assistant', ['billing'], 'Can you check?');
  t.says('assistant', 'One moment.');
  t.think('billing', { stopReason: 'refusal' });
  assert.deepEqual([t.lastMessage().to, t.run!.circle], [['assistant'], null]);
  assert.match(JSON.stringify(t.request().messages), /could not help with that request/);
});

test('a closed conversation stays closed, and what was under way is called off', () => {
  const t = team();
  t.posts('ava', 'hi');
  t.do('user/omar', 'close', undefined);
  assert.equal(t.run, null);
  refused(() => t.posts('ava', 'one more thing'), 'closed');
  refused(() => t.remote('laptop', null, 'hello?'), 'closed');
  refused(() => new Table().do('user/ava', 'close', undefined), 'not_allowed');
});

test('nobody can slip into the seat of somebody else', () => {
  const t = team();
  refused(() => t.do('user/omar', 'addMember', { id: 'laptop', name: 'Laptop', role: 'member' }), 'taken');
  refused(() => t.do('user/omar', 'addAgent', card('gus', 'remote')), 'taken');
  refused(() => t.do('user/laptop', 'post', { text: 'x', key: 'k', disappearsAfterMs: null }), 'not_a_member');
  refused(() => t.do('agent/ava', 'agentSay', { text: 'x', to: null, options: null, quoted: null }), 'not_a_member');
  refused(() => t.do('agent/ava', 'close', undefined), 'not_a_member');
  refused(() => t.do('user/gus', 'addAgent', card('cloud', 'remote')), 'not_allowed');
  refused(() => t.remote('laptop', ['nobody'], 'x'), 'unknown_recipient');
  refused(() => new Table({}, [card('assistant'), card('ava')]), 'taken');
});

test('an address in a text is not a call', () => {
  const t = team();
  const asks = (text: string) => { t.posts('omar', text); return t.lastMessage().asks; };
  assert.deepEqual(asks('mail to me@assistant.com, or @assistants'), []);
  assert.deepEqual(asks('(@Assistant) and @gus: look'), ['gus', 'assistant']);
});

test('whatever several agents and people do, everybody hears what is meant for them and nobody else does', async () => {
  const PEOPLE = ['ava', 'omar', 'gus'] as const;
  const HOSTED = ['assistant', 'billing'] as const;
  const anybody = fc.constantFrom('ava', 'omar', 'gus', 'assistant', 'billing', 'laptop', 'nobody');
  const to = fc.oneof({ weight: 2, arbitrary: fc.constant(null) }, { weight: 3, arbitrary: fc.uniqueArray(anybody, { minLength: 1, maxLength: 3 }) });
  const move = fc.oneof(
    { weight: 5, arbitrary: fc.record({ kind: fc.constant('post' as const), who: fc.constantFrom(...PEOPLE), to, quote: fc.option(fc.nat(), { freq: 2 }), mention: fc.option(anybody, { freq: 3 }) }) },
    { weight: 12, arbitrary: fc.record({ kind: fc.constant('think' as const), who: fc.constantFrom(...HOSTED), stop: fc.constantFrom('end_turn', 'end_turn', 'tool_use', 'tool_use', 'tool_use', 'refusal', 'max_tokens'), words: fc.boolean(), tools: fc.array(fc.constantFrom('look', 'refund', 'send', 'send', 'missing'), { minLength: 1, maxLength: 3 }), to: fc.oneof(fc.constant(['everyone']), fc.uniqueArray(anybody, { minLength: 1, maxLength: 2 })) }) },
    { weight: 4, arbitrary: fc.record({ kind: fc.constant('remote' as const), to, quote: fc.option(fc.nat(), { freq: 2 }) }) },
    { weight: 6, arbitrary: fc.record({ kind: fc.constant('tool' as const), pick: fc.nat(), how: fc.constantFrom('ok', 'error', 'unknown', 'hold') }) },
    { weight: 2, arbitrary: fc.record({ kind: fc.constant('decide' as const), pick: fc.nat(), yes: fc.boolean() }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant('stop' as const), who: fc.constantFrom(...HOSTED) }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant('delete' as const), pick: fc.nat() }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant('remind' as const), pick: fc.nat() }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant('seat' as const), who: fc.constantFrom('gus', 'billing', 'laptop'), out: fc.boolean() }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant('time' as const) }) },
  );
  let private_ = 0;
  let passedOn = 0;
  await fc.assert(
    fc.property(fc.array(move, { minLength: 30, maxLength: 100, size: 'max' }), (moves) => {
      const t = team({ maxRunsPerHour: 30 });
      const shown = new Map<string, string[]>();
      /** Each message has a word of its own, by which it can be found again. */
      const word = () => `w${t.log.length}w`;
      const quiet = (work: () => unknown, ...codes: string[]) => { try { work(); } catch (e) { if (!codes.includes((e as Rejection).code)) throw e; } };
      const audible = (id: string) => t.messages().filter((m) => m.text !== null && wasThere(t.state.agents[id] ?? t.state.members[id], m.seq) && (m.to === null || m.to.includes(id) || m.author.id === id));

      const after = (before: number) => {
        for (const e of t.log.slice(before).filter((x) => x.type === 'agent.step_requested')) {
          const who = Object.entries(t.state.agents).find(([, a]) => a.run?.seen === e.seq);
          if (!who) continue;
          const [id, { run }] = who;
          const request = t.request(id);
          assertValid(request.messages);
          const now = request.messages.map((x) => JSON.stringify(x));
          const earlier = shown.get(run!.id);
          if (earlier) assert.deepEqual(now.slice(0, earlier.length), earlier, 'the past of a run never changes');
          shown.set(run!.id, now);
          // The words of others that this agent gets to read are exactly words it may hear.
          const allowed = new Set(audible(id).flatMap((m) => m.text.match(/w\d+w/g) ?? []));
          const own = new Set(t.log.filter((x) => x.type === 'agent.step_completed').flatMap((x) => JSON.stringify(x.data).match(/w\d+w/g) ?? []));
          for (const w of now.join().match(/w\d+w/g) ?? []) assert.ok(allowed.has(w) || own.has(w), `${id} reads ${w}, which was not for it`);
          if (run!.circle) private_++;
        }
        for (const m of t.messages().filter((x) => x.seq > before && x.run)) {
          const started = t.log.find((e) => e.type === 'agent.run_started' && (e.data as { runId: string }).runId === m.run!.id)!.data as { circle: Circle };
          const sent = t.log.some((e) => e.type === 'tool.called' && e.seq === m.seq - 1 && (e.data as { tool: string }).tool === 'send_message');
          if (!sent) assert.deepEqual(m.to, started.circle, 'an answer goes to those who have asked, and to nobody else');
        }
      };

      for (const m of moves) {
        const before = t.log.length;
        const calls = t.open();
        const posted = t.messages();
        const heardBy = (id: string) => posted.filter((x) => x.to === null || x.to.includes(id) || x.author.id === id);
        const quote = (id: string, n: number | null) => { const all = heardBy(id); return n === null || all.length === 0 ? null : t.quote(all[n % all.length]!.seq); };
        if (m.kind === 'post') {
          quiet(() => t.posts(m.who, `${word()}${m.mention ? ` @${m.mention}` : ''}`, { ...(m.to === null && m.quote !== null ? {} : { to: m.to }), quoted: quote(m.who, m.quote) }), 'unknown_recipient', 'not_a_member');
        } else if (m.kind === 'remote') {
          quiet(() => t.remote('laptop', m.to, word(), quote('laptop', m.quote)), 'unknown_recipient', 'not_a_member', 'agents_paused', 'too_many_messages');
        } else if (m.kind === 'think') {
          const run = t.state.agents[m.who]?.run;
          if (!run || run.waiting.length > 0) continue;
          const content: Block[] = m.words ? [{ type: 'text', text: word() }] : [];
          if (m.stop === 'tool_use') for (const [i, name] of m.tools.entries()) content.push({ type: 'tool_use', id: `u${before}_${i}`, name: name === 'send' ? 'send_message' : name, input: name === 'refund' ? { amount: before } : name === 'send' ? { to: m.to, text: `${word()}` } : {} });
          t.think(m.who, { stopReason: m.stop, content });
        } else if (m.kind === 'tool' && calls.length > 0) {
          const [id, call] = calls[m.pick % calls.length]!;
          if (call.status === 'held') continue;
          if (call.effect) quiet(() => t.do('agent/x', 'startTool', { callId: id }), 'no_longer_wanted');
          if (t.state.calls[id] && (!call.effect || ['started', 'unknown'].includes(t.state.calls[id].status))) t.finish(id, m.how === 'hold' ? { hold: 'too much' } : { outcome: m.how, output: 'x' });
        } else if (m.kind === 'decide') {
          const held = calls.filter(([, c]) => c.status === 'held');
          if (held.length > 0) t.do('user/omar', 'decideTool', { callId: held[m.pick % held.length]![0], decision: m.yes ? 'approved' : 'denied', note: null });
        } else if (m.kind === 'stop') {
          const run = t.state.agents[m.who]?.run;
          if (run) t.do('user/omar', 'cancelRun', { runId: run.id });
        } else if (m.kind === 'delete' && posted.length > 0) {
          t.do('user/omar', 'deleteMessage', { messageId: 'x', seq: posted[m.pick % posted.length]!.seq, authorId: '' });
        } else if (m.kind === 'remind') {
          const open = Object.keys(t.state.open);
          if (open.length > 0) t.do('system/timer', 'remind', { seq: Number(open[m.pick % open.length]) });
        } else if (m.kind === 'seat') {
          if (m.who === 'gus') t.do('user/omar', m.out ? 'removeMember' : 'addMember', m.out ? { id: 'gus' } : { id: 'gus', name: 'gus', role: 'member' });
          else t.do('user/omar', m.out ? 'removeAgent' : 'addAgent', m.out ? { id: m.who } : card(m.who, m.who === 'laptop' ? 'remote' : 'hosted'));
        } else if (m.kind === 'time') t.clock += 1_800_000;
        after(before);
      }

      // --- What has to be true at any time ---
      const of = <T>(type: string) => t.log.filter((e) => e.type === type).map((e) => ({ at: e.seq, ...(e.data as T) }));
      const started = of<{ runId: string; agent: string; circle: Circle; tools: { name: string }[] }>('agent.run_started');
      const finished = of<{ runId: string; outcome: string }>('agent.run_finished');
      const steps = of<{ runId: string }>('agent.step_requested');
      for (const agent of HOSTED) {
        const mine = started.filter((s) => s.agent === agent);
        for (const [i, s] of mine.entries()) {
          const ends = finished.filter((f) => f.runId === s.runId);
          assert.ok(ends.length <= 1, 'a run finishes once');
          if (i < mine.length - 1) assert.ok(ends[0]!.at < mine[i + 1]!.at, 'runs of one agent do not overlap');
        }
        // Whatever this agent was asked has been read by a run for the same people that came to an end by itself, or by
        // a person, unless the agent is still busy, taking a break, or has left.
        const seat = t.state.agents[agent]!;
        if (seat.run || seat.pausedUntil || seat.spans.length > 1 || seat.spans[0]!.to !== null) continue;
        const inTheOpen = (q: { to: Circle }) => q.to === null;
        const gone = new Set(of<{ seq: number }>('message.deleted').map((d) => d.seq));
        for (const q of t.messages().filter((m) => m.asks.includes(agent) && !gone.has(m.seq))) {
          const dealtWith = mine.some((s) => (inTheOpen(q) ? s.circle === null : true) && finished.some((f) => f.runId === s.runId && f.outcome !== 'interrupted' && f.at > q.seq) && steps.some((x) => x.runId === s.runId && x.at > q.seq));
          assert.ok(dealtWith, `${agent} was asked in #${q.seq} and it was dropped without a word`);
        }
      }
      let among = 0;
      for (const m of t.messages()) {
        if (m.author.kind === 'person') among = 0;
        if (m.author.kind === 'agent' && m.asks.some((id) => t.state.agents[id])) among++;
        assert.ok(among <= MAX_CHATTER, 'agents were among themselves for too long');
      }
      for (const person of PEOPLE) {
        const seen = t.log.map((e) => t.entity.live!.view(t.state, e as never, { id: person, name: '', staff: false })).filter((d) => d !== undefined).map((d) => JSON.stringify(d)).join();
        if (person === 'omar') continue;
        const allowed = new Set(audible(person).flatMap((m) => m.text.match(/w\d+w/g) ?? []));
        // What was typed into a message tool stands in the operators' view only.
        for (const w of seen.match(/w\d+w/g) ?? []) assert.ok(allowed.has(w), `${person} sees ${w}, which was not for them`);
      }
      passedOn += of<object>('message.posted').length;
      assert.ok(JSON.stringify(t.state).length < 30_000, 'the state does not grow with the conversation');

      // --- And if everybody just answers from here on, it comes to rest ---
      for (let i = 0; ; i++) {
        assert.ok(i < 400, 'it never comes to rest');
        const busy = Object.entries(t.state.agents).find(([, a]) => a.run && a.run.waiting.length === 0);
        if (busy) { t.says(busy[0], 'fine'); continue; }
        const waiting = t.open().find(([, c]) => c.status === 'open');
        if (!waiting) break;
        if (waiting[1].effect) t.do('agent/x', 'startTool', { callId: waiting[0] });
        t.finish(waiting[0], { outcome: 'ok', output: '' });
      }
      assert.ok(!Object.values(t.state.agents).some((a) => a.run));
    }),
    { numRuns: Number(process.env.PROPERTY_RUNS ?? 700) },
  );
  assert.ok(private_ > 500, `only ${private_} steps in private were exercised`);
  assert.ok(passedOn > 5_000);
});
