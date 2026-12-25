import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock global.fetch — no browser wallet involved anywhere in this suite.
const fetchMock = vi.fn();
global.fetch = fetchMock;

// Mock heavy leaf dependencies (icons, UI kit, import/export panel).
vi.mock("lucide-react", () => ({ History: () => null }));

vi.mock("@/components/ui/alert", () => ({
  Alert: (props: Record<string, unknown>) => ({ type: "Alert", props }),
  AlertTitle: (props: Record<string, unknown>) => ({ type: "AlertTitle", props }),
  AlertDescription: (props: Record<string, unknown>) => ({ type: "AlertDescription", props }),
}));

vi.mock("@/components/ui/button", () => ({
  Button: (props: Record<string, unknown>) => ({ type: "Button", props }),
}));

vi.mock("@/components/ui/card", () => ({
  Card: (props: Record<string, unknown>) => ({ type: "Card", props }),
  CardHeader: (props: Record<string, unknown>) => ({ type: "CardHeader", props }),
  CardTitle: (props: Record<string, unknown>) => ({ type: "CardTitle", props }),
  CardDescription: (props: Record<string, unknown>) => ({ type: "CardDescription", props }),
  CardContent: (props: Record<string, unknown>) => ({ type: "CardContent", props }),
}));

vi.mock("@/components/ui/input", () => ({
  Input: (props: Record<string, unknown>) => ({ type: "Input", props }),
}));

vi.mock("@/components/policy-import-export", () => ({
  PolicyImportExport: () => null,
}));

// Session stub: operator role, no wallet, no session loading unless a test opts in.
const sessionState = vi.hoisted(() => ({
  loading: false,
  sessionLoading: false,
  isOperator: true,
  authenticated: false,
  userId: undefined as string | undefined,
  wallet: undefined as string | undefined,
  email: undefined as string | undefined,
}));
const DEFAULT_SESSION = {
  loading: false,
  sessionLoading: false,
  isOperator: true,
  authenticated: false,
  userId: undefined,
  wallet: undefined,
  email: undefined,
};
vi.mock("@/lib/auth/use-auth-session", () => ({
  useAuthSession: () => ({ ...sessionState }),
}));

// Mock React state so the component can be driven without a DOM.
let hookIndex = 0;
let refIndex = 0;
const states: unknown[] = [];
const setters: Array<(value: unknown) => void> = [];
const refs: Array<{ current: unknown }> = [];
const effectCbs: Array<() => void> = [];
let mockEffectCb: (() => void) | null = null;

vi.mock("react", async () => {
  const original = await vi.importActual<typeof import("react")>("react");
  return {
    ...original,
    useState: (initialValue: unknown) => {
      const currentIndex = hookIndex;
      hookIndex++;
      if (states.length <= currentIndex) {
        const value =
          typeof initialValue === "function" ? (initialValue as () => unknown)() : initialValue;
        states.push(value);
        setters.push((newValue: unknown) => {
          if (typeof newValue === "function") {
            states[currentIndex] = (newValue as (prev: unknown) => unknown)(states[currentIndex]);
          } else {
            states[currentIndex] = newValue;
          }
        });
      }
      return [states[currentIndex], setters[currentIndex]];
    },
    useEffect: (effect: () => void) => {
      effectCbs.push(effect);
      mockEffectCb = effect;
    },
    useRef: (initialValue: unknown) => {
      const currentIndex = refIndex;
      refIndex += 1;
      if (refs.length <= currentIndex) {
        refs.push({ current: initialValue });
      }
      return refs[currentIndex];
    },
    useCallback: (fn: unknown) => fn,
    useMemo: (fn: () => unknown) => fn(),
  };
});

import { PolicyEditor } from "./policy-editor";
import { PolicyConflicts } from "./policy-conflicts";
import { POLICY_DRAFT_SCHEMA_VERSION, policyDraftStorageKey } from "@/lib/policy/draft-recovery";
import type { PolicyValidationGate } from "@/lib/policy/activation";
import type { SelectiveRestorePreview } from "@/lib/validation/diff";
import type { PolicyConfig } from "@/lib/types/domain";

const POLICY: PolicyConfig = {
  allowedDomains: ["api.example.com"],
  blockedDomains: ["malicious.com"],
  allowedTools: ["research-pro"],
  blockedTools: ["shadow-shell"],
  perTxCapXLM: 150,
  dailyCapXLM: 300,
  maxToolCallsPerDay: 10,
  riskThreshold: 80,
  allowedHours: { start: 6, end: 23 },
};

type MockResponse = { ok: boolean; status: number; body: unknown };
type FetchInit = { method?: string; body?: string };

function setupFetch(options: {
  validate?: MockResponse;
  policyPost?: MockResponse;
  compare?: MockResponse;
  history?: unknown[];
  policyPosts?: MockResponse[];
  policyGets?: MockResponse[];
}) {
  let policyPostIndex = 0;
  let policyGetIndex = 0;
  fetchMock.mockImplementation(async (url: string, init?: FetchInit) => {
    const method = init?.method ?? "GET";

    if (url === "/api/policy/validate" && method === "POST") {
      const response = options.validate ?? { ok: false, status: 400, body: {} };
      return {
        ok: response.ok,
        status: response.status,
        json: async () => response.body,
      };
    }

    if (url === "/api/policy" && method === "POST") {
      const response =
        options.policyPosts?.[policyPostIndex++] ??
        options.policyPost ??
        { ok: false, status: 400, body: {} };
      return {
        ok: response.ok,
        status: response.status,
        json: async () => response.body,
      };
    }

    if (url === "/api/policy/rollback/compare" && method === "POST") {
      const response = options.compare ?? { ok: false, status: 400, body: {} };
      return {
        ok: response.ok,
        status: response.status,
        json: async () => response.body,
      };
    }

    if (url === "/api/policy") {
      const response = options.policyGets?.[policyGetIndex++];
      if (response) {
        return {
          ok: response.ok,
          status: response.status,
          json: async () => response.body,
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ policy: POLICY, updatedAt: "2026-09-30T00:00:00.000Z", version: 1 }),
      };
    }

    if (url.startsWith("/api/policy/history")) {
      return { ok: true, status: 200, json: async () => ({ entries: options.history ?? [] }) };
    }

    throw new Error(`Unexpected fetch: ${method} ${url}`);
  });
}

