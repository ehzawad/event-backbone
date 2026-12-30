/** One JSON object per line on stdout. Never pass event data in: logs outlive deleted messages. */
export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export function createLogger(process: string, write: (line: string) => void = console.log): Logger {
  const log = (level: string) => (message: string, fields: Record<string, unknown> = {}) =>
    write(JSON.stringify({ at: new Date().toISOString(), level, process, message, ...fields }));
  return { info: log('info'), warn: log('warn'), error: log('error') };
}

export const silent: Logger = { info() {}, warn() {}, error() {} };

export function describe(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return text.length > 500 ? `${text.slice(0, 500)}…` : text;
}
