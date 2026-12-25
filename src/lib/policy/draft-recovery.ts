import { z } from "zod";

import type { PolicyConfig } from "@/lib/types/domain";
import { generatePolicyDiff, type PolicyDiff } from "@/lib/validation/diff";
import { policyConfigSchema } from "@/lib/validation/schemas";

/**
 * Versioned, tab-local recovery for unsaved policy editor drafts.
 *
 * Drafts live in `sessionStorage` (one browser tab only), are keyed by the
 * signed-in account and the baseline policy revision they were edited from,
 * and are validated before a diff is offered. Storage is best-effort: a
 * browser that denies `sessionStorage` only loses recovery, never editing.
 */

export const POLICY_DRAFT_SCHEMA_VERSION = 1 as const;
export const POLICY_DRAFT_STORAGE_PREFIX = "fortexa:policy-draft";

export type PolicyDraftStorage = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem" | "key" | "length"
>;

export type PolicyDraftRecord = {
  schemaVersion: typeof POLICY_DRAFT_SCHEMA_VERSION;
  accountKey: string;
  baselineVersion: number;
  policy: PolicyConfig;
  savedAt: string;
};

export type PolicyDraftRecovery = {
  draft: PolicyDraftRecord;
  currentVersion: number;
  stale: boolean;
  /** Validated diff against the current baseline. Only set for current drafts. */
  diff: PolicyDiff | null;
};

export type PolicyDraftRecoveryResult = {
  storageAvailable: boolean;
  restorable: PolicyDraftRecovery | null;
  stale: PolicyDraftRecovery[];
};

const storedDraftSchema = z.object({
  schemaVersion: z.literal(POLICY_DRAFT_SCHEMA_VERSION),
  accountKey: z.string().min(1),
  baselineVersion: z.number().int().nonnegative(),
  policy: policyConfigSchema,
  savedAt: z.string().min(1),
});

export function policyDraftStorageKey(accountKey: string, baselineVersion: number): string {
  return `${POLICY_DRAFT_STORAGE_PREFIX}:v${POLICY_DRAFT_SCHEMA_VERSION}:${encodeURIComponent(accountKey)}:${baselineVersion}`;
}

function accountKeyPrefix(accountKey: string): string {
  return `${POLICY_DRAFT_STORAGE_PREFIX}:v${POLICY_DRAFT_SCHEMA_VERSION}:${encodeURIComponent(accountKey)}:`;
}

/** Returns the tab-local sessionStorage, or null when it is unavailable. */
export function getPolicyDraftStorage(): PolicyDraftStorage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function readStorageKeys(storage: PolicyDraftStorage): string[] {
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key !== null) keys.push(key);
  }
  return keys;
}

function parseStoredDraft(raw: string | null): PolicyDraftRecord | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    const validated = storedDraftSchema.safeParse(parsed);
    if (!validated.success) return null;
    return validated.data as PolicyDraftRecord;
  } catch {
    return null;
  }
}

/**
 * Persist a draft for `accountKey` and `baselineVersion`. Returns false when
 * the draft is invalid or storage is unavailable; never throws.
 */
export function savePolicyDraft(
  storage: PolicyDraftStorage | null | undefined,
  record: PolicyDraftRecord,
): boolean {
  if (!storage) return false;
  const validated = storedDraftSchema.safeParse(record);
  if (!validated.success) return false;
  try {
    storage.setItem(
      policyDraftStorageKey(record.accountKey, record.baselineVersion),
      JSON.stringify(validated.data),
    );
    return true;
  } catch {
    return false;
  }
}

/** Remove the draft stored for one account and baseline revision. */
export function removePolicyDraft(
  storage: PolicyDraftStorage | null | undefined,
  accountKey: string,
  baselineVersion: number,
): boolean {
  if (!storage) return false;
  try {
    storage.removeItem(policyDraftStorageKey(accountKey, baselineVersion));
    return true;
  } catch {
    return false;
  }
}

/** Remove every stored draft for one account (used after a successful save). */
export function clearPolicyDraftsForAccount(
  storage: PolicyDraftStorage | null | undefined,
  accountKey: string,
): boolean {
  if (!storage) return false;
  const prefix = accountKeyPrefix(accountKey);
  try {
    const keys = readStorageKeys(storage).filter((key) => key.startsWith(prefix));
    for (const key of keys) storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/** Remove every stored policy draft in this tab (used on sign-out). */
export function clearAllPolicyDrafts(storage: PolicyDraftStorage | null | undefined): boolean {
  if (!storage) return false;
  const prefix = `${POLICY_DRAFT_STORAGE_PREFIX}:`;
  try {
    const keys = readStorageKeys(storage).filter((key) => key.startsWith(prefix));
    for (const key of keys) storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read every stored draft for `accountKey` and separate the draft that matches
 * `currentVersion` (restorable, with a validated diff) from drafts saved
 * against older revisions (stale, listed separately and never offered for
 * restore). Corrupt, foreign-account or invalid stored records are ignored.
 */
export function collectPolicyDraftRecoveries(
  storage: PolicyDraftStorage | null | undefined,
  input: {
    accountKey: string;
    currentVersion: number;
    baselinePolicy: PolicyConfig;
  },
): PolicyDraftRecoveryResult {
  if (!storage) {
    return { storageAvailable: false, restorable: null, stale: [] };
  }

  const prefix = accountKeyPrefix(input.accountKey);
  const { accountKey, currentVersion, baselinePolicy } = input;
  let restorable: PolicyDraftRecovery | null = null;
  const stale: PolicyDraftRecovery[] = [];

  try {
    const keys = readStorageKeys(storage).filter((key) => key.startsWith(prefix));
    for (const key of keys) {
      const draft = parseStoredDraft(storage.getItem(key));
      if (!draft || draft.accountKey !== accountKey) continue;

      if (draft.baselineVersion === currentVersion) {
        const diff = generatePolicyDiff(baselinePolicy, draft.policy);
        restorable = { draft, currentVersion, stale: false, diff };
      } else {
        stale.push({ draft, currentVersion, stale: true, diff: null });
      }
    }
  } catch {
    return { storageAvailable: false, restorable: null, stale: [] };
  }

  stale.sort((a, b) => b.draft.baselineVersion - a.draft.baselineVersion);
  return { storageAvailable: true, restorable, stale };
}
