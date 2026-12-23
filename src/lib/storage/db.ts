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

function shortMediaVersion(value: string): string {
  return createHash("sha1").update(value).digest("base64url").slice(0, 12);
}

export function buildAvatarMediaUrl(avatarUrl?: string | null): string | undefined {
  if (!avatarUrl) return undefined;
  if (avatarUrl.startsWith("/api/store?media=")) return avatarUrl;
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
  if (!profile.avatarUrl || !profile.avatarUrl.startsWith("data:image/")) {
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
    website && website.thumbnail && website.thumbnail.startsWith("data:image/")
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

interface StoreBranchJson {
  profile: string;
  materials: string;
  dialog: string;
  generatedResumes: string;
  offers: string;
  latestPlaybook: string;
}

export interface StoreSnapshot {
  fingerprint: string;
  db: OfferHuntDatabase;
  raw: string;
  readonly body: Buffer;
  etag: string;
  readonly leanBody: Buffer;
  leanEtag: string;
  getScopeBody(scope: StoreScope, selectedId?: string): Buffer;
  getScopeEtag(scope: StoreScope, selectedId?: string): string;
}

interface InternalStoreSnapshot extends StoreSnapshot {
  branchJson?: StoreBranchJson;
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
    const info = await stat(getLocalDbPath(workspaceId), { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw err;
  }
}

function serializeStore(
  db: OfferHuntDatabase,
  prevDb?: OfferHuntDatabase,
  prevBranches?: StoreBranchJson,
): { raw: string; branchJson?: StoreBranchJson } {
  const keys = Object.keys(db);
  if (keys.length !== 6) {
    return { raw: JSON.stringify(db) };
  }
  const profile =
    prevDb && prevBranches && db.profile === prevDb.profile
      ? prevBranches.profile
      : JSON.stringify(db.profile);
  const materials =
    prevDb && prevBranches && db.materials === prevDb.materials
      ? prevBranches.materials
      : JSON.stringify(db.materials);
  const dialog =
    prevDb && prevBranches && db.dialog === prevDb.dialog
      ? prevBranches.dialog
      : JSON.stringify(db.dialog);
  const generatedResumes =
    prevDb && prevBranches && db.generatedResumes === prevDb.generatedResumes
      ? prevBranches.generatedResumes
      : JSON.stringify(db.generatedResumes);
  const offers =
    prevDb && prevBranches && db.offers === prevDb.offers
      ? prevBranches.offers
      : JSON.stringify(db.offers);
  const latestPlaybook =
    prevDb && prevBranches && db.latestPlaybook === prevDb.latestPlaybook
      ? prevBranches.latestPlaybook
      : JSON.stringify(db.latestPlaybook);

  const branchJson: StoreBranchJson = {
    profile,
    materials,
    dialog,
    generatedResumes,
    offers,
    latestPlaybook,
  };
  const raw = `{"profile":${profile},"materials":${materials},"dialog":${dialog},"generatedResumes":${generatedResumes},"offers":${offers},"latestPlaybook":${latestPlaybook}}`;
  return { raw, branchJson };
}

function createSnapshot(
  db: OfferHuntDatabase,
  raw: string,
  fingerprint: string,
  branchJson?: StoreBranchJson,
): InternalStoreSnapshot {
  const frozen = freezeStore(db);
  let cachedBody: Buffer | null = null;
  let cachedLeanBody: Buffer | null = null;
  const cachedScopeBodies = new Map<string, Buffer>();
  const leanEtag = formatWeakEtag(`lean:${fingerprint}`);
  const snapshot: InternalStoreSnapshot = {
    fingerprint,
    db: frozen,
    raw,
    etag: formatWeakEtag(fingerprint),
    leanEtag,
    branchJson,
    get body(): Buffer {
      return (cachedBody ??= Buffer.from(raw, "utf-8"));
    },
    get leanBody(): Buffer {
      return (cachedLeanBody ??= Buffer.from(JSON.stringify(projectLeanStore(frozen)), "utf-8"));
    },
    getScopeEtag(scope: StoreScope, selectedId?: string): string {
      if (scope === "full") return leanEtag;
      const key = selectedId ? `${scope}:${selectedId}:${fingerprint}` : `${scope}:${fingerprint}`;
      return formatWeakEtag(key);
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

function normalizeMaterials(materials: MaterialItem[], avatarUrl?: string): MaterialItem[] {
  if (!avatarUrl || materials.length === 0) return materials;
  let changed = false;
  const next = materials.map((item) => {
    if (item.dataUrl && item.dataUrl === avatarUrl) {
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
    const serialized = serializeStore(db);
    return createSnapshot(db, serialized.raw, fingerprint, serialized.branchJson);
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
  const serialized = serializeStore(db);
  return createSnapshot(db, serialized.raw, fingerprint, serialized.branchJson);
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
    const { raw, branchJson } = serializeStore(normalized);
    const fingerprint = await persistRaw(id, raw);
    if (fingerprint === null) throw new Error("档案正在被其他请求更新，请重试。");
    publishSnapshot(id, createSnapshot(normalized, raw, fingerprint, branchJson));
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
      } else {
        const nextProfile = { ...next.profile, updatedAt: now };
        if (next === current.db) {
          next = { ...next, profile: nextProfile };
        } else {
          next.profile = nextProfile;
        }
      }
      if (
        next.materials !== current.db.materials ||
        next.profile.avatarUrl !== current.db.profile.avatarUrl
      ) {
        const normalizedMaterials = normalizeMaterials(next.materials, next.profile.avatarUrl);
        if (normalizedMaterials !== next.materials) {
          next.materials = normalizedMaterials;
        }
      }
      if (next.generatedResumes !== current.db.generatedResumes) {
        const normalizedResumes = normalizeGeneratedResumes(next.generatedResumes);
        if (normalizedResumes !== next.generatedResumes) {
          next.generatedResumes = normalizedResumes;
        }
      }
      if (next.offers !== current.db.offers) {
        const normalizedOffers = normalizeOffers(next.offers);
        if (normalizedOffers !== next.offers) {
          next.offers = normalizedOffers;
        }
      }
      const currentInternal = current as InternalStoreSnapshot;
      const { raw, branchJson } = serializeStore(next, current.db, currentInternal.branchJson);
      const fingerprint = await persistRaw(id, raw, current.fingerprint);
      if (fingerprint === null) continue;
      const snapshot = createSnapshot(next, raw, fingerprint, branchJson);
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
    const { raw, branchJson } = serializeStore(empty);
    const snapshot = createSnapshot(empty, raw, "missing", branchJson);
    publishSnapshot(id, snapshot);
    return snapshot.db;
  } finally {
    release();
  }
}
