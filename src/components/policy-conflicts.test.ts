import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The suite runs without a DOM, so hook state is kept here and the real editor
// is re-rendered by calling it, as in policy-editor.test.tsx.
let hookIndex = 0;
let refIndex = 0;
let isOperator = true;
const states: unknown[] = [];
const refs: Array<{ current: unknown }> = [];
const effects: Array<() => void> = [];

vi.mock("react", async () => {
  const original = await vi.importActual<typeof import("react")>("react");
  return {
    ...original,
    useState: (initial: unknown) => {
      const index = hookIndex++;
      if (states.length <= index) states.push(initial);
      return [
        states[index],
        (next: unknown) => {
          states[index] = typeof next === "function" ? (next as (value: unknown) => unknown)(states[index]) : next;
        },
      ];
    },
    useEffect: (effect: () => void) => {
      effects.push(effect);
    },
    useRef: (initial: unknown) => {
      const index = refIndex++;
      if (refs.length <= index) refs.push({ current: initial });
      return refs[index];
    },
    useCallback: (callback: unknown) => callback,
    useMemo: (factory: () => unknown) => factory(),
  };
});

vi.mock("@/lib/auth/use-auth-session", () => ({
  useAuthSession: () => ({ loading: false, isOperator }),
}));

vi.mock("@/components/policy-import-export", () => ({ PolicyImportExport: () => null }));

import { PolicyConflicts, policyListInputId } from "@/components/policy-conflicts";
import { PolicyEditor } from "@/components/policy-editor";

const POLICY = {
  allowedDomains: ["api.example.com", "Shared.Example.com", "docs.example.com", "shared.example.com"],
  blockedDomains: ["bad.example.net", "SHARED.example.com."],
  allowedTools: ["research-pro"],
  blockedTools: ["Research-Pro", "shadow-shell"],
  perTxCapXLM: 100,
  dailyCapXLM: 200,
  maxToolCallsPerDay: 5,
  riskThreshold: 70,
};

type Props = Record<string, unknown> & { children?: ReactNode };

function find(node: unknown, matches: (props: Props) => boolean): Props | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, matches);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!node || typeof node !== "object" || !("props" in node)) return undefined;
  const element = node as ReactElement<Props>;
  if (matches(element.props)) return element.props;
  if (element.type === PolicyConflicts) {
    return find(PolicyConflicts(element.props as unknown as Parameters<typeof PolicyConflicts>[0]), matches);
  }
  return find(element.props.children, matches);
}

function render() {
  hookIndex = 0;
  refIndex = 0;
  effects.length = 0;
  return PolicyEditor({ networkMatches: true, networkFingerprint: "testnet" });
}

const byLabel = (label: string) => find(render(), (props) => props["aria-label"] === label);
const byTestId = (id: string) => find(render(), (props) => props["data-testid"] === id);
const press = (props: Props | undefined) => {
  expect(props).toBeDefined();
  (props!.onClick as () => void)();
};
const fieldText = (label: string) => byLabel(label)!.value as string;
const type = (label: string, value: string) =>
  (byLabel(label)!.onChange as (event: unknown) => void)({ target: { value } });

/** The rendered conflicts panel, up to the import/export panel that follows it. */
function panel() {
  const html = renderToStaticMarkup(render());
  const start = html.indexOf('data-testid="policy-conflicts"');
  expect(start).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf("Policy Version History"));
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

