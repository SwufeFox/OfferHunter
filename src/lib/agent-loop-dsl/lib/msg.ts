import { contentText } from "@earendil-works/pi-ai";
import type { AssistantMessage, DslMessage, Messages, ToolCall } from "../core/types";

export const stampAfter = (msgs: Messages) =>
  msgs.reduce((t, m) => Math.max(t, m.timestamp), 0) + 1;

export const user = (text: string, after: Messages = []): DslMessage => ({
  role: "user",
  content: text,
  timestamp: stampAfter(after),
});

export const handoffMessage = (kind: string, text: string, after: Messages): DslMessage => ({
  role: "custom",
  customType: kind,
  content: text,
  display: true,
  timestamp: stampAfter(after),
});

export function textOf(m: DslMessage): string {
  if (m.role === "custom") return m.content;
  if (m.role === "user") {
    return typeof m.content === "string" ? m.content : contentText(m.content);
  }
  if (m.role === "assistant" || m.role === "toolResult") {
    return contentText(m.content);
  }
  return "";
}

export const isAssistant = (m?: DslMessage): m is AssistantMessage => m?.role === "assistant";

export const toolCalls = (m?: DslMessage): ToolCall[] =>
  isAssistant(m) ? m.content.filter((c): c is ToolCall => c.type === "toolCall") : [];
