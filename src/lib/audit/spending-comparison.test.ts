import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  const tempRoot = process.env.TMPDIR ?? process.env.TEMP ?? "/tmp";
  process.env.FORTEXA_STORE_DIR = `${tempRoot}/fortexa-spending-comparison-${Date.now()}`;
  delete process.env.DATABASE_URL;
});

const { runWithDatabaseMock } = vi.hoisted(() => ({
  runWithDatabaseMock: vi.fn(async () => ({ available: false as const })),
}));

vi.mock("@/lib/storage/db", () => ({
  runWithDatabase: runWithDatabaseMock,
  runWithDatabaseStrict: runWithDatabaseMock,
}));

import {
  compareSpendingWindows,
  resolveSpendingWindows,
} from "@/lib/audit/spending-comparison";
import { appendAuditEntry, getSpendingComparison } from "@/lib/storage/audit-store";
import type { AuditEntry } from "@/lib/types/domain";

const END = "2026-01-15T00:00:00.000Z";

function paymentEntry(
  id: string,
  timestamp: string,
  amountXLM: number | string,
  overrides: Partial<AuditEntry> = {},
): AuditEntry {
  const numericAmount = typeof amountXLM === "string" ? Number(amountXLM) : amountXLM;
  return {
    id,
    timestamp,
    action: {
      id: `action-${id}`,
      name: `Payment ${id}`,
      kind: "api_payment",
      target: "api.example.com",
      domain: "api.example.com",
      amountXLM: numericAmount,
    },
    decision: "APPROVE",
    explanation: "fixture",
    triggeredPolicies: [],
    riskFindings: [],
    paymentQuote: {
      destination: "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H",
      amountXLM: typeof amountXLM === "string" ? amountXLM : String(amountXLM),
      asset: "native",
      memo: "fixture",
      network: "testnet",
    },
    stellarTxHash: `tx-${id}`,
    ...overrides,
  };
}

describe("spending window edges", () => {
  it("uses two equal adjacent UTC windows with an inclusive start and exclusive end", () => {
    const windows = resolveSpendingWindows({ windowDays: 1, end: END });

    expect(windows.current).toMatchObject({
      start: "2026-01-14T00:00:00.000Z",
      end: END,
    });
    expect(windows.baseline).toMatchObject({
      start: "2026-01-13T00:00:00.000Z",
      end: "2026-01-14T00:00:00.000Z",
    });

    const comparison = compareSpendingWindows(
      [
        // Exactly on the baseline start: included in baseline.
        paymentEntry("baseline-start", "2026-01-13T00:00:00.000Z", 1),
        // Exactly on the current start: excluded from baseline, included in current.
        paymentEntry("current-start", "2026-01-14T00:00:00.000Z", 2),
        // Exactly on the current end: excluded from both.
        paymentEntry("current-end", END, 4),
        // Before the baseline start: excluded.
        paymentEntry("too-old", "2026-01-12T23:59:59.999Z", 8),
      ],
      { windowDays: 1, end: END },
    );

    expect(comparison.completed).toEqual({ current: 1, baseline: 1 });
    expect(comparison.rows).toHaveLength(1);
    expect(comparison.rows[0]).toMatchObject({
      asset: "native",
      currentXlm: "2.0000000",
      baselineXlm: "1.0000000",
      changeXlm: "1.0000000",
      hasBaseline: true,
    });
  });
});

