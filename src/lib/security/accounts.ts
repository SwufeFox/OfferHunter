import { createHash, randomBytes, scrypt } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { cfStoreGet, cfStorePut } from "@/lib/storage/cf-store";
import { usesR2Storage } from "@/lib/storage/db";
import {
  buildCookieString,
  isSecureRequest,
  parseCookieHeader,
  readHeaderValue,
  type HeaderLike,
} from "./session";
import { safeEqual, signCookieToken, verifyCookieToken } from "./signing-secret";
import { getDefaultTier, isValidTier, type UserTier } from "./tiers";

export const ACCOUNT_COOKIE_NAME = "oh_acct";
export const TIER_COOKIE_NAME = "oh_tier";
const ACCOUNT_COOKIE_MAX_AGE = 60 * 60 * 24 * 60; // 60 days

export interface AccountRecord {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  passwordSalt: string;
  tier: UserTier;
  workspaceId: string;
  createdAt: number;
  updatedAt: number;
}

export interface PublicAccount {
  id: string;
  email: string;
  name: string;
  tier: UserTier;
  createdAt: number;
}

const ACCOUNTS_DIR = path.join(process.cwd(), ".offerhunt-data", "accounts");
const ACCOUNT_CACHE_MAX_ENTRIES = 512;
export const ACCOUNT_CACHE_TTL_MS = 30_000;

interface AccountCacheEntry {
  record: Readonly<AccountRecord>;
  expiresAt: number;
}

export interface GetAccountOptions {
  bypassCache?: boolean;
}

function getAccountCache(): Map<string, AccountCacheEntry> {
  const holder = globalThis as typeof globalThis & {
    __offerhuntAccountCache?: Map<string, AccountCacheEntry>;
  };
  return (holder.__offerhuntAccountCache ??= new Map());
}

function getCachedAccount(id: string, now = Date.now()): AccountRecord | null {
  const cache = getAccountCache();
  const entry = cache.get(id);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    cache.delete(id);
    return null;
  }
  return { ...entry.record };
}

function setCachedAccount(account: AccountRecord, now = Date.now()): void {
  const cache = getAccountCache();
  if (cache.has(account.id)) {
    cache.delete(account.id);
  } else if (cache.size >= ACCOUNT_CACHE_MAX_ENTRIES) {
    for (const [key, entry] of cache) {
      if (entry.expiresAt <= now) {
        cache.delete(key);
      }
    }
    while (cache.size >= ACCOUNT_CACHE_MAX_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (!oldestKey) break;
      cache.delete(oldestKey);
    }
  }
  cache.set(account.id, {
    record: Object.freeze({ ...account }),
    expiresAt: now + ACCOUNT_CACHE_TTL_MS,
  });
}

export function resetAccountCache(): void {
  getAccountCache().clear();
}

export type AccountTokenPurpose = "oh_acct" | "oh_tier";

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

function emailKey(email: string): string {
  return createHash("sha256").update(`oh-email:${normalizeEmail(email)}`).digest("hex").slice(0, 32);
}

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: string,
  keylen: number,
) => Promise<Buffer>;

async function hashPassword(password: string, salt: string): Promise<string> {
  const derived = await scryptAsync(password, salt, 32);
  return derived.toString("hex");
}

export function signToken(
  payload: string,
  purpose: AccountTokenPurpose,
  maxAgeSeconds = ACCOUNT_COOKIE_MAX_AGE,
  nowMs = Date.now(),
): string {
  return signCookieToken(payload, purpose, maxAgeSeconds, nowMs);
}

export function verifySignedToken(
  token: string | undefined,
  purpose: AccountTokenPurpose,
  nowMs = Date.now(),
): string | null {
  return verifyCookieToken(token, purpose, nowMs);
}

