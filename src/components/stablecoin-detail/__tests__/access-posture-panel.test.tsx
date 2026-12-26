// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { AccessPosturePanel } from "../access-posture-panel";
import type { StablecoinSafetyScoreV9AccessRow } from "@/lib/stablecoin-safety-score-v9-presentation";
import type { TransferReviewView } from "@/lib/transfer-review";
import type { CustodyProfile } from "@shared/types/stablecoin-meta-primitives";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { CustodyModule } from "../custody-card";
import {
  isCustodyStructureUndisclosed,
  projectCustodyClientSummary,
  type CustodyClientSummary,
} from "@/lib/stablecoin-detail-custody-client";
import { makeV9Card } from "@/test/fixtures/safety-score-v9";
import { DependencySummary, OutsideGraphList, ScoredRoleList } from "../dependency-context-details";
import { buildDetailDependencyContext, coverageReasonLabel, formatDependencyShare } from "../dependency-context-model";
import type { ReportCardsV9DependencyEdge } from "@shared/types/report-cards-v9";
import { CollateralUsageSection, type PublishedCollateralUsageEntry } from "../collateral-usage-section";

const rows: StablecoinSafetyScoreV9AccessRow[] = [
  { key: "transferRestriction", label: "Transfer restriction", value: "Restrictable" },
  { key: "freezeAuthority", label: "Freeze authority", value: "Issuer" },
];

/** The four scored enums plus one reserve-access look-through diagnostic. */
const scoredRows: StablecoinSafetyScoreV9AccessRow[] = [
  { key: "transfer", label: "Transfer", value: "Restrictable" },
  { key: "freezeExposure", label: "Freeze exposure", value: "Direct" },
  { key: "primaryExit", label: "Primary exit", value: "Issuer redemption" },
  { key: "governance", label: "Governance", value: "Multisig" },
];
const diagnosticRow: StablecoinSafetyScoreV9AccessRow = {
  key: "reserve-access-unknown",
  label: "Unknown reserve-access remainder",
  value: "12.5%",
};

const review: TransferReviewView = {
  reviewedAt: "2026-07-15",
  mixedPosture: false,
  deployments: [
    {
      key: "ethereum:0xabc",
      chainId: "ethereum",
      chainName: "Ethereum",
      scope: "canonical",
      scopeLabel: "Canonical",
      posture: "restrictable",
      postureLabel: "Restrictable",
      evidence: "The token contract exposes a blocklist guarded by the issuer multisig.",
      sources: [{ label: "Contract source", url: "https://example.com/etherscan" }],
    },
    {
      key: "base:0xdef",
      chainId: "base",
      chainName: "Base",
      scope: "material-bridge",
      scopeLabel: "Bridged",
      posture: "restrictable",
      postureLabel: "Restrictable",
      evidence: "Bridged copy mirrors the canonical blocklist.",
      // Deliberately the same URL and label as Ethereum's: a shared registry
      // page cited by two deployments must not collapse into one row.
      sources: [{ label: "Contract source", url: "https://example.com/etherscan" }],
    },
  ],
};

function openSourcesFold(): HTMLDetailsElement {
  const summary = screen.getByText(/Sources/).closest("summary");
  const fold = summary?.parentElement;
  if (!summary || !(fold instanceof HTMLDetailsElement)) throw new Error("no Sources fold");
  expect(fold.open).toBe(false);
  fireEvent.click(summary);
  return fold;
}

