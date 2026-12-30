import pg from 'pg';

// "Every event has a number that goes up, so I remember the last number I have seen and ask for what comes after it."
// Almost everybody builds it like this the first time. It loses events, seldom enough that no test ever shows it.
//
//   npm run example:cursor

const url = process.env.DATABASE_URL ?? 'postgres://backbone:backbone@127.0.0.1:54329/backbone';
// A corner of its own in the database, so that no table of yours can be hit by accident.
const schema = `example_cursor_${process.pid}`;
const [ann, ben, reader] = await Promise.all(Array.from({ length: 3 }, async () => {
  const client = new pg.Client({ connectionString: url, options: `-c search_path=${schema}` });
  await client.connect();
  return client;
})) as [pg.Client, pg.Client, pg.Client];
await reader.query(`create schema ${schema}`);
const say = (text: string) => console.log(`  ${text}`);

console.log('\nWith a bigserial column:');
await reader.query('create table naive_events (id bigserial primary key, text text)');
let cursor = 0;
const read = async () => {
  const { rows } = await reader.query<{ id: string; text: string }>('select id, text from naive_events where id > $1 order by id', [cursor]);
  cursor = Number(rows.at(-1)?.id ?? cursor);
  say(`the reader sees ${rows.length ? rows.map((r) => `#${r.id} "${r.text}"`).join(', ') : 'nothing new'} and remembers ${cursor}`);
};
await ann.query('begin');
await ann.query(`insert into naive_events (text) values ('Ann pays')`);
say('Ann’s transaction takes number 1 and is still busy with something else');
await ben.query(`insert into naive_events (text) values ('Ben pays')`);
say('Ben’s transaction takes number 2 and commits');
await read();
await ann.query('commit');
say('Ann commits');
await read();
say('Ann’s payment is in the table and no reader will ever see it.');

console.log('\nWith a counter that is locked until the commit, as in src/core/log.ts:');
await reader.query('create table counter (head bigint); insert into counter values (0); create table counted_events (id bigint primary key, text text)');
cursor = 0;
const append = async (who: pg.Client, text: string) => {
  const { rows } = await who.query<{ head: string }>('update counter set head = head + 1 returning head');
  await who.query('insert into counted_events values ($1, $2)', [rows[0]!.head, text]);
};
await ann.query('begin');
await append(ann, 'Ann pays');
say('Ann takes number 1 and is still busy');
await ben.query('begin');
const waiting = append(ben, 'Ben pays').then(() => ben.query('commit'));
say('Ben asks for a number and has to wait for Ann');
const count = async () => say(`the reader sees ${(await reader.query<{ id: string; text: string }>('select id, text from counted_events order by id')).rows.map((r) => `#${r.id} "${r.text}"`).join(', ') || 'nothing yet'}`);
await count();
await ann.query('commit');
await waiting;
say('Ann commits, then Ben');
await count();
await reader.query(`drop schema ${schema} cascade`);
console.log('\nThe price is that writers to the same partition queue up. That is why the log has 32 of them.\n');
await Promise.all([ann.end(), ben.end(), reader.end()]);
