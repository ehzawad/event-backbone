import { html } from 'htm/preact';

/** @typedef {{ id: string, stream: string, seq: number, type: string, actor: string, at: string, causationId: string | null }} Event */
/** @typedef {{ id: string, kind: string, status: string, attempt: number, causation_id: string | null, created_at: string }} Task */

const LANES = ['People', 'Agent', 'Outside world', 'Money'];
const [PEOPLE, AGENT, OUTSIDE, MONEY] = [0, 1, 2, 3];

/** @type {Record<string, [lane: number, label: string]>} */
const EVENTS = {
  'conversation.created': [PEOPLE, 'new chat'],
  'conversation.member_added': [PEOPLE, 'joins'],
  'conversation.member_removed': [PEOPLE, 'leaves'],
  'message.deleted': [PEOPLE, 'gone'],
  'tool.decided': [PEOPLE, 'decides'],
  'agent.run_started': [AGENT, 'starts'],
  'agent.step_requested': [AGENT, 'thinks'],
  'agent.step_completed': [AGENT, 'answers'],
  'agent.step_discarded': [AGENT, 'discards'],
  'agent.run_finished': [AGENT, 'finished'],
  'agent.paused': [AGENT, 'pauses'],
  'tool.called': [AGENT, 'tool call'],
  'tool.held': [AGENT, 'must ask'],
  'tool.started': [AGENT, 'begins'],
  'tool.finished': [AGENT, 'result'],
  'payment.created': [MONEY, 'payment'],
  'payment.delayed': [MONEY, 'unclear'],
  'payment.succeeded': [MONEY, 'paid'],
  'payment.failed': [MONEY, 'declined'],
  'payment.refund_requested': [MONEY, 'refund'],
  'payment.refund_delayed': [MONEY, 'unclear'],
  'payment.refund_succeeded': [MONEY, 'refunded'],
  'payment.refund_failed': [MONEY, 'sent back'],
};
/** @type {Record<string, string>} */
const TASKS = { 'agent.think': 'model', 'agent.act': 'tool', 'agent.act_once': 'mail', 'payment.charge': 'bank', 'payment.refund': 'bank', 'webhook.deliver': 'webhook' };

/** @param {Event} e @returns {[number, string]} */
function place(e) {
  if (e.type === 'message.posted') return [PEOPLE, e.actor.startsWith('user/') ? 'writes' : e.actor === 'system/receipts' ? 'is told' : 'reads'];
  return EVENTS[e.type] ?? [AGENT, e.type];
}

// Between two stops: as much as there is room for, but no less than the longest label needs.
const [NEAR, FAR] = [58, 92];
const ROW = 58;
const TOP = 52;

/**
 * One request as a route: every stop is something that was stored, and every line leads from a cause to its effect.
 * @param {{ story: { events: Event[], tasks: Task[] } | undefined, width: number }} props
 */
export function RouteMap({ story, width }) {
  const height = TOP + ROW * 3 + 44;
  const stops = [
    ...(story?.events ?? []).map((e) => ({ id: e.id, cause: e.causationId, at: Date.parse(e.at), lane: place(e)[0], label: place(e)[1], task: false, busy: false, attempts: 1 })),
    ...(story?.tasks ?? [])
      .filter((t) => TASKS[t.kind])
      .map((t) => ({ id: t.id, cause: t.causation_id, at: Date.parse(t.created_at), lane: OUTSIDE, label: TASKS[t.kind] ?? t.kind, task: true, busy: t.status === 'ready' || t.status === 'running', attempts: t.attempt })),
  ].sort((a, b) => a.at - b.at);
  // Several events of one decision share their time; keep the cause to the left of its effect.
  const step = Math.min(FAR, Math.max(NEAR, (width - 20) / Math.max(1, stops.length)));
  const placed = new Map(stops.map((s, i) => [s.id, { ...s, x: 32 + i * step, y: TOP + s.lane * ROW }]));
  const all = [...placed.values()];
  const start = all[0]?.at ?? 0;
  const full = Math.max(width, 64 + (all.length - 1) * step);

  const ways = all.map((s, i) => {
    // Events of one decision come from the same cause; draw them as a chain, which is how they happened.
    const before = all[i - 1];
    const from = before && !before.task && !s.task && before.cause === s.cause ? before : s.cause ? placed.get(s.cause) : undefined;
    if (!from || from.x >= s.x) return null;
    const r = Math.min(16, Math.abs(s.y - from.y) / 2);
    const down = s.y > from.y ? 1 : -1;
    // Half-way between two stops, where no label is in the way.
    const turn = s.x - step / 2;
    return from.y === s.y ? `M${from.x} ${from.y}H${s.x}` : `M${from.x} ${from.y}H${turn - r}Q${turn} ${from.y} ${turn} ${from.y + r * down}V${s.y - r * down}Q${turn} ${s.y} ${turn + r} ${s.y}H${s.x}`;
  });

  return html`<svg width=${full} height=${height} viewBox=${`0 0 ${full} ${height}`} role="img" aria-label=${`Route of the request with ${all.length} stops`}>
    ${LANES.map((name, i) => html`<line key=${name} class="lane" x1="0" x2=${full} y1=${TOP + i * ROW} y2=${TOP + i * ROW} />`)}
    ${ways.map((d, i) => d && html`<path key=${all[i]?.id} class="way" d=${d} />`)}
    ${all.map(
      (s) => html`<g key=${s.id}>
        <text class="time" x=${s.x} y="16" text-anchor="middle">${span(s.at - start)}</text>
        ${s.task ? html`<rect class=${`stop task ${s.busy ? 'busy' : ''}`} x=${s.x - 11} y=${s.y - 11} width="22" height="22" rx="4" />` : html`<circle class="stop" cx=${s.x} cy=${s.y} r="9" />`}
        ${s.attempts > 1 && html`<text class="again" x=${s.x} y=${s.y + 4.5} text-anchor="middle">${s.attempts}×</text>`}
        <text class="label" x=${s.x} y=${s.y + 27} text-anchor="middle">${s.label}</text>
      </g>`,
    )}
  </svg>`;
}

/** The names of the lanes, which stay in place while the map scrolls. */
export function LaneNames() {
  return html`<ul class="lanes">${LANES.map((name, i) => html`<li key=${name} style=${`top:${TOP + i * ROW - 11}px`}>${name}</li>`)}</ul>`;
}

/** @param {number} ms */
export function span(ms) {
  return ms < 1_000 ? `${Math.round(ms)} ms` : ms < 60_000 ? `${(ms / 1_000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`;
}
