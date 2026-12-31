import { html } from 'htm/preact';
import { useEffect, useMemo, useReducer, useRef, useState } from 'preact/hooks';
import { ApiClient } from 'client/api.js';
import { LiveClient } from 'client/live.js';

/**
 * @typedef {{ seq: number, id?: string, at: string, data: { messageId: string, author: { kind: string, id: string, name: string }, text: string | null, key: string | null, run: { id: string, step: number } | null, expiresAt: string | null } }} Message
 * @typedef {{ callId: string, summary: string, why?: string }} Held
 * @typedef {{ id: string, step: number, agent: string, draft?: string }} Run
 * @typedef {{
 *   title: string, messages: Message[], held: Held[], members: { id: string, name: string, role: string }[],
 *   agents: { id: string, name: string }[], runs: Run[],
 *   reads: Record<string, number>, typing: Record<string, number>, sending: { key: string, text: string }[], seq: number,
 * }} Chat
 */

/** @type {Chat} */
const EMPTY = { title: '', messages: [], held: [], members: [], agents: [], runs: [], reads: {}, typing: {}, sending: [], seq: 0 };

/**
 * What a chat looks like, worked out from the page that was loaded and every event since. The same idea as `evolve`
 * on the server, for what a person sees.
 * @param {Chat} chat @param {any} action @returns {Chat}
 */
function change(chat, action) {
  /** @param {string} id @param {Partial<Run>} news */
  const run = (id, news) => chat.runs.map((r) => (r.id === id ? { ...r, ...news } : r));
  switch (action.op) {
    case 'page':
      return { ...chat, ...action.page };
    case 'sending':
      return { ...chat, sending: [...chat.sending, action.message] };
    case 'refused':
      return { ...chat, sending: chat.sending.filter((m) => m.key !== action.key) };
    case 'signal': {
      const { kind, data } = action.signal;
      if (kind === 'typing') return { ...chat, typing: { ...chat.typing, [data.name]: Date.now() } };
      if (kind === 'read') return { ...chat, reads: { ...chat.reads, [data.userId]: Math.max(chat.reads[data.userId] ?? 0, data.seq) } };
      if (kind === 'draft') {
        const now = chat.runs.find((r) => r.id === data.runId && r.step === data.step);
        if (now) return { ...chat, runs: run(now.id, { draft: (now.draft ?? '').slice(0, data.from) + data.text }) };
      }
      return chat;
    }
    case 'event': {
      const { type, data, seq, id, at } = action.event;
      const next = { ...chat, seq };
      switch (type) {
        case 'message.posted':
          return {
            ...next,
            messages: [...chat.messages, { seq, id, at, data }],
            // Its own message coming back: the key tells that this is the one it has been showing already.
            sending: chat.sending.filter((m) => m.key !== data.key),
            runs: data.run ? run(data.run.id, { draft: '' }) : chat.runs,
            typing: Object.fromEntries(Object.entries(chat.typing).filter(([name]) => name !== data.author.name)),
          };
        case 'message.deleted':
          return { ...next, messages: chat.messages.map((m) => (m.seq === data.seq ? { ...m, data: { ...m.data, text: null } } : m)) };
        case 'conversation.member_added':
          return { ...next, members: [...chat.members.filter((m) => m.id !== data.id), data] };
        case 'conversation.member_removed':
          return { ...next, members: chat.members.filter((m) => m.id !== data.id) };
        case 'conversation.agent_added':
          return { ...next, agents: [...chat.agents.filter((a) => a.id !== data.id), data] };
        case 'conversation.agent_removed':
          return { ...next, agents: chat.agents.filter((a) => a.id !== data.id) };
        case 'agent.run_started':
          return { ...next, runs: [...chat.runs, { id: data.runId, step: 0, agent: data.agent }] };
        case 'agent.step_requested':
          return { ...next, runs: run(data.runId, { step: data.step, draft: '' }) };
        case 'agent.run_finished':
          return { ...next, runs: chat.runs.filter((r) => r.id !== data.runId) };
        case 'tool.held':
          return { ...next, held: [...chat.held, data] };
        case 'tool.decided':
          return { ...next, held: chat.held.filter((h) => h.callId !== data.callId) };
        default:
          return next;
      }
    }
    default:
      return chat;
  }
}

/**
 * One person's view of the conversation, with a connection of its own.
 * @param {{ me: { id: string, name: string, token: string }, role: string, apiUrl: string, conversationId: string, tries: string[], twice: boolean, onPick: (eventId: string) => void, extra?: any }} props
 */