async function flush() {
  for (let i = 0; i < 20; i++) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

type Tree = { type?: unknown; props?: Record<string, unknown> };

function renderEditor() {
  hookIndex = 0;
  refIndex = 0;
  return PolicyEditor({
    networkMatches: true,
    networkFingerprint: "testnet",
  }) as unknown as Tree;
}

function findByTestId(node: unknown, testId: string): Tree | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findByTestId(child, testId);
      if (hit) return hit;
    }
    return undefined;
  }
  if (node && typeof node === "object" && "props" in (node as Tree)) {
    const tree = node as Tree & { type?: unknown };
    if (tree.props?.["data-testid"] === testId) return tree;
    if (typeof tree.type === "function") {
      const hit = findByTestId((tree.type as (props: unknown) => unknown)(tree.props), testId);
      if (hit) return hit;
    }
    return findByTestId(tree.props?.children, testId);
  }
  return undefined;
}

function findByAriaLabel(node: unknown, label: string): Tree | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findByAriaLabel(child, label);
      if (hit) return hit;
    }
    return undefined;
  }
  if (node && typeof node === "object" && "props" in (node as Tree)) {
    const tree = node as Tree;
    if (tree.props?.["aria-label"] === label) return tree;
    return findByAriaLabel(tree.props?.children, label);
  }
  return undefined;
}

function findByType(node: unknown, type: unknown): Tree | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findByType(child, type);
      if (hit) return hit;
    }
    return undefined;
  }
  if (node && typeof node === "object" && "props" in (node as Tree)) {
    const tree = node as Tree;
    if (tree.type === type) return tree;
    return findByType(tree.props?.children, type);
  }
  return undefined;
}

function countByRole(node: unknown, role: string): number {
  if (Array.isArray(node)) return node.reduce((count, child) => count + countByRole(child, role), 0);
  if (node && typeof node === "object" && "props" in (node as Tree)) {
    const tree = node as Tree;
    return Number(tree.props?.role === role) + countByRole(tree.props?.children, role);
  }
  return 0;
}

function click(tree: Tree | undefined) {
  expect(tree).toBeDefined();
  const onClick = tree!.props!.onClick as () => void;
  onClick();
}

function treeText(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(treeText).join("");
  if (node && typeof node === "object" && "props" in (node as Tree)) {
    const tree = node as Tree & { type?: unknown };
    if (typeof tree.type === "function") {
      return treeText((tree.type as (props: unknown) => unknown)(tree.props));
    }
    return treeText(tree.props?.children);
  }
  return "";
}

function policyPostCalls(): Array<{ url: string; init: FetchInit }> {
  return fetchMock.mock.calls
    .filter(
      ([url, init]) =>
        url === "/api/policy" && (init as FetchInit | undefined)?.method === "POST",
    )
    .map(([url, init]) => ({ url: url as string, init: init as FetchInit }));
}

// State slot indices for PolicyEditor's useState sequence (documented order).
const STATUS_INDEX = 8;
const VALIDATION_GATE_INDEX = 21;
const OPEN_SECTIONS_INDEX = 26;

const getStatus = () => states[STATUS_INDEX] as string;
const getGate = () => states[VALIDATION_GATE_INDEX] as PolicyValidationGate;
const getOpenSections = () => states[OPEN_SECTIONS_INDEX] as Record<string, boolean>;
const getPolicy = () => states[0] as PolicyConfig | null;

const HISTORICAL_POLICY: PolicyConfig = {
  ...POLICY,
  allowedDomains: ["legacy.example.com"],
  allowedTools: ["legacy-tool"],
  blockedTools: ["shadow-shell", "old-shell"],
};

const HISTORY_ENTRIES = [
  { version: 2, updatedAt: "2026-09-30T00:00:00.000Z", updatedBy: "operator", policy: POLICY },
  { version: 1, updatedAt: "2026-09-01T00:00:00.000Z", updatedBy: "operator", policy: HISTORICAL_POLICY },
];

function setupSelectiveFetch(options: {
  history?: typeof HISTORY_ENTRIES;
  currentPolicy?: PolicyConfig;
  currentVersion?: number;
  validate?: MockResponse;
  policyPost?: MockResponse;
} = {}) {
  const currentPolicy = options.currentPolicy ?? POLICY;
  const currentVersion = options.currentVersion ?? 2;

  fetchMock.mockImplementation(async (url: string, init?: FetchInit) => {
    const method = init?.method ?? "GET";

    if (url === "/api/stellar/network-config") {
      return { ok: true, status: 200, json: async () => ({ valid: true, fingerprint: "testnet" }) };
    }

    if (url === "/api/policy/validate" && method === "POST") {
      const response = options.validate ?? { ok: true, status: 200, body: { valid: true, data: currentPolicy } };
      return { ok: response.ok, status: response.status, json: async () => response.body };
    }

    if (url === "/api/policy" && method === "POST") {
      const response = options.policyPost ?? { ok: false, status: 400, body: {} };
      return { ok: response.ok, status: response.status, json: async () => response.body };
    }

    if (url === "/api/policy") {
      return {
        ok: true,
        status: 200,
        json: async () => ({ policy: currentPolicy, updatedAt: "2026-09-30T00:00:00.000Z", version: currentVersion }),
      };
    }

    if (url.startsWith("/api/policy/history")) {
      return { ok: true, status: 200, json: async () => ({ entries: options.history ?? HISTORY_ENTRIES }) };
    }

    if (url.startsWith("/api/policy/rollback/preview")) {
      throw new Error("Rollback preview should not be called in selective restore tests.");
    }

    throw new Error(`Unexpected fetch: ${method} ${url}`);
  });
}

