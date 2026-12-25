"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { submitBatchPreflight } from "@/lib/decision/batch-preflight-client";
import {
  BATCH_EXAMPLE,
  DECISION_OUTCOMES,
  MAX_BATCH_BYTES,
  MAX_BATCH_ROWS,
  exportSanitized,
  filterByOutcome,
  type PreflightReport,
} from "@/lib/decision/batch-preflight-shared";
import type { DecisionType } from "@/lib/types/domain";

export interface BatchPreflightViewProps {
  report: PreflightReport | null;
  selected: readonly DecisionType[];
  onToggle?: (outcome: DecisionType) => void;
}

/** Read-only result list; separate from the form so it renders without state. */
export function BatchPreflightResults({ report, selected, onToggle }: BatchPreflightViewProps) {
  if (!report) return null;
  const visible = filterByOutcome(report.results, selected);
  const { counts } = report.summary;

  return (
    <div className="space-y-3" data-testid="preflight-results">
      <p className="text-sm" role="status">
        {report.summary.evaluated} of {report.summary.total} rows evaluated, {report.summary.rejected} rejected.
        Nothing was executed and no usage was recorded.
      </p>

      <div className="flex flex-wrap gap-3" role="group" aria-label="Filter by outcome">
        {DECISION_OUTCOMES.map((outcome) => (
          <label key={outcome} className="flex items-center gap-1.5 text-xs">
            <input
              type="checkbox"
              checked={selected.includes(outcome)}
              onChange={() => onToggle?.(outcome)}
            />
            {outcome} ({counts[outcome]})
          </label>
        ))}
      </div>

      {report.rejected.length > 0 ? (
        <ul className="space-y-1 text-xs text-rose-200" aria-label="Rejected rows">
          {report.rejected.map((row) => (
            <li key={row.ref}>
              {row.ref} (index {row.index}): {row.errors.join("; ")}
            </li>
          ))}
        </ul>
      ) : null}

      <ul className="space-y-1.5 text-sm" aria-label="Evaluated rows">
        {visible.map((result) => (
          <li key={result.ref} className="rounded-lg border border-[hsl(var(--border))] p-2">
            <span className="font-mono text-xs">{result.ref}</span> {result.name}{" "}
            <strong>{result.decision}</strong>
            <span className="text-xs text-[hsl(var(--muted-foreground))]">
              {" "}· risk {result.riskScore}
              {result.duplicateOf.length > 0 ? ` · repeats ${result.duplicateOf.join(", ")}` : ""}
            </span>
          </li>
        ))}
        {visible.length === 0 ? <li className="text-xs">No rows match the selected outcomes.</li> : null}
      </ul>
    </div>
  );
}

export function BatchPreflightPanel({ disabled = false }: { disabled?: boolean }) {
  const [text, setText] = useState("");
  const [report, setReport] = useState<PreflightReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<DecisionType[]>([]);

  async function run() {
    setBusy(true);
    setError(null);
    const result = await submitBatchPreflight(text);
    if (result.ok) setReport(result.report);
    else {
      setReport(null);
      setError(result.error);
    }
    setBusy(false);
  }

  async function loadFile(file: File | undefined) {
    if (!file) return;
    if (file.size > MAX_BATCH_BYTES) {
      setError(`File exceeds the ${MAX_BATCH_BYTES}-byte limit.`);
      return;
    }
    setText(await file.text());
    setError(null);
  }

  function download() {
    if (!report) return;
    const blob = new Blob([JSON.stringify(exportSanitized(report, selected), null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "preflight-result.json";
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Batch preflight</CardTitle>
        <CardDescription>
          Paste or load a JSON file of up to {MAX_BATCH_ROWS} actions to see how each would be decided. Preflight
          never executes payments or records usage.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <textarea
          aria-label="Batch of actions (JSON)"
          className="h-40 w-full rounded-lg border border-[hsl(var(--border))] bg-transparent p-2 font-mono text-xs"
          placeholder={BATCH_EXAMPLE}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        <input
          type="file"
          accept="application/json,.json"
          aria-label="Load batch from file"
          onChange={(event) => void loadFile(event.target.files?.[0])}
        />
        <div className="flex gap-2">
          <Button onClick={() => void run()} disabled={disabled || busy || text.trim() === ""}>
            Preflight batch
          </Button>
          <Button variant="ghost" onClick={download} disabled={!report}>
            Export sanitized result
          </Button>
        </div>
        {error ? (
          <p role="alert" className="text-sm text-rose-300">
            {error}
          </p>
        ) : null}
        <BatchPreflightResults
          report={report}
          selected={selected}
          onToggle={(outcome) =>
            setSelected((current) =>
              current.includes(outcome) ? current.filter((item) => item !== outcome) : [...current, outcome],
            )
          }
        />
      </CardContent>
    </Card>
  );
}
