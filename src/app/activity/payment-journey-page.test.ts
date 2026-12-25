import { promises as fs } from "node:fs";
import path from "node:path";

import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const cookie = vi.hoisted(() => ({ token: undefined as string | undefined }));

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => (cookie.token ? { value: cookie.token } : undefined) }),
}));

import PaymentJourneyPage from "@/app/activity/[entryId]/page";
import ActivityPage from "@/app/activity/page";
import { createSessionToken, verifySessionToken } from "@/lib/auth/session";
import { revokeSession } from "@/lib/auth/session-revocation";
import { appendAuditEntry } from "@/lib/storage/audit-store";
import type { AuditEntry } from "@/lib/types/domain";

const HASH = "e".repeat(64);

function entry(id: string, name: string): AuditEntry {
  return {
    id,
    timestamp: "2026-12-21T10:00:00.000Z",
    action: { id: `action-${id}`, name, kind: "transfer", target: "t", domain: "d.example.com", amountXLM: 5 },
    decision: "APPROVE",
    explanation: "ok",
    triggeredPolicies: [],
    riskFindings: [],
    paymentQuote: { destination: "GDEST", amountXLM: "5", asset: "native", memo: "secret-memo", network: "testnet" },
    stellarTxHash: HASH,
  };
}

function signIn(userId: string) {
  cookie.token = createSessionToken({ email: `${userId}@example.com`, role: "viewer", userId });
  return cookie.token;
}

const render = async (entryId: string) =>
  renderToStaticMarkup(await PaymentJourneyPage({ params: Promise.resolve({ entryId }) }));

beforeEach(async () => {
  process.env.FORTEXA_AUTH_SECRET = "payment-journey-page-test-secret-000000";
  cookie.token = undefined;
  await fs.rm(process.env.FORTEXA_STORE_DIR!, { recursive: true, force: true });
  await appendAuditEntry("alice", entry("alice-1", "Alice payout"));
  await appendAuditEntry("bob", entry("bob-1", "Bob payout"));
});

describe("/activity/[entryId]", () => {
  it("opens from the activity timeline and shows the signed-in user's journey", async () => {
    signIn("alice");
    expect(renderToStaticMarkup(await ActivityPage())).toContain('href="/activity/alice-1"');

    const html = await render("alice-1");
    expect(html).toContain("Alice payout");
    expect(html).toContain("Submission recorded. Payment is not confirmed.");
    expect(html).toContain("no submission record is stored for it");
    expect(html).toContain("Time not recorded");
    expect(html).toContain(`href="https://stellar.expert/explorer/testnet/tx/${HASH}"`);
    expect(html).not.toMatch(/secret-memo|GDEST|Bob/);
    // A block element inside a paragraph breaks hydration in the browser.
    expect(html).not.toMatch(/<p[^>]*>(?:(?!<\/p>).)*<div/);
  });

  it("shows a confirmed payment when a successful ledger result is stored", async () => {
    await fs.writeFile(
      path.join(process.env.FORTEXA_STORE_DIR!, "submit-idempotency.json"),
      JSON.stringify({
        records: {
          "alice:key": {
            userId: "alice",
            state: "settled",
            statusCode: 200,
            transactionId: HASH,
            createdAt: "2026-12-21T10:05:00.000Z",
            result: { payment: { hash: HASH, status: "submitted", ledger: 42 } },
          },
        },
      }),
    );
    signIn("alice");

    const html = await render("alice-1");
    expect(html).toContain("Payment confirmed on the ledger.");
    expect(html).toContain("Confirmed in ledger 42");
    expect(html).not.toContain("Missing records");
  });

  it("answers the same way for another user's entry, an unknown entry and no session", async () => {
    await expect(render("alice-1")).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    signIn("alice");
    await expect(render("bob-1")).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    await expect(render("missing")).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
  });

  it("rejects a revoked session", async () => {
    const session = verifySessionToken(signIn("alice"))!;
    await revokeSession(session);

    await expect(render("alice-1")).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
  });
});
