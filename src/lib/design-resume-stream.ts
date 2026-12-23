export const CSS_STARTED_STAGE = "正在精绘 A4 排版样式表…";

const STAGE_LINE_RE = /^STAGE\s*[:：]\s*(.+)$/i;
const CSS_FENCE_RE = /```css/i;
const FENCE_OVERLAP_LEN = 5; // "```css".length - 1
const STAGE_PREFIX = "stage";

export interface DesignStreamStageScanner {
  push(delta: string): string[];
}

function canStartWithStage(text: string): boolean {
  if (text.length === 0) return true;
  const checkLen = Math.min(text.length, STAGE_PREFIX.length);
  return STAGE_PREFIX.startsWith(text.slice(0, checkLen).toLowerCase());
}

/**
 * Incremental O(N) line-buffered scanner for `/api/design-resume` LLM token deltas.
 * Extracts newline-terminated `STAGE:` trace messages and detects the start of the
 * ```` ```css ```` fence, stopping all further scanning once CSS output begins.
 */
export function createDesignStreamStageScanner(): DesignStreamStageScanner {
  let pendingLine = "";
  let pendingLineCanBeStage = true;
  const emittedStages = new Set<string>();
  let cssStartedEmitted = false;

  const emitStageIfNew = (line: string, emitted: string[]) => {
    const cleanLine = line.endsWith("\r") ? line.slice(0, -1) : line;
    const match = STAGE_LINE_RE.exec(cleanLine);
    const stageText = match?.[1]?.trim();
    if (stageText && !emittedStages.has(stageText)) {
      emittedStages.add(stageText);
      emitted.push(stageText);
    }
  };

  const markCssStarted = (emitted: string[]) => {
    cssStartedEmitted = true;
    pendingLine = "";
    pendingLineCanBeStage = false;
    emitted.push(CSS_STARTED_STAGE);
  };

  return {
    push(delta: string): string[] {
      if (cssStartedEmitted || !delta) return [];

      const emitted: string[] = [];
      let newlineIdx = delta.indexOf("\n");

      // Fast path: no newline in this delta, so no completed lines.
      // Only test the 5-character overlap window + delta for ```css.
      if (newlineIdx === -1) {
        const overlapWindow =
          (pendingLine.length > FENCE_OVERLAP_LEN
            ? pendingLine.slice(-FENCE_OVERLAP_LEN)
            : pendingLine) + delta;

        if (CSS_FENCE_RE.test(overlapWindow)) {
          markCssStarted(emitted);
          return emitted;
        }

        if (pendingLineCanBeStage) {
          pendingLine += delta;
          if (!canStartWithStage(pendingLine)) {
            pendingLineCanBeStage = false;
            pendingLine = pendingLine.slice(-FENCE_OVERLAP_LEN);
          }
        } else {
          pendingLine = overlapWindow.slice(-FENCE_OVERLAP_LEN);
        }

        return emitted;
      }

      // First completed line combines pendingLine with delta[0..newlineIdx).
      const firstSegment = delta.slice(0, newlineIdx);
      if (pendingLineCanBeStage) {
        const fullLine = pendingLine + firstSegment;
        emitStageIfNew(fullLine, emitted);
        if (CSS_FENCE_RE.test(fullLine)) {
          markCssStarted(emitted);
          return emitted;
        }
      } else {
        // pendingLine is already bounded to <= FENCE_OVERLAP_LEN chars.
        if (CSS_FENCE_RE.test(pendingLine + firstSegment)) {
          markCssStarted(emitted);
          return emitted;
        }
      }

      pendingLine = "";
      pendingLineCanBeStage = true;

      // Process any additional newline-terminated lines inside delta.
      let offset = newlineIdx + 1;
      while ((newlineIdx = delta.indexOf("\n", offset)) !== -1) {
        const line = delta.slice(offset, newlineIdx);
        emitStageIfNew(line, emitted);
        if (CSS_FENCE_RE.test(line)) {
          markCssStarted(emitted);
          return emitted;
        }
        offset = newlineIdx + 1;
      }

      // Handle trailing unterminated remainder after the last newline.
      const remainder = delta.slice(offset);
      if (remainder) {
        if (CSS_FENCE_RE.test(remainder)) {
          markCssStarted(emitted);
          return emitted;
        }
        if (canStartWithStage(remainder)) {
          pendingLine = remainder;
          pendingLineCanBeStage = true;
        } else {
          pendingLine = remainder.slice(-FENCE_OVERLAP_LEN);
          pendingLineCanBeStage = false;
        }
      }

      return emitted;
    },
  };
}
