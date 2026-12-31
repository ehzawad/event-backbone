import { Sessions } from '../src/sessions/sessions.ts';
import type { Pool } from 'pg';

// The part of the crash test in which AI sessions talk to each other. Like customers, they
// write down what they want to say before they say it, and at the end that is compared with what the others got.

interface Words {
  text: string;
  /** Who should get it, and who must not. */
  to: string[];
}
const pick = <T>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)]!;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function startSessionChaos(pool: Pool, ports: readonly number[]) {
  const sessions = new Sessions(pool);
  const agents: { id: string; token: string; heard: string[]; said: Words[] }[] = [];
  for (const id of ['red', 'blue', 'green']) agents.push({ id, token: await sessions.add({ id, name: id, about: 'Takes part in the crash test' }), heard: [], said: [] });
  let over = false;

  /** Repeats the same call until there is an answer, as somebody would who does not know whether it went through. */
  async function tool(token: string, name: string, args: object): Promise<any> {
    for (;;) {
      try {
        const response = await fetch(`http://127.0.0.1:${pick(ports)}/mcp`, {
          method: 'POST',
          signal: AbortSignal.timeout(4_000),
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        });
        const text = await response.text();
        const { result } = JSON.parse(text.startsWith('{') ? text : text.split('\n').findLast((l) => l.startsWith('data: '))!.slice(6));
        if (!result.isError) return JSON.parse(result.content[0].text);
        if (!/could not be done right now/.test(result.content[0].text)) return { refused: result.content[0].text };
      } catch {
        // Cut off, or nobody there.
      }
      await sleep(150);
    }
  }

  async function listen(agent: (typeof agents)[number]): Promise<void> {
    let got: number | undefined;
    while (!over) {
      const { messages, delivery } = await tool(agent.token, 'wait', { minutes: 0.03, ...(got === undefined ? {} : { got }) });
      // Now and then a session loses its memory before it can confirm.
      if (Math.random() < 0.1) continue;
      got = delivery ?? got;
      agent.heard.push(...(messages ?? []).map((m: { text: string }) => m.text));
    }
  }

  async function talk(agent: (typeof agents)[number], until: number): Promise<void> {
    const others = agents.filter((a) => a !== agent).map((a) => a.id);
    for (let round = 0; Date.now() < until; round++) {
      const { conversation } = await tool(agent.token, 'open', { title: `${agent.id} ${round}`, with: others });
      for (let i = 0; i < 8 && Date.now() < until; i++) {
        const text = `word-${crypto.randomUUID().slice(0, 12)}`;
        const to = pick([['everyone'], [pick(others)]]);
        // It is handed what it has missed first, as often as that takes.
        for (;;) {
          const { sent, messages, refused } = await tool(agent.token, 'say', { conversation, to, text });
          if (messages) agent.heard.push(...messages.map((m: { text: string }) => m.text));
          if (sent) agent.said.push({ text, to: to[0] === 'everyone' ? others : to });
          if (sent || refused) break;
        }
        await sleep(Math.random() * 900);
      }
    }
  }

  return {
    async run(until: number): Promise<void> {
      for (const a of agents) void listen(a);
      await Promise.all(agents.map((a) => talk(a, until)));
    },
    async compare(check: (what: string, found: string[], total: number) => void): Promise<void> {
      over = true;
      const said = agents.flatMap((a) => a.said);
      const count = (texts: readonly string[], word: string) => texts.filter((t) => t.includes(word)).length;
      check('no session heard anything that was only for another one', said.flatMap((w) => [
        ...agents.filter((a) => !a.said.includes(w) && !w.to.includes(a.id) && a.heard.some((h) => h.includes(w.text))).map((a) => `${a.id} heard ${w.text}`),
      ]), said.length);
      check('each session heard everything the others said to it', said.flatMap((w) => agents.filter((a) => w.to.includes(a.id) && count(a.heard, w.text) === 0).map((a) => `${a.id} never heard ${w.text}`)), said.length);
      const { rows } = await pool.query<{ text: string; n: number }>(`select data->>'text' as text, count(*)::int as n from events where type = 'message.posted' and data->>'text' like 'word-%' group by 1`);
      const stored = new Map(rows.map((r) => [r.text, r.n]));
      check('each word of a session is in the log once', said.map((w) => w.text).flatMap((w) => (stored.get(w) === 1 ? [] : [`${w} is there ${stored.get(w) ?? 0} times`])), said.length);
    },
  };
}
