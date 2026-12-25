import { readCapStroops } from "@/lib/policy/engine";
import {
  amountToStroops,
  remainingCountBudget,
  remainingStroopBudget,
  stroopsToXlmString,
  type RemainingBudgetStatus,
} from "@/lib/stellar/stroops";
import type { DailyUsage, PolicyConfig } from "@/lib/types/domain";

export type AvailableDashboardPolicySummary = {
  status: "available";
  policyVersion: number;
  riskThreshold: number;
  paymentRemainingXLM: string;
  paymentRemainingStroops: string;
  paymentStatus: RemainingBudgetStatus;
  toolCallsRemaining: number;
  toolCallsStatus: RemainingBudgetStatus;
};

export type DashboardPolicySummary =
  | AvailableDashboardPolicySummary
  | {
      status: "unavailable";
      reason: string;
    };

export function buildDashboardPolicySummary(params: {
  policy: PolicyConfig;
  usage: DailyUsage;
  policyVersion: number;
}): DashboardPolicySummary {
  const dailyCapStroops = readCapStroops(
    params.policy.dailyCapXLM,
    params.policy.dailyCapStroops,
  );
  const spentStroops = amountToStroops(params.usage.spentXLM);

  if (dailyCapStroops === null || !spentStroops.ok) {
    return {
      status: "unavailable",
      reason: "The active policy or usage amount is not an exact stroop value.",
    };
  }

  if (
    !Number.isInteger(params.policy.maxToolCallsPerDay) ||
    params.policy.maxToolCallsPerDay < 0 ||
    !Number.isInteger(params.usage.toolCalls) ||
    params.usage.toolCalls < 0
  ) {
    return {
      status: "unavailable",
      reason: "The active policy or usage limits are invalid.",
    };
  }

  const payment = remainingStroopBudget(dailyCapStroops, spentStroops.stroops);
  const tools = remainingCountBudget(
    params.policy.maxToolCallsPerDay,
    params.usage.toolCalls,
  );

  return {
    status: "available",
    policyVersion: params.policyVersion,
    riskThreshold: params.policy.riskThreshold,
    paymentRemainingXLM: stroopsToXlmString(payment.remainingStroops),
    paymentRemainingStroops: payment.remainingStroops.toString(),
    paymentStatus: payment.status,
    toolCallsRemaining: tools.remaining,
    toolCallsStatus: tools.status,
  };
}
