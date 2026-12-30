// A worker whose handler takes the whole process down when it meets a certain event. Started by consumers.test.ts.
import { Backbone, defineProjection, on } from '../../src/core/index.ts';
import { bank, deposited } from '../bank.ts';

const deadly = defineProjection({
  name: 'deadly',
  tables: ['history'],
  handlers: [
    on(deposited, async (event, { db }) => {
      if (event.data.note === 'poison') {
        // Long enough for the other loops to be in the middle of something harmless.
        await new Promise((resolve) => setTimeout(resolve, 20));
        process.kill(process.pid, 'SIGKILL');
      }
      // Harmless, but still at it when the process dies.
      if (event.data.note === 'slow') await new Promise((resolve) => setTimeout(resolve, 60));
      await db.query('insert into history (stream, seq, type) values ($1, $2, $3)', [event.stream, event.seq, event.type]);
    }),
  ],
});

const backbone = await Backbone.open({ url: process.argv[2]!, app: { ...bank, consumers: [deadly], tasks: [] } });
backbone.work({ consumers: 4 });