describe("AccessPosturePanel", () => {
  it("renders the scored rows and nothing else when no transfer review exists", () => {
    render(<AccessPosturePanel rows={rows} variant="rail" />);

    expect(screen.getByText("Transfer restriction")).toBeTruthy();
    expect(screen.getByText("Restrictable")).toBeTruthy();
    expect(document.querySelector("details")).toBeNull();
  });

  it("renders nothing without scored rows, in either variant", () => {
    expect(render(<AccessPosturePanel rows={[]} review={review} variant="rail" />).container.firstChild).toBeNull();
    expect(render(<AccessPosturePanel rows={[]} review={review} variant="strip" />).container.firstChild).toBeNull();
  });

  it("folds the rail's per-deployment citations behind a Sources fold that opens", () => {
    render(<AccessPosturePanel rows={rows} review={review} variant="rail" />);

    const verification = screen.getByText(/2 deployments/).closest("details");
    expect(verification?.open).toBe(false);
    expect(verification?.contains(screen.getByText(/blocklist guarded by the issuer multisig/))).toBe(true);
    expect(screen.getByText(/2026-07-15/)).toBeTruthy();

    const fold = openSourcesFold();
    expect(fold.open).toBe(true);

    // Chain attribution is preserved in the label because `EvidenceFooter` has
    // no per-item form, so two deployments citing one page stay two rows.
    const links = within(fold).getAllByRole("link", { hidden: true });
    expect(links).toHaveLength(2);
    expect(links[0]?.textContent).toContain("Ethereum");
    expect(links[1]?.textContent).toContain("Base");
    expect(links[0]?.getAttribute("href")).toBe("https://example.com/etherscan");
  });

  it("draws the strip as one evidence module with all four scored enums as labelled cells", () => {
    const { container } = render(
      <AccessPosturePanel rows={[...scoredRows, diagnosticRow]} review={review} variant="strip" />,
    );

    const strip = container.querySelector("section[data-evidence-module='strip']");
    expect(strip).not.toBeNull();
    expect(strip?.querySelector("h3")).not.toBeNull();

    const cells = screen.getByRole("group", { name: /access/i });
    // Reader labels and values: the primary exit is the best exit path, and
    // freeze exposure uses the Freeze & seizure module's words.
    const shown: [string, string][] = [
      ["Transfer", "Restrictable"],
      ["Freeze exposure", "Freezable"],
      ["Best exit path", "Issuer redemption"],
      ["Governance", "Multisig"],
    ];
    for (const [label, value] of shown) {
      expect(within(cells).getByText(label)).toBeTruthy();
      // Enum words read in the sans, never mono capitals.
      expect(within(cells).getByText(value).className).not.toContain("uppercase");
    }
    expect(within(cells).queryByText("Primary exit")).toBeNull();
    expect(within(cells).getByText("Best exit path").closest("[title]")?.getAttribute("title")).toMatch(/Exit pillar/);

    // Look-through diagnostics are not scored enums: they fold, off the row.
    const diagnostic = screen.getByText(diagnosticRow.label);
    expect(cells.contains(diagnostic)).toBe(false);
    expect(diagnostic.closest("details")?.open).toBe(false);
  });

  it("flags mixed per-chain posture on the strip", () => {
    const { rerender } = render(<AccessPosturePanel rows={scoredRows} review={review} variant="strip" />);
    const chipsWithout = document.querySelectorAll("section [data-slot='badge']").length;

    rerender(<AccessPosturePanel rows={scoredRows} review={{ ...review, mixedPosture: true }} variant="strip" />);
    expect(document.querySelectorAll("section [data-slot='badge']").length).toBe(chipsWithout + 1);
    // The chip says it once: the verification fold does not restate it as a sentence.
    expect(document.querySelector("section")!.textContent).not.toContain("Posture differs by chain");
  });

  it("keeps three scored facts on one row instead of stranding the third", () => {
    render(<AccessPosturePanel rows={scoredRows.slice(0, 3)} variant="strip" />);
    const grid = document.querySelector("[aria-label='Scored access posture']")!;
    expect(grid.children).toHaveLength(3);
    expect(grid.className).toContain("grid-cols-3");
  });
});

const BASE_PROFILE: CustodyProfile = {
  providers: [
    { name: "The Bank of New York Mellon", role: "custodian", jurisdiction: "United States" },
    { name: "Systemically important and other regulated banks (not individually disclosed)", role: "bank" },
  ],
  segregation: "segregated",
  bankruptcyRemoteness: "contractual-only",
  rehypothecation: "prohibited",
  reviewedAt: "2026-07-17",
  reviewer: "Reviewer",
  confidence: "verified",
  sources: [{ label: "Circle 10-K", url: "https://example.com/10k" }],
  uncertainty: "Bank-level split beyond BNY is not individually disclosed.",
};

