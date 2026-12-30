import type { Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';
import { describe, type Backbone, type Follower, type LiveFrame, type StoredEvent, type Viewer } from '../core/index.ts';
import { readToken } from './auth.ts';

const incoming = z.discriminatedUnion('op', [
  /** Has to come first. The token is not in the address, because addresses end up in logs. */
  z.object({ op: z.literal('auth'), token: z.string() }),
  /** Send me everything in this stream after `after`. `afterId` is the id of the event I have there. */
  z.object({ op: z.literal('follow'), stream: z.string().max(200), after: z.number().int().min(0), afterId: z.uuid().optional() }),
  z.object({ op: z.literal('unfollow'), stream: z.string().max(200) }),
  z.object({ op: z.literal('typing'), stream: z.string().max(200) }),
]);

export type ServerFrame =
  | LiveFrame
  | { op: 'ready'; user: Viewer }
  /** You are part of a conversation you may not know of yet. */
  | { op: 'added'; stream: string }
  /** Nothing new, but the line is alive. A browser cannot see WebSocket pings, so this one is meant for it. */
  | { op: 'beat' };

const BEAT_MS = 20_000;
const MAX_FOLLOWED = 200;
const MAX_BUFFERED = 1_000_000;
/** Somebody who does not read what they ask for is cut off at this point. They can come back and go on from there. */
const MAX_UNREAD = 16_000_000;
const MAX_CONNECTIONS = 20;
/** What a client may send: enough at once to follow everything again after a reconnect, then this many a second. */
const BURST = MAX_FOLLOWED + 50;
const FRAMES_PER_SECOND = 50;

/** Who is connected to this process. */
export class LiveServer {
  // `closeTimeout`: how long to wait for the other side to say goodbye. It is not in the type definitions yet.
  readonly #sockets = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024, ...{ closeTimeout: 1_000 } });
  readonly #byUser = new Map<string, Set<Connection>>();
  readonly #beat: NodeJS.Timeout;

  constructor(server: Server, backbone: Backbone, options: { authSecret: string }) {
    server.on('upgrade', (request, socket, head) => {
      socket.on('error', () => {});
      if (request.url !== '/v1/live') return void socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
      this.#sockets.handleUpgrade(request, socket, head, (ws) => new Connection(ws, backbone, options.authSecret, this.#byUser));
    });
    backbone.live.onEvent((event) => this.#introduce(event));
    this.#beat = setInterval(() => {
      for (const connections of this.#byUser.values()) for (const c of connections) c.beat();
    }, BEAT_MS);
  }

  /** Tells people about conversations they have just become part of. They could not follow what they do not know of. */
  #introduce(event: StoredEvent): void {
    const data = event.data as { id: string; members: { id: string }[] };
    const people = event.type === 'conversation.created' ? data.members.map((m) => m.id) : event.type === 'conversation.member_added' ? [data.id] : [];
    for (const id of people) for (const c of this.#byUser.get(id) ?? []) c.send({ op: 'added', stream: event.stream });
  }

  close(): void {
    clearInterval(this.#beat);
    for (const ws of this.#sockets.clients) ws.close(1001, 'restarting');
    this.#sockets.close();
  }
}

class Connection {
  readonly #ws: WebSocket;
  readonly #backbone: Backbone;
  readonly #byUser: Map<string, Set<Connection>>;
  /** What it follows. A symbol stands for one that is still being set up. */
  readonly #following = new Map<string, Follower | symbol>();
  #viewer: Viewer | undefined;
  #flushed: Promise<void> = Promise.resolve();
  #alive = true;
  #expiry: NodeJS.Timeout;
  #allowance = BURST;
  #heardAt = Date.now();

  constructor(ws: WebSocket, backbone: Backbone, authSecret: string, byUser: Map<string, Set<Connection>>) {
    this.#ws = ws;
    this.#backbone = backbone;
    this.#byUser = byUser;
    this.#expiry = setTimeout(() => ws.close(4401, 'not signed in'), 5_000);
    ws.on('pong', () => (this.#alive = true));
    ws.on('error', () => {});
    ws.on('close', () => this.#gone());
    ws.on('message', (data) => {
      const now = Date.now();
      this.#allowance = Math.min(BURST, this.#allowance + ((now - this.#heardAt) / 1_000) * FRAMES_PER_SECOND) - 1;
      this.#heardAt = now;
      if (this.#allowance < 0) return ws.close(4429, 'too many frames');
      let frame;
      try {
        frame = incoming.parse(JSON.parse((data as Buffer).toString()));
      } catch {
        return ws.close(4400, 'not a frame I know');
      }
      this.#receive(frame, authSecret).catch((error: unknown) => {
        backbone.logger.warn('live connection failed', { error: describe(error) });
        // It comes back and resumes where it was.
        ws.close(1011, 'try again');
      });
    });
  }

  async #receive(frame: z.infer<typeof incoming>, authSecret: string): Promise<void> {
    if (frame.op === 'auth') {
      const user = readToken(authSecret, frame.token);
      if (!user || (this.#viewer && this.#viewer.id !== user.id)) return this.#ws.close(4401, 'not signed in');
      const { exp, ...viewer } = user;
      this.#viewer = viewer;
      clearTimeout(this.#expiry);
      this.#expiry = setTimeout(() => this.#ws.close(4401, 'token expired'), Math.min(exp - Date.now(), 2 ** 31 - 1));
      const mine = this.#byUser.get(viewer.id) ?? new Set();
      if (mine.size >= MAX_CONNECTIONS && !mine.has(this)) return this.#ws.close(4429, 'too many connections');
      this.#byUser.set(viewer.id, mine.add(this));
      return this.send({ op: 'ready', user: viewer });
    }
    const viewer = this.#viewer;
    if (!viewer) return this.#ws.close(4401, 'not signed in');

    if (frame.op === 'follow') {
      if (this.#following.has(frame.stream)) return;
      if (this.#following.size >= MAX_FOLLOWED) return this.#ws.close(4400, 'following too much');
      const ticket = Symbol('starting');
      this.#following.set(frame.stream, ticket);
      const follower = await this.#backbone.live.follow(frame.stream, viewer, frame, {
        send: (out) => {
          if (out.op === 'ended' || out.op === 'reset') this.#following.delete(frame.stream);
          this.send(out);
        },
        keepingUp: () => this.#ws.bufferedAmount < MAX_BUFFERED,
        drained: () => this.#flushed,
      });
      if (!follower) return;
      // While we were looking it may have closed, let go, or let go and asked again.
      if (this.#ws.readyState === this.#ws.OPEN && this.#following.get(frame.stream) === ticket) this.#following.set(frame.stream, follower);
      else follower.stop();
    } else if (frame.op === 'unfollow') {
      const follower = this.#following.get(frame.stream);
      this.#following.delete(frame.stream);
      if (typeof follower === 'object') follower.stop();
    } else if (typeof this.#following.get(frame.stream) === 'object') {
      // Following it is the proof that this person may be heard there.
      this.#backbone.wake.signal({ stream: frame.stream, kind: 'typing', data: { userId: viewer.id, name: viewer.name } });
    }
  }

  send(frame: ServerFrame): void {
    if (this.#ws.readyState !== this.#ws.OPEN) return;
    if (this.#ws.bufferedAmount > MAX_UNREAD) return this.#ws.terminate();
    this.#flushed = new Promise((resolve) => this.#ws.send(JSON.stringify(frame), () => resolve()));
  }

  /** A connection that is only half gone looks fine to both sides until somebody insists on an answer. */
  beat(): void {
    if (!this.#alive) return this.#ws.terminate();
    this.#alive = false;
    this.#ws.ping();
    this.send({ op: 'beat' });
  }

  #gone(): void {
    clearTimeout(this.#expiry);
    for (const f of this.#following.values()) if (typeof f === 'object') f.stop();
    this.#following.clear();
    if (!this.#viewer) return;
    const mine = this.#byUser.get(this.#viewer.id);
    mine?.delete(this);
    if (mine?.size === 0) this.#byUser.delete(this.#viewer.id);
  }
}
