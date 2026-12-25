import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { summaryMock } = vi.hoisted(() => {
  process.env.FORTEXA_AUTH_SECRET = "submit-leases-route-test-secret";
  process.env.FORTEXA_STORE_DIR = `/tmp/fortexa-submit-leases-route-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  delete process.env.DATABASE_URL;
  return { summaryMock: vi.fn() };
});

vi.mock("@/lib/storage/submit-idempotency-store", () => ({
  getInFlightLeaseSummary: summaryMock,
}));

import { GET } from "@/app/api/ops/submit-leases/route";
import { AUTH_COOKIE_KEY, createSessionToken } from "@/lib/auth/session";

function cookieFor(role: "operator" | "viewer") {
  const token = createSessionToken({
    email: `${role}@fortexa.local`,
    role,
    userId: `submit-leases-${role}-id`,
    expiresInSeconds: 120,
  });

  return `${AUTH_COOKIE_KEY}=${token}`;
}

function request(cookie?: string) {
  return new NextRequest("http://localhost/api/ops/submit-leases", {
    method: "GET",
    headers: cookie ? { cookie } : undefined,
  });
}

describe("GET /api/ops/submit-leases", () => {
  beforeEach(() => {
    summaryMock.mockReset();
    summaryMock.mockResolvedValue({ active: 2, expired: 1, unknownExpiry: 3 });
  });

  it("returns 401 when unauthenticated", async () => {
    const response = await GET(request());

    expect(response.status).toBe(401);
    expect(summaryMock).not.toHaveBeenCalled();
  });

  it("denies viewers so lease counts stay operator-only", async () => {
    const response = await GET(request(cookieFor("viewer")));

    expect(response.status).toBe(403);
    expect(summaryMock).not.toHaveBeenCalled();
  });

  it("returns the three counts and the collection time to operators", async () => {
    const response = await GET(request(cookieFor("operator")));
    const payload = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(payload).toEqual({
      active: 2,
      expired: 1,
      unknownExpiry: 3,
      collectedAt: expect.any(String),
    });

    const referenceTimeMs = summaryMock.mock.calls[0]?.[0] as number;
    expect(payload.collectedAt).toBe(new Date(referenceTimeMs).toISOString());
  });

  it("passes one reference timestamp into the aggregation", async () => {
    await GET(request(cookieFor("operator")));

    expect(summaryMock).toHaveBeenCalledTimes(1);
    expect(typeof summaryMock.mock.calls[0]?.[0]).toBe("number");
  });

  it("returns no keys, payloads, or per-lease records", async () => {
    const response = await GET(request(cookieFor("operator")));
    const body = await response.text();
    const payload = JSON.parse(body) as Record<string, unknown>;

    expect(Object.keys(payload).sort()).toEqual([
      "active",
      "collectedAt",
      "expired",
      "unknownExpiry",
    ]);

    for (const forbidden of [
      "idempotencyKey",
      "idempotency_key",
      "requestHash",
      "transactionId",
      "result",
      "signedXdr",
      "userId",
      "leaseExpiresAt",
    ]) {
      expect(body).not.toContain(forbidden);
    }
  });

  it("is not cacheable and carries the shared security headers", async () => {
    const response = await GET(request(cookieFor("operator")));

    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-request-id")).toBeTruthy();
  });

  it("fails closed with a generic error when aggregation throws", async () => {
    summaryMock.mockRejectedValue(new Error("store offline"));

    const response = await GET(request(cookieFor("operator")));
    const payload = (await response.json()) as { error: string };

    expect(response.status).toBe(500);
    expect(payload.error).toBe("Failed to summarize submit leases.");
    expect(JSON.stringify(payload)).not.toContain("store offline");
  });
});
