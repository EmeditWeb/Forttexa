'use client';

import { X } from "lucide-react";

import { DecisionBadge } from "@/components/decision-badge";
import type { RelatedDecisionsState } from "@/lib/audit/related-decisions-client";
import { formatAuditTimestamp } from "@/lib/utils/format";

/**
 * Side panel listing other decisions affected by one policy trigger (#87).
 * Presentational: the timeline owns the controller, scroll/focus restore,
 * and closing (which aborts a pending request).
 */
export function RelatedDecisionsPanel({
  state,
  onClose,
}: {
  state: Exclude<RelatedDecisionsState, { status: "idle" }>;
  onClose: () => void;
}) {
  return (
    <aside
      role="dialog"
      aria-label={`Related decisions for ${state.trigger}`}
      data-testid="related-decisions-panel"
      className="fixed inset-y-0 right-0 z-40 flex w-full max-w-md flex-col border-l border-[hsl(var(--border))] bg-[hsl(var(--background))] shadow-xl"
    >
      <div className="flex items-start justify-between gap-3 border-b border-[hsl(var(--border))] p-4">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold">Related decisions</h2>
          <p className="mt-0.5 break-all font-mono text-xs text-[hsl(var(--muted-foreground))]">
            {state.trigger}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close related decisions"
          className="shrink-0 rounded-lg border border-[hsl(var(--border))] p-1.5 transition hover:bg-[hsl(var(--muted)/0.35)]"
        >
          <X aria-hidden="true" className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-4">
        {state.status === "loading" ? (
          <p className="text-sm text-[hsl(var(--muted-foreground))]">
            Loading related decisions…
          </p>
        ) : state.status === "error" ? (
          <p role="alert" className="text-sm text-[hsl(var(--muted-foreground))]">
            {state.message}
          </p>
        ) : state.entries.length === 0 ? (
          <p className="text-sm text-[hsl(var(--muted-foreground))]">
            No other decisions were affected by this trigger.
          </p>
        ) : (
          <ul className="space-y-3">
            {state.entries.map((entry) => {
              const timeInfo = formatAuditTimestamp(entry.timestamp);
              return (
                <li
                  key={entry.id}
                  className="rounded-xl border border-[hsl(var(--border))] p-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <p className="min-w-0 break-words font-medium">{entry.action.name}</p>
                    <DecisionBadge decision={entry.decision} />
                  </div>
                  <p className="mt-0.5 text-xs text-[hsl(var(--muted-foreground))]">
                    {timeInfo.isValid && timeInfo.dateTime ? (
                      <time dateTime={timeInfo.dateTime}>{timeInfo.formatted}</time>
                    ) : (
                      <time>{timeInfo.formatted}</time>
                    )}{" "}
                    · {entry.action.amountXLM} XLM
                  </p>
                  <p className="mt-2 break-words rounded-lg bg-[hsl(var(--muted)/0.35)] px-3 py-2 text-sm text-[hsl(var(--muted-foreground))]">
                    {entry.explanation}
                  </p>
                  <p className="mt-2 break-all text-xs text-[hsl(var(--muted-foreground))]">
                    {entry.id}
                  </p>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  );
}
