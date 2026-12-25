import { NextRequest } from "next/server";

import { requireAuth } from "@/lib/auth/require-auth";
import { jsonWithRequestContext } from "@/lib/observability/http";
import { getRequestLogContext, logError, logInfo, logWarn } from "@/lib/observability/logger";
import {
  parseAnalyzerAvailabilityWindow,
} from "@/lib/ops/analyzer-availability";
import { getAnalyzerAvailabilitySummary } from "@/lib/storage/audit-store";

export async function GET(request: NextRequest) {
  const startedAtMs = Date.now();
  const context = getRequestLogContext(request, "/api/audit/analyzer-availability");
  const auth = requireAuth(request, { allowedRoles: ["operator"] });

  if (!auth.ok) {
    logWarn("Analyzer availability unauthorized", context);
    return auth.response;
  }

  const windowMinutes = parseAnalyzerAvailabilityWindow(
    request.nextUrl.searchParams.get("window"),
  );
  if (windowMinutes === null) {
    return jsonWithRequestContext(request, {
      route: "/api/audit/analyzer-availability",
      startedAtMs,
      noStore: true,
      status: 400,
      body: {
        error: "Invalid window. Use one of: 15, 60, 360, 1440.",
        code: "invalid_analyzer_window",
      },
    });
  }

  try {
    const summary = await getAnalyzerAvailabilitySummary({ windowMinutes });

    logInfo("Analyzer availability summary read", {
      ...context,
      userId: auth.session.userId,
      windowMinutes,
      total: summary.totals.total,
      degraded: summary.totals.degraded,
      unknown: summary.totals.unknown,
    });

    return jsonWithRequestContext(request, {
      route: "/api/audit/analyzer-availability",
      startedAtMs,
      noStore: true,
      status: 200,
      body: { summary },
    });
  } catch (error) {
    logError("Analyzer availability internal error", {
      ...context,
      userId: auth.session.userId,
      detail: error instanceof Error ? error.message : "unknown",
    });

    return jsonWithRequestContext(request, {
      route: "/api/audit/analyzer-availability",
      startedAtMs,
      noStore: true,
      status: 500,
      body: { error: "Failed to load analyzer availability." },
    });
  }
}
