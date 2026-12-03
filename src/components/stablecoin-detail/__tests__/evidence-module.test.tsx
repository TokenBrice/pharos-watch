// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import type { ReactNode } from "react";
import {
  EvidenceModule,
  EvidenceStateStrip,
  expandEvidenceModuleFor,
} from "../evidence-module";
import { DetailModuleCard, StablecoinDetailIdentityProvider, StablecoinModuleTitle } from "../module-title";
import { EvidenceFooter } from "../evidence-footer";
import { ModuleDisclosure } from "../module-disclosure";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryStateNotice } from "@/components/query-state-notice";
import {
  DETAIL_MODULE_BODY_CLASS, DETAIL_MODULE_HEADER_CLASS,
  DETAIL_MODULE_SHELL_CLASS, DETAIL_MODULE_TITLE_CLASS,
} from "../section-title-class";
import { RAIL_METRIC_MAX_SUB_METRICS, RailMetricCard } from "../rail-card";
import { resolveThresholdGaugeDomain, ShareMeter, ThresholdGauge, thresholdGaugePosition } from "../threshold-gauge";

function setHash(hash: string) {
  act(() => {
    window.location.hash = hash;
    window.dispatchEvent(new Event("hashchange"));
  });
}

function stubDesktopViewport() {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: query === "(min-width: 768px)",
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
}

function renderCustodyTile(props: { collapsibleOnMobile?: boolean } = {}) {
  return render(
    <EvidenceModule id="custody" title="Custody" variant="tile" headerRight={<span>Omnibus</span>} {...props}>
      <p>Custodian breakdown.</p>
      <div id="custody-review-notes">Reviewer notes.</div>
    </EvidenceModule>,
  );
}

