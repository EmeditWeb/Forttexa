"use client";

import { useEffect, useRef, useState } from "react";

import {
  createEstimateController,
  fetchAllowanceEstimate,
  type EstimateController,
  type EstimateState,
} from "@/lib/decision/allowance-estimate-client";
import type { AllowanceEstimate, AllowanceEstimateFailureCode } from "@/lib/decision/allowance-estimate";
import { stroopsToXlmString } from "@/lib/stellar/stroops";

const FAILURE_TEXT: Record<AllowanceEstimateFailureCode, string> = {
  not_a_decimal: "Enter the amount as a plain decimal number.",
  excess_precision: "XLM amounts have at most 7 decimal places.",
  negative: "The amount cannot be negative.",
  not_finite: "The amount is too large to read.",
  not_positive: "Enter an amount above zero.",
  policy_unreadable: "The stored policy limits are not exact stroop amounts.",
  usage_unreadable: "Today's recorded usage is not an exact stroop amount.",
};

/** `12.5000000 XLM (125000000 stroops)`; exact, from the integer. */
function xlm(stroops: string): string {
  return `${stroopsToXlmString(BigInt(stroops))} XLM (${stroops} ${stroops === "1" ? "stroop" : "stroops"})`;
}

function limitLine(label: string, exceeded: boolean, overBy: string, detail: string): string {
  return exceeded
    ? `${label}: ${detail}; exceeded by ${xlm(overBy)}`
    : `${label}: ${detail}; within the limit`;
}

/** The estimate as lines of text, one fact per line. */
export function describeEstimate(estimate: AllowanceEstimate): string[] {
  const { perTx, daily } = estimate;
  return [
    `Amount: ${xlm(estimate.amountStroops)}`,
    limitLine("Per-transaction limit", perTx.exceeded, perTx.overByStroops, `cap ${xlm(perTx.capStroops)}`),
    limitLine(
      "Daily limit",
      daily.exceeded,
      daily.overByStroops,
      `cap ${xlm(daily.capStroops)}, spent ${xlm(daily.spentStroops)}, would be ${xlm(daily.afterStroops)}`,
    ),
    `Remaining today before this payment: ${xlm(daily.remainingStroops)}`,
  ];
}

const NOTE =
  "Estimate only. It uses no allowance and records nothing; the decision engine decides when you evaluate.";

export function AllowanceEstimateView({
  state,
  onRetry,
}: {
  state: EstimateState;
  onRetry?: () => void;
}) {
  return (
    <section
      aria-label="Spending allowance estimate"
      aria-live="polite"
      className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.35)] p-4 text-sm"
    >
      <p className="font-medium">Spending allowance estimate</p>
      {state.status === "idle" ? (
        <p className="text-[hsl(var(--muted-foreground))]">Choose an action to see how it uses the allowance.</p>
      ) : null}
      {state.status === "invalid" ? (
        <p className="text-[hsl(var(--muted-foreground))]">{FAILURE_TEXT[state.code]}</p>
      ) : null}
      {state.status === "loading" ? <p className="text-[hsl(var(--muted-foreground))]">Estimating…</p> : null}
      {state.status === "failed" ? (
        <div className="space-y-1">
          <p className="text-[hsl(var(--muted-foreground))]">
            {state.reason === "unavailable"
              ? FAILURE_TEXT[state.code]
              : "The estimate could not be loaded."}{" "}
            You can still run the evaluation; it does not depend on this estimate.
          </p>
          {onRetry ? (
            <button type="button" className="underline" onClick={onRetry}>
              Retry estimate
            </button>
          ) : null}
        </div>
      ) : null}
      {state.status === "ready" ? (
        <>
          <ul className="space-y-1">
            {describeEstimate(state.estimate).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          {state.estimate.exceeded.length > 0 ? (
            <p role="alert" className="mt-2 font-medium">
              This amount exceeds the{" "}
              {state.estimate.exceeded.map((e) => (e === "per_tx" ? "per-transaction" : "daily")).join(" and ")}{" "}
              limit.
            </p>
          ) : null}
        </>
      ) : null}
      <p className="mt-2 text-xs text-[hsl(var(--muted-foreground))]">{NOTE}</p>
    </section>
  );
}

/**
 * Shows the estimate for `amount` (a decimal XLM string) and refreshes it when
 * the amount changes. It is advisory: nothing in the console waits on it.
 */
export function AllowanceEstimatePanel({ amount }: { amount: string | undefined }) {
  const [state, setState] = useState<EstimateState>({ status: "idle" });
  const controller = useRef<EstimateController | null>(null);

  useEffect(() => {
    const created = createEstimateController({
      fetchEstimate: fetchAllowanceEstimate,
      onChange: setState,
    });
    controller.current = created;
    return () => {
      created.dispose();
      controller.current = null;
    };
  }, []);

  useEffect(() => {
    controller.current?.update(amount);
  }, [amount]);

  return <AllowanceEstimateView state={state} onRetry={() => controller.current?.refresh()} />;
}
