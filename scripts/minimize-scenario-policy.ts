#!/usr/bin/env tsx
/**
 * minimize-scenario-policy.ts
 * ===========================
 * Reduces a seeded scenario and the deterministic catalog policy to the
 * smallest policy that still reproduces a target decision and trigger. Uses
 * the shared simulator only: it never persists policy or usage and never
 * builds or submits a Stellar transaction.
 *
 * Usage
 * -----
 *   npm run scenario:minimize
 *   npm run scenario:minimize -- --scenario daily-cap-breach \
 *     --decision REQUIRE_APPROVAL --trigger DAILY_CAP_EXCEEDED --budget 200
 *   npm run scenario:minimize -- --json
 *
 * Exit codes
 * ----------
 *   0  Target reproduced; report printed (check "budget exhausted").
 *   1  Target not reproduced by the original policy.
 *   2  Invalid arguments or unknown scenario.
 */

import { fileURLToPath } from "node:url";

import {
  DEFAULT_MAX_REDUCTION_EVALUATIONS,
  MAX_REDUCTION_EVALUATIONS,
  formatMinimizationReport,
  minimizeScenarioPolicy,
  type PolicyMinimizationReport,
} from "@/lib/scenarios/minimize";
import {
  scenarioEvaluationPolicy,
  scenarioEvaluationUsage,
} from "@/lib/scenarios/evaluate";
import { demoScenarios } from "@/lib/scenarios/seed";
import type { DecisionType } from "@/lib/types/domain";

const DECISIONS: DecisionType[] = [
  "APPROVE",
  "WARN",
  "REQUIRE_APPROVAL",
  "BLOCK",
];

export const DEFAULT_MINIMIZE_SCENARIO = "daily-cap-breach";
export const DEFAULT_MINIMIZE_DECISION: DecisionType = "REQUIRE_APPROVAL";
export const DEFAULT_MINIMIZE_TRIGGER = "DAILY_CAP_EXCEEDED";

export interface MinimizeCliOptions {
  scenarioId: string;
  decision: DecisionType;
  triggerCode?: string;
  maxEvaluations: number;
  json: boolean;
  help: boolean;
}

function requireValue(flag: string, value: string | undefined): string {
  if (value === undefined || value === "") {
    throw new Error(`Missing value for ${flag}.`);
  }
  return value;
}

function parseBudget(value: string): number {
  const parsed = Number(value);
  if (
    !Number.isInteger(parsed) ||
    parsed < 1 ||
    parsed > MAX_REDUCTION_EVALUATIONS
  ) {
    throw new Error(
      `--budget must be an integer between 1 and ${MAX_REDUCTION_EVALUATIONS}.`,
    );
  }
  return parsed;
}

/** Parse the developer command's arguments. Exported for unit tests. */
export function parseMinimizeArgs(argv: readonly string[]): MinimizeCliOptions {
  const options: MinimizeCliOptions = {
    scenarioId: DEFAULT_MINIMIZE_SCENARIO,
    decision: DEFAULT_MINIMIZE_DECISION,
    triggerCode: DEFAULT_MINIMIZE_TRIGGER,
    maxEvaluations: DEFAULT_MAX_REDUCTION_EVALUATIONS,
    json: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg === "--json") {
      options.json = true;
      continue;
    }

    const equalsAt = arg.indexOf("=");
    const flag = equalsAt === -1 ? arg : arg.slice(0, equalsAt);
    const inlineValue =
      equalsAt === -1 ? undefined : arg.slice(equalsAt + 1);
    const value = (): string => {
      if (inlineValue !== undefined) {
        return requireValue(flag, inlineValue);
      }
      index += 1;
      return requireValue(flag, argv[index]);
    };

    switch (flag) {
      case "--scenario":
        options.scenarioId = value();
        break;
      case "--decision": {
        const decision = value().toUpperCase() as DecisionType;
        if (!DECISIONS.includes(decision)) {
          throw new Error(
            `--decision must be one of ${DECISIONS.join(", ")}.`,
          );
        }
        options.decision = decision;
        break;
      }
      case "--trigger": {
        const trigger = value().toUpperCase();
        options.triggerCode = trigger === "NONE" ? undefined : trigger;
        break;
      }
      case "--budget":
        options.maxEvaluations = parseBudget(value());
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

export function usageText(): string {
  return [
    "Fortexa scenario policy minimizer",
    "",
    "Usage: npm run scenario:minimize -- [options]",
    "",
    "Options:",
    `  --scenario <id>    Seeded scenario id (default: ${DEFAULT_MINIMIZE_SCENARIO})`,
    `  --decision <type>  ${DECISIONS.join(" | ")} (default: ${DEFAULT_MINIMIZE_DECISION})`,
    `  --trigger <code>   Required policy trigger code, or NONE (default: ${DEFAULT_MINIMIZE_TRIGGER})`,
    `  --budget <n>       Simulator evaluation budget, 1-${MAX_REDUCTION_EVALUATIONS} (default: ${DEFAULT_MAX_REDUCTION_EVALUATIONS})`,
    "  --json             Print the full report as JSON",
    "  --help             Print this help",
  ].join("\n");
}

/** Run the reducer for parsed CLI options. */
export async function runMinimizeCli(
  options: MinimizeCliOptions,
): Promise<PolicyMinimizationReport> {
  const scenario = demoScenarios.find(
    (entry) => entry.id === options.scenarioId,
  );
  if (!scenario) {
    throw new Error(
      `Unknown scenario "${options.scenarioId}". Known scenarios: ${demoScenarios
        .map((entry) => entry.id)
        .join(", ")}.`,
    );
  }

  return minimizeScenarioPolicy({
    scenario,
    policy: scenarioEvaluationPolicy,
    usage: scenarioEvaluationUsage,
    target: {
      decision: options.decision,
      ...(options.triggerCode ? { triggerCode: options.triggerCode } : {}),
    },
    maxEvaluations: options.maxEvaluations,
  });
}

async function main(argv: readonly string[]): Promise<void> {
  let options: MinimizeCliOptions;
  try {
    options = parseMinimizeArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(`\n${usageText()}`);
    process.exitCode = 2;
    return;
  }

  if (options.help) {
    console.log(usageText());
    return;
  }

  try {
    const report = await runMinimizeCli(options);
    console.log(
      options.json
        ? JSON.stringify(report, null, 2)
        : formatMinimizationReport(report),
    );
    if (!report.reproducible) {
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void main(process.argv.slice(2));
}
