import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Index-addressed hook storage, same approach as the other component tests in
// this repository. The timeline only uses useState/useRef, so the component can
// be called directly and its returned tree inspected without a DOM.
let hookIndex = 0;
let refIndex = 0;
const states: unknown[] = [];
const setters: Array<(value: unknown) => void> = [];
const refs: Array<{ current: unknown }> = [];

vi.mock("react", async () => {
  const original = await vi.importActual<typeof import("react")>("react");
  return {
    ...original,
    useCallback: (cb: unknown) => cb,
    useEffect: () => {},
    useState: (initialValue: unknown) => {
      const index = hookIndex;
      hookIndex += 1;
      if (states.length <= index) {
        const value = typeof initialValue === "function" ? (initialValue as () => unknown)() : initialValue;
        states.push(value);
        setters.push((next: unknown) => {
          states[index] = typeof next === "function" ? (next as (prev: unknown) => unknown)(states[index]) : next;
        });
      }
      return [states[index], setters[index]];
    },
    useRef: (initialValue: unknown) => {
      const index = refIndex;
      refIndex += 1;
      if (refs.length <= index) {
        refs.push({ current: initialValue });
      }
      return refs[index];
    },
  };
});

import { ActivityTimeline } from "@/components/activity-timeline";
import type { AuditEntry } from "@/lib/types/domain";

type TreeNode = { type?: unknown; props?: Record<string, unknown> };

type ControlElement = {
  type: (props: Record<string, unknown>) => unknown;
  props: Record<string, unknown>;
};

