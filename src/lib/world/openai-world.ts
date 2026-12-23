import type {
  Api,
  AssistantMessage,
  Model,
  ToolCall,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import type {
  DslMessage,
  LLMRequest,
  ToolContext,
  ToolInfo,
  ToolResult,
  World,
} from "@/lib/agent-loop-dsl/dsl";
import { combineAbortSignal, getLlmTurnTimeoutMs } from "@/lib/abort-signal";
import { textOf } from "@/lib/agent-loop-dsl/dsl";
import { buildLlmHeaders, type BasePrefixMessage } from "@/lib/llm-session";
import { recordBetaTokenUsage, type LlmUsagePayload } from "@/lib/security/beta-budget";

export type ToolHandler = (
  args: Record<string, unknown>,
  ctx: ToolContext,
  signal?: AbortSignal
) => Promise<{ text: string; structuredContent?: unknown; isError?: boolean }>;

export interface RegisteredTool {
  info: ToolInfo;
  execute: ToolHandler;
}

export interface OpenAIWorldOptions {
  apiKey: string;
  baseUrl: string;
  modelId: string;
  contextWindow?: number;
  maxTokens?: number;
  tools: RegisteredTool[];
  /** Shared root system + candidate context prefix for cross-task KV cache reuse. */
  baseSystem?: string;
  basePrefix?: BasePrefixMessage[];
  /** Stable per-workspace session ID for OpenCode Go routing & KV-cache stickiness. */
  sessionId?: string;
  /** Optional per-turn server-side LLM timeout in milliseconds. */
  turnTimeoutMs?: number;
}

interface OpenAIChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

function toOpenAIMessages(
  system: string | undefined,
  messages: DslMessage[],
  baseSystem?: string,
  basePrefix?: BasePrefixMessage[],
): OpenAIChatMessage[] {
  const out: OpenAIChatMessage[] = [];
  const effectiveSystem = baseSystem ?? system;
  if (effectiveSystem) {
    out.push({ role: "system", content: effectiveSystem });
  }
  if (basePrefix && basePrefix.length > 0) {
    for (const p of basePrefix) {
      out.push({ role: p.role, content: p.content });
    }
  }
  for (const m of messages) {
    if (m.role === "user") {
      out.push({ role: "user", content: textOf(m) });
    } else if (m.role === "custom") {
      out.push({ role: "user", content: `[${m.customType}] ${m.content}` });
    } else if (m.role === "assistant") {
      const text = m.content
        .filter((c) => c.type === "text")
        .map((c) => (c.type === "text" ? c.text : ""))
        .join("\n")
        .trim();
      const calls = m.content
        .filter((c): c is ToolCall => c.type === "toolCall")
        .map((c) => ({
          id: c.id,
          type: "function" as const,
          function: {
            name: c.name,
            arguments: JSON.stringify(c.arguments ?? {}),
          },
        }));
      out.push({
        role: "assistant",
        content: text || null,
        ...(calls.length > 0 ? { tool_calls: calls } : {}),
      });
    } else if (m.role === "toolResult") {
      out.push({
        role: "tool",
        tool_call_id: m.toolCallId,
        content: textOf(m),
      });
    }
  }
  return out;
}

/**
 * OpenAI-compatible Chat Completions World for agent-loop-dsl.
 * Works with OpenAI, DeepSeek, OpenRouter, SiliconFlow, Gemini OpenAI-compat, vLLM, etc.
 */
export function createOpenAIWorld(opts: OpenAIWorldOptions): World {
  const contextWindow = opts.contextWindow ?? 128_000;
  const maxTokens = opts.maxTokens ?? 16_384;
  const toolMap = new Map(opts.tools.map((t) => [t.info.name, t]));

  const model: Model<Api> = {
    id: opts.modelId,
    name: opts.modelId,
    api: "openai-completions",
    provider: "openai-compatible",
    baseUrl: opts.baseUrl,
    input: ["text"],
    reasoning: false,
    contextWindow,
    maxTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };

  return {
    model,
    tools: opts.tools.map((t) => t.info),
    isOverflow(reply) {
      return (
        reply.stopReason === "error" &&
        /context_length_exceeded|maximum context length|too many tokens/i.test(
          reply.errorMessage ?? ""
        )
      );
    },
    async llm(req: LLMRequest, signal?: AbortSignal): Promise<AssistantMessage> {
      const started = Date.now();
      const endpoint = `${opts.baseUrl.replace(/\/+$/, "")}/chat/completions`;
      const body: Record<string, unknown> = {
        model: opts.modelId,
        messages: toOpenAIMessages(req.system, req.messages, opts.baseSystem, opts.basePrefix),
        max_tokens: req.options?.maxTokens ?? maxTokens,
        temperature: req.options?.temperature ?? 0.3,
      };
      if (req.tools && req.tools.length > 0 && req.options?.toolChoice !== "none") {
        body.tools = req.tools.map((t) => ({
          type: "function",
          function: {
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          },
        }));
      }

      signal?.throwIfAborted();
      const timeoutMs = opts.turnTimeoutMs ?? getLlmTurnTimeoutMs();
      const res = await fetch(endpoint, {
        method: "POST",
        headers: buildLlmHeaders(opts.apiKey, opts.sessionId),
        body: JSON.stringify(body),
        signal: combineAbortSignal(timeoutMs, signal),
      });

      const elapsed = Date.now() - started;
      if (!res.ok) {
        const errText = await res.text().catch(() => res.statusText);
        throw new Error(`LLM HTTP ${res.status}: ${errText.slice(0, 400)}`);
      }

      const data = (await res.json()) as {
        choices?: Array<{
          finish_reason?: string;
          message?: {
            content?: string | null;
            tool_calls?: Array<{
              id: string;
              function: { name: string; arguments: string };
            }>;
          };
        }>;
        usage?: LlmUsagePayload & {
          total_tokens?: number;
        };
      };
      recordBetaTokenUsage(data.usage);

      const choice = data.choices?.[0];
      const msg = choice?.message;
      const content: AssistantMessage["content"] = [];
      if (msg?.content) {
        content.push({ type: "text", text: msg.content });
      }
      if (msg?.tool_calls) {
        for (const tc of msg.tool_calls) {
          let parsed: ToolCall["arguments"] = {};
          try {
            parsed = JSON.parse(tc.function.arguments || "{}") as ToolCall["arguments"];
          } catch {
            parsed = { _raw: tc.function.arguments };
          }
          content.push({
            type: "toolCall",
            id: tc.id,
            name: tc.function.name,
            arguments: parsed,
          });
        }
      }

      const inputTokens = data.usage?.prompt_tokens ?? 0;
      const outputTokens = data.usage?.completion_tokens ?? 0;

      const stopReason: AssistantMessage["stopReason"] =
        choice?.finish_reason === "tool_calls"
          ? "toolUse"
          : choice?.finish_reason === "length"
            ? "length"
            : "stop";

      return {
        role: "assistant",
        content,
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: inputTokens,
          output: outputTokens,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: data.usage?.total_tokens ?? inputTokens + outputTokens,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason,
        timestamp: Date.now(),
        durationMs: elapsed,
      };
    },
    async tool(call: ToolCall, ctx: ToolContext, signal?: AbortSignal): Promise<ToolResult> {
      const started = Date.now();
      const registered = toolMap.get(call.name);
      if (!registered) {
        return {
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          isError: true,
          timestamp: Date.now(),
          durationMs: Date.now() - started,
          content: [{ type: "text", text: `Unknown tool: ${call.name}` }],
        };
      }
      try {
        signal?.throwIfAborted();
        const result = await registered.execute(call.arguments ?? {}, ctx, signal);
        const tr: ToolResult = {
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          isError: !!result.isError,
          timestamp: Date.now(),
          durationMs: Date.now() - started,
          content: [{ type: "text", text: result.text }],
          structuredContent: result.structuredContent,
        };
        return tr;
      } catch (err) {
        if (signal?.aborted) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        return {
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          isError: true,
          timestamp: Date.now(),
          durationMs: Date.now() - started,
          content: [{ type: "text", text: `Tool error: ${msg}` }],
        } as ToolResultMessage;
      }
    },
    async readFile() {
      return undefined;
    },
  };
}
