import { afterEach, describe, expect, it } from "vitest";

import {
  INITIAL_METRIC_INTERVALS,
  INTERVAL_COUNTERS,
  MAX_METRIC_INTERVALS,
  reduceMetricIntervals,
  type MetricIntervalState,
  type MetricObservation,
} from "@/lib/observability/metric-intervals";
import {
  getMetricsSnapshot,
  recordDecisionOutcome,
  recordStellarSubmitResult,
  resetMetrics,
} from "@/lib/observability/metrics";

const START = Date.parse("2026-12-21T10:00:00.000Z");
const at = (seconds: number) => START + seconds * 1000;

function sample(seconds: number, allow: unknown, deny: unknown = 0, submitFailures: unknown = 0): MetricObservation {
  return {
    type: "sample",
    reading: { timestamp: new Date(at(seconds)).toISOString(), counters: { allow, deny, submitFailures } },
    observedAtMs: at(seconds),
  };
}

const missing = (seconds: number): MetricObservation => ({ type: "missing", observedAtMs: at(seconds) });

const run = (...observations: MetricObservation[]): MetricIntervalState =>
  observations.reduce(reduceMetricIntervals, INITIAL_METRIC_INTERVALS);

const allowSeries = (state: MetricIntervalState) => state.intervals.map((interval) => interval.counters.allow);

