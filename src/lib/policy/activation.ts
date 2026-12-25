import type { PolicyConfig } from "@/lib/types/domain";

/**
 * Activation gate shared by the policy editor and the API routes.
 *
 * The editor may only POST to /api/policy (i.e. activate a document) after
 * POST /api/policy/validate has accepted that exact document. The gate binds
 * a validation result to the serialized draft it was computed for, so any
 * edit to the draft invalidates a previous pass and re-requires validation.
 *
 * API error strings are carried through untouched: this module never
 * rewrites, reworded, or re-formats a message the server returned.
 */

export type ActivationGateStatus = "idle" | "validating" | "valid" | "invalid";

export type PolicyFieldErrors = Record<string, string[]>;

export type PolicyValidationGate = {
  status: ActivationGateStatus;
  /** Serialized draft the result applies to; null before first validation. */
  draftKey: string | null;
  /** Verbatim error strings from the API (`path: message` lines, etc.). */
  errors: string[];
  /** Verbatim per-field errors from the API, keyed by field path. */
  fieldErrors: PolicyFieldErrors;
};

/** Shape of a /api/policy/validate response body. */
export type ValidateRouteResponse = {
  valid?: boolean;
  errors?: string[];
  fieldErrors?: PolicyFieldErrors;
  code?: string;
  field?: string;
  duplicateValue?: string;
  error?: string;
};

export const INITIAL_POLICY_VALIDATION_GATE: PolicyValidationGate = {
  status: "idle",
  draftKey: null,
  errors: [],
  fieldErrors: {},
};

/** Serialize a draft document into the key the gate binds results to. */
export function serializePolicyDraft(policy: unknown): string {
  return JSON.stringify(policy);
}

/**
 * Activation is allowed only when the validate route accepted this exact
 * draft. A pass for a stale draft (or no pass at all) keeps the gate closed.
 */
export function canActivateDraft(
  gate: PolicyValidationGate,
  draftKey: string | null,
): boolean {
  return (
    draftKey !== null &&
    gate.status === "valid" &&
    gate.draftKey === draftKey &&
    gate.errors.length === 0
  );
}

/**
 * Activate must stay disabled while validation has failed for the current
 * draft. Editing the draft changes the key, which re-enables a retry.
 */
