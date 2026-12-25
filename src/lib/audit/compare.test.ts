import { describe, expect, it } from "vitest";

import {
  compareAuditDecisionProjections,
  compareAuditEntries,
  projectAuditEntryForComparison,
} from "@/lib/audit/compare";
import type { AuditEntry } from "@/lib/types/domain";

function makeEntry(overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    id: "entry-a",
    timestamp: "2026-01-01T00:00:00.000Z",
    action: {
      id: "action-a",
      name: "Research payment",
      kind: "api_payment",
      target: "research-pro:query",
      domain: "api.safe-research.ai",
      amountXLM: 12,
      tool: "research-pro",
    },
    decision: "APPROVE",
    explanation: "Within limits.",
    triggeredPolicies: ["RULE_ONE", "RULE_TWO"],
    riskFindings: [],
    reasonCode: "ALLOWED",
    analyzerStatus: { isDegraded: false, blocklistStatus: "success" },
    ...overrides,
  };
}

describe("audit decision comparison (#93)", () => {
  it("projects only safe fields and excludes payment payloads", () => {
    const entry = makeEntry({
      paymentQuote: {
        destination: "GSECRETDESTINATIONAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        amountXLM: "12.0000000",
        asset: "native",
        memo: "secret-memo-123",
        network: "testnet",
        receiptHash: "a".repeat(64),
      },
      stellarTxHash: "b".repeat(64),
    });

    const projection = projectAuditEntryForComparison(entry);

    expect(projection.available).toBe(true);
    expect(projection.decision).toBe("APPROVE");
    expect(projection.reasonCode).toBe("ALLOWED");
    expect(projection.analyzer.availability).toBe("healthy");
    expect(projection.triggeredPolicies).toEqual(["RULE_ONE", "RULE_TWO"]);

    const serialized = JSON.stringify(projection);
    expect(serialized).not.toContain("paymentQuote");
    expect(serialized).not.toContain("GSECRETDESTINATION");
    expect(serialized).not.toContain("secret-memo-123");
    expect(serialized).not.toContain("receiptHash");
    expect(serialized).not.toContain("stellarTxHash");
  });

  it("handles reversed selections symmetrically", () => {
    const first = makeEntry({ id: "entry-a", decision: "APPROVE", reasonCode: "OK" });
    const second = makeEntry({
      id: "entry-b",
      decision: "BLOCK",
      triggeredPolicies: ["RULE_TWO", "RULE_THREE"],
      reasonCode: "BLOCKED_DOMAIN",
      analyzerStatus: { isDegraded: true, blocklistStatus: "timeout" },
    });

    const forward = compareAuditEntries({ first, second });
    const reversed = compareAuditEntries({ first: second, second: first });

    expect(forward.first.id).toBe("entry-a");
    expect(forward.second.id).toBe("entry-b");
    expect(reversed.first.id).toBe("entry-b");
    expect(reversed.second.id).toBe("entry-a");
    expect(forward.sameDecision).toBe(false);
    expect(reversed.sameDecision).toBe(false);
    expect(forward.triggers.sameSet).toBe(false);
    expect(reversed.triggers.sameSet).toBe(false);
    expect(forward.triggers.firstOnly).toEqual(["RULE_ONE"]);
    expect(forward.triggers.secondOnly).toEqual(["RULE_THREE"]);
    expect(reversed.triggers.firstOnly).toEqual(["RULE_THREE"]);
    expect(reversed.triggers.secondOnly).toEqual(["RULE_ONE"]);
    expect(forward.analyzer).toMatchObject({
      first: "healthy",
      second: "degraded",
      sameAvailability: false,
    });
    expect(reversed.analyzer).toMatchObject({
      first: "degraded",
      second: "healthy",
      sameAvailability: false,
    });
    expect(forward.reasonCodes).toMatchObject({
      first: "OK",
      second: "BLOCKED_DOMAIN",
      sameReasonCode: false,
    });
  });

  it("detects reordered triggers as the same set in a different order", () => {
    const first = makeEntry({ triggeredPolicies: ["A", "B", "C"] });
    const second = makeEntry({ id: "entry-b", triggeredPolicies: ["B", "C", "A"] });

    const comparison = compareAuditEntries({ first, second });

    expect(comparison.triggers.sameSet).toBe(true);
    expect(comparison.triggers.sameOrder).toBe(false);
    expect(comparison.triggers.reordered).toBe(true);
    expect(comparison.triggers.firstOnly).toEqual([]);
    expect(comparison.triggers.secondOnly).toEqual([]);
    expect(comparison.triggers.common).toEqual(["A", "B", "C"]);
  });

  it("marks missing entries unavailable without returning another record's data", () => {
    const existing = makeEntry({ id: "entry-a" });

    const comparison = compareAuditEntries({
      first: existing,
      second: null,
      firstId: "entry-a",
      secondId: "deleted-or-other-user",
    });

    expect(comparison.first.available).toBe(true);
    expect(comparison.second.available).toBe(false);
    expect(comparison.second.id).toBe("deleted-or-other-user");
    expect(comparison.second.action).toBeNull();
    expect(comparison.second.decision).toBeNull();
    expect(comparison.second.triggeredPolicies).toEqual([]);
    expect(comparison.sameOutcome).toBe(false);
    expect(comparison.sameDecision).toBe(false);
  });

  it("treats legacy entries without analyzer metadata as unknown availability", () => {
    const projection = projectAuditEntryForComparison(
      makeEntry({ analyzerStatus: undefined }),
    );
    expect(projection.analyzer.availability).toBe("unknown");

    const comparison = compareAuditDecisionProjections(projection, projection);
    expect(comparison.analyzer.sameAvailability).toBe(true);
    expect(comparison.analyzer.first).toBe("unknown");
  });
});
