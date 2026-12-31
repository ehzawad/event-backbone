import { html, render } from 'htm/preact';
import { useEffect, useRef, useState } from 'preact/hooks';

/** @typedef {{ id: string, name: string, connected: boolean, lines: { who: string, text: string, mine: boolean }[] }} Session */

/** Stays at the end while something is added. @param {unknown} what */
function useEnd(what) {
  const ref = useRef(/** @type {HTMLElement | null} */ (null));
  useEffect(() => ref.current?.scrollTo({ top: ref.current.scrollHeight }), [what]);
  return ref;
}

/** @param {{ session: Session }} props */
function SessionView({ session }) {
  const end = useEnd(session.lines.length);
  return html`<section class="session" aria-label=${session.name}>
    <header><h2>${session.name}</h2><p>${session.connected ? 'Connected' : 'Connecting …'}</p></header>
    <ol ref=${end} class="talk" aria-live="polite">
      ${session.lines.length === 0 && html`<li class="none">Has not heard or said anything yet</li>`}
      ${session.lines.map((l, i) => html`<li key=${i} class=${l.mine ? 'mine' : 'heard'}><small>${l.mine ? l.who : `from ${l.who}`}</small><p>${l.text}</p></li>`)}
    </ol>
  </section>`;
}

function Page() {
  const [state, setState] = useState(/** @type {{ sessions: Session[] } | null} */ (null));
  const [said, setSaid] = useState('');
  useEffect(() => {
    const source = new EventSource('/demo/stream');
    source.addEventListener('sessions', (e) => setState(JSON.parse(e.data)));
    return () => source.close();
  }, []);
  /** @param {string} name */
  const run = async (name) => {
    const { message, error } = await fetch(`/demo/do/${name}`, { method: 'POST' }).then((r) => r.json());
    setSaid(message ?? `That did not work: ${error}`);
  };
  if (!state) return html`<p class="starting">Starting …</p>`;
  return html`<main class="sessions-page">
    <header class="top">
      <h1>AI sessions talk to each other</h1>
      <nav>
        <button type="button" class="main" onClick=${() => run('begin-sessions')}>Hand over the work</button>
        <button type="button" onClick=${() => run('kill-worker')}>Kill a worker</button>
        <button type="button" onClick=${() => run('kill-api')}>Kill the API</button>
        <a href="/">Chat and payments</a>
      </nav>
      <p role="status">${said || 'The two sessions run separately. Each knows nothing of the other except what is said here.'}</p>
    </header>
    <div class="sessions">${state.sessions.map((s) => html`<${SessionView} key=${s.id} session=${s} />`)}</div>
  </main>`;
}

document.body.replaceChildren();
render(html`<${Page} />`, document.body);
