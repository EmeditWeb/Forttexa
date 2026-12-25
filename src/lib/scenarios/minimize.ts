import { simulatePolicyChange } from "@/lib/decision/simulate";
import {
  DuplicateRuleError,
  validateNoDuplicateRules,
} from "@/lib/policy/engine";
import { policyConfigSchema } from "@/lib/validation/schemas";
import type {
  AgentAction,
  DailyUsage,
  DecisionResult,
  DecisionType,
  PolicyConfig,
  Scenario,
} from "@/lib/types/domain";

/**
 * Deterministic, bounded minimization of a failing scenario/policy fixture.
 *
 * A scenario is reduced by removing one policy rule-list entry at a time and
 * keeping the removal only when the shared simulator still reproduces the
 * target decision (and trigger, when one is required). Candidate policies are
 * validated before they are evaluated, so a reduction can never produce a
 * policy the rest of the application would reject.
 *
 * The reducer is offline: it never persists policy or usage and never builds or
 * submits a Stellar transaction. Only `simulatePolicyChange` is called.
 */

/** Policy lists a reduction may remove entries from. */
export const REDUCIBLE_POLICY_LISTS = [
  "allowedDomains",
  "blockedDomains",
  "allowedTools",
  "blockedTools",
  "memoRequiredDestinations",
] as const;

export type ReduciblePolicyList = (typeof REDUCIBLE_POLICY_LISTS)[number];

/** Policy fields that must survive every reduction unchanged. */
export const MANDATORY_POLICY_FIELDS = [
  "allowedDomains",
  "blockedDomains",
  "allowedTools",
  "blockedTools",
  "perTxCapXLM",
  "dailyCapXLM",
  "maxToolCallsPerDay",
  "riskThreshold",
] as const;

export type MandatoryPolicyField = (typeof MANDATORY_POLICY_FIELDS)[number];

/** Scenario action fields that must survive every reduction unchanged. */
export const MANDATORY_SCENARIO_FIELDS = [
  "id",
  "name",
  "kind",
  "target",
  "domain",
  "amountXLM",
] as const;

export type MandatoryScenarioField = (typeof MANDATORY_SCENARIO_FIELDS)[number];

export const DEFAULT_MAX_REDUCTION_EVALUATIONS = 200;
export const MAX_REDUCTION_EVALUATIONS = 1000;

/** Raised when minimization inputs are malformed. */
export class MinimizationInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MinimizationInputError";
  }
}

/** The decision outcome and optional trigger a reduction must preserve. */
export interface MinimizationTarget {
  decision: DecisionType;
  /** Policy trigger code that must still be present, e.g. DAILY_CAP_EXCEEDED. */
  triggerCode?: string;
}

/** One policy entry removed from its original position. */
export interface RemovedPolicyEntry {
  field: ReduciblePolicyList;
  value: string;
  /** Zero-based index in the ORIGINAL policy list. */
  originalIndex: number;
}

export type ReductionCandidateValidation =
  | { valid: true; policy: PolicyConfig }
  | { valid: false; errors: string[] };

export interface PolicyMinimizationReport {
  scenarioId: string;
  scenarioTitle: string;
  target: MinimizationTarget;
  /** True when the original policy already produces the target outcome. */
  reproducible: boolean;
  originalDecision: DecisionType;
  minimizedDecision: DecisionType;
  originalTriggerCodes: string[];
  minimizedTriggerCodes: string[];
  originalPolicy: PolicyConfig;
  /** Reduced policy, or the original when the target does not reproduce. */
  minimizedPolicy: PolicyConfig;
  removedEntries: RemovedPolicyEntry[];
  /** Simulator evaluations spent, including the reproducibility check. */
  evaluations: number;
  maxEvaluations: number;
  /** True when the reducer stopped because the evaluation budget ran out. */
  budgetExhausted: boolean;
  /** Candidates rejected by validation; these never reach the simulator. */
  rejectedCandidates: number;
  retainedMandatoryFields: {
    policy: MandatoryPolicyField[];
    scenario: MandatoryScenarioField[];
  };
}

/**
 * Candidate validation reuses the application policy schema, with the
 * wall-clock window optional so deterministic offline policies (which remove
 * `allowedHours`) remain valid.
 */
const minimizationPolicySchema = policyConfigSchema.extend({
  allowedHours: policyConfigSchema.shape.allowedHours.optional(),
});

