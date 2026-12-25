import { readAmountStroops } from "@/lib/policy/engine";
import type { PolicyConfig } from "@/lib/types/domain";

export const POLICY_MERGE_FIELDS = [
  "allowedDomains",
  "blockedDomains",
  "allowedTools",
  "blockedTools",
  "perTxCapXLM",
  "dailyCapXLM",
  "maxToolCallsPerDay",
  "riskThreshold",
  "allowedHours",
  "memoRequiredDestinations",
] as const satisfies readonly (keyof PolicyConfig)[];

export type PolicyMergeField = (typeof POLICY_MERGE_FIELDS)[number];
export type PolicyMergeChoice = "local" | "server";

export type PolicyMergeConflict = {
  field: PolicyMergeField;
  localValue: unknown;
  serverValue: unknown;
};

export type PolicyMergeResult = {
  policy: PolicyConfig;
  conflicts: PolicyMergeConflict[];
};

export type PolicyMergeChoices = Partial<
  Record<PolicyMergeField, PolicyMergeChoice>
>;

function sameValue(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function setField<Field extends PolicyMergeField>(
  policy: PolicyConfig,
  field: Field,
  value: PolicyConfig[Field],
) {
  policy[field] = value;
}

export function withDerivedCapStroops(policy: PolicyConfig): PolicyConfig {
  const perTxStroops = readAmountStroops(policy.perTxCapXLM);
  const dailyStroops = readAmountStroops(policy.dailyCapXLM);

  return {
    ...policy,
    perTxCapStroops: perTxStroops === null ? undefined : perTxStroops.toString(),
    dailyCapStroops: dailyStroops === null ? undefined : dailyStroops.toString(),
  };
}

export function mergePolicyThreeWay(
  basePolicy: PolicyConfig,
  localPolicy: PolicyConfig,
  serverPolicy: PolicyConfig,
  choices: PolicyMergeChoices = {},
): PolicyMergeResult {
  const policy = { ...serverPolicy };
  const conflicts: PolicyMergeConflict[] = [];

  for (const field of POLICY_MERGE_FIELDS) {
    const baseValue = basePolicy[field];
    const localValue = localPolicy[field];
    const serverValue = serverPolicy[field];
    const localChanged = !sameValue(baseValue, localValue);
    const serverChanged = !sameValue(baseValue, serverValue);

    if (localChanged && !serverChanged) {
      setField(policy, field, localValue);
      continue;
    }

    if (!localChanged || sameValue(localValue, serverValue)) {
      continue;
    }

    conflicts.push({ field, localValue, serverValue });
    if (choices[field] === "local") {
      setField(policy, field, localValue);
    }
  }

  return {
    policy: withDerivedCapStroops(policy),
    conflicts,
  };
}
