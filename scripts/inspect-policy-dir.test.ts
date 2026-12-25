import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { exitCodeFor, formatReadinessJson } from "../src/lib/policy/migration-readiness";
import { inspectPolicyDirectory, parseArgs, run } from "./inspect-policy-dir";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES = join(ROOT, "src/lib/policy/__fixtures__");
const CURRENT = readFileSync(join(FIXTURES, "default.json"), "utf8");
const MIGRATABLE = readFileSync(join(FIXTURES, "policy-older-missing-allowed-hours.json"), "utf8");
const REJECTED = readFileSync(join(FIXTURES, "v0-empty-policy.json"), "utf8");

const made: string[] = [];
function tempDir(files: Record<string, string> = {}, order?: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "policy-readiness-"));
  made.push(dir);
  for (const name of order ?? Object.keys(files)) writeFileSync(join(dir, name), files[name]!);
  return dir;
}
afterEach(() => {
  while (made.length > 0) rmSync(made.pop()!, { recursive: true, force: true });
});

function snapshot(dir: string): Record<string, { sha: string; mtimeMs: number; size: number }> {
  const out: Record<string, { sha: string; mtimeMs: number; size: number }> = {};
  for (const name of readdirSync(dir)) {
    const info = statSync(join(dir, name));
    out[name] = {
      sha: createHash("sha256").update(readFileSync(join(dir, name))).digest("hex"),
      mtimeMs: info.mtimeMs,
      size: info.size,
    };
  }
  return out;
}

describe("inspecting the stored fixtures", () => {
  it("separates current, migratable and rejected documents, in file-name order", async () => {
    const report = await inspectPolicyDirectory(FIXTURES);

    expect(report.summary).toEqual({
      total: 13,
      current: 4,
      migratable: 3,
      rejected: 6,
      unreadable: 0,
      ignored: 0,
    });
    expect(report.files.map((f) => [f.path, f.status])).toEqual([
      ["default.json", "current"],
      ["invalid-missing-hours.json", "migratable"],
      ["permissive.json", "current"],
      ["policy-current-valid.json", "current"],
      ["policy-malformed-types.json", "rejected"],
      ["policy-mid-migration-failure.json", "rejected"],
      ["policy-older-missing-allowed-hours.json", "migratable"],
      ["policy-unknown-version.json", "rejected"],
      ["strict.json", "current"],
      ["v0-empty-policy.json", "rejected"],
      ["v0-legacy-missing-arrays.json", "rejected"],
      ["v0-missing-optional-fields.json", "rejected"],
      ["v0-unknown-future-fields.json", "migratable"],
    ]);
    expect(report.truncated).toBe(false);
    expect(exitCodeFor(report)).toBe(1);
  });

  it("is deterministic: two runs give byte-identical JSON", async () => {
    const a = formatReadinessJson(await inspectPolicyDirectory(FIXTURES));
    const b = formatReadinessJson(await inspectPolicyDirectory(FIXTURES));
    expect(a).toBe(b);
  });

  it("reads without changing a byte, a size or a modification time", async () => {
    const dir = tempDir({ "a.json": CURRENT, "b.json": MIGRATABLE, "c.json": REJECTED, "notes.txt": "hello" });
    const before = snapshot(dir);
    const names = readdirSync(dir);

    await inspectPolicyDirectory(dir);
    await run([dir, "--json"]);

    expect(snapshot(dir)).toEqual(before);
    expect(readdirSync(dir)).toEqual(names);
  });

  it("opens every file read-only", async () => {
    const dir = tempDir({ "a.json": CURRENT, "b.json": REJECTED });
    const real = await import("node:fs/promises");
    const flags: unknown[] = [];
    await inspectPolicyDirectory(dir, {}, {
      ...real,
      open: async (path, flag) => {
        flags.push(flag);
        return real.open(path, flag);
      },
    });
    expect(flags).toEqual(["r", "r"]);
  });

  it("leaves the repository fixtures untouched as well", async () => {
    const before = snapshot(FIXTURES);
    await inspectPolicyDirectory(FIXTURES);
    expect(snapshot(FIXTURES)).toEqual(before);
  });

  it("does not copy policy values into the output", async () => {
    const dir = tempDir({
      "leaky.json": JSON.stringify({
        ...JSON.parse(CURRENT),
        allowedDomains: ["SECRET-DOMAIN.example"],
        blockedDomains: "SECRET-NOT-AN-ARRAY",
        perTxCapXLM: "SECRET-CAP",
      }),
    });
    const { output } = await run([dir, "--json"]);
    expect(output).not.toContain("SECRET");
    expect(output).toContain("blockedDomains");
    const text = (await run([dir])).output;
    expect(text).not.toContain("SECRET");
  });
});

