import { describe, expect, it } from "vitest";

import {
  POLICY_DRAFT_SCHEMA_VERSION,
  clearAllPolicyDrafts,
  clearPolicyDraftsForAccount,
  collectPolicyDraftRecoveries,
  getPolicyDraftStorage,
  policyDraftStorageKey,
  removePolicyDraft,
  savePolicyDraft,
  type PolicyDraftRecord,
  type PolicyDraftStorage,
} from "@/lib/policy/draft-recovery";
import type { PolicyConfig } from "@/lib/types/domain";

const BASELINE_POLICY: PolicyConfig = {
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

function memoryStorage(initial: Record<string, string> = {}): PolicyDraftStorage & {
  dump: () => Record<string, string>;
} {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return store.size;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
    removeItem(key: string) {
      store.delete(key);
    },
    dump: () => Object.fromEntries(store.entries()),
  };
}

function draft(policy: PolicyConfig, baselineVersion = 1, accountKey = "operator-1"): PolicyDraftRecord {
  return {
    schemaVersion: POLICY_DRAFT_SCHEMA_VERSION,
    accountKey,
    baselineVersion,
    policy,
    savedAt: "2026-12-21T00:00:00.000Z",
  };
}

const editedPolicy: PolicyConfig = {
  ...BASELINE_POLICY,
  perTxCapXLM: 75,
  allowedDomains: [...BASELINE_POLICY.allowedDomains, "research.example.com"],
};

describe("policy draft recovery", () => {
  it("recovers a validated draft with a diff after a reload", () => {
    const storage = memoryStorage();
    expect(savePolicyDraft(storage, draft(editedPolicy))).toBe(true);

    // A reload reads the same tab-local storage through a fresh call.
    const result = collectPolicyDraftRecoveries(storage, {
      accountKey: "operator-1",
      currentVersion: 1,
      baselinePolicy: BASELINE_POLICY,
    });

    expect(result.storageAvailable).toBe(true);
    expect(result.stale).toEqual([]);
    expect(result.restorable?.stale).toBe(false);
    expect(result.restorable?.draft.policy.perTxCapXLM).toBe(75);
    expect(result.restorable?.diff?.hasChanges).toBe(true);
    expect(result.restorable?.diff?.summary.modified).toBe(1);
    expect(result.restorable?.diff?.summary.added).toBe(1);
  });

  it("keeps stale revisions separate and never offers them for restore", () => {
    const storage = memoryStorage();
    savePolicyDraft(storage, draft(editedPolicy, 1));
    savePolicyDraft(storage, draft({ ...editedPolicy, dailyCapXLM: 900 }, 2));

    const result = collectPolicyDraftRecoveries(storage, {
      accountKey: "operator-1",
      currentVersion: 2,
      baselinePolicy: BASELINE_POLICY,
    });

    expect(result.restorable?.draft.baselineVersion).toBe(2);
    expect(result.restorable?.diff?.hasChanges).toBe(true);
    expect(result.stale).toHaveLength(1);
    expect(result.stale[0]?.draft.baselineVersion).toBe(1);
    expect(result.stale[0]?.stale).toBe(true);
    expect(result.stale[0]?.diff).toBeNull();
  });

  it("scopes drafts to the current account and clears them on sign-out", () => {
    const storage = memoryStorage();
    savePolicyDraft(storage, draft(editedPolicy, 1, "operator-1"));

    const otherAccount = collectPolicyDraftRecoveries(storage, {
      accountKey: "operator-2",
      currentVersion: 1,
      baselinePolicy: BASELINE_POLICY,
    });
    expect(otherAccount.restorable).toBeNull();
    expect(otherAccount.stale).toEqual([]);

    clearAllPolicyDrafts(storage);
    const afterSignOut = collectPolicyDraftRecoveries(storage, {
      accountKey: "operator-1",
      currentVersion: 1,
      baselinePolicy: BASELINE_POLICY,
    });
    expect(afterSignOut.restorable).toBeNull();
    expect(storage.dump()).toEqual({});
  });

  it("handles unavailable or failing storage without throwing", () => {
    expect(savePolicyDraft(null, draft(editedPolicy))).toBe(false);
    expect(
      collectPolicyDraftRecoveries(undefined, {
        accountKey: "operator-1",
        currentVersion: 1,
        baselinePolicy: BASELINE_POLICY,
      }),
    ).toEqual({ storageAvailable: false, restorable: null, stale: [] });

    const failingStorage: PolicyDraftStorage = {
      length: 1,
      key: () => {
        throw new Error("storage blocked");
      },
      getItem: () => {
        throw new Error("storage blocked");
      },
      setItem: () => {
        throw new Error("quota exceeded");
      },
      removeItem: () => {
        throw new Error("storage blocked");
      },
    };
    expect(savePolicyDraft(failingStorage, draft(editedPolicy))).toBe(false);
    expect(
      collectPolicyDraftRecoveries(failingStorage, {
        accountKey: "operator-1",
        currentVersion: 1,
        baselinePolicy: BASELINE_POLICY,
      }),
    ).toEqual({ storageAvailable: false, restorable: null, stale: [] });
    expect(removePolicyDraft(failingStorage, "operator-1", 1)).toBe(false);
    expect(clearPolicyDraftsForAccount(failingStorage, "operator-1")).toBe(false);
    expect(clearAllPolicyDrafts(failingStorage)).toBe(false);
    // Node has no window.sessionStorage; the accessor must return null safely.
    expect(getPolicyDraftStorage()).toBeNull();
  });

  it("ignores invalid stored payloads, including drafts that fail policy validation", () => {
    const invalidPolicy = { ...editedPolicy, perTxCapXLM: -5 };
    const storage = memoryStorage({
      [policyDraftStorageKey("operator-1", 1)]: JSON.stringify(draft(invalidPolicy)),
      [policyDraftStorageKey("operator-1", 2)]: "{not json",
      [policyDraftStorageKey("operator-1", 3)]: JSON.stringify({
        ...draft(editedPolicy, 3),
        schemaVersion: 99,
      }),
    });

    const result = collectPolicyDraftRecoveries(storage, {
      accountKey: "operator-1",
      currentVersion: 1,
      baselinePolicy: BASELINE_POLICY,
    });

    expect(result.storageAvailable).toBe(true);
    expect(result.restorable).toBeNull();
    expect(result.stale).toEqual([]);
  });

  it("removes a single draft after discard or save without touching other accounts", () => {
    const storage = memoryStorage();
    savePolicyDraft(storage, draft(editedPolicy, 1, "operator-1"));
    savePolicyDraft(storage, draft(editedPolicy, 1, "operator-2"));

    expect(removePolicyDraft(storage, "operator-1", 1)).toBe(true);
    expect(Object.keys(storage.dump())).toEqual([policyDraftStorageKey("operator-2", 1)]);

    savePolicyDraft(storage, draft(editedPolicy, 2, "operator-1"));
    expect(clearPolicyDraftsForAccount(storage, "operator-1")).toBe(true);
    expect(Object.keys(storage.dump())).toEqual([policyDraftStorageKey("operator-2", 1)]);
  });
});
