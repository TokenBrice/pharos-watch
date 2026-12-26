import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DEPEG_PENDING_MIN_AGE_SEC } from "@shared/lib/depeg-config";
import { SiteSessionRequiredError } from "@/lib/api";
import { METHODOLOGY_CONTEXT } from "@/lib/methodology-context";
import { DepegClient } from "./client";
import { makeCoin, makePegSummaryResult } from "./client.test-support";
import DepegPage, { metadata } from "./page";

const { peg, failed, EVENTS } = vi.hoisted(() => ({
  peg: vi.fn((): object => ({})),
  failed: () => ({ error: new SiteSessionRequiredError("/api/peg-summary", 401, null) }),
  EVENTS: [
    { slug: "disputed", provenance: { auditVerdict: "disputed" } },
    { slug: "false-positive", provenance: { auditVerdict: "false_positive" } },
    { slug: "confirmed", symbol: "AAA", direction: "below", peakBasis: "peer-relative",
      startedAt: 1794699110, peakDeviationBps: -650, provenance: { auditVerdict: "confirmed" } },
    { slug: "legacy", provenance: null },
  ],
}));

vi.mock("@/lib/depeg-event-page-data", () => ({ DEPEG_EVENT_ENTRIES: EVENTS }));
vi.mock("next/dynamic", () => ({ default: () => ({ preview }: { preview?: React.ReactNode }) =>
  preview && <DepegClient preview={preview} /> }));
vi.mock("@/hooks/use-prefetch-stablecoin", () => ({ usePrefetchStablecoin: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: vi.fn() }));
vi.mock("@/hooks/use-stablecoins", () => ({ useStablecoins: failed }));
vi.mock("@/hooks/api-hooks", () => ({
  usePegSummary: peg, useStressSignals: failed, useDepegResolver: failed, useDepegResolverReview: failed,
}));
vi.mock("@/hooks/use-depeg-events", () => ({ useInfiniteDepegEvents: failed, useActiveDepegEvents: failed }));
vi.mock("./depeg-event-archive", () => ({ DepegEventArchivePreview: () => null }));

const QUESTION = "What counts as a depeg event on Pharos?";
const ANSWER = "A depeg event is triggered when a stablecoin's price deviates from its peg by more than 1% (100 bps) for USD-pegged coins, or 1.5% (150 bps) for non-USD pegs. Every new event is pending at first: the deviation must hold for at least 15 minutes and be backed by a trusted or multi-source primary price, or by same-direction secondary evidence, before it is confirmed. Opposite-direction evidence never counts as confirmation and can reject a pending event. Open incidents older than 30 days stay in the full active count but are split out as long-running unless two trusted primary or native observations at least 15 minutes apart confirm a fresh re-escalation, which promotes them back into Recent for 7 days.";

function renderFaq(question: string): { html: string; answer: string | undefined } {
  const html = renderToStaticMarkup(<DepegPage />);
  const jsonLd = [...html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)]
    .map((match) => JSON.parse(match[1]!.replace(/\\u003c/g, "<")))
    .flatMap((value) => (Array.isArray(value) ? value : [value]))
    .find((value) => value["@type"] === "FAQPage");
  const entry = jsonLd?.mainEntity.find((item: { name: string }) => item.name === question);
  return { html, answer: entry?.acceptedAnswer.text };
}

it("keeps the preview on 401 until the peg summary arrives", () => {
  const coins = [makeCoin("a", "A", { activeDepeg: true })];
  peg.mockReturnValueOnce(failed()).mockReturnValueOnce(makePegSummaryResult({ coins }));
  expect(renderToStaticMarkup(<DepegPage />)).toContain("peg-preview");
  expect(renderToStaticMarkup(<DepegPage />)).not.toContain("peg-preview");
});

describe("depeg FAQ pending confirmation", () => {
  it("states universal pending confirmation identically in visible copy and FAQPage JSON-LD", () => {
    expect(DEPEG_PENDING_MIN_AGE_SEC / 60).toBe(15);
    const { html, answer } = renderFaq(QUESTION);
    expect(html).toMatch(/href="\/depeg\/confirmed\/?"/);
    expect(html).not.toContain("/depeg/disputed");
    expect(html).toContain("below the peer median (lower confidence)");
    expect(answer).toBe(ANSWER);
    expect(html).toContain(ANSWER.replace(/'/g, "&#x27;"));
    expect(html).not.toMatch(/opens events immediately|rejects the pending incident instead/);
  });

  it("states the PegScore tracking gate without a retired early-score label", () => {
    const { answer } = renderFaq("How is the peg score calculated?");
    expect(answer).toContain("fewer than 7 days of tracking history");
    expect(answer).not.toContain("historyCoverage");
    expect(answer).not.toMatch(/Early score/i);
  });

  it("describes only non-disputed recorded events in the route metadata", () => {
    expect(metadata.description).toContain("2 recorded depeg events");
  });

  it("keeps the contextual help line consistent with the FAQ minimum", () => {
    expect(METHODOLOGY_CONTEXT.activeDepegs.detail)
      .toBe("Every new depeg must hold for at least 15 minutes and pass source-trust checks before it counts as live. Open incidents older than 30 days are separated as long-running unless two trusted primary or native observations at least 15 minutes apart confirm a fresh re-escalation, which promotes them back into Recent for 7 days.");
  });
});
