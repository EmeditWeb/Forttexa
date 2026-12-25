"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { History } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useAuthSession } from "@/lib/auth/use-auth-session";
import {
  beginSimulationRequest,
  isSimulationRequestCurrent,
  type SimulationRequestLifecycle,
  type SimulationReport,
  type SimulationSource,
} from "@/lib/decision/simulate";
import type {
  RollbackConflictComparisonResult,
  RollbackConflictReason,
} from "@/lib/decision/rollback-conflicts";
import {
  mergePolicyThreeWay,
  POLICY_MERGE_FIELDS,
  withDerivedCapStroops,
  type PolicyMergeChoice,
  type PolicyMergeChoices,
  type PolicyMergeField,
} from "@/lib/policy/merge";
import {
  applyValidateResponse,
  buildValidationSummary,
  canActivateDraft,
  draftIsBlockedByFailedValidation,
  policyFieldControlId,
  policySectionId,
  serializePolicyDraft,
  summaryNavigationTarget,
  INITIAL_POLICY_VALIDATION_GATE,
  type PolicyEditorTarget,
  type PolicyFieldErrors,
  type PolicyValidationGate,
  type ValidationSummaryEntry,
} from "@/lib/policy/activation";
import {
  previewBulkEdit,
  validSelectionsFor,
  type BulkEdit,
  type BulkEditResult,
  type RuleListField,
  RULE_LIST_FIELDS,
} from "@/lib/policy/domain";
import {
  findPolicyConflicts,
  policyRowRange,
  removePolicyRow,
  type PolicyConflictOccurrence,
  type PolicyListDraft,
} from "@/lib/policy/conflicts";
import {
  POLICY_DRAFT_SCHEMA_VERSION,
  clearAllPolicyDrafts,
  clearPolicyDraftsForAccount,
  collectPolicyDraftRecoveries,
  getPolicyDraftStorage,
  removePolicyDraft,
  savePolicyDraft,
  type PolicyDraftRecord,
  type PolicyDraftRecovery,
} from "@/lib/policy/draft-recovery";
import type { DecisionType, PolicyConfig } from "@/lib/types/domain";
import { hasSensitiveField } from "@/lib/settings/save-safety";
import {
  POLICY_CONFLICTS_TITLE_ID,
  POLICY_LIST_LABELS,
  PolicyConflicts,
  policyListInputId,
} from "@/components/policy-conflicts";
import { formatDiffChange, generatePolicyDiff } from "@/lib/validation/diff";
import { PolicyImportExport } from "@/components/policy-import-export";
import { DestinationListEditor } from "@/components/destination-list-editor";
import type { PolicyExport } from "@/lib/policy/import-export";
import {
  buildRuleHistoryProjection,
  describeRulePlacement,
  rulePlacementAtVersion,
  searchRuleTraces,
  type HistoryGap,
  type RuleHistoryEvent,
} from "@/lib/policy/history-projection";
import {
  changedSelectiveRestoreLists,
  isSelectiveRestorePreviewCurrent,
  previewSelectiveRestore,
  SELECTIVE_RESTORE_LIST_FIELDS,
  type SelectiveRestoreListField,
  type SelectiveRestorePreview,
} from "@/lib/validation/diff";
import { SELECTIVE_RESTORE_LIST_LABELS } from "@/lib/validation/selective-restore";

type PolicyResponse = {
  policy?: PolicyConfig;
  updatedAt?: string | null;
  version?: number;
  error?: string;
  code?: string;
  details?: { formErrors?: string[]; fieldErrors?: PolicyFieldErrors };
};

type PolicyConflictResponse = {
  error?: string;
  code?: string;
  expectedVersion?: number;
  currentVersion?: number;
  currentUpdatedAt?: string | null;
};

type PolicyConflictState = {
  expectedVersion: number;
  currentVersion: number;
  currentUpdatedAt: string | null;
  message: string;
};

/** A conflict removal and the field text on both sides of it. */
type ConflictRemoval = {
  occurrence: PolicyConflictOccurrence;
  before: string;
  after: string;
};

type PolicyMergePreviewState = {
  basePolicy: PolicyConfig;
  localPolicy: PolicyConfig;
  latestPolicy: PolicyConfig;
  latestVersion: number;
  latestUpdatedAt: string | null;
  choices: PolicyMergeChoices;
};

type PolicyHistoryEntry = {
  version: number;
  updatedAt: string;
  updatedBy?: string;
  policy?: PolicyConfig;
};

type PolicyHistoryResponse = {
  entries?: PolicyHistoryEntry[];
  error?: string;
};

type SimulationResponse = {
  report?: SimulationReport;
  auditSampled?: number;
  error?: string;
};

type RollbackPreviewResponse = {
  report?: SimulationReport;
  targetVersion?: number;
  currentVersion?: number;
  auditSampled?: number;
  error?: string;
};

function listToText(list: string[]) {
  return list.join("\n");
}

function textToList(text: string) {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/** One sentence that explains why a stretch of history cannot be replayed. */
function describeHistoryGap(gap: HistoryGap): string {
  if (gap.reason === "unknown_start") {
    return `History starts at v${gap.newerVersion}; earlier versions are not loaded.`;
  }

  if (gap.reason === "unreadable_policy") {
    return `Version v${gap.missingVersions[0] ?? gap.newerVersion} has no readable policy data.`;
  }

  const count = gap.missingCount ?? gap.missingVersions.length;
  const label = gap.missingVersions.length > 0
    ? gap.missingVersions.map((version) => `v${version}`).join(", ")
    : `${count} version(s)`;

  return `Missing between v${gap.olderVersion ?? "?"} and v${gap.newerVersion}: ${label}.`;
}

/** One sentence that explains what happened to a rule in one saved version. */
function describeRuleEvent(event: RuleHistoryEvent): string {
  if (event.change === "added") {
    return `added to the ${describeRulePlacement(event.to)}`;
  }

  if (event.change === "removed") {
    return `removed from the ${describeRulePlacement(event.from)}`;
  }

  return `moved from the ${describeRulePlacement(event.from)} to the ${describeRulePlacement(event.to)}`;
}

function formatMergeValue(value: unknown) {
  if (value === undefined) return "(not set)";
  if (Array.isArray(value)) return value.length > 0 ? value.join(", ") : "(empty)";
  if (typeof value === "object" && value !== null) return JSON.stringify(value);
  return String(value);
}

const POLICY_MERGE_FIELD_LABELS: Record<PolicyMergeField, string> = {
  allowedDomains: "Allowed domains",
  blockedDomains: "Blocked domains",
  allowedTools: "Allowed tools",
  blockedTools: "Blocked tools",
  perTxCapXLM: "Per-transaction cap",
  dailyCapXLM: "Daily spending cap",
  maxToolCallsPerDay: "Max tool calls per day",
  riskThreshold: "Risk score threshold",
  allowedHours: "Allowed hours",
  memoRequiredDestinations: "Memo-required destinations",
};

function formatRuleValue(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value);
}

