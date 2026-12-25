import type { AuditEntry, DecisionType } from "@/lib/types/domain";

/**
 * A stored submission, narrowed to what the journey may use. The stored result
 * body, idempotency key and transaction XDR never leave the storage layer.
 */
export type SubmissionRecord = {
  transactionHash: string;
  recordedAt: string | null;
  settledAt: string | null;
  /** Ledger that included the transaction. Only set for a successful result. */
  confirmedLedger: number | null;
};

export type JourneyEvent =
  | { type: "decision"; id: string; timestamp: string | null; entryId: string; decision: DecisionType }
  | { type: "authorization"; id: string; timestamp: string | null; entryId: string }
  | {
      type: "submission";
      id: string;
      timestamp: string | null;
      transactionHash: string;
      /** Stored submission records with this hash. Zero when only the decision carries it. */
      recordCount: number;
      explorerUrl: string | null;
    }
  | { type: "confirmation"; id: string; timestamp: string | null; transactionHash: string; ledger: number };

export type JourneyGap =
  /** Payment authorized, but no transaction hash is stored on the decision. */
  | "no_transaction_reference"
  /** The stored transaction reference is not a transaction hash. */
  | "invalid_transaction_reference"
  /** The decision has a hash, but no submission record for it is stored. */
  | "no_submission_record"
  /** A submission is stored without a successful ledger result. */
  | "no_confirmation";

export type JourneyStatus = "not_authorized" | "no_payment" | "authorized" | "submitted" | "confirmed";

export type RelatedDecision = { entryId: string; timestamp: string | null; decision: DecisionType };

/** Every field here is copied by name. Nothing is spread from a stored record. */
export type PaymentJourney = {
  entryId: string;
  actionId: string;
  actionName: string;
  amountXLM: number;
  status: JourneyStatus;
  events: JourneyEvent[];
  gaps: JourneyGap[];
  /**
   * Other decisions that name the same action. An action id can be reused by a
   * later attempt, so these are listed separately and never merged in.
   */
  sameAction: RelatedDecision[];
};

const TRANSACTION_HASH = /^[0-9a-f]{64}$/;

const EVENT_ORDER: Record<JourneyEvent["type"], number> = {
  decision: 0,
  authorization: 1,
  submission: 2,
  confirmation: 3,
};

export function normalizeTransactionHash(value: unknown): string | null {
  const hash = typeof value === "string" ? value.trim().toLowerCase() : "";
  return TRANSACTION_HASH.test(hash) ? hash : null;
}

function normalizeTimestamp(value: string | null | undefined): string | null {
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Undated items sort last. ISO timestamps compare correctly as text. */
function compareTimestamps(left: string | null, right: string | null) {
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return compareText(left, right);
}

function earliest(values: Array<string | null>): string | null {
  return values.map(normalizeTimestamp).sort(compareTimestamps)[0] ?? null;
}

function isAuthorized(entry: AuditEntry) {
  return (entry.decision === "APPROVE" || entry.decision === "WARN") && Boolean(entry.paymentQuote);
}

/**
 * Project one decision and the records that explicitly refer to it.
 *
 * Records are linked by transaction hash only. Amounts, destinations and times
 * are never used to guess a relationship. `entries` and `submissions` must
 * already be limited to one user.
 */
export function buildPaymentJourney(params: {
  entryId: string;
  entries: readonly AuditEntry[];
  submissions: readonly SubmissionRecord[];
  /** Link for a public transaction, or null when none is available. */
  explorerUrlFor: (transactionHash: string) => string | null;
}): PaymentJourney | null {
  const entry = params.entries.find((candidate) => candidate.id === params.entryId);
  if (!entry) return null;

  const hash = normalizeTransactionHash(entry.stellarTxHash);
  const linkedEntries = params.entries.filter(
    (candidate) =>
      candidate.id === entry.id || (hash !== null && normalizeTransactionHash(candidate.stellarTxHash) === hash),
  );
  const linkedIds = new Set(linkedEntries.map((candidate) => candidate.id));
  const records = params.submissions.filter((record) => hash !== null && record.transactionHash === hash);

  const events: JourneyEvent[] = linkedEntries.flatMap((linked): JourneyEvent[] => {
    const timestamp = normalizeTimestamp(linked.timestamp);
    return [
      { type: "decision", id: `decision:${linked.id}`, timestamp, entryId: linked.id, decision: linked.decision },
      ...(isAuthorized(linked)
        ? [{ type: "authorization" as const, id: `authorization:${linked.id}`, timestamp, entryId: linked.id }]
        : []),
    ];
  });

  const confirmed = records.filter((record) => record.confirmedLedger !== null);
  if (hash !== null) {
    events.push({
      type: "submission",
      id: `submission:${hash}`,
      timestamp: earliest(records.map((record) => record.recordedAt)),
      transactionHash: hash,
      recordCount: records.length,
      explorerUrl: params.explorerUrlFor(hash),
    });
  }
  if (hash !== null && confirmed.length > 0) {
    events.push({
      type: "confirmation",
      id: `confirmation:${hash}`,
      timestamp: earliest(confirmed.map((record) => record.settledAt)),
      transactionHash: hash,
      ledger: Math.min(...confirmed.map((record) => record.confirmedLedger as number)),
    });
  }

  events.sort(
    (left, right) =>
      compareTimestamps(left.timestamp, right.timestamp) ||
      EVENT_ORDER[left.type] - EVENT_ORDER[right.type] ||
      compareText(left.id, right.id),
  );

  const allowed = entry.decision === "APPROVE" || entry.decision === "WARN";
  const status: JourneyStatus =
    confirmed.length > 0
      ? "confirmed"
      : hash !== null
        ? "submitted"
        : !allowed
          ? "not_authorized"
          : isAuthorized(entry)
            ? "authorized"
            : "no_payment";

  const gaps: JourneyGap[] = [];
  if (hash === null && entry.stellarTxHash) gaps.push("invalid_transaction_reference");
  else if (status === "authorized") gaps.push("no_transaction_reference");
  else if (status === "submitted") gaps.push(records.length === 0 ? "no_submission_record" : "no_confirmation");

  return {
    entryId: entry.id,
    actionId: entry.action.id,
    actionName: entry.action.name,
    amountXLM: entry.action.amountXLM,
    status,
    events,
    gaps,
    sameAction: params.entries
      .filter((candidate) => candidate.action.id === entry.action.id && !linkedIds.has(candidate.id))
      .map((candidate) => ({
        entryId: candidate.id,
        timestamp: normalizeTimestamp(candidate.timestamp),
        decision: candidate.decision,
      }))
      .sort(
        (left, right) =>
          compareTimestamps(left.timestamp, right.timestamp) || compareText(left.entryId, right.entryId),
      ),
  };
}
