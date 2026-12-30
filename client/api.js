/** The server gave a definite answer, and it was no. */
export class ApiError extends Error {
  /** @param {number} status @param {string} code @param {string} message */
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Busy, restarting, or something in between that got no answer itself. None of them says what became of the request. */
const ASK_AGAIN = new Set([408, 429, 502, 503, 504]);

/** Talks to the HTTP API. Works in browsers and in Node. */
export class ApiClient {
  #url;
  #token;

  /** @param {{ url: string, token: string }} options */
  constructor({ url, token }) {
    this.#url = url;
    this.#token = token;
  }

  /** @param {string} path @returns {Promise<any>} */
  get(path) {
    return this.#send('GET', path, { attempts: 6 });
  }

  /**
   * Sends a command and does not stop until there is an answer.
   *
   * No answer does not mean that nothing happened, so giving up would leave the question open, and asking again could
   * do it twice. The key solves both: it stays the same for every attempt, and the server recognises it. Make a new
   * key when a person starts a new action, not when a request is repeated.
   *
   * @param {'POST' | 'DELETE'} method @param {string} path @param {unknown} [body]
   * @param {{ key?: string, signal?: AbortSignal }} [options] @returns {Promise<any>}
   */
  command(method, path, body, { key = crypto.randomUUID(), signal } = {}) {
    return this.#send(method, path, { body, key, signal, attempts: Infinity });
  }

  /** @param {string} method @param {string} path @param {{ body?: unknown, key?: string, signal?: AbortSignal | undefined, attempts: number }} options */
  async #send(method, path, { body, key, signal, attempts }) {
    for (let attempt = 1; ; attempt++) {
      signal?.throwIfAborted();
      let wait = Math.min(5_000, 100 * 2 ** (attempt - 1)) * (0.5 + Math.random() / 2);
      try {
        const { response, body: answer } = await this.#once(method, path, body, key, signal);
        if (response.ok) return answer;
        if (!ASK_AGAIN.has(response.status) || attempt >= attempts) throw new ApiError(response.status, answer.error?.code ?? 'unknown', answer.error?.message ?? `HTTP ${response.status}`);
        wait = Math.max(wait, retryAfter(response));
      } catch (error) {
        if (error instanceof ApiError || signal?.aborted || attempt >= attempts) throw error;
        // The connection broke, before or after the server did its part.
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }

  /** @param {string} method @param {string} path @param {unknown} [body] @param {string} [key] @param {AbortSignal} [signal] */
  async #once(method, path, body, key, signal) {
    const response = await fetch(this.#url + path, {
      method,
      signal: signal ?? null,
      headers: { authorization: `Bearer ${this.#token}`, ...(key ? { 'idempotency-key': key, 'content-type': 'application/json' } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    try {
      return { response, body: text ? JSON.parse(text) : {} };
    } catch (error) {
      // Not from this API, but from something on the way. A refusal is a refusal. "OK" from a hotel's login page is not.
      if (response.ok) throw error;
      return { response, body: {} };
    }
  }
}

/** Milliseconds. The header holds either seconds or a date. @param {Response} response */
function retryAfter(response) {
  const value = response.headers.get('retry-after') ?? '';
  const ms = /^\d+$/.test(value) ? Number(value) * 1_000 : Date.parse(value) - Date.now();
  return ms > 0 ? ms : 0;
}
