import { normalizeDomain } from "@/lib/policy/domain";
import type { PolicyConfig } from "@/lib/types/domain";

/**
 * Read-only projection of the saved policy history.
 *
 * The projection never writes or activates a policy. It replays the saved
 * versions and answers one question: when did a particular rule value enter,
 * leave, or move between the allowed and blocked lists?
 *
 * A rule is keyed by its kind (domain or tool) *and* its normalized value, so
 * a domain and a tool that share a name stay two separate traces.
 *
 * List order is not part of the key: reordering a list never produces an
 * event. Only membership in the allowed or blocked list does.
 */

/** The kind of rule value that the projection tracks. */
export type RuleKind = "domain" | "tool";

/** Where a rule value sits inside one saved policy version. Null means absent. */
export type RulePlacement = "allowed" | "blocked" | "both";

/** One saved policy version, as returned by `/api/policy/history`. */
export interface PolicyHistoryVersion {
  version: number;
  updatedAt?: string;
  updatedBy?: string;
  policy?: PolicyConfig | null;
}

/** Why a stretch of history cannot be replayed exactly. */
export type HistoryGapReason =
  | "missing_versions"
  | "unknown_start"
  | "unreadable_policy";

export interface HistoryGap {
  reason: HistoryGapReason;
  /** The oldest version after the gap that the projection could read. */
  newerVersion: number;
  /** The newest version before the gap that the projection could read. */
  olderVersion: number | null;
  /** Versions that are known to be missing (enumerated, capped). */
  missingVersions: number[];
  /** How many versions are missing, or null when the count is unknown. */
  missingCount: number | null;
}

export interface RuleHistoryEvent {
  /** The saved version where the change became visible. */
  version: number;
  change: "added" | "removed" | "moved";
  from: RulePlacement | null;
  to: RulePlacement | null;
  /**
   * False when a history gap sits between the previous readable version and
   * this one, so the change happened at or before `version`, not exactly at it.
   */
  exact: boolean;
}

export interface RuleTrace {
  /** Stable key: `<kind>:<normalized value>`. */
  key: string;
  kind: RuleKind;
  value: string;
  /** The first readable version where the rule value is present. */
  firstSeenVersion: number | null;
  /** The last readable version where the rule value is present. */
  lastSeenVersion: number | null;
  /** Placement in the oldest readable version, if the rule value is present there. */
  initialVersion: number | null;
  initialPlacement: RulePlacement | null;
  /** Placement in the newest readable version. Null when the rule is gone. */
  currentPlacement: RulePlacement | null;
  events: RuleHistoryEvent[];
  /** True when a gap makes part of this rule's timeline unverifiable. */
  hasGap: boolean;
}

export interface PolicyHistoryProjection {
  /** Readable versions, ascending. */
  versions: number[];
  newestVersion: number | null;
  oldestVersion: number | null;
  gaps: HistoryGap[];
  hasGaps: boolean;
  traces: RuleTrace[];
}

/** Cap for enumerated missing version numbers; older gaps keep only a count. */
const ENUMERATION_LIMIT = 20;

/**
 * Normalize one rule value for tracing.
 *
 * Domains reuse the shared `normalizeDomain` helper so the trace matches what
 * the decision engine compares. A domain that does not normalize is kept as a
 * trimmed, lower-cased string so it can still be traced.
 *
 * Tools are trimmed but keep their case: the engine compares tool names
 * exactly, so case-folding would merge two different rules.
 */
export function normalizeRuleValue(kind: RuleKind, raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  if (kind === "domain") {
    return normalizeDomain(trimmed) ?? trimmed.toLowerCase();
  }

  return trimmed;
}

/** Stable rule key used by the projection and the search panel. */
export function ruleHistoryKey(kind: RuleKind, value: string): string {
  return `${kind}:${value}`;
}

function placementFromLists(
  inAllowed: boolean,
  inBlocked: boolean,
): RulePlacement | null {
  if (inAllowed && inBlocked) return "both";
  if (inAllowed) return "allowed";
  if (inBlocked) return "blocked";
  return null;
}