// Additional state slots appended after the existing PolicyEditor hooks.
const RESTORE_VERSION_INDEX = 39;
const RESTORE_SELECTED_INDEX = 40;
const RESTORE_PREVIEW_INDEX = 41;
const RESTORE_STATUS_INDEX = 42;

function changeInput(tree: Tree | undefined, value: string) {
  expect(tree).toBeDefined();
  (tree!.props!.onChange as (event: { target: { value: string } }) => void)({ target: { value } });
}

function changeCheckbox(tree: Tree | undefined) {
  expect(tree).toBeDefined();
  (tree!.props!.onChange as () => void)();
}

async function loadEditorWithSelectiveFetch(options?: Parameters<typeof setupSelectiveFetch>[0]) {
  setupSelectiveFetch(options);
  renderEditor();
  expect(mockEffectCb).not.toBeNull();
  mockEffectCb!();
  await flush();
  return renderEditor();
}

describe("PolicyEditor selective restore (#96)", () => {
  beforeEach(() => {
    hookIndex = 0;
    states.length = 0;
    setters.length = 0;
    mockEffectCb = null;
    fetchMock.mockReset();
    sessionState.loading = false;
    sessionState.isOperator = true;
  });

  it("previews and applies restoring a single selected list onto the current baseline", async () => {
    await loadEditorWithSelectiveFetch();

    click(findByTestId(renderEditor(), "selective-restore-version-1"));
    expect(states[RESTORE_VERSION_INDEX]).toBe(1);

    // Deselect every changed list except allowedTools.
    changeCheckbox(findByTestId(renderEditor(), "selective-restore-list-allowedDomains"));
    changeCheckbox(findByTestId(renderEditor(), "selective-restore-list-blockedTools"));
    click(findByTestId(renderEditor(), "preview-selective-restore"));

    const preview = states[RESTORE_PREVIEW_INDEX] as SelectiveRestorePreview;
    expect(preview).not.toBeNull();
    expect(preview.draft.allowedTools).toEqual(["legacy-tool"]);
    expect(preview.draft.allowedDomains).toEqual(POLICY.allowedDomains);
    expect(preview.diff.changes.map((change) => change.path)).toEqual([
      "allowedTools[legacy-tool]",
      "allowedTools[research-pro]",
    ]);

    const tree = renderEditor();
    const diffText = treeText(findByTestId(tree, "selective-restore-diff"));
    expect(diffText).toContain("allowedTools[legacy-tool]");
    expect(diffText).not.toContain("allowedDomains[legacy.example.com]");

    click(findByTestId(tree, "apply-selective-restore"));
    expect(states[3]).toBe("legacy-tool");
    expect(states[1]).toBe("api.example.com");
    expect(states[4]).toBe("shadow-shell");
    expect(getGate().status).toBe("idle");
    expect(policyPostCalls()).toHaveLength(0);
  });

  it("combines multiple selected lists into one draft preview", async () => {
    await loadEditorWithSelectiveFetch();

    click(findByTestId(renderEditor(), "selective-restore-version-1"));
    expect(states[RESTORE_SELECTED_INDEX]).toEqual([
      "allowedDomains",
      "allowedTools",
      "blockedTools",
    ]);
    click(findByTestId(renderEditor(), "preview-selective-restore"));

    const preview = states[RESTORE_PREVIEW_INDEX] as SelectiveRestorePreview;
    expect(preview.draft.allowedDomains).toEqual(["legacy.example.com"]);
    expect(preview.draft.allowedTools).toEqual(["legacy-tool"]);
    expect(preview.draft.blockedTools).toEqual(["shadow-shell", "old-shell"]);
    expect(preview.draft.blockedDomains).toEqual(POLICY.blockedDomains);

    const diffText = treeText(findByTestId(renderEditor(), "selective-restore-diff"));
    expect(diffText).toContain("allowedDomains[legacy.example.com]");
    expect(diffText).toContain("allowedTools[legacy-tool]");
    expect(diffText).toContain("blockedTools[old-shell]");

    click(findByTestId(renderEditor(), "apply-selective-restore"));
    expect(states[1]).toBe("legacy.example.com");
    expect(states[3]).toBe("legacy-tool");
    expect(states[4]).toBe("shadow-shell\nold-shell");
    expect(policyPostCalls()).toHaveLength(0);
  });

  it("cancels a selective restore preview without changing the draft", async () => {
    await loadEditorWithSelectiveFetch();

    click(findByTestId(renderEditor(), "selective-restore-version-1"));
    click(findByTestId(renderEditor(), "preview-selective-restore"));
    expect(states[RESTORE_PREVIEW_INDEX]).not.toBeNull();

    click(findByTestId(renderEditor(), "cancel-selective-restore"));

    expect(states[RESTORE_VERSION_INDEX]).toBeNull();
    expect(states[RESTORE_SELECTED_INDEX]).toEqual([]);
    expect(states[RESTORE_PREVIEW_INDEX]).toBeNull();
    expect(states[RESTORE_STATUS_INDEX]).toBe("Selective restore canceled. No changes were applied.");
    expect(states[1]).toBe("api.example.com");
    expect(states[3]).toBe("research-pro");
    expect(policyPostCalls()).toHaveLength(0);
  });

  it("invalidates the preview and reports a version conflict before save", async () => {
    await loadEditorWithSelectiveFetch({
      policyPost: {
        ok: false,
        status: 409,
        body: {
          error: "Policy was changed by another operator.",
          code: "POLICY_VERSION_CONFLICT",
          expectedVersion: 2,
          currentVersion: 3,
          currentUpdatedAt: "2026-10-01T00:00:00.000Z",
        },
      },
    });

    click(findByTestId(renderEditor(), "selective-restore-version-1"));
    click(findByTestId(renderEditor(), "preview-selective-restore"));
    click(findByTestId(renderEditor(), "apply-selective-restore"));

    // Applying only updates the draft; validation and explicit save are still needed.
    expect(policyPostCalls()).toHaveLength(0);
    click(findByTestId(renderEditor(), "validate-draft-button"));
    await flush();
    click(findByTestId(renderEditor(), "activate-policy-button"));
    await flush();

    expect(getStatus()).toBe("Conflict: server is at v3, your edit was based on v2.");
    expect(states[RESTORE_PREVIEW_INDEX]).toBeNull();
    expect(states[RESTORE_STATUS_INDEX]).toContain("version conflict");
    const tree = renderEditor();
    expect(treeText(tree)).toContain("Save conflict — another operator edited this policy");
    expect(policyPostCalls()).toHaveLength(1);
    expect(policyPostCalls()[0]!.init.body).toContain('"expectedVersion":2');
  });

  it("invalidates an existing preview when the baseline version changes on reload", async () => {
    await loadEditorWithSelectiveFetch();

    click(findByTestId(renderEditor(), "selective-restore-version-1"));
    click(findByTestId(renderEditor(), "preview-selective-restore"));
    expect(states[RESTORE_PREVIEW_INDEX]).not.toBeNull();

    // The server baseline moved to version 3 before the operator saved.
    setupSelectiveFetch({ currentVersion: 3 });
    click(findByTestId(renderEditor(), "reload-policy-button"));
    await flush();

    expect(states[RESTORE_VERSION_INDEX]).toBeNull();
    expect(states[RESTORE_PREVIEW_INDEX]).toBeNull();
    expect(states[6]).toBe(3);
    expect(policyPostCalls()).toHaveLength(0);
  });

  it("preserves viewer restrictions for selective restore controls", async () => {
    sessionState.isOperator = false;
    await loadEditorWithSelectiveFetch();

    const versionButton = findByTestId(renderEditor(), "selective-restore-version-1");
    expect(versionButton?.props?.disabled).toBe(true);

    // Bypassing the disabled button must not open a preview or change the draft.
    click(versionButton);
    expect(states[RESTORE_VERSION_INDEX]).toBeNull();
    expect(getStatus()).toContain("Viewer role is read-only");
    expect(policyPostCalls()).toHaveLength(0);
  });
});

