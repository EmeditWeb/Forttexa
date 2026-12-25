import { describe, expect, it } from "vitest";

import {
  assertRehearsalAdminUrl,
  MigrationRehearsalError,
  rehearseMigrations,
  type RehearsalClient,
} from "@/lib/storage/migration-rehearsal";
import { STORAGE_MIGRATIONS, type SqlMigration } from "@/lib/storage/migrations";

/**
 * In-memory stand-in for Postgres, just faithful enough for the rehearsal:
 * it tracks created databases, applied migration ids, created tables and the
 * synthetic rows, and can be told to fail a chosen migration's SQL.
 */
function createFakePostgres(options: { failOnSqlContaining?: string } = {}) {
  const databases = new Set<string>();
  const applied = new Set<string>();
  const tables = new Set<string>();
  const synthetic = { wallets: 0, audits: 0, usage: 0 };
  const adminQueries: string[] = [];

  const admin: RehearsalClient = {
    async query(sql: string) {
      adminQueries.push(sql);
      const create = sql.match(/CREATE DATABASE "([^"]+)"/);
      if (create) databases.add(create[1]);
      const drop = sql.match(/DROP DATABASE IF EXISTS "([^"]+)"/);
      if (drop) databases.delete(drop[1]);
      return { rows: [] };
    },
  };

  const client: RehearsalClient = {
    async query<T>(sql: string, params: unknown[] = []) {
      if (options.failOnSqlContaining && sql.includes(options.failOnSqlContaining)) {
        throw new Error("injected migration failure");
      }
      for (const match of sql.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)) {
        tables.add(match[1]);
      }
      if (sql.includes("SELECT id FROM fortexa_schema_migrations")) {
        return { rows: [...applied].map((id) => ({ id })) as T[] };
      }
      if (sql.includes("INSERT INTO fortexa_schema_migrations")) {
        applied.add(String(params[0]));
        return { rows: [] as T[] };
      }
      if (sql.includes("INSERT INTO fortexa_wallets")) synthetic.wallets = 1;
      if (sql.includes("INSERT INTO fortexa_audit_entries")) synthetic.audits = 1;
      if (sql.includes("INSERT INTO fortexa_usage")) synthetic.usage = 1;
      if (sql.includes("information_schema.tables")) {
        return {
          rows: [...tables].sort().map((table_name) => ({ table_name })) as T[],
        };
      }
      if (sql.includes("AS wallets")) {
        return {
          rows: [
            {
              wallets: String(synthetic.wallets),
              audits: String(synthetic.audits),
              usage: String(synthetic.usage),
            },
          ] as T[],
        };
      }
      return { rows: [] as T[] };
    },
  };

  return {
    admin,
    adminQueries,
    databases,
    connect: async () => ({ client, close: async () => undefined }),
  };
}

