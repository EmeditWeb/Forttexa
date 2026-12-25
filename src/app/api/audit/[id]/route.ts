import { NextRequest } from "next/server";

import { isValidAuditEntryId } from "@/lib/audit/entry-id";
import { markNoStore } from "@/lib/audit/no-store";
import { requireActiveAuth } from "@/lib/auth/require-auth";
import { jsonWithRequestContext } from "@/lib/observability/http";
import { getRequestLogContext, logError, logWarn } from "@/lib/observability/logger";
import { getAuditEntryForUser, redactAuditEntry } from "@/lib/storage/audit-store";

type AuditEntryResponse = {
  entry: ReturnType<typeof redactAuditEntry>;
};

const NOT_FOUND_BODY = {
  error: "Audit entry not found.",
  code: "audit_entry_not_found",
} as const;

/**
 * Single audit record lookup for deep links.
 *
 * The lookup is scoped to the authenticated user, and a record owned by another
 * account produces byte-identical output to an id that never existed, so the
 * route cannot be used to probe other accounts' history.
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const startedAtMs = Date.now();
  const logContext = getRequestLogContext(request, "/api/audit/[id]");
  const auth = await requireActiveAuth(request);

  if (!auth.ok) {
    logWarn("Audit entry lookup unauthorized", logContext);
    return markNoStore(auth.response);
  }

  const { id } = await context.params;
  const entryId = typeof id === "string" ? id : "";

  // An impossible id is answered exactly like a miss: no storage probe, and no
  // signal that differs from an existing record owned by someone else.
  if (!isValidAuditEntryId(entryId)) {
    return jsonWithRequestContext(request, {
      route: "/api/audit/[id]",
      startedAtMs,
      noStore: true,
      status: 404,
      body: NOT_FOUND_BODY,
    });
  }

  try {
    const entry = await getAuditEntryForUser(auth.session.userId, entryId);

    if (!entry) {
      logWarn("Audit entry lookup missed", {
        ...logContext,
        userId: auth.session.userId,
      });
      return jsonWithRequestContext(request, {
        route: "/api/audit/[id]",
        startedAtMs,
        noStore: true,
        status: 404,
        body: NOT_FOUND_BODY,
      });
    }

    return jsonWithRequestContext(request, {
      route: "/api/audit/[id]",
      startedAtMs,
      noStore: true,
      status: 200,
      body: { entry: redactAuditEntry(entry) } satisfies AuditEntryResponse,
    });
  } catch (error) {
    logError("Audit entry lookup failed", {
      ...logContext,
      userId: auth.session.userId,
      detail: error instanceof Error ? error.message : "unknown",
    });

    return jsonWithRequestContext(request, {
      route: "/api/audit/[id]",
      startedAtMs,
      noStore: true,
      status: 500,
      body: { error: "Failed to load audit entry." },
    });
  }
}