describe("PolicyEditor activation gate", () => {
  beforeEach(() => {
    hookIndex = 0;
    refIndex = 0;
    states.length = 0;
    setters.length = 0;
    refs.length = 0;
    effectCbs.length = 0;
    mockEffectCb = null;
    Object.assign(sessionState, DEFAULT_SESSION);
    fetchMock.mockReset();
    sessionState.loading = false;
    sessionState.isOperator = true;
  });

  it("keeps activate disabled until the validate route accepts the draft", async () => {
    const apiMessage = "Too small: expected number to be >0";
    setupFetch({
      validate: {
        ok: false,
        status: 400,
        body: {
          valid: false,
          errors: [`perTxCapXLM: ${apiMessage}`],
          fieldErrors: { perTxCapXLM: [apiMessage] },
        },
      },
    });

    renderEditor();
    expect(mockEffectCb).not.toBeNull();
    mockEffectCb!();
    await flush();
    expect(getStatus()).toBe("Policy loaded.");

    // Gate is closed before any successful validation.
    let activateButton = findByTestId(renderEditor(), "activate-policy-button");
    expect(activateButton?.props?.disabled).toBe(true);

    // Run validation — it fails with the API's field errors.
    click(findByTestId(renderEditor(), "validate-draft-button"));
    await flush();

    expect(getGate().status).toBe("invalid");
    expect(getGate().fieldErrors).toEqual({ perTxCapXLM: [apiMessage] });

    activateButton = findByTestId(renderEditor(), "activate-policy-button");
    expect(activateButton?.props?.disabled).toBe(true);

    // The editor shows the API error for that rule, verbatim.
    const alert = findByTestId(renderEditor(), "policy-validation-status");
    expect(alert).toBeDefined();
    expect(treeText(alert)).toContain(`perTxCapXLM: ${apiMessage}`);
  });

  it("does not activate an invalid document, even if activate is triggered directly", async () => {
    setupFetch({
      validate: {
        ok: false,
        status: 422,
        body: {
          valid: false,
          errors: ['Duplicate rule identifier "dup.example.com" found in allowedDomains.'],
          code: "DUPLICATE_RULE_IDENTIFIER",
        },
      },
    });

    renderEditor();
    mockEffectCb!();
    await flush();

    // Bypass attempt: invoke the handler even though the button is disabled.
    click(findByTestId(renderEditor(), "activate-policy-button"));
    await flush();

    expect(policyPostCalls()).toHaveLength(0);
    expect(getGate().status).toBe("invalid");
    expect(getStatus()).toContain("Activation blocked");

    // The duplicate-rule API error is shown unmodified.
    expect(treeText(findByTestId(renderEditor(), "policy-validation-status"))).toContain(
      'Duplicate rule identifier "dup.example.com" found in allowedDomains.',
    );
  });

  it("activates a valid document exactly once", async () => {
    setupFetch({
      validate: { ok: true, status: 200, body: { valid: true, data: POLICY } },
      policyPost: {
        ok: true,
        status: 200,
        body: { policy: POLICY, updatedAt: "2026-09-30T01:00:00.000Z", version: 2 },
      },
    });

    renderEditor();
    mockEffectCb!();
    await flush();
    expect(getStatus()).toBe("Policy loaded.");

    // Validate the draft first.
    click(findByTestId(renderEditor(), "validate-draft-button"));
    await flush();
    expect(getGate().status).toBe("valid");

    const activateButton = findByTestId(renderEditor(), "activate-policy-button");
    expect(activateButton?.props?.disabled).toBe(false);

    click(activateButton);
    await flush();

    expect(getStatus()).toBe("Policy activated successfully.");
    const tree = renderEditor();
    const statusRegion = findByTestId(tree, "policy-status");
    expect(statusRegion?.props?.role).toBe("status");
    expect(treeText(statusRegion)).toContain("Policy activated successfully.");
    expect(countByRole(tree, "status")).toBe(1);
    expect(policyPostCalls()).toHaveLength(1);
    expect(policyPostCalls()[0].init.body).toContain('"expectedVersion":1');
  });

  it("announces save conflicts and reload outcomes in the existing status region", async () => {
    setupFetch({
      validate: { ok: true, status: 200, body: { valid: true, data: POLICY } },
      policyPost: {
        ok: false,
        status: 409,
        body: {
          error: "Policy was changed by another operator.",
          expectedVersion: 1,
          currentVersion: 2,
        },
      },
    });

    renderEditor();
    mockEffectCb!();
    await flush();

    click(findByTestId(renderEditor(), "validate-draft-button"));
    await flush();
    click(findByTestId(renderEditor(), "activate-policy-button"));
    await flush();

    expect(getStatus()).toBe("Conflict: server is at v2, your edit was based on v1.");
    let statusRegion = findByTestId(renderEditor(), "policy-status");
    expect(statusRegion?.props?.role).toBe("status");
    expect(treeText(statusRegion)).toContain("Conflict: server is at v2, your edit was based on v1.");
    expect(treeText(renderEditor())).toContain("Save conflict — another operator edited this policy");

    click(findByTestId(renderEditor(), "reload-latest-policy-button"));
    await flush();

    expect(getStatus()).toBe(
      "Reloaded latest policy from server. Local edits discarded — please re-enter your changes.",
    );
    statusRegion = findByTestId(renderEditor(), "policy-status");
    expect(statusRegion?.props?.role).toBe("status");
    expect(treeText(statusRegion)).toContain(
      "Reloaded latest policy from server. Local edits discarded — please re-enter your changes.",
    );
  });

  it("reconciles independent and conflicting edits, then rebases a second conflict", async () => {
    const serverV2: PolicyConfig = {
      ...POLICY,
      perTxCapXLM: 200,
      dailyCapXLM: 450,
    };
    const serverV3: PolicyConfig = {
      ...serverV2,
      perTxCapXLM: 210,
      riskThreshold: 70,
    };
    setupFetch({
      validate: { ok: true, status: 200, body: { valid: true, data: POLICY } },
      policyGets: [
        { ok: true, status: 200, body: { policy: POLICY, updatedAt: "v1", version: 1 } },
        { ok: true, status: 200, body: { policy: serverV2, updatedAt: "v2", version: 2 } },
        { ok: true, status: 200, body: { policy: serverV3, updatedAt: "v3", version: 3 } },
      ],
      policyPosts: [
        {
          ok: false,
          status: 409,
          body: { error: "conflict", expectedVersion: 1, currentVersion: 2 },
        },
        {
          ok: false,
          status: 409,
          body: { error: "conflict again", expectedVersion: 2, currentVersion: 3 },
        },
      ],
    });

    renderEditor();
    mockEffectCb!();
    await flush();

    const capInput = findByTestId(renderEditor(), "per-tx-cap-input");
    const onChange = capInput?.props?.onChange as (event: { target: { value: string } }) => void;
    onChange({ target: { value: "175" } });
    click(findByTestId(renderEditor(), "validate-draft-button"));
    await flush();
    click(findByTestId(renderEditor(), "activate-policy-button"));
    await flush();

    click(findByTestId(renderEditor(), "reconcile-policy-conflict-button"));
    await flush();
    expect(findByTestId(renderEditor(), "policy-merge-preview")).toBeDefined();
    expect(treeText(renderEditor())).toContain("Daily spending cap");

    const localRadio = findByTestId(renderEditor(), "merge-local-perTxCapXLM");
    expect(localRadio).toBeDefined();
    (localRadio?.props?.onChange as () => void)();
    click(findByTestId(renderEditor(), "apply-policy-merge-button"));

    expect(getPolicy()?.perTxCapXLM).toBe(175);
    expect(getPolicy()?.dailyCapXLM).toBe(450);
    expect(getPolicy()?.perTxCapStroops).toBe("1750000000");
    expect(getStatus()).toContain("unsaved draft based on v2");
    expect(getGate().status).toBe("idle");
    expect(policyPostCalls()).toHaveLength(1);

    click(findByTestId(renderEditor(), "validate-draft-button"));
    await flush();
    click(findByTestId(renderEditor(), "activate-policy-button"));
    await flush();
    expect(policyPostCalls()[1]?.init.body).toContain('"expectedVersion":2');

    click(findByTestId(renderEditor(), "reconcile-policy-conflict-button"));
    await flush();
    expect(treeText(renderEditor())).toContain("Three-way merge preview against v3");
    (findByTestId(renderEditor(), "merge-local-perTxCapXLM")?.props?.onChange as () => void)();
    click(findByTestId(renderEditor(), "apply-policy-merge-button"));

    expect(getPolicy()?.perTxCapXLM).toBe(175);
    expect(getPolicy()?.dailyCapXLM).toBe(450);
    expect(getPolicy()?.riskThreshold).toBe(70);
    expect(getStatus()).toContain("unsaved draft based on v3");
    expect(policyPostCalls()).toHaveLength(2);
  });
});

