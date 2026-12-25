import {
  parseXlmNumberToStroops,
  parseXlmToStroops,
  stroopsToXlmString,
  toNearestStroops,
} from "@/lib/stellar/stroops";
import type { AuditEntry } from "@/lib/types/domain";

/**
 * Compare completed payments across two equal, adjacent UTC windows.
 *
 * The current window is `[end - duration, end)` and the baseline window is
 * `[end - 2 * duration, end - duration)`. Window start is inclusive and window
 * end is exclusive. All totals are exact integer stroops so decimal XLM sums
 * cannot drift in floating point.
 */

export const DEFAULT_COMPARISON_WINDOW_DAYS = 7;
const DAY_MS = 86_400_000;

export interface UtcSpendingWindow {
  start: string;
  end: string;
}

export interface AssetSpendingRow {
  asset: string;
  currentStroops: bigint;
  baselineStroops: bigint;
  changeStroops: bigint;
  hasBaseline: boolean;
  currentXlm: string;
  baselineXlm: string;
  changeXlm: string;
}

export interface SpendingComparison {
  windows: {
    current: UtcSpendingWindow;
    baseline: UtcSpendingWindow;
  };
  rows: AssetSpendingRow[];
  hasCurrentActivity: boolean;
  hasBaselineActivity: boolean;
  completed: { current: number; baseline: number };
  excludedIncomplete: { current: number; baseline: number; total: number };
  duplicateReferences: { current: number; baseline: number; total: number };
}

export interface SpendingComparisonOptions {
  /** Length of each window in days. Defaults to 7. */
  windowDays?: number;
  /** Exclusive end of the current window (Date, ISO string or epoch ms). */
  end?: Date | string | number;
}

type ResolvedWindows = {
  current: { startMs: number; endMs: number; start: string; end: string };
  baseline: { startMs: number; endMs: number; start: string; end: string };
};

export function resolveSpendingWindows(options: SpendingComparisonOptions = {}): ResolvedWindows {
  const windowDays = options.windowDays ?? DEFAULT_COMPARISON_WINDOW_DAYS;
  if (!Number.isInteger(windowDays) || windowDays < 1) {
    throw new Error("Comparison window must be a positive whole number of days.");
  }

  let endMs: number;
  if (options.end === undefined) {
    endMs = Date.now();
  } else if (options.end instanceof Date) {
    endMs = options.end.getTime();
  } else if (typeof options.end === "number") {
    endMs = options.end;
  } else {
    endMs = Date.parse(options.end);
  }
  if (!Number.isFinite(endMs)) {
    throw new Error("Comparison end must be a valid UTC date.");
  }

  const durationMs = windowDays * DAY_MS;
  const currentStartMs = endMs - durationMs;
  const baselineStartMs = currentStartMs - durationMs;

  return {
    current: {
      startMs: currentStartMs,
      endMs,
      start: new Date(currentStartMs).toISOString(),
      end: new Date(endMs).toISOString(),
    },
    baseline: {
      startMs: baselineStartMs,
      endMs: currentStartMs,
      start: new Date(baselineStartMs).toISOString(),
      end: new Date(currentStartMs).toISOString(),
    },
  };
}

function isAllowDecision(entry: AuditEntry): boolean {
  return entry.decision === "APPROVE" || entry.decision === "WARN";
}

function looksLikePayment(entry: AuditEntry): boolean {
  return (
    entry.paymentQuote !== undefined ||
    entry.action.kind === "api_payment" ||
    entry.action.kind === "transfer"
  );
}

function entryAmountStroops(entry: AuditEntry): bigint {
  const quoteAmount = entry.paymentQuote?.amountXLM;
  if (typeof quoteAmount === "string") {
    const parsed = parseXlmToStroops(quoteAmount);
    if (parsed.ok) return parsed.stroops;
  }
  const parsedNumber = parseXlmNumberToStroops(entry.action.amountXLM);
  if (parsedNumber.ok) return parsedNumber.stroops;
  return toNearestStroops(entry.action.amountXLM);
}

function entryTransactionReference(entry: AuditEntry): string | null {
  const hash = entry.stellarTxHash?.trim().toLowerCase();
  return hash && hash.length > 0 ? hash : null;
}