describe("ordering and bounds", () => {
  it("does not depend on the order the files were created in", async () => {
    const files = { "c.json": CURRENT, "a.json": REJECTED, "b.json": MIGRATABLE };
    const forward = await inspectPolicyDirectory(tempDir(files, ["a.json", "b.json", "c.json"]));
    const backward = await inspectPolicyDirectory(tempDir(files, ["c.json", "b.json", "a.json"]));
    expect(forward.files.map((f) => f.path)).toEqual(["a.json", "b.json", "c.json"]);
    expect({ ...backward, directory: "" }).toEqual({ ...forward, directory: "" });
  });

  it("sorts by UTF-16 code unit, not by locale", async () => {
    const dir = tempDir({ "B.json": CURRENT, "a.json": CURRENT, "_.json": CURRENT, "Z.json": CURRENT });
    expect((await inspectPolicyDirectory(dir)).files.map((f) => f.path)).toEqual(["B.json", "Z.json", "_.json", "a.json"]);
  });

  it("examines only the first N files and says it stopped, with exit 2", async () => {
    const dir = tempDir({ "a.json": CURRENT, "b.json": CURRENT, "c.json": CURRENT, "d.json": CURRENT });
    const report = await inspectPolicyDirectory(dir, { maxFiles: 2 });
    expect(report.files.map((f) => f.path)).toEqual(["a.json", "b.json"]);
    expect(report.truncated).toBe(true);
    expect(report.omitted).toBe(2);
    expect(exitCodeFor(report)).toBe(2);
  });

  it("does not call a scan truncated when it examined everything", async () => {
    const dir = tempDir({ "a.json": CURRENT, "b.json": CURRENT });
    const report = await inspectPolicyDirectory(dir, { maxFiles: 2 });
    expect(report.truncated).toBe(false);
    expect(exitCodeFor(report)).toBe(0);
  });

  it("gives up on a directory with too many entries instead of reading them all", async () => {
    const dir = tempDir({ "a.json": CURRENT, "b.json": CURRENT, "c.json": CURRENT });
    const report = await inspectPolicyDirectory(dir, { maxEntries: 2 });
    expect(report.directoryError).toBe("too-many-entries");
    expect(report.files).toEqual([]);
    expect(exitCodeFor(report)).toBe(2);
  });

  it("reads at most maxBytes of a file", async () => {
    const dir = tempDir({ "big.json": CURRENT, "small.json": "{}" });
    const report = await inspectPolicyDirectory(dir, { maxBytes: 100 });
    expect(report.files).toEqual([
      { path: "big.json", status: "unreadable", code: "file-too-large" },
      { path: "small.json", status: "rejected", code: "invalid-fields", schemaVersion: 1, fields: expect.any(Array) },
    ]);
  });

  it("catches a file that grew past the bound after it was measured", async () => {
    const dir = tempDir({ "grows.json": "{}" });
    const real = await import("node:fs/promises");
    const report = await inspectPolicyDirectory(dir, { maxBytes: 10 }, {
      ...real,
      lstat: async (path) => {
        const info = await real.lstat(path);
        return Object.assign(Object.create(Object.getPrototypeOf(info)), info, { size: 1 });
      },
      open: async (path, flags) => {
        writeFileSync(path as string, "x".repeat(50));
        return real.open(path, flags);
      },
    });
    expect(report.files[0]).toEqual({ path: "grows.json", status: "unreadable", code: "file-too-large" });
  });
});

