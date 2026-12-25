import { afterEach, describe, expect, it, vi } from "vitest";

import {
  STELLAR_TRANSACTION_LOOKUP_TIMEOUT_MS,
  isStellarTransactionHash,
  lookupStellarTransactionStatus,
  mapHorizonTransactionRecord,
} from "@/lib/stellar/client";

const HORIZON_URL = "https://horizon-testnet.stellar.org";
const TRANSACTION_HASH = "a".repeat(64);

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function lookup(fetchImpl: typeof fetch, options: { timeoutMs?: number } = {}) {
  return lookupStellarTransactionStatus(TRANSACTION_HASH, {
    fetchImpl,
    horizonUrl: HORIZON_URL,
    ...options,
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("lookupStellarTransactionStatus", () => {
  it("reports a confirmed transaction from Horizon", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse({
        successful: true,
        ledger: 4321,
        created_at: "2026-01-15T12:30:00Z",
      }),
    );

    const result = await lookup(fetchImpl as unknown as typeof fetch);

    expect(result).toMatchObject({
      status: "confirmed",
      transactionHash: TRANSACTION_HASH,
      ledger: 4321,
      createdAt: "2026-01-15T12:30:00Z",
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(`${HORIZON_URL}/transactions/${TRANSACTION_HASH}`);
    expect((init as RequestInit).method).toBe("GET");
  });

  it("reports an unsuccessful transaction that exists on Horizon", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse({ successful: false, ledger: 99 }),
    );

    const result = await lookup(fetchImpl as unknown as typeof fetch);

    expect(result.status).toBe("unsuccessful");
    expect(result.ledger).toBe(99);
    expect(result.reason).toBeUndefined();
  });

  it("reports not_found when Horizon answers 404", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));

    const result = await lookup(fetchImpl as unknown as typeof fetch);

    expect(result).toEqual({ status: "not_found", transactionHash: TRANSACTION_HASH });
  });

  it("reports unavailable when Horizon fails with a server error", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("upstream error", { status: 503 }));

    const result = await lookup(fetchImpl as unknown as typeof fetch);

    expect(result).toMatchObject({ status: "unavailable", reason: "horizon_error" });
  });

  it("reports unavailable on a network failure", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError("network down"));

    const result = await lookup(fetchImpl as unknown as typeof fetch);

    expect(result).toMatchObject({ status: "unavailable", reason: "network_error" });
  });

  it("reports unavailable when Horizon returns an unexpected payload", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ ledger: 10 }));

    const result = await lookup(fetchImpl as unknown as typeof fetch);

    expect(result).toMatchObject({ status: "unavailable", reason: "unexpected_response" });
  });

  it("reports unavailable when the response body is not JSON", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response("<html>gateway</html>", { status: 200 }),
    );

    const result = await lookup(fetchImpl as unknown as typeof fetch);

    expect(result).toMatchObject({ status: "unavailable", reason: "unexpected_response" });
  });

  it("bounds the lookup with a timeout and resolves as unavailable", async () => {
    vi.useFakeTimers();
    // A fetch implementation that never settles, even when aborted: the race
    // against the timeout timer must still release the caller.
    const fetchImpl = vi.fn(() => new Promise<Response>(() => undefined));

    const pending = lookup(fetchImpl as unknown as typeof fetch, { timeoutMs: 25 });
    await vi.advanceTimersByTimeAsync(25);
    const result = await pending;

    expect(result).toMatchObject({ status: "unavailable", reason: "timeout" });
    expect(STELLAR_TRANSACTION_LOOKUP_TIMEOUT_MS).toBeGreaterThan(0);
    expect(STELLAR_TRANSACTION_LOOKUP_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
  });

  it("aborts the underlying request when the timeout fires", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>(() => undefined);
    });

    const pending = lookup(fetchImpl as unknown as typeof fetch, { timeoutMs: 10 });
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(10);
    await pending;

    expect(signal?.aborted).toBe(true);
  });

  it("rejects a malformed hash without touching the network", async () => {
    const fetchImpl = vi.fn();

    const result = await lookupStellarTransactionStatus("not-a-hash", {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      horizonUrl: HORIZON_URL,
    });

    expect(result).toMatchObject({ status: "unavailable", reason: "invalid_hash" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("only issues read-only GET requests while reconciling", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ successful: true }));

    await lookup(fetchImpl as unknown as typeof fetch);
    await lookup(fetchImpl as unknown as typeof fetch);

    for (const [url, init] of fetchImpl.mock.calls) {
      expect(String(url)).toBe(`${HORIZON_URL}/transactions/${TRANSACTION_HASH}`);
      expect((init as RequestInit).method).toBe("GET");
    }
  });
});

describe("isStellarTransactionHash", () => {
  it.each([
    ["a".repeat(64), true],
    ["A".repeat(64), true],
    ["a".repeat(63), false],
    ["g".repeat(64), false],
    ["", false],
  ])("validates %s", (value, expected) => {
    expect(isStellarTransactionHash(value)).toBe(expected);
  });
});

describe("mapHorizonTransactionRecord", () => {
  it("returns null when the successful flag is missing", () => {
    expect(mapHorizonTransactionRecord({ ledger: 1 })).toBeNull();
    expect(mapHorizonTransactionRecord(null)).toBeNull();
    expect(mapHorizonTransactionRecord("confirmed")).toBeNull();
  });

  it("maps a string ledger to a number", () => {
    expect(mapHorizonTransactionRecord({ successful: true, ledger: "17" })).toEqual({
      status: "confirmed",
      ledger: 17,
    });
  });
});
