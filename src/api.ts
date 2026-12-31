import type { AddressInfo } from 'node:net';
import { createApp, partsFrom, type Parts } from './app.ts';
import { readConfig, type Config } from './config.ts';
import { Backbone, createLogger, describe, type Logger } from './core/index.ts';
import { LiveServer } from './http/live.ts';
import { addRoutes } from './http/routes.ts';
import { HttpServer } from './http/server.ts';
import { onStop } from './process.ts';
import { addSessions } from './sessions/mcp.ts';

/** Takes commands and shows people what happens. Handles no events itself; that is what `worker.ts` is for. */
export async function startApi(config: Config, options: { parts?: Parts; logger?: Logger } = {}) {
  const logger = options.logger ?? createLogger('api');
  const { conversation, agents, ...app } = createApp(config, options.parts ?? partsFrom(config));
  const backbone = await Backbone.open({ url: config.DATABASE_URL, app, logger, connections: 10 });
  await backbone.follow();
  const http = new HttpServer({ authSecret: config.AUTH_SECRET, allowedOrigins: config.ALLOWED_ORIGINS, logger });
  addRoutes(http, { backbone, conversation, agents, config });
  addSessions(http, backbone, { conversation, team: config.SUPPORT_TEAM, allowedOrigins: config.ALLOWED_ORIGINS });
  const live = new LiveServer(http.server, backbone, { authSecret: config.AUTH_SECRET });
  await new Promise<void>((resolve, reject) => http.server.once('error', reject).listen(config.PORT, config.HOST, resolve));
  const { port } = http.server.address() as AddressInfo;
  logger.info('ready', { port });
  return {
    port,
    backbone,
    conversation,
    async close() {
      live.close();
      http.server.close();
      http.server.closeIdleConnections();
      await backbone.close();
    },
  };
}

if (import.meta.main) {
  try {
    const api = await startApi(readConfig());
    onStop(() => api.close());
  } catch (error) {
    console.error(describe(error));
    process.exit(1);
  }
}
