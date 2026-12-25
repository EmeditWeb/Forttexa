import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const freighter = vi.hoisted(() => ({
  signFreighterXdr: vi.fn(),
}));

vi.mock("@/lib/auth/freighter", () => freighter);

vi.mock("@/lib/auth/use-auth-session", () => ({
  useAuthSession: () => ({ isOperator: true, loading: false }),
}));

vi.mock("lucide-react", () => ({
  Loader2: () => null,
  Sparkles: () => null,
  ChevronRight: () => null,
  ChevronLeft: () => null,
  ShieldAlert: () => null,
  Play: () => null,
  Hand: () => null,
  RefreshCcw: () => null,
}));

type EffectCallback = () => void | (() => void);

type HookSlot = {
  kind: string;
  value?: unknown;
  deps?: unknown[];
  initialized?: boolean;
  pending?: EffectCallback;
  cleanup?: () => void;
};

type Element = { type: unknown; props: Record<string, unknown> };

function isElement(node: unknown): node is Element {
  return typeof node === "object" && node !== null && "props" in node && "type" in node;
}

function sameDeps(a: unknown[] | undefined, b: unknown[] | undefined) {
  if (a === undefined || b === undefined) return false;
  return a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
}

class Runtime {
  hooks: HookSlot[] = [];
  setters: Array<(next: unknown) => void> = [];
  index = 0;
  stateIndex = 0;
  dirty = false;
  unmounted = false;
  tree: unknown;

  constructor(private component: () => unknown) {}

  private hookSlot(kind: string): HookSlot {
    const index = this.index++;
    let slot = this.hooks[index];
    if (!slot || slot.kind !== kind) {
      slot = { kind };
      this.hooks[index] = slot;
    }
    return slot;
  }

  useState(initial: unknown): [unknown, (next: unknown) => void] {
    const slot = this.hookSlot("state");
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
    this.setters[this.stateIndex] = setState;
    this.stateIndex += 1;
    return [slot.value, setState];
  }

  useRef(initial: unknown) {
    const slot = this.hookSlot("ref");
    if (!slot.initialized) {
      slot.value = { current: initial };
      slot.initialized = true;
    }
    return slot.value as { current: unknown };
  }

  useEffect(effect: EffectCallback, deps?: unknown[]) {
    const slot = this.hookSlot("effect");
    const changed = !slot.initialized || deps === undefined || !sameDeps(slot.deps, deps);
    if (changed) {
      slot.pending = effect;
      slot.deps = deps;
      slot.initialized = true;
    }
  }

  useMemo(factory: () => unknown, deps?: unknown[]) {
    const slot = this.hookSlot("memo");
    if (!slot.initialized || !sameDeps(slot.deps, deps)) {
      slot.value = factory();
      slot.deps = deps;
      slot.initialized = true;
    }
    return slot.value;
  }

  useCallback(callback: unknown, deps?: unknown[]) {
    const slot = this.hookSlot("callback");
    if (!slot.initialized || !sameDeps(slot.deps, deps)) {
      slot.value = callback;
      slot.deps = deps;
      slot.initialized = true;
    }
    return slot.value;
  }

  getState(index: number) {
    return this.hooks.filter((slot) => slot.kind === "state")[index]?.value;
  }

  render() {
    this.index = 0;
    this.stateIndex = 0;
    this.tree = this.component();
    for (const slot of this.hooks) {
      if (slot.kind !== "effect" || !slot.pending) continue;
      const previousCleanup = slot.cleanup;
      slot.cleanup = undefined;
      if (typeof previousCleanup === "function") previousCleanup();
      const cleanup = slot.pending();
      slot.pending = undefined;
      if (typeof cleanup === "function") slot.cleanup = cleanup;
    }
    return this.tree;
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

import { DecisionConsole } from "./decision-console";

const SOURCE = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const DESTINATION = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";
const OTHER_DESTINATION = "GC3C4AKRBQLHOJ45U4XG35ESVWRDECWO5XLDGYADO6DPR3L7KIDVUMML";

const DECISION_DATA = {
  result: {
    decision: "APPROVE",
    explanation: "Approved fixture",
    riskScore: 10,
    triggeredPolicies: [],
    riskFindings: [],
    requiresManualApproval: false,
  },
  auditEntry: { id: "decision-1" },
  usage: { spentXLM: 0, toolCalls: 0 },
};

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

function walk(node: unknown, visit: (element: Element) => void) {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (!isElement(node)) return;
  visit(node);
  walk(node.props.children, visit);
}

function textOf(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return isElement(node) ? textOf(node.props.children) : "";
}

function findButton(rt: Runtime, label: string): Element {
  let found: Element | undefined;
  walk(rt.tree, (element) => {
    if (typeof element.props.onClick === "function" && textOf(element.props.children).includes(label)) {
      found = element;
    }
  });
  if (!found) throw new Error(`Button "${label}" not found`);
  return found;
}

function findInput(rt: Runtime, placeholder: string): Element {
  let found: Element | undefined;
  walk(rt.tree, (element) => {
    if (typeof element.props.onChange === "function" && element.props.placeholder === placeholder) {
      found = element;
    }
  });
  if (!found) throw new Error(`Input "${placeholder}" not found`);
  return found;
}

function treeText(rt: Runtime): string {
  return textOf(rt.tree);
}

async function settle(rt: Runtime, rounds = 40) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    if (rt.dirty) {
      rt.dirty = false;
      rt.render();
    }
  }
}

