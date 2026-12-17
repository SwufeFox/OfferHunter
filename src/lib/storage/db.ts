import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { EvidenceSnapshot } from "@/lib/resume-evidence";
import type { BatchApplyPlaybook, CritiqueRedFlag, DiscoveredOfferPackage } from "@/lib/types";

export type OfferStage = "saved" | "greeted" | "applied" | "interview" | "offer";
export type MaterialFormat = "pdf" | "docx" | "md" | "txt" | "tex" | "html" | "note";

export interface MaterialItem {
  id: string;
  name: string;
  format: MaterialFormat;
  sizeBytes: number;
  extractedText: string;
  enabled: boolean;
  addedAt: number;
}

export interface ProfileExperience {
  id: string;
  company: string;
  role: string;
  period: string;
  projectName: string;
  situation: string;
  task: string;
  action: string[];
  result: string;
  gaps: string[];
}

export interface ProfileFact {
  id: string;
  question: string;
  answer: string;
  addedAt: number;
}

export interface GhFindSnapshot {
  username: string;
  score: number | null;
  rank: string;
  summary: string;
  profileUrl: string;
  fetchedAt: number;
}

export interface UserProfile {
  name: string;
  contact: string;
  education: string;
  githubHandle: string;
  targetRoles: string[];
  links: Array<{ label: string; url: string; reachable?: boolean }>;
  skills: string[];
  experiences: ProfileExperience[];
  facts: ProfileFact[];
  ghfind: GhFindSnapshot | null;
  completeness: number;
  missingSlots: string[];
  updatedAt: number;
}

export interface MentorMessage {
  id: string;
  role: "user" | "mentor";
  content: string;
  timestamp: number;
  roastScore?: number;
  redFlags?: CritiqueRedFlag[];
  followUpQuestions?: string[];
  profileUpdatedNote?: string;
}

export interface GeneratedResumeRecord {
  evidence?: EvidenceSnapshot;
  id: string;
  targetRole: string;
  targetJd?: string;
  style: "offerhunter" | "minimal" | "academic";
  highlight: string;
  html: string;
  markdown: string;
  latex: string;
  createdAt: number;
}

export interface StoredOfferRecord extends DiscoveredOfferPackage {
  evidence?: EvidenceSnapshot;
  stage: OfferStage;
  notes: string;
  savedAt: number;
  updatedAt: number;
  huntQuery: string;
}

export interface OfferHuntDatabase {
  profile: UserProfile;
  materials: MaterialItem[];
  dialog: MentorMessage[];
  generatedResumes: GeneratedResumeRecord[];
  offers: StoredOfferRecord[];
  latestPlaybook: BatchApplyPlaybook | null;
}

const DATA_DIR = path.join(process.cwd(), ".offerhunt-data");
const DB_PATH = path.join(DATA_DIR, "store.json");
const STORE_REVALIDATE_MS = process.env.NODE_ENV === "production" ? 10 : 0;

export interface StoreSnapshot {
  fingerprint: string;
  db: OfferHuntDatabase;
  body: Buffer;
  etag: string;
}

interface StoreCacheState {
  snapshot: StoreSnapshot | null;
  pending: { promise: Promise<StoreSnapshot> } | null;
  lastCheckedAt: number;
  snapshotsByDb: WeakMap<OfferHuntDatabase, StoreSnapshot>;
}

function getStoreCache(): StoreCacheState {
  const holder = globalThis as typeof globalThis & { __offerhuntStoreCache?: StoreCacheState };
  return (holder.__offerhuntStoreCache ??= {
    snapshot: null,
    pending: null,
    lastCheckedAt: 0,
    snapshotsByDb: new WeakMap(),
  });
}

export function computeProfileCompleteness(p: UserProfile): {
  completeness: number;
  missingSlots: string[];
} {
  let score = 0;
  const missing: string[] = [];

  if (p.name.trim()) score += 10;
  else missing.push("姓名");

  if (p.contact.trim()) score += 8;
  else missing.push("联系方式");

  if (p.education.trim()) score += 8;
  else missing.push("教育背景");

  if (p.links.length > 0 || p.githubHandle.trim()) score += 14;
  else missing.push("GitHub 或公开作品链接");

  if (p.skills.length >= 3) score += 10;
  else missing.push("核心技能栈");

  if (p.experiences.length >= 1) {
    score += 20;
    const hasQuantifiedResult = p.experiences.some(
      (e) => e.result && /\d|上线|部署|交付|验证/.test(e.result),
    );
    if (hasQuantifiedResult) score += 15;
    else missing.push("项目可核验结果/指标");

    const hasOpenGaps = p.experiences.some((e) => e.gaps.length > 0);
    if (!hasOpenGaps) score += 10;
    else missing.push("待补齐的项目细节");
  } else {
    missing.push("至少 1 段结构化 STAR 经历");
  }

  if (p.facts.length >= 2) score += 5;

  return {
    completeness: Math.min(100, score),
    missingSlots: missing.slice(0, 4),
  };
}

