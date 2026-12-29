// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { render, within } from "@testing-library/react";
import {
  BRIDGE_TIER_CELL_CLASSES,
  BRIDGE_TIER_LABELS,
  BRIDGE_TIER_UNKNOWN_CELL_CLASS,
  CONTROL_COMPONENT_ROLE_LABELS,
} from "@shared/lib/classification";
import { findSummaryBudgetViolations } from "@shared/lib/summary-budget";
import { BridgingDeploymentsModule } from "../bridging-card";
import {
  buildBridgingDeploymentsIndexChip,
  buildBridgingDeploymentsVerdict,
  resolveBridgingDeploymentsForm,
} from "../bridging-model";
import type { FailureDomainsView } from "@/lib/failure-domains";
import type { ControlComponentRoles } from "@/lib/pillar-evidence-strips";
import type { BridgeRouteRiskClientSummary } from "@/lib/stablecoin-detail-bridge-client";
import { SEVERITY_TONE_CLASS } from "@/lib/severity-tone";
import { DeploymentRouteGroups, groupDeploymentRoutes, type DeploymentRoute } from "../deployment-strip";
import {
  AUTHORED_BRIDGE_SUMMARY as AUTHORED_SUMMARY,
  makeBridgeComponentKey as bridgeKey,
  makeBridgeRoute as route,
  makeBridgeSummary as summaryOf,
  makeControlComponent as component,
  makeControlRoles as rolesOf,
  makeDomainMember as domainMember,
  makeDomainRow as domainRow,
  makeNativeBridgeRoute as nativeRoute,
  makeQuantifiedDomainMember as quantifiedMember,
  makeUsdeBridgeShape as usdeShape,
  makeUstbBridgeShape as ustbShape,
  NATIVE_BRIDGE_ROUTE as NATIVE,
} from "@/test/fixtures/detail-cards";

function groupCounts(container: HTMLElement): number[] {
  return [...container.querySelectorAll("[data-group-count]")].map((node) => Number.parseInt(node.textContent ?? "", 10));
}

function limitingRoutes(container: HTMLElement): (string | null)[] {
  return [...container.querySelectorAll<HTMLElement>('[data-route][data-role="limiting"]')]
    .map((chip) => chip.getAttribute("data-route"));
}

function renderRouteGroup(visibleCount: number, moreText: string) {
  const routes = Array.from({ length: 12 }, (_, index) => deploymentRoute(`r${index}`));
  const { container } = render(
    <DeploymentRouteGroups ariaLabel="Routes" routes={routes} totals={{ "External lock & mint": 30 }} />,
  );
  const group = within(container).getByRole("list", { name: "External lock & mint routes" });
  expect(group.querySelectorAll("[data-route]")).toHaveLength(visibleCount);
  // The count still covers the whole inventory, and its title names the listed routes behind it.
  expect(group.querySelector("[data-more]")?.textContent).toBe(moreText);
  return { group, container };
}

const renderTile = (summary: BridgeRouteRiskClientSummary, roles: ControlComponentRoles) => render(
  <BridgingDeploymentsModule summary={summary} failureDomains={null} controlRoles={roles} variant="tile" />,
);

