import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  MAX_REPLAY_ACTIONS,
  ReplayInputError,
  isRestrictiveDecision,
  normalizeReplayAction,
  runDailySpendReplay,
} from "@/lib/decision/replay";
import {
  getReplayFixture,
  replayFixtures,
  replayPolicy,
  replayUsage,
} from "@/lib/decision/replay-fixtures";
import { defaultPolicyConfig } from "@/lib/policy/engine";
import type {
  AgentAction,
  DailyUsage,
  PolicyConfig,
} from "@/lib/types/domain";

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value as Record<string, unknown>)) {
      deepFreeze(nested);
    }
  }
  return value;
}

function safeAction(id: string, amountXLM: number): AgentAction {
  return {
    id,
    name: `Replay action ${id}`,
    kind: "api_payment",
    target: "research-pro:query/alpha",
    domain: "api.safe-research.ai",
    amountXLM,
    tool: "research-pro",
  };
}

const fixedUsage: DailyUsage = {
  spentXLM: 0,
  toolCalls: 0,
  lastUpdated: "2026-01-01T00:00:00.000Z",
};

describe("runDailySpendReplay fixtures", () => {
  for (const fixture of replayFixtures) {
    it(`replays ${fixture.id}: ${fixture.description}`, async () => {
      const report = await runDailySpendReplay({
        policy: fixture.policy,
        initialUsage: fixture.initialUsage,
        actions: fixture.actions,
      });

      expect(report.steps.map((step) => step.decision)).toEqual(
        fixture.expected.decisions,
      );
      expect(report.steps.map((step) => step.appliedXLM)).toEqual(
        fixture.expected.appliedXLM,
      );
      expect(report.steps.map((step) => step.after.remainingXLM)).toEqual(
        fixture.expected.remainingAfterXLM,
      );
      expect(report.firstRestrictive?.index ?? null).toBe(
        fixture.expected.firstRestrictiveIndex,
      );
      expect(report.evaluatedActions).toBe(fixture.actions.length);
      expect(report.truncated).toBe(false);

      // Every step reports the allowance before and after the decision.
      for (const step of report.steps) {
        expect(step.before.remainingStroops).toBe(
          (BigInt(Math.round(fixture.policy.dailyCapXLM * 10_000_000)) -
            BigInt(Math.round(Number(step.before.spentXLM) * 10_000_000)))
            .toString(),
        );
        expect(step.after.spentXLM).toBe(step.usageAfter.spentXLM.toFixed(7));
      }

      const total = Object.values(report.counts).reduce(
        (sum, count) => sum + count,
        0,
      );
      expect(total).toBe(report.steps.length);
    });
  }
});

