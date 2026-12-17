import { isContextOverflow } from "./core/overflow";
import type { Act, Ctx, Messages, Result, Rewrite, Stop, Think } from "./core/types";
import { recover } from "./session";

export interface Roles {
  view: Rewrite;
  think: Think;
  act: Act;
  stop: Stop;
  remember: Rewrite;
}

export async function loop(roles: Roles, history: Messages, ctx: Ctx): Promise<Result> {
  const { view, think, act, stop, remember } = roles;
  let retries = 0;

  for (let turn = 1; ; turn++) {
    ctx.turn = turn;
    const context = await view(history, ctx);
    const reply = await think(context, ctx);

    if (isContextOverflow(reply, ctx.io)) {
      const smaller = await recover(history, ctx, remember, ++retries);
      if (!smaller) return { messages: history, turns: turn, reason: "context_overflow" };
      history = smaller;
      continue;
    }

    retries = 0;
    const results = await act(reply, { ...ctx, context });
    history = [...history, reply, ...results];
    ctx.io.emit({ type: "turn", turn, reply, results });

    if (stop({ reply, results, messages: history, turn })) {
      return { messages: history, turns: turn, reason: "completed" };
    }

    history = await remember(history, ctx);
  }
}
