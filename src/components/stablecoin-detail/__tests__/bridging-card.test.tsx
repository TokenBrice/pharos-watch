// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { render, within } from "@testing-library/react";
import {
  BRIDGE_THIRD_PARTY_TIERS,
  BRIDGE_TIER_CELL_CLASSES,
  BRIDGE_TIER_LABELS,
  BRIDGE_TIER_POLICY_ORDER,
  BRIDGE_TIER_UNKNOWN_CELL_CLASS,
  CONTROL_COMPONENT_ROLE_LABELS,
  getBridgeTierLabel,
} from "@shared/lib/classification";
import type { BridgeRouteRiskTier } from "@shared/types/bridge-risk";
import { findSummaryBudgetViolations } from "@shared/lib/summary-budget";
import {
  BridgingDeploymentsModule,
  buildBridgingDeploymentsIndexChip,
  buildBridgingDeploymentsVerdict,
  resolveBridgingDeploymentsForm,
} from "../bridging-card";
import type { FailureDomainMember, FailureDomainRow, FailureDomainsView } from "@/lib/failure-domains";
import type { ControlComponentRoles, ControlStripComponent } from "@/lib/pillar-evidence-strips";
import { SEVERITY_TONE_CLASS } from "@/lib/severity-tone";
import type { BridgeRouteRiskClientSummary, BridgeRouteWireRow } from "@/lib/stablecoin-detail-bridge-client";
import { DeploymentRouteGroups, groupDeploymentRoutes, type DeploymentRoute } from "../deployment-strip";

const AUTHORED_SUMMARY = "Reviewer narrative about the route inventory.";

/** A bridged route as projected; the key prefix is its chain. */
function route(key: string, overrides: Partial<BridgeRouteWireRow> = {}): BridgeRouteWireRow {
  return { key, tierKey: "issuer-native-burn-mint", bridged: true, ...overrides };
}

function nativeRoute(key: string): BridgeRouteWireRow {
  return { key, tierKey: "single-chain-or-native" };
}

/** Mirrors `projectBridgeRouteRiskClientSummary`: counts and labels come from the same routes. */
function summaryOf(
  rows: BridgeRouteWireRow[],
  overrides: Partial<BridgeRouteRiskClientSummary> = {},
): BridgeRouteRiskClientSummary {
  const chainCount = overrides.chainCount ?? new Set(rows.map((row) => row.key.split(":")[0])).size;
  const reviewed = rows.filter((row) => !row.unresolved);
  const tierCounts: Partial<Record<BridgeRouteRiskTier, number>> = {};
  for (const row of reviewed) tierCounts[row.tierKey] = (tierCounts[row.tierKey] ?? 0) + 1;
  const weakest = BRIDGE_TIER_POLICY_ORDER.filter((tier) => (tierCounts[tier] ?? 0) > 0).at(-1) ?? null;
  const authoredTier = overrides.authoredTier ?? weakest ?? "single-chain-or-native";
  return {
    authoredTier,
    authoredTierLabel: getBridgeTierLabel(authoredTier, chainCount),
    weakestRouteTier: weakest,
    summary: AUTHORED_SUMMARY,
    reviewedAt: "2026-09-04",
    confidence: "verified",
    confidenceLabel: "Verified",
    routeCount: rows.length,
    unresolvedRouteCount: rows.length - reviewed.length,
    chainCount,
    thirdPartyRouteCount: reviewed.filter((row) => BRIDGE_THIRD_PARTY_TIERS[row.tierKey]).length,
    tierCounts,
    homeChainId: "ethereum",
    routes: rows,
    routesTruncated: 0,
    sources: [{ label: "Issuer bridge docs", url: "https://example.com/bridge" }],
    ...overrides,
  };
}

function bridgeKey(row: BridgeRouteWireRow): string {
  return `bridge:${row.key}:bridge-meta:fixture`;
}

