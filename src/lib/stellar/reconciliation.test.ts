import { describe, expect, it } from "vitest";

import {
  RECONCILIATION_UNVERIFIED_MESSAGE,
  isReconciliationStatus,
  mapTransactionStatusPayload,
  readTransactionStatusResponse,
  reconciliationStatusLabel,
} from "@/lib/stellar/reconciliation";

describe("mapTransactionStatusPayload", () => {
  it.each(["confirmed", "unsuccessful", "not_found", "unavailable"] as const)(
    "keeps the %s state reported by the server",
    (status) => {
      const view = mapTransactionStatusPayload({ status });

      expect(view).toMatchObject({ phase: "settled", status });
    },
  );

  it("keeps a ledger number when present", () => {
    expect(mapTransactionStatusPayload({ status: "confirmed", ledger: 42 })).toMatchObject({
      status: "confirmed",
      ledger: 42,
    });
  });

  it("falls back to unavailable for an unknown status", () => {
    expect(mapTransactionStatusPayload({ status: "submitted" })).toMatchObject({
      status: "unavailable",
      detail: RECONCILIATION_UNVERIFIED_MESSAGE,
    });
  });

  it("falls back to unavailable for a non-object payload", () => {
    expect(mapTransactionStatusPayload(null)).toMatchObject({ status: "unavailable" });
    expect(mapTransactionStatusPayload("confirmed")).toMatchObject({ status: "unavailable" });
  });
});

describe("readTransactionStatusResponse", () => {
  it("reads a successful response", async () => {
    const view = await readTransactionStatusResponse({
      ok: true,
      json: async () => ({ status: "not_found" }),
    });

    expect(view).toMatchObject({ status: "not_found" });
  });

  it("never reports confirmed for a failed HTTP response", async () => {
    const view = await readTransactionStatusResponse({
      ok: false,
      json: async () => ({ status: "confirmed" }),
    });

    expect(view).toMatchObject({ status: "unavailable" });
  });

  it("never reports confirmed for a body that cannot be parsed", async () => {
    const view = await readTransactionStatusResponse({
      ok: true,
      json: async () => {
        throw new SyntaxError("invalid json");
      },
    });

    expect(view).toMatchObject({ status: "unavailable" });
  });
});

describe("reconciliation vocabulary", () => {
  it("recognises only the four explicit states", () => {
    expect(isReconciliationStatus("confirmed")).toBe(true);
    expect(isReconciliationStatus("submitted")).toBe(false);
    expect(isReconciliationStatus(undefined)).toBe(false);
  });

  it("labels every state", () => {
    expect(reconciliationStatusLabel("confirmed")).toBe("Confirmed on Testnet");
    expect(reconciliationStatusLabel("unsuccessful")).toBe("Failed on Testnet");
    expect(reconciliationStatusLabel("not_found")).toBe("Not found on Testnet");
    expect(reconciliationStatusLabel("unavailable")).toBe("Testnet status unavailable");
  });
});
