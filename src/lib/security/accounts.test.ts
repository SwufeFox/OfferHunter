import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, scryptSync } from "node:crypto";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { after, describe, it } from "node:test";
import {
  getAccountById,
  loginAccount,
  normalizeEmail,
  registerAccount,
  resetAccountCache,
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

  it("allows only one concurrent local registration per email and cleans up orphaned by-id files", async () => {
    const email = `race-local-${randomBytes(8).toString("hex")}@example.com`;
    const byIdDir = path.join(ACCOUNTS_DIR, "by-id");
    await mkdir(byIdDir, { recursive: true });
    const beforeIds = new Set(await readdir(byIdDir));

    const passwords = ["password-alpha-1", "password-beta-2", "password-gamma-3"];
    const results = await Promise.all(
      passwords.map((password, idx) =>
        registerAccount({
          email,
          password,
          currentWorkspaceId: `ws-race-${idx}`,
        }),
      ),
    );

    const successes = results.filter((r) => r.ok);
    const failures = results.filter((r) => !r.ok);

    assert.equal(successes.length, 1, "Expected exactly one concurrent registration to succeed");
    assert.equal(failures.length, passwords.length - 1);
    for (const failure of failures) {
      assert.equal(failure.error, "该邮箱已注册，请直接登录。");
    }

    const winner = successes[0]!.account;
    trackAccountFiles(winner.id, winner.email);

    const afterIds = await readdir(byIdDir);
    const addedIds = afterIds.filter((name) => !beforeIds.has(name));
    assert.deepEqual(
      addedIds,
      [`${winner.id}.json`],
      "Expected only the winning account by-id file to remain on disk",
    );

    const winnerIdx = results.findIndex((r) => r.ok);
    const okLogin = await loginAccount({ email, password: passwords[winnerIdx]! });
    assert.equal(okLogin.ok, true);
    assert.equal(okLogin.account.id, winner.id);

    for (let i = 0; i < passwords.length; i++) {
      if (i === winnerIdx) continue;
      const badLogin = await loginAccount({ email, password: passwords[i]! });
      assert.equal(badLogin.ok, false);
    }
  });
});