async function readJsonFile<T>(relKey: string): Promise<T | null> {
  if (usesR2Storage()) {
    const obj = await cfStoreGet(`accounts/${relKey}`);
    if (!obj) return null;
    try {
      return JSON.parse(obj.text) as T;
    } catch {
      return null;
    }
  }
  try {
    const raw = await readFile(path.join(ACCOUNTS_DIR, relKey), "utf-8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function writeJsonFile(relKey: string, value: unknown): Promise<void> {
  const raw = JSON.stringify(value);
  if (usesR2Storage()) {
    await cfStorePut(`accounts/${relKey}`, raw);
    return;
  }
  const fullPath = path.join(ACCOUNTS_DIR, relKey);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, raw, "utf-8");
}

export async function getAccountByEmail(email: string): Promise<AccountRecord | null> {
  return readJsonFile<AccountRecord>(`by-email/${emailKey(email)}.json`);
}

export async function getAccountById(
  id: string,
  options?: GetAccountOptions,
): Promise<AccountRecord | null> {
  if (!/^[a-z0-9]{16,48}$/.test(id)) return null;
  const useCache = usesR2Storage();
  const bypassCache = options?.bypassCache === true;
  if (useCache && !bypassCache) {
    const cached = getCachedAccount(id);
    if (cached) return cached;
  }
  const record = await readJsonFile<AccountRecord>(`by-id/${id}.json`);
  if (useCache) {
    if (!record) {
      getAccountCache().delete(id);
    } else if (!bypassCache) {
      setCachedAccount(record);
    }
  }
  return record;
}

async function saveAccount(account: AccountRecord): Promise<void> {
  try {
    await Promise.all([
      writeJsonFile(`by-id/${account.id}.json`, account),
      writeJsonFile(`by-email/${emailKey(account.email)}.json`, account),
    ]);
  } catch (err) {
    if (usesR2Storage()) {
      getAccountCache().delete(account.id);
    }
    throw err;
  }
  if (usesR2Storage()) {
    setCachedAccount(account);
  }
}

export function toPublicAccount(account: AccountRecord): PublicAccount {
  return {
    id: account.id,
    email: account.email,
    name: account.name,
    tier: account.tier,
    createdAt: account.createdAt,
  };
}

export async function registerAccount(input: {
  email: string;
  password: string;
  name?: string;
  currentWorkspaceId: string;
}): Promise<{ ok: true; account: AccountRecord } | { ok: false; error: string }> {
  const email = normalizeEmail(input.email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { ok: false, error: "请输入有效的邮箱地址。" };
  }
  if (input.password.length < 6 || input.password.length > 72) {
    return { ok: false, error: "密码长度需在 6 到 72 位之间。" };
  }
  const existing = await getAccountByEmail(email);
  if (existing) {
    return { ok: false, error: "该邮箱已注册，请直接登录。" };
  }
  const now = Date.now();
  const salt = randomBytes(16).toString("hex");
  const account: AccountRecord = {
    id: randomBytes(12).toString("hex"),
    email,
    name: (input.name ?? "").trim().slice(0, 32) || email.split("@")[0] || "求职者",
    passwordHash: await hashPassword(input.password, salt),
    passwordSalt: salt,
    tier: getDefaultTier(),
    workspaceId: input.currentWorkspaceId,
    createdAt: now,
    updatedAt: now,
  };
  await saveAccount(account);
  return { ok: true, account };
}

export async function loginAccount(input: {
  email: string;
  password: string;
}): Promise<{ ok: true; account: AccountRecord } | { ok: false; error: string }> {
  const email = normalizeEmail(input.email);
  const account = await getAccountByEmail(email);
  if (!account) {
    return { ok: false, error: "邮箱或密码不正确。" };
  }
  const computed = await hashPassword(input.password, account.passwordSalt);
  if (!safeEqual(computed, account.passwordHash)) {
    return { ok: false, error: "邮箱或密码不正确。" };
  }
  return { ok: true, account };
}

export async function updateAccountTier(
  accountId: string,
  tier: UserTier,
): Promise<AccountRecord | null> {
  const account = await getAccountById(accountId, { bypassCache: true });
  if (!account) return null;
  account.tier = tier;
  account.updatedAt = Date.now();
  await saveAccount(account);
  return account;
}

export function buildAccountSessionCookie(account: AccountRecord, headers?: HeaderLike): string {
  const payload = `${account.id}:${account.workspaceId}:${account.tier}`;
  return buildCookieString(
    ACCOUNT_COOKIE_NAME,
    signToken(payload, "oh_acct", ACCOUNT_COOKIE_MAX_AGE),
    {
      maxAge: ACCOUNT_COOKIE_MAX_AGE,
      secure: isSecureRequest(headers),
      httpOnly: true,
    },
  );
}

export function buildClearAccountCookie(headers?: HeaderLike): string {
  return buildCookieString(ACCOUNT_COOKIE_NAME, "", {
    maxAge: 0,
    secure: isSecureRequest(headers),
    httpOnly: true,
  });
}

export function buildGuestTierCookie(tier: UserTier, headers?: HeaderLike): string {
  return buildCookieString(TIER_COOKIE_NAME, signToken(tier, "oh_tier", ACCOUNT_COOKIE_MAX_AGE), {
    maxAge: ACCOUNT_COOKIE_MAX_AGE,
    secure: isSecureRequest(headers),
    httpOnly: true,
  });
}

export function buildClearGuestTierCookie(headers?: HeaderLike): string {
  return buildCookieString(TIER_COOKIE_NAME, "", {
    maxAge: 0,
    secure: isSecureRequest(headers),
    httpOnly: true,
  });
}

export function readAccountCookie(
  headers: HeaderLike | undefined,
): { accountId: string; workspaceId: string; tier: UserTier } | null {
  const cookies = parseCookieHeader(readHeaderValue(headers, "cookie"));
  const verified = verifySignedToken(cookies[ACCOUNT_COOKIE_NAME], "oh_acct");
  if (!verified) return null;
  const parts = verified.split(":");
  if (parts.length !== 3) return null;
  const [accountId, workspaceId, tier] = parts;
  if (!accountId || !workspaceId || !isValidTier(tier)) return null;
  return { accountId, workspaceId, tier };
}

export async function readEffectiveTier(headers: HeaderLike | undefined): Promise<UserTier> {
  const acct = readAccountCookie(headers);
  if (acct) {
    const account = await getAccountById(acct.accountId);
    return account ? account.tier : getDefaultTier();
  }
  const cookies = parseCookieHeader(readHeaderValue(headers, "cookie"));
  const guestTier = verifySignedToken(cookies[TIER_COOKIE_NAME], "oh_tier");
  if (isValidTier(guestTier)) return guestTier;
  return getDefaultTier();
}

export function verifyTierUpgradeCode(code: string): UserTier | null {
  const trimmed = code.trim();
  if (!trimmed) return null;
  const parseList = (raw: string | undefined) =>
    (raw ?? "")
      .split(/[,，\n\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);

  for (const c of parseList(process.env.OFFERHUNT_ULTRA_CODES)) {
    if (safeEqual(trimmed, c)) return "ultra";
  }
  for (const c of parseList(process.env.OFFERHUNT_PRO_CODES)) {
    if (safeEqual(trimmed, c)) return "pro";
  }
  return null;
}

export function allowSelfTierSwitch(): boolean {
  // Allow instant Free/Pro/Ultra switching when no paid redemption codes are enforced
  return (
    !process.env.OFFERHUNT_ULTRA_CODES?.trim() &&
    !process.env.OFFERHUNT_PRO_CODES?.trim()
  );
}
