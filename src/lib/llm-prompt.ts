import type { MaterialItem, UserProfile } from "@/lib/storage/db";

/**
 * Serializes UserProfile for LLM prompts with volatile/binary fields stripped
 * (`avatarUrl`, `updatedAt`, `completeness`, `missingSlots`) so KV/prefix cache
 * stays stable across turns and base64 image data never bloats token usage.
 */
export function serializeProfileForLlm(profile: UserProfile): string {
  const clean = {
    name: profile.name,
    contact: profile.contact,
    education: profile.education,
    targetRoles: profile.targetRoles,
    links: profile.links.map(({ label, url }) => ({ label, url })),
    skills: profile.skills,
    experiences: profile.experiences,
    facts: profile.facts.map(({ question, answer }) => ({ question, answer })),
  };
  return JSON.stringify(clean, null, 2);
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
