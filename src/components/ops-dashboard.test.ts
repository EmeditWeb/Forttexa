import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const fetchMock = vi.fn();
// Mock global.fetch
global.fetch = fetchMock;

// Mock window/global interval/clear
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

// Mock lucide-react to avoid importing SVG logic
vi.mock("lucide-react", () => {
  return {
  AlertTriangle: () => null,
  CheckCircle2: () => null,
  Clock3: () => null,
  Database: () => null,
  HelpCircle: () => null,
  Shield: () => null,
  ShieldAlert: () => null,
  ShieldCheck: () => null,
  ShieldOff: () => null,
  };
});

// Mock recharts
vi.mock("recharts", () => {
  return {
    ResponsiveContainer: ({ children }: { children: React.ReactNode }) => children,
    LineChart: ({ children }: { children: React.ReactNode }) => children,
    Line: () => null,
    XAxis: () => null,
    YAxis: () => null,
    Tooltip: () => null,
  };
});

// Setup mock state storage
let hookIndex = 0;
const states: unknown[] = [];
const setters: Array<(val: unknown) => void> = [];
let mockEffectCb: (() => void) | null = null;

// Mock React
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
            states[currentIndex] = newValue(states[currentIndex]);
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

// Import component AFTER mocking React and other dependencies
import { OpsDashboard } from "./ops-dashboard";

async function flushPromises() {
  await vi.advanceTimersByTimeAsync(50);
}

type HealthState = { ok: boolean; timestamp: string; env: Record<string, boolean>; blocklist: Record<string, unknown> } | null;
type MetricsState = { timestamp?: string | null; totals: { totalCount: number; errorCount: number; errorRate: number }; routes: unknown[] } | null;
type AuditCountState = { count: number; timestamp: string } | null;

