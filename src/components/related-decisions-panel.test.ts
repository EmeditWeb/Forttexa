import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ActivityTimeline } from "@/components/activity-timeline";
import { RelatedDecisionsPanel } from "@/components/related-decisions-panel";
import type { AuditEntry } from "@/lib/types/domain";

const entry: AuditEntry = {
  id: "audit-1",
  timestamp: "2026-01-15T12:30:00.000Z",
  action: {
    id: "action-1",
    name: "Research payout",
    kind: "api_payment",
    target: "api.example.com",
    domain: "api.example.com",
    amountXLM: 12,
  },
  decision: "BLOCK",
  explanation: "Daily cap exceeded.",
  triggeredPolicies: ["DAILY_CAP_EXCEEDED", "LIMIT"],
  riskFindings: [],
};

describe("related decisions UI", () => {
  it("renders a trigger button per policy trigger on the timeline", () => {
    const html = renderToStaticMarkup(
      createElement(ActivityTimeline, { entries: [entry] }),
    );
    expect(html).toContain('aria-label="View related decisions for DAILY_CAP_EXCEEDED"');
    expect(html).toContain('aria-label="View related decisions for LIMIT"');
  });

  it("renders loading, empty and populated panel states with a close control", () => {
    const loading = renderToStaticMarkup(
      createElement(RelatedDecisionsPanel, {
        state: { status: "loading", trigger: "LIMIT" },
        onClose: () => undefined,
      }),
    );
    expect(loading).toContain("Loading related decisions");
    expect(loading).toContain('aria-label="Close related decisions"');

    const empty = renderToStaticMarkup(
      createElement(RelatedDecisionsPanel, {
        state: { status: "loaded", trigger: "LIMIT", entries: [] },
        onClose: () => undefined,
      }),
    );
    expect(empty).toContain("No other decisions were affected by this trigger.");

    const populated = renderToStaticMarkup(
      createElement(RelatedDecisionsPanel, {
        state: { status: "loaded", trigger: "LIMIT", entries: [entry] },
        onClose: () => undefined,
      }),
    );
    expect(populated).toContain("Research payout");
    expect(populated).toContain("Daily cap exceeded.");
    expect(populated).toContain('role="dialog"');
  });
});
