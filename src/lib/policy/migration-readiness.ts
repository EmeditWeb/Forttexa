import { parseStoredPolicy } from "@/lib/policy/migrations";

/**
 * Migration readiness of a set of stored policy documents.
 *
 * This module is pure: it classifies text and formats results. It reads no
 * files (see `scripts/inspect-policy-dir.ts` for the directory scan) and it
 * delegates every decision about a document to `parseStoredPolicy`, so the
 * answer here is the answer the application would give on load.
 *
 * Reports never copy policy values. A result names the fields a document
 * affects (for example `allowedHours` or `allowedHours.start`) and a short
 * code, nothing the document contained.
 */

export type RejectionCode =
  | "invalid-json"
  | "invalid-schema-version"
  | "unknown-schema-version"
  | "invalid-fields";

export type UnreadableCode =
  | "not-a-regular-file"
  | "file-too-large"
  | "read-failed";

export type DirectoryErrorCode =
  | "not-found"
  | "not-a-directory"
  | "read-failed"
  | "too-many-entries";

export type PolicyFileResult =
  | { path: string; status: "current"; schemaVersion: number }
  | {
      path: string;
      status: "migratable";
      schemaVersion: number;
      /** Fields the migration would fill from defaults. */
      fields: string[];
    }
  | {
      path: string;
      status: "rejected";
      code: RejectionCode;
      schemaVersion?: number;
      /** Fields that failed validation. Empty when the whole document is at fault. */
      fields: string[];
    }
  | { path: string; status: "unreadable"; code: UnreadableCode };

/** The verdict for one document, without its path. */
export type PolicyDocumentVerdict = DistributiveOmit<PolicyFileResult, "path">;

type DistributiveOmit<T, K extends keyof never> = T extends unknown
  ? Omit<T, K>
  : never;

export interface ReadinessSummary {
  /** Documents examined. */
  total: number;
  current: number;
  migratable: number;
  rejected: number;
  unreadable: number;
  /** Directory entries that are not `*.json` files and were not examined. */
  ignored: number;
}

export interface ReadinessReport {
  /** The directory as the caller named it. */
  directory: string;
  summary: ReadinessSummary;
  /** Sorted by file name, by UTF-16 code unit. */
  files: PolicyFileResult[];
  /** True when more `*.json` files existed than the bound allowed. */
  truncated: boolean;
  /** How many `*.json` files beyond the bound were not examined. */
  omitted: number;
  /** Set when the directory itself could not be listed. */
  directoryError?: DirectoryErrorCode;
}

/** Exit codes. Combine: a run with both problems exits 3. */
export const EXIT_READY = 0;
export const EXIT_REJECTED = 1;
export const EXIT_UNREADABLE = 2;
export const EXIT_REJECTED_AND_UNREADABLE = 3;
export const EXIT_USAGE = 64;

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compareCodeUnits);
}

export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Classify the text of one stored policy document.
 *
 * The text is parsed and handed to `parseStoredPolicy`; nothing else decides.
 */
export function classifyPolicyDocument(text: string): PolicyDocumentVerdict {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { status: "rejected", code: "invalid-json", fields: [] };
  }

  const result = parseStoredPolicy(raw);
  if (result.ok) {
    return result.migrations.length === 0
      ? { status: "current", schemaVersion: result.version }
      : {
          status: "migratable",
          schemaVersion: result.version,
          fields: sortedUnique(result.migrations.map((m) => m.field)),
        };
  }

  const version = typeof result.version === "number" ? result.version : undefined;
  // A failure with no issues is a version problem: `parseStoredPolicy` reports
  // schema validation failures as issues, and nothing else without them.
  if (result.issues.length === 0) {
    return {
      status: "rejected",
      code: version === undefined ? "invalid-schema-version" : "unknown-schema-version",
      ...(version === undefined ? {} : { schemaVersion: version }),
      fields: [],
    };
  }
  return {
    status: "rejected",
    code: "invalid-fields",
    ...(version === undefined ? {} : { schemaVersion: version }),
    fields: sortedUnique(result.issues.map((issue) => issue.path)),
  };
}

