import { pluralize } from "@shared/lib/plural";
import { SCORE_PILL_TONE_CLASS } from "./detail-metric-model";
import type { DeploymentRoute } from "@/components/stablecoin-detail/deployment-strip";
import type { FailureDomainShareSummary, FailureDomainsView } from "@/lib/failure-domains";
import type { ControlComponentRoles, ControlStripComponent } from "@/lib/pillar-evidence-strips";
import { SEVERITY_TONE_CLASS } from "@/lib/severity-tone";
import {
  bindBridgeRouteControlComponents,
  expandBridgeRoutes,
  type BridgeRouteClientRow,
  type BridgeRouteRiskClientSummary,
} from "@/lib/stablecoin-detail-bridge-client";
import {
  BRIDGE_TIER_POLICY_ORDER,
  BRIDGE_TIER_SHORT_LABELS,
  getBridgeTierLabel,
  type ControlComponentRole,
} from "@shared/lib/classification";
import { countSummaryWords, SUMMARY_VERDICT_MAX_WORDS } from "@shared/lib/summary-budget";
import type { BridgeRouteRiskTier } from "@shared/types/bridge-risk";

/** Stands in for the schema's placeholder tier on a route whose review is unresolved. */
const UNRESOLVED_TIER_LABEL = "Unresolved route";

export type BridgingDeploymentsForm = "tile" | "strip";

/** One decimal at every size, for the fold's member detail, where rounding would lose the published share. */
export function formatPreciseShare(share: number): string {
  const pct = share * 100;
  if (pct > 0 && pct < 0.1) return "<0.1%";
  return `${pct.toFixed(1)}%`;
}

/**
 * A domain's share as a caption: the merged share, or, when part of the
 * domain is unquantified, the known members' share as a lower bound plus how
 * many members it leaves out. Null when no member is quantified.
 */
export function describeDomainShare(share: FailureDomainShareSummary): { label: string; note: string | null } | null {
  if (share.status === "quantified") return { label: formatPreciseShare(share.exposureShare), note: null };
  if (share.status === "unquantified") return null;
  const known = formatPreciseShare(share.knownShareLowerBound);
  return {
    // "≥<0.1%" reads as nonsense; a positive sliver is simply more than nothing.
    label: known.startsWith("<") ? ">0%" : `≥${known}`,
    note: `${share.unquantifiedMemberCount} unquantified`,
  };
}

/** " Modeled contribution (capped): 12.0%." when the scoring share differs from the exposure. */
export function modeledNote(exposureShare: number | null, modeledExposureShare: number | null): string {
  return modeledExposureShare !== null && exposureShare !== null && modeledExposureShare !== exposureShare
    ? ` Modeled contribution (capped): ${formatPreciseShare(modeledExposureShare)}.`
    : "";
}

/**
 * The layout the module needs: a tile when the strip has two or more route
 * cells to compare, otherwise strip form (single-chain / native coins, a
 * lone route, or failure domains without a bridge review). Null when there
 * is nothing to render; the caller owns any "Not reviewed" placeholder.
 */
export function resolveBridgingDeploymentsForm(
  summary: BridgeRouteRiskClientSummary | null | undefined,
  failureDomains: FailureDomainsView | null | undefined,
): BridgingDeploymentsForm | null {
  if (summary) return summary.routes.length > 1 ? "tile" : "strip";
  return failureDomains && failureDomains.rows.length > 0 ? "strip" : null;
}

/**
 * How the routes split by tier, over the full inventory (the counts the
 * route groups show), unresolved routes included. `all`: one reviewed tier and
 * nothing unresolved; `mostly`: the largest tier holds a strict majority of
 * every route; `mixed`: no tier does; `unresolved`: nothing is reviewed. The
 * lead is the largest tier, the better one on a tie.
 */
interface RouteMix {
  kind: "all" | "mostly" | "mixed" | "unresolved";
  lead: { tier: BridgeRouteRiskTier; count: number } | null;
  tierCount: number;
}

