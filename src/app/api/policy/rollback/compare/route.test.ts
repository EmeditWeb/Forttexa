import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { defaultPolicyConfig } from "@/lib/policy/engine";
import type { AuditEntry, PolicyConfig } from "@/lib/types/domain";

const DESTINATION = "GDESTINATIONSHOULDNEVERAPPEARINTHECOMPARISON00000000000";

const basePolicy: PolicyConfig = {
  ...defaultPolicyConfig,
  allowedHours: undefined,
  perTxCapXLM: 30,
  dailyCapXLM: 10_000,
  allowedTools: ["research-pro", "shadow-shell", "market-feed"],
  blockedTools: [],
  allowedDomains: ["api.safe-research.ai", "tools.verified-data.dev"],
  blockedDomains: ["wallet-drainer.evil"],
  memoRequiredDestinations: [],
};

const candidatePolicy: PolicyConfig = {
  ...basePolicy,
  perTxCapXLM: 1000,
  blockedTools: ["shadow-shell"],
  allowedDomains: ["api.safe-research.ai"],
  blockedDomains: ["wallet-drainer.evil", "tools.verified-data.dev"],
};

function inFlightAllow(
  id: string,
  overrides: Partial<AuditEntry> = {},
  action: Partial<AuditEntry["action"]> = {},
): AuditEntry {
  return {
    id,
    timestamp: "2026-09-01T00:00:00.000Z",
    action: {
      id: `act-${id}`,
      name: "Research payment",
      kind: "api_payment",
      target: "research-pro:query",
      domain: "api.safe-research.ai",
      amountXLM: 50,
      tool: "research-pro",
      ...action,
    },
    decision: "APPROVE",
    explanation: "approved",
    triggeredPolicies: [],
    riskFindings: [],
    paymentQuote: {
      destination: DESTINATION,
      amountXLM: "50",
      asset: "native",
      memo: `fortexa:${id}`,
      network: "testnet",
    } as AuditEntry["paymentQuote"],
    ...overrides,
  };
}

const OPERATOR_USER_ID = "compare-operator";

const versions: Record<number, PolicyConfig> = {
  1: basePolicy,
  2: candidatePolicy,
  3: { ...basePolicy, perTxCapXLM: 1000 },
};

const entriesByUser: Record<string, AuditEntry[]> = {
  [OPERATOR_USER_ID]: [
    inFlightAllow("pay-resolved", {}, { amountXLM: 50 }),
    inFlightAllow("pay-changed", {}, { tool: "shadow-shell", amountXLM: 50 }),
    inFlightAllow(
      "pay-new",
      {},
      { domain: "tools.verified-data.dev", tool: "market-feed", amountXLM: 10 },
    ),
    inFlightAllow(
      "pay-submitted",
      { stellarTxHash: "abc" },
      { domain: "tools.verified-data.dev", tool: "market-feed", amountXLM: 10 },
    ),
  ],
  "other-account": [
    inFlightAllow("pay-other-account", {}, { domain: "tools.verified-data.dev", tool: "market-feed" }),
  ],
};

const listAuditEntries = vi.fn(async (userId: string) => entriesByUser[userId] ?? []);
const listAllAuditEntriesByUser = vi.fn(async () => entriesByUser);
const updatePolicyConfig = vi.fn();
const rollbackPolicyVersion = vi.fn();

vi.mock("@/lib/storage/policy-store", () => ({
  getPolicyVersionByNumber: vi.fn(async (version: number) => {
    const policy = versions[version];
    if (!policy) {
      throw new Error(`Policy version v${version} not found in history.`);
    }
    return { version, updatedAt: "then", policy };
  }),
  getPolicyConfig: vi.fn(async () => ({ policy: basePolicy, version: 3 })),
  updatePolicyConfig: (...args: unknown[]) => updatePolicyConfig(...args),
  rollbackPolicyVersion: (...args: unknown[]) => rollbackPolicyVersion(...args),
}));

vi.mock("@/lib/storage/audit-store", () => ({
  listAuditEntries: (userId: string) => listAuditEntries(userId),
  listAllAuditEntriesByUser: () => listAllAuditEntriesByUser(),
  getDailyUsage: vi.fn(async () => ({
    spentXLM: 0,
    toolCalls: 0,
    lastUpdated: "2026-09-01T00:00:00.000Z",
  })),
}));

import { POST } from "@/app/api/policy/rollback/compare/route";
import { AUTH_COOKIE_KEY, createSessionToken } from "@/lib/auth/session";

function operatorCookie() {
  process.env.FORTEXA_AUTH_SECRET = "rollback-compare-test-secret";
  const token = createSessionToken({
    email: "operator@fortexa.local",
    role: "operator",
    userId: OPERATOR_USER_ID,
    expiresInSeconds: 120,
  });
  return `${AUTH_COOKIE_KEY}=${token}`;
}