const fetchMock = vi.fn();
let buildTtlMs = 60_000;
let buildCalls: Array<{ body: Record<string, unknown>; quoteExpiresAt: string }> = [];
let submitCalls: Array<{ body: Record<string, unknown> }> = [];

function jsonResponse(body: unknown) {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: async () => body,
  } as unknown as Response);
}

function defaultFetch(url: string, init?: RequestInit) {
  if (url === "/api/stellar/balance") {
    return jsonResponse({
      configured: true,
      source: "external",
      publicKey: SOURCE,
      network: "TESTNET",
    });
  }
  if (url === "/api/stellar/build-payment") {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const quoteExpiresAt = new Date(Date.now() + buildTtlMs).toISOString();
    buildCalls.push({ body, quoteExpiresAt });
    const count = buildCalls.length;
    return jsonResponse({
      ok: true,
      xdr: `UNSIGNED_XDR_${count}`,
      sourcePublicKey: SOURCE,
      networkPassphrase: "Test SDF Network ; September 2015",
      decisionId: "decision-1",
      quoteExpiresAt,
      buildAuthorization: `auth_${count}`,
    });
  }
  if (url === "/api/stellar/submit-signed") {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    submitCalls.push({ body });
    return jsonResponse({
      ok: true,
      payment: { hash: "deadbeef" },
      explorerUrl: "https://stellar.expert/explorer/testnet/tx/deadbeef",
    });
  }
  throw new Error(`Unexpected fetch: ${url}`);
}

function renderConsole() {
  const rt = new Runtime(() => DecisionConsole());
  runtime = rt;
  rt.render();
  rt.dirty = false;
  return rt;
}

function seedExecuteStep(rt: Runtime) {
  rt.setters[0](4);
  rt.setters[2]("safe-research-payment");
  rt.setters[3](DESTINATION);
  rt.setters[4]("18");
  rt.setters[5](DECISION_DATA);
  rt.setters[6]("decision-1");
  rt.dirty = false;
  rt.render();
}

async function prepare(rt: Runtime) {
  const button = findButton(rt, "Prepare XDR");
  await (button.props.onClick as () => Promise<void>)();
  await settle(rt);
}

beforeEach(() => {
  runtime = null;
  buildTtlMs = 60_000;
  buildCalls = [];
  submitCalls = [];
  freighter.signFreighterXdr.mockReset();
  fetchMock.mockReset().mockImplementation(defaultFetch);
  vi.stubGlobal("fetch", fetchMock);
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  vi.setSystemTime(new Date("2026-01-15T12:00:00.000Z"));
});

