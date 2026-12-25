import type { PolicyConfig } from "@/lib/types/domain";

export const SELECTIVE_RESTORE_LIST_FIELDS = [
  "allowedDomains",
  "blockedDomains",
  "allowedTools",
  "blockedTools",
] as const;

export type SelectiveRestoreListField =
  (typeof SELECTIVE_RESTORE_LIST_FIELDS)[number];

export const SELECTIVE_RESTORE_LIST_LABELS: Record<SelectiveRestoreListField, string> = {
  allowedDomains: "Allowed domains",
  blockedDomains: "Blocked domains",
  allowedTools: "Allowed tools",
  blockedTools: "Blocked tools",
};

function sameStringList(left: string[], right: string[]): boolean {
  return (
    left.length === right.length && left.every((value, index) => value === right[index])
  );
}

/** Lists whose value in the historical policy differs from the current baseline. */
export function changedSelectiveRestoreLists(
  basePolicy: PolicyConfig,
  historicalPolicy: PolicyConfig,
): SelectiveRestoreListField[] {
  return SELECTIVE_RESTORE_LIST_FIELDS.filter(
    (field) =>
      !sameStringList(
        basePolicy[field] ?? [],
        historicalPolicy[field] ?? [],
      ),
  );
}

/**
 * Builds a draft from the current baseline where only the selected rule lists
 * are replaced by their historical values. Inputs are never mutated.
 */
export function buildSelectiveRestoreDraft(params: {
  basePolicy: PolicyConfig;
  historicalPolicy: PolicyConfig;
  selectedLists: readonly SelectiveRestoreListField[];
}): PolicyConfig {
  const { basePolicy, historicalPolicy, selectedLists } = params;
  const selected = new Set<SelectiveRestoreListField>(selectedLists);

  const draft: PolicyConfig = {
    ...basePolicy,
    allowedDomains: [...(basePolicy.allowedDomains ?? [])],
    blockedDomains: [...(basePolicy.blockedDomains ?? [])],
    allowedTools: [...(basePolicy.allowedTools ?? [])],
    blockedTools: [...(basePolicy.blockedTools ?? [])],
  };

  for (const field of SELECTIVE_RESTORE_LIST_FIELDS) {
    if (selected.has(field)) {
      draft[field] = [...(historicalPolicy[field] ?? [])];
    }
  }

  return draft;
}