/** Reads one saved policy into a key -> placement map. */
export function collectRulePlacements(
  policy: PolicyConfig | null | undefined,
): Map<string, RulePlacement> {
  const placements = new Map<string, RulePlacement>();

  if (!policy) {
    return placements;
  }

  const lists: Array<[RuleKind, unknown, unknown]> = [
    ["domain", policy.allowedDomains, policy.blockedDomains],
    ["tool", policy.allowedTools, policy.blockedTools],
  ];

  for (const [kind, allowedRaw, blockedRaw] of lists) {
    const allowed = new Set<string>();
    const blocked = new Set<string>();

    for (const raw of Array.isArray(allowedRaw) ? allowedRaw : []) {
      const value = normalizeRuleValue(kind, raw);
      if (value) allowed.add(value);
    }

    for (const raw of Array.isArray(blockedRaw) ? blockedRaw : []) {
      const value = normalizeRuleValue(kind, raw);
      if (value) blocked.add(value);
    }

    for (const value of new Set([...allowed, ...blocked])) {
      placements.set(
        ruleHistoryKey(kind, value),
        placementFromLists(allowed.has(value), blocked.has(value))!,
      );
    }
  }

  return placements;
}

function enumerateMissing(fromExclusive: number, toExclusive: number): number[] {
  const missing: number[] = [];
  for (
    let version = fromExclusive + 1;
    version < toExclusive && missing.length < ENUMERATION_LIMIT;
    version += 1
  ) {
    missing.push(version);
  }
  return missing;
}

function splitKey(key: string): { kind: RuleKind; value: string } {
  const separator = key.indexOf(":");
  return {
    kind: key.slice(0, separator) as RuleKind,
    value: key.slice(separator + 1),
  };
}

/**
 * Builds the read-only history projection.
 *
 * Input order does not matter; duplicate versions keep their first entry.
 * Entries with no policy cannot be replayed and are reported as gaps.
 */
export function buildRuleHistoryProjection(
  entries: readonly PolicyHistoryVersion[],
): PolicyHistoryProjection {
  const uniqueByVersion = new Map<number, PolicyHistoryVersion>();

  for (const entry of entries ?? []) {
    if (!entry || !Number.isInteger(entry.version) || entry.version < 1) continue;
    if (uniqueByVersion.has(entry.version)) continue;
    uniqueByVersion.set(entry.version, entry);
  }

  const all = [...uniqueByVersion.values()].sort((a, b) => a.version - b.version);
  const readable = all.filter(
    (entry) => entry.policy !== null && typeof entry.policy === "object",
  );
  const unreadable = all.filter(
    (entry) => entry.policy === null || typeof entry.policy !== "object",
  );

  const versions = readable.map((entry) => entry.version);
  const gaps: HistoryGap[] = [];

  // Entries that exist but cannot be replayed.
  for (const entry of unreadable) {
    const older = [...versions].reverse().find((version) => version < entry.version) ?? null;
    const newer = versions.find((version) => version > entry.version) ?? entry.version;

    gaps.push({
      reason: "unreadable_policy",
      newerVersion: newer,
      olderVersion: older,
      missingVersions: [entry.version],
      missingCount: 1,
    });
  }

  // History that starts after v1: the earlier versions are not available.
  const oldestVersion = versions.length > 0 ? versions[0] : null;
  const newestVersion = versions.length > 0 ? versions[versions.length - 1] : null;
  const leadingGap = oldestVersion !== null && oldestVersion > 1;

  if (leadingGap) {
    gaps.push({
      reason: "unknown_start",
      newerVersion: oldestVersion,
      olderVersion: null,
      missingVersions: [],
      missingCount: null,
    });
  }

  // Versions skipped between two readable versions.
  const unreadableByVersion = new Set(unreadable.map((entry) => entry.version));

  for (let index = 1; index < versions.length; index += 1) {
    const previous = versions[index - 1];
    const current = versions[index];
    const unreadableInside = [...unreadableByVersion].filter(
      (version) => version > previous && version < current,
    );

    if (current - previous === 1 && unreadableInside.length === 0) continue;

    const missingVersions = enumerateMissing(previous, current).filter(
      (version) => !unreadableByVersion.has(version),
    );
    const missingCount = current - previous - 1 - unreadableInside.length;

    // Unreadable entries are already reported on their own; only skipped
    // version numbers make a "missing versions" gap.
    if (missingCount <= 0) continue;

    gaps.push({
      reason: "missing_versions",
      newerVersion: current,
      olderVersion: previous,
      missingVersions,
      missingCount,
    });
  }

  gaps.sort((a, b) => a.newerVersion - b.newerVersion);

  const traces = new Map<string, RuleTrace>();
  let previousPlacements = new Map<string, RulePlacement>();
  let previousVersion: number | null = null;

  for (const entry of readable) {
    const currentPlacements = collectRulePlacements(entry.policy);

    if (previousVersion === null) {
      // Start of the readable history: this is the starting observation, not
      // an addition. Additions are only reported between two saved versions.
      for (const [key, placement] of currentPlacements) {
        const { kind, value } = splitKey(key);
        traces.set(key, {
          key,
          kind,
          value,
          firstSeenVersion: entry.version,
          lastSeenVersion: entry.version,
          initialVersion: entry.version,
          initialPlacement: placement,
          currentPlacement: placement,
          events: [],
          hasGap: leadingGap,
        });
      }
    } else {
      const gapBetween =
        entry.version - previousVersion > 1 ||
        [...unreadableByVersion].some(
          (version) => version > previousVersion! && version < entry.version,
        );

      const keys = new Set([...previousPlacements.keys(), ...currentPlacements.keys()]);

      for (const key of keys) {
        const before = previousPlacements.get(key) ?? null;
        const after = currentPlacements.get(key) ?? null;
        if (before === after) continue;

        let trace = traces.get(key);

        if (!trace) {
          const { kind, value } = splitKey(key);
          trace = {
            key,
            kind,
            value,
            firstSeenVersion: null,
            lastSeenVersion: null,
            initialVersion: null,
            initialPlacement: null,
            currentPlacement: null,
            events: [],
            hasGap: leadingGap,
          };
          traces.set(key, trace);
        }

        const change = before === null ? "added" : after === null ? "removed" : "moved";

        trace.events.push({
          version: entry.version,
          change,
          from: before,
          to: after,
          exact: !gapBetween,
        });

        if (after !== null) {
          trace.firstSeenVersion = trace.firstSeenVersion ?? entry.version;
          trace.lastSeenVersion = entry.version;
        }

        if (gapBetween) {
          trace.hasGap = true;
        }
      }

      // A gap also makes the state of already-known rules unverifiable for the
      // versions inside the gap, even when their placement did not change.
      if (gapBetween) {
        for (const trace of traces.values()) {
          if (trace.initialVersion !== null && trace.initialVersion <= previousVersion) {
            trace.hasGap = true;
          }
        }
      }
    }

    previousPlacements = currentPlacements;
    previousVersion = entry.version;
  }

  for (const trace of traces.values()) {
    trace.currentPlacement = previousPlacements.get(trace.key) ?? null;
  }

  const sortedTraces = [...traces.values()].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "domain" ? -1 : 1;
    return a.value.localeCompare(b.value);
  });

  return {
    versions,
    newestVersion,
    oldestVersion,
    gaps,
    hasGaps: gaps.length > 0,
    traces: sortedTraces,
  };
}