function summaryFor(overrides: Partial<CustodyProfile> = {}): CustodyClientSummary {
  const summary = projectCustodyClientSummary({
    id: "test-coin",
    custodyProfile: { ...BASE_PROFILE, ...overrides },
  } as unknown as StablecoinMeta);
  expect(summary).not.toBeNull();
  return summary!;
}

describe("CustodyModule", () => {

  it("draws no undisclosed bar for named custodians whose shares are not disclosed", () => {
    const { container } = render(
      <CustodyModule
        summary={summaryFor({
          providers: [
            { name: "Maerki Baumann & Co. AG", role: "custodian", jurisdiction: "Switzerland" },
            { name: "Ankura Trust Company LLC", role: "other", jurisdiction: "United States" },
          ],
          knownUnknownExposurePct: 100,
        })}
        variant="tile"
      />,
    );
    expect(container.querySelector("[data-custody-share-bar]")).toBeNull();
    expect(container.querySelector("[data-legend-kind='undisclosed']")).toBeNull();
    expect(container.querySelectorAll("[data-custody-provider]")).toHaveLength(2);
  });

  it("renders an unnamed holder as its full description, never as a provider chip or roster row", () => {
    const unnamed = BASE_PROFILE.providers[1]!.name;
    const { container } = render(<CustodyModule summary={summaryFor()} variant="tile" />);
    expect(container.querySelectorAll("[data-custody-provider]")).toHaveLength(1);
    const holders = Array.from(container.querySelectorAll("[data-custody-unnamed-holder]"));
    expect(holders).toHaveLength(1);
    expect(holders[0]!.textContent).toContain(unnamed);
    const roster = container.querySelector("ul[aria-label='All custody providers']");
    expect(roster?.children).toHaveLength(1);
    expect(roster?.textContent).not.toContain(unnamed);
  });

  it("draws a stacked share bar when shares are disclosed, with the undisclosed share labelled", () => {
    const { container } = render(
      <CustodyModule
        summary={summaryFor({
          providers: [
            { name: "UMB Bank, N.A.", role: "bank", sharePct: 97.9 },
            { name: "DEKA Bank", role: "bank" },
          ],
          knownUnknownExposurePct: 2.1,
        })}
        variant="tile"
      />,
    );
    const bar = container.querySelector("[data-custody-share-bar]");
    expect(bar?.getAttribute("role")).toBe("img");
    expect(bar?.getAttribute("aria-label")).toContain("UMB Bank, N.A.");
    expect(Array.from(bar!.querySelectorAll("[data-segment-kind]")).map((segment) => segment.getAttribute("data-segment-kind")))
      .toEqual(["provider", "undisclosed"]);
    expect(container.querySelector("[data-legend-kind='undisclosed']")?.textContent).toContain("2.1%");
  });

  it("degrades an all-unknown structure with nobody named to the header and its provenance line", () => {
    const summary = summaryFor({
      providers: [{ name: "Reserve custodians and counterparties (not publicly identified)", role: "other" }],
      segregation: "unknown",
      bankruptcyRemoteness: "unknown",
      rehypothecation: "unknown",
      knownUnknownExposurePct: 100,
    });
    expect(isCustodyStructureUndisclosed(summary)).toBe(true);

    // The caller asks for a tile; the module still degrades to strip form.
    const { container } = render(<CustodyModule summary={summary} variant="tile" />);
    const section = container.querySelector("section#custody");
    expect(section?.getAttribute("data-evidence-module")).toBe("strip");
    expect(container.querySelector("[data-rung]")).toBeNull();
    expect(container.querySelector("[data-custody-share-bar]")).toBeNull();
    expect(container.querySelector("[data-custody-provider]")).toBeNull();
    expect(container.querySelector("[data-custody-unnamed-holder]")).toBeNull();
    expect(section?.textContent).not.toContain("not publicly identified");
    // The body is the one undisclosed line, with the provenance fold on its row.
    const line = section?.querySelector("[data-custody-undisclosed]");
    expect(line).not.toBeNull();
    const folds = Array.from(container.querySelectorAll("details"));
    expect(folds.map((fold) => fold.id)).toEqual(["custody-review-notes"]);
    expect(line?.parentElement?.contains(folds[0]!)).toBe(true);
    expect(container.textContent).toContain(BASE_PROFILE.reviewedAt);
  });

  it("keeps named custodians, without the meter, when no structure fact is established", () => {
    const { container } = render(
      <CustodyModule
        summary={summaryFor({ segregation: "unknown", bankruptcyRemoteness: "unknown", rehypothecation: "unknown" })}
        variant="tile"
        stripForm
      />,
    );
    expect(container.querySelector("[data-rung]")).toBeNull();
    expect(container.querySelectorAll("[data-custody-provider]")).toHaveLength(1);
    expect(container.querySelectorAll("[data-custody-unnamed-holder]")).toHaveLength(1);
    // A named custodian is something to show: the undisclosed line is for nobody named.
    expect(container.querySelector("[data-custody-undisclosed]")).toBeNull();
  });

  it("folds the named roster, then review notes with sources, both closed", () => {
    const { container } = render(<CustodyModule summary={summaryFor()} variant="tile" />);
    const folds = Array.from(container.querySelectorAll("details"));
    expect(folds).toHaveLength(2);
    expect(folds.every((fold) => !fold.open)).toBe(true);
    const provenance = container.querySelector("details#custody-review-notes");
    expect(provenance).toBe(folds[1]);
    expect(provenance?.querySelector("a[href='https://example.com/10k']")).not.toBeNull();
    expect(provenance?.textContent).toContain(BASE_PROFILE.uncertainty);
    expect(folds[0]!.textContent).toContain(BASE_PROFILE.providers[0]!.name);
    expect(container.textContent).toContain(BASE_PROFILE.reviewedAt);
  });

  it("renders a two-segment stepped rung for contractual-only protection instead of a continuous 50% bar", () => {
    const { container } = render(
      <CustodyModule
        summary={summaryFor({ bankruptcyRemoteness: "contractual-only" })}
        variant="tile"
        stripForm
      />,
    );
    const stepped = container.querySelector('[data-rung-stepped="2"]');
    expect(stepped).not.toBeNull();
    expect(stepped?.children).toHaveLength(2);
  });

  it("links resolved custody providers in both visible chips and the full roster while leaving unresolved and unnamed holders plain text", () => {
    const summary = projectCustodyClientSummary(
      {
        id: "test-coin",
        custodyProfile: {
          ...BASE_PROFILE,
          providers: [
            { name: "The Bank of New York Mellon (cash & Treasuries)", role: "custodian", jurisdiction: "United States", sharePct: 80 },
            { name: "Unresolved Regional Custodian", role: "bank", sharePct: 10 },
            { name: "Systemically important and other regulated banks (not individually disclosed)", role: "bank" },
          ],
        },
      } as unknown as StablecoinMeta,
      {
        resolveEntityId: (raw) => (raw.startsWith("The Bank of New York Mellon") ? "bny-mellon" : undefined),
      },
    )!;
    const { container } = render(<CustodyModule summary={summary} variant="tile" />);
    const chips = container.querySelector("ul[aria-label='Custody providers']")!;
    const chipLink = within(chips as HTMLElement).getByRole("link", { name: "The Bank of New York Mellon" });
    expect(chipLink.getAttribute("href")).toMatch(/^\/entities\/bny-mellon\/?$/);
    expect(within(chips as HTMLElement).queryByRole("link", { name: "Unresolved Regional Custodian" })).toBeNull();
    expect(chips.textContent).toContain("Unresolved Regional Custodian");

    const roster = container.querySelector("ul[aria-label='All custody providers']")!;
    const rosterLink = within(roster as HTMLElement).getByRole("link", { name: "The Bank of New York Mellon (cash & Treasuries)" });
    expect(rosterLink.getAttribute("href")).toMatch(/^\/entities\/bny-mellon\/?$/);
    expect(within(roster as HTMLElement).queryByRole("link", { name: "Unresolved Regional Custodian" })).toBeNull();

    const unnamed = container.querySelector("ul[aria-label='Custodians not publicly named']")!;
    expect(unnamed.querySelector("a")).toBeNull();
  });
});

