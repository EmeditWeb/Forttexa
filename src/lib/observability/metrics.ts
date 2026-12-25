import { redactMetricText } from "@/lib/observability/redact";
import {
  getStorageMetricsSnapshot,
  resetStorageMetrics,
  STORAGE_LATENCY_BUCKET_LIMITS_MS,
} from "@/lib/observability/storage-metrics";

type MetricKey = `${string}:${string}`;

export type DecisionOutcome = "APPROVE" | "WARN" | "REQUIRE_APPROVAL" | "BLOCK";
export type StellarSubmitResult =
  | "success"
  | "horizon_failure"
  | "validation_failure"
  | "idempotency_replay"
  | "idempotency_conflict"
  | "source_wallet_mismatch"
  | "signer_wallet_mismatch";

export const ALLOWED_ROUTES = new Set<string>([
  "/api/auth/challenge",
  "/api/auth/login",
  "/api/auth/logout",
  "/api/auth/refresh",
  "/api/auth/session",
  "/api/auth/wallet/revoke",
  "/api/decision",
  "/api/policy",
  "/api/policy/history",
  "/api/policy/validate",
  "/api/policy/simulate",
  "/api/policy/rollback",
  "/api/policy/rollback/preview",
  "/api/agent/plan",
  "/api/health",
  "/api/metrics",
  "/api/stellar/balance",
  "/api/stellar/build-payment",
  "/api/stellar/fund",
  "/api/stellar/pay",
  "/api/stellar/setup",
  "/api/stellar/submit-signed",
  "/api/audit",
  "/api/audit/export",
  "/api/audit/integrity",
  "/other",
]);

export const ALLOWED_METHODS = new Set<string>([
  "GET",
  "POST",
  "PUT",
  "DELETE",
  "PATCH",
  "HEAD",
  "OPTIONS",
]);

export const ALLOWED_OUTCOMES: ReadonlySet<DecisionOutcome> = new Set<DecisionOutcome>([
  "APPROVE",
  "WARN",
  "REQUIRE_APPROVAL",
  "BLOCK",
]);

export const ALLOWED_RESULTS: ReadonlySet<StellarSubmitResult> = new Set<StellarSubmitResult>([
  "success",
  "horizon_failure",
  "validation_failure",
  "idempotency_replay",
  "idempotency_conflict",
  "source_wallet_mismatch",
]);

/**
 * Aggregated enforcement counters.
 *
 * `allow`/`deny` mirror how `POST /api/decision` treats an outcome: APPROVE and
 * WARN let the action proceed (usage is consumed), REQUIRE_APPROVAL and BLOCK stop
 * it. `rateLimit` counts requests the rate limiter rejected before any handler
 * work ran, and `submitFailures` counts every signed-submission result that did
 * not settle on-chain (`idempotency_replay` is a successful no-op, so it is not
 * a failure).
 *
 * Both `getMetricsSnapshot()` consumers (the `/api/metrics` body and the ops
 * dashboard loader) read this one object, so the screen and the scrape cannot
 * disagree about these numbers.
 */
export type OpsCounters = {
  allow: number;
  deny: number;
  rateLimit: number;
  submitFailures: number;
};

export const ALLOW_OUTCOMES: readonly DecisionOutcome[] = ["APPROVE", "WARN"];
export const DENY_OUTCOMES: readonly DecisionOutcome[] = ["REQUIRE_APPROVAL", "BLOCK"];
export const SUBMIT_FAILURE_RESULTS: readonly StellarSubmitResult[] = [
  "horizon_failure",
  "validation_failure",
  "idempotency_conflict",
  "source_wallet_mismatch",
];

/**
 * Maximum distinct route+method series before new series are dropped.
 * This is a second-layer guard: primary guard is the allowlist which
 * collapses arbitrary user-controlled values to "/other".
 * Set to accommodate all legitimate route×method combinations (ALLOWED_ROUTES × ALLOWED_METHODS)
 * while still bounding explosion if the allowlist is misconfigured.
 */
export const MAX_CARDINALITY = 200;

/**
 * Documented metric names (see docs/observability.md). Anything else is
 * rejected by the exporter: series names must never carry payment data
 * (destination, memo, wallet) or attacker-controlled free text.
 */
