import type { AuditEntry, DecisionType, AgentAction } from "@/lib/types/domain";

export const ACTION_KINDS = ["api_payment", "tool_access", "transfer", "endpoint_call"] as const satisfies readonly AgentAction["kind"][];
export const DECISION_TYPES = ["APPROVE", "WARN", "BLOCK", "REQUIRE_APPROVAL"] as const satisfies readonly DecisionType[];
export const MAX_SUMMARY_DAYS = 31;

export type AuditWindow = Readonly<{
  from: string;
  to: string;
  start: string;
  endExclusive: string;
  days: readonly string[];
}>;

export type DecisionSummaryRow = Readonly<{
  day: string;
  kind: AgentAction["kind"];
  counts: Readonly<Record<DecisionType, number>>;
}>;

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

function dayTime(value: string): number | null {
  if (!DAY_PATTERN.test(value)) return null;
  const time = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? time : null;
}

export function parseAuditWindow(
  from?: string,
  to?: string,
  now: Date = new Date(),
): AuditWindow | null {
  const today = now.toISOString().slice(0, 10);
  const toDay = to ?? today;
  const toTime = dayTime(toDay);
  const fromDay = from ?? new Date((toTime ?? 0) - 6 * DAY_MS).toISOString().slice(0, 10);
  const fromTime = dayTime(fromDay);
  if (toTime === null || fromTime === null || fromTime > toTime) return null;
  const length = Math.round((toTime - fromTime) / DAY_MS) + 1;
  if (length > MAX_SUMMARY_DAYS) return null;
  return {
    from: fromDay,
    to: toDay,
    start: new Date(fromTime).toISOString(),
    endExclusive: new Date(toTime + DAY_MS).toISOString(),
    days: Array.from({ length }, (_, index) => new Date(fromTime + index * DAY_MS).toISOString().slice(0, 10)),
  };
}

export function summarizeDecisions(entries: readonly AuditEntry[], window: AuditWindow): DecisionSummaryRow[] {
  const rows = window.days.flatMap((day) => ACTION_KINDS.map((kind) => ({
    day,
    kind,
    counts: { APPROVE: 0, WARN: 0, BLOCK: 0, REQUIRE_APPROVAL: 0 },
  })));
  const byKey = new Map(rows.map((row) => [`${row.day}:${row.kind}`, row]));
  for (const entry of entries) {
    if (entry.timestamp < window.start || entry.timestamp >= window.endExclusive) continue;
    const row = byKey.get(`${entry.timestamp.slice(0, 10)}:${entry.action.kind}`);
    if (row && entry.decision in row.counts) row.counts[entry.decision] += 1;
  }
  return rows;
}

export function matchesSummaryCell(
  entry: AuditEntry,
  day: string,
  kind: AgentAction["kind"],
  decision?: DecisionType,
): boolean {
  return entry.timestamp.slice(0, 10) === day
    && entry.action.kind === kind
    && (decision === undefined || entry.decision === decision);
}
