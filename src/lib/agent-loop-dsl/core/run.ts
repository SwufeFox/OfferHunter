import { contentText } from "@earendil-works/pi-ai";
import type { Event, IO, ToolResultMessage, World } from "./types";

export class OutOfFuel extends Error {}

export type IOLog = {
  kind: "llm" | "tool" | "read" | "script";
  req: unknown;
  res: unknown;
  nested?: number;
  done?: boolean;
}[];

const key = (x: unknown) => JSON.stringify(x, (k, v) => (k === "timestamp" ? undefined : v));
const finished = (e: IOLog[number]) => e.done ?? (e.kind === "read" || e.res !== undefined);

/**
 * Wrap a World with fuel metering, record/replay, and typed Event emission.
 * Directly adapted from mizorewww/agent-loop-dsl/src/core/run.ts.
 */
export function guard(
  world: World,
  o: { fuel: number; emit?: (e: Event) => void; record?: IOLog; replay?: IOLog }
) {
  let fuel = o.fuel;
  let cursor = 0;
  let replaying = !!o.replay;
  const emit = o.emit ?? (() => {});
  const scripts = new Map<string, number>();

  function reserve(kind: IOLog[number]["kind"], req: unknown): IOLog[number] {
    if (--fuel < 0) throw new OutOfFuel(`fuel exhausted (${o.fuel})`);
    const entry: IOLog[number] = { kind, req, res: undefined, done: false };
    o.record?.push(entry);
    return entry;
  }

  function next(kind: IOLog[number]["kind"], req: unknown): IOLog[number] | undefined {
    const r = replaying ? o.replay![cursor] : undefined;
    return r && r.kind === kind && key(r.req) === key(req) && finished(r) ? r : undefined;
  }

  async function call<T>(
    kind: IOLog[number]["kind"],
    req: unknown,
    live: () => Promise<T>,
    parent?: string
  ): Promise<{ res: T; replayed: boolean }> {
    const entry = reserve(kind, req);
    if (parent && scripts.has(parent)) scripts.set(parent, scripts.get(parent)! + 1);
    const recorded = next(kind, req);
    if (recorded) {
      cursor++;
      entry.res = recorded.res;
      entry.done = true;
      return { res: recorded.res as T, replayed: true };
    }
    replaying = false;
    entry.res = await live();
    entry.done = true;
    return { res: entry.res as T, replayed: false };
  }

  const io: IO & { fuelLeft(): number } = {
    model: world.model,
    tools: world.tools,
    ...(world.thinking === undefined ? {} : { thinking: world.thinking }),
    ...(world.isOverflow ? { isOverflow: world.isOverflow.bind(world) } : {}),
    emit,
    async llm(req, signal, purpose = "main") {
      const { res, replayed } = await call("llm", req, () => world.llm(req, signal));
      emit({ type: "llm", purpose, req, res, replayed });
      return res;
    },
    async tool(c, ctx, signal) {
      const { res, replayed } = await call("tool", c, () => world.tool(c, ctx, signal), ctx.parent);
      emit({ type: "tool", call: c, res, replayed, ...(ctx.parent ? { parent: ctx.parent } : {}) });
      return res;
    },
    async script(c, run) {
      const entry = reserve("script", c);
      entry.nested = 0;
      scripts.set(c.id, 0);
      try {
        entry.res = await run();
        entry.done = true;
      } finally {
        entry.nested = scripts.get(c.id)!;
        scripts.delete(c.id);
      }
      emit({ type: "script", call: c, res: entry.res as ToolResultMessage, replayed: false });
      return entry.res as ToolResultMessage;
    },
    async readFile(path, signal) {
      const { res, replayed } = await call("read", path, () => world.readFile(path, signal));
      emit({ type: "read", path, res, replayed });
      return res;
    },
    fuelLeft: () => Math.max(fuel, 0),
  };
  return io;
}

export function tally() {
  const s = {
    peakContextTokens: 0,
    llmCalls: 0,
    toolCalls: 0,
    toolErrors: 0,
    fileReads: 0,
    llmMs: 0,
    toolMs: 0,
    cost: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    compactions: [] as Omit<Extract<Event, { type: "compaction" }>, "messages">[],
    projections: 0,
  };

  function add(e: Event) {
    if (e.type === "llm") {
      const u = e.res.usage;
      s.llmCalls++;
      s.llmMs += e.res.durationMs ?? 0;
      s.cost += u.cost.total;
      s.tokens.input += u.input;
      s.tokens.output += u.output;
      s.tokens.cacheRead += u.cacheRead;
      s.tokens.cacheWrite += u.cacheWrite;
      s.tokens.total += u.input + u.output + u.cacheRead + u.cacheWrite;
      s.peakContextTokens = Math.max(s.peakContextTokens, u.input + u.cacheRead + u.cacheWrite);
    } else if (e.type === "tool") {
      s.toolCalls++;
      s.toolMs += e.res.durationMs ?? 0;
      if (e.res.isError) s.toolErrors++;
      void contentText(e.res.content);
    } else if (e.type === "read") {
      s.fileReads++;
    } else if (e.type === "compaction") {
      const { messages: _, ...rest } = e;
      if (e.phase === "view") s.projections++;
      else s.compactions.push(rest);
    }
  }

  return { add, stats: s };
}
