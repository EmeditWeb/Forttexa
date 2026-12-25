import { evaluateDecision } from "@/lib/decision/engine";
import { defaultPolicyConfig } from "@/lib/policy/engine";
import { defaultDailyUsage, demoScenarios } from "@/lib/scenarios/seed";
import { parseScenarioTemplate, type ScenarioTemplate } from "@/lib/scenarios/template";
import type {
  DecisionResult,
  DecisionType,
  PolicyConfig,
  Scenario,
} from "@/lib/types/domain";

/**
 * A seed entry as it may arrive at runtime. TypeScript guarantees
 * `expectedDecision` on `Scenario`, but seed data can be mutated or generated
 * at runtime, so drift validation must tolerate a missing expectation and
 * report it instead of crashing.
 */
export type SeedScenarioInput = Omit<Scenario, "expectedDecision"> & {
  expectedDecision?: DecisionType | undefined;
};

/** One seeded scenario run through the decision engine. */
export interface ScenarioEvaluation {
  scenario: Scenario;
  /** Expectation declared by the seed. */
  expected: DecisionType;
  /** Decision produced by the engine. */
  actual: DecisionType;
  /** Full engine result (triggers, findings, risk score, analyzer health). */
  result: DecisionResult;
  /** True when the engine decision matches the seed expectation. */
  matches: boolean;
}

export type ScenarioCoverageCell = {
  action: string;
  outcome: DecisionType;
  cases: ScenarioEvaluation[];
  evaluationFailures: Array<{ scenarioId: string; message: string }>;
};

export type ScenarioCoverageMatrix = {
  policyVersion: number;
  actions: string[];
  outcomes: DecisionType[];
  cells: ScenarioCoverageCell[];
};

export type ScenarioPackIssueKind =
  | "missing-expected-decision"
  | "decision-mismatch"
  | "duplicate-case-id";

export interface ScenarioPackValidationIssue {
  scenarioId: string;
  title: string;
  kind: ScenarioPackIssueKind;
  message: string;
}

/**
 * Policy used to evaluate the catalog: the default policy with the allowed
 * hours window removed so results are deterministic regardless of the wall
 * clock the suite or the page render runs on.
 */
export const scenarioEvaluationPolicy: PolicyConfig = {
  ...defaultPolicyConfig,
  allowedHours: undefined,
};

/** Usage snapshot used for catalog evaluation (matches the seeded demo state). */
export const scenarioEvaluationUsage = defaultDailyUsage;

export interface ScenarioTemplateEvaluation {
  template: ScenarioTemplate;
  expected: DecisionType;
  actual: DecisionType;
  matches: boolean;
  result: DecisionResult;
}

export type ScenarioTemplateRunResult =
  | { ok: true; evaluation: ScenarioTemplateEvaluation }
  | { ok: false; error: string };

/**
 * Run a sanitized scenario template through the local decision engine.
 * This is a pure local simulation: it never builds, signs or submits a
 * payment, and never calls a payment API.
 */
export async function evaluateScenarioTemplate(
  template: ScenarioTemplate,
): Promise<ScenarioTemplateEvaluation> {
  const result = await evaluateDecision(
    template.action,
    scenarioEvaluationPolicy,
    scenarioEvaluationUsage,
  );

  return {
    template,
    expected: template.expectedDecision,
    actual: result.decision,
    matches: result.decision === template.expectedDecision,
    result,
  };
}

/** Parse untrusted template JSON and report whether it reproduced the outcome. */
export async function runScenarioTemplate(raw: unknown): Promise<ScenarioTemplateRunResult> {
  const parsed = parseScenarioTemplate(raw);
  if (!parsed.ok) {
    return parsed;
  }

  return { ok: true, evaluation: await evaluateScenarioTemplate(parsed.template) };
}

/**
 * Evaluate a single seeded scenario through the decision engine using the
 * deterministic catalog policy and usage snapshot. Pure computation: it never
 * touches Horizon or any other network dependency.
 */
export async function evaluateScenario(id: string): Promise<ScenarioEvaluation> {
  const scenario = demoScenarios.find((entry) => entry.id === id);
  if (!scenario) {
    throw new Error(`Scenario "${id}" not found in the seed catalog.`);
  }

  const result = await evaluateDecision(
    scenario.action,
    scenarioEvaluationPolicy,
    scenarioEvaluationUsage,
  );

  return {
    scenario,
    expected: scenario.expectedDecision,
    actual: result.decision,
    result,
    matches: result.decision === scenario.expectedDecision,
  };
}

/**
 * Run every seeded scenario through the decision engine. The catalog, the
 * seed data, and the engine can change separately - this is the single source
 * of truth for what the engine currently decides, consumed by both the drift
 * tests and the scenarios page.
 */
export async function evaluateScenarioCatalog(): Promise<
  ScenarioEvaluation[]
> {
  const evaluations: ScenarioEvaluation[] = [];
  for (const scenario of demoScenarios) {
    evaluations.push(await evaluateScenario(scenario.id));
  }
  return evaluations;
}

