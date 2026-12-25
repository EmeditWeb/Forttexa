import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { GET } from "@/app/api/stellar/transaction-status/route";
import { AUTH_COOKIE_KEY, createSessionToken } from "@/lib/auth/session";
import { appendAuditEntry } from "@/lib/storage/audit-store";
import type { AuditEntry } from "@/lib/types/domain";

const TRANSACTION_HASH = "b".repeat(64);
const HORIZON_URL = "https://horizon-testnet.stellar.org";

function sessionCookie(userId: string, role: "operator" | "viewer" = "operator") {
  process.env.FORTEXA_AUTH_SECRET = "transaction-status-test-secret";
  const token = createSessionToken({
    email: `${userId}@fortexa.local`,
    role,
    userId,
    expiresInSeconds: 120,
  });

  return `${AUTH_COOKIE_KEY}=${token}`;
}

function makeEntry(overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    id: "audit-entry",
    timestamp: "2026-01-15T12:30:00.000Z",
    action: {
      id: "action-1",
      name: "Research payout",
      kind: "api_payment",
      target: "api.example.com",
      domain: "api.example.com",
      amountXLM: 12,
    },
    decision: "APPROVE",
    explanation: "Within the daily cap.",
    triggeredPolicies: [],
    riskFindings: [],
    ...overrides,
  };
}

function statusRequest(auditEntryId: string | null, cookie?: string) {
  const query = auditEntryId === null ? "" : `?auditEntryId=${encodeURIComponent(auditEntryId)}`;
  return new NextRequest(`http://localhost/api/stellar/transaction-status${query}`, {
    method: "GET",
    headers: cookie ? { cookie } : {},
  });
}

function horizonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const fetchMock = vi.fn();

beforeEach(() => {
  delete process.env.STELLAR_HORIZON_URL;
  delete process.env.STELLAR_NETWORK_PASSPHRASE;
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("/api/stellar/transaction-status", () => {
  it("returns 401 when unauthenticated", async () => {
    const response = await GET(statusRequest("audit-entry"));

    expect(response.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns 400 when the audit entry id is missing", async () => {
    const response = await GET(statusRequest(null, sessionCookie("missing-id-user")));
    const payload = (await response.json()) as { code: string };

    expect(response.status).toBe(400);
    expect(payload.code).toBe("MISSING_AUDIT_ENTRY_ID");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns 404 and no transaction data for another user's audit entry", async () => {
    const owner = "reconcile-owner";
    const intruder = "reconcile-intruder";
    await appendAuditEntry(owner, makeEntry({ id: "owner-entry", stellarTxHash: TRANSACTION_HASH }));

    const response = await GET(statusRequest("owner-entry", sessionCookie(intruder)));
    const payload = (await response.json()) as { code: string };

    expect(response.status).toBe(404);
    expect(payload.code).toBe("AUDIT_ENTRY_NOT_FOUND");
    expect(JSON.stringify(payload)).not.toContain(TRANSACTION_HASH);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns 409 for an entry without a submitted transaction", async () => {
    const userId = "reconcile-no-hash";
    await appendAuditEntry(userId, makeEntry({ id: "no-hash-entry" }));

    const response = await GET(statusRequest("no-hash-entry", sessionCookie(userId)));
    const payload = (await response.json()) as { code: string };

    expect(response.status).toBe(409);
    expect(payload.code).toBe("NO_TRANSACTION_REFERENCE");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports a confirmed transaction resolved from the user's own audit entry", async () => {
    const userId = "reconcile-confirmed";
    await appendAuditEntry(userId, makeEntry({ id: "confirmed-entry", stellarTxHash: TRANSACTION_HASH }));
    fetchMock.mockResolvedValue(horizonResponse({ successful: true, ledger: 777 }));

    const response = await GET(statusRequest("confirmed-entry", sessionCookie(userId)));
    const payload = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(payload).toMatchObject({
      auditEntryId: "confirmed-entry",
      status: "confirmed",
      ledger: 777,
      transactionHash: TRANSACTION_HASH,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(`${HORIZON_URL}/transactions/${TRANSACTION_HASH}`);
    expect((init as RequestInit).method).toBe("GET");
  });

  it("reports an unsuccessful transaction", async () => {
    const userId = "reconcile-unsuccessful";
    await appendAuditEntry(userId, makeEntry({ id: "failed-entry", stellarTxHash: TRANSACTION_HASH }));
    fetchMock.mockResolvedValue(horizonResponse({ successful: false }));

    const response = await GET(statusRequest("failed-entry", sessionCookie(userId)));
    const payload = (await response.json()) as { status: string };

    expect(response.status).toBe(200);
    expect(payload.status).toBe("unsuccessful");
  });

  it("reports not_found when Horizon has no such transaction", async () => {
    const userId = "reconcile-not-found";
    await appendAuditEntry(userId, makeEntry({ id: "missing-tx-entry", stellarTxHash: TRANSACTION_HASH }));
    fetchMock.mockResolvedValue(new Response(null, { status: 404 }));

    const response = await GET(statusRequest("missing-tx-entry", sessionCookie(userId)));
    const payload = (await response.json()) as { status: string };

    expect(response.status).toBe(200);
    expect(payload.status).toBe("not_found");
  });

  it("reports unavailable when Horizon fails", async () => {
    const userId = "reconcile-horizon-error";
    await appendAuditEntry(userId, makeEntry({ id: "horizon-error-entry", stellarTxHash: TRANSACTION_HASH }));
    fetchMock.mockResolvedValue(new Response("unavailable", { status: 503 }));

    const response = await GET(statusRequest("horizon-error-entry", sessionCookie(userId)));
    const payload = (await response.json()) as { status: string; reason: string };

    expect(response.status).toBe(200);
    expect(payload).toMatchObject({ status: "unavailable", reason: "horizon_error" });
  });

  it("reports unavailable when the network request fails", async () => {
    const userId = "reconcile-network-error";
    await appendAuditEntry(userId, makeEntry({ id: "network-error-entry", stellarTxHash: TRANSACTION_HASH }));
    fetchMock.mockRejectedValue(new TypeError("network down"));

    const response = await GET(statusRequest("network-error-entry", sessionCookie(userId)));
    const payload = (await response.json()) as { status: string; reason: string };

    expect(response.status).toBe(200);
    expect(payload).toMatchObject({ status: "unavailable", reason: "network_error" });
  });

  it("allows a read-only viewer to reconcile", async () => {
    const userId = "reconcile-viewer";
    await appendAuditEntry(userId, makeEntry({ id: "viewer-entry", stellarTxHash: TRANSACTION_HASH }));
    fetchMock.mockResolvedValue(horizonResponse({ successful: true }));

    const response = await GET(statusRequest("viewer-entry", sessionCookie(userId, "viewer")));

    expect(response.status).toBe(200);
  });

  it("only reads from Horizon and never submits a transaction", async () => {
    const userId = "reconcile-read-only";
    await appendAuditEntry(userId, makeEntry({ id: "read-only-entry", stellarTxHash: TRANSACTION_HASH }));
    fetchMock.mockResolvedValue(horizonResponse({ successful: true }));

    await GET(statusRequest("read-only-entry", sessionCookie(userId)));

    expect(fetchMock).toHaveBeenCalled();
    for (const [url, init] of fetchMock.mock.calls) {
      expect(String(url)).toBe(`${HORIZON_URL}/transactions/${TRANSACTION_HASH}`);
      expect((init as RequestInit).method).toBe("GET");
    }
  });
});
