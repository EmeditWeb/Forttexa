import { describe, expect, it, vi, beforeEach } from "vitest";

const fetchMock = vi.fn();
global.fetch = fetchMock;

let hookIndex = 0;
let refIndex = 0;
const states: unknown[] = [];
const setters: Array<(value: unknown) => void> = [];
const refs: Array<{ current: unknown }> = [];
let mockEffectCb: (() => void) | null = null;

vi.mock("react", async () => {
  const original = await vi.importActual<typeof import("react")>("react");
  return {
    ...original,
    useCallback: (cb: unknown) => cb,
    useState: (initialValue: unknown) => {
      const currentIndex = hookIndex;
      hookIndex++;
      if (states.length <= currentIndex) {
        const value =
          typeof initialValue === "function" ? (initialValue as () => unknown)() : initialValue;
        states.push(value);
        setters.push((newValue: unknown) => {
          if (typeof newValue === "function") {
            states[currentIndex] = (newValue as (prev: unknown) => unknown)(states[currentIndex]);
          } else {
            states[currentIndex] = newValue;
          }
        });
      }
      return [states[currentIndex], setters[currentIndex]];
    },
    useRef: (initialValue: unknown) => {
      const currentIndex = refIndex;
      refIndex++;
      if (refs.length <= currentIndex) {
        refs.push({ current: initialValue });
      }
      return refs[currentIndex];
    },
    useEffect: (effect: () => void) => {
      mockEffectCb = effect;
    },
  };
});

vi.mock("lucide-react", () => ({
  Clock4: () => null,
  ScrollText: () => null,
}));

vi.mock("@/components/decision-badge", () => ({
  DecisionBadge: () => null,
}));

import { ActivityTimeline } from "@/components/activity-timeline";
import { compareAuditEntries } from "@/lib/audit/compare";
import type { AuditEntry } from "@/lib/types/domain";

function makeEntry(id: string, decision: AuditEntry["decision"] = "APPROVE"): AuditEntry {
  return {
    id,
    timestamp: "2026-01-01T00:00:00.000Z",
    action: {
      id: `action-${id}`,
      name: `Action ${id}`,
      kind: "api_payment",
      target: "research-pro:query",
      domain: "api.safe-research.ai",
      amountXLM: 5,
      tool: "research-pro",
    },
    decision,
    explanation: "fixture",
    triggeredPolicies: ["RULE_A"],
    riskFindings: [],
    analyzerStatus: { isDegraded: false, blocklistStatus: "success" },
  };
}

type Tree = { props?: Record<string, unknown> };

function findByTestId(node: unknown, testId: string): Tree | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findByTestId(child, testId);
      if (hit) return hit;
    }
    return undefined;
  }
  if (node && typeof node === "object" && "props" in (node as Tree)) {
    const tree = node as Tree;
    if (tree.props?.["data-testid"] === testId) return tree;
    return findByTestId(tree.props?.children, testId);
  }
  return undefined;
}

function treeText(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(treeText).join("");
  if (node && typeof node === "object" && "props" in (node as Tree)) {
    return treeText((node as Tree).props?.children);
  }
  return "";
}

function renderTimeline(entries: AuditEntry[]) {
  hookIndex = 0;
  return ActivityTimeline({ entries }) as unknown as Tree;
}

async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("ActivityTimeline decision comparison (#93)", () => {
  beforeEach(() => {
    hookIndex = 0;
    refIndex = 0;
    states.length = 0;
    setters.length = 0;
    refs.length = 0;
    mockEffectCb = null;
    fetchMock.mockReset();
  });

  it("loads both selected records and preserves the first selection across entries changes", async () => {
    const first = makeEntry("entry-1", "APPROVE");
    const second = makeEntry("entry-2", "BLOCK");
    const comparison = compareAuditEntries({ first, second });
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => comparison,
    });

    renderTimeline([first, second]);
    const tree = renderTimeline([first, second]);
    const firstSelect = findByTestId(tree, "comparison-first-select")!;
    (firstSelect.props!.onChange as (event: { target: { value: string } }) => void)({
      target: { value: "entry-1" },
    });

    const treeAfterFirst = renderTimeline([first, second]);
    const secondSelect = findByTestId(treeAfterFirst, "comparison-second-select")!;
    (secondSelect.props!.onChange as (event: { target: { value: string } }) => void)({
      target: { value: "entry-2" },
    });

    // Re-render so the captured effect sees both selections.
    renderTimeline([first, second]);
    expect(mockEffectCb).not.toBeNull();
    mockEffectCb!();
    await flush();

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/api/audit/compare?first=entry-1&second=entry-2"),
      expect.objectContaining({ cache: "no-store" }),
    );
    expect((states[2] as { first: { id: string }; second: { id: string } }).first.id).toBe("entry-1");
    expect((states[2] as { second: { id: string } }).second.id).toBe("entry-2");

    // Simulate a page change: new entries arrive and the first selection stays.
    const pageTwo = [makeEntry("entry-3"), makeEntry("entry-4")];
    const treeAfterPageChange = renderTimeline(pageTwo);
    expect(states[0]).toBe("entry-1");
    const keptFirstSelect = findByTestId(treeAfterPageChange, "comparison-first-select")!;
    expect(keptFirstSelect.props!.value).toBe("entry-1");
    expect(treeText(treeAfterPageChange)).toContain("(kept selection)");
  });
});
