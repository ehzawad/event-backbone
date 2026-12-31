# Event backbone

An event-driven system that needs nothing but Node and Postgres. Four things run on it and work together: a chat, AI agents that take part in the chat, payments, and [AI sessions that run elsewhere](SESSIONS.md) and pass on their context to each other.

![The demo: two people chatting, and the route one request takes through the system](docs/demo.png)

Whatever happens is written to a log first. Everything else follows from the log: what people see, what the agent does next, what the bank is asked to do, what the books say. Any process can be killed at any moment, and nothing gets lost and nothing happens twice. `npm run chaos` tries hard to prove that wrong.

## Run it

You need Node 22.18 or newer, and Docker or a Postgres of your own (15 or newer, tested with 16).

```bash
docker compose up -d
npm install
npm start
```

Then open <http://localhost:4000>. To use your own Postgres, put its address into a file called `.env`, as `DATABASE_URL=postgres://…`, and leave out the first line above. `npm start` fills in the rest.

You are two people at once: Ava, a customer, and Omar, who works in support. The assistant is a script and not an AI until you [plug in a model](#using-a-real-model). Things worth trying:

- **Ask for a full refund as Ava, then approve it as Omar.** The map on top draws every step while it happens. Click any message to see what came of it.
- **Turn on "Bank loses its answers" and press "Pay €80".** The bank takes the money, but we do not hear about it. Watch how it is found out, and that nobody pays twice.
- **Turn on "Send everything twice"**, then write something and pay.
- **Kill or freeze a worker** while the assistant is answering. It can take about 13 seconds until another one goes on, because a dead worker looks the same as a slow one for a while.
- **Cut Ava's connection**, write as Omar, connect her again, and watch her catch up.

<http://localhost:4000/sessions> shows two AI sessions talking to each other. See [SESSIONS.md](SESSIONS.md).

## How it works

```
 a person ── command ──▶ entity ── decides ──▶ events ──▶ THE LOG
                           ▲                                │
                           │            ┌───────────────────┼─────────────────────┐
                           │            ▼                   ▼                     ▼
                           │      projections            reactors             live feed
                           │      tables that are     "when this happens,   shows people what
                           │      easy to read         do that"             they may see
                           │                                │
                           │                                ▼
                           └──────── result ──────────── tasks
                                                  the only part that talks to the
                                                  outside: the model, the bank,
                                                  mail, other systems, timers
```

| Word | Meaning | Where |
|---|---|---|
| **Entity** | One thing with a life of its own: a conversation, a payment, a ride. It decides its commands one at a time, so a rule checked there cannot be broken by a race. | `src/core/entity.ts` |
| **Stream** | All events of one entity, numbered 1, 2, 3 … without gaps. | `src/core/log.ts` |
| **Projection** | A table built from events. It can be thrown away and built again. | `src/core/consumers.ts` |
| **Reactor** | Makes something happen because something happened. It is never replayed. | `src/core/consumers.ts` |
| **Task** | Work outside the database. It may run more than once, but its result counts once. | `src/core/tasks.ts` |

## What you can rely on, and what you cannot

| | |
|---|---|
| **Yes** | Once a command is answered, its event is stored for good. |
| **Yes** | The events of one stream are handled in order, and each one exactly once as far as the database is concerned. |
| **Yes** | A request that is sent again with the same `Idempotency-Key` does nothing twice, however much later. |
| **Yes** | An event that cannot be handled holds up its own stream and no other. `npm run ops -- parked` lists them. (If nothing works any more, the code is taken to be broken, and nothing is set aside until something works again.) |
| **No** | Order between streams. "Paid" in one stream and "message" in another may be handled either way round. |
| **No** | Exactly once in the outside world. Nobody can promise that. A task may run twice, so the other side has to recognise the id it is given, or the task has to look first. Where neither is possible, as with the e-mails here, it is not repeated and the outcome is reported as unknown. |
| **No** | Projections that are always current. They are a few milliseconds behind. Rules are therefore never checked against them. |

## Five things most people get wrong at first

Each of these can be seen going wrong.

1. **"Events are delivered exactly once."** The bank takes the money, the answer gets lost, and you ask again. Only the shared id prevents a second charge. See it with "Bank loses its answers", or run `npm run chaos -- --sabotage random-keys`, where the workers ask again without looking and customers are charged twice.
2. **"Events are numbered, so I remember the last number I have seen."** With an ordinary `bigserial` column this loses events silently. `npm run example:cursor` shows it step by step.
3. **"A timeout means that it did not work."** It means that you do not know. Turn on "Bank is down" and pay: the payment waits, and is not reported as failed.
4. **"I can always replay the events."** Projections, yes. But replaying a reactor would send last year's e-mails again. So a new reactor starts from now, unless you say otherwise.
5. **"I need Kafka for this."** Not at this size. Partitions, offsets and consumer groups are all here, as Postgres tables, and state, events and tasks are saved in a single transaction, which Kafka cannot do with your database. See the numbers below for when that changes.

## Would it suit my app?

It fits where the unit of work is a fact about one thing: this message, this payment, this ride.

| Like | Fits | Needs something else |
|---|---|---|
| **Payment API** | Payments, refunds, books, webhooks in and out. All here. | Disputes and chargebacks are missing. |
| **Uber** | Matching riders and drivers, offers that run out. See `examples/rides.ts`. | Driver positions: a table, not events. Only the latest one matters, and there are thousands a second. |
| **Snapchat** | Messages that disappear, streaks (a timer that starts itself again). | Photos and video: put them into file storage, and only a reference into the event. |
| **Instagram** | Posts, comments, messages. | Likes on one viral post: one row per like in a table, counted in batches. One stream takes about 450 events a second. Feeds for millions of followers. |
| **AI agents** | Steps that survive restarts, tools, approvals, stopping, limits. All here. | Several agents that hand work to each other: see [what is not here](#what-is-not-here). |

## How fast is it?

Measured with `npm run load` on 4 cores of a 2.1 GHz server, with Postgres, one API, two workers and the test itself sharing them:

| | |
|---|---|
| Commands in the core | about 2,000 a second, or 450 if they all go to one stream |
| Messages over HTTP, shown on another screen | about 500 a second at most |
| From pressing send to the other screen, at 200 messages a second | about 15 ms, 1 in 100 takes longer than 45 to 80 ms |
| A projection catching up | about 8,000 events a second |
| Disk space | about 700 bytes per event |

If you need many times that, or many teams reading the same events, that is the time for Kafka. What changes then: events and state can no longer be saved together, so you need an outbox table on the way in and a list of handled ids on the way out.

## Adding something of your own

`examples/rides.ts` is a complete example, matching riders with drivers, in 160 lines. `npm run example:rides` runs it. For a projection, look at the list of payments in `src/payments/index.ts`. The steps:

1. **Events**: say what can happen, in the past tense, with a schema.
2. **Entity**: `commands` look at the state and answer with events, or reject. `evolve` folds one event into the state. Both are plain functions, which makes them easy to test. Keep in the state only what a command needs in order to decide.
3. **Reactors, projections, tasks**: say what follows from an event.
4. Add them to `createApp` in `src/app.ts`, and routes to `src/http/routes.ts`.

Three rules keep it working:

- **A "no" that somebody else has to hear is an event**, such as `driver.busy`. A rejected command simply ends there.
- **Raise `revision`** when you change `evolve`, the shape of a state, or a projection. States and tables are then built again from the log.
- **Never put a person's words into a task.** Put in where they stand, and load them when the task runs. Otherwise a deleted message lives on there.

## Using a real model

Put two lines into `.env` and restart: `AGENT_MODEL` with the name of a model of the Anthropic API, and `ANTHROPIC_API_KEY` with your key. For another provider, write a class with one method, `generate`, like the one in `src/conversation/llm/hosted.ts`. Good to know:

- **This has been tested against a stand-in for the API, not against the real one.** Try it with a few messages first.
- Some models are only available if your organisation keeps data for 30 days.
- If a safety filter declines a request, which also happens to harmless ones, another model answers instead (`fallbacks` in `src/conversation/llm/hosted.ts`).
- What it can cost is limited: 8 steps per answer, 40 answers per conversation and hour, and per day `MODEL_CALLS_PER_PERSON` for each customer and `MODEL_CALLS_PER_DAY` for everything together.
- It answers the customer, and operators who write `@assistant`. Guests in the chat get no answer, because its tools act for the customer.
- The agent can refund up to €50 without asking, once per payment. Everything else waits for a person. The rule stands in `src/payments/payment.ts`, where the agent cannot talk its way around it.

## Running it for real

- **Processes.** `npm run api` and `npm run worker`, as many of each as you like. Each uses up to 16 database connections, and Postgres allows 100 unless told otherwise.
- **Sign-in.** `src/http/auth.ts` is a stand-in that signs its own tokens. Put a check of your own there. Nothing else looks at tokens.
- **Deploying.** Stop everything, then start the new version. On SIGTERM, workers finish what they are doing or hand it back. Database changes are applied at the start. If old and new code do overlap, the old one refuses to touch what the new one has changed.
- **Watching.** `npm run ops -- overview` shows whether anything falls behind. `npm run ops` lists the rest: finding out why an event was set aside, trying it again, tracing one request, checking the whole log. Looking changes nothing, also if your copy of the code is newer than what is running.
- **Restoring a backup** brings back your database, not the world. The bank still knows about charges that you have forgotten, and tasks that had already run will run again. Compare with the bank before you start the workers.
- **The log only grows.** Nothing removes old events. At 700 bytes each, a million events take 700 MB.

## What is not here

Several companies on one installation, more than one region, end-to-end encryption, push notifications to phones, who is online, file uploads, archiving of old events, disputes and chargebacks.

Agents write to each other in the same conversations as people do. None ever waits for another in the middle of its work: it is asked again when an answer comes. So none can block another.

## Where things are

| | |
|---|---|
| `src/core` | The backbone. Knows nothing about chats, agents or money. |
| `src/conversation` | Messages and the agents, in one stream per conversation. |
| `src/payments` | Payments, refunds, the books. |
| `src/support` | The product built from these: the agent's instructions, its three tools, the notes in the chat. |
| `src/sessions` | How AI sessions that run elsewhere talk to each other. |
| `src/webhooks` | Telling other systems, and checking who tells us something. |
| `src/http` | Commands in, events out. |
| `client` | For browsers: retries that do no harm, and a live connection that goes on where it was. |
| `demo` | `npm start`: the page, the simulated bank, the switches that break things. |
| `examples`, `scripts`, `test` | Things to read and to run. `npm test` takes about a minute. |

What was assumed when building this, and what you should decide before relying on it, is in [ASSUMPTIONS.md](ASSUMPTIONS.md).

## Licence

[MIT](LICENSE)
