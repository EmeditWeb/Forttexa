import { promises as fs } from "node:fs";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { storeDir } = vi.hoisted(() => {
  const dir = `/tmp/fortexa-audit-entry-route-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  process.env.FORTEXA_STORE_DIR = dir;
  process.env.FORTEXA_AUTH_SECRET = "audit-entry-route-test-secret";
  delete process.env.DATABASE_URL;
  return { storeDir: dir };
});

import { GET } from "@/app/api/audit/[id]/route";
import { AUTH_COOKIE_KEY, createSessionToken } from "@/lib/auth/session";
import { appendAuditEntry } from "@/lib/storage/audit-store";
import type { AuditEntry } from "@/lib/types/domain";

const OWNER = "audit-entry-owner";
const OTHER_USER = "audit-entry-other";
const OWN_ENTRY_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ENTRY_ID = "22222222-2222-4222-8222-222222222222";
const MISSING_ENTRY_ID = "33333333-3333-4333-8333-333333333333";

function cookieFor(userId: string, role: "operator" | "viewer") {
  const token = createSessionToken({
    email: `${userId}@fortexa.local`,
    role,
    userId,
    expiresInSeconds: 120,
  });

  return `${AUTH_COOKIE_KEY}=${token}`;
}

function request(entryId: string, cookie?: string) {
  return new NextRequest(`http://localhost/api/audit/${entryId}`, {
    method: "GET",
    headers: cookie ? { cookie } : undefined,
  });
}

function getEntry(entryId: string, cookie?: string) {
  return GET(request(entryId, cookie), { params: Promise.resolve({ id: entryId }) });
}

function buildEntry(id: string): AuditEntry & { apiKey?: string } {
  return {
    id,
    timestamp: "2026-01-15T12:30:00.000Z",
    action: {
      id: `action-${id}`,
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
    apiKey: "super-secret-value",
  };
}

beforeAll(async () => {
  await appendAuditEntry(OWNER, buildEntry(OWN_ENTRY_ID));
  await appendAuditEntry(OTHER_USER, buildEntry(OTHER_ENTRY_ID));
});

afterAll(async () => {
  await fs.rm(storeDir, { recursive: true, force: true }).catch(() => undefined);
});

describe("GET /api/audit/[id]", () => {
  it("returns 401 when unauthenticated", async () => {
    const response = await getEntry(OWN_ENTRY_ID);

    expect(response.status).toBe(401);
  });

  it("returns the caller's own record to a viewer", async () => {
    const response = await getEntry(OWN_ENTRY_ID, cookieFor(OWNER, "viewer"));
    const payload = (await response.json()) as { entry: AuditEntry };

    expect(response.status).toBe(200);
    expect(payload.entry.id).toBe(OWN_ENTRY_ID);
    expect(payload.entry.entryHash).toBeTruthy();
  });

  it("never returns another account's record", async () => {
    const response = await getEntry(OTHER_ENTRY_ID, cookieFor(OWNER, "operator"));
    const payload = await response.json();

    expect(response.status).toBe(404);
    expect(payload).toEqual({
      error: "Audit entry not found.",
      code: "audit_entry_not_found",
    });
  });

  it("answers missing and cross-account lookups identically", async () => {
    const missing = await getEntry(MISSING_ENTRY_ID, cookieFor(OWNER, "operator"));
    const foreign = await getEntry(OTHER_ENTRY_ID, cookieFor(OWNER, "operator"));

    expect(missing.status).toBe(foreign.status);
    expect(await missing.text()).toBe(await foreign.text());
  });

  it("answers a structurally invalid id like a missing record", async () => {
    const invalid = await getEntry("not an id", cookieFor(OWNER, "operator"));
    const missing = await getEntry(MISSING_ENTRY_ID, cookieFor(OWNER, "operator"));

    expect(invalid.status).toBe(404);
    expect(await invalid.text()).toBe(await missing.text());
  });

  it("redacts credential-shaped fields from the returned record", async () => {
    const response = await getEntry(OWN_ENTRY_ID, cookieFor(OWNER, "operator"));
    const body = await response.text();

    expect(body).not.toContain("super-secret-value");
    expect(body).toContain("[REDACTED]");
  });

  it("is not cacheable", async () => {
    const response = await getEntry(OWN_ENTRY_ID, cookieFor(OWNER, "operator"));

    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