export const ALLOWED_METRIC_NAMES: ReadonlySet<string> = new Set<string>([
  "fortexa_requests_total",
  "fortexa_request_errors_total",
  "fortexa_request_duration_ms_p95",
  "fortexa_decision_outcomes_total",
  "fortexa_stellar_submit_results_total",
  "fortexa_decisions_allowed_total",
  "fortexa_decisions_denied_total",
  "fortexa_rate_limit_rejections_total",
  "fortexa_stellar_submit_failures_total",
  "fortexa_storage_operations_total",
  "fortexa_storage_operation_failures_total",
  "fortexa_storage_operation_duration_ms_bucket",
]);

/**
 * The only label keys allowed on an exported series. In particular
 * `destination` and `memo` are rejected: they leak payment data and
 * blow up cardinality.
 */
export const ALLOWED_LABEL_KEYS: ReadonlySet<string> = new Set<string>([
  "route",
  "method",
  "outcome",
  "result",
  "store",
  "operation",
  "le",
]);

export function isAllowedMetricName(name: string): boolean {
  return typeof name === "string" && ALLOWED_METRIC_NAMES.has(name);
}

export function isAllowedLabelKey(key: string): boolean {
  return typeof key === "string" && ALLOWED_LABEL_KEYS.has(key);
}

const decisionOutcomeCounts = new Map<DecisionOutcome, number>();
const stellarSubmitResultCounts = new Map<StellarSubmitResult, number>();
let rateLimitRejections = 0;

type MetricBucket = {
  route: string;
  method: string;
  totalCount: number;
  errorCount: number;
  totalDurationMs: number;
  durationsMs: number[];
  lastStatusCode: number;
  lastSeenAt: string;
};

const buckets = new Map<MetricKey, MetricBucket>();
const MAX_DURATIONS = 500;

export const RECENT_ERROR_WINDOW_MS = 60_000;
export const RECENT_ERROR_BUCKET_MS = 1_000;
export const MAX_RECENT_ERROR_SERIES = 200;

export type ResponseClass = "2xx" | "3xx" | "4xx" | "5xx" | "other";

type RecentBucket = { count: number; errors: number };
type RecentSeries = {
  route: string;
  method: string;
  responseClass: ResponseClass;
  buckets: Map<number, RecentBucket>;
};

const recentSeries = new Map<string, RecentSeries>();

export function responseClassForStatus(statusCode: number): ResponseClass {
  if (statusCode >= 200 && statusCode < 300) return "2xx";
  if (statusCode >= 300 && statusCode < 400) return "3xx";
  if (statusCode >= 400 && statusCode < 500) return "4xx";
  if (statusCode >= 500 && statusCode < 600) return "5xx";
  return "other";
}

function millisFrom(value: unknown): number {
  if (typeof value === "function") {
    return millisFrom(value());
  }
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  if (typeof value === "string") return new Date(value).getTime();
  return Date.now();
}

function pruneRecentSeries(nowMs: number) {
  const oldestBucket = Math.floor((nowMs - RECENT_ERROR_WINDOW_MS) / RECENT_ERROR_BUCKET_MS);
  for (const [key, series] of recentSeries.entries()) {
    for (const bucketStart of series.buckets.keys()) {
      if (bucketStart <= oldestBucket) series.buckets.delete(bucketStart);
    }
    if (series.buckets.size === 0) recentSeries.delete(key);
  }
}

