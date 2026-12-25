# Policy draft recovery

The policy editor (`src/components/policy-editor.tsx`) keeps an unsaved edit in
`sessionStorage` so an operator can recover it after navigating away or
reloading the tab.

## Contract

- **Tab-local and versioned.** Drafts use storage key prefix
  `fortexa:policy-draft:v1:<account>:<baselineVersion>` in `sessionStorage`.
- **Account-scoped.** The account part of the key comes from the signed-in user
  id (falling back to the session wallet or email). Another account never sees
  the draft.
- **Baseline-scoped with stale separation.** A draft saved against the current
  policy revision is offered for restore with a validated diff. Drafts saved
  against older revisions are listed separately and can only be discarded.
- **Validated diff.** Stored records are validated with `policyConfigSchema`
  before `generatePolicyDiff` (`src/lib/validation/diff.ts`) builds the change
  list. Invalid or corrupt records are ignored.
- **Lifecycle.** Drafts clear on sign-out and after a successful save, rollback
  or import. Unavailable or failing storage only hides recovery; editing and
  saving keep working.

Core module: `src/lib/policy/draft-recovery.ts`.

## Reproducible example

Save this as `draft-recovery-example.ts` in the repository root and run
`npx tsx draft-recovery-example.ts`:

```ts
import {
  POLICY_DRAFT_SCHEMA_VERSION,
  collectPolicyDraftRecoveries,
  savePolicyDraft,
} from "./src/lib/policy/draft-recovery";

const baseline = {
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

const memory = new Map<string, string>();
const storage = {
  get length() { return memory.size; },
  key: (i: number) => Array.from(memory.keys())[i] ?? null,
  getItem: (k: string) => memory.get(k) ?? null,
  setItem: (k: string, v: string) => { memory.set(k, v); },
  removeItem: (k: string) => { memory.delete(k); },
};

savePolicyDraft(storage, {
  schemaVersion: POLICY_DRAFT_SCHEMA_VERSION,
  accountKey: "operator-1",
  baselineVersion: 1,
  policy: { ...baseline, perTxCapXLM: 75 },
  savedAt: "2026-12-21T00:00:00.000Z",
});

savePolicyDraft(storage, {
  schemaVersion: POLICY_DRAFT_SCHEMA_VERSION,
  accountKey: "operator-1",
  baselineVersion: 0,
  policy: { ...baseline, dailyCapXLM: 900 },
  savedAt: "2026-12-20T00:00:00.000Z",
});

const result = collectPolicyDraftRecoveries(storage, {
  accountKey: "operator-1",
  currentVersion: 1,
  baselinePolicy: baseline,
});

console.log({
  restorableVersion: result.restorable?.draft.baselineVersion,
  modified: result.restorable?.diff?.summary.modified,
  staleVersions: result.stale.map((item) => item.draft.baselineVersion),
});
```

Expected output:

```text
{ restorableVersion: 1, modified: 1, staleVersions: [ 0 ] }
```

Automated coverage lives in `src/lib/policy/draft-recovery.test.ts` (reload,
stale baseline, account change, storage failure and invalid records).
