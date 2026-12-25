import { describe, expect, it, vi } from "vitest";
import {
  HorizonErrorCategory,
  canAutoRetryHorizonFailure,
  getHorizonRecoveryPlan,
  getRecoveryForHorizonFailure,
  normalizeHorizonError,
  normalizeHorizonFailure,
  resolveRetryDelayMs,
  retryHorizonRead,
} from "@/lib/utils/horizonErrors";

describe("normalizeHorizonError", () => {
  it("maps transaction codes correctly", () => {
    expect(normalizeHorizonError("tx_bad_seq")).toBe(HorizonErrorCategory.BAD_SEQUENCE);
    expect(normalizeHorizonError("tx_insufficient_balance")).toBe(HorizonErrorCategory.INSUFFICIENT_BALANCE);
    expect(normalizeHorizonError("tx_malformed")).toBe(HorizonErrorCategory.MALFORMED_XDR);
    expect(normalizeHorizonError("tx_failed")).toBe(HorizonErrorCategory.TRANSACTION_FAILED);
    expect(normalizeHorizonError("tx_timeout")).toBe(HorizonErrorCategory.TIMEOUT_OR_NETWORK_FAILURE);
  });

  it("maps operation codes correctly", () => {
    expect(normalizeHorizonError("op_underfunded")).toBe(HorizonErrorCategory.INSUFFICIENT_BALANCE);
    expect(normalizeHorizonError("op_insufficient_balance")).toBe(HorizonErrorCategory.INSUFFICIENT_BALANCE);
    expect(normalizeHorizonError("op_no_destination")).toBe(HorizonErrorCategory.TRANSACTION_FAILED);
    expect(normalizeHorizonError("op_line_full")).toBe(HorizonErrorCategory.TRANSACTION_FAILED);
  });

  it("returns UNKNOWN_ERROR for unmapped or undefined codes", () => {
    expect(normalizeHorizonError("some_unknown_code")).toBe(HorizonErrorCategory.UNKNOWN_ERROR);
    expect(normalizeHorizonError(undefined)).toBe(HorizonErrorCategory.UNKNOWN_ERROR);
  });
});

describe("normalizeHorizonFailure and recovery plans", () => {
  it("maps rate limits to a wait-then-retry action with retry-after", () => {
    expect(normalizeHorizonFailure({ status: 429 })).toBe(HorizonErrorCategory.RATE_LIMITED);
    expect(normalizeHorizonFailure({ message: "Too Many Requests" })).toBe(
      HorizonErrorCategory.RATE_LIMITED,
    );

    const plan = getRecoveryForHorizonFailure({ status: 429, retryAfterSeconds: 12 });
    expect(plan).toMatchObject({
      category: HorizonErrorCategory.RATE_LIMITED,
      action: "wait_then_retry",
      retryEligible: true,
      autoRetryEligible: false,
      retryAfterSeconds: 12,
    });
  });

  it("maps permanent errors to non-retryable typed actions", () => {
    const malformed = getHorizonRecoveryPlan(HorizonErrorCategory.MALFORMED_XDR);
    expect(malformed).toMatchObject({
      action: "fix_request",
      retryEligible: false,
      autoRetryEligible: false,
    });

    const insufficient = getHorizonRecoveryPlan(HorizonErrorCategory.INSUFFICIENT_BALANCE);
    expect(insufficient).toMatchObject({
      action: "check_balance",
      retryEligible: false,
      autoRetryEligible: false,
    });

    const unknown = getHorizonRecoveryPlan(HorizonErrorCategory.UNKNOWN_ERROR);
    expect(unknown).toMatchObject({
      action: "contact_support",
      retryEligible: false,
      autoRetryEligible: false,
    });

    expect(normalizeHorizonFailure({ code: "tx_bad_seq" })).toBe(HorizonErrorCategory.BAD_SEQUENCE);
  });

  it("maps an offline failure to a reconnect action and recovers on the next online retry", async () => {
    const offline = normalizeHorizonFailure({ offline: true });
    expect(offline).toBe(HorizonErrorCategory.OFFLINE);
    expect(getHorizonRecoveryPlan(offline)).toMatchObject({
      action: "reconnect",
      retryEligible: true,
      autoRetryEligible: false,
    });

    let online = false;
    const first = await retryHorizonRead({
      attempt: async () => {
        if (!online) throw new Error("Failed to fetch");
        return "5.0000000";
      },
      classifyError: () => (online ? HorizonErrorCategory.UNKNOWN_ERROR : HorizonErrorCategory.OFFLINE),
      sleep: async () => undefined,
    });
    expect(first).toMatchObject({
      ok: false,
      attempts: 1,
      cancelled: false,
      category: HorizonErrorCategory.OFFLINE,
    });

    online = true;
    const recovered = await retryHorizonRead({
      attempt: async () => "5.0000000",
      sleep: async () => undefined,
    });
    expect(recovered).toEqual({ ok: true, value: "5.0000000", attempts: 1 });
  });
});

