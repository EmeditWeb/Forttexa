import { NextRequest } from "next/server";

import { requireAuth } from "@/lib/auth/require-auth";
import { AUDIT_PAGE_MAX_OFFSET, parseAuditPagination } from "@/lib/audit/pagination";
import { jsonWithRequestContext } from "@/lib/observability/http";
import {
  listRelatedAuditEntries,
  redactAuditEntry,
  RELATED_TRIGGER_CODE_PATTERN,
} from "@/lib/storage/audit-store";

/**
 * Related decisions by policy trigger (#87).
 *
 * Authenticated lookup scoped to the current user: other audit entries whose
 * triggeredPolicies contain the exact trigger code, with bounded pagination
 * (same limit/cursor contract as /api/audit). `excludeId` omits the entry
 * being investigated. Entries are redacted before they leave the server.
 */
export async function GET(request: NextRequest) {
  const startedAtMs = Date.now();
  const auth = requireAuth(request);
  if (!auth.ok) {
    return auth.response;
  }

  const params = request.nextUrl.searchParams;
  const triggerValues = params.getAll("trigger");
  const trigger = triggerValues.length === 1 ? triggerValues[0] : null;
  if (!trigger || !RELATED_TRIGGER_CODE_PATTERN.test(trigger)) {
    return jsonWithRequestContext(request, {
      route: "/api/audit/related",
      startedAtMs,
      status: 400,
      body: {
        error: "A single valid 'trigger' code is required.",
        code: "invalid_trigger_code",
      },
    });
  }

  const excludeValues = params.getAll("excludeId");
  if (excludeValues.length > 1 || (excludeValues[0]?.length ?? 0) > 200) {
    return jsonWithRequestContext(request, {
      route: "/api/audit/related",
      startedAtMs,
      status: 400,
      body: {
        error: "Invalid 'excludeId' parameter.",
        code: "invalid_exclude_id",
      },
    });
  }

  const parsedPagination = parseAuditPagination(params);
  if (!parsedPagination.ok) {
    return jsonWithRequestContext(request, {
      route: "/api/audit/related",
      startedAtMs,
      status: 400,
      body: {
        error: "Invalid audit pagination parameters.",
        code: parsedPagination.code,
      },
    });
  }

  const userId = auth.session.userId;
  const { limit, offset } = parsedPagination.pagination;
  const page = await listRelatedAuditEntries(
    userId,
    trigger,
    { limit: limit + 1, offset },
    { excludeEntryId: excludeValues[0] || undefined },
  );
  const hasMore = page.length > limit;
  const nextCursor =
    hasMore && offset + limit <= AUDIT_PAGE_MAX_OFFSET
      ? String(offset + limit)
      : null;

  return jsonWithRequestContext(request, {
    route: "/api/audit/related",
    startedAtMs,
    status: 200,
    noStore: true,
    body: {
      entries: page.slice(0, limit).map((entry) => redactAuditEntry(entry)),
      trigger,
      pagination: { limit, offset, nextCursor },
    },
  });
}
