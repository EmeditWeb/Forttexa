import { describe, expect, it } from "vitest";

import { evaluateDecision } from "@/lib/decision/engine";
import { simulatePolicyChange } from "@/lib/decision/simulate";
import { defaultPolicyConfig } from "@/lib/policy/engine";
import {
  DEFAULT_MAX_REDUCTION_EVALUATIONS,
  MANDATORY_POLICY_FIELDS,
  MANDATORY_SCENARIO_FIELDS,
  MinimizationInputError,
  formatMinimizationReport,
  minimizeScenarioFixture,
  minimizeScenarioPolicy,
  validateReductionCandidate,
  validateScenarioFixture,
} from "@/lib/scenarios/minimize";
import {
  scenarioEvaluationPolicy,
  scenarioEvaluationUsage,
} from "@/lib/scenarios/evaluate";
import { demoScenarios } from "@/lib/scenarios/seed";
import type {
  AgentAction,
  DailyUsage,
  DecisionType,
  PolicyConfig,
  Scenario,
} from "@/lib/types/domain";

const fixedUsage: DailyUsage = {
  spentXLM: 0,
  toolCalls: 0,
  lastUpdated: "2026-01-01T00:00:00.000Z",
};

const basePolicy: PolicyConfig = {
  ...defaultPolicyConfig,
  allowedHours: undefined,
  allowedDomains: ["api.safe-research.ai"],
  blockedDomains: ["wallet-drainer.evil"],
  allowedTools: ["research-pro"],
  blockedTools: ["shadow-shell"],
  memoRequiredDestinations: [],
};

function makeScenario(
  id: string,
  action: Partial<AgentAction> = {},
  expectedDecision: DecisionType = "BLOCK",
): Scenario {
  return {
    id,
    title: `Scenario ${id}`,
    description: `Fixture scenario ${id}`,
    expectedDecision,
    action: {
      id: `action-${id}`,
      name: `Action ${id}`,
      kind: "api_payment",
      target: "research-pro:query/alpha",
      domain: "api.safe-research.ai",
      amountXLM: 10,
      tool: "research-pro",
      ...action,
    },
  };
}

async function decisionFor(
  scenario: Scenario,
  policy: PolicyConfig,
): Promise<DecisionType> {
  const result = await evaluateDecision(
    scenario.action,
    policy,
    fixedUsage,
  );
  return result.decision;
}

describe("validateReductionCandidate", () => {
  it("accepts a policy that keeps every mandatory field", () => {
    const validation = validateReductionCandidate(basePolicy);
    expect(validation.valid).toBe(true);
  });

  it("rejects duplicate rule identifiers", () => {
    const validation = validateReductionCandidate({
      ...basePolicy,
      allowedDomains: ["api.safe-research.ai", "api.safe-research.ai"],
    });
    expect(validation.valid).toBe(false);
    if (!validation.valid) {
      expect(validation.errors.join(" ")).toContain("Duplicate");
    }
  });

  it("rejects an empty required rule list", () => {
    const validation = validateReductionCandidate({
      ...basePolicy,
      allowedDomains: [],
    });
    expect(validation.valid).toBe(false);
  });

  it("rejects a candidate missing a mandatory scalar field", () => {
    const withoutCap: Record<string, unknown> = { ...basePolicy };
    delete withoutCap.perTxCapXLM;
    const validation = validateReductionCandidate(
      withoutCap as unknown as PolicyConfig,
    );
    expect(validation.valid).toBe(false);
    if (!validation.valid) {
      expect(validation.errors.join(" ")).toContain("perTxCapXLM");
    }
  });

  it("rejects a scenario action with missing mandatory fields", () => {
    const errors = validateScenarioFixture({
      id: "",
      action: {
        ...makeScenario("invalid").action,
        id: "",
        amountXLM: Number.NaN,
      },
    });
    expect(errors.length).toBeGreaterThanOrEqual(2);
    expect(errors.join(" ")).toContain("scenario.action.id");
    expect(errors.join(" ")).toContain("amountXLM");
  });
});

