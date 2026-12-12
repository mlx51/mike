// skills serialization — implementation behind the module facade.
import { createHash } from "node:crypto";
import type { SkillPromptRevision } from "@mike/contracts";
import { type LegacyCatalogSkill } from "../../lib/skillCatalog";
import { skillNameFromSkillMd } from "./skills.name";
import { type ProjectRole } from "../../lib/permissions";
import { OpenSourceSubmissionSummary, SkillType, SkillRecord, SkillMetadata, DEFAULT_SKILL_CONTRIBUTOR, DEFAULT_SKILL_LANGUAGE, DEFAULT_SKILL_PRACTICE, DEFAULT_SKILL_JURISDICTIONS, SkillContributor } from "./skills.types";

export function withSkillAccess<T extends object>(
  skill: T,
  access: {
    role: ProjectRole;
    allowEdit: boolean;
    allowPublish: boolean;
    isOwner: boolean;
    sharedByName?: string | null;
  },
) {
  return {
    ...skill,
    access_role: access.role,
    allow_edit: access.allowEdit,
    allow_publish: access.allowPublish,
    is_owner: access.isOwner,
    shared_by_name: access.sharedByName ?? null,
  };
}

export function withOpenSourceSubmission<T extends object>(
  skill: T,
  submission: OpenSourceSubmissionSummary | null,
) {
  return {
    ...skill,
    open_source_submission: submission,
  };
}

export function withSystemSkillAccess(skill: LegacyCatalogSkill) {
  return withSkillAccess(skill, {
    role: "viewer",
    allowEdit: false,
    allowPublish: false,
    isOwner: false,
  });
}

export function skillTypeFrom(value: unknown): SkillType {
  return value === "tabular" ? "tabular" : "assistant";
}

export function metadataFromSkillRecord(
  skill: SkillRecord,
): SkillMetadata {
  const type = skillTypeFrom(skill.type);
  return {
    name: skillNameFromSkillMd(skill.prompt_md),
    title: skill.title ?? "",
    description: null,
    type,
    contributors: normalizeContributors(skill.contributors) ?? [
      DEFAULT_SKILL_CONTRIBUTOR,
    ],
    language: skill.language ?? DEFAULT_SKILL_LANGUAGE,
    version: skill.version ?? null,
    practice: skill.practice ?? DEFAULT_SKILL_PRACTICE,
    jurisdictions: skill.jurisdictions ?? DEFAULT_SKILL_JURISDICTIONS,
  };
}

// Both overview RPCs project prompt_md but have a fixed result type without
// prompt_revision_id. Derive the public token from the very same snapshot the
// editor sees, including for legacy rows. A UUID guards the actual SQL write.
export function skillPromptRevision(
  skill: SkillRecord,
): Required<SkillPromptRevision>["prompt_revision"] {
  return createHash("sha256")
    .update(JSON.stringify([skill.id, skill.prompt_md ?? null]))
    .digest("hex");
}

// Exported for the skill-addons import route, whose 201 body must match
// GET /skills/:id. Hand-rebuilding that shape there had already drifted on
// metadata.name, contributors, version and is_default.
export function withDatabaseSkill(skill: SkillRecord) {
  const {
    title: _title,
    type: _type,
    contributors: _contributors,
    language: _language,
    version: _version,
    practice: _practice,
    jurisdictions: _jurisdictions,
    prompt_revision_id: _promptRevisionId,
    prompt_md,
    ...rest
  } = skill;
  return {
    ...rest,
    metadata: metadataFromSkillRecord(skill),
    skill_md: prompt_md ?? null,
    prompt_revision: skillPromptRevision(skill),
    is_system: false,
  };
}

export function withDatabaseSkillSummary(skill: SkillRecord) {
  return {
    ...withDatabaseSkill(skill),
    // List pages only need metadata. The detail route loads the full content.
    skill_md: null,
    columns_config: null,
  };
}

export function normalizeOptionalString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

export function normalizeJurisdictions(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const items = value
    .map((item) => normalizeOptionalString(item))
    .filter((item): item is string => !!item);
  return items.length > 0 ? Array.from(new Set(items)) : null;
}

export function normalizeContributors(value: unknown): SkillContributor[] | null {
  if (!Array.isArray(value)) return null;
  const contributors = value
    .map((item): SkillContributor | null => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const record = item as Record<string, unknown>;
      const name = normalizeOptionalString(record.name);
      if (!name) return null;
      return {
        name,
        organisation: normalizeOptionalString(record.organisation),
        role: normalizeOptionalString(record.role),
        linkedin: normalizeOptionalString(record.linkedin),
      };
    })
    .filter((item): item is SkillContributor => !!item);
  return contributors.length ? contributors : null;
}

export function contributorFromName(name: unknown): SkillContributor {
  return {
    ...DEFAULT_SKILL_CONTRIBUTOR,
    name: normalizeOptionalString(name) ?? DEFAULT_SKILL_CONTRIBUTOR.name,
  };
}
