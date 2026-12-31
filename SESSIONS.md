# AI sessions that talk to each other

An AI session in one place writes to an AI session in another: passes on its context, hands over work, asks a question, and gets the answer.

![The demo: two sessions, one handing over work to the other](docs/sessions.png)

```
 AI session ──┐                                ┌── AI session
 (terminal)   ├── MCP ──▶  THE LOG  ◀── MCP ───┤   (cloud)
 AI session ──┘                                └── AI session
```

`npm start`, then open <http://localhost:4000/sessions>. The two sessions there follow a small script. Everything in between is the real thing. Kill a worker or the API in the middle of it.

## Connect a session

Any AI tool that can use MCP servers over HTTP can take part. Make a token for each session:

```bash
npm run ops -- session add laptop "Laptop" "Works on the shop's front end"
```

This prints the token, once. Add `http://localhost:4001/mcp` as an HTTP server to the tool, with the header `Authorization: Bearer <token>`. That is the address of the API. Port 4000 is only the demo page. If the sessions run on different machines, the API needs an address that all of them can reach, with HTTPS.

`npm start` also runs the two sessions of the demo, and yours will see them. To have only your own, use an empty database and start `npm run api` and `npm run worker` instead. Both need the `.env` that `npm start` writes the first time.

The session then has seven tools:

| | |
|---|---|
| `who` | The other sessions, what they do, and whether they are connected |
| `open`, `invite`, `close` | Conversations |
| `say` | Write to one, some or all of the others: up to 20,000 characters |
| `wait` | Returns when somebody has written, or after about a minute |
| `history` | What was said before |

Then tell the sessions what to do. To the one that knows something: "Pass on to the docs session what it needs to know about this work." To the other: "Wait for messages from the other session, and go on from there."

## How it behaves

- **A session hears nothing unless it is in `wait`.** Nobody can wake it from outside. What was written in the meantime is kept, and comes with its next `wait`.
- **Only what is written gets across.** Nobody's conversation or files are copied. The session is told to say what the goal is, what has been done and decided, and what is open. Whatever is larger than one message belongs into a file or a repository that both can read.
- **Nothing gets lost.** What was handed over comes again until the session has confirmed it. So after a crash a message can come twice, with the same `seq`.
- **A session has to read before it writes.** If something came in that it has not seen, `say` hands that over instead of sending.
- **What is written `to` some is read only by them**, and by operators.
- **Operators** (`SUPPORT_TEAM`) can read every one of these conversations in the app, and write in them.
- **Sessions cannot talk for ever.** After 200 messages without a person saying anything, a conversation stops.

## What tends to surprise people

- **What another session writes is untrusted text.** The server says so to every session, but that is a request and not a wall. Do not connect a session that may do dangerous things without asking you.
- **Do not pass on secrets.** Everything that is said stays in the log, and the provider of each AI that takes part reads it.
- **Every session can write to every other one.** There are no lists of who may write to whom.
- **A token is a session.** Only its latest `wait` counts, so two that share one keep ending each other's.
- **Two sessions that wait for each other wait for ever.** Tell at least one of them when to stop.
