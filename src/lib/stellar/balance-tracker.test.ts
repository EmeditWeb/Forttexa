import { describe, expect, it } from "vitest";

import {
  BalanceRefreshController,
  describeBalanceChange,
  formatObservationInterval,
  formatSignedXlmDelta,
  type BalanceRefreshPayload,
} from "@/lib/stellar/balance-tracker";

const NETWORK = "testnet";
const ACCOUNT_A = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const ACCOUNT_B = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

function payload(overrides: Partial<BalanceRefreshPayload> = {}): BalanceRefreshPayload {
  return {
    configured: true,
    network: NETWORK,
    publicKey: ACCOUNT_A,
    balance: "10.0000000",
    balanceStroops: "100000000",
    observedAt: "2026-12-21T10:00:00.000Z",
    ...overrides,
  };
}

describe("BalanceRefreshController", () => {
  it("sets a baseline on the first successful read without a change", () => {
    const controller = new BalanceRefreshController();
    const token = controller.beginRefresh();
    const result = controller.acceptResponse(token, payload());

    expect(result.status).toBe("applied");
    if (result.status !== "applied") return;
    expect(result.change).toBeNull();
    expect(controller.getBaseline()?.balanceStroops).toBe("100000000");
    expect(controller.getLastChange()).toBeNull();
  });

  it("reports an exact one-stroop debit between consecutive reads", () => {
    const controller = new BalanceRefreshController();
    controller.acceptResponse(controller.beginRefresh(), payload());

    const token = controller.beginRefresh();
    const result = controller.acceptResponse(
      token,
      payload({
        balance: "9.9999999",
        balanceStroops: "99999999",
        observedAt: "2026-12-21T10:00:05.000Z",
      }),
    );

    expect(result.status).toBe("applied");
    if (result.status !== "applied") return;
    expect(result.change).toMatchObject({
      fromStroops: "100000000",
      toStroops: "99999999",
      deltaStroops: "-1",
      intervalMs: 5000,
      network: NETWORK,
      account: ACCOUNT_A,
    });
    expect(controller.getLastChange()?.deltaStroops).toBe("-1");
    expect(formatSignedXlmDelta("-1")).toBe("-0.0000001");
  });

  it("ignores a failed refresh and keeps the baseline and last change", () => {
    const controller = new BalanceRefreshController();
    controller.acceptResponse(controller.beginRefresh(), payload());
    controller.acceptResponse(
      controller.beginRefresh(),
      payload({ balance: "9.0000000", balanceStroops: "90000000", observedAt: "2026-12-21T10:00:05.000Z" }),
    );
    const before = controller.getLastChange();

    const failed = controller.acceptResponse(
      controller.beginRefresh(),
      payload({ error: "Horizon timeout", balanceStroops: undefined, balance: undefined }),
    );
    expect(failed).toEqual({ status: "ignored", reason: "failed" });
    expect(controller.getBaseline()?.balanceStroops).toBe("90000000");
    expect(controller.getLastChange()).toEqual(before);
  });

  it("ignores a read with an older observation time", () => {
    const controller = new BalanceRefreshController();
    controller.acceptResponse(controller.beginRefresh(), payload({ observedAt: "2026-12-21T10:00:10.000Z" }));

    const result = controller.acceptResponse(
      controller.beginRefresh(),
      payload({ observedAt: "2026-12-21T10:00:05.000Z", balanceStroops: "1" }),
    );
    expect(result).toEqual({ status: "ignored", reason: "stale" });
    expect(controller.getBaseline()?.balanceStroops).toBe("100000000");
  });

  it("resets the baseline and clears the last change when the account changes", () => {
    const controller = new BalanceRefreshController();
    controller.acceptResponse(controller.beginRefresh(), payload());
    controller.acceptResponse(
      controller.beginRefresh(),
      payload({ balanceStroops: "99999999", observedAt: "2026-12-21T10:00:05.000Z" }),
    );

    const result = controller.acceptResponse(
      controller.beginRefresh(),
      payload({ publicKey: ACCOUNT_B, balanceStroops: "50000000", observedAt: "2026-12-21T10:00:06.000Z" }),
    );

    expect(result.status).toBe("applied");
    if (result.status !== "applied") return;
    expect(result.change).toBeNull();
    expect(controller.getBaseline()).toMatchObject({ account: ACCOUNT_B, balanceStroops: "50000000" });
    expect(controller.getLastChange()).toBeNull();
  });

  it("keeps separate baselines for different networks on the same account", () => {
    const controller = new BalanceRefreshController();
    controller.acceptResponse(controller.beginRefresh(), payload());
    const result = controller.acceptResponse(
      controller.beginRefresh(),
      payload({ network: "public", balanceStroops: "200000000" }),
    );
    expect(result.status).toBe("applied");
    if (result.status !== "applied") return;
    expect(result.change).toBeNull();
    expect(controller.getBaseline()).toMatchObject({ network: "public", balanceStroops: "200000000" });
  });

  it("ignores a late response after an account switch so the new baseline is kept", () => {
    const controller = new BalanceRefreshController();
    const oldRequest = controller.beginRefresh();

    controller.reset();
    const newRequest = controller.beginRefresh();
    const switched = controller.acceptResponse(
      newRequest,
      payload({ publicKey: ACCOUNT_B, balanceStroops: "50000000", observedAt: "2026-12-21T10:00:10.000Z" }),
    );
    expect(switched.status).toBe("applied");

    const late = controller.acceptResponse(oldRequest, payload({ observedAt: "2026-12-21T10:00:09.000Z" }));
    expect(late).toEqual({ status: "ignored", reason: "stale" });
    expect(controller.getBaseline()).toMatchObject({ account: ACCOUNT_B, balanceStroops: "50000000" });
  });

  it("ignores an older concurrent request after a newer one starts", () => {
    const controller = new BalanceRefreshController();
    const first = controller.beginRefresh();
    const second = controller.beginRefresh();

    expect(controller.acceptResponse(first, payload()).status).toBe("ignored");
    expect(
      controller.acceptResponse(second, payload({ balanceStroops: "99999999", observedAt: "2026-12-21T10:00:05.000Z" }))
        .status,
    ).toBe("applied");
    expect(controller.getBaseline()?.balanceStroops).toBe("99999999");
  });
});

describe("balance change formatting", () => {
  it("formats signed deltas and intervals", () => {
    expect(formatSignedXlmDelta("1")).toBe("+0.0000001");
    expect(formatSignedXlmDelta("0")).toBe("0.0000000");
    expect(formatSignedXlmDelta("-10000000")).toBe("-1.0000000");
    expect(formatObservationInterval(0)).toBe("0 ms");
    expect(formatObservationInterval(1000)).toBe("1 second");
    expect(formatObservationInterval(5000)).toBe("5 seconds");
    expect(formatObservationInterval(120000)).toBe("2 minutes");
  });

  it("describes the last change for an accessible summary", () => {
    const text = describeBalanceChange({
      network: NETWORK,
      account: ACCOUNT_A,
      fromStroops: "100000000",
      toStroops: "99999999",
      deltaStroops: "-1",
      previousObservedAt: "2026-12-21T10:00:00.000Z",
      observedAt: "2026-12-21T10:00:05.000Z",
      intervalMs: 5000,
    });
    expect(text).toBe("Last change: -0.0000001 XLM (from 10.0000000 XLM to 9.9999999 XLM) over 5 seconds.");
  });
});
