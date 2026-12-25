import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AllowanceEstimate, AllowanceEstimateResult } from "@/lib/decision/allowance-estimate";
import {
  ESTIMATE_DEBOUNCE_MS,
  createEstimateController,
  fetchAllowanceEstimate,
  type EstimateState,
  type FetchEstimate,
} from "@/lib/decision/allowance-estimate-client";

function estimateFor(amountStroops: string): AllowanceEstimate {
  return {
    amountStroops,
    perTx: { capStroops: "1200000000", exceeded: false, overByStroops: "0" },
    daily: {
      capStroops: "3000000000",
      spentStroops: "0",
      remainingStroops: "3000000000",
      afterStroops: amountStroops,
      exceeded: false,
      overByStroops: "0",
    },
    exceeded: [],
  };
}

type Pending = { amount: string; signal: AbortSignal; resolve: (r: AllowanceEstimateResult) => void; reject: (e: unknown) => void };

/** A fetch whose every call stays open until the test settles it. */
function manualFetch() {
  const pending: Pending[] = [];
  const fetchEstimate: FetchEstimate = (amount, signal) =>
    new Promise((resolve, reject) => {
      pending.push({ amount, signal, resolve, reject });
    });
  return { fetchEstimate, pending };
}

function harness(fetchEstimate: FetchEstimate, debounceMs = ESTIMATE_DEBOUNCE_MS) {
  const states: EstimateState[] = [];
  const controller = createEstimateController({ fetchEstimate, onChange: (s) => states.push(s), debounceMs });
  return { controller, states, last: () => states[states.length - 1] };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("estimate controller", () => {
  it("asks once after the debounce and shows the answer", async () => {
    const { fetchEstimate, pending } = manualFetch();
    const { controller, states, last } = harness(fetchEstimate);

    controller.update("5");
    expect(last()).toEqual({ status: "loading", amount: "5" });
    expect(pending).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(ESTIMATE_DEBOUNCE_MS);
    expect(pending.map((p) => p.amount)).toEqual(["5"]);

    pending[0]!.resolve({ ok: true, estimate: estimateFor("50000000") });
    await vi.advanceTimersByTimeAsync(0);
    expect(last()).toEqual({ status: "ready", amount: "5", estimate: estimateFor("50000000") });
    expect(states.map((s) => s.status)).toEqual(["loading", "ready"]);
  });

  it("collapses rapid edits into one request for the last amount", async () => {
    const { fetchEstimate, pending } = manualFetch();
    const { controller, last } = harness(fetchEstimate);

    for (const amount of ["1", "12", "120", "120.", "120.5"]) {
      controller.update(amount);
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(pending).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(ESTIMATE_DEBOUNCE_MS);

    expect(pending.map((p) => p.amount)).toEqual(["120.5"]);
    expect(last()).toEqual({ status: "loading", amount: "120.5" });
  });

  it("aborts a request that a newer edit supersedes", async () => {
    const { fetchEstimate, pending } = manualFetch();
    const { controller } = harness(fetchEstimate);

    controller.update("5");
    await vi.advanceTimersByTimeAsync(ESTIMATE_DEBOUNCE_MS);
    expect(pending[0]!.signal.aborted).toBe(false);

    controller.update("6");
    expect(pending[0]!.signal.aborted).toBe(true);
  });

  it("discards a late answer for an old amount even if it ignores the abort", async () => {
    const { fetchEstimate, pending } = manualFetch();
    const { controller, last } = harness(fetchEstimate);

    controller.update("5");
    await vi.advanceTimersByTimeAsync(ESTIMATE_DEBOUNCE_MS);
    controller.update("6");
    await vi.advanceTimersByTimeAsync(ESTIMATE_DEBOUNCE_MS);
    expect(pending.map((p) => p.amount)).toEqual(["5", "6"]);

    // The newer answer arrives first, then the stale one.
    pending[1]!.resolve({ ok: true, estimate: estimateFor("60000000") });
    await vi.advanceTimersByTimeAsync(0);
    pending[0]!.resolve({ ok: true, estimate: estimateFor("50000000") });
    await vi.advanceTimersByTimeAsync(0);

    expect(last()).toEqual({ status: "ready", amount: "6", estimate: estimateFor("60000000") });
  });

  it("discards a stale answer that arrives while the newer request is still loading", async () => {
    const { fetchEstimate, pending } = manualFetch();
    const { controller, last } = harness(fetchEstimate);

    controller.update("5");
    await vi.advanceTimersByTimeAsync(ESTIMATE_DEBOUNCE_MS);
    controller.update("6");
    await vi.advanceTimersByTimeAsync(ESTIMATE_DEBOUNCE_MS);

    pending[0]!.resolve({ ok: true, estimate: estimateFor("50000000") });
    await vi.advanceTimersByTimeAsync(0);

    expect(last()).toEqual({ status: "loading", amount: "6" });
  });

  it("discards a stale failure as well", async () => {
    const { fetchEstimate, pending } = manualFetch();
    const { controller, last } = harness(fetchEstimate);

    controller.update("5");
    await vi.advanceTimersByTimeAsync(ESTIMATE_DEBOUNCE_MS);
    controller.update("6");
    pending[0]!.reject(new Error("boom"));
    await vi.advanceTimersByTimeAsync(0);

    expect(last()).toEqual({ status: "loading", amount: "6" });
  });

  it("reports a failed request as failed, and recovers on the next edit", async () => {
    const { fetchEstimate, pending } = manualFetch();
    const { controller, last } = harness(fetchEstimate, 0);

    controller.update("5");
    pending[0]!.reject(new Error("network down"));
    await vi.advanceTimersByTimeAsync(0);
    expect(last()).toEqual({ status: "failed", amount: "5", reason: "request_failed" });

    controller.update("6");
    pending[1]!.resolve({ ok: true, estimate: estimateFor("60000000") });
    await vi.advanceTimersByTimeAsync(0);
    expect(last().status).toBe("ready");
  });

  it("reports a refusal from the server with its code", async () => {
    const { fetchEstimate, pending } = manualFetch();
    const { controller, last } = harness(fetchEstimate, 0);

    controller.update("5");
    pending[0]!.resolve({ ok: false, code: "usage_unreadable" });
    await vi.advanceTimersByTimeAsync(0);

    expect(last()).toEqual({ status: "failed", amount: "5", reason: "unavailable", code: "usage_unreadable" });
  });

  it("can retry the same amount after a failure", async () => {
    const { fetchEstimate, pending } = manualFetch();
    const { controller, last } = harness(fetchEstimate, 0);

    controller.update("5");
    pending[0]!.reject(new Error("x"));
    await vi.advanceTimersByTimeAsync(0);
    controller.update("5");
    expect(pending).toHaveLength(1);

    controller.refresh();
    expect(pending).toHaveLength(2);
    pending[1]!.resolve({ ok: true, estimate: estimateFor("50000000") });
    await vi.advanceTimersByTimeAsync(0);
    expect(last().status).toBe("ready");
  });

  it("does not ask again for an amount it already has", async () => {
    const { fetchEstimate, pending } = manualFetch();
    const { controller } = harness(fetchEstimate, 0);

    controller.update("5");
    controller.update("5");
    controller.update(" 5 ");
    expect(pending).toHaveLength(1);
  });

  it.each([
    ["abc", "not_a_decimal"],
    ["1.00000001", "excess_precision"],
    ["-3", "negative"],
    ["0", "not_positive"],
  ])("explains %j locally without a request", async (amount, code) => {
    const { fetchEstimate, pending } = manualFetch();
    const { controller, last } = harness(fetchEstimate);

    controller.update(amount);
    await vi.advanceTimersByTimeAsync(ESTIMATE_DEBOUNCE_MS * 2);

    expect(last()).toEqual({ status: "invalid", amount, code });
    expect(pending).toHaveLength(0);
  });

  it("clears to idle for a blank amount and drops a request in flight", async () => {
    const { fetchEstimate, pending } = manualFetch();
    const { controller, last } = harness(fetchEstimate, 0);

    controller.update("5");
    controller.update("");
    expect(pending[0]!.signal.aborted).toBe(true);
    pending[0]!.resolve({ ok: true, estimate: estimateFor("50000000") });
    await vi.advanceTimersByTimeAsync(0);
    expect(last()).toEqual({ status: "idle" });

    controller.update(undefined);
    expect(last()).toEqual({ status: "idle" });
  });

  it("stops everything on dispose", async () => {
    const { fetchEstimate, pending } = manualFetch();
    const { controller, states } = harness(fetchEstimate);

    controller.update("5");
    await vi.advanceTimersByTimeAsync(ESTIMATE_DEBOUNCE_MS);
    const seen = states.length;
    controller.dispose();
    expect(pending[0]!.signal.aborted).toBe(true);

    pending[0]!.resolve({ ok: true, estimate: estimateFor("50000000") });
    controller.update("6");
    await vi.advanceTimersByTimeAsync(ESTIMATE_DEBOUNCE_MS * 2);

    expect(states).toHaveLength(seen);
    expect(pending).toHaveLength(1);
  });

  it("cancels a request still waiting on the debounce when disposed", async () => {
    const { fetchEstimate, pending } = manualFetch();
    const { controller } = harness(fetchEstimate);

    controller.update("5");
    controller.dispose();
    await vi.advanceTimersByTimeAsync(ESTIMATE_DEBOUNCE_MS * 2);

    expect(pending).toHaveLength(0);
  });
});

describe("fetchAllowanceEstimate", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("posts only the amount to the estimate route, with the abort signal", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: false, code: "negative" }) });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const signal = new AbortController().signal;

    const result = await fetchAllowanceEstimate("5", signal);

    expect(result).toEqual({ ok: false, code: "negative" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/decision/estimate");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ amountXLM: "5" });
    expect(init.signal).toBe(signal);
  });

  it("throws on a non-2xx answer and on a malformed body", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) }) as unknown as typeof fetch;
    await expect(fetchAllowanceEstimate("5", new AbortController().signal)).rejects.toThrow();
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => "nope" }) as unknown as typeof fetch;
    await expect(fetchAllowanceEstimate("5", new AbortController().signal)).rejects.toThrow();
  });
});
