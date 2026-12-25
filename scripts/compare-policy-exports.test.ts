import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { defaultPolicyConfig } from "@/lib/policy/engine";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const scriptPath = resolve(root, "scripts/compare-policy-exports.ts");
const tsxCli = resolve(root, "node_modules/tsx/dist/cli.mjs");

const tempDirs: string[] = [];

function tempDir() {
  const dir = mkdtempSync(resolve(tmpdir(), "fortexa-policy-compare-"));
  tempDirs.push(dir);
  return dir;
}

function policyExportText(overrides: Record<string, unknown> = {}) {
  return JSON.stringify(
    {
      format: "fortexa-policy-export",
      active: true,
      version: 1,
      policy: {
        ...defaultPolicyConfig,
        ...overrides,
      },
    },
    null,
    2,
  );
}

function runCompare(args: string[]) {
  return spawnSync(process.execPath, [tsxCli, scriptPath, ...args], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_ENV: "test",
      NEXT_TELEMETRY_DISABLED: "1",
    },
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("policy:compare CLI (#81)", () => {
  it("prints stable zero-change JSON for identical exports across two runs", () => {
    const dir = tempDir();
    const baseline = resolve(dir, "baseline.json");
    const candidate = resolve(dir, "candidate.json");
    writeFileSync(baseline, policyExportText(), "utf8");
    writeFileSync(candidate, policyExportText(), "utf8");

    const args = [
      "--baseline",
      baseline,
      "--candidate",
      candidate,
      "--json",
      "--fail-on-change",
    ];
    const first = runCompare(args);
    const second = runCompare(args);

    expect(first.status).toBe(0);
    expect(second.status).toBe(0);
    expect(first.stdout).toBe(second.stdout);

    const report = JSON.parse(first.stdout) as {
      format: string;
      summary: { total: number; changed: number };
      changedRules: string[];
      scenarios: Array<{
        scenarioId: string;
        before: { decision: string };
        after: { decision: string };
        changed: boolean;
        changedRuleCodes: string[];
      }>;
    };
    expect(report.format).toBe("fortexa-policy-compare");
    expect(report.summary.total).toBeGreaterThan(0);
    expect(report.summary.changed).toBe(0);
    expect(report.changedRules).toEqual([]);
    expect(report.scenarios.every((scenario) => !scenario.changed)).toBe(true);
    expect(report.scenarios.every((scenario) => scenario.before.decision === scenario.after.decision)).toBe(true);
    // No file contents or policy payload details in output.
    expect(first.stdout).not.toContain("fortexa-policy-export");
    expect(first.stdout).not.toContain("api.safe-research.ai");
  });

  it("reports a changed spend cap, stable JSON, and the decision-change exit code", () => {
    const dir = tempDir();
    const baseline = resolve(dir, "baseline.json");
    const candidate = resolve(dir, "candidate.json");
    writeFileSync(baseline, policyExportText(), "utf8");
    writeFileSync(
      candidate,
      policyExportText({ perTxCapXLM: 1000, dailyCapXLM: 100000 }),
      "utf8",
    );

    const args = [
      "--baseline",
      baseline,
      "--candidate",
      candidate,
      "--json",
      "--fail-on-change",
    ];
    const first = runCompare(args);
    const second = runCompare(args);

    expect(first.status).toBe(1);
    expect(second.status).toBe(1);
    expect(first.stdout).toBe(second.stdout);

    const report = JSON.parse(first.stdout) as {
      summary: { changed: number };
      changedRules: string[];
      scenarios: Array<{
        scenarioId: string;
        before: { decision: string };
        after: { decision: string };
        changed: boolean;
        changedRuleCodes: string[];
      }>;
    };
    expect(report.summary.changed).toBeGreaterThan(0);
    expect(report.changedRules).toEqual(
      expect.arrayContaining(["perTxCapXLM", "dailyCapXLM"]),
    );

    const overBudget = report.scenarios.find(
      (scenario) => scenario.scenarioId === "over-budget-transfer",
    );
    expect(overBudget).toBeDefined();
    expect(overBudget!.before.decision).toBe("REQUIRE_APPROVAL");
    expect(overBudget!.after.decision).not.toBe("REQUIRE_APPROVAL");
    expect(overBudget!.changed).toBe(true);
    expect(overBudget!.changedRuleCodes).toContain("PER_TX_CAP_EXCEEDED");

    // Without --fail-on-change, the comparison still succeeds.
    const withoutFailFlag = runCompare([
      "--baseline",
      baseline,
      "--candidate",
      candidate,
      "--json",
    ]);
    expect(withoutFailFlag.status).toBe(0);
    expect(withoutFailFlag.stdout).toBe(first.stdout);
  });

  it("returns the separate input-error exit status for an invalid file without echoing contents", () => {
    const dir = tempDir();
    const baseline = resolve(dir, "baseline.json");
    const candidate = resolve(dir, "candidate.json");
    writeFileSync(baseline, policyExportText(), "utf8");
    writeFileSync(candidate, "{ not valid json secret-payload", "utf8");

    const args = ["--baseline", baseline, "--candidate", candidate, "--json"];
    const first = runCompare(args);
    const second = runCompare(args);

    expect(first.status).toBe(2);
    expect(second.status).toBe(2);
    expect(first.stderr).toBe(second.stderr);
    expect(first.stderr).toContain("Candidate file is not valid JSON.");
    expect(first.stderr).not.toContain("secret-payload");
    expect(first.stdout).toBe("");
  });
});