function compareByTimestampThenId(left: AuditEntry, right: AuditEntry): number {
  const leftMs = Date.parse(left.timestamp);
  const rightMs = Date.parse(right.timestamp);
  if (leftMs !== rightMs) return leftMs - rightMs;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/**
 * Aggregate completed payments into two adjacent equal UTC windows.
 *
 * - Only entries for the supplied account are expected; account scoping is the
 *   caller's storage query (`listAuditEntries(userId)`).
 * - A completed payment is an allow decision (APPROVE or WARN) that carries a
 *   non-empty `stellarTxHash`.
 * - Allow decisions that look like payments but have no transaction hash are
 *   excluded and counted in `excludedIncomplete`.
 * - Repeated transaction references are counted once (earliest record wins)
 *   and every skipped repeat is reported in `duplicateReferences`.
 */
export function compareSpendingWindows(
  entries: AuditEntry[],
  options: SpendingComparisonOptions = {},
): SpendingComparison {
  const windows = resolveSpendingWindows(options);
  const currentTotals = new Map<string, bigint>();
  const baselineTotals = new Map<string, bigint>();
  const seenReferences = new Set<string>();

  let completedCurrent = 0;
  let completedBaseline = 0;
  let excludedCurrent = 0;
  let excludedBaseline = 0;
  let duplicatesCurrent = 0;
  let duplicatesBaseline = 0;

  const ordered = [...entries].sort(compareByTimestampThenId);

  for (const entry of ordered) {
    const timestampMs = Date.parse(entry.timestamp);
    if (!Number.isFinite(timestampMs)) continue;

    const inCurrent =
      timestampMs >= windows.current.startMs && timestampMs < windows.current.endMs;
    const inBaseline =
      timestampMs >= windows.baseline.startMs && timestampMs < windows.baseline.endMs;
    if (!inCurrent && !inBaseline) continue;

    if (!isAllowDecision(entry) || !looksLikePayment(entry)) continue;

    const reference = entryTransactionReference(entry);
    if (!reference) {
      if (inCurrent) excludedCurrent += 1;
      else excludedBaseline += 1;
      continue;
    }

    if (seenReferences.has(reference)) {
      if (inCurrent) duplicatesCurrent += 1;
      else duplicatesBaseline += 1;
      continue;
    }
    seenReferences.add(reference);

    const asset = entry.paymentQuote?.asset ?? "native";
    const amount = entryAmountStroops(entry);
    const totals = inCurrent ? currentTotals : baselineTotals;
    totals.set(asset, (totals.get(asset) ?? 0n) + amount);

    if (inCurrent) completedCurrent += 1;
    else completedBaseline += 1;
  }

  const assets = Array.from(new Set([...currentTotals.keys(), ...baselineTotals.keys()])).sort();
  const rows: AssetSpendingRow[] = assets.map((asset) => {
    const currentStroops = currentTotals.get(asset) ?? 0n;
    const baselineStroops = baselineTotals.get(asset) ?? 0n;
    const changeStroops = currentStroops - baselineStroops;
    return {
      asset,
      currentStroops,
      baselineStroops,
      changeStroops,
      hasBaseline: baselineStroops > 0n || baselineTotals.has(asset),
      currentXlm: stroopsToXlmString(currentStroops),
      baselineXlm: stroopsToXlmString(baselineStroops),
      changeXlm: stroopsToXlmString(changeStroops),
    };
  });

  return {
    windows: {
      current: { start: windows.current.start, end: windows.current.end },
      baseline: { start: windows.baseline.start, end: windows.baseline.end },
    },
    rows,
    hasCurrentActivity: completedCurrent > 0,
    hasBaselineActivity: completedBaseline > 0,
    completed: { current: completedCurrent, baseline: completedBaseline },
    excludedIncomplete: {
      current: excludedCurrent,
      baseline: excludedBaseline,
      total: excludedCurrent + excludedBaseline,
    },
    duplicateReferences: {
      current: duplicatesCurrent,
      baseline: duplicatesBaseline,
      total: duplicatesCurrent + duplicatesBaseline,
    },
  };
}
