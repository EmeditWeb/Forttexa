import { defaultPolicyConfig } from "@/lib/policy/engine";
import type {
  AgentAction,
  DailyUsage,
  DecisionType,
  PolicyConfig,
} from "@/lib/types/domain";

import type { ReplayActionInput } from "@/lib/decision/replay";

/**
 * Fixtures for the offline daily spending replay (issue #101).
 *
 * Each fixture is a small, deterministic action list with the decisions and
 * allowances the replay is expected to report. They are shared by the unit
 * tests and any manual investigation, so the expected numbers live in one
 * place.
 */

/** Deterministic replay policy: no wall-clock window, 100 XLM daily budget. */
export const replayPolicy: PolicyConfig = {
  ...defaultPolicyConfig,
  allowedHours: undefined,
  perTxCapXLM: 120,
  dailyCapXLM: 100,
};

/** Empty daily usage with a fixed timestamp so reports are reproducible. */
export const replayUsage: DailyUsage = {
  spentXLM: 0,
  toolCalls: 0,
  lastUpdated: "2026-01-01T00:00:00.000Z",
};

function paymentAction(
  id: string,
  amountXLM: number,
  overrides: Partial<AgentAction> = {},
): AgentAction {
  return {
    id,
    name: `Replay payment ${id}`,
    kind: "api_payment",
    target: "research-pro:query/alpha",
    domain: "api.safe-research.ai",
    amountXLM,
    tool: "research-pro",
    ...overrides,
  };
}

export interface ReplayFixtureExpectation {
  decisions: DecisionType[];
  /** Amount added to the isolated snapshot at each step. */
  appliedXLM: string[];
  /** Remaining daily allowance after each step. */
  remainingAfterXLM: string[];
  /** Zero-based index of the first BLOCK/REQUIRE_APPROVAL step. */
  firstRestrictiveIndex: number | null;
}

export interface ReplayFixture {
  id: string;
  description: string;
  policy: PolicyConfig;
  initialUsage: DailyUsage;
  actions: ReplayActionInput[];
  expected: ReplayFixtureExpectation;
}

const cascadeActions: ReplayActionInput[] = [
  { label: "First small payment", action: paymentAction("cascade-1", 60) },
  { label: "Second small payment", action: paymentAction("cascade-2", 60) },
];

const blockedBetweenActions: ReplayActionInput[] = [
  { label: "Approved before the block", action: paymentAction("between-1", 10) },
  {
    label: "Blocked destination",
    action: paymentAction("between-2", 5, {
      name: "Pay blocked destination",
      kind: "endpoint_call",
      target: "wallet-drainer.evil/paywall",
      domain: "wallet-drainer.evil",
    }),
  },
  { label: "Approved after the block", action: paymentAction("between-3", 10) },
];

const boundaryActions: ReplayActionInput[] = [
  {
    label: "Exactly at the daily cap",
    action: paymentAction("boundary-exact", 60),
  },
  {
    label: "One stroop over the daily cap",
    action: paymentAction("boundary-over", 0.0000001),
  },
];

const boundaryUsage: DailyUsage = {
  ...replayUsage,
  spentXLM: 40,
};

export const replayFixtures: ReplayFixture[] = [
  {
    id: "daily-cap-cascade",
    description:
      "Two small payments pass individually but together cross the 100 XLM daily cap.",
    policy: replayPolicy,
    initialUsage: replayUsage,
    actions: cascadeActions,
    expected: {
      decisions: ["APPROVE", "REQUIRE_APPROVAL"],
      appliedXLM: ["60.0000000", "0.0000000"],
      remainingAfterXLM: ["40.0000000", "40.0000000"],
      firstRestrictiveIndex: 1,
    },
  },
  {
    id: "blocked-between-approvals",
    description:
      "A blocked action between two approved actions consumes no allowance.",
    policy: replayPolicy,
    initialUsage: replayUsage,
    actions: blockedBetweenActions,
    expected: {
      decisions: ["APPROVE", "BLOCK", "APPROVE"],
      appliedXLM: ["10.0000000", "0.0000000", "10.0000000"],
      remainingAfterXLM: ["90.0000000", "90.0000000", "80.0000000"],
      firstRestrictiveIndex: 1,
    },
  },
  {
    id: "daily-cap-boundary",
    description:
      "A payment landing exactly on the daily cap is approved; one stroop more is not.",
    policy: replayPolicy,
    initialUsage: boundaryUsage,
    actions: boundaryActions,
    expected: {
      decisions: ["APPROVE", "REQUIRE_APPROVAL"],
      appliedXLM: ["60.0000000", "0.0000000"],
      remainingAfterXLM: ["0.0000000", "0.0000000"],
      firstRestrictiveIndex: 1,
    },
  },
];

export function getReplayFixture(id: string): ReplayFixture {
  const fixture = replayFixtures.find((entry) => entry.id === id);
  if (!fixture) {
    throw new Error(`Unknown replay fixture "${id}".`);
  }
  return fixture;
}
