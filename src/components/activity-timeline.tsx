'use client';

import { useCallback, useEffect, useRef, useState } from "react";
import { Clock4, Loader2, RefreshCw, ScrollText, X } from "lucide-react";
import Link from "next/link";

import { DecisionBadge } from "@/components/decision-badge";
import { RelatedDecisionsPanel } from "@/components/related-decisions-panel";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  RelatedDecisionsController,
  type RelatedDecisionsState,
} from "@/lib/audit/related-decisions-client";
import {
  readTransactionStatusResponse,
  reconciliationStatusDetail,
  reconciliationStatusLabel,
  type StellarTransactionReconciliationStatus,
  type TransactionReconciliationView,
} from "@/lib/stellar/reconciliation";
import {
  AUDIT_SELECTION_PARAM,
  applyAuditSelectionToUrl,
  createAuditSelectionLoader,
  parseAuditSelection,
  type AuditSelectionState,
} from "@/lib/audit/selection";
import { formatAuditTimestamp } from "@/lib/utils/format";
import type { AuditEntry } from "@/lib/types/domain";
import type {
  AuditDecisionComparison,
  AuditDecisionProjection,
} from "@/lib/audit/compare";

type ActiveReconciliationRequest = {
  auditEntryId: string;
  requestId: number;
  controller?: AbortController;
};

const RECONCILIATION_TONE: Record<StellarTransactionReconciliationStatus, string> = {
  confirmed: "border-emerald-500/30 bg-emerald-500/10 text-emerald-200",
  unsuccessful: "border-rose-500/30 bg-rose-500/10 text-rose-200",
  not_found: "border-amber-500/30 bg-amber-500/10 text-amber-200",
  unavailable: "border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.35)] text-[hsl(var(--muted-foreground))]",
};

const RECONCILIATION_BUTTON_CLASS =
  "inline-flex items-center gap-1 rounded-md border border-[hsl(var(--border))] px-2 py-1 text-xs font-medium transition-colors hover:border-[hsl(var(--accent)/0.4)] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-60";

async function fetchAuditEntry(entryId: string): Promise<AuditEntry | null> {
  const response = await fetch(`/api/audit/${encodeURIComponent(entryId)}`, {
    cache: "no-store",
  });

  if (response.status === 404) {
    return null;
  }

  if (!response.ok) {
    throw new Error("Failed to load audit entry.");
  }

  const payload = (await response.json()) as { entry?: AuditEntry };
  return payload.entry ?? null;
}

function SelectedEntryPanel({
  selection,
  onClose,
}: {
  selection: AuditSelectionState;
  onClose: () => void;
}) {
  if (selection.status === "idle") {
    return null;
  }

  if (selection.status === "loading") {
    return (
      <Card data-testid="audit-selection-loading">
        <CardContent className="py-6 text-sm text-[hsl(var(--muted-foreground))]">
          Loading decision…
        </CardContent>
      </Card>
    );
  }

  if (selection.status === "missing") {
    // Missing and inaccessible records share this state on purpose: the UI must
    // not tell a caller whether an id exists under another account.
    return (
      <Card data-testid="audit-selection-unavailable">
        <CardContent className="flex items-center justify-between gap-4 py-6 text-sm text-[hsl(var(--muted-foreground))]">
          <span>This decision is no longer available.</span>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-[hsl(var(--border))] px-3 py-1 text-xs text-white"
          >
            Close
          </button>
        </CardContent>
      </Card>
    );
  }

  const { entry } = selection;
  const timeInfo = formatAuditTimestamp(entry.timestamp);

  return (
    <Card data-testid="audit-selection-detail">
      <CardHeader className="flex-row items-start justify-between gap-4">
        <div className="min-w-0">
          <CardDescription>Selected decision</CardDescription>
          <CardTitle className="break-words">{entry.action.name}</CardTitle>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close selected decision"
          className="rounded-md border border-[hsl(var(--border))] p-1 text-[hsl(var(--muted-foreground))]"
        >
          <X aria-hidden="true" className="h-4 w-4" />
        </button>
      </CardHeader>
      <CardContent className="space-y-3 text-sm text-[hsl(var(--muted-foreground))]">
        <div className="flex flex-wrap items-center gap-3">
          <DecisionBadge decision={entry.decision} />
          {timeInfo.isValid && timeInfo.dateTime ? (
            <time dateTime={timeInfo.dateTime}>{timeInfo.formatted}</time>
          ) : (
            <time>{timeInfo.formatted}</time>
          )}
          <span>{entry.action.amountXLM} XLM</span>
        </div>
        <p className="rounded-lg bg-[hsl(var(--muted)/0.35)] px-3 py-2 break-words">
          {entry.explanation}
        </p>
        <p className="inline-flex items-center gap-1 text-xs break-all">
          <ScrollText aria-hidden="true" className="h-3 w-3 shrink-0" /> {entry.id}
        </p>
      </CardContent>
    </Card>
  );
}