/**
 * Evaluate the catalog without letting one failure hide the others. Scenarios
 * whose evaluation throws are left out of the result, so callers can tell
 * "failed" (no entry) from "evaluated with no triggers" (an entry).
 */
export async function evaluateAvailableScenarios(
  evaluate: (id: string) => Promise<ScenarioEvaluation> = evaluateScenario,
): Promise<ScenarioEvaluation[]> {
  const settled = await Promise.allSettled(demoScenarios.map(async (scenario) => evaluate(scenario.id)));
  return settled.flatMap((outcome) => (outcome.status === "fulfilled" ? [outcome.value] : []));
}

/** Aggregate catalog evaluations against one policy snapshot. */
export async function buildScenarioCoverageMatrix(params: {
  policy: PolicyConfig;
  policyVersion: number;
  usage?: typeof scenarioEvaluationUsage;
  scenarios?: ReadonlyArray<Scenario>;
}): Promise<ScenarioCoverageMatrix> {
  const scenarios = params.scenarios ?? demoScenarios;
  const usage = params.usage ?? scenarioEvaluationUsage;
  const actions = [...new Set(scenarios.map((scenario) => scenario.action.kind))];
  const outcomes: DecisionType[] = ["APPROVE", "WARN", "REQUIRE_APPROVAL", "BLOCK"];
  const cells: ScenarioCoverageCell[] = [];

  for (const action of actions) {
    for (const outcome of outcomes) {
      const matching = scenarios.filter((scenario) => scenario.action.kind === action);
      const cases: ScenarioEvaluation[] = [];
      const evaluationFailures: Array<{ scenarioId: string; message: string }> = [];

      for (const scenario of matching) {
        try {
          const result = await evaluateDecision(scenario.action, params.policy, usage);
          cases.push({
            scenario,
            expected: scenario.expectedDecision,
            actual: result.decision,
            result,
            matches: result.decision === scenario.expectedDecision,
          });
        } catch (error) {
          evaluationFailures.push({
            scenarioId: scenario.id,
            message: error instanceof Error ? error.message : "Scenario evaluation failed.",
          });
        }
      }

      const populated = cases.filter((evaluation) => evaluation.actual === outcome);
      cells.push({ action, outcome, cases: populated, evaluationFailures });
    }
  }

  return { policyVersion: params.policyVersion, actions, outcomes, cells };
}

/** Human-readable drift report for one evaluation, including engine rule ids. */
export function formatScenarioDrift(evaluation: ScenarioEvaluation): string {
  const policies =
    evaluation.result.triggeredPolicies.map((trigger) => trigger.code).join(", ") ||
    "none";
  const findings = evaluation.result.riskFindings
    .map((finding) => finding.code)
    .join(", ") || "none";

  return (
    `Scenario "${evaluation.scenario.id}" ("${evaluation.scenario.title}") drift: ` +
    `seed expects ${evaluation.expected} but engine returned ${evaluation.actual} ` +
    `(riskScore ${evaluation.result.riskScore}; policies: ${policies}; findings: ${findings}). ` +
    "Update src/lib/scenarios/seed.ts or fix the decision engine."
  );
}

/**
 * Validate the seed catalog against engine output.
 *
 * Reports an issue when a seed entry has no expected decision at all, and when
 * the engine decision no longer matches the seeded expectation. Without
 * evaluations only the missing-expectation check can run.
 */
export function validateScenarioPack(params: {
  scenarios: ReadonlyArray<SeedScenarioInput>;
  evaluations?: ReadonlyArray<ScenarioEvaluation>;
}): ScenarioPackValidationIssue[] {
  const issues: ScenarioPackValidationIssue[] = [];
  const seenIds = new Set<string>();
  for (const scenario of params.scenarios) {
    if (seenIds.has(scenario.id)) {
      issues.push({
        scenarioId: scenario.id,
        title: scenario.title,
        kind: "duplicate-case-id",
        message: `Scenario case ID "${scenario.id}" is duplicated.`,
      });
    }
    seenIds.add(scenario.id);
  }
  const evaluationById = new Map(
    (params.evaluations ?? []).map(
      (evaluation) => [evaluation.scenario.id, evaluation] as const,
    ),
  );

  for (const scenario of params.scenarios) {
    if (!scenario.expectedDecision) {
      issues.push({
        scenarioId: scenario.id,
        title: scenario.title,
        kind: "missing-expected-decision",
        message:
          `Scenario "${scenario.id}" ("${scenario.title}") has no expected decision. ` +
          "Set expectedDecision in src/lib/scenarios/seed.ts.",
      });
      continue;
    }

    const evaluation = evaluationById.get(scenario.id);
    if (!evaluation || evaluation.actual === scenario.expectedDecision) {
      continue;
    }

    issues.push({
      scenarioId: scenario.id,
      title: scenario.title,
      kind: "decision-mismatch",
      message: formatScenarioDrift({
        ...evaluation,
        expected: scenario.expectedDecision,
      }),
    });
  }

  return issues;
}
