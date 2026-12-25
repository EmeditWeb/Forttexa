import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as React from "react";

import type { AnalyzerAvailabilitySummary } from "@/lib/ops/analyzer-availability";

const fetchMock = vi.fn();
global.fetch = fetchMock;

const mockIntervals: Array<{ fn: () => void; delay: number }> = [];
const mockClearInterval = vi.fn();
const mockSetInterval = vi.fn().mockImplementation((fn: () => void, delay: number) => {
  mockIntervals.push({ fn, delay });
  return mockIntervals.length;
});

vi.stubGlobal("setInterval", mockSetInterval);
vi.stubGlobal("clearInterval", mockClearInterval);
vi.stubGlobal("window", {
  setInterval: (fn: () => void, delay: number) => mockSetInterval(fn, delay),
  clearInterval: (id: number) => mockClearInterval(id),
});

vi.mock("lucide-react", () => ({
  AlertTriangle: () => null,
  CheckCircle2: () => null,
  Clock3: () => null,
  Database: () => null,
  HelpCircle: () => null,
  Shield: () => null,
  ShieldAlert: () => null,
  ShieldCheck: () => null,
  ShieldOff: () => null,
}));

vi.mock("recharts", () => ({
  ResponsiveContainer: ({ children }: { children: React.ReactNode }) => children,
  LineChart: ({ children }: { children: React.ReactNode }) => children,
  Line: () => null,
  XAxis: () => null,
  YAxis: () => null,
  Tooltip: () => null,
}));

let hookIndex = 0;
const states: unknown[] = [];
const setters: Array<(val: unknown) => void> = [];
let mockEffectCb: (() => void) | null = null;

vi.mock("react", async () => {
  const original = await vi.importActual<typeof import("react")>("react");
  return {
    ...original,
    useState: (initialValue: unknown) => {
      const currentIndex = hookIndex;
      hookIndex++;
      if (states.length <= currentIndex) {
        const value = typeof initialValue === "function" ? (initialValue as () => unknown)() : initialValue;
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
    useEffect: (effect: () => void) => {
      mockEffectCb = effect;
    },
    useMemo: (factory: () => unknown) => factory(),
  };
});

import { OpsDashboard } from "./ops-dashboard";

function buildSummary(total: number): AnalyzerAvailabilitySummary {
  return {
    windowMinutes: 60,
    bucketMinutes: 10,
    bucketCount: 6,
    start: "2026-01-01T00:00:00.000Z",
    end: "2026-01-01T01:00:00.000Z",
    generatedAt: "2026-01-01T01:00:00.000Z",
    totals: { healthy: total, degraded: 0, unknown: 0, total },
    buckets: Array.from({ length: 6 }, (_, index) => ({
      start: `2026-01-01T00:${String(index * 10).padStart(2, "0")}:00.000Z`,
      end: `2026-01-01T00:${String(index * 10 + 10).padStart(2, "0")}:00.000Z`,
      healthy: index === 0 ? total : 0,
      degraded: 0,
      unknown: 0,
      total: index === 0 ? total : 0,
    })),
  };
}

async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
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

function renderDashboard() {
  hookIndex = 0;
  return OpsDashboard({}) as unknown as Tree;
}

describe("OpsDashboard analyzer availability (#95)", () => {
  let failAnalyzer = false;
  let analyzerTotal = 3;
  const analyzerRequests: string[] = [];

  beforeEach(() => {
    hookIndex = 0;
    states.length = 0;
    setters.length = 0;
    mockIntervals.length = 0;
    mockEffectCb = null;
    fetchMock.mockReset();
    failAnalyzer = false;
    analyzerTotal = 3;
    analyzerRequests.length = 0;

    fetchMock.mockImplementation((url: string) => {
      if (url.includes("/api/audit/analyzer-availability")) {
        analyzerRequests.push(url);
        if (failAnalyzer) {
          return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: "boom" }) });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ summary: buildSummary(analyzerTotal) }),
        });
      }
      if (url.includes("/api/health")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            service: "fortexa",
            timestamp: "2026-01-01T01:00:00Z",
            env: {},
            blocklist: { configured: true, lastRefreshAt: null, domainCount: 0, lastError: null },
            dependencies: {},
          }),
        });
      }
      if (url.includes("/api/metrics")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            service: "fortexa",
            timestamp: "2026-01-01T01:00:00Z",
            totals: { totalCount: 0, errorCount: 0, errorRate: 0 },
            routes: [],
          }),
        });
      }
      if (url.includes("/api/audit/export")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ scope: "all", exportedBy: "ops", entriesByUser: {} }),
        });
      }
      if (url.includes("/api/audit/integrity")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            valid: true,
            checkedEntries: 0,
            legacyEntries: 0,
            firstBrokenEntryId: null,
            reason: null,
            scope: "all",
            timestamp: "2026-01-01T01:00:00Z",
          }),
        });
      }
      return Promise.reject(new Error(`Unexpected ${url}`));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders equal buckets including explicit empty buckets and a window selector", async () => {
    renderDashboard();
    expect(mockEffectCb).not.toBeNull();
    mockEffectCb!();
    await flush();

    const summary = states[11] as AnalyzerAvailabilitySummary | null;
    expect(summary).not.toBeNull();
    expect(summary!.buckets).toHaveLength(6);
    expect(summary!.buckets[4]!.total).toBe(0);
    expect(analyzerRequests[0]).toContain("window=60");

    const tree = renderDashboard();
    expect(findByTestId(tree, "analyzer-availability-table")).toBeDefined();
    expect(findByTestId(tree, "analyzer-bucket-4")).toBeDefined();
    const select = findByTestId(tree, "analyzer-window-select");
    expect(select?.props?.value).toBe(60);
  });

  it("refetches when the window selector changes", async () => {
    renderDashboard();
    mockEffectCb!();
    await flush();

    const select = findByTestId(renderDashboard(), "analyzer-window-select");
    const onChange = select!.props!.onChange as (event: { target: { value: string } }) => void;
    onChange({ target: { value: "360" } });
    await flush();

    expect(states[14]).toBe(360);
    expect(analyzerRequests.at(-1)).toContain("window=360");
  });

  it("keeps the previous summary when a refresh fails and retries independently", async () => {
    renderDashboard();
    mockEffectCb!();
    await flush();
    const firstSummary = states[11];
    expect(firstSummary).not.toBeNull();

    const retry = findByTestId(renderDashboard(), "analyzer-retry");
    expect(retry).toBeDefined();

    failAnalyzer = true;
    (retry!.props!.onClick as () => void)();
    await flush();

    expect(states[11]).toBe(firstSummary);
    expect(states[12]).toBe("Failed to load analyzer availability.");
    // The failed refresh did not break the rest of the dashboard error state.
    expect(states[5]).toBeNull();

    failAnalyzer = false;
    analyzerTotal = 7;
    const retryAgain = findByTestId(renderDashboard(), "analyzer-retry");
    (retryAgain!.props!.onClick as () => void)();
    await flush();

    expect(states[12]).toBeNull();
    expect((states[11] as AnalyzerAvailabilitySummary).totals.total).toBe(7);
  });
});