describe("minimizeScenarioPolicy", () => {
  it("removes independent rules that do not affect the target", async () => {
    const scenario = makeScenario("independent-rules", {
      domain: "bad-one.example",
      amountXLM: 5,
    });
    const policy: PolicyConfig = {
      ...basePolicy,
      blockedDomains: ["bad-one.example", "bad-two.example", "bad-three.example"],
    };

    const report = await minimizeScenarioPolicy({
      scenario,
      policy,
      usage: fixedUsage,
      target: { decision: "BLOCK", triggerCode: "BLOCKED_DOMAIN" },
    });

    expect(report.reproducible).toBe(true);
    expect(report.minimizedDecision).toBe("BLOCK");
    expect(report.minimizedTriggerCodes).toContain("BLOCKED_DOMAIN");
    expect(report.minimizedPolicy.blockedDomains).toEqual(["bad-one.example"]);
    expect(report.removedEntries).toEqual(
      expect.arrayContaining([
        {
          field: "blockedDomains",
          value: "bad-two.example",
          originalIndex: 1,
        },
        {
          field: "blockedDomains",
          value: "bad-three.example",
          originalIndex: 2,
        },
      ]),
    );
    expect(
      report.removedEntries.some((entry) => entry.value === "bad-one.example"),
    ).toBe(false);
  });

  it("retains rules that are jointly required for the target", async () => {
    const scenario = makeScenario(
      "jointly-required",
      { domain: "api.safe-research.ai", tool: "research-pro", amountXLM: 10 },
      "APPROVE",
    );
    const policy: PolicyConfig = {
      ...basePolicy,
      allowedDomains: ["api.safe-research.ai", "extra.example"],
      allowedTools: ["research-pro", "extra-tool"],
    };

    const report = await minimizeScenarioPolicy({
      scenario,
      policy,
      usage: fixedUsage,
      target: { decision: "APPROVE" },
    });

    expect(report.reproducible).toBe(true);
    expect(report.minimizedDecision).toBe("APPROVE");
    expect(report.minimizedPolicy.allowedDomains).toEqual([
      "api.safe-research.ai",
    ]);
    expect(report.minimizedPolicy.allowedTools).toEqual(["research-pro"]);
    expect(report.removedEntries).toEqual(
      expect.arrayContaining([
        { field: "allowedDomains", value: "extra.example", originalIndex: 1 },
        { field: "allowedTools", value: "extra-tool", originalIndex: 1 },
      ]),
    );

    // Removing either retained entry breaks the target, so both are required.
    expect(
      await decisionFor(scenario, {
        ...report.minimizedPolicy,
        allowedDomains: ["other.example"],
      }),
    ).not.toBe("APPROVE");
    expect(
      await decisionFor(scenario, {
        ...report.minimizedPolicy,
        allowedTools: ["other-tool"],
      }),
    ).not.toBe("APPROVE");
  });

  it("reports a non-reproducing scenario without reducing anything", async () => {
    const scenario = makeScenario("not-reproducing");
    const policyWithoutMemo: Record<string, unknown> = { ...basePolicy };
    delete policyWithoutMemo.memoRequiredDestinations;
    const policy = policyWithoutMemo as unknown as PolicyConfig;

    const report = await minimizeScenarioPolicy({
      scenario,
      policy,
      usage: fixedUsage,
      target: { decision: "BLOCK" },
    });

    expect(report.reproducible).toBe(false);
    expect(report.originalDecision).toBe("APPROVE");
    expect(report.minimizedDecision).toBe("APPROVE");
    expect(report.removedEntries).toEqual([]);
    expect(report.minimizedPolicy).toEqual(policy);
    expect("memoRequiredDestinations" in report.minimizedPolicy).toBe(false);
    expect(report.evaluations).toBe(1);
    expect(report.budgetExhausted).toBe(false);
  });

  it("stops early when the evaluation budget is exhausted", async () => {
    const scenario = makeScenario("budget", {
      domain: "bad-one.example",
      amountXLM: 5,
    });
    const policy: PolicyConfig = {
      ...basePolicy,
      allowedDomains: ["api.safe-research.ai", "extra.example"],
      blockedDomains: ["bad-one.example", "bad-two.example", "bad-three.example"],
    };

    const report = await minimizeScenarioPolicy({
      scenario,
      policy,
      usage: fixedUsage,
      target: { decision: "BLOCK", triggerCode: "BLOCKED_DOMAIN" },
      maxEvaluations: 2,
    });

    expect(report.reproducible).toBe(true);
    expect(report.evaluations).toBe(2);
    expect(report.maxEvaluations).toBe(2);
    expect(report.budgetExhausted).toBe(true);
    expect(report.removedEntries).toHaveLength(1);
    expect(report.minimizedDecision).toBe("BLOCK");
  });

  it("reports exhaustion without any reduction when the budget is one", async () => {
    const scenario = makeScenario("budget-one", {
      domain: "bad-one.example",
      amountXLM: 5,
    });
    const policy: PolicyConfig = {
      ...basePolicy,
      blockedDomains: ["bad-one.example", "bad-two.example"],
    };

    const report = await minimizeScenarioPolicy({
      scenario,
      policy,
      usage: fixedUsage,
      target: { decision: "BLOCK", triggerCode: "BLOCKED_DOMAIN" },
      maxEvaluations: 1,
    });

    expect(report.evaluations).toBe(1);
    expect(report.budgetExhausted).toBe(true);
    expect(report.removedEntries).toEqual([]);
  });

  it("retains mandatory policy and scenario fields", async () => {
    const scenario = makeScenario("mandatory", {
      domain: "bad-one.example",
      amountXLM: 5,
    });
    const policy: PolicyConfig = {
      ...basePolicy,
      blockedDomains: ["bad-one.example", "bad-two.example"],
    };

    const report = await minimizeScenarioPolicy({
      scenario,
      policy,
      usage: fixedUsage,
      target: { decision: "BLOCK", triggerCode: "BLOCKED_DOMAIN" },
    });

    expect(report.retainedMandatoryFields.policy).toEqual([
      ...MANDATORY_POLICY_FIELDS,
    ]);
    expect(report.retainedMandatoryFields.scenario).toEqual([
      ...MANDATORY_SCENARIO_FIELDS,
    ]);

    for (const field of MANDATORY_POLICY_FIELDS) {
      expect(report.minimizedPolicy[field]).toBeDefined();
    }
    expect(report.minimizedPolicy.perTxCapXLM).toBe(policy.perTxCapXLM);
    expect(report.minimizedPolicy.dailyCapXLM).toBe(policy.dailyCapXLM);
    expect(report.minimizedPolicy.maxToolCallsPerDay).toBe(
      policy.maxToolCallsPerDay,
    );
    expect(report.minimizedPolicy.riskThreshold).toBe(policy.riskThreshold);
  });

  it("is deterministic for the same inputs", async () => {
    const scenario = makeScenario("deterministic", {
      domain: "bad-one.example",
      amountXLM: 5,
    });
    const policy: PolicyConfig = {
      ...basePolicy,
      allowedDomains: ["api.safe-research.ai", "extra.example"],
      blockedDomains: ["bad-one.example", "bad-two.example", "bad-three.example"],
    };
    const run = () =>
      minimizeScenarioPolicy({
        scenario,
        policy,
        usage: fixedUsage,
        target: { decision: "BLOCK", triggerCode: "BLOCKED_DOMAIN" },
      });

    const first = await run();
    const second = await run();
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });

  it("does not mutate the input policy", async () => {
    const scenario = makeScenario("immutable", {
      domain: "bad-one.example",
      amountXLM: 5,
    });
    const policy: PolicyConfig = {
      ...basePolicy,
      blockedDomains: ["bad-one.example", "bad-two.example"],
    };
    const snapshot = JSON.stringify(policy);

    await minimizeScenarioPolicy({
      scenario,
      policy,
      usage: fixedUsage,
      target: { decision: "BLOCK", triggerCode: "BLOCKED_DOMAIN" },
    });

    expect(JSON.stringify(policy)).toBe(snapshot);
  });

  it("rejects invalid targets and scenario fixtures", async () => {
    const scenario = makeScenario("invalid-target");

    await expect(
      minimizeScenarioPolicy({
        scenario,
        policy: basePolicy,
        usage: fixedUsage,
        target: { decision: "NOPE" as DecisionType },
      }),
    ).rejects.toBeInstanceOf(MinimizationInputError);

    await expect(
      minimizeScenarioPolicy({
        scenario: { ...scenario, id: "  " },
        policy: basePolicy,
        usage: fixedUsage,
        target: { decision: "APPROVE" },
      }),
    ).rejects.toBeInstanceOf(MinimizationInputError);
  });
});