describe("completed payment aggregation", () => {
  it("deduplicates repeated transaction references and reports skipped repeats", () => {
    const comparison = compareSpendingWindows(
      [
        paymentEntry("first", "2026-01-14T01:00:00.000Z", 10, { stellarTxHash: "ABC123" }),
        paymentEntry("repeat", "2026-01-14T02:00:00.000Z", 10, { stellarTxHash: " abc123 " }),
        paymentEntry("other", "2026-01-14T03:00:00.000Z", 2.5),
      ],
      { windowDays: 1, end: END },
    );

    expect(comparison.completed.current).toBe(2);
    expect(comparison.duplicateReferences).toEqual({ current: 1, baseline: 0, total: 1 });
    expect(comparison.rows[0]).toMatchObject({
      currentXlm: "12.5000000",
      baselineXlm: "0.0000000",
      hasBaseline: false,
    });
  });

  it("excludes incomplete records from totals and reports the documented count", () => {
    const comparison = compareSpendingWindows(
      [
        paymentEntry("complete", "2026-01-14T01:00:00.000Z", 5),
        paymentEntry("no-hash", "2026-01-14T02:00:00.000Z", 99, { stellarTxHash: undefined }),
        paymentEntry("empty-hash", "2026-01-14T03:00:00.000Z", 50, { stellarTxHash: "   " }),
        paymentEntry("blocked", "2026-01-14T04:00:00.000Z", 70, { decision: "BLOCK" }),
        paymentEntry("baseline-incomplete", "2026-01-13T04:00:00.000Z", 7, {
          stellarTxHash: undefined,
        }),
      ],
      { windowDays: 1, end: END },
    );

    expect(comparison.completed.current).toBe(1);
    expect(comparison.excludedIncomplete).toEqual({ current: 2, baseline: 1, total: 3 });
    expect(comparison.rows[0]?.currentXlm).toBe("5.0000000");
  });

  it("reports an explicit empty baseline when the baseline window has no completed payments", () => {
    const comparison = compareSpendingWindows(
      [paymentEntry("current-only", "2026-01-14T12:00:00.000Z", 3)],
      { windowDays: 1, end: END },
    );

    expect(comparison.hasBaselineActivity).toBe(false);
    expect(comparison.hasCurrentActivity).toBe(true);
    expect(comparison.rows[0]?.hasBaseline).toBe(false);
    expect(comparison.rows[0]?.baselineXlm).toBe("0.0000000");
  });

  it("keeps exact per-asset totals without floating point drift", () => {
    const usdc = "usdc" as never;
    const comparison = compareSpendingWindows(
      [
        paymentEntry("a", "2026-01-14T01:00:00.000Z", "0.1"),
        paymentEntry("b", "2026-01-14T02:00:00.000Z", "0.2"),
        paymentEntry("c", "2026-01-14T03:00:00.000Z", "1.25", {
          paymentQuote: {
            destination: "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H",
            amountXLM: "1.25",
            asset: usdc,
            memo: "fixture",
            network: "testnet",
          },
        }),
      ],
      { windowDays: 1, end: END },
    );

    const nativeRow = comparison.rows.find((row) => row.asset === "native");
    const usdcRow = comparison.rows.find((row) => row.asset === "usdc");
    expect(nativeRow?.currentXlm).toBe("0.3000000");
    expect(usdcRow?.currentXlm).toBe("1.2500000");
  });
});

describe("account-scoped server aggregation", () => {
  beforeEach(async () => {
    runWithDatabaseMock.mockReset().mockResolvedValue({ available: false });
    await fs.rm(process.env.FORTEXA_STORE_DIR!, { recursive: true, force: true });
  });

  afterAll(async () => {
    await fs.rm(process.env.FORTEXA_STORE_DIR!, { recursive: true, force: true });
  });

  it("isolates each user's spending comparison", async () => {
    await appendAuditEntry("user-a", paymentEntry("a2", "2026-01-13T01:00:00.000Z", 2));
    await appendAuditEntry("user-a", paymentEntry("a1", "2026-01-14T01:00:00.000Z", 1));
    await appendAuditEntry("user-b", paymentEntry("b1", "2026-01-14T01:00:00.000Z", 100));

    const userA = await getSpendingComparison("user-a", { windowDays: 1, end: END });
    const userB = await getSpendingComparison("user-b", { windowDays: 1, end: END });

    expect(userA.rows[0]).toMatchObject({
      currentXlm: "1.0000000",
      baselineXlm: "2.0000000",
      changeXlm: "-1.0000000",
    });
    expect(userB.rows[0]).toMatchObject({
      currentXlm: "100.0000000",
      baselineXlm: "0.0000000",
      hasBaseline: false,
    });
    const rawStore = await fs.readFile(join(process.env.FORTEXA_STORE_DIR!, "audit.json"), "utf8");
    expect(rawStore).toContain("user-a");
    expect(rawStore).toContain("user-b");
  });
});
