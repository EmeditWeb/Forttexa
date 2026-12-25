/**
 * Shared, dependency-free reconciliation vocabulary used by both the
 * read-only Horizon lookup and the activity timeline UI.
 */
export type StellarTransactionReconciliationStatus =
  | "confirmed"
  | "unsuccessful"
  | "not_found"
  | "unavailable";

const RECONCILIATION_STATUSES: readonly StellarTransactionReconciliationStatus[] = [
  "confirmed",
  "unsuccessful",
  "not_found",
  "unavailable",
];

export function isReconciliationStatus(
  value: unknown,
): value is StellarTransactionReconciliationStatus {
  return (
    typeof value === "string" &&
    (RECONCILIATION_STATUSES as readonly string[]).includes(value)
  );
}

export function reconciliationStatusLabel(
  status: StellarTransactionReconciliationStatus,
) {
  switch (status) {
    case "confirmed":
      return "Confirmed on Testnet";
    case "unsuccessful":
      return "Failed on Testnet";
    case "not_found":
      return "Not found on Testnet";
    case "unavailable":
      return "Testnet status unavailable";
  }
}

export function reconciliationStatusDetail(
  status: StellarTransactionReconciliationStatus,
) {
  switch (status) {
    case "confirmed":
      return "The network confirmed this transaction.";
    case "unsuccessful":
      return "The transaction exists on Testnet but did not succeed.";
    case "not_found":
      return "No matching transaction is visible on Testnet yet.";
    case "unavailable":
      return "Testnet status could not be checked right now. Try again shortly.";
  }
}

export type TransactionReconciliationView =
  | { phase: "loading" }
  | {
      phase: "settled";
      status: StellarTransactionReconciliationStatus;
      detail: string;
      ledger?: number;
    };

export const RECONCILIATION_UNVERIFIED_MESSAGE =
  "The network status could not be verified. Try again.";

/** Maps the `/api/stellar/transaction-status` payload into a settled view. */
export function mapTransactionStatusPayload(
  payload: unknown,
): Extract<TransactionReconciliationView, { phase: "settled" }> {
  if (!payload || typeof payload !== "object") {
    return {
      phase: "settled",
      status: "unavailable",
      detail: RECONCILIATION_UNVERIFIED_MESSAGE,
    };
  }

  const candidate = payload as { status?: unknown; ledger?: unknown };

  if (!isReconciliationStatus(candidate.status)) {
    return {
      phase: "settled",
      status: "unavailable",
      detail: RECONCILIATION_UNVERIFIED_MESSAGE,
    };
  }

  return {
    phase: "settled",
    status: candidate.status,
    detail: reconciliationStatusDetail(candidate.status),
    ...(typeof candidate.ledger === "number" && Number.isInteger(candidate.ledger)
      ? { ledger: candidate.ledger }
      : {}),
  };
}

/**
 * Reads a reconciliation response body. A rejected request or a non-2xx
 * response is reported as `unavailable` (never as `confirmed`), so a failed
 * check can never be mistaken for a successful payment.
 */
export async function readTransactionStatusResponse(
  response: Pick<Response, "ok" | "json">,
): Promise<Extract<TransactionReconciliationView, { phase: "settled" }>> {
  if (!response.ok) {
    return {
      phase: "settled",
      status: "unavailable",
      detail: RECONCILIATION_UNVERIFIED_MESSAGE,
    };
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return {
      phase: "settled",
      status: "unavailable",
      detail: RECONCILIATION_UNVERIFIED_MESSAGE,
    };
  }

  return mapTransactionStatusPayload(payload);
}
