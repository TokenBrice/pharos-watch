import {
  CLIENT_ACTIVE_STABLECOINS as ACTIVE_STABLECOINS,
  CLIENT_TRACKED_STABLECOINS,
  type StablecoinClientMeta,
} from "@shared/lib/stablecoins/client-registry";
import { isPreLaunchStablecoinMeta } from "@shared/lib/stablecoins/status";
import { isTokenizedFundListingClass } from "@shared/lib/stablecoins/listing-class";
import { pegCurrencyToFilterTag } from "@shared/lib/filter-tags";
import { formatProseList } from "@shared/lib/format";
import type { PegCurrency } from "@shared/types/core";
import { isLaunchedAwaitingData } from "@/lib/pre-launch";
import { BACKING_LABELS_SHORT, GOVERNANCE_LABELS_SHORT } from "@shared/lib/classification";
import {
  ACTIVE_PEGS,
  PEG_HUB_SLUGS,
  PEG_INTRO,
  PEG_LABELS,
  PEG_LABELS_SHORT,
  PEG_MARKET_CONTEXT,
  PEG_SLUGS,
  PRE_LAUNCH_HUB_PEGS,
} from "@/lib/peg-landing";

export interface PegTaxonomyPage {
  slug: string;
  value: PegCurrency;
  href: string;
  title: string;
  shortLabel: string;
  description: string;
  intro: string;
  topCoins: StablecoinClientMeta[];
  riskSummary: string;
  filterTag: ReturnType<typeof pegCurrencyToFilterTag>;
  /** Active coins, or only future launches for the directory badge. */
  coins: StablecoinClientMeta[];
  /** Active tokenized funds on this peg: listed beside the hub, never cohort members, counts or table rows. */
  trackedFunds: StablecoinClientMeta[];
  /** Full pre-launch registry cohort for both upcoming and launched-awaiting-tracking cards. */
  upcomingCoins: StablecoinClientMeta[];
  /** Every tracked coin on this peg is pre-launch: no live table, no risk ranking yet. */
  preLaunchOnly: boolean;
}

/** The root " | Pharos" title template brings these cores to at most 60 characters. */
const MAX_TITLE_CORE_LENGTH = 51;

function firstWithinTitleBudget(candidates: readonly string[]): string {
  return candidates.find((candidate) => candidate.length <= MAX_TITLE_CORE_LENGTH) ?? candidates[candidates.length - 1];
}

function formatCoinList(coins: readonly Pick<StablecoinClientMeta, "name" | "symbol">[]): string {
  if (coins.length === 0) return "tracked assets";
  return formatProseList(coins.slice(0, 3).map((coin) => `${coin.name} (${coin.symbol})`));
}

function formatCoinSymbolList(coins: readonly Pick<StablecoinClientMeta, "symbol">[]): string {
  if (coins.length === 0) return "tracked assets";
  if (coins.length === 1) return coins[0].symbol;
  return `${coins.slice(0, -1).map((coin) => coin.symbol).join(", ")} & ${coins.at(-1)!.symbol}`;
}

function getDescriptionCoins(peg: PegCurrency, primaryCoins: readonly StablecoinClientMeta[]): StablecoinClientMeta[] {
  if (peg !== "BRL") return primaryCoins.slice(0, 4);
  // Keep the BRL editorial examples only while they remain in the active cohort.
  const examples = ["BRZ", "BRLA", "BRL1", "WBRL"];
  return [
    ...examples.flatMap((symbol) => primaryCoins.filter((coin) => coin.symbol === symbol)),
    ...primaryCoins.filter((coin) => !examples.includes(coin.symbol)),
  ].slice(0, 4);
}

function getTrackedCountLabel(count: number): string {
  return `${count} tracked stablecoin${count === 1 ? "" : "s"}`;
}

function buildPegTaxonomyTitle(peg: PegCurrency, shortLabel: string, coins: readonly StablecoinClientMeta[]): string {
  if (peg === "GOLD" || peg === "SILVER") return `${shortLabel} Stablecoins and Tokenized ${shortLabel}`;
  const name = peg === "VAR" ? shortLabel : `${shortLabel} (${peg})`;
  if (coins.length === 1) {
    const { symbol } = coins[0];
    return firstWithinTitleBudget([
      `${symbol}: ${name} Stablecoin Risk & Peg`,
      `${symbol}: ${name} Stablecoin`,
      `${symbol}: ${peg} Stablecoin Risk & Peg`,
    ]);
  }
  return firstWithinTitleBudget([
    `${name} Stablecoins: ${coins.length} Tracked`,
    `${name} Stablecoins`,
  ]);
}

