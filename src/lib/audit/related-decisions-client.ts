import type { AuditEntry } from "@/lib/types/domain";

/**
 * Client controller for the related-decisions side panel (#87).
 *
 * Owns the pending request so closing the panel (or opening another trigger)
 * aborts it, and a late response for a closed/superseded panel can never
 * overwrite the current state.
 */

export type RelatedDecisionsState =
  | { status: "idle" }
  | { status: "loading"; trigger: string }
  | { status: "loaded"; trigger: string; entries: AuditEntry[] }
  | { status: "error"; trigger: string; message: string };

type FetchLike = (
  input: string,
  init: { signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export function relatedDecisionsUrl(trigger: string, excludeEntryId?: string): string {
  const params = new URLSearchParams({ trigger, limit: "50" });
  if (excludeEntryId) params.set("excludeId", excludeEntryId);
  return `/api/audit/related?${params.toString()}`;
}

export class RelatedDecisionsController {
  private abortController: AbortController | null = null;
  private generation = 0;

  constructor(
    private readonly onState: (state: RelatedDecisionsState) => void,
    private readonly fetchFn: FetchLike = (input, init) => fetch(input, init),
  ) {}

  async open(trigger: string, excludeEntryId?: string): Promise<void> {
    this.abortController?.abort();
    const controller = new AbortController();
    this.abortController = controller;
    const generation = ++this.generation;
    this.onState({ status: "loading", trigger });

    try {
      const response = await this.fetchFn(relatedDecisionsUrl(trigger, excludeEntryId), {
        signal: controller.signal,
      });
      if (generation !== this.generation) return;
      if (!response.ok) {
        this.onState({
          status: "error",
          trigger,
          message: `Could not load related decisions (HTTP ${response.status}).`,
        });
        return;
      }
      const payload = (await response.json()) as { entries?: AuditEntry[] };
      if (generation !== this.generation) return;
      this.onState({
        status: "loaded",
        trigger,
        entries: Array.isArray(payload.entries) ? payload.entries : [],
      });
    } catch (error) {
      if (generation !== this.generation) return;
      if (error instanceof Error && error.name === "AbortError") return;
      this.onState({
        status: "error",
        trigger,
        message: "Could not load related decisions.",
      });
    }
  }

  /** Close the panel, aborting any pending request. */
  close(): void {
    this.generation += 1;
    this.abortController?.abort();
    this.abortController = null;
    this.onState({ status: "idle" });
  }
}
