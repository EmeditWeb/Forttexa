import { describe, expect, it, vi } from "vitest";

import {
  RelatedDecisionsController,
  relatedDecisionsUrl,
  type RelatedDecisionsState,
} from "@/lib/audit/related-decisions-client";

describe("RelatedDecisionsController", () => {
  it("builds an encoded bounded lookup URL", () => {
    expect(relatedDecisionsUrl("LIMIT", "entry 1")).toBe(
      "/api/audit/related?trigger=LIMIT&limit=50&excludeId=entry+1",
    );
  });

  it("loads related entries for a trigger", async () => {
    const states: RelatedDecisionsState[] = [];
    const fetchFn = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ entries: [{ id: "related-1" }] }),
    }));
    const controller = new RelatedDecisionsController(
      (state) => states.push(state),
      fetchFn,
    );

    await controller.open("LIMIT", "current");

    expect(fetchFn).toHaveBeenCalledWith(
      "/api/audit/related?trigger=LIMIT&limit=50&excludeId=current",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(states.at(-1)).toMatchObject({
      status: "loaded",
      trigger: "LIMIT",
      entries: [{ id: "related-1" }],
    });
  });

  it("closing during a pending request aborts it and ignores the late response", async () => {
    const states: RelatedDecisionsState[] = [];
    let resolveFetch: ((value: unknown) => void) | undefined;
    let seenSignal: AbortSignal | undefined;
    const fetchFn = vi.fn(
      (_input: string, init: { signal: AbortSignal }) =>
        new Promise((resolve) => {
          seenSignal = init.signal;
          resolveFetch = resolve as (value: unknown) => void;
        }),
    );
    const controller = new RelatedDecisionsController(
      (state) => states.push(state),
      fetchFn as never,
    );

    const pending = controller.open("LIMIT", "current");
    expect(states.at(-1)).toEqual({ status: "loading", trigger: "LIMIT" });

    controller.close();
    expect(seenSignal?.aborted).toBe(true);
    expect(states.at(-1)).toEqual({ status: "idle" });

    // The request settles after close; its result must not reopen the panel.
    resolveFetch?.({
      ok: true,
      status: 200,
      json: async () => ({ entries: [{ id: "late" }] }),
    });
    await pending;
    expect(states.at(-1)).toEqual({ status: "idle" });
  });

  it("opening another trigger aborts the previous request", async () => {
    const signals: AbortSignal[] = [];
    const fetchFn = vi.fn(async (_input: string, init: { signal: AbortSignal }) => {
      signals.push(init.signal);
      return { ok: true, status: 200, json: async () => ({ entries: [] }) };
    });
    const controller = new RelatedDecisionsController(() => undefined, fetchFn);

    await controller.open("LIMIT");
    await controller.open("DAILY_CAP_EXCEEDED");

    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
  });
});
