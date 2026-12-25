import { describe, expect, it } from "vitest";

import {
  compareRollbackConflicts,
  findRollbackConflicts,
  isInFlightAllow,
} from "@/lib/decision/rollback-conflicts";
import { defaultPolicyConfig } from "@/lib/policy/engine";
import type { AuditEntry, DailyUsage, PolicyConfig } from "@/lib/types/domain";

const DESTINATION = "GDESTINATIONSHOULDNEVERAPPEARINTHECOMPARISON00000000000";

const basePolicy: PolicyConfig = {
  ...defaultPolicyConfig,
  allowedHours: undefined,
  perTxCapXLM: 30,
  dailyCapXLM: 10_000,
  allowedTools: ["research-pro", "shadow-shell", "market-feed"],
  blockedTools: [],
  allowedDomains: ["api.safe-research.ai", "tools.verified-data.dev"],
  blockedDomains: ["wallet-drainer.evil"],
  memoRequiredDestinations: [],
};

// Candidate: no per-tx cap conflict for these payments, but blocks the
// shadow-shell tool and the tools.verified-data.dev domain.
const candidatePolicy: PolicyConfig = {
  ...basePolicy,
  perTxCapXLM: 1000,
  blockedTools: ["shadow-shell"],
  allowedDomains: ["api.safe-research.ai"],
  blockedDomains: ["wallet-drainer.evil", "tools.verified-data.dev"],
};

function inFlightAllow(
  id: string,
  overrides: Partial<AuditEntry> = {},
  action: Partial<AuditEntry["action"]> = {},
): AuditEntry {
  return {
    id,
    timestamp: "2026-09-01T00:00:00.000Z",
    action: {
      id: `act-${id}`,
      name: "Research payment",
      kind: "api_payment",
      target: "research-pro:query",
      domain: "api.safe-research.ai",
      amountXLM: 50,
      tool: "research-pro",
      ...action,
    },
    decision: "APPROVE",
    explanation: "approved",
    triggeredPolicies: [],
    riskFindings: [],
    paymentQuote: {
      destination: DESTINATION,
      amountXLM: "50",
      asset: "native",
      memo: `fortexa:${id}`,
      network: "testnet",
    } as AuditEntry["paymentQuote"],
    ...overrides,
  };
}

const entries: AuditEntry[] = [
  // base: cap -> approval, candidate: blocked tool -> block => changed
  inFlightAllow("pay-changed", {}, { tool: "shadow-shell", amountXLM: 50 }),
  // base: cap -> approval, candidate: clean => resolved
  inFlightAllow("pay-resolved", {}, { amountXLM: 50 }),
  // base: clean, candidate: blocked domain -> new
  inFlightAllow(
    "pay-new",
    {},
    { domain: "tools.verified-data.dev", tool: "market-feed", amountXLM: 10 },
  ),
  // submitted payment: never in flight
  inFlightAllow(
    "pay-submitted",
    { stellarTxHash: "abc123" },
    { domain: "tools.verified-data.dev", tool: "market-feed", amountXLM: 10 },
  ),
  // denied entry: never in flight
  inFlightAllow(
    "pay-denied",
    { decision: "BLOCK" },
    { domain: "tools.verified-data.dev", tool: "market-feed", amountXLM: 10 },
  ),
  // no conflict under either revision: omitted from the comparison
  inFlightAllow("pay-same", {}, { amountXLM: 10 }),
];