// State slot indices added by the read-only rule history panel.
const RULE_QUERY_INDEX = 29;
const INSPECTED_RULE_INDEX = 30;
const INSPECTED_VERSION_INDEX = 31;

const TRACE_HISTORY = [
  {
    version: 1,
    updatedAt: "2026-01-01T00:00:00.000Z",
    policy: { ...POLICY, allowedDomains: ["api.example.com"], blockedDomains: ["malicious.com"] },
  },
  {
    version: 2,
    updatedAt: "2026-01-02T00:00:00.000Z",
    policy: { ...POLICY, allowedDomains: [], blockedDomains: ["malicious.com", "api.example.com"] },
  },
];

describe("PolicyEditor validation error navigation", () => {
  beforeEach(() => {
    hookIndex = 0;
    states.length = 0;
    setters.length = 0;
    mockEffectCb = null;
    fetchMock.mockReset();
  });

  async function validateWithFieldErrors() {
    setupFetch({
      validate: {
        ok: false,
        status: 400,
        body: {
          valid: false,
          errors: [
            "perTxCapXLM: Too small: expected number to be >0",
            "memoRequiredDestinations.4: Too small: expected string to have >=3 characters",
            "legacyField: Unrecognized key: legacyField",
          ],
          fieldErrors: {
            perTxCapXLM: ["Too small: expected number to be >0"],
            "memoRequiredDestinations.4": ["Too small: expected string to have >=3 characters"],
            legacyField: ["Unrecognized key: legacyField"],
          },
        },
      },
    });

    renderEditor();
    mockEffectCb!();
    await flush();
    click(findByTestId(renderEditor(), "validate-draft-button"));
    await flush();
  }

  it("renders a keyboard-accessible error summary, opens the section and focuses the control", async () => {
    await validateWithFieldErrors();

    let tree = renderEditor();
    const alert = findByTestId(tree, "policy-validation-status");
    expect(treeText(alert)).toContain("perTxCapXLM: Too small: expected number to be >0");
    expect(treeText(alert)).toContain("memoRequiredDestinations.4: Too small: expected string to have >=3 characters");
    expect(treeText(alert)).toContain("legacyField: Unrecognized key: legacyField");

    const first = findByTestId(tree, "validation-error-0");
    const second = findByTestId(tree, "validation-error-1");
    const third = findByTestId(tree, "validation-error-2");
    expect(first?.props?.type).toBe("button");
    expect(first?.props?.["data-error-path"]).toBe("perTxCapXLM");
    expect(second?.props?.["data-error-path"]).toBe("memoRequiredDestinations.4");
    expect(third?.props?.["data-error-path"]).toBe("legacyField");

    const focused: string[] = [];
    const globalScope = globalThis as { document?: unknown };
    const previousDocument = globalScope.document;
    globalScope.document = {
      getElementById: (id: string) => ({ focus: () => focused.push(id) }),
      querySelector: (selector: string) => {
        const match = /data-validation-error-index="(\d+)"/.exec(selector);
        return { focus: () => focused.push(`item-${match?.[1]}`) };
      },
    };

    try {
      states[OPEN_SECTIONS_INDEX] = { allowedDomains: false, memoDestinations: false };

      click(first);
      expect(focused).toContain("policy-field-perTxCapXLM");
      expect(getOpenSections().limits).toBe(true);

      // Removed repeated row: falls back to the list section.
      click(second);
      expect(focused).toContain("policy-section-memoDestinations");
      expect(getOpenSections().memoDestinations).toBe(true);

      // Unknown path: no control to focus, no crash.
      const beforeUnknown = focused.length;
      click(third);
      expect(focused.length).toBe(beforeUnknown);

      // Keyboard navigation: ArrowDown moves focus to the next summary item.
      const preventDefault = vi.fn();
      const onKeyDown = first!.props!.onKeyDown as (event: {
        key: string;
        preventDefault: () => void;
      }) => void;
      onKeyDown({ key: "ArrowDown", preventDefault });
      expect(preventDefault).toHaveBeenCalled();
      expect(focused).toContain("item-1");

      const notNavigation = vi.fn();
      onKeyDown({ key: "Enter", preventDefault: notNavigation });
      expect(notNavigation).not.toHaveBeenCalled();
    } finally {
      if (previousDocument === undefined) {
        delete globalScope.document;
      } else {
        globalScope.document = previousDocument;
      }
    }
  });

  it("hides the summary once the draft changes after validation", async () => {
    await validateWithFieldErrors();

    expect(getGate().status).toBe("invalid");
    expect(findByTestId(renderEditor(), "policy-validation-summary")).toBeDefined();

    // Edit the draft: the failed gate no longer applies to this exact document.
    states[1] = "edited.example.com";
    const tree = renderEditor();
    expect(findByTestId(tree, "policy-validation-status")).toBeUndefined();
    expect(findByTestId(tree, "policy-validation-summary")).toBeUndefined();
    expect(findByTestId(tree, "activate-policy-button")?.props?.disabled).toBe(true);
  });

  it("discards an out-of-order validation response", async () => {
    type MockResponseLike = { ok: boolean; status: number; json: () => Promise<unknown> };
    const pending: Array<(response: MockResponseLike) => void> = [];

    fetchMock.mockImplementation((url: string, init?: FetchInit) => {
      const method = init?.method ?? "GET";
      if (url === "/api/policy/validate" && method === "POST") {
        return new Promise<MockResponseLike>((resolve) => {
          pending.push(resolve);
        });
      }
      if (url === "/api/policy") {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ policy: POLICY, updatedAt: "2026-09-30T00:00:00.000Z", version: 1 }),
        });
      }
      if (url.startsWith("/api/policy/history")) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ entries: [] }) });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    renderEditor();
    mockEffectCb!();
    await flush();

    click(findByTestId(renderEditor(), "validate-draft-button"));
    pending[0]!;
    click(findByTestId(renderEditor(), "validate-draft-button"));
    expect(pending).toHaveLength(2);

    // The newer validation resolves first and unlocks activation.
    pending[1]({ ok: true, status: 200, json: async () => ({ valid: true, data: POLICY }) });
    await flush();
    expect(getGate().status).toBe("valid");

    // The older failure resolves last and must not overwrite the newer result.
    pending[0]({
      ok: false,
      status: 400,
      json: async () => ({
        valid: false,
        errors: ["perTxCapXLM: stale error"],
        fieldErrors: { perTxCapXLM: ["stale error"] },
      }),
    });
    await flush();

    expect(getGate().status).toBe("valid");
    expect(getGate().errors).toEqual([]);
    expect(findByTestId(renderEditor(), "activate-policy-button")?.props?.disabled).toBe(false);
    expect(treeText(renderEditor())).not.toContain("stale error");
  });
});

