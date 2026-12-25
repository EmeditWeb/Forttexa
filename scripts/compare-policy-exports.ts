import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  comparePolicyExports,
  formatPolicyComparisonText,
  parsePolicyExportText,
} from "../src/lib/policy/compare-exports";

export const EXIT_OK = 0;
export const EXIT_DECISION_CHANGED = 1;
export const EXIT_INPUT_ERROR = 2;

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

const USAGE = [
  "Usage: npm run policy:compare -- --baseline <export.json> --candidate <export.json> [--json] [--fail-on-change]",
  "",
  "Offline comparison of two Fortexa policy exports against the seeded scenarios.",
  "Clock fixture: 2026-01-15T12:00:00.000Z. Usage fixture: spentXLM=42, toolCalls=2.",
  "No database, network, or wallet is used. Output never includes file contents or wallet details.",
  "",
  "Options:",
  "  --baseline <file>    Baseline policy export JSON.",
  "  --candidate <file>   Candidate policy export JSON.",
  "  --json               Print machine-readable JSON only.",
  "  --fail-on-change     Exit 1 when any seeded scenario decision changes.",
  "  --help               Show this help.",
  "",
  "Exit codes: 0 no decision change / success, 1 decision change (with --fail-on-change), 2 input error.",
].join("\n");

export interface ParsedCliArgs {
  baseline?: string;
  candidate?: string;
  json: boolean;
  failOnChange: boolean;
  help: boolean;
  error?: string;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const parsed: ParsedCliArgs = {
    json: false,
    failOnChange: false,
    help: false,
  };
  const positionals: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--fail-on-change") {
      parsed.failOnChange = true;
    } else if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else if (arg === "--baseline" || arg === "--candidate") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) {
        return { ...parsed, error: `Missing value for ${arg}.` };
      }
      if (arg === "--baseline") parsed.baseline = value;
      else parsed.candidate = value;
      index += 1;
    } else if (arg.startsWith("--baseline=")) {
      parsed.baseline = arg.slice("--baseline=".length);
    } else if (arg.startsWith("--candidate=")) {
      parsed.candidate = arg.slice("--candidate=".length);
    } else if (arg.startsWith("-")) {
      return { ...parsed, error: `Unknown option ${arg}.` };
    } else {
      positionals.push(arg);
    }
  }

  if (!parsed.baseline && positionals[0]) parsed.baseline = positionals[0];
  if (!parsed.candidate && positionals[1]) parsed.candidate = positionals[1];
  if (positionals.length > 2) {
    return { ...parsed, error: "Too many positional arguments." };
  }

  return parsed;
}

function defaultIo(): CliIo {
  return {
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
  };
}

function readExportFile(
  label: "Baseline" | "Candidate",
  filePath: string,
): { ok: true; text: string } | { ok: false; error: string } {
  if (!existsSync(filePath)) {
    return { ok: false, error: `${label} file not found.` };
  }
  try {
    return { ok: true, text: readFileSync(filePath, "utf8") };
  } catch {
    return { ok: false, error: `${label} file cannot be read.` };
  }
}

export async function runCli(argv: string[], io: CliIo = defaultIo()): Promise<number> {
  const args = parseCliArgs(argv);

  if (args.help) {
    io.stdout(USAGE);
    return EXIT_OK;
  }

  if (args.error || !args.baseline || !args.candidate) {
    if (args.error) io.stderr(`Error: ${args.error}`);
    else io.stderr("Error: both --baseline and --candidate are required.");
    io.stderr(USAGE);
    return EXIT_INPUT_ERROR;
  }

  const baselineFile = readExportFile("Baseline", args.baseline);
  if (!baselineFile.ok) {
    io.stderr(`Error: ${baselineFile.error}`);
    return EXIT_INPUT_ERROR;
  }
  const candidateFile = readExportFile("Candidate", args.candidate);
  if (!candidateFile.ok) {
    io.stderr(`Error: ${candidateFile.error}`);
    return EXIT_INPUT_ERROR;
  }

  const baseline = parsePolicyExportText(baselineFile.text, "Baseline");
  if (!baseline.ok) {
    io.stderr(`Error: ${baseline.error}`);
    return EXIT_INPUT_ERROR;
  }
  const candidate = parsePolicyExportText(candidateFile.text, "Candidate");
  if (!candidate.ok) {
    io.stderr(`Error: ${candidate.error}`);
    return EXIT_INPUT_ERROR;
  }

  const comparison = await comparePolicyExports(baseline.document, candidate.document);

  if (args.json) {
    io.stdout(JSON.stringify(comparison, null, 2));
  } else {
    io.stdout(formatPolicyComparisonText(comparison));
  }

  if (args.failOnChange && comparison.summary.changed > 0) {
    return EXIT_DECISION_CHANGED;
  }

  return EXIT_OK;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // The standalone comparison only uses offline inputs.
  delete process.env.FORTEXA_BLOCKLIST_URL;
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
