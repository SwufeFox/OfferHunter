import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  AVATAR_PLACEHOLDER,
  resolveMaterialImageUrl,
  stripInlinedAvatarHtml,
} from "@/lib/avatar-placeholder";
import {
  cfStoreBatchCommit,
  cfStoreDeletePrefix,
  cfStoreGet,
  cfStoreGetIfChanged,
  cfStoreGetMany,
  createRevisionToken,
  getCloudRequestContext,
  getCloudStorageMode,
  usesCloudStorage,
} from "@/lib/storage/cf-store";
import {
  createCowDraft,
  finalizeCowDraft,
  wasDraftPropertyModified,
} from "@/lib/storage/cow-draft";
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

export interface StoreCounts {
  offers: number;
  generatedResumes: number;
}

export type StoreScope = "full" | "bootstrap" | "resumes" | "offers";

export interface ClientMaterialItem extends Omit<MaterialItem, "extractedText" | "dataUrl"> {
  extractedText?: string;
  extractedTextLength: number;
  hasImage: boolean;
  imageUrl?: string;
  isAvatar?: boolean;
  /** Legacy compatibility only; omitted by server projections in favor of `imageUrl`. */
  dataUrl?: string;
}

export interface ClientGeneratedResumeRecord extends Omit<GeneratedResumeRecord, "latex"> {
  latex?: string;
  /** False when heavy document fields (`html`, `markdown`, `customCss`) were deferred. */
  detailLoaded?: boolean;
}

export interface ClientOfferRecord extends StoredOfferRecord {
  /** False when heavy `tailoredResume.html` and `tailoredResume.markdown` were deferred. */
  detailLoaded?: boolean;
}

export interface ClientOfferHuntDatabase
  extends Omit<OfferHuntDatabase, "materials" | "generatedResumes" | "offers"> {
  materials: ClientMaterialItem[];
  generatedResumes: ClientGeneratedResumeRecord[];
  offers: ClientOfferRecord[];
  counts?: StoreCounts;
}

export interface BootstrapStoreSlice {
  scope: "bootstrap";
  profile: UserProfile;
  materials: ClientMaterialItem[];
  dialog: MentorMessage[];
  counts: StoreCounts;
}

export interface ResumesStoreSlice {
  scope: "resumes";
  generatedResumes: ClientGeneratedResumeRecord[];
  counts: StoreCounts;
}

export interface OffersStoreSlice {
  scope: "offers";
  offers: ClientOfferRecord[];
  latestPlaybook: BatchApplyPlaybook | null;
  counts: StoreCounts;
}

const BLOB_REF_PREFIX = "offerhunt-blob://";

export function isBlobRef(value?: string | null): value is `${typeof BLOB_REF_PREFIX}${string}` {
  return typeof value === "string" && value.startsWith(BLOB_REF_PREFIX);
}

function parseBlobHash(ref: string): string {
  return ref.slice(BLOB_REF_PREFIX.length);
}

function shortMediaVersion(value: string): string {
  return createHash("sha256").update(value, "utf-8").digest("hex").slice(0, 12);
}

export function buildAvatarMediaUrl(avatarUrl?: string | null): string | undefined {
  if (!avatarUrl) return undefined;
  if (avatarUrl.startsWith("/api/store?media=")) return avatarUrl;
  if (isBlobRef(avatarUrl)) {
    const hash = parseBlobHash(avatarUrl);
    if (!hash) return undefined;
    return `/api/store?media=avatar&v=${encodeURIComponent(hash.slice(0, 12))}`;
  }
  if (!avatarUrl.startsWith("data:image/")) return undefined;
  return `/api/store?media=avatar&v=${shortMediaVersion(avatarUrl)}`;
}

export function buildMaterialMediaUrl(id: string, version?: number | string): string {
  const base = `/api/store?media=material&id=${encodeURIComponent(id)}`;
  return version !== undefined && version !== "" ? `${base}&v=${encodeURIComponent(String(version))}` : base;
}

export function buildOfferThumbnailMediaUrl(id: string, version?: number | string): string {
  const base = `/api/store?media=offer-thumbnail&id=${encodeURIComponent(id)}`;
  return version !== undefined && version !== "" ? `${base}&v=${encodeURIComponent(String(version))}` : base;
}

export function projectClientProfile(profile: UserProfile): UserProfile {
  if (
    !profile.avatarUrl ||
    (!profile.avatarUrl.startsWith("data:image/") && !isBlobRef(profile.avatarUrl))
  ) {
    return profile;
  }
  return {
    ...profile,
    avatarUrl: buildAvatarMediaUrl(profile.avatarUrl),
  };
}

export function projectClientMaterial(item: MaterialItem): ClientMaterialItem {
  const { extractedText, dataUrl, ...rest } = item;
  const hasImage = Boolean(dataUrl);
  const isAvatar = dataUrl === AVATAR_PLACEHOLDER;
  return {
    ...rest,
    extractedTextLength: typeof extractedText === "string" ? extractedText.length : 0,
    hasImage,
    ...(hasImage ? { imageUrl: buildMaterialMediaUrl(item.id, item.addedAt) } : {}),
    ...(isAvatar ? { isAvatar: true } : {}),
  };
}

export function projectClientResume(
  resume: GeneratedResumeRecord,
  options: { includeBody?: boolean } = {},
): ClientGeneratedResumeRecord {
  const { includeBody = true } = options;
  const { latex, customCss, ...rest } = resume;
  void latex;
  if (!includeBody) {
    return {
      ...rest,
      html: "",
      markdown: "",
      detailLoaded: false,
    };
  }
  return {
    ...rest,
    ...(customCss !== undefined ? { customCss } : {}),
    html: stripInlinedAvatarHtml(rest.html),
    detailLoaded: true,
  };
}

export function projectClientOffer(
  offer: StoredOfferRecord,
  options: { includeBody?: boolean } = {},
): ClientOfferRecord {
  const { includeBody = true } = options;
  const website = offer.aestheticDna.website;
  const nextWebsite =
    website &&
    website.thumbnail &&
    (website.thumbnail.startsWith("data:image/") || isBlobRef(website.thumbnail))
      ? {
          ...website,
          thumbnail: buildOfferThumbnailMediaUrl(offer.id, website.capturedAt || offer.updatedAt),
        }
      : website;
  const aestheticDna =
    nextWebsite === website
      ? offer.aestheticDna
      : { ...offer.aestheticDna, website: nextWebsite };

  const hasTailoredBody = Boolean(offer.tailoredResume.html || offer.tailoredResume.markdown);
  if (!includeBody && hasTailoredBody) {
    return {
      ...offer,
      aestheticDna,
      tailoredResume: {
        ...offer.tailoredResume,
        html: "",
        markdown: "",
      },
      detailLoaded: false,
    };
  }

  const strippedHtml = stripInlinedAvatarHtml(offer.tailoredResume.html);
  const tailoredResume =
    strippedHtml === offer.tailoredResume.html
      ? offer.tailoredResume
      : { ...offer.tailoredResume, html: strippedHtml };

  return {
    ...offer,
    aestheticDna,
    tailoredResume,
    detailLoaded: true,
  };
}

export function projectStoreCounts(db: OfferHuntDatabase): StoreCounts {
  return {
    offers: db.offers.length,
    generatedResumes: db.generatedResumes.length,
  };
}

export function projectBootstrapStore(db: OfferHuntDatabase): BootstrapStoreSlice {
  return {
    scope: "bootstrap",
    profile: projectClientProfile(db.profile),
    materials: db.materials.map(projectClientMaterial),
    dialog: db.dialog,
    counts: projectStoreCounts(db),
  };
}

export function projectResumesStore(
  db: OfferHuntDatabase,
  selectedId?: string,
): ResumesStoreSlice {
  const activeId =
    selectedId && db.generatedResumes.some((r) => r.id === selectedId)
      ? selectedId
      : db.generatedResumes[0]?.id;
  return {
    scope: "resumes",
    generatedResumes: db.generatedResumes.map((r) =>
      projectClientResume(r, { includeBody: r.id === activeId }),
    ),
    counts: projectStoreCounts(db),
  };
}

export function projectOffersStore(
  db: OfferHuntDatabase,
  selectedId?: string,
): OffersStoreSlice {
  const activeId =
    selectedId && db.offers.some((o) => o.id === selectedId)
      ? selectedId
      : db.offers[0]?.id;
  return {
    scope: "offers",
    offers: db.offers.map((o) =>
      projectClientOffer(o, { includeBody: o.id === activeId }),
    ),
    latestPlaybook: db.latestPlaybook,
    counts: projectStoreCounts(db),
  };
}

export function projectLeanStore(db: OfferHuntDatabase): ClientOfferHuntDatabase {
  return {
    profile: projectClientProfile(db.profile),
    materials: db.materials.map(projectClientMaterial),
    dialog: db.dialog,
    generatedResumes: db.generatedResumes.map((r) => projectClientResume(r, { includeBody: true })),
    offers: db.offers.map((o) => projectClientOffer(o, { includeBody: true })),
    latestPlaybook: db.latestPlaybook,
    counts: projectStoreCounts(db),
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

const SAFE_ENTITY_ID_RE = /^[a-zA-Z0-9._-]+$/;

function encodeEntityId(id: string): string {
  if (SAFE_ENTITY_ID_RE.test(id) && id !== "." && id !== "..") {
    return id;
  }
  return encodeURIComponent(id);
}

function getWorkspacePrefix(workspaceId: string): string {
  return `workspaces/${assertWorkspaceId(workspaceId)}/`;
}

function getManifestKey(workspaceId: string): string {
  return `${getWorkspacePrefix(workspaceId)}manifest.json`;
}

function getLegacyStoreKey(workspaceId: string): string {
  return `${getWorkspacePrefix(workspaceId)}store.json`;
}

function getBranchKey(
  workspaceId: string,
  branch: "profile" | "dialog" | "latestPlaybook",
): string {
  return `${getWorkspacePrefix(workspaceId)}${branch}.json`;
}

function getOfferKey(workspaceId: string, offerId: string): string {
  return `${getWorkspacePrefix(workspaceId)}offers/${encodeEntityId(offerId)}.json`;
}

function getMaterialKey(workspaceId: string, materialId: string): string {
  return `${getWorkspacePrefix(workspaceId)}materials/${encodeEntityId(materialId)}.json`;
}

function getResumeKey(workspaceId: string, resumeId: string): string {
  return `${getWorkspacePrefix(workspaceId)}resumes/${encodeEntityId(resumeId)}.json`;
}

function getResumesIndexKey(workspaceId: string): string {
  return `${getWorkspacePrefix(workspaceId)}resumes-index.json`;
}

function getOffersIndexKey(workspaceId: string): string {
  return `${getWorkspacePrefix(workspaceId)}offers-index.json`;
}

function getBlobKey(workspaceId: string, hash: string): string {
  return `${getWorkspacePrefix(workspaceId)}blobs/${hash}`;
}

function getLocalWorkspaceDir(workspaceId: string): string {
  return path.join(DATA_DIR, assertWorkspaceId(workspaceId));
}

function getLocalPathForKey(workspaceId: string, key: string): string {
  const prefix = getWorkspacePrefix(workspaceId);
  const rel = key.startsWith(prefix) ? key.slice(prefix.length) : key;
  return path.join(getLocalWorkspaceDir(workspaceId), rel);
}

function getLocalManifestPath(workspaceId: string): string {
  return path.join(getLocalWorkspaceDir(workspaceId), "manifest.json");
}

function getLocalDbPath(workspaceId: string): string {
  return path.join(getLocalWorkspaceDir(workspaceId), "store.json");
}

export function usesR2Storage(): boolean {
  return (
    usesCloudStorage() ||
    (typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers")
  );
}

interface WorkspaceManifest {
  version: 2;
  updatedAt: number;
  profileUpdatedAt?: number;
  branches: {
    profile: string;
    dialog: string;
    latestPlaybook: string;
  };
  offerOrder: string[];
  offerRevs: Record<string, string>;
  materialOrder: string[];
  materialRevs: Record<string, string>;
  resumeOrder: string[];
  resumeRevs: Record<string, string>;
  resumesIndex?: string;
  offersIndex?: string;
}

interface PartitionedCacheState {
  manifest: WorkspaceManifest;
  branchJson: {
    profile: string;
    dialog: string;
    latestPlaybook: string;
  };
  offerJson: Map<string, string>;
  materialJson: Map<string, string>;
  resumeJson: Map<string, string>;
  resumesIndexJson?: string;
  offersIndexJson?: string;
  blobCache: Map<string, string>;
  blobHashByValue: Map<string, string>;
  knownBlobHashes: Set<string>;
}

export interface StoreSnapshot {
  fingerprint: string;
  db: OfferHuntDatabase;
  readonly raw: string;
  readonly body: Buffer;
  etag: string;
  readonly leanBody: Buffer;
  leanEtag: string;
  getScopeBody(scope: StoreScope, selectedId?: string): Buffer;
  getScopeEtag(scope: StoreScope, selectedId?: string): string;
}

interface InternalStoreSnapshot extends StoreSnapshot {
  storageFormat: "partitioned" | "legacy" | "missing";
  updatedAt: number;
  partitioned?: PartitionedCacheState;
}

const MAX_CACHED_BLOBS_PER_WORKSPACE = 64;

interface WorkspaceCacheEntry {
  snapshot: StoreSnapshot | null;
  pending: { promise: Promise<StoreSnapshot> } | null;
  lastCheckedAt: number;
  cacheGeneration: number;
  snapshotVersion: number;
  blobCache: Map<string, string>;
}

function setWorkspaceBlobCache(entry: WorkspaceCacheEntry, hash: string, value: string): void {
  if (entry.blobCache.has(hash)) {
    entry.blobCache.delete(hash);
  } else if (entry.blobCache.size >= MAX_CACHED_BLOBS_PER_WORKSPACE) {
    const oldestHash = entry.blobCache.keys().next().value;
    if (oldestHash) entry.blobCache.delete(oldestHash);
  }
  entry.blobCache.set(hash, value);
}

function setPartitionedBlobCache(
  target: { blobCache: Map<string, string>; blobHashByValue: Map<string, string> },
  hash: string,
  value: string,
): void {
  if (target.blobCache.has(hash)) {
    const prevValue = target.blobCache.get(hash);
    if (prevValue !== undefined && prevValue !== value) {
      target.blobHashByValue.delete(prevValue);
    }
    target.blobCache.delete(hash);
  } else {
    while (target.blobCache.size >= MAX_CACHED_BLOBS_PER_WORKSPACE) {
      const oldestHash = target.blobCache.keys().next().value;
      if (!oldestHash) break;
      const oldestValue = target.blobCache.get(oldestHash);
      target.blobCache.delete(oldestHash);
      if (oldestValue !== undefined) {
        target.blobHashByValue.delete(oldestValue);
      }
    }
  }
  target.blobCache.set(hash, value);
  target.blobHashByValue.set(value, hash);
}

type ResolvedStoreReadState =
  | { kind: "snapshot"; snapshot: StoreSnapshot }
  | { kind: "partitioned"; manifest: WorkspaceManifest; fingerprint: string };

interface StoreCacheState {
  byWorkspace: Map<string, WorkspaceCacheEntry>;
  snapshotsByDb: WeakMap<OfferHuntDatabase, StoreSnapshot>;
  requestPending: WeakMap<object, Map<string, Promise<StoreSnapshot>>>;
  requestManifestPending: WeakMap<object, Map<string, Promise<ResolvedStoreReadState>>>;
  r2WriteQueues: Map<string, Promise<void>>;
}

function getStoreCache(): StoreCacheState {
  const holder = globalThis as typeof globalThis & { __offerhuntStoreCache?: StoreCacheState };
  const cache = (holder.__offerhuntStoreCache ??= {
    byWorkspace: new Map(),
    snapshotsByDb: new WeakMap(),
    requestPending: new WeakMap(),
    requestManifestPending: new WeakMap(),
    r2WriteQueues: new Map(),
  });
  cache.requestPending ??= new WeakMap();
  cache.requestManifestPending ??= new WeakMap();
  cache.r2WriteQueues ??= new Map();
  return cache;
}

/**
 * Serializes same-isolate R2 writes per workspace without blocking concurrent cloud reads
 * or creating local filesystem lock entries, preventing non-atomic R2 entity puts from racing.
 */
async function withR2WriteSerialization<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
  const queues = getStoreCache().r2WriteQueues;
  const previous = queues.get(workspaceId) ?? Promise.resolve();
  let releaseNext!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseNext = resolve;
  });
  const tail = previous.then(() => current);
  queues.set(workspaceId, tail);
  await previous;
  try {
    return await fn();
  } finally {
    releaseNext();
    if (queues.get(workspaceId) === tail) {
      queues.delete(workspaceId);
    }
  }
}

function getRequestManifestPendingMap(
  requestScope: object,
): Map<string, Promise<ResolvedStoreReadState>> {
  const { requestManifestPending } = getStoreCache();
  let pendingByWorkspace = requestManifestPending.get(requestScope);
  if (!pendingByWorkspace) {
    pendingByWorkspace = new Map();
    requestManifestPending.set(requestScope, pendingByWorkspace);
  }
  return pendingByWorkspace;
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
    entry = {
      snapshot: null,
      pending: null,
      lastCheckedAt: 0,
      cacheGeneration: 0,
      snapshotVersion: 0,
      blobCache: new Map(),
    };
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
  if (process.env.NODE_ENV === "production") return value;
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeStore(child);
  }
  return value;
}