function component(
  key: string,
  kind: ControlStripComponent["kind"],
  score: number | null,
  role: ControlStripComponent["role"],
  overrides: Partial<ControlStripComponent> = {},
): ControlStripComponent {
  return { key, label: key, kind, score, posture: "reviewed", postureLabel: "Reviewed", role, tone: "neutral", ...overrides };
}

function rolesOf(components: ControlStripComponent[], minimum: number | null): ControlComponentRoles {
  return { minimum, evaluatedScore: minimum, adjusted: false, components };
}

function domainMember(overrides: Partial<FailureDomainMember> & Pick<FailureDomainMember, "key" | "label">): FailureDomainMember {
  return {
    exposureShare: null,
    modeledExposureShare: null,
    adjustmentPoints: null,
    resolved: false,
    reason: "Shared messaging layer.",
    ...overrides,
  };
}

function quantifiedMember(key: string, label: string, share: number, reason: string): FailureDomainMember {
  return domainMember({ key, label, exposureShare: share, modeledExposureShare: share, adjustmentPoints: 0, resolved: true, reason });
}

/** Defaults to one unquantified member; quantified rows pass their members and share summary. */
function domainRow(overrides: Partial<FailureDomainRow> & Pick<FailureDomainRow, "key" | "label">): FailureDomainRow {
  return {
    kind: "bridge",
    members: [domainMember({ key: `${overrides.key}:member`, label: "Domain-wide" })],
    share: { status: "unquantified", unquantifiedMemberCount: 1 },
    adjustmentPoints: 0,
    span: { chainIds: [], routeKeys: [], protocolKeys: [] },
    ...overrides,
  };
}

/** Each route group's count ("30 routes"), in group order. */
function groupCounts(container: HTMLElement): number[] {
  return [...container.querySelectorAll("[data-group-count]")].map((node) => Number.parseInt(node.textContent ?? "", 10));
}

function limitingRoutes(container: HTMLElement): (string | null)[] {
  return [...container.querySelectorAll<HTMLElement>('[data-route][data-role="limiting"]')]
    .map((chip) => chip.getAttribute("data-route"));
}

const NATIVE = nativeRoute("ethereum:0xe");

/** USDe shape: a native home chain and 31 OFT routes whose bridge components sit outside the eligible set. */
function usdeShape() {
  const oft = Array.from({ length: 31 }, (_, index) =>
    route(`chain${index}:0x${index}`, { tierKey: "external-lock-mint" }),
  );
  const summary = summaryOf([NATIVE, ...oft]);
  const roles = rolesOf([
    component("oracle", "oracle", 45, "limiting"),
    component("mint", "mint", 68, "eligible"),
    ...oft.map((row) => component(bridgeKey(row), "bridge", 45, "diagnostic", { posture: "external-lock-mint" })),
  ], 45);
  return { summary, roles };
}

