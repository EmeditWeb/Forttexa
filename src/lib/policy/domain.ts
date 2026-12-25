import type { PolicyConfig } from "@/lib/types/domain";

export function normalizeDomain(input: string | undefined | null): string | null {
  if (!input) {
    return null;
  }

  let domain = input.trim();

  if (!domain) {
    return null;
  }

  // Try to parse URL-like inputs to extract the hostname
  if (domain.includes("://")) {
    try {
      const url = new URL(domain);
      domain = url.hostname;
    } catch {
      return null;
    }
  }

  // Remove trailing dots
  domain = domain.replace(/\.+$/, "");

  // Convert to lowercase
  domain = domain.toLowerCase();

  // Basic validation: ensure it looks roughly like a domain/hostname
  // - No spaces
  // - Only alphanumeric characters, dots, and hyphens
  // - Starts and ends with alphanumeric character
  const domainRegex = /^[a-z0-9]([a-z0-9-\.]*[a-z0-9])?$/;
  if (!domainRegex.test(domain)) {
    return null;
  }

  return domain;
}

/**
 * The current policy schema version. It is exported from the domain module
 * so that the migration chain, the policy store, and the import UI all agree
 * on what "current" means.
 */
export const CURRENT_POLICY_SCHEMA_VERSION = 1 as const;

/**
 * The rule types that are valid in the current schema. A migration that
 * changes a rule's type silently (i.e. without going through an explicit
 * migration step) is rejected.
 */
export const POLICY_RULE_TYPES = [
  "allow",
  "deny",
  "require_approval",
  "rate_limit",
] as const;

export type PolicyRuleType = (typeof POLICY_RULE_TYPES)[number];

export interface PolicyRule {
  id: string;
  type: PolicyRuleType;
  domain: string;
  enabled: boolean;
  [key: string]: unknown;
}

export interface PolicyDocument {
  version: number;
  rules: PolicyRule[];
  [key: string]: unknown;
}

/**
 * Returns true when the given value is a known policy rule type.
 */
export function isPolicyRuleType(value: unknown): value is PolicyRuleType {
  return (
    typeof value === "string" &&
    (POLICY_RULE_TYPES as readonly string[]).includes(value)
  );
}

/**
 * Validates the shape of a single rule. This is used both by the migration
 * chain and the policy store to ensure they agree on what a valid rule is.
 */
export function isValidPolicyRule(value: unknown): value is PolicyRule {
  if (!value || typeof value !== "object") {
    return false;
  }

  const rule = value as Record<string, unknown>;

  if (typeof rule.id !== "string" || !rule.id) {
    return false;
  }

  if (!isPolicyRuleType(rule.type)) {
    return false;
  }

  if (typeof rule.domain !== "string" || !rule.domain) {
    return false;
  }

  if (typeof rule.enabled !== "boolean") {
    return false;
  }

  return true;
}

/**
 * Validates the shape of a policy document at the current schema version.
 */
export function isValidPolicyDocument(
  value: unknown,
): value is PolicyDocument {
  if (!value || typeof value !== "object") {
    return false;
  }

  const doc = value as Record<string, unknown>;

  if (doc.version !== CURRENT_POLICY_SCHEMA_VERSION) {
    return false;
  }

  if (!Array.isArray(doc.rules)) {
    return false;
  }

  return doc.rules.every((rule) => isValidPolicyRule(rule));
}

/**
 * The mutable rule-list fields of a policy. These are the "destination lists"
 * that bulk editing operates on.
 */
export type RuleListField = "allowedDomains" | "blockedDomains" | "allowedTools" | "blockedTools";

export const RULE_LIST_FIELDS: readonly RuleListField[] = [
  "allowedDomains",
  "blockedDomains",
  "allowedTools",
  "blockedTools",
];

export function isRuleListField(value: unknown): value is RuleListField {
  return typeof value === "string" && (RULE_LIST_FIELDS as readonly string[]).includes(value);
}

/**
 * Canonical form of a destination for a rule-list field. Domains are normalized
 * (hostname, lowercased, trailing dots stripped); tools are trimmed and lowercased.
 * Returns null when the value cannot be canonicalized.
 */
export function canonicalDestination(value: string, field: RuleListField): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  if (field === "allowedDomains" || field === "blockedDomains") {
    return normalizeDomain(trimmed);
  }

  const normalized = trimmed.toLowerCase();
  return normalized || null;
}

/**
 * Bulk edit operations supported across the destination lists.
 */
export type BulkEditOperation = "remove" | "move";