function formatWeakEtag(fingerprint: string): string {
  const trimmed = fingerprint.trim();
  if (trimmed.startsWith('W/"') && trimmed.endsWith('"')) return trimmed;
  const unquoted = trimmed.replace(/^"+|"+$/g, "").replace(/"/g, "");
  return `W/"${unquoted || "empty"}"`;
}

async function storeFingerprint(workspaceId: string): Promise<string> {
  try {
    const info = await stat(getLocalManifestPath(workspaceId), { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  try {
    const info = await stat(getLocalDbPath(workspaceId), { bigint: true });
    return `legacy:${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw err;
  }
}

function isDataImageUrl(value?: string | null): value is string {
  return typeof value === "string" && value.startsWith("data:image/");
}

function hashDataImageUrl(value: string, blobHashByValue?: Map<string, string>): string {
  const cached = blobHashByValue?.get(value);
  if (cached) return cached;
  return createHash("sha256").update(value, "utf-8").digest("hex");
}

export function areMediaValuesEqual(
  a?: string | null,
  b?: string | null,
  blobHashByValue?: Map<string, string>,
): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const aIsRef = isBlobRef(a);
  const bIsRef = isBlobRef(b);
  if (aIsRef === bIsRef) return false;
  const refHash = parseBlobHash(aIsRef ? a : b);
  const rawVal = aIsRef ? b : a;
  if (!refHash || !isDataImageUrl(rawVal)) return false;
  return hashDataImageUrl(rawVal, blobHashByValue) === refHash;
}

export async function resolveWorkspaceBlob(
  workspaceId: string,
  value?: string | null,
): Promise<string | undefined> {
  if (value == null) return undefined;
  if (!isBlobRef(value)) return value;
  const hash = parseBlobHash(value);
  if (!hash) return undefined;

  const id = assertWorkspaceId(workspaceId);
  const wsCache = getWorkspaceCache(id);
  const cachedDirect = wsCache.blobCache.get(hash);
  if (cachedDirect !== undefined) return cachedDirect;

  const snapshot = wsCache.snapshot as InternalStoreSnapshot | null;
  const part = snapshot?.storageFormat === "partitioned" ? snapshot.partitioned : undefined;
  const cached = part?.blobCache.get(hash);
  if (cached !== undefined) {
    setWorkspaceBlobCache(wsCache, hash, cached);
    return cached;
  }

  const bKey = getBlobKey(id, hash);
  const fetched = await fetchKeys(id, [bKey]);
  const entry = fetched.get(bKey);
  if (!entry) return undefined;

  const latestCache = getWorkspaceCache(id);
  setWorkspaceBlobCache(latestCache, hash, entry.text);
  const latestSnapshot = latestCache.snapshot as InternalStoreSnapshot | null;
  const latestPart =
    latestSnapshot?.storageFormat === "partitioned" ? latestSnapshot.partitioned : undefined;
  if (latestPart) {
    setPartitionedBlobCache(latestPart, hash, entry.text);
    latestPart.knownBlobHashes.add(hash);
  }
  if (part && part !== latestPart) {
    setPartitionedBlobCache(part, hash, entry.text);
    part.knownBlobHashes.add(hash);
  }
  return entry.text;
}

interface BlobWriteCollector {
  blobCache: Map<string, string>;
  blobHashByValue: Map<string, string>;
  knownBlobHashes: Set<string>;
  pendingByHash: Map<string, string>;
}

function externalizeDataUrl(
  value: string | undefined,
  collector: BlobWriteCollector,
): string | undefined {
  if (!isDataImageUrl(value)) return value;
  let hash = collector.blobHashByValue.get(value);
  if (!hash) {
    hash = createHash("sha256").update(value, "utf-8").digest("hex");
    setPartitionedBlobCache(collector, hash, value);
  }
  if (!collector.knownBlobHashes.has(hash) && !collector.pendingByHash.has(hash)) {
    collector.pendingByHash.set(hash, value);
  }
  return `${BLOB_REF_PREFIX}${hash}`;
}

function externalizeProfileForStorage(
  profile: UserProfile,
  collector: BlobWriteCollector,
): UserProfile {
  const extAvatar = externalizeDataUrl(profile.avatarUrl, collector);
  if (extAvatar === profile.avatarUrl) return profile;
  return { ...profile, avatarUrl: extAvatar };
}

function externalizeMaterialForStorage(
  material: MaterialItem,
  collector: BlobWriteCollector,
): MaterialItem {
  if (!material.dataUrl || material.dataUrl === AVATAR_PLACEHOLDER) return material;
  const extDataUrl = externalizeDataUrl(material.dataUrl, collector);
  if (extDataUrl === material.dataUrl) return material;
  return { ...material, dataUrl: extDataUrl };
}

function externalizeOfferForStorage(
  offer: StoredOfferRecord,
  collector: BlobWriteCollector,
): StoredOfferRecord {
  const thumb = offer.aestheticDna?.website?.thumbnail;
  if (!isDataImageUrl(thumb)) return offer;
  const extThumb = externalizeDataUrl(thumb, collector)!;
  return {
    ...offer,
    aestheticDna: {
      ...offer.aestheticDna,
      website: {
        ...offer.aestheticDna.website!,
        thumbnail: extThumb,
      },
    },
  };
}

function collectBlobHashesFromProfile(profile: UserProfile, out: Set<string>): void {
  if (isBlobRef(profile.avatarUrl)) out.add(parseBlobHash(profile.avatarUrl));
}

function collectBlobHashesFromMaterial(material: MaterialItem, out: Set<string>): void {
  if (isBlobRef(material.dataUrl)) out.add(parseBlobHash(material.dataUrl));
}

function collectBlobHashesFromOffer(offer: StoredOfferRecord, out: Set<string>): void {
  const thumb = offer.aestheticDna?.website?.thumbnail;
  if (isBlobRef(thumb)) out.add(parseBlobHash(thumb));
}

function hydrateProfileFromBlobs(
  profile: UserProfile,
  blobCache: Map<string, string>,
): UserProfile {
  if (!isBlobRef(profile.avatarUrl)) return profile;
  const resolved = blobCache.get(parseBlobHash(profile.avatarUrl));
  if (resolved === undefined) return profile;
  return { ...profile, avatarUrl: resolved };
}

function hydrateMaterialFromBlobs(
  material: MaterialItem,
  blobCache: Map<string, string>,
): MaterialItem {
  if (!isBlobRef(material.dataUrl)) return material;
  const resolved = blobCache.get(parseBlobHash(material.dataUrl));
  if (resolved === undefined) return material;
  return { ...material, dataUrl: resolved };
}

function hydrateOfferFromBlobs(
  offer: StoredOfferRecord,
  blobCache: Map<string, string>,
): StoredOfferRecord {
  const thumb = offer.aestheticDna?.website?.thumbnail;
  if (!isBlobRef(thumb)) return offer;
  const resolved = blobCache.get(parseBlobHash(thumb));
  if (resolved === undefined) return offer;
  return {
    ...offer,
    aestheticDna: {
      ...offer.aestheticDna,
      website: {
        ...offer.aestheticDna.website!,
        thumbnail: resolved,
      },
    },
  };
}

interface PartitionedDeltaResult {
  manifestJson: string;
  puts: Array<{ key: string; value: string }>;
  blobs: Array<{ key: string; value: string }>;
  deletes: string[];
  partitioned: PartitionedCacheState;
}

function buildPartitionedDelta(
  workspaceId: string,
  nextDb: OfferHuntDatabase,
  now: number,
  prevSnapshot?: InternalStoreSnapshot | null,
  forceFullWrite = false,
): PartitionedDeltaResult {
  const prevPart =
    !forceFullWrite && prevSnapshot?.storageFormat === "partitioned"
      ? prevSnapshot.partitioned
      : undefined;
  const prevDb = prevPart ? prevSnapshot!.db : undefined;

  const blobCache = new Map(prevPart?.blobCache);
  const blobHashByValue = new Map(prevPart?.blobHashByValue);
  const knownBlobHashes = new Set(forceFullWrite ? [] : prevPart?.knownBlobHashes);
  const collector: BlobWriteCollector = {
    blobCache,
    blobHashByValue,
    knownBlobHashes,
    pendingByHash: new Map(),
  };

  const puts: Array<{ key: string; value: string }> = [];
  const deletes: string[] = [];

  // 1. Singleton branches: profile, dialog, latestPlaybook
  let profileRev: string;
  let profileJson: string;
  if (prevPart && prevDb && nextDb.profile === prevDb.profile) {
    profileRev = prevPart.manifest.branches.profile;
    profileJson = prevPart.branchJson.profile;
  } else {
    profileRev = createRevisionToken();
    profileJson = JSON.stringify(externalizeProfileForStorage(nextDb.profile, collector));
    puts.push({ key: getBranchKey(workspaceId, "profile"), value: profileJson });
  }

  let dialogRev: string;
  let dialogJson: string;
  if (prevPart && prevDb && nextDb.dialog === prevDb.dialog) {
    dialogRev = prevPart.manifest.branches.dialog;
    dialogJson = prevPart.branchJson.dialog;
  } else {
    dialogRev = createRevisionToken();
    dialogJson = JSON.stringify(nextDb.dialog);
    puts.push({ key: getBranchKey(workspaceId, "dialog"), value: dialogJson });
  }

  let playbookRev: string;
  let playbookJson: string;
  if (prevPart && prevDb && nextDb.latestPlaybook === prevDb.latestPlaybook) {
    playbookRev = prevPart.manifest.branches.latestPlaybook;
    playbookJson = prevPart.branchJson.latestPlaybook;
  } else {
    playbookRev = createRevisionToken();
    playbookJson = JSON.stringify(nextDb.latestPlaybook);
    puts.push({ key: getBranchKey(workspaceId, "latestPlaybook"), value: playbookJson });
  }

  // 2. Keyed collections: offers, materials, generatedResumes
  let offerOrder: string[];
  let offerRevs: Record<string, string>;
  let offerJson: Map<string, string>;
  const orderedOffersForIndex: StoredOfferRecord[] = [];
  const needOffersIndex =
    !prevPart || !prevDb || nextDb.offers !== prevDb.offers || !prevPart.manifest.offersIndex;
  if (prevPart && prevDb && nextDb.offers === prevDb.offers) {
    offerOrder = prevPart.manifest.offerOrder;
    offerRevs = prevPart.manifest.offerRevs;
    offerJson = prevPart.offerJson;
    if (needOffersIndex) {
      const seen = new Set<string>();
      for (const offer of nextDb.offers) {
        if (seen.has(offer.id)) continue;
        seen.add(offer.id);
        orderedOffersForIndex.push(offer);
      }
    }
  } else {
    const prevOfferById = new Map<string, StoredOfferRecord>();
    if (prevDb) {
      for (const o of prevDb.offers) prevOfferById.set(o.id, o);
    }
    offerOrder = [];
    offerRevs = {};
    offerJson = new Map();
    const seen = new Set<string>();
    for (const offer of nextDb.offers) {
      if (seen.has(offer.id)) continue;
      seen.add(offer.id);
      offerOrder.push(offer.id);
      orderedOffersForIndex.push(offer);
      const prevOffer = prevOfferById.get(offer.id);
      const cachedRev = prevPart?.manifest.offerRevs[offer.id];
      const cachedJson = prevPart?.offerJson.get(offer.id);
      if (prevPart && prevOffer === offer && cachedRev && cachedJson !== undefined) {
        offerRevs[offer.id] = cachedRev;
        offerJson.set(offer.id, cachedJson);
      } else {
        const rev = createRevisionToken();
        const json = JSON.stringify(externalizeOfferForStorage(offer, collector));
        offerRevs[offer.id] = rev;
        offerJson.set(offer.id, json);
        puts.push({ key: getOfferKey(workspaceId, offer.id), value: json });
      }
    }
    if (prevPart) {
      for (const oldId of prevPart.manifest.offerOrder) {
        if (!seen.has(oldId)) {
          deletes.push(getOfferKey(workspaceId, oldId));
        }
      }
    }
  }

  let offersIndexRev: string;
  let offersIndexJson: string | undefined;
  if (!needOffersIndex) {
    offersIndexRev = prevPart!.manifest.offersIndex!;
    offersIndexJson = prevPart!.offersIndexJson;
  } else {
    const nextOffersIndexJson = JSON.stringify(
      orderedOffersForIndex.map((o) => projectClientOffer(o, { includeBody: false })),
    );
    if (prevPart?.manifest.offersIndex && prevPart.offersIndexJson === nextOffersIndexJson) {
      offersIndexRev = prevPart.manifest.offersIndex;
      offersIndexJson = prevPart.offersIndexJson;
    } else {
      offersIndexRev = createRevisionToken();
      offersIndexJson = nextOffersIndexJson;
      puts.push({ key: getOffersIndexKey(workspaceId), value: offersIndexJson });
    }
  }

  let materialOrder: string[];
  let materialRevs: Record<string, string>;
  let materialJson: Map<string, string>;
  if (prevPart && prevDb && nextDb.materials === prevDb.materials) {
    materialOrder = prevPart.manifest.materialOrder;
    materialRevs = prevPart.manifest.materialRevs;
    materialJson = prevPart.materialJson;
  } else {
    const prevMatById = new Map<string, MaterialItem>();
    if (prevDb) {
      for (const m of prevDb.materials) prevMatById.set(m.id, m);
    }
    materialOrder = [];
    materialRevs = {};
    materialJson = new Map();
    const seen = new Set<string>();
    for (const mat of nextDb.materials) {
      if (seen.has(mat.id)) continue;
      seen.add(mat.id);
      materialOrder.push(mat.id);
      const prevMat = prevMatById.get(mat.id);
      const cachedRev = prevPart?.manifest.materialRevs[mat.id];
      const cachedJson = prevPart?.materialJson.get(mat.id);
      if (prevPart && prevMat === mat && cachedRev && cachedJson !== undefined) {
        materialRevs[mat.id] = cachedRev;
        materialJson.set(mat.id, cachedJson);
      } else {
        const rev = createRevisionToken();
        const json = JSON.stringify(externalizeMaterialForStorage(mat, collector));
        materialRevs[mat.id] = rev;
        materialJson.set(mat.id, json);
        puts.push({ key: getMaterialKey(workspaceId, mat.id), value: json });
      }
    }
    if (prevPart) {
      for (const oldId of prevPart.manifest.materialOrder) {
        if (!seen.has(oldId)) {
          deletes.push(getMaterialKey(workspaceId, oldId));
        }
      }
    }
  }

  let resumeOrder: string[];
  let resumeRevs: Record<string, string>;
  let resumeJson: Map<string, string>;
  const orderedResumesForIndex: GeneratedResumeRecord[] = [];
  const needResumesIndex =
    !prevPart ||
    !prevDb ||
    nextDb.generatedResumes !== prevDb.generatedResumes ||
    !prevPart.manifest.resumesIndex;
  if (prevPart && prevDb && nextDb.generatedResumes === prevDb.generatedResumes) {
    resumeOrder = prevPart.manifest.resumeOrder;
    resumeRevs = prevPart.manifest.resumeRevs;
    resumeJson = prevPart.resumeJson;
    if (needResumesIndex) {
      const seen = new Set<string>();
      for (const resume of nextDb.generatedResumes) {
        if (seen.has(resume.id)) continue;
        seen.add(resume.id);
        orderedResumesForIndex.push(resume);
      }
    }
  } else {
    const prevResById = new Map<string, GeneratedResumeRecord>();
    if (prevDb) {
      for (const r of prevDb.generatedResumes) prevResById.set(r.id, r);
    }
    resumeOrder = [];
    resumeRevs = {};
    resumeJson = new Map();
    const seen = new Set<string>();
    for (const resume of nextDb.generatedResumes) {
      if (seen.has(resume.id)) continue;
      seen.add(resume.id);
      resumeOrder.push(resume.id);
      orderedResumesForIndex.push(resume);
      const prevRes = prevResById.get(resume.id);
      const cachedRev = prevPart?.manifest.resumeRevs[resume.id];
      const cachedJson = prevPart?.resumeJson.get(resume.id);
      if (prevPart && prevRes === resume && cachedRev && cachedJson !== undefined) {
        resumeRevs[resume.id] = cachedRev;
        resumeJson.set(resume.id, cachedJson);
      } else {
        const rev = createRevisionToken();
        const json = JSON.stringify(resume);
        resumeRevs[resume.id] = rev;
        resumeJson.set(resume.id, json);
        puts.push({ key: getResumeKey(workspaceId, resume.id), value: json });
      }
    }
    if (prevPart) {
      for (const oldId of prevPart.manifest.resumeOrder) {
        if (!seen.has(oldId)) {
          deletes.push(getResumeKey(workspaceId, oldId));
        }
      }
    }
  }

  let resumesIndexRev: string;
  let resumesIndexJson: string | undefined;
  if (!needResumesIndex) {
    resumesIndexRev = prevPart!.manifest.resumesIndex!;
    resumesIndexJson = prevPart!.resumesIndexJson;
  } else {
    const nextResumesIndexJson = JSON.stringify(
      orderedResumesForIndex.map((r) => projectClientResume(r, { includeBody: false })),
    );
    if (prevPart?.manifest.resumesIndex && prevPart.resumesIndexJson === nextResumesIndexJson) {
      resumesIndexRev = prevPart.manifest.resumesIndex;
      resumesIndexJson = prevPart.resumesIndexJson;
    } else {
      resumesIndexRev = createRevisionToken();
      resumesIndexJson = nextResumesIndexJson;
      puts.push({ key: getResumesIndexKey(workspaceId), value: resumesIndexJson });
    }
  }

  const blobs: Array<{ key: string; value: string }> = [];
  for (const [hash, value] of collector.pendingByHash) {
    blobs.push({ key: getBlobKey(workspaceId, hash), value });
    knownBlobHashes.add(hash);
  }

  const manifest: WorkspaceManifest = {
    version: 2,
    updatedAt: now,
    profileUpdatedAt: nextDb.profile.updatedAt,
    branches: {
      profile: profileRev,
      dialog: dialogRev,
      latestPlaybook: playbookRev,
    },
    offerOrder,
    offerRevs,
    materialOrder,
    materialRevs,
    resumeOrder,
    resumeRevs,
    resumesIndex: resumesIndexRev,
    offersIndex: offersIndexRev,
  };

  const manifestJson = JSON.stringify(manifest);

  return {
    manifestJson,
    puts,
    blobs,
    deletes,
    partitioned: {
      manifest,
      branchJson: {
        profile: profileJson,
        dialog: dialogJson,
        latestPlaybook: playbookJson,
      },
      offerJson,
      materialJson,
      resumeJson,
      resumesIndexJson,
      offersIndexJson,
      blobCache,
      blobHashByValue,
      knownBlobHashes,
    },
  };
}

function computeScopeEtag(
  scope: StoreScope,
  fingerprint: string,
  selectedId?: string,
): string {
  if (scope === "full") return formatWeakEtag(`lean:${fingerprint}`);
  const key = selectedId ? `${scope}:${selectedId}:${fingerprint}` : `${scope}:${fingerprint}`;
  return formatWeakEtag(key);
}

function createSnapshot(
  db: OfferHuntDatabase,
  fingerprint: string,
  meta: {
    storageFormat: "partitioned" | "legacy" | "missing";
    updatedAt: number;
    partitioned?: PartitionedCacheState;
    raw?: string;
  },
): InternalStoreSnapshot {
  const frozen = freezeStore(db);
  let cachedRaw: string | null = meta.raw ?? null;
  let cachedBody: Buffer | null = null;
  let cachedLeanBody: Buffer | null = null;
  const cachedScopeBodies = new Map<string, Buffer>();
  const leanEtag = formatWeakEtag(`lean:${fingerprint}`);
  const snapshot: InternalStoreSnapshot = {
    fingerprint,
    db: frozen,
    etag: formatWeakEtag(fingerprint),
    leanEtag,
    storageFormat: meta.storageFormat,
    updatedAt: meta.updatedAt,
    partitioned: meta.partitioned,
    get raw(): string {
      return (cachedRaw ??= JSON.stringify(frozen));
    },
    get body(): Buffer {
      return (cachedBody ??= Buffer.from(snapshot.raw, "utf-8"));
    },
    get leanBody(): Buffer {
      return (cachedLeanBody ??= Buffer.from(JSON.stringify(projectLeanStore(frozen)), "utf-8"));
    },
    getScopeEtag(scope: StoreScope, selectedId?: string): string {
      if (scope === "full") return leanEtag;
      return computeScopeEtag(scope, fingerprint, selectedId);
    },
    getScopeBody(scope: StoreScope, selectedId?: string): Buffer {
      if (scope === "full") {
        return (cachedLeanBody ??= Buffer.from(JSON.stringify(projectLeanStore(frozen)), "utf-8"));
      }
      const cacheKey = selectedId ? `${scope}:${selectedId}` : scope;
      const existing = cachedScopeBodies.get(cacheKey);
      if (existing) return existing;
      let payload: unknown;
      if (scope === "bootstrap") {
        payload = projectBootstrapStore(frozen);
      } else if (scope === "resumes") {
        payload = projectResumesStore(frozen, selectedId);
      } else {
        payload = projectOffersStore(frozen, selectedId);
      }
      const buf = Buffer.from(JSON.stringify(payload), "utf-8");
      if (!selectedId) {
        cachedScopeBodies.set(cacheKey, buf);
      }
      return buf;
    },
  };
  getStoreCache().snapshotsByDb.set(frozen, snapshot);
  return snapshot;
}

function publishSnapshot(
  workspaceId: string,
  snapshot: StoreSnapshot,
  options?: {
    expectedGeneration?: number;
    expectedSnapshotVersion?: number;
    expectedWriteGeneration?: number;
    incrementGeneration?: boolean;
    isWrite?: boolean;
  },
): void {
  const cache = getWorkspaceCache(workspaceId);
  if (
    options?.expectedWriteGeneration !== undefined &&
    cache.cacheGeneration !== options.expectedWriteGeneration
  ) {
    // Another write committed on this isolate while our write was in flight; avoid reverting
    // cache.snapshot to an older state and mark stale so the next read revalidates storage.
    cache.lastCheckedAt = 0;
    return;
  }
  if (
    options?.expectedGeneration !== undefined &&
    cache.cacheGeneration !== options.expectedGeneration
  ) {
    return;
  }
  if (
    options?.expectedSnapshotVersion !== undefined &&
    cache.snapshotVersion !== options.expectedSnapshotVersion
  ) {
    return;
  }
  const fingerprintChanged = cache.snapshot?.fingerprint !== snapshot.fingerprint;
  if (options?.isWrite || options?.incrementGeneration) {
    cache.cacheGeneration += 1;
    cache.snapshotVersion += 1;
  } else if (fingerprintChanged) {
    cache.snapshotVersion += 1;
  }
  cache.snapshot = snapshot;
  cache.lastCheckedAt = Date.now();
  cache.pending = null;
}

async function writeLocalAtomic(
  workspaceId: string,
  filePath: string,
  content: string,
): Promise<void> {
  const lock = getStoreLock(workspaceId);
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${++lock.tmpCounter}.tmp`;
  try {
    await writeFile(tmpPath, content, "utf-8");
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmpPath, filePath);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (attempt >= 4 || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw err;
        await delay(15 * (attempt + 1));
      }
    }
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

async function readLocalKeys(
  workspaceId: string,
  keys: readonly string[],
): Promise<Map<string, { text: string; etag: string }>> {
  const map = new Map<string, { text: string; etag: string }>();
  if (keys.length === 0) return map;
  await Promise.all(
    keys.map(async (key) => {
      try {
        const text = await readFile(getLocalPathForKey(workspaceId, key), "utf-8");
        map.set(key, { text, etag: "" });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }),
  );
  return map;
}

async function persistPartitioned(
  workspaceId: string,
  delta: PartitionedDeltaResult,
  options: {
    expectedEtag?: string;
    onlyIfMissing?: boolean;
    legacyGuard?: { key: string; expectedEtag: string };
    replacePrefix?: string;
    cleanupLegacyOnLocal?: boolean;
  },
): Promise<string | null> {
  const manifestKey = getManifestKey(workspaceId);
  if (usesR2Storage()) {
    return cfStoreBatchCommit({
      manifestKey,
      manifestValue: delta.manifestJson,
      expectedEtag: options.expectedEtag,
      onlyIfMissing: options.onlyIfMissing,
      legacyGuard: options.legacyGuard,
      replacePrefix: options.replacePrefix,
      puts: delta.puts,
      blobs: delta.blobs,
      deletes: delta.deletes,
    });
  }

  // Local filesystem mode: write blobs and entities BEFORE updating manifest.json
  if (options.replacePrefix) {
    await rm(getLocalWorkspaceDir(workspaceId), { recursive: true, force: true });
  }

  for (const blob of delta.blobs) {
    const blobPath = getLocalPathForKey(workspaceId, blob.key);
    try {
      await stat(blobPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      await writeLocalAtomic(workspaceId, blobPath, blob.value);
    }
  }

  for (const item of delta.puts) {
    await writeLocalAtomic(workspaceId, getLocalPathForKey(workspaceId, item.key), item.value);
  }

  await writeLocalAtomic(workspaceId, getLocalManifestPath(workspaceId), delta.manifestJson);

  for (const delKey of delta.deletes) {
    await unlink(getLocalPathForKey(workspaceId, delKey)).catch((err) => {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    });
  }

  if (options.cleanupLegacyOnLocal || options.legacyGuard) {
    await unlink(getLocalDbPath(workspaceId)).catch((err) => {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    });
  }

  return await storeFingerprint(workspaceId);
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

function normalizeMaterials(
  materials: MaterialItem[],
  avatarUrl?: string,
  blobHashByValue?: Map<string, string>,
): MaterialItem[] {
  if (!avatarUrl || materials.length === 0) return materials;
  const avatarIsRef = isBlobRef(avatarUrl);
  const avatarIsData = !avatarIsRef && isDataImageUrl(avatarUrl);
  let avatarHash: string | undefined = avatarIsRef ? parseBlobHash(avatarUrl) : undefined;
  const getAvatarHash = (): string | undefined => {
    if (avatarHash !== undefined) return avatarHash;
    if (!avatarIsData) return undefined;
    avatarHash = hashDataImageUrl(avatarUrl, blobHashByValue);
    return avatarHash;
  };

  let changed = false;
  const next = materials.map((item) => {
    if (!item.dataUrl || item.dataUrl === AVATAR_PLACEHOLDER) return item;
    let matches = item.dataUrl === avatarUrl;
    if (!matches) {
      if (avatarIsRef && avatarHash && isDataImageUrl(item.dataUrl)) {
        matches = hashDataImageUrl(item.dataUrl, blobHashByValue) === avatarHash;
      } else if (avatarIsData && isBlobRef(item.dataUrl)) {
        const itemHash = parseBlobHash(item.dataUrl);
        matches = Boolean(itemHash) && itemHash === getAvatarHash();
      }
    }
    if (matches) {
      changed = true;
      return { ...item, dataUrl: AVATAR_PLACEHOLDER };
    }
    return item;
  });
  return changed ? next : materials;
}

function normalizeGeneratedResumes(
  generatedResumes: GeneratedResumeRecord[],
): GeneratedResumeRecord[] {
  if (generatedResumes.length === 0) return generatedResumes;
  let changed = false;
  const next = generatedResumes.map((resume) => {
    const strippedHtml = stripInlinedAvatarHtml(resume.html);
    if (strippedHtml === resume.html) return resume;
    changed = true;
    return { ...resume, html: strippedHtml };
  });
  return changed ? next : generatedResumes;
}

function normalizeOffers(offers: StoredOfferRecord[]): StoredOfferRecord[] {
  if (offers.length === 0) return offers;
  let changed = false;
  const next = offers.map((offer) => {
    if (!offer.tailoredResume?.html) return offer;
    const strippedHtml = stripInlinedAvatarHtml(offer.tailoredResume.html);
    if (strippedHtml === offer.tailoredResume.html) return offer;
    changed = true;
    return {
      ...offer,
      tailoredResume: {
        ...offer.tailoredResume,
        html: strippedHtml,
      },
    };
  });
  return changed ? next : offers;
}

export function normalizeStore(input: Partial<OfferHuntDatabase>): OfferHuntDatabase {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("档案文件格式无效");
  }
  const empty = createEmptyDatabase();
  const profile: UserProfile = sanitizeProfile({
    ...empty.profile,
    ...(input.profile ?? {}),
  });
  const { completeness, missingSlots } = computeProfileCompleteness(profile);
  profile.completeness = completeness;
  profile.missingSlots = missingSlots;

  const rawMaterials = Array.isArray(input.materials) ? input.materials : [];
  const rawGeneratedResumes = Array.isArray(input.generatedResumes) ? input.generatedResumes : [];
  const rawOffers = Array.isArray(input.offers) ? input.offers : [];

  return {
    profile,
    materials: normalizeMaterials(rawMaterials, profile.avatarUrl),
    dialog: Array.isArray(input.dialog) ? input.dialog : [],
    generatedResumes: normalizeGeneratedResumes(rawGeneratedResumes),
    offers: normalizeOffers(rawOffers),
    latestPlaybook: input.latestPlaybook ?? null,
  };
}

function parseStore(raw: string): OfferHuntDatabase {
  return normalizeStore(JSON.parse(raw) as Partial<OfferHuntDatabase>);
}

function parseManifest(raw: string): WorkspaceManifest {
  const parsed = JSON.parse(raw) as Partial<WorkspaceManifest>;
  if (!parsed || typeof parsed !== "object" || parsed.version !== 2 || !parsed.branches) {
    throw new Error("工作区清单格式无效");
  }
  return {
    version: 2,
    updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
    ...(typeof parsed.profileUpdatedAt === "number"
      ? { profileUpdatedAt: parsed.profileUpdatedAt }
      : {}),
    branches: {
      profile: String(parsed.branches.profile ?? ""),
      dialog: String(parsed.branches.dialog ?? ""),
      latestPlaybook: String(parsed.branches.latestPlaybook ?? ""),
    },
    offerOrder: Array.isArray(parsed.offerOrder) ? parsed.offerOrder : [],
    offerRevs: parsed.offerRevs && typeof parsed.offerRevs === "object" ? parsed.offerRevs : {},
    materialOrder: Array.isArray(parsed.materialOrder) ? parsed.materialOrder : [],
    materialRevs:
      parsed.materialRevs && typeof parsed.materialRevs === "object" ? parsed.materialRevs : {},
    resumeOrder: Array.isArray(parsed.resumeOrder) ? parsed.resumeOrder : [],
    resumeRevs:
      parsed.resumeRevs && typeof parsed.resumeRevs === "object" ? parsed.resumeRevs : {},
    ...(typeof parsed.resumesIndex === "string" && parsed.resumesIndex.length > 0
      ? { resumesIndex: parsed.resumesIndex }
      : {}),
    ...(typeof parsed.offersIndex === "string" && parsed.offersIndex.length > 0
      ? { offersIndex: parsed.offersIndex }
      : {}),
  };
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isIndexSyncedWithOrder<T extends { id: string }>(
  parsed: unknown,
  order: readonly string[],
): parsed is T[] {
  if (!Array.isArray(parsed) || parsed.length !== order.length) return false;
  for (let i = 0; i < order.length; i++) {
    const item = parsed[i];
    if (!item || typeof item !== "object" || (item as { id?: unknown }).id !== order[i]) {
      return false;
    }
  }
  return true;
}

async function fetchKeys(
  workspaceId: string,
  keys: readonly string[],
): Promise<Map<string, { text: string; etag: string }>> {
  if (keys.length === 0) return new Map();
  if (usesR2Storage()) {
    return cfStoreGetMany(keys);
  }
  return readLocalKeys(workspaceId, keys);
}

async function loadPartitionedWorkspace(
  workspaceId: string,
  manifestText: string,
  manifestFingerprint: string,
  existing?: InternalStoreSnapshot | null,
): Promise<InternalStoreSnapshot> {
  const nextManifest = parseManifest(manifestText);
  const prevPart =
    existing?.storageFormat === "partitioned" ? existing.partitioned : undefined;
  const prevDb = prevPart ? existing!.db : undefined;
  const prevManifest = prevPart?.manifest;

  const profileKey = getBranchKey(workspaceId, "profile");
  const dialogKey = getBranchKey(workspaceId, "dialog");
  const playbookKey = getBranchKey(workspaceId, "latestPlaybook");

  const needProfile =
    !prevPart ||
    !prevDb ||
    prevManifest!.branches.profile !== nextManifest.branches.profile;
  const needDialog =
    !prevPart ||
    !prevDb ||
    prevManifest!.branches.dialog !== nextManifest.branches.dialog;
  const needPlaybook =
    !prevPart ||
    !prevDb ||
    prevManifest!.branches.latestPlaybook !== nextManifest.branches.latestPlaybook;

  const keysToFetch: string[] = [];
  if (needProfile) keysToFetch.push(profileKey);
  if (needDialog) keysToFetch.push(dialogKey);
  if (needPlaybook) keysToFetch.push(playbookKey);

  const prevOfferById = new Map<string, StoredOfferRecord>();
  if (prevDb) {
    for (const o of prevDb.offers) prevOfferById.set(o.id, o);
  }
  const changedOfferIds = new Set<string>();
  for (const id of nextManifest.offerOrder) {
    if (
      !prevPart ||
      !prevOfferById.has(id) ||
      prevManifest!.offerRevs[id] !== nextManifest.offerRevs[id] ||
      !prevPart.offerJson.has(id)
    ) {
      changedOfferIds.add(id);
      keysToFetch.push(getOfferKey(workspaceId, id));
    }
  }

  const prevMatById = new Map<string, MaterialItem>();
  if (prevDb) {
    for (const m of prevDb.materials) prevMatById.set(m.id, m);
  }
  const changedMatIds = new Set<string>();
  for (const id of nextManifest.materialOrder) {
    if (
      !prevPart ||
      !prevMatById.has(id) ||
      prevManifest!.materialRevs[id] !== nextManifest.materialRevs[id] ||
      !prevPart.materialJson.has(id)
    ) {
      changedMatIds.add(id);
      keysToFetch.push(getMaterialKey(workspaceId, id));
    }
  }

  const prevResById = new Map<string, GeneratedResumeRecord>();
  if (prevDb) {
    for (const r of prevDb.generatedResumes) prevResById.set(r.id, r);
  }
  const changedResIds = new Set<string>();
  for (const id of nextManifest.resumeOrder) {
    if (
      !prevPart ||
      !prevResById.has(id) ||
      prevManifest!.resumeRevs[id] !== nextManifest.resumeRevs[id] ||
      !prevPart.resumeJson.has(id)
    ) {
      changedResIds.add(id);
      keysToFetch.push(getResumeKey(workspaceId, id));
    }
  }

  const fetched = await fetchKeys(workspaceId, keysToFetch);
  const empty = createEmptyDatabase();

  const blobCache = new Map(prevPart?.blobCache);
  const blobHashByValue = new Map(prevPart?.blobHashByValue);
  const knownBlobHashes = new Set(prevPart?.knownBlobHashes);
  const neededBlobHashes = new Set<string>();

  // Parse newly fetched branches
  let profileRaw: UserProfile;
  let nextProfileJson: string;
  if (needProfile) {
    const item = fetched.get(profileKey);
    if (item) {
      nextProfileJson = item.text;
      profileRaw = JSON.parse(item.text) as UserProfile;
      collectBlobHashesFromProfile(profileRaw, neededBlobHashes);
    } else {
      profileRaw = empty.profile;
      nextProfileJson = JSON.stringify(profileRaw);
    }
  } else {
    profileRaw = prevDb!.profile;
    nextProfileJson = prevPart!.branchJson.profile;
  }

  let nextDialog: MentorMessage[];
  let nextDialogJson: string;
  if (needDialog) {
    const item = fetched.get(dialogKey);
    if (item) {
      nextDialogJson = item.text;
      const parsed = JSON.parse(item.text);
      nextDialog = Array.isArray(parsed) ? (parsed as MentorMessage[]) : [];
    } else {
      nextDialog = [];
      nextDialogJson = "[]";
    }
  } else {
    nextDialog = prevDb!.dialog;
    nextDialogJson = prevPart!.branchJson.dialog;
  }

  let nextPlaybook: BatchApplyPlaybook | null;
  let nextPlaybookJson: string;
  if (needPlaybook) {
    const item = fetched.get(playbookKey);
    if (item) {
      nextPlaybookJson = item.text;
      nextPlaybook = JSON.parse(item.text) as BatchApplyPlaybook | null;
    } else {
      nextPlaybook = null;
      nextPlaybookJson = "null";
    }
  } else {
    nextPlaybook = prevDb!.latestPlaybook;
    nextPlaybookJson = prevPart!.branchJson.latestPlaybook;
  }

  // Parse newly fetched collection entities
  const parsedNewOffers = new Map<string, StoredOfferRecord>();
  const nextOfferJson = new Map<string, string>();
  const offersUnchanged =
    Boolean(prevPart && prevDb) &&
    changedOfferIds.size === 0 &&
    arraysEqual(prevManifest!.offerOrder, nextManifest.offerOrder);

  if (offersUnchanged) {
    for (const id of nextManifest.offerOrder) {
      const json = prevPart!.offerJson.get(id);
      if (json !== undefined) nextOfferJson.set(id, json);
    }
  } else {
    for (const id of nextManifest.offerOrder) {
      if (changedOfferIds.has(id)) {
        const item = fetched.get(getOfferKey(workspaceId, id));
        if (!item) continue;
        nextOfferJson.set(id, item.text);
        const offer = JSON.parse(item.text) as StoredOfferRecord;
        collectBlobHashesFromOffer(offer, neededBlobHashes);
        parsedNewOffers.set(id, offer);
      } else {
        const json = prevPart!.offerJson.get(id);
        if (json !== undefined) nextOfferJson.set(id, json);
      }
    }
  }

  const parsedNewMats = new Map<string, MaterialItem>();
  const nextMaterialJson = new Map<string, string>();
  const materialsUnchanged =
    Boolean(prevPart && prevDb) &&
    changedMatIds.size === 0 &&
    arraysEqual(prevManifest!.materialOrder, nextManifest.materialOrder);

  if (materialsUnchanged) {
    for (const id of nextManifest.materialOrder) {
      const json = prevPart!.materialJson.get(id);
      if (json !== undefined) nextMaterialJson.set(id, json);
    }
  } else {
    for (const id of nextManifest.materialOrder) {
      if (changedMatIds.has(id)) {
        const item = fetched.get(getMaterialKey(workspaceId, id));
        if (!item) continue;
        nextMaterialJson.set(id, item.text);
        const mat = JSON.parse(item.text) as MaterialItem;
        collectBlobHashesFromMaterial(mat, neededBlobHashes);
        parsedNewMats.set(id, mat);
      } else {
        const json = prevPart!.materialJson.get(id);
        if (json !== undefined) nextMaterialJson.set(id, json);
      }
    }
  }

  const parsedNewResumes = new Map<string, GeneratedResumeRecord>();
  const nextResumeJson = new Map<string, string>();
  const resumesUnchanged =
    Boolean(prevPart && prevDb) &&
    changedResIds.size === 0 &&
    arraysEqual(prevManifest!.resumeOrder, nextManifest.resumeOrder);

  if (resumesUnchanged) {
    for (const id of nextManifest.resumeOrder) {
      const json = prevPart!.resumeJson.get(id);
      if (json !== undefined) nextResumeJson.set(id, json);
    }
  } else {
    for (const id of nextManifest.resumeOrder) {
      if (changedResIds.has(id)) {
        const item = fetched.get(getResumeKey(workspaceId, id));
        if (!item) continue;
        nextResumeJson.set(id, item.text);
        parsedNewResumes.set(id, JSON.parse(item.text) as GeneratedResumeRecord);
      } else {
        const json = prevPart!.resumeJson.get(id);
        if (json !== undefined) nextResumeJson.set(id, json);
      }
    }
  }

  // Record known blob hashes so buildPartitionedDelta() never re-uploads existing blobs,
  // while keeping offerhunt-blob:// references unhydrated for lazy on-demand resolution.
  for (const hash of neededBlobHashes) {
    knownBlobHashes.add(hash);
  }

  // Keep newly fetched entities unhydrated (offerhunt-blob://<sha256> refs stay intact)
  const nextProfile = needProfile ? profileRaw : prevDb!.profile;

  let nextOffers: StoredOfferRecord[];
  if (offersUnchanged) {
    nextOffers = prevDb!.offers;
  } else {
    nextOffers = [];
    for (const id of nextManifest.offerOrder) {
      const newlyFetched = parsedNewOffers.get(id);
      if (newlyFetched) {
        nextOffers.push(newlyFetched);
      } else {
        const existingOffer = prevOfferById.get(id);
        if (existingOffer) nextOffers.push(existingOffer);
      }
    }
  }

  let nextMaterials: MaterialItem[];
  if (materialsUnchanged) {
    nextMaterials = prevDb!.materials;
  } else {
    nextMaterials = [];
    for (const id of nextManifest.materialOrder) {
      const newlyFetched = parsedNewMats.get(id);
      if (newlyFetched) {
        nextMaterials.push(newlyFetched);
      } else {
        const existingMat = prevMatById.get(id);
        if (existingMat) nextMaterials.push(existingMat);
      }
    }
  }

  let nextResumes: GeneratedResumeRecord[];
  if (resumesUnchanged) {
    nextResumes = prevDb!.generatedResumes;
  } else {
    nextResumes = [];
    for (const id of nextManifest.resumeOrder) {
      const newlyFetched = parsedNewResumes.get(id);
      if (newlyFetched) {
        nextResumes.push(newlyFetched);
      } else {
        const existingRes = prevResById.get(id);
        if (existingRes) nextResumes.push(existingRes);
      }
    }
  }

  const db: OfferHuntDatabase = {
    profile: nextProfile,
    materials: nextMaterials,
    dialog: nextDialog,
    generatedResumes: nextResumes,
    offers: nextOffers,
    latestPlaybook: nextPlaybook,
  };

  return createSnapshot(db, manifestFingerprint, {
    storageFormat: "partitioned",
    updatedAt: nextManifest.updatedAt,
    partitioned: {
      manifest: nextManifest,
      branchJson: {
        profile: nextProfileJson,
        dialog: nextDialogJson,
        latestPlaybook: nextPlaybookJson,
      },
      offerJson: nextOfferJson,
      materialJson: nextMaterialJson,
      resumeJson: nextResumeJson,
      resumesIndexJson:
        prevPart &&
        prevManifest &&
        nextManifest.resumesIndex &&
        prevManifest.resumesIndex === nextManifest.resumesIndex
          ? prevPart.resumesIndexJson
          : undefined,
      offersIndexJson:
        prevPart &&
        prevManifest &&
        nextManifest.offersIndex &&
        prevManifest.offersIndex === nextManifest.offersIndex
          ? prevPart.offersIndexJson
          : undefined,
      blobCache,
      blobHashByValue,
      knownBlobHashes,
    },
  });
}

async function loadSnapshotFromDisk(
  workspaceId: string,
  fingerprint: string,
  existing?: InternalStoreSnapshot | null,
): Promise<InternalStoreSnapshot> {
  if (usesR2Storage()) {
    if (fingerprint === "missing") {
      const empty = createEmptyDatabase();
      return createSnapshot(empty, "missing", {
        storageFormat: "missing",
        updatedAt: empty.profile.updatedAt,
      });
    }
    const manifestObj = await cfStoreGet(getManifestKey(workspaceId));
    if (manifestObj) {
      return await loadPartitionedWorkspace(
        workspaceId,
        manifestObj.text,
        manifestObj.etag,
        existing,
      );
    }
    const legacyObj = await cfStoreGet(getLegacyStoreKey(workspaceId));
    if (legacyObj) {
      const db = parseStore(legacyObj.text);
      return createSnapshot(db, legacyObj.etag, {
        storageFormat: "legacy",
        updatedAt: db.profile.updatedAt,
      });
    }
    const empty = createEmptyDatabase();
    return createSnapshot(empty, "missing", {
      storageFormat: "missing",
      updatedAt: empty.profile.updatedAt,
    });
  }

  if (fingerprint === "missing") {
    const empty = createEmptyDatabase();
    return createSnapshot(empty, "missing", {
      storageFormat: "missing",
      updatedAt: empty.profile.updatedAt,
    });
  }

  if (fingerprint.startsWith("legacy:")) {
    try {
      const db = parseStore(await readFile(getLocalDbPath(workspaceId), "utf-8"));
      return createSnapshot(db, fingerprint, {
        storageFormat: "legacy",
        updatedAt: db.profile.updatedAt,
      });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      const empty = createEmptyDatabase();
      return createSnapshot(empty, "missing", {
        storageFormat: "missing",
        updatedAt: empty.profile.updatedAt,
      });
    }
  }

  try {
    const manifestText = await readFile(getLocalManifestPath(workspaceId), "utf-8");
    return await loadPartitionedWorkspace(workspaceId, manifestText, fingerprint, existing);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    const empty = createEmptyDatabase();
    return createSnapshot(empty, "missing", {
      storageFormat: "missing",
      updatedAt: empty.profile.updatedAt,
    });
  }
}

// Local filesystem callers hold the store read/write lock; cloud callers bypass
// the in-process lock and guard cache publishing with cacheGeneration.
// Stat throttling only delays external file edits; writes made through
// updateStore publish immediately.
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

  const startCache = getWorkspaceCache(workspaceId);
  const readGeneration = startCache.cacheGeneration;
  const readSnapshotVersion = startCache.snapshotVersion;
  const readPublishOpts = {
    expectedGeneration: readGeneration,
    expectedSnapshotVersion: readSnapshotVersion,
  };
  const pending = (async () => {
    const existing = getWorkspaceCache(workspaceId).snapshot as InternalStoreSnapshot | null;
    const touchLastChecked = () => {
      const latestCache = getWorkspaceCache(workspaceId);
      if (
        latestCache.cacheGeneration === readGeneration &&
        latestCache.snapshotVersion === readSnapshotVersion &&
        latestCache.snapshot === existing
      ) {
        latestCache.lastCheckedAt = Date.now();
      }
    };
    if (isCloud) {
      if (!existing || force) {
        const snapshot = await loadSnapshotFromDisk(workspaceId, "unknown", existing);
        publishSnapshot(workspaceId, snapshot, readPublishOpts);
        return snapshot;
      }

      const manifestKey = getManifestKey(workspaceId);
      const legacyKey = getLegacyStoreKey(workspaceId);

      if (existing.storageFormat === "partitioned") {
        const result = await cfStoreGetIfChanged(manifestKey, existing.fingerprint);
        if (result.status === "unchanged") {
          touchLastChecked();
          return existing;
        }
        if (result.status === "changed") {
          const snapshot = await loadPartitionedWorkspace(
            workspaceId,
            result.text,
            result.etag,
            existing,
          );
          publishSnapshot(workspaceId, snapshot, readPublishOpts);
          return snapshot;
        }
        // Manifest missing: fall back to legacy store.json if present, else empty missing
        const legacyObj = await cfStoreGet(legacyKey);
        if (legacyObj) {
          const db = parseStore(legacyObj.text);
          const snapshot = createSnapshot(db, legacyObj.etag, {
            storageFormat: "legacy",
            updatedAt: db.profile.updatedAt,
          });
          publishSnapshot(workspaceId, snapshot, readPublishOpts);
          return snapshot;
        }
        const empty = createEmptyDatabase();
        const snapshot = createSnapshot(empty, "missing", {
          storageFormat: "missing",
          updatedAt: empty.profile.updatedAt,
        });
        publishSnapshot(workspaceId, snapshot, readPublishOpts);
        return snapshot;
      }

      // Existing is "legacy" or "missing": check manifest first in case another isolate migrated/created it
      const manifestObj = await cfStoreGet(manifestKey);
      if (manifestObj) {
        const snapshot = await loadPartitionedWorkspace(
          workspaceId,
          manifestObj.text,
          manifestObj.etag,
          existing,
        );
        publishSnapshot(workspaceId, snapshot, readPublishOpts);
        return snapshot;
      }

      const legacyResult = await cfStoreGetIfChanged(legacyKey, existing.fingerprint);
      if (legacyResult.status === "unchanged") {
        touchLastChecked();
        return existing;
      }
      if (legacyResult.status === "missing") {
        if (existing.fingerprint === "missing") {
          touchLastChecked();
          return existing;
        }
        const empty = createEmptyDatabase();
        const snapshot = createSnapshot(empty, "missing", {
          storageFormat: "missing",
          updatedAt: empty.profile.updatedAt,
        });
        publishSnapshot(workspaceId, snapshot, readPublishOpts);
        return snapshot;
      }
      const db = parseStore(legacyResult.text);
      const snapshot = createSnapshot(db, legacyResult.etag, {
        storageFormat: "legacy",
        updatedAt: db.profile.updatedAt,
      });
      publishSnapshot(workspaceId, snapshot, readPublishOpts);
      return snapshot;
    }

    const fingerprint = await storeFingerprint(workspaceId);
    if (existing?.fingerprint === fingerprint) {
      touchLastChecked();
      return existing;
    }
    const snapshot = await loadSnapshotFromDisk(workspaceId, fingerprint, existing);
    publishSnapshot(workspaceId, snapshot, readPublishOpts);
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

// Resolves either a fresh/unchanged warm full StoreSnapshot, or a parsed v2 manifest
// for targeted partitioned reads without hydrating untouched workspace keys or storing
// partial data in cache.snapshot. Callers hold the store read lock.
async function resolveStoreReadState(
  workspaceId: string,
  force = false,
): Promise<ResolvedStoreReadState> {
  const cache = getWorkspaceCache(workspaceId);
  const cached = cache.snapshot as InternalStoreSnapshot | null;
  if (
    !force &&
    cached &&
    STORE_REVALIDATE_MS > 0 &&
    Date.now() - cache.lastCheckedAt < STORE_REVALIDATE_MS
  ) {
    return { kind: "snapshot", snapshot: cached };
  }

  const isCloud = usesR2Storage();
  const requestScope = isCloud ? getCloudRequestContext() : null;
  const requestPendingMap = requestScope ? getRequestManifestPendingMap(requestScope) : null;

  if (isCloud && !force) {
    const inFlight = requestPendingMap?.get(workspaceId);
    if (inFlight) return inFlight;
  }

  const pending = (async (): Promise<ResolvedStoreReadState> => {
    const currentCache = getWorkspaceCache(workspaceId);
    const readGeneration = currentCache.cacheGeneration;
    const readSnapshotVersion = currentCache.snapshotVersion;
    const readPublishOpts = {
      expectedGeneration: readGeneration,
      expectedSnapshotVersion: readSnapshotVersion,
    };
    const existing = currentCache.snapshot as InternalStoreSnapshot | null;

    const touchLastChecked = () => {
      const latest = getWorkspaceCache(workspaceId);
      if (
        latest.cacheGeneration === readGeneration &&
        latest.snapshotVersion === readSnapshotVersion &&
        latest.snapshot === existing
      ) {
        latest.lastCheckedAt = Date.now();
      }
    };
    const markSnapshotStale = () => {
      const latest = getWorkspaceCache(workspaceId);
      if (
        latest.cacheGeneration === readGeneration &&
        latest.snapshotVersion === readSnapshotVersion &&
        latest.snapshot === existing
      ) {
        latest.lastCheckedAt = 0;
      }
    };

    if (isCloud) {
      const manifestKey = getManifestKey(workspaceId);
      const legacyKey = getLegacyStoreKey(workspaceId);

      if (existing) {
        if (existing.storageFormat === "partitioned") {
          const result = await cfStoreGetIfChanged(manifestKey, existing.fingerprint);
          if (result.status === "unchanged") {
            touchLastChecked();
            return { kind: "snapshot", snapshot: existing };
          }
          if (result.status === "changed") {
            // Mark the cached full snapshot stale so subsequent full reads revalidate,
            // while keeping cache.snapshot strictly full for incremental diffing and writes.
            markSnapshotStale();
            return {
              kind: "partitioned",
              manifest: parseManifest(result.text),
              fingerprint: result.etag,
            };
          }
          // Manifest missing: fall back to legacy store.json or empty missing snapshot.
          const legacyObj = await cfStoreGet(legacyKey);
          if (legacyObj) {
            const db = parseStore(legacyObj.text);
            const snapshot = createSnapshot(db, legacyObj.etag, {
              storageFormat: "legacy",
              updatedAt: db.profile.updatedAt,
            });
            publishSnapshot(workspaceId, snapshot, readPublishOpts);
            return { kind: "snapshot", snapshot };
          }
          const empty = createEmptyDatabase();
          const snapshot = createSnapshot(empty, "missing", {
            storageFormat: "missing",
            updatedAt: empty.profile.updatedAt,
          });
          publishSnapshot(workspaceId, snapshot, readPublishOpts);
          return { kind: "snapshot", snapshot };
        }

        // Existing is "legacy" or "missing": check manifest first in case another isolate migrated/created it.
        const manifestObj = await cfStoreGet(manifestKey);
        if (manifestObj) {
          markSnapshotStale();
          return {
            kind: "partitioned",
            manifest: parseManifest(manifestObj.text),
            fingerprint: manifestObj.etag,
          };
        }

        const legacyResult = await cfStoreGetIfChanged(legacyKey, existing.fingerprint);
        if (legacyResult.status === "unchanged") {
          touchLastChecked();
          return { kind: "snapshot", snapshot: existing };
        }
        if (legacyResult.status === "missing") {
          if (existing.fingerprint === "missing") {
            touchLastChecked();
            return { kind: "snapshot", snapshot: existing };
          }
          const empty = createEmptyDatabase();
          const snapshot = createSnapshot(empty, "missing", {
            storageFormat: "missing",
            updatedAt: empty.profile.updatedAt,
          });
          publishSnapshot(workspaceId, snapshot, readPublishOpts);
          return { kind: "snapshot", snapshot };
        }
        const db = parseStore(legacyResult.text);
        const snapshot = createSnapshot(db, legacyResult.etag, {
          storageFormat: "legacy",
          updatedAt: db.profile.updatedAt,
        });
        publishSnapshot(workspaceId, snapshot, readPublishOpts);
        return { kind: "snapshot", snapshot };
      }

      // Cold isolate: check manifest.json first.
      const manifestObj = await cfStoreGet(manifestKey);
      if (manifestObj) {
        return {
          kind: "partitioned",
          manifest: parseManifest(manifestObj.text),
          fingerprint: manifestObj.etag,
        };
      }
      // Fall back to legacy store.json or empty missing snapshot.
      const legacyObj = await cfStoreGet(legacyKey);
      if (legacyObj) {
        const db = parseStore(legacyObj.text);
        const snapshot = createSnapshot(db, legacyObj.etag, {
          storageFormat: "legacy",
          updatedAt: db.profile.updatedAt,
        });
        publishSnapshot(workspaceId, snapshot, readPublishOpts);
        return { kind: "snapshot", snapshot };
      }
      const empty = createEmptyDatabase();
      const snapshot = createSnapshot(empty, "missing", {
        storageFormat: "missing",
        updatedAt: empty.profile.updatedAt,
      });
      publishSnapshot(workspaceId, snapshot, readPublishOpts);
      return { kind: "snapshot", snapshot };
    }

    // Local filesystem mode
    const fingerprint = await storeFingerprint(workspaceId);
    if (existing?.fingerprint === fingerprint) {
      touchLastChecked();
      return { kind: "snapshot", snapshot: existing };
    }
    if (fingerprint === "missing" || fingerprint.startsWith("legacy:")) {
      const snapshot = await loadSnapshotFromDisk(workspaceId, fingerprint, existing);
      publishSnapshot(workspaceId, snapshot, readPublishOpts);
      return { kind: "snapshot", snapshot };
    }

    try {
      const manifestText = await readFile(getLocalManifestPath(workspaceId), "utf-8");
      if (existing) {
        markSnapshotStale();
      }
      return {
        kind: "partitioned",
        manifest: parseManifest(manifestText),
        fingerprint,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      const empty = createEmptyDatabase();
      const snapshot = createSnapshot(empty, "missing", {
        storageFormat: "missing",
        updatedAt: empty.profile.updatedAt,
      });
      publishSnapshot(workspaceId, snapshot, readPublishOpts);
      return { kind: "snapshot", snapshot };
    }
  })();

  if (isCloud && requestPendingMap && !force) {
    requestPendingMap.set(workspaceId, pending);
  }

  try {
    return await pending;
  } finally {
    if (isCloud && !force && requestPendingMap?.get(workspaceId) === pending) {
      requestPendingMap.delete(workspaceId);
    }
  }
}

export type TargetedStoreScope = Exclude<StoreScope, "full">;

export interface ScopedStorePayloadOptions {
  selectedId?: string;
  checkNotModified?: (etag: string) => boolean;
}

export type ScopedStorePayloadResult =
  | { notModified: true; etag: string }
  | { notModified: false; etag: string; body: Buffer };

export async function getScopedStorePayload(
  workspaceId: string,
  scope: TargetedStoreScope,
  options: ScopedStorePayloadOptions = {},
): Promise<ScopedStorePayloadResult> {
  const id = assertWorkspaceId(workspaceId);
  const release = usesR2Storage() ? null : await acquireStoreLock(id, "read");
  try {
    const state = await resolveStoreReadState(id);
    if (state.kind === "snapshot") {
      const etag = state.snapshot.getScopeEtag(scope, options.selectedId);
      if (options.checkNotModified?.(etag)) {
        return { notModified: true, etag };
      }
      return {
        notModified: false,
        etag,
        body: state.snapshot.getScopeBody(scope, options.selectedId),
      };
    }

    const { manifest, fingerprint } = state;
    const etag = computeScopeEtag(scope, fingerprint, options.selectedId);
    if (options.checkNotModified?.(etag)) {
      return { notModified: true, etag };
    }

    const counts: StoreCounts = {
      offers: manifest.offerOrder.length,
      generatedResumes: manifest.resumeOrder.length,
    };

    if (scope === "bootstrap") {
      const profileKey = getBranchKey(id, "profile");
      const dialogKey = getBranchKey(id, "dialog");
      const keysToFetch: string[] = [profileKey, dialogKey];
      for (const matId of manifest.materialOrder) {
        keysToFetch.push(getMaterialKey(id, matId));
      }
      const fetched = await fetchKeys(id, keysToFetch);

      const profileItem = fetched.get(profileKey);
      const profile: UserProfile = profileItem
        ? (JSON.parse(profileItem.text) as UserProfile)
        : createEmptyDatabase().profile;

      const dialogItem = fetched.get(dialogKey);
      let dialog: MentorMessage[] = [];
      if (dialogItem) {
        const parsed = JSON.parse(dialogItem.text);
        dialog = Array.isArray(parsed) ? (parsed as MentorMessage[]) : [];
      }

      const materials: ClientMaterialItem[] = [];
      for (const matId of manifest.materialOrder) {
        const item = fetched.get(getMaterialKey(id, matId));
        if (!item) continue;
        materials.push(projectClientMaterial(JSON.parse(item.text) as MaterialItem));
      }

      const payload: BootstrapStoreSlice = {
        scope: "bootstrap",
        profile: projectClientProfile(profile),
        materials,
        dialog,
        counts,
      };
      return {
        notModified: false,
        etag,
        body: Buffer.from(JSON.stringify(payload), "utf-8"),
      };
    }

    if (scope === "resumes") {
      if (manifest.resumeOrder.length === 0) {
        const payload: ResumesStoreSlice = {
          scope: "resumes",
          generatedResumes: [],
          counts,
        };
        return {
          notModified: false,
          etag,
          body: Buffer.from(JSON.stringify(payload), "utf-8"),
        };
      }

      if (manifest.resumesIndex) {
        const activeId =
          options.selectedId && manifest.resumeOrder.includes(options.selectedId)
            ? options.selectedId
            : manifest.resumeOrder[0]!;
        const resumesIndexKey = getResumesIndexKey(id);
        const activeResumeKey = getResumeKey(id, activeId);
        const fetched = await fetchKeys(id, [resumesIndexKey, activeResumeKey]);
        const indexItem = fetched.get(resumesIndexKey);
        const activeItem = fetched.get(activeResumeKey);
        if (indexItem && activeItem) {
          try {
            const parsedIndex = JSON.parse(indexItem.text) as unknown;
            if (isIndexSyncedWithOrder<ClientGeneratedResumeRecord>(parsedIndex, manifest.resumeOrder)) {
              const activeResume = JSON.parse(activeItem.text) as GeneratedResumeRecord;
              if (activeResume && activeResume.id === activeId) {
                const activeIdx = manifest.resumeOrder.indexOf(activeId);
                parsedIndex[activeIdx] = projectClientResume(activeResume, { includeBody: true });
                const payload: ResumesStoreSlice = {
                  scope: "resumes",
                  generatedResumes: parsedIndex,
                  counts,
                };
                return {
                  notModified: false,
                  etag,
                  body: Buffer.from(JSON.stringify(payload), "utf-8"),
                };
              }
            }
          } catch {
            // Fall through to full entity read if index or active entity JSON is corrupt
          }
        }
      }

      const keysToFetch = manifest.resumeOrder.map((resId) => getResumeKey(id, resId));
      const fetched = await fetchKeys(id, keysToFetch);
      const resumes: GeneratedResumeRecord[] = [];
      for (const resId of manifest.resumeOrder) {
        const item = fetched.get(getResumeKey(id, resId));
        if (!item) continue;
        resumes.push(JSON.parse(item.text) as GeneratedResumeRecord);
      }

      const activeId =
        options.selectedId && resumes.some((r) => r.id === options.selectedId)
          ? options.selectedId
          : resumes[0]?.id;

      const payload: ResumesStoreSlice = {
        scope: "resumes",
        generatedResumes: resumes.map((r) =>
          projectClientResume(r, { includeBody: r.id === activeId }),
        ),
        counts,
      };
      return {
        notModified: false,
        etag,
        body: Buffer.from(JSON.stringify(payload), "utf-8"),
      };
    }

    // scope === "offers"
    const playbookKey = getBranchKey(id, "latestPlaybook");
    if (manifest.offerOrder.length === 0) {
      const fetched = await fetchKeys(id, [playbookKey]);
      const playbookItem = fetched.get(playbookKey);
      const latestPlaybook: BatchApplyPlaybook | null = playbookItem
        ? (JSON.parse(playbookItem.text) as BatchApplyPlaybook | null)
        : null;
      const payload: OffersStoreSlice = {
        scope: "offers",
        offers: [],
        latestPlaybook,
        counts,
      };
      return {
        notModified: false,
        etag,
        body: Buffer.from(JSON.stringify(payload), "utf-8"),
      };
    }

    let prefetchedPlaybook: { text: string; etag: string } | undefined;
    let hasPrefetchedPlaybook = false;
    if (manifest.offersIndex) {
      const activeId =
        options.selectedId && manifest.offerOrder.includes(options.selectedId)
          ? options.selectedId
          : manifest.offerOrder[0]!;
      const offersIndexKey = getOffersIndexKey(id);
      const activeOfferKey = getOfferKey(id, activeId);
      const fetched = await fetchKeys(id, [playbookKey, offersIndexKey, activeOfferKey]);
      prefetchedPlaybook = fetched.get(playbookKey);
      hasPrefetchedPlaybook = true;
      const indexItem = fetched.get(offersIndexKey);
      const activeItem = fetched.get(activeOfferKey);
      if (indexItem && activeItem) {
        try {
          const parsedIndex = JSON.parse(indexItem.text) as unknown;
          if (isIndexSyncedWithOrder<ClientOfferRecord>(parsedIndex, manifest.offerOrder)) {
            const activeOffer = JSON.parse(activeItem.text) as StoredOfferRecord;
            if (activeOffer && activeOffer.id === activeId) {
              const latestPlaybook: BatchApplyPlaybook | null = prefetchedPlaybook
                ? (JSON.parse(prefetchedPlaybook.text) as BatchApplyPlaybook | null)
                : null;
              const activeIdx = manifest.offerOrder.indexOf(activeId);
              parsedIndex[activeIdx] = projectClientOffer(activeOffer, { includeBody: true });
              const payload: OffersStoreSlice = {
                scope: "offers",
                offers: parsedIndex,
                latestPlaybook,
                counts,
              };
              return {
                notModified: false,
                etag,
                body: Buffer.from(JSON.stringify(payload), "utf-8"),
              };
            }
          }
        } catch {
          // Fall through to full entity read if index or active entity JSON is corrupt
        }
      }
    }

    const keysToFetch: string[] = hasPrefetchedPlaybook ? [] : [playbookKey];
    for (const offerId of manifest.offerOrder) {
      keysToFetch.push(getOfferKey(id, offerId));
    }
    const fetched = await fetchKeys(id, keysToFetch);

    const playbookItem = hasPrefetchedPlaybook ? prefetchedPlaybook : fetched.get(playbookKey);
    const latestPlaybook: BatchApplyPlaybook | null = playbookItem
      ? (JSON.parse(playbookItem.text) as BatchApplyPlaybook | null)
      : null;

    const offers: StoredOfferRecord[] = [];
    for (const offerId of manifest.offerOrder) {
      const item = fetched.get(getOfferKey(id, offerId));
      if (!item) continue;
      offers.push(JSON.parse(item.text) as StoredOfferRecord);
    }

    const activeId =
      options.selectedId && offers.some((o) => o.id === options.selectedId)
        ? options.selectedId
        : offers[0]?.id;

    const payload: OffersStoreSlice = {
      scope: "offers",
      offers: offers.map((o) => projectClientOffer(o, { includeBody: o.id === activeId })),
      latestPlaybook,
      counts,
    };
    return {
      notModified: false,
      etag,
      body: Buffer.from(JSON.stringify(payload), "utf-8"),
    };
  } finally {
    release?.();
  }
}

export async function getStoreResume(
  workspaceId: string,
  resumeId: string,
): Promise<GeneratedResumeRecord | null> {
  const id = assertWorkspaceId(workspaceId);
  const release = usesR2Storage() ? null : await acquireStoreLock(id, "read");
  try {
    const state = await resolveStoreReadState(id);
    if (state.kind === "snapshot") {
      return state.snapshot.db.generatedResumes.find((r) => r.id === resumeId) ?? null;
    }
    if (!state.manifest.resumeOrder.includes(resumeId)) {
      return null;
    }
    const key = getResumeKey(id, resumeId);
    const fetched = await fetchKeys(id, [key]);
    const item = fetched.get(key);
    if (!item) return null;
    return JSON.parse(item.text) as GeneratedResumeRecord;
  } finally {
    release?.();
  }
}

export async function getStoreOffer(
  workspaceId: string,
  offerId: string,
): Promise<StoredOfferRecord | null> {
  const id = assertWorkspaceId(workspaceId);
  const release = usesR2Storage() ? null : await acquireStoreLock(id, "read");
  try {
    const state = await resolveStoreReadState(id);
    if (state.kind === "snapshot") {
      return state.snapshot.db.offers.find((o) => o.id === offerId) ?? null;
    }
    if (!state.manifest.offerOrder.includes(offerId)) {
      return null;
    }
    const key = getOfferKey(id, offerId);
    const fetched = await fetchKeys(id, [key]);
    const item = fetched.get(key);
    if (!item) return null;
    return JSON.parse(item.text) as StoredOfferRecord;
  } finally {
    release?.();
  }
}

export type StoreMediaTarget =
  | { kind: "avatar" }
  | { kind: "material"; id: string }
  | { kind: "offer-thumbnail"; id: string };

export async function getStoreMedia(
  workspaceId: string,
  target: StoreMediaTarget,
): Promise<string | undefined> {
  const id = assertWorkspaceId(workspaceId);
  const release = usesR2Storage() ? null : await acquireStoreLock(id, "read");
  try {
    const state = await resolveStoreReadState(id);
    if (state.kind === "snapshot") {
      const db = state.snapshot.db;
      if (target.kind === "avatar") {
        return await resolveWorkspaceBlob(id, db.profile.avatarUrl);
      }
      if (target.kind === "material") {
        const material = db.materials.find((m) => m.id === target.id);
        return await resolveWorkspaceBlob(
          id,
          resolveMaterialImageUrl(material?.dataUrl, db.profile.avatarUrl),
        );
      }
      const offer = db.offers.find((o) => o.id === target.id);
      return await resolveWorkspaceBlob(id, offer?.aestheticDna.website?.thumbnail);
    }

    const { manifest } = state;

    if (target.kind === "avatar") {
      const profileKey = getBranchKey(id, "profile");
      const fetched = await fetchKeys(id, [profileKey]);
      const item = fetched.get(profileKey);
      if (!item) return undefined;
      const profile = JSON.parse(item.text) as UserProfile;
      return await resolveWorkspaceBlob(id, profile.avatarUrl);
    }

    if (target.kind === "material") {
      if (!manifest.materialOrder.includes(target.id)) {
        return undefined;
      }
      const matKey = getMaterialKey(id, target.id);
      const fetched = await fetchKeys(id, [matKey]);
      const item = fetched.get(matKey);
      if (!item) return undefined;
      const material = JSON.parse(item.text) as MaterialItem;
      if (!material.dataUrl) return undefined;
      if (material.dataUrl === AVATAR_PLACEHOLDER) {
        const profileKey = getBranchKey(id, "profile");
        const profileFetched = await fetchKeys(id, [profileKey]);
        const profileItem = profileFetched.get(profileKey);
        if (!profileItem) return undefined;
        const profile = JSON.parse(profileItem.text) as UserProfile;
        return await resolveWorkspaceBlob(id, profile.avatarUrl);
      }
      return await resolveWorkspaceBlob(id, material.dataUrl);
    }

    // target.kind === "offer-thumbnail"
    if (!manifest.offerOrder.includes(target.id)) {
      return undefined;
    }
    const offerKey = getOfferKey(id, target.id);
    const fetched = await fetchKeys(id, [offerKey]);
    const item = fetched.get(offerKey);
    if (!item) return undefined;
    const offer = JSON.parse(item.text) as StoredOfferRecord;
    return await resolveWorkspaceBlob(id, offer.aestheticDna?.website?.thumbnail);
  } finally {
    release?.();
  }
}

export interface StoreManifestSummary {
  storageFormat: "partitioned" | "legacy" | "missing";
  fingerprint: string;
  updatedAt: number;
  profileUpdatedAt?: number;
  offerOrder: readonly string[];
  materialOrder: readonly string[];
  resumeOrder: readonly string[];
}

export interface StoreKeySelector {
  branches?: ReadonlyArray<"profile" | "dialog" | "latestPlaybook">;
  offerIds?: readonly string[];
  materialIds?: readonly string[];
  resumeIds?: readonly string[];
  allOffers?: boolean;
  allMaterials?: boolean;
  allResumes?: boolean;
}

export interface StoreKeysResult {
  manifest: StoreManifestSummary;
  profile?: UserProfile;
  dialog?: MentorMessage[];
  latestPlaybook?: BatchApplyPlaybook | null;
  offers: Map<string, StoredOfferRecord>;
  materials: Map<string, MaterialItem>;
  generatedResumes: Map<string, GeneratedResumeRecord>;
}

export type ScopedMutationSelector = StoreKeySelector;

export interface ScopedMutationDraft {
  readonly manifest: StoreManifestSummary;
  readonly profileUpdatedAt: number;
  profile?: UserProfile;
  dialog?: MentorMessage[];
  latestPlaybook?: BatchApplyPlaybook | null;
  offers: Map<string, StoredOfferRecord>;
  materials: Map<string, MaterialItem>;
  generatedResumes: Map<string, GeneratedResumeRecord>;
  offerOrder: string[];
  materialOrder: string[];
  resumeOrder: string[];
}

export interface ScopedMutationResult {
  profileUpdatedAt: number;
  updatedAt: number;
  profile?: UserProfile;
  dialog?: MentorMessage[];
  latestPlaybook?: BatchApplyPlaybook | null;
  offers: Map<string, StoredOfferRecord>;
  materials: Map<string, MaterialItem>;
  generatedResumes: Map<string, GeneratedResumeRecord>;
  offerOrder: readonly string[];
  materialOrder: readonly string[];
  resumeOrder: readonly string[];
}

export interface UpdateStoreScopedOptions {
  resolveExtraScope?: (
    loaded: Readonly<ScopedMutationDraft>,
  ) => ScopedMutationSelector | null | undefined;
}

function summarizeReadState(state: ResolvedStoreReadState): StoreManifestSummary {
  if (state.kind === "snapshot") {
    const snap = state.snapshot as InternalStoreSnapshot;
    return {
      storageFormat: snap.storageFormat,
      fingerprint: snap.fingerprint,
      updatedAt: snap.updatedAt,
      profileUpdatedAt: snap.db.profile.updatedAt,
      offerOrder: snap.db.offers.map((o) => o.id),
      materialOrder: snap.db.materials.map((m) => m.id),
      resumeOrder: snap.db.generatedResumes.map((r) => r.id),
    };
  }
  return {
    storageFormat: "partitioned",
    fingerprint: state.fingerprint,
    updatedAt: state.manifest.updatedAt,
    ...(state.manifest.profileUpdatedAt !== undefined
      ? { profileUpdatedAt: state.manifest.profileUpdatedAt }
      : {}),
    offerOrder: state.manifest.offerOrder,
    materialOrder: state.manifest.materialOrder,
    resumeOrder: state.manifest.resumeOrder,
  };
}

function dedupeOrder(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function populateSelectorFromSnapshot(
  db: OfferHuntDatabase,
  selector: StoreKeySelector,
  target: {
    profile?: UserProfile;
    dialog?: MentorMessage[];
    latestPlaybook?: BatchApplyPlaybook | null;
    offers: Map<string, StoredOfferRecord>;
    materials: Map<string, MaterialItem>;
    generatedResumes: Map<string, GeneratedResumeRecord>;
  },
): void {
  const branches = selector.branches ?? [];
  if (branches.includes("profile") && target.profile === undefined) {
    target.profile = db.profile;
  }
  if (branches.includes("dialog") && target.dialog === undefined) {
    target.dialog = db.dialog;
  }
  if (branches.includes("latestPlaybook") && target.latestPlaybook === undefined) {
    target.latestPlaybook = db.latestPlaybook;
  }

  if (selector.allOffers) {
    for (const o of db.offers) {
      if (!target.offers.has(o.id)) target.offers.set(o.id, o);
    }
  } else if (selector.offerIds && selector.offerIds.length > 0) {
    const wanted = new Set(selector.offerIds);
    for (const o of db.offers) {
      if (wanted.has(o.id) && !target.offers.has(o.id)) target.offers.set(o.id, o);
    }
  }

  if (selector.allMaterials) {
    for (const m of db.materials) {
      if (!target.materials.has(m.id)) target.materials.set(m.id, m);
    }
  } else if (selector.materialIds && selector.materialIds.length > 0) {
    const wanted = new Set(selector.materialIds);
    for (const m of db.materials) {
      if (wanted.has(m.id) && !target.materials.has(m.id)) target.materials.set(m.id, m);
    }
  }

  if (selector.allResumes) {
    for (const r of db.generatedResumes) {
      if (!target.generatedResumes.has(r.id)) target.generatedResumes.set(r.id, r);
    }
  } else if (selector.resumeIds && selector.resumeIds.length > 0) {
    const wanted = new Set(selector.resumeIds);
    for (const r of db.generatedResumes) {
      if (wanted.has(r.id) && !target.generatedResumes.has(r.id)) {
        target.generatedResumes.set(r.id, r);
      }
    }
  }
}

async function fetchSelectorFromPartitioned(
  workspaceId: string,
  manifest: WorkspaceManifest,
  selector: StoreKeySelector,
  target: {
    profile?: UserProfile;
    dialog?: MentorMessage[];
    latestPlaybook?: BatchApplyPlaybook | null;
    offers: Map<string, StoredOfferRecord>;
    materials: Map<string, MaterialItem>;
    generatedResumes: Map<string, GeneratedResumeRecord>;
  },
  extra?: {
    needProfileTimestamp?: boolean;
    knownBlobHashes?: Set<string>;
  },
): Promise<{ fetchedProfileUpdatedAt?: number }> {
  const branches = selector.branches ?? [];
  const wantProfile = branches.includes("profile") && target.profile === undefined;
  const fetchProfileForTimestamp =
    !wantProfile && Boolean(extra?.needProfileTimestamp) && target.profile === undefined;
  const wantDialog = branches.includes("dialog") && target.dialog === undefined;
  const wantPlaybook = branches.includes("latestPlaybook") && target.latestPlaybook === undefined;

  const keysToFetch: string[] = [];
  const profileKey = getBranchKey(workspaceId, "profile");
  const dialogKey = getBranchKey(workspaceId, "dialog");
  const playbookKey = getBranchKey(workspaceId, "latestPlaybook");

  if (wantProfile || fetchProfileForTimestamp) keysToFetch.push(profileKey);
  if (wantDialog) keysToFetch.push(dialogKey);
  if (wantPlaybook) keysToFetch.push(playbookKey);

  const offerOrderSet = new Set(manifest.offerOrder);
  const offerIdsToFetch: string[] = [];
  const candidateOffers = selector.allOffers ? manifest.offerOrder : (selector.offerIds ?? []);
  for (const oid of candidateOffers) {
    if (offerOrderSet.has(oid) && !target.offers.has(oid)) {
      offerIdsToFetch.push(oid);
      keysToFetch.push(getOfferKey(workspaceId, oid));
    }
  }

  const materialOrderSet = new Set(manifest.materialOrder);
  const materialIdsToFetch: string[] = [];
  const candidateMaterials = selector.allMaterials
    ? manifest.materialOrder
    : (selector.materialIds ?? []);
  for (const mid of candidateMaterials) {
    if (materialOrderSet.has(mid) && !target.materials.has(mid)) {
      materialIdsToFetch.push(mid);
      keysToFetch.push(getMaterialKey(workspaceId, mid));
    }
  }

  const resumeOrderSet = new Set(manifest.resumeOrder);
  const resumeIdsToFetch: string[] = [];
  const candidateResumes = selector.allResumes ? manifest.resumeOrder : (selector.resumeIds ?? []);
  for (const rid of candidateResumes) {
    if (resumeOrderSet.has(rid) && !target.generatedResumes.has(rid)) {
      resumeIdsToFetch.push(rid);
      keysToFetch.push(getResumeKey(workspaceId, rid));
    }
  }

  if (keysToFetch.length === 0) {
    return {};
  }

  const fetched = await fetchKeys(workspaceId, keysToFetch);
  let fetchedProfileUpdatedAt: number | undefined;

  if (wantProfile || fetchProfileForTimestamp) {
    const item = fetched.get(profileKey);
    const parsedProfile: UserProfile = item
      ? (JSON.parse(item.text) as UserProfile)
      : createEmptyDatabase().profile;
    fetchedProfileUpdatedAt = parsedProfile.updatedAt;
    if (wantProfile) {
      if (extra?.knownBlobHashes) {
        collectBlobHashesFromProfile(parsedProfile, extra.knownBlobHashes);
      }
      target.profile = parsedProfile;
    }
  }

  if (wantDialog) {
    const item = fetched.get(dialogKey);
    if (item) {
      const parsed = JSON.parse(item.text);
      target.dialog = Array.isArray(parsed) ? (parsed as MentorMessage[]) : [];
    } else {
      target.dialog = [];
    }
  }

  if (wantPlaybook) {
    const item = fetched.get(playbookKey);
    target.latestPlaybook = item ? (JSON.parse(item.text) as BatchApplyPlaybook | null) : null;
  }

  for (const oid of offerIdsToFetch) {
    const item = fetched.get(getOfferKey(workspaceId, oid));
    if (!item) continue;
    const parsed = JSON.parse(item.text) as StoredOfferRecord;
    if (extra?.knownBlobHashes) {
      collectBlobHashesFromOffer(parsed, extra.knownBlobHashes);
    }
    target.offers.set(oid, parsed);
  }

  for (const mid of materialIdsToFetch) {
    const item = fetched.get(getMaterialKey(workspaceId, mid));
    if (!item) continue;
    const parsed = JSON.parse(item.text) as MaterialItem;
    if (extra?.knownBlobHashes) {
      collectBlobHashesFromMaterial(parsed, extra.knownBlobHashes);
    }
    target.materials.set(mid, parsed);
  }

  for (const rid of resumeIdsToFetch) {
    const item = fetched.get(getResumeKey(workspaceId, rid));
    if (!item) continue;
    target.generatedResumes.set(rid, JSON.parse(item.text) as GeneratedResumeRecord);
  }

  return { fetchedProfileUpdatedAt };
}

export async function readStoreManifest(workspaceId: string): Promise<StoreManifestSummary> {
  const id = assertWorkspaceId(workspaceId);
  const release = usesR2Storage() ? null : await acquireStoreLock(id, "read");
  try {
    const state = await resolveStoreReadState(id);
    return summarizeReadState(state);
  } finally {
    release?.();
  }
}

export async function readStoreKeys(
  workspaceId: string,
  selector: StoreKeySelector,
): Promise<StoreKeysResult> {
  const id = assertWorkspaceId(workspaceId);
  const release = usesR2Storage() ? null : await acquireStoreLock(id, "read");
  try {
    const state = await resolveStoreReadState(id);
    const manifestSummary = summarizeReadState(state);
    const result: StoreKeysResult = {
      manifest: manifestSummary,
      offers: new Map(),
      materials: new Map(),
      generatedResumes: new Map(),
    };
    if (state.kind === "snapshot") {
      populateSelectorFromSnapshot(state.snapshot.db, selector, result);
      return result;
    }
    await fetchSelectorFromPartitioned(id, state.manifest, selector, result);
    return result;
  } finally {
    release?.();
  }
}

export async function getStoreSnapshot(workspaceId: string): Promise<StoreSnapshot> {
  const id = assertWorkspaceId(workspaceId);
  const release = usesR2Storage() ? null : await acquireStoreLock(id, "read");
  try {
    return await loadLatestSnapshot(id);
  } finally {
    release?.();
  }
}

export function getStoreSnapshotForDb(db: OfferHuntDatabase): StoreSnapshot | undefined {
  return getStoreCache().snapshotsByDb.get(db);
}

export async function readStore(workspaceId: string): Promise<OfferHuntDatabase> {
  return (await getStoreSnapshot(workspaceId)).db;
}

async function runSerializedWrite<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
  const mode = getCloudStorageMode();
  if (mode === "d1") {
    return fn();
  }
  if (mode === "r2") {
    return withR2WriteSerialization(workspaceId, fn);
  }
  const release = await acquireStoreLock(workspaceId, "write");
  try {
    return await fn();
  } finally {
    release();
  }
}

export async function writeStore(workspaceId: string, db: OfferHuntDatabase): Promise<void> {
  const id = assertWorkspaceId(workspaceId);
  await runSerializedWrite(id, async () => {
    let hydratedDb = db;
    const neededHashes = new Set<string>();
    collectBlobHashesFromProfile(hydratedDb.profile, neededHashes);
    for (const mat of hydratedDb.materials) collectBlobHashesFromMaterial(mat, neededHashes);
    for (const offer of hydratedDb.offers) collectBlobHashesFromOffer(offer, neededHashes);

    if (neededHashes.size > 0) {
      const existingSnapshot = getWorkspaceCache(id).snapshot as InternalStoreSnapshot | null;
      const existingBlobCache =
        existingSnapshot?.storageFormat === "partitioned"
          ? existingSnapshot.partitioned?.blobCache
          : undefined;
      const resolvedBlobs = new Map<string, string>();
      const missingKeys: string[] = [];
      const keyToHash = new Map<string, string>();
      for (const hash of neededHashes) {
        const cached = existingBlobCache?.get(hash);
        if (cached !== undefined) {
          resolvedBlobs.set(hash, cached);
        } else {
          const bKey = getBlobKey(id, hash);
          missingKeys.push(bKey);
          keyToHash.set(bKey, hash);
        }
      }
      if (missingKeys.length > 0) {
        const fetched = await fetchKeys(id, missingKeys);
        for (const [bKey, entry] of fetched) {
          const hash = keyToHash.get(bKey);
          if (hash) {
            resolvedBlobs.set(hash, entry.text);
          }
        }
      }
      if (resolvedBlobs.size > 0) {
        hydratedDb = {
          ...hydratedDb,
          profile: hydrateProfileFromBlobs(hydratedDb.profile, resolvedBlobs),
          materials: hydratedDb.materials.map((m) => hydrateMaterialFromBlobs(m, resolvedBlobs)),
          offers: hydratedDb.offers.map((o) => hydrateOfferFromBlobs(o, resolvedBlobs)),
        };
      }
    }

    const normalized = normalizeStore(hydratedDb);
    const now = Date.now();
    const delta = buildPartitionedDelta(id, normalized, now, null, true);
    const writeGeneration = getWorkspaceCache(id).cacheGeneration;
    const fingerprint = await persistPartitioned(id, delta, {
      replacePrefix: getWorkspacePrefix(id),
      cleanupLegacyOnLocal: true,
    });
    if (fingerprint === null) throw new Error("档案正在被其他请求更新，请重试。");
    getWorkspaceCache(id).blobCache.clear();
    publishSnapshot(
      id,
      createSnapshot(normalized, fingerprint, {
        storageFormat: "partitioned",
        updatedAt: now,
        partitioned: delta.partitioned,
      }),
      { expectedWriteGeneration: writeGeneration, isWrite: true },
    );
  });
}

async function updateStoreUnlocked(
  id: string,
  mutator: (db: OfferHuntDatabase) => OfferHuntDatabase | void,
): Promise<OfferHuntDatabase> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const wsCache = getWorkspaceCache(id);
    const cachedForWrite =
      attempt === 0 && usesR2Storage() && wsCache.lastCheckedAt > 0 ? wsCache.snapshot : null;
    const current = (cachedForWrite ??
      (await loadLatestSnapshot(id, attempt > 0))) as InternalStoreSnapshot;
    const draft = createCowDraft(current.db);
    const returned = mutator(draft);
    const profileModified =
      returned !== undefined && returned !== draft
        ? returned.profile !== current.db.profile || wasDraftPropertyModified(draft, "profile")
        : wasDraftPropertyModified(draft, "profile");
    let next = finalizeCowDraft(returned ?? draft);
    const now = Date.now();
    if (profileModified) {
      const sanitizedProfile = sanitizeProfile(next.profile);
      const { completeness, missingSlots } = computeProfileCompleteness(sanitizedProfile);
      sanitizedProfile.completeness = completeness;
      sanitizedProfile.missingSlots = missingSlots;
      sanitizedProfile.updatedAt = now;
      if (next === current.db) {
        next = { ...next, profile: sanitizedProfile };
      } else {
        next.profile = sanitizedProfile;
      }
    }
    if (
      next.materials !== current.db.materials ||
      next.profile.avatarUrl !== current.db.profile.avatarUrl
    ) {
      const normalizedMaterials = normalizeMaterials(
        next.materials,
        next.profile.avatarUrl,
        current.partitioned?.blobHashByValue,
      );
      if (normalizedMaterials !== next.materials) {
        if (next === current.db) {
          next = { ...next, materials: normalizedMaterials };
        } else {
          next.materials = normalizedMaterials;
        }
      }
    }
    if (next.generatedResumes !== current.db.generatedResumes) {
      const normalizedResumes = normalizeGeneratedResumes(next.generatedResumes);
      if (normalizedResumes !== next.generatedResumes) {
        if (next === current.db) {
          next = { ...next, generatedResumes: normalizedResumes };
        } else {
          next.generatedResumes = normalizedResumes;
        }
      }
    }
    if (next.offers !== current.db.offers) {
      const normalizedOffers = normalizeOffers(next.offers);
      if (normalizedOffers !== next.offers) {
        if (next === current.db) {
          next = { ...next, offers: normalizedOffers };
        } else {
          next.offers = normalizedOffers;
        }
      }
    }

    const isLegacyMigration = current.storageFormat === "legacy";
    const isFreshCreate = current.storageFormat === "missing";
    const delta = buildPartitionedDelta(id, next, now, current, isLegacyMigration || isFreshCreate);
    const writeGeneration = getWorkspaceCache(id).cacheGeneration;

    const fingerprint = await persistPartitioned(
      id,
      delta,
      isLegacyMigration
        ? {
            onlyIfMissing: true,
            legacyGuard: { key: getLegacyStoreKey(id), expectedEtag: current.fingerprint },
            cleanupLegacyOnLocal: true,
          }
        : isFreshCreate
          ? { onlyIfMissing: true }
          : { expectedEtag: current.fingerprint },
    );
    if (fingerprint === null) continue;
    const snapshot = createSnapshot(next, fingerprint, {
      storageFormat: "partitioned",
      updatedAt: now,
      partitioned: delta.partitioned,
    });
    publishSnapshot(id, snapshot, { expectedWriteGeneration: writeGeneration, isWrite: true });
    return snapshot.db;
  }
  throw new Error("档案正在被其他请求更新，请重试。");
}

export async function updateStore(
  workspaceId: string,
  mutator: (db: OfferHuntDatabase) => OfferHuntDatabase | void,
): Promise<OfferHuntDatabase> {
  const id = assertWorkspaceId(workspaceId);
  return runSerializedWrite(id, () => updateStoreUnlocked(id, mutator));
}

export async function updateStoreScoped(
  workspaceId: string,
  selector: ScopedMutationSelector,
  mutator: (draft: ScopedMutationDraft) => void,
  options?: UpdateStoreScopedOptions,
): Promise<ScopedMutationResult> {
  const id = assertWorkspaceId(workspaceId);
  return runSerializedWrite(id, async () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const wsCache = getWorkspaceCache(id);
      const cachedWarm =
        attempt === 0 &&
        usesR2Storage() &&
        wsCache.lastCheckedAt > 0 &&
        (wsCache.snapshot as InternalStoreSnapshot | null)?.storageFormat === "partitioned"
          ? (wsCache.snapshot as InternalStoreSnapshot)
          : null;

      const state: ResolvedStoreReadState = cachedWarm
        ? { kind: "snapshot", snapshot: cachedWarm }
        : await resolveStoreReadState(id, attempt > 0);

      // Automatic fallback to full updateStore for legacy or missing workspaces
      // so legacy migration and fresh workspace creation stay unchanged.
      if (
        state.kind === "snapshot" &&
        (state.snapshot as InternalStoreSnapshot).storageFormat !== "partitioned"
      ) {
        let finalSelectorBranches = new Set(selector.branches ?? []);
        let finalOfferIds = new Set(selector.offerIds ?? []);
        let finalMaterialIds = new Set(selector.materialIds ?? []);
        let finalResumeIds = new Set(selector.resumeIds ?? []);
        let finalAllOffers = Boolean(selector.allOffers);
        let finalAllMaterials = Boolean(selector.allMaterials);
        let finalAllResumes = Boolean(selector.allResumes);

        const fullDb = await updateStoreUnlocked(id, (fullDraft) => {
          finalSelectorBranches = new Set(selector.branches ?? []);
          finalOfferIds = new Set(selector.offerIds ?? []);
          finalMaterialIds = new Set(selector.materialIds ?? []);
          finalResumeIds = new Set(selector.resumeIds ?? []);
          finalAllOffers = Boolean(selector.allOffers);
          finalAllMaterials = Boolean(selector.allMaterials);
          finalAllResumes = Boolean(selector.allResumes);

          const manifestSummary: StoreManifestSummary = {
            storageFormat: (state.snapshot as InternalStoreSnapshot).storageFormat,
            fingerprint: state.snapshot.fingerprint,
            updatedAt: (state.snapshot as InternalStoreSnapshot).updatedAt,
            profileUpdatedAt: fullDraft.profile.updatedAt,
            offerOrder: fullDraft.offers.map((o) => o.id),
            materialOrder: fullDraft.materials.map((m) => m.id),
            resumeOrder: fullDraft.generatedResumes.map((r) => r.id),
          };

          const scopedDraft: ScopedMutationDraft = {
            manifest: manifestSummary,
            profileUpdatedAt: fullDraft.profile.updatedAt,
            offers: new Map(),
            materials: new Map(),
            generatedResumes: new Map(),
            offerOrder: fullDraft.offers.map((o) => o.id),
            materialOrder: fullDraft.materials.map((m) => m.id),
            resumeOrder: fullDraft.generatedResumes.map((r) => r.id),
          };

          populateSelectorFromSnapshot(fullDraft, selector, scopedDraft);
          if (options?.resolveExtraScope) {
            const extra = options.resolveExtraScope(scopedDraft);
            if (extra) {
              for (const b of extra.branches ?? []) finalSelectorBranches.add(b);
              for (const oid of extra.offerIds ?? []) finalOfferIds.add(oid);
              for (const mid of extra.materialIds ?? []) finalMaterialIds.add(mid);
              for (const rid of extra.resumeIds ?? []) finalResumeIds.add(rid);
              if (extra.allOffers) finalAllOffers = true;
              if (extra.allMaterials) finalAllMaterials = true;
              if (extra.allResumes) finalAllResumes = true;
              populateSelectorFromSnapshot(fullDraft, extra, scopedDraft);
            }
          }

          const origOffersById = new Map(fullDraft.offers.map((o) => [o.id, o]));
          const origMaterialsById = new Map(fullDraft.materials.map((m) => [m.id, m]));
          const origResumesById = new Map(fullDraft.generatedResumes.map((r) => [r.id, r]));

          const origScopedProfile = scopedDraft.profile;
          const origScopedDialog = scopedDraft.dialog;
          const origScopedPlaybook = scopedDraft.latestPlaybook;

          mutator(scopedDraft);

          if (scopedDraft.profile !== undefined && scopedDraft.profile !== origScopedProfile) {
            fullDraft.profile = scopedDraft.profile;
          }
          if (scopedDraft.dialog !== undefined && scopedDraft.dialog !== origScopedDialog) {
            fullDraft.dialog = scopedDraft.dialog;
          }
          if (
            scopedDraft.latestPlaybook !== undefined &&
            scopedDraft.latestPlaybook !== origScopedPlaybook
          ) {
            fullDraft.latestPlaybook = scopedDraft.latestPlaybook;
          }

          const nextOfferOrder = dedupeOrder(scopedDraft.offerOrder);
          const offerOrderChanged = !arraysEqual(manifestSummary.offerOrder, nextOfferOrder);
          let offerReplacedOrAdded = false;
          for (const [oid, val] of scopedDraft.offers) {
            if (origOffersById.get(oid) !== val) {
              offerReplacedOrAdded = true;
              finalOfferIds.add(oid);
            }
          }
          if (offerOrderChanged || offerReplacedOrAdded) {
            const nextOffers: StoredOfferRecord[] = [];
            for (const oid of nextOfferOrder) {
              const item = scopedDraft.offers.get(oid) ?? origOffersById.get(oid);
              if (item) nextOffers.push(item);
            }
            fullDraft.offers = nextOffers;
          }

          const nextMaterialOrder = dedupeOrder(scopedDraft.materialOrder);
          const materialOrderChanged = !arraysEqual(manifestSummary.materialOrder, nextMaterialOrder);
          let materialReplacedOrAdded = false;
          for (const [mid, val] of scopedDraft.materials) {
            if (origMaterialsById.get(mid) !== val) {
              materialReplacedOrAdded = true;
              finalMaterialIds.add(mid);
            }
          }
          if (materialOrderChanged || materialReplacedOrAdded) {
            const nextMaterials: MaterialItem[] = [];
            for (const mid of nextMaterialOrder) {
              const item = scopedDraft.materials.get(mid) ?? origMaterialsById.get(mid);
              if (item) nextMaterials.push(item);
            }
            fullDraft.materials = nextMaterials;
          }

          const nextResumeOrder = dedupeOrder(scopedDraft.resumeOrder);
          const resumeOrderChanged = !arraysEqual(manifestSummary.resumeOrder, nextResumeOrder);
          let resumeReplacedOrAdded = false;
          for (const [rid, val] of scopedDraft.generatedResumes) {
            if (origResumesById.get(rid) !== val) {
              resumeReplacedOrAdded = true;
              finalResumeIds.add(rid);
            }
          }
          if (resumeOrderChanged || resumeReplacedOrAdded) {
            const nextResumes: GeneratedResumeRecord[] = [];
            for (const rid of nextResumeOrder) {
              const item = scopedDraft.generatedResumes.get(rid) ?? origResumesById.get(rid);
              if (item) nextResumes.push(item);
            }
            fullDraft.generatedResumes = nextResumes;
          }
        });

        const resultOffers = new Map<string, StoredOfferRecord>();
        for (const o of fullDb.offers) {
          if (finalAllOffers || finalOfferIds.has(o.id)) resultOffers.set(o.id, o);
        }
        const resultMaterials = new Map<string, MaterialItem>();
        for (const m of fullDb.materials) {
          if (finalAllMaterials || finalMaterialIds.has(m.id)) resultMaterials.set(m.id, m);
        }
        const resultResumes = new Map<string, GeneratedResumeRecord>();
        for (const r of fullDb.generatedResumes) {
          if (finalAllResumes || finalResumeIds.has(r.id)) resultResumes.set(r.id, r);
        }
        const latestSnap = getStoreSnapshotForDb(fullDb) as InternalStoreSnapshot | undefined;
        return {
          profileUpdatedAt: fullDb.profile.updatedAt,
          updatedAt: latestSnap?.updatedAt ?? Date.now(),
          ...(finalSelectorBranches.has("profile") ? { profile: fullDb.profile } : {}),
          ...(finalSelectorBranches.has("dialog") ? { dialog: fullDb.dialog } : {}),
          ...(finalSelectorBranches.has("latestPlaybook")
            ? { latestPlaybook: fullDb.latestPlaybook }
            : {}),
          offers: resultOffers,
          materials: resultMaterials,
          generatedResumes: resultResumes,
          offerOrder: fullDb.offers.map((o) => o.id),
          materialOrder: fullDb.materials.map((m) => m.id),
          resumeOrder: fullDb.generatedResumes.map((r) => r.id),
        };
      }

      // Partitioned path (either warm full snapshot or cold/stale manifest)
      const warmSnapshot =
        state.kind === "snapshot" ? (state.snapshot as InternalStoreSnapshot) : null;
      const prevManifest: WorkspaceManifest = warmSnapshot
        ? warmSnapshot.partitioned!.manifest
        : (state as Extract<ResolvedStoreReadState, { kind: "partitioned" }>).manifest;
      const preCommitFingerprint = warmSnapshot
        ? warmSnapshot.fingerprint
        : (state as Extract<ResolvedStoreReadState, { kind: "partitioned" }>).fingerprint;
      const manifestSummary = summarizeReadState(state);

      const loaded: {
        profile?: UserProfile;
        dialog?: MentorMessage[];
        latestPlaybook?: BatchApplyPlaybook | null;
        offers: Map<string, StoredOfferRecord>;
        materials: Map<string, MaterialItem>;
        generatedResumes: Map<string, GeneratedResumeRecord>;
      } = {
        offers: new Map(),
        materials: new Map(),
        generatedResumes: new Map(),
      };

      const knownBlobHashes = new Set<string>(warmSnapshot?.partitioned?.knownBlobHashes);
      let baseProfileUpdatedAt: number;

      if (warmSnapshot) {
        populateSelectorFromSnapshot(warmSnapshot.db, selector, loaded);
        baseProfileUpdatedAt = warmSnapshot.db.profile.updatedAt;
      } else {
        const needProfileTimestamp = prevManifest.profileUpdatedAt === undefined;
        const { fetchedProfileUpdatedAt } = await fetchSelectorFromPartitioned(
          id,
          prevManifest,
          selector,
          loaded,
          { needProfileTimestamp, knownBlobHashes },
        );
        baseProfileUpdatedAt =
          loaded.profile?.updatedAt ??
          fetchedProfileUpdatedAt ??
          prevManifest.profileUpdatedAt ??
          prevManifest.updatedAt;
      }

      // Optional second-phase key resolution (e.g. dynamic resume.sourceOfferId)
      if (options?.resolveExtraScope) {
        const previewDraft: ScopedMutationDraft = {
          manifest: manifestSummary,
          profileUpdatedAt: baseProfileUpdatedAt,
          ...(loaded.profile !== undefined ? { profile: loaded.profile } : {}),
          ...(loaded.dialog !== undefined ? { dialog: loaded.dialog } : {}),
          ...(loaded.latestPlaybook !== undefined ? { latestPlaybook: loaded.latestPlaybook } : {}),
          offers: loaded.offers,
          materials: loaded.materials,
          generatedResumes: loaded.generatedResumes,
          offerOrder: [...prevManifest.offerOrder],
          materialOrder: [...prevManifest.materialOrder],
          resumeOrder: [...prevManifest.resumeOrder],
        };
        const extraSelector = options.resolveExtraScope(previewDraft);
        if (extraSelector) {
          if (warmSnapshot) {
            populateSelectorFromSnapshot(warmSnapshot.db, extraSelector, loaded);
          } else {
            await fetchSelectorFromPartitioned(id, prevManifest, extraSelector, loaded, {
              knownBlobHashes,
            });
          }
        }
      }

      // Snapshot original references and wrap in COW drafts
      const origProfile = loaded.profile;
      const origDialog = loaded.dialog;
      const origPlaybook = loaded.latestPlaybook;
      const origOffers = new Map(loaded.offers);
      const origMaterials = new Map(loaded.materials);
      const origResumes = new Map(loaded.generatedResumes);

      const draftOffers = new Map<string, StoredOfferRecord>();
      for (const [k, v] of origOffers) draftOffers.set(k, createCowDraft(v));
      const draftMaterials = new Map<string, MaterialItem>();
      for (const [k, v] of origMaterials) draftMaterials.set(k, createCowDraft(v));
      const draftResumes = new Map<string, GeneratedResumeRecord>();
      for (const [k, v] of origResumes) draftResumes.set(k, createCowDraft(v));

      const scopedDraft: ScopedMutationDraft = {
        manifest: manifestSummary,
        profileUpdatedAt: baseProfileUpdatedAt,
        ...(origProfile !== undefined ? { profile: createCowDraft(origProfile) } : {}),
        ...(origDialog !== undefined ? { dialog: createCowDraft(origDialog) } : {}),
        ...(origPlaybook !== undefined
          ? { latestPlaybook: origPlaybook ? createCowDraft(origPlaybook) : null }
          : {}),
        offers: draftOffers,
        materials: draftMaterials,
        generatedResumes: draftResumes,
        offerOrder: [...prevManifest.offerOrder],
        materialOrder: [...prevManifest.materialOrder],
        resumeOrder: [...prevManifest.resumeOrder],
      };

      mutator(scopedDraft);

      const now = Date.now();

      // Finalize singleton branches
      let nextProfile: UserProfile | undefined =
        scopedDraft.profile !== undefined ? finalizeCowDraft(scopedDraft.profile) : origProfile;
      const profileModified = nextProfile !== undefined && nextProfile !== origProfile;
      let nextProfileUpdatedAt = baseProfileUpdatedAt;

      if (profileModified && nextProfile) {
        const sanitizedProfile = sanitizeProfile(nextProfile);
        const { completeness, missingSlots } = computeProfileCompleteness(sanitizedProfile);
        sanitizedProfile.completeness = completeness;
        sanitizedProfile.missingSlots = missingSlots;
        sanitizedProfile.updatedAt = now;
        nextProfile = sanitizedProfile;
        nextProfileUpdatedAt = now;
      }

      const nextDialog: MentorMessage[] | undefined =
        scopedDraft.dialog !== undefined ? finalizeCowDraft(scopedDraft.dialog) : origDialog;
      const dialogModified = nextDialog !== undefined && nextDialog !== origDialog;

      const nextPlaybook: BatchApplyPlaybook | null | undefined =
        scopedDraft.latestPlaybook !== undefined
          ? scopedDraft.latestPlaybook
            ? finalizeCowDraft(scopedDraft.latestPlaybook)
            : null
          : origPlaybook;
      const playbookModified =
        scopedDraft.latestPlaybook !== undefined && nextPlaybook !== origPlaybook;

      // Finalize collections and detect modified/inserted entities
      const nextOfferOrder = dedupeOrder(scopedDraft.offerOrder);
      const nextOfferOrderSet = new Set(nextOfferOrder);
      const nextOffers = new Map<string, StoredOfferRecord>();
      const modifiedOfferIds = new Set<string>();
      for (const [oid, val] of scopedDraft.offers) {
        if (!nextOfferOrderSet.has(oid)) continue;
        const finalized = finalizeCowDraft(val);
        nextOffers.set(oid, finalized);
        if (finalized !== origOffers.get(oid)) {
          modifiedOfferIds.add(oid);
        }
      }

      const nextMaterialOrder = dedupeOrder(scopedDraft.materialOrder);
      const nextMaterialOrderSet = new Set(nextMaterialOrder);
      const nextMaterials = new Map<string, MaterialItem>();
      const modifiedMaterialIds = new Set<string>();
      for (const [mid, val] of scopedDraft.materials) {
        if (!nextMaterialOrderSet.has(mid)) continue;
        const finalized = finalizeCowDraft(val);
        nextMaterials.set(mid, finalized);
        if (finalized !== origMaterials.get(mid)) {
          modifiedMaterialIds.add(mid);
        }
      }

      const nextResumeOrder = dedupeOrder(scopedDraft.resumeOrder);
      const nextResumeOrderSet = new Set(nextResumeOrder);
      const nextResumes = new Map<string, GeneratedResumeRecord>();
      const modifiedResumeIds = new Set<string>();
      for (const [rid, val] of scopedDraft.generatedResumes) {
        if (!nextResumeOrderSet.has(rid)) continue;
        const finalized = finalizeCowDraft(val);
        nextResumes.set(rid, finalized);
        if (finalized !== origResumes.get(rid)) {
          modifiedResumeIds.add(rid);
        }
      }

      // Domain normalization on modified entities / branches
      const avatarChanged =
        profileModified && nextProfile?.avatarUrl !== origProfile?.avatarUrl;
      if (
        nextProfile?.avatarUrl &&
        nextMaterials.size > 0 &&
        (modifiedMaterialIds.size > 0 || avatarChanged)
      ) {
        const matEntries = [...nextMaterials.values()];
        const normalizedMats = normalizeMaterials(
          matEntries,
          nextProfile.avatarUrl,
          warmSnapshot?.partitioned?.blobHashByValue,
        );
        if (normalizedMats !== matEntries) {
          for (let i = 0; i < normalizedMats.length; i++) {
            const norm = normalizedMats[i]!;
            if (norm !== matEntries[i]) {
              nextMaterials.set(norm.id, norm);
              modifiedMaterialIds.add(norm.id);
            }
          }
        }
      }

      for (const rid of modifiedResumeIds) {
        const res = nextResumes.get(rid);
        if (!res) continue;
        const strippedHtml = stripInlinedAvatarHtml(res.html);
        if (strippedHtml !== res.html) {
          nextResumes.set(rid, { ...res, html: strippedHtml });
        }
      }

      for (const oid of modifiedOfferIds) {
        const offer = nextOffers.get(oid);
        if (!offer?.tailoredResume?.html) continue;
        const strippedHtml = stripInlinedAvatarHtml(offer.tailoredResume.html);
        if (strippedHtml !== offer.tailoredResume.html) {
          nextOffers.set(oid, {
            ...offer,
            tailoredResume: { ...offer.tailoredResume, html: strippedHtml },
          });
        }
      }

      const offerOrderChanged = !arraysEqual(prevManifest.offerOrder, nextOfferOrder);
      const materialOrderChanged = !arraysEqual(prevManifest.materialOrder, nextMaterialOrder);
      const resumeOrderChanged = !arraysEqual(prevManifest.resumeOrder, nextResumeOrder);

      const hasAnyChange =
        profileModified ||
        dialogModified ||
        playbookModified ||
        modifiedOfferIds.size > 0 ||
        modifiedMaterialIds.size > 0 ||
        modifiedResumeIds.size > 0 ||
        offerOrderChanged ||
        materialOrderChanged ||
        resumeOrderChanged;

      if (!hasAnyChange) {
        return {
          profileUpdatedAt: nextProfileUpdatedAt,
          updatedAt: prevManifest.updatedAt,
          ...(nextProfile !== undefined ? { profile: nextProfile } : {}),
          ...(nextDialog !== undefined ? { dialog: nextDialog } : {}),
          ...(nextPlaybook !== undefined ? { latestPlaybook: nextPlaybook } : {}),
          offers: nextOffers,
          materials: nextMaterials,
          generatedResumes: nextResumes,
          offerOrder: nextOfferOrder,
          materialOrder: nextMaterialOrder,
          resumeOrder: nextResumeOrder,
        };
      }

      // Build targeted delta
      const prevPart = warmSnapshot?.partitioned;
      const blobCache = new Map(prevPart?.blobCache);
      const blobHashByValue = new Map(prevPart?.blobHashByValue);
      const collector: BlobWriteCollector = {
        blobCache,
        blobHashByValue,
        knownBlobHashes,
        pendingByHash: new Map(),
      };

      const puts: Array<{ key: string; value: string }> = [];
      const deletes: string[] = [];

      let profileRev = prevManifest.branches.profile;
      let profileJson: string | undefined;
      if (profileModified && nextProfile) {
        profileRev = createRevisionToken();
        profileJson = JSON.stringify(externalizeProfileForStorage(nextProfile, collector));
        puts.push({ key: getBranchKey(id, "profile"), value: profileJson });
      }

      let dialogRev = prevManifest.branches.dialog;
      let dialogJson: string | undefined;
      if (dialogModified && nextDialog !== undefined) {
        dialogRev = createRevisionToken();
        dialogJson = JSON.stringify(nextDialog);
        puts.push({ key: getBranchKey(id, "dialog"), value: dialogJson });
      }

      let playbookRev = prevManifest.branches.latestPlaybook;
      let playbookJson: string | undefined;
      if (playbookModified) {
        playbookRev = createRevisionToken();
        playbookJson = JSON.stringify(nextPlaybook ?? null);
        puts.push({ key: getBranchKey(id, "latestPlaybook"), value: playbookJson });
      }

      const nextOfferRevs: Record<string, string> =
        modifiedOfferIds.size === 0 && !offerOrderChanged
          ? prevManifest.offerRevs
          : { ...prevManifest.offerRevs };
      const putOfferJson = new Map<string, string>();
      for (const oid of modifiedOfferIds) {
        const offer = nextOffers.get(oid);
        if (!offer) continue;
        const json = JSON.stringify(externalizeOfferForStorage(offer, collector));
        nextOfferRevs[oid] = createRevisionToken();
        putOfferJson.set(oid, json);
        puts.push({ key: getOfferKey(id, oid), value: json });
      }
      if (offerOrderChanged) {
        for (const oldId of prevManifest.offerOrder) {
          if (!nextOfferOrderSet.has(oldId)) {
            delete nextOfferRevs[oldId];
            deletes.push(getOfferKey(id, oldId));
          }
        }
      }

      const nextMaterialRevs: Record<string, string> =
        modifiedMaterialIds.size === 0 && !materialOrderChanged
          ? prevManifest.materialRevs
          : { ...prevManifest.materialRevs };
      const putMaterialJson = new Map<string, string>();
      for (const mid of modifiedMaterialIds) {
        const mat = nextMaterials.get(mid);
        if (!mat) continue;
        const json = JSON.stringify(externalizeMaterialForStorage(mat, collector));
        nextMaterialRevs[mid] = createRevisionToken();
        putMaterialJson.set(mid, json);
        puts.push({ key: getMaterialKey(id, mid), value: json });
      }
      if (materialOrderChanged) {
        for (const oldId of prevManifest.materialOrder) {
          if (!nextMaterialOrderSet.has(oldId)) {
            delete nextMaterialRevs[oldId];
            deletes.push(getMaterialKey(id, oldId));
          }
        }
      }

      const nextResumeRevs: Record<string, string> =
        modifiedResumeIds.size === 0 && !resumeOrderChanged
          ? prevManifest.resumeRevs
          : { ...prevManifest.resumeRevs };
      const putResumeJson = new Map<string, string>();
      for (const rid of modifiedResumeIds) {
        const res = nextResumes.get(rid);
        if (!res) continue;
        const json = JSON.stringify(res);
        nextResumeRevs[rid] = createRevisionToken();
        putResumeJson.set(rid, json);
        puts.push({ key: getResumeKey(id, rid), value: json });
      }
      if (resumeOrderChanged) {
        for (const oldId of prevManifest.resumeOrder) {
          if (!nextResumeOrderSet.has(oldId)) {
            delete nextResumeRevs[oldId];
            deletes.push(getResumeKey(id, oldId));
          }
        }
      }

      const blobs: Array<{ key: string; value: string }> = [];
      for (const [hash, value] of collector.pendingByHash) {
        blobs.push({ key: getBlobKey(id, hash), value });
        knownBlobHashes.add(hash);
      }

      // Maintain PR #74 lean index keys (offers-index.json & resumes-index.json) so
      // scoped mutations never erase or desynchronize scoped-read fast paths.
      let offersIndexChanged = offerOrderChanged;
      if (!offersIndexChanged && modifiedOfferIds.size > 0) {
        for (const oid of modifiedOfferIds) {
          const orig = origOffers.get(oid);
          const next = nextOffers.get(oid);
          if (!orig || !next) {
            offersIndexChanged = true;
            break;
          }
          if (
            JSON.stringify(projectClientOffer(orig, { includeBody: false })) !==
            JSON.stringify(projectClientOffer(next, { includeBody: false }))
          ) {
            offersIndexChanged = true;
            break;
          }
        }
      }

      let resumesIndexChanged = resumeOrderChanged;
      if (!resumesIndexChanged && modifiedResumeIds.size > 0) {
        for (const rid of modifiedResumeIds) {
          const orig = origResumes.get(rid);
          const next = nextResumes.get(rid);
          if (!orig || !next) {
            resumesIndexChanged = true;
            break;
          }
          if (
            JSON.stringify(projectClientResume(orig, { includeBody: false })) !==
            JSON.stringify(projectClientResume(next, { includeBody: false }))
          ) {
            resumesIndexChanged = true;
            break;
          }
        }
      }

      const canUseWarmLists = Boolean(warmSnapshot && prevPart);
      let precomputedWarmOffers: StoredOfferRecord[] | undefined;
      let precomputedWarmOfferJson: Map<string, string> | undefined;
      let precomputedWarmResumes: GeneratedResumeRecord[] | undefined;
      let precomputedWarmResumeJson: Map<string, string> | undefined;

      if (canUseWarmLists && (modifiedOfferIds.size > 0 || offerOrderChanged)) {
        const prevOfferById = new Map(warmSnapshot!.db.offers.map((o) => [o.id, o]));
        precomputedWarmOffers = [];
        precomputedWarmOfferJson = new Map();
        for (const oid of nextOfferOrder) {
          const item = nextOffers.get(oid) ?? prevOfferById.get(oid);
          if (item) precomputedWarmOffers.push(item);
          const json = putOfferJson.get(oid) ?? prevPart!.offerJson.get(oid);
          if (json !== undefined) precomputedWarmOfferJson.set(oid, json);
        }
      }

      if (canUseWarmLists && (modifiedResumeIds.size > 0 || resumeOrderChanged)) {
        const prevResById = new Map(warmSnapshot!.db.generatedResumes.map((r) => [r.id, r]));
        precomputedWarmResumes = [];
        precomputedWarmResumeJson = new Map();
        for (const rid of nextResumeOrder) {
          const item = nextResumes.get(rid) ?? prevResById.get(rid);
          if (item) precomputedWarmResumes.push(item);
          const json = putResumeJson.get(rid) ?? prevPart!.resumeJson.get(rid);
          if (json !== undefined) precomputedWarmResumeJson.set(rid, json);
        }
      }

      const allNextOffersLoaded = nextOfferOrder.every((oid) => nextOffers.has(oid));
      const allNextResumesLoaded = nextResumeOrder.every((rid) => nextResumes.has(rid));
      const offersIndexKey = getOffersIndexKey(id);
      const resumesIndexKey = getResumesIndexKey(id);

      const coldIndexKeysToFetch: string[] = [];
      if (
        offersIndexChanged &&
        !canUseWarmLists &&
        nextOfferOrder.length > 0 &&
        !allNextOffersLoaded &&
        prevManifest.offersIndex
      ) {
        coldIndexKeysToFetch.push(offersIndexKey);
      }
      if (
        resumesIndexChanged &&
        !canUseWarmLists &&
        nextResumeOrder.length > 0 &&
        !allNextResumesLoaded &&
        prevManifest.resumesIndex
      ) {
        coldIndexKeysToFetch.push(resumesIndexKey);
      }
      const fetchedColdIndexes =
        coldIndexKeysToFetch.length > 0 ? await fetchKeys(id, coldIndexKeysToFetch) : new Map();

      let nextOffersIndexRev: string | undefined = prevManifest.offersIndex;
      let nextOffersIndexJson: string | undefined = prevPart?.offersIndexJson;
      if (offersIndexChanged) {
        if (canUseWarmLists) {
          const orderedOffers = precomputedWarmOffers ?? warmSnapshot!.db.offers;
          const builtJson = JSON.stringify(
            orderedOffers.map((o) => projectClientOffer(o, { includeBody: false })),
          );
          if (prevManifest.offersIndex && prevPart?.offersIndexJson === builtJson) {
            nextOffersIndexRev = prevManifest.offersIndex;
            nextOffersIndexJson = prevPart.offersIndexJson;
          } else {
            nextOffersIndexRev = createRevisionToken();
            nextOffersIndexJson = builtJson;
            puts.push({ key: offersIndexKey, value: builtJson });
          }
        } else if (nextOfferOrder.length === 0) {
          const builtJson = "[]";
          nextOffersIndexRev = createRevisionToken();
          nextOffersIndexJson = builtJson;
          puts.push({ key: offersIndexKey, value: builtJson });
        } else if (allNextOffersLoaded) {
          const builtJson = JSON.stringify(
            nextOfferOrder.map((oid) =>
              projectClientOffer(nextOffers.get(oid)!, { includeBody: false }),
            ),
          );
          nextOffersIndexRev = createRevisionToken();
          nextOffersIndexJson = builtJson;
          puts.push({ key: offersIndexKey, value: builtJson });
        } else {
          let rebuiltJson: string | null = null;
          const existingIndexEntry = fetchedColdIndexes.get(offersIndexKey);
          if (existingIndexEntry) {
            try {
              const parsed = JSON.parse(existingIndexEntry.text) as unknown;
              if (isIndexSyncedWithOrder<ClientOfferRecord>(parsed, prevManifest.offerOrder)) {
                const byId = new Map<string, ClientOfferRecord>(parsed.map((o) => [o.id, o]));
                for (const oid of modifiedOfferIds) {
                  const updated = nextOffers.get(oid);
                  if (updated) {
                    byId.set(oid, projectClientOffer(updated, { includeBody: false }));
                  }
                }
                const nextList: ClientOfferRecord[] = [];
                let complete = true;
                for (const oid of nextOfferOrder) {
                  const entry = byId.get(oid);
                  if (!entry) {
                    complete = false;
                    break;
                  }
                  nextList.push(entry);
                }
                if (complete) {
                  rebuiltJson = JSON.stringify(nextList);
                }
              }
            } catch {
              rebuiltJson = null;
            }
          }
          if (rebuiltJson !== null) {
            nextOffersIndexRev = createRevisionToken();
            nextOffersIndexJson = rebuiltJson;
            puts.push({ key: offersIndexKey, value: rebuiltJson });
          } else {
            nextOffersIndexRev = undefined;
            nextOffersIndexJson = undefined;
            if (prevManifest.offersIndex) {
              deletes.push(offersIndexKey);
            }
          }
        }
      }

      let nextResumesIndexRev: string | undefined = prevManifest.resumesIndex;
      let nextResumesIndexJson: string | undefined = prevPart?.resumesIndexJson;
      if (resumesIndexChanged) {
        if (canUseWarmLists) {
          const orderedResumes = precomputedWarmResumes ?? warmSnapshot!.db.generatedResumes;
          const builtJson = JSON.stringify(
            orderedResumes.map((r) => projectClientResume(r, { includeBody: false })),
          );
          if (prevManifest.resumesIndex && prevPart?.resumesIndexJson === builtJson) {
            nextResumesIndexRev = prevManifest.resumesIndex;
            nextResumesIndexJson = prevPart.resumesIndexJson;
          } else {
            nextResumesIndexRev = createRevisionToken();
            nextResumesIndexJson = builtJson;
            puts.push({ key: resumesIndexKey, value: builtJson });
          }
        } else if (nextResumeOrder.length === 0) {
          const builtJson = "[]";
          nextResumesIndexRev = createRevisionToken();
          nextResumesIndexJson = builtJson;
          puts.push({ key: resumesIndexKey, value: builtJson });
        } else if (allNextResumesLoaded) {
          const builtJson = JSON.stringify(
            nextResumeOrder.map((rid) =>
              projectClientResume(nextResumes.get(rid)!, { includeBody: false }),
            ),
          );
          nextResumesIndexRev = createRevisionToken();
          nextResumesIndexJson = builtJson;
          puts.push({ key: resumesIndexKey, value: builtJson });
        } else {
          let rebuiltJson: string | null = null;
          const existingIndexEntry = fetchedColdIndexes.get(resumesIndexKey);
          if (existingIndexEntry) {
            try {
              const parsed = JSON.parse(existingIndexEntry.text) as unknown;
              if (
                isIndexSyncedWithOrder<ClientGeneratedResumeRecord>(
                  parsed,
                  prevManifest.resumeOrder,
                )
              ) {
                const byId = new Map<string, ClientGeneratedResumeRecord>(
                  parsed.map((r) => [r.id, r]),
                );
                for (const rid of modifiedResumeIds) {
                  const updated = nextResumes.get(rid);
                  if (updated) {
                    byId.set(rid, projectClientResume(updated, { includeBody: false }));
                  }
                }
                const nextList: ClientGeneratedResumeRecord[] = [];
                let complete = true;
                for (const rid of nextResumeOrder) {
                  const entry = byId.get(rid);
                  if (!entry) {
                    complete = false;
                    break;
                  }
                  nextList.push(entry);
                }
                if (complete) {
                  rebuiltJson = JSON.stringify(nextList);
                }
              }
            } catch {
              rebuiltJson = null;
            }
          }
          if (rebuiltJson !== null) {
            nextResumesIndexRev = createRevisionToken();
            nextResumesIndexJson = rebuiltJson;
            puts.push({ key: resumesIndexKey, value: rebuiltJson });
          } else {
            nextResumesIndexRev = undefined;
            nextResumesIndexJson = undefined;
            if (prevManifest.resumesIndex) {
              deletes.push(resumesIndexKey);
            }
          }
        }
      }

      const nextManifest: WorkspaceManifest = {
        version: 2,
        updatedAt: now,
        profileUpdatedAt: nextProfileUpdatedAt,
        branches: {
          profile: profileRev,
          dialog: dialogRev,
          latestPlaybook: playbookRev,
        },
        offerOrder: nextOfferOrder,
        offerRevs: nextOfferRevs,
        materialOrder: nextMaterialOrder,
        materialRevs: nextMaterialRevs,
        resumeOrder: nextResumeOrder,
        resumeRevs: nextResumeRevs,
        ...(nextResumesIndexRev ? { resumesIndex: nextResumesIndexRev } : {}),
        ...(nextOffersIndexRev ? { offersIndex: nextOffersIndexRev } : {}),
      };
      const manifestJson = JSON.stringify(nextManifest);

      const writeGeneration = getWorkspaceCache(id).cacheGeneration;
      const nextFingerprint = await persistPartitioned(
        id,
        {
          manifestJson,
          puts,
          blobs,
          deletes,
          partitioned: {
            manifest: nextManifest,
            branchJson: {
              profile: profileJson ?? "",
              dialog: dialogJson ?? "",
              latestPlaybook: playbookJson ?? "",
            },
            offerJson: putOfferJson,
            materialJson: putMaterialJson,
            resumeJson: putResumeJson,
            resumesIndexJson: nextResumesIndexJson,
            offersIndexJson: nextOffersIndexJson,
            blobCache,
            blobHashByValue,
            knownBlobHashes,
          },
        },
        { expectedEtag: preCommitFingerprint },
      );

      if (nextFingerprint === null) continue;

      // Update warm full snapshot in place ONLY if it matched the pre-commit ETag.
      // Never store a partial snapshot in wsCache.snapshot.
      const latestCache = getWorkspaceCache(id);
      if (
        warmSnapshot &&
        prevPart &&
        latestCache.snapshot === warmSnapshot &&
        warmSnapshot.fingerprint === preCommitFingerprint &&
        latestCache.cacheGeneration === writeGeneration
      ) {
        const prevDb = warmSnapshot.db;

        const nextFullOffers = precomputedWarmOffers ?? prevDb.offers;
        const nextFullOfferJson = precomputedWarmOfferJson ?? prevPart.offerJson;

        let nextFullMaterials = prevDb.materials;
        let nextFullMaterialJson = prevPart.materialJson;
        if (modifiedMaterialIds.size > 0 || materialOrderChanged) {
          const prevMatById = new Map(prevDb.materials.map((m) => [m.id, m]));
          nextFullMaterials = [];
          nextFullMaterialJson = new Map();
          for (const mid of nextMaterialOrder) {
            const item = nextMaterials.get(mid) ?? prevMatById.get(mid);
            if (item) nextFullMaterials.push(item);
            const json = putMaterialJson.get(mid) ?? prevPart.materialJson.get(mid);
            if (json !== undefined) nextFullMaterialJson.set(mid, json);
          }
        }

        const nextFullResumes = precomputedWarmResumes ?? prevDb.generatedResumes;
        const nextFullResumeJson = precomputedWarmResumeJson ?? prevPart.resumeJson;

        const nextFullDb: OfferHuntDatabase = {
          profile: profileModified && nextProfile ? nextProfile : prevDb.profile,
          materials: nextFullMaterials,
          dialog: dialogModified && nextDialog !== undefined ? nextDialog : prevDb.dialog,
          generatedResumes: nextFullResumes,
          offers: nextFullOffers,
          latestPlaybook: playbookModified ? (nextPlaybook ?? null) : prevDb.latestPlaybook,
        };

        const nextFullSnapshot = createSnapshot(nextFullDb, nextFingerprint, {
          storageFormat: "partitioned",
          updatedAt: now,
          partitioned: {
            manifest: nextManifest,
            branchJson: {
              profile: profileJson ?? prevPart.branchJson.profile,
              dialog: dialogJson ?? prevPart.branchJson.dialog,
              latestPlaybook: playbookJson ?? prevPart.branchJson.latestPlaybook,
            },
            offerJson: nextFullOfferJson,
            materialJson: nextFullMaterialJson,
            resumeJson: nextFullResumeJson,
            resumesIndexJson: nextResumesIndexJson,
            offersIndexJson: nextOffersIndexJson,
            blobCache,
            blobHashByValue,
            knownBlobHashes,
          },
        });
        publishSnapshot(id, nextFullSnapshot, {
          expectedWriteGeneration: writeGeneration,
          isWrite: true,
        });
      } else {
        // Cold isolate or stale snapshot: leave wsCache.snapshot unhydrated/stale and
        // bump generations so any concurrent slower read cannot publish stale data.
        latestCache.cacheGeneration += 1;
        latestCache.snapshotVersion += 1;
        latestCache.lastCheckedAt = 0;
        latestCache.pending = null;
      }

      return {
        profileUpdatedAt: nextProfileUpdatedAt,
        updatedAt: now,
        ...(nextProfile !== undefined ? { profile: nextProfile } : {}),
        ...(nextDialog !== undefined ? { dialog: nextDialog } : {}),
        ...(nextPlaybook !== undefined ? { latestPlaybook: nextPlaybook } : {}),
        offers: nextOffers,
        materials: nextMaterials,
        generatedResumes: nextResumes,
        offerOrder: nextOfferOrder,
        materialOrder: nextMaterialOrder,
        resumeOrder: nextResumeOrder,
      };
    }
    throw new Error("档案正在被其他请求更新，请重试。");
  });
}

export async function deleteStore(workspaceId: string): Promise<OfferHuntDatabase> {
  const id = assertWorkspaceId(workspaceId);
  return runSerializedWrite(id, async () => {
    const writeGeneration = getWorkspaceCache(id).cacheGeneration;
    if (usesR2Storage()) {
      await cfStoreDeletePrefix(getWorkspacePrefix(id));
    } else {
      await rm(getLocalWorkspaceDir(id), { recursive: true, force: true });
    }
    const empty = createEmptyDatabase();
    const snapshot = createSnapshot(empty, "missing", {
      storageFormat: "missing",
      updatedAt: empty.profile.updatedAt,
    });
    getWorkspaceCache(id).blobCache.clear();
    publishSnapshot(id, snapshot, { expectedWriteGeneration: writeGeneration, isWrite: true });
    return snapshot.db;
  });
}
