import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { AllowanceEstimateView, describeEstimate } from "@/components/allowance-estimate-panel";
import { estimateAllowance } from "@/lib/decision/allowance-estimate";
import type { EstimateState } from "@/lib/decision/allowance-estimate-client";

const policy = { perTxCapXLM: 120, dailyCapXLM: 300 };

function ready(amount: string, spentXLM: number): EstimateState {
  const result = estimateAllowance(amount, policy, { spentXLM });
  if (!result.ok) throw new Error(result.code);
  return { status: "ready", amount, estimate: result.estimate };
}

const html = (state: EstimateState, onRetry?: () => void) =>
  renderToStaticMarkup(createElement(AllowanceEstimateView, { state, onRetry })).replace(/<[^>]+>/g, "|");

describe("AllowanceEstimateView", () => {
  it("shows the amount, both limits and the remaining allowance, within limits", () => {
    const state = ready("5", 12);
    if (state.status !== "ready") throw new Error("expected a ready state");
    const text = describeEstimate(state.estimate);
    expect(text).toEqual([
      "Amount: 5.0000000 XLM (50000000 stroops)",
      "Per-transaction limit: cap 120.0000000 XLM (1200000000 stroops); within the limit",
      "Daily limit: cap 300.0000000 XLM (3000000000 stroops), spent 12.0000000 XLM (120000000 stroops), would be 17.0000000 XLM (170000000 stroops); within the limit",
      "Remaining today before this payment: 288.0000000 XLM (2880000000 stroops)",
    ]);
  });

  it("is within the limit exactly at the cap, with no warning", () => {
    const out = html(ready("120", 0));
    expect(out).toContain("Per-transaction limit: cap 120.0000000 XLM (1200000000 stroops); within the limit");
    expect(out).not.toContain("exceeds the");
  });

  it("names the exceeded limit and the exact stroops it is over by", () => {
    const out = html(ready("120.0000001", 0));
    expect(out).toContain("exceeded by 0.0000001 XLM (1 stroop)");
    expect(out).toContain("This amount exceeds the per-transaction limit.");
    expect(out).not.toContain("exceeds the daily");
  });

  it("names both limits when both are exceeded", () => {
    const out = html(ready("150", 200));
    expect(out).toContain("This amount exceeds the per-transaction and daily limit.");
    expect(out).toContain("exceeded by 30.0000000 XLM (300000000 stroops)");
    expect(out).toContain("exceeded by 50.0000000 XLM (500000000 stroops)");
  });

  it("tells the operator the estimate is advisory and uses no allowance", () => {
    expect(html(ready("5", 0))).toContain("It uses no allowance and records nothing; the decision engine decides when you evaluate.");
  });

  it("explains a failed estimate and says evaluation does not depend on it", () => {
    const out = html({ status: "failed", amount: "5", reason: "request_failed" }, () => {});
    expect(out).toContain("The estimate could not be loaded.");
    expect(out).toContain("You can still run the evaluation; it does not depend on this estimate.");
    expect(out).toContain("Retry estimate");
  });

  it("explains a refusal from the server and an invalid amount", () => {
    expect(html({ status: "failed", amount: "5", reason: "unavailable", code: "usage_unreadable" })).toContain(
      "Today&#x27;s recorded usage is not an exact stroop amount.",
    );
    expect(html({ status: "invalid", amount: "1.00000001", code: "excess_precision" })).toContain(
      "XLM amounts have at most 7 decimal places.",
    );
  });

  it("shows loading and idle states", () => {
    expect(html({ status: "loading", amount: "5" })).toContain("Estimating…");
    expect(html({ status: "idle" })).toContain("Choose an action");
  });

  it("is a polite live region so an updated estimate is announced", () => {
    const raw = renderToStaticMarkup(createElement(AllowanceEstimateView, { state: { status: "idle" } }));
    expect(raw).toContain('aria-live="polite"');
    expect(raw).toContain('aria-label="Spending allowance estimate"');
  });
});
