import { promises as fs } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  const tempRoot = process.env.TMPDIR ?? process.env.TEMP ?? "/tmp";
  process.env.FORTEXA_STORE_DIR = `${tempRoot}/fortexa-replay-persistence-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  // Force the real file-store fallback: no Postgres pool is created.
  delete process.env.DATABASE_URL;
});

import { runDailySpendReplay } from "@/lib/decision/replay";
import { replayPolicy } from "@/lib/decision/replay-fixtures";
import { consumeUsage, getDailyUsage } from "@/lib/storage/audit-store";
import type { AgentAction } from "@/lib/types/domain";

const USER_ID = "replay-persistence-user";
const storeDir = process.env.FORTEXA_STORE_DIR!;
const storePath = join(storeDir, "audit.json");

function paymentAction(amountXLM: number): AgentAction {
  return {
    id: "replay-persisted-usage",
    name: "Replay payment",
    kind: "api_payment",
    target: "research-pro:query/alpha",
    domain: "api.safe-research.ai",
    amountXLM,
    tool: "research-pro",
  };
}

describe("daily spending replay and persisted usage", () => {
  beforeEach(async () => {
    await fs.rm(storeDir, { recursive: true, force: true });
  });

  afterAll(async () => {
    await fs.rm(storeDir, { recursive: true, force: true });
  });

  it("never writes to the stored usage file", async () => {
    await consumeUsage(USER_ID, 42);
    const usageBefore = await getDailyUsage(USER_ID);
    const bytesBefore = await fs.readFile(storePath, "utf8");

    const report = await runDailySpendReplay({
      policy: replayPolicy,
      initialUsage: usageBefore,
      actions: [{ label: "Fits in the remaining budget", action: paymentAction(50) }],
    });

    const bytesAfter = await fs.readFile(storePath, "utf8");
    const usageAfter = await getDailyUsage(USER_ID);

    expect(report.steps[0]!.decision).toBe("APPROVE");
    // The replay's isolated snapshot carries the spend forward...
    expect(report.finalUsage.spentXLM).toBe(92);
    // ...while the persisted usage is byte-for-byte unchanged.
    expect(bytesAfter).toBe(bytesBefore);
    expect(usageAfter).toEqual(usageBefore);
    expect(usageAfter.spentXLM).toBe(42);
  });
});