function createEmptyDatabase(): OfferHuntDatabase {
  const now = Date.now();
  const profile: UserProfile = {
    name: "",
    contact: "",
    education: "",
    githubHandle: "",
    targetRoles: [],
    links: [],
    skills: [],
    experiences: [],
    facts: [],
    ghfind: null,
    completeness: 0,
    missingSlots: ["上传简历/素材或直接聊天", "GitHub 或作品链接", "至少 1 段 STAR 经历"],
    updatedAt: now,
  };
  return {
    profile,
    materials: [],
    dialog: [],
    generatedResumes: [],
    offers: [],
    latestPlaybook: null,
  };
}

interface StoreLockState {
  readers: number;
  writer: boolean;
  waiters: Array<{ type: "read" | "write"; resolve: (release: () => void) => void }>;
  tmpCounter: number;
}

function getStoreLock(): StoreLockState {
  const holder = globalThis as typeof globalThis & { __offerhuntStoreLock?: StoreLockState };
  return (holder.__offerhuntStoreLock ??= {
    readers: 0,
    writer: false,
    waiters: [],
    tmpCounter: 0,
  });
}

function pumpStoreLock(lock: StoreLockState): void {
  if (lock.writer) return;
  while (lock.waiters[0]?.type === "read") {
    const waiter = lock.waiters.shift()!;
    lock.readers++;
    waiter.resolve(() => {
      lock.readers--;
      pumpStoreLock(lock);
    });
  }
  if (lock.waiters[0]?.type === "write" && lock.readers === 0) {
    const waiter = lock.waiters.shift()!;
    lock.writer = true;
    waiter.resolve(() => {
      lock.writer = false;
      pumpStoreLock(lock);
    });
  }
}

function acquireStoreLock(type: "read" | "write"): Promise<() => void> {
  const lock = getStoreLock();
  return new Promise((resolve) => {
    lock.waiters.push({ type, resolve });
    pumpStoreLock(lock);
  });
}

function freezeStore<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeStore(child);
  }
  return value;
}

