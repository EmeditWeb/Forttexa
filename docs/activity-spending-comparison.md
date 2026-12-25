# Activity spending comparison

`/activity` compares completed payments across two equal, adjacent UTC windows
and renders an accessible table with absolute changes.

## Contract

- **Server-side, account-scoped aggregation.**
  `getSpendingComparison(userId)` in `src/lib/storage/audit-store.ts` reads that
  user's entries only and aggregates them with `compareSpendingWindows` in
  `src/lib/audit/spending-comparison.ts`.
- **Two equal UTC windows.** The current window is `[end - duration, end)` and
  the baseline window is `[end - 2 × duration, end - duration)`. Window start is
  inclusive and window end is exclusive. The default window length is 7 days.
- **Exact per-asset totals.** Amounts are summed as integer stroops using
  `src/lib/stellar/stroops.ts`, then rendered as 7-decimal XLM strings.
- **Completed payments only.** An allow decision (`APPROVE` or `WARN`) with a
  non-empty `stellarTxHash` counts. Allow decisions that look like payments but
  lack a transaction hash are excluded and reported in
  `excludedIncomplete`.
- **Repeated transaction references.** A repeated `stellarTxHash` (trimmed,
  case-insensitive) is counted once; skipped repeats are reported in
  `duplicateReferences`.
- **Explicit empty baseline.** When the baseline window has no completed
  payments, the table shows `No baseline payments` and an explicit empty
  baseline note instead of a misleading change.

UI: `SpendingComparisonTable` in `src/components/spending-comparison.tsx`
(renders a `<table>` with `<caption>`, column headers and row headers).

## Reproducible example

Save this as `spending-comparison-example.ts` in the repository root and run
`npx tsx spending-comparison-example.ts`:

```ts
import { compareSpendingWindows } from "./src/lib/audit/spending-comparison";

const entry = (id: string, timestamp: string, amountXLM: number, hash: string) => ({
  id,
  timestamp,
  action: {
    id: `action-${id}`,
    name: `Payment ${id}`,
    kind: "api_payment" as const,
    target: "api.example.com",
    domain: "api.example.com",
    amountXLM,
  },
  decision: "APPROVE" as const,
  explanation: "example",
  triggeredPolicies: [],
  riskFindings: [],
  stellarTxHash: hash,
});

const comparison = compareSpendingWindows(
  [
    entry("a", "2026-01-14T01:00:00.000Z", 2, "tx-1"),
    entry("b", "2026-01-14T02:00:00.000Z", 2, "tx-1"),
    entry("c", "2026-01-13T01:00:00.000Z", 1, "tx-2"),
  ],
  { windowDays: 1, end: "2026-01-15T00:00:00.000Z" },
);

console.log({
  current: comparison.rows[0]?.currentXlm,
  baseline: comparison.rows[0]?.baselineXlm,
  change: comparison.rows[0]?.changeXlm,
  duplicates: comparison.duplicateReferences.total,
});
```

Expected output:

```text
{
  current: '2.0000000',
  baseline: '1.0000000',
  change: '1.0000000',
  duplicates: 1
}
```

Automated coverage lives in `src/lib/audit/spending-comparison.test.ts` (window
edges, duplicate references, missing baseline, incomplete records and user
isolation) and `src/app/activity/page.test.ts` (accessible table rendering).
