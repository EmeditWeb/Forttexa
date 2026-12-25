import { promises as fs } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({ query: null as null | ((sql: string, values: unknown[]) => Promise<unknown>) }));

vi.mock("@/lib/storage/db", () => ({
  runWithDatabaseNoMigrate: async (action: (pool: unknown) => Promise<unknown>) =>
    database.query ? { available: true, value: await action({ query: database.query }) } : { available: false },
}));

import { getPaymentJourney } from "@/lib/storage/payment-journey-store";
import type { AuditEntry } from "@/lib/types/domain";

const HASH = "c".repeat(64);
const storeDir = process.env.FORTEXA_STORE_DIR!;

function entry(id: string, name: string, stellarTxHash?: string): AuditEntry {
  return {
    id,
    timestamp: "2026-12-21T10:00:00.000Z",
    action: { id: "act-1", name, kind: "transfer", target: "t", domain: "d.example.com", amountXLM: 5 },
    decision: "APPROVE",
    explanation: "ok",
    triggeredPolicies: [],
    riskFindings: [],
    paymentQuote: { destination: "GDEST", amountXLM: "5", asset: "native", memo: "secret-memo", network: "testnet" },
    ...(stellarTxHash ? { stellarTxHash } : {}),
  };
}

function fileRecord(userId: string, payment: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return {
    userId,
    idempotencyKey: "secret-key",
    state: "settled",
    statusCode: 200,
    transactionId: HASH,
    result: { userId, payment: { mode: "real", hash: HASH, resultXdr: "secret-xdr", ...payment } },
    createdAt: "2026-12-21T10:01:00.000Z",
    updatedAt: "2026-12-21T10:02:00.000Z",
    ...overrides,
  };
}

async function seed(auditByUser: Record<string, AuditEntry[]>, records: Record<string, unknown> = {}) {
  await fs.mkdir(storeDir, { recursive: true });
  await fs.writeFile(path.join(storeDir, "audit.json"), JSON.stringify({ auditByUser, usageByUser: {} }));
  await fs.writeFile(path.join(storeDir, "submit-idempotency.json"), JSON.stringify({ records }));
}

const CONFIRMED = { status: "submitted", ledger: 321 };

beforeEach(async () => {
  database.query = null;
  await fs.rm(storeDir, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("getPaymentJourney", () => {
  it("never links or returns records of a second user, even with the same hash and action", async () => {
    await seed(
      { alice: [entry("alice-1", "Alice payout", HASH)], bob: [entry("bob-1", "Bob payout", HASH)] },
      { "bob:key": fileRecord("bob", CONFIRMED) },
    );

    const alice = await getPaymentJourney("alice", "alice-1");
    expect(alice).toMatchObject({ status: "submitted", gaps: ["no_submission_record"], sameAction: [] });
    expect(JSON.stringify(alice)).not.toMatch(/bob/i);

    expect(await getPaymentJourney("alice", "bob-1")).toBeNull();
    expect(await getPaymentJourney("bob", "bob-1")).toMatchObject({ status: "confirmed" });
    expect(await getPaymentJourney("__proto__", "bob-1")).toBeNull();
  });

  it("needs a successful ledger result before confirming", async () => {
    const cases: Array<[Record<string, unknown>, Record<string, unknown>, string]> = [
      [CONFIRMED, {}, "confirmed"],
      [{ status: "unknown", ledger: 321 }, {}, "submitted"],
      [{ status: "submitted" }, {}, "submitted"],
      [{ status: "submitted", ledger: "321" }, {}, "submitted"],
      [CONFIRMED, { state: "in_flight", statusCode: null }, "submitted"],
      [CONFIRMED, { statusCode: 504 }, "submitted"],
      [{ ...CONFIRMED, hash: "d".repeat(64) }, {}, "submitted"],
    ];

    for (const [payment, overrides, status] of cases) {
      await seed({ alice: [entry("a", "Payout", HASH)] }, { k: fileRecord("alice", payment, overrides) });
      expect((await getPaymentJourney("alice", "a"))?.status).toBe(status);
    }
  });

  it("leaves out memos, destinations, keys and XDR", async () => {
    await seed({ alice: [entry("a", "Payout", HASH)] }, { k: fileRecord("alice", CONFIRMED) });

    expect(JSON.stringify(await getPaymentJourney("alice", "a"))).not.toMatch(/secret|GDEST|memo|xdr/i);
  });

  it("makes no writes, with or without existing store files", async () => {
    const writes = (["writeFile", "appendFile", "rename", "mkdir", "unlink", "rm"] as const).map((name) =>
      vi.spyOn(fs, name),
    );
    expect(await getPaymentJourney("alice", "a")).toBeNull();
    for (const spy of writes) expect(spy).not.toHaveBeenCalled();
    await expect(fs.access(storeDir)).rejects.toThrow();

    await seed({ alice: [entry("a", "Payout", HASH)] }, { k: fileRecord("alice", CONFIRMED) });
    const snapshot = async () =>
      Promise.all((await fs.readdir(storeDir)).sort().map(async (file) => [file, await fs.readFile(path.join(storeDir, file), "utf8")]));
    const before = await snapshot();
    writes.forEach((spy) => spy.mockClear());

    await getPaymentJourney("alice", "a");

    for (const spy of writes) expect(spy).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
  });

  it("links to the explorer only on Testnet", async () => {
    await seed({ alice: [entry("a", "Payout", HASH)] });
    const url = async () =>
      (await getPaymentJourney("alice", "a"))?.events.flatMap((event) => (event.type === "submission" ? event.explorerUrl : []));

    expect(await url()).toEqual([`https://stellar.expert/explorer/testnet/tx/${HASH}`]);
    vi.stubEnv("STELLAR_NETWORK_PASSPHRASE", "Public Global Stellar Network ; September 2015");
    expect(await url()).toEqual([null]);
  });

  it("scopes both database reads to the user and only selects", async () => {
    const calls: Array<[string, unknown[]]> = [];
    database.query = async (sql, values) => {
      calls.push([sql, values]);
      return sql.includes("audit_entries")
        ? { rows: [{ payload: entry("a", "Payout", HASH) }] }
        : {
            rows: [
              // A row from before the transaction id and state columns existed.
              { record: { created_at: "2026-12-21T10:01:00+00:00", result: { payment: { hash: HASH, ...CONFIRMED } } } },
            ],
          };
    };

    expect(await getPaymentJourney("alice", "a")).toMatchObject({ status: "confirmed" });
    expect(calls).toHaveLength(2);
    for (const [sql, values] of calls) {
      expect(sql).toMatch(/^SELECT .*user_id = \$1$/);
      expect(values).toEqual(["alice"]);
    }
  });

  it("surfaces a database failure instead of reporting missing records", async () => {
    await seed({ alice: [entry("a", "Payout")] });
    database.query = async () => {
      throw new Error("connection lost");
    };

    await expect(getPaymentJourney("alice", "a")).rejects.toThrow("connection lost");
  });
});
