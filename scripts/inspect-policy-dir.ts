import { lstat, open, opendir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  EXIT_USAGE,
  classifyPolicyDocument,
  compareCodeUnits,
  exitCodeFor,
  formatReadinessJson,
  formatReadinessText,
  summarise,
  type DirectoryErrorCode,
  type PolicyFileResult,
  type ReadinessReport,
  type UnreadableCode,
} from "../src/lib/policy/migration-readiness";

/**
 * Read-only migration readiness check for a directory of stored policy files.
 *
 *   tsx scripts/inspect-policy-dir.ts <directory> [--json] [--max-files N] [--max-bytes N]
 *
 * Only `*.json` files directly inside the directory are examined, in file-name
 * order. Nothing is written, moved or opened for writing. Exit codes:
 * 0 ready, 1 a document is rejected, 2 a path is unreadable or the scan was cut
 * short, 3 both, 64 usage error.
 */

export interface InspectOptions {
  /** Most `*.json` files to examine. Default 1000. */
  maxFiles?: number;
  /** Largest file read, in bytes. Default 1 MiB. */
  maxBytes?: number;
  /** Most directory entries to list before giving up. Default 10000. */
  maxEntries?: number;
}

export const DEFAULT_MAX_FILES = 1000;
export const DEFAULT_MAX_BYTES = 1024 * 1024;
export const DEFAULT_MAX_ENTRIES = 10_000;

type Fs = Pick<typeof import("node:fs/promises"), "lstat" | "open" | "opendir">;

const nodeFs: Fs = { lstat, open, opendir };

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

async function listDirectory(
  directory: string,
  maxEntries: number,
  fs: Fs,
): Promise<{ names: string[] } | { error: DirectoryErrorCode }> {
  const names: string[] = [];
  let dir;
  try {
    dir = await fs.opendir(directory);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return { error: "not-found" };
    if (code === "ENOTDIR") return { error: "not-a-directory" };
    return { error: "read-failed" };
  }
  try {
    for await (const entry of dir) {
      if (names.length >= maxEntries) return { error: "too-many-entries" };
      names.push(entry.name);
    }
  } catch {
    return { error: "read-failed" };
  } finally {
    await dir.close().catch(() => undefined);
  }
  return { names };
}

async function readOne(
  directory: string,
  name: string,
  maxBytes: number,
  fs: Fs,
): Promise<{ text: string } | { unreadable: UnreadableCode }> {
  const full = join(directory, name);
  try {
    const info = await fs.lstat(full);
    if (!info.isFile()) return { unreadable: "not-a-regular-file" };
    if (info.size > maxBytes) return { unreadable: "file-too-large" };
    const handle = await fs.open(full, "r");
    try {
      // Read one byte past the bound so a file that grew since lstat is caught.
      const buffer = Buffer.alloc(maxBytes + 1);
      const { bytesRead } = await handle.read(buffer, 0, maxBytes + 1, 0);
      if (bytesRead > maxBytes) return { unreadable: "file-too-large" };
      return { text: buffer.subarray(0, bytesRead).toString("utf8") };
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch {
    return { unreadable: "read-failed" };
  }
}

/** Examine every `*.json` file in `directory`. Never modifies anything. */
export async function inspectPolicyDirectory(
  directory: string,
  options: InspectOptions = {},
  fs: Fs = nodeFs,
): Promise<ReadinessReport> {
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;

  const listed = await listDirectory(directory, maxEntries, fs);
  if ("error" in listed) {
    return {
      directory,
      summary: summarise([], 0),
      files: [],
      truncated: false,
      omitted: 0,
      directoryError: listed.error,
    };
  }

  const candidates = listed.names.filter((n) => n.endsWith(".json")).sort(compareCodeUnits);
  const ignored = listed.names.length - candidates.length;
  const examined = candidates.slice(0, maxFiles);

  const files: PolicyFileResult[] = [];
  for (const name of examined) {
    const read = await readOne(directory, name, maxBytes, fs);
    files.push(
      "unreadable" in read
        ? { path: name, status: "unreadable", code: read.unreadable }
        : { path: name, ...classifyPolicyDocument(read.text) },
    );
  }

  return {
    directory,
    summary: summarise(files, ignored),
    files,
    truncated: candidates.length > examined.length,
    omitted: candidates.length - examined.length,
  };
}

interface ParsedArgs {
  directory: string;
  json: boolean;
  options: InspectOptions;
}

const USAGE =
  "Usage: tsx scripts/inspect-policy-dir.ts <directory> [--json] [--max-files N] [--max-bytes N]\n";

function positiveInt(value: string | undefined): number | null {
  if (value === undefined || !/^[1-9]\d{0,8}$/.test(value)) return null;
  return Number(value);
}

export function parseArgs(argv: readonly string[]): ParsedArgs | { error: string } {
  let directory: string | undefined;
  let json = false;
  const options: InspectOptions = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--max-files" || arg === "--max-bytes") {
      const value = positiveInt(argv[i + 1]);
      if (value === null) return { error: `${arg} needs a positive integer` };
      if (arg === "--max-files") options.maxFiles = value;
      else options.maxBytes = value;
      i += 1;
    } else if (arg.startsWith("--")) {
      return { error: `unknown option ${arg}` };
    } else if (directory === undefined) {
      directory = arg;
    } else {
      return { error: "only one directory may be given" };
    }
  }
  if (directory === undefined) return { error: "a directory is required" };
  return { directory, json, options };
}

export async function run(argv: readonly string[]): Promise<{ output: string; exitCode: number }> {
  const parsed = parseArgs(argv);
  if ("error" in parsed) {
    return { output: `${parsed.error}\n${USAGE}`, exitCode: EXIT_USAGE };
  }
  const report = await inspectPolicyDirectory(parsed.directory, parsed.options);
  return {
    output: parsed.json ? formatReadinessJson(report) : formatReadinessText(report),
    exitCode: exitCodeFor(report),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).then(({ output, exitCode }) => {
    (exitCode === EXIT_USAGE ? process.stderr : process.stdout).write(output);
    process.exitCode = exitCode;
  });
}
