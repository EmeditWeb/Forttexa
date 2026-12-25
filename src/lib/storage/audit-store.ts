import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";

import { GENESIS_HASH, computeEntryHash, verifyHashChain } from "@/lib/audit/hash-chain";
import type { AuditPagination } from "@/lib/audit/pagination";
import type { AuditWindow } from "@/lib/audit/decision-summary";
import {
  buildAnalyzerAvailabilitySummary,
  DEFAULT_ANALYZER_AVAILABILITY_WINDOW,
  type AnalyzerAvailabilitySummary,
} from "@/lib/ops/analyzer-availability";
import { runWithDatabase, runWithDatabaseStrict } from "@/lib/storage/db";
import { measureStorageOperation } from "@/lib/observability/storage-metrics";
import { getFortexaStoreDir, getFortexaStorePath, resolveContainedStorePath } from "@/lib/storage/paths";
import type { ContainedStorePath } from "@/lib/storage/paths";
import {
  compareSpendingWindows,
  type SpendingComparison,
  type SpendingComparisonOptions,
} from "@/lib/audit/spending-comparison";
import type { AuditEntry, DailyUsage, DecisionType } from "@/lib/types/domain";

type AuditStoreFile = {
  auditByUser: Record<string, AuditEntry[]>;
  usageByUser: Record<string, DailyUsage>;
};

export const AUDIT_EXPORT_MAX_ROWS = 10000;
export const AUDIT_EXPORT_PAGE_SIZE = 250;
const AUDIT_STORE_FILE_NAME = "audit.json";

export type AuditFilter = {
  from?: string;
  to?: string;
  decision?: string;
  domain?: string;
  actionId?: string;
};

export type AuditExportSnapshot = {
  upperBound: number;
  totalRows: number;
};

export type AuditExportPageEntry = {
  sequence: number;
  entry: AuditEntry;
};

const VALID_DECISIONS: DecisionType[] = [
  "APPROVE",
  "WARN",
  "REQUIRE_APPROVAL",
  "BLOCK",
];
const VALID_DECISION_SET = new Set<string>(VALID_DECISIONS);

const REDACTED = "[REDACTED]";

export function validateAuditFilter(filter: AuditFilter): string | null {
  if (filter.from !== undefined && isNaN(Date.parse(filter.from))) {
    return "Invalid 'from' date. Use ISO 8601 format (e.g. 2025-01-01T00:00:00Z).";
  }
  if (filter.to !== undefined && isNaN(Date.parse(filter.to))) {
    return "Invalid 'to' date. Use ISO 8601 format (e.g. 2025-01-01T00:00:00Z).";
  }
  if (
    filter.decision !== undefined &&
    !VALID_DECISION_SET.has(filter.decision)
  ) {
    return `Invalid decision '${filter.decision}'. Must be one of: ${VALID_DECISIONS.join(", ")}.`;
  }
  return null;
}

const CREDENTIAL_KEY_PATTERN =
  /(secret|token|password|passwd|api[_-]?key|apikey|authorization|auth|credential|private[_-]?key|access[_-]?key|bearer|cookie|session)/i;

function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item));
  }
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (CREDENTIAL_KEY_PATTERN.test(key)) {
        result[key] = REDACTED;
      } else {
        result[key] = redactValue(nested);
      }
    }
    return result;
  }
  return value;
}

export function redactAuditEntry(entry: AuditEntry): AuditEntry {
  return redactValue(entry) as AuditEntry;
}

export type AuditExportResult =
  | { ok: true; entries: AuditEntry[] }
  | { ok: false; error: string; code: "CHAIN_INVALID" | "ROW_CAP_EXCEEDED" };

export async function exportVerifiedAuditEntries(
  userId: string,
  filter?: AuditFilter,
): Promise<AuditExportResult> {
  const entries = await listAuditEntries(userId, filter);
  return verifyAndRedactExport(entries);
}

