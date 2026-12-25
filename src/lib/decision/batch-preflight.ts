import { evaluateDecision } from "@/lib/decision/engine";
import {
  BatchInputError,
  MAX_BATCH_ROWS,
  rowRef,
  type BatchRowError,
  type ParsedBatch,
  type PreflightReport,
  type PreflightRowResult,
  type ValidBatchRow,
} from "@/lib/decision/batch-preflight-shared";
import type { AgentAction, DailyUsage, DecisionType, PolicyConfig } from "@/lib/types/domain";
import { agentActionSchema } from "@/lib/validation/schemas";

export * from "@/lib/decision/batch-preflight-shared";

/** Most characters of a validation message kept per row. */
const MAX_ERROR_LENGTH = 160;
/** Most validation messages reported per rejected row. */
const MAX_ERRORS_PER_ROW = 5;

function clip(message: string): string {
  return message.length > MAX_ERROR_LENGTH
    ? `${message.slice(0, MAX_ERROR_LENGTH)}…`
    : message;
}

/**
 * Validate a bounded batch. A malformed row is reported with its index and
 * never stops the other rows from being evaluated.
 */
export function validateBatchRows(
  rows: unknown[],
  options: { maxRows?: number } = {},
): ParsedBatch {
  const maxRows = options.maxRows ?? MAX_BATCH_ROWS;
  if (rows.length === 0) {
    throw new BatchInputError("EMPTY_BATCH", "Batch contains no actions.");
  }
  if (rows.length > maxRows) {
    throw new BatchInputError(
      "TOO_MANY_ROWS",
      `Batch has ${rows.length} rows; the limit is ${maxRows}.`,
    );
  }

  const valid: ValidBatchRow[] = [];
  const rejected: BatchRowError[] = [];
  const firstRefById = new Map<string, string[]>();

  rows.forEach((raw, index) => {
    const ref = rowRef(index);
    const parsed = agentActionSchema.safeParse(raw);
    if (!parsed.success) {
      const errors = parsed.error.issues
        .slice(0, MAX_ERRORS_PER_ROW)
        .map((issue) =>
          clip(`${issue.path.length ? issue.path.join(".") : "row"}: ${issue.message}`),
        );
      rejected.push({ index, ref, errors });
      return;
    }

    const action = parsed.data as AgentAction;
    const earlier = firstRefById.get(action.id) ?? [];
    valid.push({ index, ref, action, duplicateOf: [...earlier] });
    firstRefById.set(action.id, [...earlier, ref]);
  });

  return { rows: valid, rejected, total: rows.length };
}

function emptyCounts(): Record<DecisionType, number> {
  return { APPROVE: 0, WARN: 0, REQUIRE_APPROVAL: 0, BLOCK: 0 };
}

function freezeUsage(usage: DailyUsage): Readonly<DailyUsage> {
  return Object.freeze({ ...usage });
}

/**
 * Evaluate every valid row against ONE fixed usage snapshot. Rows never see
 * each other's spend, so the outcome of a row does not depend on its position.
 *
 * This is read-only: nothing is persisted, no usage is consumed, no payment
 * is built or submitted, and no audit entry is written.
 */
export async function preflightBatch(params: {
  batch: ParsedBatch;
  policy: PolicyConfig;
  usage: DailyUsage;
}): Promise<PreflightReport> {
  const usage = freezeUsage(params.usage);
  const counts = emptyCounts();
  const results: PreflightRowResult[] = [];

  for (const row of params.batch.rows) {
    const decision = await evaluateDecision(row.action, params.policy, usage);
    counts[decision.decision] += 1;
    results.push({
      index: row.index,
      ref: row.ref,
      actionId: row.action.id,
      name: row.action.name,
      kind: row.action.kind,
      domain: row.action.domain,
      amountXLM: row.action.amountXLM,
      duplicateOf: row.duplicateOf,
      decision: decision.decision,
      riskScore: decision.riskScore,
      requiresManualApproval: decision.requiresManualApproval,
      triggeredPolicyCodes: decision.triggeredPolicies.map((trigger) => trigger.code),
      riskFindingCodes: decision.riskFindings.map((finding) => finding.code),
      ...(decision.reasonCode ? { reasonCode: decision.reasonCode } : {}),
      explanation: decision.explanation,
    });
  }

  return {
    results,
    rejected: params.batch.rejected,
    summary: {
      total: params.batch.total,
      evaluated: results.length,
      rejected: params.batch.rejected.length,
      counts,
    },
    usage: { ...usage },
  };
}

