import { describe, expect, it, vi } from "vitest";

import {
  fetchSubmitLeaseSummary,
  parseSubmitLeaseSummary,
} from "@/lib/ops/lease-summary";

const VALID = {
  active: 2,
  expired: 1,
  unknownExpiry: 3,
  collectedAt: "2026-06-01T12:00:00.000Z",
};

describe("parseSubmitLeaseSummary", () => {
  it("accepts the aggregate response shape", () => {
    expect(parseSubmitLeaseSummary(VALID)).toEqual(VALID);
  });

  it("rejects responses carrying extra per-lease fields", () => {
    expect(
      parseSubmitLeaseSummary({
        ...VALID,
        leases: [{ idempotencyKey: "k", result: { transactionId: "t" } }],
      })
    ).toBeNull();
  });

  it("rejects non-object payloads", () => {
    expect(parseSubmitLeaseSummary(null)).toBeNull();
    expect(parseSubmitLeaseSummary([])).toBeNull();
    expect(parseSubmitLeaseSummary("ok")).toBeNull();
  });

  it("rejects negative, fractional, or missing counts", () => {
    expect(parseSubmitLeaseSummary({ ...VALID, active: -1 })).toBeNull();
    expect(parseSubmitLeaseSummary({ ...VALID, expired: 1.5 })).toBeNull();
    expect(parseSubmitLeaseSummary({ ...VALID, unknownExpiry: undefined })).toBeNull();
  });

  it("rejects an unparseable collection time", () => {
    expect(parseSubmitLeaseSummary({ ...VALID, collectedAt: "not-a-date" })).toBeNull();
  });
});

describe("fetchSubmitLeaseSummary", () => {
  it("requests the operator endpoint without caching", async () => {
    const fetcher = vi.fn(async () => ({
      ok: true,
      json: async () => VALID,
    })) as unknown as Parameters<typeof fetchSubmitLeaseSummary>[0];

    await expect(fetchSubmitLeaseSummary(fetcher)).resolves.toEqual(VALID);
    expect(fetcher).toHaveBeenCalledWith("/api/ops/submit-leases", { cache: "no-store" });
  });

  it("returns null for a non-2xx response without parsing the body", async () => {
    const json = vi.fn();
    const fetcher = vi.fn(async () => ({ ok: false, status: 403, json })) as unknown as Parameters<
      typeof fetchSubmitLeaseSummary
    >[0];

    await expect(fetchSubmitLeaseSummary(fetcher)).resolves.toBeNull();
    expect(json).not.toHaveBeenCalled();
  });

  it("returns null for an unparseable success body", async () => {
    const fetcher = vi.fn(async () => ({
      ok: true,
      json: async () => ({ error: "nope" }),
    })) as unknown as Parameters<typeof fetchSubmitLeaseSummary>[0];

    await expect(fetchSubmitLeaseSummary(fetcher)).resolves.toBeNull();
  });
});
