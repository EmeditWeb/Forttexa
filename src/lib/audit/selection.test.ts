import { describe, expect, it, vi } from "vitest";

import {
  AUDIT_SELECTION_PARAM,
  applyAuditSelectionToSearch,
  applyAuditSelectionToUrl,
  createAuditSelectionLoader,
  parseAuditSelection,
} from "@/lib/audit/selection";
import type { AuditEntry } from "@/lib/types/domain";

function entry(id: string): AuditEntry {
  return {
    id,
    timestamp: "2026-01-15T12:30:00.000Z",
    action: {
      id: `action-${id}`,
      name: "Research payout",
      kind: "api_payment",
      target: "api.example.com",
      domain: "api.example.com",
      amountXLM: 12,
    },
    decision: "APPROVE",
    explanation: "Within the daily cap.",
    triggeredPolicies: [],
    riskFindings: [],
  };
}

/** Minimal browser-history model: push truncates forward entries, back/forward move the cursor. */
function createHistory(initialUrl: string) {
  let stack = [initialUrl];
  let index = 0;

  return {
    get url() {
      return stack[index];
    },
    get search() {
      return new URL(stack[index], "http://fortexa.local").search;
    },
    push(url: string) {
      stack = [...stack.slice(0, index + 1), url];
      index = stack.length - 1;
    },
    back() {
      if (index > 0) index -= 1;
    },
    forward() {
      if (index < stack.length - 1) index += 1;
    },
  };
}

describe("parseAuditSelection", () => {
  it("reads a deep-linked entry id", () => {
    expect(parseAuditSelection("?entry=audit-1")).toBe("audit-1");
    expect(parseAuditSelection("entry=audit-1&decision=BLOCK")).toBe("audit-1");
  });

  it("returns null when no selection is present", () => {
    expect(parseAuditSelection("")).toBeNull();
    expect(parseAuditSelection("?decision=BLOCK")).toBeNull();
    expect(parseAuditSelection("?entry=")).toBeNull();
    expect(parseAuditSelection("?entry=%20%20")).toBeNull();
  });

  it("rejects structurally impossible ids instead of forwarding them", () => {
    expect(parseAuditSelection(`?entry=${"a".repeat(129)}`)).toBeNull();
    expect(parseAuditSelection("?entry=../../etc/passwd")).toBeNull();
  });
});

describe("applyAuditSelectionToSearch / applyAuditSelectionToUrl", () => {
  it("preserves activity-list filters while adding the selection", () => {
    const next = applyAuditSelectionToUrl(
      "/activity?tab=activity&decision=BLOCK&domain=malicious.example.com&actionId=evt_1",
      "audit-1"
    );
    const params = new URL(next, "http://fortexa.local").searchParams;

    expect(params.get(AUDIT_SELECTION_PARAM)).toBe("audit-1");
    expect(params.get("tab")).toBe("activity");
    expect(params.get("decision")).toBe("BLOCK");
    expect(params.get("domain")).toBe("malicious.example.com");
    expect(params.get("actionId")).toBe("evt_1");
  });

  it("removes only the selection parameter when closing", () => {
    const search = applyAuditSelectionToSearch("?entry=audit-1&decision=WARN", null);

    expect(search).toBe("?decision=WARN");
  });

  it("keeps the path and hash intact", () => {
    const next = applyAuditSelectionToUrl("/activity?decision=APPROVE#timeline", "audit-9");
    const parsed = new URL(next, "http://fortexa.local");

    expect(parsed.pathname).toBe("/activity");
    expect(parsed.hash).toBe("#timeline");
    expect(parsed.searchParams.get(AUDIT_SELECTION_PARAM)).toBe("audit-9");
  });

  it("produces a bare query string when the selection is the only parameter", () => {
    expect(applyAuditSelectionToSearch("", "audit-1")).toBe("?entry=audit-1");
    expect(applyAuditSelectionToSearch("?entry=audit-1", null)).toBe("");
  });
});

