import { NextRequest } from "next/server";

import { requireAuth } from "@/lib/auth/require-auth";
import { collectRollbackConflictComparison } from "@/lib/decision/rollback-conflicts";
import { jsonWithRequestContext } from "@/lib/observability/http";
import { getRequestLogContext, logError, logInfo, logWarn } from "@/lib/observability/logger";
import { consumeRateLimit, rateLimitHeaders } from "@/lib/security/rate-limit";
import { policyRollbackCompareSchema } from "@/lib/validation/schemas";
import { logValidationFailure, toPublicValidationDetails } from "@/lib/validation/errors";

/**
 * POST /api/policy/rollback/compare
 *
 * Read-only comparison of rollback conflicts across two candidate revisions.
 * Both revisions are evaluated against one account-scoped in-flight snapshot.
 * Neither revision is activated and no policy store is written.
 *
 * A missing revision returns 404 with `status: "missing-revisions"`; a
 * successful comparison with no conflicts returns 200 with `status: "ok"`.
 */
export async function POST(request: NextRequest) {
  const startedAtMs = Date.now();
  const context = getRequestLogContext(request, "/api/policy/rollback/compare");
  const auth = requireAuth(request, { allowedRoles: ["operator"] });

  if (!auth.ok) {
    logWarn("Policy rollback conflict comparison unauthorized", context);
    return auth.response;
  }

  const rate = await consumeRateLimit(request, {
    key: "policy-rollback-compare",
    limit: 20,
    windowMs: 60_000,
  });

  if (!rate.ok) {
    logWarn("Policy rollback conflict comparison rate limited", {
      ...context,
      userId: auth.session.userId,
    });
    return jsonWithRequestContext(request, {
      route: "/api/policy/rollback/compare",
      startedAtMs,
      status: 429,
      body: { error: "Rate limit exceeded for policy rollback compare endpoint." },
      headers: rateLimitHeaders(rate),
    });
  }

  try {
    const userId = auth.session.userId;
    const rawBody = (await request.json().catch(() => ({}))) as unknown;
    const parsed = policyRollbackCompareSchema.safeParse(rawBody);

    if (!parsed.success) {
      logValidationFailure(
        "Policy rollback compare validation failed",
        { ...context, userId },
        parsed.error,
        rawBody,
      );
      return jsonWithRequestContext(request, {
        route: "/api/policy/rollback/compare",
        startedAtMs,
        status: 400,
        body: {
          error: "Invalid rollback compare payload.",
          details: toPublicValidationDetails(parsed.error),
        },
        headers: rateLimitHeaders(rate),
      });
    }

    const { baseVersion, candidateVersion } = parsed.data;
    const result = await collectRollbackConflictComparison({
      userId,
      baseVersion,
      candidateVersion,
    });

    if (result.status === "missing-revisions") {
      logInfo("Policy rollback conflict comparison missing revisions", {
        ...context,
        userId,
        baseVersion,
        candidateVersion,
        missingVersions: result.missingVersions,
      });

      return jsonWithRequestContext(request, {
        route: "/api/policy/rollback/compare",
        startedAtMs,
        status: 404,
        body: result,
        headers: rateLimitHeaders(rate),
      });
    }

    logInfo("Policy rollback conflict comparison read", {
      ...context,
      userId,
      baseVersion,
      candidateVersion,
      new: result.counts.new,
      resolved: result.counts.resolved,
      changed: result.counts.changed,
    });

    return jsonWithRequestContext(request, {
      route: "/api/policy/rollback/compare",
      startedAtMs,
      status: 200,
      body: result,
      headers: rateLimitHeaders(rate),
    });
  } catch (error) {
    logError("Policy rollback conflict comparison internal error", {
      ...context,
      userId: auth.session.userId,
      detail: error instanceof Error ? error.message : "unknown",
    });

    return jsonWithRequestContext(request, {
      route: "/api/policy/rollback/compare",
      startedAtMs,
      status: 500,
      body: {
        error: error instanceof Error ? error.message : "Failed to compare policy rollback conflicts.",
      },
      headers: rateLimitHeaders(rate),
    });
  }
}