describe("unreadable paths", () => {
  it("reports a missing directory and a path that is not a directory", async () => {
    const dir = tempDir({ "file.json": CURRENT });
    expect((await inspectPolicyDirectory(join(dir, "nope"))).directoryError).toBe("not-found");
    expect((await inspectPolicyDirectory(join(dir, "file.json"))).directoryError).toBe("not-a-directory");
  });

  it("reports a directory named like a policy file as not a regular file", async () => {
    const dir = tempDir({ "ok.json": CURRENT });
    mkdirSync(join(dir, "nested.json"));
    const report = await inspectPolicyDirectory(dir);
    expect(report.files).toEqual([
      { path: "nested.json", status: "unreadable", code: "not-a-regular-file" },
      { path: "ok.json", status: "current", schemaVersion: 1 },
    ]);
  });

  it("does not follow a symbolic link", async () => {
    const dir = tempDir({ "real.json": CURRENT });
    try {
      symlinkSync(join(dir, "real.json"), join(dir, "link.json"));
    } catch {
      return; // symlinks not permitted on this platform
    }
    const report = await inspectPolicyDirectory(dir);
    expect(report.files.find((f) => f.path === "link.json")).toEqual({
      path: "link.json",
      status: "unreadable",
      code: "not-a-regular-file",
    });
  });

  it("reports a file that cannot be opened without leaking the error text", async () => {
    const dir = tempDir({ "a.json": CURRENT });
    const real = await import("node:fs/promises");
    const report = await inspectPolicyDirectory(dir, {}, {
      ...real,
      open: async () => {
        throw Object.assign(new Error("EACCES: permission denied, open '/secret/path'"), { code: "EACCES" });
      },
    });
    expect(report.files).toEqual([{ path: "a.json", status: "unreadable", code: "read-failed" }]);
    expect(JSON.stringify(report)).not.toContain("/secret");
  });

  it("reports a directory that cannot be listed", async () => {
    const real = await import("node:fs/promises");
    const report = await inspectPolicyDirectory("anywhere", {}, {
      ...real,
      opendir: async () => {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      },
    });
    expect(report.directoryError).toBe("read-failed");
  });

  it("ignores files that are not .json and counts them", async () => {
    const dir = tempDir({ "a.json": CURRENT, "readme.md": "x", "b.json.bak": "{}", "c.JSON": "{}" });
    mkdirSync(join(dir, "sub"));
    const report = await inspectPolicyDirectory(dir);
    expect(report.files.map((f) => f.path)).toEqual(["a.json"]);
    expect(report.summary.ignored).toBe(4);
  });
});

describe("run and exit codes", () => {
  it("exits 0 when every document is current or migratable", async () => {
    const dir = tempDir({ "a.json": CURRENT, "b.json": MIGRATABLE });
    const result = await run([dir]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("Ready: no document is rejected; 1 migratable.");
  });

  it("exits 1 for a rejected document, 2 for an unreadable path, 3 for both", async () => {
    expect((await run([tempDir({ "a.json": CURRENT, "b.json": REJECTED })])).exitCode).toBe(1);
    expect((await run([join(tempDir(), "missing")])).exitCode).toBe(2);
    const both = tempDir({ "b.json": REJECTED });
    mkdirSync(join(both, "d.json"));
    expect((await run([both])).exitCode).toBe(3);
  });

  it("exits 64 with usage for bad arguments", async () => {
    for (const argv of [[], ["a", "b"], ["a", "--wat"], ["a", "--max-files"], ["a", "--max-files", "0"], ["a", "--max-bytes", "1.5"]]) {
      const result = await run(argv);
      expect(result.exitCode).toBe(64);
      expect(result.output).toContain("Usage:");
    }
  });

  it("parses the options", () => {
    expect(parseArgs(["d", "--json", "--max-files", "5", "--max-bytes", "9"])).toEqual({
      directory: "d",
      json: true,
      options: { maxFiles: 5, maxBytes: 9 },
    });
  });

  it("prints JSON that parses and carries the exit code", async () => {
    const result = await run([FIXTURES, "--json"]);
    const parsed = JSON.parse(result.output);
    expect(parsed.exitCode).toBe(result.exitCode);
    expect(parsed.summary.rejected).toBe(6);
  });
});

describe("the command line", () => {
  it("runs end to end against the fixtures and exits 1", () => {
    let status = 0;
    let stdout = "";
    try {
      stdout = execFileSync(process.execPath, ["--import", "tsx", "scripts/inspect-policy-dir.ts", FIXTURES], {
        cwd: ROOT,
        encoding: "utf8",
      });
    } catch (error) {
      const failure = error as { status: number; stdout: string };
      status = failure.status;
      stdout = failure.stdout;
    }
    expect(status).toBe(1);
    expect(stdout).toContain("4 current");
    expect(stdout).toContain("rejected    v0-empty-policy.json  invalid-fields:");
  }, 60_000);

  it("exits 64 and writes the usage to stderr", () => {
    let status = 0;
    let stderr = "";
    try {
      execFileSync(process.execPath, ["--import", "tsx", "scripts/inspect-policy-dir.ts"], {
        cwd: ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      const failure = error as { status: number; stderr: string };
      status = failure.status;
      stderr = failure.stderr;
    }
    expect(status).toBe(64);
    expect(stderr).toContain("Usage:");
  }, 60_000);
});
