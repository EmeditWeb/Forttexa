import type { ScenarioEvaluation } from "@/lib/scenarios/evaluate";
import type { PolicyTrigger, Scenario } from "@/lib/types/domain";

export type TriggerSeverity = PolicyTrigger["severity"];

/** Every scenario that fired one policy code at one severity. */
export interface TriggerCoverageGroup {
  code: string;
  severity: TriggerSeverity;
  /** Unique scenarios, not the number of times the trigger fired. */
  scenarioCount: number;
  scenarioIds: string[];
}

/**
 * Trigger-to-scenario index. This is also the exported JSON document, so it
 * holds ids and codes only and nothing that changes between identical runs.
 */
export interface TriggerCoverageIndex {
  schemaVersion: 1;
  scenarioCount: number;
  triggers: TriggerCoverageGroup[];
  /** Evaluated successfully and fired no policy trigger. */
  noTriggerScenarioIds: string[];
  /** No evaluation result, so their coverage is unknown rather than empty. */
  failedScenarioIds: string[];
}

export const NO_TRIGGER_FILTER = "no-triggers";
export const FAILED_FILTER = "evaluation-failed";

const SEVERITY_ORDER: Record<TriggerSeverity, number> = { high: 0, medium: 1, low: 2 };

/** Code unit order: unlike localeCompare it does not depend on the machine's locale. */
function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function triggerFilterKey(group: Pick<TriggerCoverageGroup, "code" | "severity">) {
  return `trigger:${group.severity}:${group.code}`;
}

/**
 * Build the index from the catalog and its evaluations. A scenario without an
 * evaluation is reported as failed; evaluations of unknown scenarios are ignored.
 */
export function buildTriggerCoverage(
  scenarios: ReadonlyArray<Pick<Scenario, "id">>,
  evaluations: ReadonlyArray<ScenarioEvaluation>,
): TriggerCoverageIndex {
  const evaluationById = new Map(evaluations.map((evaluation) => [evaluation.scenario.id, evaluation]));
  const scenarioIds = [...new Set(scenarios.map((scenario) => scenario.id))].sort(compareText);

  const groups = new Map<string, TriggerCoverageGroup>();
  const noTriggerScenarioIds: string[] = [];
  const failedScenarioIds: string[] = [];

  for (const id of scenarioIds) {
    const evaluation = evaluationById.get(id);
    if (!evaluation) {
      failedScenarioIds.push(id);
      continue;
    }

    const { triggeredPolicies } = evaluation.result;
    if (triggeredPolicies.length === 0) {
      noTriggerScenarioIds.push(id);
      continue;
    }

    const unique = new Map(triggeredPolicies.map((trigger) => [triggerFilterKey(trigger), trigger]));
    for (const [key, { code, severity }] of unique) {
      const group = groups.get(key) ?? { code, severity, scenarioCount: 0, scenarioIds: [] };
      group.scenarioIds.push(id);
      group.scenarioCount += 1;
      groups.set(key, group);
    }
  }

  return {
    schemaVersion: 1,
    scenarioCount: scenarioIds.length,
    triggers: [...groups.values()].sort(
      (left, right) =>
        compareText(left.code, right.code) || SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity],
    ),
    noTriggerScenarioIds,
    failedScenarioIds,
  };
}

/** Scenario ids behind each coverage filter, in the order the filters are shown. */
export function coverageFilterIds(index: TriggerCoverageIndex): Map<string, string[]> {
  return new Map([
    ...index.triggers.map((group) => [triggerFilterKey(group), group.scenarioIds] as const),
    [NO_TRIGGER_FILTER, index.noTriggerScenarioIds] as const,
    [FAILED_FILTER, index.failedScenarioIds] as const,
  ]);
}

export function serializeTriggerCoverage(index: TriggerCoverageIndex): string {
  return `${JSON.stringify(index, null, 2)}\n`;
}
