import type { Think } from "../../core/types";

export const llm: Think = (context, ctx) =>
  ctx.io.llm(
    { system: ctx.system, messages: context, tools: ctx.tools.declare(ctx.io.tools) },
    ctx.signal
  );
