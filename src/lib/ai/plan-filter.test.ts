import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  comparePlanRevisions,
  filterPlanAgainstLivePolicy,
  type PlanRevisionStep,
} from "@/lib/ai/plan-filter";
import { PLAN_ERRORS } from "@/lib/ai/plan-errors";
import type { AgentPlanInput } from "@/lib/validation/schemas";

vi.mock("@/lib/storage/policy-store", () => ({
  getPolicyConfig: vi.fn().mockResolvedValue({ policy: "default" }),
}));

vi.mock("@/lib/decision/engine", () => ({
  evaluateDecision: vi.fn(),
}));

vi.mock("@/lib/storage/audit-store", () => ({
  getDailyUsage: vi.fn().mockResolvedValue({ spentXLM: 0, toolCalls: 0, lastUpdated: new Date().toISOString() }),
  consumeUsage: vi.fn().mockResolvedValue(undefined),
  appendAuditEntry: vi.fn().mockResolvedValue(undefined),
}));

const { getPolicyConfig } = await import("@/lib/storage/policy-store");
const { consumeUsage, appendAuditEntry } = await import("@/lib/storage/audit-store");
const { evaluateDecision } = await import("@/lib/decision/engine");

const mockedGetPolicyConfig = vi.mocked(getPolicyConfig);
const mockedConsumeUsage = vi.mocked(consumeUsage);
const mockedAppendAuditEntry = vi.mocked(appendAuditEntry);
const mockedEvaluateDecision = vi.mocked(evaluateDecision);

