import {
  evaluateScenarioCatalog,
  validateScenarioPack,
} from "../src/lib/scenarios/evaluate";
import { demoScenarios } from "../src/lib/scenarios/seed";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { scenarioFixtureSchema } from "../src/lib/validation/schemas";
import { evaluateDecision } from "../src/lib/decision/engine";
import {
  scenarioEvaluationPolicy,
  scenarioEvaluationUsage,
} from "../src/lib/scenarios/evaluate";
import type { Scenario } from "../src/lib/types/domain";

(async () => {
  console.log("Fortexa Scenario Demo Runner\n");

  const fixtureArg =
    process.argv.find((arg) => arg.startsWith("--fixture="))?.slice("--fixture=".length) ??
    process.argv[2];
  if (fixtureArg) {
    const fixturePath = resolve(process.cwd(), fixtureArg);
    const stat = statSync(fixturePath);
    if (!stat.isFile() || stat.size > 100_000) {
      console.error("Fixture must be a local file no larger than 100 KB.");
      process.exitCode = 1;
      return;
    }

    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(fixturePath, "utf8"));
    } catch (error) {
      console.error(`Invalid fixture JSON: ${error instanceof Error ? error.message : "unknown error"}`);
      process.exitCode = 1;
      return;
    }

    const parsed = scenarioFixtureSchema.safeParse(raw);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        console.error(`INVALID: ${issue.path.join(".") || "<root>"}: ${issue.message}`);
      }
      process.exitCode = 1;
      return;
    }

    const cases = parsed.data.cases as Scenario[];
    const ids = cases.map((scenario) => scenario.id);
    const duplicates = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
    if (duplicates.length > 0) {
      console.error(`INVALID: duplicate case id(s): ${duplicates.join(", ")}`);
      process.exitCode = 1;
      return;
    }

    let mismatchCount = 0;
    for (const scenario of cases) {
      const result = await evaluateDecision(
        scenario.action,
        scenarioEvaluationPolicy,
        scenarioEvaluationUsage,
      );
      console.log(`Case: ${scenario.id}`);
      console.log(`Expected: ${scenario.expectedDecision} | Actual: ${result.decision}`);
      if (result.triggeredPolicies.length > 0) {
        console.log(`Rule codes: ${result.triggeredPolicies.map((trigger) => trigger.code).join(", ")}`);
      }
      if (result.riskFindings.length > 0) {
        console.log(`Finding codes: ${result.riskFindings.map((finding) => finding.code).join(", ")}`);
      }
      if (result.decision !== scenario.expectedDecision) {
        mismatchCount += 1;
        console.error(
          `MISMATCH: ${scenario.id} expected ${scenario.expectedDecision}, got ${result.decision}`,
        );
      }
      console.log("---");
    }

    if (mismatchCount > 0) {
      console.error(`\n${mismatchCount} fixture case(s) mismatched. Failing.`);
      process.exitCode = 1;
      return;
    }
    console.log("\nAll fixture cases match engine output.");
    return;
  }

  const evaluations = await evaluateScenarioCatalog();
  let driftCount = 0;

  for (const evaluation of evaluations) {
    console.log(`Scenario: ${evaluation.scenario.title}`);
    console.log(
      `Expected: ${evaluation.expected} | Actual: ${evaluation.actual}`,
    );
    console.log(`Risk Score: ${evaluation.result.riskScore}`);
    console.log(`Explanation: ${evaluation.result.explanation}`);
    if (evaluation.result.triggeredPolicies.length > 0) {
      console.log(
        `Policies: ${evaluation.result.triggeredPolicies
          .map((item) => item.code)
          .join(", ")}`,
      );
    }
    if (evaluation.result.riskFindings.length > 0) {
      console.log(
        `Findings: ${evaluation.result.riskFindings
          .map((item) => item.code)
          .join(", ")}`,
      );
    }
    if (!evaluation.matches) {
      driftCount += 1;
      console.log(`DRIFT: ${evaluation.scenario.id} no longer matches its seed.`);
    }
    console.log("---");
  }

  const issues = validateScenarioPack({
    scenarios: demoScenarios,
    evaluations,
  });
  for (const issue of issues) {
    console.error(`DRIFT: ${issue.message}`);
  }

  if (driftCount > 0 || issues.length > 0) {
    console.error(
      `\n${Math.max(driftCount, issues.length)} seeded scenario(s) drifted from engine output. Failing.`,
    );
    process.exitCode = 1;
    return;
  }

  console.log("\nAll seeded scenarios match engine output.");
})();
