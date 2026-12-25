import Link from "next/link";

import { DecisionBadge } from "@/components/decision-badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { JourneyEvent, JourneyGap, JourneyStatus, PaymentJourney } from "@/lib/audit/payment-journey";
import { formatAuditTimestamp } from "@/lib/utils/format";

const STATUS_TEXT: Record<JourneyStatus, string> = {
  not_authorized: "Not authorized. This decision did not allow a payment.",
  no_payment: "Allowed. No payment was authorized by this decision.",
  authorized: "Payment authorized. No submission is recorded.",
  submitted: "Submission recorded. Payment is not confirmed.",
  confirmed: "Payment confirmed on the ledger.",
};

const GAP_TEXT: Record<JourneyGap, string> = {
  no_transaction_reference:
    "No transaction hash is stored on this decision. The payment may not have been submitted, or its result was not linked.",
  invalid_transaction_reference: "The transaction reference stored on this decision is not a valid transaction hash.",
  no_submission_record:
    "This decision has a transaction hash, but no submission record is stored for it. Records can expire after the retention period.",
  no_confirmation: "No successful ledger result is stored for this submission.",
};

function EventTime({ timestamp }: { timestamp: string | null }) {
  if (timestamp === null) return <span>Time not recorded</span>;
  const time = formatAuditTimestamp(timestamp);
  return <time dateTime={time.dateTime}>{time.formatted}</time>;
}

function EventBody({ event }: { event: JourneyEvent }) {
  switch (event.type) {
    case "decision":
      return (
        <>
          <div className="flex flex-wrap items-center gap-2 font-medium">
            Decision recorded <DecisionBadge decision={event.decision} />
          </div>
          <p className="break-all font-mono text-xs text-[hsl(var(--muted-foreground))]">{event.entryId}</p>
        </>
      );
    case "authorization":
      return <p className="font-medium">Payment authorized</p>;
    case "submission":
      return (
        <>
          <p className="font-medium">Submission recorded</p>
          <p className="break-all font-mono text-xs text-[hsl(var(--muted-foreground))]">{event.transactionHash}</p>
          {event.recordCount > 1 ? (
            <p className="text-xs text-[hsl(var(--muted-foreground))]">
              {event.recordCount} stored records refer to this one transaction.
            </p>
          ) : null}
          {event.explorerUrl ? (
            <a
              href={event.explorerUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-sm underline underline-offset-4"
            >
              View Testnet transaction <span className="sr-only">(opens in a new tab)</span>
            </a>
          ) : null}
        </>
      );
    case "confirmation":
      return <p className="font-medium">Confirmed in ledger {event.ledger}</p>;
  }
}

export function PaymentJourneyView({ journey }: { journey: PaymentJourney }) {
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="break-words">{journey.actionName}</CardTitle>
          <CardDescription>{journey.amountXLM} XLM requested</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <p className="font-medium" data-journey-status={journey.status}>
            {STATUS_TEXT[journey.status]}
          </p>

          <ol aria-label="Payment journey" className="space-y-4 border-l border-[hsl(var(--border))] pl-4">
            {journey.events.map((event) => (
              <li key={event.id} data-journey-event={event.type} className="space-y-1">
                <p className="text-xs text-[hsl(var(--muted-foreground))]">
                  <EventTime timestamp={event.timestamp} />
                </p>
                <EventBody event={event} />
              </li>
            ))}
          </ol>

          {journey.gaps.length > 0 ? (
            <section aria-labelledby="journey-gaps-title" className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3">
              <h3 id="journey-gaps-title" className="text-sm font-medium">
                Missing records
              </h3>
              <ul className="mt-1 space-y-1 text-sm text-[hsl(var(--muted-foreground))]">
                {journey.gaps.map((gap) => (
                  <li key={gap}>{GAP_TEXT[gap]}</li>
                ))}
              </ul>
            </section>
          ) : null}
        </CardContent>
      </Card>

      {journey.sameAction.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>Other decisions for this action ID</CardTitle>
            <CardDescription className="break-all">
              {journey.actionId}. An action ID can be reused, so these may belong to separate attempts.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="max-h-80 space-y-2 overflow-y-auto text-sm">
              {journey.sameAction.map((related) => (
                <li key={related.entryId} className="flex flex-wrap items-center gap-2">
                  <DecisionBadge decision={related.decision} />
                  <Link
                    href={`/activity/${encodeURIComponent(related.entryId)}`}
                    className="break-all underline underline-offset-4"
                  >
                    <EventTime timestamp={related.timestamp} />
                    <span className="sr-only"> {related.entryId}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
