import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { SpendingComparison } from "@/lib/audit/spending-comparison";

function formatWindow(window: { start: string; end: string }): string {
  return `${window.start} – ${window.end}`;
}

export function SpendingComparisonTable({ comparison }: { comparison: SpendingComparison }) {
  const { windows, rows, hasBaselineActivity, excludedIncomplete, duplicateReferences } = comparison;

  return (
    <Card data-testid="spending-comparison">
      <CardHeader>
        <CardTitle>Spending comparison</CardTitle>
        <p className="text-sm text-[hsl(var(--muted-foreground))]">
          Two equal adjacent UTC windows. Current: {formatWindow(windows.current)}. Baseline:{" "}
          {formatWindow(windows.baseline)}.
        </p>
      </CardHeader>
      <CardContent className="space-y-4">
        {rows.length === 0 ? (
          <p data-testid="spending-comparison-empty" className="text-sm text-[hsl(var(--muted-foreground))]">
            No completed payments in either window.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <caption className="sr-only">
                Completed payment totals per asset for the current and baseline UTC windows, with
                absolute change.
              </caption>
              <thead>
                <tr className="border-b border-[hsl(var(--border))] text-left">
                  <th scope="col" className="px-2 py-2 font-medium">
                    Asset
                  </th>
                  <th scope="col" className="px-2 py-2 font-medium">
                    Current window
                  </th>
                  <th scope="col" className="px-2 py-2 font-medium">
                    Baseline window
                  </th>
                  <th scope="col" className="px-2 py-2 font-medium">
                    Absolute change
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.asset} className="border-b border-[hsl(var(--border))]">
                    <th scope="row" className="px-2 py-2 text-left font-medium">
                      {row.asset === "native" ? "XLM (native)" : row.asset}
                    </th>
                    <td className="px-2 py-2">{row.currentXlm} XLM</td>
                    <td className="px-2 py-2">
                      {row.hasBaseline ? `${row.baselineXlm} XLM` : "No baseline payments"}
                    </td>
                    <td className="px-2 py-2">
                      {row.hasBaseline
                        ? `${row.changeStroops > 0n ? "+" : ""}${row.changeXlm} XLM`
                        : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {!hasBaselineActivity ? (
          <p
            data-testid="empty-baseline"
            className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
          >
            Empty baseline: no completed payments fall in the baseline window, so absolute change is
            not shown yet.
          </p>
        ) : null}

        <ul className="space-y-1 text-xs text-[hsl(var(--muted-foreground))]">
          <li data-testid="excluded-incomplete">
            Excluded incomplete records (allow decisions without a transaction hash):{" "}
            {excludedIncomplete.total} total ({excludedIncomplete.current} current,{" "}
            {excludedIncomplete.baseline} baseline).
          </li>
          <li data-testid="duplicate-references">
            Repeated transaction references counted once: {duplicateReferences.total} skipped (
            {duplicateReferences.current} current, {duplicateReferences.baseline} baseline).
          </li>
        </ul>
      </CardContent>
    </Card>
  );
}
