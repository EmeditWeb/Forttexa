import { z } from "zod";

import { parseStoredPolicy } from "@/lib/policy/migrations";
import { DuplicateRuleError, validateNoDuplicateRules } from "@/lib/policy/engine";
import type { PolicyConfig } from "@/lib/types/domain";
import { policyConfigSchema } from "@/lib/validation/schemas";
import { SUPPORTED_POLICY_EXPORT_FIELDS, findSensitivePaths } from "@/lib/settings/save-safety";

const ruleLists = ["allowedDomains", "blockedDomains", "allowedTools", "blockedTools"] as const;

const exportEnvelopeSchema = z.strictObject({
  format: z.literal("fortexa-policy-export"),
  active: z.literal(true),
  version: z.number().int().positive(),
  policy: z.record(z.string(), z.unknown()),
});

export type PolicyExport = {
  format: "fortexa-policy-export";
  active: true;
  version: number;
  policy: PolicyConfig;
};

export const POLICY_IMPORT_SECTIONS = [
  "allowedDomains",
  "blockedDomains",
  "allowedTools",
  "blockedTools",
] as const;

export type PolicyImportSection = typeof POLICY_IMPORT_SECTIONS[number];

export type PolicySectionPreview = {
  section: PolicyImportSection;
  status: "added" | "replaced" | "untouched";
  added: string[];
  replaced: string[];
  untouched: string[];
};

export type PolicyImportPreview = {
  mergedPolicy: PolicyConfig;
  sections: PolicySectionPreview[];
  conflicts: string[];
};

export type PolicyImportValidation =
  | { ok: true; policy: PolicyConfig }
  | { ok: false; errors: string[] };

export function policyImportSections(): readonly PolicyImportSection[] {
  return POLICY_IMPORT_SECTIONS;
}

/** Merge only the chosen rule groups; unselected groups come from the active editor policy. */
export function mergePolicyImportSections(
  activePolicy: PolicyConfig,
  importedPolicy: PolicyConfig,
  sections: readonly PolicyImportSection[],
): PolicyConfig {
  const merged = structuredClone(activePolicy);
  for (const section of new Set(sections)) {
    if (POLICY_IMPORT_SECTIONS.includes(section)) {
      merged[section] = [...importedPolicy[section]];
    }
  }
  return merged;
}

function crossSectionConflicts(policy: PolicyConfig): string[] {
  const conflicts: string[] = [];
  const allowedDomains = new Set(policy.allowedDomains.map((value) => value.trim().toLowerCase()));
  for (const value of policy.blockedDomains) {
    const normalized = value.trim().toLowerCase();
    if (allowedDomains.has(normalized)) {
      conflicts.push(`Domain "${value}" is both allowed and blocked.`);
    }
  }
  const allowedTools = new Set(policy.allowedTools);
  for (const value of policy.blockedTools) {
    if (allowedTools.has(value)) {
      conflicts.push(`Tool "${value}" is both allowed and blocked.`);
    }
  }
  return conflicts;
}

/** Validate the complete merged policy and explain cross-section conflicts. */
export function validateMergedPolicyImport(
  activePolicy: PolicyConfig,
  importedPolicy: PolicyConfig,
  sections: readonly PolicyImportSection[],
): PolicyImportValidation {
  if (sections.length === 0) {
    return { ok: false, errors: ["Select at least one policy rule group."] };
  }
  const unknown = [...sections].filter((section) => !POLICY_IMPORT_SECTIONS.includes(section));
  if (unknown.length > 0) {
    return { ok: false, errors: [`Unknown policy section: ${unknown.join(", ")}`] };
  }

  const merged = mergePolicyImportSections(activePolicy, importedPolicy, sections);
  const schema = policyConfigSchema.safeParse(merged);
  if (!schema.success) {
    return {
      ok: false,
      errors: schema.error.issues.map((issue) => `${issue.path.join(".") || "policy"}: ${issue.message}`),
    };
  }

  const validatedPolicy = schema.data as PolicyConfig;
  try {
    validateNoDuplicateRules(validatedPolicy);
  } catch (error) {
    if (error instanceof DuplicateRuleError) {
      return { ok: false, errors: [error.message] };
    }
    throw error;
  }

  const conflicts = crossSectionConflicts(validatedPolicy);
  if (conflicts.length > 0) {
    return { ok: false, errors: conflicts };
  }
  return { ok: true, policy: schema.data as PolicyConfig };
}

/** Produce a section-by-section preview of values added, replaced, or untouched. */
export function previewPolicyImportSections(
  activePolicy: PolicyConfig,
  importedPolicy: PolicyConfig,
  sections: readonly PolicyImportSection[],
): PolicyImportPreview {
  const selected = new Set(sections);
  const previews: PolicySectionPreview[] = [];
  for (const section of POLICY_IMPORT_SECTIONS) {
    if (!selected.has(section)) continue;
    const current = activePolicy[section];
    const incoming = importedPolicy[section];
    const oldSet = new Set(current);
    const newSet = new Set(incoming);
    const added = incoming.filter((value) => !oldSet.has(value));
    const removed = current.filter((value) => !newSet.has(value));
    const untouched = incoming.filter((value) => oldSet.has(value));
    previews.push({
      section,
      status: current.length === incoming.length &&
        current.every((value, index) => value === incoming[index])
        ? "untouched"
        : "replaced",
      added,
      replaced: removed,
      untouched,
    });
  }
  const mergedPolicy = mergePolicyImportSections(activePolicy, importedPolicy, sections);
  return {
    mergedPolicy,
    sections: previews,
    conflicts: crossSectionConflicts(mergedPolicy),
  };
}

export function exportPolicyDocument(policy: PolicyConfig, version: number): PolicyExport {
  return { format: "fortexa-policy-export", active: true, version, policy };
}

export function parsePolicyImport(raw: unknown):
  | { ok: true; document: PolicyExport }
  | { ok: false; error: string } {
  const envelope = exportEnvelopeSchema.safeParse(raw);
  if (!envelope.success) {
    return { ok: false, error: "Invalid policy export format or version." };
  }

  const unknownKeys = Object.keys(envelope.data.policy).filter(
    (key) => !(SUPPORTED_POLICY_EXPORT_FIELDS as readonly string[]).includes(key),
  );
  if (unknownKeys.length > 0) {
    return { ok: false, error: `Unknown policy export key(s): ${unknownKeys.sort().join(", ")}` };
  }
  if (findSensitivePaths(envelope.data.policy).sensitive) {
    return { ok: false, error: "Policy export contains a sensitive field." };
  }

  const parsed = parseStoredPolicy(envelope.data.policy);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error };
  }

  // Migration may fill optional settings, but must never alter rule identity or order.
  for (const field of ruleLists) {
    const original = envelope.data.policy[field];
    if (!Array.isArray(original) ||
        original.length !== parsed.policy[field].length ||
        original.some((id, index) => id !== parsed.policy[field][index])) {
      return { ok: false, error: `Migration changed ${field} rule identifiers or order.` };
    }
  }

  return {
    ok: true,
    document: exportPolicyDocument(parsed.policy, envelope.data.version),
  };
}

export function policyImportMatchesActive(document: PolicyExport, active: {
  policy: PolicyConfig;
  version: number;
}): string | null {
  if (document.version !== active.version) {
    return `Policy version differs from the active export (v${active.version}).`;
  }

  for (const field of ruleLists) {
    const imported = document.policy[field];
    const current = active.policy[field];
    if (imported.length !== current.length || imported.some((id, index) => id !== current[index])) {
      return `${field} rule identifiers or order differ from the active policy.`;
    }
  }

  return null;
}
