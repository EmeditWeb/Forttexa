import { describe, expect, it } from "vitest";
import {
  normalizeDomain,
  canonicalDestination,
  previewBulkEdit,
  applyBulkEdit,
  validSelectionsFor,
  type BulkEdit,
  type RuleListField,
} from "@/lib/policy/domain";
import type { PolicyConfig } from "@/lib/types/domain";

const POLICY: PolicyConfig = {
  allowedDomains: ["api.example.com", "docs.example.com"],
  blockedDomains: ["malicious.com"],
  allowedTools: ["research-pro", "market-feed"],
  blockedTools: ["shadow-shell"],
  perTxCapXLM: 100,
  dailyCapXLM: 300,
  maxToolCallsPerDay: 10,
  riskThreshold: 80,
};

function editFor(field: RuleListField, operation: BulkEdit["operation"], selections: string[], targetField?: RuleListField): BulkEdit {
  return { field, operation, selections, targetField };
}

describe("canonicalDestination", () => {
  it("normalizes domains to lowercase hostname", () => {
    expect(canonicalDestination("  EXAMPLE.COM  ", "allowedDomains")).toBe("example.com");
    expect(canonicalDestination("https://Sub.Example.com/path", "blockedDomains")).toBe("sub.example.com");
    expect(canonicalDestination("example.com.", "allowedDomains")).toBe("example.com");
  });

  it("lowercases tools", () => {
    expect(canonicalDestination("  Research-Pro  ", "allowedTools")).toBe("research-pro");
    expect(canonicalDestination("SHADOW-SHELL", "blockedTools")).toBe("shadow-shell");
  });

  it("returns null for empty or malformed", () => {
    expect(canonicalDestination("", "allowedDomains")).toBeNull();
    expect(canonicalDestination("example .com", "allowedDomains")).toBeNull();
    expect(canonicalDestination("   ", "allowedTools")).toBeNull();
  });
});

describe("previewBulkEdit remove", () => {
  it("removes selected canonical values from the source list", () => {
    const result = previewBulkEdit(POLICY, editFor("allowedDomains", "remove", ["api.example.com"]));
    expect(result.valid).toBe(true);
    expect(result.applied).toEqual(["api.example.com"]);
    expect(result.proposed.allowedDomains).toEqual(["docs.example.com"]);
    expect(result.conflicts).toEqual([]);
  });

  it("drops selections not present in the source list as conflicts", () => {
    const result = previewBulkEdit(POLICY, editFor("allowedDomains", "remove", ["unknown.example.com"]));
    expect(result.valid).toBe(false);
    expect(result.dropped).toEqual(["unknown.example.com"]);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0].reason).toBe("not-present");
  });

  it("collapses duplicate selections and is case-insensitive for domains", () => {
    const result = previewBulkEdit(POLICY, editFor("allowedDomains", "remove", ["API.EXAMPLE.COM", "api.example.com"]));
    expect(result.valid).toBe(true);
    expect(result.applied).toEqual(["api.example.com"]);
  });

  it("leaves the policy unchanged when nothing valid is selected", () => {
    const result = previewBulkEdit(POLICY, editFor("allowedDomains", "remove", ["nope.example.com"]));
    expect(result.proposed).toEqual(POLICY);
  });
});

describe("previewBulkEdit move", () => {
  it("moves selected values from source to target list", () => {
    const result = previewBulkEdit(POLICY, editFor("allowedDomains", "move", ["api.example.com"], "blockedDomains"));
    expect(result.valid).toBe(true);
    expect(result.applied).toEqual(["api.example.com"]);
    expect(result.proposed.allowedDomains).toEqual(["docs.example.com"]);
    expect(result.proposed.blockedDomains).toEqual(["malicious.com", "api.example.com"]);
  });

  it("flags already-present values in target as conflicts", () => {
    const overlapping: PolicyConfig = { ...POLICY, blockedDomains: ["api.example.com", "malicious.com"] };
    const result = previewBulkEdit(overlapping, editFor("allowedDomains", "move", ["api.example.com"], "blockedDomains"));
    expect(result.valid).toBe(false);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0].reason).toBe("already-present");
    expect(result.applied).toEqual([]);
  });

  it("rejects moving a list to itself", () => {
    const result = previewBulkEdit(POLICY, editFor("allowedDomains", "move", ["api.example.com"], "allowedDomains"));
    expect(result.valid).toBe(false);
    expect(result.conflicts[0].reason).toBe("same-list");
  });

  it("normalizes domains across lists when moving", () => {
    const result = previewBulkEdit(POLICY, editFor("allowedDomains", "move", ["API.EXAMPLE.COM"], "blockedDomains"));
    expect(result.valid).toBe(true);
    expect(result.proposed.blockedDomains).toContain("api.example.com");
  });
});

describe("applyBulkEdit", () => {
  it("returns a new policy without mutating the input", () => {
    const edit: BulkEdit = { field: "allowedDomains", operation: "remove", selections: ["api.example.com"] };
    const next = applyBulkEdit(POLICY, edit);
    expect(next).not.toBe(POLICY);
    expect(POLICY.allowedDomains).toContain("api.example.com"); // input untouched
    expect(next.allowedDomains).toEqual(["docs.example.com"]);
  });
});

describe("validSelectionsFor", () => {
  it("clears selections that no longer exist in the policy (policy switch)", () => {
    const selections = new Set(["api.example.com", "gone.example.com"]);
    const valid = validSelectionsFor(POLICY, "allowedDomains", Array.from(selections));
    expect(valid).toEqual(["api.example.com"]);
  });
});

describe("normalizeDomain", () => {
  it("trims whitespace", () => {
    expect(normalizeDomain("  example.com  ")).toBe("example.com");
    expect(normalizeDomain("\texample.com\n")).toBe("example.com");
  });

  it("converts to lowercase", () => {
    expect(normalizeDomain("EXAMPLE.COM")).toBe("example.com");
    expect(normalizeDomain("ExAmPlE.cOm")).toBe("example.com");
  });

  it("removes trailing dots", () => {
    expect(normalizeDomain("example.com.")).toBe("example.com");
    expect(normalizeDomain("example.com..")).toBe("example.com");
  });

  it("extracts host from URL-like inputs", () => {
    expect(normalizeDomain("https://example.com")).toBe("example.com");
    expect(normalizeDomain("http://example.com/path?query=1")).toBe("example.com");
    expect(normalizeDomain("wss://example.com")).toBe("example.com");
    expect(normalizeDomain("https://sub.example.com/api")).toBe("sub.example.com");
  });

  it("handles valid domains", () => {
    expect(normalizeDomain("example.com")).toBe("example.com");
    expect(normalizeDomain("sub.example.com")).toBe("sub.example.com");
    expect(normalizeDomain("localhost")).toBe("localhost");
    expect(normalizeDomain("my-domain.org")).toBe("my-domain.org");
  });

  it("returns null for malformed domains", () => {
    expect(normalizeDomain("example .com")).toBeNull();
    expect(normalizeDomain("-example.com")).toBeNull();
    expect(normalizeDomain("example.com-")).toBeNull();
    expect(normalizeDomain("https://")).toBeNull();
    expect(normalizeDomain("!@#$%")).toBeNull();
    expect(normalizeDomain("")).toBeNull();
    expect(normalizeDomain(undefined)).toBeNull();
    expect(normalizeDomain(null)).toBeNull();
  });
});
