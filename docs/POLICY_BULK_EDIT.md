# Policy bulk editing of destination lists

Fortexa supports bulk editing of the four policy destination lists:

- `allowedDomains`
- `blockedDomains`
- `allowedTools`
- `blockedTools`

The feature lives in `src/lib/policy/domain.ts` and is exposed in the policy editor at `src/components/policy-editor.tsx` (and the dedicated `src/components/destination-list-editor.tsx`).

## Concepts

**Canonical destination.** Selections are tracked by canonical destination, not raw display text, so edits survive search, filtering, and pagination:

- Domains are normalized via `normalizeDomain` (lowercased, trailing dots stripped, URL hostnames extracted).
- Tools are trimmed and lowercased.

This means `API.EXAMPLE.COM`, `https://example.com/`, and `example.com` all refer to the same canonical destination `example.com` and selecting any one selects all.

**One reversible draft edit.** A bulk edit is staged as a preview, validated in full, then applied to the unsaved draft policy. The original policy is never mutated, so the edit can be reverted before saving.

## Reproducible example

Input policy:

```ts
import { previewBulkEdit, applyBulkEdit, canonicalDestination } from "@/lib/policy/domain";

const policy = {
  allowedDomains: ["api.example.com", "docs.example.com"],
  blockedDomains: ["malicious.com"],
  allowedTools: ["research-pro", "market-feed"],
  blockedTools: ["shadow-shell"],
  perTxCapXLM: 100,
  dailyCapXLM: 300,
  maxToolCallsPerDay: 10,
  riskThreshold: 80,
};
```

Canonicalizing destinations (case/format insensitive):

```ts
canonicalDestination("API.EXAMPLE.COM", "allowedDomains");
// => "example.com"  (but api.example.com normalizes to api.example.com)

canonicalDestination("  Research-Pro  ", "allowedTools");
// => "research-pro"
```

Preview a bulk removal:

```ts
const result = previewBulkEdit(policy, {
  field: "allowedDomains",
  operation: "remove",
  selections: ["api.example.com"],
});

// result:
// {
//   valid: true,
//   applied: ["api.example.com"],
//   dropped: [],
//   conflicts: [],
//   proposed: {
//     ...policy,
//     allowedDomains: ["docs.example.com"],
//   },
// }
```

Preview a bulk move that conflicts with an existing target entry:

```ts
const overlapping = { ...policy, blockedDomains: ["api.example.com", "malicious.com"] };
const result = previewBulkEdit(overlapping, {
  field: "allowedDomains",
  operation: "move",
  selections: ["api.example.com"],
  targetField: "blockedDomains",
});

// result:
// {
//   valid: false,
//   applied: [],
//   dropped: ["api.example.com"],
//   conflicts: [{ value: "api.example.com", field: "blockedDomains", reason: "already-present" }],
//   proposed: { ...overlapping }, // unchanged
// }
```

Apply the edit (the input policy is never mutated):

```ts
const next = applyBulkEdit(policy, {
  field: "allowedDomains",
  operation: "remove",
  selections: ["api.example.com"],
});

next.allowedDomains; // ["docs.example.com"]
policy.allowedDomains; // ["api.example.com", "docs.example.com"] (unchanged)
```

## Validation rules

A bulk edit is invalid (and not applied) when:

- A selection is not present in the source list (`not-present`).
- A move target already contains the value (`already-present`).
- The source and target lists are the same (`same-list`).

Duplicate selections are collapsed, and selections that no longer exist in the policy are cleared when the policy switches (reload, rollback, or import).