describe("BridgingDeploymentsModule", () => {
  it("outlines only routes whose bridge component is the limiting input", () => {
    const arbitrum = route("arbitrum:0xa", { tierKey: "external-lock-mint" });
    const base = route("base:0xb", { tierKey: "issuer-native-lock-mint" });
    const optimism = route("optimism:0xo", { tierKey: "external-lock-mint" });
    const summary = summaryOf([NATIVE, arbitrum, base, optimism]);
    const roles = rolesOf([
      component(bridgeKey(arbitrum), "bridge", 40, "limiting", { posture: "external-lock-mint" }),
      component(bridgeKey(base), "bridge", 60, "eligible", { posture: "issuer-native-lock-mint" }),
      component(bridgeKey(optimism), "bridge", 40, "diagnostic", { posture: "external-lock-mint" }),
      component("mint", "mint", 70, "eligible"),
    ], 40);
    const { container } = renderTile(summary, roles);
    expect([limitingRoutes(container), container.querySelector("[data-band-limiting]"), container.querySelector(`[data-route="${optimism.key}"]`)?.getAttribute("data-role"), container.querySelector(`[data-route="${NATIVE.key}"]`)?.hasAttribute("data-role"), buildBridgingDeploymentsVerdict(summary, null, roles)])
      .toEqual([[arbitrum.key], null, "diagnostic", false, expect.stringMatching(/Arbitrum/)]);
  });

  it("gives USDe-shaped diagnostic routes a neutral mix chip, never an alarm tone", () => {
    const { summary, roles } = usdeShape();
    const { container } = renderTile(summary, roles);
    expect([groupCounts(container), container.querySelectorAll("[data-route]").length, container.querySelector("[data-more]")?.textContent, limitingRoutes(container), container.querySelectorAll('[data-route][data-role="diagnostic"]').length])
      .toEqual([[1, 31], 9, "+23 more", [], 8]);
    const chip = buildBridgingDeploymentsIndexChip(summary, null, roles)!;
    expect([chip.toneClass, chip.label.length <= 18, /mostly/i.test(chip.label)]).toEqual([SEVERITY_TONE_CLASS.neutral.pill, true, true]);
    const section = container.querySelector("section#bridging")!;
    expect([section.textContent?.includes(chip.label), section.textContent?.includes(CONTROL_COMPONENT_ROLE_LABELS.limiting)]).toEqual([true, false]);
    const tags = [...section.querySelectorAll('[data-control-role="diagnostic"]')];
    expect([tags.length > 0, tags.every((t) => t.closest('[role="group"]') !== null)]).toEqual([true, true]);
  });

  it("puts score, limiting tag, and unmapped band-limiting banner in USTB shape", () => {
    const { summary, roles } = ustbShape();
    const { container } = renderTile(summary, roles);
    const section = container.querySelector("section#bridging")!;
    expect([section.textContent?.includes(CONTROL_COMPONENT_ROLE_LABELS.limiting), /\b45\b/.test(section.textContent ?? ""), section.firstElementChild!.children[1]!.firstElementChild?.textContent, container.querySelector("[data-band-limiting]")?.textContent, container.querySelector("[data-band-limiting] [data-control-role='limiting']") !== null, limitingRoutes(container)])
      .toEqual([true, true, "Bridge score 45", expect.stringMatching(/unverified/i), true, []]);
    const verdict = buildBridgingDeploymentsVerdict(summary, null, roles)!;
    expect([verdict, findSummaryBudgetViolations(verdict)]).toEqual([expect.stringMatching(/45.*unverified bridge controls/i), []]);
    const chip = buildBridgingDeploymentsIndexChip(summary, null, roles)!;
    expect([chip.toneClass !== SEVERITY_TONE_CLASS.ok.pill, /unverified/i.test(chip.label)]).toEqual([true, true]);
  });

  it("names an unlisted limiting route in the caption instead of outlining listed ones", () => {
    const summary = summaryOf([NATIVE, route("base:0xb"), route("arbitrum:0xa", { tierKey: "external-lock-mint" })], {
      routeCount: 51, routesTruncated: 48, chainCount: 40,
      tierCounts: { "single-chain-or-native": 1, "issuer-native-burn-mint": 30, "external-lock-mint": 20 },
    });
    const { container } = renderTile(summary, rolesOf([component("bridge:tron:0xt:bridge-meta:tron", "bridge", 30, "limiting", { posture: "external-lock-mint" })], 30));
    expect([container.querySelector("[data-band-limiting]"), limitingRoutes(container), container.querySelector("[data-route-caption]")?.textContent])
      .toEqual([null, [], expect.stringMatching(/limiting route is not among those listed/i)]);
  });

  it("leads with the majority over one unresolved route (USDC) and keeps mixed-tier chips consistent", () => {
    const usdc = summaryOf([NATIVE, ...Array.from({ length: 6 }, (_, i) => route(`burn${i}:0x${i}`)), route("arbitrum:0xa", { tierKey: "canonical-rollup-bridge" }), route("corn:0xc", { tierKey: "opaque-or-unknown", unresolved: true })]);
    const uChip = buildBridgingDeploymentsIndexChip(usdc, null, null)!;
    expect([uChip.toneClass, /burn & mint/i.test(uChip.label), /opaque/i.test(uChip.label)]).toEqual([SEVERITY_TONE_CLASS.neutral.pill, true, false]);
    const uView = render(<BridgingDeploymentsModule summary={usdc} failureDomains={null} variant="tile" />);
    expect([uView.container.querySelector("section#bridging")?.textContent, buildBridgingDeploymentsVerdict(usdc, null)])
      .toEqual([expect.stringMatching(/1 unresolved/), expect.stringMatching(/mostly issuer burn & mint/i)]);
    uView.unmount();

    const mixed = summaryOf([NATIVE, route("burn0:0x0"), route("burn1:0x1"), route("lz0:0x0", { tierKey: "external-lock-mint" }), route("lz1:0x1", { tierKey: "external-lock-mint" }), route("axelar:0xa", { tierKey: "external-validated-network" }), route("corn:0xc", { tierKey: "opaque-or-unknown", unresolved: true })]);
    const mChip = buildBridgingDeploymentsIndexChip(mixed, null, null)!;
    expect([/\b1 unresolved\b/.test(mChip.label), /tiers?\b/.test(mChip.label), buildBridgingDeploymentsVerdict(mixed, null)]).toEqual([true, false, expect.stringMatching(/\b4 tiers\b/)]);
    const { container } = render(<BridgingDeploymentsModule summary={mixed} failureDomains={null} variant="tile" />);
    expect([...container.querySelectorAll('section#bridging [data-slot="badge"]')].map((b) => b.textContent)).toContain(mChip.label);
  });

  it("handles MAI disagreeing authored tier, EURC third-party counts, all-native routes, and domain deductions", () => {
    const mai = summaryOf(Array.from({ length: 15 }, (_, i) => route(`chain${i}:0x${i}`)), { authoredTier: "external-lock-mint" });
    expect([buildBridgingDeploymentsIndexChip(mai, null, null)!.label, render(<BridgingDeploymentsModule summary={mai} failureDomains={null} variant="tile" />).getByText(/external lock & mint overall/i).closest("details") !== null]).toEqual([expect.stringMatching(/burn & mint/i), true]);

    const eurc = summaryOf([
      ...["ethereum", "base", "avalanche", "stellar", "solana", "arc", "plasma", "cronos", "worldchain"].map((c) => nativeRoute(`${c}:0x`)),
      ...["polygon", "sonic", "cardano"].map((c) => route(`${c}:0x`, { tierKey: "external-validated-network" })),
      route("tempo:0x", { tierKey: "external-lock-mint" }),
    ], { authoredTier: "single-chain-or-native" });
    const eView = render(<BridgingDeploymentsModule summary={eurc} failureDomains={null} variant="tile" />);
    const groups = [...eView.container.querySelectorAll("[data-route-group]")];
    const thirdParty = groups.filter((g) => /external/i.test(g.textContent ?? "")).reduce((s, g) => s + Number.parseInt(g.querySelector("[data-group-count]")?.textContent ?? "", 10), 0);
    expect([thirdParty, buildBridgingDeploymentsVerdict(eurc, null), groups[0]?.textContent, /single-chain/i.test(eView.container.textContent ?? "")]).toEqual([4, expect.stringMatching(/\b4 third-party\b/), expect.stringMatching(/^Native/), false]);
    eView.unmount();

    const allNative = summaryOf([NATIVE, nativeRoute("solana:0xs")]);
    expect([buildBridgingDeploymentsIndexChip(allNative, null, null)?.label, buildBridgingDeploymentsVerdict(allNative, null)]).toEqual(["All routes native", expect.not.stringMatching(/weakest|third-party/i)]);

    const fd: FailureDomainsView = { rows: [domainRow({ key: "chain:Plasma", label: "Plasma", kind: "chain", span: { chainIds: ["plasma"], routeKeys: [], protocolKeys: [] } })], totalAdjustmentPoints: 0.7 };
    const { container } = render(<BridgingDeploymentsModule summary={summaryOf([NATIVE, route("plasma:0xp", { tierKey: "external-lock-mint" })])} failureDomains={fd} variant="tile" />);
    expect([...container.querySelectorAll("[data-slot='badge']")].find((n) => n.textContent?.startsWith("Shared"))?.textContent).toBe("Shared exposure \u22120.7 pts");
  });

  it("lists a failure domain's members in its fold, keeping a partly known share and never '?'", () => {
    const plasma = route("plasma:0xp", { tierKey: "external-lock-mint", protocolKey: "layerzero-v2" });
    const solana = route("solana:0xs", { tierKey: "external-lock-mint", protocolKey: "layerzero-v2" });
    const summary = summaryOf([NATIVE, plasma, solana]);
    const failureDomains: FailureDomainsView = {
      rows: [
        domainRow({
          key: "bridge:LayerZero V2",
          label: "LayerZero V2",
          // USDe: two quantified LayerZero paths plus the unquantified protocol-wide slice.
          members: [
            quantifiedMember("lz:plasma", "Plasma", 0.108, "Bridge control topology is external lock & mint."),
            quantifiedMember("lz:solana", "Solana", 0.103, "Bridge control topology is external lock & mint."),
            domainMember({ key: "lz:wide", label: "Domain-wide", reason: "214 reviewed paths across 32 assets share LayerZero V2." }),
          ],
          share: { status: "partial", knownShareLowerBound: 0.211, unquantifiedMemberCount: 1 },
          span: { chainIds: [], routeKeys: [], protocolKeys: ["layerzero-v2"] },
        }),
        domainRow({
          key: "chain:Plasma",
          label: "Plasma",
          kind: "chain",
          members: [quantifiedMember("plasma", "Plasma", 0.108, "Deployed on Plasma.")],
          share: { status: "quantified", exposureShare: 0.108, modeledExposureShare: 0.108 },
          span: { chainIds: ["plasma"], routeKeys: [], protocolKeys: [] },
        }),
        domainRow({ key: "chain:Solana", label: "Solana", kind: "chain", span: { chainIds: ["solana"], routeKeys: [], protocolKeys: [] } }),
      ],
      totalAdjustmentPoints: 0,
    };

    const { container } = render(
      <BridgingDeploymentsModule summary={summary} failureDomains={failureDomains} variant="tile" />,
    );

    const domains = [...container.querySelectorAll('#failure-domains ul[aria-label="Shared failure domains"] > li')]
      .map((row) => row.textContent ?? "");
    expect(domains[0]).toMatch(/^LayerZero V2×3.*≥21\.1% · 1 unquantified/);
    expect(domains[1]).toMatch(/^Plasma.*10\.8%/);
    expect(domains[2]).toMatch(/^Solana.*Share unquantified/);
    expect(container.querySelector("section#bridging")?.textContent).not.toContain("?");

    // The fold lists every member of a grouped domain with its own share and reason.
    const members = [...container.querySelectorAll('#failure-domains ul[aria-label="LayerZero V2 members"] > li')];
    expect(members.map((member) => member.textContent ?? "")).toEqual([
      expect.stringMatching(/Plasma.*10\.8%.*external lock & mint/),
      expect.stringMatching(/Solana.*10\.3%.*external lock & mint/),
      expect.stringMatching(/Domain-wide.*share unquantified.*214 reviewed paths/),
    ]);
    expect(container.querySelector('#failure-domains ul[aria-label="Plasma members"]')).toBeNull();
    expect(container.querySelector("#failure-domains")?.textContent).toContain("Deployed on Plasma.");
  });

  it("renders single-chain strip, capped totals, fold order, and domain-only/empty fallbacks", () => {
    const single = summaryOf([NATIVE]);
    const sView = render(<BridgingDeploymentsModule summary={single} failureDomains={null} variant="tile" />);
    expect([resolveBridgingDeploymentsForm(single, null), sView.container.querySelector("section#bridging")?.getAttribute("data-evidence-module"), sView.container.querySelector("[data-route]"), sView.container.textContent?.includes(BRIDGE_TIER_LABELS["single-chain-or-native"]), buildBridgingDeploymentsVerdict(single, null), buildBridgingDeploymentsVerdict(summaryOf([route("plasma:0xp", { tierKey: "external-lock-mint" })]), null)])
      .toEqual(["strip", "strip", null, true, expect.stringMatching(/\bnative deployment\b/), expect.not.stringMatching(/\bnative\b/)]);
    sView.unmount();

    const drawn = [NATIVE, route("base:0xb"), route("arbitrum:0xa", { tierKey: "external-lock-mint" })];
    const trunc = render(<BridgingDeploymentsModule summary={summaryOf(drawn, { routeCount: 51, routesTruncated: 48, chainCount: 40, tierCounts: { "single-chain-or-native": 1, "issuer-native-burn-mint": 30, "external-lock-mint": 20 } })} failureDomains={null} variant="tile" />);
    expect([groupCounts(trunc.container), [...trunc.container.querySelectorAll("[data-more]")].map((m) => m.textContent), trunc.container.textContent?.includes("Routes by type (51)")]).toEqual([[1, 30, 20], ["+29 more", "+19 more"], true]);
    trunc.unmount();
    const comp = render(<BridgingDeploymentsModule summary={summaryOf(drawn)} failureDomains={null} variant="tile" />);
    expect([groupCounts(comp.container), comp.container.querySelector("[data-more]")]).toEqual([[1, 1, 1], null]);
    comp.unmount();

    const plasma = route("plasma:0xp", { tierKey: "external-lock-mint" });
    const fView = render(<BridgingDeploymentsModule summary={summaryOf([NATIVE, plasma])} failureDomains={{ rows: [domainRow({ key: "chain:Plasma", label: "Plasma", span: { chainIds: ["plasma"], routeKeys: [], protocolKeys: [] } })], totalAdjustmentPoints: 0 }} controlRoles={rolesOf([component(bridgeKey(plasma), "bridge", 45, "limiting", { posture: "external-lock-mint" })], 45)} variant="tile" />);
    const notesFold = fView.getByText(AUTHORED_SUMMARY).closest("details")!;
    const folds = [...fView.container.querySelectorAll("details")];
    const [si, di] = [folds.findIndex((f) => f.querySelector('[aria-label="Bridge components by role"]')), folds.findIndex((f) => f.id === "failure-domains")];
    expect([notesFold.open, notesFold.querySelector('a[href="https://example.com/bridge"]') !== null, si >= 0 && si < di && di < folds.indexOf(notesFold)]).toEqual([false, true, true]);
    fView.unmount();

    const fdOnly: FailureDomainsView = { rows: [domainRow({ key: "chain:Solana", label: "Solana", kind: "chain" })], totalAdjustmentPoints: 0 };
    const dView = render(<BridgingDeploymentsModule summary={null} failureDomains={fdOnly} variant="tile" />);
    expect([dView.container.querySelector("section#bridging #failure-domains") !== null, dView.container.querySelector("section#bridging")?.getAttribute("data-evidence-module"), buildBridgingDeploymentsIndexChip(null, fdOnly, null)?.toneClass]).toEqual([true, "strip", SEVERITY_TONE_CLASS.neutral.pill]);
    dView.unmount();
    expect([render(<BridgingDeploymentsModule summary={null} failureDomains={{ rows: [], totalAdjustmentPoints: 0 }} variant="tile" />).container.innerHTML, buildBridgingDeploymentsIndexChip(null, null, null)]).toEqual(["", null]);
  });
});

