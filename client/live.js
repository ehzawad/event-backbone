/**
 * @typedef {{ op: 'event', stream: string, seq: number, id: string, type: string, at: string, actor: string, data: any }} EventFrame
 * @typedef {{ stream: string, kind: string, data: any }} SignalFrame
 * @typedef {{
 *   onEvent: (event: EventFrame) => void,
 *   onSignal?: (signal: SignalFrame) => void,
 *   onReset?: () => void,
 *   onEnd?: () => void,
 * }} Handlers
 * @typedef {'connecting' | 'online' | 'offline'} Status
 */

/** The server sends something at least every 20 seconds. After this much silence the line is dead. */
const SILENCE_MS = 45_000;
/** A line that held for this long was a good one. If one breaks sooner, wait longer before the next attempt. */
const STABLE_MS = 5_000;

/**
 * Follows streams over one WebSocket, and keeps following: it reconnects, goes on exactly where it was, and delivers
 * every event once and in order.
 */
export class LiveClient {
  #url;
  #token;
  #onStatus;
  #onAdded;
  /** @type {Map<string, Handlers & { seq: number, id: string | undefined }>} */
  #streams = new Map();
  /** @type {WebSocket | undefined} */
  #socket;
  #ready = false;
  #readyAt = 0;
  #paused = false;
  #closed = false;
  #failures = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  #watchdog;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  #retry;
  /** Do not wait for the next attempt when the network comes back. */
  #backOnline = () => {
    if (this.#retry) this.#connect();
  };

  /** @param {{ url: string, token: string, onStatus?: (status: Status) => void, onAdded?: (stream: string) => void }} options */
  constructor({ url, token, onStatus = () => {}, onAdded = () => {} }) {
    this.#url = url;
    this.#token = token;
    this.#onStatus = onStatus;
    this.#onAdded = onAdded;
    this.#connect();
    globalThis.addEventListener?.('online', this.#backOnline);
  }

  /**
   * Delivers everything after position `after`: `seq` and `lastEventId` of a page that was just loaded. Calling it
   * again for the same stream, with a page that was loaded again, starts over from there.
   * @param {string} stream @param {{ after: number, afterId?: string }} from @param {Handlers} handlers
   */
  follow(stream, from, handlers) {
    const again = this.#streams.has(stream);
    this.#streams.set(stream, { ...handlers, seq: from.after, id: from.afterId });
    if (this.#ready) this.#ask(stream, again);
  }

  /** @param {string} stream */
  unfollow(stream) {
    this.#streams.delete(stream);
    if (this.#ready) this.#send({ op: 'unfollow', stream });
  }

  /** @param {string} stream */
  typing(stream) {
    if (this.#ready) this.#send({ op: 'typing', stream });
  }

  /** Hangs up, for example while the app is in the background. Nothing is missed: `resume` goes on where it was. */
  pause() {
    this.#paused = true;
    this.#forgetTimers();
    this.#socket?.close();
  }

  resume() {
    if (!this.#paused || this.#closed) return;
    this.#paused = false;
    this.#connect();
  }

  close() {
    this.#closed = true;
    this.#streams.clear();
    this.#forgetTimers();
    globalThis.removeEventListener?.('online', this.#backOnline);
    this.#socket?.close();
  }

  #forgetTimers() {
    clearTimeout(this.#watchdog);
    clearTimeout(this.#retry);
    this.#retry = undefined;
  }

  #connect() {
    this.#forgetTimers();
    this.#ready = false;
    this.#onStatus('connecting');
    const socket = new WebSocket(this.#url);
    this.#socket = socket;
    this.#listen(socket);
    socket.onopen = () => socket.send(JSON.stringify({ op: 'auth', token: this.#token }));
    socket.onmessage = (message) => {
      if (this.#socket !== socket || this.#paused || this.#closed) return;
      this.#listen(socket);
      this.#receive(JSON.parse(String(message.data)));
    };
    socket.onclose = () => {
      if (this.#socket !== socket) return;
      if (this.#ready && Date.now() - this.#readyAt > STABLE_MS) this.#failures = 0;
      this.#ready = false;
      this.#forgetTimers();
      if (this.#closed) return;
      this.#onStatus('offline');
      if (this.#paused) return;
      // Spread out, so that a restarted server does not get everybody back in the same second.
      const wait = Math.min(10_000, 200 * 2 ** this.#failures++) * (0.5 + Math.random() / 2);
      this.#retry = setTimeout(() => this.#connect(), wait);
    };
  }

  /** @param {WebSocket} socket */
  #listen(socket) {
    clearTimeout(this.#watchdog);
    this.#watchdog = setTimeout(() => {
      // Closing a dead line can take long. Do not wait for it.
      socket.onclose?.(/** @type {any} */ (undefined));
      socket.close();
    }, SILENCE_MS);
  }

  /** @param {any} frame */
  #receive(frame) {
    if (frame.op === 'ready') {
      this.#ready = true;
      this.#readyAt = Date.now();
      this.#onStatus('online');
      for (const stream of this.#streams.keys()) this.#ask(stream);
      return;
    }
    if (frame.op === 'added') return this.#onAdded(frame.stream);
    const entry = this.#streams.get(frame.stream);
    if (!entry) return;
    switch (frame.op) {
      case 'event':
      case 'hidden':
        if (frame.seq <= entry.seq) return;
        if (frame.seq !== entry.seq + 1) {
          // Something is missing in between. Ask again from the last event that is certain.
          return this.#ask(frame.stream, true);
        }
        entry.seq = frame.seq;
        entry.id = frame.id;
        if (frame.op === 'event') entry.onEvent(frame);
        return;
      case 'signal':
        return entry.onSignal?.(frame);
      case 'reset':
        this.#streams.delete(frame.stream);
        return entry.onReset?.();
      case 'ended':
        this.#streams.delete(frame.stream);
        return entry.onEnd?.();
    }
  }

  /** @param {string} stream @param {boolean} [again] the server is following it already, but from another position */
  #ask(stream, again = false) {
    if (again) this.#send({ op: 'unfollow', stream });
    const { seq, id } = /** @type {{ seq: number, id: string | undefined }} */ (this.#streams.get(stream));
    this.#send({ op: 'follow', stream, after: seq, ...(id ? { afterId: id } : {}) });
  }

  /** @param {object} frame */
  #send(frame) {
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(frame));
  }
}
