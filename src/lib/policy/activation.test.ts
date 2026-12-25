import { describe, expect, it } from "vitest";

import {
  applyValidateResponse,
  buildPolicyEditorIndex,
  buildValidationDisplayErrors,
  buildValidationSummary,
  canActivateDraft,
  draftIsBlockedByFailedValidation,
  fieldErrorsToDisplayList,
  policyFieldControlId,
  policySectionId,
  serializePolicyDraft,
  summaryNavigationTarget,
  validationSummaryMatchesDraft,
  INITIAL_POLICY_VALIDATION_GATE,
} from "@/lib/policy/activation";
import type { PolicyConfig } from "@/lib/types/domain";

const POLICY: PolicyConfig = {
  allowedDomains: ["api.example.com"],
  blockedDomains: ["malicious.com"],
  allowedTools: ["research-pro"],
  blockedTools: ["shadow-shell"],
  perTxCapXLM: 150,
  dailyCapXLM: 300,
  maxToolCallsPerDay: 10,
  riskThreshold: 80,
  allowedHours: { start: 6, end: 23 },
};

describe("policy activation gate", () => {
  it("blocks activation before any validation ran", () => {
    const draftKey = serializePolicyDraft(POLICY);

    expect(canActivateDraft(INITIAL_POLICY_VALIDATION_GATE, draftKey)).toBe(false);
    expect(draftIsBlockedByFailedValidation(INITIAL_POLICY_VALIDATION_GATE, draftKey)).toBe(false);
  });

  it("unlocks activation only for the exact draft the validate route accepted", () => {
    const draftKey = serializePolicyDraft(POLICY);
    const gate = applyValidateResponse(draftKey, true, { valid: true, data: POLICY });

    expect(gate.status).toBe("valid");
    expect(canActivateDraft(gate, draftKey)).toBe(true);

    // Editing the draft changes the key, so the old pass no longer unlocks it.
    const editedKey = serializePolicyDraft({ ...POLICY, perTxCapXLM: 200 });
    expect(canActivateDraft(gate, editedKey)).toBe(false);
  });

  it("blocks activation and keeps API errors verbatim when validation fails", () => {
    const draftKey = serializePolicyDraft(POLICY);
    const apiMessage = "Too small: expected number to be >0";
    const gate = applyValidateResponse(draftKey, false, {
      valid: false,
      errors: [`perTxCapXLM: ${apiMessage}`],
      fieldErrors: { perTxCapXLM: [apiMessage] },
    });

    expect(gate.status).toBe("invalid");
    expect(gate.errors).toEqual([`perTxCapXLM: ${apiMessage}`]);
    expect(gate.fieldErrors).toEqual({ perTxCapXLM: [apiMessage] });
    expect(canActivateDraft(gate, draftKey)).toBe(false);
    expect(draftIsBlockedByFailedValidation(gate, draftKey)).toBe(true);

    // Display lines come from the API's field errors, unmodified.
    expect(buildValidationDisplayErrors(gate)).toEqual([`perTxCapXLM: ${apiMessage}`]);
  });

  it("falls back to the API error strings when no field map is returned", () => {
    const draftKey = serializePolicyDraft(POLICY);
    const duplicateMessage =
      'Duplicate rule identifier "dup.example.com" found in allowedDomains.';
    const gate = applyValidateResponse(draftKey, false, {
      valid: false,
      errors: [duplicateMessage],
    });

    expect(gate.errors).toEqual([duplicateMessage]);
    expect(buildValidationDisplayErrors(gate)).toEqual([duplicateMessage]);
  });

  it("fails closed on network errors and non-2xx responses without a body", () => {
    const draftKey = serializePolicyDraft(POLICY);

    const networkFailure = applyValidateResponse(draftKey, false, undefined);
    expect(networkFailure.status).toBe("invalid");
    expect(networkFailure.errors.length).toBeGreaterThan(0);
    expect(canActivateDraft(networkFailure, draftKey)).toBe(false);

    const okWithoutValidFlag = applyValidateResponse(draftKey, true, { valid: false });
    expect(okWithoutValidFlag.status).toBe("invalid");
  });

  it("re-enables a retry once the draft changes after a failure", () => {
    const draftKey = serializePolicyDraft(POLICY);
    const gate = applyValidateResponse(draftKey, false, { valid: false, errors: ["bad"] });

    const editedKey = serializePolicyDraft({ ...POLICY, riskThreshold: 90 });
    expect(draftIsBlockedByFailedValidation(gate, editedKey)).toBe(false);
    expect(canActivateDraft(gate, editedKey)).toBe(false);
  });

  it("flattens field errors to path: message lines in API order", () => {
    expect(
      fieldErrorsToDisplayList({
        perTxCapXLM: ["Too small"],
        allowedDomains: ["Too small", "Invalid input"],
      }),
    ).toEqual([
      "perTxCapXLM: Too small",
      "allowedDomains: Too small",
      "allowedDomains: Invalid input",
    ]);
  });
});

