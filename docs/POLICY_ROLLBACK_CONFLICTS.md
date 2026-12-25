# Policy Rollback Conflict Comparison

Operators can compare the rollback conflicts of **two candidate policy revisions**
against the same account-scoped, in-flight payment snapshot before choosing which
revision to restore. Neither revision is activated by the comparison.

- Core logic: [`src/lib/decision/rollback-conflicts.ts`](../src/lib/decision/rollback-conflicts.ts)
  (`compareRollbackConflicts`, `collectRollbackConflictComparison`)
- Read-only API route: `POST /api/policy/rollback/compare` (`operator` only)
- Version lookup: `getPolicyVersionByNumber` in [`src/lib/storage/policy-store.ts`](../src/lib/storage/policy-store.ts)
- Editor view: **Policy Version History → A/B → Compare rollback conflicts** in
  [`src/components/policy-editor.tsx`](../src/components/policy-editor.tsx)

## Behavior

| Classification | Meaning |
| --- | --- |
| `new` | The candidate revision conflicts with a payment the base revision allows. |
| `resolved` | The base revision conflicts with a payment the candidate revision allows. |
| `changed` | Both revisions conflict, but the reason code or rule ids differ (for example, block vs. require approval). |

- Both revisions are evaluated against **one** in-flight snapshot for the
  authenticated account (`listAuditEntries(userId)`). Submitting entries are
  already excluded because a payment with `stellarTxHash` is not in flight.
- Pending payments are checked against each user's daily usage. An allowed
  payment already added its amount and one tool call to daily usage when the
  decision was taken. Before evaluation, the check subtracts only that
  payment's own amount and one tool call, then the policy engine adds the
  payment once. Prior spending plus the pending payment is compared to the
  candidate cap, so prior spending is kept and the payment is not counted
  twice. Preview and the live rollback route both use this check.
- Conflicts carry only the existing redacted fields: `paymentId`, `ruleIds`,
  `reasonCode`. No destination, domain, memo or amount is returned.
- Results are ordered by `paymentId` so repeated runs are stable.
- A missing/inaccessible revision returns `status: "missing-revisions"` with the
  missing version numbers (HTTP 404 from the route). A successful comparison
  with no differing conflicts returns `status: "ok"` and an empty `conflicts`
  list (HTTP 200). The two cases are never conflated.

## Request example

```http
POST /api/policy/rollback/compare
Content-Type: application/json
Cookie: fortexa_session=...

{ "baseVersion": 2, "candidateVersion": 4 }
```

Response (HTTP 200, when both revisions exist):

```json
{
  "status": "ok",
  "baseVersion": 2,
  "candidateVersion": 4,
  "conflicts": [
    {
      "paymentId": "pay-1",
      "classification": "changed",
      "base": {
        "paymentId": "pay-1",
        "ruleIds": ["PER_TX_CAP_EXCEEDED"],
        "reasonCode": "ROLLBACK_WOULD_REQUIRE_APPROVAL"
      },
      "candidate": {
        "paymentId": "pay-1",
        "ruleIds": ["BLOCKED_TOOL"],
        "reasonCode": "ROLLBACK_WOULD_BLOCK"
      }
    }
  ],
  "counts": { "new": 0, "resolved": 0, "changed": 1 },
  "reasonCounts": {
    "new": { "ROLLBACK_WOULD_BLOCK": 0, "ROLLBACK_WOULD_REQUIRE_APPROVAL": 0 },
    "resolved": { "ROLLBACK_WOULD_BLOCK": 0, "ROLLBACK_WOULD_REQUIRE_APPROVAL": 0 },
    "changed": { "ROLLBACK_WOULD_BLOCK": 1, "ROLLBACK_WOULD_REQUIRE_APPROVAL": 0 }
  }
}
```

Missing revision response (HTTP 404):

```json
{ "status": "missing-revisions", "missingVersions": [99] }
```

## Reproducible example

Save as `scripts/compare-rollback-conflicts-example.ts` and run with
`npx tsx scripts/compare-rollback-conflicts-example.ts`: the base revision sends
an over-cap payment to approval, while the candidate revision blocks its tool.

```ts
import { compareRollbackConflicts } from "@/lib/decision/rollback-conflicts";
import { defaultPolicyConfig } from "@/lib/policy/engine";
import type { AuditEntry, PolicyConfig } from "@/lib/types/domain";

const base: PolicyConfig = {
  ...defaultPolicyConfig,
  allowedHours: undefined,
  perTxCapXLM: 30,
  dailyCapXLM: 10_000,
  allowedTools: ["research-pro", "shadow-shell"],
  blockedTools: [],
};
const candidate: PolicyConfig = { ...base, perTxCapXLM: 1000, blockedTools: ["shadow-shell"] };

const entry: AuditEntry = {
  id: "pay-1",
  timestamp: "2026-09-01T00:00:00.000Z",
  action: {
    id: "act-1",
    name: "Research payment",
    kind: "api_payment",
    target: "research-pro:query",
    domain: "api.safe-research.ai",
    amountXLM: 50,
    tool: "shadow-shell",
  },
  decision: "APPROVE",
  explanation: "approved",
  triggeredPolicies: [],
  riskFindings: [],
  paymentQuote: {
    destination: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    amountXLM: "50",
    asset: "native",
    memo: "fortexa:pay-1",
    network: "testnet",
  },
};

console.log(
  JSON.stringify(
    compareRollbackConflicts({
      baseVersion: 2,
      candidateVersion: 4,
      basePolicy: base,
      candidatePolicy: candidate,
      entries: [entry],
    }),
    null,
    2,
  ),
);
```

Expected output:

```json
{
  "baseVersion": 2,
  "candidateVersion": 4,
  "conflicts": [
    {
      "paymentId": "pay-1",
      "classification": "changed",
      "base": {
        "paymentId": "pay-1",
        "ruleIds": [
          "PER_TX_CAP_EXCEEDED"
        ],
        "reasonCode": "ROLLBACK_WOULD_REQUIRE_APPROVAL"
      },
      "candidate": {
        "paymentId": "pay-1",
        "ruleIds": [
          "BLOCKED_TOOL"
        ],
        "reasonCode": "ROLLBACK_WOULD_BLOCK"
      }
    }
  ],
  "counts": {
    "new": 0,
    "resolved": 0,
    "changed": 1
  },
  "reasonCounts": {
    "new": {
      "ROLLBACK_WOULD_BLOCK": 0,
      "ROLLBACK_WOULD_REQUIRE_APPROVAL": 0
    },
    "resolved": {
      "ROLLBACK_WOULD_BLOCK": 0,
      "ROLLBACK_WOULD_REQUIRE_APPROVAL": 0
    },
    "changed": {
      "ROLLBACK_WOULD_BLOCK": 1,
      "ROLLBACK_WOULD_REQUIRE_APPROVAL": 0
    }
  }
}
```

## Automated coverage

`src/lib/decision/rollback-conflicts.test.ts` and
`src/app/api/policy/rollback/compare/route.test.ts` cover changed approval
requirements, submitted payments, inaccessible versions, account scoping,
redaction, stable ordering, and the missing-revision vs. empty-result distinction.
`src/components/policy-editor.test.tsx` covers the read-only comparison view.
