import { OutOfFuel } from "../core/run";
import type { Ctx, DslMessage, Messages, Rewrite, ToolResultMessage } from "../core/types";
import { stampAfter, textOf } from "./msg";

export function estimateMessageTokens(m: DslMessage): number {
  const txt = textOf(m);
  const toolLen =
    m.role === "assistant"
      ? m.content
          .filter((c) => c.type === "toolCall")
          .reduce((acc, c) => acc + JSON.stringify(c).length, 0)
      : 0;
  return Math.ceil((txt.length + toolLen) / 3.5) + 12;
}

export const messageTokens = (msgs: Messages): number =>
  msgs.reduce((n, m) => n + estimateMessageTokens(m), 0);

export const tokens = (msgs: Messages): number => {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.role === "assistant" && m.usage && m.usage.input > 0) {
      const trailing = msgs.slice(i + 1).reduce((n, x) => n + estimateMessageTokens(x), 0);
      return m.usage.input + m.usage.output + trailing;
    }
  }
  return messageTokens(msgs);
};

export const overhead = (msgs: Messages): number => Math.max(0, tokens(msgs) - messageTokens(msgs));

export type CompactionCondition = (history: Messages, ctx: Ctx) => boolean;

export function windowUsed(fraction: number): CompactionCondition {
  return (history, { window }) => tokens(history) > window * fraction;
}

export interface CompactionSpec {
  name: string;
  when: CompactionCondition;
  rewrite: Rewrite;
}

export function defineCompaction({ name, when, rewrite }: CompactionSpec): Rewrite {
  return async (history, ctx) => {
    const recovering = ctx.phase === "remember" && ctx.overflow;
    if (!recovering && !when(history, ctx)) return history;

    const before = tokens(history);
    let messages = history;
    let error: string | undefined;
    try {
      messages = await rewrite(history, ctx);
    } catch (e) {
      if (e instanceof OutOfFuel || ctx.signal?.aborted) throw e;
      error = e instanceof Error ? e.message : String(e);
    }

    if (messages !== history || error !== undefined) {
      ctx.io.emit({
        type: "compaction",
        name,
        phase: ctx.phase ?? "remember",
        turn: ctx.turn,
        before,
        after: tokens(messages),
        next: messageTokens(messages) + overhead(history),
        window: ctx.window,
        msgsBefore: history.length,
        msgsAfter: messages.length,
        messages,
        error,
      });
    }
    return messages;
  };
}

export function mask(
  m: ToolResultMessage,
  replacement: string,
  after: Messages
): ToolResultMessage {
  return {
    ...m,
    content: [{ type: "text", text: replacement }],
    timestamp: stampAfter(after),
  };
}

/** Split history into [older, recent] keeping ~keepRecentTokens without splitting toolCall/toolResult pairs. */
export function splitByTokens(msgs: Messages, keepRecentTokens: number): [Messages, Messages] {
  let budget = keepRecentTokens;
  let splitIdx = msgs.length;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const cost = estimateMessageTokens(msgs[i]!);
    if (budget - cost < 0 && splitIdx < msgs.length) break;
    budget -= cost;
    splitIdx = i;
  }
  while (splitIdx > 0 && msgs[splitIdx]?.role === "toolResult") {
    splitIdx--;
  }
  return [msgs.slice(0, splitIdx), msgs.slice(splitIdx)];
}
