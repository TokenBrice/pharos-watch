import { REDEMPTION_HOLDER_ELIGIBILITY_LABELS } from "@shared/lib/classification";
import { formatProseList } from "@shared/lib/format";
import { COMPACT_REDEMPTION_FEE_TERMS } from "@shared/lib/redemption-backstop-configs";
import {
  resolveDefaultHolderEligibility,
  resolveReviewedRedemptionSettlement,
  type RedemptionBackstopConfig,
  type ReviewedRedemptionTerms,
} from "@shared/lib/redemption-backstop-configs/shared";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { isActiveStablecoinMeta } from "@shared/lib/stablecoins/status";
import type { RedemptionDocSourceSupport, RedemptionHolderEligibility, RedemptionSettlementModel } from "@shared/types/redemption";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { getCurrentRedemptionConfig } from "@/lib/redemption-review-currency";

export interface FactSource {
  label: string;
  href: string;
}

interface RedemptionFact {
  value: string;
  reviewedAt: string | null;
  sources: FactSource[];
}

interface EligibilityFact extends RedemptionFact {
  holder: RedemptionHolderEligibility | null;
}

function isHttpSourceUrl(url: string): boolean {
  return url.startsWith("http://") || url.startsWith("https://");
}

/**
 * Citations point readers at a human-readable page. Machine JSON endpoints
 * (typically an `/api/` path, an `api.` host or a `.json` file) are never
 * rendered as a public source: a fact whose only citation is one of those is
 * withheld rather than published with an unreadable link.
 */
function isCitationPageUrl(url: string): boolean {
  if (!isHttpSourceUrl(url)) return false;
  try {
    const parsed = new URL(url);
    if (/\.json$/i.test(parsed.pathname)) return false;
    // Bridge serves raw JSON on this host. Its reserves dashboard is a separate source.
    if (parsed.hostname.startsWith("api.") || parsed.hostname === "transparency.bridge.xyz") return false;
    // These issuer documents and HTML developer guides share an API prefix.
    if (parsed.hostname === "www.forteaud.com" && parsed.pathname.startsWith("/api/documents/view/")) return true;
    if (parsed.hostname === "docs.idrx.co" && parsed.pathname.startsWith("/api/transaction-api/")) return true;
    return !parsed.pathname.toLowerCase().split("/").includes("api");
  } catch {
    return false;
  }
}

export function toCitationSources(
  sources: readonly { label: string; url: string }[],
): FactSource[] {
  return sources
    .filter((source) => isCitationPageUrl(source.url))
    .map((source) => ({ label: source.label, href: source.url }));
}

type RedemptionDoc = NonNullable<RedemptionBackstopConfig["docs"]>[number];

function docsSupporting(
  docs: readonly RedemptionDoc[] | undefined,
  support: RedemptionDocSourceSupport,
): FactSource[] {
  return toCitationSources((docs ?? []).filter((doc) => doc.supports?.includes(support)));
}

function mergeRowSources(...groups: readonly FactSource[][]): FactSource[] {
  const seen = new Set<string>();
  const merged: FactSource[] = [];
  for (const group of groups) {
    for (const source of group) {
      if (seen.has(source.href)) continue;
      seen.add(source.href);
      merged.push(source);
    }
  }
  return merged;
}

