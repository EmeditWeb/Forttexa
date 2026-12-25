import { describe, expect, it } from "vitest";

import { estimateAllowance } from "@/lib/decision/allowance-estimate";
import { defaultPolicyConfig, evaluatePolicy } from "@/lib/policy/engine";
import type { AgentAction, PolicyConfig } from "@/lib/types/domain";

const policy = { perTxCapXLM: 120, dailyCapXLM: 300 };

function ok(result: ReturnType<typeof estimateAllowance>) {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}`);
  return result.estimate;
}

describe("estimateAllowance", () => {
  it("fits both limits and shows what remains, in exact stroops", () => {
    const e = ok(estimateAllowance(5, policy, { spentXLM: 12 }));
    expect(e).toEqual({
      amountStroops: "50000000",
      perTx: { capStroops: "1200000000", exceeded: false, overByStroops: "0" },
      daily: {
        capStroops: "3000000000",
        spentStroops: "120000000",
        remainingStroops: "2880000000",
        afterStroops: "170000000",
        exceeded: false,
        overByStroops: "0",
      },
      exceeded: [],
    });
  });

  it("treats an amount exactly on the per-transaction cap as within the limit", () => {
    const e = ok(estimateAllowance(120, policy, { spentXLM: 0 }));
    expect(e.perTx).toEqual({ capStroops: "1200000000", exceeded: false, overByStroops: "0" });
    expect(e.exceeded).toEqual([]);
  });

  it("flags one stroop over the per-transaction cap, and only that limit", () => {
    const e = ok(estimateAllowance("120.0000001", policy, { spentXLM: 0 }));
    expect(e.perTx).toEqual({ capStroops: "1200000000", exceeded: true, overByStroops: "1" });
    expect(e.daily.exceeded).toBe(false);
    expect(e.exceeded).toEqual(["per_tx"]);
  });

  it("treats a daily total exactly on the cap as within the limit", () => {
    const e = ok(estimateAllowance(100, policy, { spentXLM: 200 }));
    expect(e.daily).toMatchObject({ afterStroops: "3000000000", exceeded: false, overByStroops: "0", remainingStroops: "1000000000" });
  });

  it("flags one stroop over the daily cap", () => {
    const e = ok(estimateAllowance("100.0000001", policy, { spentXLM: 200 }));
    expect(e.daily).toMatchObject({ afterStroops: "3000000001", exceeded: true, overByStroops: "1" });
    expect(e.perTx.exceeded).toBe(false);
    expect(e.exceeded).toEqual(["daily"]);
  });

  it("flags both limits when both are exceeded", () => {
    expect(ok(estimateAllowance("150", policy, { spentXLM: 200 })).exceeded).toEqual(["per_tx", "daily"]);
  });

  it("flags only the daily limit when the amount fits one transaction but not the day", () => {
    const e = ok(estimateAllowance(50, policy, { spentXLM: 260 }));
    expect(e.exceeded).toEqual(["daily"]);
    expect(e.daily.overByStroops).toBe("100000000");
    expect(e.daily.remainingStroops).toBe("400000000");
  });

  it("shows no remaining allowance, never a negative one, when the day is already over", () => {
    const e = ok(estimateAllowance(1, policy, { spentXLM: 310 }));
    expect(e.daily.remainingStroops).toBe("0");
    expect(e.daily.overByStroops).toBe("110000000");
  });

  it("prefers the stored stroop caps, as the engine does", () => {
    const e = ok(
      estimateAllowance("1.0000001", { ...policy, perTxCapStroops: "10000000", dailyCapStroops: "50000000" }, { spentXLM: 0 }),
    );
    expect(e.perTx.capStroops).toBe("10000000");
    expect(e.daily.capStroops).toBe("50000000");
    expect(e.exceeded).toEqual(["per_tx"]);
  });

  it("is exact where floating point is not: 0.1 + 0.2 spent against a 0.3 cap", () => {
    const e = ok(estimateAllowance("0.1", { perTxCapXLM: 1, dailyCapXLM: 0.3 }, { spentXLM: 0.2 }));
    expect(e.daily).toMatchObject({ spentStroops: "2000000", afterStroops: "3000000", exceeded: false });
  });

  it("is exact for a large amount", () => {
    const e = ok(estimateAllowance("999999.9999999", { perTxCapXLM: 1_000_000, dailyCapXLM: 1_000_000 }, { spentXLM: 0 }));
    expect(e.amountStroops).toBe("9999999999999");
    expect(e.perTx.exceeded).toBe(false);
  });

  it("accepts the amount as a number or a string with the same result", () => {
    expect(estimateAllowance(0.1, policy, { spentXLM: 0 })).toEqual(estimateAllowance("0.1", policy, { spentXLM: 0 }));
  });

  it.each([
    ["abc", "not_a_decimal"],
    ["", "not_a_decimal"],
    ["1.00000001", "excess_precision"],
    ["-1", "negative"],
    ["0", "not_positive"],
    ["0.0000000", "not_positive"],
  ])("fails closed for the amount %j with %s", (amount, code) => {
    expect(estimateAllowance(amount, policy, { spentXLM: 0 })).toEqual({ ok: false, code });
  });

  it("fails closed for a number that is not on a stroop, like 0.1 + 0.2", () => {
    expect(estimateAllowance(0.1 + 0.2, policy, { spentXLM: 0 })).toEqual({ ok: false, code: "excess_precision" });
    expect(estimateAllowance(Number.NaN, policy, { spentXLM: 0 })).toEqual({ ok: false, code: "not_finite" });
  });

  it("fails closed when a cap or today's usage is not an exact stroop amount", () => {
    expect(estimateAllowance(1, { perTxCapXLM: 1.00000001, dailyCapXLM: 300 }, { spentXLM: 0 })).toEqual({ ok: false, code: "policy_unreadable" });
    expect(estimateAllowance(1, policy, { spentXLM: 0.1 + 0.2 })).toEqual({ ok: false, code: "usage_unreadable" });
  });

  it("does not change its inputs", () => {
    const p = Object.freeze({ ...policy });
    const u = Object.freeze({ spentXLM: 12 });
    expect(() => estimateAllowance(5, p, u)).not.toThrow();
  });
});

describe("estimateAllowance agrees with the decision engine", () => {
  const base: PolicyConfig = { ...defaultPolicyConfig, perTxCapXLM: 120, dailyCapXLM: 300 };
  const action = (amountXLM: number): AgentAction => ({
    id: "a",
    name: "a",
    kind: "api_payment",
    target: "t",
    domain: "api.safe-research.ai",
    amountXLM,
    tool: "research-pro",
  });
  const usage = (spentXLM: number) => ({ spentXLM, toolCalls: 0, lastUpdated: "2026-01-01T00:00:00.000Z" });

  const amounts = [0.0000001, 1, 99.9999999, 100, 100.0000001, 119.9999999, 120, 120.0000001, 300];
  const spends = [0, 1, 179.9999999, 180, 180.0000001, 200, 299.9999999, 300, 301];

  it.each(amounts.flatMap((a) => spends.map((s) => [a, s] as const)))(
    "amount %s with %s already spent",
    (amount, spent) => {
      const triggers = evaluatePolicy(action(amount), base, usage(spent)).triggers.map((t) => t.code);
      const estimate = ok(estimateAllowance(amount, base, usage(spent)));
      expect(estimate.perTx.exceeded).toBe(triggers.includes("PER_TX_CAP_EXCEEDED"));
      expect(estimate.daily.exceeded).toBe(triggers.includes("DAILY_CAP_EXCEEDED"));
    },
  );
});
