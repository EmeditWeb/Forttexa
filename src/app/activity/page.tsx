import { cookies } from "next/headers";
import Link from "next/link";

import { ActivityPeriodExport } from "@/components/activity-period-export";
import { ActivityTimeline } from "@/components/activity-timeline";
import { SpendingComparisonTable } from "@/components/spending-comparison";
import { AUTH_COOKIE_KEY, verifySessionToken } from "@/lib/auth/session";
import { isSessionRevoked } from "@/lib/auth/session-revocation";
import {
  ACTION_KINDS, DECISION_TYPES, matchesSummaryCell, parseAuditWindow,
  summarizeDecisions, type DecisionSummaryRow,
} from "@/lib/audit/decision-summary";
import { getSpendingComparison, listAuditEntriesInWindow } from "@/lib/storage/audit-store";
import type { AgentAction, DecisionType } from "@/lib/types/domain";

type Params = { from?: string; to?: string; day?: string; kind?: string; decision?: string };

const KIND_LABELS: Record<AgentAction["kind"], string> = {
  api_payment: "API payment", tool_access: "Tool access",
  transfer: "Transfer", endpoint_call: "Endpoint call",
};
const DECISION_LABELS: Record<DecisionType, string> = {
  APPROVE: "Approved", WARN: "Warned", BLOCK: "Blocked",
  REQUIRE_APPROVAL: "Manual review",
};

function cellHref(window: { from: string; to: string }, row: DecisionSummaryRow, decision: DecisionType): string {
  const params = new URLSearchParams({
    from: window.from, to: window.to, day: row.day, kind: row.kind, decision,
  });
  return `/activity?${params.toString()}`;
}

export default async function ActivityPage({ searchParams }: { searchParams?: Promise<Params> } = {}) {
  const params = (await searchParams) ?? {};
  const window = parseAuditWindow(params.from, params.to);
  const cookieStore = await cookies();
  const sessionToken = cookieStore.get(AUTH_COOKIE_KEY)?.value;
  const session = sessionToken ? verifySessionToken(sessionToken) : null;
  const active = session && !(await isSessionRevoked(session.sid)) ? session : null;
  const entries = active && window ? await listAuditEntriesInWindow(active.userId, window) : [];
  const comparison = active ? await getSpendingComparison(active.userId) : null;
  const rows = window ? summarizeDecisions(entries, window) : [];

  const selectedKind = ACTION_KINDS.find((kind) => kind === params.kind);
  const selectedDecision = DECISION_TYPES.find((decision) => decision === params.decision);
  const selectedDay = window?.days.find((day) => day === params.day);
  const selected = selectedDay && selectedKind && selectedDecision
    ? { day: selectedDay, kind: selectedKind, decision: selectedDecision }
    : null;
  const visible = selected
    ? entries.filter((entry) => matchesSummaryCell(entry, selected.day, selected.kind, selected.decision))
    : entries;

  return (
    <main className="container mx-auto p-4">
      <h1 className="mb-6 text-2xl font-bold">Activity</h1>
      {active ? <ActivityPeriodExport /> : null}
      {comparison ? (
        <section aria-labelledby="spending-comparison-heading" className="mb-8">
          <h2 id="spending-comparison-heading" className="mb-3 text-xl font-semibold">Spending comparison</h2>
          <SpendingComparisonTable comparison={comparison} />
        </section>
      ) : null}
      <section aria-labelledby="activity-summary-heading" className="mb-8">
        <h2 id="activity-summary-heading" className="mb-3 text-xl font-semibold">Decision summary</h2>
        <form action="/activity" method="get" className="mb-4 flex flex-wrap items-end gap-3">
          <label className="text-sm">From UTC day
            <input className="ml-2 rounded border p-2" type="date" name="from" defaultValue={window?.from ?? ""} required />
          </label>
          <label className="text-sm">To UTC day
            <input className="ml-2 rounded border p-2" type="date" name="to" defaultValue={window?.to ?? ""} required />
          </label>
          <button className="rounded border px-3 py-2" type="submit">Show days</button>
        </form>
        {!window ? <p role="alert">Choose valid UTC dates in order, up to 31 days inclusive.</p> : (
          <div className="overflow-x-auto" role="region" aria-label="Decision summary table" tabIndex={0}>
            <table className="min-w-[660px] w-full text-left text-sm">
              <caption className="sr-only">Decision outcomes by UTC day and action kind</caption>
              <thead><tr className="border-b">
                <th scope="col" className="p-2">UTC day</th>
                <th scope="col" className="p-2">Action kind</th>
                {DECISION_TYPES.map((decision) => <th key={decision} scope="col" className="p-2">{DECISION_LABELS[decision]}</th>)}
              </tr></thead>
              <tbody>{rows.map((row) => (
                <tr key={`${row.day}:${row.kind}`} className="border-b">
                  <th scope="row" className="p-2 font-normal">{row.day}</th>
                  <td className="p-2">{KIND_LABELS[row.kind]}</td>
                  {DECISION_TYPES.map((decision) => (
                    <td key={decision} className="p-2">
                      {row.counts[decision] > 0 ? (
                        <Link className="underline focus-visible:outline-2" href={cellHref(window, row, decision)}
                          aria-label={`Show ${row.counts[decision]} ${DECISION_LABELS[decision].toLowerCase()} ${KIND_LABELS[row.kind].toLowerCase()} records for ${row.day}`}>
                          {row.counts[decision]}
                        </Link>
                      ) : 0}
                    </td>
                  ))}
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </section>
      <section aria-labelledby="activity-records-heading">
        <h2 id="activity-records-heading" className="mb-3 text-xl font-semibold">
          {selected ? `${DECISION_LABELS[selected.decision]} ${KIND_LABELS[selected.kind]} records on ${selected.day}` : "Records in this window"}
        </h2>
        {selected && window ? <Link className="mb-4 inline-block underline" href={`/activity?${new URLSearchParams({ from: window.from, to: window.to })}`}>Show all records in this window</Link> : null}
        <ActivityTimeline entries={visible} />
      </section>
    </main>
  );
}
