import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ActivityTimeline } from "@/components/activity-timeline";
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
  decision: "APPROVE",
  explanation: "Within the daily cap.",
  triggeredPolicies: [],
  riskFindings: [],
};

describe("ActivityTimeline", () => {
  it("renders the empty state", () => {
    const html = renderToStaticMarkup(createElement(ActivityTimeline, { entries: [] }));
    expect(html).toContain("No audit entries yet");
  });

  it("renders a populated timeline entry with explicit UTC and semantic time element", () => {
    const html = renderToStaticMarkup(createElement(ActivityTimeline, { entries: [entry] }));
    expect(html).toContain("Research payout");
    expect(html).toContain("Within the daily cap.");
    expect(html).toContain("audit-1");
    expect(html).toContain("APPROVE");
    expect(html).toContain("12 XLM");

    // Explicit UTC displayed
    expect(html).toContain("2026-01-15 12:30:00 UTC");
    expect(html).toContain("12:30:00 UTC");

    // Semantic <time> element with ISO datetime attribute
    expect(html).toContain('<time dateTime="2026-01-15T12:30:00.000Z">2026-01-15 12:30:00 UTC</time>');
    expect(html).toContain('<time dateTime="2026-01-15T12:30:00.000Z">12:30:00 UTC</time>');
  });

  it("renders a clear fallback for invalid timestamps", () => {
    const invalidEntry: AuditEntry = {
      ...entry,
      id: "audit-invalid",
      timestamp: "not-a-valid-date",
    };
    const html = renderToStaticMarkup(createElement(ActivityTimeline, { entries: [invalidEntry] }));
    expect(html).toContain("Invalid timestamp");
    expect(html).toContain("<time>Invalid timestamp</time>");
    expect(html).not.toContain("NaN");
  });

  it("renders a clear fallback for empty timestamp", () => {
    const emptyEntry: AuditEntry = {
      ...entry,
      id: "audit-empty",
      timestamp: "",
    };
    const html = renderToStaticMarkup(createElement(ActivityTimeline, { entries: [emptyEntry] }));
    expect(html).toContain("Invalid timestamp");
    expect(html).toContain("<time>Invalid timestamp</time>");
  });

  it("offers a Testnet status check only for entries with a transaction reference", () => {
    const withTransaction: AuditEntry = {
      ...entry,
      id: "audit-with-tx",
      stellarTxHash: "c".repeat(64),
    };

    const withHash = renderToStaticMarkup(createElement(ActivityTimeline, { entries: [withTransaction] }));
    expect(withHash).toContain("Check Testnet status");
    expect(withHash).toContain('data-reconciliation-entry="audit-with-tx"');
    expect(withHash).toContain('data-reconciliation-state="idle"');

    const withoutHash = renderToStaticMarkup(createElement(ActivityTimeline, { entries: [entry] }));
    expect(withoutHash).not.toContain("Check Testnet status");
    expect(withoutHash).not.toContain("data-reconciliation-entry");
  });

  it("exposes a deep-link control for every decision in the full timeline", () => {
    const html = renderToStaticMarkup(createElement(ActivityTimeline, { entries: [entry] }));

    expect(html).toContain('data-testid="audit-entry-select-audit-1"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain("View decision");
  });

  it("keeps the compact timeline free of deep-link controls", () => {
    const html = renderToStaticMarkup(
      createElement(ActivityTimeline, { entries: [entry], compact: true })
    );

    expect(html).toContain("Research payout");
    expect(html).not.toContain("audit-entry-select");
    expect(html).not.toContain("View decision");
  });

  it("does not render a selection panel before the client reads the URL", () => {
    const html = renderToStaticMarkup(createElement(ActivityTimeline, { entries: [entry] }));

    expect(html).not.toContain("Loading decision");
    expect(html).not.toContain("This decision is no longer available.");
  });
});
