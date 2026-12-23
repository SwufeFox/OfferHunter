import assert from "node:assert/strict";
import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { POST as storePost } from "@/app/api/store/route";
import { buildWorkspaceCookieHeader } from "@/lib/security/session";
import { deleteStore, readStore, writeStore, type OfferHuntDatabase } from "@/lib/storage/db";

const TEST_WID = "testworkspacebounds000001";
const TEST_AUTH_SECRET = "test-store-bounds-signing-secret-32chars!";
let COOKIE_HEADER = "";
const WORKSPACE_DIR = path.join(process.cwd(), ".offerhunt-data", "workspaces", TEST_WID);

async function getWorkspaceDiskBytes(): Promise<number> {
  let total = 0;
  async function walk(dir: string) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        total += (await stat(fullPath)).size;
      }
    }
  }
  await walk(WORKSPACE_DIR);
  return total;
}

function seedDb(): OfferHuntDatabase {
  return {
    profile: {
      name: "Jordan Lin",
      contact: "jordan@example.com",
      education: "CS B.S.",
      targetRoles: ["Frontend Engineer"],
      links: [],
      skills: ["TypeScript", "React"],
      experiences: [],
      facts: [],
      preferences: [],
      completeness: 50,
      missingSlots: [],
      updatedAt: 1000,
    },
    materials: [],
    dialog: [],
    generatedResumes: [
      {
        id: "res-1",
        sourceOfferId: "offer-1",
        targetRole: "Frontend Engineer",
        style: "offerhunter",
        highlight: "Performance",
        html: "<!doctype html><html><body><h1>Jordan</h1></body></html>",
        markdown: "# Jordan Lin\n## Experience\n- Built fast app",
        latex: "",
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
          markdown: "# Jordan Lin\n## Experience\n- Built fast app",
          html: "<!doctype html><html><body><h1>Jordan</h1></body></html>",
        },
        outreach: {
          bossGreeting: "Hi",
          coldEmailSubject: "Frontend Role",
          coldEmailBody: "Hello",
          applyChannel: "Web",
        },
        stage: "saved",
        notes: "Initial note",
        savedAt: 1000,
        updatedAt: 1000,
        huntQuery: "frontend",
      },
    ],
    latestPlaybook: null,
  };
}

function postStore(payload: unknown, extraHeaders: Record<string, string> = {}): Promise<Response> {
  return storePost(
    new Request("http://localhost:3000/api/store", {
      method: "POST",
      headers: {
        cookie: COOKIE_HEADER,
        "content-type": "application/json",
        ...extraHeaders,
      },
      body: typeof payload === "string" ? payload : JSON.stringify(payload),
    }),
  );
}

