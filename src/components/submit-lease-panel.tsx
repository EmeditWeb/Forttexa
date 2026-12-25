"use client";

import { useEffect, useState } from "react";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  fetchSubmitLeaseSummary,
  type SubmitLeaseSummary,
} from "@/lib/ops/lease-summary";

type PanelStatus = "loading" | "ready" | "unavailable";

function LeaseCount({
  label,
  value,
  testId,
  hint,
}: {
  label: string;
  value: number;
  testId: string;
  hint: string;
}) {
  return (
    <div
      className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.15)] p-3"
      data-testid={`submit-lease-${testId}-tile`}
    >
      <div className="text-xs uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
        {label}
      </div>
      <div className="mt-1 text-2xl font-semibold" data-testid={`submit-lease-${testId}`}>
        {value}
      </div>
      <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">{hint}</p>
    </div>
  );
}

/**
 * Read-only view of unresolved submission leases. The panel only ever asks the
 * server for aggregate counts, so a compromised client cannot use it to read
 * individual lease records.
 */
export function SubmitLeasePanel() {
  const [summary, setSummary] = useState<SubmitLeaseSummary | null>(null);
  const [status, setStatus] = useState<PanelStatus>("loading");
  const [refreshToken, setRefreshToken] = useState(0);

  useEffect(() => {
    let cancelled = false;

    fetchSubmitLeaseSummary((input, init) => fetch(input, init))
      .then((result) => {
        if (cancelled) {
          return;
        }

        if (result) {
          setSummary(result);
          setStatus("ready");
        } else {
          setSummary(null);
          setStatus("unavailable");
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSummary(null);
          setStatus("unavailable");
        }
      });

    return () => {
      cancelled = true;
    };
  }, [refreshToken]);

  return (
    <Card data-testid="submit-lease-panel">
      <CardHeader className="flex-row items-start justify-between gap-3">
        <div>
          <CardDescription>Unresolved submit leases</CardDescription>
          <CardTitle className="text-lg">In-flight submissions</CardTitle>
        </div>
        <button
          type="button"
          onClick={() => {
            setStatus("loading");
            setRefreshToken((current) => current + 1);
          }}
          data-testid="submit-lease-refresh"
          className="rounded-md border border-[hsl(var(--border))] px-3 py-1 text-xs text-white"
        >
          Refresh
        </button>
      </CardHeader>
      <CardContent className="space-y-3">
        {status === "unavailable" ? (
          <p className="text-sm text-red-300" data-testid="submit-lease-unavailable">
            Lease counts unavailable.
          </p>
        ) : null}

        {status === "loading" && !summary ? (
          <p className="text-sm text-[hsl(var(--muted-foreground))]" data-testid="submit-lease-loading">
            Loading lease counts…
          </p>
        ) : null}

        {summary ? (
          <div className="grid gap-3 sm:grid-cols-3" data-testid="submit-lease-counts">
            <LeaseCount
              label="Active"
              value={summary.active}
              testId="active"
              hint="Lease still live"
            />
            <LeaseCount
              label="Expired"
              value={summary.expired}
              testId="expired"
              hint="Lease lapsed, claim unresolved"
            />
            <LeaseCount
              label="Unknown expiry"
              value={summary.unknownExpiry}
              testId="unknown-expiry"
              hint="No usable lease timestamp"
            />
            <p className="text-xs text-[hsl(var(--muted-foreground))] sm:col-span-3">
              Collected:{" "}
              <time dateTime={summary.collectedAt}>{summary.collectedAt}</time>
              {status === "loading" ? " · Refreshing…" : ""}
            </p>
          </div>
        ) : null}

        <p className="text-xs text-[hsl(var(--muted-foreground))]">
          Aggregate counts only — no keys, payloads, or individual leases are returned.
        </p>
      </CardContent>
    </Card>
  );
}
