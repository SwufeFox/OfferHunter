import type { OfferHuntDatabase, OfferStage, UserProfile } from "@/lib/storage/db";

export type StoreMutationPatch =
  | { action: "update_offer"; id: string; stage?: OfferStage; notes?: string; updatedAt: number }
  | { action: "delete_offer"; id: string }
  | { action: "delete_generated_resume"; id: string }
  | { action: "clear_dialog" }
  | { action: "profile"; profile: UserProfile };

export interface StoreMutationResult {
  patch: StoreMutationPatch;
  updatedAt: number;
}

export function applyStoreMutation(
  store: OfferHuntDatabase,
  result: StoreMutationResult,
): OfferHuntDatabase {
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
  }

  return { ...next, profile: { ...next.profile, updatedAt } };
}