describe("accounts atomic email index in cloud storage (D1 and R2)", () => {
  const cfContextALS = new AsyncLocalStorage<Record<string, unknown>>();
  const cfSymbol = Symbol.for("__cloudflare-context__");
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, cfSymbol);

  Object.defineProperty(globalThis, cfSymbol, {
    configurable: true,
    get() {
      return cfContextALS.getStore();
    },
  });

  after(() => {
    resetAccountCache();
    if (prevDescriptor) {
      Object.defineProperty(globalThis, cfSymbol, prevDescriptor);
    } else {
      delete (globalThis as Record<symbol, unknown>)[cfSymbol];
    }
  });

  function runInCf<T>(env: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
    return cfContextALS.run({ env, ctx: {} }, fn);
  }

  function createMockD1(options?: { failDelete?: boolean }) {
    const rows = new Map<string, { value: string; etag: string }>();
    const db = {
      prepare(sql: string) {
        let params: unknown[] = [];
        const stmt = {
          bind(...values: unknown[]) {
            params = values;
            return stmt;
          },
          async first<T>() {
            const norm = sql.replace(/\s+/g, " ").trim();
            if (norm === "SELECT value, etag FROM kv_blobs WHERE key = ?") {
              const [key] = params as [string];
              const row = rows.get(key);
              return (row ? { value: row.value, etag: row.etag } : null) as unknown as T;
            }
            throw new Error(`Unexpected D1 first() SQL: ${norm}`);
          },
          async run() {
            const norm = sql.replace(/\s+/g, " ").trim();
            if (norm.startsWith("INSERT OR IGNORE INTO kv_blobs")) {
              const [key, value, etag] = params as [string, string, string];
              if (rows.has(key)) return { success: true, meta: { changes: 0 } };
              rows.set(key, { value, etag });
              return { success: true, meta: { changes: 1 } };
            }
            if (norm.startsWith("INSERT INTO kv_blobs")) {
              const [key, value, etag] = params as [string, string, string];
              rows.set(key, { value, etag });
              return { success: true, meta: { changes: 1 } };
            }
            if (norm === "DELETE FROM kv_blobs WHERE key = ?") {
              if (options?.failDelete) {
                throw new Error("Simulated D1 delete failure");
              }
              const [key] = params as [string];
              const deleted = rows.delete(key);
              return { success: true, meta: { changes: deleted ? 1 : 0 } };
            }
            throw new Error(`Unexpected D1 run() SQL: ${norm}`);
          },
        };
        return stmt;
      },
    };
    return { env: { OFFERHUNT_STORAGE: "d1", STORE_DB: db }, rows };
  }

  it("enforces atomic email index creation in D1 and cleans up orphaned by-id rows", async () => {
    resetAccountCache();
    const d1 = createMockD1();
    const email = "race-d1@example.com";

    await runInCf(d1.env, async () => {
      const [resA, resB] = await Promise.all([
        registerAccount({ email, password: "password-alpha-1", currentWorkspaceId: "ws-d1-a" }),
        registerAccount({ email, password: "password-beta-2", currentWorkspaceId: "ws-d1-b" }),
      ]);

      const successes = [resA, resB].filter((r) => r.ok);
      const failures = [resA, resB].filter((r) => !r.ok);
      assert.equal(successes.length, 1);
      assert.equal(failures.length, 1);
      assert.equal(failures[0]!.error, "该邮箱已注册，请直接登录。");

      const winner = successes[0]!.account;
      const byIdKeys = [...d1.rows.keys()].filter((k) => k.startsWith("accounts/by-id/"));
      const byEmailKeys = [...d1.rows.keys()].filter((k) => k.startsWith("accounts/by-email/"));
      assert.deepEqual(byIdKeys, [`accounts/by-id/${winner.id}.json`]);
      assert.deepEqual(byEmailKeys, [`accounts/by-email/${emailKey(email)}.json`]);

      const loaded = await getAccountById(winner.id);
      assert.equal(loaded?.id, winner.id);
    });
  });

  it("returns existing-email error even if orphaned by-id cleanup fails in D1", async () => {
    resetAccountCache();
    const d1 = createMockD1({ failDelete: true });
    const email = "race-d1-cleanup-fail@example.com";

    const origError = console.error;
    const logged: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };

    try {
      await runInCf(d1.env, async () => {
        const [resA, resB] = await Promise.all([
          registerAccount({ email, password: "password-alpha-1", currentWorkspaceId: "ws-d1-c" }),
          registerAccount({ email, password: "password-beta-2", currentWorkspaceId: "ws-d1-d" }),
        ]);

        const successes = [resA, resB].filter((r) => r.ok);
        const failures = [resA, resB].filter((r) => !r.ok);
        assert.equal(successes.length, 1);
        assert.equal(failures.length, 1);
        assert.equal(failures[0]!.error, "该邮箱已注册，请直接登录。");
        assert.equal(logged.length, 1, "Expected cleanup failure to be logged");
      });
    } finally {
      console.error = origError;
    }
  });

  it("enforces atomic email index creation in R2 and cleans up orphaned by-id objects", async () => {
    resetAccountCache();
    const r2Objects = new Map<string, string>();
    const r2Env = {
      OFFERHUNT_STORAGE: "r2",
      STORE_BUCKET: {
        async get(key: string) {
          const text = r2Objects.get(key);
          if (text === undefined) return null;
          return { etag: "etag-1", async text() { return text; } };
        },
        async put(
          key: string,
          value: string,
          options?: { onlyIf?: { etagDoesNotMatch?: string } },
        ) {
          if (options?.onlyIf?.etagDoesNotMatch === "*" && r2Objects.has(key)) {
            return null;
          }
          r2Objects.set(key, value);
          return { etag: "etag-1" };
        },
        async delete(key: string) {
          r2Objects.delete(key);
        },
      },
    };

    const email = "race-r2@example.com";
    await runInCf(r2Env, async () => {
      const [resA, resB] = await Promise.all([
        registerAccount({ email, password: "password-alpha-1", currentWorkspaceId: "ws-r2-a" }),
        registerAccount({ email, password: "password-beta-2", currentWorkspaceId: "ws-r2-b" }),
      ]);

      const successes = [resA, resB].filter((r) => r.ok);
      const failures = [resA, resB].filter((r) => !r.ok);
      assert.equal(successes.length, 1);
      assert.equal(failures.length, 1);
      assert.equal(failures[0]!.error, "该邮箱已注册，请直接登录。");

      const winner = successes[0]!.account;
      const byIdKeys = [...r2Objects.keys()].filter((k) => k.startsWith("accounts/by-id/"));
      const byEmailKeys = [...r2Objects.keys()].filter((k) => k.startsWith("accounts/by-email/"));
      assert.deepEqual(byIdKeys, [`accounts/by-id/${winner.id}.json`]);
      assert.deepEqual(byEmailKeys, [`accounts/by-email/${emailKey(email)}.json`]);
    });
  });
});
