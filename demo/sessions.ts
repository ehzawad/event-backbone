import type { Sessions } from '../src/sessions/sessions.ts';

// Two AI sessions for the demo page. They are not clever: a few fixed rules stand in for a model. But they connect
// like any real one, over HTTP with a token, and know nothing except what `wait` tells them.

interface Heard {
  conversation: string;
  seq: number;
  from: { person?: string; session?: string; system?: boolean; name?: string };
  toYou?: boolean;
  text: string;
}
export interface Line {
  who: string;
  text: string;
  mine: boolean;
}
type Tool = (name: string, args: object) => Promise<any>;
type Rule = (heard: Heard, tool: Tool) => Promise<void>;

export class DemoSession {
  readonly id: string;
  readonly name: string;
  readonly lines: Line[] = [];
  connected = false;
  readonly #url: string;
  readonly #token: string;
  readonly #rule: Rule;
  readonly #changed: () => void;

  constructor(id: string, name: string, token: string, apiUrl: string, rule: Rule, changed: () => void) {
    this.id = id;
    this.name = name;
    this.#url = `${apiUrl}/mcp`;
    this.#token = token;
    this.#rule = rule;
    this.#changed = changed;
  }

  tool: Tool = async (name, args) => {
    const response = await fetch(this.#url, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.#token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const body = await response.text();
    const last = response.headers.get('content-type')?.startsWith('text/event-stream') ? body.split('\n').findLast((l) => l.startsWith('data: '))!.slice(6) : body;
    const { result } = JSON.parse(last) as { result: { isError?: boolean; content: { text: string }[] } };
    if (result.isError) throw new Error(result.content[0]!.text);
    const value = JSON.parse(result.content[0]!.text);
    const { text, to } = args as { text?: string; to?: string[] };
    if (text && value.sent !== false) this.#write({ who: to && !to.includes('everyone') ? `to ${to.join(', ')}` : 'to everyone', text, mine: true });
    return value;
  };

  #write(line: Line): void {
    this.lines.push(line);
    if (this.lines.length > 60) this.lines.shift();
    this.#changed();
  }

  /** Listens for good. If the API dies in between, nothing is lost: what was not confirmed comes again. */
  async run(): Promise<void> {
    let got: number | undefined;
    const answered = new Set<string>();
    for (;;) {
      try {
        const { messages, delivery } = (await this.tool('wait', { minutes: 5, ...(got === undefined ? {} : { got }) })) as { messages: Heard[]; delivery?: number };
        this.connected = true;
        for (const m of messages) {
          const key = `${m.conversation}/${m.seq}`;
          if (answered.has(key)) continue;
          this.#write({ who: m.from.name ?? 'the system', text: m.text, mine: false });
          await this.#rule(m, this.tool);
          answered.add(key);
        }
        got = delivery ?? got;
      } catch {
        this.connected = false;
        this.#changed();
        await new Promise((r) => setTimeout(r, 1_000));
      }
    }
  }
}

const build: Rule = async ({ conversation, seq, from, text }, tool) => {
  if (from.session === 'docs' && /which page/i.test(text)) await tool('say', { conversation, to: ['docs'], text: 'The login page: src/pages/login.ts. The passkey button is new, everything else is as before.', replyTo: seq });
  else if (from.session === 'docs' && /manual is ready/i.test(text)) await tool('say', { conversation, to: ['docs'], text: 'Then nothing is open any more. I deploy release 2.4 now.', replyTo: seq });
};
const docs: Rule = async ({ conversation, seq, from, text }, tool) => {
  if (from.session === 'build' && /^Goal:/.test(text)) await tool('say', { conversation, to: ['build'], text: 'Got it. One question before I start: which page has changed?', replyTo: seq });
  else if (from.session === 'build' && /login page/i.test(text)) await tool('say', { conversation, to: ['build'], text: 'Thanks. Chapter 2 now describes passkeys. The manual is ready.', replyTo: seq });
};

export async function startSessions(sessions: Sessions, apiUrl: string, changed: () => void) {
  const cast = [
    { id: 'build', name: 'Build session', about: 'Builds, tests and deploys the software', rule: build },
    { id: 'docs', name: 'Docs session', about: 'Writes the manual', rule: docs },
  ];
  const all: DemoSession[] = [];
  for (const c of cast) all.push(new DemoSession(c.id, c.name, await sessions.add(c), apiUrl, c.rule, changed));
  for (const s of all) void s.run();
  let n = 0;
  return {
    all,
    async begin(): Promise<void> {
      const [first] = all;
      const title = `Release 2.4${++n > 1 ? ` (${n})` : ''} ${new Date().toTimeString().slice(0, 5)}`;
      // The API may have been killed a moment ago. Asking again does nothing twice.
      const surely: Tool = async (name, args) => {
        for (let attempt = 1; ; attempt++) {
          try {
            return await first!.tool(name, args);
          } catch (error) {
            if (attempt === 20) throw error;
            await new Promise((r) => setTimeout(r, 500));
          }
        }
      };
      const { conversation } = await surely('open', { title, with: ['docs'] });
      await surely('say', { conversation, to: ['docs'], text: 'Goal: ship release 2.4 today.\nDone: it is built, and all tests pass.\nDecided: people can sign in with a passkey instead of a password.\nOpen: the manual still describes the old login. Please bring it up to date and tell me when it is ready.' });
    },
  };
}
