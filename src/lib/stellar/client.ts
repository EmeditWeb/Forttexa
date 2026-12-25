import {
  Asset,
  FeeBumpTransaction,
  Horizon,
  Memo,
  Operation,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";

import type { StellarPaymentRequest } from "@/lib/types/domain";
import { assertMemoWithinByteLimit } from "@/lib/stellar/memo";
import { assertStellarNetworkConfig, getStellarHorizonUrl } from "@/lib/stellar/network-config";
import type { StellarTransactionReconciliationStatus } from "@/lib/stellar/reconciliation";

export function getHorizonServer() {
  const { horizonUrl } = assertStellarNetworkConfig();
  return new Horizon.Server(horizonUrl);
}

export async function getNativeBalance(publicKey: string) {
  const server = getHorizonServer();
  const account = await server.loadAccount(publicKey);
  const native = account.balances.find((balance) => balance.asset_type === "native");
  return native?.balance ?? "0";
}

export async function buildUnsignedPaymentTransaction(request: StellarPaymentRequest, sourcePublicKey: string) {
  // Refuse an oversized memo before any network call or XDR work, so the failure
  // is a validation error and not a late SDK exception.
  if (request.memo !== undefined) {
    assertMemoWithinByteLimit(request.memo);
  }
  const { networkPassphrase } = assertStellarNetworkConfig();
  const server = getHorizonServer();
  const sourceAccount = await server.loadAccount(sourcePublicKey);

  const transaction = new TransactionBuilder(sourceAccount, {
    fee: (await server.fetchBaseFee()).toString(),
    networkPassphrase,
  })
    .addOperation(
      Operation.payment({
        destination: request.destination,
        asset: Asset.native(),
        amount: request.amountXLM,
      })
    )
    .addMemo(Memo.text(request.memo ?? "Fortexa payment"))
    .setTimeout(180)
    .build();

  return {
    xdr: transaction.toXDR(),
    networkPassphrase,
  };
}

export type SignedXdrSourceResult =
  | {
      ok: true;
      sourceAccount: string;
      isFeeBump: boolean;
      payment: { destination: string; amountXLM: string; asset: "native"; memo?: string } | null;
    }
  | { ok: false; reason: "malformed" };

/**
 * Decodes a signed transaction XDR (without submitting it to Horizon) and
 * extracts the transaction-level source account.
 *
 * For a regular Transaction, this is `transaction.source`.
 * For a FeeBumpTransaction, the outer envelope's `source`/`feeSource` pays
 * the fee but does not "own" the operations, so we resolve to the inner
 * transaction's source account instead — that's the account whose signed
 * intent actually matches the session wallet.
 *
 * Returns `{ ok: false, reason: "malformed" }` instead of throwing so
 * callers can return a clean 400 response.
 */
export function decodeSignedXdrSourceAccount(signedXdr: string): SignedXdrSourceResult {
  const { networkPassphrase } = assertStellarNetworkConfig();

  let decoded: Transaction | FeeBumpTransaction;
  try {
    decoded = TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
  } catch {
    return { ok: false, reason: "malformed" };
  }

  const isFeeBump = decoded instanceof FeeBumpTransaction;
  const transaction: Transaction = isFeeBump
    ? (decoded as FeeBumpTransaction).innerTransaction
    : (decoded as Transaction);

  const operation = transaction.operations.length === 1 ? transaction.operations[0] : undefined;
  const memoValue = transaction.memo?.type === "text" ? transaction.memo.value : undefined;
  const payment = operation?.type === "payment" && operation.asset.isNative()
    ? {
        destination: operation.destination,
        amountXLM: operation.amount,
        asset: "native" as const,
        memo: memoValue == null
          ? undefined
          : typeof memoValue === "string"
            ? memoValue
            : memoValue.toString("utf8"),
      }
    : null;

  return {
    ok: true,
    sourceAccount: transaction.source,
    isFeeBump,
    payment,
  };
}

export async function submitSignedTransactionXdr(signedXdr: string) {
  const { networkPassphrase } = assertStellarNetworkConfig();
  const server = getHorizonServer();
  const transaction = TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
  const submitted = await server.submitTransaction(transaction);

  return {
    hash: submitted.hash,
    status: submitted.successful ? "submitted" : "unknown",
    ledger: submitted.ledger,
    resultXdr: submitted.result_xdr,
  };
}

export { getStellarHorizonUrl };

/** Upper bound for a read-only Horizon transaction lookup. */
export const STELLAR_TRANSACTION_LOOKUP_TIMEOUT_MS = 5_000;

export type StellarTransactionLookupFailureReason =
  | "invalid_hash"
  | "timeout"
  | "network_error"
  | "horizon_error"
  | "unexpected_response";

export type StellarTransactionLookupResult = {
  status: StellarTransactionReconciliationStatus;
  transactionHash: string;
  /** Ledger sequence the transaction was included in, when Horizon reports it. */
  ledger?: number;
  /** Horizon `created_at` timestamp, when Horizon reports it. */
  createdAt?: string;
  /** Why the lookup could not produce a network verdict. */
  reason?: StellarTransactionLookupFailureReason;
};

export type StellarTransactionLookupOptions = {
  /** Hard upper bound for the whole lookup. Defaults to STELLAR_TRANSACTION_LOOKUP_TIMEOUT_MS. */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  horizonUrl?: string;
};

const STELLAR_TRANSACTION_HASH_PATTERN = /^[0-9a-f]{64}$/i;

export function isStellarTransactionHash(value: string) {
  return STELLAR_TRANSACTION_HASH_PATTERN.test(value.trim());
}

/**
 * Maps a Horizon transaction record to a network verdict. Returns null for a
 * payload that does not carry the `successful` flag, so an unexpected Horizon
 * response is reported as `unavailable` rather than guessed at.
 */
export function mapHorizonTransactionRecord(record: unknown): {
  status: "confirmed" | "unsuccessful";
  ledger?: number;
  createdAt?: string;
} | null {
  if (!record || typeof record !== "object") {
    return null;
  }

  const candidate = record as {
    successful?: unknown;
    ledger?: unknown;
    created_at?: unknown;
  };

  if (typeof candidate.successful !== "boolean") {
    return null;
  }

  const ledger =
    typeof candidate.ledger === "number" && Number.isInteger(candidate.ledger)
      ? candidate.ledger
      : typeof candidate.ledger === "string" && /^\d+$/.test(candidate.ledger)
        ? Number(candidate.ledger)
        : undefined;

  return {
    status: candidate.successful ? "confirmed" : "unsuccessful",
    ...(ledger === undefined ? {} : { ledger }),
    ...(typeof candidate.created_at === "string"
      ? { createdAt: candidate.created_at }
      : {}),
  };
}

/**
 * Read-only reconciliation of a submitted payment against Horizon.
 *
 * This only ever issues a single `GET /transactions/{hash}`. It never builds,
 * signs, submits or re-submits a transaction, so a timeout or an error here can
 * never cause a duplicate payment. Every failure mode is mapped to one of the
 * four explicit states; callers never receive a rejection.
 */
export async function lookupStellarTransactionStatus(
  transactionHash: string,
  options: StellarTransactionLookupOptions = {},
): Promise<StellarTransactionLookupResult> {
  const hash = transactionHash.trim().toLowerCase();

  if (!isStellarTransactionHash(hash)) {
    return { status: "unavailable", transactionHash: hash, reason: "invalid_hash" };
  }

  let horizonUrl = options.horizonUrl;
  if (!horizonUrl) {
    try {
      horizonUrl = assertStellarNetworkConfig().horizonUrl;
    } catch {
      return { status: "unavailable", transactionHash: hash, reason: "network_error" };
    }
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = Math.max(1, options.timeoutMs ?? STELLAR_TRANSACTION_LOOKUP_TIMEOUT_MS);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const request = fetchImpl(`${horizonUrl.replace(/\/+$/, "")}/transactions/${hash}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });

    // Race the request against the timer instead of only aborting: the caller
    // is then guaranteed to get an answer even if a fetch implementation
    // ignores the abort signal.
    const raced = await Promise.race([
      request.then((response) => ({ kind: "response" as const, response })),
      new Promise<{ kind: "timeout" }>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ kind: "timeout" });
        }, timeoutMs);
      }),
    ]);

    if (raced.kind === "timeout") {
      return { status: "unavailable", transactionHash: hash, reason: "timeout" };
    }

    const { response } = raced;

    if (response.status === 404) {
      return { status: "not_found", transactionHash: hash };
    }

    if (!response.ok) {
      return { status: "unavailable", transactionHash: hash, reason: "horizon_error" };
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return { status: "unavailable", transactionHash: hash, reason: "unexpected_response" };
    }

    const mapped = mapHorizonTransactionRecord(payload);
    if (!mapped) {
      return { status: "unavailable", transactionHash: hash, reason: "unexpected_response" };
    }

    return { transactionHash: hash, ...mapped };
  } catch {
    return { status: "unavailable", transactionHash: hash, reason: "network_error" };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

import { Keypair } from "@stellar/stellar-sdk";

export function verifySignedXdrSigner(signedXdr: string, publicKey: string): boolean {
  const { networkPassphrase } = assertStellarNetworkConfig();

  let decoded;
  try {
    decoded = TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
  } catch {
    return false;
  }

  const kp = Keypair.fromPublicKey(publicKey);
  const hash = decoded.hash();
  
  for (const sig of decoded.signatures) {
    try {
      if (kp.verify(hash, sig.signature())) {
        return true;
      }
    } catch {
      // ignore
    }
  }
  return false;
}