export function PolicyEditor({
  networkMatches,
  networkFingerprint,
}: {
  networkMatches: boolean;
  networkFingerprint: string;
}) {
  const {
    isOperator,
    loading: sessionLoading,
    authenticated,
    userId,
    wallet,
    email,
  } = useAuthSession();
  const accountKey = authenticated ? (userId ?? wallet ?? email ?? null) : null;
  const [policy, setPolicy] = useState<PolicyConfig | null>(null);
  const [allowedDomains, setAllowedDomains] = useState("");
  const [blockedDomains, setBlockedDomains] = useState("");
  const [allowedTools, setAllowedTools] = useState("");
  const [blockedTools, setBlockedTools] = useState("");
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [version, setVersion] = useState<number | null>(null);
  const [history, setHistory] = useState<PolicyHistoryEntry[]>([]);
  const [status, setStatus] = useState<string>("Loading policy...");
  const [loading, setLoading] = useState(false);
  const [diffA, setDiffA] = useState<number | null>(null);
  const [diffB, setDiffB] = useState<number | null>(null);
  const [includeAudit, setIncludeAudit] = useState(false);
  const [simulating, setSimulating] = useState(false);
  const [simulation, setSimulation] = useState<SimulationReport | null>(null);
  const [simStatus, setSimStatus] = useState<string | null>(null);
  const [conflict, setConflict] = useState<PolicyConflictState | null>(null);
  const [rollbackPreviewVersion, setRollbackPreviewVersion] = useState<number | null>(null);
  const [rollbackPreview, setRollbackPreview] = useState<SimulationReport | null>(null);
  const [rollbackPreviewStatus, setRollbackPreviewStatus] = useState<string | null>(null);
  const [previewingRollback, setPreviewingRollback] = useState(false);
  const [validationGate, setValidationGate] = useState<PolicyValidationGate>(INITIAL_POLICY_VALIDATION_GATE);
  const [serverNetworkMatches, setServerNetworkMatches] = useState<boolean | null>(null);
  const [conflictComparison, setConflictComparison] = useState<RollbackConflictComparisonResult | null>(null);
  const [compareStatus, setCompareStatus] = useState<string | null>(null);
  const [comparingConflicts, setComparingConflicts] = useState(false);
  const [openSections, setOpenSections] = useState<Record<string, boolean>>({
    limits: true,
    allowedDomains: true,
    blockedDomains: true,
    allowedTools: true,
    blockedTools: true,
    hours: true,
    memoDestinations: true,
  });
  // Mutable box: lets the latest validation request win, and lets a response
  // detect that the draft changed (for example, a conflicting row was removed)
  // while validation was in flight.
  const [validationTracker] = useState<{ seq: number; latestDraftKey: string | null }>({
    seq: 0,
    latestDraftKey: null,
  });
  const [conflictRemoval, setConflictRemoval] = useState<ConflictRemoval | null>(null);
  // Read-only trace panel state. It never touches the draft fields above.
  const [ruleQuery, setRuleQuery] = useState("");
  const [inspectedRuleKey, setInspectedRuleKey] = useState<string | null>(null);
  const [inspectedVersion, setInspectedVersion] = useState<number | null>(null);
  const [simulationLifecycle, setSimulationLifecycle] = useState<SimulationRequestLifecycle>({
    status: "idle",
  });
  const simulationRequestId = useRef(0);
  const liveDraftKey = useRef<string | null>(null);
  const [baselinePolicy, setBaselinePolicy] = useState<PolicyConfig | null>(null);
  const [baselineAccountKey, setBaselineAccountKey] = useState<string | null>(null);
  const [draftRecovery, setDraftRecovery] = useState<{
    restorable: PolicyDraftRecovery | null;
    stale: PolicyDraftRecovery[];
  } | null>(null);
  const [draftStorageAvailable, setDraftStorageAvailable] = useState(true);
  const [draftScanKey, setDraftScanKey] = useState<string | null>(null);
  const [mergePreview, setMergePreview] = useState<PolicyMergePreviewState | null>(null);
  // Selective restore state is appended after existing hooks so hook slots stay stable.
  const [restoreVersion, setRestoreVersion] = useState<number | null>(null);
  const [restoreSelectedLists, setRestoreSelectedLists] = useState<SelectiveRestoreListField[]>([]);
  const [restorePreview, setRestorePreview] = useState<(SelectiveRestorePreview & { draftKey: string | null }) | null>(null);
  const [restoreStatus, setRestoreStatus] = useState<string | null>(null);

  /** Per-list bulk selection, keyed by canonical destination. */
  const [bulkSelections, setBulkSelections] = useState<Record<RuleListField, Set<string>>>(
    () =>
      Object.fromEntries(RULE_LIST_FIELDS.map((field) => [field, new Set()])) as Record<
        RuleListField,
        Set<string>
      >,
  );
  /** The staged bulk edit awaiting apply. */
  const [pendingEdit, setPendingEdit] = useState<BulkEdit | null>(null);
  /** Preview result for the staged bulk edit. */
  const [bulkPreview, setBulkPreview] = useState<BulkEditResult | null>(null);

  const sensitivePayload = hasSensitiveField(policy);
  const networkMismatch = !networkMatches || serverNetworkMatches === false;
  const writeDisabled = loading || sessionLoading || !isOperator || mergePreview !== null;
  const saveDisabled = writeDisabled || serverNetworkMatches !== true || networkMismatch || sensitivePayload;

  /** Clear any selective restore preview — used whenever the baseline changes. */
  function clearSelectiveRestore() {
    setRestoreVersion(null);
    setRestoreSelectedLists([]);
    setRestorePreview(null);
    setRestoreStatus(null);
  }

  /** A preview is usable only while it was built from the current baseline version. */
  const activeRestorePreview = isSelectiveRestorePreviewCurrent(restorePreview, version)
    ? restorePreview
    : null;

  /** Assemble the unsaved draft policy from the current editor state. */
  function buildDraftPolicy(base: PolicyConfig): PolicyConfig {
    return withDerivedCapStroops({
      ...base,
      allowedDomains: textToList(allowedDomains),
      blockedDomains: textToList(blockedDomains),
      allowedTools: textToList(allowedTools),
      blockedTools: textToList(blockedTools),
    });
  }

  /** Write a rule-list draft back to the corresponding textarea state. */
  function setListFieldValues(field: RuleListField, values: string[]) {
    const text = listToText(values);
    switch (field) {
      case "allowedDomains":
        setAllowedDomains(text);
        break;
      case "blockedDomains":
        setBlockedDomains(text);
        break;
      case "allowedTools":
        setAllowedTools(text);
        break;
      case "blockedTools":
        setBlockedTools(text);
        break;
    }
  }

  /** Clear selections that no longer exist in the given policy (policy switch). */
  function clearInvalidSelections(nextPolicy: PolicyConfig) {
    handleBulkRevert();
    setBulkSelections((prev) => {
      const next: Record<RuleListField, Set<string>> = { ...prev };
      for (const field of RULE_LIST_FIELDS) {
        next[field] = new Set(validSelectionsFor(nextPolicy, field, Array.from(prev[field] ?? [])));
      }
      return next;
    });
  }

  /** Stage a bulk edit and compute its validation preview. */
  function handleBulkPreview(edit: BulkEdit) {
    if (!policy) return;
    const draft = buildDraftPolicy(policy);
    const result = previewBulkEdit(draft, edit);
    setPendingEdit(edit);
    setBulkPreview(result);
  }

  /** Apply the staged bulk edit to the draft and clear the staging state. */
  function handleBulkApply() {
    if (!policy || !pendingEdit || writeDisabled || !bulkPreview?.valid) return;
    const draft = buildDraftPolicy(policy);
    const checked = previewBulkEdit(draft, pendingEdit);
    if (!checked.valid || JSON.stringify(checked.proposed) !== JSON.stringify(bulkPreview.proposed)) {
      handleBulkRevert();
      setStatus("The draft changed. Preview the bulk edit again.");
      return;
    }
    invalidateSimulation();
    setConflictRemoval(null);
    const next = checked.proposed;

    const touched = new Set<RuleListField>();
    touched.add(pendingEdit.field);
    if (pendingEdit.operation === "move" && pendingEdit.targetField) {
      touched.add(pendingEdit.targetField);
    }

    for (const field of touched) {
      setListFieldValues(field, next[field] as string[]);
    }

    setPendingEdit(null);
    setBulkPreview(null);

    // Clear selections for the touched lists now that the draft changed.
    setBulkSelections((prev) => {
      const nextSelections: Record<RuleListField, Set<string>> = { ...prev };
      for (const field of touched) {
        nextSelections[field] = new Set();
      }
      return nextSelections;
    });

    setStatus("Bulk edit applied to draft. Validate or save to persist.");
  }

  /** Revert the staged bulk edit without touching the draft. */
  function handleBulkRevert() {
    setPendingEdit(null);
    setBulkPreview(null);
  }

  /** Serialized current draft — binds any validation result to the exact document it checked. */
  const currentDraftPolicy = policy ? buildDraftPolicy(policy) : null;
  const currentDraftKey = currentDraftPolicy ? serializePolicyDraft(currentDraftPolicy) : null;
  /** Activate must stay disabled while validation failed for this exact draft. */
  const activateBlocked = draftIsBlockedByFailedValidation(validationGate, currentDraftKey);
  /** Activation is only possible after the validate route accepted this exact draft. */
  const activateUnlocked = canActivateDraft(validationGate, currentDraftKey);
  /** A result for an earlier draft says nothing about this one, so it is not shown. */
  const visibleValidationGate =
    validationGate.draftKey === currentDraftKey ? validationGate : INITIAL_POLICY_VALIDATION_GATE;

  const listDraft: PolicyListDraft = { allowedDomains, blockedDomains, allowedTools, blockedTools };
  const listSetters = {
    allowedDomains: setAllowedDomains,
    blockedDomains: setBlockedDomains,
    allowedTools: setAllowedTools,
    blockedTools: setBlockedTools,
  };
  const listConflicts = findPolicyConflicts(listDraft);
  /** Undo is only offered while the field is untouched, so it can never drop later edits. */
  const undoableRemoval =
    conflictRemoval && listDraft[conflictRemoval.occurrence.field] === conflictRemoval.after ? conflictRemoval : null;

  /** Recovery UI is only valid for the signed-in account and its loaded baseline. */
  const visibleDraftRecovery =
    draftRecovery && accountKey && baselineAccountKey === accountKey
      ? {
          restorable:
            draftRecovery.restorable &&
            draftRecovery.restorable.draft.accountKey === accountKey &&
            draftRecovery.restorable.draft.baselineVersion === version
              ? draftRecovery.restorable
              : null,
          stale: draftRecovery.stale.filter((item) => item.draft.accountKey === accountKey),
        }
      : null;
  const restorableDraft = visibleDraftRecovery?.restorable ?? null;
  const staleDrafts = visibleDraftRecovery?.stale ?? [];

  function jumpToOccurrence({ field, row }: PolicyConflictOccurrence) {
    setOpenSections((prev) => ({ ...prev, [field]: true }));
    const input = document.getElementById(policyListInputId(field)) as HTMLTextAreaElement | null;
    if (!input) return;

    // A disabled field cannot take focus, so read-only viewers land on its container.
    if (input.disabled) {
      input.parentElement?.focus();
    } else {
      input.focus();
    }
    const { start, end } = policyRowRange(listDraft[field], row);
    input.setSelectionRange(start, end);
    input.scrollTop = (input.scrollHeight / listDraft[field].split("\n").length) * row;
  }

  function removeOccurrence(occurrence: PolicyConflictOccurrence) {
    if (writeDisabled) return;

    const before = listDraft[occurrence.field];
    const after = removePolicyRow(before, occurrence.row);
    invalidateSimulation();
    listSetters[occurrence.field](after);
    setConflictRemoval({ occurrence, before, after });
    // The pressed button disappears with its row; keep keyboard focus in the panel.
    document.getElementById(POLICY_CONFLICTS_TITLE_ID)?.focus();
  }

  function undoRemoval() {
    if (writeDisabled || !undoableRemoval) return;

    invalidateSimulation();
    listSetters[undoableRemoval.occurrence.field](undoableRemoval.before);
    setConflictRemoval(null);
    document.getElementById(POLICY_CONFLICTS_TITLE_ID)?.focus();
  }

  // Keep the latest draft key readable by an in-flight validation response.
  validationTracker.latestDraftKey = currentDraftKey;
  /** Error summary for the visible gate; stale validation results are hidden. */
  const validationSummary = policy ? buildValidationSummary(visibleValidationGate, policy) : [];

  function isSectionOpen(section: string): boolean {
    return openSections[section] ?? true;
  }

  function toggleSection(section: string) {
    setOpenSections((prev) => ({ ...prev, [section]: !(prev[section] ?? true) }));
  }

  function focusPolicyTarget(target: PolicyEditorTarget) {
    if (typeof document === "undefined" || !target.controlId) return;
    const controlId = target.controlId;
    const focus = () => {
      const element = document.getElementById(controlId);
      if (element && typeof (element as HTMLElement).focus === "function") {
        (element as HTMLElement).focus();
      }
    };
    focus();
    if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
      window.setTimeout(focus, 0);
    }
  }

  /** Open the owning section and focus the affected control for one summary entry. */
  function navigateToValidationError(entry: ValidationSummaryEntry) {
    if (entry.target.sectionId !== "unknown") {
      setOpenSections((prev) => ({ ...prev, [entry.target.sectionId]: true }));
    }
    focusPolicyTarget(entry.target);
  }

  function handleSummaryKeyDown(event: { key: string; preventDefault: () => void }, index: number) {
    const next = summaryNavigationTarget(index, event.key, validationSummary.length);
    if (next === null) return;
    event.preventDefault();
    if (typeof document !== "undefined" && typeof document.querySelector === "function") {
      const nextItem = document.querySelector(`[data-validation-error-index="${next}"]`);
      if (nextItem && typeof (nextItem as HTMLElement).focus === "function") {
        (nextItem as HTMLElement).focus();
      }
    }
  }

  function updateMemoDestination(index: number, value: string) {
    invalidateSimulation();
    setPolicy((prev) =>
      prev
        ? {
            ...prev,
            memoRequiredDestinations: (prev.memoRequiredDestinations ?? []).map((item, itemIndex) =>
              itemIndex === index ? value : item,
            ),
          }
        : prev,
    );
  }

  function addMemoDestination() {
    invalidateSimulation();
    setPolicy((prev) =>
      prev
        ? { ...prev, memoRequiredDestinations: [...(prev.memoRequiredDestinations ?? []), ""] }
        : prev,
    );
  }

  function removeMemoDestination(index: number) {
    invalidateSimulation();
    setPolicy((prev) =>
      prev
        ? {
            ...prev,
            memoRequiredDestinations: (prev.memoRequiredDestinations ?? []).filter(
              (_, itemIndex) => itemIndex !== index,
            ),
          }
        : prev,
    );
  }
  const invalidateSimulation = useCallback(() => {
    simulationRequestId.current += 1;
    setSimulationLifecycle({ status: "idle" });
    setSimulating(false);
    setSimulation(null);
    setSimStatus(null);
  }, []);

  const loadPolicy = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch("/api/policy", { cache: "no-store" });
      const payload = (await response.json()) as PolicyResponse;

      if (!response.ok || payload.error || !payload.policy) {
        setStatus(payload.error ?? "Failed to load policy.");
        return;
      }

      setPolicy(payload.policy);
      setBaselinePolicy(payload.policy);
      setBaselineAccountKey(accountKey);
      setAllowedDomains(listToText(payload.policy.allowedDomains));
      setBlockedDomains(listToText(payload.policy.blockedDomains));
      setAllowedTools(listToText(payload.policy.allowedTools));
      setBlockedTools(listToText(payload.policy.blockedTools));
      setUpdatedAt(payload.updatedAt ?? null);
      setVersion(payload.version ?? null);
      setConflict(null);
      setMergePreview(null);
      setValidationGate(INITIAL_POLICY_VALIDATION_GATE);
      clearInvalidSelections(payload.policy);
      invalidateSimulation();
      clearSelectiveRestore();
      setStatus("Policy loaded.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Unexpected policy load error.");
    } finally {
      setLoading(false);
    }
  }, [invalidateSimulation, accountKey]);

  /**
   * Pull the latest server version and replace the editor draft with it.
   * Used to recover from a 409 Conflict: the operator's local edits are
   * intentionally discarded so they can re-enter them against the new base.
   * Asks for an explicit confirmation so a misclick can't wipe out work.
   */
  async function discardLocalChangesAndReload() {
    if (typeof window !== "undefined" && typeof window.confirm === "function") {
      const acknowledged = window.confirm(
        "Discard your unsaved policy edits and reload the current server version?",
      );
      if (!acknowledged) {
        return;
      }
    }

    setLoading(true);
    try {
      const response = await fetch("/api/policy", { cache: "no-store" });
      const payload = (await response.json()) as PolicyResponse;

      if (!response.ok || payload.error || !payload.policy) {
        setStatus(payload.error ?? "Reload failed — please try again.");
        return;
      }

      setPolicy(payload.policy);
      setBaselinePolicy(payload.policy);
      setBaselineAccountKey(accountKey);
      setAllowedDomains(listToText(payload.policy.allowedDomains));
      setBlockedDomains(listToText(payload.policy.blockedDomains));
      setAllowedTools(listToText(payload.policy.allowedTools));
      setBlockedTools(listToText(payload.policy.blockedTools));
      setUpdatedAt(payload.updatedAt ?? null);
      setVersion(payload.version ?? null);
      setConflict(null);
      setMergePreview(null);
      setValidationGate(INITIAL_POLICY_VALIDATION_GATE);
      clearInvalidSelections(payload.policy);
      invalidateSimulation();
      clearSelectiveRestore();
      setStatus("Reloaded latest policy from server. Local edits discarded — please re-enter your changes.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Unexpected reload error.");
    } finally {
      setLoading(false);
    }
  }

  async function savePolicy() {
    if (networkMismatch || serverNetworkMatches !== true || hasSensitiveField(policy)) {
      setStatus("Saving is disabled because the network differs or the policy contains a sensitive field.");
      return;
    }
    if (!isOperator) {
      setStatus("Viewer role is read-only. Login as operator to update policy.");
      return;
    }

    if (!policy) {
      setStatus("Policy is not loaded yet.");
      return;
    }

    await postPolicyUpdate(buildDraftPolicy(policy), "Policy updated successfully.");
  }

  async function prepareConflictMerge() {
    if (!policy || !baselinePolicy) {
      setStatus("Cannot reconcile this conflict because the loaded policy baseline is unavailable. Reload the latest policy.");
      return;
    }

    setLoading(true);
    try {
      const response = await fetch("/api/policy", { cache: "no-store" });
      const payload = (await response.json()) as PolicyResponse;

      if (!response.ok || payload.error || !payload.policy || typeof payload.version !== "number") {
        setStatus(payload.error ?? "Failed to load the latest policy for reconciliation.");
        return;
      }

      const localPolicy = buildDraftPolicy(policy);
      const merge = mergePolicyThreeWay(baselinePolicy, localPolicy, payload.policy);
      const choices: PolicyMergeChoices = {};
      for (const mergeConflict of merge.conflicts) {
        choices[mergeConflict.field] = "server";
      }

      setMergePreview({
        basePolicy: baselinePolicy,
        localPolicy,
        latestPolicy: payload.policy,
        latestVersion: payload.version,
        latestUpdatedAt: payload.updatedAt ?? null,
        choices,
      });
      setStatus(
        `Compared your draft with the latest policy v${payload.version}. Review the merge choices before applying.`,
      );
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Unexpected policy reconciliation error.");
    } finally {
      setLoading(false);
    }
  }

  function chooseMergeValue(field: PolicyMergeField, choice: PolicyMergeChoice) {
    setMergePreview((current) =>
      current ? { ...current, choices: { ...current.choices, [field]: choice } } : current,
    );
  }

  function applyConflictMerge() {
    if (!mergePreview) return;

    const merged = mergePolicyThreeWay(
      mergePreview.basePolicy,
      mergePreview.localPolicy,
      mergePreview.latestPolicy,
      mergePreview.choices,
    ).policy;

    setPolicy(merged);
    setBaselinePolicy(mergePreview.latestPolicy);
    setAllowedDomains(listToText(merged.allowedDomains));
    setBlockedDomains(listToText(merged.blockedDomains));
    setAllowedTools(listToText(merged.allowedTools));
    setBlockedTools(listToText(merged.blockedTools));
    setUpdatedAt(mergePreview.latestUpdatedAt);
    setVersion(mergePreview.latestVersion);
    setConflict(null);
    setMergePreview(null);
    setValidationGate(INITIAL_POLICY_VALIDATION_GATE);
    invalidateSimulation();
    setConflictRemoval(null);
    setRollbackPreview(null);
    setRollbackPreviewVersion(null);
    setRollbackPreviewStatus(null);
    setStatus(
      `Merged into an unsaved draft based on v${mergePreview.latestVersion}. Review the draft and click Save Policy to save it.`,
    );
  }

  const mergeResult = mergePreview
    ? mergePolicyThreeWay(
        mergePreview.basePolicy,
        mergePreview.localPolicy,
        mergePreview.latestPolicy,
        mergePreview.choices,
      )
    : null;
  const autoMergedFields =
    mergePreview && mergeResult
      ? POLICY_MERGE_FIELDS.filter((field) => {
          const hasConflict = mergeResult.conflicts.some((conflictField) => conflictField.field === field);
          const localChanged =
            JSON.stringify(mergePreview.basePolicy[field]) !== JSON.stringify(mergePreview.localPolicy[field]);
          const serverChanged =
            JSON.stringify(mergePreview.basePolicy[field]) !== JSON.stringify(mergePreview.latestPolicy[field]);
          return !hasConflict && (localChanged || serverChanged);
        })
      : [];

  function resetActivationGate() {
    setValidationGate(INITIAL_POLICY_VALIDATION_GATE);
  }

  /**
   * POST the given document to /api/policy and apply the response.
   * Shared by the gated activation flow and the import flow.
   */
  async function postPolicyUpdate(nextPolicy: PolicyConfig, successStatus: string): Promise<boolean> {
    setLoading(true);
    setConflict(null);
    try {
      // Send the version we loaded against so the server can detect another
      // operator's concurrent save. Missing it keeps the legacy behavior.
      const body = JSON.stringify({
        ...nextPolicy,
        ...(version !== null ? { expectedVersion: version } : {}),
      });

      const response = await fetch("/api/policy", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Fortexa-Network-Fingerprint": networkFingerprint,
        },
        body,
      });

      if (response.status === 409) {
        const conflictBody = (await response.json().catch(() => ({}))) as PolicyConflictResponse;
        if (conflictBody.code === "NETWORK_MISMATCH") {
          setServerNetworkMatches(false);
          setStatus(conflictBody.error ?? "Server network changed. Saving is disabled.");
          return false;
        }
        const expectedVersion =
          conflictBody.expectedVersion ?? version ?? -1;
        const currentVersion = conflictBody.currentVersion ?? -1;
        setConflict({
          expectedVersion,
          currentVersion,
          currentUpdatedAt: conflictBody.currentUpdatedAt ?? null,
          message:
            conflictBody.error ??
            "Policy was changed by another operator. Please reload and retry.",
        });
        setRestorePreview(null);
        setRestoreStatus("Selective restore preview invalidated by a version conflict. Reload and preview again.");
        setStatus(
          `Conflict: server is at v${conflictBody.currentVersion ?? "?"}, your edit was based on v${
            conflictBody.expectedVersion ?? version ?? "?"
          }.`,
        );
        // Refresh history view in case the other operator's save landed.
        void loadHistory();
        return false;
      }

      const payload = (await response.json()) as PolicyResponse;

      if (!response.ok || payload.error || !payload.policy) {
        // Surface the API's field errors verbatim when it rejects the document.
        if (payload.details?.fieldErrors) {
          setValidationGate({
            status: "invalid",
            draftKey: serializePolicyDraft(nextPolicy),
            errors: [],
            fieldErrors: payload.details.fieldErrors,
          });
        }
        setStatus(payload.error ?? "Failed to save policy.");
        return false;
      }

      setPolicy(payload.policy);
      setBaselinePolicy(payload.policy);
      setBaselineAccountKey(accountKey);
      setAllowedDomains(listToText(payload.policy.allowedDomains));
      setBlockedDomains(listToText(payload.policy.blockedDomains));
      setAllowedTools(listToText(payload.policy.allowedTools));
      setBlockedTools(listToText(payload.policy.blockedTools));
      setUpdatedAt(payload.updatedAt ?? null);
      setVersion(payload.version ?? null);
      clearInvalidSelections(payload.policy);
      setMergePreview(null);
      clearSelectiveRestore();
      setStatus(successStatus);
      resetActivationGate();
      invalidateSimulation();
      if (accountKey) clearPolicyDraftsForAccount(getPolicyDraftStorage(), accountKey);
      setDraftRecovery(null);
      await loadHistory();
      return true;
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Unexpected policy save error.");
      return false;
    } finally {
      setLoading(false);
    }
  }

  /**
   * Submit the unsaved draft to the validate route. The result is bound to
   * the serialized draft, so editing any field re-requires validation.
   * API errors are stored exactly as returned — never rewritten.
   */
  async function validateDraft(): Promise<boolean> {
    if (!policy) {
      setStatus("Policy is not loaded yet.");
      return false;
    }

    const draftKey = serializePolicyDraft(buildDraftPolicy(policy));
    validationTracker.seq += 1;
    const requestSeq = validationTracker.seq;
    setValidationGate({ ...INITIAL_POLICY_VALIDATION_GATE, status: "validating", draftKey });
    try {
      const response = await fetch("/api/policy/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ policy: buildDraftPolicy(policy) }),
      });
      const payload = (await response.json().catch(() => ({}))) as unknown;
      // Discard stale responses: a newer request or any draft edit (for example,
      // removing a conflicting row) invalidates this result.
      if (requestSeq !== validationTracker.seq || draftKey !== validationTracker.latestDraftKey) {
        return false;
      }
      const gate = applyValidateResponse(draftKey, response.ok, payload);
      setValidationGate(gate);
      return gate.status === "valid";
    } catch (error) {
      if (requestSeq !== validationTracker.seq || draftKey !== validationTracker.latestDraftKey) {
        return false;
      }
      const gate = applyValidateResponse(draftKey, false, {
        errors: [error instanceof Error ? error.message : "Unexpected validation error."],
      });
      setValidationGate(gate);
      return false;
    }
  }

  /**
   * Activation is hard-gated: the draft is submitted to the validate route
   * first, and only an accepted document is POSTed to /api/policy.
   */
  async function handleActivate() {
    if (!isOperator) {
      setStatus("Viewer role is read-only. Login as operator to activate policy.");
      return;
    }

    if (!policy) {
      setStatus("Policy is not loaded yet.");
      return;
    }

    const validated = await validateDraft();
    if (!validated) {
      setStatus("Activation blocked: the validate route rejected this draft. Fix the listed errors and validate again.");
      return;
    }

    await postPolicyUpdate(buildDraftPolicy(policy), "Policy activated successfully.");
  }

  async function runSimulation() {
    if (!isOperator) {
      setSimStatus("Viewer role is read-only. Login as operator to simulate policy changes.");
      return;
    }

    if (!policy) {
      setSimStatus("Policy is not loaded yet.");
      return;
    }

    const submittedDraftKey = currentDraftKey;
    if (!submittedDraftKey) {
      setSimStatus("Policy is not loaded yet.");
      return;
    }

    const requestId = simulationRequestId.current + 1;
    simulationRequestId.current = requestId;
    liveDraftKey.current = submittedDraftKey;
    const pendingLifecycle = beginSimulationRequest(requestId, submittedDraftKey);
    setSimulationLifecycle(pendingLifecycle);
    setSimulating(true);
    setSimStatus(null);
    try {
      const draftPolicy = buildDraftPolicy(policy);

      const response = await fetch("/api/policy/simulate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ policy: draftPolicy, includeAudit }),
      });

      const payload = (await response.json()) as SimulationResponse;

      if (
        !isSimulationRequestCurrent(
          pendingLifecycle,
          simulationRequestId.current,
          liveDraftKey.current ?? "",
        )
      ) {
        return;
      }

      if (!response.ok || payload.error || !payload.report) {
        setSimulation(null);
        const error = payload.error ?? "Simulation failed. Check the policy values and try again.";
        setSimulationLifecycle({
          status: "failed",
          requestId,
          submittedDraftKey,
          error,
        });
        setSimStatus(error);
        return;
      }

      setSimulation(payload.report);
      setSimulationLifecycle({
        status: "succeeded",
        requestId,
        submittedDraftKey,
      });

      const { changed, total } = payload.report.summary;
      const auditNote =
        includeAudit && (payload.auditSampled ?? 0) === 0
          ? " No recent audit actions were available to sample."
          : includeAudit
            ? ` Included ${payload.auditSampled} recent audit action(s).`
            : "";
      setSimStatus(
        `Simulated ${total} case(s): ${changed} decision(s) would change. Nothing was saved.${auditNote}`,
      );
    } catch (error) {
      if (
        !isSimulationRequestCurrent(
          pendingLifecycle,
          simulationRequestId.current,
          liveDraftKey.current ?? "",
        )
      ) {
        return;
      }
      const errorMessage = error instanceof Error ? error.message : "Unexpected simulation error.";
      setSimulation(null);
      setSimulationLifecycle({
        status: "failed",
        requestId,
        submittedDraftKey,
        error: errorMessage,
      });
      setSimStatus(errorMessage);
    } finally {
      if (simulationRequestId.current === requestId) {
        setSimulating(false);
      }
    }
  }

  const loadHistory = useCallback(async () => {
    try {
      const response = await fetch("/api/policy/history?limit=200", { cache: "no-store" });
      const payload = (await response.json()) as PolicyHistoryResponse;

      if (!response.ok || payload.error) {
        return;
      }

      setHistory(payload.entries ?? []);
    } catch {
      setHistory([]);
    }
  }, []);

  async function previewRollback(versionToPreview: number) {
    if (!isOperator) {
      setStatus("Viewer role is read-only. Login as operator to preview rollback.");
      return;
    }

    setPreviewingRollback(true);
    setRollbackPreviewStatus(null);
    setRollbackPreview(null);
    setRollbackPreviewVersion(versionToPreview);

    try {
      const response = await fetch("/api/policy/rollback/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetVersion: versionToPreview, includeAudit }),
      });

      const payload = (await response.json()) as RollbackPreviewResponse;

      if (!response.ok || payload.error || !payload.report) {
        setRollbackPreviewVersion(null);
        setRollbackPreviewStatus(payload.error ?? "Rollback preview failed.");
        return;
      }

      setRollbackPreview(payload.report);
      const { changed, total } = payload.report.summary;
      const auditNote =
        includeAudit && (payload.auditSampled ?? 0) === 0
          ? " No recent audit actions were available to sample."
          : includeAudit
            ? ` Included ${payload.auditSampled} recent audit action(s).`
            : "";
      setRollbackPreviewStatus(
        `Preview for v${versionToPreview}: ${changed} of ${total} decision(s) would change. Nothing was saved.${auditNote}`,
      );
    } catch (error) {
      setRollbackPreviewVersion(null);
      setRollbackPreviewStatus(error instanceof Error ? error.message : "Unexpected rollback preview error.");
    } finally {
      setPreviewingRollback(false);
    }
  }

  async function confirmRollback(versionToRollback: number) {
    if (saveDisabled) {
      setStatus("Saving is disabled until the server network matches this page.");
      return;
    }
    if (!isOperator) {
      setStatus("Viewer role is read-only. Login as operator to rollback policy.");
      return;
    }

    const confirmed = window.confirm(
      `Restore policy version ${versionToRollback}? This creates a new policy version with the historical rules.`,
    );
    if (!confirmed) {
      return;
    }

    setLoading(true);
    try {
      const response = await fetch("/api/policy/rollback", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Fortexa-Network-Fingerprint": networkFingerprint,
        },
        body: JSON.stringify({ targetVersion: versionToRollback }),
      });

      const payload = (await response.json()) as PolicyResponse;
      if (payload.code === "NETWORK_MISMATCH") setServerNetworkMatches(false);

      if (!response.ok || payload.error || !payload.policy) {
        setStatus(payload.error ?? "Rollback failed.");
        return;
      }

      setPolicy(payload.policy);
      setBaselinePolicy(payload.policy);
      setBaselineAccountKey(accountKey);
      setAllowedDomains(listToText(payload.policy.allowedDomains));
      setBlockedDomains(listToText(payload.policy.blockedDomains));
      setAllowedTools(listToText(payload.policy.allowedTools));
      setBlockedTools(listToText(payload.policy.blockedTools));
      setUpdatedAt(payload.updatedAt ?? null);
      setVersion(payload.version ?? null);
      clearInvalidSelections(payload.policy);
      setMergePreview(null);
      setRollbackPreview(null);
      setRollbackPreviewVersion(null);
      setRollbackPreviewStatus(null);
      clearSelectiveRestore();
      resetActivationGate();
      invalidateSimulation();
      if (accountKey) clearPolicyDraftsForAccount(getPolicyDraftStorage(), accountKey);
      setDraftRecovery(null);
      setStatus(`Rollback successful to version ${versionToRollback}.`);
      await loadHistory();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Unexpected rollback error.");
    } finally {
      setLoading(false);
    }
  }

  /**
   * Read-only comparison of rollback conflicts for the two selected versions.
   * Neither version is activated; the result only shows redacted ids.
   */
  async function compareRollbackConflicts() {
    if (diffA === null || diffB === null || diffA === diffB) return;

    setComparingConflicts(true);
    setCompareStatus(null);
    setConflictComparison(null);
    try {
      const response = await fetch("/api/policy/rollback/compare", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ baseVersion: diffA, candidateVersion: diffB }),
      });
      const payload = (await response.json().catch(() => ({}))) as
        | RollbackConflictComparisonResult
        | { error?: string };

      if ("status" in payload && payload.status === "missing-revisions") {
        setConflictComparison(payload);
        setCompareStatus(
          `Missing revision(s): ${payload.missingVersions.join(", ")}. Nothing was compared or activated.`,
        );
        return;
      }

      if (!response.ok || !("status" in payload) || payload.status !== "ok") {
        setConflictComparison(null);
        setCompareStatus(
          ("error" in payload && payload.error) || "Rollback conflict comparison failed.",
        );
        return;
      }

      setConflictComparison(payload);
      setCompareStatus(
        `Compared v${payload.baseVersion} → v${payload.candidateVersion}: ${payload.counts.new} new, ${payload.counts.resolved} resolved, ${payload.counts.changed} changed. Nothing was activated.`,
      );
    } catch (error) {
      setConflictComparison(null);
      setCompareStatus(
        error instanceof Error ? error.message : "Unexpected rollback conflict comparison error.",
      );
    } finally {
      setComparingConflicts(false);
    }
  }

  async function handleImportPolicy(document: PolicyExport) {
    if (!isOperator) {
      throw new Error("Viewer role is read-only. Login as operator to import policy.");
    }

    setLoading(true);
    try {
      const response = await fetch("/api/policy", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(document),
      });

      const payload = (await response.json()) as PolicyResponse;

      if (payload.code === "NETWORK_MISMATCH") setServerNetworkMatches(false);

      if (!response.ok || payload.error || !payload.policy) {
        throw new Error(payload.error ?? "Failed to save imported policy.");
      }

      setPolicy(payload.policy);
      setBaselinePolicy(payload.policy);
      setBaselineAccountKey(accountKey);
      setAllowedDomains(listToText(payload.policy.allowedDomains));
      setBlockedDomains(listToText(payload.policy.blockedDomains));
      setAllowedTools(listToText(payload.policy.allowedTools));
      setBlockedTools(listToText(payload.policy.blockedTools));
      setUpdatedAt(payload.updatedAt ?? null);
      setVersion(payload.version ?? null);
      clearInvalidSelections(payload.policy);
      invalidateSimulation();
      if (accountKey) clearPolicyDraftsForAccount(getPolicyDraftStorage(), accountKey);
      setDraftRecovery(null);
      setMergePreview(null);
      clearSelectiveRestore();
      setStatus("Policy imported successfully.");
      await loadHistory();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Unexpected import error.");
      throw error;
    } finally {
      setLoading(false);
    }
  }

  function handleSelectRestoreVersion(entry: PolicyHistoryEntry) {
    if (!isOperator) {
      setStatus("Viewer role is read-only. Login as operator to preview a selective restore.");
      return;
    }

    if (restoreVersion === entry.version) {
      clearSelectiveRestore();
      return;
    }

    setRestoreVersion(entry.version);
    setRestorePreview(null);
    if (!policy || !entry.policy) {
      setRestoreSelectedLists([]);
      setRestoreStatus("Policy data is unavailable for this version, so selective restore cannot be previewed.");
      return;
    }

    setRestoreSelectedLists(changedSelectiveRestoreLists(policy, entry.policy));
    setRestoreStatus(null);
  }

  function toggleRestoreList(field: SelectiveRestoreListField) {
    if (!isOperator) {
      setStatus("Viewer role is read-only. Login as operator to preview a selective restore.");
      return;
    }
    setRestoreSelectedLists((current) =>
      current.includes(field)
        ? current.filter((item) => item !== field)
        : [...current, field],
    );
    setRestorePreview(null);
    setRestoreStatus(null);
  }

  function handlePreviewSelectiveRestore() {
    if (!isOperator) {
      setStatus("Viewer role is read-only. Login as operator to preview a selective restore.");
      return;
    }
    if (!policy) {
      setRestoreStatus("Policy is not loaded yet.");
      return;
    }
    if (restoreVersion === null) {
      setRestoreStatus("Select one historical version first.");
      return;
    }

    const target = history.find((entry) => entry.version === restoreVersion);
    if (!target?.policy) {
      setRestorePreview(null);
      setRestoreStatus("Policy data is unavailable for the selected version.");
      return;
    }

    const changedLists = changedSelectiveRestoreLists(policy, target.policy);
    const selectedLists = restoreSelectedLists.filter((field) => changedLists.includes(field));
    if (selectedLists.length === 0) {
      setRestorePreview(null);
      setRestoreStatus("Select at least one changed rule list to preview.");
      return;
    }

    const preview = previewSelectiveRestore({
      basePolicy: policy,
      baseVersion: version,
      historicalPolicy: target.policy,
      targetVersion: target.version,
      selectedLists,
    });
    setRestorePreview({ ...preview, draftKey: currentDraftKey });
    setRestoreStatus(
      preview.hasChanges
        ? `Preview for v${target.version}: ${preview.diff.summary.added} added, ${preview.diff.summary.removed} removed, ${preview.diff.summary.modified} modified rule change(s). Nothing was saved.`
        : `Preview for v${target.version}: the selected lists match the current policy. Nothing was saved.`,
    );
  }

  function handleApplySelectiveRestore() {
    if (!isOperator) {
      setStatus("Viewer role is read-only. Login as operator to restore policy lists.");
      return;
    }

    const preview = activeRestorePreview;
    if (!preview || !preview.hasChanges) {
      setRestoreStatus("Preview is missing or stale. Preview the selective restore again.");
      return;
    }

    if (writeDisabled || preview.draftKey !== currentDraftKey) {
      setRestorePreview(null);
      setRestoreStatus("The draft changed. Preview the selective restore again.");
      return;
    }
    for (const field of preview.selectedLists) {
      setListFieldValues(field, preview.draft[field]);
    }
    handleBulkRevert();
    setConflictRemoval(null);
    resetActivationGate();
    invalidateSimulation();
    setRestorePreview(null);
    setRestoreStatus(
      `Draft updated from v${preview.targetVersion}. Validate and save explicitly to apply it.`,
    );
    setStatus(
      `Selective restore draft loaded from v${preview.targetVersion}. Validate and save explicitly.`,
    );
  }

  function handleCancelSelectiveRestore() {
    clearSelectiveRestore();
    setRestoreStatus("Selective restore canceled. No changes were applied.");
  }

  useEffect(() => {
    let active = true;
    void fetch("/api/stellar/network-config", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("Network check failed");
        return (await response.json()) as { fingerprint?: string; valid?: boolean };
      })
      .then((current) => {
        if (active) setServerNetworkMatches(current.valid === true && current.fingerprint === networkFingerprint);
      })
      .catch(() => {
        if (active) setServerNetworkMatches(false);
      });
    return () => { active = false; };
  }, [networkFingerprint]);

  /** Reload any validated draft for this account and baseline revision, keeping stale revisions separate. */
  useEffect(() => {
    if (!accountKey || !baselinePolicy || baselineAccountKey !== accountKey || version === null) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clear recovery UI when no scoped baseline exists
      setDraftScanKey(null);
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clear recovery UI when no scoped baseline exists
      setDraftRecovery(null);
      return;
    }
    const result = collectPolicyDraftRecoveries(getPolicyDraftStorage(), {
      accountKey,
      currentVersion: version,
      baselinePolicy,
    });
    // eslint-disable-next-line react-hooks/set-state-in-effect -- storage availability is observed from sessionStorage
    setDraftStorageAvailable(result.storageAvailable);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- draft recovery is loaded for the loaded baseline revision
    setDraftRecovery(
      result.restorable || result.stale.length > 0
        ? { restorable: result.restorable, stale: result.stale }
        : null,
    );
    // eslint-disable-next-line react-hooks/set-state-in-effect -- guards draft writes until this scope is scanned
    setDraftScanKey(`${accountKey}:${version}`);
  }, [accountKey, baselineAccountKey, baselinePolicy, version]);

  /** Save the unsaved edit as a tab-local draft; storage failure never blocks editing. */
  useEffect(() => {
    if (!accountKey || !baselinePolicy || baselineAccountKey !== accountKey || version === null || !policy) return;
    if (draftScanKey !== `${accountKey}:${version}`) return;
    if (
      draftRecovery?.restorable &&
      draftRecovery.restorable.draft.accountKey === accountKey &&
      draftRecovery.restorable.draft.baselineVersion === version
    ) return;

    const draftPolicy: PolicyConfig = {
      ...policy,
      allowedDomains: textToList(allowedDomains),
      blockedDomains: textToList(blockedDomains),
      allowedTools: textToList(allowedTools),
      blockedTools: textToList(blockedTools),
    };
    const storage = getPolicyDraftStorage();
    if (!generatePolicyDiff(baselinePolicy, draftPolicy).hasChanges) {
      removePolicyDraft(storage, accountKey, version);
      return;
    }

    const saved = savePolicyDraft(storage, {
      schemaVersion: POLICY_DRAFT_SCHEMA_VERSION,
      accountKey,
      baselineVersion: version,
      policy: draftPolicy,
      savedAt: new Date().toISOString(),
    });
    if (!saved) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- show that recovery is unavailable without disabling edits
      setDraftStorageAvailable(false);
    }
  }, [
    accountKey,
    baselineAccountKey,
    baselinePolicy,
    version,
    draftScanKey,
    policy,
    allowedDomains,
    blockedDomains,
    allowedTools,
    blockedTools,
    draftRecovery,
  ]);

  /** Sign-out clears every tab-local draft for this browser tab. */
  useEffect(() => {
    if (authenticated === false && !sessionLoading) {
      clearAllPolicyDrafts(getPolicyDraftStorage());
      // eslint-disable-next-line react-hooks/set-state-in-effect -- sign-out clears recovery UI
      setDraftRecovery(null);
    }
  }, [authenticated, sessionLoading]);

  function restoreDraft(recovery: PolicyDraftRecovery) {
    // Never restore a draft from another account, another baseline, or a stale revision.
    if (
      !accountKey ||
      baselineAccountKey !== accountKey ||
      recovery.draft.accountKey !== accountKey ||
      recovery.draft.baselineVersion !== version ||
      recovery.stale
    ) {
      return;
    }

    const restored = recovery.draft.policy;
    setPolicy(restored);
    setAllowedDomains(listToText(restored.allowedDomains));
    setBlockedDomains(listToText(restored.blockedDomains));
    setAllowedTools(listToText(restored.allowedTools));
    setBlockedTools(listToText(restored.blockedTools));
    setConflict(null);
    // Allow/block diagnostics (#137) are derived from these list fields on render,
    // so they recompute for the restored draft; drop any old undo snapshot.
    setConflictRemoval(null);
    setValidationGate(INITIAL_POLICY_VALIDATION_GATE);
    invalidateSimulation();
    setDraftRecovery((prev) => (prev ? { restorable: null, stale: prev.stale } : null));
    setStatus("Recovered unsaved policy draft.");
  }

  function discardDraft(record: PolicyDraftRecord) {
    if (accountKey) {
      removePolicyDraft(getPolicyDraftStorage(), accountKey, record.baselineVersion);
    }
    setDraftRecovery((prev) => {
      if (!prev) return prev;
      const restorable =
        prev.restorable?.draft.baselineVersion === record.baselineVersion ? null : prev.restorable;
      const stale = prev.stale.filter(
        (item) => item.draft.baselineVersion !== record.baselineVersion,
      );
      return restorable || stale.length > 0 ? { restorable, stale } : null;
    });
    setStatus(`Discarded unsaved draft from v${record.baselineVersion}.`);
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- initial data fetch on mount
    void loadPolicy();
    void loadHistory();
  }, [loadPolicy, loadHistory]);

  // Read-only projection of the saved versions, keyed by rule kind and value.
  // Building it from the loaded history never changes the draft.
  const ruleHistory = buildRuleHistoryProjection(history);
  const ruleMatches = searchRuleTraces(ruleHistory, ruleQuery).slice(0, 20);
  const restoreTargetEntry =
    restoreVersion !== null
      ? history.find((entry) => entry.version === restoreVersion)
      : undefined;
  const restoreChangedLists =
    policy && restoreTargetEntry?.policy
      ? changedSelectiveRestoreLists(policy, restoreTargetEntry.policy)
      : [];

  return (
    <div className="space-y-6">
      {networkMismatch || sensitivePayload ? (
        <Alert className="border-red-500/40 bg-red-500/10" role="alert">
          <AlertTitle>Saving disabled</AlertTitle>
          <AlertDescription>
            {networkMismatch
              ? "The displayed network differs from the server configuration."
              : "The policy contains a sensitive field."}
          </AlertDescription>
        </Alert>
      ) : null}
      {!sessionLoading && !isOperator ? (
        <Alert className="border-amber-500/40 bg-amber-500/10">
          <AlertTitle>Viewer mode</AlertTitle>
          <AlertDescription>Policy editing is disabled. Only operator role can update policy.</AlertDescription>
        </Alert>
      ) : null}

      <section id={policySectionId("limits")} data-section="limits" aria-label="Caps and thresholds">
        <Card>
          <CardHeader>
            <div className="flex items-start justify-between gap-2">
              <div>
                <CardTitle>Policy Engine Rules</CardTitle>
                <CardDescription>Edit active deterministic controls used by the decision engine.</CardDescription>
              </div>
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={isSectionOpen("limits")}
                aria-controls={policySectionId("limits")}
                onClick={() => toggleSection("limits")}
              >
                {isSectionOpen("limits") ? "Hide section" : "Show section"}
              </Button>
            </div>
          </CardHeader>
          <CardContent className="grid gap-3 md:grid-cols-2 xl:grid-cols-4" hidden={!isSectionOpen("limits")}>
            <div className="rounded-xl bg-[hsl(var(--muted)/0.35)] p-3">
              <p className="text-sm text-[hsl(var(--muted-foreground))]">Current version</p>
              <p className="text-lg font-semibold">{version ?? "-"}</p>
            </div>
            <div className="rounded-xl bg-[hsl(var(--muted)/0.35)] p-3">
              <label className="text-sm text-[hsl(var(--muted-foreground))]" htmlFor={policyFieldControlId("perTxCapXLM")}>Per-transaction cap</label>
              <Input
                id={policyFieldControlId("perTxCapXLM")}
                data-testid="per-tx-cap-input"
                type="number"
                value={policy?.perTxCapXLM ?? 0}
                disabled={writeDisabled}
                onChange={(event) => {
                  invalidateSimulation();
                  setPolicy((prev) => (prev ? { ...prev, perTxCapXLM: Number(event.target.value) || 0 } : prev));
                }}
              />
            </div>
            <div className="rounded-xl bg-[hsl(var(--muted)/0.35)] p-3">
              <label className="text-sm text-[hsl(var(--muted-foreground))]" htmlFor={policyFieldControlId("dailyCapXLM")}>Daily spending cap</label>
              <Input
                id={policyFieldControlId("dailyCapXLM")}
                data-testid="daily-cap-input"
                type="number"
                value={policy?.dailyCapXLM ?? 0}
                disabled={writeDisabled}
                onChange={(event) => {
                  invalidateSimulation();
                  setPolicy((prev) => (prev ? { ...prev, dailyCapXLM: Number(event.target.value) || 0 } : prev));
                }}
              />
            </div>
            <div className="rounded-xl bg-[hsl(var(--muted)/0.35)] p-3">
              <label className="text-sm text-[hsl(var(--muted-foreground))]" htmlFor={policyFieldControlId("maxToolCallsPerDay")}>Max tool calls/day</label>
              <Input
                id={policyFieldControlId("maxToolCallsPerDay")}
                type="number"
                value={policy?.maxToolCallsPerDay ?? 0}
                disabled={writeDisabled}
                onChange={(event) => {
                  invalidateSimulation();
                  setPolicy((prev) => (prev ? { ...prev, maxToolCallsPerDay: Number(event.target.value) || 0 } : prev));
                }}
              />
            </div>
            <div className="rounded-xl bg-[hsl(var(--muted)/0.35)] p-3">
              <label className="text-sm text-[hsl(var(--muted-foreground))]" htmlFor={policyFieldControlId("riskThreshold")}>Risk score threshold</label>
              <Input
                id={policyFieldControlId("riskThreshold")}
                type="number"
                value={policy?.riskThreshold ?? 0}
                disabled={writeDisabled}
                onChange={(event) => {
                  invalidateSimulation();
                  setPolicy((prev) => (prev ? { ...prev, riskThreshold: Number(event.target.value) || 0 } : prev));
                }}
              />
            </div>
          </CardContent>
        </Card>
      </section>

      {restorableDraft ? (
        <Alert
          className="border-sky-500/40 bg-sky-500/10"
          data-testid="policy-draft-recovery"
        >
          <AlertTitle>Recover unsaved draft</AlertTitle>
          <AlertDescription>
            <p>
              An unsaved draft based on policy version {restorableDraft.draft.baselineVersion} was
              found in this tab.
            </p>
            {restorableDraft.diff && restorableDraft.diff.hasChanges ? (
              <div className="mt-2 space-y-1" data-testid="policy-draft-diff">
                <p>
                  Validated diff: {restorableDraft.diff.summary.added} added,{" "}
                  {restorableDraft.diff.summary.removed} removed,{" "}
                  {restorableDraft.diff.summary.modified} modified.
                </p>
                <ul className="list-disc space-y-1 pl-4 text-xs">
                  {restorableDraft.diff.changes.map((change) => (
                    <li key={`${change.type}:${change.path}`} className="break-words font-mono">
                      {formatDiffChange(change)}
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <p className="mt-2 text-sm">The stored draft matches the current policy.</p>
            )}
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                size="sm"
                data-testid="restore-policy-draft-button"
                onClick={() => restoreDraft(restorableDraft)}
                disabled={loading}
              >
                Restore draft
              </Button>
              <Button
                size="sm"
                variant="outline"
                data-testid="discard-policy-draft-button"
                onClick={() => discardDraft(restorableDraft.draft)}
                disabled={loading}
              >
                Discard draft
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : null}

      {staleDrafts.length > 0 ? (
        <Alert
          className="border-amber-500/40 bg-amber-500/10"
          data-testid="policy-stale-drafts"
        >
          <AlertTitle>Stale drafts from earlier revisions</AlertTitle>
          <AlertDescription>
            <p className="mb-2">
              These drafts were saved against an older policy revision. They stay separate and cannot
              be restored on the current revision.
            </p>
            <div className="space-y-2">
              {staleDrafts.map((item) => (
                <div
                  key={item.draft.baselineVersion}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[hsl(var(--border))] px-3 py-2 text-sm"
                  data-testid={`policy-stale-draft-${item.draft.baselineVersion}`}
                >
                  <span>
                    Draft based on v{item.draft.baselineVersion} (current v{item.currentVersion})
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid={`discard-stale-draft-${item.draft.baselineVersion}`}
                    onClick={() => discardDraft(item.draft)}
                    disabled={loading}
                  >
                    Discard stale draft
                  </Button>
                </div>
              ))}
            </div>
          </AlertDescription>
        </Alert>
      ) : null}

      {!draftStorageAvailable ? (
        <Alert className="border-amber-500/40 bg-amber-500/10" data-testid="draft-storage-unavailable">
          <AlertTitle>Draft recovery unavailable</AlertTitle>
          <AlertDescription>
            This browser blocked tab-local storage. You can still edit and save the policy.
          </AlertDescription>
        </Alert>
      ) : null}


      <section className="grid gap-4 lg:grid-cols-2">
        {(
          [
            { key: "allowedDomains", title: "Allowed domains", value: allowedDomains, setValue: setAllowedDomains },
            { key: "blockedDomains", title: "Blocked domains", value: blockedDomains, setValue: setBlockedDomains },
            { key: "allowedTools", title: "Allowed tools", value: allowedTools, setValue: setAllowedTools },
            { key: "blockedTools", title: "Blocked tools", value: blockedTools, setValue: setBlockedTools },
          ] as const
        ).map((field) => (
          <section
            key={field.key}
            id={policySectionId(field.key)}
            data-section={field.key}
          >
            <Card>
              <CardHeader>
                <div className="flex items-start justify-between gap-2">
                  <CardTitle>{field.title}</CardTitle>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-expanded={isSectionOpen(field.key)}
                    aria-controls={policySectionId(field.key)}
                    onClick={() => toggleSection(field.key)}
                  >
                    {isSectionOpen(field.key) ? "Hide section" : "Show section"}
                  </Button>
                </div>
              </CardHeader>
              <CardContent
                hidden={!isSectionOpen(field.key)}
                tabIndex={-1}
                className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--ring)/0.4)]"
              >
                <textarea
                  id={policyListInputId(field.key)}
                  aria-label={POLICY_LIST_LABELS[field.key]}
                  className="min-h-32 w-full rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.4)] px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--ring)/0.4)]"
                  value={field.value}
                  disabled={writeDisabled}
                  onChange={(event) => {
                    invalidateSimulation();
                    field.setValue(event.target.value);
                  }}
                />
              </CardContent>
            </Card>
          </section>
        ))}
      </section>

      <section
        id={policySectionId("hours")}
        data-section="hours"
        aria-label="Allowed hours"
      >
        <Card>
          <CardHeader>
            <div className="flex items-start justify-between gap-2">
              <div>
                <CardTitle>Allowed hours</CardTitle>
                <CardDescription>Operation window used by the policy engine (UTC hours, 0-23).</CardDescription>
              </div>
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={isSectionOpen("hours")}
                aria-controls={policySectionId("hours")}
                onClick={() => toggleSection("hours")}
              >
                {isSectionOpen("hours") ? "Hide section" : "Show section"}
              </Button>
            </div>
          </CardHeader>
          <CardContent className="grid gap-3 md:grid-cols-2" hidden={!isSectionOpen("hours")}>
            <div className="rounded-xl bg-[hsl(var(--muted)/0.35)] p-3">
              <label className="text-sm text-[hsl(var(--muted-foreground))]" htmlFor={policyFieldControlId("allowedHours.start")}>Start hour</label>
              <Input
                id={policyFieldControlId("allowedHours.start")}
                type="number"
                min={0}
                max={23}
                value={policy?.allowedHours?.start ?? 0}
                disabled={writeDisabled}
                onChange={(event) => {
                  invalidateSimulation();
                  setPolicy((prev) =>
                    prev
                      ? {
                          ...prev,
                          allowedHours: {
                            start: Number(event.target.value) || 0,
                            end: prev.allowedHours?.end ?? 0,
                          },
                        }
                      : prev,
                  );
                }}
              />
            </div>
            <div className="rounded-xl bg-[hsl(var(--muted)/0.35)] p-3">
              <label className="text-sm text-[hsl(var(--muted-foreground))]" htmlFor={policyFieldControlId("allowedHours.end")}>End hour</label>
              <Input
                id={policyFieldControlId("allowedHours.end")}
                type="number"
                min={0}
                max={23}
                value={policy?.allowedHours?.end ?? 0}
                disabled={writeDisabled}
                onChange={(event) => {
                  invalidateSimulation();
                  setPolicy((prev) =>
                    prev
                      ? {
                          ...prev,
                          allowedHours: {
                            start: prev.allowedHours?.start ?? 0,
                            end: Number(event.target.value) || 0,
                          },
                        }
                      : prev,
                  );
                }}
              />
            </div>
          </CardContent>
        </Card>
      </section>

      <section
        id={policySectionId("memoDestinations")}
        data-section="memoDestinations"
        aria-label="Memo-required destinations"
      >
        <Card>
          <CardHeader>
            <div className="flex items-start justify-between gap-2">
              <div>
                <CardTitle>Memo-required destinations</CardTitle>
                <CardDescription>Stellar destinations that block payments without a memo.</CardDescription>
              </div>
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={isSectionOpen("memoDestinations")}
                aria-controls={policySectionId("memoDestinations")}
                onClick={() => toggleSection("memoDestinations")}
              >
                {isSectionOpen("memoDestinations") ? "Hide section" : "Show section"}
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-2" hidden={!isSectionOpen("memoDestinations")}>
            {(policy?.memoRequiredDestinations ?? []).map((destination, index) => (
              <div key={index} className="flex items-center gap-2">
                <Input
                  id={policyFieldControlId(`memoRequiredDestinations.${index}`)}
                  aria-label={`Memo-required destination ${index + 1}`}
                  value={destination}
                  disabled={writeDisabled}
                  onChange={(event) => updateMemoDestination(index, event.target.value)}
                />
                <Button
                  variant="outline"
                  size="sm"
                  disabled={writeDisabled}
                  aria-label={`Remove memo-required destination ${index + 1}`}
                  onClick={() => removeMemoDestination(index)}
                >
                  Remove
                </Button>
              </div>
            ))}
            <Button variant="outline" size="sm" disabled={writeDisabled} onClick={addMemoDestination}>
              Add destination
            </Button>
          </CardContent>
        </Card>
      </section>

      <details>
        <summary className="cursor-pointer">Bulk actions</summary>
        <section className="grid gap-4 lg:grid-cols-2">
          <DestinationListEditor
            field="allowedDomains"
            label="Allowed domains"
            values={textToList(allowedDomains)}
            selected={bulkSelections.allowedDomains}
            onSelectionChange={(next) => {
              handleBulkRevert();
              setBulkSelections((prev) => ({ ...prev, allowedDomains: next }));
            }}
            disabled={writeDisabled}
            pendingEdit={pendingEdit?.field === "allowedDomains" ? pendingEdit : null}
            preview={
              bulkPreview && pendingEdit?.field === "allowedDomains" ? bulkPreview : null
            }
            onPreviewEdit={handleBulkPreview}
            onApplyEdit={handleBulkApply}
            onRevertEdit={handleBulkRevert}
            moveTargets={[
              { field: "blockedDomains", label: "Blocked domains" },
            ]}
          />
          <DestinationListEditor
            field="blockedDomains"
            label="Blocked domains"
            values={textToList(blockedDomains)}
            selected={bulkSelections.blockedDomains}
            onSelectionChange={(next) => {
              handleBulkRevert();
              setBulkSelections((prev) => ({ ...prev, blockedDomains: next }));
            }}
            disabled={writeDisabled}
            pendingEdit={pendingEdit?.field === "blockedDomains" ? pendingEdit : null}
            preview={
              bulkPreview && pendingEdit?.field === "blockedDomains" ? bulkPreview : null
            }
            onPreviewEdit={handleBulkPreview}
            onApplyEdit={handleBulkApply}
            onRevertEdit={handleBulkRevert}
            moveTargets={[
              { field: "allowedDomains", label: "Allowed domains" },
            ]}
          />
          <DestinationListEditor
            field="allowedTools"
            label="Allowed tools"
            values={textToList(allowedTools)}
            selected={bulkSelections.allowedTools}
            onSelectionChange={(next) => {
              handleBulkRevert();
              setBulkSelections((prev) => ({ ...prev, allowedTools: next }));
            }}
            disabled={writeDisabled}
            pendingEdit={pendingEdit?.field === "allowedTools" ? pendingEdit : null}
            preview={
              bulkPreview && pendingEdit?.field === "allowedTools" ? bulkPreview : null
            }
            onPreviewEdit={handleBulkPreview}
            onApplyEdit={handleBulkApply}
            onRevertEdit={handleBulkRevert}
            moveTargets={[
              { field: "blockedTools", label: "Blocked tools" },
            ]}
          />
          <DestinationListEditor
            field="blockedTools"
            label="Blocked tools"
            values={textToList(blockedTools)}
            selected={bulkSelections.blockedTools}
            onSelectionChange={(next) => {
              handleBulkRevert();
              setBulkSelections((prev) => ({ ...prev, blockedTools: next }));
            }}
            disabled={writeDisabled}
            pendingEdit={pendingEdit?.field === "blockedTools" ? pendingEdit : null}
            preview={
              bulkPreview && pendingEdit?.field === "blockedTools" ? bulkPreview : null
            }
            onPreviewEdit={handleBulkPreview}
            onApplyEdit={handleBulkApply}
            onRevertEdit={handleBulkRevert}
            moveTargets={[
              { field: "allowedTools", label: "Allowed tools" },
            ]}
          />

        </section>
      </details>

      <PolicyConflicts
        conflicts={listConflicts}
        canEdit={!writeDisabled}
        removed={undoableRemoval?.occurrence ?? null}
        onJump={jumpToOccurrence}
        onRemove={removeOccurrence}
        onUndo={undoRemoval}
      />

        <PolicyImportExport
          currentPolicy={policy}
          currentVersion={version}
          onImportApproved={handleImportPolicy}
          isOperator={isOperator}
          isLoading={saveDisabled}
        />

      <Card>
        <CardHeader>
          <CardTitle>Policy Version History</CardTitle>
          <CardDescription>
            Preview rollback impact before restoring a prior version. Confirmation is required before applying.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {history.length === 0 ? (
            <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.15)] px-6 py-10 text-center">
              <div className="flex h-11 w-11 items-center justify-center rounded-full bg-[hsl(var(--muted)/0.4)]">
                <History className="h-5 w-5 text-[hsl(var(--muted-foreground))]" />
              </div>
              <div className="space-y-1">
                <p className="text-sm font-medium text-[hsl(var(--foreground))]">No version history yet</p>
                <p className="text-sm text-[hsl(var(--muted-foreground))]">
                  Saved policy changes will appear here. After your first policy update, each version will be listed for comparison and rollback.
                </p>
              </div>
            </div>
          ) : null}
          {history.map((entry) => {
            const isA = diffA === entry.version;
            const isB = diffB === entry.version;
            return (
              <div key={entry.version} className="flex items-center justify-between rounded-lg border border-[hsl(var(--border))] p-2 text-sm">
                <div>
                  <p className="font-medium flex items-center gap-2">
                    <span>v{entry.version}</span>
                    {version === entry.version && (
                      <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-xs font-semibold text-emerald-400">
                        Active
                      </span>
                    )}
                  </p>
                  <p className="text-[hsl(var(--muted-foreground))]">
                    {entry.updatedAt}
                    {entry.updatedBy ? ` • ${entry.updatedBy}` : ""}
                  </p>
                </div>
                <div className="flex gap-2">
                  <Button
                    variant={isA ? "default" : "outline"}
                    size="sm"
                    onClick={() => setDiffA(isA ? null : entry.version)}
                    aria-label={isA ? `Deselect version ${entry.version} as diff baseline (A)` : `Select version ${entry.version} as diff baseline (A)`}
                    aria-pressed={isA}
                  >
                    A
                  </Button>
                  <Button
                    variant={isB ? "default" : "outline"}
                    size="sm"
                    onClick={() => setDiffB(isB ? null : entry.version)}
                    aria-label={isB ? `Deselect version ${entry.version} as diff comparison (B)` : `Select version ${entry.version} as diff comparison (B)`}
                    aria-pressed={isB}
                  >
                    B
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => previewRollback(entry.version)}
                  >
                    Preview
                  </Button>
                  <Button
                    variant={restoreVersion === entry.version ? "default" : "outline"}
                    size="sm"
                    disabled={writeDisabled || !entry.policy}
                    aria-pressed={restoreVersion === entry.version}
                    aria-label={restoreVersion === entry.version ? `Close selective restore for version ${entry.version}` : `Select version ${entry.version} for selective restore`}
                    data-testid={`selective-restore-version-${entry.version}`}
                    onClick={() => handleSelectRestoreVersion(entry)}
                  >
                    Selective
                  </Button>
                </div>
              </div>
            );
          })}

          {history.length > 0 && !history.some((entry) => entry.version !== version) ? (
            <p className="text-xs text-[hsl(var(--muted-foreground))] mt-2">
              Rollback is unavailable because no prior policy versions exist.
            </p>
          ) : null}

          {restoreVersion !== null ? (
            <div
              className="mt-3 space-y-3 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.2)] p-4"
              data-testid="selective-restore-panel"
            >
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-semibold">Selective restore from v{restoreVersion}</p>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={handleCancelSelectiveRestore}
                  data-testid="cancel-selective-restore"
                >
                  Cancel
                </Button>
              </div>

              {!restoreTargetEntry?.policy ? (
                <Alert className="border-amber-500/40 bg-amber-500/10">
                  <AlertTitle>Selective restore unavailable</AlertTitle>
                  <AlertDescription>
                    Policy data is not available for this historical version.
                  </AlertDescription>
                </Alert>
              ) : (
                <>
                  <p className="text-xs text-[hsl(var(--muted-foreground))]">
                    Choose the changed domain or tool lists to restore from v{restoreVersion}. The draft is built
                    from the current baseline, v{version ?? "?"}.
                  </p>
                  <div className="space-y-2">
                    {SELECTIVE_RESTORE_LIST_FIELDS.map((field) => {
                      const changed = restoreChangedLists.includes(field);
                      return (
                        <label
                          key={field}
                          className={`flex items-center gap-2 text-sm ${changed ? "" : "text-[hsl(var(--muted-foreground))]"}`}
                        >
                          <input
                            type="checkbox"
                            checked={restoreSelectedLists.includes(field)}
                            disabled={writeDisabled || !changed}
                            data-testid={`selective-restore-list-${field}`}
                            onChange={() => toggleRestoreList(field)}
                          />
                          <span>{SELECTIVE_RESTORE_LIST_LABELS[field]}</span>
                          <span className="text-xs text-[hsl(var(--muted-foreground))]">
                            {changed ? "changed" : "unchanged"}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                  <div>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={handlePreviewSelectiveRestore}
                      disabled={writeDisabled || restoreSelectedLists.length === 0}
                      data-testid="preview-selective-restore"
                    >
                      Preview selective restore
                    </Button>
                  </div>
                </>
              )}

              {restorePreview && !activeRestorePreview ? (
                <Alert
                  className="border-amber-500/40 bg-amber-500/10"
                  data-testid="selective-restore-stale"
                >
                  <AlertTitle>Preview invalidated</AlertTitle>
                  <AlertDescription>
                    The policy baseline changed. Preview the selective restore again before applying it.
                  </AlertDescription>
                </Alert>
              ) : null}

              {activeRestorePreview ? (
                <div className="space-y-2" data-testid="selective-restore-diff">
                  <p className="text-sm font-semibold">Exact rule changes</p>
                  {activeRestorePreview.diff.changes.length === 0 ? (
                    <p className="text-xs text-[hsl(var(--muted-foreground))]">
                      No rule changes for the selected lists.
                    </p>
                  ) : (
                    <ul className="space-y-0.5">
                      {activeRestorePreview.diff.changes.map((change) => (
                        <li
                          key={`${change.type}:${change.path}`}
                          className="rounded bg-[hsl(var(--muted)/0.35)] px-2 py-1 font-mono text-xs"
                        >
                          {change.type} {change.path}
                          {change.oldValue !== undefined
                            ? ` (was ${formatRuleValue(change.oldValue)})`
                            : ""}
                          {change.newValue !== undefined
                            ? ` (next ${formatRuleValue(change.newValue)})`
                            : ""}
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      onClick={handleApplySelectiveRestore}
                      disabled={writeDisabled || !activeRestorePreview.hasChanges}
                      data-testid="apply-selective-restore"
                    >
                      Apply to draft
                    </Button>
                    <span className="text-xs text-[hsl(var(--muted-foreground))]">
                      This only updates the draft. Validation and an explicit save are still required.
                    </span>
                  </div>
                </div>
              ) : null}

              {restoreStatus ? (
                <p
                  className="text-xs text-[hsl(var(--muted-foreground))]"
                  data-testid="selective-restore-status"
                >
                  {restoreStatus}
                </p>
              ) : null}
            </div>
          ) : null}


          {diffA !== null && diffB !== null && diffA !== diffB ? (
            <PolicyDiff
              entryA={history.find((e) => e.version === diffA)!}
              entryB={history.find((e) => e.version === diffB)!}
            />
          ) : diffA !== null && diffB !== null && diffA === diffB ? (
            <p className="text-sm text-[hsl(var(--muted-foreground))] pt-2">Select two different versions to compare.</p>
          ) : diffA !== null || diffB !== null ? (
            <p className="text-sm text-[hsl(var(--muted-foreground))] pt-2">
              Select one more version ({diffA !== null ? "B" : "A"}) to compare.
            </p>
          ) : null}

          {diffA !== null && diffB !== null && diffA !== diffB ? (
            <div className="pt-2">
              <Button
                data-testid="compare-conflicts-button"
                variant="outline"
                size="sm"
                disabled={comparingConflicts}
                onClick={() => void compareRollbackConflicts()}
              >
                {comparingConflicts
                  ? "Comparing rollback conflicts..."
                  : `Compare rollback conflicts (v${diffA} vs v${diffB})`}
              </Button>
            </div>
          ) : null}

          {compareStatus ? (
            <Alert className="border-[hsl(var(--accent)/0.2)] bg-[hsl(var(--accent)/0.05)]">
              <AlertTitle>Rollback conflict comparison</AlertTitle>
              <AlertDescription>{compareStatus}</AlertDescription>
            </Alert>
          ) : null}

          {conflictComparison ? (
            <RollbackConflictComparisonView result={conflictComparison} />
          ) : null}

          {rollbackPreviewStatus ? (
            <Alert className="border-[hsl(var(--accent)/0.2)] bg-[hsl(var(--accent)/0.05)]">
              <AlertTitle>Rollback preview</AlertTitle>
              <AlertDescription>{rollbackPreviewStatus}</AlertDescription>
            </Alert>
          ) : null}

          {previewingRollback ? (
            <p className="text-sm text-[hsl(var(--muted-foreground))]">Evaluating rollback impact...</p>
          ) : rollbackPreview && rollbackPreviewVersion !== null ? (
            <div className="space-y-3">
              <SimulationPanel
                report={rollbackPreview}
                labels={{ from: "Current", to: `Rollback v${rollbackPreviewVersion}` }}
              />
              <Button
                variant="danger"
                size="sm"
                disabled={saveDisabled}
                onClick={() => confirmRollback(rollbackPreviewVersion)}
              >
                Confirm rollback to v{rollbackPreviewVersion}
              </Button>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Trace a rule through saved versions</CardTitle>
          <CardDescription>
            Read-only. Search a domain or tool to see when it entered, left, or moved between the allowed and blocked
            lists. Inspecting a result never changes your unsaved edits.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              type="search"
              value={ruleQuery}
              onChange={(event) => setRuleQuery(event.target.value)}
              placeholder="Search a domain or tool, e.g. api.safe-research.ai or domain:research-pro"
              aria-label="Search saved rule history"
              data-testid="rule-history-search"
            />
            <span
              className="text-xs text-[hsl(var(--muted-foreground))]"
              data-testid="rule-history-count"
            >
              {ruleMatches.length} of {ruleHistory.traces.length} rule(s) from {ruleHistory.versions.length} saved
              version(s)
            </span>
          </div>

          {ruleHistory.gaps.length > 0 ? (
            <Alert className="border-amber-500/40 bg-amber-500/10" data-testid="rule-history-gaps">
              <AlertTitle>Gaps in the available history</AlertTitle>
              <AlertDescription>
                <ul className="list-disc space-y-1 pl-4">
                  {ruleHistory.gaps.map((gap) => (
                    <li key={`${gap.reason}-${gap.newerVersion}-${gap.missingVersions.join(",")}`}>
                      {describeHistoryGap(gap)}
                    </li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          ) : null}

          {ruleHistory.traces.length === 0 ? (
            <p className="text-sm text-[hsl(var(--muted-foreground))]">
              No saved rule history yet. Saved versions will appear here.
            </p>
          ) : ruleMatches.length === 0 ? (
            <p className="text-sm text-[hsl(var(--muted-foreground))]" data-testid="rule-history-empty">
              No saved rule matches “{ruleQuery}”. Try a shorter value or use a domain:/tool: prefix.
            </p>
          ) : (
            <ul className="space-y-2">
              {ruleMatches.map((trace) => {
                const selected = trace.key === inspectedRuleKey;
                return (
                  <li
                    key={trace.key}
                    className={`rounded-lg border p-3 text-sm ${
                      selected ? "border-[hsl(var(--accent)/0.6)] bg-[hsl(var(--accent)/0.05)]" : "border-[hsl(var(--border))]"
                    }`}
                    data-testid="rule-history-result"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <button
                        type="button"
                        className="flex flex-wrap items-center gap-2 text-left"
                        aria-expanded={selected}
                        data-testid="rule-history-result-toggle"
                        onClick={() => {
                          if (selected) {
                            setInspectedRuleKey(null);
                            setInspectedVersion(null);
                            return;
                          }
                          setInspectedRuleKey(trace.key);
                          setInspectedVersion(ruleHistory.newestVersion);
                        }}
                      >
                        <span className="rounded bg-[hsl(var(--muted)/0.5)] px-1.5 py-0.5 text-xs font-semibold uppercase">
                          {trace.kind}
                        </span>
                        <span className="font-mono">{trace.value}</span>
                      </button>
                      <span className="text-xs text-[hsl(var(--muted-foreground))]">
                        now: {describeRulePlacement(trace.currentPlacement)}
                        {trace.hasGap ? " • gap in history" : ""}
                      </span>
                    </div>

                    {selected ? (
                      <div className="mt-3 space-y-2">
                        <div className="flex flex-wrap items-center gap-1">
                          {trace.initialVersion !== null ? (
                            <Button
                              size="sm"
                              variant={inspectedVersion === trace.initialVersion ? "default" : "outline"}
                              aria-pressed={inspectedVersion === trace.initialVersion}
                              aria-label={`Inspect version ${trace.initialVersion}`}
                              data-testid="rule-history-version-link"
                              onClick={() => setInspectedVersion(trace.initialVersion)}
                            >
                              v{trace.initialVersion}
                            </Button>
                          ) : null}
                          {trace.events.map((event) => (
                            <Button
                              key={`${event.version}-${event.change}`}
                              size="sm"
                              variant={inspectedVersion === event.version ? "default" : "outline"}
                              aria-pressed={inspectedVersion === event.version}
                              aria-label={`Inspect version ${event.version}`}
                              data-testid="rule-history-version-link"
                              onClick={() => setInspectedVersion(event.version)}
                            >
                              v{event.version}
                            </Button>
                          ))}
                        </div>

                        {inspectedVersion !== null ? (
                          <p className="text-sm" data-testid="rule-history-version-state">
                            v{inspectedVersion}: {describeRulePlacement(rulePlacementAtVersion(trace, inspectedVersion))}
                          </p>
                        ) : null}

                        {trace.events.length === 0 ? (
                          <p className="text-xs text-[hsl(var(--muted-foreground))]">
                            No changes to this rule in the loaded history.
                          </p>
                        ) : (
                          <ul className="space-y-1 text-xs">
                            {trace.events.map((event) => (
                              <li key={`${event.version}-${event.change}`} className="flex flex-wrap items-center gap-2">
                                <span className="font-mono font-semibold">v{event.version}</span>
                                <span
                                  className={
                                    event.change === "added"
                                      ? "text-emerald-400"
                                      : event.change === "removed"
                                        ? "text-red-400"
                                        : "text-amber-400"
                                  }
                                >
                                  {describeRuleEvent(event)}
                                </span>
                                {event.exact ? null : (
                                  <span className="text-[hsl(var(--muted-foreground))]">
                                    (at or before v{event.version}; history gap)
                                  </span>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}

          {searchRuleTraces(ruleHistory, ruleQuery).length > ruleMatches.length ? (
            <p className="text-xs text-[hsl(var(--muted-foreground))]">
              Showing the first {ruleMatches.length} matches. Narrow the search to see the rest.
            </p>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Simulate before saving</CardTitle>
          <CardDescription>
            Dry-run the unsaved draft against demo scenarios (and optionally your recent audit actions) to compare
            current vs proposed decisions. This is a pre-save safety check — it never saves the policy or consumes usage.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <Button
              onClick={runSimulation}
              disabled={
                writeDisabled ||
                simulating ||
                simulationLifecycle.status === "pending"
              }
            >
              {simulating ? "Simulating..." : "Run simulation"}
            </Button>
            <label className="flex items-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
              <input
                type="checkbox"
                checked={includeAudit}
                disabled={writeDisabled || simulating}
                onChange={(event) => {
                  invalidateSimulation();
                  setIncludeAudit(event.target.checked);
                }}
              />
              Include recent audit sample
            </label>
          </div>

          {simStatus ? (
            <Alert className="border-[hsl(var(--accent)/0.2)] bg-[hsl(var(--accent)/0.05)]">
              <AlertTitle>Simulation status</AlertTitle>
              <AlertDescription>{simStatus}</AlertDescription>
            </Alert>
          ) : null}

          {simulating ? (
            <p className="text-sm text-[hsl(var(--muted-foreground))]">Evaluating draft policy...</p>
          ) : simulation ? (
            <SimulationPanel report={simulation} />
          ) : null}
        </CardContent>
      </Card>

      <div className="flex gap-2">
        <Button data-testid="save-policy-button" onClick={savePolicy} disabled={saveDisabled}>Save Policy</Button>
        <Button
          data-testid="validate-draft-button"
          variant="outline"
          onClick={() => void validateDraft()}
          disabled={loading || !policy}
        >
          Validate draft
        </Button>
        <Button
          data-testid="activate-policy-button"
          onClick={() => void handleActivate()}
          disabled={!activateUnlocked}
        >
          Activate policy
        </Button>
        <Button variant="outline" onClick={loadPolicy} disabled={loading} data-testid="reload-policy-button">Reload</Button>
        <Button variant="outline" onClick={loadHistory} disabled={loading}>Reload History</Button>
      </div>

      {visibleValidationGate.status === "valid" ? (
        <Alert className="border-emerald-500/40 bg-emerald-500/10" data-testid="policy-validation-status">
          <AlertTitle>Draft validated</AlertTitle>
          <AlertDescription>
            The validate route accepted this exact document. Activation is unlocked until you edit the draft.
          </AlertDescription>
        </Alert>
      ) : visibleValidationGate.status === "invalid" ? (
        <Alert className="border-red-500/40 bg-red-500/10" data-testid="policy-validation-status">
          <AlertTitle>Validation failed — activation is disabled</AlertTitle>
          <AlertDescription>
            <p>
              The validate route rejected this draft. Select an error below to open its section and focus
              the affected control. Server messages are shown unmodified.
            </p>
            <ul className="mt-2 space-y-1" data-testid="policy-validation-summary">
              {validationSummary.map((entry, index) => (
                <li key={`${entry.path ?? "error"}-${index}`}>
                  <button
                    type="button"
                    data-testid={`validation-error-${index}`}
                    data-validation-error-index={index}
                    data-error-path={entry.path ?? ""}
                    className="w-full rounded px-2 py-1 text-left font-mono text-xs break-words hover:bg-red-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--ring))]"
                    onClick={() => navigateToValidationError(entry)}
                    onKeyDown={(event) => handleSummaryKeyDown(event, index)}
                  >
                    {entry.display}
                    <span className="ml-2 font-sans text-[10px] uppercase tracking-wide text-red-300/80">
                      {entry.target.kind === "unknown"
                        ? "Unmapped field"
                        : `Go to ${entry.target.sectionId}`}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}

      {conflict ? (
        <Alert className="border-red-500/40 bg-red-500/10">
          <AlertTitle>Save conflict — another operator edited this policy</AlertTitle>
          <AlertDescription>
            <p>{conflict.message}</p>
            <p className="mt-1 text-sm">
              Your save was based on{" "}
              <span className="font-semibold">v{conflict.expectedVersion}</span>; the server is now at{" "}
              <span className="font-semibold">v{conflict.currentVersion}</span>
              {conflict.currentUpdatedAt
                ? ` (updated ${conflict.currentUpdatedAt})`
                : ""}
              . Your changes were not discarded automatically.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={prepareConflictMerge}
                disabled={loading}
                data-testid="reconcile-policy-conflict-button"
              >
                Reconcile local changes
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={discardLocalChangesAndReload}
                disabled={loading}
                data-testid="reload-latest-policy-button"
              >
                Reload latest &amp; discard my changes
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setConflict(null)}
                disabled={loading}
              >
                Dismiss
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : null}

      {mergePreview && mergeResult ? (
        <Alert className="border-amber-500/40 bg-amber-500/10" data-testid="policy-merge-preview">
          <AlertTitle>Three-way merge preview against v{mergePreview.latestVersion}</AlertTitle>
          <AlertDescription>
            <p>
              Non-overlapping changes are preselected. Review any overlapping fields below. Applying this
              preview only updates the unsaved draft; it does not save or activate the policy.
            </p>
            {autoMergedFields.length > 0 ? (
              <div className="mt-2" data-testid="policy-merge-auto-changes">
                <p className="font-medium">Automatically selected changes:</p>
                <ul className="list-disc pl-5">
                  {autoMergedFields.map((field) => {
                    const localChanged =
                      JSON.stringify(mergePreview.basePolicy[field]) !==
                      JSON.stringify(mergePreview.localPolicy[field]);
                    const serverChanged =
                      JSON.stringify(mergePreview.basePolicy[field]) !==
                      JSON.stringify(mergePreview.latestPolicy[field]);
                    const source =
                      localChanged && serverChanged
                        ? "Both operators made the same change"
                        : localChanged
                          ? "Local change"
                          : "Server change";
                    return (
                      <li key={field}>
                        {source}: {POLICY_MERGE_FIELD_LABELS[field]} —{" "}
                        <code>{formatMergeValue(mergeResult.policy[field])}</code>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : null}
            {mergeResult.conflicts.length === 0 ? (
              <p className="mt-2">No overlapping field changes were found.</p>
            ) : (
              <div className="mt-3 space-y-3">
                {mergeResult.conflicts.map((mergeConflict) => {
                  const choice = mergePreview.choices[mergeConflict.field] ?? "server";
                  return (
                    <fieldset
                      key={mergeConflict.field}
                      className="rounded-md border border-[hsl(var(--border))] p-3"
                    >
                      <legend className="px-1 font-medium">
                        {POLICY_MERGE_FIELD_LABELS[mergeConflict.field]}
                      </legend>
                      <label className="mt-1 flex items-start gap-2">
                        <input
                          type="radio"
                          name={`merge-choice-${mergeConflict.field}`}
                          data-testid={`merge-local-${mergeConflict.field}`}
                          checked={choice === "local"}
                          onChange={() => chooseMergeValue(mergeConflict.field, "local")}
                        />
                        <span>
                          Keep local: <code>{formatMergeValue(mergeConflict.localValue)}</code>
                        </span>
                      </label>
                      <label className="mt-1 flex items-start gap-2">
                        <input
                          type="radio"
                          name={`merge-choice-${mergeConflict.field}`}
                          data-testid={`merge-server-${mergeConflict.field}`}
                          checked={choice === "server"}
                          onChange={() => chooseMergeValue(mergeConflict.field, "server")}
                        />
                        <span>
                          Keep server: <code>{formatMergeValue(mergeConflict.serverValue)}</code>
                        </span>
                      </label>
                    </fieldset>
                  );
                })}
              </div>
            )}
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                size="sm"
                onClick={applyConflictMerge}
                disabled={loading}
                data-testid="apply-policy-merge-button"
              >
                Use merged draft
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => setMergePreview(null)}
                disabled={loading}
                data-testid="cancel-policy-merge-button"
              >
                Cancel
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : null}

      <Alert
        className="border-[hsl(var(--accent)/0.2)] bg-[hsl(var(--accent)/0.05)]"
        role="status"
        data-testid="policy-status"
      >
        <AlertTitle>Policy status</AlertTitle>
        <AlertDescription>
          {status}
          {updatedAt ? ` Last updated: ${updatedAt}` : ""}
        </AlertDescription>
      </Alert>
    </div>
  );
}

// ── RollbackConflictComparisonView ──────────────────────────────────────────

const CONFLICT_REASON_LABEL: Record<RollbackConflictReason, string> = {
  ROLLBACK_WOULD_BLOCK: "Would block",
  ROLLBACK_WOULD_REQUIRE_APPROVAL: "Would require approval",
};

const CLASSIFICATION_ORDER = ["new", "resolved", "changed"] as const;

/** Read-only view of rollback conflicts across two candidate revisions. */
function RollbackConflictComparisonView({ result }: { result: RollbackConflictComparisonResult }) {
  if (result.status === "missing-revisions") {
    return (
      <div
        data-testid="rollback-conflict-comparison"
        role="status"
        className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
      >
        <p className="font-medium">Comparison unavailable — missing revision(s)</p>
        <p className="text-[hsl(var(--muted-foreground))]">
          Revision(s) {result.missingVersions.join(", ")} are not available in this account&apos;s policy
          history, so no conflict comparison was produced.
        </p>
      </div>
    );
  }

  if (result.conflicts.length === 0) {
    return (
      <div
        data-testid="rollback-conflict-comparison"
        role="status"
        className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.2)] p-3 text-sm"
      >
        <p className="font-medium">
          No rollback conflicts differ between v{result.baseVersion} and v{result.candidateVersion}.
        </p>
        <p className="text-[hsl(var(--muted-foreground))]">
          Both revisions were evaluated against the same in-flight snapshot. Nothing was activated.
        </p>
      </div>
    );
  }

  return (
    <div
      data-testid="rollback-conflict-comparison"
      role="status"
      className="space-y-3 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.2)] p-3 text-sm"
    >
      <p className="font-medium">
        Rollback conflicts: v{result.baseVersion} → v{result.candidateVersion}
      </p>
      <div className="grid gap-2 sm:grid-cols-3">
        {CLASSIFICATION_ORDER.map((classification) => (
          <div
            key={classification}
            data-testid={`conflict-count-${classification}`}
            className="rounded-lg bg-[hsl(var(--muted)/0.35)] px-3 py-2"
          >
            <p className="text-xs uppercase tracking-wide text-[hsl(var(--muted-foreground))]">
              {classification}
            </p>
            <p className="text-lg font-semibold">{result.counts[classification]}</p>
            <p className="text-xs text-[hsl(var(--muted-foreground))]">
              {CONFLICT_REASON_LABEL.ROLLBACK_WOULD_BLOCK}:{" "}
              {result.reasonCounts[classification].ROLLBACK_WOULD_BLOCK} ·{" "}
              {CONFLICT_REASON_LABEL.ROLLBACK_WOULD_REQUIRE_APPROVAL}:{" "}
              {result.reasonCounts[classification].ROLLBACK_WOULD_REQUIRE_APPROVAL}
            </p>
          </div>
        ))}
      </div>
      <ul className="space-y-1">
        {result.conflicts.map((change) => {
          const effective = change.candidate ?? change.base;
          return (
            <li
              key={change.paymentId}
              className="flex flex-wrap items-center gap-2 rounded-lg border border-[hsl(var(--border))] px-2 py-1 font-mono text-xs"
            >
              <span className="font-sans font-semibold">{change.paymentId}</span>
              <span className="rounded bg-[hsl(var(--muted)/0.4)] px-1.5 py-0.5">
                {change.classification}
              </span>
              {effective ? (
                <span>
                  {effective.reasonCode} [{effective.ruleIds.join(", ")}]
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
      <p className="text-xs text-[hsl(var(--muted-foreground))]">
        Read-only comparison. Neither revision was activated.
      </p>
    </div>
  );
}

// ── PolicyDiff ────────────────────────────────────────────────────────────────

type DiffStatus = "added" | "removed" | "unchanged";

export function diffLists(a: string[], b: string[]): Array<{ value: string; status: DiffStatus }> {
  const setA = new Set(a);
  const setB = new Set(b);
  const all = Array.from(new Set([...a, ...b]));
  return all.map((value) => {
    if (setA.has(value) && !setB.has(value)) return { value, status: "removed" };
    if (!setA.has(value) && setB.has(value)) return { value, status: "added" };
    return { value, status: "unchanged" };
  });
}

const STATUS_STYLE: Record<DiffStatus, string> = {
  added: "bg-emerald-500/15 text-emerald-400",
  removed: "bg-red-500/15 text-red-400 line-through",
  unchanged: "text-[hsl(var(--muted-foreground))]",
};

const STATUS_PREFIX: Record<DiffStatus, string> = { added: "+ ", removed: "− ", unchanged: "  " };

function NumericDiffRow({ label, a, b }: { label: string; a: number | undefined; b: number | undefined }) {
  const changed = a !== b;
  return (
    <div className={`flex items-center justify-between rounded px-2 py-1 text-sm ${changed ? "bg-amber-500/15" : ""}`}>
      <span className="text-[hsl(var(--muted-foreground))]">{label}</span>
      <span>
        {changed ? (
          <>
            <span className="text-red-400 line-through mr-2">{a ?? "—"}</span>
            <span className="text-emerald-400">{b ?? "—"}</span>
          </>
        ) : (
          <span className="text-[hsl(var(--muted-foreground))]">{a ?? "—"}</span>
        )}
      </span>
    </div>
  );
}

function ListDiffSection({ label, a, b }: { label: string; a: string[]; b: string[] }) {
  const items = diffLists(a, b);
  const hasChanges = items.some((i) => i.status !== "unchanged");
  return (
    <div>
      <p className={`text-xs font-semibold mb-1 ${hasChanges ? "text-amber-400" : "text-[hsl(var(--muted-foreground))]"}`}>
        {label}
      </p>
      {items.length === 0 ? (
        <p className="text-xs text-[hsl(var(--muted-foreground))] italic">empty</p>
      ) : (
        <ul className="space-y-0.5">
          {items.map((item) => (
            <li key={item.value} className={`rounded px-2 py-0.5 text-xs font-mono ${STATUS_STYLE[item.status]}`}>
              {STATUS_PREFIX[item.status]}{item.value}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── SimulationPanel ─────────────────────────────────────────────────────────

const DECISION_STYLE: Record<DecisionType, string> = {
  APPROVE: "bg-emerald-500/15 text-emerald-400",
  WARN: "bg-amber-500/15 text-amber-400",
  REQUIRE_APPROVAL: "bg-sky-500/15 text-sky-400",
  BLOCK: "bg-red-500/15 text-red-400",
};

const SOURCE_LABEL: Record<SimulationSource, string> = {
  scenario: "Demo scenario",
  audit: "Recent audit",
};

function DecisionTag({ decision }: { decision: DecisionType }) {
  return (
    <span className={`rounded px-2 py-0.5 text-xs font-mono ${DECISION_STYLE[decision]}`}>{decision}</span>
  );
}

function SimulationPanel({
  report,
  labels = { from: "Current", to: "Proposed" },
}: {
  report: SimulationReport;
  labels?: { from: string; to: string };
}) {
  if (report.cases.length === 0) {
    return (
      <p className="text-sm text-[hsl(var(--muted-foreground))]">
        No cases were available to simulate.
      </p>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-3 text-sm">
        <span className="rounded-lg bg-[hsl(var(--muted)/0.35)] px-3 py-1">
          Cases: <span className="font-semibold">{report.summary.total}</span>
        </span>
        <span className="rounded-lg bg-amber-500/15 px-3 py-1 text-amber-400">
          Changed: <span className="font-semibold">{report.summary.changed}</span>
        </span>
      </div>

      <ul className="space-y-2">
        {report.cases.map((entry) => (
          <li
            key={entry.id}
            className={`rounded-lg border p-3 text-sm ${
              entry.changed ? "border-amber-500/40 bg-amber-500/5" : "border-[hsl(var(--border))]"
            }`}
          >
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div>
                <p className="font-medium">{entry.label}</p>
                <p className="text-xs text-[hsl(var(--muted-foreground))]">{SOURCE_LABEL[entry.source]}</p>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-xs text-[hsl(var(--muted-foreground))]">{labels.from}</span>
                <DecisionTag decision={entry.current.decision} />
                <span className="text-[hsl(var(--muted-foreground))]">→</span>
                <span className="text-xs text-[hsl(var(--muted-foreground))]">{labels.to}</span>
                <DecisionTag decision={entry.proposed.decision} />
                {entry.changed ? (
                  <span className="text-xs font-semibold text-amber-400">changed</span>
                ) : (
                  <span className="text-xs text-[hsl(var(--muted-foreground))]">same</span>
                )}
              </div>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function PolicyDiff({ entryA, entryB }: { entryA: PolicyHistoryEntry; entryB: PolicyHistoryEntry }) {
  const a = entryA.policy;
  const b = entryB.policy;

  if (!a || !b) {
    return (
      <Alert className="mt-3 border-amber-500/40 bg-amber-500/10">
        <AlertTitle>Diff unavailable</AlertTitle>
        <AlertDescription>Policy data not available for one or both selected versions.</AlertDescription>
      </Alert>
    );
  }

  const hoursChanged = a.allowedHours?.start !== b.allowedHours?.start || a.allowedHours?.end !== b.allowedHours?.end;

  return (
    <div className="mt-4 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.2)] p-4 space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <p className="text-sm font-semibold">
          Diff: <span className="text-red-400">v{entryA.version}</span>
          {" → "}
          <span className="text-emerald-400">v{entryB.version}</span>
        </p>
        <div className="flex gap-3 text-xs text-[hsl(var(--muted-foreground))]">
          <span className="text-red-400">− removed</span>
          <span className="text-emerald-400">+ added</span>
          <span className="text-amber-400">~ changed</span>
        </div>
      </div>

      <div className="space-y-1">
        <p className="text-xs font-semibold text-[hsl(var(--muted-foreground))] mb-1">Caps &amp; Thresholds</p>
        <NumericDiffRow label="Per-tx cap (XLM)" a={a.perTxCapXLM} b={b.perTxCapXLM} />
        <NumericDiffRow label="Daily cap (XLM)" a={a.dailyCapXLM} b={b.dailyCapXLM} />
        <NumericDiffRow label="Max tool calls/day" a={a.maxToolCallsPerDay} b={b.maxToolCallsPerDay} />
        <NumericDiffRow label="Risk threshold" a={a.riskThreshold} b={b.riskThreshold} />
        {(a.allowedHours ?? b.allowedHours) ? (
          <div className={`flex items-center justify-between rounded px-2 py-1 text-sm ${hoursChanged ? "bg-amber-500/15" : ""}`}>
            <span className="text-[hsl(var(--muted-foreground))]">Allowed hours</span>
            <span>
              {hoursChanged ? (
                <>
                  <span className="text-red-400 line-through mr-2">
                    {a.allowedHours ? `${a.allowedHours.start}–${a.allowedHours.end}` : "—"}
                  </span>
                  <span className="text-emerald-400">
                    {b.allowedHours ? `${b.allowedHours.start}–${b.allowedHours.end}` : "—"}
                  </span>
                </>
              ) : (
                <span className="text-[hsl(var(--muted-foreground))]">
                  {a.allowedHours ? `${a.allowedHours.start}–${a.allowedHours.end}` : "—"}
                </span>
              )}
            </span>
          </div>
        ) : null}
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <ListDiffSection label="Allowed domains" a={a.allowedDomains} b={b.allowedDomains} />
        <ListDiffSection label="Blocked domains" a={a.blockedDomains} b={b.blockedDomains} />
        <ListDiffSection label="Allowed tools" a={a.allowedTools} b={b.allowedTools} />
        <ListDiffSection label="Blocked tools" a={a.blockedTools} b={b.blockedTools} />
      </div>
    </div>
  );
}