/**
 * Search rule traces by normalized value (case-insensitive substring match).
 *
 * A `domain:` or `tool:` prefix filters by kind, which separates two different
 * rule types that share a name.
 */
export function searchRuleTraces(
  projection: PolicyHistoryProjection,
  query: string,
): RuleTrace[] {
  const raw = (query ?? "").trim();

  if (!raw) {
    return projection.traces;
  }

  let kindFilter: RuleKind | null = null;
  let needle = raw.toLowerCase();

  const prefix = /^(domain|tool):/i.exec(raw);
  if (prefix) {
    kindFilter = prefix[1].toLowerCase() === "domain" ? "domain" : "tool";
    needle = raw.slice(prefix[0].length).trim().toLowerCase();
  }

  return projection.traces.filter((trace) => {
    if (kindFilter && trace.kind !== kindFilter) return false;
    if (!needle) return true;
    return trace.value.toLowerCase().includes(needle);
  });
}

/** Placement of one rule value at one saved version, replayed from the trace. */
export function rulePlacementAtVersion(
  trace: RuleTrace,
  version: number,
): RulePlacement | null {
  let placement: RulePlacement | null = null;

  if (trace.initialVersion !== null && version >= trace.initialVersion) {
    placement = trace.initialPlacement;
  }

  for (const event of trace.events) {
    if (event.version > version) break;
    placement = event.to;
  }

  return placement;
}

/** Human-readable label for a placement, shared by the editor panel. */
export function describeRulePlacement(placement: RulePlacement | null): string {
  if (placement === "allowed") return "allowed list";
  if (placement === "blocked") return "blocked list";
  if (placement === "both") return "allowed and blocked lists";
  return "not in policy";
}
