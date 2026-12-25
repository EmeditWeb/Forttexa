import { describe, expect, it } from "vitest";

import {
  DEFAULT_MINIMIZE_DECISION,
  DEFAULT_MINIMIZE_SCENARIO,
  DEFAULT_MINIMIZE_TRIGGER,
  parseMinimizeArgs,
  runMinimizeCli,
  usageText,
} from "./minimize-scenario-policy";

describe("scenario:minimize argument parsing", () => {
  it("uses the documented defaults", () => {
    const options = parseMinimizeArgs([]);

    expect(options.scenarioId).toBe(DEFAULT_MINIMIZE_SCENARIO);
    expect(options.decision).toBe(DEFAULT_MINIMIZE_DECISION);
    expect(options.triggerCode).toBe(DEFAULT_MINIMIZE_TRIGGER);
    expect(options.json).toBe(false);
    expect(options.help).toBe(false);
    expect(options.maxEvaluations).toBeGreaterThan(0);
  });

  it("parses space-separated and inline flag values", () => {
    const options = parseMinimizeArgs([
      "--scenario",
      "daily-cap-breach",
      "--decision=warn",
      "--trigger=UNLISTED_DOMAIN",
      "--budget",
      "7",
      "--json",
    ]);

    expect(options.scenarioId).toBe("daily-cap-breach");
    expect(options.decision).toBe("WARN");
    expect(options.triggerCode).toBe("UNLISTED_DOMAIN");
    expect(options.maxEvaluations).toBe(7);
    expect(options.json).toBe(true);
  });

  it("treats --trigger NONE as no trigger requirement", () => {
    expect(
      parseMinimizeArgs(["--trigger", "none"]).triggerCode,
    ).toBeUndefined();
  });

  it("supports --help", () => {
    expect(parseMinimizeArgs(["--help"]).help).toBe(true);
    expect(usageText()).toContain("npm run scenario:minimize");
  });

  it("rejects unknown flags, decisions, and budgets", () => {
    expect(() => parseMinimizeArgs(["--nope"])).toThrow(/Unknown argument/);
    expect(() => parseMinimizeArgs(["--decision", "MAYBE"])).toThrow(
      /--decision must be one of/,
    );
    expect(() => parseMinimizeArgs(["--budget", "0"])).toThrow(/--budget/);
    expect(() => parseMinimizeArgs(["--budget", "many"])).toThrow(/--budget/);
    expect(() => parseMinimizeArgs(["--scenario"])).toThrow(/Missing value/);
  });
});

describe("scenario:minimize command", () => {
  it("minimizes the default seeded scenario through the shared simulator", async () => {
    const report = await runMinimizeCli(parseMinimizeArgs([]));

    expect(report.scenarioId).toBe(DEFAULT_MINIMIZE_SCENARIO);
    expect(report.target.decision).toBe(DEFAULT_MINIMIZE_DECISION);
    expect(report.target.triggerCode).toBe(DEFAULT_MINIMIZE_TRIGGER);
    expect(report.reproducible).toBe(true);
    expect(report.minimizedDecision).toBe(DEFAULT_MINIMIZE_DECISION);
    expect(report.minimizedTriggerCodes).toContain(DEFAULT_MINIMIZE_TRIGGER);
    expect(report.removedEntries.length).toBeGreaterThan(0);
  });

  it("rejects an unknown scenario id", async () => {
    await expect(
      runMinimizeCli(parseMinimizeArgs(["--scenario", "missing-scenario"])),
    ).rejects.toThrow(/Unknown scenario/);
  });
});