export function ChatView({ me, role, apiUrl, conversationId, tries, twice, onPick, extra }) {
  const [chat, dispatch] = useReducer(change, EMPTY);
  const [status, setStatus] = useState('connecting');
  const [cut, setCut] = useState(false);
  const [text, setText] = useState('');
  const [vanish, setVanish] = useState(false);
  const [problem, setProblem] = useState('');
  const [, tick] = useState(0);
  const list = useRef(/** @type {HTMLDivElement | null} */ (null));
  const live = useRef(/** @type {LiveClient | null} */ (null));
  const typedAt = useRef(0);
  const api = useMemo(() => new ApiClient({ url: apiUrl, token: me.token }), [apiUrl, me.token]);
  const base = `/v1/conversations/${conversationId}`;
  const stream = `conversation/${conversationId}`;

  useEffect(() => {
    const client = new LiveClient({ url: `${apiUrl.replace(/^http/, 'ws')}/v1/live`, token: me.token, onStatus: setStatus });
    live.current = client;
    const load = async () => {
      try {
        const page = await api.get(base);
        dispatch({ op: 'page', page });
        client.follow(stream, { after: page.seq, afterId: page.lastEventId }, { onEvent: (event) => dispatch({ op: 'event', event }), onSignal: (signal) => dispatch({ op: 'signal', signal }), onReset: load });
      } catch {
        setTimeout(load, 1_000);
      }
    };
    void load();
    const clock = setInterval(() => tick((n) => n + 1), 1_000);
    return () => {
      client.close();
      clearInterval(clock);
    };
  }, [api, base, stream]);

  // Stay at the newest message, unless the reader has scrolled up.
  const atEnd = useRef(true);
  const last = chat.messages.at(-1)?.seq ?? 0;
  const written = chat.runs.reduce((n, r) => n + (r.draft?.length ?? 0), 0);
  useEffect(() => {
    if (atEnd.current) list.current?.scrollTo(0, list.current.scrollHeight);
  }, [last, written, chat.held.length, chat.sending.length, chat.runs.length]);
  useEffect(() => {
    if (last > 0) api.command('POST', `${base}/read`, { seq: last }).catch(() => {});
  }, [api, base, last]);

  /** @param {'POST' | 'DELETE'} method @param {string} path @param {unknown} [body] @param {string} [key] */
  async function command(method, path, body, key = crypto.randomUUID()) {
    setProblem('');
    try {
      const once = () => api.command(method, path, body, { key });
      await (twice ? Promise.all([once(), once()]) : once());
    } catch (error) {
      setProblem(/** @type {Error} */ (error).message);
      dispatch({ op: 'refused', key });
    }
  }

  /** @param {string} words */
  function say(words) {
    if (!words.trim()) return;
    const key = crypto.randomUUID();
    dispatch({ op: 'sending', message: { key, text: words } });
    void command('POST', `${base}/messages`, { text: words, disappearsAfterSeconds: vanish ? 10 : null }, key);
  }

  const nameOf = (/** @type {string} */ agent) => chat.agents.find((a) => a.id === agent)?.name ?? agent;
  const typing = Object.entries(chat.typing).filter(([name, at]) => name !== me.name && Date.now() - at < 3_000);
  const readByOthers = Math.max(0, ...Object.entries(chat.reads).filter(([id]) => id !== me.id).map(([, seq]) => seq));
  const mineRead = chat.messages.findLast((m) => m.data.author.id === me.id && m.seq <= readByOthers)?.seq;

  return html`<section class="side" aria-label=${`${me.name}, ${role}`}>
    <div class="who">
      <h2>${me.name}</h2>
      <span>${role}, ${status === 'online' ? 'connected' : cut ? 'no connection' : 'no connection, trying again'}</span>
      <button
        class="quiet"
        onClick=${() => {
          if (cut) live.current?.resume();
          else live.current?.pause();
          setCut(!cut);
        }}
      >
        ${cut ? 'Connect again' : 'Cut the connection'}
      </button>
    </div>
    <div class="said" ref=${list} onScroll=${(/** @type {any} */ e) => (atEnd.current = e.target.scrollHeight - e.target.scrollTop - e.target.clientHeight < 80)}>
      ${chat.messages.map((m) => html`<${Line} key=${m.seq} message=${m} me=${me} read=${m.seq === mineRead} onPick=${onPick} onDelete=${() => command('DELETE', `${base}/messages/${m.data.messageId}`)} />`)}
      ${chat.sending.map((m) => html`<div key=${m.key} class="line mine"><p class="by">sending …</p><p class="text">${m.text}</p></div>`)}
      ${chat.runs.filter((r) => r.draft).map((r) => html`<div key=${r.id} class="line"><p class="by">${nameOf(r.agent)}</p><p class="text">${r.draft}<span class="caret"></span></p></div>`)}
    </div>
    ${chat.held.length > 0 && html`<div class="asks" tabindex="0" aria-label="Waiting for a decision">${chat.held.map((h) => html`<${Held} key=${h.callId} held=${h} role=${role} decide=${(/** @type {string} */ decision) => command('POST', `${base}/calls/${h.callId}/decision`, { decision })} />`)}</div>`}
    <div class="busyline" aria-live="polite">
      ${problem || (typing.length > 0 ? `${typing.map(([name]) => name).join(', ')} is typing …` : chat.runs.length > 0 ? `${chat.runs.map((r) => nameOf(r.agent)).join(' and ')} ${chat.runs.length > 1 ? 'are' : 'is'} at work …` : '')}
      ${chat.runs.length > 0 && !problem && html`<button class="quiet" onClick=${() => chat.runs.forEach((r) => command('POST', `${base}/runs/${r.id}/cancel`))}>Stop</button>`}
    </div>
    ${(tries.length > 0 || extra) && html`<div class="tries">${tries.map((t) => html`<button key=${t} onClick=${() => say(t)}>${t}</button>`)}${extra}</div>`}
    <form
      onSubmit=${(/** @type {SubmitEvent} */ e) => {
        e.preventDefault();
        say(text);
        setText('');
      }}
    >
      <input
        id=${`say-${me.id}`}
        type="text"
        autocomplete="off"
        aria-label=${`Message as ${me.name}`}
        placeholder=${`Write as ${me.name}`}
        value=${text}
        onInput=${(/** @type {any} */ e) => {
          setText(e.target.value);
          if (Date.now() - typedAt.current > 1_500) {
            typedAt.current = Date.now();
            live.current?.typing(stream);
          }
        }}
      />
      <button class="main">Send</button>
    </form>
    <label class="option"><input id=${`vanish-${me.id}`} type="checkbox" checked=${vanish} onChange=${(/** @type {any} */ e) => setVanish(e.target.checked)} /> disappears after 10 seconds</label>
  </section>`;
}

