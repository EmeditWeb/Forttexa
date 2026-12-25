import { describe, expect, it } from "vitest";

import { defaultPolicyConfig } from "@/lib/policy/engine";
import {
  buildSelectiveRestoreDraft,
  changedSelectiveRestoreLists,
  isSelectiveRestorePreviewCurrent,
  previewSelectiveRestore,
} from "@/lib/validation/diff";
import type { PolicyConfig } from "@/lib/types/domain";

const basePolicy: PolicyConfig = {
  ...defaultPolicyConfig,
  allowedDomains: ["new.example.com", "api.safe-research.ai"],
  blockedDomains: ["wallet-drainer.evil"],
  allowedTools: ["new-tool", "research-pro"],
  blockedTools: ["shadow-shell"],
  allowedHours: undefined,
};

const historicalPolicy: PolicyConfig = {
  ...defaultPolicyConfig,
  allowedDomains: ["old.example.com", "api.safe-research.ai"],
  blockedDomains: ["wallet-drainer.evil"],
  allowedTools: ["old-tool", "research-pro"],
  blockedTools: ["shadow-shell", "legacy-shell"],
  allowedHours: undefined,
};

describe("selective restore helpers (#96)", () => {
  it("identifies only changed domain or tool lists", () => {
    expect(changedSelectiveRestoreLists(basePolicy, historicalPolicy)).toEqual([
      "allowedDomains",
      "allowedTools",
      "blockedTools",
    ]);
  });

  it("restores exactly one selected list onto the current baseline", () => {
    const preview = previewSelectiveRestore({
      basePolicy,
      baseVersion: 4,
      historicalPolicy,
      targetVersion: 2,
      selectedLists: ["allowedTools"],
    });

    expect(preview.hasChanges).toBe(true);
    expect(preview.draft.allowedTools).toEqual(["old-tool", "research-pro"]);
    // Other lists stay on the current baseline.
    expect(preview.draft.allowedDomains).toEqual(basePolicy.allowedDomains);
    expect(preview.draft.blockedDomains).toEqual(basePolicy.blockedDomains);
    expect(preview.draft.blockedTools).toEqual(basePolicy.blockedTools);
    expect(preview.diff.changes.map((change) => change.path)).toEqual([
      "allowedTools[old-tool]",
      "allowedTools[new-tool]",
    ]);
  });

  it("combines several selected lists into one draft without mutating inputs", () => {
    const baseSnapshot = JSON.stringify(basePolicy);
    const historicalSnapshot = JSON.stringify(historicalPolicy);

    const preview = previewSelectiveRestore({
      basePolicy,
      baseVersion: 4,
      historicalPolicy,
      targetVersion: 1,
      selectedLists: ["allowedDomains", "allowedTools", "blockedTools"],
    });

    expect(preview.selectedLists).toEqual([
      "allowedDomains",
      "allowedTools",
      "blockedTools",
    ]);
    expect(preview.draft.allowedDomains).toEqual(["old.example.com", "api.safe-research.ai"]);
    expect(preview.draft.allowedTools).toEqual(["old-tool", "research-pro"]);
    expect(preview.draft.blockedTools).toEqual(["shadow-shell", "legacy-shell"]);
    expect(preview.draft.blockedDomains).toEqual(basePolicy.blockedDomains);
    expect(preview.diff.summary.added).toBe(3);
    expect(preview.diff.summary.removed).toBe(2);
    expect(JSON.stringify(basePolicy)).toBe(baseSnapshot);
    expect(JSON.stringify(historicalPolicy)).toBe(historicalSnapshot);
  });

  it("only replaces selected lists even when unselected lists also changed", () => {
    const draft = buildSelectiveRestoreDraft({
      basePolicy,
      historicalPolicy,
      selectedLists: ["blockedDomains"],
    });

    expect(draft).toEqual({
      ...basePolicy,
      blockedDomains: historicalPolicy.blockedDomains,
    });
    expect(draft.allowedDomains).toEqual(basePolicy.allowedDomains);
    expect(draft.allowedTools).toEqual(basePolicy.allowedTools);
  });

  it("invalidates a preview when the baseline version changes", () => {
    const preview = previewSelectiveRestore({
      basePolicy,
      baseVersion: 4,
      historicalPolicy,
      targetVersion: 2,
      selectedLists: ["allowedDomains"],
    });

    expect(isSelectiveRestorePreviewCurrent(preview, 4)).toBe(true);
    expect(isSelectiveRestorePreviewCurrent(preview, 5)).toBe(false);
    expect(isSelectiveRestorePreviewCurrent(null, 4)).toBe(false);
  });
});
