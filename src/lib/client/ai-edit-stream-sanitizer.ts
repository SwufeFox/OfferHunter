const OPEN_THINK_TAG = "<think>";
const CLOSE_THINK_TAG = "</think>";
const FENCE_LANG_LONG = "markdown";
const FENCE_LANG_SHORT = "md";

type FenceState = "fence_ticks" | "fence_lang" | "fence_ws" | "done";

/**
 * Incrementally sanitizes streamed AI resume edit markdown in O(N) total time.
 *
 * Character-for-character equivalent to stripping case-insensitive
 * `<think>...</think>` blocks (including unclosed blocks), a leading
 * ``` or ```markdown / ```md fence with optional whitespace, and a
 * trailing ``` fence.
 *
 * Designed so SSE `delta` handlers only call `push(chunk)` (O(chunk.length)),
 * while `requestAnimationFrame` callbacks check `hasContent` (O(1)) and call
 * `getSnapshot()` at most once per animation frame.
 */
export class AiEditStreamSanitizer {
  // Stage 1: <think>...</think> state
  private inThink = false;
  // Holds up to 6 chars outside <think> (partial "<think>") or 7 chars inside (partial "</think>")
  private tagCarry = "";

  // Stage 2: leading ```(?:markdown|md)?\s* state
  private fenceState: FenceState = "fence_ticks";
  private fenceBuf = "";
  private langBuf = "";

  // Stage 3: committed output chunks + O(1) trailing-fence & content tracking
  private outputChunks: string[] = [];
  private outputLength = 0;
  private firstNonWsIndex = -1;
  private tail3 = "";

  // Total characters scanned across push() calls (linear in stream length)
  private _scannedChars = 0;

  get scannedChars(): number {
    return this._scannedChars;
  }

  /**
   * O(1) check equivalent to `this.getSnapshot().trim().length > 0`.
   */
  get hasContent(): boolean {
    if (!this.inThink && this.tagCarry.length > 0) {
      return true;
    }
    if (this.fenceBuf.length > 0 || this.langBuf.length > 0) {
      return true;
    }
    const effectiveLength =
      this.tail3 === "```" ? this.outputLength - 3 : this.outputLength;
    return this.firstNonWsIndex !== -1 && this.firstNonWsIndex < effectiveLength;
  }

  push(chunk: string): void {
    if (!chunk) return;
    this._scannedChars += chunk.length;

    let pos = 0;
    const len = chunk.length;

    while (pos < len) {
      if (this.inThink) {
        if (this.tagCarry.length === 0) {
          const lt = chunk.indexOf("<", pos);
          if (lt === -1) {
            return;
          }
          pos = lt;
        }

        const ch = chunk[pos++];
        const expected = CLOSE_THINK_TAG[this.tagCarry.length];
        if (ch.toLowerCase() === expected) {
          this.tagCarry += ch;
          if (this.tagCarry.length === CLOSE_THINK_TAG.length) {
            this.inThink = false;
            this.tagCarry = "";
          }
        } else {
          // Every character in "</think>" is distinct, so only '<' can restart a match.
          this.tagCarry = ch === "<" ? "<" : "";
        }
      } else {
        if (this.tagCarry.length === 0) {
          const lt = chunk.indexOf("<", pos);
          if (lt === -1) {
            this.feedStage2(chunk.slice(pos));
            return;
          }
          if (lt > pos) {
            this.feedStage2(chunk.slice(pos, lt));
            pos = lt;
          }
        }

        const ch = chunk[pos++];
        const expected = OPEN_THINK_TAG[this.tagCarry.length];
        if (ch.toLowerCase() === expected) {
          this.tagCarry += ch;
          if (this.tagCarry.length === OPEN_THINK_TAG.length) {
            this.inThink = true;
            this.tagCarry = "";
          }
        } else {
          // Flush non-matching prefix to Stage 2.
          // Every character in "<think>" is distinct, so only '<' can restart a match.
          const flush = this.tagCarry;
          if (ch === "<") {
            this.tagCarry = "<";
            if (flush) this.feedStage2(flush);
          } else {
            this.tagCarry = "";
            this.feedStage2(flush + ch);
          }
        }
      }
    }
  }

  getSnapshot(): string {
    let base: string;
    if (this.outputChunks.length === 0) {
      base = "";
    } else if (this.outputChunks.length === 1) {
      base = this.outputChunks[0];
    } else {
      base = this.outputChunks.join("");
      this.outputChunks = [base];
    }

    const pendingFence =
      this.fenceState === "fence_ticks"
        ? this.fenceBuf
        : this.fenceState === "fence_lang"
          ? this.langBuf
          : "";
    const pendingTag = this.inThink ? "" : this.tagCarry;

    const combined =
      pendingFence || pendingTag ? pendingFence + base + pendingTag : base;

    return combined.endsWith("```") ? combined.slice(0, -3) : combined;
  }

  private feedStage2(text: string): void {
    if (!text) return;

    if (this.fenceState === "done") {
      this.emitOutput(text);
      return;
    }

    let pos = 0;
    const len = text.length;

    while (pos < len) {
      if (this.fenceState === "done") {
        this.emitOutput(text.slice(pos));
        return;
      }

      if (this.fenceState === "fence_ticks") {
        const ch = text[pos++];
        if (ch === "`") {
          this.fenceBuf += ch;
          if (this.fenceBuf.length === 3) {
            this.fenceBuf = "";
            this.fenceState = "fence_lang";
          }
        } else {
          const flush = this.fenceBuf + ch;
          this.fenceBuf = "";
          this.fenceState = "done";
          this.emitOutput(flush);
        }
      } else if (this.fenceState === "fence_lang") {
        const ch = text[pos++];
        const candidate = (this.langBuf + ch).toLowerCase();

        if (candidate === FENCE_LANG_SHORT || candidate === FENCE_LANG_LONG) {
          this.langBuf = "";
          this.fenceState = "fence_ws";
        } else if (
          FENCE_LANG_LONG.startsWith(candidate) ||
          FENCE_LANG_SHORT.startsWith(candidate)
        ) {
          this.langBuf += ch;
        } else if (this.langBuf.length === 0 && !/\S/.test(ch)) {
          // Matched empty language tag + first whitespace char of \s*
          this.fenceState = "fence_ws";
        } else {
          const flush = this.langBuf + ch;
          this.langBuf = "";
          this.fenceState = "done";
          this.emitOutput(flush);
        }
      } else {
        // fence_ws: consume all leading whitespace via /\S/
        const slice = pos === 0 ? text : text.slice(pos);
        const nonWsIdx = slice.search(/\S/);
        if (nonWsIdx === -1) {
          return;
        }
        this.fenceState = "done";
        this.emitOutput(slice.slice(nonWsIdx));
        return;
      }
    }
  }

  private emitOutput(text: string): void {
    if (!text) return;
    if (this.firstNonWsIndex === -1) {
      const nonWsIdx = text.search(/\S/);
      if (nonWsIdx !== -1) {
        this.firstNonWsIndex = this.outputLength + nonWsIdx;
      }
    }
    this.outputChunks.push(text);
    this.outputLength += text.length;
    if (text.length >= 3) {
      this.tail3 = text.slice(-3);
    } else {
      this.tail3 = (this.tail3 + text).slice(-3);
    }
  }
}

export function createAiEditStreamSanitizer(): AiEditStreamSanitizer {
  return new AiEditStreamSanitizer();
}