/** USTB shape: native routes plus the engine's unbound `bridge:unverified` fallback at the Control minimum. */
function ustbShape() {
  const summary = summaryOf([
    NATIVE,
    nativeRoute("solana:0xs"),
    route("plume:0xp"),
  ]);
  const roles = rolesOf([
    component("bridge:unverified", "bridge", 45, "limiting", {
      label: "Unverified bridge controls",
      posture: "opaque-or-unknown",
      tone: "warn",
    }),
    component("mint", "mint", 80, "eligible"),
  ], 45);
  return { summary, roles };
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

    // Arbitrum and Optimism share a group with different roles, so each chip carries its own.
    expect(limitingRoutes(container)).toEqual([arbitrum.key]);
    expect(container.querySelector("[data-band-limiting]")).toBeNull();
    expect(container.querySelector(`[data-route="${optimism.key}"]`)?.getAttribute("data-role")).toBe("diagnostic");
    expect(container.querySelector(`[data-route="${NATIVE.key}"]`)?.hasAttribute("data-role")).toBe(false);
    expect(buildBridgingDeploymentsVerdict(summary, null, roles)).toMatch(/Arbitrum/);
  });

  it("gives USDe-shaped diagnostic routes a neutral mix chip, never an alarm tone", () => {
    const { summary, roles } = usdeShape();

    const { container } = renderTile(summary, roles);

    // Two groups: the native home chain, then 31 diagnostic routes as eight chips and "+23 more".
    expect(groupCounts(container)).toEqual([1, 31]);
    expect(container.querySelectorAll("[data-route]")).toHaveLength(9);
    expect(container.querySelector("[data-more]")?.textContent).toBe("+23 more");
    expect(limitingRoutes(container)).toEqual([]);
    expect(container.querySelectorAll('[data-route][data-role="diagnostic"]')).toHaveLength(8);

    const chip = buildBridgingDeploymentsIndexChip(summary, null, roles)!;
    expect(chip.toneClass).toBe(SEVERITY_TONE_CLASS.neutral.pill);
    expect(chip.label).toMatch(/mostly/i);
    expect(chip.label.length).toBeLessThanOrEqual(18);
    // The header carries neither role: the route group alone tags the diagnostic one.
    const section = container.querySelector("section#bridging")!;
    expect(section.textContent).toContain(chip.label);
    expect(section.textContent).not.toContain(CONTROL_COMPONENT_ROLE_LABELS.limiting);
    const diagnosticTags = [...section.querySelectorAll('[data-control-role="diagnostic"]')];
    expect(diagnosticTags.length).toBeGreaterThan(0);
    expect(diagnosticTags.every((tag) => tag.closest('[role="group"]') !== null)).toBe(true);
  });

  it("puts the score and the limiting tag in the header when a bridge component limits Control", () => {
    const { summary, roles } = ustbShape();

    const { container } = renderTile(summary, roles);
    const section = container.querySelector("section#bridging")!;
    expect(section.textContent).toContain(CONTROL_COMPONENT_ROLE_LABELS.limiting);
    expect(section.textContent).toMatch(/\b45\b/);
    // The pill names its score and is the header's first chip, so a folded phone header shows it.
    const headerChips = section.firstElementChild!.children[1]!;
    expect(headerChips.firstElementChild?.textContent).toBe("Bridge score 45");

    const verdict = buildBridgingDeploymentsVerdict(summary, null, roles)!;
    expect(verdict).toMatch(/unverified bridge controls/i);
    expect(verdict).toMatch(/\b45\b/);
    expect(findSummaryBudgetViolations(verdict)).toEqual([]);

    const chip = buildBridgingDeploymentsIndexChip(summary, null, roles)!;
    expect(chip.toneClass).not.toBe(SEVERITY_TONE_CLASS.ok.pill);
    expect(chip.label).toMatch(/unverified/i);
  });

  it("states limiting bridge controls that map to no route once, above the groups (USTB shape)", () => {
    const { summary, roles } = ustbShape();

    const { container } = renderTile(summary, roles);

    // Every route is a reviewed native or burn & mint route, yet the list may not read as safe.
    expect(container.querySelector("[data-band-limiting]")?.textContent).toMatch(/unverified/i);
    expect(container.querySelector("[data-band-limiting] [data-control-role='limiting']")).not.toBeNull();
    expect(limitingRoutes(container)).toEqual([]);
  });

  it("names an unlisted limiting route in the caption instead of outlining the listed ones", () => {
    const drawn = [NATIVE, route("base:0xb"), route("arbitrum:0xa", { tierKey: "external-lock-mint" })];
    const summary = summaryOf(drawn, {
      routeCount: 51,
      routesTruncated: 48,
      chainCount: 40,
      tierCounts: { "single-chain-or-native": 1, "issuer-native-burn-mint": 30, "external-lock-mint": 20 },
    });
    const roles = rolesOf([
      component("bridge:tron:0xt:bridge-meta:tron", "bridge", 30, "limiting", { posture: "external-lock-mint" }),
    ], 30);

    const { container } = renderTile(summary, roles);

    expect(container.querySelector("[data-band-limiting]")).toBeNull();
    expect(limitingRoutes(container)).toEqual([]);
    expect(container.querySelector("[data-route-caption]")?.textContent).toMatch(/limiting route is not among those listed/i);
  });

  it("leads with the majority instead of one unresolved route (USDC shape)", () => {
    const routes = [
      NATIVE,
      ...Array.from({ length: 6 }, (_, index) => route(`burn${index}:0x${index}`)),
      route("arbitrum:0xa", { tierKey: "canonical-rollup-bridge" }),
      route("corn:0xc", { tierKey: "opaque-or-unknown", unresolved: true }),
    ];
    const summary = summaryOf(routes);

    const chip = buildBridgingDeploymentsIndexChip(summary, null, null)!;
    expect(chip.toneClass).toBe(SEVERITY_TONE_CLASS.neutral.pill);
    expect(chip.label).not.toMatch(/opaque/i);
    expect(chip.label).toMatch(/burn & mint/i);

    const { container } = render(<BridgingDeploymentsModule summary={summary} failureDomains={null} variant="tile" />);
    expect(container.querySelector("section#bridging")?.textContent).toMatch(/1 unresolved/);
    const verdict = buildBridgingDeploymentsVerdict(summary, null)!;
    expect(verdict).toMatch(/mostly issuer burn & mint/i);
    expect(verdict).not.toMatch(/opaque/i);
  });

  it("moves the tier count of a mixed inventory into the verdict and keeps the header and index chip identical", () => {
    const routes = [
      NATIVE,
      route("burn0:0x0"),
      route("burn1:0x1"),
      route("lz0:0x0", { tierKey: "external-lock-mint" }),
      route("lz1:0x1", { tierKey: "external-lock-mint" }),
      route("axelar:0xa", { tierKey: "external-validated-network" }),
      route("corn:0xc", { tierKey: "opaque-or-unknown", unresolved: true }),
    ];
    const summary = summaryOf(routes);

    const chip = buildBridgingDeploymentsIndexChip(summary, null, null)!;
    expect(chip.label).not.toMatch(/tiers?\b/);
    expect(chip.label).toMatch(/\b1 unresolved\b/);
    expect(buildBridgingDeploymentsVerdict(summary, null)).toMatch(/\b4 tiers\b/);

    const { container } = render(<BridgingDeploymentsModule summary={summary} failureDomains={null} variant="tile" />);
    const badges = [...container.querySelectorAll('section#bridging [data-slot="badge"]')].map((badge) => badge.textContent);
    expect(badges).toContain(chip.label);
  });

  it("keeps the chip with the drawn cells and states a disagreeing authored tier in the notes fold (MAI shape)", () => {
    const routes = Array.from({ length: 15 }, (_, index) => route(`chain${index}:0x${index}`));
    const summary = summaryOf(routes, { authoredTier: "external-lock-mint" });

    const chip = buildBridgingDeploymentsIndexChip(summary, null, null)!;
    expect(chip.label).toMatch(/burn & mint/i);
    expect(chip.label).not.toMatch(/lock/i);

    const { getByText } = render(<BridgingDeploymentsModule summary={summary} failureDomains={null} variant="tile" />);
    const note = getByText(/external lock & mint overall/i);
    expect(note.closest("details")).not.toBeNull();
  });

  it("counts third-party routes from the same tiers the route groups list (EURC shape)", () => {
    const natives = ["ethereum", "base", "avalanche", "stellar", "solana", "arc", "plasma", "cronos", "worldchain"]
      .map((chain) => nativeRoute(`${chain}:0x`));
    const representations = [
      route("polygon:0x", { tierKey: "external-validated-network" }),
      route("sonic:0x", { tierKey: "external-validated-network" }),
      route("cardano:0x", { tierKey: "external-validated-network" }),
      route("tempo:0x", { tierKey: "external-lock-mint" }),
    ];
    const summary = summaryOf([...natives, ...representations], { authoredTier: "single-chain-or-native" });

    const { container } = render(<BridgingDeploymentsModule summary={summary} failureDomains={null} variant="tile" />);
    const groups = [...container.querySelectorAll("[data-route-group]")];
    const thirdPartyListed = groups
      .filter((group) => /external/i.test(group.textContent ?? ""))
      .reduce((sum, group) => sum + Number.parseInt(group.querySelector("[data-group-count]")?.textContent ?? "", 10), 0);

    expect(thirdPartyListed).toBe(4);
    expect(buildBridgingDeploymentsVerdict(summary, null)).toMatch(/\b4 third-party\b/);
    // A multi-chain asset's native tier reads "Native", never "Single-chain".
    expect(groups[0]?.textContent).toMatch(/^Native/);
    expect(container.textContent).not.toMatch(/single-chain/i);
  });

  it("says all routes are native when nothing is weaker", () => {
    const summary = summaryOf([
      NATIVE,
      nativeRoute("solana:0xs"),
    ]);
    expect(buildBridgingDeploymentsIndexChip(summary, null, null)?.label).toBe("All routes native");
    expect(buildBridgingDeploymentsVerdict(summary, null)).not.toMatch(/weakest|third-party/i);
  });

  it("names the domain deduction as the Safety Score card does, with a true minus", () => {
    const summary = summaryOf([NATIVE, route("plasma:0xp", { tierKey: "external-lock-mint" })]);
    const failureDomains: FailureDomainsView = {
      rows: [domainRow({ key: "chain:Plasma", label: "Plasma", kind: "chain", span: { chainIds: ["plasma"], routeKeys: [], protocolKeys: [] } })],
      totalAdjustmentPoints: 0.7,
    };
    const { container } = render(<BridgingDeploymentsModule summary={summary} failureDomains={failureDomains} variant="tile" />);
    const chip = [...container.querySelectorAll("[data-slot='badge']")].find((node) => node.textContent?.startsWith("Shared"));
    expect(chip?.textContent).toBe("Shared exposure \u22120.7 pts");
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

  it("renders a single-chain coin in strip form without a one-cell strip", () => {
    const summary = summaryOf([NATIVE]);

    const { container } = render(
      <BridgingDeploymentsModule summary={summary} failureDomains={null} variant="tile" />,
    );

    expect(resolveBridgingDeploymentsForm(summary, null)).toBe("strip");
    expect(container.querySelector("section#bridging")?.getAttribute("data-evidence-module")).toBe("strip");
    expect(container.querySelector("[data-route]")).toBeNull();
    expect(container.textContent).toContain(BRIDGE_TIER_LABELS["single-chain-or-native"]);
    expect(buildBridgingDeploymentsVerdict(summary, null)).toMatch(/\bnative deployment\b/);
    expect(buildBridgingDeploymentsVerdict(summaryOf([route("plasma:0xp", { tierKey: "external-lock-mint" })]), null))
      .not.toMatch(/\bnative\b/);
  });

  it("counts every route in a capped list from the inventory totals", () => {
    const drawn = [NATIVE, route("base:0xb"), route("arbitrum:0xa", { tierKey: "external-lock-mint" })];
    const truncatedSummary = summaryOf(drawn, {
      routeCount: 51,
      routesTruncated: 48,
      chainCount: 40,
      tierCounts: { "single-chain-or-native": 1, "issuer-native-burn-mint": 30, "external-lock-mint": 20 },
    });

    const truncated = render(
      <BridgingDeploymentsModule summary={truncatedSummary} failureDomains={null} variant="tile" />,
    );
    expect(groupCounts(truncated.container)).toEqual([1, 30, 20]);
    expect([...truncated.container.querySelectorAll("[data-more]")].map((more) => more.textContent)).toEqual([
      "+29 more", "+19 more",
    ]);
    expect(truncated.container.textContent).toContain("Routes by type (51)");
    truncated.unmount();

    const complete = render(<BridgingDeploymentsModule summary={summaryOf(drawn)} failureDomains={null} variant="tile" />);
    expect(groupCounts(complete.container)).toEqual([1, 1, 1]);
    expect(complete.container.querySelector("[data-more]")).toBeNull();
  });

  it("keeps the authored summary and sources in one closed fold after the domain detail", () => {
    const plasma = route("plasma:0xp", { tierKey: "external-lock-mint" });
    const summary = summaryOf([NATIVE, plasma]);
    const failureDomains: FailureDomainsView = {
      rows: [domainRow({ key: "chain:Plasma", label: "Plasma", span: { chainIds: ["plasma"], routeKeys: [], protocolKeys: [] } })],
      totalAdjustmentPoints: 0,
    };
    const roles = rolesOf([component(bridgeKey(plasma), "bridge", 45, "limiting", { posture: "external-lock-mint" })], 45);

    const { container, getByText } = render(
      <BridgingDeploymentsModule summary={summary} failureDomains={failureDomains} controlRoles={roles} variant="tile" />,
    );

    const notesFold = getByText(AUTHORED_SUMMARY).closest("details");
    expect(notesFold).not.toBeNull();
    expect(notesFold?.open).toBe(false);
    expect(notesFold?.querySelector('a[href="https://example.com/bridge"]')).not.toBeNull();

    // Fixed order: scoring breakdown → domain detail → review notes & sources.
    const folds = [...container.querySelectorAll("details")];
    const scoringIndex = folds.findIndex((fold) => fold.querySelector('[aria-label="Bridge components by role"]'));
    const domainIndex = folds.findIndex((fold) => fold.id === "failure-domains");
    expect(scoringIndex).toBeGreaterThanOrEqual(0);
    expect(scoringIndex).toBeLessThan(domainIndex);
    expect(domainIndex).toBeLessThan(folds.indexOf(notesFold!));
  });

  it("renders failure domains without a bridge review, and nothing without either", () => {
    const failureDomains: FailureDomainsView = {
      rows: [domainRow({ key: "chain:Solana", label: "Solana", kind: "chain" })],
      totalAdjustmentPoints: 0,
    };

    const { container } = render(
      <BridgingDeploymentsModule summary={null} failureDomains={failureDomains} variant="tile" />,
    );
    expect(container.querySelector("section#bridging #failure-domains")).not.toBeNull();
    expect(container.querySelector("section#bridging")?.getAttribute("data-evidence-module")).toBe("strip");
    expect(buildBridgingDeploymentsIndexChip(null, failureDomains, null)?.toneClass).toBe(SEVERITY_TONE_CLASS.neutral.pill);

    const empty = render(
      <BridgingDeploymentsModule summary={null} failureDomains={{ rows: [], totalAdjustmentPoints: 0 }} variant="tile" />,
    );
    expect(empty.container.innerHTML).toBe("");
    expect(buildBridgingDeploymentsIndexChip(null, null, null)).toBeNull();
  });
});