/**
 * Validate a candidate policy before it is evaluated. Rule identity is checked
 * with the shared duplicate guard, then the full policy schema decides shape,
 * required non-empty lists, and exact cap amounts.
 */
export function validateReductionCandidate(
  policy: PolicyConfig,
): ReductionCandidateValidation {
  try {
    validateNoDuplicateRules(policy);
  } catch (error) {
    if (error instanceof DuplicateRuleError) {
      return { valid: false, errors: [error.message] };
    }
    throw error;
  }

  const parsed = minimizationPolicySchema.safeParse(policy);
  if (!parsed.success) {
    return {
      valid: false,
      errors: parsed.error.issues.map(
        (issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`,
      ),
    };
  }

  return { valid: true, policy: parsed.data as PolicyConfig };
}

/** Validate the scenario action whose mandatory fields must be retained. */
export function validateScenarioFixture(scenario: {
  id: string;
  action: AgentAction;
}): string[] {
  const errors: string[] = [];
  const { action } = scenario;

  if (!scenario.id.trim()) errors.push("scenario.id must be non-empty.");
  if (!action.id.trim()) errors.push("scenario.action.id must be non-empty.");
  if (!action.name.trim()) errors.push("scenario.action.name must be non-empty.");
  if (!action.kind) errors.push("scenario.action.kind must be set.");
  if (!action.target.trim()) errors.push("scenario.action.target must be non-empty.");
  if (!action.domain.trim()) errors.push("scenario.action.domain must be non-empty.");
  if (!Number.isFinite(action.amountXLM) || action.amountXLM < 0) {
    errors.push("scenario.action.amountXLM must be a finite, non-negative number.");
  }

  return errors;
}

function copyPolicy(policy: PolicyConfig): PolicyConfig {
  return {
    ...policy,
    allowedDomains: [...policy.allowedDomains],
    blockedDomains: [...policy.blockedDomains],
    allowedTools: [...policy.allowedTools],
    blockedTools: [...policy.blockedTools],
    ...(policy.memoRequiredDestinations
      ? { memoRequiredDestinations: [...policy.memoRequiredDestinations] }
      : {}),
    ...(policy.allowedHours ? { allowedHours: { ...policy.allowedHours } } : {}),
  };
}

function resolveMaxEvaluations(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_MAX_REDUCTION_EVALUATIONS;
  }
  if (!Number.isFinite(value)) {
    throw new MinimizationInputError("maxEvaluations must be a finite number.");
  }
  return Math.max(
    1,
    Math.min(Math.floor(value), MAX_REDUCTION_EVALUATIONS),
  );
}

function assertValidTarget(target: MinimizationTarget): void {
  const decisions: DecisionType[] = [
    "APPROVE",
    "WARN",
    "REQUIRE_APPROVAL",
    "BLOCK",
  ];
  if (!decisions.includes(target.decision)) {
    throw new MinimizationInputError(
      `target.decision must be one of ${decisions.join(", ")}.`,
    );
  }
  if (target.triggerCode !== undefined && target.triggerCode.trim() === "") {
    throw new MinimizationInputError(
      "target.triggerCode must be non-empty when provided.",
    );
  }
}

function matchesTarget(
  result: DecisionResult,
  target: MinimizationTarget,
): boolean {
  if (result.decision !== target.decision) return false;
  if (!target.triggerCode) return true;
  return result.triggeredPolicies.some(
    (trigger) => trigger.code === target.triggerCode,
  );
}

interface TrackedEntry {
  value: string;
  originalIndex: number;
}

type TrackedLists = Record<ReduciblePolicyList, TrackedEntry[]>;

function trackPolicyLists(policy: PolicyConfig): TrackedLists {
  return {
    allowedDomains: policy.allowedDomains.map((value, originalIndex) => ({
      value,
      originalIndex,
    })),
    blockedDomains: policy.blockedDomains.map((value, originalIndex) => ({
      value,
      originalIndex,
    })),
    allowedTools: policy.allowedTools.map((value, originalIndex) => ({
      value,
      originalIndex,
    })),
    blockedTools: policy.blockedTools.map((value, originalIndex) => ({
      value,
      originalIndex,
    })),
    memoRequiredDestinations: (policy.memoRequiredDestinations ?? []).map(
      (value, originalIndex) => ({ value, originalIndex }),
    ),
  };
}

function listsToPolicy(base: PolicyConfig, lists: TrackedLists): PolicyConfig {
  const policy: PolicyConfig = {
    ...base,
    allowedDomains: lists.allowedDomains.map((entry) => entry.value),
    blockedDomains: lists.blockedDomains.map((entry) => entry.value),
    allowedTools: lists.allowedTools.map((entry) => entry.value),
    blockedTools: lists.blockedTools.map((entry) => entry.value),
  };

  // Preserve an omitted optional list when the original policy omitted it.
  if (
    base.memoRequiredDestinations !== undefined ||
    lists.memoRequiredDestinations.length > 0
  ) {
    policy.memoRequiredDestinations = lists.memoRequiredDestinations.map(
      (entry) => entry.value,
    );
  }

  return policy;
}

function withoutEntry(
  lists: TrackedLists,
  field: ReduciblePolicyList,
  index: number,
): TrackedLists {
  return {
    ...lists,
    [field]: lists[field].filter((_, entryIndex) => entryIndex !== index),
  };
}

async function evaluateCandidate(params: {
  originalPolicy: PolicyConfig;
  candidatePolicy: PolicyConfig;
  scenario: { id: string; title?: string; action: AgentAction };
  usage: DailyUsage;
}): Promise<DecisionResult> {
  const { originalPolicy, candidatePolicy, scenario, usage } = params;

  const report = await simulatePolicyChange({
    currentPolicy: originalPolicy,
    proposedPolicy: candidatePolicy,
    cases: [
      {
        id: `minimize:${scenario.id}`,
        label: scenario.title ?? scenario.id,
        source: "scenario",
        action: scenario.action,
      },
    ],
    usage,
  });

  return report.cases[0]!.proposed;
}

/**
 * Minimize a scenario/policy pair while preserving the target decision and,
 * when supplied, the target policy trigger.
 *
 * Reductions are attempted in a fixed order (policy field order, then original
 * list order) and the scan restarts after every accepted removal, so the result
 * is a deterministic 1-minimal reduction for the supplied budget.
 */
export async function minimizeScenarioPolicy(params: {
  scenario: Pick<Scenario, "id" | "action"> & { title?: string };
  policy: PolicyConfig;
  usage: DailyUsage;
  target: MinimizationTarget;
  maxEvaluations?: number;
}): Promise<PolicyMinimizationReport> {
  const { scenario, policy, usage, target } = params;
  const maxEvaluations = resolveMaxEvaluations(params.maxEvaluations);

  assertValidTarget(target);
  const scenarioErrors = validateScenarioFixture(scenario);
  if (scenarioErrors.length > 0) {
    throw new MinimizationInputError(
      `Scenario fixture is invalid: ${scenarioErrors.join(" ")}`,
    );
  }

  const originalPolicy = copyPolicy(policy);
  const basePolicy: PolicyConfig = copyPolicy(originalPolicy);
  let lists = trackPolicyLists(originalPolicy);
  let minimizedPolicy = listsToPolicy(basePolicy, lists);

  let evaluations = 1;
  const originalResult = await evaluateCandidate({
    originalPolicy,
    candidatePolicy: minimizedPolicy,
    scenario,
    usage,
  });
  let lastResult = originalResult;

  if (!matchesTarget(originalResult, target)) {
    return {
      scenarioId: scenario.id,
      scenarioTitle: scenario.title ?? scenario.id,
      target,
      reproducible: false,
      originalDecision: originalResult.decision,
      minimizedDecision: originalResult.decision,
      originalTriggerCodes: originalResult.triggeredPolicies.map(
        (trigger) => trigger.code,
      ),
      minimizedTriggerCodes: originalResult.triggeredPolicies.map(
        (trigger) => trigger.code,
      ),
      originalPolicy,
      minimizedPolicy: copyPolicy(originalPolicy),
      removedEntries: [],
      evaluations,
      maxEvaluations,
      budgetExhausted: false,
      rejectedCandidates: 0,
      retainedMandatoryFields: {
        policy: [...MANDATORY_POLICY_FIELDS],
        scenario: [...MANDATORY_SCENARIO_FIELDS],
      },
    };
  }

  const removedEntries: RemovedPolicyEntry[] = [];
  let rejectedCandidates = 0;
  let budgetExhausted = false;
  let improved = true;

  scan: while (improved) {
    improved = false;

    for (const field of REDUCIBLE_POLICY_LISTS) {
      for (let index = 0; index < lists[field].length; index += 1) {
        const candidateLists = withoutEntry(lists, field, index);
        const candidatePolicy = listsToPolicy(basePolicy, candidateLists);
        const validation = validateReductionCandidate(candidatePolicy);

        if (!validation.valid) {
          rejectedCandidates += 1;
          continue;
        }

        if (evaluations >= maxEvaluations) {
          budgetExhausted = true;
          break scan;
        }

        evaluations += 1;
        const result = await evaluateCandidate({
          originalPolicy,
          candidatePolicy: validation.policy,
          scenario,
          usage,
        });

        if (!matchesTarget(result, target)) {
          continue;
        }

        const removed = lists[field][index]!;
        removedEntries.push({
          field,
          value: removed.value,
          originalIndex: removed.originalIndex,
        });
        lists = candidateLists;
        minimizedPolicy = candidatePolicy;
        lastResult = result;
        improved = true;
        break;
      }

      if (improved) break;
    }
  }

  return {
    scenarioId: scenario.id,
    scenarioTitle: scenario.title ?? scenario.id,
    target,
    reproducible: true,
    originalDecision: originalResult.decision,
    minimizedDecision: lastResult.decision,
    originalTriggerCodes: originalResult.triggeredPolicies.map(
      (trigger) => trigger.code,
    ),
    minimizedTriggerCodes: lastResult.triggeredPolicies.map(
      (trigger) => trigger.code,
    ),
    originalPolicy,
    minimizedPolicy,
    removedEntries,
    evaluations,
    maxEvaluations,
    budgetExhausted,
    rejectedCandidates,
    retainedMandatoryFields: {
      policy: [...MANDATORY_POLICY_FIELDS],
      scenario: [...MANDATORY_SCENARIO_FIELDS],
    },
  };
}

/**
 * Convenience wrapper for a seed-style regression fixture: the target is the
 * decision the fixture declares as expected.
 */
export async function minimizeScenarioFixture(params: {
  scenario: Scenario;
  policy: PolicyConfig;
  usage: DailyUsage;
  triggerCode?: string;
  maxEvaluations?: number;
}): Promise<PolicyMinimizationReport> {
  return minimizeScenarioPolicy({
    scenario: params.scenario,
    policy: params.policy,
    usage: params.usage,
    target: {
      decision: params.scenario.expectedDecision,
      ...(params.triggerCode ? { triggerCode: params.triggerCode } : {}),
    },
    ...(params.maxEvaluations !== undefined
      ? { maxEvaluations: params.maxEvaluations }
      : {}),
  });
}

/** Human-readable report used by the developer command and docs. */
export function formatMinimizationReport(
  report: PolicyMinimizationReport,
): string {
  const lines: string[] = [
    "Fortexa scenario policy minimizer",
    "",
    `Scenario: ${report.scenarioId} (${report.scenarioTitle})`,
    `Target: ${report.target.decision}${
      report.target.triggerCode ? ` via ${report.target.triggerCode}` : ""
    }`,
  ];

  if (!report.reproducible) {
    lines.push(
      `Reproduced: no - the original policy produced ${report.originalDecision}, not ${report.target.decision}.`,
      "Removed policy entries: none",
      `Evaluations: ${report.evaluations} of ${report.maxEvaluations} (budget exhausted: no)`,
      "Minimized policy: unchanged",
    );
    return lines.join("\n");
  }

  lines.push(
    "Reproduced: yes",
    `Original decision: ${report.originalDecision}`,
    `Minimized decision: ${report.minimizedDecision}`,
    `Minimized triggers: ${
      report.minimizedTriggerCodes.length > 0
        ? report.minimizedTriggerCodes.join(", ")
        : "none"
    }`,
    `Evaluations: ${report.evaluations} of ${report.maxEvaluations} (budget exhausted: ${
      report.budgetExhausted ? "yes" : "no"
    })`,
  );

  if (report.removedEntries.length === 0) {
    lines.push("Removed policy entries: none");
  } else {
    lines.push(
      `Removed policy entries (${report.removedEntries.length}, by original index):`,
    );
    for (const entry of report.removedEntries) {
      lines.push(
        `  ${entry.field}[${entry.originalIndex}] = ${JSON.stringify(entry.value)}`,
      );
    }
  }

  lines.push(
    `Retained mandatory fields: policy (${report.retainedMandatoryFields.policy.join(
      ", ",
    )}); scenario (${report.retainedMandatoryFields.scenario.join(", ")})`,
    `Rejected candidates: ${report.rejectedCandidates}`,
    "Minimized policy:",
    JSON.stringify(report.minimizedPolicy, null, 2),
  );

  return lines.join("\n");
}
