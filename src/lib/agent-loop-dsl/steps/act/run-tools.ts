import type { Act, AssistantMessage, ToolCall, ToolResultMessage } from "../../core/types";
import { toolCalls } from "../../lib/msg";

function failedCall(reply: AssistantMessage, call: ToolCall, text: string): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.name,
    isError: true,
    timestamp: reply.timestamp,
    content: [{ type: "text", text }],
  };
}

export function runTools({ parallel = true } = {}): Act {
  return async (reply, ctx) => {
    const calls = toolCalls(reply);
    if (reply.stopReason === "length") {
      return calls.map((call) =>
        failedCall(
          reply,
          call,
          `Tool call "${call.name}" was not executed: the response hit the output token limit.`
        )
      );
    }

    const input = { assistant: reply, messages: [...(ctx.context ?? []), reply] };
    const declared = new Set(ctx.tools.declare(ctx.io.tools).map((tool) => tool.name));
    const local = ctx.tools.local ?? {};

    async function execute(call: ToolCall): Promise<ToolResultMessage> {
      if (!declared.has(call.name)) return failedCall(reply, call, `Tool ${call.name} not found`);
      const handler = local[call.name];
      if (handler) return handler(call, reply, ctx);
      return ctx.io.tool(call, input, ctx.signal);
    }

    const sequential = calls.some(({ name }) => {
      if (local[name]) return true;
      return ctx.io.tools.find((tool) => tool.name === name)?.executionMode === "sequential";
    });
    if (parallel && !sequential) return Promise.all(calls.map(execute));

    const results: ToolResultMessage[] = [];
    for (const call of calls) results.push(await execute(call));
    return results;
  };
}