afterEach(() => {
  runtime?.unmount();
  runtime = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("DecisionConsole quote expiry (#74)", () => {
  it("expires while Freighter signing is pending and discards the returned signature", async () => {
    buildTtlMs = 10_000;
    const rt = renderConsole();
    seedExecuteStep(rt);
    await prepare(rt);

    expect(rt.setters.length).toBeGreaterThan(12);
    expect(treeText(rt)).toContain("Quote expires in 0:10");
    expect(findButton(rt, "Sign & submit").props.disabled).toBe(false);

    const wallet = deferred<{ ok: true; signedXdr: string; signerAddress: string }>();
    freighter.signFreighterXdr.mockReturnValueOnce(wallet.promise);
    const signing = (findButton(rt, "Sign & submit").props.onClick as () => Promise<void>)();
    await settle(rt);
    expect(freighter.signFreighterXdr).toHaveBeenCalledTimes(1);

    // The quote lapses while the wallet prompt is still open.
    await vi.advanceTimersByTimeAsync(11_000);
    await settle(rt);

    expect(findButton(rt, "Waiting for Freighter").props.disabled).toBe(true);
    expect(treeText(rt)).toContain("Quote expired");

    wallet.resolve({ ok: true, signedXdr: "STALE_SIGNED_XDR", signerAddress: SOURCE });
    await signing;
    await settle(rt);

    expect(submitCalls).toHaveLength(0);
    expect(treeText(rt)).toContain("expired while signing");
    // The stale signature is not shown as a fresh prepared XDR.
    expect(treeText(rt)).not.toContain("XDR prepared");
  });

  it("discards the prepared build and clears old signatures when the destination is edited", async () => {
    const rt = renderConsole();
    seedExecuteStep(rt);
    await prepare(rt);
    expect(buildCalls).toHaveLength(1);
    expect(buildCalls[0]!.body.destination).toBe(DESTINATION);
    expect(findButton(rt, "Sign & submit").props.disabled).toBe(false);

    const destinationInput = findInput(rt, "G... destination public key");
    (destinationInput.props.onChange as (event: { target: { value: string } }) => void)({
      target: { value: OTHER_DESTINATION },
    });
    rt.dirty = false;
    rt.render();
    await settle(rt);

    expect(treeText(rt)).not.toContain("XDR prepared");
    expect(findButton(rt, "Sign & submit").props.disabled).toBe(true);

    // Rebuilding uses the current form value, not the discarded destination.
    await prepare(rt);
    expect(buildCalls).toHaveLength(2);
    expect(buildCalls[1]!.body.destination).toBe(OTHER_DESTINATION);
    expect(rt.getState(12)).toBe("UNSIGNED_XDR_2");
  });

  it("submits a manual signature directly when fresh and rechecks freshness before submission", async () => {
    const rt = renderConsole();
    seedExecuteStep(rt);
    await prepare(rt);

    rt.setters[13]("MANUAL_SIGNED_XDR");
    rt.dirty = false;
    rt.render();
    await settle(rt);

    const submitButton = findButton(rt, "Sign & submit");
    await (submitButton.props.onClick as () => Promise<void>)();
    await settle(rt);

    expect(freighter.signFreighterXdr).not.toHaveBeenCalled();
    expect(submitCalls).toHaveLength(1);
    expect(submitCalls[0]!.body).toMatchObject({
      signedXdr: "MANUAL_SIGNED_XDR",
      decisionId: "decision-1",
      buildAuthorization: "auth_1",
    });
    expect(treeText(rt)).toContain("Payment submitted");

    // A second build whose quote expires before a manual click is not submitted.
    buildCalls = [];
    submitCalls = [];
    buildTtlMs = 10_000;
    await prepare(rt);
    rt.setters[13]("LATE_MANUAL_SIGNED_XDR");
    rt.dirty = false;
    rt.render();
    await settle(rt);
    await vi.advanceTimersByTimeAsync(11_000);
    await settle(rt);

    const expiredButton = findButton(rt, "Sign & submit");
    expect(expiredButton.props.disabled).toBe(true);
    await (expiredButton.props.onClick as () => Promise<void>)();
    await settle(rt);

    expect(submitCalls).toHaveLength(0);
    expect(treeText(rt)).toContain("expired");
  });

  it("rebuilds with current form values after expiry and makes exactly one valid submission", async () => {
    buildTtlMs = 10_000;
    const rt = renderConsole();
    seedExecuteStep(rt);
    await prepare(rt);
    expect(buildCalls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(11_000);
    await settle(rt);

    expect(treeText(rt)).toContain("Quote expired");
    expect(findButton(rt, "Sign & submit").props.disabled).toBe(true);

    // Next build has a fresh server expiry.
    buildTtlMs = 60_000;
    const rebuildButton = findButton(rt, "Rebuild payment");
    await (rebuildButton.props.onClick as () => Promise<void>)();
    await settle(rt);

    expect(buildCalls).toHaveLength(2);
    expect(buildCalls[1]!.body).toMatchObject({
      destination: DESTINATION,
      amountXLM: "18.0000000",
    });
    expect(rt.getState(12)).toBe("UNSIGNED_XDR_2");
    expect(findButton(rt, "Sign & submit").props.disabled).toBe(false);

    freighter.signFreighterXdr.mockResolvedValueOnce({
      ok: true,
      signedXdr: "SIGNED_AFTER_REBUILD",
      signerAddress: SOURCE,
    });
    await (findButton(rt, "Sign & submit").props.onClick as () => Promise<void>)();
    await settle(rt);

    expect(freighter.signFreighterXdr).toHaveBeenCalledTimes(1);
    expect(submitCalls).toHaveLength(1);
    expect(submitCalls[0]!.body).toMatchObject({
      signedXdr: "SIGNED_AFTER_REBUILD",
      decisionId: "decision-1",
      buildAuthorization: "auth_2",
    });
    expect(submitCalls[0]!.body.quoteExpiresAt).toBe(buildCalls[1]!.quoteExpiresAt);
  });
});
