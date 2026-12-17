import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { usesR2Storage } from "@/lib/storage/db";
import {
  buildCookieString,
  isSecureRequest,
  parseCookieHeader,
  readHeaderValue,
  type HeaderLike,
} from "./session";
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

interface R2AccountBucket {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(key: string, value: string, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
}

const ACCOUNTS_DIR = path.join(process.cwd(), ".offerhunt-data", "accounts");

function getR2Bucket(): R2AccountBucket {
  const env = getCloudflareContext().env as unknown as { STORE_BUCKET?: R2AccountBucket };
  if (!env.STORE_BUCKET) throw new Error("STORE_BUCKET 缺失");
  return env.STORE_BUCKET;
}

function getSigningSecret(): string {
  return (
    process.env.OFFERHUNT_AUTH_SECRET?.trim() ||
    process.env.OPENAI_API_KEY?.trim() ||
    "offerhunt-account-dev-secret"
  );
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

function emailKey(email: string): string {
  return createHash("sha256").update(`oh-email:${normalizeEmail(email)}`).digest("hex").slice(0, 32);
}

function hashPassword(password: string, salt: string): string {
  return scryptSync(password, salt, 32).toString("hex");
}

function signToken(payload: string): string {
  const sig = createHmac("sha256", getSigningSecret()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifySignedToken(token: string | undefined): string | null {
  if (!token) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const providedSig = token.slice(dot + 1);
  const expectedSig = createHmac("sha256", getSigningSecret()).update(payload).digest("base64url");
  return safeEqual(providedSig, expectedSig) ? payload : null;
}

async function readJsonFile<T>(relKey: string): Promise<T | null> {
  if (usesR2Storage()) {
    const obj = await getR2Bucket().get(`accounts/${relKey}`);
    if (!obj) return null;
    try {
      return JSON.parse(await obj.text()) as T;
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
    await getR2Bucket().put(`accounts/${relKey}`, raw, {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
    });
    return;
  }
  const fullPath = path.join(ACCOUNTS_DIR, relKey);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, raw, "utf-8");
}

export async function getAccountByEmail(email: string): Promise<AccountRecord | null> {
  return readJsonFile<AccountRecord>(`by-email/${emailKey(email)}.json`);
}

export async function getAccountById(id: string): Promise<AccountRecord | null> {
  if (!/^[a-z0-9]{16,48}$/.test(id)) return null;
  return readJsonFile<AccountRecord>(`by-id/${id}.json`);
}

async function saveAccount(account: AccountRecord): Promise<void> {
  await Promise.all([
    writeJsonFile(`by-id/${account.id}.json`, account),
    writeJsonFile(`by-email/${emailKey(account.email)}.json`, account),
  ]);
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
  initialTier?: UserTier;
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
    passwordHash: hashPassword(input.password, salt),
    passwordSalt: salt,
    tier: input.initialTier ?? getDefaultTier(),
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
  const computed = hashPassword(input.password, account.passwordSalt);
  if (!safeEqual(computed, account.passwordHash)) {
    return { ok: false, error: "邮箱或密码不正确。" };
  }
  return { ok: true, account };
}

export async function updateAccountTier(
  accountId: string,
  tier: UserTier,
): Promise<AccountRecord | null> {
  const account = await getAccountById(accountId);
  if (!account) return null;
  account.tier = tier;
  account.updatedAt = Date.now();
  await saveAccount(account);
  return account;
}

export function buildAccountSessionCookie(account: AccountRecord, headers?: HeaderLike): string {
  const payload = `${account.id}:${account.workspaceId}:${account.tier}`;
  return buildCookieString(ACCOUNT_COOKIE_NAME, signToken(payload), {
    maxAge: ACCOUNT_COOKIE_MAX_AGE,
    secure: isSecureRequest(headers),
    httpOnly: true,
  });
}

export function buildClearAccountCookie(headers?: HeaderLike): string {
  return buildCookieString(ACCOUNT_COOKIE_NAME, "", {
    maxAge: 0,
    secure: isSecureRequest(headers),
    httpOnly: true,
  });
}

export function buildGuestTierCookie(tier: UserTier, headers?: HeaderLike): string {
  return buildCookieString(TIER_COOKIE_NAME, signToken(tier), {
    maxAge: ACCOUNT_COOKIE_MAX_AGE,
    secure: isSecureRequest(headers),
    httpOnly: true,
  });
}

export function readAccountCookie(
  headers: HeaderLike | undefined,
): { accountId: string; workspaceId: string; tier: UserTier } | null {
  const cookies = parseCookieHeader(readHeaderValue(headers, "cookie"));
  const verified = verifySignedToken(cookies[ACCOUNT_COOKIE_NAME]);
  if (!verified) return null;
  const [accountId, workspaceId, tier] = verified.split(":");
  if (!accountId || !workspaceId || !isValidTier(tier)) return null;
  return { accountId, workspaceId, tier };
}

export function readEffectiveTier(headers: HeaderLike | undefined): UserTier {
  const acct = readAccountCookie(headers);
  if (acct) return acct.tier;
  const cookies = parseCookieHeader(readHeaderValue(headers, "cookie"));
  const guestTier = verifySignedToken(cookies[TIER_COOKIE_NAME]);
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
