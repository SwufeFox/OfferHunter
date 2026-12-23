import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import {
  AVATAR_PLACEHOLDER,
  hydrateAvatarHtml,
  resolveMaterialImageUrl,
  stripInlinedAvatarHtml,
} from "@/lib/avatar-placeholder";
import { buildResumeDocumentHtml } from "@/lib/resume-html";
import {
  normalizeStore,
  projectLeanStore,
  type OfferHuntDatabase,
  type StoredOfferRecord,
} from "@/lib/storage/db";
import { matchesIfNoneMatch } from "@/lib/storage/store-http";
import { applyStoreMutation } from "@/lib/store-mutations";
import { renderOfferHunterHtml } from "@/lib/templates/offerhunter-renderer";

const SAMPLE_AVATAR = `data:image/jpeg;base64,${Buffer.from("fake-avatar-bytes-1234567890").toString("base64")}`;

function makeOffer(id: string, html: string): StoredOfferRecord {
  return {
    id,
    company: `Company ${id}`,
    role: "Senior Frontend Engineer",
    location: "Shanghai",
    source: "Web",
    tier: "A",
    matchScore: 92,
    missingGaps: [],
    jdHighlights: ["TypeScript", "React", "Next.js"],
    sourceUrl: "https://example.com/jobs/1",
    companyUrl: "https://example.com",
    aestheticDna: {
      vibe: "Clean editorial",
      primaryColor: "#0b57d0",
      secondaryColor: "#1f1f1f",
      backgroundColor: "#ffffff",
      inkColor: "#1f1f1f",
      fontStyle: "sans",
      fontDetected: "Inter",
      copyTone: "concise",
      visualSignals: [],
      inspectedUrl: "https://example.com",
      liveInspected: false,
    },
    tailoredResume: {
      adaptationNotes: ["Highlight performance"],
      highlight: "Performance specialist",
      oneLineIntro: "Built fast web apps",
      projects: [],
      markdown: "# Alex\n## Experience\n- Built fast UI",
      html,
    },
    outreach: {
      bossGreeting: "Hi",
      coldEmailSubject: "Application",
      coldEmailBody: "Hello",
      applyChannel: "Web",
    },
    stage: "saved",
    notes: "",
    savedAt: 1000,
    updatedAt: 1000,
    huntQuery: "frontend",
  };
}

function makeBaseDb(overrides: Partial<OfferHuntDatabase> = {}): OfferHuntDatabase {
  return {
    profile: {
      name: "Alex Chen",
      contact: "alex@example.com",
      education: "CS B.S.",
      avatarUrl: SAMPLE_AVATAR,
      targetRoles: ["Frontend Engineer"],
      links: [{ label: "GitHub", url: "https://github.com/alex" }],
      skills: ["TypeScript", "React", "Next.js"],
      experiences: [],
      facts: [],
      preferences: ["Keep concise"],
      completeness: 50,
      missingSlots: [],
      updatedAt: 1000,
    },
    materials: [
      {
        id: "mat-note-1",
        name: "Project Notes",
        format: "note",
        sizeBytes: 120,
        extractedText: "Detailed note text with 30k chars potential",
        enabled: true,
        addedAt: 1000,
      },
      {
        id: "mat-img-1",
        name: "portrait.jpg",
        format: "image",
        sizeBytes: 2000,
        extractedText: "[人像头像照片]",
        dataUrl: SAMPLE_AVATAR,
        enabled: true,
        addedAt: 1001,
      },
    ],
    dialog: [],
    generatedResumes: [
      {
        id: "res-1",
        targetRole: "Frontend Engineer",
        style: "offerhunter",
        highlight: "Performance",
        html: `<img class="resume-avatar" src="${SAMPLE_AVATAR}" alt="Alex" />`,
        markdown: "# Alex\n## Projects\n- Built app",
        latex: "\\documentclass{article}\\begin{document}Hello\\end{document}",
        createdAt: 1000,
      },
    ],
    offers: [makeOffer("offer-1", `<img class="header-avatar" src="${SAMPLE_AVATAR}" alt="Alex" />`)],
    latestPlaybook: null,
    ...overrides,
  };
}

