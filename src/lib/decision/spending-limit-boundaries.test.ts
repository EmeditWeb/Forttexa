import { afterEach, describe, expect, it, vi } from "vitest";

import {
  evaluateDecision,
} from "@/lib/decision/engine";
import {
  generateSpendingLimitBoundaryCases,
  simulateSpendingLimitBoundaries,
} from "@/lib/decision/simulate";
import { defaultPolicyConfig } from "@/lib/policy/engine";
import type { DailyUsage, PolicyConfig } from "@/lib/types/domain";

const usage: DailyUsage = {
  spentXLM: 0.2,
  toolCalls: 1,
  lastUpdated: "2026-01-01T00:00:00.000Z",
};

function policyWith(overrides: Partial<PolicyConfig>): PolicyConfig {
  return {
    ...defaultPolicyConfig,
    allowedHours: undefined,
    perTxCapXLM: 0.3,
    dailyCapXLM: 0.5,
    perTxCapStroops: undefined,
    dailyCapStroops: undefined,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("spending limit boundary cases (#94)", () => {
  it("converts decimal limits to exact stroops and probes one stroop around each limit", () => {
    const { limits, cases } = generateSpendingLimitBoundaryCases({
      proposedPolicy: policyWith({}),
      usage,
    });

    expect(limits).toEqual({
      perTxCapStroops: "3000000",
      dailyCapStroops: "5000000",
      spentStroops: "2000000",
      remainingDailyStroops: "3000000",
      zeroHeadroom: false,
    });

    // per-tx cap 0.3 and remaining daily headroom 0.3 overlap exactly, so the
    // boundaries are deduplicated while both sources stay explicit.
    expect(cases.map((item) => item.amountXLM)).toEqual([
      "0.2999999",
      "0.3000000",
      "0.3000001",
    ]);
    expect(cases.map((item) => item.amountStroops)).toEqual([
      "2999999",
      "3000000",
      "3000001",
    ]);

    const atLimit = cases[1]!;
    expect(atLimit.sources).toHaveLength(2);
    expect(atLimit.sources.map((source) => `${source.limit}:${source.relation}`)).toEqual([
      "perTx:at",
      "dailyRemaining:at",
    ]);
    expect(atLimit.duplicateBoundary).toBe(true);
    expect(atLimit.expectedTriggerCodes).toEqual([]);

    expect(cases[0]!.expectedTriggerCodes).toEqual([]);
    expect(cases[2]!.expectedTriggerCodes).toEqual([
      "PER_TX_CAP_EXCEEDED",
      "DAILY_CAP_EXCEEDED",
    ]);
  });

  it("handles non-overlapping transaction and remaining daily limits exactly", () => {
    const { cases } = generateSpendingLimitBoundaryCases({
      proposedPolicy: policyWith({ perTxCapXLM: 0.3, dailyCapXLM: 0.5 }),
      usage: { ...usage, spentXLM: 0.1 },
    });

    // per-tx cap 0.3; remaining daily = 0.5 - 0.1 = 0.4.
    expect(cases.map((item) => item.amountXLM)).toEqual([
      "0.2999999",
      "0.3000000",
      "0.3000001",
      "0.3999999",
      "0.4000000",
      "0.4000001",
    ]);
    const atPerTx = cases.find((item) => item.amountXLM === "0.3000000")!;
    expect(atPerTx.expectedTriggerCodes).toEqual([]);
    const abovePerTx = cases.find((item) => item.amountXLM === "0.3000001")!;
    expect(abovePerTx.expectedTriggerCodes).toEqual(["PER_TX_CAP_EXCEEDED"]);
    const atDaily = cases.find((item) => item.amountXLM === "0.4000000")!;
    expect(atDaily.expectedTriggerCodes).toEqual(["PER_TX_CAP_EXCEEDED"]);
    const aboveDaily = cases.find((item) => item.amountXLM === "0.4000001")!;
    expect(aboveDaily.expectedTriggerCodes).toEqual([
      "PER_TX_CAP_EXCEEDED",
      "DAILY_CAP_EXCEEDED",
    ]);
  });

  it("handles zero headroom by clamping to zero and deduplicating explicitly", () => {
    const { limits, cases } = generateSpendingLimitBoundaryCases({
      proposedPolicy: policyWith({ perTxCapXLM: 10, dailyCapXLM: 50 }),
      usage: { ...usage, spentXLM: 50 },
    });

    expect(limits.remainingDailyStroops).toBe("0");
    expect(limits.zeroHeadroom).toBe(true);

    expect(cases.every((item) => BigInt(item.amountStroops) >= 0n)).toBe(true);
    expect(cases.every((item) => item.zeroHeadroom)).toBe(true);

    const zero = cases.find((item) => item.amountXLM === "0.0000000")!;
    expect(zero.amountStroops).toBe("0");
    expect(zero.duplicateBoundary).toBe(true);
    expect(zero.sources).toEqual([
      {
        limit: "dailyRemaining",
        relation: "below",
        limitStroops: "0",
        clampedToZero: true,
      },
      {
        limit: "dailyRemaining",
        relation: "at",
        limitStroops: "0",
        clampedToZero: false,
      },
    ]);

    // Being already at the cap, a zero-stroop action does not exceed daily cap.
    expect(zero.expectedTriggerCodes).toEqual([]);
    const oneStroopAbove = cases.find((item) => item.amountXLM === "0.0000001")!;
    expect(oneStroopAbove.expectedTriggerCodes).toEqual(["DAILY_CAP_EXCEEDED"]);
  });

  it("flags zero headroom when usage already exceeds the daily cap", async () => {
    const report = await simulateSpendingLimitBoundaries({
      currentPolicy: policyWith({ perTxCapXLM: 10, dailyCapXLM: 50 }),
      proposedPolicy: policyWith({ perTxCapXLM: 10, dailyCapXLM: 50 }),
      usage: { ...usage, spentXLM: 60 },
    });

    const zero = report.cases.find((item) => item.amountXLM === "0.0000000")!;
    expect(report.limits.zeroHeadroom).toBe(true);
    expect(zero.expectedTriggerCodes).toEqual(["DAILY_CAP_EXCEEDED"]);
    const zeroResult = report.simulation.cases.find((item) => item.id === zero.id)!;
    expect(zeroResult.proposed.triggeredPolicies.map((trigger) => trigger.code)).toContain(
      "DAILY_CAP_EXCEEDED",
    );
  });

  it("matches direct engine calls on deterministic fixtures and stays read-only", async () => {
    const policy = policyWith({ perTxCapXLM: 0.3, dailyCapXLM: 0.5 });
    const fixedUsage: DailyUsage = { ...usage, spentXLM: 0.2000001 };
    const policySnapshot = JSON.stringify(policy);
    const usageSnapshot = JSON.stringify(fixedUsage);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const report = await simulateSpendingLimitBoundaries({
      currentPolicy: policy,
      proposedPolicy: policy,
      usage: fixedUsage,
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(policy)).toBe(policySnapshot);
    expect(JSON.stringify(fixedUsage)).toBe(usageSnapshot);

    for (let index = 0; index < report.cases.length; index++) {
      const boundary = report.cases[index]!;
      const simulated = report.simulation.cases[index]!;
      const direct = await evaluateDecision(boundary.action, policy, fixedUsage);

      expect(simulated.proposed.decision).toBe(direct.decision);
      expect(simulated.proposed.triggeredPolicies.map((trigger) => trigger.code)).toEqual(
        direct.triggeredPolicies.map((trigger) => trigger.code),
      );

      const spendingCodes = direct.triggeredPolicies
        .map((trigger) => trigger.code)
        .filter((code) => code === "PER_TX_CAP_EXCEEDED" || code === "DAILY_CAP_EXCEEDED");
      expect(spendingCodes).toEqual(boundary.expectedTriggerCodes);
    }
  });
});
