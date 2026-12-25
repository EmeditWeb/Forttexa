import { Client } from "pg";

import {
  assertRehearsalAdminUrl,
  MigrationRehearsalError,
  rehearseMigrations,
} from "../src/lib/storage/migration-rehearsal";
import { STORAGE_MIGRATIONS } from "../src/lib/storage/migrations";

/**
 * Developer CLI (#119): rehearse SQL migrations in an isolated database.
 *
 * Usage:
 *   FORTEXA_REHEARSAL_ADMIN_URL=postgres://user:pw@localhost:5432/postgres \
 *     npm run db:rehearse-migrations -- --from 002_audit_hash_chain
 *
 * The admin URL must point at a maintenance database (e.g. `postgres`) on a
 * non-production server; it is never taken from DATABASE_URL, and a URL that
 * resolves to the production database is refused. A throwaway database is
 * created, the production migration registry is replayed from the chosen
 * historical revision with synthetic data, the remaining revisions are
 * applied, tables and data retention are validated, the registry is re-run,
 * and the throwaway database is dropped even on failure.
 */

function parseArgs(argv: string[]): { fromRevision: string | null } {
  let fromRevision: string | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--from") {
      const value = argv[index + 1];
      if (!value) throw new Error("--from needs a revision id (or 'none').");
      fromRevision = value === "none" ? null : value;
      index += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: npm run db:rehearse-migrations -- [--from <revision|none>]",
          "",
          "Requires FORTEXA_REHEARSAL_ADMIN_URL pointing at a maintenance",
          "database (e.g. postgres) on a non-production server.",
          "",
          `Known revisions: ${STORAGE_MIGRATIONS.map((m) => m.id).join(", ")}`,
        ].join("\n"),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument '${arg}'. Try --help.`);
    }
  }
  return { fromRevision };
}

async function main() {
  const { fromRevision } = parseArgs(process.argv.slice(2));
  const adminUrl = process.env.FORTEXA_REHEARSAL_ADMIN_URL?.trim();
  if (!adminUrl) {
    throw new Error(
      "FORTEXA_REHEARSAL_ADMIN_URL is not set. Point it at a maintenance database (e.g. postgres://user:pw@localhost:5432/postgres) on a non-production server; DATABASE_URL is never used for rehearsals.",
    );
  }
  assertRehearsalAdminUrl(adminUrl, process.env.DATABASE_URL?.trim() || undefined);

  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    const report = await rehearseMigrations({
      admin,
      fromRevision,
      connect: async (database) => {
        const url = new URL(adminUrl);
        url.pathname = `/${database}`;
        const client = new Client({ connectionString: url.toString() });
        await client.connect();
        return { client, close: () => client.end() };
      },
    });
    console.log(JSON.stringify(report, null, 2));
    console.log(
      `Migration rehearsal passed from ${report.fromRevision ?? "fresh install"}; throwaway database ${report.database} dropped.`,
    );
  } finally {
    await admin.end().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  if (error instanceof MigrationRehearsalError) {
    console.error(JSON.stringify(error.report, null, 2));
  }
  console.error(error instanceof Error ? error.message : "Migration rehearsal failed.");
  process.exit(1);
});
