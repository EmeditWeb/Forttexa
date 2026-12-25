import type { AgentAction, DailyUsage, DecisionType } from "@/lib/types/domain";

// Client-safe: no engine, storage or schema imports. The console panel and the
// server route both use these definitions.

/** A pasted file larger than this is refused before it is parsed. */
export const MAX_BATCH_BYTES = 48 * 1024;
/** Most actions one preflight may evaluate. */
export const MAX_BATCH_ROWS = 50;

/** Documented example input; the README shows its exact output. */
export const BATCH_EXAMPLE = `[
  { "id": "a1", "name": "Pay research API", "kind": "api_payment", "target": "research-pro:query", "domain": "api.safe-research.ai", "amountXLM": 18, "tool": "research-pro" },
  { "id": "a2", "name": "Large transfer", "kind": "transfer", "target": "treasury:ops", "domain": "workers.fortexa-demo.stellar", "amountXLM": 180 }
]`;


export const DECISION_OUTCOMES: readonly DecisionType[] = [
  "APPROVE",
  "WARN",
  "REQUIRE_APPROVAL",
  "BLOCK",
];

export type BatchInputErrorCode =
  | "FILE_TOO_LARGE"
  | "INVALID_JSON"
  | "NOT_A_BATCH"
  | "EMPTY_BATCH"
  | "TOO_MANY_ROWS";

/** The whole input is unusable; no row was evaluated. */
export class BatchInputError extends Error {
  constructor(
    readonly code: BatchInputErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "BatchInputError";
  }
}

export interface BatchRowError {
  /** Zero-based position of the row in the submitted array. */
  index: number;
  /** Stable reference, `row-<index + 1>`; never derived from row content. */
  ref: string;
  errors: string[];
}

export interface ValidBatchRow {
  index: number;
  ref: string;
  action: AgentAction;
  /** Refs of earlier rows that carry the same action id. */
  duplicateOf: string[];
}

export interface ParsedBatch {
  rows: ValidBatchRow[];
  rejected: BatchRowError[];
  total: number;
}

export function rowRef(index: number): string {
  return `row-${index + 1}`;
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Parse pasted or uploaded JSON text into an array of candidate rows. */
export function parseBatchText(
  text: string,
  options: { maxBytes?: number } = {},
): unknown[] {
  const maxBytes = options.maxBytes ?? MAX_BATCH_BYTES;
  if (byteLength(text) > maxBytes) {
    throw new BatchInputError(
      "FILE_TOO_LARGE",
      `Batch exceeds the ${maxBytes}-byte limit.`,
    );
  }

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new BatchInputError("INVALID_JSON", "Batch is not valid JSON.");
  }

  const rows = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as { actions?: unknown }).actions)
      ? (data as { actions: unknown[] }).actions
      : null;

  if (!rows) {
    throw new BatchInputError(
      "NOT_A_BATCH",
      'Batch must be a JSON array of actions or an object with an "actions" array.',
    );
  }
  return rows;
}

export interface PreflightRowResult {
  index: number;
  ref: string;
  actionId: string;
  name: string;
  kind: AgentAction["kind"];
  domain: string;
  amountXLM: number;
  duplicateOf: string[];
  decision: DecisionType;
  riskScore: number;
  requiresManualApproval: boolean;
  triggeredPolicyCodes: string[];
  riskFindingCodes: string[];
  reasonCode?: string;
  explanation: string;
}

export interface PreflightReport {
  results: PreflightRowResult[];
  rejected: BatchRowError[];
  summary: {
    total: number;
    evaluated: number;
    rejected: number;
    counts: Record<DecisionType, number>;
  };
  /** The one usage snapshot every row was evaluated against. */
  usage: DailyUsage;
}

/** Keep only rows whose outcome is selected. An empty selection keeps all. */
export function filterByOutcome(
  results: PreflightRowResult[],
  outcomes: readonly DecisionType[],
): PreflightRowResult[] {
  if (outcomes.length === 0) return results;
  const wanted = new Set(outcomes);
  return results.filter((result) => wanted.has(result.decision));
}

export interface SanitizedExport {
  version: 1;
  summary: PreflightReport["summary"];
  rows: Array<{
    ref: string;
    index: number;
    decision: DecisionType;
    riskScore: number;
    requiresManualApproval: boolean;
    triggeredPolicyCodes: string[];
    riskFindingCodes: string[];
    reasonCode?: string;
    duplicateOf: string[];
  }>;
  rejected: BatchRowError[];
}

/**
 * Export a result that is safe to share. It carries the stable row reference
 * and the outcome, but none of the submitted content: no action id, name,
 * target, domain, amount, tool, preview, metadata or free-text explanation.
 * Rejected rows keep their index and field paths, never their values.
 */
export function exportSanitized(
  report: PreflightReport,
  outcomes: readonly DecisionType[] = [],
): SanitizedExport {
  return {
    version: 1,
    summary: report.summary,
    rows: filterByOutcome(report.results, outcomes).map((result) => ({
      ref: result.ref,
      index: result.index,
      decision: result.decision,
      riskScore: result.riskScore,
      requiresManualApproval: result.requiresManualApproval,
      triggeredPolicyCodes: result.triggeredPolicyCodes,
      riskFindingCodes: result.riskFindingCodes,
      ...(result.reasonCode ? { reasonCode: result.reasonCode } : {}),
      duplicateOf: result.duplicateOf,
    })),
    rejected: report.rejected.map((row) => ({
      index: row.index,
      ref: row.ref,
      errors: row.errors.map((error) => error.split(":")[0] ?? "row"),
    })),
  };
}
