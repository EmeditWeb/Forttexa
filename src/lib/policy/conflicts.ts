import { normalizeDomain } from "@/lib/policy/domain";
import type { PolicyConfig } from "@/lib/types/domain";

export type PolicyListField = keyof Pick<
  PolicyConfig,
  "allowedDomains" | "blockedDomains" | "allowedTools" | "blockedTools"
>;

/** The rule lists exactly as they are typed in the editor, one entry per line. */
export type PolicyListDraft = Record<PolicyListField, string>;

export interface PolicyConflictOccurrence {
  field: PolicyListField;
  /** Zero-based line in the field, counting blank lines, so it matches what the operator sees. */
  row: number;
  /** The entry as typed, without surrounding whitespace. */
  value: string;
}

export interface PolicyListConflict {
  kind: "domain" | "tool";
  /** The identity both lists share: a normalized domain or an exact tool name. */
  value: string;
  allowed: PolicyConflictOccurrence[];
  blocked: PolicyConflictOccurrence[];
}

function collectOccurrences(
  text: string,
  field: PolicyListField,
  identify: (value: string) => string | null,
): Map<string, PolicyConflictOccurrence[]> {
  const byIdentity = new Map<string, PolicyConflictOccurrence[]>();

  text.split("\n").forEach((line, row) => {
    const value = line.trim();
    const identity = value ? identify(value) : null;
    if (identity === null) return;

    const occurrences = byIdentity.get(identity) ?? [];
    occurrences.push({ field, row, value });
    byIdentity.set(identity, occurrences);
  });

  return byIdentity;
}

/**
 * Entries that appear in both the allow and the block list of a draft.
 *
 * Advisory only: it never changes the draft or how the server enforces it.
 * Malformed domains have no normalized form and are left to the validate route.
 * Tool names are compared exactly because the engine matches them that way.
 */
export function findPolicyConflicts(draft: PolicyListDraft): PolicyListConflict[] {
  const pairs = [
    { kind: "domain", allow: "allowedDomains", block: "blockedDomains", identify: normalizeDomain },
    { kind: "tool", allow: "allowedTools", block: "blockedTools", identify: (value: string) => value },
  ] as const;

  return pairs.flatMap(({ kind, allow, block, identify }) => {
    const allowed = collectOccurrences(draft[allow], allow, identify);
    const blocked = collectOccurrences(draft[block], block, identify);

    return [...allowed].flatMap(([value, occurrences]): PolicyListConflict[] => {
      const opposing = blocked.get(value);
      return opposing ? [{ kind, value, allowed: occurrences, blocked: opposing }] : [];
    });
  });
}

/** Remove one line and leave every other line, including repeats, as typed. */
export function removePolicyRow(text: string, row: number): string {
  return text
    .split("\n")
    .filter((_, index) => index !== row)
    .join("\n");
}

/** Character range of a line, used to select it in the field. */
export function policyRowRange(text: string, row: number): { start: number; end: number } {
  const lines = text.split("\n");
  const start = lines.slice(0, row).reduce((offset, line) => offset + line.length + 1, 0);
  return { start, end: start + (lines[row]?.length ?? 0) };
}
