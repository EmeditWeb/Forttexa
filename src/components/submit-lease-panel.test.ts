import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

let hookIndex = 0;
const states: unknown[] = [];
const setters: Array<(value: unknown) => void> = [];
let effectCallback: (() => void | (() => void)) | null = null;
let cleanupCallback: (() => void) | null = null;

// The component only needs hook state; rendering is covered by the static-markup
// tests below, so a minimal hook harness keeps the assertions on behaviour.
vi.mock("react", async () => {
  const original = await vi.importActual<typeof import("react")>("react");
  return {
    ...original,
    useState: (initialValue: unknown) => {
      const index = hookIndex;
      hookIndex += 1;

      if (states.length <= index) {
        states.push(
          typeof initialValue === "function"
            ? (initialValue as () => unknown)()
            : initialValue
        );
        setters.push((nextValue: unknown) => {
          states[index] =
            typeof nextValue === "function"
              ? (nextValue as (current: unknown) => unknown)(states[index])
              : nextValue;
        });
      }

      return [states[index], setters[index]];
    },
    useEffect: (effect: () => void | (() => void)) => {
      effectCallback = effect;
    },
  };
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { SubmitLeasePanel } from "./submit-lease-panel";

type SummaryState = { active: number; expired: number; unknownExpiry: number; collectedAt: string } | null;

async function flushPromises() {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

function runEffect() {
  cleanupCallback?.();
  const cleanup = effectCallback?.();
  cleanupCallback = typeof cleanup === "function" ? cleanup : null;
}

function jsonResponse(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body };
}

describe("SubmitLeasePanel", () => {
  beforeEach(() => {
    hookIndex = 0;
    states.length = 0;
    setters.length = 0;
    effectCallback = null;
    cleanupCallback = null;
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const getSummary = () => states[0] as SummaryState;
  const getStatus = () => states[1] as "loading" | "ready" | "unavailable";

  it("starts in the loading state before any response arrives", () => {
    fetchMock.mockReturnValue(new Promise(() => undefined));

    SubmitLeasePanel();

    expect(getStatus()).toBe("loading");
    expect(getSummary()).toBeNull();
  });

  it("renders the three aggregate counts once the endpoint answers", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        active: 2,
        expired: 1,
        unknownExpiry: 3,
        collectedAt: "2026-06-01T12:00:00.000Z",
      })
    );

    SubmitLeasePanel();
    runEffect();
    await flushPromises();

    expect(fetchMock).toHaveBeenCalledWith("/api/ops/submit-leases", { cache: "no-store" });
    expect(getStatus()).toBe("ready");
    expect(getSummary()).toEqual({
      active: 2,
      expired: 1,
      unknownExpiry: 3,
      collectedAt: "2026-06-01T12:00:00.000Z",
    });
  });

  it("shows unavailable when the operator endpoint refuses the caller", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: "Forbidden." }, false, 403));

    SubmitLeasePanel();
    runEffect();
    await flushPromises();

    expect(getStatus()).toBe("unavailable");
    expect(getSummary()).toBeNull();
  });

  it("shows unavailable when the request throws", async () => {
    fetchMock.mockRejectedValue(new Error("network down"));

    SubmitLeasePanel();
    runEffect();
    await flushPromises();

    expect(getStatus()).toBe("unavailable");
  });

  it("re-runs the request when refresh is triggered", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        active: 0,
        expired: 0,
        unknownExpiry: 0,
        collectedAt: "2026-06-01T12:00:00.000Z",
      })
    );

    SubmitLeasePanel();
    runEffect();
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Third state slot is the refresh token that the Refresh button bumps.
    setters[2]((current: number) => current + 1);
    runEffect();
    await flushPromises();

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("renders the loading state on the server before effects run", () => {
    fetchMock.mockReturnValue(new Promise(() => undefined));
    hookIndex = 0;

    const html = renderToStaticMarkup(createElement(SubmitLeasePanel));

    expect(html).toContain("Loading lease counts");
    expect(html).toContain("Aggregate counts only");
    expect(html).not.toContain("idempotency");
  });
});
