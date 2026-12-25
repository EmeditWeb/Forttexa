import { describe, expect, it } from "vitest";

import { buildDashboardPolicySummary } from "@/lib/dashboard/policy-summary";
import type { DailyUsage, PolicyConfig } from "@/lib/types/domain";

const POLICY: PolicyConfig = {
  allowedDomains: ["api.example.com"],
  blockedDomains: [],
  allowedTools: ["research-pro"],
  blockedTools: [],
  perTxCapXLM: 5,
  dailyCapXLM: 10,
  maxToolCallsPerDay: 5,
  riskThreshold: 44,
};

function usage(spentXLM: number, toolCalls: number): DailyUsage {
  return {
    spentXLM,
    toolCalls,
    lastUpdated: "2026-12-21T00:00:00.000Z",
  };
}

describe("buildDashboardPolicySummary", () => {
  it("uses the active non-default threshold and a one-stroop payment remainder", () => {
    const summary = buildDashboardPolicySummary({
      policy: POLICY,
      usage: usage(9.9999999, 4),
      policyVersion: 12,
    });

    expect(summary).toEqual({
      status: "available",
      policyVersion: 12,
      riskThreshold: 44,
      paymentRemainingXLM: "0.0000001",
      paymentRemainingStroops: "1",
      paymentStatus: "available",
      toolCallsRemaining: 1,
      toolCallsStatus: "available",
    });
  });

  it("distinguishes reaching a cap from exceeding it", () => {
    const reached = buildDashboardPolicySummary({
      policy: POLICY,
      usage: usage(10, 5),
      policyVersion: 12,
    });
    const exceeded = buildDashboardPolicySummary({
      policy: POLICY,
      usage: usage(10.0000001, 6),
      policyVersion: 12,
    });

    expect(reached).toMatchObject({
      status: "available",
      paymentRemainingXLM: "0.0000000",
      paymentStatus: "at_limit",
      toolCallsRemaining: 0,
      toolCallsStatus: "at_limit",
    });
    expect(exceeded).toMatchObject({
      status: "available",
      paymentRemainingXLM: "0.0000000",
      paymentStatus: "over_limit",
      toolCallsRemaining: 0,
      toolCallsStatus: "over_limit",
    });
  });

  it("allows a zero limit to reach its cap", () => {
    const summary = buildDashboardPolicySummary({
      policy: { ...POLICY, dailyCapXLM: 0, maxToolCallsPerDay: 0 },
      usage: usage(0, 0),
      policyVersion: 8,
    });

    expect(summary).toMatchObject({
      status: "available",
      paymentRemainingXLM: "0.0000000",
      paymentStatus: "at_limit",
      toolCallsRemaining: 0,
      toolCallsStatus: "at_limit",
    });
  });

  it("builds separate summaries for two sessions", () => {
    const first = buildDashboardPolicySummary({
      policy: POLICY,
      usage: usage(1, 1),
      policyVersion: 12,
    });
    const second = buildDashboardPolicySummary({
      policy: POLICY,
      usage: usage(2, 2),
      policyVersion: 12,
    });

    expect(first).toMatchObject({
      paymentRemainingXLM: "9.0000000",
      toolCallsRemaining: 4,
    });
    expect(second).toMatchObject({
      paymentRemainingXLM: "8.0000000",
      toolCallsRemaining: 3,
    });
  });
});
