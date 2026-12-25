import { z } from "zod";

import type { AgentAction, DecisionType } from "@/lib/types/domain";

/** Current scenario template format version. */
export const SCENARIO_TEMPLATE_VERSION = 1 as const;

/** Fields copied from an evaluated action. Everything else is dropped. */
export const SCENARIO_ACTION_ALLOWLIST = [
  "id",
  "name",
  "kind",
  "target",
  "domain",
  "amountXLM",
  "tool",
  "outputPreview",
] as const;

export const SYNTHETIC_OUTPUT_PREVIEW = "Synthetic tool output for a local scenario.";

const decisionSchema = z.enum(["APPROVE", "WARN", "REQUIRE_APPROVAL", "BLOCK"]);

const strictActionSchema = z.strictObject({
  id: z.string().min(1).max(120),
  name: z.string().min(3).max(200),
  kind: z.enum(["api_payment", "tool_access", "transfer", "endpoint_call"]),
  target: z.string().min(3).max(400),
  domain: z.string().min(3).max(255),
  amountXLM: z.number().positive().max(100000),
  tool: z.string().min(1).max(120).optional(),
  outputPreview: z.string().min(1).max(2000).optional(),
});

export const scenarioTemplateSchema = z.strictObject({
  version: z.literal(SCENARIO_TEMPLATE_VERSION),
  caseName: z.string().min(1).max(120),
  expectedDecision: decisionSchema,
  action: strictActionSchema,
});

export interface ScenarioTemplate {
  version: typeof SCENARIO_TEMPLATE_VERSION;
  caseName: string;
  expectedDecision: DecisionType;
  action: AgentAction;
}

export type ParseScenarioTemplateResult =
  | { ok: true; template: ScenarioTemplate }
  | { ok: false; error: string };

/** Replace secret keys, public keys, emails, bearer tokens and key=value secrets. */
export function sanitizePrivateText(value: string): string {
  return value
    .replace(/\bS[A-Z2-7]{55}\b/g, "S_SYNTHETIC_SECRET")
    .replace(/\bG[A-Z2-7]{55}\b/g, "G_SYNTHETIC_ACCOUNT")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "synthetic-operator.invalid")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer SYNTHETIC_TOKEN")
    .replace(
      /\b(api[_-]?key|token|password|secret|private[_-]?key|seed|mnemonic)\s*[:=]\s*\S+/gi,
      (_match, key: string) => `${key}=SYNTHETIC_VALUE`,
    );
}

/**
 * Build a sanitized action using a strict allowlist.
 *
 * Metadata is dropped, id and name are synthetic, free-text fields are
 * cleaned of private values, and the raw tool output is replaced with a
 * synthetic preview. That replacement can change the engine outcome, which
 * the local runner reports.
 */
export function sanitizeScenarioAction(action: AgentAction): AgentAction {
  const allowed: AgentAction = {
    id: "synthetic-action",
    name: "Synthetic action",
    kind: action.kind,
    target: "synthetic-operator.invalid G_SYNTHETIC_ACCOUNT",
    domain: action.kind === "transfer" ? "workers.fortexa-demo.stellar" : "api.safe-research.ai",
    amountXLM: action.amountXLM,
  };

  if (typeof action.tool === "string" && action.tool.length > 0) {
    allowed.tool = action.kind === "transfer" ? "settlement-worker" : "research-pro";
  }

  if (typeof action.outputPreview === "string" && action.outputPreview.length > 0) {
    allowed.outputPreview = SYNTHETIC_OUTPUT_PREVIEW;
  }

  return allowed;
}

export function createScenarioTemplate(input: {
  action: AgentAction;
  decision: DecisionType;
  caseName?: string;
  expectedDecision?: DecisionType;
}): ScenarioTemplate {
  return {
    version: SCENARIO_TEMPLATE_VERSION,
    caseName: input.caseName?.trim() || "Reviewed scenario",
    expectedDecision: input.expectedDecision ?? input.decision,
    action: sanitizeScenarioAction(input.action),
  };
}

/** Validate an untrusted template. Unknown fields and other versions are rejected. */
export function parseScenarioTemplate(raw: unknown): ParseScenarioTemplateResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "Scenario template must be a JSON object." };
  }

  const version = (raw as Record<string, unknown>).version;
  if (version !== SCENARIO_TEMPLATE_VERSION) {
    return {
      ok: false,
      error: `Unsupported scenario template version. Expected version ${SCENARIO_TEMPLATE_VERSION}.`,
    };
  }

  const parsed = scenarioTemplateSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "template"}: ${issue.message}`)
      .join("; ");
    return { ok: false, error: `Invalid scenario template: ${detail}` };
  }

  return { ok: true, template: parsed.data };
}

export function serializeScenarioTemplate(template: ScenarioTemplate): string {
  return JSON.stringify(template, null, 2);
}
