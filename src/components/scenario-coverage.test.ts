import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The suite runs without a DOM, so hook state is kept here and the component is
// re-rendered by calling it, as the other component tests in this folder do.
let hookIndex = 0;
const states: unknown[] = [];

vi.mock("react", async () => {
  const original = await vi.importActual<typeof import("react")>("react");
  return {
    ...original,
    useState: (initial: unknown) => {
      const index = hookIndex++;
      if (states.length <= index) states.push(initial);
      return [states[index], (next: unknown) => (states[index] = next)];
    },
    useMemo: (factory: () => unknown) => factory(),
  };
});

import { ScenarioCoverage } from "@/components/scenario-coverage";
import { ScenariosCatalog } from "@/components/scenarios-catalog";
import type { TriggerCoverageIndex } from "@/lib/scenarios/coverage";
import { evaluateScenarioCatalog, type ScenarioEvaluation } from "@/lib/scenarios/evaluate";
import { demoScenarios } from "@/lib/scenarios/seed";

type Props = Record<string, unknown> & { children?: ReactNode };

/** Depth-first search through the rendered tree, expanding the coverage panel. */
function find(node: unknown, matches: (props: Props) => boolean): Props | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, matches);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!node || typeof node !== "object" || !("props" in node)) return undefined;
  const element = node as ReactElement<Props>;
  if (matches(element.props)) return element.props;
  if (element.type === ScenarioCoverage) {
    return find(ScenarioCoverage(element.props as unknown as Parameters<typeof ScenarioCoverage>[0]), matches);
  }
  return find(element.props.children, matches);
}

let evaluations: ScenarioEvaluation[];

function render(input = evaluations) {
  hookIndex = 0;
  return ScenariosCatalog({ evaluations: input });
}

function markup(input = evaluations) {
  return renderToStaticMarkup(render(input));
}

function displayedIds(input = evaluations) {
  return [...markup(input).matchAll(/data-scenario-id="([^"]+)"/g)].map((match) => match[1]).sort();
}

function click(matches: (props: Props) => boolean, input = evaluations) {
  const props = find(render(input), matches);
  expect(props).toBeDefined();
  (props!.onClick as () => void)();
}

const selectCoverage = (key: string, input = evaluations) =>
  click((props) => props["data-coverage-filter"] === key, input);

/** Press the export button and return the document the browser would save. */
async function exportIndex(input = evaluations) {
  let blob: Blob | undefined;
  const link = { href: "", download: "", click: vi.fn() };
  vi.stubGlobal("document", { createElement: () => link });
  vi.spyOn(URL, "createObjectURL").mockImplementation((value) => {
    blob = value as Blob;
    return "blob:coverage";
  });
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

  click((props) => props.id === "export-coverage-btn", input);

  expect(link).toMatchObject({ href: "blob:coverage", download: "scenario-trigger-coverage.json" });
  expect(link.click).toHaveBeenCalledOnce();
  expect(revoke).toHaveBeenCalledWith("blob:coverage");
  return JSON.parse(await blob!.text()) as TriggerCoverageIndex;
}

beforeAll(async () => {
  evaluations = await evaluateScenarioCatalog();
});

beforeEach(() => {
  states.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("scenario trigger coverage in the catalog", () => {
  it("shows exactly the exported scenario ids for every trigger", async () => {
    const exported = await exportIndex();
    expect(exported.triggers.length).toBeGreaterThan(1);

    for (const group of exported.triggers) {
      const key = `trigger:${group.severity}:${group.code}`;
      selectCoverage(key);

      expect(displayedIds()).toEqual(group.scenarioIds);
      expect(group.scenarioCount).toBe(group.scenarioIds.length);
      expect(markup()).toContain(`Showing ${group.scenarioCount} of ${demoScenarios.length} scenarios`);

      selectCoverage(key);
    }
    expect(displayedIds()).toHaveLength(demoScenarios.length);
  });

  it("matches the exported ids for scenarios without triggers", async () => {
    const exported = await exportIndex();
    selectCoverage("no-triggers");

    expect(exported.noTriggerScenarioIds.length).toBeGreaterThan(0);
    expect(displayedIds()).toEqual(exported.noTriggerScenarioIds);
  });

  it("combines the trigger, decision and search filters", async () => {
    const { triggers } = await exportIndex();
    const group = [...triggers].sort((left, right) => right.scenarioCount - left.scenarioCount)[0];
    const target = evaluations.find((entry) => entry.scenario.id === group.scenarioIds[0])!;

    selectCoverage(`trigger:${group.severity}:${group.code}`);
    click((props) => props.id === `filter-${target.actual.toLowerCase()}`);
    const byDecision = evaluations
      .filter((entry) => entry.actual === target.actual && group.scenarioIds.includes(entry.scenario.id))
      .map((entry) => entry.scenario.id)
      .sort();
    expect(displayedIds()).toEqual(byDecision);

    const input = find(render(), (props) => props.id === "scenario-search-input")!;
    const search = (value: string) => (input.onChange as (event: unknown) => void)({ target: { value } });
    search(target.scenario.title);
    expect(displayedIds()).toEqual([target.scenario.id]);

    search("matches nothing at all");
    expect(displayedIds()).toEqual([]);
    click((props) => props.id === "clear-filters-btn");
    expect(displayedIds()).toHaveLength(demoScenarios.length);
  });

  it("lists a failed evaluation as unknown, not as having no triggers", async () => {
    const [failed, ...rest] = evaluations;
    const exported = await exportIndex(rest);
    expect(exported.failedScenarioIds).toEqual([failed.scenario.id]);
    expect(exported.noTriggerScenarioIds).not.toContain(failed.scenario.id);

    selectCoverage("evaluation-failed", rest);
    const html = markup(rest);
    expect(displayedIds(rest)).toEqual([failed.scenario.id]);
    expect(html).toContain('role="alert"');
    expect(html).toContain("Evaluation failed</dd>");

    click((props) => props.id === `filter-${failed.expected.toLowerCase()}`, rest);
    expect(displayedIds(rest)).toEqual([]);
  });

  it("exposes the pressed state and hides empty groups", () => {
    const index: TriggerCoverageIndex = {
      schemaVersion: 1,
      scenarioCount: 1,
      triggers: [{ code: "CAP", severity: "high", scenarioCount: 1, scenarioIds: ["a"] }],
      noTriggerScenarioIds: [],
      failedScenarioIds: [],
    };
    const html = renderToStaticMarkup(
      createElement(ScenarioCoverage, { index, selected: "trigger:high:CAP", onSelect: () => undefined }),
    );

    expect(html).toContain('aria-pressed="true"');
    expect(html).toMatch(/CAP<\/span> <span>high severity<\/span> <span>1 scenario</);
    expect(html).not.toContain("No triggers");
    expect(html).not.toContain("Evaluation failed");
  });
});
