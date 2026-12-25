import { describe, expect, it } from "vitest";

import {
  buildRuleHistoryProjection,
  collectRulePlacements,
  normalizeRuleValue,
  rulePlacementAtVersion,
  searchRuleTraces,
  type PolicyHistoryVersion,
} from "@/lib/policy/history-projection";
import type { PolicyConfig } from "@/lib/types/domain";

function policy(overrides: Partial<PolicyConfig> = {}): PolicyConfig {
  return {
    allowedDomains: [],
    blockedDomains: [],
    allowedTools: [],
    blockedTools: [],
    perTxCapXLM: 100,
    dailyCapXLM: 200,
    maxToolCallsPerDay: 5,
    riskThreshold: 70,
    ...overrides,
  };
}

function version(value: number, config: PolicyConfig): PolicyHistoryVersion {
  return { version: value, updatedAt: `2026-01-0${value}T00:00:00.000Z`, policy: config };
}

function traceFor(
  entries: PolicyHistoryVersion[],
  kind: "domain" | "tool",
  value: string,
) {
  const projection = buildRuleHistoryProjection(entries);
  const trace = projection.traces.find((item) => item.key === `${kind}:${value}`);
  expect(trace).toBeDefined();
  return { projection, trace: trace! };
}

describe("buildRuleHistoryProjection", () => {
  it("treats list reordering as no change", () => {
    const { trace, projection } = traceFor(
      [
        version(1, policy({ allowedDomains: ["a.example", "b.example", "c.example"] })),
        version(2, policy({ allowedDomains: ["c.example", "a.example", "b.example"] })),
      ],
      "domain",
      "a.example",
    );

    expect(trace.events).toEqual([]);
    expect(trace.currentPlacement).toBe("allowed");
    expect(projection.hasGaps).toBe(false);
  });

  it("flags a gap when a version is missing and marks the change as not exact", () => {
    const { trace, projection } = traceFor(
      [
        version(1, policy({ blockedDomains: [] })),
        version(2, policy({ blockedDomains: [] })),
        version(4, policy({ blockedDomains: ["skip.example"] })),
      ],
      "domain",
      "skip.example",
    );

    expect(projection.hasGaps).toBe(true);
    expect(projection.gaps).toContainEqual({
      reason: "missing_versions",
      newerVersion: 4,
      olderVersion: 2,
      missingVersions: [3],
      missingCount: 1,
    });
    expect(trace.events).toHaveLength(1);
    expect(trace.events[0].change).toBe("added");
    expect(trace.events[0].exact).toBe(false);
    expect(trace.hasGap).toBe(true);
  });

  it("reports no gap for consecutive versions", () => {
    const projection = buildRuleHistoryProjection([
      version(1, policy({ allowedDomains: ["a.example"] })),
      version(2, policy({ allowedDomains: ["a.example"] })),
    ]);

    expect(projection.gaps).toEqual([]);
    expect(projection.hasGaps).toBe(false);
  });

  it("records a removal followed by a reintroduction", () => {
    const { trace } = traceFor(
      [
        version(1, policy({ allowedTools: ["research-pro"] })),
        version(2, policy({ allowedTools: [] })),
        version(3, policy({ allowedTools: ["research-pro"] })),
      ],
      "tool",
      "research-pro",
    );

    expect(trace.events.map((event) => [event.version, event.change, event.to])).toEqual([
      [2, "removed", null],
      [3, "added", "allowed"],
    ]);
    expect(trace.firstSeenVersion).toBe(1);
    expect(trace.lastSeenVersion).toBe(3);
    expect(trace.currentPlacement).toBe("allowed");
  });

  it("moves a rule between the allowed and blocked lists", () => {
    const { trace } = traceFor(
      [
        version(1, policy({ allowedDomains: ["moving.example"] })),
        version(2, policy({ blockedDomains: ["moving.example"] })),
      ],
      "domain",
      "moving.example",
    );

    expect(trace.events).toEqual([
      {
        version: 2,
        change: "moved",
        from: "allowed",
        to: "blocked",
        exact: true,
      },
    ]);
    expect(trace.currentPlacement).toBe("blocked");
  });

  it("keeps two rule types with the same name apart", () => {
    const projection = buildRuleHistoryProjection([
      version(1, policy({ allowedDomains: ["research-pro"], allowedTools: ["research-pro"] })),
      version(2, policy({ allowedDomains: ["research-pro"], blockedTools: ["research-pro"] })),
    ]);

    const domainTrace = projection.traces.find((item) => item.key === "domain:research-pro");
    const toolTrace = projection.traces.find((item) => item.key === "tool:research-pro");

    expect(domainTrace).toBeDefined();
    expect(toolTrace).toBeDefined();
    expect(projection.traces).toHaveLength(2);

    expect(domainTrace!.events).toEqual([]);
    expect(domainTrace!.currentPlacement).toBe("allowed");

    expect(toolTrace!.events).toHaveLength(1);
    expect(toolTrace!.events[0].change).toBe("moved");
    expect(toolTrace!.currentPlacement).toBe("blocked");
  });

  it("flags history that starts after version 1", () => {
    const { trace, projection } = traceFor(
      [version(5, policy({ allowedDomains: ["late.example"] }))],
      "domain",
      "late.example",
    );

    expect(projection.gaps).toEqual([
      {
        reason: "unknown_start",
        newerVersion: 5,
        olderVersion: null,
        missingVersions: [],
        missingCount: null,
      },
    ]);
    expect(trace.hasGap).toBe(true);
    expect(trace.initialPlacement).toBe("allowed");
  });

  it("reports a saved version without policy data as a gap", () => {
    const projection = buildRuleHistoryProjection([
      version(1, policy({ allowedDomains: ["a.example"] })),
      { version: 2, updatedAt: "2026-01-02T00:00:00.000Z", policy: null },
      version(3, policy({ allowedDomains: ["a.example"] })),
    ]);

    expect(projection.gaps).toContainEqual({
      reason: "unreadable_policy",
      newerVersion: 3,
      olderVersion: 1,
      missingVersions: [2],
      missingCount: 1,
    });
    expect(projection.versions).toEqual([1, 3]);
    expect(projection.traces).toHaveLength(1);
    expect(projection.traces[0].events).toEqual([]);
    expect(projection.traces[0].hasGap).toBe(true);
  });

  it("ignores duplicate and invalid version numbers", () => {
    const projection = buildRuleHistoryProjection([
      version(2, policy({ allowedDomains: ["a.example"] })),
      version(1, policy({ allowedDomains: [] })),
      version(2, policy({ allowedDomains: ["b.example"] })),
      { version: 0, policy: policy() },
      { version: Number.NaN, policy: policy() },
    ]);

    expect(projection.versions).toEqual([1, 2]);
    expect(projection.traces.map((item) => item.value)).toEqual(["a.example"]);
  });

  it("tracks a rule that appears only in later versions", () => {
    const { trace } = traceFor(
      [
        version(1, policy({ allowedDomains: [] })),
        version(2, policy({ allowedDomains: ["new.example"] })),
      ],
      "domain",
      "new.example",
    );

    expect(trace.initialVersion).toBeNull();
    expect(trace.firstSeenVersion).toBe(2);
    expect(trace.events.map((event) => event.change)).toEqual(["added"]);
  });
});