/** Something the agent may not do without a person. @param {{ held: Held, role: string, decide: (decision: string) => void }} props */
function Held({ held, role, decide }) {
  return html`<div class="held">
    <b>${held.summary}</b>
    ${
      role === 'operator'
        ? html`<p>${held.why} The agent asked for it, on behalf of the customer.</p>
            <div>
              <button class="main" onClick=${() => decide('approved')}>Approve</button>
              <button onClick=${() => decide('denied')}>Deny</button>
            </div>`
        : html`<p>A person has to approve this. You can go on writing in the meantime.</p>
            <div><button onClick=${() => decide('withdrawn')}>Take it back</button></div>`
    }
  </div>`;
}

/** @param {{ message: Message, me: { id: string }, read: boolean, onPick: (id: string) => void, onDelete: () => void }} props */
function Line({ message, me, read, onPick, onDelete }) {
  const { author, text, expiresAt } = message.data;
  const mine = author.id === me.id;
  const left = expiresAt ? Math.max(0, Math.ceil((Date.parse(expiresAt) - Date.now()) / 1_000)) : 0;
  const by = author.kind === 'system' ? '' : [mine ? '' : author.name, new Date(message.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), read ? 'read' : '', text !== null && left > 0 ? `gone in ${left} s` : ''].filter(Boolean).join(', ');
  return html`<div class=${`line ${mine ? 'mine' : ''} ${author.kind === 'system' ? 'note' : ''} ${text === null ? 'gone' : ''}`}>
    ${by && html`<p class="by">${by} ${mine && text !== null && html`<button class="quiet" onClick=${onDelete}>Delete</button>`}</p>`}
    <button class="text" title="Show what came of this" onClick=${() => message.id && onPick(message.id)}>${text ?? (expiresAt ? 'This message has disappeared.' : 'This message was deleted.')}</button>
  </div>`;
}
