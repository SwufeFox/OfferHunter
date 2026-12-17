import type { Act, Program, Rewrite, Stop, Think } from "./core/types";
import { loop } from "./loop";
import {
  chain,
  DEFAULT_SYSTEM,
  historyPolicy,
  makeContext,
  type OneOrMany,
  type SessionOptions,
} from "./session";
import { runTools } from "./steps/act/run-tools";
import { noToolCalls } from "./steps/stop/no-tool-calls";
import { llm } from "./steps/think/llm";

export { DEFAULT_SYSTEM };

export interface AgentSpec extends SessionOptions {
  init?: OneOrMany<Rewrite>;
  think?: Think;
  act?: Act;
  stop?: Stop;
}

export function agent(spec: AgentSpec | (() => AgentSpec)): Program {
  return async (task, run) => {
    const policy = typeof spec === "function" ? spec() : spec;
    const ctx = makeContext(task, run, policy);
    const history = await chain(policy.init, "init")([ctx.task], ctx);

    return loop(
      {
        view: chain(policy.view, "view"),
        think: policy.think ?? llm,
        act: policy.act ?? runTools(),
        stop: policy.stop ?? noToolCalls,
        remember: historyPolicy(run, policy.remember),
      },
      history,
      ctx
    );
  };
}
