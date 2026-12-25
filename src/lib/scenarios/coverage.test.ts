import { describe, expect, it } from "vitest";

import {
  buildTriggerCoverage,
  coverageFilterIds,
  FAILED_FILTER,
  NO_TRIGGER_FILTER,
  serializeTriggerCoverage,
  triggerFilterKey,
} from "@/lib/scenarios/coverage";
import {
  evaluateAvailableScenarios,
  evaluateScenario,
  evaluateScenarioCatalog,
  type ScenarioEvaluation,
} from "@/lib/scenarios/evaluate";
import { demoScenarios } from "@/lib/scenarios/seed";
import type { PolicyTrigger } from "@/lib/types/domain";

function trigger(code: string, severity: PolicyTrigger["severity"], message = code): PolicyTrigger {
  return { code, severity, message };
}

function evaluation(id: string, triggers: PolicyTrigger[]): ScenarioEvaluation {
  const scenario = { ...demoScenarios[0], id };
  return {
    scenario,
    expected: "APPROVE",
    actual: "APPROVE",
    matches: true,
    result: {
      decision: "APPROVE",
      explanation: "",
      triggeredPolicies: triggers,
      riskScore: 0,
      riskFindings: [],
      requiresManualApproval: false,
    },
  };
}

const scenarios = ["d", "b", "c", "a"].map((id) => ({ id }));
const evaluations = [
  // Fires the same rule twice, plus the same code at another severity.
  evaluation("b", [
    trigger("CAP", "high", "first"),
    trigger("CAP", "high", "second"),
    trigger("CAP", "low"),
  ]),
  evaluation("a", [trigger("CAP", "high"), trigger("ALLOWLIST", "medium")]),
  evaluation("c", []),
  // "d" has no evaluation: it failed.
];

describe("buildTriggerCoverage", () => {
  it("counts each scenario once per code and severity", () => {
    expect(buildTriggerCoverage(scenarios, evaluations)).toEqual({
      schemaVersion: 1,
      scenarioCount: 4,
      triggers: [
        { code: "ALLOWLIST", severity: "medium", scenarioCount: 1, scenarioIds: ["a"] },
        { code: "CAP", severity: "high", scenarioCount: 2, scenarioIds: ["a", "b"] },
        { code: "CAP", severity: "low", scenarioCount: 1, scenarioIds: ["b"] },
      ],
      noTriggerScenarioIds: ["c"],
      failedScenarioIds: ["d"],
    });
  });

  it("exports identical JSON whatever the input order", () => {
    const reordered = [...evaluations].reverse().map((entry) => ({
      ...entry,
      result: { ...entry.result, triggeredPolicies: [...entry.result.triggeredPolicies].reverse() },
    }));

    expect(serializeTriggerCoverage(buildTriggerCoverage([...scenarios].reverse(), reordered))).toBe(
      serializeTriggerCoverage(buildTriggerCoverage(scenarios, evaluations)),
    );
  });

  it("keeps a failed evaluation apart from one with no triggers", () => {
    const filters = coverageFilterIds(buildTriggerCoverage(scenarios, evaluations));

    expect(filters.get(NO_TRIGGER_FILTER)).toEqual(["c"]);
    expect(filters.get(FAILED_FILTER)).toEqual(["d"]);
  });

  it("handles a catalog where nothing fires and an empty catalog", () => {
    expect(buildTriggerCoverage([{ id: "c" }], [evaluation("c", [])])).toMatchObject({
      triggers: [],
      noTriggerScenarioIds: ["c"],
      failedScenarioIds: [],
    });
    expect(buildTriggerCoverage([], evaluations)).toMatchObject({ scenarioCount: 0, triggers: [] });
  });
});

describe("the seeded catalog", () => {
  it("agrees with the engine for every scenario", async () => {
    const catalog = await evaluateScenarioCatalog();
    const index = buildTriggerCoverage(demoScenarios, catalog);

    expect(index.scenarioCount).toBe(demoScenarios.length);
    expect(index.failedScenarioIds).toEqual([]);
    expect(index.triggers.length).toBeGreaterThan(0);

    const filters = coverageFilterIds(index);
    for (const { scenario, result } of catalog) {
      const expected = result.triggeredPolicies.length
        ? new Set(result.triggeredPolicies.map(triggerFilterKey))
        : new Set([NO_TRIGGER_FILTER]);
      const actual = new Set([...filters].filter(([, ids]) => ids.includes(scenario.id)).map(([key]) => key));
      expect(actual).toEqual(expected);
    }
  });

  it("reports a scenario that throws as failed and still evaluates the rest", async () => {
    const broken = demoScenarios[1].id;
    const available = await evaluateAvailableScenarios(async (id) => {
      if (id === broken) throw new Error("engine unavailable");
      return evaluateScenario(id);
    });

    expect(available).toHaveLength(demoScenarios.length - 1);
    expect(buildTriggerCoverage(demoScenarios, available).failedScenarioIds).toEqual([broken]);
  });
});
