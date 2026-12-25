import { NextRequest } from "next/server";

import { markNoStore } from "@/lib/audit/no-store";
import { requireAuth } from "@/lib/auth/require-auth";
import { jsonWithRequestContext } from "@/lib/observability/http";
import { getRequestLogContext, logError, logInfo, logWarn } from "@/lib/observability/logger";
import { countAuditEntriesWithStellarTxHash } from "@/lib/storage/audit-store";

export async function GET(request: NextRequest) {
  const startedAtMs = Date.now();
  const context = getRequestLogContext(request, "/api/audit/count");
  const auth = requireAuth(request, { allowedRoles: ["operator"] });

  if (!auth.ok) {
    logWarn("Audit transaction count unauthorized", context);
    return markNoStore(auth.response);
  }

  try {
    const count = await countAuditEntriesWithStellarTxHash();
    const timestamp = new Date().toISOString();

    logInfo("Audit transaction count success", {
      ...context,
      userId: auth.session.userId,
      count,
    });

    return jsonWithRequestContext(request, {
      route: "/api/audit/count",
      startedAtMs,
      noStore: true,
      status: 200,
      body: { count, timestamp },
    });
  } catch (error) {
    logError("Audit transaction count internal error", {
      ...context,
      userId: auth.session.userId,
      detail: error instanceof Error ? error.message : "unknown",
    });
    return jsonWithRequestContext(request, {
      route: "/api/audit/count",
      startedAtMs,
      noStore: true,
      status: 500,
      body: { error: "Failed to count submitted audit transactions." },
    });
  }
}
