import type { Edition, MapPsi, PreparedMapData } from "./inputs";
import {
  type MapCoin,
  OUTER_TIERS,
  type SubgradeLane,
  TIER_ORDER,
  type Tier,
  compareMapCoinSupply,
  knownMapSupply,
  mapLabel,
  subgradeLaneForGrade,
  tierRange,
} from "./layout";
import { formatSafetyMapUsd as formatUsdCompact, formatScore } from "@shared/lib/format";
import type { DigestSafetyMapSummary } from "@shared/types/digest-safety-map-contract";

export function buildPsiSubtitle(psi: Pick<MapPsi, "score" | "band" | "basis">): string {
  return `PSI ${formatScore(psi.score)} · ${psi.band} · ${psi.basis}`;
}

export interface FloorMcapByTier {
  a: number;
  other: number;
}

interface ChartKeyTier {
  tier: Tier;
  range: string;
  count: number;
  share: number;
  mcap: number;
}

export interface ChartKeyData {
  tiers: readonly ChartKeyTier[];
  totalMcap: number;
  floorMcapByTier: FloorMcapByTier;
  lanes: SubgradeLaneSummary;
}

export interface SubgradeLaneSummary {
  counts: Record<SubgradeLane, number>;
  splitTiers: Tier[];
  baseOnlyTiers: Tier[];
}

export interface TierSummary {
  tier: Tier;
  range: string;
  count: number;
  mcap: number;
  share: number;
  leaders: Array<{ id: string; symbol: string; score: number; mcap: number }>;
}

export function summarizeMapCoins(coins: readonly MapCoin[]): TierSummary[] {
  const totalMcap = knownMapSupply(coins);
  const byTier = new Map<Tier, MapCoin[]>(TIER_ORDER.map((tier) => [tier, coins.filter((coin) => coin.tier === tier)]));
  return TIER_ORDER.map((tier) => {
    const tierCoins = byTier.get(tier) ?? [];
    const tierMcap = knownMapSupply(tierCoins);
    return {
      tier,
      range: tierRange(tier),
      count: tierCoins.length,
      mcap: tierMcap,
      share: totalMcap > 0 ? (tierMcap / totalMcap) * 100 : 0,
      leaders: tierCoins.filter((coin): coin is MapCoin & { mcap: number } => coin.mcap !== null)
        .sort(compareMapCoinSupply)
        .slice(0, 3)
        .map((coin) => ({ id: coin.id, symbol: mapLabel(coin.symbol), score: coin.score, mcap: coin.mcap })),
    };
  });
}

export function summarizeSubgradeLanes(coins: readonly MapCoin[]): SubgradeLaneSummary {
  const outerCoins = coins.filter((coin) => coin.tier !== "A");
  const counts: Record<SubgradeLane, number> = { plus: 0, base: 0, minus: 0 };
  for (const coin of outerCoins) counts[subgradeLaneForGrade(coin.grade)] += 1;
  const splitTiers: Tier[] = [];
  const baseOnlyTiers: Tier[] = [];
  for (const tier of OUTER_TIERS) {
    const lanes = new Set(outerCoins.filter((coin) => coin.tier === tier).map((coin) => subgradeLaneForGrade(coin.grade)));
    if (lanes.size > 1) splitTiers.push(tier);
    else if (lanes.size === 1 && lanes.has("base")) baseOnlyTiers.push(tier);
  }
  return { counts, splitTiers, baseOnlyTiers };
}

type MapSummary = DigestSafetyMapSummary & {
  supplyCoverage: NonNullable<DigestSafetyMapSummary["supplyCoverage"]>;
};

export function buildMapSummary({
  date,
  asOfSec,
  methodologyVersion,
  gradedCount,
  notRatedCount,
  totalMcap,
  graded,
  floorMcapByTier,
  tiers,
}: {
  date: string;
  asOfSec: number;
  methodologyVersion: string;
  gradedCount: number;
  notRatedCount: number;
  totalMcap: number;
  graded: readonly MapCoin[];
  floorMcapByTier: FloorMcapByTier;
  tiers: readonly TierSummary[];
}): MapSummary {
  return {
    date,
    asOfSec,
    methodologyVersion,
    gradedCount,
    notRatedCount,
    totalMcapUsd: totalMcap,
    supplyCoverage: {
      complete: graded.every((coin) => coin.mcap !== null),
      observedCount: graded.filter((coin) => coin.mcap !== null).length,
      unavailableCount: graded.filter((coin) => coin.mcap === null).length,
      unavailableById: Object.fromEntries(graded.filter((coin) => coin.mcap === null).map((coin) => [coin.id, coin.supplyUnavailableReason ?? "absent"])),
      shareBasis: "known-mapped-supply",
    },
    floorMcapByTier,
    tiers: tiers.map((tier) => ({
      tier: tier.tier,
      range: tier.range,
      count: tier.count,
      mcapUsd: tier.mcap,
      sharePct: tier.share,
      leaders: tier.leaders.slice(0, 3).map((leader) => ({
        symbol: leader.symbol,
        score: leader.score,
        mcapUsd: leader.mcap,
      })),
    })),
  };
}

