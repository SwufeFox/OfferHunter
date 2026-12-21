import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import path from "node:path";
import { after, describe, it } from "node:test";
import { GET as storeGet, POST as storePost } from "@/app/api/store/route";
import { POST as materialsPost } from "@/app/api/materials/route";
import { AVATAR_PLACEHOLDER } from "@/lib/avatar-placeholder";
import { buildWorkspaceCookieHeader } from "@/lib/security/session";
import { deleteStore, writeStore, type OfferHuntDatabase } from "@/lib/storage/db";

const TEST_WID = "testworkspace000000000001";
const COOKIE_HEADER = buildWorkspaceCookieHeader({ workspaceId: TEST_WID, isNew: true })!.split(";")[0]!;
const SAMPLE_AVATAR = `data:image/png;base64,${Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64").toString("base64")}`;

function seedDb(): OfferHuntDatabase {
  return {
    profile: {
      name: "Jordan Lin",
      contact: "jordan@example.com",
      education: "CS B.S.",
      avatarUrl: SAMPLE_AVATAR,
      targetRoles: ["Frontend Engineer"],
      links: [{ label: "GitHub", url: "https://github.com/jordan" }],
      skills: ["TypeScript", "React", "Next.js"],
      experiences: [],
      facts: [],
      preferences: ["Concise bullets"],
      completeness: 50,
      missingSlots: [],
      updatedAt: 1000,
    },
    materials: [
      {
        id: "mat-1",
        name: "Resume Notes",
        format: "note",
        sizeBytes: 500,
        extractedText: "A".repeat(20_000),
        enabled: true,
        addedAt: 1000,
      },
      {
        id: "mat-img",
        name: "headshot.png",
        format: "image",
        sizeBytes: 200,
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
        html: `<!doctype html><html><body><img class="resume-avatar" src="${SAMPLE_AVATAR}" alt="Jordan" /><h1>Jordan</h1></body></html>`,
        markdown: "# Jordan Lin\n- 亮点：Frontend\n## 经历\n- Built fast app",
        latex: "\\documentclass{ctexart}\\begin{document}Jordan Lin\\end{document}",
        createdAt: 1000,
      },
    ],
    offers: [
      {
        id: "offer-1",
        company: "Acme Corp",
        role: "Frontend Engineer",
        location: "Shanghai",
        source: "Web",
        tier: "A",
        matchScore: 90,
        missingGaps: [],
        jdHighlights: ["TypeScript", "React"],
        sourceUrl: "https://acme.example/jobs/1",
        companyUrl: "https://acme.example",
        aestheticDna: {
          vibe: "Clean",
          primaryColor: "#0b57d0",
          secondaryColor: "#1f1f1f",
          backgroundColor: "#ffffff",
          inkColor: "#1f1f1f",
          fontStyle: "sans",
          fontDetected: "Inter",
          copyTone: "direct",
          visualSignals: [],
          inspectedUrl: "https://acme.example",
          liveInspected: false,
        },
        tailoredResume: {
          adaptationNotes: [],
          highlight: "Performance",
          oneLineIntro: "Frontend Engineer",
          projects: [],
          markdown: "# Jordan Lin\n## 经历\n- Built fast app",
          html: `<!doctype html><html><body><img class="header-avatar" src="${SAMPLE_AVATAR}" alt="Jordan" /></body></html>`,
        },
        outreach: {
          bossGreeting: "Hi",
          coldEmailSubject: "Frontend Role",
          coldEmailBody: "Hello",
          applyChannel: "Web",
        },
        stage: "saved",
        notes: "",
        savedAt: 1000,
        updatedAt: 1000,
        huntQuery: "frontend",
      },
    ],
    latestPlaybook: null,
  };
}

