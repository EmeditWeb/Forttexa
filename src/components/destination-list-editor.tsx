"use client";

import { useCallback, useMemo, useState } from "react";

import {
  canonicalDestination,
  type BulkEdit,
  type BulkEditResult,
  type RuleListField,
} from "@/lib/policy/domain";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

interface DestinationListEditorProps {
  field: RuleListField;
  label: string;
  values: string[];
  selected: Set<string>;
  onSelectionChange: (selected: Set<string>) => void;
  disabled: boolean;
  /** The staged edit awaiting apply for this field, if any. */
  pendingEdit: BulkEdit | null;
  /** Preview result for the staged edit. */
  preview: BulkEditResult | null;
  onPreviewEdit: (edit: BulkEdit) => void;
  onApplyEdit: () => void;
  onRevertEdit: () => void;
  /** Eligible move targets for this field. */
  moveTargets: Array<{ field: RuleListField; label: string }>;
}

export function DestinationListEditor({
  field,
  label,
  values,
  selected,
  onSelectionChange,
  disabled,
  pendingEdit,
  preview,
  onPreviewEdit,
  onApplyEdit,
  onRevertEdit,
  moveTargets,
}: DestinationListEditorProps) {
  const [filter, setFilter] = useState("");
  const [moveTarget, setMoveTarget] = useState<RuleListField | null>(null);

  const filteredValues = useMemo(() => {
    const term = filter.toLowerCase();
    return values.filter((value) => value.toLowerCase().includes(term));
  }, [values, filter]);

  const isSelected = useCallback(
    (value: string) => {
      const canon = canonicalDestination(value, field);
      return canon !== null && selected.has(canon);
    },
    [field, selected],
  );

  const toggleSelection = useCallback(
    (value: string) => {
      const canon = canonicalDestination(value, field);
      if (canon === null) return;
      const next = new Set(selected);
      if (next.has(canon)) next.delete(canon);
      else next.add(canon);
      onSelectionChange(next);
    },
    [field, selected, onSelectionChange],
  );

  const selectAllVisible = useCallback(() => {
    const next = new Set(selected);
    for (const value of filteredValues) {
      const canon = canonicalDestination(value, field);
      if (canon) next.add(canon);
    }
    onSelectionChange(next);
  }, [field, selected, filteredValues, onSelectionChange]);

  const deselectAll = useCallback(() => {
    const next = new Set(selected);
    for (const value of filteredValues) {
      const canon = canonicalDestination(value, field);
      if (canon) next.delete(canon);
    }
    onSelectionChange(next);
  }, [field, selected, filteredValues, onSelectionChange]);

  const selectedCount = useMemo(() => {
    let count = 0;
    for (const value of filteredValues) {
      if (isSelected(value)) count++;
    }
    return count;
  }, [filteredValues, isSelected]);

  const hasSelection = selected.size > 0;

  const startRemove = useCallback(() => {
    const edit: BulkEdit = { field, operation: "remove", selections: Array.from(selected) };
    onPreviewEdit(edit);
  }, [field, selected, onPreviewEdit]);

  const startMove = useCallback(() => {
    if (!moveTarget) return;
    const edit: BulkEdit = {
      field,
      operation: "move",
      selections: Array.from(selected),
      targetField: moveTarget,
    };
    onPreviewEdit(edit);
  }, [field, selected, moveTarget, onPreviewEdit]);

  const handleApply = useCallback(() => {
    onApplyEdit();
  }, [onApplyEdit]);

  const handleRevert = useCallback(() => {
    onRevertEdit();
  }, [onRevertEdit]);

  return (
    <Card>
      <CardHeader>
        <CardTitle>{label}</CardTitle>
        <CardDescription>
          {values.length} destination(s){selectedCount > 0 ? `, ${selectedCount} selected` : ""}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center gap-2">
          <Input
            placeholder="Search destinations…"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            disabled={disabled}
          />
          <div className="flex gap-1">
            <Button size="sm" variant="outline" disabled={disabled || filteredValues.length === 0} onClick={selectAllVisible}>
              Select all visible
            </Button>
            <Button size="sm" variant="outline" disabled={disabled || !hasSelection} onClick={deselectAll}>
              Deselect all
            </Button>
          </div>
        </div>

        <div className="max-h-60 overflow-y-auto rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.2)] p-2 space-y-1">
          {filteredValues.length === 0 ? (
            <p className="text-xs text-[hsl(var(--muted-foreground))] italic px-2">No matching destinations.</p>
          ) : (
            filteredValues.map((value) => {
              const checked = isSelected(value);
              return (
                <div
                  key={value}
                  className="flex items-center justify-between rounded px-2 py-1 text-xs cursor-pointer hover:bg-[hsl(var(--accent)/0.1)]"
                >
                  <label className="flex items-center gap-2 select-none w-full">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={disabled}
                      onChange={() => toggleSelection(value)}
                      aria-label={`Toggle ${value}`}
                    />
                    <span className="truncate text-[hsl(var(--foreground))]">{value}</span>
                  </label>
                </div>
              );
            })
          )}
        </div>

        {hasSelection ? (
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button size="sm" variant="danger" disabled={disabled} onClick={startRemove}>
              Remove selected
            </Button>
            {moveTargets.length > 0 ? (
              <>
                <select
                  value={moveTarget ?? ""}
                  onChange={(event) => setMoveTarget((event.target.value as RuleListField) || null)}
                  disabled={disabled}
                  className="rounded border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.3)] px-2 py-1 text-xs text-[hsl(var(--foreground))] focus-visible:outline-none"
                >
                  <option value="">Move to…</option>
                  {moveTargets.map((target) => (
                    <option key={target.field} value={target.field}>
                      {target.label}
                    </option>
                  ))}
                </select>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disabled || !moveTarget}
                  onClick={startMove}
                >
                  Move
                </Button>
              </>
            ) : null}
          </div>
        ) : null}

        {preview ? (
          <BulkEditPreview
            field={field}
            preview={preview}
            pendingEdit={pendingEdit}
            onApply={handleApply}
            onRevert={handleRevert}
            disabled={disabled}
          />
        ) : null}
      </CardContent>
    </Card>
  );
}

