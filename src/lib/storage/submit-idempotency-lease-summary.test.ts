import { promises as fs } from "node:fs";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const { runWithDatabaseMock, storeDir } = vi.hoisted(() => {
  const dir = `/tmp/fortexa-lease-summary-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  process.env.FORTEXA_STORE_DIR = dir;
  process.env.FORTEXA_AUTH_SECRET = "lease-summary-test-secret";
  delete process.env.DATABASE_URL;
  return { runWithDatabaseMock: vi.fn(), storeDir: dir };
});

vi.mock("@/lib/storage/db", () => ({
  runWithDatabase: runWithDatabaseMock,
  runWithDatabaseStrict: runWithDatabaseMock,
}));

import { getFortexaStorePath } from "@/lib/storage/paths";
import {
  getInFlightLeaseSummary,
  summarizeInFlightLeases,
  type SubmitIdempotencyRecord,
} from "@/lib/storage/submit-idempotency-store";

const REFERENCE_MS = Date.parse("2026-06-01T12:00:00.000Z");
const storePath = getFortexaStorePath("submit-idempotency.json");

function leaseRecord(
  overrides: Partial<SubmitIdempotencyRecord> = {}
): SubmitIdempotencyRecord {
  return {
    userId: "user-a",
    idempotencyKey: "key-1",
    requestHash: "a".repeat(64),
    state: "in_flight",
    leaseExpiresAt: new Date(REFERENCE_MS + 30_000).toISOString(),
    statusCode: null,
    transactionId: null,
    result: null,
    createdAt: new Date(REFERENCE_MS - 60_000).toISOString(),
    updatedAt: new Date(REFERENCE_MS - 60_000).toISOString(),
    ...overrides,
  };
}

async function writeFileRecords(records: SubmitIdempotencyRecord[]) {
  const store = { records: {} as Record<string, SubmitIdempotencyRecord> };

  for (const record of records) {
    store.records[`${record.userId}:${record.idempotencyKey}`] = record;
  }

  await fs.mkdir(storeDir, { recursive: true });
  await fs.writeFile(storePath, JSON.stringify(store, null, 2), "utf8");
}

async function removeFileStore() {
  await fs.rm(storePath, { force: true }).catch(() => undefined);
}

beforeEach(async () => {
  runWithDatabaseMock.mockReset();
  runWithDatabaseMock.mockResolvedValue({ available: false });
  await removeFileStore();
});

afterAll(async () => {
  await fs.rm(storeDir, { recursive: true, force: true }).catch(() => undefined);
});

describe("summarizeInFlightLeases", () => {
  it("classifies a lease that expires exactly at the reference time as expired", () => {
    const counts = summarizeInFlightLeases(
      [leaseRecord({ leaseExpiresAt: new Date(REFERENCE_MS).toISOString() })],
      REFERENCE_MS
    );

    expect(counts).toEqual({ active: 0, expired: 1, unknownExpiry: 0 });
  });

  it("classifies one millisecond either side of the boundary correctly", () => {
    const counts = summarizeInFlightLeases(
      [
        leaseRecord({ leaseExpiresAt: new Date(REFERENCE_MS + 1).toISOString() }),
        leaseRecord({ leaseExpiresAt: new Date(REFERENCE_MS - 1).toISOString() }),
      ],
      REFERENCE_MS
    );

    expect(counts).toEqual({ active: 1, expired: 1, unknownExpiry: 0 });
  });

  it("counts a missing lease timestamp as unknown expiry", () => {
    expect(
      summarizeInFlightLeases([leaseRecord({ leaseExpiresAt: null })], REFERENCE_MS)
    ).toEqual({ active: 0, expired: 0, unknownExpiry: 1 });
  });

  it("counts an unparseable lease timestamp as unknown expiry", () => {
    expect(
      summarizeInFlightLeases(
        [leaseRecord({ leaseExpiresAt: "not-a-date" })],
        REFERENCE_MS
      )
    ).toEqual({ active: 0, expired: 0, unknownExpiry: 1 });
  });

  it("ignores settled rows even when they still carry a future lease timestamp", () => {
    const counts = summarizeInFlightLeases(
      [
        leaseRecord({ state: "settled", leaseExpiresAt: null }),
        leaseRecord({
          state: "settled",
          leaseExpiresAt: new Date(REFERENCE_MS + 60_000).toISOString(),
        }),
        leaseRecord(),
      ],
      REFERENCE_MS
    );

    expect(counts).toEqual({ active: 1, expired: 0, unknownExpiry: 0 });
  });

  it("returns zeroed counts for an empty collection", () => {
    expect(summarizeInFlightLeases([], REFERENCE_MS)).toEqual({
      active: 0,
      expired: 0,
      unknownExpiry: 0,
    });
  });
});

describe("getInFlightLeaseSummary", () => {
  it("reads the file store when Postgres is unavailable", async () => {
    await writeFileRecords([
      leaseRecord({ idempotencyKey: "active", leaseExpiresAt: new Date(REFERENCE_MS + 5_000).toISOString() }),
      leaseRecord({ idempotencyKey: "expired", leaseExpiresAt: new Date(REFERENCE_MS - 5_000).toISOString() }),
      leaseRecord({ idempotencyKey: "unknown", leaseExpiresAt: null }),
      leaseRecord({ idempotencyKey: "settled", state: "settled", leaseExpiresAt: null }),
    ]);

    await expect(getInFlightLeaseSummary(REFERENCE_MS)).resolves.toEqual({
      active: 1,
      expired: 1,
      unknownExpiry: 1,
    });
  });

  it("reads the database path when Postgres is available", async () => {
    runWithDatabaseMock.mockImplementation(async (_name: string, action: (pool: unknown) => unknown) => {
      const pool = {
        query: async () => ({
          rows: [
            { state: "in_flight", lease_expires_at: new Date(REFERENCE_MS + 5_000).toISOString() },
            { state: "in_flight", lease_expires_at: new Date(REFERENCE_MS - 5_000).toISOString() },
            { state: "in_flight", lease_expires_at: null },
            { state: "settled", lease_expires_at: null },
          ],
        }),
      };

      return { available: true, value: await action(pool) };
    });

    await expect(getInFlightLeaseSummary(REFERENCE_MS)).resolves.toEqual({
      active: 1,
      expired: 1,
      unknownExpiry: 1,
    });
  });

  it("adds the file and database paths instead of letting one hide the other", async () => {
    await writeFileRecords([
      leaseRecord({ idempotencyKey: "file-active", leaseExpiresAt: new Date(REFERENCE_MS + 5_000).toISOString() }),
    ]);

    runWithDatabaseMock.mockImplementation(async (_name: string, action: (pool: unknown) => unknown) => {
      const pool = {
        query: async () => ({
          rows: [
            { state: "in_flight", lease_expires_at: new Date(REFERENCE_MS - 5_000).toISOString() },
          ],
        }),
      };

      return { available: true, value: await action(pool) };
    });

    await expect(getInFlightLeaseSummary(REFERENCE_MS)).resolves.toEqual({
      active: 1,
      expired: 1,
      unknownExpiry: 0,
    });
  });

  it("uses one shared reference time for every classification", async () => {
    const rows = [
      { state: "in_flight", lease_expires_at: new Date(REFERENCE_MS - 1).toISOString() },
      { state: "in_flight", lease_expires_at: new Date(REFERENCE_MS + 1).toISOString() },
    ];

    runWithDatabaseMock.mockImplementation(async (_name: string, action: (pool: unknown) => unknown) => {
      const pool = { query: async () => ({ rows }) };
      return { available: true, value: await action(pool) };
    });

    const summary = await getInFlightLeaseSummary(REFERENCE_MS);

    expect(summary.expired).toBe(1);
    expect(summary.active).toBe(1);
  });

  it("leaves the file store byte-identical and never writes a missing store", async () => {
    await writeFileRecords([leaseRecord()]);
    const before = await fs.readFile(storePath, "utf8");

    await getInFlightLeaseSummary(REFERENCE_MS);

    expect(await fs.readFile(storePath, "utf8")).toBe(before);

    await removeFileStore();
    await getInFlightLeaseSummary(REFERENCE_MS);

    await expect(fs.access(storePath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
