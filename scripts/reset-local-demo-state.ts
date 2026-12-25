import { promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import Redis from "ioredis";
import { Pool } from "pg";

import { defaultPolicyConfig } from "../src/lib/policy/engine";
import { getFortexaStoreDir } from "../src/lib/storage/paths";

const RESET_FILES = [
  "audit.json",
  "policy.json",
  "usage.json",
  "wallets.json",
  "idempotency.json",
];
const RESET_TABLES = [
  "fortexa_wallets",
  "fortexa_audit_entries",
  "fortexa_usage",
  "fortexa_policy_history",
  "fortexa_submit_idempotency",
];
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

export interface ResetOptions {
  allowLocalReset?: boolean;
  yesFlag?: boolean;
  dryRun?: boolean;
  databaseUrl?: string;
  redisUrl?: string;
  storeDir?: string;
  log?: (message: string) => void;
  errorLog?: (message: string) => void;
}

export interface ResetResult {
  success: boolean;
  refusalReason?: string;
}

function connectionHost(value: string): string | null {
  try {
    const parsed = new URL(value);
    return (parsed.searchParams.get("host") ?? parsed.hostname)
      .toLowerCase()
      .replace(/^\[|\]$/g, "");
  } catch {
    const hostMatch = value.match(/(?:^|\s)host\s*=\s*(['"]?)([^'"\s]+)\1(?:\s|$)/i);
    return hostMatch?.[2]?.toLowerCase() ?? null;
  }
}

function isLocalDatabaseHost(host: string): boolean {
  return LOCAL_HOSTS.has(host) || host.startsWith("/");
}

export function isLocalDatabaseUrl(value?: string): boolean {
  if (!value?.trim()) return true;
  const normalized = value.trim();
  const host = connectionHost(normalized);
  if (host !== null) return isLocalDatabaseHost(host);

  return (
    /^[A-Za-z_][A-Za-z0-9_]*=/.test(normalized) &&
    !/(?:^|\s)host\s*=/i.test(normalized)
  );
}

export function isLocalRedisUrl(value?: string): boolean {
  if (!value?.trim()) return true;
  const host = connectionHost(value.trim());
  return host !== null && LOCAL_HOSTS.has(host);
}

export async function runReset(options: ResetOptions = {}): Promise<ResetResult> {
  const log = options.log ?? console.log;
  const errorLog = options.errorLog ?? console.error;
  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL;
  const redisUrl = options.redisUrl ?? process.env.REDIS_URL;
  const allowLocalReset =
    options.allowLocalReset ?? process.env.FORTEXA_ALLOW_LOCAL_RESET === "true";
  const yesFlag = options.yesFlag ?? process.argv.includes("--yes");
  const dryRun = options.dryRun ?? !(allowLocalReset && yesFlag);
  const storeDir = options.storeDir ?? getFortexaStoreDir();
  const files = RESET_FILES.map((name) => path.join(storeDir, name));

  log(`=== Fortexa Local Demo State Reset (${dryRun ? "DRY-RUN" : "EXECUTION"}) ===`);
  log("[Target Files]");
  for (const file of files) log(file);
  log("[Target Database Tables]");
  for (const table of RESET_TABLES) log(table);

  const refuse = (reason: string): ResetResult => {
    errorLog(`REFUSAL: Execution BLOCKED - ${reason}`);
    return { success: false, refusalReason: reason };
  };

  if (options.dryRun === true && !databaseUrl?.trim()) {
    return refuse("Missing env variable DATABASE_URL.");
  }
  if (!allowLocalReset) {
    return refuse("Set FORTEXA_ALLOW_LOCAL_RESET=true to enable a local reset.");
  }
  if (!yesFlag) {
    return refuse("Confirmation required: pass flag --yes.");
  }
  if (!databaseUrl?.trim()) {
    return refuse("Missing env variable DATABASE_URL.");
  }
  if (!isLocalDatabaseUrl(databaseUrl)) {
    return refuse("Refusing to reset a non-local database host.");
  }
  if (redisUrl && !isLocalRedisUrl(redisUrl)) {
    return refuse("Refusing to reset a non-local Redis host.");
  }
  if (dryRun) {
    return { success: false, refusalReason: "Dry-run only; no changes were made." };
  }

  const pool = new Pool({ connectionString: databaseUrl });
  let redis: Redis | undefined;
  try {
    await pool.query("BEGIN");
    await pool.query(`TRUNCATE TABLE ${RESET_TABLES.join(", ")} RESTART IDENTITY CASCADE`);
    await pool.query(
      `INSERT INTO fortexa_policy_state (id, version, updated_at, policy)
       VALUES (1, 1, NOW(), $1::jsonb)
       ON CONFLICT (id) DO UPDATE SET version = EXCLUDED.version,
         updated_at = EXCLUDED.updated_at, policy = EXCLUDED.policy`,
      [JSON.stringify(defaultPolicyConfig)],
    );
    await pool.query("COMMIT");

    for (const file of files) {
      try {
        await fs.unlink(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }

    if (redisUrl) {
      redis = new Redis(redisUrl);
      const keys = await redis.keys("fortexa:*");
      if (keys.length > 0) await redis.del(...keys);
    }

    log("Local demo state reset successfully.");
    return { success: true };
  } catch (error) {
    try {
      await pool.query("ROLLBACK");
    } catch (rollbackError) {
      const rollbackMessage =
        rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
      errorLog(`Rollback failed: ${rollbackMessage}`);
    }
    const message = error instanceof Error ? error.message : String(error);
    errorLog(`Error resetting local demo state: ${message}`);
    return { success: false, refusalReason: message };
  } finally {
    await redis?.disconnect();
    await pool.end();
  }
}

async function main() {
  const result = await runReset();
  if (!result.success) process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  void main();
}