describe("Avatar placeholder rendering and client hydration", () => {
  it("buildResumeDocumentHtml never emits raw data:image/ and emits {{OFFERHUNT_AVATAR}}", () => {
    const html = buildResumeDocumentHtml("# Alex\n- 亮点：Frontend\n## 经历\n- Built app", {
      title: "Alex Resume",
      avatarUrl: SAMPLE_AVATAR,
    });
    assert.equal(html.includes("data:image/"), false);
    assert.equal(html.includes(`src="${AVATAR_PLACEHOLDER}"`), true);
  });

  it("renderOfferHunterHtml never emits raw data:image/ and emits {{OFFERHUNT_AVATAR}}", () => {
    const html = renderOfferHunterHtml({
      header: {
        name: "Alex",
        contact: "alex@example.com",
        education: "CS",
        targetRole: "Frontend Engineer",
        highlight: "Fast web apps",
        oneLineIntro: "Engineer",
        links: [],
        avatarUrl: SAMPLE_AVATAR,
      },
      projects: [],
    });
    assert.equal(html.includes("data:image/"), false);
    assert.equal(html.includes(`src="${AVATAR_PLACEHOLDER}"`), true);
  });

  it("hydrateAvatarHtml restores exact data:image/ or blob: src and removes img tag when empty", () => {
    const templateHtml = buildResumeDocumentHtml("# Alex\n## 经历\n- Built app", {
      avatarUrl: SAMPLE_AVATAR,
    });

    const blobUrl = "blob:http://localhost:3000/1234-5678";
    const previewHtml = hydrateAvatarHtml(templateHtml, blobUrl);
    assert.equal(previewHtml.includes(`src="${blobUrl}"`), true);
    assert.equal(previewHtml.includes(AVATAR_PLACEHOLDER), false);

    const downloadHtml = hydrateAvatarHtml(templateHtml, SAMPLE_AVATAR);
    assert.equal(downloadHtml.includes(`src="${SAMPLE_AVATAR}"`), true);
    assert.equal(downloadHtml.includes(AVATAR_PLACEHOLDER), false);

    const noAvatarHtml = hydrateAvatarHtml(templateHtml, undefined);
    assert.equal(noAvatarHtml.includes(AVATAR_PLACEHOLDER), false);
    assert.equal(noAvatarHtml.includes("<img"), false);
  });
});

describe("Store normalization and lean DTO projection", () => {
  it("strips legacy inlined base64 avatars and deduplicates matching material dataUrl", () => {
    const raw = makeBaseDb();
    const normalized = normalizeStore(raw);

    assert.equal(normalized.profile.avatarUrl, SAMPLE_AVATAR);
    assert.equal(normalized.materials[1]?.dataUrl, AVATAR_PLACEHOLDER);
    assert.equal(
      resolveMaterialImageUrl(normalized.materials[1]?.dataUrl, normalized.profile.avatarUrl),
      SAMPLE_AVATAR,
    );
    assert.equal(normalized.generatedResumes[0]?.html.includes("data:image/"), false);
    assert.equal(normalized.generatedResumes[0]?.html.includes(AVATAR_PLACEHOLDER), true);
    assert.equal(normalized.offers[0]?.tailoredResume.html.includes("data:image/"), false);
    assert.equal(normalized.offers[0]?.tailoredResume.html.includes(AVATAR_PLACEHOLDER), true);
    // Server-side fields remain intact
    assert.ok(normalized.materials[0]?.extractedText.length);
    assert.ok(normalized.generatedResumes[0]?.latex.includes("\\documentclass"));
  });

  it("projectLeanStore omits materials[].extractedText and generatedResumes[].latex", () => {
    const normalized = normalizeStore(makeBaseDb());
    const lean = projectLeanStore(normalized);

    assert.equal("extractedText" in lean.materials[0]!, false);
    assert.equal(lean.materials[0]?.extractedTextLength, normalized.materials[0]?.extractedText.length);
    assert.equal("latex" in lean.generatedResumes[0]!, false);
    assert.equal(stripInlinedAvatarHtml(`<img src="${SAMPLE_AVATAR}" />`).includes(AVATAR_PLACEHOLDER), true);
  });

  it("reduces realistic 10-material, 10-resume, 20-offer workspace to <= 640 KB raw and <= 232 KB gzipped", () => {
    // Realistic ~220 KB raw JPEG (~293 KB base64) matching the 9.95 MB monolithic benchmark (31 copies = ~9.08 MB)
    const avatarBytes = randomBytes(220 * 1024);
    const largeAvatar = `data:image/jpeg;base64,${avatarBytes.toString("base64")}`;

    const textBlock =
      "负责前端架构演进与性能优化，通过代码分割、虚拟滚动与缓存策略将首屏加载时间降低 45%，支撑日活 50 万用户稳定运行。".repeat(
        600,
      );
    const materials = Array.from({ length: 10 }, (_, idx) => ({
      id: `mat-${idx}`,
      name: idx === 0 ? "avatar.jpg" : `material-${idx}.pdf`,
      format: (idx === 0 ? "image" : "pdf") as "image" | "pdf",
      sizeBytes: idx === 0 ? avatarBytes.length : 120_000,
      extractedText: textBlock.slice(0, 30_000),
      ...(idx === 0 ? { dataUrl: largeAvatar } : {}),
      enabled: true,
      addedAt: 1000 + idx,
    }));

    const resumeHtmlLegacy = `<!doctype html><html><body><header><img class="resume-avatar" src="${largeAvatar}" alt="Alex" /><h1>Alex</h1></header><main>${"<p>Built scalable web platform with TypeScript and React.</p>".repeat(40)}</main></body></html>`;
    const latexBody = "% XeLaTeX\n\\documentclass{ctexart}\n\\begin{document}\n" + "\\item Built scalable system.\n".repeat(120) + "\\end{document}";

    const generatedResumes = Array.from({ length: 10 }, (_, idx) => ({
      id: `res-${idx}`,
      targetRole: `Frontend Engineer ${idx}`,
      style: "offerhunter" as const,
      highlight: "Architecture & Performance",
      html: resumeHtmlLegacy,
      markdown: "# Alex\n## Projects\n" + "- Built fast UI and reduced latency by 45%\n".repeat(20),
      latex: latexBody,
      createdAt: 1000 + idx,
    }));

    const offers = Array.from({ length: 20 }, (_, idx) => makeOffer(`offer-${idx}`, resumeHtmlLegacy));

    const legacyMonolith = makeBaseDb({
      profile: { ...makeBaseDb().profile, avatarUrl: largeAvatar },
      materials,
      generatedResumes,
      offers,
    });

    const monolithicRaw = Buffer.from(JSON.stringify(legacyMonolith), "utf-8");
    const monolithicGz = gzipSync(monolithicRaw);

    const normalized = normalizeStore(legacyMonolith);
    const leanRaw = Buffer.from(JSON.stringify(projectLeanStore(normalized)), "utf-8");
    const leanGz = gzipSync(leanRaw);

    assert.ok(monolithicRaw.length > 9_000_000, `Expected monolithic raw > 9 MB, got ${monolithicRaw.length}`);
    assert.ok(
      leanRaw.length <= 640 * 1024,
      `Expected lean raw <= 640 KB, got ${(leanRaw.length / 1024).toFixed(1)} KB`,
    );
    assert.ok(
      leanGz.length <= 232 * 1024,
      `Expected lean gzip <= 232 KB, got ${(leanGz.length / 1024).toFixed(1)} KB`,
    );
    assert.ok(leanGz.length < monolithicGz.length * 0.1, "Expected >90% gzip reduction");
  });
});