interface BulkEditPreviewProps {
  field: RuleListField;
  preview: BulkEditResult;
  pendingEdit: BulkEdit | null;
  onApply: () => void;
  onRevert: () => void;
  disabled: boolean;
}

function BulkEditPreview({
  field,
  preview,
  pendingEdit,
  onApply,
  onRevert,
  disabled,
}: BulkEditPreviewProps) {
  const { valid, conflicts, applied, dropped } = preview;

  return (
    <Card className="border-[hsl(var(--accent))] bg-[hsl(var(--accent)/0.05)]">
      <CardHeader>
        <CardTitle>Bulk edit preview</CardTitle>
        <CardDescription>
          {pendingEdit?.operation === "remove"
            ? `Remove ${applied.length} item(s) from ${fieldLabel(field)}.`
            : `Move ${applied.length} item(s) to ${fieldLabel(pendingEdit!.targetField!)}.`}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        {!valid && conflicts.length > 0 ? (
          <Alert className="border-amber-500/40 bg-amber-500/10" role="alert">
            <AlertTitle>Validation conflicts</AlertTitle>
            <AlertDescription>
              <ul className="mt-1 list-disc space-y-1 pl-4 text-xs">
                {conflicts.map((conflict) => (
                  <li key={`${conflict.reason}-${conflict.value}-${conflict.field}`}>
                    {conflict.value === ""
                      ? "Cannot move a list to itself."
                      : conflict.reason === "already-present"
                        ? `"${conflict.value}" is already present in ${fieldLabel(conflict.field)}.`
                        : `"${conflict.value}" is not present in ${fieldLabel(conflict.field)}.`}
                  </li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        ) : null}

        {dropped.length > 0 ? (
          <p className="text-xs text-[hsl(var(--muted-foreground))]">
            {dropped.length} selection(s) cleared: invalid for the current policy.
          </p>
        ) : null}

        <div className="flex gap-2">
          <Button size="sm" variant="outline" disabled={disabled || !valid} onClick={onApply}>
            Apply draft edit
          </Button>
          <Button size="sm" variant="ghost" disabled={disabled} onClick={onRevert}>
            Revert
          </Button>
          <span className="text-xs text-[hsl(var(--muted-foreground))]">
            {valid ? "Ready to apply" : "Fix conflicts before applying"}
          </span>
        </div>
      </CardContent>
    </Card>
  );
}

function fieldLabel(field: RuleListField): string {
  switch (field) {
    case "allowedDomains":
      return "Allowed domains";
    case "blockedDomains":
      return "Blocked domains";
    case "allowedTools":
      return "Allowed tools";
    case "blockedTools":
      return "Blocked tools";
  }
}
