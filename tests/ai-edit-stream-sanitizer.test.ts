import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AiEditStreamSanitizer,
  createAiEditStreamSanitizer,
} from "@/lib/client/ai-edit-stream-sanitizer";

/**
 * Reference implementation matching the original ResumeBuilderView.tsx regex chain.
 */
function referenceSanitize(raw: string): { snapshot: string; hasContent: boolean } {
  const snapshot = raw
    .replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "")
    .replace(/^```(?:markdown|md)?\s*/i, "")
    .replace(/```$/i, "");
  return { snapshot, hasContent: snapshot.trim().length > 0 };
}

function assertMatchesReferenceAtEveryStep(chunks: readonly string[], label: string): void {
  const sanitizer = createAiEditStreamSanitizer();
  let raw = "";
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    raw += chunk;
    sanitizer.push(chunk);
    const expected = referenceSanitize(raw);
    assert.equal(
      sanitizer.getSnapshot(),
      expected.snapshot,
      `${label}: snapshot mismatch at chunk #${i} (${JSON.stringify(chunk)}), raw=${JSON.stringify(raw)}`,
    );
    assert.equal(
      sanitizer.hasContent,
      expected.hasContent,
      `${label}: hasContent mismatch at chunk #${i} (${JSON.stringify(chunk)}), raw=${JSON.stringify(raw)}`,
    );
  }
}

function splitBySize(input: string, size: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < input.length; i += size) {
    chunks.push(input.slice(i, i + size));
  }
  return chunks;
}

describe("AiEditStreamSanitizer", () => {
  it("matches reference regex chain across split <think> and </think> tags", () => {
    const samples = [
      "<think>internal reasoning</think># Alex Chen\n- Engineer",
      "<THINK>UPPERCASE THOUGHT</ThInK>```markdown\n# Resume\n```",
      "Before <thi",
      "Before <think>unclosed thought",
      "Before <think>nested <think>still inside</think>After",
      "Before <thi<think>hidden</think>Visible",
      "<think>attempt </th</think>Done",
      "<think>first</think>Mid<think>second</think>End<think>third unclosed",
      "a < b && c < t && d < th && e < thi && f < thin && g < think && h </think> ok",
    ];

    for (const sample of samples) {
      for (const chunkSize of [1, 2, 3, 5, 7, sample.length || 1]) {
        assertMatchesReferenceAtEveryStep(
          splitBySize(sample, chunkSize),
          `think sample (size=${chunkSize})`,
        );
      }
    }
  });

  it("matches reference regex chain across split opening and closing fences", () => {
    const samples = [
      "```markdown\n# Resume\n- Bullet\n```",
      "```MARKDOWN   \n\t# Resume\n```",
      "```md\n# Resume\n```",
      "```MD\r\n# Resume\n```",
      "```\n# Resume\n```",
      "```# Direct heading```",
      "``not a fence``",
      "`single`",
      "```m",
      "```mark",
      "```mark\n# Heading",
      "```mdx\n# Heading",
      "```markdownx\n# Heading",
      "``` markdown\n# Heading",
      "``````",
      "```m```",
      "   ```",
      "   ```<thi",
      "# Hi```<think>trailing thought</think>",
      "# Hi```<think>unclosed trailing thought",
      "# Hi`<think>split fence</think>``",
      "```m<think>inside lang</think>d\n# Heading\n```",
      "```<think>before lang</think>markdown\n# Heading\n```",
    ];

    for (const sample of samples) {
      for (const chunkSize of [1, 2, 3, 4, sample.length || 1]) {
        assertMatchesReferenceAtEveryStep(
          splitBySize(sample, chunkSize),
          `fence sample (size=${chunkSize})`,
        );
      }
    }
  });

  it("handles whitespace-only streams, empty chunks, and unclosed think-only streams", () => {
    assertMatchesReferenceAtEveryStep(["", " ", "\n", "\t", "  \r\n "], "whitespace only");
    assertMatchesReferenceAtEveryStep(
      ["```", "markdown", "\n", "   ", "\t\n", "```"],
      "fence with whitespace only",
    );
    assertMatchesReferenceAtEveryStep(
      ["<thi", "nk>", "still thinking...", "   ", "</th"],
      "unclosed think only",
    );
    assertMatchesReferenceAtEveryStep(
      ["   ", "<thi", "nk>", "hidden", "</thi", "nk>", "   "],
      "whitespace around think",
    );
  });

  it("handles targeted chunk boundaries splitting tags and fences", () => {
    assertMatchesReferenceAtEveryStep(
      ["<thi", "nk>", "step 1", "</th", "ink>", "``", "`mark", "down", "\n  ", "# Title", "\n``", "`"],
      "targeted split boundaries",
    );
  });

  it("scales linearly in scanned characters with stream length", () => {
    function runStream(bodyChunkCount: number): {
      scannedChars: number;
      inputChars: number;
      snapshot: string;
    } {
      const sanitizer = new AiEditStreamSanitizer();
      const chunks: string[] = [
        "<think>Analyzing resume structure and quantifying achievements...</think>",
        "```markdown\n",
      ];
      for (let i = 0; i < bodyChunkCount; i++) {
        chunks.push(`- Built distributed pipeline #${i} with 99.99% uptime\n`);
      }
      chunks.push("```");

      let inputChars = 0;
      for (const chunk of chunks) {
        inputChars += chunk.length;
        sanitizer.push(chunk);
      }

      return {
        scannedChars: sanitizer.scannedChars,
        inputChars,
        snapshot: sanitizer.getSnapshot(),
      };
    }

    const run1k = runStream(1000);
    const run2k = runStream(2000);

    // Every input character is scanned exactly once (O(N), not O(K * N)).
    assert.equal(run1k.scannedChars, run1k.inputChars);
    assert.equal(run2k.scannedChars, run2k.inputChars);

    // Doubling chunk count should ~double scanned chars (well below quadratic 4x).
    const ratio = run2k.scannedChars / run1k.scannedChars;
    assert.ok(
      ratio > 1.8 && ratio < 2.2,
      `Expected linear scaling ratio ~2.0, got ${ratio.toFixed(3)}`,
    );

    // Verify snapshot output matches expected clean markdown.
    assert.ok(run2k.snapshot.startsWith("- Built distributed pipeline #0"));
    assert.ok(!run2k.snapshot.includes("<think>"));
    assert.ok(!run2k.snapshot.endsWith("```"));
  });
});