describe("createAuditSelectionLoader", () => {
  it("resolves a direct link to a ready state", async () => {
    const loader = createAuditSelectionLoader(async (id) => entry(id));

    await expect(loader.load("audit-1")).resolves.toMatchObject({
      stale: false,
      state: { status: "ready", entryId: "audit-1" },
    });
  });

  it("treats a deleted or inaccessible record as missing", async () => {
    const loader = createAuditSelectionLoader(async () => null);

    await expect(loader.load("audit-1")).resolves.toEqual({
      stale: false,
      state: { status: "missing", entryId: "audit-1" },
    });
  });

  it("treats a failed lookup the same as a missing record", async () => {
    const loader = createAuditSelectionLoader(async () => {
      throw new Error("403");
    });

    await expect(loader.load("audit-1")).resolves.toEqual({
      stale: false,
      state: { status: "missing", entryId: "audit-1" },
    });
  });

  it("returns idle for an empty selection without calling the fetcher", async () => {
    const fetchEntry = vi.fn(async (id: string) => entry(id));
    const loader = createAuditSelectionLoader(fetchEntry);

    await expect(loader.load(null)).resolves.toEqual({
      stale: false,
      state: { status: "idle" },
    });
    expect(fetchEntry).not.toHaveBeenCalled();
  });

  it("discards a late response when a newer selection wins", async () => {
    let resolveSlow!: (value: AuditEntry | null) => void;
    const fetchEntry = vi.fn((id: string) => {
      if (id === "slow") {
        return new Promise<AuditEntry | null>((resolve) => {
          resolveSlow = resolve;
        });
      }
      return Promise.resolve(entry(id));
    });

    const loader = createAuditSelectionLoader(fetchEntry);
    const slow = loader.load("slow");
    const fast = await loader.load("fast");

    resolveSlow(entry("slow"));

    await expect(slow).resolves.toEqual({ stale: true });
    expect(fast).toEqual({
      stale: false,
      state: { status: "ready", entryId: "fast", entry: entry("fast") },
    });
  });

  it("discards an earlier fast response that resolves after a newer selection started", async () => {
    let resolveSlow!: (value: AuditEntry | null) => void;
    const loader = createAuditSelectionLoader((id) => {
      if (id === "slow") {
        return new Promise<AuditEntry | null>((resolve) => {
          resolveSlow = resolve;
        });
      }
      return Promise.resolve(entry(id));
    });

    const first = loader.load("fast");
    const second = loader.load("slow");

    await expect(first).resolves.toEqual({ stale: true });

    resolveSlow(entry("slow"));
    await expect(second).resolves.toMatchObject({
      stale: false,
      state: { status: "ready", entryId: "slow" },
    });
  });

  it("marks an in-flight load stale when cancelled", async () => {
    let resolvePending!: (value: AuditEntry | null) => void;
    const loader = createAuditSelectionLoader(
      () =>
        new Promise<AuditEntry | null>((resolve) => {
          resolvePending = resolve;
        })
    );

    const pending = loader.load("audit-1");
    loader.cancel();
    resolvePending(entry("audit-1"));

    await expect(pending).resolves.toEqual({ stale: true });
  });
});

describe("browser history navigation", () => {
  it("keeps the selection in sync through push, back, and forward", async () => {
    const history = createHistory("/activity?decision=BLOCK");
    const loader = createAuditSelectionLoader(async (id) => entry(id));

    history.push(applyAuditSelectionToUrl(history.url, "audit-1"));
    await expect(loader.load(parseAuditSelection(history.search))).resolves.toMatchObject({
      stale: false,
      state: { status: "ready", entryId: "audit-1" },
    });

    history.back();
    expect(history.search).toContain("decision=BLOCK");
    await expect(loader.load(parseAuditSelection(history.search))).resolves.toEqual({
      stale: false,
      state: { status: "idle" },
    });

    history.forward();
    await expect(loader.load(parseAuditSelection(history.search))).resolves.toMatchObject({
      stale: false,
      state: { status: "ready", entryId: "audit-1" },
    });
  });
});