describe("dependency context details", () => {
  it("shows scored roles independently of serial and basket graph links", () => {
    const card = makeV9Card();
    card.dependencies.roles = [{
      edgeKey: "exit-usdc", exposureKey: "exit", riskEventKey: "exit-event",
      upstreamAssetId: "usdc-circle", role: "exit-dependency", weight: 0.25,
      targetPillar: "exit",
      inheritedDimensions: ["exit"], unavailableDimensions: [], score: 84,
      boundedUnknown: false, cycleBlocked: false, evidenceRefIds: [], failureDomains: [],
      ratingStatus: "rated", partialEvidence: null, causeGapRefs: [], limitedEvidenceCauses: [],
    }];
    render(<ScoredRoleList roles={card.dependencies.roles} gradeOf={() => undefined} />);
    const roles = screen.getByRole("region", { name: "Scored dependency roles" });
    const link = within(roles).getByRole("link", { name: "USDC, Exit dependency, 25% weight, role score 84/100" });
    expect(link.getAttribute("href")).toBe("/stablecoin/usdc-circle");
    expect(roles.textContent).toContain("84/100");
  });

  it("discloses coverage shares and reasons without linking unverified identities or adding exposure", () => {
    const card = makeV9Card({ dependencyCoverage: [
      { upstreamLabel: "USDC", upstreamAssetId: "usdc-circle", share: 0.12,
        reason: "stale-evidence", sourceAsOf: "2026-08-31", identityVerified: true },
      { upstreamLabel: "Unverified bridge claim", upstreamAssetId: null, share: null,
        reason: "identity-unverified", sourceAsOf: null, identityVerified: false },
    ] });
    render(<OutsideGraphList coverage={card.dependencyCoverage!} />);
    const coverage = screen.getByRole("region", { name: "Known but not scored" });
    expect(within(coverage).getByRole("link", { name: "USDC" })).toBeTruthy();
    expect(within(coverage).queryByRole("link", { name: "Unverified bridge claim" })).toBeNull();
    expect(coverage.textContent).toContain("12%");
    expect(coverage.textContent).toContain("Evidence is out of date");
    expect(coverage.textContent).toContain("Exact claim identity unverified");
    expect(coverage.textContent).not.toContain("stale-evidence");
    expect(coverage.textContent).toContain("2026-08-31");
    expect(coverage.textContent).toContain("Share unknown");
    expect(coverage.textContent).toContain("Identity unverified");
  });

  it("states a shared reason and provenance once for its whole group, in plain words", () => {
    const row = (upstreamLabel: string, share: number, reason = "missing-reserve-composition") => ({
      upstreamLabel, upstreamAssetId: null, share, reason, sourceAsOf: "2026-09-30", identityVerified: true,
    });
    render(<OutsideGraphList coverage={[row("PAXG", 0.01313), row("ysyBOLD", 0.001), row("XAUt", 0.01597)]} />);
    const coverage = screen.getByRole("region", { name: "Known but not scored" });
    expect(within(coverage).getAllByText("Reserve composition not published")).toHaveLength(1);
    expect(within(coverage).getAllByText("Identity verified · source as of 2026-09-30")).toHaveLength(1);
    expect(coverage.textContent).not.toContain("missing-reserve-composition");
    expect(within(coverage).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["XAUt1.6%", "PAXG1.3%", "ysyBOLD0.1%"]);
  });

  it.each([
    ["missing-reserve-composition", "Reserve composition not published"],
    ["outside-active-set:usdc-circle", "Not an actively scored stablecoin"],
    ["coinId-without-depType", "Relationship type not reviewed yet"],
    ["some-future-code", "Some future code"],
  ])("humanizes the coverage reason %s", (reason, label) => {
    expect(coverageReasonLabel(reason)).toBe(label);
  });

  it.each([[0.5, "50%"], [0.01313, "1.3%"], [0.0004, "<0.1%"], [0.99999, ">99.9%"], [1, "100%"], [0, "0%"]])(
    "formats share %s as %s", (share, label) => {
      expect(formatDependencyShare(share)).toBe(label);
    },
  );

  describe("direct USD exposure availability", () => {
    const HUB = "usdc-circle";
    const edge = (from: string, to: string, kind: "serial" | "basket", weight: number | null): ReportCardsV9DependencyEdge => ({
      from, to, kind, weight, upstreamScore: 80,
      materiality: kind === "serial" ? "serial" : weight === null ? "basket-bounded-unknown" : "basket-weighted",
    });
    const cards = ["a", "b", "other", HUB].map((id) => ({ id, sharedBookId: null }));
    function renderContext(edges: ReportCardsV9DependencyEdge[], mcap: Record<string, number | null>) {
      const context = buildDetailDependencyContext(HUB, cards, edges, new Map(Object.entries(mcap)), 100);
      const { container } = render(<DependencySummary symbol="USDC" context={context} usage={[]} marketCapAsOf={100} />);
      return { context, text: container.textContent ?? "" };
    }

    it.each<{ label: string; edges: ReportCardsV9DependencyEdge[]; mcap: Record<string, number | null> }>([
      { label: "all shares unknown with known supplies", edges: [edge(HUB, "a", "basket", null), edge(HUB, "b", "basket", null)], mcap: { a: 100, b: 200 } },
      { label: "known share with missing supply plus unknown share with known supply", edges: [edge(HUB, "a", "basket", 0.5), edge(HUB, "b", "basket", null)], mcap: { a: null, b: 200 } },
      { label: "all supplies missing", edges: [edge(HUB, "a", "basket", 0.5), edge(HUB, "b", "serial", null)], mcap: {} },
      { label: "unrelated known edge and missing-endpoint edge", edges: [edge(HUB, "a", "basket", null), edge("other", "b", "basket", 0.5), edge(HUB, "missing", "basket", 0.5)], mcap: { a: 100, b: 200, missing: 300 } },
    ])("withholds a $0 total for $label", ({ edges, mcap }) => {
      const { context, text } = renderContext(edges, mcap);
      expect(context.directKnown).toBe(false);
      expect(text).toContain("Known direct exposure–Direct USD exposure unavailable");
      expect(text).not.toContain("Market caps as of");
      expect(text).not.toContain("$0");
    });

    it("keeps an observed zero share and zero supply as $0", () => {
      const { context, text } = renderContext([edge(HUB, "a", "basket", 0), edge(HUB, "b", "basket", 0.5)], { a: 100, b: 0 });
      expect(context.directKnown).toBe(true);
      expect(text).toContain("Known direct exposure$0.00Market caps as of 1970-01-01");
    });

    it("shows a positive known subtotal beside unknown contributors with its incomplete note", () => {
      const { text } = renderContext([edge(HUB, "a", "basket", 0.5), edge(HUB, "b", "basket", null)], { a: 1_000, b: 200 });
      expect(text).toMatch(/Known direct exposure\$500(\.00)?/);
      expect(text).toContain("Depend on USDC2");
      expect(text).toContain("1 link has an unknown share, so the exposure total is incomplete.");
    });

    it("counts a serial claim with a null weight as a full known share", () => {
      const { context, text } = renderContext([edge(HUB, "a", "serial", null)], { a: 300 });
      expect(context.directKnown).toBe(true);
      expect(text).toMatch(/Known direct exposure\$300(\.00)?/);
    });

    it("treats an empty context as known and collapses both directions to one sentence", () => {
      const { context, text } = renderContext([], {});
      expect(context.directKnown).toBe(true);
      expect(text).toBe("No tracked stablecoin depends on USDC, and its backing has no scored links to other stablecoins.");
    });
  });
});