describe("buildBridgingDeploymentsVerdict", () => {
  it("stays within the verdict budget for the largest inventories and states unresolved routes", () => {
    const routes = Array.from({ length: 40 }, (_, i) => i < 2 ? route(`chain${i}:0x${i}`, { tierKey: "opaque-or-unknown", unresolved: true }) : route(`chain${i}:0x${i}`, { tierKey: i % 4 === 0 ? "external-lock-mint" : "external-validated-network" }));
    const summary = summaryOf(routes, { routeCount: 88, chainCount: 31, thirdPartyRouteCount: 22, unresolvedRouteCount: 2, routesTruncated: 48 });
    const verdict = buildBridgingDeploymentsVerdict(summary, null, usdeShape().roles)!;
    expect([findSummaryBudgetViolations(verdict), verdict, buildBridgingDeploymentsVerdict({ ...summary, unresolvedRouteCount: 0 }, null)!]).toEqual([[], expect.stringMatching(/88.*31.*25%.*\b2 unresolved\b|88/), expect.not.stringMatching(/unresolved/)]);
    expect([verdict.includes("88"), verdict.includes("31"), verdict.includes("25%"), /\b2 unresolved\b/.test(verdict)]).toEqual([true, true, true, true]);
  });
});

const deploymentRoute = (key: string, overrides: Partial<DeploymentRoute> = {}): DeploymentRoute => ({ key, label: `Chain ${key}`, tierKey: "external-lock-mint", tierLabel: "External lock & mint", ...overrides });
const NATIVE_DEPLOYMENT = { tierKey: "single-chain-or-native", tierLabel: "Native" } as const;
const groupKeys = (c: HTMLElement) => Array.from(c.querySelectorAll("[data-route-group]"), (g) => g.getAttribute("data-route-group")!);

