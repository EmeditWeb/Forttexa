import { beforeEach, describe, expect, it, vi } from "vitest";

const freighter = vi.hoisted(() => ({
  getAddress: vi.fn(),
  requestAccess: vi.fn(),
}));

const fetchMock = vi.hoisted(() => vi.fn());

vi.mock("@stellar/freighter-api", () => freighter);

type EffectCallback = () => void | (() => void);

type HookSlot = {
  kind: string;
  value?: unknown;
  deps?: unknown[];
  initialized?: boolean;
  pending?: EffectCallback;
  cleanup?: () => void;
};

function sameDeps(a: unknown[] | undefined, b: unknown[] | undefined) {
  if (a === undefined || b === undefined) return false;
  return a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
}

class Runtime {
  hooks: HookSlot[] = [];
  index = 0;
  dirty = false;
  unmounted = false;
  result: unknown;

  constructor(private hookFn: () => unknown) {}

  private slot(kind: string): HookSlot {
    const index = this.index++;
    let slot = this.hooks[index];
    if (!slot || slot.kind !== kind) {
      slot = { kind };
      this.hooks[index] = slot;
    }
    return slot;
  }

  useState(initial: unknown): [unknown, (next: unknown) => void] {
    const slot = this.slot("state");
    if (!slot.initialized) {
      slot.value = typeof initial === "function" ? (initial as () => unknown)() : initial;
      slot.initialized = true;
    }
    const setState = (next: unknown) => {
      if (this.unmounted) return;
      slot.value =
        typeof next === "function" ? (next as (prev: unknown) => unknown)(slot.value) : next;
      this.dirty = true;
    };
    return [slot.value, setState];
  }

  useRef(initial: unknown) {
    const slot = this.slot("ref");
    if (!slot.initialized) {
      slot.value = { current: initial };
      slot.initialized = true;
    }
    return slot.value as { current: unknown };
  }

  useEffect(effect: EffectCallback, deps?: unknown[]) {
    const slot = this.slot("effect");
    const changed = !slot.initialized || deps === undefined || !sameDeps(slot.deps, deps);
    if (changed) {
      slot.pending = effect;
      slot.deps = deps;
      slot.initialized = true;
    }
  }

  useMemo(factory: () => unknown, deps?: unknown[]) {
    const slot = this.slot("memo");
    if (!slot.initialized || !sameDeps(slot.deps, deps)) {
      slot.value = factory();
      slot.deps = deps;
      slot.initialized = true;
    }
    return slot.value;
  }

  useCallback(callback: unknown, deps?: unknown[]) {
    const slot = this.slot("callback");
    if (!slot.initialized || !sameDeps(slot.deps, deps)) {
      slot.value = callback;
      slot.deps = deps;
      slot.initialized = true;
    }
    return slot.value;
  }

  render() {
    this.index = 0;
    this.result = this.hookFn();
    for (const slot of this.hooks) {
      if (slot.kind !== "effect" || !slot.pending) continue;
      const previousCleanup = slot.cleanup;
      slot.cleanup = undefined;
      if (typeof previousCleanup === "function") previousCleanup();
      const cleanup = slot.pending();
      slot.pending = undefined;
      if (typeof cleanup === "function") slot.cleanup = cleanup;
    }
    return this.result;
  }

  unmount() {
    this.unmounted = true;
    for (const slot of this.hooks) {
      if (slot.kind === "effect" && typeof slot.cleanup === "function") {
        slot.cleanup();
        slot.cleanup = undefined;
      }
    }
  }
}

let runtime: Runtime | null = null;

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: (initial: unknown) => runtime!.useState(initial),
    useEffect: (effect: EffectCallback, deps?: unknown[]) => runtime!.useEffect(effect, deps),
    useRef: (initial: unknown) => runtime!.useRef(initial),
    useMemo: (factory: () => unknown, deps?: unknown[]) => runtime!.useMemo(factory, deps),
    useCallback: (callback: unknown, deps?: unknown[]) => runtime!.useCallback(callback, deps),
  };
});

import {
  useWalletReconciliation,
  type ReconciledWalletData,
  type WalletReconciliation,
} from "@/lib/auth/use-wallet-reconciliation";

const LINKED = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const OTHER = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function renderHook(linkedAccount: string | null) {
  const rt = new Runtime(() => useWalletReconciliation({ linkedAccount }));
  runtime = rt;
  rt.render();
  return rt;
}

async function settle(rt: Runtime, rounds = 30) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    if (rt.dirty) {
      rt.dirty = false;
      rt.render();
    }
  }
}

function state(rt: Runtime): WalletReconciliation {
  return rt.result as WalletReconciliation;
}

