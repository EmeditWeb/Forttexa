import type { OpsCounters } from "@/lib/observability/metrics";

/**
 * Per-second rates derived from successive `/api/metrics` snapshots.
 *
 * The server counters are cumulative and live in process memory, so they drop
 * back to zero whenever the service restarts. This module turns a stream of
 * snapshots into a bounded interval series without ever reporting a negative,
 * infinite or invented rate. It is pure: it never reads the clock and never
 * mutates its input.
 */

/** The decision and submission counters that are turned into rates. */
export const INTERVAL_COUNTERS = ["allow", "deny", "submitFailures"] as const satisfies ReadonlyArray<
  keyof OpsCounters
>;
export type IntervalCounter = (typeof INTERVAL_COUNTERS)[number];

/** Matches the number of samples kept by the traffic trend chart. */
export const MAX_METRIC_INTERVALS = 15;

export type CounterInterval =
  /** The counter moved from a valid baseline; `perSecond` is finite and >= 0. */
  | { status: "rate"; perSecond: number }
  /** First valid reading after start-up or a gap. There is nothing to compare it with. */
  | { status: "baseline" }
  /** The counter decreased, so the process restarted. This reading is the new baseline. */
  | { status: "reset" }
  /** No usable reading. This is unknown traffic, not zero traffic. */
  | { status: "missing" };

export type MetricInterval = {
  id: number;
  /** When the snapshot was collected, or when the poll failed. */
  atMs: number;
  /** Measured time since the previous snapshot; null when there is no usable pair. */
  elapsedSeconds: number | null;
  /** Consecutive failed polls folded into this row. Zero for real snapshots. */
  missedPolls: number;
  counters: Record<IntervalCounter, CounterInterval>;
};

export type MetricIntervalState = {
  nextId: number;
  previousAtMs: number | null;
  /** Last valid reading per counter. Null until one is available. */
  baseline: Record<IntervalCounter, number | null>;
  /** Oldest first, never longer than `MAX_METRIC_INTERVALS`. */
  intervals: MetricInterval[];
};

/** The parts of a metrics response used here, as they may arrive over HTTP. */
export type MetricReading = {
  timestamp?: string | null;
  counters?: Partial<Record<keyof OpsCounters, unknown>> | null;
};

export type MetricObservation =
  | { type: "sample"; reading: MetricReading; observedAtMs: number }
  | { type: "missing"; observedAtMs: number };

function mapCounters<T>(read: (counter: IntervalCounter) => T): Record<IntervalCounter, T> {
  return { allow: read("allow"), deny: read("deny"), submitFailures: read("submitFailures") };
}

export const INITIAL_METRIC_INTERVALS: MetricIntervalState = {
  nextId: 1,
  previousAtMs: null,
  baseline: mapCounters(() => null),
  intervals: [],
};

function readCounter(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function appendInterval(
  state: MetricIntervalState,
  interval: Omit<MetricInterval, "id">,
): Pick<MetricIntervalState, "nextId" | "intervals"> {
  return {
    nextId: state.nextId + 1,
    intervals: [...state.intervals, { ...interval, id: state.nextId }].slice(-MAX_METRIC_INTERVALS),
  };
}

/**
 * A gap drops every baseline: a restart may have happened while nobody was
 * looking, so a rate across the outage could not be trusted. Consecutive
 * failures share one row so a long outage cannot push out the real history.
 */
function reduceMissing(state: MetricIntervalState, observedAtMs: number): MetricIntervalState {
  const cleared = { previousAtMs: null, baseline: mapCounters(() => null) };
  const last = state.intervals.at(-1);

  if (last && last.missedPolls > 0) {
    return {
      ...state,
      ...cleared,
      intervals: [...state.intervals.slice(0, -1), { ...last, missedPolls: last.missedPolls + 1 }],
    };
  }

  return {
    ...cleared,
    ...appendInterval(state, {
      atMs: observedAtMs,
      elapsedSeconds: null,
      missedPolls: 1,
      counters: mapCounters(() => ({ status: "missing" })),
    }),
  };
}

export function reduceMetricIntervals(
  state: MetricIntervalState,
  observation: MetricObservation,
): MetricIntervalState {
  if (observation.type === "missing") {
    return reduceMissing(state, observation.observedAtMs);
  }

  const atMs = Date.parse(observation.reading.timestamp ?? "");
  const readings = mapCounters((counter) => readCounter(observation.reading.counters?.[counter]));
  const hasReading = INTERVAL_COUNTERS.some((counter) => readings[counter] !== null);

  if (!Number.isFinite(atMs) || !hasReading) {
    return reduceMissing(state, observation.observedAtMs);
  }

  // The same snapshot delivered twice carries no elapsed time. Keeping the
  // existing baseline means the next real sample still counts every change.
  if (atMs === state.previousAtMs) {
    return state;
  }

  // Polls are applied in request order, so an older timestamp means the server
  // clock moved. The elapsed time is unknown; start again from this reading.
  const clockMovedBack = state.previousAtMs !== null && atMs < state.previousAtMs;
  const elapsedSeconds =
    state.previousAtMs === null || clockMovedBack ? null : (atMs - state.previousAtMs) / 1000;

  // Each counter is judged on its own so one reset does not hide the others.
  const counters = mapCounters((counter): CounterInterval => {
    const current = readings[counter];
    const previous = state.baseline[counter];

    if (current === null) return { status: "missing" };
    if (previous === null) return { status: "baseline" };
    if (current < previous) return { status: "reset" };
    if (elapsedSeconds === null) return { status: "baseline" };
    return { status: "rate", perSecond: (current - previous) / elapsedSeconds };
  });

  return {
    previousAtMs: atMs,
    baseline: readings,
    ...appendInterval(state, { atMs, elapsedSeconds, missedPolls: 0, counters }),
  };
}
