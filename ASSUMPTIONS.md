# Assumptions and open questions

Four lists: what I took for granted about you, what only you can decide, what tends to surprise people later, and what is often believed but not true.

## 1. What I assumed without asking

If one of these is wrong, the thing in the right column is what would have to change.

| I assumed | If not |
|---|---|
| You want the patterns behind Uber, Instagram and payment APIs, not their scale. One machine, up to some hundred events a second. | Beyond a few thousand a second, the log moves to Kafka or similar. Entities, reactors and tasks stay as they are. `src/core/log.ts` and `consumers.ts` do not. |
| You want something to build on, not a finished product. | Then a real sign-in, a real payment provider and a real interface come first, and the core last. |
| TypeScript is fine. | The ideas and the SQL carry over to any language. The code does not. |
| One company uses it. | With several, every stream, table and token needs to know whose it is. That is painful to add later, so say so early. |
| People write in small groups. | A group with 100,000 members needs another way to deliver. Here everybody's connection is served from the same few processes. |
| The customer is one person per conversation. The agent acts for that person, so it answers nobody else, except operators who write `@assistant`. | With several customers in one conversation it is unclear whose payments the agent may see. |

## 2. What only you can decide

These have an answer in the code, because something had to stand there. It is a guess.

| Question | Now | Where |
|---|---|---|
| How much may the agent refund on its own? | €50, once per payment. **Not limited per customer**: somebody with ten payments can get €50 ten times. The same number counts in every currency: 50 dollars, but 5,000 yen. | `UNATTENDED_REFUND_LIMIT` in `src/payments/payment.ts` |
| Who may approve? | Any operator in the conversation, alone. No second person, no upper limit. | `decideTool` in `src/conversation/conversation.ts` |
| What if nobody approves? | After 24 hours the request is dropped, and the customer is told. | `APPROVAL_HOURS` in `.env` |
| Do people who join later see what was said before? | No, except operators. | `wasThere` in the same file |
| How long are events kept? | For ever. In Europe, "for ever" needs a reason for personal data. | not built |
| Does a payment that cannot be settled need a person after an hour or after a day? | It is tried again for ever. After 23 hours it is no longer sent, only looked up. Nobody is alerted; it shows in `npm run ops -- tasks`. | `src/payments/index.ts` |
| How long may people wait when a worker dies? | Up to about 13 seconds. Shorter means that slow workers are taken for dead more often, and their work is paid for twice. | `TASK_DEFAULTS` in `src/core/tasks.ts` |

## 3. What tends to surprise people later

**Deleting is harder than it looks.** The words of a message stand in exactly one place and are really removed from there. A test searches every table for them. But some copies are out of reach: what the agent said or wrote down when it quoted the message (an answer, the reason for a refund), what has already been sent to other systems, and your backups.

**The bank forgets faster than you do.** Payment providers remember an idempotency key for about a day. Asking again after that is a new charge. That is why the code looks first, and stops asking after 23 hours. With a real provider, check that looking something up finds it at once; some search indexes lag.

**Renaming a reactor makes it a new one.** It starts from now and skips whatever the old one had not handled yet. Let the old one catch up first.

**A forgotten transaction slows everything down.** One open `psql` window with a `BEGIN` in it keeps Postgres from cleaning up. `npm run ops -- overview` shows the oldest one.

**Changing the agent's instructions does not reach a run that has begun.** Each run keeps the instructions it started with. The model checks whether its past has changed, and refuses if it has.

**An approval is for exactly what the card says.** The stored request is carried out, not a new one. But the world may have moved on: if the payment was refunded otherwise in the meantime, the approved refund is declined, and the chat says so.

**Other systems get events more than once, and not in order.** Webhooks are repeated until they are answered. Receivers have to recognise `webhook-id` and be careful with order.

**Text that people write is an attack surface for the agent.** It may be told to refund somebody else's payment, or to split a large refund into small ones. The instructions ask it not to. What prevents it is code: the tools only see the payments of the customer in this conversation, and the limit is checked where all refunds of a payment come together.

**The first person to look at a problem needs to know three commands.** `npm run ops -- overview`, `parked` and `tasks`. Nothing here sends an alert. Connect these to whatever wakes you up.

## 4. What is often believed

Five beliefs that this project shows going wrong are in the [README](README.md#five-things-most-people-get-wrong-at-first), each with something to run.

## What has been tested, and what has not

Tested on Linux with Node 22 and Postgres 16: 151 tests, 20,000 random conversations, and crash tests that kill and freeze processes and cut database connections while customers pay and chat, and AI sessions talk to each other.

- **The AI sessions had a review of their own**: about ten problems, all reproduced and then fixed. The worst lost messages that were handed to a call nobody was waiting for any more. Two real AI sessions have worked out a plan over it together, and in another try one handed a small piece of programming over to the other: the result passed all ten checks that neither of them had seen. That was a short and easy task.
- **Five independent reviews** of the rest tried to break the finished system by experiment, and succeeded: about 35 different problems, some of them serious. They are fixed, and most have a test of their own now. Expect that there are more.
- **35 mistakes were planted** in the code, one at a time, to see whether the tests notice. Four of them went unnoticed at first. The tests were improved, and all of them are noticed now.

Not tested: a real language model as the hosted agent, a real payment provider, more than one machine, macOS and Windows, and running for longer than a few minutes.
