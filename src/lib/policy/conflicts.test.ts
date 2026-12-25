import { describe, expect, it } from "vitest";

import { findPolicyConflicts, policyRowRange, removePolicyRow, type PolicyListDraft } from "@/lib/policy/conflicts";

const draft = (lists: Partial<PolicyListDraft>): PolicyListDraft => ({
  allowedDomains: "",
  blockedDomains: "",
  allowedTools: "",
  blockedTools: "",
  ...lists,
});

describe("findPolicyConflicts", () => {
  it("matches domains by their normalized form and reports every original row", () => {
    const conflicts = findPolicyConflicts(
      draft({
        allowedDomains: "\n  API.Example.com \nother.example.com\n\nhttps://api.example.com/v1",
        blockedDomains: "bad.example.com\r\napi.example.com.\r\n",
      }),
    );

    expect(conflicts).toEqual([
      {
        kind: "domain",
        value: "api.example.com",
        allowed: [
          { field: "allowedDomains", row: 1, value: "API.Example.com" },
          { field: "allowedDomains", row: 4, value: "https://api.example.com/v1" },
        ],
        blocked: [{ field: "blockedDomains", row: 1, value: "api.example.com." }],
      },
    ]);
  });

  it("does not report repeats, subdomains or malformed entries as conflicts", () => {
    expect(
      findPolicyConflicts(
        draft({
          allowedDomains: "a.example.com\na.example.com\nexample.com\nnot a domain",
          blockedDomains: "sub.example.com\nnot a domain",
        }),
      ),
    ).toEqual([]);
  });

  it("compares tool names exactly and never as domains", () => {
    const conflicts = findPolicyConflicts(
      draft({
        allowedTools: "Search\nmarket feed\npay.example.com.",
        blockedTools: "search\nmarket feed\npay.example.com",
      }),
    );

    expect(conflicts.map(({ kind, value }) => [kind, value])).toEqual([["tool", "market feed"]]);
  });

  it("does not compare domains with tools", () => {
    expect(findPolicyConflicts(draft({ allowedDomains: "shared", blockedTools: "shared" }))).toEqual([]);
  });
});

describe("row helpers", () => {
  const text = "a\n\nb\na";

  it("removes one line and keeps blank lines and repeats", () => {
    expect(removePolicyRow(text, 3)).toBe("a\n\nb");
    expect(removePolicyRow(text, 0)).toBe("\nb\na");
    expect(removePolicyRow(text, 9)).toBe(text);
  });

  it("locates the characters of a line", () => {
    const { start, end } = policyRowRange("first\n\nthird", 2);
    expect("first\n\nthird".slice(start, end)).toBe("third");
  });
});