describe("Conditional caching ETag matching and scoped mutations", () => {
  it("matchesIfNoneMatch handles weak/strong ETags, wildcards, and lists", () => {
    const etag = 'W/"abc123"';
    assert.equal(matchesIfNoneMatch('W/"abc123"', etag), true);
    assert.equal(matchesIfNoneMatch('"abc123"', etag), true);
    assert.equal(matchesIfNoneMatch('"other", W/"abc123"', etag), true);
    assert.equal(matchesIfNoneMatch("*", etag), true);
    assert.equal(matchesIfNoneMatch('W/"different"', etag), false);
    assert.equal(matchesIfNoneMatch(null, etag), false);
  });

  it("applyStoreMutation handles set_avatar, reorder_offers, preferences, materials, and resume patches", () => {
    const initial = projectLeanStore(normalizeStore(makeBaseDb()));

    // Clear avatar -> restores material dataUrl
    const cleared = applyStoreMutation(initial, {
      patch: { action: "set_avatar", cleared: true },
      updatedAt: 2000,
    });
    assert.equal(cleared.profile.avatarUrl, undefined);
    assert.equal(cleared.materials[1]?.dataUrl, SAMPLE_AVATAR);

    // Re-set avatar by materialId -> deduplicates material dataUrl back to placeholder
    const restored = applyStoreMutation(cleared, {
      patch: { action: "set_avatar", cleared: false, materialId: "mat-img-1" },
      updatedAt: 2001,
    });
    assert.equal(restored.profile.avatarUrl, SAMPLE_AVATAR);
    assert.equal(restored.materials[1]?.dataUrl, AVATAR_PLACEHOLDER);

    // Toggle material (non-profile mutation must preserve profile reference and profile.updatedAt)
    const toggled = applyStoreMutation(restored, {
      patch: { action: "toggle_material", id: "mat-note-1", enabled: false },
      updatedAt: 2002,
    });
    assert.equal(toggled.materials[0]?.enabled, false);
    assert.strictEqual(toggled.profile, restored.profile);
    assert.equal(toggled.profile.updatedAt, restored.profile.updatedAt);

    // Delete material (non-profile mutation must preserve profile reference and profile.updatedAt)
    const deleted = applyStoreMutation(toggled, {
      patch: { action: "delete_material", id: "mat-note-1" },
      updatedAt: 2003,
    });
    assert.equal(deleted.materials.length, 1);
    assert.strictEqual(deleted.profile, toggled.profile);

    // Reorder offers (non-profile mutation must preserve profile reference and profile.updatedAt)
    const reordered = applyStoreMutation(deleted, {
      patch: {
        action: "reorder_offers",
        stage: "interview",
        orderedIds: ["offer-1"],
        movedOfferId: "offer-1",
        movedUpdatedAt: 2004,
      },
      updatedAt: 2004,
    });
    assert.equal(reordered.offers[0]?.stage, "interview");
    assert.equal(reordered.offers[0]?.sortOrder, 0);
    assert.strictEqual(reordered.profile, deleted.profile);
    assert.equal(reordered.profile.updatedAt, deleted.profile.updatedAt);

    // Preferences (profile mutation updates profile.updatedAt)
    const prefsUpdated = applyStoreMutation(reordered, {
      patch: { action: "set_preferences", preferences: ["Pref A", "Pref B"] },
      updatedAt: 2005,
    });
    assert.deepEqual(prefsUpdated.profile.preferences, ["Pref A", "Pref B"]);
    assert.equal(prefsUpdated.profile.updatedAt, 2005);
  });
});
