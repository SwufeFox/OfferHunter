import assert from "node:assert/strict";
import { createHash, randomBytes, scryptSync } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { after, describe, it } from "node:test";
import {
  loginAccount,
  normalizeEmail,
  registerAccount,
  type AccountRecord,
} from "./accounts";

const ACCOUNTS_DIR = path.join(process.cwd(), ".offerhunt-data", "accounts");

function emailKey(email: string): string {
  return createHash("sha256")
    .update(`oh-email:${normalizeEmail(email)}`)
    .digest("hex")
    .slice(0, 32);
}

describe("accounts async scrypt password hashing", () => {
  const createdFiles: string[] = [];

  function trackAccountFiles(id: string, email: string) {
    createdFiles.push(
      path.join(ACCOUNTS_DIR, "by-id", `${id}.json`),
      path.join(ACCOUNTS_DIR, "by-email", `${emailKey(email)}.json`),
    );
  }

  after(async () => {
    await Promise.all(
      createdFiles.map((filePath) => rm(filePath, { force: true })),
    );
  });

  it("matches scryptSync 64-char hex output and round-trips registerAccount / loginAccount", async () => {
    const passwords = [
      "secret-password-123",
      "求职密码!@#2026",
      "a".repeat(72),
    ];

    for (const password of passwords) {
      const email = `test-${randomBytes(8).toString("hex")}@example.com`;
      const reg = await registerAccount({
        email,
        password,
        name: "Test User",
        currentWorkspaceId: `ws-${randomBytes(4).toString("hex")}`,
      });

      assert.equal(reg.ok, true, `registerAccount failed for password length ${password.length}`);
      trackAccountFiles(reg.account.id, reg.account.email);

      const expectedHash = scryptSync(
        password,
        reg.account.passwordSalt,
        32,
      ).toString("hex");
      assert.match(reg.account.passwordHash, /^[0-9a-f]{64}$/);
      assert.equal(reg.account.passwordHash, expectedHash);

      const okLogin = await loginAccount({ email, password });
      assert.equal(okLogin.ok, true);
      assert.equal(okLogin.account.id, reg.account.id);

      const badLogin = await loginAccount({ email, password: `${password}-wrong` });
      assert.equal(badLogin.ok, false);
      assert.equal(badLogin.error, "邮箱或密码不正确。");
    }
  });

  it("verifies pre-existing accounts hashed with scryptSync and existing salts", async () => {
    const email = `legacy-${randomBytes(8).toString("hex")}@example.com`;
    const password = "legacy-password-98765";
    const existingSalt = "0123456789abcdef0123456789abcdef";
    const legacyHash = scryptSync(password, existingSalt, 32).toString("hex");
    const id = randomBytes(12).toString("hex");
    const now = Date.now();

    const record: AccountRecord = {
      id,
      email: normalizeEmail(email),
      name: "Legacy User",
      passwordHash: legacyHash,
      passwordSalt: existingSalt,
      tier: "free",
      workspaceId: "ws-legacy",
      createdAt: now,
      updatedAt: now,
    };

    const byIdPath = path.join(ACCOUNTS_DIR, "by-id", `${id}.json`);
    const byEmailPath = path.join(ACCOUNTS_DIR, "by-email", `${emailKey(email)}.json`);
    trackAccountFiles(id, email);

    await mkdir(path.dirname(byIdPath), { recursive: true });
    await mkdir(path.dirname(byEmailPath), { recursive: true });
    await Promise.all([
      writeFile(byIdPath, JSON.stringify(record), "utf-8"),
      writeFile(byEmailPath, JSON.stringify(record), "utf-8"),
    ]);

    const okLogin = await loginAccount({ email, password });
    assert.equal(okLogin.ok, true);
    assert.equal(okLogin.account.id, id);

    const badLogin = await loginAccount({ email, password: "wrong-password" });
    assert.equal(badLogin.ok, false);
  });

  it("keeps the event loop responsive during a 20-request concurrent login burst", async () => {
    const email = `burst-${randomBytes(8).toString("hex")}@example.com`;
    const password = "burst-password-12345";
    const reg = await registerAccount({
      email,
      password,
      currentWorkspaceId: "ws-burst",
    });
    assert.equal(reg.ok, true);
    trackAccountFiles(reg.account.id, reg.account.email);

    const intervalMs = 10;
    let lastTick = performance.now();
    let ticks = 0;
    let maxLagMs = 0;

    const timer = setInterval(() => {
      const now = performance.now();
      const lag = Math.max(0, now - lastTick - intervalMs);
      ticks += 1;
      if (lag > maxLagMs) maxLagMs = lag;
      lastTick = now;
    }, intervalMs);

    try {
      const results = await Promise.all(
        Array.from({ length: 20 }, () => loginAccount({ email, password })),
      );
      for (const result of results) {
        assert.equal(result.ok, true);
      }
    } finally {
      clearInterval(timer);
    }

    assert.ok(ticks >= 5, `Expected timer ticks during concurrent burst, got ${ticks}`);
    assert.ok(maxLagMs < 150, `Expected low event-loop lag, got ${maxLagMs.toFixed(2)}ms`);
  });
});
