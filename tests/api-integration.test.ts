import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { GET as storeGet, POST as storePost } from "@/app/api/store/route";
import { POST as materialsPost } from "@/app/api/materials/route";
import { AVATAR_PLACEHOLDER } from "@/lib/avatar-placeholder";
import { buildWorkspaceCookieHeader } from "@/lib/security/session";
import { deleteStore, writeStore, type OfferHuntDatabase } from "@/lib/storage/db";

const TEST_WID = "testworkspace000000000001";
const TEST_AUTH_SECRET = "test-api-integration-signing-secret-32chars!";
let COOKIE_HEADER = "";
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
          liveInspected: true,
          website: {
            capturedAt: 1000,
            headingColor: "#111111",
            thumbnail: SAMPLE_AVATAR,
            alignment: "left",
            density: "regular",
            structure: "columns",
            radius: 12,
            headingWeight: 700,
            titleScale: 1.2,
            divider: "hairline",
          },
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
  const prevAuthSecret = process.env.OFFERHUNT_AUTH_SECRET;

  before(() => {
    process.env.OFFERHUNT_AUTH_SECRET = TEST_AUTH_SECRET;
    COOKIE_HEADER = buildWorkspaceCookieHeader({ workspaceId: TEST_WID, isNew: true })!.split(";")[0]!;
  });

  after(async () => {
    if (prevAuthSecret === undefined) delete process.env.OFFERHUNT_AUTH_SECRET;
    else process.env.OFFERHUNT_AUTH_SECRET = prevAuthSecret;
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
    assert.equal("dataUrl" in materials[1]!, false);
    assert.equal(materials[1]!.hasImage, true);
    assert.equal(materials[1]!.isAvatar, true);
    assert.ok(String(materials[1]!.imageUrl).startsWith("/api/store?media=material&id=mat-img"));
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

  it("serves scoped store slices, item details, and authenticated binary media with ETag/304 caching", async () => {
    const db = seedDb();
    db.generatedResumes.push({
      ...db.generatedResumes[0]!,
      id: "res-2",
      targetRole: "Backend Engineer",
      customCss: ".resume { color: #222; }",
      createdAt: 999,
    });
    db.offers.push({
      ...db.offers[0]!,
      id: "offer-2",
      company: "Beta Corp",
      savedAt: 999,
      updatedAt: 999,
    });
    await writeStore(TEST_WID, db);

    // 1. scope=bootstrap omits offers, generatedResumes, latestPlaybook, and inline data:image/
    const bootRes = await storeGet(
      new Request("http://localhost:3000/api/store?scope=bootstrap", {
        headers: { cookie: COOKIE_HEADER },
      }),
    );
    assert.equal(bootRes.status, 200);
    assert.equal(bootRes.headers.get("cache-control"), "private, no-cache, must-revalidate");
    assert.equal(bootRes.headers.get("vary"), "Cookie");
    const bootEtag = bootRes.headers.get("etag");
    assert.ok(bootEtag);
    const bootText = await bootRes.text();
    assert.equal(bootText.includes("data:image/"), false);
    const bootJson = JSON.parse(bootText) as Record<string, unknown>;
    assert.equal(bootJson.scope, "bootstrap");
    assert.equal("offers" in bootJson, false);
    assert.equal("generatedResumes" in bootJson, false);
    assert.equal("latestPlaybook" in bootJson, false);
    assert.deepEqual(bootJson.counts, { offers: 2, generatedResumes: 2 });

    // 304 Not Modified for scope=bootstrap
    const bootWarm = await storeGet(
      new Request("http://localhost:3000/api/store?scope=bootstrap", {
        headers: { cookie: COOKIE_HEADER, "if-none-match": bootEtag },
      }),
    );
    assert.equal(bootWarm.status, 304);

    // 2. scope=resumes defers non-selected resume body; ?resumeId=res-2 returns full body
    const resumesRes = await storeGet(
      new Request("http://localhost:3000/api/store?scope=resumes", {
        headers: { cookie: COOKIE_HEADER },
      }),
    );
    assert.equal(resumesRes.status, 200);
    const resumesEtag = resumesRes.headers.get("etag");
    assert.ok(resumesEtag && resumesEtag !== bootEtag);
    const resumesJson = (await resumesRes.json()) as {
      generatedResumes: Array<{ id: string; html: string; markdown: string; detailLoaded?: boolean }>;
    };
    assert.equal(resumesJson.generatedResumes[0]?.detailLoaded, true);
    assert.equal(resumesJson.generatedResumes[1]?.detailLoaded, false);
    assert.equal(resumesJson.generatedResumes[1]?.html, "");

    const resumeDetailRes = await storeGet(
      new Request("http://localhost:3000/api/store?resumeId=res-2", {
        headers: { cookie: COOKIE_HEADER },
      }),
    );
    assert.equal(resumeDetailRes.status, 200);
    const resumeDetailJson = (await resumeDetailRes.json()) as {
      resume: { id: string; html: string; markdown: string; customCss?: string; detailLoaded?: boolean };
    };
    assert.equal(resumeDetailJson.resume.id, "res-2");
    assert.equal(resumeDetailJson.resume.detailLoaded, true);
    assert.ok(resumeDetailJson.resume.html.includes("Jordan"));
    assert.equal(resumeDetailJson.resume.customCss, ".resume { color: #222; }");

    // 3. scope=offers strips inline thumbnails and defers non-selected offer body; ?offerId=offer-2 returns full body
    const offersRes = await storeGet(
      new Request("http://localhost:3000/api/store?scope=offers", {
        headers: { cookie: COOKIE_HEADER },
      }),
    );
    assert.equal(offersRes.status, 200);
    const offersText = await offersRes.text();
    assert.equal(offersText.includes("data:image/"), false);
    const offersJson = JSON.parse(offersText) as {
      offers: Array<{
        id: string;
        detailLoaded?: boolean;
        tailoredResume: { html: string; markdown: string };
        aestheticDna: { website?: { thumbnail: string } };
      }>;
    };
    assert.equal(offersJson.offers[0]?.detailLoaded, true);
    assert.equal(offersJson.offers[1]?.detailLoaded, false);
    assert.equal(offersJson.offers[1]?.tailoredResume.html, "");
    assert.ok(
      offersJson.offers[0]?.aestheticDna.website?.thumbnail.startsWith(
        "/api/store?media=offer-thumbnail&id=offer-1",
      ),
    );

    const offerDetailRes = await storeGet(
      new Request("http://localhost:3000/api/store?offerId=offer-2", {
        headers: { cookie: COOKIE_HEADER },
      }),
    );
    assert.equal(offerDetailRes.status, 200);
    const offerDetailJson = (await offerDetailRes.json()) as {
      offer: { id: string; detailLoaded?: boolean; tailoredResume: { html: string; markdown: string } };
    };
    assert.equal(offerDetailJson.offer.id, "offer-2");
    assert.equal(offerDetailJson.offer.detailLoaded, true);
    assert.ok(offerDetailJson.offer.tailoredResume.markdown.includes("Jordan Lin"));

    // 4. Binary media endpoints return decoded PNG bytes with Content-Type, ETag, Vary, Cache-Control, and 304
    const expectedPngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    for (const mediaUrl of [
      "http://localhost:3000/api/store?media=avatar",
      "http://localhost:3000/api/store?media=material&id=mat-img",
      "http://localhost:3000/api/store?media=offer-thumbnail&id=offer-1",
    ]) {
      const res = await storeGet(new Request(mediaUrl, { headers: { cookie: COOKIE_HEADER } }));
      assert.equal(res.status, 200, `Expected 200 for ${mediaUrl}`);
      assert.equal(res.headers.get("content-type"), "image/png");
      assert.equal(res.headers.get("cache-control"), "private, no-cache, must-revalidate");
      assert.equal(res.headers.get("vary"), "Cookie");
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      const mediaEtag = res.headers.get("etag");
      assert.ok(mediaEtag);
      const buf = Buffer.from(await res.arrayBuffer());
      assert.deepEqual(buf, expectedPngBytes);

      const warmMedia = await storeGet(
        new Request(mediaUrl, { headers: { cookie: COOKIE_HEADER, "if-none-match": mediaEtag } }),
      );
      assert.equal(warmMedia.status, 304);
      assert.equal((await warmMedia.arrayBuffer()).byteLength, 0);
    }

    // 5. Cross-workspace isolation: another workspace cookie cannot read TEST_WID media
    const otherCookie = buildWorkspaceCookieHeader({
      workspaceId: "otherworkspace0000000002",
      isNew: true,
    })!.split(";")[0]!;
    const crossRes = await storeGet(
      new Request("http://localhost:3000/api/store?media=material&id=mat-img", {
        headers: { cookie: otherCookie },
      }),
    );
    assert.equal(crossRes.status, 404);
  });
});
