"use client";

import { Button } from "@/components/ui/button";
import {
  FAILED_FILTER,
  NO_TRIGGER_FILTER,
  serializeTriggerCoverage,
  triggerFilterKey,
  type TriggerCoverageIndex,
} from "@/lib/scenarios/coverage";

function downloadCoverage(index: TriggerCoverageIndex) {
  const url = URL.createObjectURL(new Blob([serializeTriggerCoverage(index)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "scenario-trigger-coverage.json";
  link.click();
  URL.revokeObjectURL(url);
}

function countLabel(count: number) {
  return `${count} ${count === 1 ? "scenario" : "scenarios"}`;
}

export function ScenarioCoverage({
  index,
  selected,
  onSelect,
}: {
  index: TriggerCoverageIndex;
  /** Active coverage filter key, or null when every scenario is included. */
  selected: string | null;
  onSelect: (key: string | null) => void;
}) {
  const options = [
    ...index.triggers.map((group) => ({
      key: triggerFilterKey(group),
      label: group.code,
      detail: `${group.severity} severity`,
      count: group.scenarioCount,
    })),
    {
      key: NO_TRIGGER_FILTER,
      label: "No triggers",
      detail: "evaluated",
      count: index.noTriggerScenarioIds.length,
    },
    {
      key: FAILED_FILTER,
      label: "Evaluation failed",
      detail: "coverage unknown",
      count: index.failedScenarioIds.length,
    },
  ].filter((option) => option.count > 0);

  return (
    <section
      aria-labelledby="scenario-coverage-title"
      className="surface-elevated space-y-4 p-5"
      data-testid="scenario-coverage"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="scenario-coverage-title" className="font-medium">
            Policy trigger coverage
          </h2>
          <p className="text-sm text-[hsl(var(--muted-foreground))]">
            Which seeded scenarios fire each policy rule. Counts cover the whole catalog. Select one to filter the list.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => downloadCoverage(index)} id="export-coverage-btn">
          Export JSON
        </Button>
      </div>

      {index.failedScenarioIds.length > 0 ? (
        <p role="alert" className="text-sm text-amber-300">
          {countLabel(index.failedScenarioIds.length)} could not be evaluated, so trigger coverage may be incomplete.
        </p>
      ) : null}

      {options.length === 0 ? (
        <p className="text-sm text-[hsl(var(--muted-foreground))]">There are no scenarios to evaluate.</p>
      ) : (
        <ul className="flex flex-wrap gap-2">
          {options.map((option) => (
            <li key={option.key}>
              <Button
                variant={selected === option.key ? "default" : "outline"}
                size="sm"
                className="h-auto min-h-8 flex-wrap gap-x-2 py-1 text-left"
                aria-pressed={selected === option.key}
                data-coverage-filter={option.key}
                onClick={() => onSelect(selected === option.key ? null : option.key)}
              >
                <span className="break-all font-mono">{option.label}</span>{" "}
                <span>{option.detail}</span>{" "}
                <span>{countLabel(option.count)}</span>
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
