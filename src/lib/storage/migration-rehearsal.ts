import { randomBytes } from "node:crypto";

import { STORAGE_MIGRATIONS, type SqlMigration } from "@/lib/storage/migrations";

/**
 * Migration rehearsal (#119): prove an upgrade path works before deploying it,
 * without ever opening the production database.
 *
 * The rehearsal creates a throwaway database on a caller-supplied admin
 * connection, replays the production migration registry from a selectable
 * historical revision with synthetic data in place, applies the remaining
 * revisions, validates the expected tables and that the synthetic rows
 * survived, re-runs the whole registry to prove rerun behaviour, and drops
 * the throwaway database even when a revision fails.
 */

export type RehearsalClient = {
  query: <T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => Promise<{ rows: T[] }>;
};

export type RehearsalConnection = {
  client: RehearsalClient;
  close: () => Promise<void>;
};

export type MigrationRehearsalReport = {
  database: string;
  fromRevision: string | null;
  appliedBeforeSeed: string[];
  appliedAfterSeed: string[];
  rerunApplied: string[];
  tables: string[];
  syntheticRowsRetained: boolean;
  firstFailedRevision: string | null;
  cleanedUp: boolean;
};

export class MigrationRehearsalError extends Error {
  readonly report: MigrationRehearsalReport;

  constructor(message: string, report: MigrationRehearsalReport, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "MigrationRehearsalError";
    this.report = report;
  }
}

export const EXPECTED_REHEARSAL_TABLES = [
  "fortexa_audit_entries",
  "fortexa_policy_history",
  "fortexa_policy_state",
  "fortexa_schema_migrations",
  "fortexa_submit_idempotency",
  "fortexa_usage",
  "fortexa_wallets",
] as const;

const DATABASE_NAME_PATTERN = /^fortexa_rehearsal_[a-z0-9_]+$/;
const SYNTHETIC_USER_ID = "rehearsal-synthetic-user";
const SYNTHETIC_AUDIT_ID = "rehearsal-synthetic-audit-entry";

export function generateRehearsalDatabaseName(): string {
  return `fortexa_rehearsal_${randomBytes(6).toString("hex")}`;
}

/**
 * Refuse an admin connection that points at the production database itself.
 * The rehearsal only ever creates/drops its own throwaway database, but the
 * admin URL must still be a maintenance database (e.g. `postgres`) on a
 * non-production server, never the application's DATABASE_URL.
 */
export function assertRehearsalAdminUrl(
  adminUrl: string,
  productionUrl: string | undefined,
): void {
  let admin: URL;
  try {
    admin = new URL(adminUrl);
  } catch {
    throw new Error("FORTEXA_REHEARSAL_ADMIN_URL is not a valid URL.");
  }
  if (admin.protocol !== "postgres:" && admin.protocol !== "postgresql:") {
    throw new Error("FORTEXA_REHEARSAL_ADMIN_URL must be a postgres:// URL.");
  }
  if (productionUrl) {
    let production: URL | null = null;
    try {
      production = new URL(productionUrl);
    } catch {
      production = null;
    }
    if (
      production &&
      admin.hostname === production.hostname &&
      (admin.port || "5432") === (production.port || "5432") &&
      admin.pathname === production.pathname
    ) {
      throw new Error(
        "Refusing to rehearse: FORTEXA_REHEARSAL_ADMIN_URL points at the production database (same host and database as DATABASE_URL). Use a maintenance database on a non-production server.",
      );
    }
  }
}