export interface BulkEdit {
  field: RuleListField;
  operation: BulkEditOperation;
  /** Canonical values selected for the edit. Duplicates are collapsed. */
  selections: string[];
  /** Target list for a move operation; required when operation is "move". */
  targetField?: RuleListField;
}

export interface BulkEditConflict {
  value: string;
  field: RuleListField;
  reason: "already-present" | "not-present" | "same-list" | "invalid";
}

export interface BulkEditResult {
  proposed: PolicyConfig;
  valid: boolean;
  conflicts: BulkEditConflict[];
  /** Canonical values that would be applied. */
  applied: string[];
  /** Canonical values that were cleared because they are invalid. */
  dropped: string[];
}

/**
 * Preview a bulk edit without mutating the input policy. Validates the entire
 * proposed change: duplicates that would be created, selections not present in
 * the source list, and illegal move targets are reported as conflicts.
 */
export function previewBulkEdit(policy: PolicyConfig, edit: BulkEdit): BulkEditResult {
  const conflicts: BulkEditConflict[] = [];
  const dropped: string[] = [];
  const applied: string[] = [];

  const source = [...(policy[edit.field] as string[])];
  const presentInSource = new Set<string>();
  for (const value of source) {
    const canon = canonicalDestination(value, edit.field);
    if (canon) presentInSource.add(canon);
  }

  // Keep only selections that exist in the source list, deduplicated by
  // canonical value so case/format variants of the same destination match.
  const seen = new Set<string>();
  const validSelections: string[] = [];
  for (const rawSelection of edit.selections) {
    const canon = canonicalDestination(rawSelection, edit.field);
    if (canon === null) {
      dropped.push(rawSelection);
      conflicts.push({ value: rawSelection, field: edit.field, reason: "not-present" });
      continue;
    }
    if (!presentInSource.has(canon)) {
      dropped.push(canon);
      conflicts.push({ value: canon, field: edit.field, reason: "not-present" });
      continue;
    }
    if (seen.has(canon)) continue;
    seen.add(canon);
    validSelections.push(canon);
  }

  let proposed = { ...policy };

  const removeSet = new Set(validSelections);

  if (edit.operation === "remove") {
    proposed = {
      ...proposed,
      [edit.field]: source.filter(
        (value) => !removeSet.has(canonicalDestination(value, edit.field) ?? ""),
      ),
    };
    applied.push(...validSelections);
  } else if (edit.operation === "move") {
    const target = edit.targetField;
    if (!target || target === edit.field || !isRuleListField(target)) {
      conflicts.push({ value: "", field: edit.field, reason: "same-list" });
      return { proposed, valid: false, conflicts, applied: [], dropped };
    }

    const targetSource = [...(proposed[target] as string[])];
    const presentInTarget = new Set<string>();
    for (const value of targetSource) {
      const canon = canonicalDestination(value, target);
      if (canon) presentInTarget.add(canon);
    }

    // Remove from source.
    proposed = {
      ...proposed,
      [edit.field]: source.filter(
        (value) => !removeSet.has(canonicalDestination(value, edit.field) ?? ""),
      ),
    };

    // Add to target, flagging duplicates as conflicts.
    const toAdd: string[] = [];
    for (const canon of validSelections) {
      if (presentInTarget.has(canon)) {
        dropped.push(canon);
        conflicts.push({ value: canon, field: target, reason: "already-present" });
        continue;
      }
      presentInTarget.add(canon);
      toAdd.push(canon);
    }

    proposed = {
      ...proposed,
      [target]: [...targetSource, ...toAdd],
    };
    applied.push(...toAdd);
  }

  return {
    proposed,
    valid: conflicts.length === 0,
    conflicts,
    applied,
    dropped,
  };
}

/**
 * Apply a bulk edit to a policy, returning a new policy object. Invalid
 * selections are dropped and never applied.
 */
export function applyBulkEdit(policy: PolicyConfig, edit: BulkEdit): PolicyConfig {
  return previewBulkEdit(policy, edit).proposed;
}

/**
 * Return the subset of `selections` that are still present in `policy[field]`,
 * canonicalized. Used to clear invalid selections when the base policy switches.
 */
export function validSelectionsFor(
  policy: PolicyConfig,
  field: RuleListField,
  selections: string[],
): string[] {
  const present = new Set<string>();
  for (const value of policy[field] as string[]) {
    const canon = canonicalDestination(value, field);
    if (canon) present.add(canon);
  }
  return selections.filter((selection) => present.has(selection));
}