/** A pre-launch-only hub ranks nothing yet, so its title names the launches instead. */
function buildPreLaunchPegTaxonomyTitle(peg: PegCurrency, shortLabel: string, count: number, launched: number): string {
  if (launched > 0) {
    const split = `${launched} Launched, ${count} Upcoming`;
    return firstWithinTitleBudget([`${shortLabel} (${peg}) Stablecoins: ${split}`, `${peg} Stablecoins: ${split}`]);
  }
  const name = `${shortLabel} (${peg})`;
  return firstWithinTitleBudget([
    `${name} Stablecoins: ${count} Upcoming Launches`,
    `${name} Stablecoins: ${count} Upcoming`,
  ]);
}

function getUpcomingPegCoins(peg: PegCurrency): StablecoinClientMeta[] {
  return CLIENT_TRACKED_STABLECOINS.filter(
    (coin) => isPreLaunchStablecoinMeta(coin) && coin.flags.pegCurrency === peg,
  );
}

function getLargestEntry<T extends string>(counts: Map<T, number>): [T, number] | null {
  let largest: [T, number] | null = null;

  for (const entry of counts.entries()) {
    if (!largest || entry[1] > largest[1]) {
      largest = entry;
    }
  }

  return largest;
}

function buildCountMap<T extends string>(
  coins: readonly StablecoinClientMeta[],
  getValue: (coin: StablecoinClientMeta) => T,
): Map<T, number> {
  const counts = new Map<T, number>();
  for (const coin of coins) {
    const value = getValue(coin);
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return counts;
}

function buildPegRiskSummary({
  coins,
  shortLabel,
}: {
  coins: readonly StablecoinClientMeta[];
  shortLabel: string;
}): string {
  const backingEntry = getLargestEntry(buildCountMap(coins, (coin) => coin.flags.backing));
  const governanceEntry = getLargestEntry(buildCountMap(coins, (coin) => coin.flags.governance));
  const blacklistableCount = coins.filter((coin) => coin.blacklistStatus === true).length;
  const backingLabel = backingEntry ? BACKING_LABELS_SHORT[backingEntry[0]] ?? backingEntry[0] : "mixed backing";
  const governanceLabel = governanceEntry
    ? GOVERNANCE_LABELS_SHORT[governanceEntry[0]] ?? governanceEntry[0]
    : "mixed governance";

  return `${shortLabel} risk review starts with ${backingLabel.toLowerCase()} backing and ${governanceLabel.toLowerCase()} governance, the largest categories in this cohort. ${blacklistableCount > 0 ? `${blacklistableCount} tracked coin${blacklistableCount === 1 ? "" : "s"} in the cohort can be directly frozen or denylisted.` : "No tracked coin in this cohort is marked as directly freezable in the static registry."}`;
}

function buildPegIntro({
  peg,
  coins,
  topCoins,
}: {
  peg: PegCurrency;
  coins: readonly StablecoinClientMeta[];
  topCoins: readonly StablecoinClientMeta[];
}): string {
  const baseIntro = peg === "MYR"
    ? "Malaysian ringgit stablecoins target one MYR per token. MYRC’s October 2026 reserve examination recorded ringgit bank deposits and units in the Halogen Shariah MYR Liquid Fund and the Kenanga Islamic Money Market Fund."
    : PEG_INTRO[peg] ?? `Tracked stablecoins pegged to ${PEG_LABELS[peg]}.`;
  const marketContext = PEG_MARKET_CONTEXT[peg];
  const coinText = topCoins.length > 0 ? ` The cohort includes ${formatCoinList(topCoins)}.` : "";

  return `${baseIntro} Pharos currently maps ${getTrackedCountLabel(coins.length)} in this cohort.${coinText}${marketContext ? ` ${marketContext}` : ""}`;
}

/** Hubs for pegs with at least one active coin (market, chain and search surfaces read these). */
export const PEG_TAXONOMY_PAGES: readonly PegTaxonomyPage[] = ACTIVE_PEGS.map((peg) => {
  const slug = PEG_SLUGS[peg];
  // Listing policy 2.0: the cohort is stablecoins only, so funds never set its count, title or table.
  const pegMembers = ACTIVE_STABLECOINS.filter((coin) => coin.flags.pegCurrency === peg);
  const coins = pegMembers.filter((coin) => !isTokenizedFundListingClass(coin.listingClass));
  const shortLabel = PEG_LABELS_SHORT[peg];
  const primaryCoins = coins.filter((coin) => !coin.variantOf);
  const topCoins = (primaryCoins.length > 0 ? primaryCoins : coins).slice(0, 3);
  const descriptionCoins = getDescriptionCoins(peg, primaryCoins);
  const symbols = formatCoinSymbolList(descriptionCoins.length ? descriptionCoins : coins.slice(0, 1));
  const riskSummary = buildPegRiskSummary({ coins, shortLabel });

  return {
    slug: slug!,
    value: peg,
    href: `/stablecoins/${slug}/`,
    title: buildPegTaxonomyTitle(peg, shortLabel, coins),
    shortLabel,
    description: `${getTrackedCountLabel(coins.length)} referencing ${PEG_LABELS[peg]} (${symbols}). Review peg stability, liquidity, Safety Scores and reserve evidence.`,
    intro: buildPegIntro({ peg, coins, topCoins }),
    topCoins,
    riskSummary,
    filterTag: pegCurrencyToFilterTag(peg),
    coins,
    trackedFunds: pegMembers.filter((coin) => isTokenizedFundListingClass(coin.listingClass)),
    upcomingCoins: getUpcomingPegCoins(peg),
    preLaunchOnly: false,
  };
});

export function partitionPegLaunches(coins: readonly StablecoinClientMeta[]) {
  return {
    launched: coins.filter(isLaunchedAwaitingData),
    announced: coins.filter((coin) => !isLaunchedAwaitingData(coin)),
  };
}

export function getPegLaunchFaq({ shortLabel, upcomingCoins, riskSummary }: PegTaxonomyPage) {
  const { launched, announced } = partitionPegLaunches(upcomingCoins);
  return [
    ...(launched.length ? [{
      question: `Which ${shortLabel} stablecoins have launched but still await tracking?`,
      answer: `${formatProseList(launched.map((coin) => coin.symbol))} ${launched.length === 1 ? "has" : "have"} launched. Pharos is waiting for reliable price and supply data.`,
    }] : []),
    ...(announced.length ? [{
      question: `Which ${shortLabel} stablecoins does Pharos track before launch?`,
      answer: `Pharos follows ${announced.length} announced project${announced.length === 1 ? "" : "s"} (${formatProseList(announced.map((coin) => coin.symbol))}). Each profile records the issuer, the stated peg and the reported launch phase.`,
    }, {
      question: `What do target launch dates mean for ${shortLabel} stablecoins?`,
      answer: "Target dates reflect issuer schedules. Dates can change, and restricted access and testing may precede a public release.",
    }] : []),
    { question: `When will the ${shortLabel} hub show market data?`, answer: riskSummary },
  ];
}

/**
 * Hubs for pegs whose tracked coins are all pre-launch (owner decision D3).
 * Copy names launches only: there is no live table, price or risk grade yet.
 */
export const PRE_LAUNCH_PEG_TAXONOMY_PAGES: readonly PegTaxonomyPage[] = PRE_LAUNCH_HUB_PEGS.map((peg) => {
  const slug = PEG_HUB_SLUGS[peg];
  const upcomingCoins = getUpcomingPegCoins(peg);
  const { launched, announced: coins } = partitionPegLaunches(upcomingCoins);
  const shortLabel = PEG_LABELS_SHORT[peg];
  const primaryCoins = coins.filter((coin) => !coin.variantOf);
  const topCoins = (primaryCoins.length > 0 ? primaryCoins : coins).slice(0, 4);
  const count = coins.length;
  const status = launched.length
    ? `${formatProseList(launched.map((coin) => coin.symbol))} ${launched.length === 1 ? "has" : "have"} launched. Market tracking is pending. `
    : "";

  return {
    slug: slug!,
    value: peg,
    href: `/stablecoins/${slug}/`,
    title: buildPreLaunchPegTaxonomyTitle(peg, shortLabel, count, launched.length),
    shortLabel,
    description: count
      ? `${status}Pharos lists ${count} upcoming ${shortLabel} stablecoin${count === 1 ? "" : "s"} (${formatCoinSymbolList(topCoins)}). Follow target dates and issuer milestones.`
      : `${status}Explore the issuers, launch dates and milestones for these ${shortLabel} stablecoins.`,
    intro: PEG_MARKET_CONTEXT[peg] ?? PEG_INTRO[peg] ?? `These stablecoins target ${PEG_LABELS[peg]}.`,
    topCoins,
    riskSummary: `An issuer can launch before Pharos has reliable price and supply data. The ${shortLabel} market table opens when a project qualifies for live tracking.`,
    filterTag: pegCurrencyToFilterTag(peg),
    coins,
    trackedFunds: [],
    upcomingCoins,
    preLaunchOnly: true,
  };
});

/** Every `/stablecoins/<peg>/` hub the route prerenders, sitemap and route inventory included. */
export const PEG_HUB_PAGES: readonly PegTaxonomyPage[] = [...PEG_TAXONOMY_PAGES, ...PRE_LAUNCH_PEG_TAXONOMY_PAGES];

export const PEG_TAXONOMY_PAGE_BY_SLUG = new Map(
  PEG_HUB_PAGES.map((page) => [page.slug, page]),
);

/** The peg directory and related hub links use the same regions. */
const PEG_REGIONS: readonly { label: string; note: string; pegs: readonly PegCurrency[] }[] = [
  {
    label: "Europe & Central Asia",
    note: "Euro, sterling, Swiss franc and other regional currency tokens; issuers serving the EU fall under MiCA's e-money token rules.",
    pegs: ["EUR", "GBP", "CHF", "CZK", "PLN", "UAH", "TRY", "RUB", "KGS"],
  },
  {
    label: "Asia-Pacific",
    note: "Yen, won, Singapore dollar, Australian dollar and other Asia-Pacific currency tokens, with licensing that differs by jurisdiction and issuer.",
    pegs: ["JPY", "KRW", "SGD", "HKD", "CNY", "CNH", "INR", "IDR", "MYR", "PHP", "VND", "AUD", "NZD"],
  },
  {
    label: "Americas",
    note: "Brazilian real, Mexican peso and other Latin American currency tokens aimed at local on-ramps, payments and remittances, plus Canadian dollar coins.",
    pegs: ["USD", "CAD", "BRL", "MXN", "ARS", "COP", "CLP", "PEN"],
  },
  {
    label: "Middle East & Africa",
    note: "Rand, naira, shilling, cedi, dirham and CFA franc tokens that bring local currencies on-chain for payments and savings.",
    pegs: ["ZAR", "NGN", "KES", "GHS", "XOF", "AED"],
  },
  {
    label: "Commodities & indexes",
    note: "Gold and silver tokens track a commodity price, and variable-reference assets follow a basket, an index or a strategy, so each is read against its own reference rather than a currency.",
    pegs: ["GOLD", "SILVER", "VAR"],
  },
];

export function groupPegHubs(pages: readonly PegTaxonomyPage[]) {
  const regions = PEG_REGIONS.map(({ label, note, pegs }) => ({
    label,
    note,
    pages: pegs.flatMap((peg) => pages.filter((page) => page.value === peg)),
  }));
  const grouped = new Set(regions.flatMap((region) => region.pages));
  const other = pages.filter((page) => !grouped.has(page));
  if (other.length > 0) regions.push({ label: "Other pegs", note: "Pegs outside the regional groups above.", pages: other });
  return regions.filter((region) => region.pages.length > 0);
}

export function getRelatedPegHubs(page: PegTaxonomyPage) {
  const regional = groupPegHubs(PEG_HUB_PAGES).find((region) => region.pages.includes(page))?.pages ?? [];
  const flagships = PEG_TAXONOMY_PAGES.filter(({ value }) => value === "USD" || value === "EUR" || value === "GOLD");
  return [...new Set([...regional, ...flagships])].filter((candidate) => candidate !== page);
}
