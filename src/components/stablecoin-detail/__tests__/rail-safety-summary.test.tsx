// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { RailSafetySummary } from "../rail-safety-summary";
import { TokenizedFundPanel } from "../tokenized-fund-panel";
import type { HeroSignalRailItem } from "../hero-card-metrics";
import { makeV9Card } from "@/test/fixtures/safety-score-v9";
import { buildStablecoinDetailClientCoin } from "@/lib/stablecoin-detail-client-coin";
import { REDEMPTION_ACCESS_LABELS, REDEMPTION_HOLDER_ELIGIBILITY_LABELS, REDEMPTION_SETTLEMENT_LABELS } from "@shared/lib/classification";
import { getPricingSourceLabel } from "@shared/lib/pricing-sources";
import type { RedemptionBackstopEntry } from "@shared/types/redemption";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import type { StablecoinClientMeta } from "@shared/lib/stablecoins/client-registry";
import type { V9ConsumerCard } from "@/lib/safety-score-v9-consumers";
import { HeroVariantChip, SafetyGradeHero } from "../hero-card-identity";
import type { StablecoinObituary } from "@shared/types/stablecoin-meta-schemas";
import { FrozenDataNote } from "../frozen-data-note";

// Vitest hoists the factory above static imports, so the helper loads dynamically.
vi.mock("next/link", async () => {
  const { createNextLinkMock } = await import("@/test-utils/frontend");
  return createNextLinkMock();
});

function item(key: string, label: string, primary: string, secondary: string | null = null): HeroSignalRailItem {
  return { key, label, primary, secondary, href: "#report-card", colorClass: "text-foreground" };
}

function signals({ grade, dews }: { grade: string; dews: string }): HeroSignalRailItem[] {
  return [
    item("safety", "Safety", grade, grade === "—" ? null : "79/100"),
    item("peg", "Peg", "NAV"),
    item("liquidity", "Liquidity", "62", "12 pools"),
    item("dews", "DEWS", dews),
  ];
}

function dewsRow(): HTMLElement {
  const label = screen.getByText("DEWS");
  return label.closest("a")!;
}

