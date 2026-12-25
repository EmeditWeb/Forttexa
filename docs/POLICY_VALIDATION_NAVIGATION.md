# Policy Validation Error Navigation

When the validate route rejects a draft policy, the policy editor shows a
keyboard-accessible error summary. Each entry opens the editor section that owns
the field and focuses the affected control, while the server message stays
verbatim.

- Typed index and summary builder: [`src/lib/policy/activation.ts`](../src/lib/policy/activation.ts)
  (`buildPolicyEditorIndex`, `buildValidationSummary`, `summaryNavigationTarget`,
  `validationSummaryMatchesDraft`)
- Editor UI: [`src/components/policy-editor.tsx`](../src/components/policy-editor.tsx)

## Behavior

- **Typed field index**: maps field paths to `{ sectionId, controlId, kind }`.
  Known fields, `allowedHours.start`/`allowedHours.end`, rule lists, and each
  repeated `memoRequiredDestinations.N` row have control targets. Rule lists use
  the shared `policy-list-<field>` ids so validation entries and the conflict
  navigation controls focus the same list field.
- **Removed rows**: a repeated destination path whose row was removed (for
  example `memoRequiredDestinations.2` when only row `0` exists) resolves to the
  list section so the author can find or re-add the row.
- **Unknown paths**: any unmapped path resolves to `kind: "unknown"` with no
  control; the summary still shows the verbatim message and never guesses a
  control.
- **Keyboard summary**: entries are native buttons inside the existing
  validation alert. `ArrowDown`/`ArrowUp`/`Home`/`End` move between entries;
  activating an entry opens the section, focuses the control, and toggles
  section visibility through accessible `aria-expanded`/`aria-controls` buttons.
- **Bound to the validated draft**: the summary is computed for the draft key the
  validate route accepted. Editing the draft hides the stale summary until the
  draft is validated again. An older/out-of-order validate response is discarded,
  and a response whose draft changed while validation was in flight (for example,
  after a conflicting row was removed) is also discarded so it cannot reactivate
  that old draft. Activation still requires the exact validated draft
  (`canActivateDraft`) and stays blocked after a failure.
- Server messages are never rewritten; `display` is `path: message` exactly as
  the API returned it.

## Reproducible example

Save as `scripts/validation-navigation-example.ts` and run with
`npx tsx scripts/validation-navigation-example.ts`. It validates a draft with a
nested hours error and an error for a destination row that no longer exists.

```ts
import {
  applyValidateResponse,
  buildPolicyEditorIndex,
  buildValidationSummary,
  serializePolicyDraft,
} from "@/lib/policy/activation";
import type { PolicyConfig } from "@/lib/types/domain";

const policy: PolicyConfig = {
  allowedDomains: ["api.example.com"],
  blockedDomains: ["malicious.com"],
  allowedTools: ["research-pro"],
  blockedTools: ["shadow-shell"],
  perTxCapXLM: 150,
  dailyCapXLM: 300,
  maxToolCallsPerDay: 10,
  riskThreshold: 80,
  allowedHours: { start: 6, end: 23 },
  memoRequiredDestinations: ["GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"],
};

const gate = applyValidateResponse(serializePolicyDraft(policy), false, {
  valid: false,
  fieldErrors: {
    "allowedHours.end": ["Too big: expected number to be <=23"],
    "memoRequiredDestinations.2": ["Too small: expected string to have >=3 characters"],
  },
});

console.log(JSON.stringify(buildValidationSummary(gate, policy), null, 2));
console.log(JSON.stringify(buildPolicyEditorIndex(policy).resolve("memoRequiredDestinations.2"), null, 2));
```

Expected output:

```json
[
  {
    "path": "allowedHours.end",
    "message": "Too big: expected number to be <=23",
    "display": "allowedHours.end: Too big: expected number to be <=23",
    "target": {
      "path": "allowedHours.end",
      "sectionId": "hours",
      "controlId": "policy-field-allowedHours-end",
      "kind": "control"
    }
  },
  {
    "path": "memoRequiredDestinations.2",
    "message": "Too small: expected string to have >=3 characters",
    "display": "memoRequiredDestinations.2: Too small: expected string to have >=3 characters",
    "target": {
      "path": "memoRequiredDestinations.2",
      "sectionId": "memoDestinations",
      "controlId": "policy-section-memoDestinations",
      "kind": "section"
    }
  }
]
{
  "path": "memoRequiredDestinations.2",
  "sectionId": "memoDestinations",
  "controlId": "policy-section-memoDestinations",
  "kind": "section"
}
```

The first entry opens the **Allowed hours** section and focuses the end-hour
control (`policy-field-allowedHours-end`). The second entry points at the memo
list section (`policy-section-memoDestinations`) because row `2` is no longer in
the draft, yet its server message is kept exactly as returned.

## Automated coverage

`src/lib/policy/activation.test.ts` covers nested errors, removed rows, unknown
paths, verbatim messages, draft binding and keyboard navigation targets.
`src/components/policy-editor.test.tsx` covers the rendered summary, section
opening, control focus, stale-draft hiding and discarding an out-of-order
validation response. `src/components/policy-conflicts.test.ts` covers conflict
row focus, undo, and discarding a validation response after a row is removed in
flight.