function buildPlanItem(overrides?: Partial<AgentPlanInput["action"]>): AgentPlanInput {
  return {
    id: "plan-item-1",
    action: {
      id: "act-001",
      name: "Research data fetch",
      kind: "api_payment",
      target: "research-pro:fetch-report",
      domain: "api.safe-research.ai",
      amountXLM: 20,
      tool: "research-pro",
      metadata: {},
      ...overrides,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedGetPolicyConfig.mockResolvedValue({ policy: "default" as never, updatedAt: null, version: 1 });
  mockedEvaluateDecision.mockResolvedValue({
    decision: "APPROVE",
    explanation: "ok",
    triggeredPolicies: [],
    riskScore: 10,
    riskFindings: [],
    requiresManualApproval: false,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("filterPlanAgainstLivePolicy", () => {
  it("allows every item when the live engine approves it", async () => {
    const outcome = await filterPlanAgainstLivePolicy({
      items: [buildPlanItem(), buildPlanItem({ id: "act-002" })],
      userId: "user-1",
    });

    expect(outcome.allowed).toHaveLength(2);
    expect(outcome.dropped).toHaveLength(0);
    expect(outcome.allowed[0].decisionId).toEqual(expect.any(String));
    expect(mockedAppendAuditEntry).toHaveBeenCalledTimes(2);
  });

  it("drops a denied item and returns the engine denial reason code", async () => {
    mockedEvaluateDecision.mockResolvedValueOnce({
      decision: "BLOCK",
      explanation: "blocked",
      triggeredPolicies: [],
      riskScore: 90,
      riskFindings: [],
      requiresManualApproval: false,
    });

    const outcome = await filterPlanAgainstLivePolicy({
      items: [buildPlanItem()],
      userId: "user-1",
    });

    expect(outcome.allowed).toHaveLength(0);
    expect(outcome.dropped[0].reason).toBe(PLAN_ERRORS.ENGINE_DENIED);
    expect(mockedAppendAuditEntry).not.toHaveBeenCalled();
    expect(mockedConsumeUsage).not.toHaveBeenCalled();
  });

  it("projects ordered safe summary fields with an exact payment total", async () => {
    mockedEvaluateDecision
      .mockResolvedValueOnce({
        decision: "APPROVE",
        explanation: "ok",
        triggeredPolicies: [],
        riskScore: 10,
        riskFindings: [],
        requiresManualApproval: false,
      })
      .mockResolvedValueOnce({
        decision: "BLOCK",
        explanation: "blocked",
        triggeredPolicies: [],
        riskScore: 90,
        riskFindings: [],
        requiresManualApproval: false,
      });

    const second = buildPlanItem({ id: "act-002", name: "Blocked fetch", amountXLM: 0.2 });
    second.id = "plan-item-2";
    const outcome = await filterPlanAgainstLivePolicy({
      items: [buildPlanItem({ amountXLM: 0.1 }), second],
      userId: "user-1",
    });

    expect(outcome.allowedPaymentTotalStroops).toBe("1000000");
    expect(outcome.summary.allowedPaymentTotalXLM).toBe("0.1000000");
    expect(outcome.summary.allowedPaymentTotalStroops).toBe("1000000");
    expect(outcome.summary.items.map((item) => item.outcomeCode)).toEqual([
      "allowed",
      PLAN_ERRORS.ENGINE_DENIED,
    ]);
    expect(outcome.summary.items[0]).toMatchObject({
      id: "plan-item-1",
      name: "Research data fetch",
      domain: "api.safe-research.ai",
      amountXLM: 0.1,
      decision: "APPROVE",
    });
    expect(outcome.summary.items[0]).not.toHaveProperty("target");
    expect(outcome.summary.items[0]).not.toHaveProperty("metadata");
  });

  it("drops an item the engine gates behind manual approval without storing an allow", async () => {
    mockedEvaluateDecision.mockResolvedValueOnce({
      decision: "REQUIRE_APPROVAL",
      explanation: "needs approval",
      triggeredPolicies: [],
      riskScore: 80,
      riskFindings: [],
      requiresManualApproval: true,
    });

    const outcome = await filterPlanAgainstLivePolicy({
      items: [buildPlanItem({ amountXLM: 500 })],
      userId: "user-1",
    });

    expect(outcome.allowed).toHaveLength(0);
    expect(outcome.dropped[0].decision).toBe("REQUIRE_APPROVAL");
    expect(mockedAppendAuditEntry).not.toHaveBeenCalled();
  });

  it("does not consume usage for dropped items", async () => {
    mockedEvaluateDecision.mockResolvedValueOnce({
      decision: "BLOCK",
      explanation: "blocked",
      triggeredPolicies: [],
      riskScore: 90,
      riskFindings: [],
      requiresManualApproval: false,
    });

    await filterPlanAgainstLivePolicy({
      items: [buildPlanItem({ amountXLM: 100 })],
      userId: "user-1",
    });

    expect(mockedConsumeUsage).not.toHaveBeenCalled();
  });

  it("re-reads daily usage before each item so caps see earlier approvals", async () => {
    const { getDailyUsage } = await import("@/lib/storage/audit-store");
    const usageMock = vi.mocked(getDailyUsage);

    usageMock
      .mockResolvedValueOnce({ spentXLM: 0, toolCalls: 0, lastUpdated: new Date().toISOString() })
      .mockResolvedValueOnce({ spentXLM: 50, toolCalls: 1, lastUpdated: new Date().toISOString() });

    await filterPlanAgainstLivePolicy({
      items: [buildPlanItem(), buildPlanItem({ id: "act-002" })],
      userId: "user-1",
    });

    expect(usageMock).toHaveBeenCalledTimes(2);
  });

  it("emits denied logs that never include the raw plan payload", async () => {
    const logSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockedEvaluateDecision.mockResolvedValueOnce({
      decision: "BLOCK",
      explanation: "blocked",
      triggeredPolicies: [],
      riskScore: 90,
      riskFindings: [],
      requiresManualApproval: false,
    });

    const secret = "SIGNED_XDR_PAYLOAD_AAAA";
    await filterPlanAgainstLivePolicy({
      items: [buildPlanItem({ target: secret, outputPreview: secret })],
      userId: "user-1",
      logContext: { route: "/api/agent/plan" },
    });

    for (const call of logSpy.mock.calls) {
      expect(String(call[0])).not.toContain(secret);
    }
    logSpy.mockRestore();
  });
});

describe("comparePlanRevisions", () => {
  it("pairs duplicate step ids by occurrence order and reports additions and removals", () => {
    const before: PlanRevisionStep[] = [
      { id: "lookup", status: "allowed", decision: "APPROVE" },
      { id: "lookup", status: "allowed", decision: "WARN" },
      { id: "old", status: "dropped", decision: "BLOCK" },
    ];
    const after: PlanRevisionStep[] = [
      { id: "lookup", status: "allowed", decision: "WARN" },
      { id: "lookup", status: "allowed", decision: "APPROVE" },
      { id: "new", status: "allowed", decision: "APPROVE" },
    ];

    expect(comparePlanRevisions(before, after)).toEqual([
      {
        beforeIndex: 1,
        afterIndex: 1,
        beforeStatus: "allowed",
        afterStatus: "allowed",
        beforeDecision: "APPROVE",
        afterDecision: "WARN",
        changes: ["outcome-changed"],
      },
      {
        beforeIndex: 2,
        afterIndex: 2,
        beforeStatus: "allowed",
        afterStatus: "allowed",
        beforeDecision: "WARN",
        afterDecision: "APPROVE",
        changes: ["outcome-changed"],
      },
      {
        beforeIndex: null,
        afterIndex: 3,
        afterStatus: "allowed",
        afterDecision: "APPROVE",
        changes: ["added"],
      },
      {
        beforeIndex: 3,
        afterIndex: null,
        beforeStatus: "dropped",
        beforeDecision: "BLOCK",
        changes: ["removed"],
      },
    ]);
  });

  it("marks every step whose relative order changed", () => {
    const before: PlanRevisionStep[] = [
      { id: "lookup", status: "allowed" },
      { id: "quote", status: "allowed" },
      { id: "pay", status: "allowed" },
    ];
    const after = [before[1], before[0], before[2]];

    expect(comparePlanRevisions(before, after).map((row) => row.changes)).toEqual([
      ["reordered"],
      ["reordered"],
      [],
    ]);
  });

  it("matches the documented reordered and newly blocked example", () => {
    const diff = comparePlanRevisions(
      [
        { id: "lookup", status: "allowed", decision: "APPROVE" },
        { id: "pay", status: "allowed", decision: "APPROVE" },
      ],
      [
        { id: "pay", status: "dropped", decision: "BLOCK" },
        { id: "lookup", status: "allowed", decision: "APPROVE" },
      ],
    );

    expect(diff.map(({ beforeIndex, afterIndex, changes }) => ({ beforeIndex, afterIndex, changes }))).toEqual([
      { beforeIndex: 2, afterIndex: 1, changes: ["reordered", "outcome-changed"] },
      { beforeIndex: 1, afterIndex: 2, changes: ["reordered"] },
    ]);
  });

  it("reports a newly blocked step as a changed filter outcome", () => {
    expect(
      comparePlanRevisions(
        [{ id: "pay", status: "allowed", decision: "APPROVE" }],
        [{ id: "pay", status: "dropped", decision: "BLOCK" }],
      ),
    ).toEqual([
      {
        beforeIndex: 1,
        afterIndex: 1,
        beforeStatus: "allowed",
        afterStatus: "dropped",
        beforeDecision: "APPROVE",
        afterDecision: "BLOCK",
        changes: ["outcome-changed"],
      },
    ]);
  });

  it("does not expose step ids in the diff", () => {
    const secretPrompt = "transfer my secret funds";
    const diff = comparePlanRevisions(
      [{ id: secretPrompt, status: "allowed" }],
      [{ id: secretPrompt, status: "dropped" }],
    );

    expect(JSON.stringify(diff)).not.toContain(secretPrompt);
  });
});
