import { describe, expect, it } from "vitest";
import {
  matchesSummaryCell, parseAuditWindow, summarizeDecisions,
} from "@/lib/audit/decision-summary";
import type { AuditEntry, AgentAction, DecisionType } from "@/lib/types/domain";

function entry(timestamp: string, kind: AgentAction["kind"], decision: DecisionType): AuditEntry {
  return {
    id: `${timestamp}-${kind}-${decision}`,
    timestamp,
    action: { id: "action", name: "Action", kind, target: "fixture", domain: "fixture.test", amountXLM: 1 },
    decision, explanation: "fixture", triggeredPolicies: [], riskFindings: [],
  };
}

describe("UTC decision summary", () => {
  it("separates midnight boundaries and mixed action kinds", () => {
    const window = parseAuditWindow("2026-04-01", "2026-04-02")!;
    const records = [
      entry("2026-04-01T23:59:59.999Z", "api_payment", "APPROVE"),
      entry("2026-04-02T00:00:00.000Z", "api_payment", "WARN"),
      entry("2026-04-02T12:00:00.000Z", "transfer", "BLOCK"),
      entry("2026-04-02T13:00:00.000Z", "transfer", "REQUIRE_APPROVAL"),
      entry("2026-04-03T00:00:00.000Z", "transfer", "APPROVE"),
    ];
    const rows = summarizeDecisions(records, window);
    expect(rows).toHaveLength(8);
    expect(rows.find((row) => row.day === "2026-04-01" && row.kind === "api_payment")?.counts.APPROVE).toBe(1);
    expect(rows.find((row) => row.day === "2026-04-02" && row.kind === "api_payment")?.counts.WARN).toBe(1);
    expect(rows.find((row) => row.day === "2026-04-02" && row.kind === "transfer")?.counts).toMatchObject({ BLOCK: 1, REQUIRE_APPROVAL: 1 });
    expect(matchesSummaryCell(records[1]!, "2026-04-02", "api_payment", "WARN")).toBe(true);
    expect(matchesSummaryCell(records[1]!, "2026-04-01", "api_payment", "WARN")).toBe(false);
  });

  it("includes empty days and rejects invalid or unbounded windows", () => {
    const window = parseAuditWindow("2026-04-01", "2026-04-03")!;
    expect(summarizeDecisions([], window)).toHaveLength(12);
    expect(summarizeDecisions([], window).every((row) => Object.values(row.counts).every((count) => count === 0))).toBe(true);
    expect(parseAuditWindow("2026-02-30", "2026-03-01")).toBeNull();
    expect(parseAuditWindow("2026-04-03", "2026-04-01")).toBeNull();
    expect(parseAuditWindow("2026-01-01", "2026-02-01")).toBeNull();
    expect(parseAuditWindow("2026-01-01", "2026-01-31")?.days).toHaveLength(31);
  });
});
