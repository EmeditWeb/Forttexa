"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Check, Copy, RefreshCw, Wallet } from "lucide-react";

import { Button } from "@/components/ui/button";
import { resolveWalletCardState, type WalletCardState } from "@/lib/auth/session-wallet";
import { useAuthSession } from "@/lib/auth/use-auth-session";
import {
  BalanceRefreshController,
  describeBalanceChange,
  formatStroopsAsXlm,
  type BalanceChange,
} from "@/lib/stellar/balance-tracker";
import {
  HorizonErrorCategory,
  classifyHorizonError,
  getHorizonRecoveryPlan,
  retryHorizonRead,
  type HorizonRecoveryPlan,
} from "@/lib/utils/horizonErrors";
import { truncateMiddle } from "@/lib/utils/format";
import { cn } from "@/lib/utils/cn";

type WalletData = {
  configured: boolean;
  userId?: string;
  source?: "external";
  provider?: string;
  publicKey?: string;
  balance?: string;
  balanceStroops?: string;
  observedAt?: string;
  message?: string;
  error?: string;
  errorCategory?: HorizonErrorCategory;
  retryAfterSeconds?: number;
  retryable?: boolean;
  network?: string;
};

/** Accessible summary of the last successful balance change. */
function BalanceChangeSummary({ change }: { change: BalanceChange | null }) {
  if (!change) return null;
  const delta = BigInt(change.deltaStroops);
  return (
    <p
      role="status"
      aria-live="polite"
      data-testid="wallet-balance-change"
      data-delta-stroops={change.deltaStroops}
      className={cn(
        "mt-2 text-xs",
        delta > 0n
          ? "text-emerald-300"
          : delta < 0n
            ? "text-rose-300"
            : "text-[hsl(var(--muted-foreground))]",
      )}
    >
      {describeBalanceChange(change)}
    </p>
  );
}

type WalletBalanceError = Error & {
  horizonCategory?: HorizonErrorCategory;
  retryAfterSeconds?: number;
};

/** Read the account currently selected in Freighter without prompting for access. */
async function readConnectedAccount(): Promise<string | null> {
  try {
    const { getAddress } = await import("@stellar/freighter-api");
    const result = await getAddress();
    return result.address ? result.address : null;
  } catch {
    return null;
  }
}

export type CopyState = "idle" | "copied" | "failed";

type ClipboardLike = Pick<Clipboard, "writeText">;

/**
 * Write text to the clipboard and report the outcome. Resolves to "copied" only
 * after the clipboard write itself resolves; a missing Clipboard API, a denied
 * permission or any other rejection resolves to "failed".
 */
export async function copyTextToClipboard(
  text: string,
  clipboard: ClipboardLike | undefined = typeof navigator === "undefined" ? undefined : navigator.clipboard,
): Promise<Exclude<CopyState, "idle">> {
  if (!clipboard || typeof clipboard.writeText !== "function") return "failed";
  try {
    await clipboard.writeText(text);
    return "copied";
  } catch {
    return "failed";
  }
}

export const COPY_FAILED_MESSAGE =
  "Couldn't copy to the clipboard. Select the full address below and copy it manually.";

/** Map a thrown wallet balance error to a normalized Horizon category. */
export function walletBalanceErrorCategory(error: unknown): HorizonErrorCategory {
  const tagged = error as { horizonCategory?: HorizonErrorCategory } | null;
  if (tagged?.horizonCategory) return tagged.horizonCategory;
  return classifyHorizonError(error);
}

/** Read the balance endpoint once, tagging failures with their recovery category. */
async function fetchWalletBalance(signal?: AbortSignal): Promise<WalletData> {
  const response = await fetch("/api/stellar/balance", { cache: "no-store", signal });
  const payload = (await response.json().catch(() => ({}))) as WalletData;
  if (!response.ok || payload.error) {
    const fallbackMessage = payload.error ?? `Balance request failed (${response.status}).`;
    const category =
      payload.errorCategory ??
      classifyHorizonError(
        Object.assign(new Error(fallbackMessage), { status: response.status }),
      );
    const error = new Error(fallbackMessage) as WalletBalanceError;
    error.horizonCategory = category;
    error.retryAfterSeconds = payload.retryAfterSeconds;
    throw error;
  }
  return payload;
}