describe("PolicyEditor rollback conflict comparison view", () => {
  const HISTORY = [
    {
      version: 2,
      updatedAt: "2026-09-29T00:00:00.000Z",
      updatedBy: "operator",
      policy: { ...POLICY, perTxCapXLM: 160 },
    },
    {
      version: 1,
      updatedAt: "2026-09-28T00:00:00.000Z",
      updatedBy: "operator",
      policy: POLICY,
    },
  ];

  const OK_COMPARISON = {
    status: "ok",
    baseVersion: 1,
    candidateVersion: 2,
    conflicts: [
      {
        paymentId: "pay-1",
        classification: "changed",
        base: {
          paymentId: "pay-1",
          reasonCode: "ROLLBACK_WOULD_REQUIRE_APPROVAL",
          ruleIds: ["PER_TX_CAP_EXCEEDED"],
        },
        candidate: {
          paymentId: "pay-1",
          reasonCode: "ROLLBACK_WOULD_BLOCK",
          ruleIds: ["BLOCKED_TOOL"],
        },
      },
    ],
    counts: { new: 0, resolved: 0, changed: 1 },
    reasonCounts: {
      new: { ROLLBACK_WOULD_BLOCK: 0, ROLLBACK_WOULD_REQUIRE_APPROVAL: 0 },
      resolved: { ROLLBACK_WOULD_BLOCK: 0, ROLLBACK_WOULD_REQUIRE_APPROVAL: 0 },
      changed: { ROLLBACK_WOULD_BLOCK: 1, ROLLBACK_WOULD_REQUIRE_APPROVAL: 0 },
    },
  };

  beforeEach(() => {
    hookIndex = 0;
    states.length = 0;
    setters.length = 0;
    mockEffectCb = null;
    fetchMock.mockReset();
  });

  async function selectVersionsAndCompare(compare: MockResponse) {
    setupFetch({ history: HISTORY, compare });
    renderEditor();
    mockEffectCb!();
    await flush();

    click(findByAriaLabel(renderEditor(), "Select version 1 as diff baseline (A)"));
    click(findByAriaLabel(renderEditor(), "Select version 2 as diff comparison (B)"));
    const compareButton = findByTestId(renderEditor(), "compare-conflicts-button");
    expect(compareButton).toBeDefined();
    click(compareButton);
    await flush();
    return renderEditor();
  }

  it("shows per-reason counts for the read-only comparison without activating a revision", async () => {
    const tree = await selectVersionsAndCompare({
      ok: true,
      status: 200,
      body: OK_COMPARISON,
    });

    const text = treeText(tree);
    expect(text).toContain("Rollback conflict comparison");
    expect(text).toContain("0 new, 0 resolved, 1 changed");
    expect(treeText(findByTestId(tree, "conflict-count-changed"))).toContain("changed");
    expect(treeText(findByTestId(tree, "rollback-conflict-comparison"))).toContain("pay-1");
    expect(treeText(findByTestId(tree, "rollback-conflict-comparison"))).toContain(
      "Read-only comparison. Neither revision was activated.",
    );
    expect(policyPostCalls()).toHaveLength(0);

    const compareCall = fetchMock.mock.calls.find(
      ([url]) => url === "/api/policy/rollback/compare",
    );
    expect(JSON.parse((compareCall?.[1] as FetchInit).body as string)).toEqual({
      baseVersion: 1,
      candidateVersion: 2,
    });
  });

  it("distinguishes a missing revision from an empty comparison", async () => {
    const missingTree = await selectVersionsAndCompare({
      ok: false,
      status: 404,
      body: { status: "missing-revisions", missingVersions: [7] },
    });
    expect(treeText(missingTree)).toContain("Missing revision(s)");
    expect(treeText(findByTestId(missingTree, "rollback-conflict-comparison"))).toContain("7");

    // Fresh state: an empty comparison is a successful result, not a missing revision.
    hookIndex = 0;
    states.length = 0;
    setters.length = 0;
    mockEffectCb = null;
    fetchMock.mockReset();

    const emptyTree = await selectVersionsAndCompare({
      ok: true,
      status: 200,
      body: {
        status: "ok",
        baseVersion: 1,
        candidateVersion: 2,
        conflicts: [],
        counts: { new: 0, resolved: 0, changed: 0 },
        reasonCounts: OK_COMPARISON.reasonCounts,
      },
    });
    const emptyText = treeText(findByTestId(emptyTree, "rollback-conflict-comparison"));
    expect(emptyText).toContain("No rollback conflicts differ between v1 and v2");
    expect(emptyText).not.toContain("missing revision");
  });
});

