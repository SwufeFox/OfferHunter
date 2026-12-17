import { defineCompaction, splitByTokens, windowUsed } from "../../lib/compaction";
import { handoffMessage } from "../../lib/msg";

const NOTE = "truncation-note";

export function truncate({ threshold = 0.8, target = 0.5 } = {}) {
  return defineCompaction({
    name: "truncate",
    when: windowUsed(threshold),
    rewrite(history, { window }) {
      const task = history.find((m) => m.role === "user");
      const work = history.filter(
        (m) => m !== task && !(m.role === "custom" && m.customType === NOTE)
      );
      const [dropped, recent] = splitByTokens(work, target * window);
      if (!dropped.length) return history;

      const marker = handoffMessage(NOTE, "[Earlier messages were dropped to save context.]", history);
      return task ? [task, marker, ...recent] : [marker, ...recent];
    },
  });
}
