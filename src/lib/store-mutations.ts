import { AVATAR_PLACEHOLDER, resolveMaterialImageUrl } from "@/lib/avatar-placeholder";
import type {
  ClientGeneratedResumeRecord,
  ClientMaterialItem,
  ClientOfferHuntDatabase,
  ClientOfferRecord,
  MentorMessage,
  OfferStage,
  StoreCounts,
  UserProfile,
} from "@/lib/storage/db";
import type { BatchApplyPlaybook } from "@/lib/types";

export type StoreMutationPatch =
  | { action: "update_offer"; id: string; stage?: OfferStage; notes?: string; updatedAt: number }
  | { action: "delete_offer"; id: string }
  | { action: "delete_generated_resume"; id: string }
  | { action: "clear_dialog" }
  | { action: "profile"; profile: UserProfile }
  | { action: "set_avatar"; cleared: boolean; materialId?: string; avatarUrl?: string }
  | {
      action: "reorder_offers";
      stage: OfferStage;
      orderedIds: string[];
      movedOfferId?: string;
      movedUpdatedAt?: number;
    }
  | {
      action: "save_resume_markdown";
      id: string;
      markdown: string;
      html: string;
      sourceOfferId?: string;
      offerUpdatedAt?: number;
    }
  | {
      action: "upsert_generated_resume";
      resume: ClientGeneratedResumeRecord;
      maxResumes?: number;
    }
  | { action: "set_preferences"; preferences: string[] }
  | { action: "toggle_material"; id: string; enabled: boolean }
  | { action: "delete_material"; id: string }
  | {
      action: "add_materials";
      items: ClientMaterialItem[];
      maxMaterials?: number;
      avatarUrl?: string;
    }
  | { action: "upsert_offer"; offer: ClientOfferRecord }
  | {
      action: "tailor_offer";
      offer: ClientOfferRecord;
      linkedResume?: ClientGeneratedResumeRecord;
    }
  | {
      action: "update_resume_design";
      resume: ClientGeneratedResumeRecord;
      linkedOfferId?: string;
      linkedOfferHtml?: string;
      linkedOfferUpdatedAt?: number;
      preferences?: string[];
    }
  | {
      action: "edit_resume";
      resume: ClientGeneratedResumeRecord;
      linkedOffer?: ClientOfferRecord;
      preferences?: string[];
    }
  | { action: "mentor_turn"; profile: UserProfile; dialog: MentorMessage[] }
  | {
      action: "hunt_results";
      upsertedOffers: ClientOfferRecord[];
      totalOffersCount: number;
      latestPlaybook: BatchApplyPlaybook | null;
    };

export interface StoreMutationResult {
  patch: StoreMutationPatch;
  updatedAt: number;
}

export interface StoreMutationClientContext {
  avatarUrl?: string | null;
}

export type StoreUpdater = (
  next: ClientOfferHuntDatabase | ((prev: ClientOfferHuntDatabase) => ClientOfferHuntDatabase),
) => void;

function readCounts(store: ClientOfferHuntDatabase): StoreCounts {
  return {
    offers: store.counts?.offers ?? store.offers.length,
    generatedResumes: store.counts?.generatedResumes ?? store.generatedResumes.length,
  };
}

function upsertResumeList(
  list: ClientGeneratedResumeRecord[],
  resume: ClientGeneratedResumeRecord,
  maxResumes?: number,
): ClientGeneratedResumeRecord[] {
  const existingIdx = list.findIndex((r) => r.id === resume.id);
  const next =
    existingIdx >= 0
      ? list.map((r, idx) => (idx === existingIdx ? resume : r))
      : [resume, ...list];
  return maxResumes ? next.slice(0, maxResumes) : next;
}

function upsertOfferList(
  list: ClientOfferRecord[],
  offer: ClientOfferRecord,
): ClientOfferRecord[] {
  const existingIdx = list.findIndex((o) => o.id === offer.id);
  if (existingIdx >= 0) {
    return list.map((o, idx) => (idx === existingIdx ? offer : o));
  }
  return [offer, ...list];
}

