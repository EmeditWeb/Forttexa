// Horizon error result codes mapped to Fortexa‑stable categories
export enum HorizonErrorCategory {
  INSUFFICIENT_BALANCE = "INSUFFICIENT_BALANCE",
  BAD_SEQUENCE = "BAD_SEQUENCE",
  MALFORMED_XDR = "MALFORMED_XDR",
  TRANSACTION_FAILED = "TRANSACTION_FAILED",
  TIMEOUT_OR_NETWORK_FAILURE = "TIMEOUT_OR_NETWORK_FAILURE",
  RATE_LIMITED = "RATE_LIMITED",
  ACCOUNT_NOT_FOUND = "ACCOUNT_NOT_FOUND",
  OFFLINE = "OFFLINE",
  UNKNOWN_ERROR = "UNKNOWN_ERROR",
}

/**
 * Map a Horizon result code (transaction or operation) to a stable category.
 * Returns UNKNOWN_ERROR when the code is not recognised.
 */
export function normalizeHorizonError(code: string | undefined): HorizonErrorCategory {
  if (!code) return HorizonErrorCategory.UNKNOWN_ERROR;
  switch (code) {
    // Transaction level codes
    case "tx_bad_seq":
      return HorizonErrorCategory.BAD_SEQUENCE;
    case "tx_insufficient_balance":
      return HorizonErrorCategory.INSUFFICIENT_BALANCE;
    case "tx_malformed":
      return HorizonErrorCategory.MALFORMED_XDR;
    case "tx_failed":
      return HorizonErrorCategory.TRANSACTION_FAILED;
    case "tx_timeout":
    case "tx_internal_error":
      return HorizonErrorCategory.TIMEOUT_OR_NETWORK_FAILURE;
    // Operation level codes (mapped to appropriate categories)
    case "op_underfunded":
    case "op_insufficient_balance":
      return HorizonErrorCategory.INSUFFICIENT_BALANCE;
    case "op_no_destination":
    case "op_line_full":
      return HorizonErrorCategory.TRANSACTION_FAILED;
    // HTTP / transport level codes
    case "rate_limit_exceeded":
    case "too_many_requests":
    case "429":
      return HorizonErrorCategory.RATE_LIMITED;
    case "not_found":
    case "account_not_found":
    case "404":
      return HorizonErrorCategory.ACCOUNT_NOT_FOUND;
    case "offline":
    case "network_offline":
      return HorizonErrorCategory.OFFLINE;
    default:
      return HorizonErrorCategory.UNKNOWN_ERROR;
  }
}

export interface HorizonFailureInput {
  code?: string;
  status?: number;
  message?: string;
  offline?: boolean;
}

/**
 * Normalize a failed Horizon request from any of its observable parts: result
 * code, HTTP status, error message or the browser's offline state.
 */
export function normalizeHorizonFailure(input: HorizonFailureInput): HorizonErrorCategory {
  if (input.offline) return HorizonErrorCategory.OFFLINE;
  if (input.status === 429) return HorizonErrorCategory.RATE_LIMITED;
  if (input.status === 404) return HorizonErrorCategory.ACCOUNT_NOT_FOUND;

  if (input.code) {
    const byCode = normalizeHorizonError(input.code);
    if (byCode !== HorizonErrorCategory.UNKNOWN_ERROR) return byCode;
  }

  const message = (input.message ?? "").toLowerCase();
  if (/(rate limit|rate_limit|too many requests|\b429\b)/.test(message)) {
    return HorizonErrorCategory.RATE_LIMITED;
  }
  if (/(failed to fetch|networkerror|network error|offline|enotfound|econnreset|econnrefused)/.test(message)) {
    return HorizonErrorCategory.OFFLINE;
  }
  if (/(timed out|timeout)/.test(message)) {
    return HorizonErrorCategory.TIMEOUT_OR_NETWORK_FAILURE;
  }
  if (/(not found|account_not_found|\b404\b)/.test(message)) {
    return HorizonErrorCategory.ACCOUNT_NOT_FOUND;
  }
  return HorizonErrorCategory.UNKNOWN_ERROR;
}

export type HorizonRecoveryAction =
  | "retry"
  | "wait_then_retry"
  | "reconnect"
  | "check_balance"
  | "fix_request"
  | "contact_support";

export interface HorizonRecoveryPlan {
  category: HorizonErrorCategory;
  action: HorizonRecoveryAction;
  /** A user may safely repeat this read request manually. */
  retryEligible: boolean;
  /** The client may retry this read automatically without user input. */
  autoRetryEligible: boolean;
  label: string;
  title: string;
  guidance: string;
  retryAfterSeconds?: number;
}