describe("policy editor validation index and error summary", () => {
  const policyWithDestinations: PolicyConfig = {
    ...POLICY,
    memoRequiredDestinations: ["GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"],
  };

  it("maps field paths to typed editor controls, including repeated destinations", () => {
    const index = buildPolicyEditorIndex(policyWithDestinations);

    expect(index.resolve("perTxCapXLM")).toEqual({
      path: "perTxCapXLM",
      sectionId: "limits",
      controlId: policyFieldControlId("perTxCapXLM"),
      kind: "control",
    });
    expect(index.resolve("allowedDomains")).toEqual({
      path: "allowedDomains",
      sectionId: "allowedDomains",
      controlId: "policy-list-allowedDomains",
      kind: "control",
    });
    expect(index.resolve("allowedHours.start")).toEqual({
      path: "allowedHours.start",
      sectionId: "hours",
      controlId: policyFieldControlId("allowedHours.start"),
      kind: "control",
    });
    expect(index.resolve("memoRequiredDestinations.1")).toEqual({
      path: "memoRequiredDestinations.1",
      sectionId: "memoDestinations",
      controlId: "policy-field-memoRequiredDestinations-1",
      kind: "control",
    });
    expect(index.resolve("memoRequiredDestinations").kind).toBe("section");
  });

  it("falls back to the list section for a removed repeated row", () => {
    // The draft now has only one destination; an older error still points at row 4.
    const index = buildPolicyEditorIndex({
      ...POLICY,
      memoRequiredDestinations: ["GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"],
    });

    expect(index.entries["memoRequiredDestinations.4"]).toBeUndefined();
    expect(index.resolve("memoRequiredDestinations.4")).toEqual({
      path: "memoRequiredDestinations.4",
      sectionId: "memoDestinations",
      controlId: policySectionId("memoDestinations"),
      kind: "section",
    });
  });

  it("maps unknown paths to an explicit unknown target", () => {
    const index = buildPolicyEditorIndex(POLICY);
    expect(index.resolve("notARealField.deep")).toEqual({
      path: "notARealField.deep",
      sectionId: "unknown",
      controlId: null,
      kind: "unknown",
    });
  });

  it("builds a summary from nested errors and preserves server messages verbatim", () => {
    const nestedMessage = "Too small: expected string to have >=3 characters";
    const unknownMessage = "Unrecognized key: legacyField";
    const draftKey = serializePolicyDraft(policyWithDestinations);
    const gate = applyValidateResponse(draftKey, false, {
      valid: false,
      fieldErrors: {
        "allowedHours.start": ["Too big: expected number to be <=23"],
        "memoRequiredDestinations.1": [nestedMessage],
        allowedDomains: ["Too small"],
        legacyField: [unknownMessage],
      },
    });

    const summary = buildValidationSummary(gate, policyWithDestinations);
    expect(summary.map((entry) => entry.display)).toEqual([
      "allowedHours.start: Too big: expected number to be <=23",
      "memoRequiredDestinations.1: Too small: expected string to have >=3 characters",
      "allowedDomains: Too small",
      "legacyField: Unrecognized key: legacyField",
    ]);
    expect(summary.map((entry) => entry.message)).toEqual([
      "Too big: expected number to be <=23",
      nestedMessage,
      "Too small",
      unknownMessage,
    ]);
    expect(summary[0].target.controlId).toBe(policyFieldControlId("allowedHours.start"));
    expect(summary[1].target.controlId).toBe("policy-field-memoRequiredDestinations-1");
    expect(summary[3].target.kind).toBe("unknown");
  });

  it("keeps plain error lines verbatim when no field map exists", () => {
    const duplicate =
      'Duplicate rule identifier "dup.example.com" found in allowedDomains.';
    const gate = applyValidateResponse(serializePolicyDraft(POLICY), false, {
      valid: false,
      errors: [duplicate, "perTxCapXLM: Too small"],
    });

    const summary = buildValidationSummary(gate, POLICY);
    expect(summary[0].display).toBe(duplicate);
    expect(summary[0].message).toBe(duplicate);
    expect(summary[0].path).toBeNull();
    expect(summary[0].target.kind).toBe("unknown");
    expect(summary[1].display).toBe("perTxCapXLM: Too small");
    expect(summary[1].target.controlId).toBe(policyFieldControlId("perTxCapXLM"));
  });

  it("binds the summary to the validated draft", () => {
    const draftKey = serializePolicyDraft(POLICY);
    const gate = applyValidateResponse(draftKey, false, {
      valid: false,
      fieldErrors: { perTxCapXLM: ["Too small"] },
    });

    expect(validationSummaryMatchesDraft(gate, draftKey)).toBe(true);
    const editedKey = serializePolicyDraft({ ...POLICY, perTxCapXLM: 300 });
    expect(validationSummaryMatchesDraft(gate, editedKey)).toBe(false);
    expect(validationSummaryMatchesDraft(INITIAL_POLICY_VALIDATION_GATE, draftKey)).toBe(false);
  });

  it("computes bounded keyboard navigation targets for the summary", () => {
    expect(summaryNavigationTarget(0, "ArrowDown", 3)).toBe(1);
    expect(summaryNavigationTarget(2, "ArrowDown", 3)).toBe(2);
    expect(summaryNavigationTarget(1, "ArrowUp", 3)).toBe(0);
    expect(summaryNavigationTarget(0, "Home", 3)).toBe(0);
    expect(summaryNavigationTarget(0, "End", 3)).toBe(2);
    expect(summaryNavigationTarget(0, "Enter", 3)).toBeNull();
    expect(summaryNavigationTarget(0, "ArrowDown", 0)).toBeNull();
  });
});
