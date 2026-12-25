"use client";

import { useMemo, useRef, useState } from "react";
import { Download, Play } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { runScenarioTemplate, type ScenarioTemplateRunResult } from "@/lib/scenarios/evaluate";
import {
  createScenarioTemplate,
  serializeScenarioTemplate,
} from "@/lib/scenarios/template";
import type { AgentAction, DecisionType } from "@/lib/types/domain";

const DECISION_OPTIONS: DecisionType[] = ["APPROVE", "WARN", "REQUIRE_APPROVAL", "BLOCK"];

export function ScenarioTemplatePanel({
  action,
  decision,
}: {
  action: AgentAction;
  decision: DecisionType;
}) {
  const [caseName, setCaseName] = useState("Reviewed scenario");
  const [expectedDecision, setExpectedDecision] = useState<DecisionType>(decision);
  const [runnerInput, setRunnerInput] = useState("");
  const [runnerResult, setRunnerResult] = useState<ScenarioTemplateRunResult | null>(null);
  const [running, setRunning] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const template = useMemo(
    () => createScenarioTemplate({ action, decision, caseName, expectedDecision }),
    [action, decision, caseName, expectedDecision],
  );
  const templateJson = useMemo(() => serializeScenarioTemplate(template), [template]);
  const trimmedCaseName = caseName.trim();

  function downloadTemplate() {
    if (!trimmedCaseName) return;
    const blob = new Blob([templateJson], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `scenario-${trimmedCaseName.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "case"}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
  }

  function handleTemplateFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setRunnerInput(typeof reader.result === "string" ? reader.result : "");
      setRunnerResult(null);
    };
    reader.onerror = () => {
      setRunnerResult({ ok: false, error: "Failed to read the template file." });
    };
    reader.readAsText(file);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  async function runLocalDemo() {
    setRunning(true);
    setRunnerResult(null);
    try {
      let parsed: unknown;
      try {
        parsed = JSON.parse(runnerInput);
      } catch {
        setRunnerResult({ ok: false, error: "Template is not valid JSON." });
        return;
      }
      setRunnerResult(await runScenarioTemplate(parsed));
    } catch (error) {
      setRunnerResult({
        ok: false,
        error: error instanceof Error ? error.message : "Local run failed.",
      });
    } finally {
      setRunning(false);
    }
  }

  return (
    <section
      data-testid="scenario-template-panel"
      className="space-y-4 rounded-xl border border-[hsl(var(--border))] p-5"
      aria-label="Save reusable test scenario"
    >
      <div>
        <h3 className="text-sm font-semibold">Save reusable test scenario</h3>
        <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
          Builds a versioned template from this action. Private values are replaced with synthetic
          samples and metadata is removed.
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-xs">
          <span className="font-medium uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
            Case name
          </span>
          <Input
            aria-label="Scenario case name"
            value={caseName}
            maxLength={120}
            onChange={(event) => setCaseName(event.target.value)}
          />
        </label>
        <label className="space-y-1 text-xs">
          <span className="font-medium uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
            Expected decision
          </span>
          <select
            aria-label="Expected decision"
            value={expectedDecision}
            onChange={(event) => setExpectedDecision(event.target.value as DecisionType)}
            className="h-10 w-full rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.4)] px-3 text-sm"
          >
            {DECISION_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
        </label>
      </div>

      <pre
        data-testid="scenario-template-preview"
        className="max-h-64 overflow-auto rounded-xl bg-[hsl(var(--muted)/0.4)] p-3 font-mono text-xs"
      >
        {templateJson}
      </pre>

      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          onClick={downloadTemplate}
          disabled={!trimmedCaseName}
          aria-label="Download scenario template"
          className="gap-2"
        >
          <Download aria-hidden="true" className="h-4 w-4" />
          Download template
        </Button>
      </div>

      <div className="space-y-3 rounded-xl border border-dashed border-[hsl(var(--border))] p-4">
        <div>
          <h4 className="text-sm font-medium">Local demo runner</h4>
          <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            Load a template and run the local decision engine. This never builds, signs or submits a
            payment.
          </p>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept="application/json,.json"
          aria-label="Load scenario template file"
          onChange={handleTemplateFile}
          className="block w-full text-xs"
        />
        <textarea
          aria-label="Scenario template JSON"
          value={runnerInput}
          onChange={(event) => {
            setRunnerInput(event.target.value);
            setRunnerResult(null);
          }}
          placeholder="Paste a scenario template JSON here"
          className="min-h-24 w-full rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.4)] px-3 py-2 font-mono text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--ring)/0.4)]"
        />
        <Button
          size="sm"
          variant="outline"
          onClick={() => void runLocalDemo()}
          disabled={running || runnerInput.trim().length === 0}
          className="gap-2"
        >
          <Play aria-hidden="true" className="h-4 w-4" />
          {running ? "Running locally…" : "Run locally"}
        </Button>

        {runnerResult ? (
          <div
            role="status"
            aria-live="polite"
            data-testid="scenario-runner-result"
            data-reproduced={runnerResult.ok ? String(runnerResult.evaluation.matches) : undefined}
            className="rounded-xl bg-[hsl(var(--muted)/0.4)] p-3 text-sm"
          >
            {runnerResult.ok ? (
              runnerResult.evaluation.matches ? (
                <p>
                  Reproduced the outcome: expected and actual decision both{" "}
                  <strong>{runnerResult.evaluation.actual}</strong>.
                </p>
              ) : (
                <p>
                  Outcome changed after sanitization: expected{" "}
                  <strong>{runnerResult.evaluation.expected}</strong>, actual{" "}
                  <strong>{runnerResult.evaluation.actual}</strong>.
                </p>
              )
            ) : (
              <p role="alert">{runnerResult.error}</p>
            )}
          </div>
        ) : null}
      </div>
    </section>
  );
}