describe("buildBridgingDeploymentsVerdict", () => {
  it("stays within the verdict budget for the largest inventories and states unresolved routes", () => {
    const routes = Array.from({ length: 40 }, (_, index) =>
      index < 2
        ? route(`chain${index}:0x${index}`, { tierKey: "opaque-or-unknown", unresolved: true })
        : route(`chain${index}:0x${index}`, { tierKey: index % 4 === 0 ? "external-lock-mint" : "external-validated-network" }),
    );
    const summary = summaryOf(routes, {
      routeCount: 88,
      chainCount: 31,
      thirdPartyRouteCount: 22,
      unresolvedRouteCount: 2,
      routesTruncated: 48,
    });

    const verdict = buildBridgingDeploymentsVerdict(summary, null, usdeShape().roles)!;
    expect(findSummaryBudgetViolations(verdict)).toEqual([]);
    expect(verdict).toContain("88");
    expect(verdict).toContain("31");
    expect(verdict).toContain("25%");
    expect(verdict).toMatch(/\b2 unresolved\b/);

    const resolved = buildBridgingDeploymentsVerdict({ ...summary, unresolvedRouteCount: 0 }, null)!;
    expect(resolved).not.toMatch(/unresolved/);
  });

});

function deploymentRoute(key: string, overrides: Partial<DeploymentRoute> = {}): DeploymentRoute {
  return {
    key,
    label: `Chain ${key}`,
    tierKey: "external-lock-mint",
    tierLabel: "External lock & mint",
    ...overrides,
  };
}

