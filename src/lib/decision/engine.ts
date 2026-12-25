import { evaluatePolicy, readAmountStroops } from "@/lib/policy/engine";
import { evaluateSecurity } from "@/lib/security/analyzer";
import { checkBlocklist } from "@/lib/security/blocklist";
import type {
  AgentAction,
  DailyUsage,
  DecisionResult,
  PolicyConfig,
} from "@/lib/types/domain";

/**
 * Optional payment comparison carried by simulation and live decision calls.
 * Kept exported here so existing simulation cases and callers share one type.
 */
export interface PaymentComparison {
  asset: string;
  amount: number | string;
  destination: string;
  memo?: string;
  network?: string;
}

/** First policy trigger code, else first risk finding code, else reason code. */
export function getPrimaryRuleId(result: DecisionResult): string | null {
  return (
    result.triggeredPolicies[0]?.code ??
    result.riskFindings[0]?.code ??
    result.reasonCode ??
    null
  );
}

function decideExplanation(result: DecisionResult): string {
  if (result.decision === "BLOCK") {
    return "Fortexa blocked this action because policy and security controls indicate a materially unsafe payment/tool operation.";
  }

  if (result.decision === "REQUIRE_APPROVAL") {
    return "Fortexa flagged this as high impact. Manual approval is required before economic execution.";
  }

  if (result.decision === "WARN") {
    return "Fortexa allows this action with caution. Risk signals were detected and logged for operator review.";
  }

  return "Fortexa approved this action. Policy checks and risk analysis are within trusted operating bounds.";
}

/** Payment amount stored on an allowing decision, as a stroop integer string. */
export function decisionAmountStroops(amountXLM: number): string | null {
  const stroops = readAmountStroops(amountXLM);
  return stroops === null ? null : stroops.toString();
}

function paymentComparisonFailure(
  action: AgentAction,
  policy: PolicyConfig,
  payment?: PaymentComparison,
): string | undefined {
  if (!payment) return undefined;
  if (payment.asset !== "native") return "UNSUPPORTED_ASSET";
  if (payment.network && payment.network !== "testnet") return "UNSUPPORTED_NETWORK";
  if (!payment.destination.startsWith("G") || payment.destination.length !== 56) {
    return "INVALID_DESTINATION";
  }

  const paymentAmount = readAmountStroops(payment.amount);
  const actionAmount = readAmountStroops(action.amountXLM);
  if (paymentAmount === null || actionAmount === null || paymentAmount !== actionAmount) {
    return "PAYMENT_AMOUNT_MISMATCH";
  }

  if (
    policy.memoRequiredDestinations?.includes(payment.destination) &&
    !payment.memo?.trim()
  ) {
    return "MEMO_REQUIRED_MISSING";
  }

  return undefined;
}

export async function evaluateDecision(
  action: AgentAction,
  policy: PolicyConfig,
  usage: DailyUsage,
  payment?: PaymentComparison,
): Promise<DecisionResult> {
  const policyResult = evaluatePolicy(action, policy, usage);
  const paymentFailure = paymentComparisonFailure(action, policy, payment);
  // The analyzer and the blocklist are independent checks: an allow is only
  // possible when both allow the destination. A deny from either blocks.
  const [security, blocklist] = await Promise.all([
    evaluateSecurity(action),
    checkBlocklist(action.domain),
  ]);

  const analyzerDeny = security.findings.find(
    (finding) => finding.severity === "high",
  );
  const denyReasonCode =
    paymentFailure ?? analyzerDeny?.code ?? blocklist.reasonCode ?? undefined;
  const securityDeny =
    Boolean(paymentFailure) || Boolean(analyzerDeny) || !blocklist.allow;
  const mediumSecurityFinding = security.findings.some(
    (finding) => finding.severity === "medium",
  );

  let decision: DecisionResult["decision"] = "APPROVE";

  if (policyResult.hardBlock || securityDeny) {
    decision = "BLOCK";
  } else if (
    policyResult.requireApproval ||
    security.riskScore >= policy.riskThreshold
  ) {
    decision = "REQUIRE_APPROVAL";
  } else if (policyResult.warning || mediumSecurityFinding) {
    decision = "WARN";
  }

  // If analyzer is degraded (timeout or error), escalate decision conservatively:
  // - APPROVE -> WARN (alert operator to degraded state)
  // - WARN -> REQUIRE_APPROVAL (be more protective)
  // - REQUIRE_APPROVAL/BLOCK -> stay same (already conservative)
  if (security.analyzerStatus.isDegraded) {
    if (decision === "APPROVE") {
      decision = "WARN";
    } else if (decision === "WARN") {
      decision = "REQUIRE_APPROVAL";
    }
  }

  const result: DecisionResult = {
    decision,
    explanation: "",
    triggeredPolicies: policyResult.triggers,
    riskScore: security.riskScore,
    riskFindings: security.findings,
    requiresManualApproval: decision === "REQUIRE_APPROVAL",
    analyzerStatus: security.analyzerStatus,
    ...(denyReasonCode ? { reasonCode: denyReasonCode } : {}),
  };

  result.primaryRuleId = getPrimaryRuleId(result);
  result.explanation = decideExplanation(result);

  return result;
}