function describeRouteMix(summary: BridgeRouteRiskClientSummary): RouteMix {
  const present = BRIDGE_TIER_POLICY_ORDER.flatMap((tier) => {
    const count = summary.tierCounts[tier] ?? 0;
    return count > 0 ? [{ tier, count }] : [];
  });
  if (present.length === 0) return { kind: "unresolved", lead: null, tierCount: 0 };
  const unresolved = summary.unresolvedRouteCount;
  const total = present.reduce((sum, entry) => sum + entry.count, 0) + unresolved;
  const lead = present.reduce((best, entry) => (entry.count > best.count ? entry : best));
  const kind = present.length === 1 && unresolved === 0 ? "all" : lead.count * 2 > total ? "mostly" : "mixed";
  return { kind, lead, tierCount: present.length };
}

/**
 * Chip-length mix that fits a tile header beside the title: "All routes
 * native", "Mostly lock & mint", "Mixed · 1 unresolved", "Mixed tiers".
 * Tier counts belong to the verdict; only a mixed inventory, which has no
 * tier to name, states its unresolved routes.
 */
function describeMixChip(mix: RouteMix, unresolved: number): string {
  if (mix.lead === null) return "Unresolved routes";
  const short = BRIDGE_TIER_SHORT_LABELS[mix.lead.tier].toLowerCase();
  if (mix.kind === "all") return mix.lead.tier === "single-chain-or-native" ? "All routes native" : `All ${short}`;
  if (mix.kind === "mostly") return `Mostly ${short}`;
  return unresolved > 0 ? `Mixed · ${unresolved} unresolved` : "Mixed tiers";
}

/** Bridge components with a score, and the ones at the eligible Control minimum. */
export function resolveBridgeRoles(controlRoles: ControlComponentRoles | null | undefined) {
  const scored = (controlRoles?.components ?? []).filter(
    (component) => component.kind === "bridge" && component.role !== "excluded",
  );
  return {
    limiting: scored.filter((component) => component.role === "limiting" && component.score !== null),
    allDiagnostic: scored.length > 0 && scored.every((component) => component.role === "diagnostic"),
  };
}

/**
 * The bridge components a route in the summary carries, by component key.
 * Engine components outside the route list (the `bridge:unverified` fallback)
 * stay unbound.
 */
function routesByComponentKey(
  summary: BridgeRouteRiskClientSummary | null | undefined,
  controlRoles: ControlComponentRoles | null | undefined,
): Map<string, BridgeRouteClientRow> {
  if (!summary) return new Map();
  const bound = bindBridgeRouteControlComponents(summary, controlRoles?.components ?? []);
  return new Map(bound.flatMap((route) => (route.controlComponentKey ? [[route.controlComponentKey, route] as const] : [])));
}

/**
 * A limiting component's chip-length name: its route tier, or "Unverified"
 * for the engine's unbound opaque fallback (no reviewed bridge controls).
 */
function limitingShortLabel(component: ControlStripComponent, boundKeys: ReadonlyMap<string, unknown>): string {
  if (isUnverifiedFallback(component, boundKeys)) return "Unverified";
  return Object.hasOwn(BRIDGE_TIER_SHORT_LABELS, component.posture)
    ? BRIDGE_TIER_SHORT_LABELS[component.posture as BridgeRouteRiskTier]
    : component.postureLabel;
}

/** The engine's `bridge:unverified` fallback: an opaque bridge component no reviewed route carries. */
function isUnverifiedFallback(component: ControlStripComponent, boundKeys: ReadonlyMap<string, unknown>): boolean {
  return component.posture === "opaque-or-unknown" && !boundKeys.has(component.key);
}

type BridgingHeader =
  | { kind: "limiting"; score: number; toneClass: string; indexLabel: string }
  | { kind: "chip"; label: string };

/**
 * One status for the header and the rail index, read from the same fields the
 * route groups list:
 *
 * - a bridge component at the eligible Control minimum → its score pill and
 *   the limiting tag, never a tier chip (and never green);
 * - otherwise one neutral chip describing the route mix ("Mostly lock &
 *   mint", "Mixed · 1 unresolved"), the same label in the header and the
 *   index. A diagnostic role is tagged on its route group, not the header.
 *
 * A reviewed tier the route list disagrees with is stated in the notes fold,
 * not here.
 */