export function verifyAndRedactExport(
  entries: AuditEntry[],
): AuditExportResult {
  if (entries.length > AUDIT_EXPORT_MAX_ROWS) {
    return {
      ok: false,
      code: "ROW_CAP_EXCEEDED",
      error: `Audit export exceeds maximum of ${AUDIT_EXPORT_MAX_ROWS} rows.`,
    };
  }

  const ordered = [...entries].sort((a, b) =>
    a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0,
  );

  const isValid = verifyHashChain(
    ordered.map((entry) => ({
      hash: entry.entryHash ?? "",
      previousHash: entry.previousHash ?? GENESIS_HASH,
    })),
  );
  if (!isValid) {
    return {
      ok: false,
      code: "CHAIN_INVALID",
      error: "Audit hash chain failed verification.",
    };
  }

  return { ok: true, entries: ordered.map((entry) => redactAuditEntry(entry)) };
}

function applyFilter(
  entries: AuditEntry[],
  filter?: AuditFilter,
): AuditEntry[] {
  if (!filter) return entries;

  const { from, to, decision, domain, actionId } = filter;

  return entries.filter((entry) => {
    if (from !== undefined && entry.timestamp < from) return false;
    if (to !== undefined && entry.timestamp > to) return false;
    if (decision !== undefined && entry.decision !== decision) return false;
    if (
      domain !== undefined &&
      !entry.action.domain.toLowerCase().includes(domain.toLowerCase())
    )
      return false;
    if (
      actionId !== undefined &&
      !entry.action.id.toLowerCase().includes(actionId.toLowerCase())
    )
      return false;
    return true;
  });
}

const storePath = getFortexaStorePath(AUDIT_STORE_FILE_NAME);
let fallbackMutationQueue = Promise.resolve();

function withFallbackMutationLock<T>(operation: () => Promise<T>): Promise<T> {
  const result = fallbackMutationQueue.then(operation, operation);
  fallbackMutationQueue = result.then(() => undefined, () => undefined);
  return result;
}

const baselineUsage: DailyUsage = {
  spentXLM: 0,
  toolCalls: 0,
  lastUpdated: new Date().toISOString(),
};

/**
 * Opens the audit file store, creating it if missing, and returns its path.
 * The path comes only from resolveContainedStorePath, so a name that escapes
 * the data directory (`..`, an absolute path, or a symlink pointing outside)
 * throws StoragePathError before anything is read or written.
 */
export async function openAuditFileStore(fileName: string = AUDIT_STORE_FILE_NAME): Promise<ContainedStorePath> {
  await fs.mkdir(getFortexaStoreDir(), { recursive: true });
  const storePath = await resolveContainedStorePath(fileName);
  try {
    await fs.access(storePath);
  } catch {
    const initial: AuditStoreFile = {
      auditByUser: {},
      usageByUser: {},
    };
    await fs.writeFile(storePath, JSON.stringify(initial, null, 2), "utf8");
  }
  return storePath;
}

async function readStore(): Promise<AuditStoreFile> {
  const storePath = await openAuditFileStore();
  const raw = await fs.readFile(storePath, "utf8");
  return JSON.parse(raw) as AuditStoreFile;
}

