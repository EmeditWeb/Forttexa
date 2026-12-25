import { evaluateDecision } from "@/lib/decision/engine";
import { readAmountStroops, readCapStroops } from "@/lib/policy/engine";
import { stroopsToXlmString } from "@/lib/stellar/stroops";
import type {
  AgentAction,
  DailyUsage,
  DecisionResult,
  DecisionType,
  PolicyConfig,
} from "@/lib/types/domain";

/**
 * Offline daily spending replay.
 *
 * The runner evaluates an ordered list of sample actions against one policy and
 * one initial usage snapshot, carrying spend forward between steps. It is
 * deliberately pure: every step receives its own usage snapshot, the caller's
 * policy and usage are never mutated, and no storage module is imported. Saved
 * usage can therefore not change because of a replay.
 *
 * Decisions come from the shared `evaluateDecision` engine, so a replay reaches
 * the same outcome as the live `/api/decision` route for the same inputs. Usage
 * is applied with the same rule the live route uses: an APPROVE or WARN action
 * consumes its amount and one tool call; BLOCK and REQUIRE_APPROVAL consume
 * nothing.
 */

/** Hard ceiling on the number of actions a single replay evaluates. */
export const MAX_REPLAY_ACTIONS = 100;

export const DEFAULT_REPLAY_ACTIONS = MAX_REPLAY_ACTIONS;

/** Raised when replay inputs cannot be read as exact, non-negative amounts. */
export class ReplayInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReplayInputError";
  }
}

/** One sample action, optionally carrying a display label for the report. */
export interface ReplayActionInput {
  id?: string;
  label?: string;
  action: AgentAction;
}

/** A bare action or a labelled wrapper; both are accepted for convenience. */
export type ReplayAction = AgentAction | ReplayActionInput;

/** Replay entry with the id and label filled in. */
export interface NormalizedReplayAction {
  id: string;
  label: string;
  action: AgentAction;
}

/** Remaining daily spend and tool-call allowance at one point in the replay. */
export interface SpendAllowance {
  /** Spend already recorded in this isolated snapshot. */
  spentXLM: string;
  /** Daily budget left before the snapshot's next action. */
  remainingXLM: string;
  /** The same remaining budget as an integer stroop string. */
  remainingStroops: string;
  toolCalls: number;
  remainingToolCalls: number;
}

export interface ReplayStep {
  /** Zero-based position in the replay. */
  index: number;
  id: string;
  label: string;
  action: AgentAction;
  decision: DecisionType;
  /** Full engine result: triggers, findings, risk score, analyzer health. */
  result: DecisionResult;
  /** Isolated usage snapshot the action was evaluated against. */
  usageBefore: DailyUsage;
  /** Isolated snapshot after applying the action (unchanged when not applied). */
  usageAfter: DailyUsage;
  before: SpendAllowance;
  after: SpendAllowance;
  /** True when this step's spend and tool call were applied to the snapshot. */
  applied: boolean;
  /** Amount added to the snapshot; "0.0000000" when nothing was applied. */
  appliedXLM: string;
  /** True for BLOCK and REQUIRE_APPROVAL, which stop autonomous execution. */
  restrictive: boolean;
}

export interface RestrictiveOutcome {
  index: number;
  id: string;
  label: string;
  decision: DecisionType;
  triggerCodes: string[];
  reasonCode?: string;
  message: string;
}