const WALLET_PATTERN = /G[A-Z2-7]{55}/;
const FREE_TEXT_PATTERN = /[\s\n\r\t"'`]/;

export function normalizeRoute(route: string): string {
  if (!route || typeof route !== "string") {
    return "/other";
  }
  // Strip query string and hash fragment – those can contain free-text / wallet data
  let normalized = route.trim().split("?")[0].split("#")[0] ?? "";
  // Remove trailing slash (except root)
  if (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  // Drop overly long values (likely free-text injection)
  if (normalized.length === 0 || normalized.length > 128) {
    return "/other";
  }
  // Drop values containing Stellar wallet addresses
  if (WALLET_PATTERN.test(normalized)) {
    return "/other";
  }
  // Drop values containing whitespace/quotes (free-text)
  if (FREE_TEXT_PATTERN.test(normalized)) {
    return "/other";
  }
  // Only allow explicitly listed routes; everything else collapses to /other
  if (ALLOWED_ROUTES.has(normalized)) {
    return normalized;
  }
  return "/other";
}

export function normalizeMethod(method: string): string {
  if (!method || typeof method !== "string") {
    return "UNKNOWN";
  }
  const upper = method.trim().toUpperCase();
  if (ALLOWED_METHODS.has(upper)) {
    return upper;
  }
  return "UNKNOWN";
}

export function escapePrometheusLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

function keyOf(route: string, method: string): MetricKey {
  return `${method.toUpperCase()}:${route}`;
}

function percentile(values: number[], p: number) {
  if (values.length === 0) {
    return 0;
  }

  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}

export function recordApiMetric(input: {
  route: string;
  method: string;
  statusCode: number;
  durationMs: number;
  now?: () => number | Date | string;
}) {
  const sanitizedRoute = normalizeRoute(input.route);
  const sanitizedMethod = normalizeMethod(input.method);
  const key = keyOf(sanitizedRoute, sanitizedMethod);
  const nowMs = millisFrom(input.now ?? Date.now);
  const bucketStart = Math.floor(nowMs / RECENT_ERROR_BUCKET_MS);
  const responseClass = responseClassForStatus(input.statusCode);
  const recentKey = `${sanitizedMethod}:${sanitizedRoute}:${responseClass}`;

  pruneRecentSeries(nowMs);
  if (!recentSeries.has(recentKey) && recentSeries.size >= MAX_RECENT_ERROR_SERIES) {
    // Recent API/error series share the fixed route×method×class budget.
  } else {
    const series = recentSeries.get(recentKey) ?? {
      route: sanitizedRoute,
      method: sanitizedMethod,
      responseClass,
      buckets: new Map<number, RecentBucket>(),
    };
    const bucket = series.buckets.get(bucketStart) ?? { count: 0, errors: 0 };
    bucket.count += 1;
    if (input.statusCode >= 400) bucket.errors += 1;
    series.buckets.set(bucketStart, bucket);
    recentSeries.set(recentKey, series);
  }


  // Cardinality guard: drop new series once MAX_CARDINALITY is reached
  if (!buckets.has(key) && buckets.size >= MAX_CARDINALITY) {
    return;
  }

  const current = buckets.get(key) ?? {
    route: sanitizedRoute,
    method: sanitizedMethod,
    totalCount: 0,
    errorCount: 0,
    totalDurationMs: 0,
    durationsMs: [],
    lastStatusCode: 0,
    lastSeenAt: new Date().toISOString(),
  };

  current.totalCount += 1;
  current.totalDurationMs += input.durationMs;
  current.lastStatusCode = input.statusCode;
  current.lastSeenAt = new Date().toISOString();

  if (input.statusCode >= 400) {
    current.errorCount += 1;
  }

  current.durationsMs.push(input.durationMs);
  if (current.durationsMs.length > MAX_DURATIONS) {
    current.durationsMs.splice(0, current.durationsMs.length - MAX_DURATIONS);
  }

  buckets.set(key, current);
}

function sumCounter<TKey>(counts: ReadonlyMap<TKey, number>, keys: readonly TKey[]): number {
  return keys.reduce((total, key) => total + (counts.get(key) ?? 0), 0);
}

/**
 * Roll the low-cardinality counters up into the four numbers operators act on.
 * Every field is derived from in-process counters only — never from a scan of
 * the audit store — so it is safe to render on a dashboard and to alert on.
 */
export function getOpsCounters(): OpsCounters {
  return {
    allow: sumCounter(decisionOutcomeCounts, ALLOW_OUTCOMES),
    deny: sumCounter(decisionOutcomeCounts, DENY_OUTCOMES),
    rateLimit: rateLimitRejections,
    submitFailures: sumCounter(stellarSubmitResultCounts, SUBMIT_FAILURE_RESULTS),
  };
}

export type MetricsSnapshot = ReturnType<typeof getMetricsSnapshot>;

export function getMetricsSnapshot(now?: number | Date | string | (() => number | Date | string)) {
  const nowMs = millisFrom(now ?? Date.now);
  pruneRecentSeries(nowMs);
  const recent = Array.from(recentSeries.values()).map((series) => {
    let count = 0;
    let errors = 0;
    for (const [bucketStart, bucket] of series.buckets) {
      if (bucketStart >= Math.floor((nowMs - RECENT_ERROR_WINDOW_MS) / RECENT_ERROR_BUCKET_MS)) {
        count += bucket.count;
        errors += bucket.errors;
      }
    }
    return {
      route: series.route,
      method: series.method,
      responseClass: series.responseClass,
      count,
      errors,
      errorRate: count > 0 ? errors / count : 0,
      windowMs: RECENT_ERROR_WINDOW_MS,
    };
  });
  const byRoute = Array.from(buckets.values()).map((bucket) => {
    const avgDurationMs = bucket.totalCount > 0 ? bucket.totalDurationMs / bucket.totalCount : 0;
    const p95DurationMs = percentile(bucket.durationsMs, 95);
    const errorRate = bucket.totalCount > 0 ? bucket.errorCount / bucket.totalCount : 0;

    return {
      route: bucket.route,
      method: bucket.method,
      totalCount: bucket.totalCount,
      errorCount: bucket.errorCount,
      errorRate,
      avgDurationMs,
      p95DurationMs,
      lastStatusCode: bucket.lastStatusCode,
      lastSeenAt: bucket.lastSeenAt,
    };
  });

  const totals = byRoute.reduce(
    (accumulator, current) => {
      accumulator.totalCount += current.totalCount;
      accumulator.errorCount += current.errorCount;
      return accumulator;
    },
    { totalCount: 0, errorCount: 0 }
  );

  return {
    service: "fortexa",
    timestamp: new Date().toISOString(),
    totals: {
      ...totals,
      errorRate: totals.totalCount > 0 ? totals.errorCount / totals.totalCount : 0,
    },
    counters: getOpsCounters(),
    routes: byRoute,
    recent,
    storage: getStorageMetricsSnapshot(),
  };
}

export function renderHelpLine(name: string, helpText: string): string | null {
  if (!isAllowedMetricName(name)) {
    return null;
  }
  return `# HELP ${name} ${redactMetricText(helpText)}`;
}

export function renderTypeLine(name: string, type: "counter" | "gauge"): string | null {
  if (!isAllowedMetricName(name)) {
    return null;
  }
  return `# TYPE ${name} ${type}`;
}

export function renderMetricLine(
  name: string,
  labels: Record<string, string>,
  value: string | number
): string | null {
  if (!isAllowedMetricName(name)) {
    return null;
  }
  const keys = Object.keys(labels);
  for (const key of keys) {
    if (!isAllowedLabelKey(key)) {
      return null;
    }
  }
  const renderedLabels = keys
    .map((key) => `${key}="${escapePrometheusLabelValue(String(labels[key]))}"`)
    .join(",");
  return `${name}{${renderedLabels}} ${value}`;
}

export function toPrometheusText() {
  const snapshot = getMetricsSnapshot();
  const lines: string[] = [];

  const push = (...candidates: Array<string | null>) => {
    for (const line of candidates) {
      if (line !== null) {
        lines.push(line);
      }
    }
  };

  push(renderHelpLine("fortexa_requests_total", "Total API requests by route/method"));
  push(renderTypeLine("fortexa_requests_total", "counter"));
  for (const route of snapshot.routes) {
    push(
      renderMetricLine("fortexa_requests_total", { route: route.route, method: route.method }, route.totalCount)
    );
  }

  push(renderHelpLine("fortexa_request_errors_total", "Total API errors by route/method"));
  push(renderTypeLine("fortexa_request_errors_total", "counter"));
  push(renderHelpLine("fortexa_request_duration_ms_p95", "P95 request duration in milliseconds"));
  push(renderTypeLine("fortexa_request_duration_ms_p95", "gauge"));
  for (const route of snapshot.routes) {
    push(
      renderMetricLine("fortexa_request_errors_total", { route: route.route, method: route.method }, route.errorCount),
      renderMetricLine("fortexa_request_duration_ms_p95", { route: route.route, method: route.method }, route.p95DurationMs),
    );
  }

  // Rolled-up enforcement counters. These are always emitted (zero-initialised) so
  // alerting rules and Grafana panels stay valid on a freshly started process, and
  // so the scrape reports exactly the numbers the ops dashboard renders.
  lines.push("# HELP fortexa_decisions_allowed_total Total decisions that were allowed to proceed");
  lines.push("# TYPE fortexa_decisions_allowed_total counter");
  lines.push(`fortexa_decisions_allowed_total ${snapshot.counters.allow}`);

  lines.push("# HELP fortexa_decisions_denied_total Total decisions that stopped the action");
  lines.push("# TYPE fortexa_decisions_denied_total counter");
  lines.push(`fortexa_decisions_denied_total ${snapshot.counters.deny}`);

  lines.push("# HELP fortexa_rate_limit_rejections_total Total requests rejected by the rate limiter");
  lines.push("# TYPE fortexa_rate_limit_rejections_total counter");
  lines.push(`fortexa_rate_limit_rejections_total ${snapshot.counters.rateLimit}`);

  lines.push("# HELP fortexa_stellar_submit_failures_total Total signed Stellar submissions that failed");
  lines.push("# TYPE fortexa_stellar_submit_failures_total counter");
  lines.push(`fortexa_stellar_submit_failures_total ${snapshot.counters.submitFailures}`);

  push(renderHelpLine("fortexa_decision_outcomes_total", "Decision outcomes"));
  push(renderTypeLine("fortexa_decision_outcomes_total", "counter"));
  for (const [outcome, count] of decisionOutcomeCounts) {
    push(renderMetricLine("fortexa_decision_outcomes_total", { outcome }, count));
  }

  push(renderHelpLine("fortexa_stellar_submit_results_total", "Total Stellar submission attempts by result"));
  push(renderTypeLine("fortexa_stellar_submit_results_total", "counter"));
  for (const [result, count] of stellarSubmitResultCounts) {
    push(renderMetricLine("fortexa_stellar_submit_results_total", { result }, count));
  }

  lines.push("# HELP fortexa_storage_operations_total Total audited and policy storage operations");
  lines.push("# TYPE fortexa_storage_operations_total counter");
  lines.push("# HELP fortexa_storage_operation_failures_total Failed audited and policy storage operations");
  lines.push("# TYPE fortexa_storage_operation_failures_total counter");
  lines.push("# HELP fortexa_storage_operation_duration_ms_bucket Storage operation latency histogram");
  lines.push("# TYPE fortexa_storage_operation_duration_ms_bucket histogram");

  for (const { store, operations } of snapshot.storage.stores) {
    for (const operation of ["read", "write"] as const) {
      const aggregate = operations[operation];
      push(
        renderMetricLine("fortexa_storage_operations_total", { store, operation }, aggregate.sampleCount),
        renderMetricLine("fortexa_storage_operation_failures_total", { store, operation }, aggregate.failureCount),
      );

      let cumulativeCount = 0;
      aggregate.latencyBuckets.forEach((bucket, index) => {
        cumulativeCount += bucket.count;
        const limit = STORAGE_LATENCY_BUCKET_LIMITS_MS[index];
        push(renderMetricLine(
          "fortexa_storage_operation_duration_ms_bucket",
          { store, operation, le: limit === undefined ? "+Inf" : String(limit) },
          cumulativeCount,
        ));
      });
    }
  }

  return `${lines.join("\n")}\n`;
}

export function recordDecisionOutcome(outcome: DecisionOutcome) {
  // Only allow low-cardinality allowlisted outcomes; drop free-text/wallet injection
  const normalized = String(outcome).trim().toUpperCase();
  if (!ALLOWED_OUTCOMES.has(normalized as DecisionOutcome)) {
    return;
  }
  const safeOutcome = normalized as DecisionOutcome;
  decisionOutcomeCounts.set(safeOutcome, (decisionOutcomeCounts.get(safeOutcome) ?? 0) + 1);
}

export function recordStellarSubmitResult(result: StellarSubmitResult) {
  if (!ALLOWED_RESULTS.has(result as StellarSubmitResult)) {
    return;
  }
  stellarSubmitResultCounts.set(result as StellarSubmitResult, (stellarSubmitResultCounts.get(result as StellarSubmitResult) ?? 0) + 1);
}

export function resetMetrics() {
  buckets.clear();
  recentSeries.clear();
  decisionOutcomeCounts.clear();
  stellarSubmitResultCounts.clear();
  rateLimitRejections = 0;
  resetStorageMetrics();
}

export function recordRateLimitRejection() {
  rateLimitRejections += 1;
}

export function getRateLimitRejectionCount(): number {
  return rateLimitRejections;
}

export function getDecisionOutcomeCounts(): ReadonlyMap<DecisionOutcome, number> {
  return decisionOutcomeCounts;
}

export function getStellarSubmitResultCounts(): ReadonlyMap<StellarSubmitResult, number> {
  return stellarSubmitResultCounts;
}
