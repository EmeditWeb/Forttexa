import { isValidAuditEntryId } from "@/lib/audit/entry-id";
import type { AuditEntry } from "@/lib/types/domain";

/** Query parameter that carries the selected audit entry id in the URL. */
export const AUDIT_SELECTION_PARAM = "entry";

export type AuditSelectionState =
  | { status: "idle" }
  | { status: "loading"; entryId: string }
  | { status: "ready"; entryId: string; entry: AuditEntry }
  | { status: "missing"; entryId: string };

export type AuditSelectionLoadResult =
  /** A newer selection started before this response arrived; discard it. */
  | { stale: true }
  | { stale: false; state: AuditSelectionState };

export type AuditEntryFetcher = (entryId: string) => Promise<AuditEntry | null>;

function toSearchParams(search: string): URLSearchParams {
  return new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
}

/**
 * Reads the deep-linked entry id from a location search string. Malformed ids
 * are treated as "no selection" instead of being forwarded to the API.
 */
export function parseAuditSelection(search: string): string | null {
  const raw = toSearchParams(search).get(AUDIT_SELECTION_PARAM);
  if (raw === null) return null;

  const entryId = raw.trim();
  return isValidAuditEntryId(entryId) ? entryId : null;
}

/**
 * Rewrites only the selection parameter, so activity-list filters such as
 * `from`, `to`, `decision`, `domain`, and `actionId` survive navigation.
 */
export function applyAuditSelectionToSearch(
  search: string,
  entryId: string | null
): string {
  const params = toSearchParams(search);

  if (entryId) {
    params.set(AUDIT_SELECTION_PARAM, entryId);
  } else {
    params.delete(AUDIT_SELECTION_PARAM);
  }

  const next = params.toString();
  return next ? `?${next}` : "";
}

/** Same as `applyAuditSelectionToSearch`, but for a full (possibly absolute) URL. */
export function applyAuditSelectionToUrl(url: string, entryId: string | null): string {
  const parsed = new URL(url, "http://fortexa.local");
  return `${parsed.pathname}${applyAuditSelectionToSearch(parsed.search, entryId)}${parsed.hash}`;
}

/**
 * Guards the selection panel against out-of-order responses. Every `load` call
 * takes a new token; a response whose token is no longer the newest is reported
 * as stale and must not be rendered, no matter which request finishes first.
 */
export function createAuditSelectionLoader(fetchEntry: AuditEntryFetcher) {
  let latestRequest = 0;

  return {
    cancel() {
      latestRequest += 1;
    },
    async load(entryId: string | null): Promise<AuditSelectionLoadResult> {
      const requestId = ++latestRequest;

      if (!entryId) {
        return { stale: false, state: { status: "idle" } };
      }

      let entry: AuditEntry | null = null;
      try {
        entry = await fetchEntry(entryId);
      } catch {
        // A transport failure and a deleted record render the same way: the
        // panel must not imply a record exists when it cannot prove it.
        entry = null;
      }

      if (requestId !== latestRequest) {
        return { stale: true };
      }

      return {
        stale: false,
        state: entry
          ? { status: "ready", entryId, entry }
          : { status: "missing", entryId },
      };
    },
  };
}
