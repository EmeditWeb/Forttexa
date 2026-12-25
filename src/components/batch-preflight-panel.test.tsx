import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { BatchPreflightResults } from "@/components/batch-preflight-panel";
import { submitBatchPreflight } from "@/lib/decision/batch-preflight-client";
import { MAX_BATCH_BYTES, type PreflightReport } from "@/lib/decision/batch-preflight-shared";

const report: PreflightReport = {
  results: [
    row("row-1", 0, "APPROVE"),
    row("row-3", 2, "BLOCK", ["row-1"]),
  ],
  rejected: [{ index: 1, ref: "row-2", errors: ["name: Too small"] }],
  summary: {
    total: 3,
    evaluated: 2,
    rejected: 1,
    counts: { APPROVE: 1, WARN: 0, REQUIRE_APPROVAL: 0, BLOCK: 1 },
  },
  usage: { spentXLM: 0, toolCalls: 0, lastUpdated: "2026-01-01T00:00:00.000Z" },
};

function row(ref: string, index: number, decision: PreflightReport["results"][number]["decision"], duplicateOf: string[] = []) {
  return {
    index,
    ref,
    actionId: `id-${index}`,
    name: `Action ${index}`,
    kind: "api_payment" as const,
    domain: "example.dev",
    amountXLM: 1,
    duplicateOf,
    decision,
    riskScore: 10,
    requiresManualApproval: false,
    triggeredPolicyCodes: [],
    riskFindingCodes: [],
    explanation: "x",
  };
}

describe("BatchPreflightResults", () => {
  it("renders nothing without a report", () => {
    expect(renderToStaticMarkup(<BatchPreflightResults report={null} selected={[]} />)).toBe("");
  });

  it("shows indexed rejections, repeats and the no-execution notice", () => {
    const html = renderToStaticMarkup(<BatchPreflightResults report={report} selected={[]} />);
    expect(html).toContain("2 of 3 rows evaluated, 1 rejected");
    expect(html).toContain("Nothing was executed and no usage was recorded");
    expect(html).toContain("row-2 (index 1)");
    expect(html).toContain("repeats row-1");
  });

  it("filters rows by the selected outcomes", () => {
    const html = renderToStaticMarkup(<BatchPreflightResults report={report} selected={["BLOCK"]} />);
    expect(html).toContain("row-3");
    expect(html).not.toContain("Action 0");
  });
});

describe("submitBatchPreflight", () => {
  it("fails fast on oversized or malformed input without calling the server", async () => {
    const fetchMock = vi.fn();
    const big = await submitBatchPreflight("x".repeat(MAX_BATCH_BYTES + 1), fetchMock as never);
    const bad = await submitBatchPreflight("{nope", fetchMock as never);

    expect(big).toEqual({ ok: false, error: expect.stringContaining("limit") });
    expect(bad).toEqual({ ok: false, error: "Batch is not valid JSON." });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts the parsed actions and returns the report", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ report }), { status: 200 }));
    const result = await submitBatchPreflight('{"actions":[{"id":"a"}]}', fetchMock as never);

    expect(result).toEqual({ ok: true, report });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/decision/preflight");
    expect(JSON.parse(init.body as string)).toEqual({ actions: [{ id: "a" }] });
  });

  it("surfaces server errors", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: "Batch has 51 rows; the limit is 50." }), { status: 413 }));
    expect(await submitBatchPreflight("[1]", fetchMock as never)).toEqual({
      ok: false,
      error: "Batch has 51 rows; the limit is 50.",
    });
  });
});