export function resolveBridgingHeader(
  summary: BridgeRouteRiskClientSummary | null | undefined,
  failureDomains: FailureDomainsView | null | undefined,
  controlRoles: ControlComponentRoles | null | undefined,
): BridgingHeader | null {
  const hasDomains = failureDomains != null && failureDomains.rows.length > 0;
  if (!summary && !hasDomains) return null;
  const { limiting } = resolveBridgeRoles(controlRoles);
  const first = limiting[0];
  if (first) {
    return {
      kind: "limiting",
      score: Math.round(Math.min(...limiting.map((component) => component.score!))),
      toneClass: SCORE_PILL_TONE_CLASS[first.tone],
      indexLabel: limitingShortLabel(first, routesByComponentKey(summary, controlRoles)),
    };
  }
  if (!summary) return { kind: "chip", label: "Routes not reviewed" };
  if (summary.routeCount === 0) return { kind: "chip", label: summary.authoredTierLabel };
  const lone = summary.routeCount === 1 ? expandBridgeRoutes(summary)[0] : undefined;
  if (lone) return { kind: "chip", label: lone.reviewed ? lone.tierLabel : UNRESOLVED_TIER_LABEL };
  return { kind: "chip", label: describeMixChip(describeRouteMix(summary), summary.unresolvedRouteCount) };
}

/**
 * The rail Evidence index chip: the limiting route tier, toned by its score,
 * when a bridge component limits Control; otherwise the header's own neutral
 * route-mix label. Null when the module has nothing to render.
 */
export function buildBridgingDeploymentsIndexChip(
  summary: BridgeRouteRiskClientSummary | null | undefined,
  failureDomains: FailureDomainsView | null | undefined,
  controlRoles: ControlComponentRoles | null | undefined,
): { label: string; toneClass: string } | null {
  const header = resolveBridgingHeader(summary, failureDomains, controlRoles);
  if (header === null) return null;
  return header.kind === "limiting"
    ? { label: header.indexLabel, toneClass: header.toneClass }
    : { label: header.label, toneClass: SEVERITY_TONE_CLASS.neutral.pill };
}

/**
 * A limiting bridge component that no drawn cell carries. The engine's
 * unverified fallback, or any component without a route mapping, bears on
 * the inventory as a whole: the strip outlines its whole band and captions
 * it, so green tier fills never read as safe beside a limiting pill. A
 * limiting route that a truncated strip did not draw is named on the
 * caveat line instead of outlining routes it is not.
 */
export function resolveUncelledLimiting(
  limiting: readonly ControlStripComponent[],
  routeByComponentKey: ReadonlyMap<string, BridgeRouteClientRow>,
  routesTruncated: number,
): { bandCaption: string | null; caveat: string | null } {
  const uncelled = limiting.filter((component) => !routeByComponentKey.has(component.key));
  const undrawn = routesTruncated > 0
    ? uncelled.filter((component) => !isUnverifiedFallback(component, routeByComponentKey))
    : [];
  const band = uncelled.filter((component) => !undrawn.includes(component));
  return {
    bandCaption: band.length === 0
      ? null
      : band.every((component) => isUnverifiedFallback(component, routeByComponentKey))
        ? "Bridge controls unverified"
        : "Bridge control without a route mapping",
    caveat: undrawn.length > 0 ? "the limiting route is not among those listed" : null,
  };
}

/**
 * Names what sets the Control minimum: "the Arbitrum route (external lock &
 * mint)", "4 external lock & mint routes", "unverified bridge controls".
 */
function describeLimiting(
  limiting: readonly ControlStripComponent[],
  boundRoutes: ReadonlyMap<string, BridgeRouteClientRow>,
  chainCount: number,
): string {
  const unverified = limiting.filter((component) => isUnverifiedFallback(component, boundRoutes));
  const routeComponents = limiting.filter((component) => !unverified.includes(component));
  const tiers = [...new Set(routeComponents.map((component) => component.posture))];
  const tierLabel = tiers.length === 1 && Object.hasOwn(BRIDGE_TIER_SHORT_LABELS, tiers[0]!)
    ? getBridgeTierLabel(tiers[0] as BridgeRouteRiskTier, chainCount).toLowerCase()
    : null;
  const loneRoute = routeComponents.length === 1 ? boundRoutes.get(routeComponents[0]!.key) : undefined;
  const routePart = routeComponents.length === 0
    ? null
    : loneRoute
      ? `the ${loneRoute.chainLabel} route (${loneRoute.tierLabel.toLowerCase()})`
      : `${routeComponents.length === 1 ? "one" : routeComponents.length}${tierLabel ? ` ${tierLabel}` : ""} ${
        routeComponents.length === 1 ? "route" : "routes"
      }`;
  const unverifiedPart = unverified.length > 0
    ? [...new Set(unverified.map((component) => component.label.charAt(0).toLowerCase() + component.label.slice(1)))].join(" and ")
    : null;
  return [routePart, unverifiedPart].filter((part): part is string => part !== null).join(" and ");
}

