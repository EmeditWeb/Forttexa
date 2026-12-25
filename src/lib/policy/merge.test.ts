import { describe, expect, it } from "vitest";

import { defaultPolicyConfig } from "@/lib/policy/engine";
import {
  mergePolicyThreeWay,
  type PolicyMergeChoices,
} from "@/lib/policy/merge";
import type { PolicyConfig } from "@/lib/types/domain";

const base: PolicyConfig = { ...defaultPolicyConfig };

describe("mergePolicyThreeWay", () => {
  it("automatically combines changes to independent fields", () => {
    const merged = mergePolicyThreeWay(
      base,
      { ...base, perTxCapXLM: 125 },
      { ...base, dailyCapXLM: 275 },
    );

    expect(merged.conflicts).toEqual([]);
    expect(merged.policy.perTxCapXLM).toBe(125);
    expect(merged.policy.dailyCapXLM).toBe(275);
    expect(merged.policy.perTxCapStroops).toBe("1250000000");
    expect(merged.policy.dailyCapStroops).toBe("2750000000");
  });

  it("does not report identical edits as conflicts", () => {
    const updatedDomains = [...base.allowedDomains, "shared.example"];
    const merged = mergePolicyThreeWay(
      base,
      { ...base, allowedDomains: updatedDomains },
      { ...base, allowedDomains: [...updatedDomains] },
    );

    expect(merged.conflicts).toEqual([]);
    expect(merged.policy.allowedDomains).toEqual(updatedDomains);
  });

  it("treats each rule list as one field and exposes conflicting choices", () => {
    const localDomains = [...base.allowedDomains, "local.example"];
    const serverDomains = [...base.allowedDomains, "server.example"];
    const merged = mergePolicyThreeWay(
      base,
      { ...base, allowedDomains: localDomains },
      { ...base, allowedDomains: serverDomains },
    );

    expect(merged.conflicts).toEqual([
      {
        field: "allowedDomains",
        localValue: localDomains,
        serverValue: serverDomains,
      },
    ]);
    expect(merged.policy.allowedDomains).toEqual(serverDomains);

    const localChoice: PolicyMergeChoices = { allowedDomains: "local" };
    expect(
      mergePolicyThreeWay(
        base,
        { ...base, allowedDomains: localDomains },
        { ...base, allowedDomains: serverDomains },
        localChoice,
      ).policy.allowedDomains,
    ).toEqual(localDomains);
  });

  it("accepts removed optional fields as changes", () => {
    const baseWithOptional: PolicyConfig = {
      ...base,
      memoRequiredDestinations: ["GDESTINATION"],
    };
    const merged = mergePolicyThreeWay(
      baseWithOptional,
      { ...baseWithOptional, memoRequiredDestinations: undefined },
      { ...baseWithOptional, perTxCapXLM: 125 },
    );

    expect(merged.conflicts).toEqual([]);
    expect(merged.policy.memoRequiredDestinations).toBeUndefined();
    expect(merged.policy.perTxCapXLM).toBe(125);
  });
});
