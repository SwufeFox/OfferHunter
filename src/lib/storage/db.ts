import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AVATAR_PLACEHOLDER, stripInlinedAvatarHtml } from "@/lib/avatar-placeholder";
import {
  cfStoreDelete,
  cfStoreGet,
  cfStoreGetIfChanged,
  cfStorePut,
  getCloudRequestContext,
  usesCloudStorage,
} from "@/lib/storage/cf-store";
import type { EvidenceSnapshot } from "@/lib/resume-evidence";
import type { BatchApplyPlaybook, CritiqueRedFlag, DiscoveredOfferPackage } from "@/lib/types";

export type OfferStage = "saved" | "greeted" | "applied" | "interview" | "offer";
export type MaterialFormat =
  | "pdf"
  | "docx"
  | "md"
  | "txt"
  | "tex"
  | "html"
  | "rtf"
  | "csv"
  | "json"
  | "image"
  | "note";

export interface MaterialItem {
  id: string;
  name: string;
  format: MaterialFormat;
  sizeBytes: number;
  extractedText: string;
  dataUrl?: string;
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

export interface UserProfile {
  name: string;
  contact: string;
  education: string;
  avatarUrl?: string;
  targetRoles: string[];
  links: Array<{ label: string; url: string; reachable?: boolean }>;
  skills: string[];
  experiences: ProfileExperience[];
  facts: ProfileFact[];
  /** User editing, content, and visual style preferences fed back to all forked agents. */
  preferences?: string[];
  /** AI-curated clean Markdown dossier synthesized from materials, chat, and public work inspections. */
  agentNotesMarkdown?: string;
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
  relatedOffer?: { id: string; company: string; role: string };
}

export interface GeneratedResumeRecord {
  evidence?: EvidenceSnapshot;
  id: string;
  sourceOfferId?: string;
  syncedProfileAt?: number;
  targetRole: string;
  targetJd?: string;
  style: "offerhunter" | "minimal" | "academic";
  visualBrief?: string;
  customCss?: string;
  designNote?: string;
  highlight: string;
  html: string;
  markdown: string;
  latex: string;
  createdAt: number;
}

export interface StoredOfferRecord extends DiscoveredOfferPackage {
  evidence?: EvidenceSnapshot;
  /** False when discovered in Free/Pro mode before user manually triggers generation. */
  packageReady?: boolean;
  stage: OfferStage;
  notes: string;
  savedAt: number;
  updatedAt: number;
  syncedProfileAt?: number;
  huntQuery: string;
  searchSessionId?: string;
  isAlternate?: boolean;
  sortOrder?: number;
}

export interface OfferHuntDatabase {
  profile: UserProfile;
  materials: MaterialItem[];
  dialog: MentorMessage[];
  generatedResumes: GeneratedResumeRecord[];
  offers: StoredOfferRecord[];
  latestPlaybook: BatchApplyPlaybook | null;
}

export interface ClientMaterialItem extends Omit<MaterialItem, "extractedText"> {
  extractedText?: string;
  extractedTextLength: number;
}

export interface ClientGeneratedResumeRecord extends Omit<GeneratedResumeRecord, "latex"> {
  latex?: string;
}

export interface ClientOfferHuntDatabase
  extends Omit<OfferHuntDatabase, "materials" | "generatedResumes"> {
  materials: ClientMaterialItem[];
  generatedResumes: ClientGeneratedResumeRecord[];
}

export function projectClientMaterial(item: MaterialItem): ClientMaterialItem {
  const { extractedText, ...rest } = item;
  return {
    ...rest,
    extractedTextLength: typeof extractedText === "string" ? extractedText.length : 0,
  };
}

export function projectClientResume(resume: GeneratedResumeRecord): ClientGeneratedResumeRecord {
  const { latex, ...rest } = resume;
  void latex;
  return {
    ...rest,
    html: stripInlinedAvatarHtml(rest.html),
  };
}

export function projectLeanStore(db: OfferHuntDatabase): ClientOfferHuntDatabase {
  return {
    profile: db.profile,
    materials: db.materials.map(projectClientMaterial),
    dialog: db.dialog,
    generatedResumes: db.generatedResumes.map(projectClientResume),
    offers: db.offers.map((offer) => {
      const strippedHtml = stripInlinedAvatarHtml(offer.tailoredResume.html);
      if (strippedHtml === offer.tailoredResume.html) return offer;
      return {
        ...offer,
        tailoredResume: {
          ...offer.tailoredResume,
          html: strippedHtml,
        },
      };
    }),
    latestPlaybook: db.latestPlaybook,
  };
}

const DATA_DIR = path.join(process.cwd(), ".offerhunt-data", "workspaces");
const STORE_REVALIDATE_MS = process.env.NODE_ENV === "production" ? 10 : 0;
const WORKSPACE_ID_RE = /^[a-z0-9]{16,64}$/;
const MAX_CACHED_WORKSPACES = 64;

function assertWorkspaceId(workspaceId: string): string {
  if (!WORKSPACE_ID_RE.test(workspaceId)) {
    throw new Error("无效的工作区标识。");
  }
  return workspaceId;
}

function getLocalDbPath(workspaceId: string): string {
  return path.join(DATA_DIR, assertWorkspaceId(workspaceId), "store.json");
}

function getR2StoreKey(workspaceId: string): string {
  return `workspaces/${assertWorkspaceId(workspaceId)}/store.json`;
}

export function usesR2Storage(): boolean {
  return (
    usesCloudStorage() ||
    (typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers")
  );
}

export interface StoreSnapshot {
  fingerprint: string;
  db: OfferHuntDatabase;
  body: Buffer;
  etag: string;
  leanBody: Buffer;
  leanEtag: string;
}

interface WorkspaceCacheEntry {
  snapshot: StoreSnapshot | null;
  pending: { promise: Promise<StoreSnapshot> } | null;
  lastCheckedAt: number;
}

interface StoreCacheState {
  byWorkspace: Map<string, WorkspaceCacheEntry>;
  snapshotsByDb: WeakMap<OfferHuntDatabase, StoreSnapshot>;
  requestPending: WeakMap<object, Map<string, Promise<StoreSnapshot>>>;
}

function getStoreCache(): StoreCacheState {
  const holder = globalThis as typeof globalThis & { __offerhuntStoreCache?: StoreCacheState };
  const cache = (holder.__offerhuntStoreCache ??= {
    byWorkspace: new Map(),
    snapshotsByDb: new WeakMap(),
    requestPending: new WeakMap(),
  });
  cache.requestPending ??= new WeakMap();
  return cache;
}

function getRequestPendingMap(requestScope: object): Map<string, Promise<StoreSnapshot>> {
  const { requestPending } = getStoreCache();
  let pendingByWorkspace = requestPending.get(requestScope);
  if (!pendingByWorkspace) {
    pendingByWorkspace = new Map();
    requestPending.set(requestScope, pendingByWorkspace);
  }
  return pendingByWorkspace;
}

function getWorkspaceCache(workspaceId: string): WorkspaceCacheEntry {
  const cache = getStoreCache();
  let entry = cache.byWorkspace.get(workspaceId);
  if (!entry) {
    if (cache.byWorkspace.size >= MAX_CACHED_WORKSPACES) {
      const oldestKey = cache.byWorkspace.keys().next().value;
      if (oldestKey) cache.byWorkspace.delete(oldestKey);
    }
    entry = { snapshot: null, pending: null, lastCheckedAt: 0 };
    cache.byWorkspace.set(workspaceId, entry);
  }
  return entry;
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

  if (p.links.length > 0) score += 14;
  else missing.push("公开作品或主页链接");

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
    targetRoles: [],
    links: [],
    skills: [],
    experiences: [],
    facts: [],
    completeness: 0,
    missingSlots: ["上传简历/素材或直接聊天", "公开作品或主页链接", "至少 1 段 STAR 经历"],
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

function getStoreLock(workspaceId: string): StoreLockState {
  const holder = globalThis as typeof globalThis & {
    __offerhuntStoreLocks?: Map<string, StoreLockState>;
  };
  const locks = (holder.__offerhuntStoreLocks ??= new Map());
  let lock = locks.get(workspaceId);
  if (!lock) {
    if (locks.size > MAX_CACHED_WORKSPACES * 2) {
      for (const [key, item] of locks) {
        if (!item.writer && item.readers === 0 && item.waiters.length === 0) {
          locks.delete(key);
        }
      }
    }
    lock = { readers: 0, writer: false, waiters: [], tmpCounter: 0 };
    locks.set(workspaceId, lock);
  }
  return lock;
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

function acquireStoreLock(workspaceId: string, type: "read" | "write"): Promise<() => void> {
  const lock = getStoreLock(workspaceId);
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

async function storeFingerprint(workspaceId: string): Promise<string> {
  try {
    const info = await stat(getLocalDbPath(workspaceId), { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw err;
  }
}

function createSnapshot(db: OfferHuntDatabase, raw: string, fingerprint: string): StoreSnapshot {
  const frozen = freezeStore(db);
  const body = Buffer.from(raw, "utf-8");
  const leanBody = Buffer.from(JSON.stringify(projectLeanStore(frozen)), "utf-8");
  const snapshot: StoreSnapshot = {
    fingerprint,
    db: frozen,
    body,
    etag: `W/"${createHash("sha1").update(body).digest("base64url")}"`,
    leanBody,
    leanEtag: `W/"${createHash("sha1").update(leanBody).digest("base64url")}"`,
  };
  getStoreCache().snapshotsByDb.set(frozen, snapshot);
  return snapshot;
}

function publishSnapshot(workspaceId: string, snapshot: StoreSnapshot): void {
  const cache = getWorkspaceCache(workspaceId);
  cache.snapshot = snapshot;
  cache.lastCheckedAt = Date.now();
  cache.pending = null;
}

async function persistRaw(
  workspaceId: string,
  raw: string,
  expectedFingerprint?: string,
): Promise<string | null> {
  if (usesR2Storage()) {
    return cfStorePut(getR2StoreKey(workspaceId), raw, {
      ...(expectedFingerprint === "missing"
        ? { onlyIfMissing: true }
        : expectedFingerprint
          ? { expectedEtag: expectedFingerprint }
          : {}),
    });
  }
  const lock = getStoreLock(workspaceId);
  const dbPath = getLocalDbPath(workspaceId);
  await mkdir(path.dirname(dbPath), { recursive: true });
  const tmpPath = `${dbPath}.${process.pid}.${++lock.tmpCounter}.tmp`;
  try {
    await writeFile(tmpPath, raw, "utf-8");
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmpPath, dbPath);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (attempt >= 4 || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw err;
        await delay(15 * (attempt + 1));
      }
    }
    return await storeFingerprint(workspaceId);
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

export function sanitizeProfile(p: UserProfile): UserProfile {
  const cleanSkills = [...new Set(p.skills ?? [])]
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.length <= 16 && !/^[(（]|待验证|待补齐|不可/.test(s))
    .slice(0, 10);

  return {
    ...p,
    skills: cleanSkills,
  };
}

export function normalizeStore(db: OfferHuntDatabase): OfferHuntDatabase {
  const profile: UserProfile = sanitizeProfile(db.profile);
  const { completeness, missingSlots } = computeProfileCompleteness(profile);
  profile.completeness = completeness;
  profile.missingSlots = missingSlots;

  const avatarUrl = profile.avatarUrl;
  const materials = db.materials.map((item) => {
    if (avatarUrl && item.dataUrl && item.dataUrl === avatarUrl) {
      return { ...item, dataUrl: AVATAR_PLACEHOLDER };
    }
    return item;
  });

  const generatedResumes = db.generatedResumes.map((resume) => {
    const strippedHtml = stripInlinedAvatarHtml(resume.html);
    if (strippedHtml === resume.html) return resume;
    return { ...resume, html: strippedHtml };
  });

  const offers = db.offers.map((offer) => {
    if (!offer.tailoredResume?.html) return offer;
    const strippedHtml = stripInlinedAvatarHtml(offer.tailoredResume.html);
    if (strippedHtml === offer.tailoredResume.html) return offer;
    return {
      ...offer,
      tailoredResume: {
        ...offer.tailoredResume,
        html: strippedHtml,
      },
    };
  });

  return {
    ...db,
    profile,
    materials,
    generatedResumes,
    offers,
  };
}

function parseStore(raw: string): OfferHuntDatabase {
  const parsed = JSON.parse(raw) as Partial<OfferHuntDatabase>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("档案文件格式无效");
  }
  const empty = createEmptyDatabase();
  const profile: UserProfile = {
    ...empty.profile,
    ...(parsed.profile ?? {}),
  };

  return normalizeStore({
    profile,
    materials: Array.isArray(parsed.materials) ? parsed.materials : [],
    dialog: Array.isArray(parsed.dialog) ? parsed.dialog : [],
    generatedResumes: Array.isArray(parsed.generatedResumes) ? parsed.generatedResumes : [],
    offers: Array.isArray(parsed.offers) ? parsed.offers : [],
    latestPlaybook: parsed.latestPlaybook ?? null,
  });
}

async function loadSnapshotFromDisk(
  workspaceId: string,
  fingerprint: string,
): Promise<StoreSnapshot> {
  let db: OfferHuntDatabase;
  if (usesR2Storage()) {
    if (fingerprint === "missing") {
      db = createEmptyDatabase();
    } else {
      const object = await cfStoreGet(getR2StoreKey(workspaceId));
      if (object) {
        db = parseStore(object.text);
        fingerprint = object.etag;
      } else {
        db = createEmptyDatabase();
        fingerprint = "missing";
      }
    }
    return createSnapshot(db, JSON.stringify(db), fingerprint);
  }
  try {
    db =
      fingerprint === "missing"
        ? createEmptyDatabase()
        : parseStore(await readFile(getLocalDbPath(workspaceId), "utf-8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    fingerprint = "missing";
    db = createEmptyDatabase();
  }
  return createSnapshot(db, JSON.stringify(db), fingerprint);
}

// Callers hold the store read/write lock. Stat throttling only delays external
// file edits; writes made through updateStore publish immediately.
async function loadLatestSnapshot(workspaceId: string, force = false): Promise<StoreSnapshot> {
  const cache = getWorkspaceCache(workspaceId);
  const cached = cache.snapshot;
  if (
    !force &&
    cached &&
    STORE_REVALIDATE_MS > 0 &&
    Date.now() - cache.lastCheckedAt < STORE_REVALIDATE_MS
  ) {
    return cached;
  }

  const isCloud = usesR2Storage();
  const requestScope = isCloud ? getCloudRequestContext() : null;
  const requestPendingMap = requestScope ? getRequestPendingMap(requestScope) : null;

  if (!force) {
    if (isCloud) {
      const inFlight = requestPendingMap?.get(workspaceId);
      if (inFlight) return inFlight;
    } else if (cache.pending) {
      return cache.pending.promise;
    }
  }

  const pending = (async () => {
    const existing = getWorkspaceCache(workspaceId).snapshot;
    if (isCloud) {
      if (!existing || force) {
        const snapshot = await loadSnapshotFromDisk(workspaceId, "unknown");
        publishSnapshot(workspaceId, snapshot);
        return snapshot;
      }
      const result = await cfStoreGetIfChanged(getR2StoreKey(workspaceId), existing.fingerprint);
      if (result.status === "unchanged") {
        getWorkspaceCache(workspaceId).lastCheckedAt = Date.now();
        return existing;
      }
      if (result.status === "missing") {
        if (existing.fingerprint === "missing") {
          getWorkspaceCache(workspaceId).lastCheckedAt = Date.now();
          return existing;
        }
        const empty = createEmptyDatabase();
        const snapshot = createSnapshot(empty, JSON.stringify(empty), "missing");
        publishSnapshot(workspaceId, snapshot);
        return snapshot;
      }
      const db = parseStore(result.text);
      const snapshot = createSnapshot(db, JSON.stringify(db), result.etag);
      publishSnapshot(workspaceId, snapshot);
      return snapshot;
    }

    const fingerprint = await storeFingerprint(workspaceId);
    if (existing?.fingerprint === fingerprint) {
      getWorkspaceCache(workspaceId).lastCheckedAt = Date.now();
      return existing;
    }
    const snapshot = await loadSnapshotFromDisk(workspaceId, fingerprint);
    publishSnapshot(workspaceId, snapshot);
    return snapshot;
  })();

  if (isCloud) {
    if (requestPendingMap && !force) {
      requestPendingMap.set(workspaceId, pending);
    }
  } else {
    cache.pending = { promise: pending };
  }

  try {
    return await pending;
  } finally {
    if (isCloud) {
      if (requestPendingMap?.get(workspaceId) === pending) {
        requestPendingMap.delete(workspaceId);
      }
    } else if (getWorkspaceCache(workspaceId).pending?.promise === pending) {
      getWorkspaceCache(workspaceId).pending = null;
    }
  }
}

export async function getStoreSnapshot(workspaceId: string): Promise<StoreSnapshot> {
  const id = assertWorkspaceId(workspaceId);
  const release = await acquireStoreLock(id, "read");
  try {
    return await loadLatestSnapshot(id);
  } finally {
    release();
  }
}

export function getStoreSnapshotForDb(db: OfferHuntDatabase): StoreSnapshot | undefined {
  return getStoreCache().snapshotsByDb.get(db);
}

export async function readStore(workspaceId: string): Promise<OfferHuntDatabase> {
  return (await getStoreSnapshot(workspaceId)).db;
}

export async function writeStore(workspaceId: string, db: OfferHuntDatabase): Promise<void> {
  const id = assertWorkspaceId(workspaceId);
  const release = await acquireStoreLock(id, "write");
  try {
    const normalized = normalizeStore(db);
    const raw = JSON.stringify(normalized);
    const fingerprint = await persistRaw(id, raw);
    if (fingerprint === null) throw new Error("档案正在被其他请求更新，请重试。");
    publishSnapshot(id, createSnapshot(parseStore(raw), raw, fingerprint));
  } finally {
    release();
  }
}

export async function updateStore(
  workspaceId: string,
  mutator: (db: OfferHuntDatabase) => OfferHuntDatabase | void,
): Promise<OfferHuntDatabase> {
  const id = assertWorkspaceId(workspaceId);
  const release = await acquireStoreLock(id, "write");
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const cachedForWrite =
        attempt === 0 && usesR2Storage() ? getWorkspaceCache(id).snapshot : null;
      const current = cachedForWrite ?? (await loadLatestSnapshot(id, attempt > 0));
      const draft = structuredClone(current.db) as OfferHuntDatabase;
      const mutated = mutator(draft) ?? draft;
      const next = normalizeStore(mutated);
      next.profile.updatedAt = Date.now();
      const raw = JSON.stringify(next);
      const fingerprint = await persistRaw(id, raw, current.fingerprint);
      if (fingerprint === null) continue;
      const snapshot = createSnapshot(next, raw, fingerprint);
      publishSnapshot(id, snapshot);
      return snapshot.db;
    }
    throw new Error("档案正在被其他请求更新，请重试。");
  } finally {
    release();
  }
}

export async function deleteStore(workspaceId: string): Promise<OfferHuntDatabase> {
  const id = assertWorkspaceId(workspaceId);
  const release = await acquireStoreLock(id, "write");
  try {
    if (usesR2Storage()) {
      await cfStoreDelete(getR2StoreKey(id));
    } else {
      await unlink(getLocalDbPath(id)).catch((err) => {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      });
    }
    const empty = createEmptyDatabase();
    const snapshot = createSnapshot(empty, JSON.stringify(empty), "missing");
    publishSnapshot(id, snapshot);
    return snapshot.db;
  } finally {
    release();
  }
}
