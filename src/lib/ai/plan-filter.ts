import { evaluateDecision } from "@/lib/decision/engine";
import { PLAN_ERRORS, type PlanErrorCode } from "@/lib/ai/plan-errors";
import { logInfo, logWarn } from "@/lib/observability/logger";
import {
  appendAuditEntry,
  consumeUsage,
  getDailyUsage,
} from "@/lib/storage/audit-store";
import { getPolicyConfig } from "@/lib/storage/policy-store";
import { parseXlmNumberToStroops, stroopsToXlmString } from "@/lib/stellar/stroops";
import type { AgentAction, AuditEntry, DecisionType } from "@/lib/types/domain";
import type { AgentPlanInput } from "@/lib/validation/schemas";

/**
 * Denial reason code surfaced for any plan item the live engine refuses.
 *
 * The plan route is a client of the decision engine, never a second decision
 * maker: whatever the engine denies is dropped here and reported under a
 * single stable reason code, so plan output can never widen what policy
 * allows.
 */
export function denialReasonForDecision(decision: DecisionType): PlanErrorCode {
  if (decision === "APPROVE" || decision === "WARN") {
    throw new Error(`denialReasonForDecision called with executable decision ${decision}.`);
  }

  return PLAN_ERRORS.ENGINE_DENIED;
}

export type PlanFilterItemResult =
  | {
      status: "allowed";
      item: AgentPlanInput;
      decisionId: string;
      decision: DecisionType;
    }
  | {
      status: "dropped";
      item: AgentPlanInput;
      reason: PlanErrorCode;
      decision: DecisionType;
    };

export type PlanFilterOutcome = {
  allowed: Array<PlanFilterItemResult & { status: "allowed" }>;
  dropped: Array<PlanFilterItemResult & { status: "dropped" }>;
  allowedPaymentTotalXLM: number;
  allowedPaymentTotalStroops: string;
  summary: PlanReviewSummary;
};

export const PLAN_REVIEW_OUTCOME_CODES = {
  ALLOWED: "allowed",
  ENGINE_DENIED: PLAN_ERRORS.ENGINE_DENIED,
} as const;

export type PlanReviewOutcomeCode =
  (typeof PLAN_REVIEW_OUTCOME_CODES)[keyof typeof PLAN_REVIEW_OUTCOME_CODES];

export type PlanReviewItem = {
  id: string;
  name: string;
  kind: AgentAction["kind"];
  domain: string;
  amountXLM: number;
  tool?: string;
  decision: DecisionType;
  outcomeCode: PlanReviewOutcomeCode;
};

export type PlanReviewSummary = {
  items: PlanReviewItem[];
  allowedCount: number;
  droppedCount: number;
  allowedPaymentTotalXLM: string;
  allowedPaymentTotalStroops: string;
};

export type PlanRevisionStep = {
  id: string;
  status: "allowed" | "dropped";
  decision?: DecisionType;
};

export type PlanRevisionChange =
  | "added"
  | "removed"
  | "reordered"
  | "outcome-changed";

export type PlanRevisionDiffRow = {
  beforeIndex: number | null;
  afterIndex: number | null;
  beforeStatus?: PlanRevisionStep["status"];
  afterStatus?: PlanRevisionStep["status"];
  beforeDecision?: DecisionType;
  afterDecision?: DecisionType;
  changes: PlanRevisionChange[];
};

/**
 * Compare in-memory revisions without carrying action contents or prompts into
 * the diff. Repeated ids are paired by occurrence order for deterministic
 * alignment; order is evaluated only among steps present in both revisions so
 * additions and removals do not make every later step appear moved.
 */
