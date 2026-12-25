import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("demo scenarios fixture CLI", () => {
  it("runs matching and mismatching local fixture cases without network access", () => {
    const result = spawnSync(
      "npx",
      ["tsx", "scripts/demo-scenarios.ts", "--fixture=fixtures/scenarios-valid-mismatch.json"],
      { cwd: resolve(process.cwd()), encoding: "utf8" },
    );
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain("fixture-match");
    expect(`${result.stdout}${result.stderr}`).toContain("MISMATCH: fixture-wrong");
  });

  it("rejects malformed actions before evaluation", () => {
    const result = spawnSync(
      "npx",
      ["tsx", "scripts/demo-scenarios.ts", "--fixture=fixtures/scenarios-malformed-action.json"],
      { cwd: resolve(process.cwd()), encoding: "utf8" },
    );
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain("INVALID:");
  });
});
