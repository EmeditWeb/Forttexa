export type QuoteFreshness = "fresh" | "expired" | "invalid";

export interface ActiveQuoteBuild {
  /** Monotonic id for this build; older ids are superseded. */
  id: number;
  decisionId: string;
  xdr: string;
  sourcePublicKey: string;
  networkPassphrase: string;
  quoteExpiresAt: string;
  expiresAtMs: number;
  buildAuthorization: string;
  destination: string;
  amountXLM: string;
}

export function parseQuoteExpiry(quoteExpiresAt: string | null | undefined): number | null {
  if (!quoteExpiresAt) return null;
  const parsed = Date.parse(quoteExpiresAt);
  return Number.isFinite(parsed) ? parsed : null;
}

export function getQuoteFreshness(
  expiresAtMs: number | null,
  nowMs: number,
): QuoteFreshness {
  if (expiresAtMs === null || !Number.isFinite(expiresAtMs)) {
    return "invalid";
  }
  return nowMs >= expiresAtMs ? "expired" : "fresh";
}

export function isQuoteExpired(expiresAtMs: number, nowMs: number): boolean {
  return nowMs >= expiresAtMs;
}

export function remainingQuoteMs(expiresAtMs: number | null, nowMs: number): number {
  if (expiresAtMs === null || !Number.isFinite(expiresAtMs)) {
    return 0;
  }
  return Math.max(0, expiresAtMs - nowMs);
}

export function formatRemainingQuoteTime(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function createActiveQuoteBuild(input: {
  id: number;
  decisionId: string;
  xdr: string;
  sourcePublicKey: string;
  networkPassphrase: string;
  quoteExpiresAt: string;
  buildAuthorization: string;
  destination: string;
  amountXLM: string;
}): ActiveQuoteBuild | null {
  const expiresAtMs = parseQuoteExpiry(input.quoteExpiresAt);
  if (expiresAtMs === null) {
    return null;
  }

  return {
    ...input,
    expiresAtMs,
  };
}