function ComparisonSide({
  label,
  side,
  testId,
}: {
  label: string;
  side: AuditDecisionProjection;
  testId: string;
}) {
  return (
    <div className="rounded-lg border border-[hsl(var(--border))] p-3 text-sm" data-testid={testId}>
      <p className="text-xs uppercase tracking-wider text-[hsl(var(--muted-foreground))]">{label}</p>
      {!side.available ? (
        <p className="mt-1 text-[hsl(var(--muted-foreground))]">
          Record not found or not accessible. No data is shown for this entry.
        </p>
      ) : (
        <div className="mt-2 space-y-1">
          <p className="font-mono text-xs break-all">{side.id}</p>
          <p className="font-medium">{side.action?.name ?? "Unknown action"}</p>
          <p>Outcome: {side.decision ?? "Unknown"}</p>
          <p>Analyzer: {side.analyzer.availability}</p>
          <p>Reason code: {side.reasonCode ?? "none"}</p>
          <p className="break-words">
            Triggers: {side.triggeredPolicies.length > 0 ? side.triggeredPolicies.join(", ") : "none"}
          </p>
        </div>
      )}
    </div>
  );
}

function ComparisonPanel({ comparison }: { comparison: AuditDecisionComparison }) {
  return (
    <div className="mt-3 space-y-3" data-testid="audit-comparison">
      <div className="grid gap-3 sm:grid-cols-2">
        <ComparisonSide label="First decision" side={comparison.first} testId="comparison-first" />
        <ComparisonSide label="Second decision" side={comparison.second} testId="comparison-second" />
      </div>
      <div className="rounded-lg bg-[hsl(var(--muted)/0.35)] p-3 text-sm" data-testid="comparison-summary">
        <p>
          Outcome:{" "}
          <span className="font-semibold">
            {comparison.first.available && comparison.second.available
              ? comparison.sameDecision
                ? "Same outcome"
                : "Different outcomes"
              : "Comparison incomplete"}
          </span>
        </p>
        <p>
          Trigger set:{" "}
          <span className="font-semibold">
            {comparison.triggers.sameSet
              ? comparison.triggers.reordered
                ? "Same codes in a different order"
                : "Same trigger codes"
              : "Different trigger codes"}
          </span>
        </p>
        {comparison.triggers.firstOnly.length > 0 || comparison.triggers.secondOnly.length > 0 ? (
          <p>
            First only: {comparison.triggers.firstOnly.join(", ") || "none"} · Second only:{" "}
            {comparison.triggers.secondOnly.join(", ") || "none"}
          </p>
        ) : null}
        <p>
          Analyzer availability: {comparison.analyzer.first} vs {comparison.analyzer.second}
        </p>
        <p>
          Reason codes: {comparison.reasonCodes.first ?? "none"} vs{" "}
          {comparison.reasonCodes.second ?? "none"}
        </p>
        <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
          Payment payloads are excluded from this comparison.
        </p>
      </div>
    </div>
  );
}

