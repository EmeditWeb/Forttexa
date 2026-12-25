import { generatePolicyDiff } from "@/lib/validation/diff";
import { parsePolicyImport, type PolicyExport } from "@/lib/policy/import-export";
import { scenarioCases, simulatePolicyChange } from "@/lib/decision/simulate";
import type { DecisionResult, DecisionType, DailyUsage } from "@/lib/types/domain";

/** Fixed clock used for offline policy comparisons. */
export const DETERMINISTIC_CLOCK_ISO = "2026-01-15T12:00:00.000Z";

/** Seeded usage snapshot with a fixed timestamp so runs are reproducible. */
export const DETERMINISTIC_USAGE: DailyUsage = {
  spentXLM: 42,
  toolCalls: 2,
  lastUpdated: DETERMINISTIC_CLOCK_ISO,
};

export interface ComparedScenario {
  scenarioId: string;
  before: { decision: DecisionType; ruleCodes: string[] };
  after: { decision: DecisionType; ruleCodes: string[] };
  changed: boolean;
  changedRuleCodes: string[];
}

export interface PolicyExportComparison {
  format: "fortexa-policy-compare";
  baselineVersion: number;
  candidateVersion: number;
  clock: string;
  usage: { spentXLM: number; toolCalls: number };
  summary: {
    total: number;
    changed: number;
    currentCounts: Record<DecisionType, number>;
    proposedCounts: Record<DecisionType, number>;
  };
  changedRules: string[];
  scenarios: ComparedScenario[];
}

/**
 * Run `fn` with `Date` pinned to a fixed instant. The original constructor is
 * restored even when `fn` throws. Only the no-argument `new Date()` and
 * `Date.now()` forms are overridden; explicit arguments behave as usual.
 */
export async function withDeterministicClock<T>(clockIso: string, fn: () => Promise<T>): Promise<T> {
  const fixedMs = Date.parse(clockIso);
  const OriginalDate = Date;
  class FixedDate extends OriginalDate {
    constructor(...args: [] | [string | number | Date]) {
      if (args.length === 0) {
        super(fixedMs);
      } else {
        super(args[0]);
      }
    }
    static now() {
      return fixedMs;
    }
  }

  globalThis.Date = FixedDate as unknown as DateConstructor;
  try {
    return await fn();
  } finally {
    globalThis.Date = OriginalDate;
  }
}

function decisionRuleCodes(result: DecisionResult): string[] {
  const codes: string[] = [];
  for (const trigger of result.triggeredPolicies) codes.push(trigger.code);
  for (const finding of result.riskFindings) codes.push(finding.code);
  return [...new Set(codes)];
}

function changedRuleCodes(
  before: string[],
  after: string[],
): string[] {
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  return [...new Set([...before, ...after])]
    .filter((code) => beforeSet.has(code) !== afterSet.has(code))
    .sort();
}

export function parsePolicyExportText(
  rawText: string,
  label: string,
): { ok: true; document: PolicyExport } | { ok: false; error: string } {
  let data: unknown;
  try {
    data = JSON.parse(rawText);
  } catch {
    return { ok: false, error: `${label} file is not valid JSON.` };
  }

  const parsed = parsePolicyImport(data);
  if (!parsed.ok) {
    return { ok: false, error: `${label} export rejected.` };
  }

  return { ok: true, document: parsed.document };
}

export async function comparePolicyExports(
  baseline: PolicyExport,
  candidate: PolicyExport,
): Promise<PolicyExportComparison> {
  return withDeterministicClock(DETERMINISTIC_CLOCK_ISO, async () => {
    const report = await simulatePolicyChange({
      currentPolicy: baseline.policy,
      proposedPolicy: candidate.policy,
      cases: scenarioCases(),
      usage: DETERMINISTIC_USAGE,
    });

    const scenarios: ComparedScenario[] = report.cases.map((result) => {
      const beforeCodes = decisionRuleCodes(result.current);
      const afterCodes = decisionRuleCodes(result.proposed);
      const scenarioId = result.id.startsWith("scenario:")
        ? result.id.slice("scenario:".length)
        : result.id;

      return {
        scenarioId,
        before: { decision: result.current.decision, ruleCodes: beforeCodes },
        after: { decision: result.proposed.decision, ruleCodes: afterCodes },
        changed: result.changed,
        changedRuleCodes: changedRuleCodes(beforeCodes, afterCodes),
      };
    });

    const changedRules = generatePolicyDiff(baseline.policy, candidate.policy).changes.map(
      (change) => change.path.split("[", 1)[0],
    );

    return {
      format: "fortexa-policy-compare",
      baselineVersion: baseline.version,
      candidateVersion: candidate.version,
      clock: DETERMINISTIC_CLOCK_ISO,
      usage: {
        spentXLM: DETERMINISTIC_USAGE.spentXLM,
        toolCalls: DETERMINISTIC_USAGE.toolCalls,
      },
      summary: {
        total: report.summary.total,
        changed: report.summary.changed,
        currentCounts: report.summary.currentCounts,
        proposedCounts: report.summary.proposedCounts,
      },
      changedRules,
      scenarios,
    };
  });
}

function countSummary(counts: Record<DecisionType, number>): string {
  return (["APPROVE", "WARN", "REQUIRE_APPROVAL", "BLOCK"] as const)
    .map((decision) => `${decision}=${counts[decision]}`)
    .join(", ");
}

export function formatPolicyComparisonText(comparison: PolicyExportComparison): string {
  const lines = [
    "Fortexa policy comparison (offline, seeded scenarios)",
    `Clock fixture: ${comparison.clock}`,
    `Usage fixture: spentXLM=${comparison.usage.spentXLM}, toolCalls=${comparison.usage.toolCalls}`,
    `Versions: baseline v${comparison.baselineVersion} -> candidate v${comparison.candidateVersion}`,
    `Changed policy rules: ${comparison.changedRules.length > 0 ? comparison.changedRules.join(", ") : "none"}`,
    "",
  ];

  for (const scenario of comparison.scenarios) {
    const marker = scenario.changed ? "CHANGED" : "unchanged";
    const rules =
      scenario.changedRuleCodes.length > 0
        ? ` rules: ${scenario.changedRuleCodes.join(", ")}`
        : "";
    lines.push(
      `${scenario.scenarioId}: ${scenario.before.decision} -> ${scenario.after.decision} (${marker})${rules}`,
    );
  }

  lines.push(
    "",
    `Summary: ${comparison.summary.changed} changed of ${comparison.summary.total} scenarios`,
    `Before: ${countSummary(comparison.summary.currentCounts)}`,
    `After: ${countSummary(comparison.summary.proposedCounts)}`,
  );

  return lines.join("\n");
}