describe("POST /api/store size, type, length, count, and enum bounds", () => {
  const prevAuthSecret = process.env.OFFERHUNT_AUTH_SECRET;

  before(() => {
    process.env.OFFERHUNT_AUTH_SECRET = TEST_AUTH_SECRET;
    COOKIE_HEADER = buildWorkspaceCookieHeader({ workspaceId: TEST_WID, isNew: true })!.split(";")[0]!;
  });

  beforeEach(async () => {
    await writeStore(TEST_WID, seedDb());
  });

  after(async () => {
    if (prevAuthSecret === undefined) delete process.env.OFFERHUNT_AUTH_SECRET;
    else process.env.OFFERHUNT_AUTH_SECRET = prevAuthSecret;
    await deleteStore(TEST_WID).catch(() => undefined);
    await rm(WORKSPACE_DIR, {
      recursive: true,
      force: true,
    }).catch(() => undefined);
  });

  it("rejects oversized markdown, notes, targetRoles, and unvalidated stage without mutating stored workspace files", async () => {
    const beforeSize = await getWorkspaceDiskBytes();

    const mdRes = await postStore({
      action: "save_resume_markdown",
      id: "res-1",
      markdown: `# Verification\n\n${"A".repeat(200_000)}`,
    });
    assert.ok(mdRes.status === 400 || mdRes.status === 413, `Expected 400 or 413, got ${mdRes.status}`);

    const offerRes = await postStore({
      action: "update_offer",
      id: "offer-1",
      notes: "N".repeat(200_000),
      stage: "UNVALIDATED_STAGE_MARKER",
    });
    assert.ok(
      offerRes.status === 400 || offerRes.status === 413,
      `Expected 400 or 413, got ${offerRes.status}`,
    );

    const rolesRes = await postStore({
      action: "update_profile_basic",
      targetRoles: Array.from({ length: 200 }, (_, i) => `R${i}_` + "R".repeat(995)),
    });
    assert.ok(
      rolesRes.status === 400 || rolesRes.status === 413,
      `Expected 400 or 413, got ${rolesRes.status}`,
    );

    const afterSize = await getWorkspaceDiskBytes();
    assert.equal(afterSize, beforeSize, "workspace files must not grow on rejected mutations");

    const db = await readStore(TEST_WID);
    assert.equal(db.generatedResumes[0]!.markdown, "# Jordan Lin\n## Experience\n- Built fast app");
    assert.equal(db.offers[0]!.stage, "saved");
    assert.equal(db.offers[0]!.notes, "Initial note");
    assert.deepEqual(db.profile.targetRoles, ["Frontend Engineer"]);
  });

  it("returns 413 for non-avatar payloads exceeding 512 KiB, while allowing valid set_avatar payloads up to 8 MiB", async () => {
    const beforeSize = await getWorkspaceDiskBytes();

    const oversizedBody = JSON.stringify({
      action: "save_resume_markdown",
      id: "res-1",
      markdown: "A".repeat(600 * 1024),
    });
    const res413 = await postStore(oversizedBody);
    assert.equal(res413.status, 413);
    assert.equal(await getWorkspaceDiskBytes(), beforeSize);

    // Content-Length header over absolute ceiling is rejected immediately with 413
    const headerRes413 = await postStore(
      { action: "clear_dialog" },
      { "content-length": String(9 * 1024 * 1024) },
    );
    assert.equal(headerRes413.status, 413);

    // Valid image data URL larger than 512 KiB still succeeds for set_avatar
    const largeValidAvatar = `data:image/png;base64,${"A".repeat(600 * 1024)}`;
    const avatarRes = await postStore({
      action: "set_avatar",
      avatarUrl: largeValidAvatar,
    });
    assert.equal(avatarRes.status, 200);
    const db = await readStore(TEST_WID);
    assert.equal(db.profile.avatarUrl, largeValidAvatar);

    // set_avatar above 8 MiB ceiling is rejected with 413
    const hugeAvatarRes = await postStore({
      action: "set_avatar",
      avatarUrl: `data:image/png;base64,${"A".repeat(8 * 1024 * 1024 + 1024)}`,
    });
    assert.equal(hugeAvatarRes.status, 413);
  });

  it("returns 400 on malformed JSON and non-object JSON payloads", async () => {
    const badJsonRes = await postStore("{not valid json");
    assert.equal(badJsonRes.status, 400);

    const nullRes = await postStore("null");
    assert.equal(nullRes.status, 400);

    const arrayRes = await postStore("[]");
    assert.equal(arrayRes.status, 400);
  });

  it("validates types, lengths, counts, and OfferStage enum values cleanly", async () => {
    // Non-string markdown
    const nonStrMd = await postStore({
      action: "save_resume_markdown",
      id: "res-1",
      markdown: { text: "bad" },
    });
    assert.equal(nonStrMd.status, 400);

    // Markdown just over 50,000 chars
    const overMd = await postStore({
      action: "save_resume_markdown",
      id: "res-1",
      markdown: "M".repeat(50_001),
    });
    assert.equal(overMd.status, 400);

    // Non-string notes
    const nonStrNotes = await postStore({
      action: "update_offer",
      id: "offer-1",
      notes: 12345,
    });
    assert.equal(nonStrNotes.status, 400);

    // Notes just over 20,000 chars
    const overNotes = await postStore({
      action: "update_offer",
      id: "offer-1",
      notes: "N".repeat(20_001),
    });
    assert.equal(overNotes.status, 400);

    // Invalid stages on update_offer and reorder_offers
    for (const badStage of ["UNVALIDATED_STAGE_MARKER", "", "rejected", 42, null]) {
      const uRes = await postStore({
        action: "update_offer",
        id: "offer-1",
        stage: badStage,
      });
      assert.equal(uRes.status, 400, `Expected 400 for update_offer stage=${String(badStage)}`);

      const rRes = await postStore({
        action: "reorder_offers",
        stage: badStage,
        orderedIds: ["offer-1"],
        movedOfferId: "offer-1",
      });
      assert.equal(rRes.status, 400, `Expected 400 for reorder_offers stage=${String(badStage)}`);
    }

    // Invalid targetRoles shapes and bounds
    const nonArrayRoles = await postStore({
      action: "update_profile_basic",
      targetRoles: "Frontend Engineer",
    });
    assert.equal(nonArrayRoles.status, 400);

    const tooManyRoles = await postStore({
      action: "update_profile_basic",
      targetRoles: Array.from({ length: 21 }, (_, i) => `Role ${i}`),
    });
    assert.equal(tooManyRoles.status, 400);

    const tooLongRole = await postStore({
      action: "update_profile_basic",
      targetRoles: ["R".repeat(81)],
    });
    assert.equal(tooLongRole.status, 400);

    const nonStringRole = await postStore({
      action: "update_profile_basic",
      targetRoles: ["Frontend Engineer", 123],
    });
    assert.equal(nonStringRole.status, 400);

    // Verify store remains completely untouched
    const db = await readStore(TEST_WID);
    assert.equal(db.offers[0]!.stage, "saved");
    assert.equal(db.offers[0]!.notes, "Initial note");
    assert.deepEqual(db.profile.targetRoles, ["Frontend Engineer"]);
  });

  it("allows normal bounded payloads across save_resume_markdown, update_offer, reorder_offers, and update_profile_basic", async () => {
    const mdRes = await postStore({
      action: "save_resume_markdown",
      id: "res-1",
      markdown: "# Jordan Lin\n## Experience\n- Shipped v2",
    });
    assert.equal(mdRes.status, 200);

    const offerRes = await postStore({
      action: "update_offer",
      id: "offer-1",
      stage: "applied",
      notes: "Followed up with recruiter on Friday.",
    });
    assert.equal(offerRes.status, 200);

    const reorderRes = await postStore({
      action: "reorder_offers",
      stage: "interview",
      orderedIds: ["offer-1"],
      movedOfferId: "offer-1",
    });
    assert.equal(reorderRes.status, 200);

    const rolesRes = await postStore({
      action: "update_profile_basic",
      targetRoles: ["Frontend Engineer", "Staff Web Engineer"],
    });
    assert.equal(rolesRes.status, 200);

    const db = await readStore(TEST_WID);
    assert.equal(db.generatedResumes[0]!.markdown, "# Jordan Lin\n## Experience\n- Shipped v2");
    assert.equal(db.offers[0]!.tailoredResume.markdown, "# Jordan Lin\n## Experience\n- Shipped v2");
    assert.equal(db.offers[0]!.stage, "interview");
    assert.equal(db.offers[0]!.notes, "Followed up with recruiter on Friday.");
    assert.deepEqual(db.profile.targetRoles, ["Frontend Engineer", "Staff Web Engineer"]);
  });
});
