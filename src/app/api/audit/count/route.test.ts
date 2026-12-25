import { promises as fs } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.hoisted(() => {
  const tmpDir = `/tmp/fortexa-audit-count-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  process.env.FORTEXA_STORE_DIR = tmpDir;
  process.env.FORTEXA_AUTH_SECRET = "audit-count-test-secret";
  delete process.env.DATABASE_URL;
});

import { GET } from "@/app/api/audit/count/route";
import { AUTH_COOKIE_KEY, createSessionToken } from "@/lib/auth/session";
import type { AuditEntry } from "@/lib/types/domain";

const storeDir = process.env.FORTEXA_STORE_DIR!;
const storePath = join(storeDir, "audit.json");

function makeEntry(id: string, stellarTxHash?: string): Partial<AuditEntry> {
  return {
    id,
    timestamp: "2026-01-01T00:00:00.000Z",
    ...(stellarTxHash === undefined ? {} : { stellarTxHash }),
  };
}

function cookie(role: "operator" | "viewer") {
  const token = createSessionToken({
    email: `${role}@fortexa.local`,
    role,
    userId: `${role}-user`,
    expiresInSeconds: 120,
  });
  return `${AUTH_COOKIE_KEY}=${token}`;
}

function request(authCookie?: string) {
  return new NextRequest("http://localhost/api/audit/count", {
    method: "GET",
    headers: authCookie ? { cookie: authCookie } : undefined,
  });
}

async function writeStore(auditByUser: Record<string, Array<Partial<AuditEntry>>>) {
  await fs.mkdir(storeDir, { recursive: true });
  await fs.writeFile(storePath, JSON.stringify({ auditByUser, usageByUser: {} }), "utf8");
}

afterAll(async () => {
  if (storeDir.startsWith("/tmp/fortexa-audit-count-")) {
    await fs.rm(storeDir, { recursive: true, force: true });
  }
});

beforeEach(async () => {
  await fs.rm(storeDir, { recursive: true, force: true });
});

describe("GET /api/audit/count", () => {
  it("requires authentication and operator role", async () => {
    const anonymous = await GET(request());
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("Cache-Control")).toBe("no-store");

    const viewer = await GET(request(cookie("viewer")));
    expect(viewer.status).toBe(403);
    expect(viewer.headers.get("Cache-Control")).toBe("no-store");
  });

  it("returns only the count and collection time, counting repeated submitted records", async () => {
    await writeStore({
      "operator-user": [
        makeEntry("submitted-one", "same-tx-hash"),
        makeEntry("pending"),
        makeEntry("empty-hash", ""),
      ],
      "another-user": [makeEntry("submitted-repeat", "same-tx-hash")],
    });

    const response = await GET(request(cookie("operator")));
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(payload).toEqual({ count: 2, timestamp: expect.any(String) });
    expect(Number.isNaN(Date.parse(payload.timestamp))).toBe(false);
  });

  it("counts datasets larger than the export row limit", async () => {
    await writeStore({
      "large-user": Array.from({ length: 10_001 }, (_, index) =>
        makeEntry(`submitted-${index}`, `tx-${index}`),
      ),
    });

    const response = await GET(request(cookie("operator")));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ count: 10_001 });
  });

  it("returns a no-store error when the audit store cannot be read", async () => {
    await fs.mkdir(storeDir, { recursive: true });
    await fs.writeFile(storePath, "{invalid json", "utf8");

    const response = await GET(request(cookie("operator")));

    expect(response.status).toBe(500);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      error: "Failed to count submitted audit transactions.",
    });
  });
});
