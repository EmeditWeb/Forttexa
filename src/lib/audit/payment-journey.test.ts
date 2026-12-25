import { describe, expect, it } from "vitest";

import { buildPaymentJourney, type SubmissionRecord } from "@/lib/audit/payment-journey";
import type { AuditEntry } from "@/lib/types/domain";

const HASH = "a".repeat(64);
const OTHER_HASH = "b".repeat(64);
const T0 = "2026-12-21T10:00:00.000Z";
const T1 = "2026-12-21T10:01:00.000Z";
const T2 = "2026-12-21T10:02:00.000Z";

function entry(id: string, overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    id,
    timestamp: T0,
    action: {
      id: `action-${id}`,
      name: "Contractor payout",
      kind: "transfer",
      target: "worker",
      domain: "workers.example.com",
      amountXLM: 25,
    },
    decision: "APPROVE",
    explanation: "ok",
    triggeredPolicies: [],
    riskFindings: [],
    paymentQuote: {
      destination: "GSECRETDESTINATION",
      amountXLM: "25",
      asset: "native",
      memo: "private memo",
      network: "testnet",
    },
    ...overrides,
  };
}

function submission(overrides: Partial<SubmissionRecord> = {}): SubmissionRecord {
  return { transactionHash: HASH, recordedAt: T1, settledAt: T2, confirmedLedger: null, ...overrides };
}

const build = (entryId: string, entries: AuditEntry[], submissions: SubmissionRecord[] = []) =>
  buildPaymentJourney({ entryId, entries, submissions, explorerUrlFor: (hash) => `https://explorer.test/${hash}` })!;

const types = (journey: ReturnType<typeof build>) => journey.events.map((event) => event.type);

describe("buildPaymentJourney", () => {
  it("follows a decision to a confirmed transaction", () => {
    const journey = build("a", [entry("a", { stellarTxHash: HASH })], [submission({ confirmedLedger: 77 })]);

    expect(types(journey)).toEqual(["decision", "authorization", "submission", "confirmation"]);
    expect(journey).toMatchObject({ status: "confirmed", gaps: [] });
    expect(journey.events[2]).toMatchObject({ timestamp: T1, explorerUrl: `https://explorer.test/${HASH}` });
    expect(journey.events[3]).toMatchObject({ timestamp: T2, ledger: 77 });
  });

  it("does not call a recorded submission a confirmed payment", () => {
    const journey = build("a", [entry("a", { stellarTxHash: HASH })], [submission()]);

    expect(types(journey)).not.toContain("confirmation");
    expect(journey).toMatchObject({ status: "submitted", gaps: ["no_confirmation"] });
  });

  it("names the missing record at each step", () => {
    const authorized = build("a", [entry("a")]);
    expect(authorized).toMatchObject({ status: "authorized", gaps: ["no_transaction_reference"] });

    const noRecord = build("a", [entry("a", { stellarTxHash: HASH })]);
    expect(noRecord).toMatchObject({ status: "submitted", gaps: ["no_submission_record"] });
    expect(noRecord.events.at(-1)).toMatchObject({ type: "submission", timestamp: null, recordCount: 0 });

    const invalid = build("a", [entry("a", { stellarTxHash: "javascript:alert(1)" })], [submission()]);
    expect(invalid).toMatchObject({ status: "authorized", gaps: ["invalid_transaction_reference"] });
    expect(types(invalid)).toEqual(["decision", "authorization"]);
  });

  it("reports decisions that never led to a payment without inventing a gap", () => {
    expect(build("a", [entry("a", { decision: "BLOCK", paymentQuote: undefined })])).toMatchObject({
      status: "not_authorized",
      gaps: [],
    });
    expect(build("a", [entry("a", { paymentQuote: undefined })])).toMatchObject({ status: "no_payment", gaps: [] });
  });

  it("keeps identical amounts, destinations and times apart", () => {
    const journey = build(
      "a",
      [entry("a"), entry("b", { stellarTxHash: OTHER_HASH })],
      [submission({ transactionHash: OTHER_HASH, recordedAt: T0, confirmedLedger: 5 })],
    );

    expect(types(journey)).toEqual(["decision", "authorization"]);
    expect(journey.status).toBe("authorized");
    expect(JSON.stringify(journey)).not.toContain(OTHER_HASH);
  });

  it("folds duplicate transaction records into one submission", () => {
    const journey = build(
      "a",
      [entry("a", { stellarTxHash: HASH.toUpperCase() })],
      [submission({ recordedAt: T2 }), submission({ recordedAt: T1, confirmedLedger: 9 }), submission()],
    );

    expect(types(journey)).toEqual(["decision", "authorization", "submission", "confirmation"]);
    expect(journey.events[2]).toMatchObject({ recordCount: 3, timestamp: T1 });
  });

  it("orders equal timestamps the same way for any input order", () => {
    const entries = [entry("b", { stellarTxHash: HASH }), entry("a", { stellarTxHash: HASH })];
    const records = [submission({ recordedAt: T0, settledAt: T0, confirmedLedger: 3 })];
    const journey = build("a", entries, records);

    expect(journey.events.map((event) => event.id)).toEqual([
      "decision:a",
      "decision:b",
      "authorization:a",
      "authorization:b",
      `submission:${HASH}`,
      `confirmation:${HASH}`,
    ]);
    expect(build("a", [...entries].reverse(), records).events).toEqual(journey.events);
  });

  it("lists reused action ids separately instead of merging them", () => {
    const action = entry("a").action;
    const journey = build("a", [
      entry("a", { action, timestamp: T1 }),
      entry("first", { action, decision: "REQUIRE_APPROVAL", paymentQuote: undefined }),
      entry("later", { action, timestamp: T2, stellarTxHash: OTHER_HASH }),
    ]);

    expect(journey.events.every((event) => !("entryId" in event) || event.entryId === "a")).toBe(true);
    expect(journey.sameAction).toEqual([
      { entryId: "first", timestamp: T0, decision: "REQUIRE_APPROVAL" },
      { entryId: "later", timestamp: T2, decision: "APPROVE" },
    ]);
  });

  it("returns nothing for an unknown decision and tolerates a bad timestamp", () => {
    expect(buildPaymentJourney({ entryId: "x", entries: [entry("a")], submissions: [], explorerUrlFor: () => null })).toBeNull();
    expect(build("a", [entry("a", { timestamp: "nope" })]).events[0].timestamp).toBeNull();
  });

  it("copies only the allowed fields", () => {
    const source = entry("a", { stellarTxHash: HASH, entryHash: "chain-hash" });
    source.action.metadata = { apiKey: "private metadata" };
    source.action.outputPreview = "private output";
    const journey = build("a", [source], [{ ...submission({ confirmedLedger: 1 }), result: "raw xdr" } as SubmissionRecord]);

    expect(Object.keys(journey).sort()).toEqual(
      ["actionId", "actionName", "amountXLM", "entryId", "events", "gaps", "sameAction", "status"].sort(),
    );
    expect(JSON.stringify(journey)).not.toMatch(/memo|destination|xdr|private|chain-hash/i);
  });
});
