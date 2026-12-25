# Wallet Horizon failure recovery

Failed balance reads on `/wallet` (`src/components/wallet-status-card.tsx`) are
classified into stable categories, mapped to typed user actions, and given a
safe recovery path.

## Contract

- **Normalized categories.** `src/lib/utils/horizonErrors.ts` maps Horizon
  result codes, HTTP status `429`/`404`, network errors and the browser offline
  state to `HorizonErrorCategory` values.
- **Typed actions and retry eligibility.** `getHorizonRecoveryPlan(category)`
  returns the action (`retry`, `wait_then_retry`, `reconnect`, `check_balance`,
  `fix_request`, `contact_support`), manual retry eligibility, automatic retry
  eligibility, and an optional `retryAfterSeconds` for rate limits.
- **Bounded read retry with cancellation.** `retryHorizonRead` retries only
  transient read failures (timeouts/network) with exponential backoff, a hard
  cap of 5 attempts, and an `AbortSignal`. The wallet card aborts the in-flight
  read and retry loop when the connected account or session wallet changes.
- **Last observation kept separate.** The card keeps the last successful
  balance observation and timestamp while showing the current error in a
  separate alert. An offline error refreshes automatically when the browser
  emits `online`.
- **Payments are never retried.** `canAutoRetryHorizonFailure(category,
  "payment_submit")` is always `false`; the retry helper is read-only.

## Reproducible example

Save this as `horizon-recovery-example.ts` in the repository root and run
`npx tsx horizon-recovery-example.ts`:

```ts
import {
  HorizonErrorCategory,
  canAutoRetryHorizonFailure,
  getHorizonRecoveryPlan,
  normalizeHorizonFailure,
  retryHorizonRead,
} from "./src/lib/utils/horizonErrors";

const rateLimit = normalizeHorizonFailure({ status: 429 });
console.log("rate limit:", rateLimit, getHorizonRecoveryPlan(rateLimit).action);

const permanent = normalizeHorizonFailure({ code: "tx_malformed" });
console.log("permanent retryable:", getHorizonRecoveryPlan(permanent).retryEligible);

console.log(
  "payment auto-retry:",
  canAutoRetryHorizonFailure(HorizonErrorCategory.TIMEOUT_OR_NETWORK_FAILURE, "payment_submit"),
);

async function main() {
  let calls = 0;
  const retried = await retryHorizonRead({
    policy: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
    classifyError: () => HorizonErrorCategory.TIMEOUT_OR_NETWORK_FAILURE,
    attempt: async () => {
      calls += 1;
      if (calls < 2) throw new Error("timeout");
      return "5.0000000";
    },
  });
  console.log("read retry:", retried);
}

void main();
```

Expected output:

```text
rate limit: RATE_LIMITED wait_then_retry
permanent retryable: false
payment auto-retry: false
read retry: { ok: true, value: '5.0000000', attempts: 2 }
```

Automated coverage lives in `src/lib/stellar/__tests__/horizonErrors.test.ts`
(rate limits, permanent errors, offline recovery, bounded retries, cancellation
and no payment retries).
