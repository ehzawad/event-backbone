import { z } from 'zod';

const secret = z.string().min(24, 'must be at least 24 characters long').refine((s) => !/change|example|secret|password/i.test(s), 'still has the example value');

const list = z.string().default('').transform((s) => s.split(',').map((item) => item.trim()).filter(Boolean));

const schema = z.object({
  DATABASE_URL: z.url(),
  PORT: z.coerce.number().int().default(4000),
  HOST: z.string().default('127.0.0.1'),
  /** Signs the tokens of people who are signed in. */
  AUTH_SECRET: secret,
  /** Web pages that may call this API from a browser, separated by commas. */
  ALLOWED_ORIGINS: list,
  /** The operators who are part of every support conversation, as id:Name, separated by commas. */
  SUPPORT_TEAM: list.transform((team) => team.map((m) => ({ id: m.split(':')[0]!, name: m.split(':')[1] ?? m }))),

  PROVIDER_URL: z.url(),
  PROVIDER_KEY: z.string(),
  /** `whsec_` and at least 16 random bytes in base64. An empty one would let anybody report payments as paid. */
  PROVIDER_WEBHOOK_SECRET: z.string().startsWith('whsec_').refine((s) => Buffer.from(s.slice(6), 'base64').length >= 16, 'must hold at least 16 random bytes, in base64'),
  MAIL_URL: z.url(),

  /** `scripted` needs no account. Everything else is the name of a model of the Anthropic API. */
  AGENT_MODEL: z.string().default('scripted'),
  /** Per day: everybody together, and each customer. */
  MODEL_CALLS_PER_DAY: z.coerce.number().int().positive().default(2_000),
  MODEL_CALLS_PER_PERSON: z.coerce.number().int().positive().default(200),
  APPROVAL_HOURS: z.coerce.number().positive().default(24),
  /** After this time without an answer, an agent that has asked somebody something is told so. */
  ANSWER_MINUTES: z.coerce.number().positive().default(15),
  /** Internal hosts that webhooks may be sent to, as host:port, separated by commas. */
  WEBHOOK_ALLOW_HOSTS: list,
});

export type Config = z.infer<typeof schema>;

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (parsed.success) return parsed.data;
  const problems = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
  throw new Error(`The configuration is incomplete:\n${problems}\nSee .env.example. (npm start sets all of this for you.)`);
}