describe("API integration: GET/POST /api/store and POST /api/materials", () => {
  after(async () => {
    await deleteStore(TEST_WID).catch(() => undefined);
    await rm(path.join(process.cwd(), ".offerhunt-data", "workspaces", TEST_WID), {
      recursive: true,
      force: true,
    }).catch(() => undefined);
  });

  it("GET /api/store serves lean DTO, supports 304 Not Modified, and invalidates ETag on mutation", async () => {
    await writeStore(TEST_WID, seedDb());

    // 1. Cold GET /api/store
    const coldRes = await storeGet(
      new Request("http://localhost:3000/api/store", {
        headers: { cookie: COOKIE_HEADER },
      }),
    );
    assert.equal(coldRes.status, 200);
    assert.equal(coldRes.headers.get("cache-control"), "private, no-cache, must-revalidate");
    assert.equal(coldRes.headers.get("vary"), "Cookie");
    const etag = coldRes.headers.get("etag");
    assert.ok(etag, "Expected ETag header on GET /api/store");

    const leanBody = (await coldRes.json()) as Record<string, unknown>;
    const materials = leanBody.materials as Array<Record<string, unknown>>;
    const resumes = leanBody.generatedResumes as Array<Record<string, unknown>>;
    const offers = leanBody.offers as Array<{ tailoredResume: { html: string } }>;

    assert.equal("extractedText" in materials[0]!, false);
    assert.equal(materials[0]!.extractedTextLength, 20_000);
    assert.equal(materials[1]!.dataUrl, AVATAR_PLACEHOLDER);
    assert.equal("latex" in resumes[0]!, false);
    assert.equal(String(resumes[0]!.html).includes("data:image/"), false);
    assert.equal(String(resumes[0]!.html).includes(AVATAR_PLACEHOLDER), true);
    assert.equal(offers[0]!.tailoredResume.html.includes("data:image/"), false);
    assert.equal(offers[0]!.tailoredResume.html.includes(AVATAR_PLACEHOLDER), true);

    // 2. Warm GET /api/store with matching If-None-Match -> 304 with 0 bytes
    const warmRes = await storeGet(
      new Request("http://localhost:3000/api/store", {
        headers: { cookie: COOKIE_HEADER, "if-none-match": etag },
      }),
    );
    assert.equal(warmRes.status, 304);
    assert.equal((await warmRes.arrayBuffer()).byteLength, 0);

    // 3. Lazy LaTeX fetch -> 200 and 304
    const latexRes = await storeGet(
      new Request("http://localhost:3000/api/store?resumeId=res-1&field=latex", {
        headers: { cookie: COOKIE_HEADER },
      }),
    );
    assert.equal(latexRes.status, 200);
    assert.equal(latexRes.headers.get("cache-control"), "private, no-cache, must-revalidate");
    assert.equal(latexRes.headers.get("vary"), "Cookie");
    const latexEtag = latexRes.headers.get("etag");
    assert.ok(latexEtag);
    const latexJson = (await latexRes.json()) as { id: string; latex: string };
    assert.equal(latexJson.id, "res-1");
    assert.ok(latexJson.latex.includes("\\documentclass{ctexart}"));

    const latexWarmRes = await storeGet(
      new Request("http://localhost:3000/api/store?resumeId=res-1&field=latex", {
        headers: { cookie: COOKIE_HEADER, "if-none-match": latexEtag },
      }),
    );
    assert.equal(latexWarmRes.status, 304);
    assert.equal((await latexWarmRes.arrayBuffer()).byteLength, 0);

    // 4. Scoped mutations under 5 KB each
    const minorStoreActions = [
      { action: "reorder_offers", stage: "interview", orderedIds: ["offer-1"], movedOfferId: "offer-1" },
      { action: "save_preference", preference: "Highlight distributed systems" },
      { action: "remove_preference", preference: "Concise bullets" },
      { action: "set_avatar", avatarUrl: null },
      { action: "set_avatar", materialId: "mat-img" },
    ];

    for (const payload of minorStoreActions) {
      const res = await storePost(
        new Request("http://localhost:3000/api/store", {
          method: "POST",
          headers: { cookie: COOKIE_HEADER, "content-type": "application/json" },
          body: JSON.stringify(payload),
        }),
      );
      assert.equal(res.status, 200);
      const rawText = await res.text();
      assert.ok(
        Buffer.byteLength(rawText, "utf-8") < 5 * 1024,
        `Expected ${payload.action} response < 5 KB, got ${rawText.length} bytes`,
      );
      const json = JSON.parse(rawText) as Record<string, unknown>;
      assert.ok(json.patch, `Expected scoped patch in ${payload.action} response`);
      assert.equal("materials" in json, false, `${payload.action} must not return full database`);
      assert.equal("offers" in json, false, `${payload.action} must not return full database`);
    }

    // 5. Material mutations (add_note, toggle, delete) under 5 KB each and no extractedText
    const addNoteRes = await materialsPost(
      new Request("http://localhost:3000/api/materials", {
        method: "POST",
        headers: { cookie: COOKIE_HEADER, "content-type": "application/json" },
        body: JSON.stringify({ action: "add_note", name: "Big Note", text: "X".repeat(12_000) }),
      }),
    );
    assert.equal(addNoteRes.status, 200);
    const addNoteRaw = await addNoteRes.text();
    assert.ok(Buffer.byteLength(addNoteRaw, "utf-8") < 5 * 1024);
    const addNoteJson = JSON.parse(addNoteRaw) as {
      patch: { action: string; items: Array<Record<string, unknown>> };
    };
    assert.equal(addNoteJson.patch.action, "add_materials");
    assert.equal("extractedText" in addNoteJson.patch.items[0]!, false);
    assert.equal(addNoteJson.patch.items[0]!.extractedTextLength, 12_000);
    const newNoteId = String(addNoteJson.patch.items[0]!.id);

    for (const payload of [
      { action: "toggle", id: newNoteId, enabled: false },
      { action: "delete", id: newNoteId },
    ]) {
      const res = await materialsPost(
        new Request("http://localhost:3000/api/materials", {
          method: "POST",
          headers: { cookie: COOKIE_HEADER, "content-type": "application/json" },
          body: JSON.stringify(payload),
        }),
      );
      assert.equal(res.status, 200);
      const rawText = await res.text();
      assert.ok(Buffer.byteLength(rawText, "utf-8") < 5 * 1024);
      const json = JSON.parse(rawText) as Record<string, unknown>;
      assert.ok(json.patch);
      assert.equal("materials" in json, false);
    }

    // 6. After mutations, GET /api/store with old ETag returns 200 with a new ETag
    const afterRes = await storeGet(
      new Request("http://localhost:3000/api/store", {
        headers: { cookie: COOKIE_HEADER, "if-none-match": etag },
      }),
    );
    assert.equal(afterRes.status, 200);
    assert.notEqual(afterRes.headers.get("etag"), etag);
  });
});
