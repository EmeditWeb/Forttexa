import { NextRequest } from "next/server";

import { compareAuditEntries } from "@/lib/audit/compare";
import { requireAuth } from "@/lib/auth/require-auth";
import { jsonWithRequestContext } from "@/lib/observability/http";
import { getRequestLogContext, logError, logInfo, logWarn } from "@/lib/observability/logger";
import { getAuditEntriesByIds } from "@/lib/storage/audit-store";

const MAX_ENTRY_ID_LENGTH = 200;

function readEntryId(request: NextRequest, ...names: string[]): string | null {
  for (const name of names) {
    const value = request.nextUrl.searchParams.get(name)?.trim();
    if (value) {
      return value;
    }
  }
  return null;
}

export async function GET(request: NextRequest) {
  const startedAtMs = Date.now();
  const context = getRequestLogContext(request, "/api/audit/compare");
  const auth = requireAuth(request);

  if (!auth.ok) {
    logWarn("Audit compare unauthorized", context);
    return auth.response;
  }

  const firstId = readEntryId(request, "first", "firstId");
  const secondId = readEntryId(request, "second", "secondId");

  if (
    !firstId ||
    !secondId ||
    firstId.length > MAX_ENTRY_ID_LENGTH ||
    secondId.length > MAX_ENTRY_ID_LENGTH
  ) {
    return jsonWithRequestContext(request, {
      route: "/api/audit/compare",
      startedAtMs,
      noStore: true,
      status: 400,
      body: {
        error: "Both first and second audit entry ids are required.",
        code: "invalid_compare_parameters",
      },
    });
  }

  try {
    // User-scoped read: entries belonging to another account resolve to null.
    const [firstEntry, secondEntry] = await getAuditEntriesByIds(auth.session.userId, [
      firstId,
      secondId,
    ]);

    const comparison = compareAuditEntries({
      first: firstEntry,
      second: secondEntry,
      firstId,
      secondId,
    });

    logInfo("Audit compare read", {
      ...context,
      userId: auth.session.userId,
      firstAvailable: comparison.first.available,
      secondAvailable: comparison.second.available,
    });

    return jsonWithRequestContext(request, {
      route: "/api/audit/compare",
      startedAtMs,
      noStore: true,
      status: 200,
      body: comparison,
    });
  } catch (error) {
    logError("Audit compare internal error", {
      ...context,
      userId: auth.session.userId,
      detail: error instanceof Error ? error.message : "unknown",
    });

    return jsonWithRequestContext(request, {
      route: "/api/audit/compare",
      startedAtMs,
      noStore: true,
      status: 500,
      body: { error: "Failed to compare audit entries." },
    });
  }
}
