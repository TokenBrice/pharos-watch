// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import type { ReactNode } from "react";
import { expandEvidenceModuleFor } from "@/lib/anchor-reveal";
import { EvidenceModule, EvidenceStateStrip } from "../evidence-module";
import { DetailModuleCard, StablecoinDetailIdentityProvider, StablecoinModuleTitle } from "../module-title";
import { EvidenceFooter } from "../evidence-footer";
import { ModuleDisclosure } from "../module-disclosure";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryStateNotice } from "@/components/query-error-notice";
import { DETAIL_MODULE_BODY_CLASS, DETAIL_MODULE_HEADER_CLASS, DETAIL_MODULE_SHELL_CLASS, DETAIL_MODULE_TITLE_CLASS } from "../section-title-class";
import { RAIL_METRIC_MAX_SUB_METRICS, RailMetricCard } from "../rail-card";
import { resolveThresholdGaugeDomain, ShareMeter, ThresholdGauge, thresholdGaugePosition } from "@/components/stablecoin-detail/threshold-gauge";
import { FactGrid } from "../fact-grid";

const setHash = (hash: string) => act(() => { window.location.hash = hash; window.dispatchEvent(new Event("hashchange")); });
const stubDesktopViewport = () => Object.defineProperty(window, "matchMedia", {
  configurable: true, writable: true,
  value: (query: string) => ({ matches: query === "(min-width: 768px)", media: query, addEventListener: () => {}, removeEventListener: () => {} }),
});
const renderCustodyTile = (props: { collapsibleOnMobile?: boolean } = {}) => render(
  <EvidenceModule id="custody" title="Custody" variant="tile" headerRight={<span>Omnibus</span>} {...props}>
    <p>Custodian breakdown.</p><div id="custody-review-notes">Reviewer notes.</div>
  </EvidenceModule>,
);

