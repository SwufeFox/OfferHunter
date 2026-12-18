import type { MaterialItem, UserProfile } from "@/lib/storage/db";

/**
 * Serializes UserProfile for LLM prompts with volatile/binary fields stripped
 * (`avatarUrl`, `updatedAt`, `completeness`, `missingSlots`) so KV/prefix cache
 * stays stable across turns and base64 image data never bloats token usage.
 */
export function serializeProfileForLlm(profile: UserProfile): string {
  const clean: Record<string, unknown> = {};
  if (profile.name?.trim()) clean.name = profile.name.trim();
  if (profile.contact?.trim()) clean.contact = profile.contact.trim();
  if (profile.education?.trim()) clean.education = profile.education.trim();
  if (profile.targetRoles?.length) clean.targetRoles = profile.targetRoles;
  if (profile.links?.length) {
    clean.links = profile.links.map(({ label, url }) => ({ label, url }));
  }
  if (profile.skills?.length) clean.skills = profile.skills;
  if (profile.experiences?.length) {
    clean.experiences = profile.experiences.map((exp) => {
      const compact: Record<string, unknown> = {
        id: exp.id,
        company: exp.company,
        role: exp.role,
      };
      if (exp.period) compact.period = exp.period;
      if (exp.projectName) compact.projectName = exp.projectName;
      if (exp.situation) compact.situation = exp.situation;
      if (exp.task) compact.task = exp.task;
      if (exp.action?.length) compact.action = exp.action;
      if (exp.result) compact.result = exp.result;
      if (exp.gaps?.length) compact.gaps = exp.gaps;
      return compact;
    });
  }
  if (profile.facts?.length) {
    clean.facts = profile.facts.map(({ question, answer }) => ({ question, answer }));
  }
  return JSON.stringify(clean);
}

/**
 * Formats enabled materials in stable oldest-first order (append-only prefix)
 * so adding a new material never invalidates the cached prefix of earlier ones.
 */
export function formatMaterialsForLlm(
  materials: MaterialItem[],
  maxCharsPerItem: number,
  includeFormat = false,
): string {
  const ordered = materials
    .filter((m) => m.enabled)
    .slice()
    .sort((a, b) => a.addedAt - b.addedAt || a.id.localeCompare(b.id));

  return ordered
    .map((m, i) => {
      const header = includeFormat
        ? `[素材 ${i + 1} · ${m.name} (${m.format.toUpperCase()})]`
        : `[素材 ${i + 1} · ${m.name}]`;
      return `${header}\n${m.extractedText.slice(0, maxCharsPerItem)}`;
    })
    .join("\n\n");
}
