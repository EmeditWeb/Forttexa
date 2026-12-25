import { evaluateDecision, type PaymentComparison } from "@/lib/decision/engine";
import { readCapStroops, readAmountStroops } from "@/lib/policy/engine";
import { demoScenarios } from "@/lib/scenarios/seed";
import { stroopsToXlmString } from "@/lib/stellar/stroops";
import type {
  AgentAction,
  AuditEntry,
  DailyUsage,
  DecisionResult,
  DecisionType,
  PolicyConfig,
  PolicyTrigger,
} from "@/lib/types/domain";

/**
 * Maximum number of recent audit entries pulled into a simulation. Kept small
 * and deterministic so a simulation stays cheap and reviewable.
 */
export const DEFAULT_AUDIT_SAMPLE_SIZE = 5;
export const MAX_AUDIT_SAMPLE_SIZE = 10;

export type SimulationSource = "scenario" | "audit";

/** A single action to evaluate against the current and proposed policies. */
export interface SimulationInputCase {
  id: string;
  label: string;
  source: SimulationSource;
  action: AgentAction;
  /**
   * Optional payment comparison (asset, amount, destination, memo, network).
   * When present it is evaluated through the SAME evaluateDecision function
   * the live /api/decision route uses, so simulate and decide cannot drift.
   * When absent, only action/policy/security checks run (backward compatible).
   */
  payment?: PaymentComparison;
}

/** Current-vs-proposed decision comparison for one action. */
export interface SimulationCaseResult extends SimulationInputCase {
  current: DecisionResult;
  proposed: DecisionResult;
  /** True when the proposed policy reaches a different decision than the current one. */
  changed: boolean;
}

export interface SimulationSummary {
  total: number;
  changed: number;
  currentCounts: Record<DecisionType, number>;
  proposedCounts: Record<DecisionType, number>;
}

export interface SimulationReport {
  cases: SimulationCaseResult[];
  summary: SimulationSummary;
}

/**
 * Request state for a policy simulation.
 *
 * The submitted draft key is kept separate from the live editor draft. A
 * response is only applicable when its request id is still current and the
 * submitted key still matches the live draft.
 */
export type SimulationRequestLifecycle =
  | { status: "idle" }
  | {
      status: "pending";
      requestId: number;
      submittedDraftKey: string;
    }
  | {
      status: "succeeded";
      requestId: number;
      submittedDraftKey: string;
    }
  | {
      status: "failed";
      requestId: number;
      submittedDraftKey: string;
      error: string;
    };

export function beginSimulationRequest(
  requestId: number,
  submittedDraftKey: string,
): SimulationRequestLifecycle {
  return {
    status: "pending",
    requestId,
    submittedDraftKey,
  };
}

export function isSimulationRequestCurrent(
  lifecycle: SimulationRequestLifecycle,
  requestId: number,
  liveDraftKey: string,
): boolean {
  return (
    lifecycle.status === "pending" &&
    lifecycle.requestId === requestId &&
    lifecycle.submittedDraftKey === liveDraftKey
  );
}

function emptyDecisionCounts(): Record<DecisionType, number> {
  return { APPROVE: 0, WARN: 0, REQUIRE_APPROVAL: 0, BLOCK: 0 };
}

/** Build simulation cases from the seeded demo scenarios. */
export function scenarioCases(): SimulationInputCase[] {
  return demoScenarios.map((scenario) => ({
    id: `scenario:${scenario.id}`,
    label: scenario.title,
    source: "scenario",
    action: scenario.action,
  }));
}

/**
 * Build simulation cases from a user's audit history. Entries are expected to
 * arrive most-recent-first; the newest `sampleSize` are used so the sample is
 * deterministic.
 *
 * When an audit entry carries a paymentQuote, it is attached as the case
 * payment so the simulation re-evaluates the exact asset/amount/destination/
 * memo the live decision authorized — same engine, same inputs.
 */
