"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { DecisionBadge } from "@/components/decision-badge";
import { ScenarioCoverage } from "@/components/scenario-coverage";
import { buildTriggerCoverage, coverageFilterIds } from "@/lib/scenarios/coverage";
import {
  buildScenarioCoverageMatrix,
  type ScenarioCoverageMatrix,
  type ScenarioEvaluation,
} from "@/lib/scenarios/evaluate";
import { demoScenarios } from "@/lib/scenarios/seed";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import type { PolicyConfig } from "@/lib/types/domain";

async function loadCoverage(): Promise<ScenarioCoverageMatrix> {
  const response = await fetch("/api/policy", { cache: "no-store" });
  const payload = await response.json() as { policy?: PolicyConfig; version?: number };
  if (!response.ok || !payload.policy || typeof payload.version !== "number") {
    throw new Error("Active policy snapshot unavailable.");
  }
  return buildScenarioCoverageMatrix({
    policy: payload.policy,
    policyVersion: payload.version,
    scenarios: demoScenarios,
  });
}

export function ScenariosCatalog({
  evaluations = [],
}: {
  evaluations?: ScenarioEvaluation[];
}) {
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedDecision, setSelectedDecision] = useState<string>("ALL");
  const [selectedCoverage, setSelectedCoverage] = useState<string | null>(null);
  const [matrix, setMatrix] = useState<ScenarioCoverageMatrix | null>(null);
  const [matrixStatus, setMatrixStatus] = useState("Loading coverage...");

  const latestRequest = useRef(0);

  function refreshCoverage() {
    const request = ++latestRequest.current;
    void loadCoverage().then(
      (next) => {
        if (request !== latestRequest.current) return;
        setMatrix(next);
        setMatrixStatus(`Coverage for policy v${next.policyVersion}`);
      },
      (error: unknown) => {
        if (request !== latestRequest.current) return;
        setMatrixStatus(error instanceof Error ? error.message : "Coverage refresh failed.");
      },
    );
  }

  useEffect(() => {
    void refreshCoverage();
    return () => { latestRequest.current += 1; };
  }, []);

  /**
   * The decision the engine currently produces - not the hard-coded seed label.
   * Scenarios whose evaluation failed have no entry and no decision.
   */
  const engineDecisions = useMemo(
    () => new Map(evaluations.map((evaluation) => [evaluation.scenario.id, evaluation.actual])),
    [evaluations]
  );
  const coverage = useMemo(() => buildTriggerCoverage(demoScenarios, evaluations), [evaluations]);

  const filteredScenarios = useMemo(() => {
    const coveredIds = selectedCoverage === null ? null : coverageFilterIds(coverage).get(selectedCoverage) ?? [];

    return demoScenarios.filter((scenario) => {
      const query = searchQuery.trim().toLowerCase();
      const matchesSearch =
        !query ||
        scenario.title.toLowerCase().includes(query) ||
        scenario.description.toLowerCase().includes(query) ||
        scenario.action.target.toLowerCase().includes(query) ||
        scenario.action.domain.toLowerCase().includes(query) ||
        (scenario.action.tool?.toLowerCase().includes(query) ?? false);

      const matchesDecision =
        selectedDecision === "ALL" || engineDecisions.get(scenario.id) === selectedDecision;
      const matchesCoverage = coveredIds === null || coveredIds.includes(scenario.id);

      return matchesSearch && matchesDecision && matchesCoverage;
    });
  }, [coverage, engineDecisions, searchQuery, selectedCoverage, selectedDecision]);

  const clearFilters = () => {
    setSearchQuery("");
    setSelectedDecision("ALL");
    setSelectedCoverage(null);
  };

  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="relative flex-1 max-w-md">
            <Input
              type="text"
              placeholder="Search scenarios..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full"
              id="scenario-search-input"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            {["ALL", "APPROVE", "WARN", "REQUIRE_APPROVAL", "BLOCK"].map((decision) => (
              <Button
                key={decision}
                variant={selectedDecision === decision ? "default" : "outline"}
                size="sm"
                onClick={() => setSelectedDecision(decision)}
                className="capitalize"
                id={`filter-${decision.toLowerCase()}`}
              >
                {decision === "ALL" ? "All" : decision.replace("_", " ").toLowerCase()}
              </Button>
            ))}
          </div>
        </div>
        <ScenarioCoverage index={coverage} selected={selectedCoverage} onSelect={setSelectedCoverage} />
        <p role="status" className="text-sm text-[hsl(var(--muted-foreground))]">
          Showing {filteredScenarios.length} of {demoScenarios.length} scenarios
        </p>
      </div>

      <section className="surface-elevated p-4" aria-labelledby="coverage-title">
        <div className="mb-3 flex items-center justify-between gap-3">
          <div>
            <h2 id="coverage-title" className="font-medium">Decision coverage matrix</h2>
            <p className="text-xs text-[hsl(var(--muted-foreground))]" role="status">{matrixStatus}</p>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={() => { setMatrixStatus("Refreshing coverage..."); void refreshCoverage(); }}>
            Refresh
          </Button>
        </div>
        {matrix ? (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm" aria-label="Scenario action and outcome coverage">
              <thead>
                <tr>
                  <th scope="col" className="border p-2 text-left">Action</th>
                  {matrix.outcomes.map((outcome) => (
                    <th scope="col" key={outcome} className="border p-2 text-left">{outcome}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {matrix.actions.map((action) => (
                  <tr key={action}>
                    <th scope="row" className="border p-2 text-left">{action}</th>
                    {matrix.outcomes.map((outcome) => {
                      const cell = matrix.cells.find((entry) => entry.action === action && entry.outcome === outcome);
                      return (
                        <td key={outcome} className="border p-2 align-top">
                          {cell?.evaluationFailures.length ? (
                            <span className="text-red-400" title={cell.evaluationFailures.map((failure) => failure.message).join("; ")}>
                              Evaluation failed
                            </span>
                          ) : cell?.cases.length ? (
                            <ul className="space-y-1">
                              {cell.cases.map((evaluation) => (
                                <li key={evaluation.scenario.id}>
                                  <a
                                    className="underline underline-offset-2"
                                    href={`#scenario-${evaluation.scenario.id}`}
                                  >
                                    {evaluation.scenario.id}
                                  </a>
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <span className="text-[hsl(var(--muted-foreground))]">Untested</span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>

      {filteredScenarios.length === 0 ? (
        <div
          className="surface-elevated flex flex-col items-center justify-center p-12 text-center border border-dashed border-[hsl(var(--border))] rounded-2xl"
          id="scenario-empty-state"
        >
          <div className="mb-4 rounded-full bg-[hsl(var(--muted)/0.5)] p-4 text-[hsl(var(--muted-foreground))]">
            <svg
              xmlns="http://www.w3.org/2000/svg"
              fill="none"
              viewBox="0 0 24 24"
              strokeWidth={1.5}
              stroke="currentColor"
              className="h-8 w-8 opacity-75"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="m21 21-5.197-5.197m0 0A7.5 7.5 0 1 0 5.196 5.196a7.5 7.5 0 0 0 10.608 10.608Z"
              />
            </svg>
          </div>
          <h3 className="mb-2 text-lg font-medium text-[hsl(var(--foreground))]">
            No scenarios match your current filters.
          </h3>
          <p className="mb-6 text-sm text-[hsl(var(--muted-foreground))] max-w-sm">
            Try clearing your search or filters to see all available scenarios.
          </p>
          <Button variant="outline" size="sm" onClick={clearFilters} id="clear-filters-btn">
            Clear filters
          </Button>
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {filteredScenarios.map((scenario) => (
            <div
              key={scenario.id}
              id={`scenario-${scenario.id}`}
              data-scenario-id={scenario.id}
              className="surface-elevated p-5 transition hover:border-[hsl(var(--accent)/0.15)]"
            >
              <div className="mb-3 flex items-start justify-between gap-3">
                <p className="font-medium">{scenario.title}</p>
                <DecisionBadge decision={engineDecisions.get(scenario.id) ?? "NOT EVALUATED"} />
              </div>
              <p className="mb-4 text-sm text-[hsl(var(--muted-foreground))]">{scenario.description}</p>
              <dl className="grid gap-2 text-xs text-[hsl(var(--muted-foreground))]">
                <div className="flex justify-between border-t border-[hsl(var(--border)/0.5)] pt-2">
                  <dt>Target</dt>
                  <dd className="font-mono text-[hsl(var(--foreground))]">{scenario.action.target}</dd>
                </div>
                <div className="flex justify-between">
                  <dt>Domain</dt>
                  <dd>{scenario.action.domain}</dd>
                </div>
                <div className="flex justify-between">
                  <dt>Amount</dt>
                  <dd>{scenario.action.amountXLM} XLM</dd>
                </div>
                <div className="flex justify-between">
                  <dt>Engine decision</dt>
                  <dd data-engine-decision={scenario.id}>{engineDecisions.get(scenario.id) ?? "Evaluation failed"}</dd>
                </div>
              </dl>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