describe("daily spending replay outcomes", () => {
  it("flags two small payments that together cross the daily cap", async () => {
    const fixture = getReplayFixture("daily-cap-cascade");
    const report = await runDailySpendReplay({
      policy: fixture.policy,
      initialUsage: fixture.initialUsage,
      actions: fixture.actions,
    });

    expect(report.steps[0]!.decision).toBe("APPROVE");
    expect(report.steps[0]!.applied).toBe(true);
    expect(report.steps[0]!.after.remainingXLM).toBe("40.0000000");

    expect(report.steps[1]!.decision).toBe("REQUIRE_APPROVAL");
    expect(report.steps[1]!.applied).toBe(false);
    expect(report.steps[1]!.before.remainingXLM).toBe("40.0000000");
    expect(report.steps[1]!.after.remainingXLM).toBe("40.0000000");
    expect(report.firstRestrictive?.decision).toBe("REQUIRE_APPROVAL");
    expect(report.firstRestrictive?.triggerCodes).toContain(
      "DAILY_CAP_EXCEEDED",
    );
    expect(report.counts).toEqual({
      APPROVE: 1,
      WARN: 0,
      REQUIRE_APPROVAL: 1,
      BLOCK: 0,
    });
  });

  it("reports a blocked action between approved actions without consuming allowance", async () => {
    const fixture = getReplayFixture("blocked-between-approvals");
    const report = await runDailySpendReplay({
      policy: fixture.policy,
      initialUsage: fixture.initialUsage,
      actions: fixture.actions,
    });

    const blocked = report.steps[1]!;
    expect(blocked.decision).toBe("BLOCK");
    expect(blocked.applied).toBe(false);
    expect(blocked.before.remainingXLM).toBe("90.0000000");
    expect(blocked.after.remainingXLM).toBe("90.0000000");
    expect(blocked.after.spentXLM).toBe(blocked.before.spentXLM);
    expect(report.steps[2]!.decision).toBe("APPROVE");
    expect(report.steps[2]!.after.remainingXLM).toBe("80.0000000");
    expect(report.firstRestrictive?.index).toBe(1);
    expect(report.firstRestrictive?.decision).toBe("BLOCK");
  });

  it("approves an action exactly at the daily cap and rejects one stroop more", async () => {
    const fixture = getReplayFixture("daily-cap-boundary");
    const report = await runDailySpendReplay({
      policy: fixture.policy,
      initialUsage: fixture.initialUsage,
      actions: fixture.actions,
    });

    const exact = report.steps[0]!;
    expect(exact.decision).toBe("APPROVE");
    expect(exact.before.remainingXLM).toBe("60.0000000");
    expect(exact.after.remainingXLM).toBe("0.0000000");
    expect(exact.result.triggeredPolicies.map((trigger) => trigger.code)).not.toContain(
      "DAILY_CAP_EXCEEDED",
    );

    const over = report.steps[1]!;
    expect(over.decision).toBe("REQUIRE_APPROVAL");
    expect(over.result.triggeredPolicies.map((trigger) => trigger.code)).toContain(
      "DAILY_CAP_EXCEEDED",
    );
    expect(over.applied).toBe(false);
  });

  it("keeps decimal spend exact instead of accumulating float drift", async () => {
    const policy: PolicyConfig = {
      ...replayPolicy,
      perTxCapXLM: 1,
      dailyCapXLM: 1,
    };
    const report = await runDailySpendReplay({
      policy,
      initialUsage: fixedUsage,
      actions: [safeAction("float-1", 0.1), safeAction("float-2", 0.2)],
    });

    expect(report.steps.map((step) => step.decision)).toEqual([
      "APPROVE",
      "APPROVE",
    ]);
    expect(report.finalUsage.spentXLM).toBe(0.3);
    expect(report.steps[1]!.after.spentXLM).toBe("0.3000000");
    expect(report.steps[1]!.after.remainingXLM).toBe("0.7000000");
  });

  it("reports zero remaining allowance when saved spend already exceeds the cap", async () => {
    const report = await runDailySpendReplay({
      policy: replayPolicy,
      initialUsage: { ...fixedUsage, spentXLM: 150 },
      actions: [safeAction("over-cap", 1)],
    });

    expect(report.steps[0]!.before.remainingXLM).toBe("0.0000000");
    expect(report.steps[0]!.decision).toBe("REQUIRE_APPROVAL");
  });

  it("counts one tool call only for decisions that consume usage", async () => {
    const policy: PolicyConfig = {
      ...replayPolicy,
      maxToolCallsPerDay: 2,
    };
    const report = await runDailySpendReplay({
      policy,
      initialUsage: fixedUsage,
      actions: [
        safeAction("tool-1", 10),
        safeAction("tool-2", 100),
        safeAction("tool-3", 10),
      ],
    });

    expect(report.steps[0]!.after.toolCalls).toBe(1);
    expect(report.steps[0]!.after.remainingToolCalls).toBe(1);
    // Second payment is held for approval, so it consumes no tool call.
    expect(report.steps[1]!.decision).toBe("REQUIRE_APPROVAL");
    expect(report.steps[1]!.after.toolCalls).toBe(1);
    expect(report.steps[2]!.after.toolCalls).toBe(2);
  });
});