export interface DailySpendReplayReport {
  /** Defensive copy of the policy the replay ran against. */
  policy: PolicyConfig;
  /** Defensive copy of the caller's initial usage snapshot. */
  initialUsage: DailyUsage;
  /** Final isolated snapshot. Never written anywhere. */
  finalUsage: DailyUsage;
  steps: ReplayStep[];
  counts: Record<DecisionType, number>;
  /** First BLOCK or REQUIRE_APPROVAL step, or null when every step passed. */
  firstRestrictive: RestrictiveOutcome | null;
  evaluatedActions: number;
  skippedActions: number;
  /** True when the bounded runner stopped before the end of the action list. */
  truncated: boolean;
  maxActions: number;
  totalActions: number;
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

function copyUsage(usage: DailyUsage): DailyUsage {
  return {
    spentXLM: usage.spentXLM,
    toolCalls: usage.toolCalls,
    lastUpdated: usage.lastUpdated,
  };
}

function emptyDecisionCounts(): Record<DecisionType, number> {
  return { APPROVE: 0, WARN: 0, REQUIRE_APPROVAL: 0, BLOCK: 0 };
}

/** True when a decision stops autonomous execution. WARN is allowed. */
export function isRestrictiveDecision(decision: DecisionType): boolean {
  return decision === "BLOCK" || decision === "REQUIRE_APPROVAL";
}

/** True when the live route would consume usage for this decision. */
export function decisionConsumesUsage(decision: DecisionType): boolean {
  return decision === "APPROVE" || decision === "WARN";
}

function isWrappedAction(entry: ReplayAction): entry is ReplayActionInput {
  return (
    typeof entry === "object" &&
    entry !== null &&
    "action" in entry &&
    typeof (entry as ReplayActionInput).action === "object" &&
    (entry as ReplayActionInput).action !== null
  );
}

/** Normalizes a bare action or a labelled wrapper into one shape. */
export function normalizeReplayAction(entry: ReplayAction): NormalizedReplayAction {
  const wrapped = isWrappedAction(entry) ? entry : { action: entry };
  const { action } = wrapped;
  const id = wrapped.id ?? action.id;
  const label = wrapped.label ?? action.name;

  if (!id) {
    throw new ReplayInputError("Every replay action needs a non-empty id.");
  }

  return { id, label, action };
}

interface ReplayState {
  spentStroops: bigint;
  toolCalls: number;
  lastUpdated: string;
}

function toUsage(state: ReplayState): DailyUsage {
  return {
    spentXLM: Number(stroopsToXlmString(state.spentStroops)),
    toolCalls: state.toolCalls,
    lastUpdated: state.lastUpdated,
  };
}

function allowanceFor(
  state: ReplayState,
  dailyCapStroops: bigint,
  maxToolCallsPerDay: number,
): SpendAllowance {
  const remaining =
    dailyCapStroops > state.spentStroops
      ? dailyCapStroops - state.spentStroops
      : 0n;

  return {
    spentXLM: stroopsToXlmString(state.spentStroops),
    remainingXLM: stroopsToXlmString(remaining),
    remainingStroops: remaining.toString(),
    toolCalls: state.toolCalls,
    remainingToolCalls: Math.max(0, maxToolCallsPerDay - state.toolCalls),
  };
}

function resolveMaxActions(maxActions: number | undefined): number {
  if (maxActions === undefined) {
    return DEFAULT_REPLAY_ACTIONS;
  }
  if (!Number.isFinite(maxActions)) {
    throw new ReplayInputError("maxActions must be a finite number.");
  }
  return Math.max(1, Math.min(Math.floor(maxActions), MAX_REPLAY_ACTIONS));
}

function readInitialState(usage: DailyUsage): ReplayState {
  const spentStroops = readAmountStroops(usage.spentXLM);
  if (spentStroops === null) {
    throw new ReplayInputError(
      `initialUsage.spentXLM (${usage.spentXLM}) must be an exact, non-negative XLM amount.`,
    );
  }
  if (!Number.isInteger(usage.toolCalls) || usage.toolCalls < 0) {
    throw new ReplayInputError(
      "initialUsage.toolCalls must be a non-negative integer.",
    );
  }

  return {
    spentStroops,
    toolCalls: usage.toolCalls,
    lastUpdated: usage.lastUpdated,
  };
}

function readPolicyCaps(policy: PolicyConfig): bigint {
  const dailyCap = readCapStroops(policy.dailyCapXLM, policy.dailyCapStroops);
  if (dailyCap === null) {
    throw new ReplayInputError(
      `policy.dailyCapXLM (${policy.dailyCapXLM}) must be an exact, non-negative XLM amount.`,
    );
  }
  if (!Number.isInteger(policy.maxToolCallsPerDay) || policy.maxToolCallsPerDay < 0) {
    throw new ReplayInputError(
      "policy.maxToolCallsPerDay must be a non-negative integer.",
    );
  }

  return dailyCap;
}

function readActionAmount(action: AgentAction): bigint {
  const amount = readAmountStroops(action.amountXLM);
  if (amount === null) {
    throw new ReplayInputError(
      `Action "${action.id}" amountXLM (${action.amountXLM}) must be an exact, non-negative XLM amount.`,
    );
  }
  return amount;
}

function describeRestrictive(step: ReplayStep): RestrictiveOutcome {
  return {
    index: step.index,
    id: step.id,
    label: step.label,
    decision: step.decision,
    triggerCodes: step.result.triggeredPolicies.map((trigger) => trigger.code),
    ...(step.result.reasonCode ? { reasonCode: step.result.reasonCode } : {}),
    message:
      step.decision === "BLOCK"
        ? `Step ${step.index} (${step.label}) was blocked.`
        : `Step ${step.index} (${step.label}) requires manual approval.`,
  };
}

/**
 * Replays an ordered list of actions against a policy and an initial usage
 * snapshot, one isolated snapshot per step.
 *
 * Deterministic for a policy whose `allowedHours` window is removed, because
 * the shared engine reads the wall clock when that window is configured. The
 * runner never persists usage, appends audit entries, or builds/submits a
 * transaction; re-running with the same inputs yields the same report.
 */
export async function runDailySpendReplay(params: {
  policy: PolicyConfig;
  initialUsage: DailyUsage;
  actions: ReadonlyArray<ReplayAction>;
  maxActions?: number;
}): Promise<DailySpendReplayReport> {
  const { policy, initialUsage, actions } = params;
  const maxActions = resolveMaxActions(params.maxActions);
  const policyCopy = copyPolicy(policy);
  const initialUsageCopy = copyUsage(initialUsage);
  const dailyCapStroops = readPolicyCaps(policyCopy);

  const normalized = actions.map(normalizeReplayAction);
  const scheduled = normalized.slice(0, maxActions);

  let state = readInitialState(initialUsageCopy);
  const steps: ReplayStep[] = [];
  const counts = emptyDecisionCounts();
  let firstRestrictive: RestrictiveOutcome | null = null;

  for (const [index, entry] of scheduled.entries()) {
    const amountStroops = readActionAmount(entry.action);
    const usageBefore = toUsage(state);
    const before = allowanceFor(
      state,
      dailyCapStroops,
      policyCopy.maxToolCallsPerDay,
    );

    const result = await evaluateDecision(entry.action, policyCopy, usageBefore);
    counts[result.decision] += 1;

    const applied = decisionConsumesUsage(result.decision);
    const nextState: ReplayState = applied
      ? {
          spentStroops: state.spentStroops + amountStroops,
          toolCalls: state.toolCalls + 1,
          lastUpdated: state.lastUpdated,
        }
      : { ...state };

    const step: ReplayStep = {
      index,
      id: entry.id,
      label: entry.label,
      action: entry.action,
      decision: result.decision,
      result,
      usageBefore,
      usageAfter: toUsage(nextState),
      before,
      after: allowanceFor(
        nextState,
        dailyCapStroops,
        policyCopy.maxToolCallsPerDay,
      ),
      applied,
      appliedXLM: stroopsToXlmString(applied ? amountStroops : 0n),
      restrictive: isRestrictiveDecision(result.decision),
    };

    steps.push(step);
    if (step.restrictive && firstRestrictive === null) {
      firstRestrictive = describeRestrictive(step);
    }

    state = nextState;
  }

  return {
    policy: policyCopy,
    initialUsage: initialUsageCopy,
    finalUsage: toUsage(state),
    steps,
    counts,
    firstRestrictive,
    evaluatedActions: steps.length,
    skippedActions: normalized.length - steps.length,
    truncated: normalized.length > steps.length,
    maxActions,
    totalActions: normalized.length,
  };
}
