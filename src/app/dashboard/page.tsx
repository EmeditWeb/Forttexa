import Link from "next/link";
import { Shield, AlertTriangle, BadgeCheck, Wallet } from "lucide-react";
import { cookies } from "next/headers";

import { ActivityTimeline } from "@/components/activity-timeline";
import { DashboardActions } from "@/components/dashboard-actions";
import { WalletStatusCard } from "@/components/wallet-status-card";
import { StatCard } from "@/components/ui/stat-card";
import { AUTH_COOKIE_KEY, verifySessionToken } from "@/lib/auth/session";
import {
  buildDashboardPolicySummary,
  type DashboardPolicySummary,
} from "@/lib/dashboard/policy-summary";
import { demoScenarios } from "@/lib/scenarios/seed";
import { getDailyUsage, listAuditEntries } from "@/lib/storage/audit-store";
import { getPolicyConfig } from "@/lib/storage/policy-store";

const UNAVAILABLE_SUMMARY: DashboardPolicySummary = {
  status: "unavailable",
  reason: "Policy summary unavailable.",
};

async function readDashboardPolicySummary(
  userId: string,
): Promise<DashboardPolicySummary> {
  try {
    const [policyState, usage] = await Promise.all([
      getPolicyConfig(),
      getDailyUsage(userId),
    ]);
    return buildDashboardPolicySummary({
      policy: policyState.policy,
      usage,
      policyVersion: policyState.version,
    });
  } catch {
    return UNAVAILABLE_SUMMARY;
  }
}

export default async function DashboardPage() {
  const cookieStore = await cookies();
  const sessionToken = cookieStore.get(AUTH_COOKIE_KEY)?.value;
  const session = sessionToken ? verifySessionToken(sessionToken) : null;
  const userId = session?.userId;
  const [summaryResult, entriesResult] = await Promise.allSettled([
    userId ? readDashboardPolicySummary(userId) : Promise.resolve(UNAVAILABLE_SUMMARY),
    userId ? listAuditEntries(userId) : Promise.resolve([]),
  ]);
  const summary =
    summaryResult.status === "fulfilled" ? summaryResult.value : UNAVAILABLE_SUMMARY;
  const entries = entriesResult.status === "fulfilled" ? entriesResult.value : [];

  return (
    <div className="mx-auto max-w-6xl space-y-8">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-sm text-[hsl(var(--muted-foreground))]">
            Policy posture, wallet status, and recent activity at a glance.
          </p>
        </div>
      </div>

      <WalletStatusCard compact />

      {/* Payment and policy actions render only once /api/health reports ready. */}
      <DashboardActions />

      <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {summary.status === "available" ? (
          <>
            <StatCard
              label="Policy version"
              value={`v${summary.policyVersion}`}
              sub="Active policy"
              icon={Shield}
            />
            <StatCard
              label="Payment remaining"
              value={`${summary.paymentRemainingXLM} XLM`}
              sub={
                summary.paymentStatus === "at_limit"
                  ? "Daily payment cap reached"
                  : summary.paymentStatus === "over_limit"
                    ? "Daily payment cap exceeded"
                    : "Remaining under the active daily cap"
              }
              icon={Wallet}
            />
            <StatCard
              label="Tool calls remaining"
              value={`${summary.toolCallsRemaining}`}
              sub={
                summary.toolCallsStatus === "at_limit"
                  ? "Daily tool-call cap reached"
                  : summary.toolCallsStatus === "over_limit"
                    ? "Daily tool-call cap exceeded"
                    : "Remaining under the active tool-call cap"
              }
              icon={BadgeCheck}
            />
            <StatCard
              label="Risk threshold"
              value={`${summary.riskThreshold}`}
              sub="Live manual approval trigger"
              icon={AlertTriangle}
            />
          </>
        ) : (
          <>
            {["Policy version", "Payment remaining", "Tool calls remaining", "Risk threshold"].map(
              (label) => (
                <StatCard
                  key={label}
                  label={label}
                  value="Unavailable"
                  sub={summary.reason}
                  icon={label === "Risk threshold" ? AlertTriangle : Shield}
                />
              ),
            )}
          </>
        )}
        <StatCard
          label="Scenarios"
          value={`${demoScenarios.length}`}
          sub="Curated demo journeys"
          icon={BadgeCheck}
        />
        <StatCard
          label="Network"
          value="Testnet"
          sub="Wallet-native XDR path"
          icon={Wallet}
        />
      </section>

      <section>
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold">Recent activity</h2>
          <Link href="/settings?tab=activity" className="text-sm text-[hsl(var(--accent))] hover:underline">
            View all
          </Link>
        </div>
        <ActivityTimeline entries={entries} compact />
      </section>
    </div>
  );
}
