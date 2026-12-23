import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { GET as storeGet, POST as storePost } from "@/app/api/store/route";
import {
  AVATAR_PLACEHOLDER,
  hasAvatarSource,
  hydrateAvatarHtml,
  isSafeRasterAvatarDataUrl,
  MAX_AVATAR_DATA_URL_LENGTH,
  validateRasterAvatarDataUrl,
} from "@/lib/avatar-placeholder";
import { dataUrlToBlob } from "@/lib/client/use-avatar-preview-url";
import { buildWorkspaceCookieHeader } from "@/lib/security/session";
import { deleteStore, readStore, writeStore, type OfferHuntDatabase } from "@/lib/storage/db";

const TEST_WID = "testworkspaceavatar000001";
const TEST_AUTH_SECRET = "test-avatar-security-signing-secret-32chars!";
let COOKIE_HEADER = "";

const VALID_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const VALID_JPEG = `data:image/jpeg;base64,${Buffer.from("fake-jpeg-bytes").toString("base64")}`;
const VALID_WEBP = `data:image/webp;base64,${Buffer.from("fake-webp-bytes").toString("base64")}`;
const VALID_GIF = `data:image/gif;base64,${Buffer.from("GIF89a").toString("base64")}`;
const INERT_SVG_UTF8 =
  "data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20data-test%3D%22inert%22%2F%3E";
