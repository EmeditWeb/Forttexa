import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AuditEntry } from "@/lib/types/domain";

const cookieValue = vi.hoisted(() => ({ token: undefined as string | undefined }));
const listAuditEntriesInWindow = vi.hoisted(() => vi.fn());
const getSpendingComparison = vi.hoisted(() => vi.fn());
const verifySessionToken = vi.hoisted(() => vi.fn());
const isSessionRevoked = vi.hoisted(() => vi.fn());

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: () => (cookieValue.token ? { value: cookieValue.token } : undefined),
  }),
}));

vi.mock("@/lib/storage/audit-store", () => ({ listAuditEntriesInWindow, getSpendingComparison }));

vi.mock("@/lib/auth/session", () => ({
  AUTH_COOKIE_KEY: "fortexa_session",
  verifySessionToken,
}));

vi.mock("@/lib/auth/session-revocation", () => ({ isSessionRevoked }));

import ActivityPage from "@/app/activity/page";

function makeEntry(n: number): AuditEntry {
  return {
    id: `audit-${n}`,
    timestamp: "2026-01-15T12:30:00.000Z",
    action: {
      id: `action-${n}`,
      name: `Payout ${n}`,
      kind: "api_payment",
      target: "api.example.com",
      domain: "api.example.com",
      amountXLM: n,
    },
    decision: "APPROVE",
    explanation: `Explanation ${n}`,
    triggeredPolicies: [],
    riskFindings: [],
  };
}

async function render(extra: Record<string, string> = {}): Promise<string> {
  // The page is an async server component: resolve it first, then render the tree.
  return renderToStaticMarkup(await ActivityPage({ searchParams: Promise.resolve({
    from: "2026-01-15", to: "2026-01-15", ...extra,
  }) }));
}