function compareRequest(body: unknown) {
  return new NextRequest("http://localhost/api/policy/rollback/compare", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: operatorCookie() },
    body: JSON.stringify(body),
  });
}

type CompareBody = {
  status: "ok" | "missing-revisions";
  missingVersions?: number[];
  baseVersion?: number;
  candidateVersion?: number;
  conflicts?: Array<{
    paymentId: string;
    classification: string;
    base: { paymentId: string; reasonCode: string; ruleIds: string[] } | null;
    candidate: { paymentId: string; reasonCode: string; ruleIds: string[] } | null;
  }>;
  counts?: { new: number; resolved: number; changed: number };
  reasonCounts?: Record<string, { ROLLBACK_WOULD_BLOCK: number; ROLLBACK_WOULD_REQUIRE_APPROVAL: number }>;
};

describe("POST /api/policy/rollback/compare", () => {
  beforeEach(() => {
    listAuditEntries.mockClear();
    listAllAuditEntriesByUser.mockClear();
    updatePolicyConfig.mockClear();
    rollbackPolicyVersion.mockClear();
  });

  it("returns 401 when unauthenticated", async () => {
    const request = new NextRequest("http://localhost/api/policy/rollback/compare", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseVersion: 1, candidateVersion: 2 }),
    });
    const response = await POST(request);
    expect(response.status).toBe(401);
  });

  it("returns 400 for an invalid payload", async () => {
    const response = await POST(compareRequest({ baseVersion: "one", candidateVersion: 2 }));
    expect(response.status).toBe(400);
  });

  it("evaluates both revisions against one account-scoped snapshot without activating either", async () => {
    const response = await POST(compareRequest({ baseVersion: 1, candidateVersion: 2 }));
    expect(response.status).toBe(200);
    const body = (await response.json()) as CompareBody;

    expect(body.status).toBe("ok");
    expect(body.baseVersion).toBe(1);
    expect(body.candidateVersion).toBe(2);
    expect(body.counts).toEqual({ new: 1, resolved: 1, changed: 1 });
    expect(body.conflicts?.map((c) => [c.paymentId, c.classification])).toEqual([
      ["pay-changed", "changed"],
      ["pay-new", "new"],
      ["pay-resolved", "resolved"],
    ]);
    expect(body.reasonCounts?.changed).toEqual({
      ROLLBACK_WOULD_BLOCK: 1,
      ROLLBACK_WOULD_REQUIRE_APPROVAL: 0,
    });

    // Account-scoped: only this account's snapshot is read, exactly once.
    expect(listAuditEntries).toHaveBeenCalledTimes(1);
    expect(listAuditEntries).toHaveBeenCalledWith(OPERATOR_USER_ID);
    expect(listAllAuditEntriesByUser).not.toHaveBeenCalled();
    expect(JSON.stringify(body)).not.toContain("pay-other-account");
    expect(JSON.stringify(body)).not.toContain("pay-submitted");

    // Read-only: neither revision is activated.
    expect(updatePolicyConfig).not.toHaveBeenCalled();
    expect(rollbackPolicyVersion).not.toHaveBeenCalled();
  });

  it("redacts conflicts down to ids", async () => {
    const response = await POST(compareRequest({ baseVersion: 1, candidateVersion: 2 }));
    const body = (await response.json()) as CompareBody;
    const serialized = JSON.stringify(body);

    expect(serialized).not.toContain(DESTINATION);
    expect(serialized).not.toContain("tools.verified-data.dev");
    expect(serialized).not.toContain("api.safe-research.ai");
    expect(serialized).not.toContain("fortexa:pay-new");
  });

  it("distinguishes missing revisions from an empty comparison", async () => {
    const missing = await POST(compareRequest({ baseVersion: 1, candidateVersion: 99 }));
    expect(missing.status).toBe(404);
    const missingBody = (await missing.json()) as CompareBody;
    expect(missingBody).toEqual({ status: "missing-revisions", missingVersions: [99] });
    expect(listAuditEntries).not.toHaveBeenCalled();

    // v1 -> v3: same per-tx cap removal, but the blocked domain/tool edits from
    // v2 are absent, so the only in-flight payments all resolve cleanly.
    const empty = await POST(compareRequest({ baseVersion: 3, candidateVersion: 3 }));
    expect(empty.status).toBe(200);
    const emptyBody = (await empty.json()) as CompareBody;
    expect(emptyBody.status).toBe("ok");
    expect(emptyBody.conflicts).toEqual([]);
    expect(emptyBody.counts).toEqual({ new: 0, resolved: 0, changed: 0 });
  });
});
