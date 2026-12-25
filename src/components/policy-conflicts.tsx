import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import type { PolicyConflictOccurrence, PolicyListConflict, PolicyListField } from "@/lib/policy/conflicts";

export const POLICY_CONFLICTS_TITLE_ID = "policy-conflicts-title";

export const POLICY_LIST_LABELS: Record<PolicyListField, string> = {
  allowedDomains: "Allowed domains",
  blockedDomains: "Blocked domains",
  allowedTools: "Allowed tools",
  blockedTools: "Blocked tools",
};

export function policyListInputId(field: PolicyListField) {
  return `policy-list-${field}`;
}

export function PolicyConflicts({
  conflicts,
  canEdit,
  removed,
  onJump,
  onRemove,
  onUndo,
}: {
  conflicts: readonly PolicyListConflict[];
  canEdit: boolean;
  /** The last removal, while it can still be undone. */
  removed: PolicyConflictOccurrence | null;
  onJump: (occurrence: PolicyConflictOccurrence) => void;
  onRemove: (occurrence: PolicyConflictOccurrence) => void;
  onUndo: () => void;
}) {
  return (
    <Card data-testid="policy-conflicts">
      <CardHeader>
        <h3
          id={POLICY_CONFLICTS_TITLE_ID}
          tabIndex={-1}
          className="text-lg font-semibold tracking-tight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--ring))]"
        >
          Allow and block conflicts
        </h3>
        <CardDescription>
          Entries in this draft that are on both an allow and a block list. Domains are compared in normalized form,
          tool names exactly as typed.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p role="status">
          {conflicts.length === 0
            ? "No conflicts in this draft."
            : `${conflicts.length} conflicting ${conflicts.length === 1 ? "entry" : "entries"} in this draft.`}
        </p>

        {removed ? (
          <p className="flex flex-wrap items-center gap-2">
            <span className="break-all">
              Removed {removed.value} from {POLICY_LIST_LABELS[removed.field]}, line {removed.row + 1}.
            </span>
            <Button variant="outline" size="sm" disabled={!canEdit} onClick={onUndo} data-testid="undo-conflict-removal">
              Undo removal
            </Button>
          </p>
        ) : null}

        {conflicts.length > 0 ? (
          <ul className="space-y-3">
            {conflicts.map((conflict) => (
              <li
                key={`${conflict.kind}:${conflict.value}`}
                className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3"
              >
                <p className="font-medium">
                  <span className="break-all font-mono">{conflict.value}</span>{" "}
                  <span className="text-xs text-[hsl(var(--muted-foreground))]">{conflict.kind}</span>
                </p>
                <ul className="mt-2 space-y-2">
                  {[...conflict.allowed, ...conflict.blocked].map((occurrence) => {
                    const location = `${POLICY_LIST_LABELS[occurrence.field]}, line ${occurrence.row + 1}`;
                    return (
                      <li
                        key={`${occurrence.field}:${occurrence.row}`}
                        className="flex flex-wrap items-center justify-between gap-2"
                      >
                        <span className="min-w-0 break-all">
                          {location}: <span className="font-mono">{occurrence.value}</span>
                        </span>
                        <span className="flex gap-2">
                          <Button
                            variant="outline"
                            size="sm"
                            aria-label={`Go to ${location}`}
                            onClick={() => onJump(occurrence)}
                          >
                            Go to line
                          </Button>
                          {canEdit ? (
                            <Button
                              variant="danger"
                              size="sm"
                              aria-label={`Remove ${occurrence.value} from ${location}`}
                              onClick={() => onRemove(occurrence)}
                            >
                              Remove
                            </Button>
                          ) : null}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </li>
            ))}
          </ul>
        ) : null}
      </CardContent>
    </Card>
  );
}