describe("PolicyEditor rule history trace panel", () => {
  beforeEach(() => {
    hookIndex = 0;
    states.length = 0;
    setters.length = 0;
    effectCbs.length = 0;
    mockEffectCb = null;
    Object.assign(sessionState, DEFAULT_SESSION);
    fetchMock.mockReset();
  });

  it("finds a rule across saved versions and keeps the unsaved draft intact", async () => {
    setupFetch({ history: TRACE_HISTORY });

    renderEditor();
    mockEffectCb!();
    await flush();
    expect(getStatus()).toBe("Policy loaded.");

    // The operator types an unsaved draft into the allowed domains editor.
    setters[1]("api.example.com\ndraft.example");

    // Search the saved history for the moved rule.
    const search = findByTestId(renderEditor(), "rule-history-search");
    expect(search).toBeDefined();
    (search!.props!.onChange as (event: { target: { value: string } }) => void)({
      target: { value: "api.example" },
    });
    expect(states[RULE_QUERY_INDEX]).toBe("api.example");

    const tree = renderEditor();
    expect(treeText(tree)).toContain("api.example.com");
    expect(findByTestId(tree, "rule-history-gaps")).toBeUndefined();

    // Inspect the rule and one of its version links.
    click(findByTestId(tree, "rule-history-result-toggle"));
    expect(states[INSPECTED_RULE_INDEX]).toBe("domain:api.example.com");
    expect(treeText(renderEditor())).toContain("moved from the allowed list to the blocked list");

    const versionLink = findByTestId(renderEditor(), "rule-history-version-link");
    expect(versionLink).toBeDefined();
    click(versionLink);
    expect(states[INSPECTED_VERSION_INDEX]).toBe(1);
    expect(treeText(findByTestId(renderEditor(), "rule-history-version-state"))).toContain(
      "v1: allowed list",
    );

    // The inspection never touched the draft and never saved anything.
    expect(states[1]).toBe("api.example.com\ndraft.example");
    expect(policyPostCalls()).toHaveLength(0);
  });

  it("shows a gap notice when a saved version is missing", async () => {
    setupFetch({
      history: [
        TRACE_HISTORY[0],
        { ...TRACE_HISTORY[1], version: 3 },
      ],
    });

    renderEditor();
    mockEffectCb!();
    await flush();

    const gaps = findByTestId(renderEditor(), "rule-history-gaps");
    expect(gaps).toBeDefined();
    expect(treeText(gaps)).toContain("Missing between v1 and v3: v2");
  });
});