type FetchStub = (url: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

const fetchMock = vi.fn<FetchStub>(async (url) => ({
  ok: true,
  status: 200,
  json: async () => {
    if (url === "/api/policy") return { policy: POLICY, version: 1 };
    if (url === "/api/policy/validate") return { valid: true };
    if (url === "/api/stellar/network-config") return { valid: true, fingerprint: "testnet" };
    return { entries: [] };
  },
}));

const requests = (method: string) => fetchMock.mock.calls.filter(([, init]) => (init?.method ?? "GET") === method);

/** Stand-ins for the elements the editor looks up by id. */
function stubDocument() {
  const elements = new Map<string, Record<string, unknown>>();
  vi.stubGlobal("document", {
    getElementById: (id: string) => {
      if (!elements.has(id)) {
        elements.set(id, {
          disabled: !isOperator,
          focus: vi.fn(),
          setSelectionRange: vi.fn(),
          scrollHeight: 400,
          scrollTop: 0,
          parentElement: { focus: vi.fn() },
        });
      }
      return elements.get(id);
    },
  });
  return (id: string) => elements.get(id) as {
    focus: ReturnType<typeof vi.fn>;
    setSelectionRange: ReturnType<typeof vi.fn>;
    scrollTop: number;
    parentElement: { focus: ReturnType<typeof vi.fn> };
  };
}

async function openEditor() {
  render();
  for (const effect of [...effects]) effect();
  await settle();
}

beforeEach(() => {
  isOperator = true;
  refs.length = 0;
  states.length = 0;
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

describe("policy conflicts in the editor", () => {
  it("groups every occurrence of a shared domain and ignores differently cased tools", async () => {
    await openEditor();
    const html = panel();

    expect(html).toContain("1 conflicting entry in this draft.");
    for (const location of ["Allowed domains, line 2", "Allowed domains, line 4", "Blocked domains, line 2"]) {
      expect(html).toContain(`Go to ${location}`);
    }
    expect(html).not.toContain("research-pro");
  });

  it("removes only the selected occurrence, then restores it", async () => {
    stubDocument();
    await openEditor();
    const original = fieldText("Allowed domains");

    press(byLabel("Remove Shared.Example.com from Allowed domains, line 2"));
    expect(fieldText("Allowed domains")).toBe("api.example.com\ndocs.example.com\nshared.example.com");
    expect(fieldText("Blocked domains")).toBe(POLICY.blockedDomains.join("\n"));
    expect(panel()).toContain("1 conflicting entry");

    press(byLabel("Remove SHARED.example.com. from Blocked domains, line 2"));
    expect(panel()).toContain("No conflicts in this draft.");

    press(byTestId("undo-conflict-removal"));
    expect(fieldText("Blocked domains")).toBe(POLICY.blockedDomains.join("\n"));
    expect(panel()).toContain("1 conflicting entry");
    expect(byTestId("undo-conflict-removal")).toBeUndefined();
    expect(fieldText("Allowed domains")).not.toBe(original);
  });

  it("stops offering undo once the field is edited by hand", async () => {
    stubDocument();
    await openEditor();
    press(byLabel("Remove Shared.Example.com from Allowed domains, line 2"));
    expect(byTestId("undo-conflict-removal")).toBeDefined();

    type("Allowed domains", `${fieldText("Allowed domains")}\nnew.example.com`);

    expect(byTestId("undo-conflict-removal")).toBeUndefined();
  });

  it("recomputes as the draft is typed", async () => {
    await openEditor();
    type("Blocked tools", "\nresearch-pro");
    expect(panel()).toContain("2 conflicting entries");
    expect(panel()).toContain("Go to Blocked tools, line 2");

    type("Blocked tools", "shadow-shell");
    expect(panel()).toContain("1 conflicting entry");
  });

  it("selects the line in the right field and keeps focus in the panel after a removal", async () => {
    const element = stubDocument();
    await openEditor();

    press(byLabel("Go to Allowed domains, line 4"));
    const input = element(policyListInputId("allowedDomains"));
    const [start, end] = input.setSelectionRange.mock.calls[0] as [number, number];
    expect(fieldText("Allowed domains").slice(start, end)).toBe("shared.example.com");
    expect(input.focus).toHaveBeenCalledOnce();
    expect(input.scrollTop).toBe(300);
    expect(byLabel("Allowed domains")!.id).toBe(policyListInputId("allowedDomains"));

    press(byLabel("Remove shared.example.com from Allowed domains, line 4"));
    expect(element("policy-conflicts-title").focus).toHaveBeenCalledOnce();
  });

  it("hides a validation result once a correction changes the draft", async () => {
    stubDocument();
    await openEditor();
    press(byTestId("validate-draft-button"));
    await settle();
    expect(byTestId("policy-validation-status")).toBeDefined();
    expect(byTestId("activate-policy-button")!.disabled).toBe(false);

    press(byLabel("Remove SHARED.example.com. from Blocked domains, line 2"));

    expect(byTestId("policy-validation-status")).toBeUndefined();
    expect(byTestId("activate-policy-button")!.disabled).toBe(true);
  });

  it("does not save, validate or change what is sent to the server", async () => {
    stubDocument();
    await openEditor();
    press(byLabel("Remove Shared.Example.com from Allowed domains, line 2"));
    press(byTestId("undo-conflict-removal"));
    expect(requests("POST")).toHaveLength(0);

    press(byTestId("validate-draft-button"));
    await settle();
    expect(JSON.parse(requests("POST")[0][1]!.body as string)).toEqual({
      policy: {
        ...POLICY,
        perTxCapStroops: "1000000000",
        dailyCapStroops: "2000000000",
      },
    });
  });

  it("discards an in-flight validation response after a conflicting row is removed", async () => {
    stubDocument();
    type StubResponse = { ok: boolean; status: number; json: () => Promise<unknown> };
    let resolveValidate: ((response: StubResponse) => void) | null = null;
    const defaultFetch = fetchMock.getMockImplementation();
    try {
      fetchMock.mockImplementation((url, init) => {
        if (url === "/api/policy/validate" && init?.method === "POST") {
          return new Promise<StubResponse>((resolve) => {
            resolveValidate = resolve;
          });
        }
        if (url === "/api/policy") {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({ policy: POLICY, version: 1 }),
          });
        }
        if (url === "/api/stellar/network-config") {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({ valid: true, fingerprint: "testnet" }),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ entries: [] }) });
      });
      await openEditor();

      // Activation starts validation for the draft that still has the conflict row.
      press(byTestId("activate-policy-button"));
      expect(resolveValidate).not.toBeNull();

      // Remove the conflicting row while the validation request is in flight.
      press(byLabel("Remove Shared.Example.com from Allowed domains, line 2"));
      // Re-render so the editor records the new draft key, as React would.
      render();

      // The server accepts the old draft, but that result is now stale.
      resolveValidate!({ ok: true, status: 200, json: async () => ({ valid: true }) });
      await settle();

      expect(byTestId("activate-policy-button")!.disabled).toBe(true);
      expect(byTestId("policy-validation-status")).toBeUndefined();
      expect(requests("POST").filter(([url]) => url === "/api/policy")).toHaveLength(0);
    } finally {
      if (defaultFetch) fetchMock.mockImplementation(defaultFetch);
    }
  });

  it("lets a viewer inspect conflicts without editing them", async () => {
    isOperator = false;
    const element = stubDocument();
    await openEditor();
    const html = panel();

    expect(html).toContain("1 conflicting entry");
    expect(html).not.toContain("Remove");
    expect(byLabel("Allowed domains")!.disabled).toBe(true);

    press(byLabel("Go to Blocked domains, line 2"));
    const input = element(policyListInputId("blockedDomains"));
    expect(input.focus).not.toHaveBeenCalled();
    expect(input.parentElement.focus).toHaveBeenCalledOnce();

    // The handler refuses too, not only the missing button.
    const props = find(render(), (candidate) => "onRemove" in candidate)!;
    (props.onRemove as (occurrence: unknown) => void)({ field: "blockedDomains", row: 1, value: "x" });
    expect(fieldText("Blocked domains")).toBe(POLICY.blockedDomains.join("\n"));
    expect(requests("POST")).toHaveLength(0);
  });
});