describe("rulePlacementAtVersion", () => {
  const entries = [
    version(1, policy({ allowedDomains: ["a.example"] })),
    version(2, policy({ allowedDomains: [] })),
    version(3, policy({ blockedDomains: ["late.example", "a.example"] })),
  ];

  it("replays the placement of a rule at each saved version", () => {
    const { trace } = traceFor(entries, "domain", "a.example");

    expect(rulePlacementAtVersion(trace, 1)).toBe("allowed");
    expect(rulePlacementAtVersion(trace, 2)).toBeNull();
    expect(rulePlacementAtVersion(trace, 3)).toBe("blocked");
  });

  it("returns null before a rule appears", () => {
    const { trace } = traceFor(entries, "domain", "late.example");

    expect(rulePlacementAtVersion(trace, 2)).toBeNull();
    expect(rulePlacementAtVersion(trace, 3)).toBe("blocked");
  });
});

describe("searchRuleTraces", () => {
  const projection = buildRuleHistoryProjection([
    version(
      1,
      policy({
        allowedDomains: ["api.safe-research.ai", "wallet.example"],
        blockedTools: ["safe-research-worker"],
      }),
    ),
  ]);

  it("returns every trace for an empty query", () => {
    expect(searchRuleTraces(projection, "").length).toBe(3);
  });

  it("matches the normalized value case-insensitively", () => {
    const hits = searchRuleTraces(projection, "SAFE-RESEARCH");
    expect(hits.map((trace) => trace.key).sort()).toEqual([
      "domain:api.safe-research.ai",
      "tool:safe-research-worker",
    ]);
  });

  it("separates rule types that share a name with a prefix", () => {
    expect(searchRuleTraces(projection, "domain:safe").map((trace) => trace.key)).toEqual([
      "domain:api.safe-research.ai",
    ]);
    expect(searchRuleTraces(projection, "tool:safe").map((trace) => trace.key)).toEqual([
      "tool:safe-research-worker",
    ]);
  });

  it("returns nothing for an unknown value", () => {
    expect(searchRuleTraces(projection, "missing.example")).toEqual([]);
  });
});

describe("normalizeRuleValue", () => {
  it("normalizes domains the same way the engine does", () => {
    expect(normalizeRuleValue("domain", " HTTPS://API.Example.com./Path ")).toBe(
      "api.example.com",
    );
    expect(normalizeRuleValue("domain", "  ")).toBeNull();
    expect(normalizeRuleValue("domain", undefined)).toBeNull();
  });

  it("keeps tool case but trims whitespace", () => {
    expect(normalizeRuleValue("tool", "  Research-Pro ")).toBe("Research-Pro");
  });

  it("collects placements from a policy document", () => {
    const placements = collectRulePlacements(
      policy({
        allowedDomains: ["both.example"],
        blockedDomains: ["Both.Example"],
        allowedTools: ["run"],
      }),
    );

    expect(placements.get("domain:both.example")).toBe("both");
    expect(placements.get("tool:run")).toBe("allowed");
  });
});
