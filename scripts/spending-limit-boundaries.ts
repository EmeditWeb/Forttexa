import { simulateSpendingLimitBoundaries } from "../src/lib/decision/simulate";
import { defaultPolicyConfig } from "../src/lib/policy/engine";
import type { DailyUsage, PolicyConfig } from "../src/lib/types/domain";

/**
 * Offline, read-only CLI report for spending-limit boundary cases (issue #94).
 *
 * Usage:
 *   npm run policies:boundary-cases -- --per-tx 120 --daily 300 --spent 25 [--json]
 */

function readNumberFlag(args: string[], name: string, fallback: number): number {
  const index = args.indexOf(name);
  if (index === -1) {
    return fallback;
  }
  const raw = args[index + 1];
  if (raw === undefined) {
    throw new Error(`Missing value for ${name}`);
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid value for ${name}: ${raw}`);
  }
  return parsed;
}

async function main() {
  // This standalone report only uses offline inputs.
  delete process.env.FORTEXA_BLOCKLIST_URL;
  const args = process.argv.slice(2);
  const perTx = readNumberFlag(args, "--per-tx", defaultPolicyConfig.perTxCapXLM);
  const daily = readNumberFlag(args, "--daily", defaultPolicyConfig.dailyCapXLM);
  const spent = readNumberFlag(args, "--spent", 25);
  const asJson = args.includes("--json");

  const policy: PolicyConfig = {
    ...defaultPolicyConfig,
    allowedHours: undefined,
    perTxCapXLM: perTx,
    dailyCapXLM: daily,
    perTxCapStroops: undefined,
    dailyCapStroops: undefined,
  };
  const usage: DailyUsage = {
    spentXLM: spent,
    toolCalls: 0,
    lastUpdated: "2026-01-01T00:00:00.000Z",
  };

  const boundaryReport = await simulateSpendingLimitBoundaries({
    currentPolicy: policy,
    proposedPolicy: policy,
    usage,
  });

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          limits: boundaryReport.limits,
          cases: boundaryReport.simulation.cases.map((result, index) => ({
            id: result.id,
            amountStroops: boundaryReport.cases[index]!.amountStroops,
            amountXLM: boundaryReport.cases[index]!.amountXLM,
            sources: boundaryReport.cases[index]!.sources,
            zeroHeadroom: boundaryReport.cases[index]!.zeroHeadroom,
            duplicateBoundary: boundaryReport.cases[index]!.duplicateBoundary,
            expectedTriggerCodes: boundaryReport.cases[index]!.expectedTriggerCodes,
            proposedDecision: result.proposed.decision,
            proposedTriggerCodes: result.proposed.triggeredPolicies.map((trigger) => trigger.code),
          })),
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log("Fortexa spending-limit boundary report (offline, read-only)\n");
  console.log(`Per-tx cap stroops:       ${boundaryReport.limits.perTxCapStroops}`);
  console.log(`Daily cap stroops:        ${boundaryReport.limits.dailyCapStroops}`);
  console.log(`Spent stroops:            ${boundaryReport.limits.spentStroops}`);
  console.log(`Remaining daily stroops:  ${boundaryReport.limits.remainingDailyStroops}`);
  console.log(`Zero headroom:            ${boundaryReport.limits.zeroHeadroom ? "yes" : "no"}\n`);

  for (let index = 0; index < boundaryReport.simulation.cases.length; index++) {
    const result = boundaryReport.simulation.cases[index]!;
    const boundary = boundaryReport.cases[index]!;
    const actualCodes = result.proposed.triggeredPolicies.map((trigger) => trigger.code);
    const sources = boundary.sources
      .map((source) => `${source.relation}:${source.limit}${source.clampedToZero ? "(zero)" : ""}`)
      .join(",");
    console.log(
      `${boundary.amountXLM} XLM | ${boundary.amountStroops} stroops | ${sources} | decision=${result.proposed.decision} | expected=[${boundary.expectedTriggerCodes.join(",")}] | actual=[${actualCodes.join(",")}]${boundary.duplicateBoundary ? " | duplicate-boundary" : ""}${boundary.zeroHeadroom ? " | zero-headroom" : ""}`,
    );
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