describe("bounded retry for transient read failures", () => {
  it("retries transient read failures with bounded exponential backoff, then succeeds", async () => {
    const delays: number[] = [];
    const onRetry = vi.fn();
    let calls = 0;
    const result = await retryHorizonRead({
      policy: { maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 250 },
      sleep: async (ms) => {
        delays.push(ms);
      },
      onRetry,
      classifyError: () => HorizonErrorCategory.TIMEOUT_OR_NETWORK_FAILURE,
      attempt: async () => {
        calls += 1;
        if (calls < 3) throw new Error("timeout");
        return "balance";
      },
    });

    expect(result).toEqual({ ok: true, value: "balance", attempts: 3 });
    expect(delays).toEqual([100, 200]);
    expect(onRetry).toHaveBeenCalledTimes(2);
    expect(resolveRetryDelayMs(4, { baseDelayMs: 100, maxDelayMs: 250 })).toBe(250);
  });

  it("stops at the bounded attempt limit and returns the last transient error", async () => {
    let calls = 0;
    const result = await retryHorizonRead({
      policy: { maxAttempts: 99, baseDelayMs: 1, maxDelayMs: 2 },
      sleep: async () => undefined,
      classifyError: () => HorizonErrorCategory.TIMEOUT_OR_NETWORK_FAILURE,
      attempt: async () => {
        calls += 1;
        throw new Error("still timing out");
      },
    });

    // 99 is clamped to the hard bound of 5 attempts.
    expect(calls).toBe(5);
    expect(result).toMatchObject({
      ok: false,
      attempts: 5,
      cancelled: false,
      category: HorizonErrorCategory.TIMEOUT_OR_NETWORK_FAILURE,
    });
  });

  it("does not retry permanent or rate-limit errors", async () => {
    for (const category of [
      HorizonErrorCategory.MALFORMED_XDR,
      HorizonErrorCategory.INSUFFICIENT_BALANCE,
      HorizonErrorCategory.RATE_LIMITED,
    ]) {
      let calls = 0;
      const result = await retryHorizonRead({
        sleep: async () => undefined,
        classifyError: () => category,
        attempt: async () => {
          calls += 1;
          throw new Error(category);
        },
      });
      expect(calls).toBe(1);
      expect(result).toMatchObject({ ok: false, attempts: 1, category });
    }
  });

  it("cancels an in-flight retry loop when the account changes", async () => {
    const controller = new AbortController();
    const sleep = vi.fn(async () => {
      controller.abort();
    });
    let calls = 0;
    const result = await retryHorizonRead({
      signal: controller.signal,
      sleep,
      classifyError: () => HorizonErrorCategory.TIMEOUT_OR_NETWORK_FAILURE,
      attempt: async () => {
        calls += 1;
        throw new Error("timeout");
      },
    });

    expect(calls).toBe(1);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: false, attempts: 1, cancelled: true });

    const aborted = new AbortController();
    aborted.abort();
    const preCancelled = await retryHorizonRead({
      signal: aborted.signal,
      attempt: async () => {
        throw new Error("must not run");
      },
    });
    expect(preCancelled).toMatchObject({ ok: false, attempts: 0, cancelled: true });
  });

  it("never auto-retries a payment submission, even for transient categories", () => {
    expect(
      canAutoRetryHorizonFailure(HorizonErrorCategory.TIMEOUT_OR_NETWORK_FAILURE, "balance_read"),
    ).toBe(true);
    expect(
      canAutoRetryHorizonFailure(HorizonErrorCategory.TIMEOUT_OR_NETWORK_FAILURE, "payment_submit"),
    ).toBe(false);
    expect(
      canAutoRetryHorizonFailure(HorizonErrorCategory.TIMEOUT_OR_NETWORK_FAILURE, "payment_submit"),
    ).toBe(false);
  });
});
