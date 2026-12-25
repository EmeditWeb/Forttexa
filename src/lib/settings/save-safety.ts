import { parseStoredPolicy } from "@/lib/policy/migrations";

const SENSITIVE_FIELD = /secret|token|passphrase|password|private.?key|seed|mnemonic|api.?key|credential|session/i;

export const SUPPORTED_POLICY_EXPORT_FIELDS = [
  "allowedDomains",
  "blockedDomains",
  "allowedTools",
  "blockedTools",
  "perTxCapXLM",
  "dailyCapXLM",
  "perTxCapStroops",
  "dailyCapStroops",
  "maxToolCallsPerDay",
  "riskThreshold",
  "allowedHours",
  "memoRequiredDestinations",
] as const;

export type PortableSettingsExport = {
  format: "fortexa-settings-export";
  version: 1;
  settings: {
    policyVersion: number;
    policy: Record<string, unknown>;
  };
};

export type SensitivePathResult = {
  sensitive: boolean;
  paths: string[];
};

function pathJoin(parent: string, key: string): string {
  return parent ? `${parent}.${key}` : key;
}

/** Collect sensitive key paths across nested objects and arrays without returning values. */
export function findSensitivePaths(value: unknown, parent = "$"): SensitivePathResult {
  const paths: string[] = [];
  const pending: Array<{ value: unknown; path: string }> = [{ value, path: parent }];
  const seen = new WeakSet<object>();

  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || !current.value || typeof current.value !== "object" || seen.has(current.value)) continue;
    seen.add(current.value);

    if (Array.isArray(current.value)) {
      current.value.forEach((child, index) => {
        pending.push({ value: child, path: `${current.path}[${index}]` });
      });
      continue;
    }

    for (const [key, child] of Object.entries(current.value)) {
      const childPath = pathJoin(current.path, key);
      if (SENSITIVE_FIELD.test(key)) paths.push(childPath);
      pending.push({ value: child, path: childPath });
    }
  }

  return { sensitive: paths.length > 0, paths: [...new Set(paths)].sort() };
}

/** Reject unexpected sensitive keys before a settings payload can be saved. */
export function hasSensitiveField(value: unknown): boolean {
  return findSensitivePaths(value).sensitive;
}

/** Build only the explicitly supported, non-sensitive policy fields. */
export function buildPortableSettingsExport(
  source: unknown,
  policyVersion: number,
): { document: PortableSettingsExport; excludedPaths: string[] } {
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    return {
      document: {
        format: "fortexa-settings-export",
        version: 1,
        settings: { policyVersion, policy: {} },
      },
      excludedPaths: ["$.policy"],
    };
  }

  const policy = source as Record<string, unknown>;
  const supported = new Set<string>(SUPPORTED_POLICY_EXPORT_FIELDS);
  const exported: Record<string, unknown> = {};
  const excludedPaths: string[] = [];

  for (const [key, value] of Object.entries(policy)) {
    if (!supported.has(key)) {
      excludedPaths.push(`$.settings.policy.${key}`);
      continue;
    }
    const sensitive = findSensitivePaths(value, `$.settings.policy.${key}`);
    if (sensitive.sensitive) {
      excludedPaths.push(...sensitive.paths);
    } else {
      exported[key] = value;
    }
  }

  return {
    document: {
      format: "fortexa-settings-export",
      version: 1,
      settings: { policyVersion, policy: exported },
    },
    excludedPaths: [...new Set(excludedPaths)].sort(),
  };
}

/** Parse and validate a portable settings export, with strict unknown-key rejection. */
export function parsePortableSettingsExport(raw: unknown):
  | { ok: true; document: PortableSettingsExport }
  | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Invalid settings export format." };
  }
  const envelope = raw as Record<string, unknown>;
  if (envelope.format !== "fortexa-settings-export" || envelope.version !== 1) {
    return { ok: false, error: "Unsupported settings export format or version." };
  }
  if (!envelope.settings || typeof envelope.settings !== "object" || Array.isArray(envelope.settings)) {
    return { ok: false, error: "Invalid settings export: missing settings." };
  }
  const settings = envelope.settings as Record<string, unknown>;
  if (Object.keys(settings).some((key) => key !== "policy" && key !== "policyVersion")) {
    return { ok: false, error: "Settings export contains unknown settings keys." };
  }
  if (!Number.isInteger(settings.policyVersion) || (settings.policyVersion as number) < 1) {
    return { ok: false, error: "Invalid settings export: policyVersion must be a positive integer." };
  }
  if (!settings.policy || typeof settings.policy !== "object" || Array.isArray(settings.policy)) {
    return { ok: false, error: "Invalid settings export: missing policy." };
  }
  const policy = settings.policy as Record<string, unknown>;
  const supported = new Set<string>(SUPPORTED_POLICY_EXPORT_FIELDS);
  const unknown = Object.keys(policy).filter((key) => !supported.has(key));
  if (unknown.length > 0) {
    return { ok: false, error: `Unknown policy export key(s): ${unknown.sort().join(", ")}` };
  }
  if (findSensitivePaths(policy).sensitive) {
    return { ok: false, error: "Settings export contains sensitive fields." };
  }
  const parsed = parseStoredPolicy(policy);
  if (!parsed.ok) {
    return { ok: false, error: `Invalid exported policy: ${parsed.error}` };
  }
  if (JSON.stringify(parsed.policy) !== JSON.stringify(policy)) {
    const expectedKeys = SUPPORTED_POLICY_EXPORT_FIELDS.filter((key) => key in parsed.policy);
    const missing = expectedKeys.filter((key) => !(key in policy));
    if (missing.length > 0) {
      return { ok: false, error: `Invalid exported policy: missing required field(s): ${missing.join(", ")}` };
    }
  }
  return { ok: true, document: envelope as unknown as PortableSettingsExport };
}