describe("EvidenceModule", () => {
  afterEach(() => {
    window.location.hash = "";
    Reflect.deleteProperty(window, "matchMedia");
  });

  it("keeps explicit disclosures and evidence full-width when extracted or wrapped in fragments", () => {
    const disclosure = <ModuleDisclosure label="Providers"><p>Provider evidence.</p></ModuleDisclosure>;
    const evidence = <EvidenceFooter reviewed="2026-11-01">Review basis.</EvidenceFooter>;
    const Disclosures = () => disclosure;
    const Evidence = () => evidence;
    const shell = (folds: ReactNode, footer: ReactNode) => (
      <EvidenceModule id="explicit-slots" title="Custody" variant="module" bodyLayout="split"
        visual={<div>Visual summary.</div>} folds={folds} footer={footer}>
        <p>Current state.</p>
      </EvidenceModule>
    );
    const original = renderToString(shell(disclosure, evidence));
    expect(renderToString(shell(<>{disclosure}</>, <>{evidence}</>))).toBe(original);
    expect(renderToString(shell(<Disclosures />, <Evidence />))).toBe(original);
    const { container } = render(shell(<Disclosures />, <Evidence />));
    const body = container.querySelector("#explicit-slots-body")!;
    expect(body.children[0]?.textContent).toBe("Visual summary.Current state.");
    // Folds and footer share the full-width block pinned to the card's foot.
    const foldRun = body.children[1]!;
    expect(foldRun.className).toContain("mt-auto");
    expect(foldRun.children[0]?.tagName).toBe("DETAILS");
    expect(foldRun.children[0]?.textContent).toContain("Provider evidence.");
    expect(foldRun.lastElementChild?.textContent).toContain("Review basis.");
  });

  it("folds a tile below md as an accordion whose button controls the body", () => {
    renderCustodyTile();

    const toggle = screen.getByRole("button", { name: "Custody" });
    expect(toggle.closest("h3")).not.toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    const body = document.getElementById(toggle.getAttribute("aria-controls") ?? "");
    expect(body?.textContent).toContain("Custodian breakdown.");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("names the coin inside the heading while the phone accordion keeps its own name and target", () => {
    render(
      <StablecoinDetailIdentityProvider symbol="BD" logoSrc={undefined}>
        <EvidenceModule
          id="custody"
          title="Custody"
          variant="tile"
          headerRight={<span>Segregated</span>}
          methodology={<button type="button" aria-label="Custody methodology">?</button>}
        >
          <p>Custodian breakdown.</p>
        </EvidenceModule>
      </StablecoinDetailIdentityProvider>,
    );

    const heading = screen.getByRole("heading", { level: 3, name: "BD Custody" });
    const toggle = within(heading).getByRole("button", { name: "Custody" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBe("custody-body");
    expect(document.getElementById("custody-body")?.textContent).toContain("Custodian breakdown.");

    // The help glyph stays outside both the heading and the accordion button.
    const help = screen.getByRole("button", { name: "Custody methodology" });
    expect(heading.contains(help)).toBe(false);
    expect(toggle.contains(help)).toBe(false);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById("custody-body")?.textContent).toContain("Custodian breakdown.");
  });

  it("keeps the status chip beside the title, before the phone accordion's chevron", () => {
    const { container } = renderCustodyTile();
    const header = container.querySelector("#custody")!.firstElementChild!;
    const chevron = header.querySelector("svg.lucide-chevron-down")!;
    expect(screen.getByText("Omnibus").compareDocumentPosition(chevron) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // No header row is forced onto its own line: the chips wrap only when they do not fit.
    expect(header.innerHTML).not.toContain("basis-full");
  });

  it("never folds a tile to a bare title: it folds only with a status chip or a folded summary", () => {
    const { unmount } = render(
      <EvidenceModule id="access" title="Access posture" variant="strip">
        <p>Transfer permissionless.</p>
      </EvidenceModule>,
    );
    // No key figure for a folded header: the module stays open on a phone.
    expect(screen.queryByRole("button", { name: "Access posture" })).toBeNull();
    expect(document.getElementById("access")?.hasAttribute("data-expanded")).toBe(false);
    unmount();

    render(
      <EvidenceModule id="backing" title="Backing mechanics" variant="tile" foldedSummary={<span>1.5% loss absorption</span>}>
        <p>Reserve fund over supply.</p>
      </EvidenceModule>,
    );
    expect(screen.getByRole("button", { name: "Backing mechanics" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("1.5% loss absorption")).toBeTruthy();
  });

  it("never folds a full-width module unless asked to", () => {
    render(
      <EvidenceModule title="Mint Authority" variant="module">
        <p>Mint rail.</p>
      </EvidenceModule>,
    );

    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByRole("heading", { level: 3, name: "Mint Authority" })).toBeTruthy();
    expect(screen.getByText("Mint rail.")).toBeTruthy();
  });

  it("renders no toggle on a desktop viewport, where the body is always open", () => {
    stubDesktopViewport();
    renderCustodyTile();

    expect(screen.queryByRole("button", { name: "Custody" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Custody" })).toBeTruthy();
    expect(screen.getByText("Custodian breakdown.")).toBeTruthy();
  });

  it("opens on mount when the hash targets a descendant id", () => {
    window.location.hash = "#custody-review-notes";
    renderCustodyTile();

    expect(screen.getByRole("button", { name: "Custody" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("opens on a later hashchange to its own id and ignores other or malformed targets", () => {
    render(
      <>
        <div id="reserves">Reserves</div>
        <EvidenceModule id="custody" title="Custody" variant="tile" headerRight={<span>Segregated</span>}>
          <p>Custodian breakdown.</p>
        </EvidenceModule>
      </>,
    );
    const toggle = screen.getByRole("button", { name: "Custody" });

    setHash("#%E0%A4");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    setHash("#reserves");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    setHash("#custody");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("expandEvidenceModuleFor reveals the enclosing module synchronously and syncs its toggle", () => {
    const { container } = renderCustodyTile();
    const section = container.querySelector("section");
    const target = document.getElementById("custody-review-notes");

    act(() => {
      expandEvidenceModuleFor(target);
      // The CSS reveal must not wait for a React render: callers scroll next.
      expect(section?.getAttribute("data-expanded")).toBe("true");
    });

    expect(screen.getByRole("button", { name: "Custody" }).getAttribute("aria-expanded")).toBe("true");
  });

});

describe("EvidenceStateStrip", () => {
  it("states a missing review under the module's own title", () => {
    const { container } = render(
      <EvidenceStateStrip id="jurisdiction" title="Regulatory standing" state="not-reviewed" density="rail" />,
    );

    const section = screen.getByRole("region", { name: "Regulatory standing" });
    expect(section.id).toBe("jurisdiction");
    expect(section.getAttribute("data-evidence-state")).toBe("not-reviewed");
    expect(screen.getByRole("heading", { level: 2, name: "Regulatory standing" })).toBeTruthy();
    expect(container.textContent?.trim().length).toBeGreaterThan("Regulatory standing".length);
  });

  it("states non-applicability with its rationale, distinct from a missing review", () => {
    const notReviewed = render(<EvidenceStateStrip title="DEWS" state="not-reviewed" density="main" />);
    const notReviewedText = notReviewed.container.textContent;
    notReviewed.unmount();

    const { container } = render(
      <EvidenceStateStrip title="DEWS" state="not-applicable" reason="NAV tokens accrue by design" density="main" />,
    );

    expect(screen.getByRole("heading", { level: 3, name: "DEWS" })).toBeTruthy();
    expect(container.querySelector("section")?.getAttribute("data-evidence-state")).toBe("not-applicable");
    // The separator travels with the reason, so a wrapped reason never strands a trailing dot.
    expect(screen.getByText("NAV tokens accrue by design").textContent).toMatch(/^·/);
    expect(container.textContent?.replace("NAV tokens accrue by design", "")).not.toBe(notReviewedText);
  });
});

/** The visible ticker spans, i.e. the copies a reader sees rather than the sr-only heading text. */
function visibleTickerSpans(symbol: string): Element[] {
  return [...document.querySelectorAll("span")].filter(
    (span) => span.textContent === symbol && !span.classList.contains("sr-only"),
  );
}

describe("StablecoinModuleTitle", () => {
  it("names the coin inside the heading while the visible ticker stays a single visual occurrence", () => {
    render(
      <StablecoinDetailIdentityProvider symbol="BD" logoSrc={undefined}>
        <StablecoinModuleTitle>Reserve quality</StablecoinModuleTitle>
      </StablecoinDetailIdentityProvider>,
    );

    const heading = screen.getByRole("heading", { level: 2, name: "BD Reserve quality" });
    expect(heading.textContent).toBe("BD Reserve quality");
    expect(heading.querySelector(".sr-only")?.textContent).toBe("BD");
    expect(visibleTickerSpans("BD")).toHaveLength(1);
    expect(screen.getByRole("img", { name: "BD logo" })).toBeTruthy();
  });

  it("lets an explicit symbol override the provider identity", () => {
    render(
      <StablecoinDetailIdentityProvider symbol="BD" logoSrc={undefined}>
        <StablecoinModuleTitle symbol="USDC">Reserves</StablecoinModuleTitle>
      </StablecoinDetailIdentityProvider>,
    );

    const heading = screen.getByRole("heading", { level: 2, name: "USDC Reserves" });
    expect(heading.textContent).toBe("USDC Reserves");
    expect(visibleTickerSpans("USDC")).toHaveLength(1);
    expect(visibleTickerSpans("BD")).toHaveLength(0);
  });

  it("keeps the generic label when no coin identity resolves", () => {
    const { container } = render(<StablecoinModuleTitle>Reserves</StablecoinModuleTitle>);

    expect(screen.getByRole("heading", { level: 2, name: "Reserves" })).toBeTruthy();
    expect(container.querySelector(".sr-only")).toBeNull();
    expect(container.querySelector('[role="img"]')).toBeNull();
  });

  it("keeps the requested heading level and id", () => {
    render(
      <StablecoinDetailIdentityProvider symbol="BD" logoSrc={undefined}>
        <StablecoinModuleTitle as="h3" id="custody-title">Custody</StablecoinModuleTitle>
      </StablecoinDetailIdentityProvider>,
    );

    const heading = screen.getByRole("heading", { level: 3, name: "BD Custody" });
    expect(heading.id).toBe("custody-title");
    expect(document.querySelector("h2")).toBeNull();
  });
});

describe("DetailModuleCard", () => {
  it.each([
    <Skeleton key="loading" className="h-[200px] sm:h-[250px] rounded-xl" />,
    <QueryStateNotice key="unavailable" state="unavailable" label="Distribution" onRetry={() => undefined} />,
    <p key="ready">Observed evidence</p>,
  ])("preserves the plain shell markup for %s", (children) => {
    const title = <span>Evidence <span aria-hidden="true">·</span></span>;
    const headerRight = <span role="status">Updated</span>;
    const reference = (
      <Card className={`${DETAIL_MODULE_SHELL_CLASS} scroll-mt-28`} id="evidence">
        <CardHeader className={DETAIL_MODULE_HEADER_CLASS}>
          <StablecoinModuleTitle className={DETAIL_MODULE_TITLE_CLASS}>{title}</StablecoinModuleTitle>
          {headerRight}
        </CardHeader>
        <CardContent className={`${DETAIL_MODULE_BODY_CLASS} space-y-4`}>{children}</CardContent>
      </Card>
    );
    expect(renderToStaticMarkup(
      <DetailModuleCard title={title} headerRight={headerRight} id="evidence" className="scroll-mt-28" bodyClassName="space-y-4">
        {children}
      </DetailModuleCard>,
    )).toBe(renderToStaticMarkup(reference));
  });
});

const SOURCES = [
  { label: "Issuer attestation", url: "https://example.com/attestation" },
  { label: "Custody agreement", url: "https://example.com/custody" },
];

function accessibleText(node: Node): string {
  if (node instanceof Element && node.getAttribute("aria-hidden") === "true") return "";
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  return Array.from(node.childNodes).map(accessibleText).join("");
}

describe("EvidenceFooter", () => {
  it("folds review notes and sources into one closed disclosure, notes first", () => {
    const { container } = render(
      <EvidenceFooter sources={SOURCES} notes={<p>Reviewer narrative.</p>} notesCount={1} reviewed="2026-09-04" />,
    );

    const folds = container.querySelectorAll("details");
    expect(folds).toHaveLength(1);
    const fold = folds[0]!;
    expect(fold.open).toBe(false);
    expect(screen.queryByRole("button")).toBeNull();

    const notes = screen.getByText("Reviewer narrative.");
    const firstSource = screen.getByRole("link", { name: "Issuer attestation", hidden: true });
    expect(fold.contains(notes)).toBe(true);
    expect(fold.contains(firstSource)).toBe(true);
    expect(notes.compareDocumentPosition(firstSource) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Notes plus sources: the count travels in the accessible name.
    const summary = fold.querySelector("summary")!;
    expect(accessibleText(summary).replace(/\s+/g, " ")).toMatch(/\(3\)/);
  });

  it("lists each source as a new-tab link named by its label, with the note after it", () => {
    render(
      <EvidenceFooter
        sources={[...SOURCES, { label: "Capacity report", url: "https://example.com/capacity", note: "Supports capacity" }]}
      />,
    );

    const list = screen.getByRole("list", { name: "Sources", hidden: true });
    const links = within(list).getAllByRole("link", { hidden: true });
    expect(links.map((link) => link.textContent)).toEqual(["Issuer attestation", "Custody agreement", "Capacity report"]);
    for (const link of links) {
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    }
    expect(links[2]!.getAttribute("href")).toBe("https://example.com/capacity");
    expect(links[2]!.closest("li")?.textContent).toBe("Capacity reportSupports capacity");
  });

  it("keeps the review date on the always-visible footer line, outside the fold", () => {
    const { container } = render(
      <EvidenceFooter sources={SOURCES} reviewed="2026-09-04" trailing="Live · 3h ago" />,
    );

    const stamp = screen.getByText("Reviewed 2026-09-04");
    expect(container.querySelector("details")?.contains(stamp)).toBe(false);
    expect(stamp.parentElement?.textContent).toBe("Live · 3h ago · Reviewed 2026-09-04");
  });

  it("renders no fold without notes or sources", () => {
    const { container } = render(<EvidenceFooter reviewed="2026-09-04" />);

    expect(container.querySelector("details")).toBeNull();
    expect(screen.getByText(/2026-09-04/)).toBeTruthy();
  });

  it("anchors the merged fold so hash reveal can open it", () => {
    const { container } = render(
      <EvidenceFooter sources={SOURCES} notes={<p>Reviewer narrative.</p>} foldId="mint-review-notes" />,
    );

    expect(container.querySelector("details")?.id).toBe("mint-review-notes");
  });
});

describe("RailMetricCard", () => {
  it("renders the headline, its basis and at most the sub-metric ceiling", () => {
    render(
      <RailMetricCard
        id="collateralization"
        title="Collateralization"
        chip={{ label: "Overcollateralized", toneClass: "text-foreground" }}
        value="279.2%"
        valueCaption="vs supply"
        subMetrics={[
          { label: "Liq. backstop", value: "57.5%", hint: "Stability pool as a share of supply" },
          { label: "Reviewed gaps", value: "2" },
          { label: "Overflow", value: "9" },
        ]}
      />,
    );

    const card = screen.getByRole("region", { name: "Collateralization" });
    expect(card.id).toBe("collateralization");
    expect(card.textContent).toContain("279.2%");
    expect(card.textContent).toContain("vs supply");
    expect(card.textContent).toContain("Overcollateralized");
    expect(card.querySelectorAll("dl > div")).toHaveLength(RAIL_METRIC_MAX_SUB_METRICS);
    expect(card.textContent).not.toContain("Overflow");
  });

  it("folds details in one closed disclosure carrying its count", () => {
    const { container } = render(
      <RailMetricCard
        title="Backing"
        value="100.0%"
        details={<p>Alternate ratio vs VAT debt.</p>}
        detailsCount={4}
        freshness="Live · 3h ago"
      />,
    );

    const folds = container.querySelectorAll("details");
    expect(folds).toHaveLength(1);
    expect(folds[0]?.open).toBe(false);
    expect(folds[0]?.contains(screen.getByText("Alternate ratio vs VAT debt."))).toBe(true);
    expect(folds[0]?.querySelector("summary")?.textContent).toContain("(4)");
    expect(folds[0]?.contains(screen.getByText("Live · 3h ago"))).toBe(false);
  });

});

function gauge(container: HTMLElement): HTMLElement {
  return container.querySelector<HTMLElement>('[role="img"]')!;
}

function leftOf(element: Element | null): number {
  return Number.parseFloat((element as HTMLElement).style.left);
}

/** Drawn ticks in DOM order, excluding the value knob. */
function tickKinds(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll("[data-gauge-marker]"))
    .map((element) => element.getAttribute("data-gauge-marker")!)
    .filter((kind) => kind !== "value");
}

function scaleEnds(container: HTMLElement): { minPct: number; maxPct: number } {
  const read = (kind: string) =>
    Number.parseFloat(container.querySelector(`[data-gauge-label="${kind}"]`)!.textContent!.replace(/,/g, ""));
  return { minPct: read("scale-min"), maxPct: read("scale-max") };
}

describe("ThresholdGauge", () => {
  it.each([null, Number.NaN, -5])("draws %s as unavailable: no fill, no knob, named in the label", (valuePct) => {
    const { container } = render(<ThresholdGauge valuePct={valuePct} ariaLabel="Collateral ratio" />);
    const root = gauge(container);

    expect(root.getAttribute("data-state")).toBe("unavailable");
    expect(root.hasAttribute("data-tone")).toBe(false);
    expect(container.querySelector("[data-gauge-fill]")).toBeNull();
    expect(container.querySelector('[data-gauge-marker="value"]')).toBeNull();
    expect(container.querySelector('[data-gauge-label="unavailable"]')).not.toBeNull();
    expect(root.getAttribute("aria-label")).toMatch(/unavailable/i);
    // Par stays marked even without a ratio.
    expect(tickKinds(container)).toEqual(["par"]);
  });

  it.each([
    [96.4, "under"],
    [99.2, "under"],
    [99.495, "under"],
    [99.499, "under"],
    [99.5, "par"],
    [100.495, "par"],
    [100.499, "par"],
    [100.5, "over"],
    [100.2, "par"],
    [279.2, "over"],
  ])("tones %s %% as %s", (valuePct, tone) => {
    const { container } = render(<ThresholdGauge valuePct={valuePct} ariaLabel="Collateral ratio" />);
    expect(gauge(container).getAttribute("data-tone")).toBe(tone);
    expect(container.querySelector("[data-gauge-fill]")).not.toBeNull();
  });

  it("draws a neutral reading without its coverage colour", () => {
    const toned = render(<ThresholdGauge valuePct={113} ariaLabel="Collateral ratio" />).container;
    const neutral = render(<ThresholdGauge valuePct={113} ariaLabel="Collateral ratio" neutral />).container;
    const fillClass = (container: HTMLElement) => container.querySelector("[data-gauge-fill]")!.className;
    expect(fillClass(neutral)).not.toBe(fillClass(toned));
    expect(fillClass(neutral)).toContain("bg-muted-foreground");
  });

  it("places par, threshold and shutdown in ratio order, with the value beyond them", () => {
    const { container } = render(
      <ThresholdGauge
        valuePct={279.2}
        ariaLabel="Collateral ratio"
        shutdown={{ pct: 150, label: "Shutdown" }}
        threshold={{ pct: 110, label: "MCR" }}
      />,
    );

    expect(tickKinds(container)).toEqual(["par", "threshold", "shutdown"]);
    const lefts = ["par", "threshold", "shutdown", "value"].map((kind) =>
      leftOf(container.querySelector(`[data-gauge-marker="${kind}"]`)),
    );
    expect(lefts).toEqual([...lefts].sort((a, b) => a - b));
    expect(new Set(lefts).size).toBe(lefts.length);
    expect(Number.parseFloat(container.querySelector<HTMLElement>("[data-gauge-fill]")!.style.width)).toBe(lefts[3]);
  });

  it("keeps 100 % to 1,000 % on the track, unclamped and in order", () => {
    const ratios = [100, 279.2, 419.8, 744.9, 1000];
    const positions = ratios.map((pct) => thresholdGaugePosition(pct));
    expect(positions.every((position) => position.clamped === null)).toBe(true);
    const lefts = positions.map((position) => position.left);
    expect(lefts).toEqual([...lefts].sort((a, b) => a - b));
    expect(new Set(lefts).size).toBe(lefts.length);
  });

  it("clamps a very large ratio to the track end while naming the true figure", () => {
    const { container } = render(<ThresholdGauge valuePct={25_000} ariaLabel="Collateral ratio" />);
    const root = gauge(container);

    expect(root.getAttribute("data-clamped")).toBe("high");
    expect(leftOf(container.querySelector('[data-gauge-marker="value"]'))).toBe(100);
    expect(root.getAttribute("aria-label")).toContain("25,000%");
    expect(container.querySelector('[data-gauge-label="value"]')!.textContent).toContain("25,000%");
  });

  it("clamps a ratio below the domain to the start without hiding the fill", () => {
    const { container } = render(<ThresholdGauge valuePct={12} ariaLabel="Collateral ratio" />);
    const root = gauge(container);

    expect(root.getAttribute("data-clamped")).toBe("low");
    expect(root.getAttribute("data-tone")).toBe("under");
    expect(leftOf(container.querySelector('[data-gauge-marker="value"]'))).toBe(0);
    expect(Number.parseFloat(container.querySelector<HTMLElement>("[data-gauge-fill]")!.style.width)).toBeGreaterThan(0);
  });

  it("labels both ends of the track it draws, and puts par at its true place on them", () => {
    const { container } = render(<ThresholdGauge valuePct={103} ariaLabel="Collateral ratio" />);
    const ends = scaleEnds(container);

    expect(ends.minPct).toBeLessThan(100);
    expect(ends.maxPct).toBeGreaterThan(103);
    expect(leftOf(container.querySelector('[data-gauge-marker="par"]'))).toBe(thresholdGaugePosition(100, ends).left);
    expect(gauge(container).getAttribute("aria-label")).toContain(`from ${ends.minPct}% to ${ends.maxPct}%`);
  });

  it("widens the track until every reviewed marker and the ratio fit unclamped", () => {
    const { container } = render(
      <ThresholdGauge
        valuePct={140}
        ariaLabel="Collateral ratio"
        threshold={{ pct: 110, label: "MCR" }}
        shutdown={{ pct: 150, label: "Shutdown" }}
      />,
    );
    const ends = scaleEnds(container);

    expect(gauge(container).hasAttribute("data-clamped")).toBe(false);
    expect(ends.minPct).toBeLessThan(100);
    expect(ends.maxPct).toBeGreaterThan(150);
    for (const kind of ["par", "threshold", "shutdown", "value"]) {
      const left = leftOf(container.querySelector(`[data-gauge-marker="${kind}"]`));
      expect(left, kind).toBeGreaterThan(0);
      expect(left, kind).toBeLessThan(100);
    }
  });

  it("zooms tighter the closer the ratio sits to par", () => {
    const span = (pct: number) => {
      const { minPct, maxPct } = resolveThresholdGaugeDomain([pct, 100]);
      return maxPct / minPct;
    };
    expect(span(103)).toBeLessThan(span(160));
    expect(span(160)).toBeLessThan(span(279.2));
    for (const pct of [92, 103, 124, 160, 279.2, 744.9]) {
      expect(thresholdGaugePosition(pct, resolveThresholdGaugeDomain([pct, 100])).clamped, String(pct)).toBeNull();
    }
  });
});

describe("ShareMeter", () => {
  it("separates an unavailable share from a measured zero", () => {
    const unavailable = render(<ShareMeter valuePct={null} ariaLabel="Liquidation backstop" />).container;
    expect(gauge(unavailable).getAttribute("data-state")).toBe("unavailable");
    expect(unavailable.querySelector("[data-gauge-fill]")).toBeNull();

    const zero = render(<ShareMeter valuePct={0} ariaLabel="Liquidation backstop" />).container;
    expect(gauge(zero).getAttribute("data-state")).toBe("available");
    expect(gauge(zero).getAttribute("aria-label")).toContain("0%");
  });

  it.each([
    [57.5, 57.5],
    [140, 100],
  ])("fills %s %% of supply to %s %% of the track", (valuePct, width) => {
    const { container } = render(<ShareMeter valuePct={valuePct} ariaLabel="Liquidation backstop" />);
    expect(Number.parseFloat(container.querySelector<HTMLElement>("[data-gauge-fill]")!.style.width)).toBe(width);
    expect(gauge(container).getAttribute("aria-label")).toContain(`${valuePct}%`);
  });
});
