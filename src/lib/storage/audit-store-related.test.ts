import { beforeEach, describe, expect, it, vi } from "vitest";

const { runWithDatabaseMock } = vi.hoisted(() => ({
  runWithDatabaseMock: vi.fn(),
}));

vi.mock("@/lib/storage/db", () => ({
  runWithDatabase: runWithDatabaseMock,
  runWithDatabaseStrict: runWithDatabaseMock,
}));

import {
  entryMatchesTrigger,
  listRelatedAuditEntries,
} from "@/lib/storage/audit-store";
import type { AuditEntry } from "@/lib/types/domain";

function entry(id: string, triggeredPolicies: string[]): AuditEntry {
  return {
    id,
    timestamp: "2026-01-01T00:00:00.000Z",
    action: {
      id,
      name: id,
      kind: "api_payment",
      target: "api.example.com",
      domain: "api.example.com",
      amountXLM: 1,
    },
    decision: "BLOCK",
    explanation: id,
    triggeredPolicies,
    riskFindings: ["LIMIT"],
  };
}

describe("related audit entries (database implementation)", () => {
  beforeEach(() => {
    runWithDatabaseMock.mockReset();
  });

  it("queries exact jsonb element match, user scope, ordering and bounds", async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    runWithDatabaseMock.mockImplementation(
      async (_name: string, action: (pool: unknown) => Promise<unknown>) => {
        const pool = {
          query: async (sql: string, params: unknown[]) => {
            queries.push({ sql, params });
            return { rows: [{ payload: entry("db-1", ["LIMIT"]) }] };
          },
        };
        return { available: true, value: await action(pool) };
      },
    );

    const result = await listRelatedAuditEntries(
      "user-a",
      "LIMIT",
      { limit: 10, offset: 5 },
      { excludeEntryId: "current" },
    );

    expect(result.map((item) => item.id)).toEqual(["db-1"]);
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toContain("user_id = $1");
    expect(queries[0].sql).toContain(
      "payload -> 'triggeredPolicies' @> jsonb_build_array($2::text)",
    );
    expect(queries[0].sql).toContain("ORDER BY timestamp DESC, id DESC");
    expect(queries[0].sql).toContain("LIMIT $4 OFFSET $5");
    expect(queries[0].params).toEqual(["user-a", "LIMIT", "current", 10, 5]);
  });

  it("exact-match helper excludes partial codes and risk findings", () => {
    expect(entryMatchesTrigger(entry("a", ["LIMIT"]), "LIMIT")).toBe(true);
    expect(entryMatchesTrigger(entry("b", ["LIMIT_EXCEEDED"]), "LIMIT")).toBe(false);
    expect(entryMatchesTrigger(entry("c", []), "LIMIT")).toBe(false);
    expect(entryMatchesTrigger(entry("d", ["DAILY_CAP_EXCEEDED", "LIMIT"]), "LIMIT")).toBe(
      true,
    );
  });
});