export function ActivityTimeline({
  entries = [],
  compact = false,
}: {
  entries?: AuditEntry[];
  compact?: boolean;
}) {
  const [firstSelectionId, setFirstSelectionId] = useState<string | null>(null);
  const [secondSelectionId, setSecondSelectionId] = useState<string | null>(null);
  const [comparison, setComparison] = useState<AuditDecisionComparison | null>(null);
  const [comparisonError, setComparisonError] = useState<string | null>(null);
  const [comparisonLoading, setComparisonLoading] = useState(false);


  const [related, setRelated] = useState<RelatedDecisionsState>({ status: "idle" });
  const [controller] = useState(() => new RelatedDecisionsController(setRelated));
  // Timeline position captured when the panel opens, restored on close.
  const restoreRef = useRef<{ scrollY: number; triggerButton: HTMLElement | null } | null>(
    null,
  );

  const closeRelated = useCallback(() => {
    controller.close();
    const restore = restoreRef.current;
    restoreRef.current = null;
    if (restore) {
      window.scrollTo({ top: restore.scrollY });
      restore.triggerButton?.focus();
    }
  }, [controller]);

  useEffect(() => {
    if (related.status === "idle") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeRelated();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [related.status, closeRelated]);

  useEffect(() => () => controller.close(), [controller]);

  const openRelated = (
    trigger: string,
    entryId: string,
    triggerButton: HTMLElement,
  ) => {
    restoreRef.current = { scrollY: window.scrollY, triggerButton };
    void controller.open(trigger, entryId);
  };

  // The reconciliation state is keyed by audit entry id so a lookup result can
  // only ever decorate the row it belongs to.
  const [reconciliations, setReconciliations] = useState<
    Record<string, TransactionReconciliationView>
  >({});
  const activeRequestRef = useRef<ActiveReconciliationRequest | null>(null);
  const requestCounterRef = useRef(0);

  async function reconcileTransaction(entry: AuditEntry) {
    if (!entry.stellarTxHash) {
      return;
    }

    // Supersede any in-flight lookup. The controller cancels the network
    // request and the request id invalidates its response, so a late answer for
    // a previously selected row can never update the current row's state.
    const previous = activeRequestRef.current;
    previous?.controller?.abort();

    const requestId = requestCounterRef.current + 1;
    requestCounterRef.current = requestId;
    const controller = typeof AbortController === "undefined" ? undefined : new AbortController();
    activeRequestRef.current = { auditEntryId: entry.id, requestId, controller };

    setReconciliations((current) => {
      const next = { ...current };
      if (previous && next[previous.auditEntryId]?.phase === "loading") {
        delete next[previous.auditEntryId];
      }
      next[entry.id] = { phase: "loading" };
      return next;
    });

    let view: TransactionReconciliationView;
    try {
      const response = await fetch(
        `/api/stellar/transaction-status?auditEntryId=${encodeURIComponent(entry.id)}`,
        {
          method: "GET",
          headers: { Accept: "application/json" },
          cache: "no-store",
          signal: controller?.signal,
        },
      );
      view = await readTransactionStatusResponse(response);
    } catch {
      view = {
        phase: "settled",
        status: "unavailable",
        detail: reconciliationStatusDetail("unavailable"),
      };
    }

    if (activeRequestRef.current?.requestId !== requestId) {
      return;
    }

    setReconciliations((current) => ({ ...current, [entry.id]: view }));
  }

  const [selectedEntryId, setSelectedEntryId] = useState<string | null>(null);
  const [selection, setSelection] = useState<AuditSelectionState>({ status: "idle" });

  // The URL is the source of truth, so direct links and back/forward both land
  // on the same selection without keeping a second copy of the history.
  useEffect(() => {
    if (compact) {
      return;
    }

    const syncFromLocation = () => {
      setSelectedEntryId(parseAuditSelection(window.location.search));
    };

    syncFromLocation();
    window.addEventListener("popstate", syncFromLocation);

    return () => {
      window.removeEventListener("popstate", syncFromLocation);
    };
  }, [compact]);

  useEffect(() => {
    if (compact || !selectedEntryId) {
      return;
    }

    const loader = createAuditSelectionLoader(fetchAuditEntry);
    let active = true;

    void loader.load(selectedEntryId).then((result) => {
      if (!active || result.stale) {
        return;
      }

      setSelection(result.state);
    });

    return () => {
      active = false;
      loader.cancel();
    };
  }, [compact, selectedEntryId]);

  // A selection change is visible immediately as "loading"; the effect above
  // only ever settles the state asynchronously, so no effect writes state in
  // the same render pass it was registered in.
  const activeSelection: AuditSelectionState =
    compact || selectedEntryId === null
      ? { status: "idle" }
      : selection.status !== "idle" && selection.entryId === selectedEntryId
        ? selection
        : { status: "loading", entryId: selectedEntryId };

  function selectEntry(entryId: string | null) {
    const url = applyAuditSelectionToUrl(window.location.href, entryId);
    window.history.pushState({ [AUDIT_SELECTION_PARAM]: entryId }, "", url);
    setSelectedEntryId(entryId);
  }

  useEffect(() => {
    if (!firstSelectionId || !secondSelectionId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clear stale comparison when a selection is removed
      setComparison(null);
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clear stale comparison when a selection is removed
      setComparisonError(null);
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clear stale comparison when a selection is removed
      setComparisonLoading(false);
      return;
    }

    let cancelled = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loading indicator for the selected pair
    setComparisonLoading(true);
    setComparisonError(null);
    void fetch(
      `/api/audit/compare?first=${encodeURIComponent(firstSelectionId)}&second=${encodeURIComponent(secondSelectionId)}`,
      { cache: "no-store" },
    )
      .then(async (response) => {
        const payload = (await response.json().catch(() => ({}))) as
          | AuditDecisionComparison
          | { error?: string };
        if (!response.ok) {
          throw new Error(
            "error" in payload && payload.error ? payload.error : "Failed to compare audit entries.",
          );
        }
        return payload as AuditDecisionComparison;
      })
      .then((payload) => {
        if (!cancelled) {
          setComparison(payload);
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setComparison(null);
          setComparisonError(
            error instanceof Error ? error.message : "Failed to compare audit entries.",
          );
        }
      })
      .finally(() => {
        if (!cancelled) {
          setComparisonLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [firstSelectionId, secondSelectionId]);

  if (!entries || entries.length === 0) {
    return (
      <Card>
        <CardContent className="py-10 text-center text-sm text-[hsl(var(--muted-foreground))]">
          No audit entries yet. Run an evaluation in the Console to populate this timeline.
        </CardContent>
      </Card>
    );
  }

  const visible = compact ? entries.slice(0, 5) : entries;

  const firstIsOnCurrentPage =
    firstSelectionId !== null && entries.some((entry) => entry.id === firstSelectionId);

  return (
    <div className="space-y-3">
      {!compact ? (
        <SelectedEntryPanel selection={activeSelection} onClose={() => selectEntry(null)} />
      ) : null}
      {!compact ? (
        <div className="surface rounded-xl p-4" data-testid="audit-comparison-selector">
          <p className="text-sm font-semibold">Compare two decisions</p>
          <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            Choose two entries from your own audit history. The first selection is kept when the
            visible page changes.
          </p>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-xs text-[hsl(var(--muted-foreground))]">
              First entry
              <select
                value={firstSelectionId ?? ""}
                data-testid="comparison-first-select"
                onChange={(event) => setFirstSelectionId(event.target.value || null)}
                className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.35)] px-2 py-1 text-sm"
              >
                <option value="">Select first entry</option>
                {entries.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.id} — {entry.action.name} ({entry.decision})
                  </option>
                ))}
                {firstSelectionId && !firstIsOnCurrentPage ? (
                  <option value={firstSelectionId}>{firstSelectionId} (kept selection)</option>
                ) : null}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-xs text-[hsl(var(--muted-foreground))]">
              Second entry
              <select
                value={secondSelectionId ?? ""}
                data-testid="comparison-second-select"
                onChange={(event) => setSecondSelectionId(event.target.value || null)}
                className="rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.35)] px-2 py-1 text-sm"
              >
                <option value="">Select second entry</option>
                {entries.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.id} — {entry.action.name} ({entry.decision})
                  </option>
                ))}
              </select>
            </label>
          </div>
          {firstSelectionId && !secondSelectionId ? (
            <p className="mt-2 text-xs text-[hsl(var(--muted-foreground))]">
              Select a second entry to compare.
            </p>
          ) : null}
          {comparisonLoading ? (
            <p className="mt-2 text-xs text-[hsl(var(--muted-foreground))]">Loading comparison...</p>
          ) : null}
          {comparisonError ? (
            <p role="alert" className="mt-2 text-sm text-red-400" data-testid="comparison-error">
              {comparisonError}
            </p>
          ) : null}
          {comparison ? <ComparisonPanel comparison={comparison} /> : null}
        </div>
      ) : null}
      <div className="relative space-y-3">
        {!compact ? (
          <div className="absolute bottom-0 left-[7px] top-0 hidden w-px bg-[hsl(var(--border))] md:block" />
        ) : null}
        {visible.map((entry) => {
          const timeInfo = formatAuditTimestamp(entry.timestamp);
          const isSelected = !compact && selectedEntryId === entry.id;

          return (
            <div
              key={entry.id}
              data-testid={`audit-entry-${entry.id}`}
              className={`relative surface rounded-xl p-4 transition hover:border-[hsl(var(--accent)/0.15)] ${
                compact ? "" : "md:ml-5"
              } ${isSelected ? "border-[hsl(var(--accent)/0.5)]" : ""}`}
            >
              {!compact ? (
                <div className="absolute -left-[3px] top-6 hidden h-2 w-2 rounded-full border border-[hsl(var(--accent)/0.5)] bg-[hsl(var(--accent)/0.3)] md:block" />
              ) : null}
              <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
                <div className="min-w-0 flex-1">
                  <p className="font-medium break-words">{entry.action.name}</p>
                  <p className="mt-0.5 text-xs text-[hsl(var(--muted-foreground))]">
                    {timeInfo.isValid && timeInfo.dateTime ? (
                      <time dateTime={timeInfo.dateTime}>{timeInfo.formatted}</time>
                    ) : (
                      <time>{timeInfo.formatted}</time>
                    )}{" "}
                    · {entry.action.amountXLM} XLM
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2 sm:block">
                  <DecisionBadge decision={entry.decision} />
                </div>
              </div>
              {!compact ? (
                <div className="mt-3 space-y-2 text-sm text-[hsl(var(--muted-foreground))]">
                  <p className="rounded-lg bg-[hsl(var(--muted)/0.35)] px-3 py-2 break-words">
                    {entry.explanation}
                  </p>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="inline-flex items-center gap-1 text-xs break-all">
                      <ScrollText aria-hidden="true" className="h-3 w-3 shrink-0" /> {entry.id}
                    </p>
                    <button
                      type="button"
                      onClick={() => selectEntry(entry.id)}
                      aria-pressed={isSelected}
                      data-testid={`audit-entry-select-${entry.id}`}
                      className="rounded-md border border-[hsl(var(--border))] px-3 py-1 text-xs text-white"
                    >
                      View decision
                    </button>
                  </div>
                <p>
                  <Link
                    href={`/activity/${encodeURIComponent(entry.id)}`}
                    aria-label={`View payment journey for ${entry.action.name}, ${timeInfo.formatted}`}
                    className="text-xs underline underline-offset-4"
                  >
                    View payment journey
                  </Link>
                </p>
                {entry.triggeredPolicies.length > 0 ? (
                  <div className="flex flex-wrap gap-2">
                    {[...new Set(entry.triggeredPolicies)].map((trigger) => (
                      <button
                        key={trigger}
                        type="button"
                        onClick={(event) =>
                          openRelated(trigger, entry.id, event.currentTarget)
                        }
                        aria-label={`View related decisions for ${trigger}`}
                        className="rounded-full border border-[hsl(var(--border))] px-2.5 py-1 font-mono text-xs transition hover:border-[hsl(var(--accent)/0.4)] hover:bg-[hsl(var(--muted)/0.35)]"
                      >
                        {trigger}
                      </button>
                    ))}
                  </div>
                ) : null}
                </div>
              ) : (
                <p className="mt-2 truncate text-xs text-[hsl(var(--muted-foreground))]">
                  {entry.explanation}
                </p>
              )}
            {entry.stellarTxHash ? (
              <TransactionReconciliationControl
                entry={entry}
                reconciliation={reconciliations[entry.id]}
                onCheck={reconcileTransaction}
              />
            ) : null}
            {!compact ? (
              <div className="mt-2 grid gap-2 sm:grid-cols-3">
                <div className="rounded-lg bg-[hsl(var(--muted)/0.35)] px-3 py-2 text-xs">
                  <p className="mb-0.5 uppercase tracking-wider text-[hsl(var(--accent))]">Tool</p>
                  <p className="truncate" title={entry.action.name}>
                    {entry.action.name}
                  </p>
                </div>
                <div className="rounded-lg bg-[hsl(var(--muted)/0.35)] px-3 py-2 text-xs">
                  <p className="mb-0.5 uppercase tracking-wider text-[hsl(var(--accent))]">Amount</p>
                  {entry.action.amountXLM} XLM
                </div>
                <div className="rounded-lg bg-[hsl(var(--muted)/0.35)] px-3 py-2 text-xs">
                  <p className="mb-0.5 inline-flex items-center gap-1 uppercase tracking-wider text-[hsl(var(--accent))]">
                    <Clock4 aria-hidden="true" className="h-3 w-3" /> Time
                  </p>
                  {timeInfo.isValid && timeInfo.dateTime ? (
                    <time dateTime={timeInfo.dateTime}>{timeInfo.timeOnly}</time>
                  ) : (
                    <time>{timeInfo.timeOnly}</time>
                  )}
                </div>
              </div>
            ) : null}
          </div>
        );
      })}
      </div>
      {related.status !== "idle" ? (
        <RelatedDecisionsPanel state={related} onClose={closeRelated} />
      ) : null}
    </div>
  );
}

