import { promises as fs } from "node:fs";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

vi.hoisted(() => {
  const tempRoot = process.env.TMPDIR ?? process.env.TEMP ?? "/tmp";
  process.env.FORTEXA_STORE_DIR = `${tempRoot}/fortexa-audit-compare-${Date.now()}`;
  delete process.env.DATABASE_URL;
});

const authState = vi.hoisted(() => ({
  authenticated: true,
  userId: "compare-user-a",
  role: "viewer" as "operator" | "viewer",
}));

vi.mock("@/lib/storage/db", () => ({
  runWithDatabase: vi.fn(async () => ({ available: false as const })),
  runWithDatabaseStrict: vi.fn(async () => ({ available: false as const })),
}));

vi.mock("@/lib/auth/require-auth", () => ({
  requireAuth: () => {
    if (!authState.authenticated) {
      return {
        ok: false as const,
        response: NextResponse.json({ error: "Unauthorized. Login required." }, { status: 401 }),
      };
    }
    return {
      ok: true as const,
      session: {
        userId: authState.userId,
        email: `${authState.userId}@fortexa.local`,
        role: authState.role,
        sid: "compare-sid",
        exp: Math.floor(Date.now() / 1000) + 120,
      },
    };
  },
}));

import { GET } from "@/app/api/audit/compare/route";
import { appendAuditEntry, resetAuditState } from "@/lib/storage/audit-store";
import type { AuditEntry } from "@/lib/types/domain";

const USER_A = "compare-user-a";
const USER_B = "compare-user-b";

function makeEntry(id: string, overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    id,
    timestamp: "2026-01-01T00:00:00.000Z",
    action: {
      id: `action-${id}`,
      name: "Compare fixture",
      kind: "api_payment",
      target: "research-pro:query",
      domain: "api.safe-research.ai",
      amountXLM: 5,
      tool: "research-pro",
    },
    decision: "APPROVE",
    explanation: "fixture",
    triggeredPolicies: ["RULE_A"],
    riskFindings: [],
    analyzerStatus: { isDegraded: false, blocklistStatus: "success" },
    ...overrides,
  };
}

function compareRequest(query: string): NextRequest {
  return new NextRequest(`http://localhost/api/audit/compare${query}`, { method: "GET" });
}

describe("/api/audit/compare user-scoped read path (#93)", () => {
  beforeEach(async () => {
    authState.authenticated = true;
    authState.userId = USER_A;
    authState.role = "viewer";
    await fs.rm(process.env.FORTEXA_STORE_DIR!, { recursive: true, force: true });
    await resetAuditState(USER_A);
    await resetAuditState(USER_B);
  });

  afterAll(async () => {
    await fs.rm(process.env.FORTEXA_STORE_DIR!, { recursive: true, force: true });
  });

  it("returns 401 when unauthenticated", async () => {
    authState.authenticated = false;
    const response = await GET(compareRequest("?first=a&second=b"));
    expect(response.status).toBe(401);
  });

  it("rejects missing entry ids", async () => {
    const response = await GET(compareRequest("?first=a"));
    expect(response.status).toBe(400);
  });

  it("compares two entries belonging to the authenticated user", async () => {
    await appendAuditEntry(
      USER_A,
      makeEntry("a-1", {
        triggeredPolicies: ["RULE_A", "RULE_B"],
        paymentQuote: {
          destination: "GSECRETDESTINATIONAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          amountXLM: "5.0000000",
          asset: "native",
          memo: "private-memo",
          network: "testnet",
        },
      }),
    );
    await appendAuditEntry(USER_A, makeEntry("a-2", { decision: "BLOCK", triggeredPolicies: ["RULE_B"] }));

    const response = await GET(compareRequest("?first=a-1&second=a-2"));
    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.first.available).toBe(true);
    expect(payload.second.available).toBe(true);
    expect(payload.sameDecision).toBe(false);
    expect(payload.triggers.firstOnly).toEqual(["RULE_A"]);
    expect(JSON.stringify(payload)).not.toContain("paymentQuote");
    expect(JSON.stringify(payload)).not.toContain("GSECRETDESTINATION");
    expect(JSON.stringify(payload)).not.toContain("private-memo");

    // Order is driven by the caller: reversing first/second swaps the sides.
    const reversed = await GET(compareRequest("?first=a-2&second=a-1"));
    const reversedPayload = await reversed.json();
    expect(reversedPayload.first.id).toBe("a-2");
    expect(reversedPayload.second.id).toBe("a-1");
    expect(reversedPayload.triggers.firstOnly).toEqual([]);
    expect(reversedPayload.triggers.secondOnly).toEqual(["RULE_A"]);
  });

  it("does not expose another account's record through the comparison", async () => {
    await appendAuditEntry(USER_A, makeEntry("a-1"));
    await appendAuditEntry(
      USER_B,
      makeEntry("b-secret", {
        decision: "BLOCK",
        explanation: "user b private decision",
        paymentQuote: {
          destination: "GOTHERACCOUNTDESTINATIONAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          amountXLM: "99.0000000",
          asset: "native",
          memo: "user-b-memo",
          network: "testnet",
        },
      }),
    );

    const response = await GET(compareRequest("?first=a-1&second=b-secret"));
    expect(response.status).toBe(200);

    const payload = await response.json();
    expect(payload.first.available).toBe(true);
    expect(payload.second.available).toBe(false);
    expect(payload.second.id).toBe("b-secret");
    expect(payload.second.decision).toBeNull();

    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain("user b private decision");
    expect(serialized).not.toContain("GOTHERACCOUNTDESTINATION");
    expect(serialized).not.toContain("user-b-memo");
  });

  it("does not expose a missing entry's data", async () => {
    await appendAuditEntry(USER_A, makeEntry("a-1"));

    const response = await GET(compareRequest("?first=a-1&second=deleted-entry"));
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.second.available).toBe(false);
    expect(payload.second.action).toBeNull();
  });
});
