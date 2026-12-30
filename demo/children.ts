import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export interface ChildInfo {
  name: string;
  state: 'running' | 'frozen' | 'restarting';
  pid: number | undefined;
  restarts: number;
}

/** A hung process looks alive from outside. After this much silence it is replaced. */
const SILENCE_MS = 15_000;

/** Keeps one process running: starts it again when it dies, and replaces it when it hangs. */
export class Child {
  readonly name: string;
  readonly #script: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #print: (line: string) => void;
  #process!: ChildProcess;
  #state: ChildInfo['state'] = 'running';
  #restarts = 0;
  #heard = Date.now();
  #stopping = false;

  constructor(name: string, script: string, env: NodeJS.ProcessEnv, print: (line: string) => void) {
    this.name = name;
    this.#script = fileURLToPath(new URL(script, import.meta.url));
    this.#env = env;
    this.#print = print;
    this.#start();
    setInterval(() => {
      if (Date.now() - this.#heard > SILENCE_MS && !this.#stopping) {
        this.#print(`${this.name} has not been heard from for ${SILENCE_MS / 1_000} s: replacing it`);
        this.kill();
      }
    }, 1_000).unref();
  }

  get info(): ChildInfo {
    return { name: this.name, state: this.#state, pid: this.#process.pid, restarts: this.#restarts };
  }

  #start(): void {
    this.#heard = Date.now();
    const child = spawn(process.execPath, [this.#script], { env: this.#env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    this.#process = child;
    child.on('message', () => (this.#heard = Date.now()));
    child.once('spawn', () => (this.#state = 'running'));
    for (const stream of [child.stdout!, child.stderr!]) createInterface(stream).on('line', (line) => this.#print(this.#readable(line)));
    child.once('exit', (code, signal) => {
      if (this.#stopping) return;
      this.#state = 'restarting';
      this.#restarts++;
      this.#print(`${this.name} ended (${signal ?? `exit code ${code}`}), starting it again`);
      setTimeout(() => this.#stopping || this.#start(), 1_000);
    });
  }

  #readable(line: string): string {
    try {
      const { at: _, level, process: __, message, ...rest } = JSON.parse(line) as Record<string, string>;
      if (level === 'info' && !process.env.VERBOSE) return '';
      const details = Object.entries(rest).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`);
      return `${this.name}  ${message}  ${details.join(' ')}`;
    } catch {
      return `${this.name}  ${line}`;
    }
  }

  /** No goodbye, no cleaning up: as if somebody had pulled the plug. */
  kill(): void {
    this.#process.kill('SIGKILL');
  }

  /** Alive, but not doing anything any more: worse than dead, because nobody notices at first. */
  freeze(): void {
    this.#process.kill('SIGSTOP');
    this.#state = 'frozen';
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    if (this.#process.exitCode !== null || this.#process.signalCode !== null) return;
    const gone = new Promise((r) => this.#process.once('exit', r));
    this.#process.kill('SIGCONT');
    this.#process.kill('SIGTERM');
    const timer = setTimeout(() => this.#process.kill('SIGKILL'), 10_000);
    await gone;
    clearTimeout(timer);
  }
}