async function applyMigrations(
  client: RehearsalClient,
  migrations: SqlMigration[],
  report: MigrationRehearsalReport,
): Promise<string[]> {
  const appliedResult = await client.query<{ id: string }>(
    "SELECT id FROM fortexa_schema_migrations",
  );
  const appliedSet = new Set(appliedResult.rows.map((row) => row.id));
  const appliedNow: string[] = [];

  for (const migration of migrations) {
    if (appliedSet.has(migration.id)) continue;
    await client.query("BEGIN");
    try {
      await client.query(migration.sql);
      await client.query("INSERT INTO fortexa_schema_migrations (id) VALUES ($1)", [
        migration.id,
      ]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      report.firstFailedRevision = migration.id;
      throw new MigrationRehearsalError(
        `Migration rehearsal failed at revision ${migration.id}; later revisions were not attempted.`,
        report,
        error,
      );
    }
    appliedSet.add(migration.id);
    appliedNow.push(migration.id);
  }
  return appliedNow;
}

async function seedSyntheticData(client: RehearsalClient): Promise<void> {
  const now = new Date().toISOString();
  await client.query(
    `INSERT INTO fortexa_wallets (user_id, public_key, source, provider, created_at, updated_at)
     VALUES ($1, $2, 'rehearsal', NULL, $3, $3)
     ON CONFLICT (user_id) DO NOTHING`,
    [SYNTHETIC_USER_ID, "GREHEARSALSYNTHETICKEY", now],
  );
  await client.query(
    `INSERT INTO fortexa_audit_entries (id, user_id, timestamp, payload)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (id) DO NOTHING`,
    [
      SYNTHETIC_AUDIT_ID,
      SYNTHETIC_USER_ID,
      now,
      JSON.stringify({ rehearsal: true, note: "synthetic row; must survive upgrade" }),
    ],
  );
  await client.query(
    `INSERT INTO fortexa_usage (user_id, spent_xlm, tool_calls, last_updated)
     VALUES ($1, 1.5, 3, $2)
     ON CONFLICT (user_id) DO NOTHING`,
    [SYNTHETIC_USER_ID, now],
  );
}

async function validateRehearsal(
  client: RehearsalClient,
  report: MigrationRehearsalReport,
): Promise<void> {
  const tablesResult = await client.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name LIKE 'fortexa_%'
     ORDER BY table_name`,
  );
  report.tables = tablesResult.rows.map((row) => row.table_name);
  const missing = EXPECTED_REHEARSAL_TABLES.filter(
    (table) => !report.tables.includes(table),
  );
  if (missing.length > 0) {
    throw new MigrationRehearsalError(
      `Migration rehearsal finished but expected tables are missing: ${missing.join(", ")}.`,
      report,
    );
  }

  const retained = await client.query<{ wallets: string; audits: string; usage: string }>(
    `SELECT
       (SELECT COUNT(*) FROM fortexa_wallets WHERE user_id = $1) AS wallets,
       (SELECT COUNT(*) FROM fortexa_audit_entries WHERE id = $2) AS audits,
       (SELECT COUNT(*) FROM fortexa_usage WHERE user_id = $1) AS usage`,
    [SYNTHETIC_USER_ID, SYNTHETIC_AUDIT_ID],
  );
  const row = retained.rows[0];
  report.syntheticRowsRetained =
    Number(row?.wallets ?? 0) === 1 &&
    Number(row?.audits ?? 0) === 1 &&
    Number(row?.usage ?? 0) === 1;
  if (!report.syntheticRowsRetained) {
    throw new MigrationRehearsalError(
      "Migration rehearsal lost synthetic data during the upgrade; data retention check failed.",
      report,
    );
  }
}

export type MigrationRehearsalOptions = {
  /** Admin (maintenance-database) client used only to create/drop the throwaway database. */
  admin: RehearsalClient;
  /** Connect to the freshly created throwaway database by name. */
  connect: (database: string) => Promise<RehearsalConnection>;
  /** Historical revision to start from (inclusive); null/undefined = fresh install. */
  fromRevision?: string | null;
  migrations?: SqlMigration[];
  databaseName?: string;
};

export async function rehearseMigrations(
  options: MigrationRehearsalOptions,
): Promise<MigrationRehearsalReport> {
  const migrations = options.migrations ?? STORAGE_MIGRATIONS;
  const fromRevision = options.fromRevision ?? null;
  const fromIndex =
    fromRevision === null
      ? -1
      : migrations.findIndex((migration) => migration.id === fromRevision);
  if (fromRevision !== null && fromIndex === -1) {
    throw new Error(
      `Unknown revision '${fromRevision}'. Known revisions: ${migrations.map((m) => m.id).join(", ")}.`,
    );
  }

  const database = options.databaseName ?? generateRehearsalDatabaseName();
  if (!DATABASE_NAME_PATTERN.test(database)) {
    throw new Error(
      `Refusing rehearsal database name '${database}'; it must match ${DATABASE_NAME_PATTERN}.`,
    );
  }

  const report: MigrationRehearsalReport = {
    database,
    fromRevision,
    appliedBeforeSeed: [],
    appliedAfterSeed: [],
    rerunApplied: [],
    tables: [],
    syntheticRowsRetained: false,
    firstFailedRevision: null,
    cleanedUp: false,
  };

  await options.admin.query(`CREATE DATABASE "${database}"`);
  let connection: RehearsalConnection | null = null;
  let failure: unknown = null;
  try {
    connection = await options.connect(database);
    const { client } = connection;
    await client.query(`
      CREATE TABLE IF NOT EXISTS fortexa_schema_migrations (
        id TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // Replay up to the historical revision (at least the initial schema, so
    // synthetic data has somewhere to live), seed, then upgrade the rest.
    const seedIndex = Math.max(fromIndex, 0);
    report.appliedBeforeSeed = await applyMigrations(
      client,
      migrations.slice(0, seedIndex + 1),
      report,
    );
    await seedSyntheticData(client);
    report.appliedAfterSeed = await applyMigrations(
      client,
      migrations.slice(seedIndex + 1),
      report,
    );
    await validateRehearsal(client, report);

    // Rerun behaviour: the full registry again must apply nothing new and
    // keep the synthetic rows.
    report.rerunApplied = await applyMigrations(client, migrations, report);
    if (report.rerunApplied.length > 0) {
      throw new MigrationRehearsalError(
        `Migration rehearsal rerun unexpectedly applied: ${report.rerunApplied.join(", ")}.`,
        report,
      );
    }
    await validateRehearsal(client, report);
  } catch (error) {
    failure = error;
  } finally {
    if (connection) {
      await connection.close().catch(() => undefined);
    }
    try {
      await options.admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      report.cleanedUp = true;
    } catch (cleanupError) {
      if (!failure) {
        failure = new MigrationRehearsalError(
          `Migration rehearsal could not drop throwaway database ${database}; drop it manually.`,
          report,
          cleanupError,
        );
      }
    }
  }

  if (failure) {
    if (failure instanceof MigrationRehearsalError) {
      failure.report.cleanedUp = report.cleanedUp;
    }
    throw failure;
  }
  return report;
}