/** The first candidate within the verdict budget, else the shortest (last) one. */
function fitVerdict(candidates: readonly (readonly (string | null)[])[]): string {
  const texts = candidates.map((parts) => parts.filter((part): part is string => part !== null).join(" "));
  return texts.find((text) => countSummaryWords(text) <= SUMMARY_VERDICT_MAX_WORDS) ?? texts.at(-1)!;
}

/**
 * One generated sentence pair (≤ 25 words, `summary-budget.ts`) that agrees
 * with the route groups: what limits Control when a bridge component does,
 * then route and chain counts led by the majority tier, the weakest reviewed
 * tier, the third-party count (the groups' third-party tiers) and any
 * unresolved routes. Never clipped from the authored summary.
 */
export function buildBridgingDeploymentsVerdict(
  summary: BridgeRouteRiskClientSummary | null | undefined,
  failureDomains: FailureDomainsView | null | undefined,
  controlRoles?: ControlComponentRoles | null,
): string | null {
  const { limiting, allDiagnostic } = resolveBridgeRoles(controlRoles);
  const limitingSentence = limiting.length > 0
    ? `The Control minimum (${Math.round(Math.min(...limiting.map((component) => component.score!)))}) comes from ${
      describeLimiting(limiting, routesByComponentKey(summary, controlRoles), summary?.chainCount ?? 0)
    }.`
    : null;

  if (!summary) {
    const domainCount = failureDomains?.rows.length ?? 0;
    if (domainCount === 0) return null;
    return fitVerdict([[limitingSentence, `Bridge routes not reviewed; ${pluralize(domainCount, "shared failure domain")} traced.`]]);
  }
  if (summary.routeCount === 0) return fitVerdict([[limitingSentence, "No deployment routes in the review."]]);
  const lone = summary.routeCount === 1 ? expandBridgeRoutes(summary)[0] : undefined;
  if (lone) {
    const loneSentence = !lone.reviewed
      ? `One route, on ${lone.chainLabel}; unresolved, tier not established.`
      : !lone.bridged
        ? `One native deployment, on ${lone.chainLabel}; no bridge route.`
        : `One route, on ${lone.chainLabel}: ${lone.tierLabel.toLowerCase()}.`;
    return fitVerdict([[limitingSentence, loneSentence]]);
  }

  const tierLabel = (tier: BridgeRouteRiskTier) => getBridgeTierLabel(tier, summary.chainCount).toLowerCase();
  const mix = describeRouteMix(summary);
  const unresolved = summary.unresolvedRouteCount;
  const counts = `${pluralize(summary.routeCount, "route")} on ${pluralize(summary.chainCount, "chain")}`;
  // The tier count the header chip leaves out; dropped first when the budget is tight.
  const mixPhrase = (withTierCount: boolean) =>
    mix.lead === null
      ? "none reviewed"
      : mix.kind === "all"
        ? `all ${tierLabel(mix.lead.tier)}`
        : mix.kind === "mostly"
          ? `mostly ${tierLabel(mix.lead.tier)} (${mix.lead.count})`
          : `${withTierCount ? `${mix.tierCount} tiers, ` : ""}largest ${tierLabel(mix.lead.tier)} (${mix.lead.count})`;
  const weakest = summary.weakestRouteTier;
  const weakestPhrase = mix.lead !== null && mix.kind !== "all" && weakest !== null && weakest !== mix.lead.tier
    ? `; weakest ${tierLabel(weakest)}`
    : "";
  const thirdParty = summary.thirdPartyRouteCount > 0
    ? `${summary.thirdPartyRouteCount} third-party (${Math.round((summary.thirdPartyRouteCount / summary.routeCount) * 100)}%)`
    : mix.kind === "mostly" || mix.kind === "mixed"
      ? "no third-party routes"
      : null;
  const tailParts = [thirdParty, unresolved > 0 ? `${unresolved} unresolved` : null]
    .filter((part): part is string => part !== null);
  const tail = tailParts.length > 0 ? `${tailParts.join("; ")}.` : null;
  const tailSentence = tail === null ? null : tail.charAt(0).toUpperCase() + tail.slice(1);
  const roleSentence = allDiagnostic ? "Bridges sit outside the Control minimum." : null;

  return fitVerdict([
    [limitingSentence, `${counts}, ${mixPhrase(true)}${weakestPhrase}.`, tailSentence, roleSentence],
    [limitingSentence, `${counts}, ${mixPhrase(true)}${weakestPhrase}.`, tailSentence],
    [limitingSentence, `${counts}, ${mixPhrase(true)}.`, tailSentence],
    [limitingSentence, `${counts}, ${mixPhrase(false)}.`, tailSentence],
    [limitingSentence, `${counts}, ${mixPhrase(false)}.`],
  ]);
}