describe("minimizeScenarioFixture", () => {
  it("preserves the target decision and trigger from the seeded daily-cap scenario", async () => {
    const scenario = demoScenarios.find(
      (entry) => entry.id === "daily-cap-breach",
    )!;

    const report = await minimizeScenarioFixture({
      scenario,
      policy: scenarioEvaluationPolicy,
      usage: scenarioEvaluationUsage,
      triggerCode: "DAILY_CAP_EXCEEDED",
    });

    expect(report.reproducible).toBe(true);
    expect(report.minimizedDecision).toBe("REQUIRE_APPROVAL");
    expect(report.minimizedTriggerCodes).toContain("DAILY_CAP_EXCEEDED");
    expect(report.removedEntries.length).toBeGreaterThan(0);

    // Independent confirmation: the minimized policy still produces the target
    // through the shared simulator, not just through the reducer's own check.
    const confirmation = await simulatePolicyChange({
      currentPolicy: report.minimizedPolicy,
      proposedPolicy: report.minimizedPolicy,
      cases: [
        {
          id: `confirmation:${scenario.id}`,
          label: scenario.title,
          source: "scenario",
          action: scenario.action,
        },
      ],
      usage: scenarioEvaluationUsage,
    });

    expect(confirmation.cases[0]!.proposed.decision).toBe("REQUIRE_APPROVAL");
    expect(
      confirmation.cases[0]!.proposed.triggeredPolicies.map(
        (trigger) => trigger.code,
      ),
    ).toContain("DAILY_CAP_EXCEEDED");
  });

  it("uses the fixture's expected decision as the target", async () => {
    const scenario = demoScenarios.find(
      (entry) => entry.id === "safe-research-payment",
    )!;

    const report = await minimizeScenarioFixture({
      scenario,
      policy: scenarioEvaluationPolicy,
      usage: scenarioEvaluationUsage,
    });

    expect(report.target.decision).toBe("APPROVE");
    expect(report.reproducible).toBe(true);
    expect(report.minimizedDecision).toBe("APPROVE");
  });

  it("uses the documented default evaluation budget", async () => {
    const scenario = makeScenario("default-budget");
    const report = await minimizeScenarioPolicy({
      scenario,
      policy: basePolicy,
      usage: fixedUsage,
      target: { decision: "APPROVE" },
    });
    expect(report.maxEvaluations).toBe(DEFAULT_MAX_REDUCTION_EVALUATIONS);
  });
});

