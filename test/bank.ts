import { z } from 'zod';
import { defineEntity, defineEvent, defineProjection, on, reject } from '../src/core/index.ts';

// A toy domain for testing the core: accounts that must never be overdrawn.

export const opened = defineEvent('account.opened', z.object({ owner: z.string() }));
export const deposited = defineEvent('account.deposited', z.object({ amount: z.number().int().positive(), note: z.string().nullable() }), {
  scrub: (data) => ({ ...data, note: null }),
});
export const withdrawn = defineEvent('account.withdrawn', z.object({ amount: z.number().int().positive() }));
export const noteErased = defineEvent('account.note_erased', z.object({ seq: z.number().int() }), { scrubs: (data) => data.seq });

export interface AccountState {
  owner: string | null;
  balance: number;
  moves: number;
}

export const account = defineEntity({
  name: 'account',
  events: [opened, deposited, withdrawn, noteErased],
  initial: (): AccountState => ({ owner: null, balance: 0, moves: 0 }),
  evolve(state, event) {
    switch (event.type) {
      case 'account.opened':
        return { ...state, owner: event.data.owner };
      case 'account.deposited':
        return { ...state, balance: state.balance + event.data.amount, moves: state.moves + 1 };
      case 'account.withdrawn':
        return { ...state, balance: state.balance - event.data.amount, moves: state.moves + 1 };
      case 'account.note_erased':
        return state;
    }
  },
  commands: {
    open: (_state, input: { owner: string }) => [opened(input)],
    deposit: (_state, input: { amount: number; note?: string }) => [deposited({ amount: input.amount, note: input.note ?? null })],
    withdraw: (state, input: { amount: number }) => (input.amount > state.balance ? reject('insufficient_funds', `only ${state.balance} left`) : [withdrawn({ amount: input.amount })]),
    /** Several events from one command. */
    split: (_state, input: { parts: number[] }) => input.parts.map((amount) => deposited({ amount, note: null })),
    eraseNote: (_state, input: { seq: number }) => [noteErased(input)],
  },
  live: {
    admits: (state, viewer) => state.owner === viewer.id,
    view: (_state, event) => (event.type === 'account.withdrawn' ? undefined : event.data),
  },
});

export const historySql = `create table history (stream text not null, seq bigint not null, type text not null, primary key (stream, seq))`;

/** Writes every event down. Its primary key would catch anything handled twice; the gaps show anything handled never. */
export const history = defineProjection({
  name: 'history',
  tables: ['history'],
  handlers: [
    on([opened, deposited, withdrawn], async (event, { db }) => {
      await db.query('insert into history (stream, seq, type) values ($1, $2, $3)', [event.stream, event.seq, event.type]);
    }),
  ],
});

export const bank = { entities: [account], migrations: [{ name: 'test/history', sql: historySql }] };