describe("OpsDashboard metrics collection time", () => {
  beforeEach(() => {
    hookIndex = 0;
    states.length = 0;
    setters.length = 0;
    mockIntervals.length = 0;
    mockEffectCb = null;
    fetchMock.mockReset();
    mockSetInterval.mockClear();
    mockClearInterval.mockClear();

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-29T23:56:21.000Z"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const getHealth = () => states[0] as HealthState;
  const getMetrics = () => states[1] as MetricsState;
  const getTxCount = () => states[3] as AuditCountState;
  const getError = () => states[5] as string | null;
  const getLoading = () => states[6] as boolean;
  const getTxLoading = () => states[7] as boolean;

  function setupSuccessfulFetch(countRequestFails = false) {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes("/api/health")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              ok: true,
              service: "fortexa",
              timestamp: "2026-06-29T23:56:21Z",
              env: { hasGroqKey: true, hasAuthSecret: true, hasHorizonUrl: true },
              blocklist: { configured: true, lastRefreshAt: "2026-06-29T23:00:00Z", domainCount: 42, lastError: null },
              dependencies: { storage: "healthy", horizon: "healthy", blocklist: "healthy", groq: "healthy" },
            }),
        });
      }
      if (url.includes("/api/metrics")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              service: "fortexa",
              timestamp: "2026-06-29T23:56:21Z",
              totals: { totalCount: 10, errorCount: 0, errorRate: 0 },
              routes: [],
            }),
        });
      }
      if (url.includes("/api/audit/count")) {
        return Promise.resolve({
          ok: !countRequestFails,
          status: countRequestFails ? 500 : 200,
          json: () =>
            Promise.resolve(
              countRequestFails
                ? {}
                : { count: 1, timestamp: "2026-06-29T23:56:21Z" },
            ),
        });
      }
      if (url.includes("/api/audit/integrity")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              valid: true,
              checkedEntries: 0,
              legacyEntries: 0,
              firstBrokenEntryId: null,
              reason: null,
              scope: "all",
              timestamp: "2026-06-29T23:56:21Z",
            }),
        });
      }
      return Promise.reject(new Error("Not found"));
    });
  }

  function setupFailedFetch() {
    fetchMock.mockImplementation((url: string) => {
      if (url.includes("/api/health") || url.includes("/api/metrics") || url.includes("/api/audit/count")) {
        return Promise.resolve({
          ok: false,
          status: 500,
        });
      }
      return Promise.reject(new Error("Internal Server Error"));
    });
  }

  it("should start without a collection timestamp before the first refresh", () => {
    setupSuccessfulFetch();

    hookIndex = 0;
    OpsDashboard({});

    expect(getMetrics()).toBeNull();
  });

  it("should use the timestamp provided by the metrics response", async () => {
    setupSuccessfulFetch();

    hookIndex = 0;
    OpsDashboard({});

    expect(mockEffectCb).not.toBeNull();
    mockEffectCb!();
    await flushPromises();

    expect(getLoading()).toBe(false);
    expect(getError()).toBeNull();
    expect(getMetrics()?.timestamp).toBe("2026-06-29T23:56:21Z");
    expect(getHealth()).not.toBeNull();
    expect(getHealth()!.ok).toBe(true);
    expect(getMetrics()).not.toBeNull();
    expect(getMetrics()!.totals.totalCount).toBe(10);
  });

  it("should retain the server collection time across successful refreshes", async () => {
    setupSuccessfulFetch();

    hookIndex = 0;
    OpsDashboard({});

    expect(mockEffectCb).not.toBeNull();
    mockEffectCb!();
    await flushPromises();
    expect(getMetrics()?.timestamp).toBe("2026-06-29T23:56:21Z");

    vi.setSystemTime(new Date("2026-06-29T23:56:30.000Z"));
    expect(mockIntervals.length).toBe(1);
    mockIntervals[0].fn();
    await flushPromises();

    expect(getMetrics()?.timestamp).toBe("2026-06-29T23:56:21Z");
    expect(getError()).toBeNull();
  });

  it("should preserve the previous collection time if a refresh fails", async () => {
    setupSuccessfulFetch();

    hookIndex = 0;
    OpsDashboard({});

    expect(mockEffectCb).not.toBeNull();
    mockEffectCb!();
    await flushPromises();
    expect(getMetrics()?.timestamp).toBe("2026-06-29T23:56:21Z");

    setupFailedFetch();
    vi.setSystemTime(new Date("2026-06-29T23:56:45.000Z"));
    expect(mockIntervals.length).toBe(1);
    mockIntervals[0].fn();
    await flushPromises();

    expect(getMetrics()?.timestamp).toBe("2026-06-29T23:56:21Z");
    expect(getError()).toBe("Failed to fetch ops telemetry.");
  });

  it("should use the count endpoint and show unavailable instead of zero after a failed count refresh", async () => {
    setupSuccessfulFetch();

    hookIndex = 0;
    OpsDashboard({});
    expect(mockEffectCb).not.toBeNull();
    mockEffectCb!();
    await flushPromises();

    expect(getTxCount()?.count).toBe(1);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/audit/export"))).toBe(false);

    setupSuccessfulFetch(true);
    mockIntervals[0].fn();
    await flushPromises();

    expect(getTxCount()).toBeNull();
    expect(getTxLoading()).toBe(false);
  });

  it("should keep existing dashboard behavior unchanged", async () => {
    setupSuccessfulFetch();

    hookIndex = 0;
    OpsDashboard({});

    expect(mockEffectCb).not.toBeNull();
    mockEffectCb!();
    await flushPromises();

    expect(getHealth()).not.toBeNull();
    expect(getHealth()!.ok).toBe(true);
    expect(getMetrics()).not.toBeNull();
    expect(getMetrics()!.totals.totalCount).toBe(10);
    expect(getTxCount()?.count).toBe(1);
    expect(getTxLoading()).toBe(false);
  });

  describe("counter rates", () => {
    const rateRows = () => {
      hookIndex = 0;
      const markup = renderToStaticMarkup(OpsDashboard({}));
      const body = markup.slice(markup.indexOf("<tbody>"), markup.indexOf("</tbody>"));
      return body
        .split("<tr")
        .slice(1)
        .map((row) => [...row.matchAll(/<td[^>]*>([^<]*)<\/td>/g)].map((cell) => cell[1]));
    };

    /** One poll: `allow` is the counter value, null is a failed metrics request. */
    async function poll(seconds: number, allow: number | null, healthOk = true) {
      fetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/api/metrics")) {
          return {
            ok: allow !== null,
            json: async () => ({
              timestamp: new Date(Date.parse("2026-06-29T23:56:21.000Z") + seconds * 1000).toISOString(),
              totals: { totalCount: 1, errorCount: 0, errorRate: 0 },
              counters: { allow, deny: 0, rateLimit: 0, submitFailures: 0 },
              routes: [],
            }),
          };
        }
        if (url.includes("/api/health")) {
          return { ok: healthOk, json: async () => ({ ok: true, blocklist: { configured: false } }) };
        }
        return { ok: false };
      });

      if (mockIntervals.length === 0) mockEffectCb!();
      else mockIntervals[0].fn();
      await flushPromises();
    }

    it("shows rates, a restart, an outage and the recovery, newest first", async () => {
      OpsDashboard({});
      await poll(0, 10);
      await poll(10, 30);
      await poll(18, 4);
      await poll(26, null);
      await poll(34, 8);
      await poll(44, 13);

      expect(rateRows()).toEqual([
        ["10.0 s", "0.50", "0.00", "0.00"],
        ["-", "New baseline", "New baseline", "New baseline"],
        ["1 missed poll", "No data", "No data", "No data"],
        ["8.0 s", "Counter reset", "0.00", "0.00"],
        ["10.0 s", "2.00", "0.00", "0.00"],
        ["-", "New baseline", "New baseline", "New baseline"],
      ]);
    });

    it("keeps metrics intervals when only the health check fails", async () => {
      OpsDashboard({});
      await poll(0, 0);
      await poll(10, 5, false);

      expect(getError()).toBe("Failed to fetch ops telemetry.");
      expect(rateRows()[0]).toEqual(["10.0 s", "0.50", "0.00", "0.00"]);
    });

    it("keeps at most fifteen rows on a long-running dashboard", async () => {
      OpsDashboard({});
      for (let index = 0; index < 20; index += 1) await poll(index * 8, index);

      expect(rateRows()).toHaveLength(15);
    });

    it("ignores a slow response that arrives after a newer one", async () => {
      OpsDashboard({});
      await poll(0, 0);

      let release: (value: unknown) => void = () => undefined;
      const slow = new Promise((resolve) => (release = resolve));
      fetchMock.mockImplementation((url: string) => (url.includes("/api/metrics") ? slow : Promise.reject(new Error("x"))));
      mockIntervals[0].fn();
      await poll(20, 10);
      const rows = rateRows();

      release({ ok: true, json: async () => ({ timestamp: "2026-06-29T23:56:31.000Z", counters: { allow: 5 } }) });
      await flushPromises();

      expect(rateRows()).toEqual(rows);
    });

    it("labels the table for assistive technology", async () => {
      OpsDashboard({});
      await poll(0, 1);
      hookIndex = 0;
      const markup = renderToStaticMarkup(OpsDashboard({}));

      expect(markup).toContain("<caption");
      expect(markup.match(/<th scope="col"/g)).toHaveLength(5);
      expect(markup).toMatch(/<th scope="row"[^>]*><time dateTime="2026-06-29T23:56:21.000Z">23:56:21 UTC<\/time>/i);
    });
  });
});
