import type { Config } from './config.ts';
import { defineConversation, type Conversation } from './conversation/conversation.ts';
import { conversationCreated, messageDeleted, messagePosted, toolDecided, toolHeld } from './conversation/events.ts';
import { defineConversationWork } from './conversation/index.ts';
import { HostedLlm } from './conversation/llm/hosted.ts';
import type { Llm } from './conversation/llm/llm.ts';
import { ScriptedLlm } from './conversation/llm/scripted.ts';
import { Toolbox } from './conversation/tools.ts';
import type { Application } from './core/index.ts';
import { definePayments } from './payments/index.ts';
import { payment, paymentCreated, paymentFailed, paymentSucceeded, refundFailed, refundRequested, refundSucceeded } from './payments/payment.ts';
import { HttpPaymentProvider, type PaymentProvider } from './payments/provider.ts';
import { defineReceipts, supportAgent } from './support/index.ts';
import { supportTools, type SendMail } from './support/tools.ts';
import { defineWebhooks } from './webhooks/index.ts';

export interface Parts {
  provider: PaymentProvider;
  sendMail: SendMail;
  llm: (model: string) => Llm;
}

/** Puts the application together. Everything that reaches outside comes in through `parts`, so tests can replace it. */
export function createApp(
  config: Pick<Config, 'AGENT_MODEL' | 'MODEL_CALLS_PER_DAY' | 'MODEL_CALLS_PER_PERSON' | 'APPROVAL_HOURS' | 'WEBHOOK_ALLOW_HOSTS'>,
  parts: Parts,
): Application & { conversation: Conversation } {
  const toolbox = new Toolbox(supportTools(parts.sendMail));
  const conversation = defineConversation({ ...supportAgent, model: config.AGENT_MODEL }, toolbox);
  const chat = defineConversationWork({ conversation, toolbox, llm: parts.llm, limits: { modelCallsPerDay: config.MODEL_CALLS_PER_DAY, modelCallsPerPerson: config.MODEL_CALLS_PER_PERSON, approvalMs: config.APPROVAL_HOURS * 3_600_000 } });
  const payments = definePayments(parts.provider);
  const webhooks = defineWebhooks({
    events: [conversationCreated, messagePosted, messageDeleted, toolHeld, toolDecided, paymentCreated, paymentSucceeded, paymentFailed, refundRequested, refundSucceeded, refundFailed],
    allowHosts: config.WEBHOOK_ALLOW_HOSTS,
  });
  return {
    conversation,
    entities: [conversation, payment],
    consumers: [...chat.consumers, ...payments.consumers, defineReceipts(conversation), ...webhooks.consumers],
    tasks: [...chat.tasks, ...payments.tasks, ...webhooks.tasks],
    migrations: [...chat.migrations, ...payments.migrations, ...webhooks.migrations],
  };
}

/** The real things, as opposed to what tests use. */
export function partsFrom(config: Config): Parts {
  let hosted: HostedLlm | undefined;
  const scripted = new ScriptedLlm();
  return {
    provider: new HttpPaymentProvider(config.PROVIDER_URL, config.PROVIDER_KEY),
    async sendMail(mail, signal) {
      const response = await fetch(config.MAIL_URL, { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify(mail) });
      await response.body?.cancel();
      if (!response.ok) throw new Error(`the mail service answered ${response.status}`);
    },
    // By the model a run was started with, not by today's setting: a run keeps its model to the end.
    llm: (model) => (model === 'scripted' ? scripted : (hosted ??= new HostedLlm())),
  };
}