describe("daily spending replay isolation and determinism", () => {
  it("never mutates the caller's policy or usage", async () => {
    const policy = deepFreeze({
      ...replayPolicy,
      allowedDomains: [...replayPolicy.allowedDomains],
      blockedDomains: [...replayPolicy.blockedDomains],
      allowedTools: [...replayPolicy.allowedTools],
      blockedTools: [...replayPolicy.blockedTools],
      memoRequiredDestinations: [
        ...(replayPolicy.memoRequiredDestinations ?? []),
      ],
    });
    const usage = deepFreeze({ ...replayUsage });
    const policySnapshot = JSON.stringify(policy);
    const usageSnapshot = JSON.stringify(usage);

    const report = await runDailySpendReplay({
      policy,
      initialUsage: usage,
      actions: getReplayFixture("blocked-between-approvals").actions,
    });

    expect(JSON.stringify(policy)).toBe(policySnapshot);
    expect(JSON.stringify(usage)).toBe(usageSnapshot);
    expect(report.initialUsage).not.toBe(usage);
    expect(report.initialUsage).toEqual(usage);
    expect(report.finalUsage).not.toBe(usage);
    expect(report.policy).not.toBe(policy);
  });

  it("gives every step its own usage snapshot", async () => {
    const report = await runDailySpendReplay({
      policy: replayPolicy,
      initialUsage: replayUsage,
      actions: getReplayFixture("blocked-between-approvals").actions,
    });

    const snapshots = report.steps.flatMap((step) => [
      step.usageBefore,
      step.usageAfter,
    ]);
    expect(new Set(snapshots).size).toBe(snapshots.length);
    expect(snapshots.every((snapshot) => snapshot !== replayUsage)).toBe(true);
    expect(report.steps[0]!.usageAfter).not.toBe(report.steps[1]!.usageBefore);
    expect(report.steps[0]!.usageAfter).toEqual(report.steps[1]!.usageBefore);
  });

  it("does not import or call any storage helper", () => {
    const source = readFileSync(new URL("./replay.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/from "@\/lib\/storage/);
    expect(source).not.toContain("consumeUsage");
    expect(source).not.toContain("getDailyUsage");
    expect(source).not.toContain("appendAuditEntry");
  });

  it("produces the same report for the same inputs", async () => {
    const run = () =>
      runDailySpendReplay({
        policy: replayPolicy,
        initialUsage: replayUsage,
        actions: getReplayFixture("daily-cap-cascade").actions,
      });

    const first = await run();
    const second = await run();
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });
});

describe("daily spending replay bounds and validation", () => {
  it("stops at maxActions and reports the truncation", async () => {
    const report = await runDailySpendReplay({
      policy: replayPolicy,
      initialUsage: replayUsage,
      actions: [
        safeAction("bound-1", 1),
        safeAction("bound-2", 1),
        safeAction("bound-3", 1),
      ],
      maxActions: 2,
    });

    expect(report.steps).toHaveLength(2);
    expect(report.evaluatedActions).toBe(2);
    expect(report.skippedActions).toBe(1);
    expect(report.truncated).toBe(true);
    expect(report.maxActions).toBe(2);
    expect(report.totalActions).toBe(3);
  });

  it("clamps maxActions to the documented range", async () => {
    const tooMany = await runDailySpendReplay({
      policy: replayPolicy,
      initialUsage: replayUsage,
      actions: [safeAction("clamp-1", 1)],
      maxActions: 999,
    });
    expect(tooMany.maxActions).toBe(MAX_REPLAY_ACTIONS);

    const tooFew = await runDailySpendReplay({
      policy: replayPolicy,
      initialUsage: replayUsage,
      actions: [safeAction("clamp-2", 1)],
      maxActions: 0,
    });
    expect(tooFew.maxActions).toBe(1);
    expect(tooFew.steps).toHaveLength(1);
  });

  it("handles an empty action list", async () => {
    const report = await runDailySpendReplay({
      policy: replayPolicy,
      initialUsage: replayUsage,
      actions: [],
    });

    expect(report.steps).toEqual([]);
    expect(report.firstRestrictive).toBeNull();
    expect(report.truncated).toBe(false);
    expect(report.finalUsage).toEqual(replayUsage);
    expect(report.counts).toEqual({
      APPROVE: 0,
      WARN: 0,
      REQUIRE_APPROVAL: 0,
      BLOCK: 0,
    });
  });

  it("rejects inputs that are not exact XLM amounts", async () => {
    await expect(
      runDailySpendReplay({
        policy: { ...replayPolicy, dailyCapXLM: Number.NaN },
        initialUsage: replayUsage,
        actions: [],
      }),
    ).rejects.toBeInstanceOf(ReplayInputError);

    await expect(
      runDailySpendReplay({
        policy: replayPolicy,
        initialUsage: { ...replayUsage, spentXLM: Number.NaN },
        actions: [],
      }),
    ).rejects.toBeInstanceOf(ReplayInputError);

    await expect(
      runDailySpendReplay({
        policy: replayPolicy,
        initialUsage: replayUsage,
        actions: [safeAction("bad-amount", Number.NaN)],
      }),
    ).rejects.toBeInstanceOf(ReplayInputError);

    await expect(
      runDailySpendReplay({
        policy: replayPolicy,
        initialUsage: replayUsage,
        actions: [],
        maxActions: Number.NaN,
      }),
    ).rejects.toBeInstanceOf(ReplayInputError);
  });

  it("normalizes bare and wrapped actions", () => {
    const action = safeAction("normalized", 5);
    expect(normalizeReplayAction(action)).toEqual({
      id: "normalized",
      label: action.name,
      action,
    });
    expect(
      normalizeReplayAction({ id: "wrapped", label: "Custom", action }),
    ).toEqual({ id: "wrapped", label: "Custom", action });
    expect(() =>
      normalizeReplayAction({
        id: "",
        action: { ...action, id: "" },
      }),
    ).toThrow(ReplayInputError);
  });

  it("treats only BLOCK and REQUIRE_APPROVAL as restrictive", () => {
    expect(isRestrictiveDecision("BLOCK")).toBe(true);
    expect(isRestrictiveDecision("REQUIRE_APPROVAL")).toBe(true);
    expect(isRestrictiveDecision("WARN")).toBe(false);
    expect(isRestrictiveDecision("APPROVE")).toBe(false);
  });
});

describe("daily spending replay policy independence", () => {
  it("runs against the supplied policy without touching defaults", async () => {
    const policy: PolicyConfig = {
      ...defaultPolicyConfig,
      allowedHours: undefined,
      dailyCapXLM: 5,
    };
    const report = await runDailySpendReplay({
      policy,
      initialUsage: replayUsage,
      actions: [safeAction("custom-cap", 6)],
    });

    expect(report.steps[0]!.decision).toBe("REQUIRE_APPROVAL");
    expect(defaultPolicyConfig.dailyCapXLM).toBe(300);
  });
});
