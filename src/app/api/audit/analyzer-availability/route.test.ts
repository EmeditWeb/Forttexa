import { describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const authState = vi.hoisted(() => ({
  authenticated: true,
  role: "operator" as "operator" | "viewer",
}));

const summaryMock = vi.hoisted(() =>
  vi.fn(async () => ({
    windowMinutes: 60,
    bucketMinutes: 10,
    bucketCount: 6,
    start: "2026-01-01T00:00:00.000Z",
    end: "2026-01-01T01:00:00.000Z",
    generatedAt: "2026-01-01T01:00:00.000Z",
    totals: { healthy: 2, degraded: 0, unknown: 1, total: 3 },
    buckets: Array.from({ length: 6 }, (_, index) => ({
      start: `2026-01-01T0${index}:00:00.000Z`,
      end: `2026-01-01T0${index}:10:00.000Z`,
      healthy: index === 0 ? 2 : 0,
      degraded: 0,
      unknown: index === 1 ? 1 : 0,
      total: index === 0 ? 2 : index === 1 ? 1 : 0,
    })),
  })),
);

vi.mock("@/lib/auth/require-auth", () => ({
  requireAuth: (
    _request: NextRequest,
    options?: { allowedRoles?: Array<"operator" | "viewer"> },
  ) => {
    if (!authState.authenticated) {
      return {
        ok: false as const,
        response: NextResponse.json({ error: "Unauthorized. Login required." }, { status: 401 }),
      };
    }
    const allowed = options?.allowedRoles ?? ["operator", "viewer"];
    if (!allowed.includes(authState.role)) {
      return {
        ok: false as const,
        response: NextResponse.json(
          { error: "Forbidden. Insufficient role permissions." },
          { status: 403 },
        ),
      };
    }
    return {
      ok: true as const,
      session: {
        userId: "ops-user",
        email: "ops@fortexa.local",
        role: authState.role,
        sid: "ops-sid",
        exp: Math.floor(Date.now() / 1000) + 120,
      },
    };
  },
}));

vi.mock("@/lib/storage/audit-store", () => ({
  getAnalyzerAvailabilitySummary: summaryMock,
}));

import { GET } from "@/app/api/audit/analyzer-availability/route";

function request(query = "") {
  return new NextRequest(`http://localhost/api/audit/analyzer-availability${query}`, {
    method: "GET",
  });
}

describe("/api/audit/analyzer-availability route (#95)", () => {
  it("returns 401 for unauthenticated users", async () => {
    authState.authenticated = false;
    authState.role = "operator";
    const response = await GET(request());
    expect(response.status).toBe(401);
  });

  it("returns 403 for viewers", async () => {
    authState.authenticated = true;
    authState.role = "viewer";
    const response = await GET(request());
    expect(response.status).toBe(403);
    expect(summaryMock).not.toHaveBeenCalled();
  });

  it("rejects unsupported windows", async () => {
    authState.authenticated = true;
    authState.role = "operator";
    const response = await GET(request("?window=30"));
    expect(response.status).toBe(400);
  });

  it("returns aggregate bucket counts for operators", async () => {
    authState.authenticated = true;
    authState.role = "operator";
    summaryMock.mockClear();

    const response = await GET(request("?window=60"));
    expect(response.status).toBe(200);
    expect(summaryMock).toHaveBeenCalledWith({ windowMinutes: 60 });

    const payload = await response.json();
    expect(payload.summary.totals).toEqual({ healthy: 2, degraded: 0, unknown: 1, total: 3 });
    expect(payload.summary.buckets).toHaveLength(6);
    expect(payload.summary.buckets[4]).toMatchObject({ total: 0 });
  });
});
