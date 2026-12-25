import { NextRequest } from "next/server";

import { markNoStore } from "@/lib/audit/no-store";
import { requireActiveAuth } from "@/lib/auth/require-auth";
import { jsonWithRequestContext } from "@/lib/observability/http";
import { getRequestLogContext, logError, logWarn } from "@/lib/observability/logger";
import { getInFlightLeaseSummary } from "@/lib/storage/submit-idempotency-store";

export type SubmitLeaseSummaryResponse = {
  active: number;
  expired: number;
  unknownExpiry: number;
  collectedAt: string;
};

/**
 * Operator-only, read-only view of unresolved submission leases.
 *
 * The response is deliberately aggregate-only: it carries the three counts and
 * the reference time they were classified against. Idempotency keys, request
 * hashes, stored results, transaction ids, and per-lease rows are never read
 * into the body.
 */
export async function GET(request: NextRequest) {
  const startedAtMs = Date.now();
  const context = getRequestLogContext(request, "/api/ops/submit-leases");
  const auth = await requireActiveAuth(request, { allowedRoles: ["operator"] });

  if (!auth.ok) {
    logWarn("Submit lease summary unauthorized", context);
    return markNoStore(auth.response);
  }

  // One reference time classifies every lease and is the collection time
  // reported back, so the counts cannot disagree about "now".
  const referenceTimeMs = Date.now();

  try {
    const counts = await getInFlightLeaseSummary(referenceTimeMs);

    return jsonWithRequestContext(request, {
      route: "/api/ops/submit-leases",
      startedAtMs,
      noStore: true,
      status: 200,
      body: {
        active: counts.active,
        expired: counts.expired,
        unknownExpiry: counts.unknownExpiry,
        collectedAt: new Date(referenceTimeMs).toISOString(),
      } satisfies SubmitLeaseSummaryResponse,
    });
  } catch (error) {
    logError("Submit lease summary failed", {
      ...context,
      userId: auth.session.userId,
      detail: error instanceof Error ? error.message : "unknown",
    });

    return jsonWithRequestContext(request, {
      route: "/api/ops/submit-leases",
      startedAtMs,
      noStore: true,
      status: 500,
      body: { error: "Failed to summarize submit leases." },
    });
  }
}