const baseEntry: AuditEntry = {
  id: "entry-a",
  timestamp: "2026-01-15T12:30:00.000Z",
  action: {
    id: "action-1",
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

const ENTRY_A: AuditEntry = { ...baseEntry, id: "entry-a", stellarTxHash: "a".repeat(64) };
const ENTRY_B: AuditEntry = { ...baseEntry, id: "entry-b", stellarTxHash: "b".repeat(64) };
const ENTRY_WITHOUT_HASH: AuditEntry = { ...baseEntry, id: "entry-no-hash" };

const fetchMock = vi.fn();

beforeEach(() => {
  states.length = 0;
  setters.length = 0;
  refs.length = 0;
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function render(entries: AuditEntry[], compact = false) {
  hookIndex = 0;
  refIndex = 0;
  return ActivityTimeline({ entries, compact }) as unknown;
}

function treeText(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(treeText).join("");
  if (node && typeof node === "object" && "props" in node) {
    return treeText((node as TreeNode).props?.children);
  }
  return "";
}

function collectControls(node: unknown, found: ControlElement[] = []): ControlElement[] {
  if (Array.isArray(node)) {
    for (const child of node) collectControls(child, found);
    return found;
  }
  if (node && typeof node === "object" && "props" in node) {
    const element = node as TreeNode;
    const props = element.props ?? {};
    if (typeof element.type === "function" && props.entry && typeof props.onCheck === "function") {
      found.push(element as unknown as ControlElement);
      return found;
    }
    collectControls(props.children, found);
  }
  return found;
}

function findElement(
  node: unknown,
  predicate: (props: Record<string, unknown>) => boolean,
): TreeNode | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return undefined;
  }
  if (node && typeof node === "object" && "props" in node) {
    const element = node as TreeNode;
    const props = element.props ?? {};
    if (predicate(props)) return element;
    return findElement(props.children, predicate);
  }
  return undefined;
}

function controlFor(tree: unknown, entryId: string) {
  const control = collectControls(tree).find(
    (candidate) => (candidate.props.entry as AuditEntry).id === entryId,
  );
  if (!control) return undefined;
  return { element: control, content: control.type(control.props) };
}

function statusFor(tree: unknown, entryId: string) {
  const control = controlFor(tree, entryId);
  if (!control) return undefined;
  return findElement(control.content, (props) => typeof props["data-status"] === "string");
}

function controlText(tree: unknown, entryId: string) {
  const control = controlFor(tree, entryId);
  if (!control) return "";
  return treeText(control.content);
}

function buttonFor(tree: unknown, entryId: string) {
  const control = controlFor(tree, entryId);
  if (!control) return undefined;
  return findElement(control.content, (props) => props["data-action"] === "check-transaction-status");
}

function check(tree: unknown, entry: AuditEntry) {
  const control = controlFor(tree, entry.id);
  if (!control) throw new Error(`No reconciliation control for ${entry.id}`);
  return (control.element.props.onCheck as (target: AuditEntry) => Promise<void>)(entry);
}

describe("ActivityTimeline reconciliation", () => {
  it("skips entries without a transaction reference", () => {
    const tree = render([ENTRY_WITHOUT_HASH]);

    expect(controlFor(tree, "entry-no-hash")).toBeUndefined();
    expect(collectControls(tree)).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows a confirmed status after an on-demand check", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ status: "confirmed", ledger: 42 }),
    });

    const tree = render([ENTRY_A]);
    expect(controlText(tree, "entry-a")).toContain("Check Testnet status");

    await check(tree, ENTRY_A);

    const updated = render([ENTRY_A]);
    expect(controlText(updated, "entry-a")).toContain("Confirmed on Testnet");
    expect(controlText(updated, "entry-a")).toContain("ledger 42");
    expect(statusFor(updated, "entry-a")?.props?.["data-status"]).toBe("confirmed");

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/stellar/transaction-status?auditEntryId=entry-a");
    expect((init as RequestInit).method).toBe("GET");
  });

  it("refreshes on demand and replaces the previous status", async () => {
    fetchMock
      .mockResolvedValueOnce({ ok: true, json: async () => ({ status: "confirmed" }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ status: "not_found" }) });

    const tree = render([ENTRY_A]);
    await check(tree, ENTRY_A);

    const afterFirst = render([ENTRY_A]);
    expect(controlText(afterFirst, "entry-a")).toContain("Confirmed on Testnet");
    expect(controlText(afterFirst, "entry-a")).toContain("Refresh status");

    await check(afterFirst, ENTRY_A);

    const afterRefresh = render([ENTRY_A]);
    expect(controlText(afterRefresh, "entry-a")).toContain("Not found on Testnet");
    expect(statusFor(afterRefresh, "entry-a")?.props?.["data-status"]).toBe("not_found");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shows a loading state and then an unavailable state for a failed check", async () => {
    let resolveRequest!: (value: unknown) => void;
    fetchMock.mockImplementation(
      () => new Promise((resolve) => {
        resolveRequest = resolve;
      }),
    );

    const tree = render([ENTRY_A]);
    const pending = check(tree, ENTRY_A);

    const loading = render([ENTRY_A]);
    expect(controlText(loading, "entry-a")).toContain("Checking Testnet…");
    expect(buttonFor(loading, "entry-a")?.props?.disabled).toBe(true);

    resolveRequest({ ok: false, json: async () => ({ status: "confirmed" }) });
    await pending;

    const settled = render([ENTRY_A]);
    expect(controlText(settled, "entry-a")).toContain("Testnet status unavailable");
    expect(statusFor(settled, "entry-a")?.props?.["data-status"]).toBe("unavailable");
    expect(buttonFor(settled, "entry-a")?.props?.disabled).toBe(false);
  });

  it("reports temporary unavailability when the request itself fails", async () => {
    fetchMock.mockRejectedValue(new TypeError("network down"));

    const tree = render([ENTRY_A]);
    await check(tree, ENTRY_A);

    const updated = render([ENTRY_A]);
    expect(controlText(updated, "entry-a")).toContain("Testnet status unavailable");
    expect(statusFor(updated, "entry-a")?.props?.["data-status"]).toBe("unavailable");
  });

  it("keeps each lookup result on its own entry", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const entryId = new URL(url, "http://localhost").searchParams.get("auditEntryId");
      return entryId === "entry-a"
        ? { ok: true, json: async () => ({ status: "confirmed", ledger: 5 }) }
        : { ok: true, json: async () => ({ status: "unsuccessful" }) };
    });

    await check(render([ENTRY_A, ENTRY_B]), ENTRY_A);
    await check(render([ENTRY_A, ENTRY_B]), ENTRY_B);

    const tree = render([ENTRY_A, ENTRY_B]);
    expect(statusFor(tree, "entry-a")?.props?.["data-status"]).toBe("confirmed");
    expect(statusFor(tree, "entry-b")?.props?.["data-status"]).toBe("unsuccessful");
  });

  it("discards a late response after another row has been selected", async () => {
    const pendingResponses = new Map<string, (value: unknown) => void>();
    const signals = new Map<string, AbortSignal>();
    fetchMock.mockImplementation((url: string, init: RequestInit) => {
      const entryId = new URL(url, "http://localhost").searchParams.get("auditEntryId") ?? "unknown";
      signals.set(entryId, init.signal as AbortSignal);
      return new Promise((resolve) => {
        pendingResponses.set(entryId, resolve);
      });
    });

    const first = check(render([ENTRY_A, ENTRY_B]), ENTRY_A);
    const second = check(render([ENTRY_A, ENTRY_B]), ENTRY_B);

    // The superseded lookup is cancelled, not left running.
    expect(signals.get("entry-a")?.aborted).toBe(true);

    pendingResponses.get("entry-b")!({ ok: true, json: async () => ({ status: "confirmed" }) });
    await second;

    pendingResponses.get("entry-a")!({ ok: true, json: async () => ({ status: "unsuccessful" }) });
    await first;

    const tree = render([ENTRY_A, ENTRY_B]);
    expect(statusFor(tree, "entry-b")?.props?.["data-status"]).toBe("confirmed");
    expect(statusFor(tree, "entry-a")).toBeUndefined();
    expect(controlText(tree, "entry-a")).not.toContain("Failed on Testnet");
  });

  it("never calls a payment submission endpoint while reconciling", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ status: "confirmed" }) });

    await check(render([ENTRY_A]), ENTRY_A);

    expect(fetchMock).toHaveBeenCalled();
    for (const [url, init] of fetchMock.mock.calls) {
      expect(String(url)).toMatch(/^\/api\/stellar\/transaction-status\?auditEntryId=/);
      expect((init as RequestInit).method).toBe("GET");
    }
  });
});
