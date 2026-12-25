import type {
  AllowanceEstimate,
  AllowanceEstimateFailureCode,
  AllowanceEstimateResult,
} from "@/lib/decision/allowance-estimate";
import { amountToStroops } from "@/lib/stellar/stroops";

/**
 * Client-side controller for the read-only allowance estimate.
 *
 * It keeps one question in flight at a time: every edit supersedes the one
 * before it. A superseded request is aborted, and if its answer arrives anyway
 * it is discarded, so a slow response for an old amount can never overwrite the
 * estimate for the current one. Nothing here can block or change a decision:
 * the estimate is advisory and a failed estimate is just a state.
 */

export type EstimateFailure =
  | { reason: "request_failed" }
  | { reason: "unavailable"; code: AllowanceEstimateFailureCode };

export type EstimateState =
  | { status: "idle" }
  | { status: "invalid"; amount: string; code: AllowanceEstimateFailureCode }
  | { status: "loading"; amount: string }
  | { status: "ready"; amount: string; estimate: AllowanceEstimate }
  | ({ status: "failed"; amount: string } & EstimateFailure);

export type FetchEstimate = (amount: string, signal: AbortSignal) => Promise<AllowanceEstimateResult>;

export interface EstimateControllerDeps {
  fetchEstimate: FetchEstimate;
  onChange: (state: EstimateState) => void;
  /** Wait after the last edit before asking. Default 250 ms; 0 asks at once. */
  debounceMs?: number;
}

export interface EstimateController {
  /** Ask about `amount` (a decimal XLM string). Blank or undefined clears the estimate. */
  update(amount: string | undefined): void;
  /** Ask again about the current amount, e.g. after a failed estimate. */
  refresh(): void;
  /** Stop: abort anything in flight and ignore any answer still to come. */
  dispose(): void;
}

export const ESTIMATE_DEBOUNCE_MS = 250;

export function createEstimateController(deps: EstimateControllerDeps): EstimateController {
  const debounceMs = deps.debounceMs ?? ESTIMATE_DEBOUNCE_MS;
  let generation = 0;
  let current: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: AbortController | undefined;
  let disposed = false;

  function emit(state: EstimateState) {
    if (!disposed) deps.onChange(state);
  }

  function cancel() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    abort?.abort();
    abort = undefined;
  }

  async function ask(amount: string, mine: number) {
    const request = new AbortController();
    abort = request;
    let outcome: EstimateState;
    try {
      const result = await deps.fetchEstimate(amount, request.signal);
      outcome = result.ok
        ? { status: "ready", amount, estimate: result.estimate }
        : { status: "failed", amount, reason: "unavailable", code: result.code };
    } catch {
      outcome = { status: "failed", amount, reason: "request_failed" };
    }
    // A newer edit (or dispose) superseded this question while it was in flight.
    if (mine !== generation || request.signal.aborted) return;
    abort = undefined;
    emit(outcome);
  }

  const controller: EstimateController = {
    update(raw) {
      if (disposed) return;
      const amount = raw?.trim() ?? "";
      if (amount === (current ?? "")) return;

      generation += 1;
      const mine = generation;
      cancel();
      current = amount;

      if (amount === "") {
        emit({ status: "idle" });
        return;
      }

      // Cheap local check first: junk is explained without a round trip.
      const parsed = amountToStroops(amount);
      if (!parsed.ok) {
        emit({ status: "invalid", amount, code: parsed.code });
        return;
      }
      if (parsed.stroops <= 0n) {
        emit({ status: "invalid", amount, code: "not_positive" });
        return;
      }

      emit({ status: "loading", amount });
      if (debounceMs <= 0) {
        void ask(amount, mine);
      } else {
        timer = setTimeout(() => {
          timer = undefined;
          void ask(amount, mine);
        }, debounceMs);
      }
    },
    refresh() {
      const amount = current;
      current = undefined;
      controller.update(amount);
    },
    dispose() {
      disposed = true;
      generation += 1;
      cancel();
    },
  };
  return controller;
}

/** Ask the server. A non-2xx answer or a malformed body is a failed request. */
export const fetchAllowanceEstimate: FetchEstimate = async (amount, signal) => {
  const response = await fetch("/api/decision/estimate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ amountXLM: amount }),
    signal,
  });
  if (!response.ok) throw new Error("estimate request failed");
  const body = (await response.json()) as AllowanceEstimateResult;
  if (typeof body !== "object" || body === null || typeof body.ok !== "boolean") {
    throw new Error("malformed estimate response");
  }
  return body;
};
