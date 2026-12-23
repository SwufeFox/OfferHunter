import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import {
  CSS_STARTED_STAGE,
  createDesignStreamStageScanner,
} from "@/lib/design-resume-stream";

/**
 * Reference baseline matching the original per-delta full-buffer scan behavior
 * in src/app/api/design-resume/route.ts prior to the incremental scanner.
 */
function scanWithBaselineFullBuffer(chunks: string[]): string[] {
  let fullText = "";
  const emittedStages = new Set<string>();
  let cssStartedEmitted = false;
  const events: string[] = [];

  for (const delta of chunks) {
    if (!delta) continue;
    fullText += delta;
    for (const m of fullText.matchAll(/^STAGE\s*[:：]\s*(.+)$/gim)) {
      const stageText = m[1]?.trim();
      if (stageText && fullText.includes(`${m[0]}\n`) && !emittedStages.has(stageText)) {
        emittedStages.add(stageText);
        events.push(stageText);
      }
    }
    if (!cssStartedEmitted && /```css/i.test(fullText)) {
      cssStartedEmitted = true;
      events.push(CSS_STARTED_STAGE);
    }
  }
  return events;
}

function scanWithIncremental(chunks: string[]): string[] {
  const scanner = createDesignStreamStageScanner();
  const events: string[] = [];
  for (const delta of chunks) {
    events.push(...scanner.push(delta));
  }
  return events;
}

function buildCssStreamChunks(targetBytes: number, chunkSize: number): string[] {
  const header = [
    "STAGE: 解析视觉风格关键词与主辅色板",
    "STAGE: 构建 A4 网格与字体层级规范",
    "STAGE: 注入卡片圆角与打印色彩保护",
    "NOTE: 高对比度瑞士网格风，清晰易读且适合 A4 打印",
    "```css",
    "",
  ].join("\n");

  const ruleTemplate =
    ".resume-sheet .exp-item:nth-child(odd) { border-left: 3px solid #1f2937; padding: 8px 12px; margin-bottom: 10px; }\n";
  const cssParts: string[] = [header];
  let totalLen = header.length;
  while (totalLen < targetBytes - 4) {
    cssParts.push(ruleTemplate);
    totalLen += ruleTemplate.length;
  }
  cssParts.push("```\n");
  const fullPayload = cssParts.join("").slice(0, targetBytes);

  const chunks: string[] = [];
  for (let i = 0; i < fullPayload.length; i += chunkSize) {
    chunks.push(fullPayload.slice(i, i + chunkSize));
  }
  return chunks;
}

describe("createDesignStreamStageScanner", () => {
  it("handles split-token STAGE: lines across small deltas", () => {
    const chunks = [
      "ST",
      "AGE",
      ": ",
      "提炼赛博",
      "朋克霓虹配色",
      "\nSTA",
      "GE: 构建",
      "双栏排版网格\n",
      "STAGE: 微调 A4 打印边距\n",
      "NOTE: 霓虹深色页首\n",
      "```css\n.resume-sheet { color: #111; }\n```",
    ];
    const events = scanWithIncremental(chunks);
    assert.deepEqual(events, [
      "提炼赛博朋克霓虹配色",
      "构建双栏排版网格",
      "微调 A4 打印边距",
      CSS_STARTED_STAGE,
    ]);
    assert.deepEqual(events, scanWithBaselineFullBuffer(chunks));
  });

  it("supports fullwidth colons and case-insensitive stage prefix", () => {
    const chunks = [
      "stage：提取极简黑白灰调性\n",
      "Stage :  配置清晰字重层级\n",
      "STAGE ： 设置 A4 留白比例\n",
    ];
    const events = scanWithIncremental(chunks);
    assert.deepEqual(events, [
      "提取极简黑白灰调性",
      "配置清晰字重层级",
      "设置 A4 留白比例",
    ]);
    assert.deepEqual(events, scanWithBaselineFullBuffer(chunks));
  });

  it("deduplicates repeated STAGE messages while preserving order", () => {
    const chunks = [
      "STAGE: 调制主色调\n",
      "STAGE: 调制主色调\n",
      "STAGE: 调整行高与边距\n",
      "STAGE: 调制主色调\n",
    ];
    const events = scanWithIncremental(chunks);
    assert.deepEqual(events, ["调制主色调", "调整行高与边距"]);
    assert.deepEqual(events, scanWithBaselineFullBuffer(chunks));
  });

  it("handles CRLF line endings including split \\r and \\n across chunks", () => {
    const chunks = [
      "STAGE: 第一步\r\n",
      "STAGE: 第二步\r",
      "\nNOTE: 总结\r\n",
      "```CSS\r\n.resume-sheet {}\r\n```",
    ];
    const events = scanWithIncremental(chunks);
    assert.deepEqual(events, ["第一步", "第二步", CSS_STARTED_STAGE]);
  });

  it("ignores empty STAGE lines, indented STAGE lines, and unterminated trailing STAGE lines", () => {
    const chunks = [
      "STAGE:   \n",
      "NOTE: normal line\n",
      "  STAGE: indented should not match\n",
      "STAGE: 有效步骤\n",
      "STAGE: 未换行结束",
    ];
    const events = scanWithIncremental(chunks);
    assert.deepEqual(events, ["有效步骤"]);
  });

  it("detects ```css fence split character-by-character across deltas", () => {
    const chunks = [
      "STAGE: 准备样式\n",
      "NOTE: 简述\n",
      "`",
      "`",
      "`",
      "c",
      "s",
      "s",
      "\n.resume-sheet { padding: 12mm; }",
    ];
    const scanner = createDesignStreamStageScanner();
    const emittedPerChunk = chunks.map((c) => scanner.push(c));

    assert.deepEqual(emittedPerChunk[0], ["准备样式"]);
    assert.deepEqual(emittedPerChunk[1], []);
    assert.deepEqual(emittedPerChunk[2], []);
    assert.deepEqual(emittedPerChunk[3], []);
    assert.deepEqual(emittedPerChunk[4], []);
    assert.deepEqual(emittedPerChunk[5], []);
    assert.deepEqual(emittedPerChunk[6], []);
    assert.deepEqual(emittedPerChunk[7], [CSS_STARTED_STAGE]);
    assert.deepEqual(emittedPerChunk[8], []);
  });

  it("processes STAGE lines before setting cssStartedEmitted when both arrive in one delta", () => {
    const chunks = [
      "STAGE: 步骤一\nSTAGE: 步骤二\n```css\n.resume-sheet { color: #000; }\n```",
    ];
    const events = scanWithIncremental(chunks);
    assert.deepEqual(events, ["步骤一", "步骤二", CSS_STARTED_STAGE]);
    assert.deepEqual(events, scanWithBaselineFullBuffer(chunks));
  });

  it("stops scanning immediately after cssStartedEmitted becomes true", () => {
    const scanner = createDesignStreamStageScanner();
    assert.deepEqual(scanner.push("STAGE: 前置步骤\n```css\n"), [
      "前置步骤",
      CSS_STARTED_STAGE,
    ]);
    assert.deepEqual(scanner.push("STAGE: CSS 内部不应被触发\n"), []);
    assert.deepEqual(scanner.push("```css\n"), []);
  });

  it("handles streams with no CSS fence including single-line minified CSS in O(N)", () => {
    const chunks: string[] = ["STAGE: 无代码块回退\n", "NOTE: 纯 CSS 输出\n"];
    // 14 KB single-line minified CSS with no newlines and no ```css fence
    const minifiedChunk = ".resume-sheet{color:#111;margin:0;padding:8px;}";
    for (let i = 0; i < 300; i++) {
      chunks.push(minifiedChunk);
    }

    const start = performance.now();
    const events = scanWithIncremental(chunks);
    const elapsedMs = performance.now() - start;

    assert.deepEqual(events, ["无代码块回退"]);
    assert.ok(elapsedMs < 50, `Expected single-line O(N) scan < 50ms, got ${elapsedMs.toFixed(2)}ms`);
  });

  it("scans a 3,506-chunk 14 KB CSS stream in O(N) and matches baseline output", () => {
    // 3,506 chunks of 4 chars = 14,024 bytes (~14 KB), matching the reported workload
    const chunks14k = buildCssStreamChunks(3_506 * 4, 4);
    assert.equal(chunks14k.length, 3_506);

    const baselineEvents = scanWithBaselineFullBuffer(chunks14k);
    const incrementalEvents = scanWithIncremental(chunks14k);
    assert.deepEqual(incrementalEvents, baselineEvents);
    assert.deepEqual(incrementalEvents, [
      "解析视觉风格关键词与主辅色板",
      "构建 A4 网格与字体层级规范",
      "注入卡片圆角与打印色彩保护",
      CSS_STARTED_STAGE,
    ]);

    // Warm up JIT
    for (let i = 0; i < 5; i++) {
      scanWithIncremental(chunks14k);
    }

    // Measure 14 KB (3,506 chunks) vs 56 KB (14,024 chunks, 4x input)
    const chunks56k = buildCssStreamChunks(3_506 * 16, 4);
    const iterations = 20;

    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) {
      scanWithIncremental(chunks14k);
    }
    const avg14kMs = (performance.now() - t0) / iterations;

    const t1 = performance.now();
    for (let i = 0; i < iterations; i++) {
      scanWithIncremental(chunks56k);
    }
    const avg56kMs = (performance.now() - t1) / iterations;

    // Incremental scan of 14 KB should be well under 2ms (baseline was ~23ms)
    assert.ok(
      avg14kMs < 2,
      `Expected incremental 14 KB scan < 2ms, got ${avg14kMs.toFixed(3)}ms`,
    );
    // 4x input should stay well below quadratic (16x) scaling
    assert.ok(
      avg56kMs < Math.max(avg14kMs * 8, 2),
      `Expected linear scaling for 4x input: 14KB=${avg14kMs.toFixed(3)}ms, 56KB=${avg56kMs.toFixed(3)}ms`,
    );
  });
});