describe("formatMinimizationReport", () => {
  it("lists removed entries with their original index and budget status", async () => {
    const scenario = makeScenario("formatted", {
      domain: "bad-one.example",
      amountXLM: 5,
    });
    const policy: PolicyConfig = {
      ...basePolicy,
      blockedDomains: ["bad-one.example", "bad-two.example"],
    };

    const report = await minimizeScenarioPolicy({
      scenario,
      policy,
      usage: fixedUsage,
      target: { decision: "BLOCK", triggerCode: "BLOCKED_DOMAIN" },
      maxEvaluations: 1,
    });
    const text = formatMinimizationReport(report);

    expect(text).toContain("Scenario: formatted");
    expect(text).toContain("Target: BLOCK via BLOCKED_DOMAIN");
    expect(text).toContain("budget exhausted: yes");
  });

  it("prints removed policy entries by original index", async () => {
    const scenario = makeScenario("formatted-removals", {
      domain: "bad-one.example",
      amountXLM: 5,
    });
    const policy: PolicyConfig = {
      ...basePolicy,
      blockedDomains: ["bad-one.example", "bad-two.example", "bad-three.example"],
    };

    const report = await minimizeScenarioPolicy({
      scenario,
      policy,
      usage: fixedUsage,
      target: { decision: "BLOCK", triggerCode: "BLOCKED_DOMAIN" },
    });
    const text = formatMinimizationReport(report);

    expect(text).toContain('blockedDomains[1] = "bad-two.example"');
    expect(text).toContain('blockedDomains[2] = "bad-three.example"');
    expect(text).toContain("budget exhausted: no");
  });
});