export function comparePlanRevisions(
  before: PlanRevisionStep[],
  after: PlanRevisionStep[],
): PlanRevisionDiffRow[] {
  const beforeOccurrences = occurrenceKeys(before);
  const afterOccurrences = occurrenceKeys(after);
  const beforeByKey = new Map(beforeOccurrences.map((key, index) => [key, index]));
  const afterByKey = new Map(afterOccurrences.map((key, index) => [key, index]));
  const common = beforeOccurrences
    .map((key, beforeIndex) => {
      const afterIndex = afterByKey.get(key);
      return afterIndex === undefined ? null : { key, beforeIndex, afterIndex };
    })
    .filter((pair): pair is NonNullable<typeof pair> => pair !== null);
  const beforeRanks = new Map(common.map((pair, rank) => [pair.key, rank]));
  const afterRanks = new Map(
    [...common]
      .sort((left, right) => left.afterIndex - right.afterIndex)
      .map((pair, rank) => [pair.key, rank]),
  );

  const rows: PlanRevisionDiffRow[] = [];

  before.forEach((step, beforeIndex) => {
    const key = beforeOccurrences[beforeIndex];
    const afterIndex = afterByKey.get(key);
    if (afterIndex === undefined) {
      rows.push({
        beforeIndex: beforeIndex + 1,
        afterIndex: null,
        beforeStatus: step.status,
        beforeDecision: step.decision,
        changes: ["removed"],
      });
      return;
    }

    const next = after[afterIndex];
    const changes: PlanRevisionChange[] = [];
    if (beforeRanks.get(key) !== afterRanks.get(key)) {
      changes.push("reordered");
    }
    if (
      step.status !== next.status ||
      (step.decision !== undefined && next.decision !== undefined && step.decision !== next.decision)
    ) {
      changes.push("outcome-changed");
    }
    rows.push({
      beforeIndex: beforeIndex + 1,
      afterIndex: afterIndex + 1,
      beforeStatus: step.status,
      afterStatus: next.status,
      beforeDecision: step.decision,
      afterDecision: next.decision,
      changes,
    });
  });

  after.forEach((step, afterIndex) => {
    if (!beforeByKey.has(afterOccurrences[afterIndex])) {
      rows.push({
        beforeIndex: null,
        afterIndex: afterIndex + 1,
        afterStatus: step.status,
        afterDecision: step.decision,
        changes: ["added"],
      });
    }
  });

  return rows.sort((left, right) => {
    const leftIndex = left.afterIndex ?? Number.POSITIVE_INFINITY;
    const rightIndex = right.afterIndex ?? Number.POSITIVE_INFINITY;
    return leftIndex - rightIndex || (left.beforeIndex ?? 0) - (right.beforeIndex ?? 0);
  });
}

function occurrenceKeys(steps: PlanRevisionStep[]): string[] {
  const seen = new Map<string, number>();
  return steps.map(({ id }) => {
    const occurrence = seen.get(id) ?? 0;
    seen.set(id, occurrence + 1);
    return JSON.stringify([id, occurrence]);
  });
}

/**
 * Run every plan item through the live decision engine.
 *
 * For each item the engine's decision is authoritative:
 * - `APPROVE` / `WARN`  → the item is allowed, an audit entry (the engine's
 *   decision id) is stored, and daily usage is consumed for payment kinds.
 * - `BLOCK` / `REQUIRE_APPROVAL` → the item is dropped and a denial reason
 *   code is recorded. Nothing is stored as an allow.
 */
