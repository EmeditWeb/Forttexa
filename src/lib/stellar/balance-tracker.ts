import { parseXlmToStroops, stroopsToXlmString } from "@/lib/stellar/stroops";

/** A successful balance read for one network and linked account. */
export interface BalanceSnapshot {
  network: string;
  account: string;
  /** Exact native balance in stroops, as a decimal integer string. */
  balanceStroops: string;
  /** Server observation time, ISO 8601. */
  observedAt: string;
}

/** The signed change between two consecutive successful reads. */
export interface BalanceChange {
  network: string;
  account: string;
  fromStroops: string;
  toStroops: string;
  /** Signed change in stroops, as a decimal integer string. */
  deltaStroops: string;
  previousObservedAt: string;
  observedAt: string;
  intervalMs: number;
}

/** Raw balance API payload, as it arrives in the browser. */
export interface BalanceRefreshPayload {
  configured?: boolean;
  network?: string;
  publicKey?: string;
  balance?: string;
  balanceStroops?: string;
  observedAt?: string;
  error?: string;
}

export interface BalanceRequestToken {
  requestId: number;
  epoch: number;
}

export type BalanceAcceptResult =
  | { status: "applied"; snapshot: BalanceSnapshot; change: BalanceChange | null }
  | { status: "ignored"; reason: "stale" | "failed" };

/**
 * In-memory coordinator for wallet balance reads.
 *
 * - Baselines are keyed by network and account. A different key resets the
 *   baseline and clears the last change.
 * - Failed reads and reads older than the current baseline are ignored.
 * - `beginRefresh` and `reset` advance tokens, so a late response for an old
 *   account or an older request cannot replace the current baseline.
 * - Nothing is written to browser storage.
 */
export class BalanceRefreshController {
  private baseline: BalanceSnapshot | null = null;
  private lastChange: BalanceChange | null = null;
  private epoch = 0;
  private nextRequestId = 1;
  private activeRequestId: number | null = null;

  beginRefresh(): BalanceRequestToken {
    const token = { requestId: this.nextRequestId, epoch: this.epoch };
    this.nextRequestId += 1;
    this.activeRequestId = token.requestId;
    return token;
  }

  reset(): void {
    this.epoch += 1;
    this.activeRequestId = null;
    this.baseline = null;
    this.lastChange = null;
  }

  getBaseline(): BalanceSnapshot | null {
    return this.baseline;
  }

  getLastChange(): BalanceChange | null {
    return this.lastChange;
  }

  acceptResponse(
    token: BalanceRequestToken,
    payload: BalanceRefreshPayload | null | undefined,
  ): BalanceAcceptResult {
    if (token.epoch !== this.epoch) {
      return { status: "ignored", reason: "stale" };
    }
    if (this.activeRequestId !== null && token.requestId !== this.activeRequestId) {
      return { status: "ignored", reason: "stale" };
    }

    const snapshot = normalizeSuccessfulRead(payload);
    if (!snapshot) {
      return { status: "ignored", reason: "failed" };
    }

    const baseline = this.baseline;
    const sameKey =
      baseline !== null &&
      baseline.network === snapshot.network &&
      baseline.account === snapshot.account;

    if (!sameKey) {
      this.baseline = snapshot;
      this.lastChange = null;
      return { status: "applied", snapshot, change: null };
    }

    const previousMs = Date.parse(baseline.observedAt);
    const currentMs = Date.parse(snapshot.observedAt);
    if (currentMs < previousMs) {
      return { status: "ignored", reason: "stale" };
    }

    const delta = BigInt(snapshot.balanceStroops) - BigInt(baseline.balanceStroops);
    const change: BalanceChange = {
      network: snapshot.network,
      account: snapshot.account,
      fromStroops: baseline.balanceStroops,
      toStroops: snapshot.balanceStroops,
      deltaStroops: delta.toString(),
      previousObservedAt: baseline.observedAt,
      observedAt: snapshot.observedAt,
      intervalMs: currentMs - previousMs,
    };

    this.baseline = snapshot;
    this.lastChange = change;
    return { status: "applied", snapshot, change };
  }
}

function normalizeSuccessfulRead(
  payload: BalanceRefreshPayload | null | undefined,
): BalanceSnapshot | null {
  if (!payload || payload.configured !== true || payload.error) {
    return null;
  }

  const network = typeof payload.network === "string" ? payload.network.trim() : "";
  const account = typeof payload.publicKey === "string" ? payload.publicKey.trim() : "";
  const observedAt = typeof payload.observedAt === "string" ? payload.observedAt : "";
  if (!network || !account || !observedAt) {
    return null;
  }
  if (!Number.isFinite(Date.parse(observedAt))) {
    return null;
  }

  const balanceStroops =
    typeof payload.balanceStroops === "string" && /^\d+$/u.test(payload.balanceStroops)
      ? payload.balanceStroops
      : parseBalanceFromDisplay(payload.balance);
  if (!balanceStroops) {
    return null;
  }

  return { network, account, balanceStroops, observedAt };
}

function parseBalanceFromDisplay(balance: string | undefined): string | null {
  if (typeof balance !== "string") return null;
  const parsed = parseXlmToStroops(balance);
  return parsed.ok ? parsed.stroops.toString() : null;
}

/** Formats a signed stroop delta as XLM with an explicit sign. */
export function formatSignedXlmDelta(deltaStroops: string): string {
  const delta = BigInt(deltaStroops);
  const amount = stroopsToXlmString(delta);
  return delta > 0n ? `+${amount}` : amount;
}

/** Formats a positive stroop amount as canonical XLM. */
export function formatStroopsAsXlm(stroops: string): string {
  return stroopsToXlmString(BigInt(stroops));
}

/** Human-readable observation interval, e.g. "45 seconds". */
export function formatObservationInterval(intervalMs: number): string {
  const safeMs = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 0;
  if (safeMs < 1000) return `${Math.round(safeMs)} ms`;
  const seconds = Math.round(safeMs / 1000);
  if (seconds < 60) return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  const days = Math.floor(hours / 24);
  return `${days} ${days === 1 ? "day" : "days"}`;
}

/** Text for an accessible last-change summary. */
export function describeBalanceChange(change: BalanceChange): string {
  const delta = formatSignedXlmDelta(change.deltaStroops);
  const from = formatStroopsAsXlm(change.fromStroops);
  const to = formatStroopsAsXlm(change.toStroops);
  const interval = formatObservationInterval(change.intervalMs);
  return `Last change: ${delta} XLM (from ${from} XLM to ${to} XLM) over ${interval}.`;
}
