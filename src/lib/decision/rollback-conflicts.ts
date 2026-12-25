import { evaluatePolicy, readAmountStroops } from "@/lib/policy/engine";
import { stroopsToXlmString, toNearestStroops } from "@/lib/stellar/stroops";
import {
  getDailyUsage,
  listAllAuditEntriesByUser,
  listAuditEntries,
} from "@/lib/storage/audit-store";
import { getPolicyVersionByNumber } from "@/lib/storage/policy-store";
import type { AgentAction, AuditEntry, DailyUsage, PolicyConfig } from "@/lib/types/domain";

export type RollbackConflictReason = "ROLLBACK_WOULD_BLOCK" | "ROLLBACK_WOULD_REQUIRE_APPROVAL";

/**
 * An in-flight payment the candidate policy would no longer allow.
 * Redacted down to ids: no action, destination, memo or amount is included.
 */
export interface RollbackConflict {
  paymentId: string;
  ruleIds: string[];
  reasonCode: RollbackConflictReason;
}

const ZERO_USAGE: DailyUsage = { spentXLM: 0, toolCalls: 0, lastUpdated: new Date(0).toISOString() };

/**
 * Daily usage before one pending payment, without its own consumption.
 * An allowed payment already increased the user's daily usage when the
 * decision was taken. The policy engine adds the payment amount and one tool
 * call again, so subtract this payment's own share first: prior spending stays,
 * and the pending payment is counted exactly once.
 */
export function usageBeforePendingPayment(usage: DailyUsage, action: AgentAction): DailyUsage {
  const spentStroops = toNearestStroops(usage.spentXLM);
  const paymentStroops = readAmountStroops(action.amountXLM);
  const priorStroops =
    paymentStroops !== null && spentStroops > paymentStroops ? spentStroops - paymentStroops : 0n;

  return {
    spentXLM: Number(stroopsToXlmString(priorStroops)),
    toolCalls: Math.max(0, usage.toolCalls - 1),
    lastUpdated: usage.lastUpdated,
  };
}

/** An allow that authorized a payment which has not been submitted yet. */
export function isInFlightAllow(entry: AuditEntry): boolean {
  return (
    (entry.decision === "APPROVE" || entry.decision === "WARN") &&
    Boolean(entry.paymentQuote) &&
    !entry.stellarTxHash
  );
}

/**
 * The single conflict check shared by rollback preview and rollback.
 * Pure and read-only: evaluates each in-flight allow against the candidate
 * policy and lists the ones it would block or send back to approval.
 * The supplied daily usage must already include the pending payment, as the
 * decision route consumed it when the payment was allowed. Only the payment's
 * own amount and one tool call are removed before evaluation, so prior
 * spending is kept and the pending payment is counted once.
 */
export function findRollbackConflicts(params: {
  candidatePolicy: PolicyConfig;
  entries: AuditEntry[];
  usage?: DailyUsage;
}): RollbackConflict[] {
  const conflicts: RollbackConflict[] = [];

  for (const entry of params.entries) {
    if (!isInFlightAllow(entry)) continue;

    const usage = params.usage
      ? usageBeforePendingPayment(params.usage, entry.action)
      : ZERO_USAGE;
    const evaluation = evaluatePolicy(entry.action, params.candidatePolicy, usage);
    if (!evaluation.hardBlock && !evaluation.requireApproval) continue;

    conflicts.push({
      paymentId: entry.id,
      ruleIds: evaluation.triggers.map((trigger) => trigger.code),
      reasonCode: evaluation.hardBlock ? "ROLLBACK_WOULD_BLOCK" : "ROLLBACK_WOULD_REQUIRE_APPROVAL",
    });
  }

  return conflicts.sort((a, b) => a.paymentId.localeCompare(b.paymentId));
}

/** Load every in-flight allow and run the shared conflict check. Never writes. */
export async function collectRollbackConflicts(candidatePolicy: PolicyConfig): Promise<RollbackConflict[]> {
  const byUser = await listAllAuditEntriesByUser();
  const userIds = Object.keys(byUser);
  const usageByUser = new Map(
    await Promise.all(
      userIds.map(async (userId) => [userId, await getDailyUsage(userId)] as const),
    ),
  );

  return userIds
    .flatMap((userId) =>
      findRollbackConflicts({
        candidatePolicy,
        entries: byUser[userId] ?? [],
        usage: usageByUser.get(userId),
      }),
    )
    .sort((a, b) => a.paymentId.localeCompare(b.paymentId));
}

/** How one payment reference changed between the base and candidate revisions. */
export type RollbackConflictClassification = "new" | "resolved" | "changed";

/**
 * One payment reference whose conflict status differs between two candidate
 * revisions. Only the existing redacted conflict fields are carried: paymentId,
 * ruleIds and reasonCode. The full policy is never echoed back.
 */
export interface RollbackConflictChange {
  paymentId: string;
  classification: RollbackConflictClassification;
  /** Conflict under the base revision, or null when it is not a conflict there. */
  base: RollbackConflict | null;
  /** Conflict under the candidate revision, or null when it is not a conflict there. */
  candidate: RollbackConflict | null;
}

export type RollbackConflictReasonCounts = Record<RollbackConflictReason, number>;

export interface RollbackConflictCounts {
  new: number;
  resolved: number;
  changed: number;
}

export interface RollbackConflictComparison {
  baseVersion: number;
  candidateVersion: number;
  /** Only new, resolved and changed references, ordered by paymentId. */
  conflicts: RollbackConflictChange[];
  counts: RollbackConflictCounts;
  /** Per-classification counts split by conflict reason code. */
  reasonCounts: {
    new: RollbackConflictReasonCounts;
    resolved: RollbackConflictReasonCounts;
    changed: RollbackConflictReasonCounts;
  };
}

