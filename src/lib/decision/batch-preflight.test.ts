import { describe, expect, it } from "vitest";

import {
  BatchInputError,
  MAX_BATCH_ROWS,
  exportSanitized,
  filterByOutcome,
  parseBatchText,
  preflightBatch,
  validateBatchRows,
} from "@/lib/decision/batch-preflight";
import { defaultPolicyConfig } from "@/lib/policy/engine";
import { defaultDailyUsage, demoScenarios } from "@/lib/scenarios/seed";
import type { DailyUsage, PolicyConfig } from "@/lib/types/domain";

// No time window, so decisions do not depend on the wall clock.
const policy: PolicyConfig = { ...defaultPolicyConfig, allowedHours: undefined };
const usage: DailyUsage = { ...defaultDailyUsage };

const action = (id: string) => {
  const found = demoScenarios.find((scenario) => scenario.id === id);
  if (!found) throw new Error(`missing scenario ${id}`);
  return { ...found.action };
};

describe("parseBatchText", () => {
  it("accepts a bare array and an { actions } object", () => {
    expect(parseBatchText("[1,2]")).toEqual([1, 2]);
    expect(parseBatchText('{"actions":[1]}')).toEqual([1]);
  });

  it("rejects invalid JSON, non-batches and oversized files", () => {
    expect(() => parseBatchText("{nope")).toThrow(BatchInputError);
    expect(() => parseBatchText('{"a":1}')).toThrow(/array of actions/);
    expect(() => parseBatchText("[]", { maxBytes: 1 })).toThrowError(
      expect.objectContaining({ code: "FILE_TOO_LARGE" }),
    );
  });
});

describe("validateBatchRows", () => {
  it("isolates malformed rows with their index", () => {
    const rows = [action("safe-research-payment"), { id: "x" }, "oops", action("over-budget-transfer")];
    const batch = validateBatchRows(rows);

    expect(batch.total).toBe(4);
    expect(batch.rows.map((row) => row.ref)).toEqual(["row-1", "row-4"]);
    expect(batch.rejected.map((row) => row.index)).toEqual([1, 2]);
    expect(batch.rejected[0]?.errors.join(" ")).toMatch(/name|kind|target/);
    expect(batch.rejected[1]?.errors[0]).toMatch(/^row:/);
  });

  it("bounds the batch", () => {
    expect(() => validateBatchRows([])).toThrowError(expect.objectContaining({ code: "EMPTY_BATCH" }));
    const many = Array.from({ length: MAX_BATCH_ROWS + 1 }, () => action("safe-research-payment"));
    expect(() => validateBatchRows(many)).toThrowError(expect.objectContaining({ code: "TOO_MANY_ROWS" }));
    expect(validateBatchRows(many.slice(0, MAX_BATCH_ROWS)).rows).toHaveLength(MAX_BATCH_ROWS);
  });

  it("flags repeated action ids but keeps stable per-position references", () => {
    const same = action("safe-research-payment");
    const batch = validateBatchRows([same, action("over-budget-transfer"), same, same]);

    expect(batch.rows.map((row) => row.ref)).toEqual(["row-1", "row-2", "row-3", "row-4"]);
    expect(batch.rows[0]?.duplicateOf).toEqual([]);
    expect(batch.rows[2]?.duplicateOf).toEqual(["row-1"]);
    expect(batch.rows[3]?.duplicateOf).toEqual(["row-1", "row-3"]);
  });
});

describe("preflightBatch", () => {
  const rows = [
    action("safe-research-payment"),
    action("blocked-malicious-endpoint"),
    action("over-budget-transfer"),
  ];

  it("evaluates each row against the expected outcome", async () => {
    const report = await preflightBatch({ batch: validateBatchRows(rows), policy, usage });

    expect(report.results.map((result) => result.decision)).toEqual(["APPROVE", "BLOCK", "REQUIRE_APPROVAL"]);
    expect(report.summary).toMatchObject({
      total: 3,
      evaluated: 3,
      rejected: 0,
      counts: { APPROVE: 1, WARN: 0, REQUIRE_APPROVAL: 1, BLOCK: 1 },
    });
  });

  it("uses one fixed snapshot: a row's outcome does not depend on earlier rows", async () => {
    const forward = await preflightBatch({ batch: validateBatchRows(rows), policy, usage });
    const reversed = await preflightBatch({
      batch: validateBatchRows([...rows].reverse()),
      policy,
      usage,
    });
    const byId = (report: typeof forward) =>
      Object.fromEntries(report.results.map((result) => [result.actionId, result.decision]));
    expect(byId(reversed)).toEqual(byId(forward));
  });

  it("does not execute payments or change usage", async () => {
    const before = JSON.stringify(usage);
    const report = await preflightBatch({ batch: validateBatchRows(rows), policy, usage });

    expect(JSON.stringify(usage)).toBe(before);
    expect(report.usage).toEqual(usage);
    expect(report.usage).not.toBe(usage);
  });

  it("evaluates repeated references independently and still reports every row", async () => {
    const same = action("safe-research-payment");
    const report = await preflightBatch({ batch: validateBatchRows([same, same]), policy, usage });
    expect(report.results).toHaveLength(2);
    expect(report.results[1]?.duplicateOf).toEqual(["row-1"]);
    expect(report.results[0]?.decision).toBe(report.results[1]?.decision);
  });

  it("keeps rejected rows next to evaluated ones", async () => {
    const report = await preflightBatch({
      batch: validateBatchRows([{ bad: true }, action("safe-research-payment")]),
      policy,
      usage,
    });
    expect(report.summary).toMatchObject({ total: 2, evaluated: 1, rejected: 1 });
    expect(report.results[0]?.ref).toBe("row-2");
  });
});

describe("filtering and export", () => {
  it("filters by outcome and treats an empty selection as all", async () => {
    const report = await preflightBatch({
      batch: validateBatchRows([
        action("safe-research-payment"),
        action("blocked-malicious-endpoint"),
        action("secret-exfiltration-output"),
      ]),
      policy,
      usage,
    });
    expect(filterByOutcome(report.results, ["BLOCK"]).map((r) => r.ref)).toEqual(["row-2", "row-3"]);
    expect(filterByOutcome(report.results, [])).toHaveLength(3);
  });

  it("exports stable references and strips submitted content", async () => {
    const secret = {
      ...action("blocked-malicious-endpoint"),
      outputPreview: "api_key=SECRET-VALUE-123",
      metadata: { note: "internal-note" },
    };
    const report = await preflightBatch({
      batch: validateBatchRows([action("safe-research-payment"), secret, { target: "SECRET-TARGET" }]),
      policy,
      usage,
    });
    const exported = exportSanitized(report, ["BLOCK"]);
    const text = JSON.stringify(exported);

    expect(exported.rows.map((row) => row.ref)).toEqual(["row-2"]);
    expect(exported.rejected).toEqual([{ index: 2, ref: "row-3", errors: expect.any(Array) }]);
    for (const leaked of [
      "SECRET-VALUE-123",
      "internal-note",
      "SECRET-TARGET",
      "wallet-drainer.evil",
      secret.name,
      secret.id,
    ]) {
      expect(text).not.toContain(leaked);
    }
    // Re-running yields the same references, so exports can be diffed.
    const again = exportSanitized(await preflightBatch({ batch: validateBatchRows([action("safe-research-payment"), secret, { target: "SECRET-TARGET" }]), policy, usage }), ["BLOCK"]);
    expect(again).toEqual(exported);
  });
});