const NATIVE_DEPLOYMENT = { tierKey: "single-chain-or-native", tierLabel: "Native" } as const;

function groupKeys(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll("[data-route-group]")).map((group) => group.getAttribute("data-route-group")!);
}

describe("DeploymentRouteGroups", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps +N more on the chips' own row: chips that would strand it move behind it", () => {
    // Every chip 50 px, the "+N more" 50 px (plus room for a digit), a 300 px list: four chips and the count fit one row.
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(50);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect() {}
    });
    const { group } = renderRouteGroup(4, "+26 more");
    expect(group.querySelector("[data-more]")?.getAttribute("title")).toMatch(/^Chain r4, Chain r5/);
  });

  it("groups routes by tier in published policy order, unrecognised then unresolved last", () => {
    const groups = groupDeploymentRoutes([
      deploymentRoute("unresolved", { unknown: true, tierKey: "opaque-or-unknown", tierLabel: "Unresolved route" }),
      deploymentRoute("lock"),
      deploymentRoute("mystery", { tierKey: "not-a-tier", tierLabel: "Mystery" }),
      deploymentRoute("eth", { ...NATIVE_DEPLOYMENT, home: true }),
      deploymentRoute("rollup", { tierKey: "canonical-rollup-bridge", tierLabel: "Canonical rollup bridge" }),
    ]);
    expect(groups.map((group) => group.key)).toEqual([
      "single-chain-or-native", "canonical-rollup-bridge", "external-lock-mint", "not-a-tier", "unresolved",
    ]);
    // Tier dots take the shared tier fill; an unestablished or unrecognised tier is hatched, never a hue.
    expect(groups[0]!.dotClass).toBe(BRIDGE_TIER_CELL_CLASSES["single-chain-or-native"]);
    expect(groups.at(-2)!.dotClass).toBe(BRIDGE_TIER_UNKNOWN_CELL_CLASS);
    expect(groups.at(-1)!.dotClass).toBe(BRIDGE_TIER_UNKNOWN_CELL_CLASS);
  });

  it("lists eight chain chips per group, then the rest of the inventory as +N more", () => {
    const { container } = renderRouteGroup(8, "+22 more");
    expect(container.querySelector("[data-group-count]")?.textContent).toBe("30 routes");
  });

  it("counts listed routes unless every group label has an inventory total", () => {
    const routes = [deploymentRoute("eth", { ...NATIVE_DEPLOYMENT }), deploymentRoute("a"), deploymentRoute("b")];
    const partial = render(<DeploymentRouteGroups ariaLabel="Routes" routes={routes} totals={{ Native: 1 }} />).container;
    expect(Array.from(partial.querySelectorAll("[data-group-count]")).map((node) => node.textContent)).toEqual([
      "1 route", "2 routes",
    ]);
    expect(partial.querySelector("[data-more]")).toBeNull();
  });

  it("tags a role every route in the group shares once, and marks each chip only in a mixed group", () => {
    const { container } = render(
      <DeploymentRouteGroups
        ariaLabel="Routes"
        routes={[
          deploymentRoute("eth", { ...NATIVE_DEPLOYMENT, home: true }),
          deploymentRoute("a", { role: "diagnostic" }),
          deploymentRoute("b", { role: "diagnostic" }),
          deploymentRoute("rollup-1", { tierKey: "canonical-rollup-bridge", tierLabel: "Canonical rollup bridge", role: "limiting" }),
          deploymentRoute("rollup-2", { tierKey: "canonical-rollup-bridge", tierLabel: "Canonical rollup bridge", role: "eligible" }),
        ]}
      />,
    );
    const [native, rollup, lock] = Array.from(container.querySelectorAll<HTMLElement>("[data-route-group]"));
    expect(native!.querySelector("[data-control-role]")).toBeNull();
    expect(native!.querySelector("[data-home-glyph]")).not.toBeNull();
    expect(native!.textContent).toContain("home chain");

    expect(lock!.querySelector("[data-control-role]")?.getAttribute("data-control-role")).toBe("diagnostic");

    expect(rollup!.querySelector("[data-control-role]")?.getAttribute("data-control-role")).toBe("limiting");
    expect(rollup!.querySelector("[data-route='rollup-1']")?.getAttribute("data-role")).toBe("limiting");
    expect(rollup!.querySelector("[data-route='rollup-2']")?.getAttribute("title")).toBe(CONTROL_COMPONENT_ROLE_LABELS.eligible);
  });

  it("states a limiting input no route carries once, above the groups", () => {
    const routes = [deploymentRoute("eth", { ...NATIVE_DEPLOYMENT, home: true }), deploymentRoute("sol", { ...NATIVE_DEPLOYMENT })];
    const banded = render(<DeploymentRouteGroups ariaLabel="Routes" routes={routes} bandLimiting="Bridge controls unverified" />).container;
    const line = banded.querySelector("[data-band-limiting]");
    expect(line?.textContent).toContain("Bridge controls unverified: applies to every route");
    expect(line?.querySelector("[data-control-role='limiting']")).not.toBeNull();

    const plain = render(<DeploymentRouteGroups ariaLabel="Routes" routes={routes} />).container;
    expect(plain.querySelector("[data-band-limiting]")).toBeNull();
  });

  it("says in words that routes are listed, not sized, and appends caller caveats", () => {
    const { container } = render(
      <DeploymentRouteGroups ariaLabel="Routes" routes={[deploymentRoute("a"), deploymentRoute("b")]} caveats={["the limiting route is not among those listed"]} />,
    );
    const caption = container.querySelector("[data-route-caption]")?.textContent ?? "";
    expect(caption).toContain("Supply per chain is not published");
    expect(caption).toContain("The limiting route is not among those listed.");
    expect(groupKeys(container)).toEqual(["external-lock-mint"]);
    expect(render(<DeploymentRouteGroups ariaLabel="Routes" routes={[]} />).container.innerHTML).toBe("");
  });

  it("links resolved bridge protocols and failure-domain protocols to /entities/[slug]/ without nesting links in buttons", () => {
    const summary = summaryOf(
      [nativeRoute("ethereum:0x1"), route("arbitrum:0x2", { protocolKey: "layerzero-v2" })],
      {
        protocolEntities: [{ label: "LayerZero", entityId: "layerzero" }],
        protocolEntityByKey: { "layerzero-v2": "layerzero" },
      },
    );
    const failureDomains: FailureDomainsView = {
      totalAdjustmentPoints: 0,
      rows: [
        domainRow({
          key: "bridge:LayerZero V2",
          label: "LayerZero V2",
          span: { chainIds: [], routeKeys: [], protocolKeys: ["layerzero-v2"] },
        }),
        domainRow({
          key: "bridge:Unresolved Custom Bridge",
          label: "Unresolved Custom Bridge",
          span: { chainIds: [], routeKeys: [], protocolKeys: ["custom-bridge"] },
        }),
      ],
    };
    const { container } = render(
      <BridgingDeploymentsModule summary={summary} failureDomains={failureDomains} variant="tile" />,
    );
    const protocolsList = container.querySelector("ul[aria-label='Bridge protocols']")!;
    const protocolLink = within(protocolsList as HTMLElement).getByRole("link", { name: "LayerZero" });
    expect(protocolLink.getAttribute("href")).toMatch(/^\/entities\/layerzero\/?$/);
    expect(protocolLink.closest("button")).toBeNull();

    const domainsList = container.querySelector("ul[aria-label='Shared failure domains']")!;
    const domainLink = within(domainsList as HTMLElement).getByRole("link", { name: "LayerZero V2" });
    expect(domainLink.getAttribute("href")).toMatch(/^\/entities\/layerzero\/?$/);
    expect(domainLink.closest("button")).toBeNull();
    expect(within(domainsList as HTMLElement).queryByRole("link", { name: "Unresolved Custom Bridge" })).toBeNull();
    expect(domainsList.textContent).toContain("Unresolved Custom Bridge");
  });
});
