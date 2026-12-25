import path from "node:path";
import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { vi } from "vitest";

vi.mock("@/lib/storage/paths", async () => {
  const actual = await vi.importActual<typeof import("@/lib/storage/paths")>("@/lib/storage/paths");
  const dir = `/tmp/fortexa-preflight-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return {
    ...actual,
    getFortexaStoreDir: () => dir,
    getFortexaStorePath: (fileName: string) => path.join(dir, fileName),
    resolveContainedStorePath: (fileName: string) => actual.resolveContainedStorePath(fileName, dir),
  };
});

import { POST } from "@/app/api/decision/preflight/route";
import { AUTH_COOKIE_KEY, createSessionToken } from "@/lib/auth/session";
import { MAX_BATCH_BYTES, MAX_BATCH_ROWS, type PreflightReport } from "@/lib/decision/batch-preflight";
import { defaultPolicyConfig } from "@/lib/policy/engine";
import { demoScenarios } from "@/lib/scenarios/seed";
import { consumeUsage, getDailyUsage, listAuditEntries } from "@/lib/storage/audit-store";
import { getPolicyConfig, updatePolicyConfig } from "@/lib/storage/policy-store";

const USER_ID = "preflight-route-user";

function cookie(role: "operator" | "viewer" = "operator") {
  process.env.FORTEXA_AUTH_SECRET = "integration-test-secret";
  const token = createSessionToken({
    email: `${role}@fortexa.local`,
    role,
    userId: USER_ID,
    expiresInSeconds: 120,
  });
  return `${AUTH_COOKIE_KEY}=${token}`;
}

function post(body: unknown, role: "operator" | "viewer" = "operator", raw = false) {
  return POST(
    new NextRequest("http://localhost/api/decision/preflight", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookie(role) },
      body: raw ? (body as string) : JSON.stringify(body),
    }),
  );
}

const scenario = (id: string) => ({ ...demoScenarios.find((s) => s.id === id)!.action });

describe("/api/decision/preflight route", () => {
  it("requires an operator", async () => {
    const anonymous = await POST(
      new NextRequest("http://localhost/api/decision/preflight", { method: "POST", body: "{}" }),
    );
    expect(anonymous.status).toBe(401);
    expect((await post({ actions: [] }, "viewer")).status).toBe(403);
  });

  it("rejects bodies that are not a batch, empty, too long or too large", async () => {
    expect((await post({})).status).toBe(400);
    expect((await post({ actions: [] })).status).toBe(400);

    const many = Array.from({ length: MAX_BATCH_ROWS + 1 }, () => scenario("safe-research-payment"));
    const tooMany = await post({ actions: many });
    expect(tooMany.status).toBe(413);
    expect((await tooMany.json()).code).toBe("TOO_MANY_ROWS");

    const huge = await post({ actions: [{ pad: "x".repeat(MAX_BATCH_BYTES * 2) }] });
    expect(huge.status).toBe(413);
    expect((await huge.json()).code).toBe("FILE_TOO_LARGE");
  });

  it("evaluates a mixed batch, isolates bad rows and leaves usage, policy and audit unchanged", async () => {
    await updatePolicyConfig({ ...defaultPolicyConfig, allowedHours: undefined }, USER_ID);
    await consumeUsage(USER_ID, 25);

    const policyBefore = await getPolicyConfig();
    const usageBefore = await getDailyUsage(USER_ID);
    const auditBefore = (await listAuditEntries(USER_ID)).length;

    const response = await post({
      actions: [
        scenario("safe-research-payment"),
        { id: "broken" },
        scenario("blocked-malicious-endpoint"),
        scenario("safe-research-payment"),
      ],
    });
    expect(response.status).toBe(200);
    const { report } = (await response.json()) as { report: PreflightReport };

    expect(report.summary).toMatchObject({ total: 4, evaluated: 3, rejected: 1 });
    expect(report.rejected[0]).toMatchObject({ index: 1, ref: "row-2" });
    expect(report.results.map((r) => [r.ref, r.decision])).toEqual([
      ["row-1", "APPROVE"],
      ["row-3", "BLOCK"],
      ["row-4", "APPROVE"],
    ]);
    expect(report.results[2]?.duplicateOf).toEqual(["row-1"]);
    // Every row saw the same snapshot, including the usage already spent.
    expect(report.usage.spentXLM).toBe(usageBefore.spentXLM);

    const usageAfter = await getDailyUsage(USER_ID);
    expect(usageAfter.spentXLM).toBe(usageBefore.spentXLM);
    expect(usageAfter.toolCalls).toBe(usageBefore.toolCalls);
    expect((await getPolicyConfig()).version).toBe(policyBefore.version);
    expect((await listAuditEntries(USER_ID)).length).toBe(auditBefore);
  });
});
