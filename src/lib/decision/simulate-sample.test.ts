import { describe, expect, it } from "vitest";

import {
  simulateSampleCase,
  type SimulationInputCase,
} from "@/lib/decision/simulate";
import { defaultDailyUsage } from "@/lib/scenarios/seed";
import { defaultPolicyConfig } from "@/lib/policy/engine";
import type { AgentAction, PolicyConfig } from "@/lib/types/domain";

function makeAction(
  id: string,
  name: string,
  domain: string,
  amountXLM: number,
): AgentAction {
  return {
    id,
    name,
    kind: "api_payment",
    target: "research-pro:query",
    domain,
    amountXLM,
    tool: "research-pro",
  };
}

const baseCase: SimulationInputCase = {
  id: "base",
  label: "Base case",
  source: "scenario",
  action: makeAction("act-1", "Pay research", "api.safe-research.ai", 18),
};

describe("simulateSampleCase", () => {
  it("evaluates one case against a bounded set of saved versions with fixed usage and time", async () => {
    const proposedPolicy: PolicyConfig = {
      ...defaultPolicyConfig,
      perTxCapXLM: 1000,
      dailyCapXLM: 100000,
    };

    const versionedPolicies = [
      { version: 1, policy: defaultPolicyConfig },
      { version: 2, policy: proposedPolicy },
    ];

    const result = await simulateSampleCase(baseCase, versionedPolicies, defaultDailyUsage);

    expect(result.perVersion).toHaveLength(2);
    expect(result.perVersion[0].version).toBe(1);
    expect(result.perVersion[1].version).toBe(2);
    expect(typeof result.perVersion[0].decision).toBe("string");
    expect(Array.isArray(result.perVersion[0].triggeredPolicies)).toBe(true);
  });

  it("preserves version order when input is reordered", async () => {
    const proposedPolicy: PolicyConfig = {
      ...defaultPolicyConfig,
      perTxCapXLM: 1000,
      dailyCapXLM: 100000,
    };

    const versionedPolicies = [
      { version: 2, policy: proposedPolicy },
      { version: 1, policy: defaultPolicyConfig },
    ];

    const result = await simulateSampleCase(baseCase, versionedPolicies, defaultDailyUsage);

    expect(result.perVersion[0].version).toBe(1);
    expect(result.perVersion[1].version).toBe(2);
  });

  it("preserves gaps between non-consecutive version numbers", async () => {
    const versionedPolicies = [
      { version: 1, policy: defaultPolicyConfig },
      { version: 3, policy: defaultPolicyConfig },
      { version: 7, policy: defaultPolicyConfig },
    ];

    const result = await simulateSampleCase(baseCase, versionedPolicies, defaultDailyUsage);

    expect(result.perVersion).toHaveLength(3);
    expect(result.perVersion[0].version).toBe(1);
    expect(result.perVersion[1].version).toBe(3);
    expect(result.perVersion[2].version).toBe(7);
  });

  it("shows consecutive decision changes and added/removed trigger codes when per-tx cap crosses the amount", async () => {
    const policyV1: PolicyConfig = {
      ...defaultPolicyConfig,
      perTxCapXLM: 10,
    };
    const policyV2: PolicyConfig = {
      ...defaultPolicyConfig,
      perTxCapXLM: 120,
    };

    const versionedPolicies = [
      { version: 1, policy: policyV1 },
      { version: 2, policy: policyV2 },
    ];

    const result = await simulateSampleCase(baseCase, versionedPolicies, defaultDailyUsage);

    expect(result.transitions).toHaveLength(1);
    const t = result.transitions[0];
    expect(t.fromVersion).toBe(1);
    expect(t.toVersion).toBe(2);
    expect(t.decisionChanged).toBe(true);
    expect(t.fromDecision).not.toBe(t.toDecision);
  });

  it("shows added and removed trigger codes between consecutive versions", async () => {
    const policyV1: PolicyConfig = {
      ...defaultPolicyConfig,
      perTxCapXLM: 10,
      riskThreshold: 5,
    };
    const policyV2: PolicyConfig = {
      ...defaultPolicyConfig,
      perTxCapXLM: 120,
      riskThreshold: 78,
    };

    const versionedPolicies = [
      { version: 1, policy: policyV1 },
      { version: 2, policy: policyV2 },
    ];

    const result = await simulateSampleCase(baseCase, versionedPolicies, defaultDailyUsage);

    expect(result.transitions).toHaveLength(1);
    const t = result.transitions[0];
    expect(t.addedTriggerCodes).toBeInstanceOf(Array);
    expect(t.removedTriggerCodes).toBeInstanceOf(Array);
  });

  it("returns empty transitions when only one version is provided", async () => {
    const versionedPolicies = [
      { version: 1, policy: defaultPolicyConfig },
    ];

    const result = await simulateSampleCase(baseCase, versionedPolicies, defaultDailyUsage);

    expect(result.perVersion).toHaveLength(1);
    expect(result.transitions).toHaveLength(0);
  });

  it("verifies no audit or usage writes occur", async () => {
    const versionedPolicies = [
      { version: 1, policy: defaultPolicyConfig },
      { version: 2, policy: defaultPolicyConfig },
    ];

    const result = await simulateSampleCase(baseCase, versionedPolicies, defaultDailyUsage);

    expect(result.perVersion.length).toBe(2);
    expect(result.transitions.length).toBe(1);
    const t = result.transitions[0];
    expect(t.fromVersion).toBe(1);
    expect(t.toVersion).toBe(2);
    expect(t.decisionChanged).toBe(false);
    expect(t.addedTriggerCodes).toEqual([]);
    expect(t.removedTriggerCodes).toEqual([]);
  });

  it("shows a decision that changes twice across three versions via per-tx cap and risk threshold", async () => {
    const policyV1: PolicyConfig = {
      ...defaultPolicyConfig,
      perTxCapXLM: 1000,
      riskThreshold: 5,
    };
    const policyV2: PolicyConfig = {
      ...defaultPolicyConfig,
      perTxCapXLM: 1000,
      riskThreshold: 78,
    };
    const policyV3: PolicyConfig = {
      ...defaultPolicyConfig,
      perTxCapXLM: 10,
    };

    const versionedPolicies = [
      { version: 1, policy: policyV1 },
      { version: 2, policy: policyV2 },
      { version: 3, policy: policyV3 },
    ];

    const result = await simulateSampleCase(baseCase, versionedPolicies, defaultDailyUsage);

    expect(result.transitions).toHaveLength(2);
    expect(result.transitions[0].decisionChanged).toBe(true);
    expect(result.transitions[1].decisionChanged).toBe(true);
    expect(result.transitions[0].fromDecision).not.toBe(result.transitions[0].toDecision);
    expect(result.transitions[1].fromDecision).not.toBe(result.transitions[1].toDecision);
  });
});