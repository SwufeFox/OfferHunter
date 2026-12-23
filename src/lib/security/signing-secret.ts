import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const MIN_SIGNING_SECRET_LENGTH = 32;

export type SigningPurpose = "oh_acct" | "oh_tier" | "oh_auth" | "oh_wid";

export class SigningSecretConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SigningSecretConfigError";
  }
}

interface EphemeralSecretState {
  __offerhuntEphemeralSigningSecret?: string;
  __offerhuntEphemeralSigningSecretWarned?: boolean;
}

function isCloudflareWorkersRuntime(): boolean {
  return typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
}

function getOrCreateDevEphemeralSecret(): string {
  const holder = globalThis as typeof globalThis & EphemeralSecretState;
  if (!holder.__offerhuntEphemeralSigningSecret) {
    holder.__offerhuntEphemeralSigningSecret = randomBytes(32).toString("hex");
  }
  if (!holder.__offerhuntEphemeralSigningSecretWarned) {
    holder.__offerhuntEphemeralSigningSecretWarned = true;
    console.warn(
      "[security] OFFERHUNT_AUTH_SECRET is unset; using an ephemeral per-process signing secret in development mode. Sessions will reset on restart.",
    );
  }
  return holder.__offerhuntEphemeralSigningSecret;
}

export function getSigningSecret(): string {
  const configured = process.env.OFFERHUNT_AUTH_SECRET?.trim() ?? "";

  if (configured.length > 0) {
    if (configured.length < MIN_SIGNING_SECRET_LENGTH) {
      throw new SigningSecretConfigError(
        `OFFERHUNT_AUTH_SECRET must be at least ${MIN_SIGNING_SECRET_LENGTH} characters long.`,
      );
    }
    return configured;
  }

  if (process.env.NODE_ENV === "development" && !isCloudflareWorkersRuntime()) {
    return getOrCreateDevEphemeralSecret();
  }

  throw new SigningSecretConfigError(
    `OFFERHUNT_AUTH_SECRET is required and must be at least ${MIN_SIGNING_SECRET_LENGTH} characters in production.`,
  );
}

export function deriveSigningKey(purpose: SigningPurpose): Buffer {
  return createHmac("sha256", getSigningSecret())
    .update(`offerhunt:cookie-key:v1:${purpose}`)
    .digest();
}

export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

interface SignedTokenPayload {
  d: string;
  exp: number;
}

export function signCookieToken(
  payload: string,
  purpose: Exclude<SigningPurpose, "oh_auth">,
  maxAgeSeconds: number,
  nowMs = Date.now(),
): string {
  const exp = Math.floor(nowMs / 1000) + maxAgeSeconds;
  const body: SignedTokenPayload = { d: payload, exp };
  const encoded = Buffer.from(JSON.stringify(body), "utf8").toString("base64url");
  const sig = createHmac("sha256", deriveSigningKey(purpose)).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifyCookieToken(
  token: string | undefined,
  purpose: Exclude<SigningPurpose, "oh_auth">,
  nowMs = Date.now(),
): string | null {
  if (!token) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0 || dot === token.length - 1) return null;
  const encoded = token.slice(0, dot);
  const providedSig = token.slice(dot + 1);
  const expectedSig = createHmac("sha256", deriveSigningKey(purpose))
    .update(encoded)
    .digest("base64url");
  if (!safeEqual(providedSig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as Partial<SignedTokenPayload>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.d !== "string" ||
      typeof parsed.exp !== "number" ||
      !Number.isFinite(parsed.exp)
    ) {
      return null;
    }
    if (parsed.exp <= Math.floor(nowMs / 1000)) {
      return null;
    }
    return parsed.d;
  } catch {
    return null;
  }
}