describe("reduceMetricIntervals", () => {
  it("divides by the measured time when polling is irregular", () => {
    const state = run(sample(0, 0), sample(8, 16), sample(28, 26), sample(28.5, 27));

    expect(allowSeries(state)).toEqual([
      { status: "baseline" },
      { status: "rate", perSecond: 2 },
      { status: "rate", perSecond: 0.5 },
      { status: "rate", perSecond: 2 },
    ]);
    expect(state.intervals.map((interval) => interval.elapsedSeconds)).toEqual([null, 8, 20, 0.5]);
  });

  it("reports an idle interval as a zero rate", () => {
    expect(allowSeries(run(sample(0, 5), sample(8, 5))).at(-1)).toEqual({ status: "rate", perSecond: 0 });
  });

  it("ignores a duplicate snapshot without losing later changes", () => {
    const before = run(sample(0, 10));
    const duplicate = reduceMetricIntervals(before, sample(0, 14));
    expect(duplicate).toBe(before);

    const after = reduceMetricIntervals(duplicate, sample(4, 18));
    expect(allowSeries(after)).toEqual([{ status: "baseline" }, { status: "rate", perSecond: 2 }]);
  });

  it("marks a restart and resumes from the post-restart reading", () => {
    const state = run(sample(0, 100), sample(10, 120), sample(20, 3), sample(30, 13));

    expect(allowSeries(state)).toEqual([
      { status: "baseline" },
      { status: "rate", perSecond: 2 },
      { status: "reset" },
      { status: "rate", perSecond: 1 },
    ]);
  });

  it("keeps the other counters when only one resets", () => {
    const { counters } = run(sample(0, 10, 4, 1), sample(10, 2, 9, 1)).intervals.at(-1)!;

    expect(counters).toEqual({
      allow: { status: "reset" },
      deny: { status: "rate", perSecond: 0.5 },
      submitFailures: { status: "rate", perSecond: 0 },
    });
  });

  it("marks an outage as missing and needs a new baseline before the next rate", () => {
    const state = run(sample(0, 10), missing(8), missing(16), sample(24, 50), sample(34, 60));

    expect(allowSeries(state)).toEqual([
      { status: "baseline" },
      { status: "missing" },
      { status: "baseline" },
      { status: "rate", perSecond: 1 },
    ]);
    expect(state.intervals[1]).toMatchObject({ atMs: at(8), missedPolls: 2, elapsedSeconds: null });
  });

  it("does not report a restart hidden by an outage as a rate or a reset", () => {
    expect(allowSeries(run(sample(0, 100), missing(8), sample(16, 2))).at(-1)).toEqual({ status: "baseline" });
  });

  it("treats a response without a usable timestamp or counters as missing", () => {
    const unusable: MetricObservation[] = [
      { type: "sample", reading: { timestamp: null, counters: { allow: 11 } }, observedAtMs: at(8) },
      { type: "sample", reading: { timestamp: "not a date", counters: { allow: 11 } }, observedAtMs: at(8) },
      { type: "sample", reading: { timestamp: new Date(at(8)).toISOString() }, observedAtMs: at(8) },
    ];

    for (const observation of unusable) {
      expect(allowSeries(run(sample(0, 10), observation)).at(-1)).toEqual({ status: "missing" });
    }
  });

  it("limits an unusable counter value to that counter", () => {
    const state = run(sample(0, 1, 1), sample(10, 11, Number.NaN), sample(20, 21, 5), sample(30, 31, 15));

    expect(state.intervals.map((interval) => interval.counters.deny)).toEqual([
      { status: "baseline" },
      { status: "missing" },
      { status: "baseline" },
      { status: "rate", perSecond: 1 },
    ]);
    expect(allowSeries(state).slice(1)).toEqual(Array(3).fill({ status: "rate", perSecond: 1 }));
  });

  it("starts a new baseline when the server clock moves backwards", () => {
    const state = run(sample(100, 10), sample(40, 12), sample(50, 22));

    expect(allowSeries(state)).toEqual([
      { status: "baseline" },
      { status: "baseline" },
      { status: "rate", perSecond: 1 },
    ]);
  });

  it("bounds the history while keeping row ids unique", () => {
    const state = run(...Array.from({ length: 40 }, (_, index) => sample(index * 8, index)));

    expect(state.intervals).toHaveLength(MAX_METRIC_INTERVALS);
    expect(new Set(state.intervals.map((interval) => interval.id)).size).toBe(MAX_METRIC_INTERVALS);
    expect(state.intervals.at(-1)?.atMs).toBe(at(39 * 8));
  });

  it("does not let a long outage push out earlier intervals", () => {
    const outage = Array.from({ length: 50 }, (_, index) => missing(16 + index * 8));
    const state = run(sample(0, 0), sample(8, 8), ...outage);

    expect(allowSeries(state)).toEqual([
      { status: "baseline" },
      { status: "rate", perSecond: 1 },
      { status: "missing" },
    ]);
    expect(state.intervals.at(-1)?.missedPolls).toBe(50);
  });

  it("never produces a negative or non-finite rate", () => {
    const values = [0, 5, 5, 2, Number.NaN, 9, -1, 4, Number.POSITIVE_INFINITY, 7, 0, 3];
    const times = [0, 8, 8, 16, 12, 20, 20.001, 21, 30, 30, 29, 60];
    const observations = values.map((value, index) => sample(times[index], value, values.at(-index - 1), index % 3));

    for (const interval of run(...observations).intervals) {
      for (const counter of INTERVAL_COUNTERS) {
        const result = interval.counters[counter];
        if (result.status === "rate") {
          expect(Number.isFinite(result.perSecond)).toBe(true);
          expect(result.perSecond).toBeGreaterThanOrEqual(0);
        }
      }
    }
  });

  it("does not mutate the previous state", () => {
    const before = run(sample(0, 1), missing(8));
    const copy = structuredClone(before);

    reduceMetricIntervals(before, missing(16));
    reduceMetricIntervals(before, sample(16, 4));

    expect(before).toEqual(copy);
  });
});

describe("server snapshots", () => {
  afterEach(() => resetMetrics());

  it("detects a restart in real metrics snapshots", () => {
    const observe = (seconds: number): MetricObservation => ({
      type: "sample",
      reading: { ...getMetricsSnapshot(), timestamp: new Date(at(seconds)).toISOString() },
      observedAtMs: at(seconds),
    });

    resetMetrics();
    const first = observe(0);
    recordDecisionOutcome("APPROVE");
    recordDecisionOutcome("BLOCK");
    recordStellarSubmitResult("horizon_failure");
    const second = observe(10);
    resetMetrics();
    const third = observe(20);

    const [, active, restarted] = run(first, second, third).intervals;
    for (const counter of INTERVAL_COUNTERS) {
      expect(active.counters[counter]).toEqual({ status: "rate", perSecond: 0.1 });
      expect(restarted.counters[counter]).toEqual({ status: "reset" });
    }
  });
});