describe("compareRollbackConflicts", () => {
  it("classifies new, resolved and changed conflicts by payment reference", () => {
    const comparison = compareRollbackConflicts({
      baseVersion: 2,
      candidateVersion: 4,
      basePolicy,
      candidatePolicy,
      entries,
    });

    expect(comparison.baseVersion).toBe(2);
    expect(comparison.candidateVersion).toBe(4);
    expect(comparison.conflicts.map((change) => [change.paymentId, change.classification])).toEqual([
      ["pay-changed", "changed"],
      ["pay-new", "new"],
      ["pay-resolved", "resolved"],
    ]);

    const changed = comparison.conflicts[0];
    expect(changed.base).toEqual({
      paymentId: "pay-changed",
      reasonCode: "ROLLBACK_WOULD_REQUIRE_APPROVAL",
      ruleIds: ["PER_TX_CAP_EXCEEDED"],
    });
    expect(changed.candidate).toEqual({
      paymentId: "pay-changed",
      reasonCode: "ROLLBACK_WOULD_BLOCK",
      ruleIds: ["BLOCKED_TOOL"],
    });

    expect(comparison.conflicts[1].base).toBeNull();
    expect(comparison.conflicts[1].candidate?.reasonCode).toBe("ROLLBACK_WOULD_BLOCK");
    expect(comparison.conflicts[2].candidate).toBeNull();
    expect(comparison.conflicts[2].base?.reasonCode).toBe("ROLLBACK_WOULD_REQUIRE_APPROVAL");
  });

  it("reports per-reason counts alongside the per-classification counts", () => {
    const comparison = compareRollbackConflicts({
      baseVersion: 2,
      candidateVersion: 4,
      basePolicy,
      candidatePolicy,
      entries,
    });

    expect(comparison.counts).toEqual({ new: 1, resolved: 1, changed: 1 });
    expect(comparison.reasonCounts).toEqual({
      new: { ROLLBACK_WOULD_BLOCK: 1, ROLLBACK_WOULD_REQUIRE_APPROVAL: 0 },
      resolved: { ROLLBACK_WOULD_BLOCK: 0, ROLLBACK_WOULD_REQUIRE_APPROVAL: 1 },
      changed: { ROLLBACK_WOULD_BLOCK: 1, ROLLBACK_WOULD_REQUIRE_APPROVAL: 0 },
    });
  });

  it("ignores submitted payments and keeps the order stable for shuffled input", () => {
    const shuffled = [...entries].reverse();
    const forward = compareRollbackConflicts({
      baseVersion: 2,
      candidateVersion: 4,
      basePolicy,
      candidatePolicy,
      entries,
    });
    const reversed = compareRollbackConflicts({
      baseVersion: 2,
      candidateVersion: 4,
      basePolicy,
      candidatePolicy,
      entries: shuffled,
    });

    expect(reversed).toEqual(forward);
    const ids = forward.conflicts.map((change) => change.paymentId);
    expect(ids).toEqual([...ids].sort((a, b) => a.localeCompare(b)));
    expect(ids).not.toContain("pay-submitted");
    expect(ids).not.toContain("pay-denied");
    expect(findRollbackConflicts({ candidatePolicy, entries }).map((c) => c.paymentId)).not.toContain(
      "pay-submitted",
    );
  });

  it("uses only the existing redacted conflict fields", () => {
    const comparison = compareRollbackConflicts({
      baseVersion: 2,
      candidateVersion: 4,
      basePolicy,
      candidatePolicy,
      entries,
    });
    const serialized = JSON.stringify(comparison);

    expect(serialized).not.toContain(DESTINATION);
    expect(serialized).not.toContain("api.safe-research.ai");
    expect(serialized).not.toContain("tools.verified-data.dev");
    expect(serialized).not.toContain("fortexa:pay-new");
    for (const change of comparison.conflicts) {
      expect(Object.keys(change).sort()).toEqual([
        "base",
        "candidate",
        "classification",
        "paymentId",
      ]);
      for (const conflict of [change.base, change.candidate]) {
        if (!conflict) continue;
        expect(Object.keys(conflict).sort()).toEqual(["paymentId", "reasonCode", "ruleIds"]);
      }
    }
  });

  it("returns an empty comparison when nothing conflicts under either revision", () => {
    const comparison = compareRollbackConflicts({
      baseVersion: 1,
      candidateVersion: 1,
      basePolicy,
      candidatePolicy: basePolicy,
      entries: [],
    });

    expect(comparison.conflicts).toEqual([]);
    expect(comparison.counts).toEqual({ new: 0, resolved: 0, changed: 0 });
    expect(comparison.reasonCounts).toEqual({
      new: { ROLLBACK_WOULD_BLOCK: 0, ROLLBACK_WOULD_REQUIRE_APPROVAL: 0 },
      resolved: { ROLLBACK_WOULD_BLOCK: 0, ROLLBACK_WOULD_REQUIRE_APPROVAL: 0 },
      changed: { ROLLBACK_WOULD_BLOCK: 0, ROLLBACK_WOULD_REQUIRE_APPROVAL: 0 },
    });
  });

  it("accounts for prior spending without counting the pending payment twice", () => {
    const cappedPolicy: PolicyConfig = {
      ...basePolicy,
      allowedHours: undefined,
      perTxCapXLM: 100,
      dailyCapXLM: 100,
    };
    const pending = inFlightAllow("pay-pending", {}, { amountXLM: 20 });
    const usageIncludingPending = (spentXLM: number): DailyUsage => ({
      spentXLM,
      toolCalls: 1,
      lastUpdated: "2026-09-01T00:00:00.000Z",
    });

    // The payment alone (20) fits the 100 daily cap. Usage already includes
    // this payment: 80 prior + 20 pending = 100, exactly at the cap.
    // Counting the payment twice (100 + 20) would wrongly conflict.
    expect(
      findRollbackConflicts({
        candidatePolicy: cappedPolicy,
        entries: [pending],
        usage: usageIncludingPending(100),
      }),
    ).toEqual([]);

    // Same payment, but prior spending is now 90: 90 + 20 = 110 > 100.
    // The payment still fits the cap alone, yet prior spending pushes it over.
    expect(
      findRollbackConflicts({
        candidatePolicy: cappedPolicy,
        entries: [pending],
        usage: usageIncludingPending(110),
      }),
    ).toEqual([
      {
        paymentId: "pay-pending",
        ruleIds: ["DAILY_CAP_EXCEEDED"],
        reasonCode: "ROLLBACK_WOULD_REQUIRE_APPROVAL",
      },
    ]);
  });

  it("treats only unsubmitted allowed quotes with a payment as in flight", () => {
    expect(isInFlightAllow(inFlightAllow("ok"))).toBe(true);
    expect(isInFlightAllow(inFlightAllow("warn", { decision: "WARN" }))).toBe(true);
    expect(isInFlightAllow(inFlightAllow("submitted", { stellarTxHash: "tx" }))).toBe(false);
    expect(isInFlightAllow(inFlightAllow("blocked", { decision: "BLOCK" }))).toBe(false);
    expect(isInFlightAllow(inFlightAllow("no-quote", { paymentQuote: undefined }))).toBe(false);
  });
});
