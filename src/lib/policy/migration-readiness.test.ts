import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  EXIT_READY,
  EXIT_REJECTED,
  EXIT_REJECTED_AND_UNREADABLE,
  EXIT_UNREADABLE,
  classifyPolicyDocument,
  exitCodeFor,
  formatReadinessJson,
  formatReadinessText,
  printable,
  summarise,
  type PolicyFileResult,
  type ReadinessReport,
} from "@/lib/policy/migration-readiness";

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "__fixtures__");
const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8");

function report(files: PolicyFileResult[], extra: Partial<ReadinessReport> = {}): ReadinessReport {
  return {
    directory: "policies",
    summary: summarise(files, 0),
    files,
    truncated: false,
    omitted: 0,
    ...extra,
  };
}

describe("classifyPolicyDocument on the stored fixtures", () => {
  it.each(["default.json", "permissive.json", "strict.json", "policy-current-valid.json"])(
    "%s is current",
    (name) => {
      expect(classifyPolicyDocument(fixture(name))).toEqual({ status: "current", schemaVersion: 1 });
    },
  );

  it.each([
    "invalid-missing-hours.json",
    "policy-older-missing-allowed-hours.json",
    "v0-unknown-future-fields.json",
  ])("%s is migratable by filling allowedHours", (name) => {
    expect(classifyPolicyDocument(fixture(name))).toEqual({
      status: "migratable",
      schemaVersion: 1,
      fields: ["allowedHours"],
    });
  });

  it("names every malformed field of the malformed-types fixture, nested ones by path", () => {
    expect(classifyPolicyDocument(fixture("policy-malformed-types.json"))).toEqual({
      status: "rejected",
      code: "invalid-fields",
      schemaVersion: 1,
      fields: [
        "allowedHours.start",
        "blockedDomains",
        "blockedTools",
        "dailyCapXLM",
        "maxToolCallsPerDay",
        "perTxCapXLM",
        "riskThreshold",
      ],
    });
  });

  it.each([
    ["v0-empty-policy.json", 9],
    ["v0-legacy-missing-arrays.json", 5],
    ["v0-missing-optional-fields.json", 3],
  ])("%s is rejected because required fields are missing (%i)", (name, count) => {
    const verdict = classifyPolicyDocument(fixture(name));
    expect(verdict.status).toBe("rejected");
    if (verdict.status !== "rejected") return;
    expect(verdict.fields).toHaveLength(count);
    expect(verdict.fields).toEqual([...verdict.fields].sort());
  });

  it("classifies every fixture file, so a new fixture cannot go unexamined", () => {
    const files = readdirSync(FIXTURES).filter((n) => n.endsWith(".json"));
    expect(files).toHaveLength(11);
    for (const name of files) {
      expect(["current", "migratable", "rejected"]).toContain(classifyPolicyDocument(fixture(name)).status);
    }
  });
});

describe("classifyPolicyDocument on other inputs", () => {
  it("rejects text that is not JSON without echoing any of it", () => {
    const verdict = classifyPolicyDocument('{"perTxCapXLM": 99, oops');
    expect(verdict).toEqual({ status: "rejected", code: "invalid-json", fields: [] });
    expect(JSON.stringify(verdict)).not.toContain("99");
  });

  it.each([["[]"], ["null"], ["5"], ['"text"']])("rejects %s as a whole-document problem", (text) => {
    expect(classifyPolicyDocument(text)).toEqual({
      status: "rejected",
      code: "invalid-fields",
      fields: ["<root>"],
    });
  });

  it("rejects a future schema version and reports the version number only", () => {
    const text = JSON.stringify({ ...JSON.parse(fixture("default.json")), schemaVersion: 2 });
    expect(classifyPolicyDocument(text)).toEqual({
      status: "rejected",
      code: "unknown-schema-version",
      schemaVersion: 2,
      fields: [],
    });
  });

  it.each([['"1"'], ["1.5"], ["null"]])("rejects schemaVersion %s as invalid", (version) => {
    const text = `{"schemaVersion": ${version}}`;
    expect(classifyPolicyDocument(text)).toEqual({
      status: "rejected",
      code: "invalid-schema-version",
      fields: [],
    });
  });

  it("accepts a declared current version", () => {
    const text = JSON.stringify({ ...JSON.parse(fixture("default.json")), schemaVersion: 1 });
    expect(classifyPolicyDocument(text)).toEqual({ status: "current", schemaVersion: 1 });
  });

  it("never copies a policy value into a rejection", () => {
    const text = JSON.stringify({
      ...JSON.parse(fixture("default.json")),
      blockedDomains: "SECRET-DOMAIN-VALUE",
      perTxCapXLM: "SECRET-CAP-VALUE",
    });
    const verdict = classifyPolicyDocument(text);
    expect(verdict.status).toBe("rejected");
    const serialised = JSON.stringify(verdict);
    expect(serialised).not.toContain("SECRET");
    expect(serialised).toContain("blockedDomains");
    expect(serialised).toContain("perTxCapXLM");
  });

  it("does not report the same field twice", () => {
    const verdict = classifyPolicyDocument(JSON.stringify({ ...JSON.parse(fixture("default.json")), allowedDomains: [1, 2, 3] }));
    expect(verdict.status === "rejected" && verdict.fields).toEqual(["allowedDomains.0", "allowedDomains.1", "allowedDomains.2"]);
  });
});