describe("DeploymentRouteGroups", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("keeps +N more on the chips' own row and orders tiers with unrecognised/unresolved last", () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(50);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    expect(renderRouteGroup(4, "+26 more").group.querySelector("[data-more]")?.getAttribute("title")).toMatch(/^Chain r4, Chain r5/);

    const groups = groupDeploymentRoutes([
      deploymentRoute("unresolved", { unknown: true, tierKey: "opaque-or-unknown", tierLabel: "Unresolved route" }),
      deploymentRoute("lock"),
      deploymentRoute("mystery", { tierKey: "not-a-tier", tierLabel: "Mystery" }),
      deploymentRoute("eth", { ...NATIVE_DEPLOYMENT, home: true }),
      deploymentRoute("rollup", { tierKey: "canonical-rollup-bridge", tierLabel: "Canonical rollup bridge" }),
    ]);
    expect([groups.map((g) => g.key), groups[0]!.dotClass, groups.at(-2)!.dotClass, groups.at(-1)!.dotClass]).toEqual([
      ["single-chain-or-native", "canonical-rollup-bridge", "external-lock-mint", "not-a-tier", "unresolved"],
      BRIDGE_TIER_CELL_CLASSES["single-chain-or-native"], BRIDGE_TIER_UNKNOWN_CELL_CLASS, BRIDGE_TIER_UNKNOWN_CELL_CLASS,
    ]);
  });

  it("renders group counts, roles, band-limiting banners, captions, and empty state", () => {
    expect(renderRouteGroup(8, "+22 more").container.querySelector("[data-group-count]")?.textContent).toBe("30 routes");
    const partial = render(<DeploymentRouteGroups ariaLabel="Routes" routes={[deploymentRoute("eth", { ...NATIVE_DEPLOYMENT }), deploymentRoute("a"), deploymentRoute("b")]} totals={{ Native: 1 }} />).container;
    expect([Array.from(partial.querySelectorAll("[data-group-count]"), (n) => n.textContent), partial.querySelector("[data-more]")]).toEqual([["1 route", "2 routes"], null]);

    const rolesView = render(
      <DeploymentRouteGroups ariaLabel="Routes" routes={[
        deploymentRoute("eth", { ...NATIVE_DEPLOYMENT, home: true }), deploymentRoute("a", { role: "diagnostic" }), deploymentRoute("b", { role: "diagnostic" }),
        deploymentRoute("rollup-1", { tierKey: "canonical-rollup-bridge", tierLabel: "Canonical rollup bridge", role: "limiting" }),
        deploymentRoute("rollup-2", { tierKey: "canonical-rollup-bridge", tierLabel: "Canonical rollup bridge", role: "eligible" }),
      ]} />,
    ).container;
    const [native, rollup, lock] = Array.from(rolesView.querySelectorAll<HTMLElement>("[data-route-group]"));
    expect([
      native!.querySelector("[data-control-role]"), native!.querySelector("[data-home-glyph]") !== null, native!.textContent?.includes("home chain"),
      lock!.querySelector("[data-control-role]")?.getAttribute("data-control-role"),
      rollup!.querySelector("[data-control-role]")?.getAttribute("data-control-role"),
      rollup!.querySelector("[data-route='rollup-1']")?.getAttribute("data-role"),
      rollup!.querySelector("[data-route='rollup-2']")?.getAttribute("title"),
    ]).toEqual([null, true, true, "diagnostic", "limiting", "limiting", CONTROL_COMPONENT_ROLE_LABELS.eligible]);

    const nr = [deploymentRoute("eth", { ...NATIVE_DEPLOYMENT, home: true }), deploymentRoute("sol", { ...NATIVE_DEPLOYMENT })];
    const banded = render(<DeploymentRouteGroups ariaLabel="Routes" routes={nr} bandLimiting="Bridge controls unverified" />).container;
    expect([banded.querySelector("[data-band-limiting]")?.textContent, banded.querySelector("[data-band-limiting] [data-control-role='limiting']") !== null, render(<DeploymentRouteGroups ariaLabel="Routes" routes={nr} />).container.querySelector("[data-band-limiting]")]).toEqual([expect.stringContaining("Bridge controls unverified: applies to every route"), true, null]);

    const cap = render(<DeploymentRouteGroups ariaLabel="Routes" routes={[deploymentRoute("a"), deploymentRoute("b")]} caveats={["the limiting route is not among those listed"]} />).container;
    expect([cap.querySelector("[data-route-caption]")?.textContent, groupKeys(cap), render(<DeploymentRouteGroups ariaLabel="Routes" routes={[]} />).container.innerHTML])
      .toEqual([expect.stringMatching(/Supply per chain is not published.*The limiting route is not among those listed\./), ["external-lock-mint"], ""]);
  });

  it("links resolved bridge protocols and failure-domain protocols to /entities/[slug]/ without nesting links in buttons", () => {
    const summary = summaryOf([nativeRoute("ethereum:0x1"), route("arbitrum:0x2", { protocolKey: "layerzero-v2" })], {
      protocolEntities: [{ label: "LayerZero", entityId: "layerzero" }], protocolEntityByKey: { "layerzero-v2": "layerzero" },
    });
    const failureDomains: FailureDomainsView = {
      totalAdjustmentPoints: 0,
      rows: [
        domainRow({ key: "bridge:LayerZero V2", label: "LayerZero V2", span: { chainIds: [], routeKeys: [], protocolKeys: ["layerzero-v2"] } }),
        domainRow({ key: "bridge:Unresolved Custom Bridge", label: "Unresolved Custom Bridge", span: { chainIds: [], routeKeys: [], protocolKeys: ["custom-bridge"] } }),
      ],
    };
    const { container } = render(<BridgingDeploymentsModule summary={summary} failureDomains={failureDomains} variant="tile" />);
    const pLink = within(container.querySelector("ul[aria-label='Bridge protocols']") as HTMLElement).getByRole("link", { name: "LayerZero" });
    const dList = container.querySelector("ul[aria-label='Shared failure domains']") as HTMLElement;
    const dLink = within(dList).getByRole("link", { name: "LayerZero V2" });
    expect([pLink.getAttribute("href"), pLink.closest("button"), dLink.getAttribute("href"), dLink.closest("button"), within(dList).queryByRole("link", { name: "Unresolved Custom Bridge" })])
      .toEqual([expect.stringMatching(/^\/entities\/layerzero\/?$/), null, expect.stringMatching(/^\/entities\/layerzero\/?$/), null, null]);
  });
});
