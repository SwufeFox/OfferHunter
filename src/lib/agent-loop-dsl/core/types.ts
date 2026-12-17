/**
 * Core types from mizorewww/agent-loop-dsl, adapted cleanly for Next.js runtime
 * using @earendil-works/pi-ai and @earendil-works/pi-agent-core.
 */
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type {
  Api,
  AssistantMessage,
  Model,
  SimpleStreamOptions,
  Tool,
  ToolCall,
  ToolResultMessage,
} from "@earendil-works/pi-ai";

export type { AgentMessage, AssistantMessage, Tool, ToolCall, ToolResultMessage };

export type CustomNoteMessage = {
  role: "custom";
  customType: string;
  content: string;
  display?: boolean;
  timestamp: number;
};

export type DslMessage = AgentMessage | CustomNoteMessage;
export type Messages = DslMessage[];

export type LLMOptions = Pick<
  SimpleStreamOptions,
  "toolChoice" | "maxTokens" | "reasoning" | "cacheRetention" | "temperature"
>;

export interface LLMRequest {
  system?: string;
  messages: Messages;
  tools?: Tool[];
  options?: LLMOptions;
}

export interface ToolContext {
  assistant: AssistantMessage;
  messages: Messages;
  parent?: string;
}

export type ToolResult = ToolResultMessage & { structuredContent?: unknown };

export type ToolInfo = Pick<
  AgentTool<any>,
  "name" | "description" | "parameters" | "outputSchema" | "executionMode"
>;

export interface World {
  llm(req: LLMRequest, signal?: AbortSignal): Promise<AssistantMessage>;
  tool(call: ToolCall, ctx: ToolContext, signal?: AbortSignal): Promise<ToolResult>;
  readFile(path: string, signal?: AbortSignal): Promise<string | undefined>;
  model: Model<Api>;
  tools: readonly ToolInfo[];
  thinking?: string;
  isOverflow?(reply: AssistantMessage): boolean;
}

export type Purpose = "main" | "plan" | "summary";

export type Event =
  | { type: "llm"; purpose: Purpose; req: LLMRequest; res: AssistantMessage; replayed: boolean }
  | { type: "tool"; call: ToolCall; res: ToolResult; replayed: boolean; parent?: string }
  | { type: "script"; call: ToolCall; res: ToolResultMessage; replayed: boolean }
  | { type: "read"; path: string; res: string | undefined; replayed: boolean }
  | { type: "turn"; turn: number; reply: AssistantMessage; results: ToolResultMessage[] }
  | {
      type: "compaction";
      name: string;
      phase: Phase;
      turn: number;
      before: number;
      after: number;
      next: number;
      window: number;
      msgsBefore: number;
      msgsAfter: number;
      messages: Messages;
      error?: string;
    };

export interface IO extends World {
  llm(req: LLMRequest, signal?: AbortSignal, purpose?: Purpose): Promise<AssistantMessage>;
  emit(e: Event): void;
  script(call: ToolCall, run: () => Promise<ToolResultMessage>): Promise<ToolResultMessage>;
}

export type Phase = "init" | "view" | "remember";

export interface Ctx {
  io: IO;
  system: string;
  tools: Toolset;
  window: number;
  turn: number;
  phase?: Phase;
  context?: Messages;
  task?: DslMessage;
  overflow?: boolean;
  signal?: AbortSignal;
}

export type Rewrite = (msgs: Messages, ctx: Ctx) => Messages | Promise<Messages>;
export type Think = (context: Messages, ctx: Ctx) => Promise<AssistantMessage>;
export type Act = (reply: AssistantMessage, ctx: Ctx) => Promise<ToolResultMessage[]>;
export interface TurnInfo {
  reply: AssistantMessage;
  results: ToolResultMessage[];
  messages: Messages;
  turn: number;
}
export type Stop = (t: TurnInfo) => boolean;

export type LocalTool = (call: ToolCall, reply: AssistantMessage, ctx: Ctx) => Promise<ToolResultMessage>;

export interface Toolset {
  name: string;
  declare(world: readonly ToolInfo[]): Tool[];
  local?: Record<string, LocalTool>;
  guidelines?: string;
}

export interface Result {
  messages: Messages;
  turns: number;
  reason: "completed" | "context_overflow";
}

export interface Run {
  io: IO;
  window?: number;
  tools?: Toolset;
  signal?: AbortSignal;
  remember?: (r: Rewrite) => Rewrite;
}

export type Program = (task: string, run: Run) => Promise<Result>;
