import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  INTERVAL_COUNTERS,
  MAX_METRIC_INTERVALS,
  type CounterInterval,
  type IntervalCounter,
  type MetricInterval,
} from "@/lib/observability/metric-intervals";
import { formatAuditTimestamp } from "@/lib/utils/format";

const COUNTER_LABELS: Record<IntervalCounter, string> = {
  allow: "Allowed / s",
  deny: "Denied / s",
  submitFailures: "Submit failures / s",
};

function formatRate(perSecond: number) {
  // Do not round real, slow traffic down to something that reads as none.
  return perSecond > 0 && perSecond < 0.01 ? "<0.01" : perSecond.toFixed(2);
}

function describeCounter(interval: CounterInterval) {
  switch (interval.status) {
    case "rate":
      return formatRate(interval.perSecond);
    case "baseline":
      return "New baseline";
    case "reset":
      return "Counter reset";
    case "missing":
      return "No data";
  }
}

const STATUS_TONE: Record<CounterInterval["status"], string> = {
  rate: "text-[hsl(var(--foreground))]",
  baseline: "text-[hsl(var(--muted-foreground))]",
  reset: "text-amber-300",
  missing: "text-red-300",
};

function describeElapsed(interval: MetricInterval) {
  if (interval.missedPolls > 0) {
    return `${interval.missedPolls} missed ${interval.missedPolls === 1 ? "poll" : "polls"}`;
  }
  return interval.elapsedSeconds === null ? "-" : `${interval.elapsedSeconds.toFixed(1)} s`;
}

export function MetricIntervalsTable({ intervals }: { intervals: readonly MetricInterval[] }) {
  const newestFirst = [...intervals].reverse();

  return (
    <Card>
      <CardHeader>
        <CardTitle id="metric-intervals-title">Counter Rates</CardTitle>
        <CardDescription>
          Change per second between polls, using the measured time between snapshots. Last {MAX_METRIC_INTERVALS}{" "}
          intervals.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {newestFirst.length === 0 ? (
          <p className="text-sm text-[hsl(var(--muted-foreground))]">No intervals yet.</p>
        ) : (
          <div
            className="overflow-x-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--ring))]"
            role="region"
            aria-labelledby="metric-intervals-title"
            tabIndex={0}
          >
            <table className="w-full text-left text-sm" data-testid="metric-intervals">
              <caption className="sr-only">
                Per-second change in decision and submission counters, newest interval first. A counter reset means the
                service restarted. No data means the poll failed and traffic is unknown.
              </caption>
              <thead className="text-xs text-[hsl(var(--muted-foreground))]">
                <tr>
                  <th scope="col" className="py-2 pr-4 font-medium">Time</th>
                  <th scope="col" className="py-2 pr-4 font-medium">Elapsed</th>
                  {INTERVAL_COUNTERS.map((counter) => (
                    <th key={counter} scope="col" className="py-2 pr-4 font-medium">
                      {COUNTER_LABELS[counter]}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {newestFirst.map((interval) => {
                  const time = formatAuditTimestamp(interval.atMs);
                  return (
                    <tr key={interval.id} className="border-t border-[hsl(var(--border)/0.5)]">
                      <th scope="row" className="whitespace-nowrap py-2 pr-4 font-normal">
                        <time dateTime={time.dateTime}>{time.timeOnly}</time>
                      </th>
                      <td className="whitespace-nowrap py-2 pr-4">{describeElapsed(interval)}</td>
                      {INTERVAL_COUNTERS.map((counter) => (
                        <td
                          key={counter}
                          className={`whitespace-nowrap py-2 pr-4 ${STATUS_TONE[interval.counters[counter].status]}`}
                        >
                          {describeCounter(interval.counters[counter])}
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
