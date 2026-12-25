import type {
  AnalyzerComponentStatus,
  AuditEntry,
  DecisionType,
} from "@/lib/types/domain";

/** Availability class used by the activity comparison view. */
export type AnalyzerAvailabilityClass = "healthy" | "degraded" | "unknown";

const DEGRADED_COMPONENT_STATUSES: ReadonlySet<AnalyzerComponentStatus> = new Set([
  "timeout",
  "error",
  "degraded",
]);

/**
 * Classifies the analyzer metadata stored with a decision.
 * Legacy records without metadata are always "unknown", never "healthy".
 */
export function classifyAnalyzerAvailability(
  status?: AuditEntry["analyzerStatus"],
): AnalyzerAvailabilityClass {
  if (!status || typeof status.isDegraded !== "boolean") {
    return "unknown";
  }

  if (
    status.isDegraded ||
    (status.blocklistStatus !== undefined &&
      DEGRADED_COMPONENT_STATUSES.has(status.blocklistStatus))
  ) {
    return "degraded";
  }

  return "healthy";
}

/**
 * Typed, privacy-safe projection of an audit decision.
 *
 * Only the fields needed to compare outcomes, triggers, analyzer availability
 * and reason codes are copied. Payment payloads (paymentQuote, destination,
 * memo, receipt hash, transaction hashes) and free-form metadata are never
 * included, so comparing entries from two accounts cannot leak payment data.
 */
export interface AuditDecisionProjection {
  available: boolean;
  id: string;
  timestamp: string | null;
  action: {
    id: string;
    name: string;
    kind: AgentActionProjectionKind;
    domain: string;
    amountXLM: number;
    tool: string | null;
  } | null;
  decision: DecisionType | null;
  explanation: string | null;
  triggeredPolicies: string[];
  riskFindings: string[];
  reasonCode: string | null;
  analyzer: {
    availability: AnalyzerAvailabilityClass;
    isDegraded: boolean;
    blocklistStatus: AnalyzerComponentStatus | null;
    degradationReasons: string[];
  };
}

type AgentActionProjectionKind = AuditEntry["action"]["kind"];

export function projectAuditEntryForComparison(
  entry: AuditEntry | null | undefined,
  requestedId?: string,
): AuditDecisionProjection {
  if (!entry) {
    return {
      available: false,
      id: requestedId ?? "",
      timestamp: null,
      action: null,
      decision: null,
      explanation: null,
      triggeredPolicies: [],
      riskFindings: [],
      reasonCode: null,
      analyzer: {
        availability: "unknown",
        isDegraded: false,
        blocklistStatus: null,
        degradationReasons: [],
      },
    };
  }

  return {
    available: true,
    id: entry.id,
    timestamp: entry.timestamp ?? null,
    action: entry.action
      ? {
          id: entry.action.id,
          name: entry.action.name,
          kind: entry.action.kind,
          domain: entry.action.domain,
          amountXLM: entry.action.amountXLM,
          tool: entry.action.tool ?? null,
        }
      : null,
    decision: entry.decision ?? null,
    explanation: entry.explanation ?? null,
    triggeredPolicies: [...(entry.triggeredPolicies ?? [])],
    riskFindings: [...(entry.riskFindings ?? [])],
    reasonCode: entry.reasonCode ?? null,
    analyzer: {
      availability: classifyAnalyzerAvailability(entry.analyzerStatus),
      isDegraded: entry.analyzerStatus?.isDegraded === true,
      blocklistStatus: entry.analyzerStatus?.blocklistStatus ?? null,
      degradationReasons: [...(entry.analyzerStatus?.degradationReasons ?? [])],
    },
  };
}

export interface AuditDecisionComparison {
  first: AuditDecisionProjection;
  second: AuditDecisionProjection;
  /** True when both entries exist and both record the same outcome. */
  sameOutcome: boolean;
  sameDecision: boolean;
  triggers: {
    common: string[];
    firstOnly: string[];
    secondOnly: string[];
    /** True when both lists contain the same trigger codes, regardless of order. */
    sameSet: boolean;
    /** True when both lists contain the same trigger codes in the same order. */
    sameOrder: boolean;
    /** True when the same set of codes appears in a different order. */
    reordered: boolean;
  };
  analyzer: {
    first: AnalyzerAvailabilityClass;
    second: AnalyzerAvailabilityClass;
    sameAvailability: boolean;
  };
  reasonCodes: {
    first: string | null;
    second: string | null;
    sameReasonCode: boolean;
  };
}

function uniqueInOrder(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return result;
}

/** Compares two already-projected decisions side by side. */
export function compareAuditDecisionProjections(
  first: AuditDecisionProjection,
  second: AuditDecisionProjection,
): AuditDecisionComparison {
  const firstTriggers = uniqueInOrder(first.triggeredPolicies);
  const secondTriggers = uniqueInOrder(second.triggeredPolicies);
  const firstTriggerSet = new Set(firstTriggers);
  const secondTriggerSet = new Set(secondTriggers);

  const common = firstTriggers.filter((code) => secondTriggerSet.has(code));
  const firstOnly = firstTriggers.filter((code) => !secondTriggerSet.has(code));
  const secondOnly = secondTriggers.filter((code) => !firstTriggerSet.has(code));

  const sameSet = firstOnly.length === 0 && secondOnly.length === 0;
  const sameOrder =
    firstTriggers.length === secondTriggers.length &&
    firstTriggers.every((code, index) => code === secondTriggers[index]);
  const reordered = sameSet && !sameOrder;

  const sameDecision = first.decision === second.decision;

  return {
    first,
    second,
    sameOutcome: first.available && second.available && sameDecision,
    sameDecision,
    triggers: {
      common,
      firstOnly,
      secondOnly,
      sameSet,
      sameOrder,
      reordered,
    },
    analyzer: {
      first: first.analyzer.availability,
      second: second.analyzer.availability,
      sameAvailability:
        first.analyzer.availability === second.analyzer.availability,
    },
    reasonCodes: {
      first: first.reasonCode,
      second: second.reasonCode,
      sameReasonCode: first.reasonCode === second.reasonCode,
    },
  };
}

/** Projects and compares two optional entries. Missing sides never leak data. */
export function compareAuditEntries(params: {
  first: AuditEntry | null | undefined;
  second: AuditEntry | null | undefined;
  firstId?: string;
  secondId?: string;
}): AuditDecisionComparison {
  const first = projectAuditEntryForComparison(params.first, params.firstId);
  const second = projectAuditEntryForComparison(params.second, params.secondId);
  return compareAuditDecisionProjections(first, second);
}
