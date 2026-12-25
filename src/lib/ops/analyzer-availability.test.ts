import { describe, expect, it } from "vitest";

import {
  buildAnalyzerAvailabilitySummary,
  parseAnalyzerAvailabilityWindow,
} from "@/lib/ops/analyzer-availability";
import type { AuditEntry } from "@/lib/types/domain";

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
      name: "Decision fixture",
      kind: "api_payment",
      target: "fixture:payment",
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

describe("analyzer availability summary (#95)", () => {
  it("puts timestamp boundaries into the documented buckets and keeps empty buckets explicit", () => {
    const now = new Date("2026-01-01T01:00:00.000Z");
    const entries: AuditEntry[] = [
      makeEntry("before-window", "2025-12-31T23:59:59.999Z", { isDegraded: false }),
      makeEntry("at-start", "2026-01-01T00:00:00.000Z", { isDegraded: false }),
      makeEntry("bucket-boundary", "2026-01-01T00:10:00.000Z", {
        isDegraded: false,
        blocklistStatus: "success",
      }),
      makeEntry("legacy-no-metadata", "2026-01-01T00:15:00.000Z"),
      makeEntry("healthy", "2026-01-01T00:20:00.000Z", { isDegraded: false }),
      makeEntry("degraded", "2026-01-01T00:25:00.000Z", {
        isDegraded: true,
        degradationReasons: ["blocklist_timeout_5000ms"],
      }),
      makeEntry("at-end", "2026-01-01T01:00:00.000Z", { isDegraded: false }),
      makeEntry("after-window", "2026-01-01T01:00:00.001Z", { isDegraded: false }),
    ];

    const summary = buildAnalyzerAvailabilitySummary(entries, {
      now,
      windowMinutes: 60,
      bucketCount: 6,
    });

    expect(summary.windowMinutes).toBe(60);
    expect(summary.bucketMinutes).toBe(10);
    expect(summary.buckets).toHaveLength(6);
    expect(summary.start).toBe("2026-01-01T00:00:00.000Z");
    expect(summary.end).toBe("2026-01-01T01:00:00.000Z");

    // Exact start belongs to bucket 0; a timestamp on the next boundary belongs to bucket 1.
    expect(summary.buckets[0]).toMatchObject({
      start: "2026-01-01T00:00:00.000Z",
      end: "2026-01-01T00:10:00.000Z",
      healthy: 1,
      degraded: 0,
      unknown: 0,
      total: 1,
    });
    expect(summary.buckets[1]).toMatchObject({
      healthy: 1,
      degraded: 0,
      unknown: 1,
      total: 2,
    });
    expect(summary.buckets[2]).toMatchObject({
      healthy: 1,
      degraded: 1,
      unknown: 0,
      total: 2,
    });
    // Empty buckets are still emitted with zero counts.
    expect(summary.buckets[3]).toMatchObject({ healthy: 0, degraded: 0, unknown: 0, total: 0 });
    expect(summary.buckets[4]).toMatchObject({ healthy: 0, degraded: 0, unknown: 0, total: 0 });
    // Timestamp exactly at the window end lands in the last bucket.
    expect(summary.buckets[5]).toMatchObject({ healthy: 1, degraded: 0, unknown: 0, total: 1 });

    expect(summary.totals).toEqual({ healthy: 4, degraded: 1, unknown: 1, total: 6 });
    // Out-of-window entries are excluded and no ids leave the summary.
    expect(JSON.stringify(summary)).not.toContain("before-window");
    expect(JSON.stringify(summary)).not.toContain("legacy-no-metadata");
  });

  it("classifies legacy records without analyzer metadata as unknown, never healthy", () => {
    const summary = buildAnalyzerAvailabilitySummary(
      [
        makeEntry("legacy", "2026-01-01T00:05:00.000Z"),
        makeEntry("healthy", "2026-01-01T00:06:00.000Z", { isDegraded: false }),
        makeEntry("degraded", "2026-01-01T00:07:00.000Z", {
          isDegraded: false,
          blocklistStatus: "timeout",
        }),
      ],
      { now: new Date("2026-01-01T00:10:00.000Z"), windowMinutes: 15, bucketCount: 3 },
    );

    expect(summary.totals).toEqual({ healthy: 1, degraded: 1, unknown: 1, total: 3 });
  });

  it("validates allowed window values", () => {
    expect(parseAnalyzerAvailabilityWindow(null)).toBe(60);
    expect(parseAnalyzerAvailabilityWindow("15")).toBe(15);
    expect(parseAnalyzerAvailabilityWindow("1440")).toBe(1440);
    expect(parseAnalyzerAvailabilityWindow("30")).toBeNull();
    expect(parseAnalyzerAvailabilityWindow("abc")).toBeNull();
  });
});