function entry(id: string, edgeType: "basket" | "serial", weight: number | null, marketCap: number | null = null): PublishedCollateralUsageEntry {
  return { coin: { id, name: id, symbol: id }, edgeType, relationshipType: edgeType === "basket" ? "collateral" : "wrapper", weight, marketCap };
}

describe("CollateralUsageSection", () => {
  it("shows serial claims as wrappers without a percentage", () => {
    render(<CollateralUsageSection entries={[entry("susde-ethena", "serial", null)]} symbol="USDe" />);
    const row = screen.getByRole("link");
    expect(screen.getByText("Wrapper")).toBeTruthy();
    expect(row.getAttribute("aria-label")).toBe("susde-ethena, Wrapper, exposure unavailable");
    expect(row.textContent).not.toContain("%");
    expect(row.textContent).not.toContain("share unknown");
  });

  it.each([
    { relationshipType: "mechanism", label: "Mechanism" },
    { relationshipType: "serial-claim", label: "Serial claim" },
  ] as const)("labels $label distinctly without implying a percentage", ({ relationshipType, label }) => {
    render(<CollateralUsageSection entries={[{
      ...entry("susdc-spark", "serial", null), relationshipType,
    }]} symbol="USDS" />);
    const row = screen.getByRole("link", { name: `susdc-spark, ${label}, exposure unavailable` });
    expect(screen.getByText(label)).toBeTruthy();
    expect(row.textContent).not.toContain("Wrapper");
    expect(row.textContent).not.toContain("%");
  });

  it("labels an impossible zero basket share as unavailable without dropping the dependent", () => {
    render(<CollateralUsageSection entries={[entry("zero", "basket", 0, 100)]} symbol="USDC" />);
    expect(screen.getByRole("link", { name: "zero, Collateral, share n/a, exposure unavailable" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Used by 1" })).toBeTruthy();
    expect(screen.queryByText("0%")).toBeNull();
    expect(screen.queryByText("0.0%")).toBeNull();
    expect(screen.queryByText("<1%")).toBeNull();
  });

  it("preserves tiny positive and unknown basket shares", () => {
    render(<CollateralUsageSection entries={[
      entry("tiny", "basket", 0.0001), entry("unknown", "basket", null),
    ]} symbol="USDC" />);
    expect(screen.getByRole("link", { name: /^tiny, Collateral, <0\.1% of backing/ })).toBeTruthy();
    expect(screen.getByRole("link", { name: /^unknown, Collateral, share unknown/ })).toBeTruthy();
    expect(screen.queryByText("0%")).toBeNull();
  });

  it("ranks dependents by known exposure, scales bars to the largest, and dashes unknown rows", () => {
    const { container } = render(<CollateralUsageSection entries={[
      entry("small", "basket", 0.5, 100),
      entry("unknown", "basket", 0.9, null),
      entry("wrapper", "serial", null, 400),
      entry("half", "basket", 0.25, 800),
    ]} symbol="USDC" />);
    expect(screen.getAllByRole("link").map((row) => row.getAttribute("aria-label"))).toEqual([
      "wrapper, Wrapper, $400 known exposure",
      "half, Collateral, 25% of backing, $200 known exposure",
      "small, Collateral, 50% of backing, $50 known exposure",
      "unknown, Collateral, 90% of backing, exposure unavailable",
    ]);
    const fills = [...container.querySelectorAll<HTMLElement>("a span[aria-hidden] > span")].map((bar) => bar.style.width);
    expect(fills).toEqual(["100%", "50%", "12.5%"]);
    expect(container.querySelectorAll("a span.border-dashed")).toHaveLength(1);
  });

  it("caps the list at eight rows behind a Show all toggle", () => {
    render(<CollateralUsageSection entries={Array.from({ length: 10 }, (_, index) => entry(`coin-${index}`, "basket", 0.1, index + 1))} symbol="USDC" />);
    expect(screen.getAllByRole("link")).toHaveLength(8);
    fireEvent.click(screen.getByRole("button", { name: "Show all 10 dependents" }));
    expect(screen.getAllByRole("link")).toHaveLength(10);
  });
});
