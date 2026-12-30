-- THE LOG -------------------------------------------------------------------------------------------------------

-- Each partition is one ordered sequence; `head` is the offset of its newest event. The number of rows is the number
-- of partitions: it is a fact of the database, so that no two processes can disagree about it.
create table log_partitions (
  partition int primary key,
  head      bigint not null default 0
) with (fillfactor = 50);
insert into log_partitions (partition) select generate_series(0, 31);

-- One row per entity: where it lives, how many events it has, and the state those events add up to.
create table streams (
  stream    text   primary key,
  partition int    not null references log_partitions,
  seq       bigint not null,
  state     jsonb  not null,
  -- Revision of the code that folded `state`. A lower one is folded again from the log; a higher one is off limits.
  state_rev int    not null
) with (fillfactor = 80);

create table events (
  partition      int         not null,
  "offset"       bigint      not null,
  id             uuid        not null unique,
  stream         text        not null,
  seq            bigint      not null,
  type           text        not null,
  v              int         not null,
  data           jsonb       not null,
  actor          text        not null,
  correlation_id text        not null,
  causation_id   text,
  hops           int         not null,
  at             timestamptz not null,
  primary key (partition, "offset"),
  unique (stream, seq)
);
create index events_correlation on events (correlation_id);

-- CONSUMERS -----------------------------------------------------------------------------------------------------

-- How far each consumer has read each partition. Everything a worker must check before it may move a cursor stands
-- on the cursor's own row, because that is the only row its lock protects.
create table cursors (
  consumer   text        not null,
  partition  int         not null references log_partitions,
  position   bigint      not null,
  revision   int         not null,
  touched_at timestamptz not null default now(),
  primary key (consumer, partition)
) with (fillfactor = 50);

-- Events a consumer could not handle, and every later event of the same stream, which has to wait its turn.
-- The first row of a stream is the one that failed; the others are only waiting.
create table parked_events (
  consumer        text        not null,
  partition       int         not null,
  "offset"        bigint      not null,
  stream          text        not null,
  attempts        int         not null default 0,
  next_attempt_at timestamptz not null default now(),
  dead            boolean     not null default false,
  last_error      text,
  parked_at       timestamptz not null default now(),
  primary key (consumer, partition, "offset")
);
create index parked_by_stream on parked_events (consumer, stream, "offset");

-- What each consumer is about to do. Written before the handler runs and in its own transaction, so that it survives
-- the death of the process: an event that kills every worker that touches it is recognised and set aside.
create table inflight (
  consumer      text    not null,
  partition     int     not null,
  -- New events and those that had been set aside are handled in turns. Each kind has its own note.
  parked        boolean not null,
  "offset"      bigint  not null,
  upto          bigint  not null,
  starts        int     not null,
  losses        int     not null default 0,
  careful_until bigint  not null default 0,
  primary key (consumer, partition, parked)
) with (fillfactor = 50);

-- TASKS ---------------------------------------------------------------------------------------------------------

-- Work that reaches outside the database, and timers.
create table tasks (
  id             uuid        primary key,
  kind           text        not null,
  scope          text,
  input          jsonb,
  status         text        not null default 'ready'
                 check (status in ('ready', 'running', 'done', 'failed', 'cancelled', 'lost', 'stuck')),
  run_at         timestamptz not null,
  attempt        int         not null default 0,
  lease_token    uuid,
  lease_until    timestamptz,
  output         jsonb,
  last_error     text,
  actor          text        not null,
  correlation_id text        not null,
  causation_id   text,
  hops           int         not null,
  created_at     timestamptz not null default now(),
  finished_at    timestamptz
) with (fillfactor = 70);
create index tasks_due         on tasks (kind, run_at)  where status = 'ready';
create index tasks_leased      on tasks (lease_until)   where status = 'running';
create index tasks_scope       on tasks (scope)         where status in ('ready', 'running');
create index tasks_correlation on tasks (correlation_id);
create index tasks_finished    on tasks (finished_at)   where finished_at is not null;
