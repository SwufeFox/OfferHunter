import { isContextOverflow as piIsContextOverflow } from "@earendil-works/pi-ai";
import type { AssistantMessage, World } from "./types";

export function isContextOverflow(
  reply: AssistantMessage,
  world: Pick<World, "model" | "isOverflow">
): boolean {
  return world.isOverflow
    ? world.isOverflow(reply)
    : piIsContextOverflow(reply, world.model.contextWindow);
}
