import type { AuditEntry } from "@/lib/types/domain";

/** Allowed analyzer availability window sizes, in minutes. */
export const ANALYZER_AVAILABILITY_WINDOWS = [15, 60, 360, 1440] as const;
export type AnalyzerAvailabilityWindowMinutes =
  (typeof ANALYZER_AVAILABILITY_WINDOWS)[number];

export const DEFAULT_ANALYZER_AVAILABILITY_WINDOW: AnalyzerAvailabilityWindowMinutes = 60;
export const DEFAULT_ANALYZER_AVAILABILITY_BUCKETS = 6;
export const MAX_ANALYZER_AVAILABILITY_BUCKETS = 24;

export type AnalyzerAvailabilityClass = "healthy" | "degraded" | "unknown";

export interface AnalyzerAvailabilityBucket {
  start: string;
  end: string;
  healthy: number;
  degraded: number;
  unknown: number;
  total: number;
}

export interface AnalyzerAvailabilityTotals {
  healthy: number;
  degraded: number;
  unknown: number;
  total: number;
}

/**
 * Aggregate-only analyzer availability summary. It contains counts and bucket
 * boundaries only: never entry ids, user ids, actions or payment payloads.
 */
export interface AnalyzerAvailabilitySummary {
  windowMinutes: number;
  bucketMinutes: number;
  bucketCount: number;
  start: string;
  end: string;
  generatedAt: string;
  totals: AnalyzerAvailabilityTotals;
  buckets: AnalyzerAvailabilityBucket[];
}

const WINDOW_SET = new Set<number>(ANALYZER_AVAILABILITY_WINDOWS);

/** Returns the window for a query value, or null when it is not allowed. */
export function parseAnalyzerAvailabilityWindow(
  value: string | null | undefined,
): AnalyzerAvailabilityWindowMinutes | null {
  if (value === null || value === undefined || value === "") {
    return DEFAULT_ANALYZER_AVAILABILITY_WINDOW;
  }

  if (!/^\d+$/.test(value)) {
    return null;
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || !WINDOW_SET.has(parsed)) {
    return null;
  }

  return parsed as AnalyzerAvailabilityWindowMinutes;
}

function classifyEntry(entry: AuditEntry): AnalyzerAvailabilityClass {
  const status = entry.analyzerStatus;

  if (!status || typeof status.isDegraded !== "boolean") {
    return "unknown";
  }

  if (
    status.isDegraded ||
    status.blocklistStatus === "timeout" ||
    status.blocklistStatus === "error" ||
    status.blocklistStatus === "degraded"
  ) {
    return "degraded";
  }

  return "healthy";
}

/**
 * Groups recent decisions into equal time buckets over a bounded window.
 *
 * Window semantics: the window is `[end - windowMinutes, end]`. A timestamp
 * exactly on a bucket boundary belongs to the later bucket, timestamps before
 * the window start or after `end` are ignored, and a timestamp exactly at
 * `end` belongs to the last bucket. Every bucket is emitted, even when empty.
 */
export function buildAnalyzerAvailabilitySummary(
  entries: AuditEntry[],
  options: {
    now?: Date | string | number;
    windowMinutes?: number;
    bucketCount?: number;
  } = {},
): AnalyzerAvailabilitySummary {
  const windowMinutes = options.windowMinutes ?? DEFAULT_ANALYZER_AVAILABILITY_WINDOW;
  if (!Number.isFinite(windowMinutes) || windowMinutes <= 0) {
    throw new Error("windowMinutes must be a positive number.");
  }

  const bucketCount = Math.trunc(
    options.bucketCount ?? DEFAULT_ANALYZER_AVAILABILITY_BUCKETS,
  );
  if (bucketCount < 1 || bucketCount > MAX_ANALYZER_AVAILABILITY_BUCKETS) {
    throw new Error(
      `bucketCount must be between 1 and ${MAX_ANALYZER_AVAILABILITY_BUCKETS}.`,
    );
  }

  const nowValue = options.now ?? Date.now();
  const endMs = nowValue instanceof Date ? nowValue.getTime() : new Date(nowValue).getTime();
  if (!Number.isFinite(endMs)) {
    throw new Error("now must be a valid date.");
  }

  const windowMs = windowMinutes * 60_000;
  const startMs = endMs - windowMs;
  if (windowMs % bucketCount !== 0) {
    throw new Error("windowMinutes must divide evenly into bucketCount buckets.");
  }
  const bucketMs = windowMs / bucketCount;

  const buckets: AnalyzerAvailabilityBucket[] = Array.from(
    { length: bucketCount },
    (_, index) => {
      const bucketStart = startMs + index * bucketMs;
      const bucketEnd = index === bucketCount - 1 ? endMs : bucketStart + bucketMs;
      return {
        start: new Date(bucketStart).toISOString(),
        end: new Date(bucketEnd).toISOString(),
        healthy: 0,
        degraded: 0,
        unknown: 0,
        total: 0,
      };
    },
  );

  const totals: AnalyzerAvailabilityTotals = {
    healthy: 0,
    degraded: 0,
    unknown: 0,
    total: 0,
  };

  for (const entry of entries) {
    const timestampMs = Date.parse(entry.timestamp);
    if (!Number.isFinite(timestampMs)) {
      continue;
    }
    if (timestampMs < startMs || timestampMs > endMs) {
      continue;
    }

    let bucketIndex = Math.floor((timestampMs - startMs) / bucketMs);
    if (bucketIndex >= bucketCount) {
      bucketIndex = bucketCount - 1;
    }
    if (bucketIndex < 0) {
      bucketIndex = 0;
    }

    const bucket = buckets[bucketIndex]!;
    const availability = classifyEntry(entry);
    bucket[availability] += 1;
    bucket.total += 1;
    totals[availability] += 1;
    totals.total += 1;
  }

  return {
    windowMinutes,
    bucketMinutes: bucketMs / 60_000,
    bucketCount,
    start: new Date(startMs).toISOString(),
    end: new Date(endMs).toISOString(),
    generatedAt: new Date(endMs).toISOString(),
    totals,
    buckets,
  };
}