describe("/activity page", () => {
  beforeEach(() => {
    cookieValue.token = undefined;
    listAuditEntriesInWindow.mockReset();
    getSpendingComparison.mockReset();
    getSpendingComparison.mockResolvedValue(null);
    verifySessionToken.mockReset();
    isSessionRevoked.mockReset();
    isSessionRevoked.mockResolvedValue(false);
  });

  it("renders the empty state when there is no session", async () => {
    const markup = await render();

    expect(markup).toContain("Activity");
    expect(markup).toContain("No audit entries yet");
    expect(markup).not.toContain("Export activity period");
    expect(listAuditEntriesInWindow).not.toHaveBeenCalled();
    expect(getSpendingComparison).not.toHaveBeenCalled();
  });

  it("renders the empty state for a signed-in user with no entries", async () => {
    cookieValue.token = "token";
    verifySessionToken.mockReturnValue({ userId: "user-1", sid: "sid-1" });
    listAuditEntriesInWindow.mockResolvedValue([]);

    const markup = await render();

    expect(listAuditEntriesInWindow).toHaveBeenCalledWith("user-1", expect.objectContaining({ from: "2026-01-15", to: "2026-01-15" }));
    expect(markup).toContain("No audit entries yet");
  });

  it("renders the full activity list, not the five-entry compact view", async () => {
    cookieValue.token = "token";
    verifySessionToken.mockReturnValue({ userId: "user-1", sid: "sid-1" });
    listAuditEntriesInWindow.mockResolvedValue([1, 2, 3, 4, 5, 6, 7].map(makeEntry));

    const markup = await render();

    for (let n = 1; n <= 7; n += 1) {
      expect(markup).toContain(`Payout ${n}`);
      expect(markup).toContain(`Explanation ${n}`);
    }
    expect(markup).toContain("Export activity period");
    expect(markup).not.toContain("No audit entries yet");
  });

  it("treats an invalid session token as signed out", async () => {
    cookieValue.token = "forged";
    verifySessionToken.mockReturnValue(null);

    const markup = await render();

    expect(listAuditEntriesInWindow).not.toHaveBeenCalled();
    expect(getSpendingComparison).not.toHaveBeenCalled();
    expect(markup).toContain("No audit entries yet");
  });

  it("checks the revocation store for the session id before reading entries", async () => {
    cookieValue.token = "token";
    verifySessionToken.mockReturnValue({ userId: "user-1", sid: "sid-1" });
    listAuditEntriesInWindow.mockResolvedValue([makeEntry(1)]);

    await render();

    expect(isSessionRevoked).toHaveBeenCalledWith("sid-1");
  });

  it("treats a revoked (logged-out) session as signed out and never reads entries", async () => {
    cookieValue.token = "logged-out-but-still-signed";
    verifySessionToken.mockReturnValue({ userId: "user-1", sid: "sid-1" });
    isSessionRevoked.mockResolvedValue(true);
    listAuditEntriesInWindow.mockResolvedValue([makeEntry(1)]);

    const markup = await render();

    expect(isSessionRevoked).toHaveBeenCalledWith("sid-1");
    expect(listAuditEntriesInWindow).not.toHaveBeenCalled();
    expect(getSpendingComparison).not.toHaveBeenCalled();
    expect(markup).not.toContain("Payout 1");
    expect(markup).toContain("No audit entries yet");
  });

  it("opens only the selected day, action kind, and decision records", async () => {
    cookieValue.token = "token";
    verifySessionToken.mockReturnValue({ userId: "user-1", sid: "sid-1" });
    listAuditEntriesInWindow.mockResolvedValue([
      { ...makeEntry(1), decision: "WARN" },
      { ...makeEntry(2), decision: "APPROVE" },
      { ...makeEntry(3), decision: "WARN", action: { ...makeEntry(3).action, kind: "transfer" } },
    ]);

    const markup = await render({ day: "2026-01-15", kind: "api_payment", decision: "WARN" });

    expect(markup).toContain("Warned API payment records on 2026-01-15");
    expect(markup).toContain("Payout 1");
    expect(markup).not.toContain("Explanation 2");
    expect(markup).not.toContain("Explanation 3");
    expect(markup).toContain("Show all records in this window");
  });

  it("renders the accessible spending comparison table with absolute changes and an explicit empty baseline", async () => {
    cookieValue.token = "token";
    verifySessionToken.mockReturnValue({ userId: "user-1", sid: "sid-1" });
    listAuditEntriesInWindow.mockResolvedValue([makeEntry(1)]);
    getSpendingComparison.mockResolvedValue({
      windows: {
        current: { start: "2026-01-08T00:00:00.000Z", end: "2026-01-15T00:00:00.000Z" },
        baseline: { start: "2026-01-01T00:00:00.000Z", end: "2026-01-08T00:00:00.000Z" },
      },
      rows: [
        {
          asset: "native",
          currentStroops: 50000000n,
          baselineStroops: 0n,
          changeStroops: 50000000n,
          hasBaseline: false,
          currentXlm: "5.0000000",
          baselineXlm: "0.0000000",
          changeXlm: "5.0000000",
        },
        {
          asset: "usdc",
          currentStroops: 25000000n,
          baselineStroops: 10000000n,
          changeStroops: 15000000n,
          hasBaseline: true,
          currentXlm: "2.5000000",
          baselineXlm: "1.0000000",
          changeXlm: "1.5000000",
        },
      ],
      hasCurrentActivity: true,
      hasBaselineActivity: true,
      completed: { current: 3, baseline: 1 },
      excludedIncomplete: { current: 1, baseline: 0, total: 1 },
      duplicateReferences: { current: 0, baseline: 0, total: 0 },
    });

    const markup = await render();

    expect(getSpendingComparison).toHaveBeenCalledWith("user-1");
    expect(markup).toContain("<table");
    expect(markup).toContain("<caption");
    expect(markup).toMatch(/<th scope="col"/);
    expect(markup).toMatch(/<th scope="row"/);
    expect(markup).toContain("Absolute change");
    expect(markup).toContain("+1.5000000 XLM");
    expect(markup).toContain("No baseline payments");
    expect(markup).toContain("Excluded incomplete records");
    expect(markup).toContain("1 total");
    expect(markup).toContain("Decision summary");
  });
});
