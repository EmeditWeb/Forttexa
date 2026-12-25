import { beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.hoisted(() => {
  delete process.env.DATABASE_URL;
});

import { AUTH_COOKIE_KEY, createSessionToken } from "@/lib/auth/session";
import { appendAuditEntry } from "@/lib/storage/audit-store";
import type { AuditEntry } from "@/lib/types/domain";
import { GET } from "@/app/api/audit/related/route";

function entry(
  id: string,
  timestamp: string,
  triggeredPolicies: string[],
  riskFindings: string[] = [],
): AuditEntry {
  return {
    id,
    timestamp,
    action: {
      id,
      name: `Action ${id}`,
      kind: "api_payment",
      target: "api.example.com",
      domain: "api.example.com",
      amountXLM: 1,
    },
    decision: "BLOCK",
    explanation: `Explanation ${id}`,
    triggeredPolicies,
    riskFindings,
  };
}

function cookieFor(userId: string) {
  process.env.FORTEXA_AUTH_SECRET = "related-route-test-secret-value";
  const token = createSessionToken({
    email: `${userId}@fortexa.local`,
    role: "operator",
    userId,
    expiresInSeconds: 120,
  });
  return `${AUTH_COOKIE_KEY}=${token}`;
}

async function related(userId: string, query: string) {
  const request = new NextRequest(`http://localhost/api/audit/related?${query}`, {
    headers: { cookie: cookieFor(userId) },
  });
  const response = await GET(request);
  return { response, payload: await response.json() };
}

describe("/api/audit/related", () => {
  beforeAll(async () => {
    // User A: exact LIMIT, overlapping LIMIT_EXCEEDED, a multi-trigger
    // record, and a record where LIMIT appears only as a risk finding.
    await appendAuditEntry(
      "related-user-a",
      entry("a-limit-old", "2026-01-01T00:00:00.000Z", ["LIMIT"]),
    );
    await appendAuditEntry(
      "related-user-a",
      entry("a-limit-exceeded", "2026-01-02T00:00:00.000Z", ["LIMIT_EXCEEDED"]),
    );
    await appendAuditEntry(
      "related-user-a",
      entry("a-multi", "2026-01-03T00:00:00.000Z", ["LIMIT", "DAILY_CAP_EXCEEDED"]),
    );
    await appendAuditEntry(
      "related-user-a",
      entry("a-finding-only", "2026-01-04T00:00:00.000Z", [], ["LIMIT"]),
    );
    await appendAuditEntry(
      "related-user-a",
      entry("a-limit-new", "2026-01-05T00:00:00.000Z", ["LIMIT"]),
    );
    // User B has the same trigger; it must never leak into user A's results.
    await appendAuditEntry(
      "related-user-b",
      entry("b-limit", "2026-01-06T00:00:00.000Z", ["LIMIT"]),
    );
  });

  it("returns 401 when unauthenticated", async () => {
    const response = await GET(
      new NextRequest("http://localhost/api/audit/related?trigger=LIMIT"),
    );
    expect(response.status).toBe(401);
  });

  it("matches the exact trigger only, scoped to the current user, newest first", async () => {
    const { response, payload } = await related("related-user-a", "trigger=LIMIT");
    expect(response.status).toBe(200);
    expect(payload.trigger).toBe("LIMIT");
    expect(payload.entries.map((item: AuditEntry) => item.id)).toEqual([
      "a-limit-new",
      "a-multi",
      "a-limit-old",
    ]);
  });

  it("excludes the entry being investigated", async () => {
    const { payload } = await related(
      "related-user-a",
      "trigger=LIMIT&excludeId=a-limit-new",
    );
    expect(payload.entries.map((item: AuditEntry) => item.id)).toEqual([
      "a-multi",
      "a-limit-old",
    ]);
  });

  it("bounds pagination and reports the next cursor", async () => {
    const first = await related("related-user-a", "trigger=LIMIT&limit=2");
    expect(first.payload.entries).toHaveLength(2);
    expect(first.payload.pagination.nextCursor).toBe("2");

    const second = await related("related-user-a", "trigger=LIMIT&limit=2&cursor=2");
    expect(second.payload.entries.map((item: AuditEntry) => item.id)).toEqual([
      "a-limit-old",
    ]);
    expect(second.payload.pagination.nextCursor).toBeNull();
  });

  it("returns an empty page for a trigger with no related decisions", async () => {
    const { response, payload } = await related(
      "related-user-a",
      "trigger=NO_SUCH_TRIGGER",
    );
    expect(response.status).toBe(200);
    expect(payload.entries).toEqual([]);
    expect(payload.pagination.nextCursor).toBeNull();
  });

  it("rejects a missing or malformed trigger code", async () => {
    for (const query of ["", "trigger=", "trigger=LIMIT%20EXCEEDED", "trigger=a&trigger=b"]) {
      const { response, payload } = await related("related-user-a", query);
      expect(response.status).toBe(400);
      expect(payload.code).toBe("invalid_trigger_code");
    }
  });
});