describe("exit codes", () => {
  const current: PolicyFileResult = { path: "a.json", status: "current", schemaVersion: 1 };
  const migratable: PolicyFileResult = { path: "b.json", status: "migratable", schemaVersion: 1, fields: ["allowedHours"] };
  const rejected: PolicyFileResult = { path: "c.json", status: "rejected", code: "invalid-json", fields: [] };
  const unreadable: PolicyFileResult = { path: "d.json", status: "unreadable", code: "read-failed" };

  it("is 0 for current and migratable documents", () => {
    expect(exitCodeFor(report([current, migratable]))).toBe(EXIT_READY);
    expect(exitCodeFor(report([]))).toBe(EXIT_READY);
  });
  it("is 1 for a rejected document, 2 for an unreadable path, 3 for both", () => {
    expect(exitCodeFor(report([current, rejected]))).toBe(EXIT_REJECTED);
    expect(exitCodeFor(report([current, unreadable]))).toBe(EXIT_UNREADABLE);
    expect(exitCodeFor(report([rejected, unreadable]))).toBe(EXIT_REJECTED_AND_UNREADABLE);
  });
  it("treats a truncated scan or an unlistable directory as unreadable", () => {
    expect(exitCodeFor(report([current], { truncated: true, omitted: 3 }))).toBe(EXIT_UNREADABLE);
    expect(exitCodeFor(report([], { directoryError: "not-found" }))).toBe(EXIT_UNREADABLE);
    expect(exitCodeFor(report([rejected], { truncated: true, omitted: 1 }))).toBe(EXIT_REJECTED_AND_UNREADABLE);
  });
  it("uses four distinct codes", () => {
    expect(new Set([EXIT_READY, EXIT_REJECTED, EXIT_UNREADABLE, EXIT_REJECTED_AND_UNREADABLE]).size).toBe(4);
  });
});

describe("formatting", () => {
  const files: PolicyFileResult[] = [
    { path: "a.json", status: "current", schemaVersion: 1 },
    { path: "b.json", status: "migratable", schemaVersion: 1, fields: ["allowedHours"] },
    { path: "c.json", status: "rejected", code: "invalid-fields", schemaVersion: 1, fields: ["blockedDomains", "riskThreshold"] },
    { path: "d.json", status: "unreadable", code: "file-too-large" },
  ];

  it("renders the human summary", () => {
    expect(formatReadinessText(report(files))).toBe(
      [
        "Policy migration readiness: policies",
        "  4 examined: 1 current, 1 migratable, 1 rejected, 1 unreadable (0 not .json, ignored)",
        "  current     a.json",
        "  migratable  b.json  fills: allowedHours",
        "  rejected    c.json  invalid-fields: blockedDomains, riskThreshold",
        "  unreadable  d.json  file-too-large",
        "Not ready (exit 3).",
        "",
      ].join("\n"),
    );
  });

  it("says ready when nothing is rejected or unreadable", () => {
    expect(formatReadinessText(report(files.slice(0, 1)))).toContain("Ready: every document is current.");
    expect(formatReadinessText(report(files.slice(0, 2)))).toContain("Ready: no document is rejected; 1 migratable.");
  });

  it("renders a directory error and a truncated scan", () => {
    expect(formatReadinessText(report([], { directoryError: "not-found" }))).toContain("cannot list directory: not-found");
    expect(formatReadinessText(report(files, { truncated: true, omitted: 7 }))).toContain("stopped early: 7 more .json file(s) not examined");
  });

  it("renders stable JSON: fixed key order, newline-terminated, exit code included", () => {
    const text = formatReadinessJson(report(files));
    expect(text.endsWith("}\n")).toBe(true);
    const parsed = JSON.parse(text);
    expect(Object.keys(parsed)).toEqual(["directory", "summary", "truncated", "omitted", "files", "exitCode"]);
    expect(Object.keys(parsed.summary)).toEqual(["total", "current", "migratable", "rejected", "unreadable", "ignored"]);
    expect(parsed.files.map((f: { path: string }) => f.path)).toEqual(["a.json", "b.json", "c.json", "d.json"]);
    expect(Object.keys(parsed.files[2])).toEqual(["path", "status", "code", "schemaVersion", "fields"]);
    expect(parsed.exitCode).toBe(3);
    expect(formatReadinessJson(report(files))).toBe(text);
  });

  it("includes the directory error in JSON only when there is one", () => {
    expect(JSON.parse(formatReadinessJson(report([]))).directoryError).toBeUndefined();
    expect(JSON.parse(formatReadinessJson(report([], { directoryError: "not-found" }))).directoryError).toBe("not-found");
  });

  it("escapes control characters in names so a file name cannot rewrite the terminal", () => {
    expect(printable("a\u001b[31mb\nc.json")).toBe("a\\x1b[31mb\\x0ac.json");
    const text = formatReadinessText(report([{ path: "x\u001b[2Jy.json", status: "current", schemaVersion: 1 }]));
    expect(text).not.toContain("\u001b");
  });
});
