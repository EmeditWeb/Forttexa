import { createHash } from "node:crypto";

import type { AuditEntry } from "@/lib/types/domain";

export const GENESIS_HASH = "0".repeat(64);

export type ChainVerificationResult =
  | { valid: true; checkedCount: number; legacyCount: number }
  | {
      valid: false;
      reason: string;
      entryId?: string;
      index?: number;
      checkedCount: number;
      legacyCount: number;
    };

export interface ChainBoundaries {
  firstEntryHash?: string;
  lastEntryHash?: string;
}

export const DEFAULT_MAX_CHAIN_ROWS = 10_000;

export class AuditChainError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "AuditChainError";
    this.code = code;
    this.details = details;
  }
}

export interface VerifiedChain {
  entries: AuditEntry[];
  boundaries: ChainBoundaries;
  result: ChainVerificationResult;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(obj)
        .sort()
        .map((key) => [key, canonicalize(obj[key])]),
    );
  }
  return value ?? null;
}

/**
 * Deterministic SHA-256 over the entry fields and the previous link.
 * Keys are sorted so the same entry hashes the same way from any store.
 */
export function computeEntryHash(
  entry: Omit<AuditEntry, "entryHash"> & { previousHash: string },
): string {
  const input = {
    id: entry.id,
    timestamp: entry.timestamp,
    action: entry.action,
    decision: entry.decision,
    explanation: entry.explanation,
    triggeredPolicies: entry.triggeredPolicies,
    riskFindings: entry.riskFindings,
    stellarTxHash: entry.stellarTxHash ?? null,
    previousHash: entry.previousHash,
  };

  return createHash("sha256").update(JSON.stringify(canonicalize(input)), "utf8").digest("hex");
}

/**
 * Verifies either the stored raw links or complete audit entries. Raw link
 * rows retain the boolean contract used by storage; AuditEntry rows receive a
 * detailed result that also checks their canonical content hashes.
 */
export function getChainBoundaries(entries: AuditEntry[]): ChainBoundaries {
  const hashed = [...entries]
    .filter((entry) => Boolean(entry.entryHash && entry.previousHash))
    .sort((left, right) =>
      left.timestamp < right.timestamp ? -1 : left.timestamp > right.timestamp ? 1 : 0,
    );
  const firstEntryHash = hashed[0]?.entryHash;
  const lastEntryHash = hashed.at(-1)?.entryHash;
  return firstEntryHash && lastEntryHash ? { firstEntryHash, lastEntryHash } : {};
}

type RawHashRow = { hash: string; previousHash: string };

export function verifyHashChain(
  entries: AuditEntry[],
  boundaries?: ChainBoundaries,
): ChainVerificationResult;
export function verifyHashChain(rows: RawHashRow[]): boolean;
export function verifyHashChain(
  entries: AuditEntry[] | RawHashRow[],
  boundaries?: ChainBoundaries,
): ChainVerificationResult | boolean {
  if (entries.length > 0 && "hash" in entries[0] && !("entryHash" in entries[0])) {
    const rows = entries as RawHashRow[];
    for (let i = 1; i < rows.length; i++) {
      if (rows[i]!.previousHash !== rows[i - 1]!.hash) return false;
    }
    return true;
  }

  const sorted = [...entries as AuditEntry[]].sort((left, right) =>
    left.timestamp < right.timestamp ? -1 : left.timestamp > right.timestamp ? 1 : 0,
  );
  let expectedPreviousHash = GENESIS_HASH;
  let checkedCount = 0;
  let legacyCount = 0;
  let firstHashedEntryHash: string | undefined;
  let lastHashedEntryHash: string | undefined;

  for (let index = 0; index < sorted.length; index++) {
    const entry = sorted[index]!;
    if (!entry.entryHash || !entry.previousHash) {
      legacyCount++;
      continue;
    }

    const isFirstHashedEntry = firstHashedEntryHash === undefined;
    const previousHashValid = isFirstHashedEntry
      ? boundaries?.firstEntryHash !== undefined || entry.previousHash === GENESIS_HASH
      : entry.previousHash === expectedPreviousHash;
    if (!previousHashValid) {
      return {
        valid: false,
        reason: "previousHash mismatch — entry may be reordered or a prior entry was deleted",
        entryId: entry.id,
        index,
        checkedCount,
        legacyCount,
      };
    }

    const recomputed = computeEntryHash({ ...entry, previousHash: entry.previousHash });
    if (entry.entryHash !== recomputed) {
      return {
        valid: false,
        reason: "entryHash mismatch — entry content may have been modified",
        entryId: entry.id,
        index,
        checkedCount,
        legacyCount,
      };
    }

    expectedPreviousHash = entry.entryHash;
    firstHashedEntryHash ??= entry.entryHash;
    lastHashedEntryHash = entry.entryHash;
    checkedCount++;
  }

  if (
    boundaries?.firstEntryHash !== undefined &&
    firstHashedEntryHash !== boundaries.firstEntryHash
  ) {
    return {
      valid: false,
      reason: "chain start boundary mismatch — the first exported record may have been deleted",
      entryId: sorted.find((entry) => entry.entryHash)?.id,
      checkedCount,
      legacyCount,
    };
  }

  if (
    boundaries?.lastEntryHash !== undefined &&
    lastHashedEntryHash !== boundaries.lastEntryHash
  ) {
    return {
      valid: false,
      reason: "chain end boundary mismatch — the last exported record may have been deleted",
      entryId: [...sorted].reverse().find((entry) => entry.entryHash)?.id,
      checkedCount,
      legacyCount,
    };
  }

  return { valid: true, checkedCount, legacyCount };
}

/**
 * Single entry point for verifiers that must agree with each other (the audit
 * export route and the integrity route).
 *
 * The row cap is enforced before verification so an over-cap export is refused
 * without hashing every row, and the returned `boundaries` are the exact ones
 * the chain was verified against so callers can echo them in the response.
 *
 * Throws {@link AuditChainError} with code `audit_chain_row_cap_exceeded` when
 * the row cap is exceeded. A broken chain is reported through `result.valid`
 * rather than thrown, so callers choose how to surface the verifier's reason.
 */
export function verifyAuditChain(
  entries: AuditEntry[],
  options: { boundaries?: ChainBoundaries; maxRows?: number } = {},
): VerifiedChain {
  const maxRows = options.maxRows ?? DEFAULT_MAX_CHAIN_ROWS;
  if (entries.length > maxRows) {
    throw new AuditChainError(
      "audit_chain_row_cap_exceeded",
      `Audit chain exceeds the maximum of ${maxRows} rows.`,
      { maxRows, rowCount: entries.length },
    );
  }

  const boundaries = options.boundaries ?? getChainBoundaries(entries);
  const result = verifyHashChain(entries, boundaries) as ChainVerificationResult;
  return { entries, boundaries, result };
}
