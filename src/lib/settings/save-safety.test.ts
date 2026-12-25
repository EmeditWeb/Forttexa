import { describe, expect, it } from "vitest";

import {
  buildPortableSettingsExport,
  findSensitivePaths,
  hasSensitiveField,
  parsePortableSettingsExport,
} from "@/lib/settings/save-safety";
import { defaultPolicyConfig } from "@/lib/policy/engine";

describe("settings save safety", () => {
  it("blocks nested secret, session token, and network passphrase fields", () => {
    expect(hasSensitiveField({ policy: { apiSecret: "fixture-secret" } })).toBe(true);
    expect(hasSensitiveField({ auth: [{ sessionToken: "fixture-token" }] })).toBe(true);
    expect(hasSensitiveField({ networkPassphrase: "fixture-passphrase" })).toBe(true);
  });

  it("allows public policy fields", () => {
    expect(hasSensitiveField({ allowedDomains: ["example.com"], riskThreshold: 50 })).toBe(false);
  });

  it("reports nested sensitive paths without values", () => {
    const result = findSensitivePaths({
      policy: { nested: [{ apiKey: "do-not-report-this" }, { safe: true }] },
    });
    expect(result.sensitive).toBe(true);
    expect(result.paths).toEqual(["$.policy.nested[0].apiKey"]);
  });

  it("builds and round-trips a supported versioned settings export", () => {
    const built = buildPortableSettingsExport(
      { ...defaultPolicyConfig, networkPassphrase: "T-secret", unknownSetting: true },
      4,
    );
    expect(built.excludedPaths).toContain("$.settings.policy.networkPassphrase");
    expect(built.excludedPaths).toContain("$.settings.policy.unknownSetting");
    expect(parsePortableSettingsExport(built.document).ok).toBe(true);
  });

  it("rejects unknown keys and invalid export policy", () => {
    expect(parsePortableSettingsExport({
      format: "fortexa-settings-export",
      version: 1,
      settings: { policyVersion: 1, policy: { futureField: true } },
    }).ok).toBe(false);
    expect(parsePortableSettingsExport({
      format: "fortexa-settings-export",
      version: 1,
      settings: {
        policyVersion: 1,
        policy: { ...defaultPolicyConfig, perTxCapXLM: "invalid" },
      },
    }).ok).toBe(false);
  });
});
