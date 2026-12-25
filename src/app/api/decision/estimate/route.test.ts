import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AUTH_COOKIE_KEY, createSessionToken } from "@/lib/auth/session";

const store = vi.hoisted(() => ({
  policy: { perTxCapXLM: 120, dailyCapXLM: 300 } as Record<string, unknown>,
  usage: { spentXLM: 12, toolCalls: 0, lastUpdated: "2026-01-01T00:00:00.000Z" } as Record<string, unknown>,
  throws: false,
  getPolicyConfig: vi.fn(),
  getDailyUsage: vi.fn(),
  consumeUsage: vi.fn(),
  appendAuditEntry: vi.fn(),
  updatePolicyConfig: vi.fn(),
}));

vi.mock("@/lib/storage/policy-store", () => ({
  getPolicyConfig: store.getPolicyConfig,
  updatePolicyConfig: store.updatePolicyConfig,
}));
vi.mock("@/lib/storage/audit-store", () => ({
  getDailyUsage: store.getDailyUsage,
  consumeUsage: store.consumeUsage,
  appendAuditEntry: store.appendAuditEntry,
}));

import { POST } from "@/app/api/decision/estimate/route";

let counter = 0;
function cookie(role: "operator" | "viewer" | "signer", userId = `estimate-${role}-${(counter += 1)}`) {
  process.env.FORTEXA_AUTH_SECRET = "integration-test-secret";
  const token = createSessionToken({ email: `${role}@fortexa.local`, role, userId, expiresInSeconds: 120 });
  return `${AUTH_COOKIE_KEY}=${token}`;
}

/** Each call comes from its own address unless the test names one: the limiter is per client IP. */
function post(body: unknown, headers: Record<string, string> = {}) {
  return POST(
    new NextRequest("http://localhost/api/decision/estimate", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": `10.1.0.${(counter += 1)}`, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

beforeEach(() => {
  store.policy = { perTxCapXLM: 120, dailyCapXLM: 300 };
  store.usage = { spentXLM: 12, toolCalls: 0, lastUpdated: "2026-01-01T00:00:00.000Z" };
  store.throws = false;
  for (const fn of [store.getPolicyConfig, store.getDailyUsage, store.consumeUsage, store.appendAuditEntry, store.updatePolicyConfig]) {
    fn.mockReset();
  }
  store.getPolicyConfig.mockImplementation(async () => {
    if (store.throws) throw new Error("store offline");
    return { policy: store.policy, version: 3 };
  });
  store.getDailyUsage.mockImplementation(async () => store.usage);
});

describe("POST /api/decision/estimate", () => {
  it("is 401 without a session", async () => {
    const response = await post({ amountXLM: "5" });
    expect(response.status).toBe(401);
    expect(store.getPolicyConfig).not.toHaveBeenCalled();
  });

  it.each(["operator", "viewer", "signer"] as const)("answers for a %s", async (role) => {
    const response = await post({ amountXLM: "5" }, { cookie: cookie(role) });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, estimate: { amountStroops: "50000000", exceeded: [] } });
  });

  it("reads the caller's own usage", async () => {
    await post({ amountXLM: "5" }, { cookie: cookie("operator", "user-42") });
    expect(store.getDailyUsage).toHaveBeenCalledWith("user-42");
  });

  it("returns exact stroop arithmetic at the cap and one stroop over", async () => {
    const at = await (await post({ amountXLM: "120" }, { cookie: cookie("operator") })).json();
    expect(at.estimate.perTx).toEqual({ capStroops: "1200000000", exceeded: false, overByStroops: "0" });

    const over = await (await post({ amountXLM: "120.0000001" }, { cookie: cookie("operator") })).json();
    expect(over.estimate.perTx).toEqual({ capStroops: "1200000000", exceeded: true, overByStroops: "1" });
    expect(over.estimate.exceeded).toEqual(["per_tx"]);
  });

  it("never consumes usage, records an audit entry or changes the policy", async () => {
    for (const amount of ["5", "120", "120.0000001", "999999", "abc", "-1"]) {
      await post({ amountXLM: amount }, { cookie: cookie("operator") });
    }
    await post("not json", { cookie: cookie("operator") });
    store.throws = true;
    await post({ amountXLM: "5" }, { cookie: cookie("operator") });

    expect(store.consumeUsage).not.toHaveBeenCalled();
    expect(store.appendAuditEntry).not.toHaveBeenCalled();
    expect(store.updatePolicyConfig).not.toHaveBeenCalled();
  });

  it("reports an unreadable amount as a result, not a server error", async () => {
    const response = await post({ amountXLM: "1.00000001" }, { cookie: cookie("operator") });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: false, code: "excess_precision" });
  });

  it("reports unreadable stored usage as a result", async () => {
    store.usage = { spentXLM: 0.1 + 0.2, toolCalls: 0, lastUpdated: "x" };
    expect(await (await post({ amountXLM: "5" }, { cookie: cookie("operator") })).json()).toEqual({
      ok: false,
      code: "usage_unreadable",
    });
  });

  it.each([["not json"], [{}], [{ amountXLM: 5 }], [{ amountXLM: "" }], [{ amountXLM: "1".repeat(41) }], [null]])(
    "is 400 for the body %j",
    async (body) => {
      const response = await post(body as never, { cookie: cookie("operator") });
      expect(response.status).toBe(400);
      expect(store.getPolicyConfig).not.toHaveBeenCalled();
    },
  );

  it("is 500 with a generic message when storage fails", async () => {
    store.throws = true;
    const response = await post({ amountXLM: "5" }, { cookie: cookie("operator") });
    expect(response.status).toBe(500);
    const text = JSON.stringify(await response.json());
    expect(text).not.toContain("store offline");
  });

  it("is rate limited per caller", async () => {
    const headers = { cookie: cookie("operator", "burst-user"), "x-forwarded-for": "10.9.9.9" };
    let last = 0;
    for (let i = 0; i < 61; i += 1) last = (await post({ amountXLM: "5" }, headers)).status;
    expect(last).toBe(429);
  });

  it("is never cached", async () => {
    const response = await post({ amountXLM: "5" }, { cookie: cookie("operator") });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