/**
 * The reviewer's asset-wide tier when the route list disagrees with it (MAI:
 * reviewed external lock & mint over fifteen issuer burn & mint routes).
 * Stated in the notes fold so the chip and verdict stay with the drawn cells.
 */
export function buildTierDisagreementNote(summary: BridgeRouteRiskClientSummary): string | null {
  const weakest = summary.weakestRouteTier;
  if (weakest === null || weakest === summary.authoredTier) return null;
  const authored = summary.authoredTierLabel.toLowerCase();
  const weakestLabel = getBridgeTierLabel(weakest, summary.chainCount).toLowerCase();
  const order: readonly BridgeRouteRiskTier[] = BRIDGE_TIER_POLICY_ORDER;
  return order.indexOf(summary.authoredTier) > order.indexOf(weakest)
    ? `The review rates the inventory ${authored} overall, weaker than every listed route (weakest: ${weakestLabel}).`
    : `The review rates the inventory ${authored} overall, better than its weakest listed route (${weakestLabel}).`;
}

/**
 * One listed route per projected route. A chain carrying several routes names
 * each by protocol; only the first home-chain route (the native one: routes
 * arrive home first, then best tier) carries the home mark. A route's role
 * comes from its bound bridge component; unscored components make no claim.
 */
export function buildListedRoutes(
  routes: readonly BridgeRouteClientRow[],
  homeChainId: string | null,
  roleByKey: ReadonlyMap<string, ControlComponentRole>,
): DeploymentRoute[] {
  const routesPerChain = new Map<string, number>();
  for (const route of routes) routesPerChain.set(route.chainId, (routesPerChain.get(route.chainId) ?? 0) + 1);
  const usedKeys = new Set<string>();
  let homeMarked = false;
  return routes.map((route, index) => {
    const key = usedKeys.has(route.key) ? `${route.key}#${index}` : route.key;
    usedKeys.add(key);
    const home = !homeMarked && route.chainId === homeChainId;
    if (home) homeMarked = true;
    const role = route.controlComponentKey ? roleByKey.get(route.controlComponentKey) : undefined;
    return {
      key,
      label: (routesPerChain.get(route.chainId) ?? 0) > 1
        ? `${route.chainLabel} · ${route.protocolLabel ?? "native"}`
        : route.chainLabel,
      tierKey: route.tierKey,
      tierLabel: route.reviewed ? route.tierLabel : UNRESOLVED_TIER_LABEL,
      role: role === "excluded" ? undefined : role,
      home,
      unknown: !route.reviewed,
    };
  });
}

/**
 * Route totals per tier label over the whole inventory, keyed by the labels
 * the listed routes carry, so a capped list still counts every route.
 */
export function buildLegendTotals(summary: BridgeRouteRiskClientSummary): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const tier of BRIDGE_TIER_POLICY_ORDER) {
    const count = summary.tierCounts[tier] ?? 0;
    if (count > 0) totals[getBridgeTierLabel(tier, summary.chainCount)] = count;
  }
  if (summary.unresolvedRouteCount > 0) totals[UNRESOLVED_TIER_LABEL] = summary.unresolvedRouteCount;
  return totals;
}