export interface HorizonRecoveryOptions {
  retryAfterSeconds?: number;
}

const DEFAULT_RATE_LIMIT_WAIT_SECONDS = 30;

/**
 * Map a normalized category to a typed user action and retry eligibility.
 * Payments are never retried by this module; eligibility describes read
 * recovery only.
 */
export function getHorizonRecoveryPlan(
  category: HorizonErrorCategory,
  options: HorizonRecoveryOptions = {},
): HorizonRecoveryPlan {
  switch (category) {
    case HorizonErrorCategory.RATE_LIMITED: {
      const retryAfterSeconds = Math.max(
        1,
        Math.round(options.retryAfterSeconds ?? DEFAULT_RATE_LIMIT_WAIT_SECONDS),
      );
      return {
        category,
        action: "wait_then_retry",
        retryEligible: true,
        autoRetryEligible: false,
        label: "Retry after wait",
        title: "Horizon rate limit reached",
        guidance: `Wait ${retryAfterSeconds} seconds before refreshing again. Your last known balance is still shown.`,
        retryAfterSeconds,
      };
    }
    case HorizonErrorCategory.TIMEOUT_OR_NETWORK_FAILURE:
      return {
        category,
        action: "retry",
        retryEligible: true,
        autoRetryEligible: true,
        label: "Retry balance refresh",
        title: "Horizon did not respond",
        guidance:
          "The balance request timed out or failed on the network. Retry the read. Submitted payments are never retried automatically.",
      };
    case HorizonErrorCategory.OFFLINE:
      return {
        category,
        action: "reconnect",
        retryEligible: true,
        autoRetryEligible: false,
        label: "Retry when online",
        title: "You are offline",
        guidance:
          "Check your internet connection. The balance refreshes again when you are back online.",
      };
    case HorizonErrorCategory.INSUFFICIENT_BALANCE:
      return {
        category,
        action: "check_balance",
        retryEligible: false,
        autoRetryEligible: false,
        label: "Check balance",
        title: "Insufficient balance",
        guidance: "The account does not have enough XLM for this operation. Top up the wallet before retrying.",
      };
    case HorizonErrorCategory.BAD_SEQUENCE:
      return {
        category,
        action: "wait_then_retry",
        retryEligible: true,
        autoRetryEligible: false,
        label: "Refresh and retry",
        title: "Sequence number out of date",
        guidance: "Wait for pending transactions to clear, then refresh the wallet balance.",
      };
    case HorizonErrorCategory.MALFORMED_XDR:
      return {
        category,
        action: "fix_request",
        retryEligible: false,
        autoRetryEligible: false,
        label: "Review transaction",
        title: "Malformed transaction",
        guidance: "The transaction envelope was rejected as malformed. Build a new request instead of retrying.",
      };
    case HorizonErrorCategory.TRANSACTION_FAILED:
      return {
        category,
        action: "contact_support",
        retryEligible: false,
        autoRetryEligible: false,
        label: "Review transaction",
        title: "Transaction failed",
        guidance: "Horizon rejected the operation. Check the transaction details before starting a new request.",
      };
    case HorizonErrorCategory.ACCOUNT_NOT_FOUND:
      return {
        category,
        action: "check_balance",
        retryEligible: false,
        autoRetryEligible: false,
        label: "Check account",
        title: "Account not found on Horizon",
        guidance: "This account is not funded on the selected network. Fund it before refreshing again.",
      };
    case HorizonErrorCategory.UNKNOWN_ERROR:
    default:
      return {
        category: HorizonErrorCategory.UNKNOWN_ERROR,
        action: "contact_support",
        retryEligible: false,
        autoRetryEligible: false,
        label: "Check wallet",
        title: "Unexpected Horizon error",
        guidance: "The failure could not be classified. Keep the last known balance and check the wallet or Horizon status.",
      };
  }
}

export function getRecoveryForHorizonFailure(
  input: HorizonFailureInput & HorizonRecoveryOptions,
): HorizonRecoveryPlan {
  return getHorizonRecoveryPlan(normalizeHorizonFailure(input), {
    retryAfterSeconds: input.retryAfterSeconds,
  });
}

export type HorizonOperation = "balance_read" | "payment_submit";

/**
 * Decide whether an error may be retried automatically. Only read refreshes
 * qualify; payment submission never retries, regardless of the category.
 */
export function canAutoRetryHorizonFailure(
  category: HorizonErrorCategory,
  operation: HorizonOperation,
): boolean {
  if (operation !== "balance_read") return false;
  return getHorizonRecoveryPlan(category).autoRetryEligible;
}