export function draftIsBlockedByFailedValidation(
  gate: PolicyValidationGate,
  draftKey: string | null,
): boolean {
  return (
    draftKey !== null &&
    gate.status === "invalid" &&
    gate.draftKey === draftKey
  );
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isFieldErrorMap(value: unknown): value is PolicyFieldErrors {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  return Object.values(value as Record<string, unknown>).every(isStringArray);
}

/**
 * Fold a /api/policy/validate response into a gate update for `draftKey`.
 * A non-2xx response, `valid !== true`, or an unparsable body all count as
 * a failure — validation must fail closed.
 */
export function applyValidateResponse(
  draftKey: string | null,
  responseOk: boolean,
  payload: unknown,
): PolicyValidationGate {
  const body = (payload ?? {}) as ValidateRouteResponse;
  const fieldErrors = isFieldErrorMap(body.fieldErrors) ? body.fieldErrors : {};
  const errors = isStringArray(body.errors) ? body.errors : [];

  if (!responseOk || body.valid !== true) {
    const fallback =
      errors.length > 0
        ? errors
        : typeof body.error === "string" && body.error.length > 0
          ? [body.error]
          : ["Validation failed."];

    return {
      status: "invalid",
      draftKey,
      errors: fallback,
      fieldErrors,
    };
  }

  return {
    status: "valid",
    draftKey,
    errors: [],
    fieldErrors: {},
  };
}

/** Flatten API field errors to `path: message` lines, preserving order. */
export function fieldErrorsToDisplayList(
  fieldErrors: PolicyFieldErrors,
): string[] {
  return Object.entries(fieldErrors).flatMap(([field, messages]) =>
    messages.map((message) => `${field}: ${message}`),
  );
}

/**
 * Display lines for a failed gate. Field errors come straight from the API;
 * the API's own error strings are the fallback when no field map exists.
 */
export function buildValidationDisplayErrors(
  gate: PolicyValidationGate,
): string[] {
  const fromFields = fieldErrorsToDisplayList(gate.fieldErrors);
  return fromFields.length > 0 ? fromFields : gate.errors;
}

// ── Validation error navigation index ───────────────────────────────────────

/** Editor sections that validation errors can point at. */
export type PolicyEditorSectionId =
  | "limits"
  | "allowedDomains"
  | "blockedDomains"
  | "allowedTools"
  | "blockedTools"
  | "hours"
  | "memoDestinations";

/** Where an error path resolves to inside the editor. */
export type PolicyEditorTargetKind = "control" | "section" | "unknown";

export interface PolicyEditorTarget {
  /** Original server field path (may be unknown or refer to a removed row). */
  path: string;
  /** Editor section that owns the path, or "unknown" when the path is unmapped. */
  sectionId: PolicyEditorSectionId | "unknown";
  /** DOM id of the control/section to focus, or null for unknown paths. */
  controlId: string | null;
  kind: PolicyEditorTargetKind;
}

export interface PolicyEditorFieldIndex {
  /** Direct path → target map, including one entry per repeated destination. */
  entries: Record<string, PolicyEditorTarget>;
  /** Resolve any path, with fallbacks for removed rows and unknown paths. */
  resolve(path: string): PolicyEditorTarget;
}

const LIST_FIELD_NAMES = [
  "allowedDomains",
  "blockedDomains",
  "allowedTools",
  "blockedTools",
] as const;

/** Stable DOM id for the editor control that edits `path`. */
export function policyFieldControlId(path: string): string {
  // Rule-list textareas use the shared list input id so the validation summary
  // and the conflict navigation controls focus the same element.
  if ((LIST_FIELD_NAMES as readonly string[]).includes(path)) {
    return `policy-list-${path}`;
  }
  return `policy-field-${path.replace(/[^A-Za-z0-9_-]+/g, "-")}`;
}

/** Stable DOM id for an editor section. */
export function policySectionId(section: PolicyEditorSectionId): string {
  return `policy-section-${section}`;
}

const CONTROL_FIELDS: Array<{ path: string; sectionId: PolicyEditorSectionId }> = [
  { path: "perTxCapXLM", sectionId: "limits" },
  { path: "dailyCapXLM", sectionId: "limits" },
  { path: "maxToolCallsPerDay", sectionId: "limits" },
  { path: "riskThreshold", sectionId: "limits" },
  { path: "allowedDomains", sectionId: "allowedDomains" },
  { path: "blockedDomains", sectionId: "blockedDomains" },
  { path: "allowedTools", sectionId: "allowedTools" },
  { path: "blockedTools", sectionId: "blockedTools" },
];

function sectionTarget(path: string, sectionId: PolicyEditorSectionId): PolicyEditorTarget {
  return { path, sectionId, controlId: policySectionId(sectionId), kind: "section" };
}

/**
 * Build a typed index from validation field paths to editor controls.
 *
 * - Static fields map to their control or list.
 * - Each repeated `memoRequiredDestinations.N` row maps to that row's input.
 * - A repeated path whose row was removed resolves to the list section.
 * - Any other path resolves to an "unknown" target so the summary can still
 *   show the verbatim message without guessing a control.
 */
export function buildPolicyEditorIndex(policy: PolicyConfig): PolicyEditorFieldIndex {
  const entries: Record<string, PolicyEditorTarget> = {};

  for (const field of CONTROL_FIELDS) {
    entries[field.path] = {
      path: field.path,
      sectionId: field.sectionId,
      controlId: policyFieldControlId(field.path),
      kind: "control",
    };
  }

  entries.allowedHours = sectionTarget("allowedHours", "hours");
  for (const bound of ["start", "end"] as const) {
    const path = `allowedHours.${bound}`;
    entries[path] = {
      path,
      sectionId: "hours",
      controlId: policyFieldControlId(path),
      kind: "control",
    };
  }

  entries.memoRequiredDestinations = sectionTarget(
    "memoRequiredDestinations",
    "memoDestinations",
  );
  const destinations = policy.memoRequiredDestinations ?? [];
  destinations.forEach((_, index) => {
    const path = `memoRequiredDestinations.${index}`;
    entries[path] = {
      path,
      sectionId: "memoDestinations",
      controlId: policyFieldControlId(path),
      kind: "control",
    };
  });

  for (const field of LIST_FIELD_NAMES) {
    const base = entries[field];
    if (!base) continue;
    entries[`${field}.0`] = base;
  }

  const resolve = (path: string): PolicyEditorTarget => {
    const direct = entries[path];
    if (direct) return direct;

    // Repeated destinations: a row index that no longer exists (removed row)
    // falls back to the list section so the author can find and re-add it.
    if (/^memoRequiredDestinations\.\d+$/.test(path)) {
      return sectionTarget(path, "memoDestinations");
    }

    // Repeated rule-list entries (allowedDomains.0, etc.) map to the list control.
    const repeatedList = /^(allowedDomains|blockedDomains|allowedTools|blockedTools)\.\d+$/.exec(
      path,
    );
    if (repeatedList) {
      const field = repeatedList[1] as (typeof LIST_FIELD_NAMES)[number];
      const target = entries[field];
      if (target) {
        return { ...target, path };
      }
    }

    return { path, sectionId: "unknown", controlId: null, kind: "unknown" };
  };

  return { entries, resolve };
}

/** One error in the summary, with its verbatim server message and target. */
export interface ValidationSummaryEntry {
  path: string | null;
  /** Verbatim server message for this entry. */
  message: string;
  /** Verbatim display line (`path: message` when a field path is known). */
  display: string;
  target: PolicyEditorTarget;
}

const FIELD_ERROR_LINE = /^([A-Za-z0-9_.-]+): ([\s\S]*)$/;

/**
 * Build the keyboard error summary for a failed gate. Messages are copied
 * from the server response unchanged; only the navigation target is derived.
 */
export function buildValidationSummary(
  gate: PolicyValidationGate,
  policy: PolicyConfig,
): ValidationSummaryEntry[] {
  const index = buildPolicyEditorIndex(policy);

  const fromFields = Object.entries(gate.fieldErrors).flatMap(([path, messages]) =>
    messages.map((message) => ({
      path,
      message,
      display: `${path}: ${message}`,
      target: index.resolve(path),
    })),
  );

  if (fromFields.length > 0) {
    return fromFields;
  }

  return gate.errors.map((line) => {
    const match = FIELD_ERROR_LINE.exec(line);
    if (match) {
      const path = match[1];
      const target = index.resolve(path);
      if (target.kind !== "unknown") {
        return { path, message: match[2], display: line, target };
      }
    }
    return {
      path: null,
      message: line,
      display: line,
      target: index.resolve(""),
    };
  });
}

/**
 * True when a failed gate's summary still applies to the current draft.
 * A gate with no draftKey (a save rejection) is always shown; a gate bound
 * to an older draft is stale once the draft changes.
 */
export function validationSummaryMatchesDraft(
  gate: PolicyValidationGate,
  draftKey: string | null,
): boolean {
  if (gate.status !== "invalid") return false;
  if (gate.draftKey === null) return true;
  return draftKey !== null && gate.draftKey === draftKey;
}

/**
 * Next summary item index for keyboard navigation keys, or null when the key
 * is not a navigation key. Indexes stay inside [0, total - 1].
 */
export function summaryNavigationTarget(
  currentIndex: number,
  key: string,
  total: number,
): number | null {
  if (total <= 0) return null;
  switch (key) {
    case "ArrowDown":
      return Math.min(total - 1, currentIndex + 1);
    case "ArrowUp":
      return Math.max(0, currentIndex - 1);
    case "Home":
      return 0;
    case "End":
      return total - 1;
    default:
      return null;
  }
}