export function PublicKeyField({
  publicKey,
  copyState,
  onCopy,
}: {
  publicKey: string;
  copyState: CopyState;
  onCopy?: () => void;
}) {
  const copied = copyState === "copied";
  const failed = copyState === "failed";

  return (
    <div className="rounded-xl bg-[hsl(var(--muted)/0.4)] p-4" data-testid="public-key-field" data-copy-state={copyState}>
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] uppercase tracking-wider text-[hsl(var(--muted-foreground))]">Public key</p>
        <button
          type="button"
          onClick={onCopy}
          data-action="copy-public-key"
          aria-label={
            copied
              ? "Wallet public key copied"
              : failed
                ? "Copy failed. Try copying the wallet public key again"
                : "Copy wallet public key to clipboard"
          }
          aria-describedby={failed ? "wallet-public-key-copy-error" : undefined}
          className="inline-flex h-6 items-center gap-1 rounded-md border border-transparent px-2 text-[10px] font-medium uppercase tracking-wider text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--border))] hover:bg-[hsl(var(--background))] hover:text-[hsl(var(--foreground))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--ring))] focus-visible:ring-offset-2 focus-visible:ring-offset-[hsl(var(--background))]"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3" aria-hidden="true" />
              Copied
            </>
          ) : failed ? (
            <>
              <Copy className="h-3 w-3" aria-hidden="true" />
              Retry
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" aria-hidden="true" />
              Copy
            </>
          )}
        </button>
      </div>
      {failed ? (
        <>
          <p
            id="wallet-public-key-copy-error"
            role="alert"
            className="mt-2 rounded-md border border-rose-500/30 bg-rose-500/10 px-2 py-1.5 text-xs text-rose-200"
          >
            {COPY_FAILED_MESSAGE}
          </p>
          <p
            data-testid="public-key-full"
            aria-label="Full wallet public key"
            className="mt-2 select-all break-all font-mono text-xs"
          >
            {publicKey}
          </p>
        </>
      ) : (
        <p className="mt-1 font-mono text-xs" title={publicKey}>
          {truncateMiddle(publicKey, 14, 14)}
        </p>
      )}
      <span className="sr-only" aria-live="polite">
        {copied ? "Wallet public key copied to clipboard." : ""}
      </span>
    </div>
  );
}

const STATUS_MESSAGES: Record<WalletCardState["status"], string> = {
  signed_out: "Signed out. Sign in with Freighter to bind your session wallet.",
  unbound: "No wallet is bound to this session. Sign in with Freighter to enable wallet actions.",
  not_connected: "Connect Freighter with your session wallet to enable wallet actions.",
  mismatch:
    "The connected Freighter account is not the wallet bound to this session. Pay and policy actions are disabled.",
  match: "Connected account matches the session wallet.",
};