/** Extract a Horizon error category from an unknown thrown value. */
export function classifyHorizonError(error: unknown): HorizonErrorCategory {
  if (error && typeof error === "object") {
    const tagged = error as {
      horizonCategory?: HorizonErrorCategory;
      code?: string;
      status?: number;
      retryAfterSeconds?: number;
      message?: string;
      response?: { status?: number };
    };
    if (tagged.horizonCategory) return tagged.horizonCategory;

    const offline =
      typeof navigator !== "undefined" && typeof navigator.onLine === "boolean"
        ? navigator.onLine === false
        : false;
    return normalizeHorizonFailure({
      code: tagged.code,
      status: tagged.status ?? tagged.response?.status,
      message: typeof tagged.message === "string" ? tagged.message : String(error),
      offline,
    });
  }
  const offline =
    typeof navigator !== "undefined" && typeof navigator.onLine === "boolean"
      ? navigator.onLine === false
      : false;
  return normalizeHorizonFailure({
    message: typeof error === "string" ? error : undefined,
    offline,
  });
}

export interface HorizonReadRetryPolicy {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export const DEFAULT_HORIZON_READ_RETRY = {
  maxAttempts: 3,
  baseDelayMs: 250,
  maxDelayMs: 2000,
} as const;

const MAX_BOUNDED_ATTEMPTS = 5;

export function resolveRetryDelayMs(
  attempt: number,
  policy: HorizonReadRetryPolicy = {},
): number {
  const baseDelayMs = Math.max(0, policy.baseDelayMs ?? DEFAULT_HORIZON_READ_RETRY.baseDelayMs);
  const maxDelayMs = Math.max(baseDelayMs, policy.maxDelayMs ?? DEFAULT_HORIZON_READ_RETRY.maxDelayMs);
  const exponent = Math.max(0, attempt - 1);
  return Math.min(maxDelayMs, baseDelayMs * 2 ** exponent);
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted || ms <= 0) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export type HorizonReadRetryResult<T> =
  | { ok: true; value: T; attempts: number }
  | {
      ok: false;
      error: unknown;
      attempts: number;
      cancelled: boolean;
      category: HorizonErrorCategory;
    };

/**
 * Run a bounded retry loop for a Horizon *read* (balance refresh). Only
 * auto-retry-eligible transient categories are retried; rate limits, offline,
 * permanent errors and cancellation stop the loop. This helper cannot submit
 * payments.
 */
export async function retryHorizonRead<T>(params: {
  attempt: (attempt: number, signal: AbortSignal) => Promise<T>;
  signal?: AbortSignal;
  policy?: HorizonReadRetryPolicy;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onRetry?: (info: { attempt: number; category: HorizonErrorCategory; delayMs: number }) => void;
  classifyError?: (error: unknown) => HorizonErrorCategory;
}): Promise<HorizonReadRetryResult<T>> {
  const maxAttempts = Math.min(
    MAX_BOUNDED_ATTEMPTS,
    Math.max(1, Math.trunc(params.policy?.maxAttempts ?? DEFAULT_HORIZON_READ_RETRY.maxAttempts)),
  );
  const sleep = params.sleep ?? abortableSleep;
  const classify = params.classifyError ?? classifyHorizonError;
  const signal = params.signal;
  let attempts = 0;
  let lastError: unknown;

  while (attempts < maxAttempts) {
    if (signal?.aborted) {
      return {
        ok: false,
        error: lastError,
        attempts,
        cancelled: true,
        category: lastError ? classify(lastError) : HorizonErrorCategory.UNKNOWN_ERROR,
      };
    }

    attempts += 1;
    try {
      const value = await params.attempt(attempts, signal as AbortSignal);
      return { ok: true, value, attempts };
    } catch (error) {
      lastError = error;
      const category = classify(error);

      if (signal?.aborted) {
        return { ok: false, error, attempts, cancelled: true, category };
      }
      if (attempts >= maxAttempts || !canAutoRetryHorizonFailure(category, "balance_read")) {
        return { ok: false, error, attempts, cancelled: false, category };
      }

      const delayMs = resolveRetryDelayMs(attempts, params.policy);
      params.onRetry?.({ attempt: attempts, category, delayMs });
      await sleep(delayMs, signal);
    }
  }

  return {
    ok: false,
    error: lastError,
    attempts,
    cancelled: false,
    category: lastError ? classify(lastError) : HorizonErrorCategory.UNKNOWN_ERROR,
  };
}