describe("RailSafetySummary", () => {
  it("dates a saved release grade and holds pending rows with a placeholder, not a dash", () => {
    const items = signals({ grade: "A-", dews: "" });
    items[0] = { ...items[0]!, note: "as of 2026-10-22" };
    items[3] = { ...items[3]!, pending: true };
    const { container } = render(<RailSafetySummary items={items} gradeRead="pending" liveAsOf="as of 2026-11-14 22:03 UTC" />);

    expect(screen.getByText("A-")).toBeTruthy();
    expect(container.querySelector('[data-safety-state="saved"]')?.textContent).toBe("Grade as of 2026-10-22");
    expect(dewsRow().textContent).not.toContain("—");
    expect(dewsRow().querySelector(".animate-pulse")).not.toBeNull();
  });

  it("leaves out a NAV token's peg and DEWS rows, which carry no reading", () => {
    const { container } = render(<RailSafetySummary items={signals({ grade: "B+", dews: "—" })} navToken />);

    expect(screen.queryByText("DEWS")).toBeNull();
    expect(screen.queryByText("Peg")).toBeNull();
    expect(screen.getByText("Liquidity")).toBeTruthy();
    expect(container.textContent).not.toMatch(/N\/A|—/);
  });

  it("dates a live grade and keeps a real DEWS reading for a NAV token untouched", () => {
    render(<RailSafetySummary items={signals({ grade: "B+", dews: "12" })} navToken liveAsOf="as of 2026-11-14 22:03 UTC" />);

    expect(dewsRow().textContent).toContain("12");
    expect(dewsRow().textContent).not.toContain("N/A");
    expect(screen.getByText("Grade as of 2026-11-14 22:03 UTC")).toBeTruthy();
  });

  it("leaves out an unavailable DEWS reading for an ordinary coin instead of a dash row", () => {
    const { container } = render(<RailSafetySummary items={signals({ grade: "B+", dews: "—" })} />);

    expect(screen.queryByText("DEWS")).toBeNull();
    expect(container.textContent).not.toContain("—");
  });

  it("draws no empty signal block when no row carries a reading", () => {
    const items = signals({ grade: "B+", dews: "—" }).map((row) => (row.key === "safety" ? row : { ...row, primary: "—" }));
    const { container } = render(<RailSafetySummary items={items} />);

    expect(container.querySelector(".divide-y")).toBeNull();
  });

  it("reads a frozen archive as not scored rather than a display-size dash", () => {
    const { container } = render(<RailSafetySummary items={signals({ grade: "—", dews: "—" })} frozen />);

    const headline = container.querySelector("[data-safety-state]");
    expect(headline?.textContent).toContain("Frozen");
    expect(headline?.textContent).toContain("not scored");
    expect(headline?.textContent).not.toContain("—");
    expect(screen.queryByText("DEWS")).toBeNull();
  });

  it("shows a loading placeholder, not 'Not scored', while the report-card read is in flight", () => {
    const { container } = render(<RailSafetySummary items={signals({ grade: "—", dews: "—" })} gradeRead="pending" />);

    expect(container.querySelector('[data-safety-state="loading"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Not scored");
  });

  it("says the grade is unavailable after a failed read, never 'Not scored'", () => {
    const { container } = render(<RailSafetySummary items={signals({ grade: "—", dews: "—" })} gradeRead="failed" />);

    expect(container.querySelector('[data-safety-state="unavailable"]')?.textContent).toBe("Grade unavailable");
    expect(container.textContent).not.toContain("Not scored");
  });

  it("keeps a frozen archive's not-scored finding even when the read failed", () => {
    const { container } = render(
      <RailSafetySummary items={signals({ grade: "—", dews: "—" })} frozen gradeRead="failed" />,
    );

    expect(container.querySelector('[data-safety-state="frozen"]')).not.toBeNull();
  });

  it("says a live coin without a published grade is not scored", () => {
    const { container } = render(<RailSafetySummary items={signals({ grade: "—", dews: "40" })} />);

    const headline = container.querySelector("[data-safety-state]");
    expect(headline?.textContent).toContain("Not scored");
    expect(headline?.textContent).not.toContain("Frozen");
  });

  it("explains the grade in words and decomposes it into its three pillars", () => {
    const cap = { kind: "track-record:<24m", limit: 84, reason: "Less than two years of known implementation history.", source: "track-record" as const, binding: true };
    const card = makeV9Card({ score: 84, grade: "A", caps: [cap], bindingCap: cap });
    const { container } = render(<RailSafetySummary items={signals({ grade: "A", dews: "Watch" })} card={card} />);

    expect(container.querySelector("[data-safety-verdict-line]")?.textContent).toContain("Capped at 84");
    const pillars = screen.getByRole("list", { name: "Safety Score pillars" });
    expect(pillars.querySelectorAll("li")).toHaveLength(3);
    expect(pillars.textContent).toContain("Economic Control");
  });

  it("seeds three pillar-bar placeholders while the live card settles over a saved snapshot grade", () => {
    const { container } = render(
      <RailSafetySummary
        items={signals({ grade: "B+", dews: "Calm" })}
        gradeRead="pending"
        card={null}
      />,
    );

    const pendingBars = container.querySelector("[data-pillar-bars-pending]");
    expect(pendingBars).not.toBeNull();
    expect(pendingBars?.querySelectorAll("li")).toHaveLength(3);
  });

  it("renders tokenized-fund status in the rail and structured values with valid <dl> nesting in TokenizedFundPanel", () => {
    const rail = render(<RailSafetySummary items={signals({ grade: "NR", dews: "—" })} tokenizedFund />);
    expect(rail.container.querySelector('[data-safety-state="tokenized-fund"]')?.textContent).toContain("Not graded");
    expect(rail.container.textContent).toContain("Tokenized fund");
    rail.unmount();

    const buidl = buildStablecoinDetailClientCoin(TRACKED_META_BY_ID.get("buidl-blackrock")!);
    const redemptionBackstop = {
      stablecoinId: buidl.id,
      accessModel: "issuer-api",
      settlementModel: "same-day",
      holderEligibility: "whitelisted-primary",
      routeStatus: "open",
      feeBps: 0,
    } as RedemptionBackstopEntry;

    const livePanel = render(
      <TokenizedFundPanel
        coin={buidl}
        coinData={{ price: 1, priceSource: "protocol-redeem", priceObservedAtMode: "upstream" }}
        pegRef={1}
        reserves={{
          reserves: [{ name: "U.S. Treasury Bills", pct: 95, risk: "very-low" }, { name: "Cash & repo", pct: 5, risk: "very-low" }],
          estimated: false,
          mode: "live",
        }}
        redemptionBackstop={redemptionBackstop}
        hasReservesSection
        hasRedemptionSection
      />,
    );
    expect(livePanel.container.querySelector("[data-tokenized-fund-panel]")).not.toBeNull();
    const liveText = livePanel.container.textContent ?? "";
    expect(liveText).toContain("95% U.S. Treasury Bills · 5.0% Cash & repo");
    expect(liveText).toContain("Live reserve feed");
    expect(liveText).toContain(`$1.0000 via ${getPricingSourceLabel("protocol-redeem")}`);
    expect(liveText).not.toContain("Par-targeted fund share");
    expect(liveText).toContain(
      `${REDEMPTION_ACCESS_LABELS["issuer-api"]} · ${REDEMPTION_SETTLEMENT_LABELS["same-day"]} · 0% redemption fee`,
    );
    expect(liveText).toContain(REDEMPTION_HOLDER_ELIGIBILITY_LABELS["whitelisted-primary"]);
    // Valid HTML5 <dl>: every <dt> and <dd> is a direct child of <dl> or a direct <div> child of <dl>.
    const dl = livePanel.container.querySelector("dl")!;
    for (const termOrDesc of Array.from(dl.querySelectorAll("dt, dd"))) {
      expect(termOrDesc.parentElement === dl || termOrDesc.parentElement?.parentElement === dl).toBe(true);
    }
    livePanel.unmount();

    const fallbackPanel = render(
      <TokenizedFundPanel
        coin={buidl}
        coinData={{ price: 1, priceSource: "coingecko", priceObservedAtMode: "upstream" }}
        pegRef={1}
        reserves={{
          reserves: [{ name: "Treasury basket", pct: 100, risk: "very-low" }],
          estimated: false,
          mode: "curated-fallback",
        }}
        redemptionBackstop={null}
      />,
    );
    expect(fallbackPanel.container.textContent).toContain("Reviewed composition fallback");
    expect(fallbackPanel.container.textContent).not.toContain("Live reserve feed");
    fallbackPanel.unmount();

    const ustb = buildStablecoinDetailClientCoin(TRACKED_META_BY_ID.get("ustb-superstate")!);
    const estimatedPanel = render(
      <TokenizedFundPanel
        coin={ustb}
        coinData={{ price: 10.52, priceSource: "chainlink-nav", priceObservedAtMode: "upstream" }}
        pegRef={1}
        reserves={{
          reserves: [{ name: "Estimated T-Bills", pct: 100, risk: "very-low" }],
          estimated: true,
          mode: "template-fallback",
        }}
        redemptionBackstop={null}
      />,
    );
    expect(estimatedPanel.container.textContent).toContain("Estimated from category template");
    expect(estimatedPanel.container.textContent).toContain(`$10.5200 via ${getPricingSourceLabel("chainlink-nav")}`);
    expect(estimatedPanel.container.textContent).toContain("NAV-accreting price");
  });
});

describe("SafetyGradeHero read states", () => {
  it("shows a neutral placeholder, not a dash, while the first report-card read is in flight", () => {
    const { container } = render(<SafetyGradeHero reportCard={null} read="pending" mobile />);

    expect(container.querySelector('[role="status"]')?.getAttribute("aria-label")).toBe("Loading Safety Score");
    expect(container.textContent).not.toContain("—");
  });

  it("says the grade is unavailable after a failed read, never the unscored dash", () => {
    const { container } = render(<SafetyGradeHero reportCard={null} read="failed" mobile />);

    expect(container.textContent).toBe("Grade unavailable");
    expect(container.querySelector('[data-safety-state="unavailable"]')).not.toBeNull();
  });

  it("keeps the unscored dash once the read has settled without a card", () => {
    const { container } = render(<SafetyGradeHero reportCard={null} mobile />);

    expect(container.textContent).toBe("—");
    expect(container.querySelector('[role="status"]')).toBeNull();
  });
  it("uses the identical grade track for pending, saved, failed, unscored, scored and pipeline-gap states", () => {
    const { container, rerender } = render(<SafetyGradeHero reportCard={null} read="pending" mobile />);
    const track = container.querySelector("[data-safety-grade-track]")!;
    const trackClass = track.className;
    rerender(<SafetyGradeHero reportCard={null} read="pending" mobile savedGrade={{
      grade: "B+", score: 80, dewsScore: null, dewsBand: null, liquidityScore: null, asOfMs: Date.UTC(2026, 9, 24),
    }} />);
    expect(track.textContent).toContain("Grade as of 2026-10-24");
    expect(track.className).toBe(trackClass);
    for (const read of ["failed", "settled"] as const) {
      rerender(<SafetyGradeHero reportCard={null} read={read} mobile />);
      expect(container.querySelector("[data-safety-grade-track]")).toBe(track);
      expect(track.className).toBe(trackClass);
    }
    for (const grade of ["B+", null] as const) {
      const card = { grade, score: grade ? 100 : null } as V9ConsumerCard;
      rerender(<SafetyGradeHero reportCard={card} mobile />);
      expect(container.querySelector("[data-safety-grade-track]")).toBe(track);
      expect(track.className).toBe(trackClass);
      expect(track.textContent).toContain(grade ?? "Pipeline gap");
    }
  });
});

describe("SafetyGradeHero score", () => {
  it("carries the published grade, qualifiers and clock together in the rail and phone headline", () => {
    const liveAsOf = "as of 2026-11-14 22:03 UTC";
    const view = (card: V9ConsumerCard) => <>
      <RailSafetySummary items={[item("safety", "Safety", card.grade ?? "—", card.score == null ? null : `${card.score}/100`)]} card={card} liveAsOf={liveAsOf} />
      <SafetyGradeHero reportCard={card} mobile liveAsOf={liveAsOf} />
    </>;
    const { container, rerender } = render(view(makeV9Card({ id: "qcad-stablecorp", grade: "C-", score: 53, provisional: true, unknownPricedWeightShare: 0.75 })));
    expect(screen.getAllByRole("button", { name: "Explain Safety Score C- · 53/100" })[0]?.textContent).toBe("C-· 53/100");
    expect(screen.getByRole("link", { name: "C-· 53/100" })).toBeTruthy();
    for (const label of ["Provisional", "75% unknown weight", `Grade ${liveAsOf}`]) expect(screen.getAllByText(label)).toHaveLength(2);
    rerender(view(makeV9Card({ score: 62, grade: "B", gradeHold: { rawGrade: "C+", heldFromGenerationId: "previous" } })));
    expect(screen.getAllByText("Grade held")).toHaveLength(2);
    expect(screen.getAllByText("Raw band C+")).toHaveLength(2);
    expect(container.textContent).not.toContain("Provisional");
    for (const ratingStatus of ["not-rated", "pipeline-gap"] as const) {
      rerender(view(makeV9Card({ ratingStatus, score: null })));
      expect(container.textContent).not.toMatch(/Grade as of|Provisional|Grade held/);
      expect(container.textContent).toContain(ratingStatus === "not-rated" ? "Not rated" : "Pipeline gap");
    }
  });
});

describe("HeroVariantChip", () => {
  it("names the wrapped parent and lets the chip wrap instead of clipping it", () => {
    const parent = { id: "usds-sky", name: "Sky Dollar", symbol: "USDS" } as StablecoinClientMeta;
    const { container } = render(
      <HeroVariantChip
        variantParent={parent}
        variantChipClass="border-frost-blue/30 bg-frost-blue/10 text-brand-accent-text"
        mobile
      />,
    );
    const link = container.querySelector("a")!;
    expect(link.getAttribute("href")).toBe("/stablecoin/usds-sky/");
    expect(link.getAttribute("aria-label")).toBe("Wraps Sky Dollar (USDS), variant of Sky Dollar");
    expect(link.textContent).toContain("Wraps Sky Dollar (USDS)");
    expect(link.className).toContain("min-w-0");
    expect(link.querySelector("span.min-w-0")?.textContent).toBe("Wraps Sky Dollar (USDS)");
  });
});

const { FrozenStateBanner } = await import("../frozen-state-banner");

const obituary: StablecoinObituary = {
  causeOfDeath: "abandoned",
  deathDate: "2026-04",
  epitaph: "Sunset by issuer.",
  obituary: "Resolv USR was wound down in April 2026 following protocol-level losses.",
  peakMcap: 99_000_000,
  sourceUrl: "https://example.com/resolv-shutdown",
  sourceLabel: "Resolv announcement",
};

describe("FrozenStateBanner", () => {
  it("renders the epitaph, cause, and both destinations from one obituary", () => {
    render(<FrozenStateBanner symbol="USR" frozenAt="2026-04-27" obituary={obituary} />);

    expect(screen.getByRole("heading", { name: /Sunset by issuer\./ })).toBeTruthy();
    expect(screen.getByText(/Abandoned/i)).toBeTruthy();
    expect(screen.getByRole("link", { name: /cemetery/i }).getAttribute("href")).toBe("/cemetery/");
    expect(screen.getByRole("link", { name: /Resolv announcement/i }).getAttribute("href")).toBe(obituary.sourceUrl);
  });

  it("uses non-inverted expand/collapse labels for the obituary toggle", () => {
    render(<FrozenStateBanner symbol="USR" frozenAt="2026-04-27" obituary={obituary} />);

    const hideButton = screen.getByRole("button", { name: "Hide full obituary" });
    expect(hideButton.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(obituary.obituary)).toBeTruthy();

    fireEvent.click(hideButton);
    const readButton = screen.getByRole("button", { name: "Read full obituary" });
    expect(readButton.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(obituary.obituary)).toBeNull();

    fireEvent.click(readButton);
    expect(screen.getByRole("button", { name: "Hide full obituary" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(obituary.obituary)).toBeTruthy();
  });
});

describe("FrozenDataNote", () => {
  it("states the freeze date and that collection has stopped", () => {
    render(<FrozenDataNote frozenAt="2026-04-27" />);

    expect(screen.getByText(/2026-04-27/)).toBeTruthy();
    expect(screen.getByText(/no longer collects new metrics/i)).toBeTruthy();
  });
});
