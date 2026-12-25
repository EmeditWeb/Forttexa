import { promises as fs } from "node:fs";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  const tempRoot = process.env.TMPDIR ?? process.env.TEMP ?? "/tmp";
  process.env.FORTEXA_STORE_DIR = `${tempRoot}/fortexa-analyzer-store-${Date.now()}`;
  delete process.env.DATABASE_URL;
});

vi.mock("@/lib/storage/db", () => ({
  runWithDatabase: vi.fn(async () => ({ available: false as const })),
  runWithDatabaseStrict: vi.fn(async () => ({ available: false as const })),
}));

import {
  appendAuditEntry,
  getAnalyzerAvailabilitySummary,
} from "@/lib/storage/audit-store";
import type { AuditEntry } from "@/lib/types/domain";

const USER_A = "analyzer-user-a";
const USER_B = "analyzer-user-b";

function makeEntry(
  id: string,
  timestamp: string,
  analyzerStatus?: AuditEntry["analyzerStatus"],
): AuditEntry {
  return {
    id,
    timestamp,
    action: {
      id: `action-${id}`,
      name: "Analyzer fixture",
      kind: "api_payment",
      target: "research-pro:query",
      domain: "api.safe-research.ai",
      amountXLM: 1,
    },
    decision: "APPROVE",
    explanation: "fixture",
    triggeredPolicies: [],
    riskFindings: [],
    ...(analyzerStatus ? { analyzerStatus } : {}),
  };
}

describe("audit store analyzer availability summary (#95)", () => {
  beforeEach(async () => {
    await fs.rm(process.env.FORTEXA_STORE_DIR!, { recursive: true, force: true });
  });

  afterAll(async () => {
    await fs.rm(process.env.FORTEXA_STORE_DIR!, { recursive: true, force: true });
  });

  it("aggregates counts across users for the window without returning identifiers", async () => {
    await appendAuditEntry(
      USER_A,
      makeEntry("a-healthy", "2026-01-01T00:05:00.000Z", { isDegraded: false }),
    );
    await appendAuditEntry(
      USER_A,
      makeEntry("a-degraded", "2026-01-01T00:15:00.000Z", { isDegraded: true }),
    );
    // Append the out-of-window entry first: appendAuditEntry keeps timestamps
    // monotonic per user, so an older timestamp must be written earlier.
    await appendAuditEntry(
      USER_B,
      makeEntry("b-outside", "2025-12-31T20:00:00.000Z", { isDegraded: false }),
    );
    await appendAuditEntry(
      USER_B,
      makeEntry("b-legacy", "2026-01-01T00:20:00.000Z"),
    );

    const summary = await getAnalyzerAvailabilitySummary({
      windowMinutes: 60,
      now: new Date("2026-01-01T01:00:00.000Z"),
      bucketCount: 6,
    });

    expect(summary.totals).toEqual({ healthy: 1, degraded: 1, unknown: 1, total: 3 });
    expect(summary.buckets).toHaveLength(6);
    expect(summary.buckets[0]).toMatchObject({ healthy: 1, total: 1 });
    expect(summary.buckets[1]).toMatchObject({ degraded: 1, total: 1 });
    expect(summary.buckets[2]).toMatchObject({ unknown: 1, total: 1 });
    expect(summary.buckets[3]).toMatchObject({ total: 0 });

    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain(USER_A);
    expect(serialized).not.toContain(USER_B);
    expect(serialized).not.toContain("a-healthy");
    expect(serialized).not.toContain("Analyzer fixture");
  });
});
