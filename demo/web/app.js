import { html, render } from 'htm/preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { ApiClient } from 'client/api.js';
import { ChatView } from './chat.js';
import { LaneNames, RouteMap, span } from './map.js';

/** @typedef {{ id: string, stream: string, seq: number, type: string, actor: string, at: string, correlationId: string, causationId: string | null }} Outline */

const euro = new Intl.NumberFormat('en', { style: 'currency', currency: 'EUR' });

/** @type {[action: string, label: string][]} */
const BREAK = [
  ['kill-worker', 'Kill a worker'],
  ['freeze-worker', 'Freeze a worker'],
  ['kill-api', 'Kill the API'],
  ['cut-database', 'Cut all database connections'],
];

/** @param {{ session: any }} props */
function App({ session }) {
  const [log, setLog] = useState(/** @type {Outline[]} */ ([]));
  const [state, setState] = useState(/** @type {any} */ (null));
  const [picked, setPicked] = useState(/** @type {string | null} */ (null));
  const [story, setStory] = useState(/** @type {any} */ (undefined));
  const [told, setTold] = useState('Pick something to break, then use the chat. Nothing should get lost, and nothing should happen twice.');
  const [twice, setTwice] = useState(false);
  const [width, setWidth] = useState(900);
  const mapBox = useRef(/** @type {HTMLDivElement | null} */ (null));

  useEffect(() => {
    const source = new EventSource('/demo/stream');
    source.addEventListener('recent', (e) => {
      const recent = /** @type {Outline[]} */ (JSON.parse(e.data));
      setLog(recent);
      setPicked((now) => now ?? recent.findLast((x) => x.causationId?.startsWith('request/'))?.correlationId ?? null);
    });
    source.addEventListener('log', (e) => {
      const event = /** @type {Outline} */ (JSON.parse(e.data));
      setLog((all) => [...all, event].slice(-400));
      // Follow whatever a person has just started.
      if (event.causationId?.startsWith('request/') && event.actor.startsWith('user/')) setPicked(event.correlationId);
    });
    source.addEventListener('state', (e) => setState(JSON.parse(e.data)));
    return () => source.close();
  }, []);

  // The story of the picked request, read again while it is still being written.
  const mine = log.filter((e) => e.correlationId === picked).length;
  useEffect(() => {
    if (!picked) return;
    let done = false;
    const read = async () => {
      const response = await fetch(`/demo/trace/${picked}`).catch(() => undefined);
      if (!response?.ok || done) return;
      const now = await response.json();
      setStory(now);
      if (now.tasks.some((/** @type {any} */ t) => t.status === 'ready' || t.status === 'running')) setTimeout(() => done || read(), 500);
    };
    const timer = setTimeout(read, 40);
    return () => {
      done = true;
      clearTimeout(timer);
    };
  }, [picked, mine]);

  useEffect(() => {
    const box = mapBox.current;
    if (!box) return;
    const watch = new ResizeObserver(() => setWidth(box.clientWidth));
    watch.observe(box);
    return () => watch.disconnect();
  }, []);
  // Keep the newest stop in view.
  useEffect(() => {
    mapBox.current?.scrollTo({ left: mapBox.current.scrollWidth, behavior: 'smooth' });
  }, [story?.events.length, story?.tasks.length]);

  const pickEvent = useCallback((/** @type {string} */ id) => setPicked((now) => log.find((e) => e.id === id)?.correlationId ?? now), [log]);

  /** @param {string} action @param {boolean} [on] */
  async function act(action, on = true) {
    const response = await fetch(`/demo/do/${action}?on=${on}`, { method: 'POST' });
    setTold((await response.json()).message);
  }

  const ava = useMemo(() => new ApiClient({ url: session.apiUrl, token: session.people.ava.token }), [session]);
  function pay() {
    const order = { amount: 8_000, currency: 'EUR', description: `Order ${1043 + Math.floor(Math.random() * 900)}`, conversationId: session.conversationId };
    const key = crypto.randomUUID();
    for (let copy = 0; copy < (twice ? 2 : 1); copy++) ava.command('POST', '/v1/payments', order, { key }).catch((error) => setTold(error.message));
  }

  const events = story?.events ?? [];
  const length = events.length > 1 ? Date.parse(events.at(-1).at) - Date.parse(events[0].at) : 0;
  const books = state?.books;
  const agree = books && books.ours === books.provider;

  return html`<div class="top">
      <div class="head">
        <h1>Event backbone</h1>
        <p>${events.length > 1 ? `This request has made ${events.length + story.tasks.length} stops in ${span(length)}.` : 'Write something as Ava and see where it goes.'}</p>
        <ul class="processes">
          ${(state?.processes ?? []).map((/** @type {any} */ p) => html`<li key=${p.name} class=${p.state === 'running' ? '' : 'away'}>${p.name}${p.state === 'running' ? '' : `, ${p.state}`}</li>`)}
          ${state?.databaseDown && html`<li class="away">database, no answer</li>`}
        </ul>
      </div>
      <div class="chart"><${LaneNames} /><div class="map" ref=${mapBox}><${RouteMap} story=${story} width=${width} /></div></div>
    </div>
    <main>
      <${ChatView}
        me=${session.people.ava}
        role="customer"
        apiUrl=${session.apiUrl}
        conversationId=${session.conversationId}
        twice=${twice}
        onPick=${pickEvent}
        tries=${['Please refund €30', 'Refund everything', 'Send me the receipt']}
        extra=${html`<button onClick=${pay}>Pay €80</button>`}
      />
      <${ChatView} me=${session.people.omar} role="operator" apiUrl=${session.apiUrl} conversationId=${session.conversationId} twice=${twice} onPick=${pickEvent} tries=${[]} />
      <section class="room" aria-label="Engine room">
        <div class="who">
          <h2>Break something</h2>
          <span>${session.model === 'scripted' ? 'The assistant is a script, not an AI' : `The assistant is ${session.model}`}</span>
        </div>
        <div class="break">
          ${BREAK.map(([action, label]) => html`<button key=${action} onClick=${() => act(action)}>${label}</button>`)}
          <button aria-pressed=${state?.faults?.loseAnswers ?? false} onClick=${() => act('lose-answers', !state?.faults?.loseAnswers)}>Bank loses its answers</button>
          <button aria-pressed=${state?.faults?.down ?? false} onClick=${() => act('provider-down', !state?.faults?.down)}>Bank is down</button>
          <button onClick=${() => act('bank-returns')}>Bank sends a refund back</button>
          <button
            aria-pressed=${twice}
            onClick=${() => {
              setTwice(!twice);
              setTold(twice ? 'Every request goes out only once now.' : 'Every request now goes out twice at the same moment, as if an impatient person had double-clicked. It still counts once.');
            }}
          >
            Send everything twice
          </button>
        </div>
        <p class="told" aria-live="polite">${told}</p>
        <dl class="figures">
          <div><dt>Our books</dt><dd class=${agree ? '' : 'differ'}>${books ? euro.format(books.ours / 100) : '–'}</dd></div>
          <div><dt>The bank’s books</dt><dd class=${agree ? '' : 'differ'}>${books ? euro.format(books.provider / 100) : '–'}</dd></div>
          <div><dt>Not done yet</dt><dd>${state?.unfinished ?? '–'}</dd></div>
        </dl>
        <div class="log" aria-label="Log, newest first">
          ${log
            .slice(-150)
            .reverse()
            .map(
              (e) => html`<button key=${e.id} class=${e.correlationId === picked ? 'here' : ''} onClick=${() => setPicked(e.correlationId)}>
                <span>${new Date(e.at).toLocaleTimeString([], { hour12: false })}</span><span>${e.type.replace(/[._]/g, '$&\u200b')}</span><span>${e.stream.split('/')[0]} ${e.seq}</span>
              </button>`,
            )}
        </div>
      </section>
    </main>`;
}

const response = await fetch('/demo/session');
document.body.textContent = '';
render(html`<${App} session=${await response.json()} />`, document.body);