export function summarise(files: readonly PolicyFileResult[], ignored: number): ReadinessSummary {
  const count = (status: PolicyFileResult["status"]) =>
    files.filter((f) => f.status === status).length;
  return {
    total: files.length,
    current: count("current"),
    migratable: count("migratable"),
    rejected: count("rejected"),
    unreadable: count("unreadable"),
    ignored,
  };
}

/**
 * 0 when every examined document is current or migratable, 1 when any
 * document is rejected, 2 when any path could not be read (or the scan was
 * cut short, so readiness cannot be certified), 3 when both.
 */
export function exitCodeFor(report: ReadinessReport): number {
  const rejected = report.summary.rejected > 0;
  const unreadable =
    report.summary.unreadable > 0 || report.truncated || report.directoryError !== undefined;
  if (rejected && unreadable) return EXIT_REJECTED_AND_UNREADABLE;
  if (rejected) return EXIT_REJECTED;
  if (unreadable) return EXIT_UNREADABLE;
  return EXIT_READY;
}

/** Stable JSON: fixed key order, files sorted, newline-terminated. */
export function formatReadinessJson(report: ReadinessReport): string {
  const out = {
    directory: report.directory,
    summary: {
      total: report.summary.total,
      current: report.summary.current,
      migratable: report.summary.migratable,
      rejected: report.summary.rejected,
      unreadable: report.summary.unreadable,
      ignored: report.summary.ignored,
    },
    truncated: report.truncated,
    omitted: report.omitted,
    ...(report.directoryError === undefined ? {} : { directoryError: report.directoryError }),
    files: report.files.map(orderedFile),
    exitCode: exitCodeFor(report),
  };
  return `${JSON.stringify(out, null, 2)}\n`;
}

function orderedFile(file: PolicyFileResult): Record<string, unknown> {
  switch (file.status) {
    case "current":
      return { path: file.path, status: file.status, schemaVersion: file.schemaVersion };
    case "migratable":
      return {
        path: file.path,
        status: file.status,
        schemaVersion: file.schemaVersion,
        fields: file.fields,
      };
    case "rejected":
      return {
        path: file.path,
        status: file.status,
        code: file.code,
        ...(file.schemaVersion === undefined ? {} : { schemaVersion: file.schemaVersion }),
        fields: file.fields,
      };
    case "unreadable":
      return { path: file.path, status: file.status, code: file.code };
  }
}

/** Make a file name safe to print: control characters become `\xNN`. */
export function printable(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f-\u009f]/g, (c) =>
    `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`,
  );
}

/** A short human summary: counts, then one line per document that needs attention. */
export function formatReadinessText(report: ReadinessReport): string {
  const s = report.summary;
  const lines: string[] = [`Policy migration readiness: ${printable(report.directory)}`];

  if (report.directoryError !== undefined) {
    lines.push(`  cannot list directory: ${report.directoryError}`);
  } else {
    lines.push(
      `  ${s.total} examined: ${s.current} current, ${s.migratable} migratable, ` +
        `${s.rejected} rejected, ${s.unreadable} unreadable (${s.ignored} not .json, ignored)`,
    );
  }
  if (report.truncated) {
    lines.push(`  stopped early: ${report.omitted} more .json file(s) not examined`);
  }

  for (const file of report.files) {
    const name = printable(file.path);
    switch (file.status) {
      case "current":
        lines.push(`  current     ${name}`);
        break;
      case "migratable":
        lines.push(`  migratable  ${name}  fills: ${file.fields.join(", ")}`);
        break;
      case "rejected":
        lines.push(
          `  rejected    ${name}  ${file.code}` +
            (file.fields.length > 0 ? `: ${file.fields.join(", ")}` : ""),
        );
        break;
      case "unreadable":
        lines.push(`  unreadable  ${name}  ${file.code}`);
        break;
    }
  }

  const code = exitCodeFor(report);
  lines.push(
    code === EXIT_READY
      ? s.migratable === 0
        ? "Ready: every document is current."
        : `Ready: no document is rejected; ${s.migratable} migratable.`
      : `Not ready (exit ${code}).`,
  );
  return `${lines.join("\n")}\n`;
}
