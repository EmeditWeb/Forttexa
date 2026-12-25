import { NextRequest } from "next/server";

import { requireAuth } from "@/lib/auth/require-auth";
import {
  BatchInputError,
  MAX_BATCH_BYTES,
  preflightBatch,
  validateBatchRows,
} from "@/lib/decision/batch-preflight";
import { readJsonBody } from "@/lib/http/read-json-body";
import { jsonWithRequestContext } from "@/lib/observability/http";
import { getRequestLogContext, logError, logInfo, logWarn } from "@/lib/observability/logger";
import { consumeRateLimit, rateLimitHeaders } from "@/lib/security/rate-limit";
import { getDailyUsage } from "@/lib/storage/audit-store";
import { getPolicyConfig } from "@/lib/storage/policy-store";

const ROUTE = "/api/decision/preflight";
/** Room for the JSON envelope around a maximum-size batch. */
const ENVELOPE_BYTES = 1024;

/**
 * Preflight a batch of actions without executing it. Read-only: it never
 * consumes usage, writes an audit entry, builds a payment or saves policy.
 */
export async function POST(request: NextRequest) {
  const startedAtMs = Date.now();
  const context = getRequestLogContext(request, ROUTE);
  const auth = requireAuth(request, { allowedRoles: ["operator"] });

  if (!auth.ok) {
    logWarn("Batch preflight unauthorized", context);
    return auth.response;
  }

  const rate = await consumeRateLimit(request, {
    key: "decision-preflight",
    limit: 20,
    windowMs: 60_000,
  });
  const respond = (status: number, body: unknown) =>
    jsonWithRequestContext(request, {
      route: ROUTE,
      startedAtMs,
      status,
      body,
      headers: rateLimitHeaders(rate),
    });

  if (!rate.ok) {
    logWarn("Batch preflight rate limited", { ...context, userId: auth.session.userId });
    return respond(429, { error: "Rate limit exceeded for batch preflight." });
  }

  try {
    const userId = auth.session.userId;
    const bodyResult = await readJsonBody(request, {
      maxBytes: MAX_BATCH_BYTES + ENVELOPE_BYTES,
    });
    if (!bodyResult.ok) {
      logWarn("Batch preflight payload too large", { ...context, userId });
      return respond(413, { error: bodyResult.error, code: "FILE_TOO_LARGE" });
    }

    const actions = (bodyResult.data as { actions?: unknown } | null)?.actions;
    if (!Array.isArray(actions)) {
      return respond(400, {
        error: 'Request body must be { "actions": [...] }.',
        code: "NOT_A_BATCH",
      });
    }

    const batch = validateBatchRows(actions);

    // Read-only snapshots; every row is evaluated against this one usage value.
    const { policy } = await getPolicyConfig();
    const usage = await getDailyUsage(userId);
    const report = await preflightBatch({ batch, policy, usage });

    logInfo("Batch preflight evaluated", {
      ...context,
      userId,
      total: report.summary.total,
      evaluated: report.summary.evaluated,
      rejected: report.summary.rejected,
    });
    return respond(200, { report });
  } catch (error) {
    if (error instanceof BatchInputError) {
      return respond(error.code === "TOO_MANY_ROWS" ? 413 : 400, {
        error: error.message,
        code: error.code,
      });
    }
    logError("Batch preflight internal error", {
      ...context,
      userId: auth.session.userId,
      detail: error instanceof Error ? error.message : "unknown",
    });
    return respond(500, { error: "Failed to preflight batch." });
  }
}
