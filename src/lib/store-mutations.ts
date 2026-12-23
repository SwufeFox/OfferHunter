import { AVATAR_PLACEHOLDER, resolveMaterialImageUrl } from "@/lib/avatar-placeholder";
import type {
  ClientGeneratedResumeRecord,
  ClientMaterialItem,
  ClientOfferHuntDatabase,
  MentorMessage,
  OfferStage,
  StoredOfferRecord,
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
  | { action: "upsert_offer"; offer: StoredOfferRecord }
  | {
      action: "tailor_offer";
      offer: StoredOfferRecord;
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
      linkedOffer?: StoredOfferRecord;
      preferences?: string[];
    }
  | { action: "mentor_turn"; profile: UserProfile; dialog: MentorMessage[] }
  | {
      action: "hunt_results";
      offers: StoredOfferRecord[];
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
  list: StoredOfferRecord[],
  offer: StoredOfferRecord,
): StoredOfferRecord[] {
  const existingIdx = list.findIndex((o) => o.id === offer.id);
  if (existingIdx >= 0) {
    return list.map((o, idx) => (idx === existingIdx ? offer : o));
  }
  return [offer, ...list];
}

export function applyStoreMutation(
  store: ClientOfferHuntDatabase,
  result: StoreMutationResult,
  clientContext?: StoreMutationClientContext,
): ClientOfferHuntDatabase {
  const { patch, updatedAt } = result;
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
    next = { ...store, offers: store.offers.filter((offer) => offer.id !== patch.id) };
  } else if (patch.action === "delete_generated_resume") {
    next = {
      ...store,
      generatedResumes: store.generatedResumes.filter((resume) => resume.id !== patch.id),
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
    } else if (patch.materialId) {
      const target = store.materials.find((m) => m.id === patch.materialId);
      nextAvatar = resolveMaterialImageUrl(target?.dataUrl, prevAvatar);
    } else if (patch.avatarUrl !== undefined) {
      nextAvatar = patch.avatarUrl || undefined;
    } else if (clientContext?.avatarUrl !== undefined) {
      nextAvatar = clientContext.avatarUrl || undefined;
    } else {
      nextAvatar = prevAvatar;
    }

    const materials = store.materials.map((m) => {
      const resolved = resolveMaterialImageUrl(m.dataUrl, prevAvatar);
      if (!resolved) return m;
      if (nextAvatar && resolved === nextAvatar) {
        return m.dataUrl === AVATAR_PLACEHOLDER ? m : { ...m, dataUrl: AVATAR_PLACEHOLDER };
      }
      if (m.dataUrl === AVATAR_PLACEHOLDER && prevAvatar) {
        return { ...m, dataUrl: prevAvatar };
      }
      return m;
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
        ? { ...rec, markdown: patch.markdown, html: patch.html }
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
                ...(patch.offerUpdatedAt !== undefined ? { updatedAt: patch.offerUpdatedAt } : {}),
              }
            : offer,
        )
      : store.offers;
    next = { ...store, generatedResumes, offers };
  } else if (patch.action === "upsert_generated_resume") {
    next = {
      ...store,
      generatedResumes: upsertResumeList(store.generatedResumes, patch.resume, patch.maxResumes),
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
    next = {
      ...store,
      offers: upsertOfferList(store.offers, patch.offer),
    };
  } else if (patch.action === "tailor_offer") {
    const offers = upsertOfferList(store.offers, patch.offer);
    const generatedResumes = patch.linkedResume
      ? upsertResumeList(store.generatedResumes, patch.linkedResume)
      : store.generatedResumes;
    next = { ...store, offers, generatedResumes };
  } else if (patch.action === "update_resume_design") {
    const generatedResumes = upsertResumeList(store.generatedResumes, patch.resume);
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
      ...(patch.preferences !== undefined
        ? { profile: { ...store.profile, preferences: patch.preferences, updatedAt } }
        : {}),
    };
  } else if (patch.action === "edit_resume") {
    const generatedResumes = upsertResumeList(store.generatedResumes, patch.resume);
    const offers = patch.linkedOffer
      ? upsertOfferList(store.offers, patch.linkedOffer)
      : store.offers;
    next = {
      ...store,
      generatedResumes,
      offers,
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
    next = {
      ...store,
      offers: patch.offers,
      latestPlaybook: patch.latestPlaybook,
    };
  }

  return next;
}