async function writeStore(store: AuditStoreFile) {
  const tempPath = `${storePath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tempPath, JSON.stringify(store, null, 2), "utf8");
    await fs.rename(tempPath, storePath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

function nextAuditTimestamp(timestamp: string, previousTimestamp?: string) {
  const requested = Date.parse(timestamp);
  const previous = previousTimestamp ? Date.parse(previousTimestamp) : Number.NEGATIVE_INFINITY;
  return new Date(Math.max(requested, previous + 1)).toISOString();
}

/**
 * Single-record lookup scoped to the owner. `user_id` is always part of the
 * query, so a record belonging to another account is indistinguishable from a
 * record that does not exist.
 */
export async function getAuditEntryForUser(
  userId: string,
  entryId: string,
): Promise<AuditEntry | null> {
  if (!userId || !entryId) return null;

  return measureStorageOperation("audit", "read", async () => {
    const db = await runWithDatabase("getAuditEntryForUser", async (pool) => {
      const result = await pool.query<{ payload: AuditEntry }>(
        `
        SELECT payload
        FROM fortexa_audit_entries
        WHERE user_id = $1 AND id = $2
        LIMIT 1
      `,
        [userId, entryId],
      );

      return result.rows[0]?.payload ?? null;
    });

    if (db.available) {
      return db.value;
    }

    const store = await readStore();
    return (store.auditByUser[userId] ?? []).find((entry) => entry.id === entryId) ?? null;
  });
}

export async function getAuditEntryById(userId: string, entryId: string) {
  return (await getAuditEntryForUser(userId, entryId)) ?? undefined;
}

const AUDIT_EXPORT_FILTER_SQL = `
  AND ($2::timestamptz IS NULL OR timestamp >= $2::timestamptz)
  AND ($3::timestamptz IS NULL OR timestamp <= $3::timestamptz)
  AND ($4::text IS NULL OR payload->>'decision' = $4)
  AND ($5::text IS NULL OR lower(payload #>> '{action,domain}') LIKE '%' || lower($5) || '%')
  AND ($6::text IS NULL OR lower(payload #>> '{action,id}') LIKE '%' || lower($6) || '%')
`;

function auditFilterParams(userId: string, filter?: AuditFilter) {
  return [
    userId,
    filter?.from ?? null,
    filter?.to ?? null,
    filter?.decision ?? null,
    filter?.domain ?? null,
    filter?.actionId ?? null,
  ];
}

export async function getAuditExportSnapshot(
  userId: string,
  filter?: AuditFilter,
): Promise<AuditExportSnapshot> {
  return measureStorageOperation("audit", "read", async () => {
    const db = await runWithDatabase("getAuditExportSnapshot", async (pool) => {
      const result = await pool.query<{ upper_bound: string; total_rows: string }>(
        `
          SELECT
            COALESCE(MAX(chain_sequence), 0)::text AS upper_bound,
            COUNT(*) FILTER (WHERE
              ($2::timestamptz IS NULL OR timestamp >= $2::timestamptz)
              AND ($3::timestamptz IS NULL OR timestamp <= $3::timestamptz)
              AND ($4::text IS NULL OR payload->>'decision' = $4)
              AND ($5::text IS NULL OR lower(payload #>> '{action,domain}') LIKE '%' || lower($5) || '%')
              AND ($6::text IS NULL OR lower(payload #>> '{action,id}') LIKE '%' || lower($6) || '%')
            )::text AS total_rows
          FROM fortexa_audit_entries
          WHERE user_id = $1
        `,
        auditFilterParams(userId, filter),
      );
      return {
        upperBound: Number(result.rows[0]?.upper_bound ?? 0),
        totalRows: Number(result.rows[0]?.total_rows ?? 0),
      };
    });

    if (db.available) return db.value;

    const store = await readStore();
    const entries = store.auditByUser[userId] ?? [];
    return {
      upperBound: entries.length,
      totalRows: applyFilter(entries, filter).length,
    };
  });
}

export async function listAuditExportPage(
  userId: string,
  filter: AuditFilter | undefined,
  afterSequence: number,
  upperBound: number,
  limit: number,
): Promise<AuditExportPageEntry[]> {
  return measureStorageOperation("audit", "read", async () => {
    const db = await runWithDatabase("listAuditExportPage", async (pool) => {
      const result = await pool.query<{ chain_sequence: string; payload: AuditEntry }>(
        `
          SELECT chain_sequence, payload
          FROM fortexa_audit_entries
          WHERE user_id = $1
            AND chain_sequence > $7
            AND chain_sequence <= $8
            ${AUDIT_EXPORT_FILTER_SQL}
          ORDER BY chain_sequence ASC
          LIMIT $9
        `,
        [...auditFilterParams(userId, filter), afterSequence, upperBound, limit],
      );
      return result.rows.map((row) => ({
        sequence: Number(row.chain_sequence),
        entry: row.payload,
      }));
    });

    if (db.available) return db.value;

    const store = await readStore();
    return (store.auditByUser[userId] ?? [])
      .slice(0, upperBound)
      .map((entry, index) => ({ sequence: index + 1, entry }))
      .filter(({ sequence, entry }) =>
        sequence > afterSequence && applyFilter([entry], filter).length > 0,
      )
      .slice(0, limit);
  });
}

/**
 * Loads a small set of entries for one authenticated user only. Missing ids
 * resolve to null so callers cannot tell a deleted record from another
 * account's record.
 */
export async function getAuditEntriesByIds(
  userId: string,
  entryIds: string[],
): Promise<Array<AuditEntry | null>> {
  const entries = await listAuditEntries(userId);
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  return entryIds.map((entryId) => byId.get(entryId) ?? null);
}

/**
 * Operator-facing analyzer availability summary over a bounded window.
 * Reads audit entries across users only to produce aggregate bucket counts;
 * it never returns ids, users, actions or payment payloads.
 */
export async function getAnalyzerAvailabilitySummary(options: {
  windowMinutes?: number;
  now?: Date | string | number;
  bucketCount?: number;
} = {}): Promise<AnalyzerAvailabilitySummary> {
  const windowMinutes = options.windowMinutes ?? DEFAULT_ANALYZER_AVAILABILITY_WINDOW;
  const endDate = options.now instanceof Date
    ? new Date(options.now.getTime())
    : new Date(options.now ?? Date.now());
  if (!Number.isFinite(endDate.getTime())) {
    throw new Error("now must be a valid date.");
  }

  const start = new Date(endDate.getTime() - windowMinutes * 60_000).toISOString();
  const end = endDate.toISOString();
  const entriesByUser = await listAllAuditEntriesByUser({ from: start, to: end });
  const entries = Object.values(entriesByUser).flat();

  return buildAnalyzerAvailabilitySummary(entries, {
    now: endDate,
    windowMinutes,
    bucketCount: options.bucketCount,
  });
}

async function listAuditEntriesCore(
  userId: string,
  filter?: AuditFilter,
  pagination?: AuditPagination,
) {
  const db = await runWithDatabase("listAuditEntries", async (pool) => {
    const query = `
        SELECT payload
        FROM fortexa_audit_entries
        WHERE user_id = $1
        ORDER BY timestamp DESC, chain_sequence DESC
      `;
    const result = pagination && filter === undefined
      ? await pool.query<{ payload: AuditEntry }>(
          `${query} LIMIT $2 OFFSET $3`,
          [userId, pagination.limit, pagination.offset],
        )
      : await pool.query<{ payload: AuditEntry }>(query, [userId]);

    return applyFilter(
      result.rows.map((row) => row.payload),
      filter,
    );
  });

  if (db.available) {
    return db.value;
  }

  const store = await readStore();
  const entries = store.auditByUser[userId] ?? [];
  const filtered = applyFilter(
    [...entries].sort((a, b) =>
      a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0,
    ),
    filter,
  );
  return pagination
    ? filtered.slice(pagination.offset, pagination.offset + pagination.limit)
    : filtered;
}

export function listAuditEntries(
  userId: string,
  filter?: AuditFilter,
  pagination?: AuditPagination,
) {
  return measureStorageOperation("audit", "read", () =>
    listAuditEntriesCore(userId, filter, pagination),
  );
}

/** Read only the signed-in user's entries in a validated, bounded UTC day window. */
export async function listAuditEntriesInWindow(userId: string, window: AuditWindow): Promise<AuditEntry[]> {
  return measureStorageOperation("audit", "read", async () => {
    const db = await runWithDatabase("listAuditEntriesInWindow", async (pool) => {
      const result = await pool.query<{ payload: AuditEntry }>(
        `SELECT payload FROM fortexa_audit_entries
       WHERE user_id = $1 AND timestamp >= $2::timestamptz AND timestamp < $3::timestamptz
       ORDER BY timestamp DESC, chain_sequence DESC`,
        [userId, window.start, window.endExclusive],
      );
      return result.rows.map((row) => row.payload);
    });
    if (db.available) return db.value;

    const store = await readStore();
    return (store.auditByUser[userId] ?? [])
      .filter((entry) => entry.timestamp >= window.start && entry.timestamp < window.endExclusive)
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  });
}

export const RELATED_TRIGGER_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * Related decisions by policy trigger (#87): other audit entries for the same
 * user whose `triggeredPolicies` contains the exact trigger code.
 *
 * Exact element match only — `LIMIT` must not match `LIMIT_EXCEEDED`, and a
 * code that appears only in `riskFindings` never matches. The database and
 * file implementations apply the same filtering and ordering (timestamp
 * descending, id descending as the tiebreak) and the same bounded
 * pagination, so a page means the same thing on either store.
 */
export function entryMatchesTrigger(entry: AuditEntry, triggerCode: string): boolean {
  return (
    Array.isArray(entry.triggeredPolicies) &&
    entry.triggeredPolicies.some((code) => code === triggerCode)
  );
}

function compareRelatedEntries(a: AuditEntry, b: AuditEntry): number {
  if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? 1 : -1;
  if (a.id !== b.id) return a.id < b.id ? 1 : -1;
  return 0;
}

export async function listRelatedAuditEntries(
  userId: string,
  triggerCode: string,
  pagination: AuditPagination,
  options: { excludeEntryId?: string } = {},
): Promise<AuditEntry[]> {
  const excludeEntryId = options.excludeEntryId ?? null;
  return measureStorageOperation("audit", "read", async () => {
    const db = await runWithDatabase("listRelatedAuditEntries", async (pool) => {
      const result = await pool.query<{ payload: AuditEntry }>(
        `
        SELECT payload
        FROM fortexa_audit_entries
        WHERE user_id = $1
          AND payload -> 'triggeredPolicies' @> jsonb_build_array($2::text)
          AND ($3::text IS NULL OR id <> $3)
        ORDER BY timestamp DESC, id DESC
        LIMIT $4 OFFSET $5
      `,
        [userId, triggerCode, excludeEntryId, pagination.limit, pagination.offset],
      );
      return result.rows.map((row) => row.payload);
    });

    if (db.available) {
      return db.value;
    }

    const store = await readStore();
    const entries = store.auditByUser[userId] ?? [];
    return entries
      .filter(
        (entry) =>
          entryMatchesTrigger(entry, triggerCode) &&
          (excludeEntryId === null || entry.id !== excludeEntryId),
      )
      .sort(compareRelatedEntries)
      .slice(pagination.offset, pagination.offset + pagination.limit);
  });
}

/**
 * Server-side spending comparison for one account across two equal adjacent
 * UTC windows. Reads only the supplied user's entries so accounts never mix.
 */
export async function getSpendingComparison(
  userId: string,
  options: SpendingComparisonOptions = {},
): Promise<SpendingComparison> {
  const entries = await listAuditEntries(userId);
  return compareSpendingWindows(entries, options);
}

async function listAllAuditEntriesByUserCore(filter?: AuditFilter) {
  const db = await runWithDatabase(
    "listAllAuditEntriesByUser",
    async (pool) => {
      const result = await pool.query<{ user_id: string; payload: AuditEntry }>(
        `
        SELECT user_id, payload
        FROM fortexa_audit_entries
        ORDER BY timestamp DESC, chain_sequence DESC
      `,
      );

      const grouped: Record<string, AuditEntry[]> = {};

      for (const row of result.rows) {
        grouped[row.user_id] ??= [];
        grouped[row.user_id].push(row.payload);
      }

      for (const userId of Object.keys(grouped)) {
        grouped[userId] = applyFilter(grouped[userId], filter);
      }

      return grouped;
    },
  );

  if (db.available) {
    return db.value;
  }

  const store = await readStore();
  const result: Record<string, AuditEntry[]> = {};

  for (const [userId, entries] of Object.entries(store.auditByUser)) {
    const filtered = applyFilter(
      [...entries].sort((a, b) =>
        a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0,
      ),
      filter,
    );
    if (filtered.length > 0) {
      result[userId] = filtered;
    }
  }

  return result;
}

export async function countAuditEntriesWithStellarTxHash(): Promise<number> {
  return measureStorageOperation("audit", "read", async () => {
    const db = await runWithDatabase(
      "countAuditEntriesWithStellarTxHash",
      async (pool) => {
        const result = await pool.query<{ count: string | number }>(
          `
        SELECT COUNT(*) AS count
        FROM fortexa_audit_entries
        WHERE NULLIF(payload ->> 'stellarTxHash', '') IS NOT NULL
      `,
        );
        return Number(result.rows[0]?.count ?? 0);
      },
    );

    if (db.available) {
      return db.value;
    }

    const store = await readStore();
    return Object.values(store.auditByUser).reduce(
      (count, entries) => count + entries.filter((entry) => Boolean(entry.stellarTxHash)).length,
      0,
    );
  });
}

async function appendAuditEntryCore(userId: string, entry: AuditEntry) {
  const db = await runWithDatabaseStrict("appendAuditEntry", async (pool) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [userId]);

      const prevResult = await client.query<{ entry_hash: string; timestamp: string; chain_sequence: string }>(
        `
          SELECT entry_hash, timestamp, chain_sequence
          FROM fortexa_audit_entries
          WHERE user_id = $1
            AND entry_hash IS NOT NULL
          ORDER BY chain_sequence DESC
          LIMIT 1
        `,
        [userId],
      );

      const previous = prevResult.rows[0];
      const previousHash = previous?.entry_hash ?? GENESIS_HASH;
      const timestamp = nextAuditTimestamp(entry.timestamp, previous?.timestamp);
      const sequenceResult = await client.query<{ next_sequence: string }>(
        `SELECT COALESCE(MAX(chain_sequence), 0) + 1 AS next_sequence FROM fortexa_audit_entries WHERE user_id = $1`,
        [userId],
      );
      const sequence = Number(sequenceResult.rows[0]?.next_sequence ?? 1);
      const entryHash = computeEntryHash({ ...entry, timestamp, previousHash });
      const enriched: AuditEntry = { ...entry, timestamp, previousHash, entryHash };

      await client.query(
        `
          INSERT INTO fortexa_audit_entries (id, user_id, timestamp, payload, entry_hash, chain_sequence)
          VALUES ($1, $2, $3::timestamptz, $4::jsonb, $5, $6)
        `,
        [enriched.id, userId, enriched.timestamp, JSON.stringify(enriched), enriched.entryHash, sequence],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  });

  if (db.available) {
    return;
  }

  await withFallbackMutationLock(async () => {
    const store = await readStore();
    const existing = store.auditByUser[userId] ?? [];
    const lastHashed = [...existing].reverse().find((storedEntry) => storedEntry.entryHash);
    const previousHash = lastHashed?.entryHash ?? GENESIS_HASH;
    const timestamp = nextAuditTimestamp(entry.timestamp, existing.at(-1)?.timestamp);
    const entryHash = computeEntryHash({ ...entry, timestamp, previousHash });
    const enriched: AuditEntry = { ...entry, timestamp, previousHash, entryHash };

    existing.push(enriched);
    store.auditByUser[userId] = existing;
    await writeStore(store);
  });
}

async function getDailyUsageCore(userId: string) {
  const db = await runWithDatabase("getDailyUsage", async (pool) => {
    const result = await pool.query<{
      spent_xlm: number;
      tool_calls: number;
      last_updated: string;
    }>(
      `
        SELECT spent_xlm, tool_calls, last_updated
        FROM fortexa_usage
        WHERE user_id = $1
      `,
      [userId],
    );

    const row = result.rows[0];
    if (!row) {
      return {
        ...baselineUsage,
        lastUpdated: new Date().toISOString(),
      };
    }

    return {
      spentXLM: row.spent_xlm,
      toolCalls: row.tool_calls,
      lastUpdated: new Date(row.last_updated).toISOString(),
    };
  });

  if (db.available) {
    return db.value;
  }

  const store = await readStore();
  return (
    store.usageByUser[userId] ?? {
      ...baselineUsage,
      lastUpdated: new Date().toISOString(),
    }
  );
}

async function consumeUsageCore(userId: string, amountXLM: number) {
  const db = await runWithDatabase("consumeUsage", async (pool) => {
    const current = await pool.query<{
      spent_xlm: number;
      tool_calls: number;
    }>(
      `
        SELECT spent_xlm, tool_calls
        FROM fortexa_usage
        WHERE user_id = $1
      `,
      [userId],
    );

    const spentXLM = (current.rows[0]?.spent_xlm ?? 0) + amountXLM;
    const toolCalls = (current.rows[0]?.tool_calls ?? 0) + 1;
    const updatedAt = new Date().toISOString();

    await pool.query(
      `
        INSERT INTO fortexa_usage (user_id, spent_xlm, tool_calls, last_updated)
        VALUES ($1, $2, $3, $4::timestamptz)
        ON CONFLICT (user_id)
        DO UPDATE SET
          spent_xlm = EXCLUDED.spent_xlm,
          tool_calls = EXCLUDED.tool_calls,
          last_updated = EXCLUDED.last_updated
      `,
      [userId, spentXLM, toolCalls, updatedAt],
    );
  });

  if (db.available) {
    return;
  }

  await withFallbackMutationLock(async () => {
    const store = await readStore();
    const current = store.usageByUser[userId] ?? {
      ...baselineUsage,
      lastUpdated: new Date().toISOString(),
    };

    store.usageByUser[userId] = {
      spentXLM: current.spentXLM + amountXLM,
      toolCalls: current.toolCalls + 1,
      lastUpdated: new Date().toISOString(),
    };

    await writeStore(store);
  });
}

async function resetAuditStateCore(userId: string) {
  const db = await runWithDatabase("resetAuditState", async (pool) => {
    await pool.query("DELETE FROM fortexa_audit_entries WHERE user_id = $1", [
      userId,
    ]);
    await pool.query(
      `
        INSERT INTO fortexa_usage (user_id, spent_xlm, tool_calls, last_updated)
        VALUES ($1, 0, 0, $2::timestamptz)
        ON CONFLICT (user_id)
        DO UPDATE SET
          spent_xlm = EXCLUDED.spent_xlm,
          tool_calls = EXCLUDED.tool_calls,
          last_updated = EXCLUDED.last_updated
      `,
      [userId, new Date().toISOString()],
    );
  });

  if (db.available) {
    return;
  }

  await withFallbackMutationLock(async () => {
    const store = await readStore();
    store.auditByUser[userId] = [];
    store.usageByUser[userId] = {
      ...baselineUsage,
      lastUpdated: new Date().toISOString(),
    };
    await writeStore(store);
  });
}

export function listAllAuditEntriesByUser(filter?: AuditFilter) {
  return measureStorageOperation("audit", "read", () =>
    listAllAuditEntriesByUserCore(filter),
  );
}

export function appendAuditEntry(userId: string, entry: AuditEntry) {
  return measureStorageOperation("audit", "write", () =>
    appendAuditEntryCore(userId, entry),
  );
}

export function getDailyUsage(userId: string) {
  return measureStorageOperation("audit", "read", () => getDailyUsageCore(userId));
}

export function consumeUsage(userId: string, amountXLM: number) {
  return measureStorageOperation("audit", "write", () =>
    consumeUsageCore(userId, amountXLM),
  );
}

export function resetAuditState(userId: string) {
  return measureStorageOperation("audit", "write", () => resetAuditStateCore(userId));
}