export function WalletActionsPanel({
  state,
  revoking = false,
  onPay,
  onEditPolicy,
  onRevoke,
}: {
  state: WalletCardState;
  revoking?: boolean;
  onPay?: () => void;
  onEditPolicy?: () => void;
  onRevoke?: () => void;
}) {
  const tone =
    state.status === "mismatch"
      ? "border-rose-500/30 bg-rose-500/10 text-rose-200"
      : state.status === "match"
        ? "border-emerald-500/25 bg-emerald-500/8 text-emerald-200"
        : "border-amber-500/20 bg-amber-500/5 text-amber-200/90";

  return (
    <div data-testid="wallet-actions" data-status={state.status} className="mt-4 space-y-3">
      <p role={state.status === "mismatch" ? "alert" : undefined} className={cn("rounded-xl border px-4 py-3 text-sm", tone)}>
        {STATUS_MESSAGES[state.status]}
        {state.status === "mismatch" && state.connectedAccount && state.sessionWallet ? (
          <span className="mt-1 block font-mono text-xs">
            Connected {truncateMiddle(state.connectedAccount, 6, 6)} · Session {truncateMiddle(state.sessionWallet, 6, 6)}
          </span>
        ) : null}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" data-action="pay" onClick={onPay} disabled={!state.canPay}>
          Pay
        </Button>
        <Button size="sm" variant="outline" data-action="policy" onClick={onEditPolicy} disabled={!state.canEditPolicy}>
          Edit policy
        </Button>
        {state.status !== "signed_out" ? (
          <Button size="sm" variant="danger" data-action="revoke" onClick={onRevoke} disabled={revoking}>
            {revoking ? "Revoking…" : "Revoke wallet"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

type LastObservation = {
  data: WalletData;
  observedAt: string;
};

type CurrentError = {
  category: HorizonErrorCategory;
  plan: HorizonRecoveryPlan;
  message: string;
};

function errorRetryAfterSeconds(error: unknown): number | undefined {
  const value = (error as { retryAfterSeconds?: number } | null)?.retryAfterSeconds;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function errorMessage(error: unknown, category: HorizonErrorCategory): string {
  if (error instanceof Error && error.message) return error.message;
  return getHorizonRecoveryPlan(category).title;
}

export function WalletStatusCard({
  compact = false,
  connectedAccount: connectedAccountOverride,
}: {
  compact?: boolean;
  /** Connected wallet account; read from Freighter when not provided. */
  connectedAccount?: string | null;
}) {
  const router = useRouter();
  const session = useAuthSession();
  const [detectedAccount, setDetectedAccount] = useState<string | null>(null);
  const [revoked, setRevoked] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [walletData, setData] = useState<WalletData | null>(null);
  const [savedObservation, setLastObservation] = useState<LastObservation | null>(null);

  function matchesSession(value: WalletData): boolean {
    return !revoked && !session.loading && session.authenticated &&
      Boolean(session.userId) && value.userId === session.userId &&
      (!session.wallet || !value.publicKey || value.publicKey === session.wallet);
  }

  const data = walletData && matchesSession(walletData) ? walletData : null;
  const lastObservation = savedObservation && matchesSession(savedObservation.data) &&
    savedObservation.data.publicKey && savedObservation.data.publicKey === data?.publicKey
    ? savedObservation : null;
  const [currentError, setCurrentError] = useState<CurrentError | null>(null);
  const [loading, setLoading] = useState(false);
  const [copyState, setCopyState] = useState<CopyState>("idle");
  const [balanceChange, setBalanceChange] = useState<BalanceChange | null>(null);
  const copyResetTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryAbortRef = useRef<AbortController | null>(null);
  const balanceController = useRef<BalanceRefreshController>(new BalanceRefreshController());

  const connectedAccount = connectedAccountOverride === undefined ? detectedAccount : connectedAccountOverride;
  const linkedAccountKey = `${session.wallet ?? ""}|${connectedAccount ?? ""}`;

  // Reset the in-memory baseline whenever the linked account or session wallet
  // changes. This also invalidates any refresh that is still in flight.
  useEffect(() => {
    balanceController.current?.reset();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- clears the change summary when the baseline resets
    setBalanceChange(null);
  }, [linkedAccountKey]);

  const recordFailure = (error: unknown, category: HorizonErrorCategory) => {
    const plan = getHorizonRecoveryPlan(category, {
      retryAfterSeconds: errorRetryAfterSeconds(error),
    });
    setCurrentError({
      category,
      plan,
      message: errorMessage(error, category),
    });
  };

  const recordSuccess = (payload: WalletData) => {
    setData(payload);
    setLastObservation({ data: payload, observedAt: new Date().toISOString() });
    setCurrentError(null);
  };

  useEffect(() => {
    let isActive = true;
    retryAbortRef.current?.abort();
    const controller = new AbortController();
    retryAbortRef.current = controller;

    const loadWallet = async () => {
      const token = balanceController.current!.beginRefresh();
      setLoading(true);
      setCurrentError(null);
      const result = await retryHorizonRead({
        signal: controller.signal,
        attempt: (_attempt, signal) => fetchWalletBalance(signal),
        classifyError: walletBalanceErrorCategory,
      });
      if (!isActive || controller.signal.aborted) return;
      if (result.ok) {
        const balanceResult = balanceController.current!.acceptResponse(token, result.value);
        if (balanceResult.status === "applied") {
          setBalanceChange(balanceController.current!.getLastChange());
        }
        recordSuccess(result.value);
      } else if (!result.cancelled) {
        recordFailure(result.error, result.category);
      }
      if (isActive) setLoading(false);
    };

    void loadWallet();

    if (connectedAccountOverride === undefined) {
      void readConnectedAccount().then((account) => {
        if (isActive) setDetectedAccount(account);
      });
    }

    return () => {
      isActive = false;
      controller.abort();
      retryAbortRef.current?.abort();
      if (copyResetTimeout.current) {
        clearTimeout(copyResetTimeout.current);
      }
    };
    // Account or session wallet changes cancel the in-flight read and its retries.
  }, [connectedAccountOverride, linkedAccountKey]);

  // Recover automatically when the browser comes back online after an offline error.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleOnline = () => {
      if (currentError?.category === HorizonErrorCategory.OFFLINE) {
        void handleRefresh();
      }
    };
    window.addEventListener("online", handleOnline);
    return () => window.removeEventListener("online", handleOnline);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refresh closes over the current error state
  }, [currentError]);

  const walletState = resolveWalletCardState({
    authenticated: session.authenticated,
    revoked,
    role: session.role,
    sessionWallet: session.wallet,
    connectedAccount,
  });

  async function handleRevoke() {
    setRevoking(true);
    try {
      const response = await fetch("/api/auth/wallet/revoke", { method: "DELETE" });
      if (response.ok) {
        retryAbortRef.current?.abort();
        setLoading(false);
        setRevoked(true);
        balanceController.current?.reset();
        setBalanceChange(null);
        setData(null);
        setLastObservation(null);
        setCurrentError(null);
        setDetectedAccount(null);
      }
    } finally {
      setRevoking(false);
    }
  }

  async function handleRefresh() {
    retryAbortRef.current?.abort();
    const controller = new AbortController();
    retryAbortRef.current = controller;
    const token = balanceController.current!.beginRefresh();
    setLoading(true);
    try {
      const result = await retryHorizonRead({
        signal: controller.signal,
        attempt: (_attempt, signal) => fetchWalletBalance(signal),
        classifyError: walletBalanceErrorCategory,
      });
      if (controller.signal.aborted) return;
      if (result.ok) {
        const balanceResult = balanceController.current!.acceptResponse(token, result.value);
        if (balanceResult.status === "applied") {
          setBalanceChange(balanceController.current!.getLastChange());
        }
        recordSuccess(result.value);
      } else if (!result.cancelled) {
        recordFailure(result.error, result.category);
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  async function copyPublicKey() {
    if (!data?.publicKey) return;
    if (copyResetTimeout.current) {
      clearTimeout(copyResetTimeout.current);
      copyResetTimeout.current = null;
    }
    const result = await copyTextToClipboard(data.publicKey);
    setCopyState(result);
    // Success feedback is transient; a failure stays visible so the operator can
    // copy the full address manually.
    if (result === "copied") {
      copyResetTimeout.current = setTimeout(() => setCopyState("idle"), 2000);
    }
  }

  const errorBanner = currentError ? (
    <div
      role="alert"
      data-testid="wallet-refresh-error"
      data-error-category={currentError.category}
      data-recovery-action={currentError.plan.action}
      className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-100"
    >
      <p className="font-medium">{currentError.plan.title}</p>
      <p className="mt-1 text-xs text-rose-100/90">{currentError.plan.guidance}</p>
      <p className="mt-1 text-xs text-rose-100/70">{currentError.message}</p>
      {currentError.plan.retryEligible ? (
        <div className="mt-2">
          <Button
            size="sm"
            variant="outline"
            data-testid="wallet-retry-button"
            onClick={() => void handleRefresh()}
            disabled={loading}
          >
            {currentError.plan.label}
          </Button>
        </div>
      ) : null}
    </div>
  ) : null;

  const lastObservationBanner = lastObservation ? (
    <div
      data-testid="wallet-last-observation"
      className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.25)] px-4 py-3 text-xs"
    >
      <p className="text-[hsl(var(--muted-foreground))]">
        Last successful balance observation
        {currentError ? " (kept while the current error is unresolved)" : ""}
      </p>
      <p className="mt-1 text-sm font-medium">
        {lastObservation.data.balance ?? "—"} XLM
      </p>
      <p className="mt-1 text-[hsl(var(--muted-foreground))]">
        Observed <time dateTime={lastObservation.observedAt}>{lastObservation.observedAt}</time>
      </p>
    </div>
  ) : null;

  if (compact) {
    return (
      <div className="space-y-2">
        <div className="surface-elevated flex items-center justify-between gap-4 p-5">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[hsl(var(--accent)/0.1)]">
              <Wallet className="h-5 w-5 text-[hsl(var(--accent))]" />
            </div>
            <div>
              <p className="text-xs uppercase tracking-wider text-[hsl(var(--muted-foreground))]">Session wallet</p>
              {data?.publicKey && walletState.status !== "signed_out" ? (
                <p className="font-mono text-sm">{truncateMiddle(data.publicKey, 8, 8)}</p>
              ) : (
                <p className="text-sm text-[hsl(var(--muted-foreground))]">Not linked</p>
              )}
            </div>
          </div>
          <div className="text-right">
            <p className="text-xs text-[hsl(var(--muted-foreground))]">Balance</p>
            <p className="text-lg font-semibold">{data?.balance ?? "—"} <span className="text-sm font-normal text-[hsl(var(--muted-foreground))]">XLM</span></p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={handleRefresh}
            disabled={loading}
            aria-label={loading ? "Refreshing wallet…" : "Refresh wallet balance"}
            className="shrink-0"
          >
            <RefreshCw aria-hidden="true" className={cn("h-4 w-4", loading && "animate-spin")} />
          </Button>
        </div>
        <BalanceChangeSummary change={balanceChange} />
        {errorBanner}
      </div>
    );
  }

  return (
    <div className="surface-elevated space-y-3 p-6">
      <div className="flex items-center justify-between">
        <div>
          <p className="text-xs uppercase tracking-wider text-[hsl(var(--muted-foreground))]">Wallet layer</p>
          <p className="text-lg font-semibold">Agent wallet</p>
        </div>
        <Button variant="outline" size="sm" onClick={handleRefresh} disabled={loading}>
          <RefreshCw aria-hidden="true" className={cn("mr-2 h-3.5 w-3.5", loading && "animate-spin")} />
          Refresh
        </Button>
      </div>

      {data?.publicKey && walletState.status !== "signed_out" ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <PublicKeyField publicKey={data.publicKey} copyState={copyState} onCopy={() => void copyPublicKey()} />
          <div className="rounded-xl bg-[hsl(var(--muted)/0.4)] p-4">
            <p className="text-[10px] uppercase tracking-wider text-[hsl(var(--muted-foreground))]">Balance</p>
            <p className="mt-1 text-xl font-semibold">{data.balance ?? "0"} <span className="text-sm font-normal">XLM</span></p>
            {data.balanceStroops ? (
              <p className="mt-1 font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
                {formatStroopsAsXlm(data.balanceStroops)} XLM exact
              </p>
            ) : null}
          </div>
          {balanceChange ? (
            <div className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.25)] p-4 sm:col-span-2">
              <p className="text-[10px] uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
                Last change
              </p>
              <BalanceChangeSummary change={balanceChange} />
            </div>
          ) : null}
          {data.network ? (
            <p className="text-xs text-[hsl(var(--muted-foreground))] sm:col-span-2">Network: {data.network}</p>
          ) : null}
        </div>
      ) : !errorBanner ? (
        <p className="rounded-xl border border-amber-500/20 bg-amber-500/5 px-4 py-3 text-sm text-amber-200/90">
          {data?.error ?? data?.message ?? "No wallet linked. Sign in with Freighter to bind your session wallet."}
        </p>
      ) : null}

      {errorBanner}
      {lastObservationBanner}

      <WalletActionsPanel
        state={walletState}
        revoking={revoking}
        onPay={() => router.push("/console")}
        onEditPolicy={() => router.push("/settings?tab=policies")}
        onRevoke={() => void handleRevoke()}
      />
    </div>
  );
}