describe("EvidenceModule", () => {
  afterEach(() => { window.location.hash = ""; Reflect.deleteProperty(window, "matchMedia"); });

  it("keeps explicit disclosures and evidence full-width when extracted or wrapped in fragments", () => {
    const disclosure = <ModuleDisclosure label="Providers"><p>Provider evidence.</p></ModuleDisclosure>;
    const evidence = <EvidenceFooter reviewed="2026-11-01">Review basis.</EvidenceFooter>;
    const Disclosures = () => disclosure, Evidence = () => evidence;
    const shell = (folds: ReactNode, footer: ReactNode) => (
      <EvidenceModule id="explicit-slots" title="Custody" variant="module" bodyLayout="split" visual={<div>Visual summary.</div>} folds={folds} footer={footer}>
        <p>Current state.</p>
      </EvidenceModule>
    );
    const original = renderToString(shell(disclosure, evidence));
    expect([renderToString(shell(<>{disclosure}</>, <>{evidence}</>)), renderToString(shell(<Disclosures />, <Evidence />))]).toEqual([original, original]);
    const body = render(shell(<Disclosures />, <Evidence />)).container.querySelector("#explicit-slots-body")!;
    const foldRun = body.children[1]!;
    expect([body.children[0]?.textContent, foldRun.className, foldRun.children[0]?.tagName, foldRun.children[0]?.textContent, foldRun.lastElementChild?.textContent])
      .toEqual(["Visual summary.Current state.", expect.stringContaining("mt-auto"), "DETAILS", expect.stringContaining("Provider evidence."), expect.stringContaining("Review basis.")]);
  });

  it("folds a tile below md as an accordion whose button controls the body", () => {
    renderCustodyTile();
    const toggle = screen.getByRole("button", { name: "Custody" });
    expect(toggle.closest("h3")).not.toBeNull();
    expect([toggle.getAttribute("aria-expanded"), document.getElementById(toggle.getAttribute("aria-controls") ?? "")?.textContent])
      .toEqual(["false", expect.stringContaining("Custodian breakdown.")]);
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("names the coin inside the heading while the phone accordion keeps its own name and target", () => {
    render(
      <StablecoinDetailIdentityProvider symbol="BD" logoSrc={undefined}>
        <EvidenceModule id="custody" title="Custody" variant="tile" headerRight={<span>Segregated</span>} methodology={<button type="button" aria-label="Custody methodology">?</button>}>
          <p>Custodian breakdown.</p>
        </EvidenceModule>
      </StablecoinDetailIdentityProvider>,
    );
    const heading = screen.getByRole("heading", { level: 3, name: "BD Custody" });
    const toggle = within(heading).getByRole("button", { name: "Custody" });
    const help = screen.getByRole("button", { name: "Custody methodology" });
    expect([toggle.getAttribute("aria-expanded"), toggle.getAttribute("aria-controls"), document.getElementById("custody-body")?.textContent, heading.contains(help), toggle.contains(help)])
      .toEqual(["false", "custody-body", expect.stringContaining("Custodian breakdown."), false, false]);
    fireEvent.click(toggle);
    expect([toggle.getAttribute("aria-expanded"), document.getElementById("custody-body")?.textContent]).toEqual(["true", expect.stringContaining("Custodian breakdown.")]);
  });

  it("keeps the status chip beside the title, before the phone accordion's chevron", () => {
    const header = renderCustodyTile().container.querySelector("#custody")!.firstElementChild!;
    expect(screen.getByText("Omnibus").compareDocumentPosition(header.querySelector("svg.lucide-chevron-down")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(header.innerHTML).not.toContain("basis-full");
  });

  it("never folds a tile to a bare title: it folds only with a status chip or a folded summary", () => {
    const { unmount } = render(<EvidenceModule id="access" title="Access posture" variant="strip"><p>Transfer permissionless.</p></EvidenceModule>);
    expect([screen.queryByRole("button", { name: "Access posture" }), document.getElementById("access")?.hasAttribute("data-expanded")]).toEqual([null, false]);
    unmount();
    render(<EvidenceModule id="backing" title="Backing mechanics" variant="tile" foldedSummary={<span>1.5% loss absorption</span>}><p>Reserve fund over supply.</p></EvidenceModule>);
    expect(screen.getByRole("button", { name: "Backing mechanics" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("1.5% loss absorption")).toBeTruthy();
  });

  it("never folds a full-width module unless asked to", () => {
    render(<EvidenceModule title="Mint Authority" variant="module"><p>Mint rail.</p></EvidenceModule>);
    expect([screen.queryByRole("button"), screen.getByRole("heading", { level: 3, name: "Mint Authority" }), screen.getByText("Mint rail.")]).toEqual([null, expect.anything(), expect.anything()]);
  });

  it("renders no toggle on a desktop viewport, where the body is always open", () => {
    stubDesktopViewport();
    renderCustodyTile();
    expect([screen.queryByRole("button", { name: "Custody" }), screen.getByRole("heading", { name: "Custody" }), screen.getByText("Custodian breakdown.")]).toEqual([null, expect.anything(), expect.anything()]);
  });

  it("opens on mount when the hash targets a descendant id", () => {
    window.location.hash = "#custody-review-notes";
    renderCustodyTile();
    expect(screen.getByRole("button", { name: "Custody" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("opens on a later hashchange to its own id and ignores other or malformed targets", () => {
    render(<><div id="reserves">Reserves</div><EvidenceModule id="custody" title="Custody" variant="tile" headerRight={<span>Segregated</span>}><p>Custodian breakdown.</p></EvidenceModule></>);
    const toggle = screen.getByRole("button", { name: "Custody" });
    setHash("#%E0%A4"); expect(toggle.getAttribute("aria-expanded")).toBe("false");
    setHash("#reserves"); expect(toggle.getAttribute("aria-expanded")).toBe("false");
    setHash("#custody"); expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("expandEvidenceModuleFor reveals the enclosing module synchronously and syncs its toggle", () => {
    const section = renderCustodyTile().container.querySelector("section");
    act(() => { expandEvidenceModuleFor(document.getElementById("custody-review-notes")); expect(section?.getAttribute("data-expanded")).toBe("true"); });
    expect(screen.getByRole("button", { name: "Custody" }).getAttribute("aria-expanded")).toBe("true");
  });
});

describe("EvidenceStateStrip", () => {
  it("states a missing review under the module's own title", () => {
    const { container } = render(<EvidenceStateStrip id="jurisdiction" title="Regulatory standing" state="not-reviewed" density="rail" />);
    const section = screen.getByRole("region", { name: "Regulatory standing" });
    expect([section.id, section.getAttribute("data-evidence-state")]).toEqual(["jurisdiction", "not-reviewed"]);
    expect(screen.getByRole("heading", { level: 2, name: "Regulatory standing" })).toBeTruthy();
    expect(container.textContent?.trim().length).toBeGreaterThan("Regulatory standing".length);
  });

  it("states non-applicability with its rationale, distinct from a missing review", () => {
    const nr = render(<EvidenceStateStrip title="DEWS" state="not-reviewed" density="main" />), nrText = nr.container.textContent;
    nr.unmount();
    const { container } = render(<EvidenceStateStrip title="DEWS" state="not-applicable" reason="NAV tokens accrue by design" density="main" />);
    expect([screen.getByRole("heading", { level: 3, name: "DEWS" }), container.querySelector("section")?.getAttribute("data-evidence-state"), screen.getByText("NAV tokens accrue by design").textContent])
      .toEqual([expect.anything(), "not-applicable", expect.stringMatching(/^·/)]);
    expect(container.textContent?.replace("NAV tokens accrue by design", "")).not.toBe(nrText);
  });
});

const visibleTickerSpans = (symbol: string) => [...document.querySelectorAll("span")].filter((s) => s.textContent === symbol && !s.classList.contains("sr-only"));

describe("StablecoinModuleTitle", () => {
  it("names the coin inside the heading while the visible ticker stays a single visual occurrence", () => {
    render(<StablecoinDetailIdentityProvider symbol="BD" logoSrc={undefined}><StablecoinModuleTitle>Reserve quality</StablecoinModuleTitle></StablecoinDetailIdentityProvider>);
    const h = screen.getByRole("heading", { level: 2, name: "BD Reserve quality" });
    expect([h.textContent, h.querySelector(".sr-only")?.textContent, visibleTickerSpans("BD").length, screen.getByRole("img", { name: "BD logo" })])
      .toEqual(["BD Reserve quality", "BD", 1, expect.anything()]);
  });

  it("lets an explicit symbol override the provider identity", () => {
    render(<StablecoinDetailIdentityProvider symbol="BD" logoSrc={undefined}><StablecoinModuleTitle symbol="USDC">Reserves</StablecoinModuleTitle></StablecoinDetailIdentityProvider>);
    expect([screen.getByRole("heading", { level: 2, name: "USDC Reserves" }).textContent, visibleTickerSpans("USDC").length, visibleTickerSpans("BD").length])
      .toEqual(["USDC Reserves", 1, 0]);
  });

  it("keeps the generic label when no coin identity resolves", () => {
    const { container } = render(<StablecoinModuleTitle>Reserves</StablecoinModuleTitle>);
    expect([screen.getByRole("heading", { level: 2, name: "Reserves" }), container.querySelector(".sr-only"), container.querySelector('[role="img"]')]).toEqual([expect.anything(), null, null]);
  });

  it("keeps the requested heading level and id", () => {
    render(<StablecoinDetailIdentityProvider symbol="BD" logoSrc={undefined}><StablecoinModuleTitle as="h3" id="custody-title">Custody</StablecoinModuleTitle></StablecoinDetailIdentityProvider>);
    expect([screen.getByRole("heading", { level: 3, name: "BD Custody" }).id, document.querySelector("h2")]).toEqual(["custody-title", null]);
  });
});

describe("DetailModuleCard", () => {
  it.each([
    <Skeleton key="loading" className="h-[200px] sm:h-[250px] rounded-xl" />,
    <QueryStateNotice key="unavailable" label="Distribution" onRetry={() => undefined} />,
    <p key="ready">Observed evidence</p>,
  ])("preserves the plain shell markup for %s", (children) => {
    const title = <span>Evidence <span aria-hidden="true">·</span></span>, headerRight = <span role="status">Updated</span>;
    const ref = <Card className={`${DETAIL_MODULE_SHELL_CLASS} scroll-mt-28`} id="evidence"><CardHeader className={DETAIL_MODULE_HEADER_CLASS}><StablecoinModuleTitle className={DETAIL_MODULE_TITLE_CLASS}>{title}</StablecoinModuleTitle>{headerRight}</CardHeader><CardContent className={`${DETAIL_MODULE_BODY_CLASS} space-y-4`}>{children}</CardContent></Card>;
    expect(renderToStaticMarkup(<DetailModuleCard title={title} headerRight={headerRight} id="evidence" className="scroll-mt-28" bodyClassName="space-y-4">{children}</DetailModuleCard>)).toBe(renderToStaticMarkup(ref));
  });
});

const SOURCES = [{ label: "Issuer attestation", url: "https://example.com/attestation" }, { label: "Custody agreement", url: "https://example.com/custody" }];
const accessibleText = (node: Node): string => node instanceof Element && node.getAttribute("aria-hidden") === "true" ? "" : node.nodeType === Node.TEXT_NODE ? (node.textContent ?? "") : Array.from(node.childNodes).map(accessibleText).join("");

describe("EvidenceFooter", () => {
  it("folds review notes and sources into one closed disclosure, notes first", () => {
    const folds = render(<EvidenceFooter sources={SOURCES} notes={<p>Reviewer narrative.</p>} notesCount={1} reviewed="2026-09-04" />).container.querySelectorAll("details");
    const fold = folds[0]!, notes = screen.getByText("Reviewer narrative."), firstSource = screen.getByRole("link", { name: "Issuer attestation", hidden: true });
    expect([folds.length, fold.open, screen.queryByRole("button"), fold.contains(notes), fold.contains(firstSource)]).toEqual([1, false, null, true, true]);
    expect(notes.compareDocumentPosition(firstSource) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(accessibleText(fold.querySelector("summary")!).replace(/\s+/g, " ")).toMatch(/\(3\)/);
  });

  it("lists each source as a new-tab link named by its label, with the note after it", () => {
    render(<EvidenceFooter sources={[...SOURCES, { label: "Capacity report", url: "https://example.com/capacity", note: "Supports capacity" }]} />);
    const links = within(screen.getByRole("list", { name: "Sources", hidden: true })).getAllByRole("link", { hidden: true });
    expect(links.map((l) => l.textContent)).toEqual(["Issuer attestation", "Custody agreement", "Capacity report"]);
    for (const l of links) expect([l.getAttribute("target"), l.getAttribute("rel")]).toEqual(["_blank", "noopener noreferrer"]);
    expect([links[2]!.getAttribute("href"), links[2]!.closest("li")?.textContent]).toEqual(["https://example.com/capacity", "Capacity reportSupports capacity"]);
  });

  it("keeps the review date on the always-visible footer line, outside the fold", () => {
    const { container } = render(<EvidenceFooter sources={SOURCES} reviewed="2026-09-04" trailing="Live · 3h ago" />);
    const stamp = screen.getByText("Reviewed 2026-09-04");
    expect([container.querySelector("details")?.contains(stamp), stamp.parentElement?.textContent]).toEqual([false, "Live · 3h ago · Reviewed 2026-09-04"]);
  });

  it("renders no fold without notes or sources", () => {
    expect([render(<EvidenceFooter reviewed="2026-09-04" />).container.querySelector("details"), screen.getByText(/2026-09-04/)]).toEqual([null, expect.anything()]);
  });

  it("anchors the merged fold so hash reveal can open it", () => {
    expect(render(<EvidenceFooter sources={SOURCES} notes={<p>Reviewer narrative.</p>} foldId="mint-review-notes" />).container.querySelector("details")?.id).toBe("mint-review-notes");
  });
});

describe("RailMetricCard", () => {
  it("renders the headline, its basis and at most the sub-metric ceiling", () => {
    render(<RailMetricCard id="collateralization" title="Collateralization" chip={{ label: "Overcollateralized", toneClass: "text-foreground" }} value="279.2%" valueCaption="vs supply" subMetrics={[{ label: "Liq. backstop", value: "57.5%", hint: "Stability pool as a share of supply" }, { label: "Reviewed gaps", value: "2" }, { label: "Overflow", value: "9" }]} />);
    const card = screen.getByRole("region", { name: "Collateralization" });
    expect([card.id, card.querySelectorAll("dl > div").length]).toEqual(["collateralization", RAIL_METRIC_MAX_SUB_METRICS]);
    for (const text of ["279.2%", "vs supply", "Overcollateralized"]) expect(card.textContent).toContain(text);
    expect(card.textContent).not.toContain("Overflow");
  });

  it("folds details in one closed disclosure carrying its count", () => {
    const folds = render(<RailMetricCard title="Backing" value="100.0%" details={<p>Alternate ratio vs VAT debt.</p>} detailsCount={4} freshness="Live · 3h ago" />).container.querySelectorAll("details");
    expect([folds.length, folds[0]?.open, folds[0]?.contains(screen.getByText("Alternate ratio vs VAT debt.")), folds[0]?.querySelector("summary")?.textContent, folds[0]?.contains(screen.getByText("Live · 3h ago"))])
      .toEqual([1, false, true, expect.stringContaining("(4)"), false]);
  });
});

const gauge = (c: HTMLElement) => c.querySelector<HTMLElement>('[role="img"]')!;
const leftOf = (el: Element | null) => Number.parseFloat((el as HTMLElement).style.left);
const fillWidth = (c: HTMLElement) => Number.parseFloat(c.querySelector<HTMLElement>("[data-gauge-fill]")!.style.width);
const tickKinds = (c: HTMLElement) => Array.from(c.querySelectorAll("[data-gauge-marker]"), (el) => el.getAttribute("data-gauge-marker")!).filter((k) => k !== "value");
const scaleEnds = (c: HTMLElement) => {
  const read = (k: string) => Number.parseFloat(c.querySelector(`[data-gauge-label="${k}"]`)!.textContent!.replace(/,/g, ""));
  return { minPct: read("scale-min"), maxPct: read("scale-max") };
};

describe("ThresholdGauge", () => {
  it.each([null, Number.NaN, -5])("draws %s as unavailable: no fill, no knob, named in the label", (valuePct) => {
    const { container } = render(<ThresholdGauge valuePct={valuePct} ariaLabel="Collateral ratio" />), root = gauge(container);
    expect([root.getAttribute("data-state"), root.hasAttribute("data-tone"), container.querySelector("[data-gauge-fill]"), container.querySelector('[data-gauge-marker="value"]'), container.querySelector('[data-gauge-label="unavailable"]') !== null, root.getAttribute("aria-label"), tickKinds(container)])
      .toEqual(["unavailable", false, null, null, true, expect.stringMatching(/unavailable/i), ["par"]]);
  });

  it.each([[96.4, "under"], [99.2, "under"], [99.495, "under"], [99.499, "under"], [99.5, "par"], [100.495, "par"], [100.499, "par"], [100.5, "over"], [100.2, "par"], [279.2, "over"]])("tones %s %% as %s", (valuePct, tone) => {
    const { container } = render(<ThresholdGauge valuePct={valuePct} ariaLabel="Collateral ratio" />);
    expect([gauge(container).getAttribute("data-tone"), container.querySelector("[data-gauge-fill]") !== null]).toEqual([tone, true]);
  });

  it("draws a neutral reading without its coverage colour", () => {
    const fillClass = (el: ReactNode) => render(el).container.querySelector("[data-gauge-fill]")!.className;
    const toned = fillClass(<ThresholdGauge valuePct={113} ariaLabel="Collateral ratio" />);
    const neutral = fillClass(<ThresholdGauge valuePct={113} ariaLabel="Collateral ratio" neutral />);
    expect(neutral).not.toBe(toned);
    expect(neutral).toContain("bg-muted-foreground");
  });

  it("places par, threshold and shutdown in ratio order, with the value beyond them", () => {
    const { container } = render(<ThresholdGauge valuePct={279.2} ariaLabel="Collateral ratio" shutdown={{ pct: 150, label: "Shutdown" }} threshold={{ pct: 110, label: "MCR" }} />);
    expect(tickKinds(container)).toEqual(["par", "threshold", "shutdown"]);
    const lefts = ["par", "threshold", "shutdown", "value"].map((k) => leftOf(container.querySelector(`[data-gauge-marker="${k}"]`)));
    expect([lefts, new Set(lefts).size, fillWidth(container)]).toEqual([[...lefts].sort((a, b) => a - b), lefts.length, lefts[3]]);
  });

  it("keeps 100 % to 1,000 % on the track, unclamped and in order", () => {
    const positions = [100, 279.2, 419.8, 744.9, 1000].map((pct) => thresholdGaugePosition(pct));
    const lefts = positions.map((p) => p.left);
    expect([positions.every((p) => p.clamped === null), lefts, new Set(lefts).size]).toEqual([true, [...lefts].sort((a, b) => a - b), lefts.length]);
  });

  it("clamps a very large ratio to the track end while naming the true figure", () => {
    const { container } = render(<ThresholdGauge valuePct={25_000} ariaLabel="Collateral ratio" />), root = gauge(container);
    expect([root.getAttribute("data-clamped"), leftOf(container.querySelector('[data-gauge-marker="value"]')), root.getAttribute("aria-label"), container.querySelector('[data-gauge-label="value"]')!.textContent])
      .toEqual(["high", 100, expect.stringContaining("25,000%"), expect.stringContaining("25,000%")]);
  });

  it("clamps a ratio below the domain to the start without hiding the fill", () => {
    const { container } = render(<ThresholdGauge valuePct={12} ariaLabel="Collateral ratio" />), root = gauge(container);
    expect([root.getAttribute("data-clamped"), root.getAttribute("data-tone"), leftOf(container.querySelector('[data-gauge-marker="value"]'))]).toEqual(["low", "under", 0]);
    expect(fillWidth(container)).toBeGreaterThan(0);
  });

  it("labels both ends of the track it draws, and puts par at its true place on them", () => {
    const { container } = render(<ThresholdGauge valuePct={103} ariaLabel="Collateral ratio" />), ends = scaleEnds(container);
    expect(ends.minPct).toBeLessThan(100);
    expect(ends.maxPct).toBeGreaterThan(103);
    expect(leftOf(container.querySelector('[data-gauge-marker="par"]'))).toBe(thresholdGaugePosition(100, ends).left);
    expect(gauge(container).getAttribute("aria-label")).toContain(`from ${ends.minPct}% to ${ends.maxPct}%`);
  });

  it("widens the track until every reviewed marker and the ratio fit unclamped", () => {
    const { container } = render(<ThresholdGauge valuePct={140} ariaLabel="Collateral ratio" threshold={{ pct: 110, label: "MCR" }} shutdown={{ pct: 150, label: "Shutdown" }} />);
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
    const span = (pct: number) => { const { minPct, maxPct } = resolveThresholdGaugeDomain([pct, 100]); return maxPct / minPct; };
    expect(span(103)).toBeLessThan(span(160));
    expect(span(160)).toBeLessThan(span(279.2));
    for (const pct of [92, 103, 124, 160, 279.2, 744.9]) expect(thresholdGaugePosition(pct, resolveThresholdGaugeDomain([pct, 100])).clamped, String(pct)).toBeNull();
  });
});

describe("ShareMeter", () => {
  it("separates an unavailable share from a measured zero", () => {
    const unavail = render(<ShareMeter valuePct={null} ariaLabel="Liquidation backstop" />).container;
    expect([gauge(unavail).getAttribute("data-state"), unavail.querySelector("[data-gauge-fill]")]).toEqual(["unavailable", null]);
    const zero = render(<ShareMeter valuePct={0} ariaLabel="Liquidation backstop" />).container;
    expect([gauge(zero).getAttribute("data-state"), gauge(zero).getAttribute("aria-label")]).toEqual(["available", expect.stringContaining("0%")]);
  });

  it.each([[57.5, 57.5], [140, 100]])("fills %s %% of supply to %s %% of the track", (valuePct, width) => {
    const { container } = render(<ShareMeter valuePct={valuePct} ariaLabel="Liquidation backstop" />);
    expect([fillWidth(container), gauge(container).getAttribute("aria-label")]).toEqual([width, expect.stringContaining(`${valuePct}%`)]);
  });
});

describe("FactGrid", () => {
  it("renders label/value pairs in a named group and returns null when empty", () => {
    render(<FactGrid aria-label="Custody facts" className="mt-3 grid-cols-3" items={[{ key: "s", label: "Structure", value: "Omnibus" }, { key: "p", label: "Protection", value: "Not disclosed", valueStyle: "figure" }, { key: "sh", label: "Share", value: "62%" }]} />);
    const group = screen.getByRole("group", { name: "Custody facts" });
    expect([group.textContent, group.children.length]).toEqual([expect.stringContaining("Not disclosed"), 3]);
    expect(render(<FactGrid items={[]} />).container.firstChild).toBeNull();
  });
});
