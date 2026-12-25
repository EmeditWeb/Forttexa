"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  detectFreighterAccount,
  type FreighterAccountDetection,
} from "@/lib/auth/freighter";

const STELLAR_PUBLIC_KEY = /^G[A-Z2-7]{55}$/u;

export type WalletReconciliationStatus =
  | "checking"
  | "matching"
  | "mismatch"
  | "disconnected"
  | "unavailable";

export type ReconciledWalletData = {
  configured: boolean;
  userId?: string;
  source?: "external";
  provider?: string;
  publicKey?: string;
  balance?: string;
  message?: string;
  error?: string;
  network?: string;
};

export type ReconciledBalance = {
  /** Account this balance request was associated with. */
  account: string;
  data: ReconciledWalletData;
};

export type WalletReconciliation = {
  status: WalletReconciliationStatus;
  linkedAccount: string | null;
  detectedAccount: string | null;
  balance: ReconciledBalance | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
};

export function normalizeWalletAccount(value: string | null | undefined): string | null {
  const normalized = value?.trim().toUpperCase() ?? "";
  return STELLAR_PUBLIC_KEY.test(normalized) ? normalized : null;
}

export function resolveReconciliationStatus(input: {
  linkedAccount: string | null;
  detectedAccount: string | null;
  unavailable?: boolean;
}): WalletReconciliationStatus {
  if (input.unavailable) {
    return "unavailable";
  }
  if (!input.detectedAccount) {
    return "disconnected";
  }
  if (input.linkedAccount && input.detectedAccount === input.linkedAccount) {
    return "matching";
  }
  return "mismatch";
}

/**
 * Reconciles the linked session wallet with the account selected in Freighter.
 *
 * Account detection is read-only (`getAddress` only). Each balance request is
 * tied to the detected account and a monotonically increasing request id, so a
 * late or out-of-order response can never attach a balance to another account.
 * The hook rechecks on page focus and on manual refresh, and removes every
 * listener on unmount.
 */
export function useWalletReconciliation(options: {
  linkedAccount: string | null | undefined;
  /** Optional detected-account override; skips Freighter access when set. */
  detectedAccount?: string | null;
}): WalletReconciliation {
  const linkedAccount = normalizeWalletAccount(options.linkedAccount);
  const override = options.detectedAccount;

  const [status, setStatus] = useState<WalletReconciliationStatus>("checking");
  const [detectedAccount, setDetectedAccount] = useState<string | null>(null);
  const [balance, setBalance] = useState<ReconciledBalance | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeRef = useRef(true);
  const runRef = useRef(0);
  const balanceSeqRef = useRef(0);

  const reconcile = useCallback(async () => {
    const runId = ++runRef.current;
    // Any in-flight balance request from an earlier check is now stale.
    balanceSeqRef.current += 1;

    if (!activeRef.current || runId !== runRef.current) {
      return;
    }

    setBalance(null);
    setStatus("checking");
    setError(null);
    setLoading(true);

    let detection: FreighterAccountDetection;
    if (override !== undefined) {
      const account = normalizeWalletAccount(override);
      detection = account
        ? { status: "connected", account }
        : { status: "disconnected" };
    } else {
      detection = await detectFreighterAccount();
    }

    if (!activeRef.current || runId !== runRef.current) {
      return;
    }

    if (detection.status === "unavailable") {
      setStatus("unavailable");
      setDetectedAccount(null);
      setBalance(null);
      setError(detection.message);
      setLoading(false);
      return;
    }

    if (detection.status === "disconnected") {
      setStatus("disconnected");
      setDetectedAccount(null);
      setBalance(null);
      setLoading(false);
      return;
    }

    const account = detection.account;
    setDetectedAccount(account);

    const nextStatus = resolveReconciliationStatus({
      linkedAccount,
      detectedAccount: account,
    });
    setStatus(nextStatus);

    if (nextStatus !== "matching") {
      // Do not request or show a balance for an unlinked/mismatched account.
      setBalance(null);
      setLoading(false);
      return;
    }

    const balanceRequestId = ++balanceSeqRef.current;

    try {
      const response = await fetch("/api/stellar/balance", { cache: "no-store" });
      const payload = (await response.json()) as ReconciledWalletData;

      if (
        !activeRef.current ||
        runId !== runRef.current ||
        balanceRequestId !== balanceSeqRef.current
      ) {
        return;
      }

      const payloadAccount = normalizeWalletAccount(payload.publicKey);
      if (!response.ok || payload.error || !payloadAccount || payloadAccount !== account) {
        // The endpoint returned another account's balance. Never misattribute it.
        setBalance(null);
        return;
      }
      if (payloadAccount && linkedAccount && payloadAccount !== linkedAccount) {
        setBalance(null);
        return;
      }

      setBalance({ account, data: payload });
    } catch {
      if (
        activeRef.current &&
        runId === runRef.current &&
        balanceRequestId === balanceSeqRef.current
      ) {
        setBalance(null);
      }
    } finally {
      if (
        activeRef.current &&
        runId === runRef.current &&
        balanceRequestId === balanceSeqRef.current
      ) {
        setLoading(false);
      }
    }
  }, [linkedAccount, override]);

  useEffect(() => {
    activeRef.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reconcile once on mount and whenever the linked wallet changes
    void reconcile();

    const onFocus = () => {
      void reconcile();
    };

    if (typeof window !== "undefined") {
      window.addEventListener("focus", onFocus);
    }

    return () => {
      activeRef.current = false;
      runRef.current += 1;
      balanceSeqRef.current += 1;
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", onFocus);
      }
    };
  }, [reconcile]);

  return {
    status,
    linkedAccount,
    detectedAccount,
    balance,
    loading,
    error,
    refresh: reconcile,
  };
}
