import { createApp, partsFrom, type Parts } from './app.ts';
import { readConfig, type Config } from './config.ts';
import { Backbone, createLogger, describe, type Logger } from './core/index.ts';
import { onStop } from './process.ts';

/** Handles events and carries out tasks. Start as many as you like, on as many machines as you like. */
export async function startWorker(config: Config, options: { parts?: Parts; logger?: Logger } = {}): Promise<Backbone> {
  const logger = options.logger ?? createLogger('worker');
  const { conversation: _, agents: __, ...app } = createApp(config, options.parts ?? partsFrom(config));
  const backbone = await Backbone.open({ url: config.DATABASE_URL, app, logger, connections: 12 });
  backbone.work();
  logger.info('ready');
  return backbone;
}

if (import.meta.main) {
  try {
    const worker = await startWorker(readConfig());
    onStop(() => worker.close(20_000));
  } catch (error) {
    console.error(describe(error));
    process.exit(1);
  }
}
