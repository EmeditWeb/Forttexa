import { promises as fs } from "node:fs";

import { buildPaymentJourney, normalizeTransactionHash } from "@/lib/audit/payment-journey";
import type { PaymentJourney, SubmissionRecord } from "@/lib/audit/payment-journey";
import {
  getStellarExplorerTransactionUrl,
  getStellarNetworkPassphrase,
  STELLAR_TESTNET_NETWORK_PASSPHRASE,
} from "@/lib/stellar/network";
import { runWithDatabaseNoMigrate } from "@/lib/storage/db";
import { resolveContainedStorePath } from "@/lib/storage/paths";
import type { AuditEntry } from "@/lib/types/domain";

type JourneyRecords = { entries: AuditEntry[]; submissions: SubmissionRecord[] };

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * Keep the few fields the journey needs from a stored submission.
 *
 * A row can be a database row (snake_case) or a file-store record (camelCase),
 * and can predate the transaction id column. `payment.status` is "submitted"
 * only when Horizon reported success, and `payment.ledger` is the ledger that
 * included the transaction, so both are required before calling it confirmed.
 */
function toSubmissionRecord(raw: unknown): SubmissionRecord | null {
  const row = asObject(raw);
  const payment = asObject(asObject(row.result).payment);
  const transactionHash = normalizeTransactionHash(row.transaction_id ?? row.transactionId ?? payment.hash);
  if (transactionHash === null) return null;

  const statusCode = row.status_code ?? row.statusCode ?? 200;
  const succeeded =
    row.state !== "in_flight" &&
    statusCode === 200 &&
    payment.status === "submitted" &&
    normalizeTransactionHash(payment.hash) === transactionHash;
  const ledger = payment.ledger;

  return {
    transactionHash,
    recordedAt: asText(row.created_at ?? row.createdAt),
    settledAt: asText(row.updated_at ?? row.updatedAt ?? row.created_at ?? row.createdAt),
    confirmedLedger:
      succeeded && typeof ledger === "number" && Number.isSafeInteger(ledger) && ledger > 0 ? ledger : null,
  };
}

function toSubmissionRecords(rows: unknown[]): SubmissionRecord[] {
  return rows.flatMap((row) => toSubmissionRecord(row) ?? []);
}

/** Read a store file without creating it: a lookup must not leave files behind. */
async function readStoreFile(fileName: string): Promise<Record<string, unknown>> {
  const storePath = await resolveContainedStorePath(fileName);
  try {
    return asObject(JSON.parse(await fs.readFile(storePath, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

async function readFileRecords(userId: string): Promise<JourneyRecords> {
  const [audit, idempotency] = await Promise.all([
    readStoreFile("audit.json"),
    readStoreFile("submit-idempotency.json"),
  ]);

  const byUser = asObject(audit.auditByUser);
  const entries = Object.hasOwn(byUser, userId) ? byUser[userId] : [];
  const submissions = Object.values(asObject(idempotency.records)).filter(
    (record) => asObject(record).userId === userId,
  );

  return {
    entries: Array.isArray(entries) ? (entries as AuditEntry[]) : [],
    submissions: toSubmissionRecords(submissions),
  };
}

/**
 * Both queries are limited to one user in SQL. A database failure is thrown
 * instead of falling back to the file store: an empty fallback would read as
 * "no transaction was recorded".
 */
async function readRecords(userId: string): Promise<JourneyRecords> {
  const db = await runWithDatabaseNoMigrate(async (pool) => {
    try {
      const entries = await pool.query<{ payload: AuditEntry }>(
        "SELECT payload FROM fortexa_audit_entries WHERE user_id = $1",
        [userId],
      );
      const submissions = await pool.query<{ record: unknown }>(
        "SELECT to_jsonb(s) AS record FROM fortexa_submit_idempotency AS s WHERE s.user_id = $1",
        [userId],
      );
      return {
        ok: true as const,
        records: {
          entries: entries.rows.map((row) => row.payload),
          submissions: toSubmissionRecords(submissions.rows.map((row) => row.record)),
        },
      };
    } catch (error) {
      return { ok: false as const, error };
    }
  });

  if (!db.available) return readFileRecords(userId);
  if (!db.value.ok) throw db.value.error;
  return db.value.records;
}

function testnetExplorerUrl(transactionHash: string): string | null {
  const passphrase = getStellarNetworkPassphrase();
  return passphrase === STELLAR_TESTNET_NETWORK_PASSPHRASE
    ? getStellarExplorerTransactionUrl(transactionHash, passphrase)
    : null;
}

/** Read-only lookup. Returns null when this user has no such decision. */
export async function getPaymentJourney(userId: string, entryId: string): Promise<PaymentJourney | null> {
  const records = await readRecords(userId);
  return buildPaymentJourney({ entryId, ...records, explorerUrlFor: testnetExplorerUrl });
}
