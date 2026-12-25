export type SubmitLeaseSummary = {
  active: number;
  expired: number;
  unknownExpiry: number;
  collectedAt: string;
};

export type LeaseSummaryFetcher = (
  input: string,
  init?: RequestInit
) => Promise<Response>;

function toCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

const ALLOWED_KEYS = ["active", "collectedAt", "expired", "unknownExpiry"];

/**
 * Accepts only the aggregate shape the endpoint promises. Extra members (an
 * error body, a leaked per-lease record) and invalid counts are rejected, so
 * the panel shows "unavailable" instead of rendering data it should not hold.
 */
export function parseSubmitLeaseSummary(payload: unknown): SubmitLeaseSummary | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }

  const record = payload as Record<string, unknown>;
  const keys = Object.keys(record).sort();

  if (
    keys.length !== ALLOWED_KEYS.length ||
    keys.some((key, index) => key !== ALLOWED_KEYS[index])
  ) {
    return null;
  }

  const active = toCount(record.active);
  const expired = toCount(record.expired);
  const unknownExpiry = toCount(record.unknownExpiry);
  const collectedAt =
    typeof record.collectedAt === "string" ? record.collectedAt : null;

  if (
    active === null ||
    expired === null ||
    unknownExpiry === null ||
    collectedAt === null ||
    Number.isNaN(Date.parse(collectedAt))
  ) {
    return null;
  }

  return { active, expired, unknownExpiry, collectedAt };
}

/** Returns null for any non-2xx response or unparseable body. */
export async function fetchSubmitLeaseSummary(
  fetcher: LeaseSummaryFetcher
): Promise<SubmitLeaseSummary | null> {
  const response = await fetcher("/api/ops/submit-leases", { cache: "no-store" });

  if (!response.ok) {
    return null;
  }

  return parseSubmitLeaseSummary(await response.json());
}
