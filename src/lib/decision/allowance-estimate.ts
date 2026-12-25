import { readAmountStroops, readCapStroops } from "@/lib/policy/engine";
import type { DailyUsage, PolicyConfig } from "@/lib/types/domain";
import { amountToStroops, type StroopParseErrorCode } from "@/lib/stellar/stroops";

/**
 * Read-only estimate of how a proposed amount uses the spending allowance.
 *
 * This answers "where would this payment land against the transaction and daily
 * limits?" with the same integer stroop arithmetic the decision engine uses
 * (`readAmountStroops`, `readCapStroops`, and the same `>` comparisons). It is
 * an estimate only: it records nothing, consumes no usage and never decides.
 * The decision engine stays authoritative.
 */

export type AllowanceEstimate = {
  /** The proposed amount, in stroops, as a decimal string. */
  amountStroops: string;
  perTx: {
    capStroops: string;
    exceeded: boolean;
    /** `amount - cap` when over the cap, else "0". */
    overByStroops: string;
  };
  daily: {
    capStroops: string;
    spentStroops: string;
    /** `cap - spent`, never below zero. */
    remainingStroops: string;
    /** `spent + amount`. */
    afterStroops: string;
    exceeded: boolean;
    /** `spent + amount - cap` when over the cap, else "0". */
    overByStroops: string;
  };
  /** Which limits the amount exceeds. Empty when it fits both. */
  exceeded: Array<"per_tx" | "daily">;
};

export type AllowanceEstimateFailureCode =
  | StroopParseErrorCode
  | "not_positive"
  | "policy_unreadable"
  | "usage_unreadable";

export type AllowanceEstimateResult =
  | { ok: true; estimate: AllowanceEstimate }
  | { ok: false; code: AllowanceEstimateFailureCode };

const ZERO = 0n;

function excess(value: bigint, cap: bigint): bigint {
  return value > cap ? value - cap : ZERO;
}

/**
 * Estimate the effect of `amountXLM` on the allowance.
 *
 * Fails closed, as the engine does: an amount that is not an exact stroop
 * count, or a stored cap or usage figure that is not, yields a failure rather
 * than a guess.
 */
export function estimateAllowance(
  amountXLM: number | string,
  policy: Pick<PolicyConfig, "perTxCapXLM" | "perTxCapStroops" | "dailyCapXLM" | "dailyCapStroops">,
  usage: Pick<DailyUsage, "spentXLM">,
): AllowanceEstimateResult {
  const parsed = amountToStroops(amountXLM);
  if (!parsed.ok) return { ok: false, code: parsed.code };
  const amount = parsed.stroops;
  if (amount <= ZERO) return { ok: false, code: "not_positive" };

  const perTxCap = readCapStroops(policy.perTxCapXLM, policy.perTxCapStroops);
  const dailyCap = readCapStroops(policy.dailyCapXLM, policy.dailyCapStroops);
  if (perTxCap === null || dailyCap === null) return { ok: false, code: "policy_unreadable" };

  const spent = readAmountStroops(usage.spentXLM);
  if (spent === null) return { ok: false, code: "usage_unreadable" };

  const after = spent + amount;
  const perTxExceeded = amount > perTxCap;
  const dailyExceeded = after > dailyCap;

  return {
    ok: true,
    estimate: {
      amountStroops: amount.toString(),
      perTx: {
        capStroops: perTxCap.toString(),
        exceeded: perTxExceeded,
        overByStroops: excess(amount, perTxCap).toString(),
      },
      daily: {
        capStroops: dailyCap.toString(),
        spentStroops: spent.toString(),
        remainingStroops: (dailyCap > spent ? dailyCap - spent : ZERO).toString(),
        afterStroops: after.toString(),
        exceeded: dailyExceeded,
        overByStroops: excess(after, dailyCap).toString(),
      },
      exceeded: [...(perTxExceeded ? (["per_tx"] as const) : []), ...(dailyExceeded ? (["daily"] as const) : [])],
    },
  };
}