export function auditSampleCases(entries: AuditEntry[], sampleSize: number = DEFAULT_AUDIT_SAMPLE_SIZE): SimulationInputCase[] {
  const size = Math.max(0, Math.min(sampleSize, MAX_AUDIT_SAMPLE_SIZE));
  return entries.slice(0, size).map((entry) => ({
    id: `audit:${entry.id}`,
    label: entry.action.name,
    source: "audit",
    action: entry.action,
    ...(entry.paymentQuote
      ? {
          payment: {
            asset: entry.paymentQuote.asset,
            amount: entry.paymentQuote.amountXLM,
            destination: entry.paymentQuote.destination,
            memo: entry.paymentQuote.memo,
            network: entry.paymentQuote.network,
          } satisfies PaymentComparison,
        }
      : {}),
  }));
}

/**
 * Evaluate every case against both the current and the proposed policy and
 * report how each decision would change.
 *
 * This is a pure read-only computation: it never persists policy and never
 * consumes usage. Each action is evaluated against the same `usage` snapshot so
 * the result is deterministic regardless of evaluation order.
 *
 * Each case runs through the shared evaluateDecision engine (the same function
 * /api/decision uses), including its optional payment comparison. No
 * transaction is built or submitted here.
 */
export async function simulatePolicyChange(params: {
  currentPolicy: PolicyConfig;
  proposedPolicy: PolicyConfig;
  cases: SimulationInputCase[];
  usage: DailyUsage;
}): Promise<SimulationReport> {
  const { currentPolicy, proposedPolicy, cases, usage } = params;

  const results: SimulationCaseResult[] = [];
  const currentCounts = emptyDecisionCounts();
  const proposedCounts = emptyDecisionCounts();

  for (const input of cases) {
    const current = await evaluateDecision(input.action, currentPolicy, usage, input.payment);
    const proposed = await evaluateDecision(input.action, proposedPolicy, usage, input.payment);

    currentCounts[current.decision] += 1;
    proposedCounts[proposed.decision] += 1;

    results.push({
      ...input,
      current,
      proposed,
      changed: current.decision !== proposed.decision,
    });
  }

  return {
    cases: results,
    summary: {
      total: results.length,
      changed: results.filter((result) => result.changed).length,
      currentCounts,
      proposedCounts,
    },
  };
}

/**
 * Compare the active policy against a historical version to preview rollback impact.
 * Pure read-only: reuses the simulation engine with the rollback target as "proposed".
 */
export async function simulatePolicyRollback(params: {
  currentPolicy: PolicyConfig;
  rollbackPolicy: PolicyConfig;
  cases: SimulationInputCase[];
  usage: DailyUsage;
}): Promise<SimulationReport> {
  return simulatePolicyChange({
    currentPolicy: params.currentPolicy,
    proposedPolicy: params.rollbackPolicy,
    cases: params.cases,
    usage: params.usage,
  });
}

export interface SampleCaseVersionResult {
  version: number;
  decision: DecisionType;
  triggeredPolicies: PolicyTrigger[];
}

export interface SampleCaseTransition {
  fromVersion: number;
  toVersion: number;
  decisionChanged: boolean;
  fromDecision: DecisionType;
  toDecision: DecisionType;
  addedTriggerCodes: string[];
  removedTriggerCodes: string[];
}

export async function simulateSampleCase(
  inputCase: SimulationInputCase,
  versionedPolicies: Array<{ version: number; policy: PolicyConfig }>,
  usage: DailyUsage,
): Promise<{
  perVersion: SampleCaseVersionResult[];
  transitions: SampleCaseTransition[];
}> {
  const sorted = [...versionedPolicies].sort((a, b) => a.version - b.version);

  const perVersion: SampleCaseVersionResult[] = [];
  for (const { version, policy } of sorted) {
    const result = await evaluateDecision(inputCase.action, policy, usage);
    perVersion.push({
      version,
      decision: result.decision,
      triggeredPolicies: result.triggeredPolicies,
    });
  }

  const transitions: SampleCaseTransition[] = [];
  for (let i = 1; i < perVersion.length; i++) {
    const prev = perVersion[i - 1];
    const curr = perVersion[i];

    const decisionChanged = prev.decision !== curr.decision;

    const prevTriggerCodes = new Set(prev.triggeredPolicies.map((t) => t.code));
    const currTriggerCodes = new Set(curr.triggeredPolicies.map((t) => t.code));

    const addedTriggers = [...currTriggerCodes].filter((code) => !prevTriggerCodes.has(code));
    const removedTriggers = [...prevTriggerCodes].filter((code) => !currTriggerCodes.has(code));

    transitions.push({
      fromVersion: prev.version,
      toVersion: curr.version,
      decisionChanged,
      fromDecision: prev.decision,
      toDecision: curr.decision,
      addedTriggerCodes: addedTriggers,
      removedTriggerCodes: removedTriggers,
    });
  }

  return { perVersion, transitions };
}