function balanceResponse(publicKey: string, balance: string): Response {
  const body: ReconciledWalletData = {
    configured: true,
    source: "external",
    publicKey,
    balance,
    network: "TESTNET",
  };
  return {
    ok: true,
    json: async () => body,
  } as unknown as Response;
}

let windowMock: {
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  runtime = null;
  freighter.getAddress.mockReset();
  freighter.requestAccess.mockReset();
  fetchMock.mockReset();
  windowMock = {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("window", windowMock);
});

describe("useWalletReconciliation (#80)", () => {
  it("ignores stale balance responses when switching A -> B while A loads, then back to A", async () => {
    const balanceRequests: Array<Deferred<Response>> = [];
    fetchMock.mockImplementation(() => {
      const request = deferred<Response>();
      balanceRequests.push(request);
      return request.promise;
    });

    freighter.getAddress.mockResolvedValueOnce({ address: LINKED });
    const rt = renderHook(LINKED);
    await settle(rt);

    expect(state(rt)).toMatchObject({
      status: "matching",
      detectedAccount: LINKED,
      linkedAccount: LINKED,
      balance: null,
      loading: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(freighter.requestAccess).not.toHaveBeenCalled();
    expect(balanceRequests).toHaveLength(1);

    // Account switches to B while the A balance request is still in flight.
    freighter.getAddress.mockResolvedValueOnce({ address: OTHER });
    const switchToB = state(rt).refresh();
    await settle(rt);
    await switchToB;

    expect(state(rt)).toMatchObject({
      status: "mismatch",
      detectedAccount: OTHER,
      linkedAccount: LINKED,
      balance: null,
      loading: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // The late A response must not be attached to B or surfaced as a balance.
    balanceRequests[0]!.resolve(balanceResponse(LINKED, "100"));
    await settle(rt);
    expect(state(rt).balance).toBeNull();

    // Switch back to A. Only the newest A request may populate the balance.
    freighter.getAddress.mockResolvedValueOnce({ address: LINKED });
    const switchBackToA = state(rt).refresh();
    await settle(rt);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(balanceRequests).toHaveLength(2);
    expect(state(rt).loading).toBe(true);

    balanceRequests[1]!.resolve(balanceResponse(LINKED, "200"));
    await settle(rt);
    await switchBackToA;
    expect(state(rt)).toMatchObject({
      status: "matching",
      balance: { account: LINKED, data: { publicKey: LINKED, balance: "200" } },
      loading: false,
    });

    // Resolve the earlier request even later: still ignored.
    await settle(rt);
    expect(state(rt).balance?.data.balance).toBe("200");
  });

  it("does not misattribute a balance payload to a different account", async () => {
    fetchMock.mockResolvedValue(balanceResponse(OTHER, "999"));
    freighter.getAddress.mockResolvedValue({ address: LINKED });

    const rt = renderHook(LINKED);
    await settle(rt);

    expect(state(rt).status).toBe("matching");
    expect(state(rt).balance).toBeNull();
    expect(state(rt).loading).toBe(false);
  });

  it("reports unavailable when access is denied and does not fetch a balance", async () => {
    freighter.getAddress.mockResolvedValue({
      address: "",
      error: "User declined access",
    });

    const rt = renderHook(LINKED);
    await settle(rt);

    expect(state(rt)).toMatchObject({
      status: "unavailable",
      detectedAccount: null,
      balance: null,
      loading: false,
    });
    expect(state(rt).error).toMatch(/denied/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rechecks on page focus using read-only account detection", async () => {
    fetchMock.mockResolvedValue(balanceResponse(LINKED, "42"));
    freighter.getAddress.mockResolvedValue({ address: LINKED });

    const rt = renderHook(LINKED);
    await settle(rt);
    expect(freighter.getAddress).toHaveBeenCalledTimes(1);

    const focusHandler = windowMock.addEventListener.mock.calls.find(
      ([event]) => event === "focus",
    )?.[1] as (() => void) | undefined;
    expect(focusHandler).toBeTypeOf("function");

    focusHandler!();
    await settle(rt);
    expect(freighter.getAddress).toHaveBeenCalledTimes(2);
    expect(freighter.requestAccess).not.toHaveBeenCalled();
  });

  it("removes the focus listener on unmount and ignores late responses", async () => {
    const lateDetection = deferred<{ address: string }>();
    freighter.getAddress.mockReturnValueOnce(lateDetection.promise);

    const rt = renderHook(LINKED);
    expect(state(rt).status).toBe("checking");
    expect(windowMock.addEventListener).toHaveBeenCalledTimes(1);
    const [event, handler] = windowMock.addEventListener.mock.calls[0]!;

    rt.unmount();

    expect(windowMock.removeEventListener).toHaveBeenCalledWith(event, handler);
    lateDetection.resolve({ address: LINKED });
    await settle(rt);
    expect(state(rt).status).toBe("checking");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
