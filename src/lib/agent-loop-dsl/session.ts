import { isContextOverflow } from "./core/overflow";
import type {
  Ctx,
  DslMessage,
  Messages,
  Phase,
  Rewrite,
  Run,
  ToolResultMessage,
  Toolset,
  AssistantMessage,
} from "./core/types";
import { messageTokens } from "./lib/compaction";
import { user } from "./lib/msg";
import { runTools } from "./steps/act/run-tools";
import { llm } from "./steps/think/llm";
import { direct } from "./steps/tools/direct";

export const DEFAULT_SYSTEM =
  "You are an autonomous agent running inside agent-loop-dsl. Use your tools thoroughly and return a crisp final summary when complete.";

export type OneOrMany<T> = T | T[];

export interface SessionOptions {
  system?: string;
  tools?: Toolset;
  window?: number;
  view?: OneOrMany<Rewrite>;
  remember?: OneOrMany<Rewrite>;
}

export function chain(rewrites: OneOrMany<Rewrite> = [], phase: Phase): Rewrite {
  const steps = Array.isArray(rewrites) ? rewrites : [rewrites];
  return async (messages, ctx) => {
    for (const step of steps) messages = await step(messages, { ...ctx, phase });
    return messages;
  };
}

export function makeContext(
  task: string,
  run: Run,
  options: SessionOptions = {}
): Ctx & { task: DslMessage } {
  const tools = run.tools ?? options.tools ?? direct;
  return {
    io: run.io,
    tools,
    system: [options.system ?? DEFAULT_SYSTEM, tools.guidelines].filter(Boolean).join("\n\n"),
    window: run.window ?? options.window ?? run.io.model.contextWindow,
    turn: 0,
    task: user(task),
    signal: run.signal,
  };
}

export function historyPolicy(run: Run, steps?: OneOrMany<Rewrite>): Rewrite {
  const remember = chain(steps, "remember");
  return run.remember ? run.remember(remember) : remember;
}

export async function recover(history: Messages, ctx: Ctx, remember: Rewrite, attempt: number) {
  if (attempt > 2) return undefined;
  const smaller = await remember(history, { ...ctx, phase: "remember", overflow: true });
  return messageTokens(smaller) < messageTokens(history) ? smaller : undefined;
}

export function start(task: string, run: Run, options: SessionOptions = {}) {
  const ctx = makeContext(task, run, options);
  const view = chain(options.view, "view");
  let retries = 0;
  let memory: Rewrite | undefined;

  function policy(override?: OneOrMany<Rewrite>) {
    if (override) return historyPolicy(run, override);
    return (memory ??= historyPolicy(run, options.remember));
  }

  return {
    task: ctx.task,
    async view(history: Messages, turn: number, override?: OneOrMany<Rewrite>): Promise<Messages> {
      const project = override ? chain(override, "view") : view;
      return project(history, { ...ctx, turn });
    },
    query(context: Messages): Promise<AssistantMessage> {
      return llm([...context], ctx);
    },
    isOverflow(reply: AssistantMessage): boolean {
      return isContextOverflow(reply, run.io);
    },
    async execute(
      reply: AssistantMessage,
      context: Messages,
      turn: number,
      execOptions?: { parallel?: boolean }
    ): Promise<ToolResultMessage[]> {
      retries = 0;
      const results = await runTools(execOptions)(reply, { ...ctx, turn, context });
      run.io.emit({ type: "turn", turn, reply, results });
      return results;
    },
    async remember(
      history: Messages,
      turn: number,
      override?: OneOrMany<Rewrite>
    ): Promise<Messages> {
      return policy(override)(history, { ...ctx, turn, phase: "remember" });
    },
    recover(
      history: Messages,
      turn: number,
      override?: OneOrMany<Rewrite>
    ): Promise<Messages | undefined> {
      return recover(history, { ...ctx, turn }, policy(override), ++retries);
    },
  };
}

export type Session = ReturnType<typeof start>;