describe("PolicyEditor draft recovery", () => {
  const storageData = new Map<string, string>();
  const draftPolicy: PolicyConfig = {
    ...POLICY,
    allowedDomains: ["api.example.com", "shared.example.com"],
    blockedDomains: ["malicious.com", "shared.example.com"],
    allowedTools: ["research-pro", "shared-tool"],
    blockedTools: ["shadow-shell", "shared-tool"],
  };

  function storeDraft(accountKey: string): void {
    storageData.set(
      policyDraftStorageKey(accountKey, 1),
      JSON.stringify({
        schemaVersion: POLICY_DRAFT_SCHEMA_VERSION,
        accountKey,
        baselineVersion: 1,
        policy: draftPolicy,
        savedAt: "2026-12-21T00:00:00.000Z",
      }),
    );
  }

  beforeEach(() => {
    hookIndex = 0;
    refIndex = 0;
    states.length = 0;
    setters.length = 0;
    refs.length = 0;
    effectCbs.length = 0;
    mockEffectCb = null;
    fetchMock.mockReset();
    Object.assign(sessionState, DEFAULT_SESSION, {
      authenticated: true,
      userId: "operator-1",
    });
    storageData.clear();
    const sessionStorage = {
      get length() {
        return storageData.size;
      },
      key: (index: number) => Array.from(storageData.keys())[index] ?? null,
      getItem: (key: string) => storageData.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storageData.set(key, value);
      },
      removeItem: (key: string) => {
        storageData.delete(key);
      },
      clear: () => storageData.clear(),
    };
    vi.stubGlobal("window", { sessionStorage, confirm: () => true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function loadPolicyAndScanDrafts() {
    setupFetch({});
    renderEditor();
    mockEffectCb!(); // mount effect loads policy
    await flush();
    expect(getStatus()).toBe("Policy loaded.");

    effectCbs.length = 0;
    renderEditor();
    // Effect 0 checks the network; effect 1 scans tab storage for drafts.
    const draftScanEffect = effectCbs[1];
    expect(draftScanEffect).toBeDefined();
    draftScanEffect!();
    await flush();
  }

  it("restores a draft for the current account and recomputes allow/block diagnostics", async () => {
    storeDraft("operator-1");
    await loadPolicyAndScanDrafts();

    const recoveryTree = renderEditor();
    expect(findByTestId(recoveryTree, "policy-draft-recovery")).toBeDefined();
    click(findByTestId(recoveryTree, "restore-policy-draft-button"));

    const restoredTree = renderEditor();
    expect(getStatus()).toBe("Recovered unsaved policy draft.");
    expect(states[1]).toBe("api.example.com\nshared.example.com");
    expect(states[2]).toBe("malicious.com\nshared.example.com");
    expect(states[3]).toBe("research-pro\nshared-tool");
    expect(states[4]).toBe("shadow-shell\nshared-tool");

    const panel = findByType(restoredTree, PolicyConflicts);
    expect(panel).toBeDefined();
    const conflicts = panel!.props!.conflicts as Array<{ value: string }>;
    expect(conflicts.map((conflict) => conflict.value)).toEqual(["shared.example.com", "shared-tool"]);
  });

  it("never offers or restores a previous account's draft", async () => {
    storeDraft("operator-2");
    await loadPolicyAndScanDrafts();

    let tree = renderEditor();
    expect(findByTestId(tree, "policy-draft-recovery")).toBeUndefined();
    expect(findByTestId(tree, "policy-stale-drafts")).toBeUndefined();
    expect(states[1]).toBe("api.example.com");
    expect(storageData.has(policyDraftStorageKey("operator-2", 1))).toBe(true);

    // A draft recovered for one account is not shown or applied after the account changes.
    storageData.clear();
    storeDraft("operator-1");
    effectCbs.length = 0;
    renderEditor();
    effectCbs[1]!();
    await flush();
    expect(findByTestId(renderEditor(), "policy-draft-recovery")).toBeDefined();

    sessionState.userId = "operator-2";
    tree = renderEditor();
    expect(findByTestId(tree, "policy-draft-recovery")).toBeUndefined();
    expect(states[1]).toBe("api.example.com");
  });
});