const INERT_SVG_BASE64 = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString("base64")}`;
const OVERSIZED_PNG = `data:image/png;base64,${"A".repeat(6 * 1024 * 1024)}`;

function seedDb(): OfferHuntDatabase {
  return {
    profile: {
      name: "Avatar Tester",
      contact: "tester@example.com",
      education: "CS B.S.",
      avatarUrl: VALID_PNG,
      targetRoles: ["Security Engineer"],
      links: [],
      skills: ["TypeScript"],
      experiences: [],
      facts: [],
      preferences: [],
      completeness: 50,
      missingSlots: [],
      updatedAt: 1000,
    },
    materials: [
      {
        id: "mat-png",
        name: "avatar.png",
        format: "image",
        sizeBytes: 128,
        extractedText: "[人像头像照片]",
        dataUrl: VALID_PNG,
        enabled: true,
        addedAt: 1000,
      },
      {
        id: "mat-legacy-svg",
        name: "legacy.svg",
        format: "image",
        sizeBytes: 128,
        extractedText: "[图片素材]",
        dataUrl: INERT_SVG_UTF8,
        enabled: true,
        addedAt: 1001,
      },
    ],
    dialog: [],
    generatedResumes: [],
    offers: [],
    latestPlaybook: null,
  };
}

describe("Raster avatar validator and hydration helpers", () => {
  it("accepts valid base64 PNG, JPEG, WebP, and GIF data URLs", () => {
    for (const url of [VALID_PNG, VALID_JPEG, VALID_WEBP, VALID_GIF]) {
      assert.equal(isSafeRasterAvatarDataUrl(url), true);
      assert.deepEqual(validateRasterAvatarDataUrl(url), { ok: true });
    }
  });

  it("rejects SVG, non-image, non-base64, malformed, and oversized data URLs", () => {
    const invalidTypeCases = [
      INERT_SVG_UTF8,
      INERT_SVG_BASE64,
      "data:text/html;base64,PHNjcmlwdD48L3NjcmlwdD4=",
      "data:image/png,not-base64",
      "data:image/png;base64,",
      "data:image/png;base64,abc$def",
      "javascript:alert(1)",
      "",
      null,
      undefined,
    ];
    for (const value of invalidTypeCases) {
      assert.equal(isSafeRasterAvatarDataUrl(value), false);
      assert.deepEqual(validateRasterAvatarDataUrl(value), {
        ok: false,
        reason: "invalid_type",
      });
    }

    assert.equal(isSafeRasterAvatarDataUrl(OVERSIZED_PNG), false);
    assert.deepEqual(validateRasterAvatarDataUrl(OVERSIZED_PNG), {
      ok: false,
      reason: "too_large",
    });

    const justOverLimit = `data:image/png;base64,${"A".repeat(MAX_AVATAR_DATA_URL_LENGTH)}`;
    assert.deepEqual(validateRasterAvatarDataUrl(justOverLimit), {
      ok: false,
      reason: "too_large",
    });
  });

  it("hasAvatarSource and hydrateAvatarHtml ignore non-raster and oversized data URLs", () => {
    assert.equal(hasAvatarSource(VALID_PNG), true);
    assert.equal(hasAvatarSource("blob:http://localhost:3000/abc-123"), true);
    assert.equal(hasAvatarSource(AVATAR_PLACEHOLDER), true);
    assert.equal(hasAvatarSource(INERT_SVG_UTF8), false);
    assert.equal(hasAvatarSource(INERT_SVG_BASE64), false);
    assert.equal(hasAvatarSource(OVERSIZED_PNG), false);

    const template = `<div><img class="avatar" src="${AVATAR_PLACEHOLDER}" alt="头像" /><p>Bio</p></div>`;

    const hydratedRaster = hydrateAvatarHtml(template, VALID_PNG);
    assert.equal(hydratedRaster.includes(`src="${VALID_PNG}"`), true);

    const hydratedBlob = hydrateAvatarHtml(template, "blob:http://localhost:3000/abc-123");
    assert.equal(hydratedBlob.includes('src="blob:http://localhost:3000/abc-123"'), true);

    for (const unsafe of [INERT_SVG_UTF8, INERT_SVG_BASE64, OVERSIZED_PNG]) {
      const stripped = hydrateAvatarHtml(template, unsafe);
      assert.equal(stripped.includes("<img"), false);
      assert.equal(stripped.includes(AVATAR_PLACEHOLDER), false);
      assert.equal(stripped.includes("svg"), false);
    }
  });

  it("dataUrlToBlob converts valid raster base64 URLs and rejects SVG/oversized inputs", () => {
    const pngBlob = dataUrlToBlob(VALID_PNG);
    assert.ok(pngBlob);
    assert.equal(pngBlob.type, "image/png");
    assert.ok(pngBlob.size > 0);

    const jpegBlob = dataUrlToBlob(VALID_JPEG);
    assert.ok(jpegBlob);
    assert.equal(jpegBlob.type, "image/jpeg");

    assert.equal(dataUrlToBlob(INERT_SVG_UTF8), null);
    assert.equal(dataUrlToBlob(INERT_SVG_BASE64), null);
    assert.equal(dataUrlToBlob("data:image/png,raw-data"), null);
    assert.equal(dataUrlToBlob(OVERSIZED_PNG), null);
  });
});

describe("POST /api/store set_avatar MIME allowlist and size cap", () => {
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

  it("rejects SVG and oversized (> 5 MB) avatarUrl payloads without modifying stored avatar", async () => {
    await writeStore(TEST_WID, seedDb());

    const svgUtf8Res = await storePost(
      new Request("http://127.0.0.1:3000/api/store", {
        method: "POST",
        headers: { cookie: COOKIE_HEADER, "content-type": "application/json" },
        body: JSON.stringify({ action: "set_avatar", avatarUrl: INERT_SVG_UTF8 }),
      }),
    );
    assert.equal(svgUtf8Res.status, 400);

    const svgB64Res = await storePost(
      new Request("http://127.0.0.1:3000/api/store", {
        method: "POST",
        headers: { cookie: COOKIE_HEADER, "content-type": "application/json" },
        body: JSON.stringify({ action: "set_avatar", avatarUrl: INERT_SVG_BASE64 }),
      }),
    );
    assert.equal(svgB64Res.status, 400);

    const oversizedRes = await storePost(
      new Request("http://127.0.0.1:3000/api/store", {
        method: "POST",
        headers: { cookie: COOKIE_HEADER, "content-type": "application/json" },
        body: JSON.stringify({ action: "set_avatar", avatarUrl: OVERSIZED_PNG }),
      }),
    );
    assert.equal(oversizedRes.status, 413);

    const legacyMatRes = await storePost(
      new Request("http://127.0.0.1:3000/api/store", {
        method: "POST",
        headers: { cookie: COOKIE_HEADER, "content-type": "application/json" },
        body: JSON.stringify({ action: "set_avatar", materialId: "mat-legacy-svg" }),
      }),
    );
    assert.equal(legacyMatRes.status, 400);

    // Verify GET /api/store serves the lean media URL and stored DB still has the original valid PNG avatar
    const getRes = await storeGet(
      new Request("http://127.0.0.1:3000/api/store", {
        headers: { cookie: COOKIE_HEADER },
      }),
    );
    assert.equal(getRes.status, 200);
    const storeJson = (await getRes.json()) as { profile: { avatarUrl?: string } };
    assert.ok(storeJson.profile.avatarUrl?.startsWith("/api/store?media=avatar&v="));
    const persisted = await readStore(TEST_WID);
    assert.equal(persisted.profile.avatarUrl, VALID_PNG);
  });

  it("accepts valid PNG/JPEG/WebP/GIF data URLs, valid materialId, and clearing with null or empty string", async () => {
    await writeStore(TEST_WID, seedDb());

    for (const [validUrl, expectedMime] of [
      [VALID_PNG, "image/png"],
      [VALID_JPEG, "image/jpeg"],
      [VALID_WEBP, "image/webp"],
      [VALID_GIF, "image/gif"],
    ] as const) {
      const res = await storePost(
        new Request("http://127.0.0.1:3000/api/store", {
          method: "POST",
          headers: { cookie: COOKIE_HEADER, "content-type": "application/json" },
          body: JSON.stringify({ action: "set_avatar", avatarUrl: validUrl }),
        }),
      );
      assert.equal(res.status, 200);
      const getRes = await storeGet(
        new Request("http://127.0.0.1:3000/api/store", {
          headers: { cookie: COOKIE_HEADER },
        }),
      );
      const storeJson = (await getRes.json()) as { profile: { avatarUrl?: string } };
      assert.ok(storeJson.profile.avatarUrl?.startsWith("/api/store?media=avatar&v="));
      const persisted = await readStore(TEST_WID);
      assert.equal(persisted.profile.avatarUrl, validUrl);
      const mediaRes = await storeGet(
        new Request(`http://127.0.0.1:3000${storeJson.profile.avatarUrl}`, {
          headers: { cookie: COOKIE_HEADER },
        }),
      );
      assert.equal(mediaRes.status, 200);
      assert.equal(mediaRes.headers.get("content-type"), expectedMime);
    }

    // Set via valid materialId
    const matRes = await storePost(
      new Request("http://127.0.0.1:3000/api/store", {
        method: "POST",
        headers: { cookie: COOKIE_HEADER, "content-type": "application/json" },
        body: JSON.stringify({ action: "set_avatar", materialId: "mat-png" }),
      }),
    );
    assert.equal(matRes.status, 200);

    // Clear with null -> clears profile.avatarUrl and restores deduplicated material dataUrl
    const clearNullRes = await storePost(
      new Request("http://127.0.0.1:3000/api/store", {
        method: "POST",
        headers: { cookie: COOKIE_HEADER, "content-type": "application/json" },
        body: JSON.stringify({ action: "set_avatar", avatarUrl: null }),
      }),
    );
    assert.equal(clearNullRes.status, 200);
    const afterNull = (await (
      await storeGet(
        new Request("http://127.0.0.1:3000/api/store", {
          headers: { cookie: COOKIE_HEADER },
        }),
      )
    ).json()) as {
      profile: { avatarUrl?: string };
      materials: Array<{ id: string; hasImage?: boolean; imageUrl?: string }>;
    };
    assert.equal(afterNull.profile.avatarUrl, undefined);
    const matPng = afterNull.materials.find((m) => m.id === "mat-png");
    assert.equal(matPng?.hasImage, true);
    assert.ok(matPng?.imageUrl?.startsWith("/api/store?media=material&id=mat-png"));
    const persistedAfterNull = await readStore(TEST_WID);
    assert.equal(persistedAfterNull.materials.find((m) => m.id === "mat-png")?.dataUrl, VALID_PNG);

    // Re-set and clear with empty string ""
    const reSetRes = await storePost(
      new Request("http://127.0.0.1:3000/api/store", {
        method: "POST",
        headers: { cookie: COOKIE_HEADER, "content-type": "application/json" },
        body: JSON.stringify({ action: "set_avatar", avatarUrl: VALID_JPEG }),
      }),
    );
    assert.equal(reSetRes.status, 200);

    const clearEmptyRes = await storePost(
      new Request("http://127.0.0.1:3000/api/store", {
        method: "POST",
        headers: { cookie: COOKIE_HEADER, "content-type": "application/json" },
        body: JSON.stringify({ action: "set_avatar", avatarUrl: "" }),
      }),
    );
    assert.equal(clearEmptyRes.status, 200);
    const afterEmpty = (await (
      await storeGet(
        new Request("http://127.0.0.1:3000/api/store", {
          headers: { cookie: COOKIE_HEADER },
        }),
      )
    ).json()) as { profile: { avatarUrl?: string } };
    assert.equal(afterEmpty.profile.avatarUrl, undefined);
  });
});
