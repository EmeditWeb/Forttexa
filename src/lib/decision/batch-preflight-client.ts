import {
  BatchInputError,
  parseBatchText,
  type PreflightReport,
} from "@/lib/decision/batch-preflight-shared";

export type PreflightSubmitResult =
  | { ok: true; report: PreflightReport }
  | { ok: false; error: string };

/**
 * Check the pasted file locally (size, JSON shape), then ask the server to
 * preflight it. The server re-validates everything; this only fails fast.
 * Nothing here executes a payment or records usage.
 */
export async function submitBatchPreflight(
  text: string,
  fetchImpl: typeof fetch = fetch,
): Promise<PreflightSubmitResult> {
  let actions: unknown[];
  try {
    actions = parseBatchText(text);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof BatchInputError ? error.message : "Batch could not be read.",
    };
  }

  try {
    const response = await fetchImpl("/api/decision/preflight", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actions }),
    });
    const payload = (await response.json().catch(() => null)) as
      | { report?: PreflightReport; error?: string }
      | null;

    if (!response.ok || !payload?.report) {
      return { ok: false, error: payload?.error ?? `Preflight failed (${response.status}).` };
    }
    return { ok: true, report: payload.report };
  } catch {
    return { ok: false, error: "Preflight request failed. Check your connection and retry." };
  }
}