export function buildAltText({
  tiers,
  lanes,
  psi,
  stampLabel,
  gradedCount,
  notRatedCount,
  totalMcap,
  floorMcapByTier,
  methodologyVersion,
  dateLabel,
}: {
  tiers: readonly TierSummary[];
  lanes: SubgradeLaneSummary;
  psi: MapPsi;
  stampLabel: string;
  gradedCount: number;
  notRatedCount: number;
  totalMcap: number;
  floorMcapByTier: FloorMcapByTier;
  methodologyVersion: string;
  dateLabel: string;
}): string {
  const sentences = [
    `The Stablecoin Safety Map, ${stampLabel}, by Pharos.`,
    `${buildPsiSubtitle(psi)} at render time.`,
    `All ${gradedCount} graded stablecoins in five discrete grade bands: A at the centre, then B, C, D, and F outward; orbit = grade band, not a continuous score; bubble area tracks circulating supply above a per-tier minimum marker (A below ~${formatUsdCompact(floorMcapByTier.a)}, B-F below ~${formatUsdCompact(floorMcapByTier.other)}); assets below those thresholds or with unavailable supply share a fixed presence marker; ${formatUsdCompact(totalMcap)} known mapped supply subtotal.`,
    `Published sub-grades set bounded radial lanes${lanes.splitTiers.length > 0 ? ` in ${lanes.splitTiers.join(" and ")}` : ""}: plus grades sit slightly inward, unmodified grades sit on the guide, and minus grades sit slightly outward${lanes.baseOnlyTiers.length > 0 ? `; ${lanes.baseOnlyTiers.join(" and ")} contain only unmodified grades and remain on the guide` : ""}.`,
    `Methodology v${methodologyVersion}, data as of ${dateLabel}.`,
  ];
  for (const tier of tiers) {
    const leaders = tier.leaders.map((l) => `${l.symbol} ${l.score} (${formatUsdCompact(l.mcap)})`).join(", ");
    sentences.push(
      `${tier.tier} tier (score ${tier.range}): ${tier.count} coins, ${formatUsdCompact(tier.mcap)} known subtotal, ${tier.share.toFixed(1)}% of known mapped supply — led by ${leaders}.`,
    );
  }
  if (notRatedCount > 0) sentences.push(`${notRatedCount} coins in scoring, not yet rated.`);
  sentences.push("Full interactive rankings at pharos.watch.");
  return sentences.join(" ");
}

export function buildTierTable(tiers: readonly TierSummary[]): string {
  const rows = tiers.map(
    (tier) =>
      `| ${tier.tier} | ${tier.range} | ${tier.count} | ${formatUsdCompact(tier.mcap)} | ${tier.share.toFixed(1)}% | ${tier.leaders
        .map((l) => `${l.symbol} ${l.score}`)
        .join(", ")} |`,
  );
  return ["| Tier | Score | Coins | Known supply subtotal | Share of known supply | Largest |", "| --- | --- | --- | --- | --- | --- |", ...rows].join("\n");
}

export function buildMapSidecars(
  prepared: PreparedMapData,
  scene: { annotations: readonly unknown[]; totalMcap: number; floorMcapByTier: FloorMcapByTier; altText: string },
  edition: Edition, runDate: string, renderedAtSec: number, bytes: number,
) {
  const { reportCardsResult, reportCards, psi, supplyFreshness, graded, unjoined, notRatedCount, tiers, missingLogos } = prepared;
  const { annotations, totalMcap, floorMcapByTier, altText } = scene;
  const table = buildTierTable(tiers);
  const mapSummary = buildMapSummary({
    date: runDate,
    asOfSec: reportCards.asOfSec,
    methodologyVersion: reportCards.methodologyVersion,
    gradedCount: graded.length,
    notRatedCount,
    totalMcap,
    graded,
    floorMcapByTier,
    tiers,
  });
  const counts = {
    graded: graded.length,
    notRated: notRatedCount,
    unjoined: unjoined.length,
    missingLogos: missingLogos.length,
    chipsDrawn: annotations.length,
    chipsDropped: 0,
    byTier: Object.fromEntries(tiers.map((tier) => [tier.tier, tier.count])),
  };

  const alt = { edition, date: runDate, asOfSec: reportCards.asOfSec, psi, supplyFreshness, altText, table, tiers };
  const manifest = {
    edition,
    date: runDate,
    publicationStatus: reportCardsResult.publicationStatus,
    renderedAt: new Date(renderedAtSec * 1000).toISOString(),
    renderedAtSec,
    asOfSec: reportCards.asOfSec,
    methodologyVersion: reportCards.methodologyVersion,
    updatedAt: reportCards.updatedAt,
    publicationHealth: reportCards.publicationHealth,
    supplyFreshness,
    counts,
    totalMcap,
    bytes,
    mapSummary,
  };
  return { table, alt, manifest };
}