export type RollbackConflictComparisonResult =
  | ({ status: "ok" } & RollbackConflictComparison)
  | { status: "missing-revisions"; missingVersions: number[] };

function emptyReasonCounts(): RollbackConflictReasonCounts {
  return { ROLLBACK_WOULD_BLOCK: 0, ROLLBACK_WOULD_REQUIRE_APPROVAL: 0 };
}

function sameRedactedConflict(a: RollbackConflict, b: RollbackConflict): boolean {
  if (a.reasonCode !== b.reasonCode) return false;
  if (a.ruleIds.length !== b.ruleIds.length) return false;
  return a.ruleIds.every((ruleId, index) => ruleId === b.ruleIds[index]);
}

/**
 * Compare the rollback conflicts of two candidate revisions against the same
 * in-flight payment snapshot. Pure and read-only: neither policy is activated
 * and no conflict data beyond the existing redacted fields is exposed.
 *
 * - `new`: the candidate revision conflicts with a payment the base does not.
 * - `resolved`: the base revision conflicts with a payment the candidate does not.
 * - `changed`: both conflict, but the reason code or rule ids differ
 *   (for example block vs. require approval).
 *
 * Results are ordered by payment reference so repeated runs are stable.
 */
export function compareRollbackConflicts(params: {
  baseVersion: number;
  candidateVersion: number;
  basePolicy: PolicyConfig;
  candidatePolicy: PolicyConfig;
  entries: AuditEntry[];
  usage?: DailyUsage;
}): RollbackConflictComparison {
  // Same snapshot feeds both evaluations: no second read, no write.
  const baseConflicts = findRollbackConflicts({
    candidatePolicy: params.basePolicy,
    entries: params.entries,
    usage: params.usage,
  });
  const candidateConflicts = findRollbackConflicts({
    candidatePolicy: params.candidatePolicy,
    entries: params.entries,
    usage: params.usage,
  });

  const baseById = new Map(baseConflicts.map((conflict) => [conflict.paymentId, conflict]));
  const candidateById = new Map(candidateConflicts.map((conflict) => [conflict.paymentId, conflict]));

  const paymentIds = Array.from(new Set([...baseById.keys(), ...candidateById.keys()])).sort((a, b) =>
    a.localeCompare(b),
  );

  const conflicts: RollbackConflictChange[] = [];
  const counts: RollbackConflictCounts = { new: 0, resolved: 0, changed: 0 };
  const reasonCounts = {
    new: emptyReasonCounts(),
    resolved: emptyReasonCounts(),
    changed: emptyReasonCounts(),
  };

  for (const paymentId of paymentIds) {
    const base = baseById.get(paymentId) ?? null;
    const candidate = candidateById.get(paymentId) ?? null;

    if (base && candidate) {
      if (sameRedactedConflict(base, candidate)) continue;
      conflicts.push({ paymentId, classification: "changed", base, candidate });
      counts.changed += 1;
      reasonCounts.changed[candidate.reasonCode] += 1;
      continue;
    }

    if (candidate) {
      conflicts.push({ paymentId, classification: "new", base: null, candidate });
      counts.new += 1;
      reasonCounts.new[candidate.reasonCode] += 1;
      continue;
    }

    if (base) {
      conflicts.push({ paymentId, classification: "resolved", base, candidate: null });
      counts.resolved += 1;
      reasonCounts.resolved[base.reasonCode] += 1;
    }
  }

  return {
    baseVersion: params.baseVersion,
    candidateVersion: params.candidateVersion,
    conflicts,
    counts,
    reasonCounts,
  };
}

function isMissingVersionError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "PolicyVersionNotFoundError" || error.message.includes("not found"))
  );
}

/**
 * Load two owned policy revisions and one account-scoped in-flight snapshot,
 * then compare their rollback conflicts. Read-only: neither revision is
 * activated and no store is written.
 *
 * A missing/inaccessible revision is returned as `status: "missing-revisions"`
 * so callers can tell it apart from a successful comparison with no conflicts
 * (`status: "ok"` and an empty `conflicts` list).
 */
export async function collectRollbackConflictComparison(params: {
  userId: string;
  baseVersion: number;
  candidateVersion: number;
}): Promise<RollbackConflictComparisonResult> {
  const versionNumbers = [params.baseVersion, params.candidateVersion];
  const loaded = await Promise.all(
    versionNumbers.map(async (version) => {
      try {
        return { ok: true as const, version, entry: await getPolicyVersionByNumber(version) };
      } catch (error) {
        if (isMissingVersionError(error)) {
          return { ok: false as const, version };
        }
        throw error;
      }
    }),
  );

  const missingVersions = Array.from(
    new Set(loaded.filter((item) => !item.ok).map((item) => item.version)),
  ).sort((a, b) => a - b);

  if (missingVersions.length > 0) {
    return { status: "missing-revisions", missingVersions };
  }

  const [base, candidate] = loaded as Array<
    { ok: true; version: number; entry: Awaited<ReturnType<typeof getPolicyVersionByNumber>> }
  >;

  // One account-scoped in-flight snapshot shared by both evaluations.
  const [entries, usage] = await Promise.all([
    listAuditEntries(params.userId),
    getDailyUsage(params.userId),
  ]);

  return {
    status: "ok",
    ...compareRollbackConflicts({
      baseVersion: params.baseVersion,
      candidateVersion: params.candidateVersion,
      basePolicy: base.entry.policy,
      candidatePolicy: candidate.entry.policy,
      entries,
      usage,
    }),
  };
}