// ── Spending limit boundary cases (issue #94) ────────────────────────────────

export type SpendingLimitBoundaryLimitKind = "perTx" | "dailyRemaining";
export type SpendingLimitBoundaryRelation = "below" | "at" | "above";

export interface SpendingLimitBoundarySource {
  limit: SpendingLimitBoundaryLimitKind;
  relation: SpendingLimitBoundaryRelation;
  /** Limit this source belongs to, in stroops. */
  limitStroops: string;
  /** True when "one stroop below" was clamped to zero (zero headroom). */
  clampedToZero: boolean;
}

export interface SpendingLimitBoundaryCase extends SimulationInputCase {
  amountStroops: string;
  amountXLM: string;
  /** Every limit/relation that produced this exact amount (deduplicated). */
  sources: SpendingLimitBoundarySource[];
  /** True when the remaining daily headroom is zero or negative. */
  zeroHeadroom: boolean;
  /** Expected spending-limit trigger codes for this amount. */
  expectedTriggerCodes: string[];
  /** True when more than one limit/relation produced this exact amount. */
  duplicateBoundary: boolean;
}

export interface SpendingLimitBoundaryLimits {
  perTxCapStroops: string;
  dailyCapStroops: string;
  spentStroops: string;
  remainingDailyStroops: string;
  zeroHeadroom: boolean;
}

export interface SpendingLimitBoundaryReport {
  usage: DailyUsage;
  proposedPolicy: PolicyConfig;
  limits: SpendingLimitBoundaryLimits;
  cases: SpendingLimitBoundaryCase[];
  simulation: SimulationReport;
}

function requireStroops(value: bigint | null, label: string): bigint {
  if (value === null) {
    throw new Error(`${label} is not an exact stroop amount.`);
  }
  return value;
}

function amountToActionNumber(stroops: bigint): number {
  return Number(stroopsToXlmString(stroops));
}

/**
 * Generates one-stroop-below/at/above cases for the proposed per-transaction
 * cap and the remaining daily limit, using a fixed usage snapshot.
 *
 * Amounts are computed as bigint stroops, never floating point. Boundaries are
 * deduplicated by exact amount; overlapping limits stay explicit through the
 * `sources` list. Zero remaining headroom clamps "below" to zero instead of
 * producing a negative amount and flags `zeroHeadroom`.
 */
