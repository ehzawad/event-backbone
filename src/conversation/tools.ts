import { z } from 'zod';
import type { Applied, CommandRef, Db } from '../core/index.ts';
import type { ToolSpec } from './events.ts';

/** `summary` replaces the line from `describe`, now that the tool has looked and can name things properly. */
export type ToolResult =
  | { outcome: 'ok' | 'error'; output: string; summary?: string }
  /** Somebody has to approve this first. Nothing has happened yet. */
  | { hold: string; summary?: string };

export interface ToolContext {
  /** The same for every attempt at this call, and unlike anything the model says it cannot be made up. */
  callId: string;
  conversationId: string;
  /**
   * On whose behalf the agent acts. A tool must take its authority from here and never from its input: the input is
   * written by a model that reads whatever people type.
   */
  customer: { id: string; name: string } | undefined;
  /** The person who approved this very call with this very input. */
  approvedBy: string | null;
  db: Db;
  signal: AbortSignal;
  state<S>(entity: { name: string; initial: () => S; stream(id: string): string }, id: string): Promise<S>;
  execute(command: CommandRef): Promise<Applied>;
}

export interface AgentTool<I = unknown> {
  name: string;
  description: string;
  input: z.ZodType<I>;
  /** `look`: changes nothing. `effect`: does. */
  kind: 'look' | 'effect';
  /**
   * May it run twice for the same call? True if the service on the other side recognises `callId`, or if the tool
   * looks before it acts. If not, a call that breaks off half-way is reported as "outcome unknown" and never repeated.
   */
  repeatable: boolean;
  /** One line for people about what this call does. */
  describe(input: I): string;
  run(input: I, ctx: ToolContext): Promise<ToolResult>;
}

export function defineTool<I>(tool: AgentTool<I>): AgentTool<I> {
  return tool;
}

/** The tools of an agent, by name. */
export class Toolbox {
  readonly #tools: Map<string, AgentTool<any>>;
  readonly specs: ToolSpec[];

  constructor(tools: readonly AgentTool<any>[]) {
    this.#tools = new Map(tools.map((t) => [t.name, t]));
    // Always in the same order: a different order would be a different prompt, and not found in the prompt cache.
    this.specs = [...tools]
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .map((t) => {
        const { $schema: _, ...schema } = z.toJSONSchema(t.input, { io: 'input' });
        return { name: t.name, description: t.description, input_schema: { ...schema, type: 'object' as const, additionalProperties: false } };
      });
  }

  get(name: string): AgentTool<any> | undefined {
    return this.#tools.get(name);
  }
}