function mergeHuntOffers(
  existing: ClientOfferRecord[],
  upserted: ClientOfferRecord[],
): ClientOfferRecord[] {
  if (upserted.length === 0) return existing;
  const upsertedById = new Map<string, ClientOfferRecord>();
  for (const offer of upserted) {
    upsertedById.set(offer.id, offer);
  }
  const existingIds = new Set(existing.map((o) => o.id));
  const seenNewIds = new Set<string>();
  const newlyAdded: ClientOfferRecord[] = [];
  for (const offer of upserted) {
    if (!existingIds.has(offer.id) && !seenNewIds.has(offer.id)) {
      seenNewIds.add(offer.id);
      newlyAdded.push(upsertedById.get(offer.id)!);
    }
  }
  const updatedExisting = existing.map((o) => upsertedById.get(o.id) ?? o);
  return [...newlyAdded, ...updatedExisting];
}

export function applyStoreMutation(
  store: ClientOfferHuntDatabase,
  result: StoreMutationResult,
  clientContext?: StoreMutationClientContext,
): ClientOfferHuntDatabase {
  const { patch, updatedAt } = result;
  const prevCounts = readCounts(store);
  let next = store;

  if (patch.action === "update_offer") {
    let changed = false;
    const offers = store.offers.map((offer) => {
      if (offer.id !== patch.id) return offer;
      changed = true;
      return {
        ...offer,
        ...(patch.stage !== undefined ? { stage: patch.stage } : {}),
        ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
        updatedAt: patch.updatedAt,
      };
    });
    if (changed) next = { ...store, offers };
  } else if (patch.action === "delete_offer") {
    const existed = store.offers.some((offer) => offer.id === patch.id);
    const offers = store.offers.filter((offer) => offer.id !== patch.id);
    const offersCount = existed
      ? Math.max(offers.length, prevCounts.offers - 1)
      : store.offers.length === 0
        ? Math.max(0, prevCounts.offers - 1)
        : prevCounts.offers;
    next = {
      ...store,
      offers,
      counts: { ...prevCounts, offers: offersCount },
    };
  } else if (patch.action === "delete_generated_resume") {
    const existed = store.generatedResumes.some((resume) => resume.id === patch.id);
    const generatedResumes = store.generatedResumes.filter((resume) => resume.id !== patch.id);
    const resumesCount = existed
      ? Math.max(generatedResumes.length, prevCounts.generatedResumes - 1)
      : store.generatedResumes.length === 0
        ? Math.max(0, prevCounts.generatedResumes - 1)
        : prevCounts.generatedResumes;
    next = {
      ...store,
      generatedResumes,
      counts: { ...prevCounts, generatedResumes: resumesCount },
    };
  } else if (patch.action === "clear_dialog") {
    next = { ...store, dialog: [] };
  } else if (patch.action === "profile") {
    next = { ...store, profile: { ...patch.profile, updatedAt } };
  } else if (patch.action === "set_avatar") {
    const prevAvatar = store.profile.avatarUrl;
    let nextAvatar: string | undefined;
    if (patch.cleared) {
      nextAvatar = undefined;
    } else if (patch.avatarUrl !== undefined && patch.avatarUrl) {
      nextAvatar = patch.avatarUrl;
    } else if (patch.materialId) {
      const target = store.materials.find((m) => m.id === patch.materialId);
      nextAvatar =
        target?.imageUrl ??
        resolveMaterialImageUrl(target?.dataUrl, prevAvatar) ??
        clientContext?.avatarUrl ??
        undefined;
    } else if (clientContext?.avatarUrl !== undefined) {
      nextAvatar = clientContext.avatarUrl || undefined;
    } else {
      nextAvatar = prevAvatar;
    }

    const materials = store.materials.map((m) => {
      if (m.dataUrl !== undefined) {
        const resolved = resolveMaterialImageUrl(m.dataUrl, prevAvatar);
        if (resolved) {
          if (nextAvatar && (patch.materialId ? m.id === patch.materialId : resolved === nextAvatar)) {
            return m.dataUrl === AVATAR_PLACEHOLDER && m.isAvatar
              ? m
              : { ...m, dataUrl: AVATAR_PLACEHOLDER, isAvatar: true };
          }
          if (m.dataUrl === AVATAR_PLACEHOLDER && prevAvatar) {
            return { ...m, dataUrl: prevAvatar, isAvatar: false };
          }
        }
      }
      if (!m.hasImage && !m.imageUrl) return m;
      const isNowAvatar = Boolean(
        nextAvatar && (patch.materialId ? m.id === patch.materialId : m.imageUrl === nextAvatar),
      );
      if (Boolean(m.isAvatar) === isNowAvatar) return m;
      return { ...m, isAvatar: isNowAvatar };
    });

    next = {
      ...store,
      profile: {
        ...store.profile,
        avatarUrl: nextAvatar,
        updatedAt,
      },
      materials,
    };
  } else if (patch.action === "reorder_offers") {
    const rankMap = new Map(patch.orderedIds.map((id, idx) => [id, idx]));
    const offers = store.offers.map((offer) => {
      const rank = rankMap.get(offer.id);
      const isMoved = patch.movedOfferId === offer.id;
      if (!isMoved && rank === undefined) return offer;
      return {
        ...offer,
        ...(isMoved
          ? {
              stage: patch.stage,
              ...(patch.movedUpdatedAt !== undefined ? { updatedAt: patch.movedUpdatedAt } : {}),
            }
          : {}),
        ...(rank !== undefined ? { sortOrder: rank } : {}),
      };
    });
    next = { ...store, offers };
  } else if (patch.action === "save_resume_markdown") {
    const generatedResumes = store.generatedResumes.map((rec) =>
      rec.id === patch.id
        ? { ...rec, markdown: patch.markdown, html: patch.html, detailLoaded: true }
        : rec,
    );
    const offers = patch.sourceOfferId
      ? store.offers.map((offer) =>
          offer.id === patch.sourceOfferId
            ? {
                ...offer,
                tailoredResume: {
                  ...offer.tailoredResume,
                  markdown: patch.markdown,
                  html: patch.html,
                },
                detailLoaded: true,
                ...(patch.offerUpdatedAt !== undefined ? { updatedAt: patch.offerUpdatedAt } : {}),
              }
            : offer,
        )
      : store.offers;
    next = { ...store, generatedResumes, offers };
  } else if (patch.action === "upsert_generated_resume") {
    const existed = store.generatedResumes.some((r) => r.id === patch.resume.id);
    const generatedResumes = upsertResumeList(
      store.generatedResumes,
      patch.resume,
      patch.maxResumes,
    );
    const rawCount = existed
      ? Math.max(generatedResumes.length, prevCounts.generatedResumes)
      : Math.max(generatedResumes.length, prevCounts.generatedResumes + 1);
    const generatedResumesCount = patch.maxResumes
      ? Math.min(patch.maxResumes, rawCount)
      : rawCount;
    next = {
      ...store,
      generatedResumes,
      counts: { ...prevCounts, generatedResumes: generatedResumesCount },
    };
  } else if (patch.action === "set_preferences") {
    next = {
      ...store,
      profile: {
        ...store.profile,
        preferences: patch.preferences,
        updatedAt,
      },
    };
  } else if (patch.action === "toggle_material") {
    next = {
      ...store,
      materials: store.materials.map((m) =>
        m.id === patch.id ? { ...m, enabled: patch.enabled } : m,
      ),
    };
  } else if (patch.action === "delete_material") {
    next = {
      ...store,
      materials: store.materials.filter((m) => m.id !== patch.id),
    };
  } else if (patch.action === "add_materials") {
    const merged = [...patch.items, ...store.materials];
    const materials = patch.maxMaterials ? merged.slice(0, patch.maxMaterials) : merged;
    next = {
      ...store,
      materials,
      ...(patch.avatarUrl && !store.profile.avatarUrl
        ? { profile: { ...store.profile, avatarUrl: patch.avatarUrl, updatedAt } }
        : {}),
    };
  } else if (patch.action === "upsert_offer") {
    const existed = store.offers.some((o) => o.id === patch.offer.id);
    const offers = upsertOfferList(store.offers, patch.offer);
    const offersCount = existed
      ? Math.max(offers.length, prevCounts.offers)
      : Math.max(offers.length, prevCounts.offers + 1);
    next = {
      ...store,
      offers,
      counts: { ...prevCounts, offers: offersCount },
    };
  } else if (patch.action === "tailor_offer") {
    const offerExisted = store.offers.some((o) => o.id === patch.offer.id);
    const offers = upsertOfferList(store.offers, patch.offer);
    const offersCount = offerExisted
      ? Math.max(offers.length, prevCounts.offers)
      : Math.max(offers.length, prevCounts.offers + 1);

    let generatedResumes = store.generatedResumes;
    let resumesCount = prevCounts.generatedResumes;
    if (patch.linkedResume) {
      const resumeExisted = store.generatedResumes.some((r) => r.id === patch.linkedResume!.id);
      if (store.generatedResumes.length > 0 || prevCounts.generatedResumes === 0) {
        generatedResumes = upsertResumeList(store.generatedResumes, patch.linkedResume);
      }
      resumesCount = resumeExisted
        ? Math.max(generatedResumes.length, prevCounts.generatedResumes)
        : Math.max(generatedResumes.length, prevCounts.generatedResumes + 1);
    }

    next = {
      ...store,
      offers,
      generatedResumes,
      counts: { offers: offersCount, generatedResumes: resumesCount },
    };
  } else if (patch.action === "update_resume_design") {
    const existed = store.generatedResumes.some((r) => r.id === patch.resume.id);
    const generatedResumes = upsertResumeList(store.generatedResumes, patch.resume);
    const resumesCount = existed
      ? Math.max(generatedResumes.length, prevCounts.generatedResumes)
      : Math.max(generatedResumes.length, prevCounts.generatedResumes + 1);
    const offers =
      patch.linkedOfferId && patch.linkedOfferHtml !== undefined
        ? store.offers.map((offer) =>
            offer.id === patch.linkedOfferId
              ? {
                  ...offer,
                  tailoredResume: {
                    ...offer.tailoredResume,
                    html: patch.linkedOfferHtml!,
                  },
                  ...(patch.linkedOfferUpdatedAt !== undefined
                    ? { updatedAt: patch.linkedOfferUpdatedAt }
                    : {}),
                }
              : offer,
          )
        : store.offers;
    next = {
      ...store,
      generatedResumes,
      offers,
      counts: { ...prevCounts, generatedResumes: resumesCount },
      ...(patch.preferences !== undefined
        ? { profile: { ...store.profile, preferences: patch.preferences, updatedAt } }
        : {}),
    };
  } else if (patch.action === "edit_resume") {
    const existed = store.generatedResumes.some((r) => r.id === patch.resume.id);
    const generatedResumes = upsertResumeList(store.generatedResumes, patch.resume);
    const resumesCount = existed
      ? Math.max(generatedResumes.length, prevCounts.generatedResumes)
      : Math.max(generatedResumes.length, prevCounts.generatedResumes + 1);
    const offers =
      patch.linkedOffer && store.offers.some((o) => o.id === patch.linkedOffer!.id)
        ? upsertOfferList(store.offers, patch.linkedOffer)
        : store.offers;
    next = {
      ...store,
      generatedResumes,
      offers,
      counts: { ...prevCounts, generatedResumes: resumesCount },
      ...(patch.preferences !== undefined
        ? { profile: { ...store.profile, preferences: patch.preferences, updatedAt } }
        : {}),
    };
  } else if (patch.action === "mentor_turn") {
    next = {
      ...store,
      profile: { ...patch.profile, updatedAt },
      dialog: patch.dialog,
    };
  } else if (patch.action === "hunt_results") {
    const offers = mergeHuntOffers(store.offers, patch.upsertedOffers);
    next = {
      ...store,
      offers,
      latestPlaybook: patch.latestPlaybook,
      counts: { ...prevCounts, offers: Math.max(offers.length, patch.totalOffersCount) },
    };
  }

  return next;
}