function formatUsdAmount(value: number): string {
  return `$${value.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

function formatTokenAmount(value: number): string {
  return value.toLocaleString("en-US", { maximumSignificantDigits: 17 });
}

export function formatRedemptionFact(fact: RedemptionFact | null): string | null {
  if (!fact?.reviewedAt) return fact?.value ?? null;
  const { value, reviewedAt } = fact;
  const suffix = ` (reviewed ${reviewedAt})`;
  return value.endsWith(".") ? `${value.slice(0, -1)}${suffix}.` : `${value}${suffix}`;
}

function sourceLabelFromUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./u, "");
  } catch {
    return "Route suspension source";
  }
}

function resolvePhysicalMinimumTokens(
  config: RedemptionBackstopConfig,
  today: string,
): { tokens: number; reviewedAt: string } | null {
  const route = config.physicalToUsd;
  if (route) {
    // On the expiry day the review is still current; the following day is not.
    if (route.reviewExpiresAt < today) return null;
    const tokens = route.lot.minimumTokens ?? config.physicalCommodityDelivery?.minimumDeliveryTokens;
    return tokens == null ? null : { tokens, reviewedAt: route.reviewedAt };
  }
  const tokens = config.physicalCommodityDelivery?.minimumDeliveryTokens;
  if (tokens == null || !config.reviewedAt) return null;
  return { tokens, reviewedAt: config.reviewedAt };
}

function latestSupportingReview(config: RedemptionBackstopConfig, configSources: FactSource[], routeSources: FactSource[]) {
  return [
    configSources.length ? config.reviewedAt : undefined,
    routeSources.length ? config.v9RouteReviewTerms?.reviewedAt : undefined,
  ].filter((date): date is string => Boolean(date)).sort().at(-1);
}

function resolveRedemptionEligibility(config: RedemptionBackstopConfig, today: string): EligibilityFact | null {
  if (config.routeStatus === "suspended") {
    const suspension = config.routeSuspension;
    if (!suspension) return null;
    const sources = suspension.sources
      .filter((source) => isCitationPageUrl(source.url))
      .map((source) => ({ label: sourceLabelFromUrl(source.url), href: source.url }));
    return sources.length ? { holder: null, value: "Route suspended", reviewedAt: suspension.reviewedAt, sources } : null;
  }
  const configSources = docsSupporting(config.docs, "access");
  const routeSources = docsSupporting(config.v9RouteReviewTerms?.docs, "access");
  const accessSources = mergeRowSources(configSources, routeSources);
  if (accessSources.length === 0) return null;
  const physicalRoute = config.physicalToUsd;
  if (physicalRoute) {
    if (physicalRoute.reviewExpiresAt < today) return null;
    // The config's access-scoped docs are the issuer terms; the physical
    // evidence array also carries LBMA and dealer-model sources that cannot
    // support an issuer eligibility claim.
    return {
      holder: physicalRoute.eligibility,
      value: REDEMPTION_HOLDER_ELIGIBILITY_LABELS[physicalRoute.eligibility],
      reviewedAt: physicalRoute.reviewedAt,
      sources: accessSources,
    };
  }
  const eligibility = config.holderEligibility ?? resolveDefaultHolderEligibility(config);
  const reviewedAt = latestSupportingReview(config, configSources, routeSources);
  if (eligibility === "unknown" || !reviewedAt) return null;
  return {
    holder: eligibility,
    value: REDEMPTION_HOLDER_ELIGIBILITY_LABELS[eligibility],
    reviewedAt,
    sources: accessSources,
  };
}

interface RedemptionMinimum extends RedemptionFact {
  unit: "usd" | "physical" | "bar-deposit";
  reviewedAt: string;
}

function resolveRedemptionMinimum(
  config: RedemptionBackstopConfig,
  coin: StablecoinMeta,
  today: string,
): RedemptionMinimum | null {
  const sources = mergeRowSources(
    docsSupporting(config.docs, "access"),
    docsSupporting(config.v9RouteReviewTerms?.docs, "access"),
  );
  if (sources.length === 0) return null;
  const reviewedMinimum = config.v9RouteReviewTerms?.minRedeemUsd;
  if (reviewedMinimum !== undefined) {
    if (!Number.isFinite(reviewedMinimum)) return null;
    const reviewedAt = config.v9RouteReviewTerms?.reviewedAt ?? config.reviewedAt;
    return reviewedAt ? { value: formatUsdAmount(reviewedMinimum), unit: "usd", reviewedAt, sources } : null;
  }
  const physical = resolvePhysicalMinimumTokens(config, today);
  if (!physical) return null;
  const amount = `${formatTokenAmount(physical.tokens)} ${coin.symbol}`;
  const deposit = config.physicalToUsd?.barClass === "good-delivery";
  return {
    value: deposit ? `${amount} deposit for a full bar; excess tokens returned` : amount,
    unit: deposit ? "bar-deposit" : "physical",
    reviewedAt: physical.reviewedAt,
    sources,
  };
}

function resolveFeeBasisReviewedAt(
  override: ReviewedRedemptionTerms["compactFeeBasis"],
  config: RedemptionBackstopConfig,
  today: string,
): string | null {
  switch (override.termsClock) {
    case "config":
      return config.reviewedAt ?? null;
    case "route-review-terms":
      return config.v9RouteReviewTerms?.reviewedAt ?? null;
    case "physical": {
      const route = config.physicalToUsd;
      if (!route || route.reviewExpiresAt < today) return null;
      return route.reviewedAt;
    }
  }
}

function resolveRedemptionFeeBasis(
  config: RedemptionBackstopConfig,
  coinId: string,
  today: string,
): RedemptionFact | null {
  const feeDescription = config.costModel.feeDescription?.trim();
  if (!feeDescription) return null;
  const configSources = docsSupporting(config.docs, "fees");
  const routeSources = docsSupporting(config.v9RouteReviewTerms?.docs, "fees");
  const sources = mergeRowSources(configSources, routeSources);
  if (sources.length === 0) return null;
  const override = COMPACT_REDEMPTION_FEE_TERMS[coinId];
  if (override) {
    const reviewedAt = resolveFeeBasisReviewedAt(override, config, today);
    return reviewedAt ? { value: override.feeBasis, reviewedAt, sources } : null;
  }
  // Only a fee-scoped review can date this claim. An effective date or a
  // contract read in the prose can rule out an older review, never supply one.
  const reviewedAt = latestSupportingReview(config, configSources, routeSources);
  const citedDates = feeDescription.match(/\b(?:\d{4}-\d{2}-\d{2}|[A-Za-z]{3,9} \d{1,2},? \d{4}|\d{1,2} [A-Za-z]{3,9} \d{4})\b/g) ?? [];
  const dated = reviewedAt && citedDates.every((date) => Date.parse(`${date} UTC`) <= Date.parse(reviewedAt));
  return { value: feeDescription, reviewedAt: dated ? reviewedAt : null, sources };
}

/** No source group or clock can stand in for a different redemption claim. */
export function resolveRedemptionFacts(coin: StablecoinMeta, nowSec = Math.floor(Date.now() / 1000)) {
  const config = getCurrentRedemptionConfig(coin.id, nowSec);
  const today = new Date(nowSec * 1000).toISOString().slice(0, 10);
  const open = config && config.routeStatus !== "suspended";
  return {
    config,
    eligibility: config ? resolveRedemptionEligibility(config, today) : null,
    minimum: open ? resolveRedemptionMinimum(config, coin, today) : null,
    feeBasis: open ? resolveRedemptionFeeBasis(config, coin.id, today) : null,
  };
}

const REDEMPTION_ELIGIBILITY_SUBJECTS: Record<RedemptionHolderEligibility, string | null> = {
  "any-holder": "any holder",
  "verified-customer": "customers the issuer has verified",
  "whitelisted-primary": "whitelisted primary-market participants",
  "pre-incident-holder": "holders from before a recorded incident",
  "issuer-discretionary": "holders the issuer accepts case by case",
  unknown: null,
};

export function describeRedemptionFact(coin: StablecoinMeta): string | null {
  const { config, eligibility } = resolveRedemptionFacts(coin);
  if (config?.routeStatus === "suspended") return "its reviewed redemption route is suspended";
  const holder = eligibility?.holder;
  if (!holder || holder === "unknown") return null;
  return holder === "any-holder"
    ? "any holder can use its reviewed redemption route"
    : `direct redemption is limited to ${REDEMPTION_ELIGIBILITY_SUBJECTS[holder]}`;
}

interface RedemptionDisplayQualification {
  /** Who can redeem, for what; replaces the generic eligibility and output clause. */
  route?: string;
  settlement?: string;
  /** Primary records the qualification rests on, rendered as answer links. */
  sources?: readonly { label: string; url: string }[];
}

// Preserve narrower route and settlement terms without overriding dated fee evidence.
const REDEMPTION_DISPLAY_QUALIFICATIONS: Readonly<Record<string, RedemptionDisplayQualification>> = {
  "usdgo-osl": {
    route: "onboarded Anchorage Digital Bank clients can redeem USDGO for US dollars at par; holders who are not clients have no contractual redemption right until onboarded",
    settlement: "Completed-payout timing is not bounded by the reviewed sources; Pharos records no public payout-timing bound for this route.",
    sources: [
      { label: "Anchorage covered stablecoin terms", url: "https://www.anchorage.com/anchorage-digital-bank-n-a-covered-stablecoin-terms" },
      { label: "fee schedule", url: "https://www.anchorage.com/anchorage-digital-bank-n-a-covered-stablecoin-service-fee-schedule" },
      { label: "reserve examination", url: "https://www.anchorage.com/platform/usdgo-reserve-attestations" },
    ],
  },
  "thbill-theo": {
    settlement: "Theo's documentation states T+1 and its product page T+0; Pharos adopts neither as a bound.",
  },
  "rlusd-ripple": {
    settlement: "Pharos has not established a payout-time bound for this route.",
  },
  "chfau-allunity": {
    settlement: "AllUnity's Redemption Policy aims to complete a redemption within five business days after documentation is fully received and verified; that is a target, not a guaranteed bank-credit deadline.",
  },
  "usdpt-western-union": {
    settlement: "The reviewed Anchorage disclosures publish no redemption completion timeframe; the terms commit only to commercially reasonable efforts to process requests promptly.",
  },
  "alusd-alchemix": {
    route: "any holder on Ethereum, Optimism, or Arbitrum can queue alUSD in the V3 Transmuter for chain-specific mixUSDC MYT vault shares (subject to per-chain deposit caps and V3 issuance); unwrapping MYT shares to USDC is a separate vault withdrawal",
    settlement: "Requests vest over a fixed block term set at deposit: nominally about 120.8 days on Ethereum, 90 days on Optimism, and 152.2 days on Arbitrum at the reviewed blocks.",
    sources: [
      { label: "Alchemix V3 Transmuter docs", url: "https://docs.alchemix.fi/user/concepts/transmuter" },
      { label: "pinned Transmuter.sol", url: "https://github.com/alchemix-finance/v3/blob/356aba99fc35f6475c8006fab1b2bffd21d008ca/src/Transmuter.sol" },
    ],
  },
  "alusdb-alchemix": {
    route: "any holder on Base can queue alUSDb in the V3 Transmuter for Base mixUSDC MYT vault shares (subject to V3 issuance and deposit cap); unwrapping MYT shares to USDC is a separate vault withdrawal",
    settlement: "Requests vest over a fixed block term set at deposit: nominally 28 days (12,096,000 Base blocks at 200 ms) at the reviewed block.",
    sources: [
      { label: "Alchemix V3 Transmuter docs", url: "https://docs.alchemix.fi/user/concepts/transmuter" },
      { label: "Base Transmuter contract", url: "https://basescan.org/address/0x5b1c7180c630d3b2b6782df70f43ae5ea80425ba" },
      { label: "pinned Transmuter.sol", url: "https://github.com/alchemix-finance/v3/blob/356aba99fc35f6475c8006fab1b2bffd21d008ca/src/Transmuter.sol" },
    ],
  },
};

const REDEMPTION_SETTLEMENT_SENTENCES: Record<RedemptionSettlementModel, string> = {
  atomic: "Redemption settles atomically on-chain.",
  immediate: "Settlement is immediate.",
  "same-day": "Settlement is same-day.",
  days: "Settlement takes multiple days.",
  queued: "Requests go through a redemption queue.",
};

function describeRedemptionOutput(config: RedemptionBackstopConfig): string {
  const outputSymbols = config.outputAssets?.map((asset) =>
    asset.startsWith("asset:") ? asset.slice("asset:".length).toUpperCase() : TRACKED_META_BY_ID.get(asset)?.symbol,
  );
  if (outputSymbols?.length && outputSymbols.every((symbol): symbol is string => Boolean(symbol))) {
    const listed = outputSymbols.slice(0, 3);
    const rest = outputSymbols.length - listed.length;
    return `for ${formatProseList(rest > 0 ? [...listed, `${rest} other assets`] : listed)}`;
  }
  // A reviewed fiat payout is a known identity; only an output the review
  // could not identify stays unresolved.
  const hasUnresolvedIdentity = config.unresolvedOutputAssetKeys?.some((key) => !key.startsWith("fiat:"));
  if (hasUnresolvedIdentity) {
    return `for an unresolved output asset`;
  }
  switch (config.outputAssetType) {
    case "stable-single":
      return `for a single stable asset, such as cash or a stablecoin`;
    case "stable-basket":
      return `for a basket of stable assets`;
    case "bluechip-collateral":
      return `for blue-chip crypto collateral`;
    case "physical-commodity-delivery":
      return `for physical metal`;
    case "mixed-collateral":
      return `for a mix of collateral assets`;
    case "nav":
      return `at its net asset value`;
  }
}

export function buildRedemptionAnswer(coin: StablecoinMeta): string | null {
  if (!isActiveStablecoinMeta(coin)) return null;
  const { config, eligibility, minimum, feeBasis } = resolveRedemptionFacts(coin);
  if (!config) return null;
  if (config.routeStatus === "suspended") {
    return eligibility
      ? `Pharos records the reviewed redemption route for ${coin.symbol} as suspended (reviewed ${eligibility.reviewedAt}).`
      : `Pharos records the reviewed redemption route for ${coin.symbol} as suspended.`;
  }
  const qualification = REDEMPTION_DISPLAY_QUALIFICATIONS[coin.id];
  const access = formatRedemptionFact(eligibility);
  const output = describeRedemptionOutput(config);
  const fee = formatRedemptionFact(feeBasis);
  const minimumArticle = minimum?.unit === "bar-deposit" ? "a " : "";
  const settlement = config.v9RouteReviewTerms?.missingScoringFields?.includes("settlement")
    || config.physicalCommodityDelivery?.deliveryTermsUnbounded
    ? "The reviewed terms do not establish a payout deadline."
    : REDEMPTION_SETTLEMENT_SENTENCES[resolveReviewedRedemptionSettlement(config)];
  return [
    qualification?.route && access
      ? `Under the route Pharos reviewed, ${qualification.route}.`
      : `${coin.symbol} redeems ${output}. ${access
          ? `Pharos lists direct access as “${access}”.`
          : "Pharos has not linked a public source for who qualifies."}`,
    minimum ? `The redemption minimum is ${minimumArticle}${formatRedemptionFact(minimum)}.` : null,
    qualification?.settlement ?? settlement,
    fee ? `Fee basis — ${fee.replace(/\.$/, "")}.` : null,
    qualification?.sources
      ? `Sources: ${formatProseList(qualification.sources.map((source) => `[${source.label}](${source.url})`))}.`
      : null,
    "Whether a given holder qualifies is set by the route's own terms, not by this summary.",
  ]
    .filter(Boolean)
    .join(" ");
}