describe("migration rehearsal", () => {
  it("rehearses a fresh install and cleans up the throwaway database", async () => {
    const fake = createFakePostgres();
    const report = await rehearseMigrations({
      admin: fake.admin,
      connect: fake.connect,
    });

    expect(report.fromRevision).toBeNull();
    expect(report.appliedBeforeSeed).toEqual([STORAGE_MIGRATIONS[0].id]);
    expect(report.appliedAfterSeed).toEqual(
      STORAGE_MIGRATIONS.slice(1).map((migration) => migration.id),
    );
    expect(report.rerunApplied).toEqual([]);
    expect(report.syntheticRowsRetained).toBe(true);
    expect(report.tables).toContain("fortexa_submit_idempotency");
    expect(report.firstFailedRevision).toBeNull();
    expect(report.cleanedUp).toBe(true);
    expect(fake.databases.size).toBe(0);
    expect(report.database).toMatch(/^fortexa_rehearsal_[a-z0-9_]+$/);
  });

  it("replays from a selectable historical revision with synthetic data", async () => {
    const fake = createFakePostgres();
    const report = await rehearseMigrations({
      admin: fake.admin,
      connect: fake.connect,
      fromRevision: "002_audit_hash_chain",
    });

    expect(report.appliedBeforeSeed).toEqual([
      "001_initial_storage",
      "002_audit_hash_chain",
    ]);
    expect(report.appliedAfterSeed).toEqual([
      "003_submit_idempotency",
      "004_wallet_expiration",
      "005_audit_chain_sequence",
    ]);
    expect(report.syntheticRowsRetained).toBe(true);
    expect(report.cleanedUp).toBe(true);
  });

  it("reports the first failed revision, stops there, and still cleans up", async () => {
    const fake = createFakePostgres({
      failOnSqlContaining: "fortexa_submit_idempotency (\n        user_id",
    });
    const failure = await rehearseMigrations({
      admin: fake.admin,
      connect: fake.connect,
      fromRevision: "002_audit_hash_chain",
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(MigrationRehearsalError);
    const report = (failure as MigrationRehearsalError).report;
    expect(report.firstFailedRevision).toBe("003_submit_idempotency");
    expect(report.appliedAfterSeed).toEqual([]);
    expect(report.cleanedUp).toBe(true);
    expect(fake.databases.size).toBe(0);
    expect(
      fake.adminQueries.some((sql) => sql.startsWith("DROP DATABASE")),
    ).toBe(true);
  });

  it("verifies repeated runs apply nothing new", async () => {
    const fake = createFakePostgres();
    const report = await rehearseMigrations({
      admin: fake.admin,
      connect: fake.connect,
      fromRevision: STORAGE_MIGRATIONS.at(-1)?.id,
    });

    expect(report.appliedAfterSeed).toEqual([]);
    expect(report.rerunApplied).toEqual([]);
    expect(report.syntheticRowsRetained).toBe(true);
  });

  it("rejects an unknown revision and unsafe database names before creating anything", async () => {
    const fake = createFakePostgres();
    await expect(
      rehearseMigrations({
        admin: fake.admin,
        connect: fake.connect,
        fromRevision: "999_nope",
      }),
    ).rejects.toThrow(/Unknown revision/);
    await expect(
      rehearseMigrations({
        admin: fake.admin,
        connect: fake.connect,
        databaseName: 'fortexa"; DROP DATABASE production; --',
      }),
    ).rejects.toThrow(/Refusing rehearsal database name/);
    expect(fake.adminQueries).toEqual([]);
  });

  it("supports an injected registry so a broken future revision is caught", async () => {
    const broken: SqlMigration[] = [
      ...STORAGE_MIGRATIONS,
      { id: "006_broken", sql: "ALTER TABLE nope ADD COLUMN x TEXT;" },
    ];
    const fake = createFakePostgres({ failOnSqlContaining: "ALTER TABLE nope" });
    const failure = await rehearseMigrations({
      admin: fake.admin,
      connect: fake.connect,
      migrations: broken,
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(MigrationRehearsalError);
    expect((failure as MigrationRehearsalError).report.firstFailedRevision).toBe(
      "006_broken",
    );
  });
});

describe("assertRehearsalAdminUrl", () => {
  it("refuses the production database itself", () => {
    expect(() =>
      assertRehearsalAdminUrl(
        "postgres://fortexa:pw@db.example.com:5432/fortexa",
        "postgres://fortexa:pw@db.example.com/fortexa",
      ),
    ).toThrow(/production database/);
  });

  it("accepts a maintenance database and rejects non-postgres URLs", () => {
    expect(() =>
      assertRehearsalAdminUrl(
        "postgres://fortexa:pw@localhost:5432/postgres",
        "postgres://fortexa:pw@db.example.com:5432/fortexa",
      ),
    ).not.toThrow();
    expect(() => assertRehearsalAdminUrl("mysql://localhost/db", undefined)).toThrow(
      /postgres/,
    );
  });
});