async function storeFingerprint(): Promise<string> {
  try {
    const info = await stat(DB_PATH, { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw err;
  }
}

function createSnapshot(db: OfferHuntDatabase, raw: string, fingerprint: string): StoreSnapshot {
  const frozen = freezeStore(db);
  const body = Buffer.from(raw, "utf-8");
  const snapshot: StoreSnapshot = {
    fingerprint,
    db: frozen,
    body,
    etag: `W/"${createHash("sha1").update(body).digest("base64url")}"`,
  };
  getStoreCache().snapshotsByDb.set(frozen, snapshot);
  return snapshot;
}

function publishSnapshot(snapshot: StoreSnapshot): void {
  const cache = getStoreCache();
  cache.snapshot = snapshot;
  cache.lastCheckedAt = Date.now();
  cache.pending = null;
}

async function persistRaw(raw: string): Promise<string> {
  const lock = getStoreLock();
  await mkdir(DATA_DIR, { recursive: true });
  const tmpPath = `${DB_PATH}.${process.pid}.${++lock.tmpCounter}.tmp`;
  try {
    await writeFile(tmpPath, raw, "utf-8");
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmpPath, DB_PATH);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (attempt >= 4 || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw err;
        await delay(15 * (attempt + 1));
      }
    }
    return await storeFingerprint();
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

export function sanitizeProfile(p: UserProfile): UserProfile {
  const cleanHandle =
    (p.githubHandle ?? "")
      .trim()
      .replace(/^https?:\/\/(www\.)?github\.com\//i, "")
      .replace(/^@/, "")
      .split(/[\s(（/]/)[0]
      ?.replace(/[^a-zA-Z0-9-]/g, "") ?? "";

  const cleanSkills = [...new Set(p.skills ?? [])]
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.length <= 16 && !/^[(（]|待验证|待补齐|不可/.test(s))
    .slice(0, 10);

  return {
    ...p,
    githubHandle: cleanHandle,
    skills: cleanSkills,
  };
}

function parseStore(raw: string): OfferHuntDatabase {
  const parsed = JSON.parse(raw) as Partial<OfferHuntDatabase>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("档案文件格式无效");
  }
  const empty = createEmptyDatabase();
  const profile: UserProfile = sanitizeProfile({
    ...empty.profile,
    ...(parsed.profile ?? {}),
  });
  const { completeness, missingSlots } = computeProfileCompleteness(profile);
  profile.completeness = completeness;
  profile.missingSlots = missingSlots;

  return {
    profile,
    materials: Array.isArray(parsed.materials) ? parsed.materials : [],
    dialog: Array.isArray(parsed.dialog) ? parsed.dialog : [],
    generatedResumes: Array.isArray(parsed.generatedResumes) ? parsed.generatedResumes : [],
    offers: Array.isArray(parsed.offers) ? parsed.offers : [],
    latestPlaybook: parsed.latestPlaybook ?? null,
  };
}

async function loadSnapshotFromDisk(fingerprint: string): Promise<StoreSnapshot> {
  let db: OfferHuntDatabase;
  try {
    db =
      fingerprint === "missing" ? createEmptyDatabase() : parseStore(await readFile(DB_PATH, "utf-8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    fingerprint = "missing";
    db = createEmptyDatabase();
  }
  return createSnapshot(db, JSON.stringify(db), fingerprint);
}

// Callers hold the store read/write lock. Stat throttling only delays external
// file edits; writes made through updateStore publish immediately.
async function loadLatestSnapshot(): Promise<StoreSnapshot> {
  const cache = getStoreCache();
  const cached = cache.snapshot;
  if (cached && STORE_REVALIDATE_MS > 0 && Date.now() - cache.lastCheckedAt < STORE_REVALIDATE_MS) {
    return cached;
  }
  if (cache.pending) return cache.pending.promise;

  const pending = (async () => {
    const fingerprint = await storeFingerprint();
    const existing = getStoreCache().snapshot;
    if (existing?.fingerprint === fingerprint) {
      getStoreCache().lastCheckedAt = Date.now();
      return existing;
    }
    const snapshot = await loadSnapshotFromDisk(fingerprint);
    publishSnapshot(snapshot);
    return snapshot;
  })();
  cache.pending = { promise: pending };
  try {
    return await pending;
  } finally {
    if (getStoreCache().pending?.promise === pending) getStoreCache().pending = null;
  }
}

export async function getStoreSnapshot(): Promise<StoreSnapshot> {
  const release = await acquireStoreLock("read");
  try {
    return await loadLatestSnapshot();
  } finally {
    release();
  }
}

export function getStoreSnapshotForDb(db: OfferHuntDatabase): StoreSnapshot | undefined {
  return getStoreCache().snapshotsByDb.get(db);
}

export async function readStore(): Promise<OfferHuntDatabase> {
  return (await getStoreSnapshot()).db;
}

export async function writeStore(db: OfferHuntDatabase): Promise<void> {
  const release = await acquireStoreLock("write");
  try {
    const raw = JSON.stringify(db);
    const fingerprint = await persistRaw(raw);
    publishSnapshot(createSnapshot(parseStore(raw), raw, fingerprint));
  } finally {
    release();
  }
}

export async function updateStore(
  mutator: (db: OfferHuntDatabase) => OfferHuntDatabase | void,
): Promise<OfferHuntDatabase> {
  const release = await acquireStoreLock("write");
  try {
    const current = await loadLatestSnapshot();
    const draft = structuredClone(current.db) as OfferHuntDatabase;
    const next = mutator(draft) ?? draft;
    next.profile = sanitizeProfile(next.profile);
    const { completeness, missingSlots } = computeProfileCompleteness(next.profile);
    next.profile.completeness = completeness;
    next.profile.missingSlots = missingSlots;
    next.profile.updatedAt = Date.now();
    const raw = JSON.stringify(next);
    const fingerprint = await persistRaw(raw);
    const snapshot = createSnapshot(next, raw, fingerprint);
    publishSnapshot(snapshot);
    return snapshot.db;
  } finally {
    release();
  }
}
