import { NextRequest } from "next/server";

import { requireActiveAuth } from "@/lib/auth/require-auth";
import { jsonWithRequestContext } from "@/lib/observability/http";
import { getRequestLogContext, logWarn } from "@/lib/observability/logger";
import { consumeRateLimit, rateLimitHeaders } from "@/lib/security/rate-limit";
import { lookupStellarTransactionStatus } from "@/lib/stellar/client";
import { getAuditEntryById } from "@/lib/storage/audit-store";

const ROUTE = "/api/stellar/transaction-status";

/**
 * Read-only reconciliation of a submitted payment against Stellar Testnet.
 *
 * The transaction hash is never accepted from the request. It is resolved from
 * the authenticated user's own audit entry, so a caller cannot query another
 * user's transaction by supplying a hash or a foreign entry id.
 */
export async function GET(request: NextRequest) {
  const startedAtMs = Date.now();
  const context = getRequestLogContext(request, ROUTE);
  const respond = (
    incoming: NextRequest,
    input: Omit<Parameters<typeof jsonWithRequestContext>[1], "route">,
  ) => jsonWithRequestContext(incoming, { ...input, route: ROUTE, noStore: true });

  const rate = await consumeRateLimit(request, {
    key: "stellar-transaction-status",
    limit: 30,
    windowMs: 60_000,
  });

  if (!rate.ok) {
    logWarn("Transaction status route rate limited", context);
    return respond(request, {
      startedAtMs,
      status: 429,
      body: {
        error: "Rate limit exceeded for transaction status lookups.",
        code: "RATE_LIMITED",
      },
      headers: rateLimitHeaders(rate),
    });
  }

  const auth = await requireActiveAuth(request);

  if (!auth.ok) {
    logWarn("Transaction status route unauthorized", context);
    return auth.response;
  }

  const auditEntryId = request.nextUrl.searchParams.get("auditEntryId")?.trim();

  if (!auditEntryId) {
    return respond(request, {
      startedAtMs,
      status: 400,
      body: {
        error: "An auditEntryId query parameter is required.",
        code: "MISSING_AUDIT_ENTRY_ID",
      },
      headers: rateLimitHeaders(rate),
    });
  }

  try {
    const entry = await getAuditEntryById(auth.session.userId, auditEntryId);

    // A missing entry and an entry owned by another user are indistinguishable
    // by design: both answer 404 so the response cannot confirm that a foreign
    // entry or transaction reference exists.
    if (!entry) {
      return respond(request, {
        startedAtMs,
        status: 404,
        body: {
          error: "Audit entry not found.",
          code: "AUDIT_ENTRY_NOT_FOUND",
        },
        headers: rateLimitHeaders(rate),
      });
    }

    if (!entry.stellarTxHash) {
      return respond(request, {
        startedAtMs,
        status: 409,
        body: {
          error: "This audit entry has no submitted transaction to reconcile.",
          code: "NO_TRANSACTION_REFERENCE",
        },
        headers: rateLimitHeaders(rate),
      });
    }

    const result = await lookupStellarTransactionStatus(entry.stellarTxHash);

    return respond(request, {
      startedAtMs,
      status: 200,
      body: { auditEntryId: entry.id, ...result },
      headers: rateLimitHeaders(rate),
    });
  } catch (error) {
    logWarn("Transaction status lookup failed", {
      ...context,
      userId: auth.session.userId,
      detail: error instanceof Error ? error.message : "unknown",
    });

    return respond(request, {
      startedAtMs,
      status: 500,
      body: {
        error: "Transaction status lookup failed.",
        code: "TRANSACTION_STATUS_LOOKUP_FAILED",
      },
      headers: rateLimitHeaders(rate),
    });
  }
}