export async function filterPlanAgainstLivePolicy(params: {
  items: AgentPlanInput[];
  userId: string;
  logContext?: Record<string, string | number | boolean | null | undefined>;
}): Promise<PlanFilterOutcome> {
  const { items, userId, logContext } = params;
  const { policy } = await getPolicyConfig();

  const allowed: PlanFilterOutcome["allowed"] = [];
  const dropped: PlanFilterOutcome["dropped"] = [];
  const ordered: PlanFilterItemResult[] = [];
  let allowedPaymentTotalXLM = 0;
  let allowedPaymentTotalStroops = 0n;

  for (const item of items) {
    const usage = await getDailyUsage(userId);
    const decision = await evaluateDecision(item.action, policy, usage);

    const executable = decision.decision === "APPROVE" || decision.decision === "WARN";

    if (!executable) {
      const droppedResult = {
        status: "dropped",
        item,
        reason: denialReasonForDecision(decision.decision),
        decision: decision.decision,
      } as const;
      dropped.push(droppedResult);
      ordered.push(droppedResult);

      logWarn("Agent plan item denied by live decision engine", {
        ...logContext,
        planId: item.id,
        decision: decision.decision,
        reason: denialReasonForDecision(decision.decision),
        triggeredPolicies: decision.triggeredPolicies
          .map((trigger) => trigger.code)
          .join(","),
      });

      continue;
    }

    let paymentStroops: bigint | null = null;
    if (isPaymentKind(item.action.kind)) {
      const parsedAmount = parseXlmNumberToStroops(item.action.amountXLM);
      if (!parsedAmount.ok) {
        throw new Error(`Plan payment amount is not an exact stroop amount: ${item.action.amountXLM}`);
      }
      paymentStroops = parsedAmount.stroops;
    }

    // The engine authorized this payment: persist its decision as an audit
    // entry (the decision id) and consume budget for payment-like actions.
    const decisionId = await persistEngineDecision({
      userId,
      action: item.action,
      decision,
    });

    if (paymentStroops !== null) {
      allowedPaymentTotalXLM += item.action.amountXLM;
      allowedPaymentTotalStroops += paymentStroops;
      await consumeUsage(userId, item.action.amountXLM);
    }

    const allowedResult = {
      status: "allowed",
      item,
      decisionId,
      decision: decision.decision,
    } as const;
    allowed.push(allowedResult);
    ordered.push(allowedResult);

    logInfo("Agent plan item allowed by live decision engine", {
      ...logContext,
      planId: item.id,
      decisionId,
      decision: decision.decision,
    });
  }

  const summary = buildPlanReviewSummary({
    ordered,
    allowedPaymentTotalStroops,
  });

  return {
    allowed,
    dropped,
    allowedPaymentTotalXLM,
    allowedPaymentTotalStroops: allowedPaymentTotalStroops.toString(),
    summary,
  };
}

export function buildPlanReviewSummary(params: {
  ordered: PlanFilterItemResult[];
  allowedPaymentTotalStroops: bigint;
}): PlanReviewSummary {
  const items = params.ordered.map((result): PlanReviewItem => ({
    id: result.item.id,
    name: result.item.action.name,
    kind: result.item.action.kind,
    domain: result.item.action.domain,
    amountXLM: result.item.action.amountXLM,
    ...(result.item.action.tool ? { tool: result.item.action.tool } : {}),
    decision: result.decision,
    outcomeCode:
      result.status === "allowed"
        ? PLAN_REVIEW_OUTCOME_CODES.ALLOWED
        : PLAN_REVIEW_OUTCOME_CODES.ENGINE_DENIED,
  }));

  return {
    items,
    allowedCount: items.filter((item) => item.outcomeCode === PLAN_REVIEW_OUTCOME_CODES.ALLOWED).length,
    droppedCount: items.filter((item) => item.outcomeCode === PLAN_REVIEW_OUTCOME_CODES.ENGINE_DENIED).length,
    allowedPaymentTotalXLM: stroopsToXlmString(params.allowedPaymentTotalStroops),
    allowedPaymentTotalStroops: params.allowedPaymentTotalStroops.toString(),
  };
}

function isPaymentKind(kind: AgentAction["kind"]): boolean {
  return kind === "api_payment" || kind === "transfer";
}

async function persistEngineDecision(params: {
  userId: string;
  action: AgentAction;
  decision: Awaited<ReturnType<typeof evaluateDecision>>;
}): Promise<string> {
  const { userId, action, decision } = params;

  const entry: AuditEntry = {
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    action,
    decision: decision.decision,
    explanation: decision.explanation,
    triggeredPolicies: decision.triggeredPolicies.map(
      (trigger) => `${trigger.code}: ${trigger.message}`,
    ),
    riskFindings: decision.riskFindings.map(
      (finding) => `${finding.code}: ${finding.detail}`,
    ),
  };

  await appendAuditEntry(userId, entry);

  return entry.id;
}