export function generateSpendingLimitBoundaryCases(params: {
  proposedPolicy: PolicyConfig;
  usage: DailyUsage;
}): { limits: SpendingLimitBoundaryLimits; cases: SpendingLimitBoundaryCase[] } {
  const { proposedPolicy, usage } = params;

  const perTxCapStroops = requireStroops(
    readCapStroops(proposedPolicy.perTxCapXLM, proposedPolicy.perTxCapStroops),
    "perTxCapXLM",
  );
  const dailyCapStroops = requireStroops(
    readCapStroops(proposedPolicy.dailyCapXLM, proposedPolicy.dailyCapStroops),
    "dailyCapXLM",
  );
  const spentStroops = requireStroops(
    readAmountStroops(usage.spentXLM),
    "usage.spentXLM",
  );

  const rawRemaining = dailyCapStroops - spentStroops;
  const zeroHeadroom = rawRemaining <= 0n;
  const remainingDailyStroops = zeroHeadroom ? 0n : rawRemaining;

  const limits: SpendingLimitBoundaryLimits = {
    perTxCapStroops: perTxCapStroops.toString(),
    dailyCapStroops: dailyCapStroops.toString(),
    spentStroops: spentStroops.toString(),
    remainingDailyStroops: remainingDailyStroops.toString(),
    zeroHeadroom,
  };

  const byAmount = new Map<
    string,
    { amountStroops: bigint; sources: SpendingLimitBoundarySource[] }
  >();

  const limitEntries: Array<{
    kind: SpendingLimitBoundaryLimitKind;
    limitStroops: bigint;
  }> = [
    { kind: "perTx", limitStroops: perTxCapStroops },
    { kind: "dailyRemaining", limitStroops: remainingDailyStroops },
  ];

  const offsets: Array<{ relation: SpendingLimitBoundaryRelation; delta: bigint }> = [
    { relation: "below", delta: -1n },
    { relation: "at", delta: 0n },
    { relation: "above", delta: 1n },
  ];

  for (const { kind, limitStroops } of limitEntries) {
    for (const { relation, delta } of offsets) {
      const rawAmount = limitStroops + delta;
      const clampedToZero = rawAmount < 0n;
      const amountStroops = clampedToZero ? 0n : rawAmount;
      const key = amountStroops.toString();
      const source: SpendingLimitBoundarySource = {
        limit: kind,
        relation,
        limitStroops: limitStroops.toString(),
        clampedToZero,
      };

      const existing = byAmount.get(key);
      if (existing) {
        existing.sources.push(source);
      } else {
        byAmount.set(key, { amountStroops, sources: [source] });
      }
    }
  }

  const sortedAmounts = [...byAmount.values()].sort((left, right) =>
    left.amountStroops < right.amountStroops
      ? -1
      : left.amountStroops > right.amountStroops
        ? 1
        : 0,
  );

  const allowedDomain = proposedPolicy.allowedDomains[0] ?? "api.safe-research.ai";
  const allowedTool = proposedPolicy.allowedTools[0] ?? "research-pro";

  const cases: SpendingLimitBoundaryCase[] = sortedAmounts.map(({ amountStroops, sources }) => {
    const amountXLM = stroopsToXlmString(amountStroops);
    const expectedTriggerCodes: string[] = [];
    if (amountStroops > perTxCapStroops) {
      expectedTriggerCodes.push("PER_TX_CAP_EXCEEDED");
    }
    if (spentStroops + amountStroops > dailyCapStroops) {
      expectedTriggerCodes.push("DAILY_CAP_EXCEEDED");
    }

    const relationSummary = sources
      .map((source) => {
        const label = source.limit === "perTx" ? "per-tx" : "daily-remaining";
        const suffix = source.clampedToZero ? " (clamped to zero)" : "";
        return `${source.relation} ${label}${suffix}`;
      })
      .join(", ");

    const id = `boundary:${amountStroops.toString()}`;
    return {
      id,
      label: `Boundary ${amountXLM} XLM (${relationSummary})`,
      source: "scenario",
      action: {
        id: `action-${id}`,
        name: `Spending limit boundary ${amountXLM} XLM`,
        kind: "api_payment",
        target: "boundary:spending-limit",
        domain: allowedDomain,
        amountXLM: amountToActionNumber(amountStroops),
        tool: allowedTool,
      },
      amountStroops: amountStroops.toString(),
      amountXLM,
      sources,
      zeroHeadroom,
      expectedTriggerCodes,
      duplicateBoundary: sources.length > 1,
    };
  });

  return { limits, cases };
}

/**
 * Evaluates the generated boundary cases through the existing simulation
 * engine with one fixed usage snapshot. Read-only and offline: it never saves
 * policy, consumes usage, or builds/submits a transaction.
 */
export async function simulateSpendingLimitBoundaries(params: {
  currentPolicy: PolicyConfig;
  proposedPolicy: PolicyConfig;
  usage: DailyUsage;
}): Promise<SpendingLimitBoundaryReport> {
  const { currentPolicy, proposedPolicy, usage } = params;
  const { limits, cases } = generateSpendingLimitBoundaryCases({
    proposedPolicy,
    usage,
  });
  const simulation = await simulatePolicyChange({
    currentPolicy,
    proposedPolicy,
    cases,
    usage,
  });

  return { usage, proposedPolicy, limits, cases, simulation };
}
