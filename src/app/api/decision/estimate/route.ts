import { NextRequest } from "next/server";
import { z } from "zod";

import { requireAuth } from "@/lib/auth/require-auth";
import { estimateAllowance } from "@/lib/decision/allowance-estimate";
import { jsonWithRequestContext } from "@/lib/observability/http";
import { getRequestLogContext, logError, logWarn } from "@/lib/observability/logger";
import { consumeRateLimit, rateLimitHeaders } from "@/lib/security/rate-limit";
import { getDailyUsage } from "@/lib/storage/audit-store";
import { getPolicyConfig } from "@/lib/storage/policy-store";

const ROUTE = "/api/decision/estimate";

const estimateRequestSchema = z.object({
  amountXLM: z.string().trim().min(1).max(40),
});

/**
 * Read-only estimate of how an amount uses the current spending allowance.
 *
 * It reads the active policy and the caller's usage and compares the amount
 * with the per-transaction and daily limits in exact stroops. It never calls
 * `consumeUsage`, never appends an audit entry and never builds a payment, so
 * it is safe to call on every edit. `POST /api/decision` stays authoritative.
 */
export async function POST(request: NextRequest) {
  const startedAtMs = Date.now();
  const context = getRequestLogContext(request, ROUTE);
  const auth = requireAuth(request, { allowedRoles: ["operator", "signer", "viewer"] });
  if (!auth.ok) {
    logWarn("Allowance estimate unauthorized", context);
    return auth.response;
  }

  const rate = await consumeRateLimit(request, {
    key: "decision-estimate",
    limit: 60,
    windowMs: 60_000,
  });
  if (!rate.ok) {
    logWarn("Allowance estimate rate limited", { ...context, userId: auth.session.userId });
    return jsonWithRequestContext(request, {
      route: ROUTE,
      startedAtMs,
      status: 429,
      body: { error: "Rate limit exceeded for the allowance estimate." },
      headers: rateLimitHeaders(rate),
    });
  }

  const body = estimateRequestSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) {
    return jsonWithRequestContext(request, {
      route: ROUTE,
      startedAtMs,
      status: 400,
      body: { error: "Invalid estimate request body." },
      headers: rateLimitHeaders(rate),
    });
  }

  try {
    const { policy } = await getPolicyConfig();
    const usage = await getDailyUsage(auth.session.userId);
    return jsonWithRequestContext(request, {
      route: ROUTE,
      startedAtMs,
      status: 200,
      body: estimateAllowance(body.data.amountXLM, policy, usage),
      headers: { ...rateLimitHeaders(rate), "Cache-Control": "no-store" },
    });
  } catch {
    logError("Allowance estimate failed", { ...context, userId: auth.session.userId });
    return jsonWithRequestContext(request, {
      route: ROUTE,
      startedAtMs,
      status: 500,
      body: { error: "The allowance estimate is unavailable." },
      headers: rateLimitHeaders(rate),
    });
  }
}