/**
 * On-demand, read-only network check for one activity entry. It renders a
 * lookup button, a refresh action once a result exists, and the current
 * reconciliation state. It never triggers a payment.
 */
function TransactionReconciliationControl({
  entry,
  reconciliation,
  onCheck,
}: {
  entry: AuditEntry;
  reconciliation?: TransactionReconciliationView;
  onCheck: (entry: AuditEntry) => Promise<void>;
}) {
  const loading = reconciliation?.phase === "loading";
  const settled = reconciliation?.phase === "settled" ? reconciliation : undefined;
  const actionLabel = reconciliation ? "Refresh status" : "Check Testnet status";

  return (
    <div
      className="mt-3 flex flex-wrap items-center gap-2 text-xs"
      data-testid="transaction-reconciliation"
      data-reconciliation-entry={entry.id}
      data-reconciliation-state={loading ? "loading" : settled ? settled.status : "idle"}
    >
      <button
        type="button"
        onClick={() => void onCheck(entry)}
        disabled={loading}
        data-action="check-transaction-status"
        aria-label={`${actionLabel} for ${entry.action.name}`}
        className={RECONCILIATION_BUTTON_CLASS}
      >
        {loading ? (
          <>
            <Loader2 aria-hidden="true" className="h-3 w-3 animate-spin" />
            Checking Testnet…
          </>
        ) : (
          <>
            <RefreshCw aria-hidden="true" className="h-3 w-3" />
            {actionLabel}
          </>
        )}
      </button>
      {loading ? (
        <span role="status" className="text-[hsl(var(--muted-foreground))]">
          Checking the Testnet network…
        </span>
      ) : null}
      {settled ? (
        <span
          role="status"
          data-status={settled.status}
          className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 font-medium ${RECONCILIATION_TONE[settled.status]}`}
        >
          {reconciliationStatusLabel(settled.status)}
          {settled.ledger === undefined ? null : ` · ledger ${settled.ledger}`}
        </span>
      ) : null}
      {settled ? (
        <span className="text-[hsl(var(--muted-foreground))]">{settled.detail}</span>
      ) : null}
    </div>
  );
}
