/**
 * Server-side registry facts and dated dataset editions for peg hubs.
 */
import complianceAsset from "@shared/data/stablecoins/coins.compliance.generated.json";
import { CAUSE_META } from "@shared/lib/cause-of-death";
import { CEMETERY_ENTRIES } from "@shared/lib/cemetery-merged";
import { BACKING_LABELS, GOVERNANCE_LABELS, getFreezeStatusLabel, getProofOfReservesLabel, lacksVerifiedReserveReport } from "@shared/lib/classification";
import { LAUNCH_PHASE_LABELS, PRE_LAUNCH_UNPHASED_LABEL } from "@shared/lib/classification/pre-launch";
import { MICA_STATUS_BADGE_STYLES } from "@shared/lib/mica";
import { sortCemeteryCoins } from "@shared/lib/cemetery";
import type { StablecoinClientMeta } from "@shared/lib/stablecoins/client-registry";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { classifySupplyAmountCoverage, parseSupplyObservationProvenance } from "@shared/lib/supply-provenance";
import { numberValue } from "@shared/lib/type-guards";
import { buildStablecoinUrl } from "@shared/lib/urls";
import type { MicaProfile } from "@shared/types/stablecoin-meta-compliance-schemas";
import type { PegCurrency } from "@shared/types/core";
import { formatRegisterDeathDate } from "@/components/cemetery/cemetery-register-model";
import { buildComparePrefillUrl } from "@/lib/compare-links";
import { PUBLIC_DATASET_CURRENT_EXPORTS } from "@/lib/datasets/public-dataset-current";
import { formatFuzzyDate, isLaunchedAwaitingData } from "@/lib/pre-launch";
import { buildSafetyScoresPreview, formatSafetyQualifierSuffix, SAFETY_SCORES_PREVIEW_MAX_ROWS } from "@/lib/safety-grade-snapshot";

/** MiCA status is shown only where EU authorization is the cohort's live question. */
const MICA_AT_A_GLANCE_PEGS: ReadonlySet<PegCurrency> = new Set<PegCurrency>(["EUR", "GBP", "CHF"]);
/** Rows shown in the static table; the directory below it links every profile. */
const AT_A_GLANCE_ROW_LIMIT = 24;

const NOT_RECORDED = "Not recorded";
const SUPPLY_DATASET = PUBLIC_DATASET_CURRENT_EXPORTS["top-stablecoins"];
const SUPPLY_BY_ID = new Map(SUPPLY_DATASET.rows.map((row) => [row.id, row]));

const MICA_STATUS_BY_ID = new Map(
  (complianceAsset as { id: string; mica?: MicaProfile }[])
    .filter((entry) => entry.mica != null)
    .map((entry) => [entry.id, entry.mica!.status] as const),
);

type AtAGlanceCoin = Pick<
  StablecoinClientMeta,
  "id" | "name" | "symbol" | "flags" | "blacklistStatus" | "launchDate" | "chainIds"
>;

export interface PegAtAGlanceRow {
  id: string;
  href: string;
  name: string;
  symbol: string;
  backing: string;
  governance: string;
  freeze: string;
  launchYear: string;
  safetyScore: string;
  reserveEvidence: string;
  supplyRank: number | null;
  supplyUnavailableReason: "partial-coverage" | "unavailable" | null;
  /** Deployment chains in the registry; "Not recorded" rather than 0 when none is listed (R1). */
  chains: string;
  /** Present only on MiCA hubs; "Not reviewed" when the sidecar has no entry. */
  mica?: string;
}

/** Reviewed freeze capability from the registry's blacklistability review. */
export function readDatedSupplyRankObservation(source?: {
  circulatingUsd?: unknown;
  supplyProvenance?: unknown;
  supplyUnavailableReason?: unknown;
}) {
  const { provenance, invalid } = parseSupplyObservationProvenance(source?.supplyProvenance);
  const coverage = classifySupplyAmountCoverage(provenance);
  const amount = numberValue(source?.circulatingUsd);
  return {
    coverage,
    amount: !invalid && coverage === "complete" && amount !== null && amount >= 0
      && source?.supplyUnavailableReason == null ? amount : null,
  };
}

export function buildCurrentSafetyScoresPreview(...args: Parameters<typeof buildSafetyScoresPreview>) {
  const preview = buildSafetyScoresPreview(...args);
  return preview?.publicationHealth.status === "current"
    && preview.publicationHealth.acceptedPublicationGenerationId === preview.identity.publicationGenerationId
    ? preview : null;
}

function describeReserveEvidence(id: string): string {
  const coin = TRACKED_META_BY_ID.get(id);
  const proof = coin?.proofOfReserves;
  if (proof) {
    const label = getProofOfReservesLabel(proof);
    const periodEnd = proof.latestReport?.periodEnd;
    return periodEnd && !lacksVerifiedReserveReport(proof) ? `${label} · ${periodEnd}` : label;
  }
  if (coin?.liveReservesConfig) return "Live reserve feed";
  if (coin?.reserveReview?.scope === "selected-slices") return "Reviewed reserve scope";
  if (coin?.reserveReview || coin?.reserves?.length) return "Reviewed reserves";
  return "—";
}

const BRL_COMPARISON = [
  {
    id: "wbrl-ripio",
    label: "wBRL",
    detail: "Ripio backs wBRL with reais. Its terms give holders no right to redeem with the issuer, so an exit depends on a buyer or an available off-ramp.",
    source: "Docs",
    citation: "Ripio wFIAT white paper",
  },
  {
    id: "brz-transfero",
    label: "BRZ",
    detail: "Transfero’s terms allow eligible holders in Brazil to redeem at one real per BRZ through an authorized distributor. The terms set no deadline for payout.",
    source: "Holder Terms",
    citation: "Transfero holder terms",
  },
  {
    id: "brl1-brl1",
    label: "BRL1",
    detail: "BRL1 uses issuer-managed redemption. The consortium reports Brazilian federal bonds, repurchase agreements and cash as backing.",
    source: "Proof of Reserve",
    citation: "BRL1 reserve disclosure",
  },
];

function buildBrlComparison(coins: readonly AtAGlanceCoin[]) {
  const entries = BRL_COMPARISON.flatMap(({ id, label, detail, source, citation }) => {
    const coin = coins.find((member) => member.id === id);
    if (!coin) return [];
    const url = TRACKED_META_BY_ID.get(id)?.links?.find((link) => link.label === source)?.url;
    return url ? [{ id, label, detail, citation, url, href: buildStablecoinUrl(id), chains: coin.chainIds }] : [];
  });
  if (entries.length !== BRL_COMPARISON.length) return null;
  return {
    entries,
    href: buildComparePrefillUrl(entries.map(({ id }) => id)),
    allOnPolygon: entries.every(({ chains }) => chains?.includes("polygon")),
  };
}

export function buildPegAtAGlanceRows(
  peg: PegCurrency,
  /** Full active, non-fund cohort from the peg taxonomy. */
  coins: readonly AtAGlanceCoin[],
) {
  const showMica = MICA_AT_A_GLANCE_PEGS.has(peg);
  const cohort = coins.map((coin) => ({
    coin,
    ...readDatedSupplyRankObservation(SUPPLY_BY_ID.get(coin.id)),
  })).sort((a, b) => (b.amount ?? -1) - (a.amount ?? -1));
  const comparableCount = cohort.filter(({ amount }) => amount !== null).length;
  const displayed = cohort.slice(0, AT_A_GLANCE_ROW_LIMIT);

  const assessedAtSec = Math.floor(Date.now() / 1000);
  const scoresById = new Map<string, string>();
  let safetyPublishedAtSec: number | null = null;
  // The existing preview caps results for the Safety Scores page. Admit the
  // full publication against each bounded group of displayed identities.
  for (let index = 0; index < displayed.length; index += SAFETY_SCORES_PREVIEW_MAX_ROWS) {
    const preview = buildCurrentSafetyScoresPreview(
      PUBLIC_DATASET_CURRENT_EXPORTS["scores-latest"],
      displayed.slice(index, index + SAFETY_SCORES_PREVIEW_MAX_ROWS).map(({ coin }) => coin),
      assessedAtSec,
    );
    if (!preview) continue;
    safetyPublishedAtSec = preview.publishedAtSec;
    for (const row of preview.rows) {
      scoresById.set(row.id, `${row.grade} (${row.score}${formatSafetyQualifierSuffix(row)})`);
    }
  }

  const rows = displayed.map(({ coin, coverage, amount }, index): PegAtAGlanceRow => {
    const chainCount = coin.chainIds?.length ?? 0;
    const micaStatus = MICA_STATUS_BY_ID.get(coin.id);
    return {
      id: coin.id,
      href: buildStablecoinUrl(coin.id),
      name: coin.name,
      symbol: coin.symbol,
      backing: BACKING_LABELS[coin.flags.backing] ?? coin.flags.backing,
      governance: GOVERNANCE_LABELS[coin.flags.governance] ?? coin.flags.governance,
      freeze: getFreezeStatusLabel(coin.blacklistStatus, "pegHubLabel"),
      launchYear: /^\d{4}/.test(coin.launchDate ?? "") ? coin.launchDate!.slice(0, 4) : NOT_RECORDED,
      safetyScore: scoresById.get(coin.id) ?? "—",
      reserveEvidence: describeReserveEvidence(coin.id),
      supplyRank: amount === null ? null : index + 1,
      supplyUnavailableReason: coverage === "partial" ? "partial-coverage" : amount === null ? "unavailable" : null,
      chains: chainCount > 0 ? String(chainCount) : NOT_RECORDED,
      ...(showMica ? { mica: micaStatus ? MICA_STATUS_BADGE_STYLES[micaStatus].label : "Not reviewed" } : {}),
    };
  });
  return {
    rows,
    brlComparison: peg === "BRL" ? buildBrlComparison(coins) : null,
    total: coins.length,
    showMica,
    comparableCount,
    supplyAsOfISO: SUPPLY_DATASET._meta.asOfISO,
    safetyPublishedAtSec,
  };
}

export interface UpcomingPegCoinEntry {
  id: string;
  href: string;
  name: string;
  symbol: string;
  /** "Testnet · target H2 2026", or the phase with "no target date set". */
  status: string;
  /** Live coin awaiting admitted data; rendered apart from the upcoming grid. */
  launched: boolean;
}

export function buildUpcomingPegCoinEntries(
  coins: readonly Pick<StablecoinClientMeta, "id" | "name" | "symbol" | "launchPhase" | "expectedLaunchDate" | "launchDate">[],
): UpcomingPegCoinEntry[] {
  return coins.map((coin) => {
    const phase = coin.launchPhase ? LAUNCH_PHASE_LABELS[coin.launchPhase] : PRE_LAUNCH_UNPHASED_LABEL;
    // A launched coin is live: its launch date, never a stale target.
    const target = coin.launchPhase === "launched"
      ? coin.launchDate ? `since ${formatFuzzyDate(coin.launchDate)}` : "launch date not recorded"
      : coin.expectedLaunchDate ? `target ${formatFuzzyDate(coin.expectedLaunchDate)}` : "no target date set";
    return {
      id: coin.id,
      href: buildStablecoinUrl(coin.id),
      name: coin.name,
      symbol: coin.symbol,
      status: `${phase} · ${target}`,
      launched: isLaunchedAwaitingData(coin),
    };
  });
}

export interface FormerPegCoinEntry {
  id: string;
  /** The frozen profile when Pharos tracked the coin, otherwise its cemetery record anchor. */
  href: string;
  name: string;
  symbol: string;
  /** "Regulatory · Mar 2025" */
  note: string;
  hasProfile: boolean;
}

/** Frozen profiles and curated cemetery records for one peg, newest death first. */
export function buildFormerPegCoinEntries(peg: PegCurrency): FormerPegCoinEntry[] {
  return sortCemeteryCoins(
    CEMETERY_ENTRIES.filter((entry) => entry.pegCurrency === peg),
    "newest",
  ).map((entry) => {
    const hasProfile = entry.archivedDataAvailable === true;
    return {
      id: entry.id,
      href: hasProfile ? buildStablecoinUrl(entry.id) : `/cemetery/#${encodeURIComponent(entry.id)}`,
      name: entry.name,
      symbol: entry.symbol,
      note: `${CAUSE_META[entry.causeOfDeath].label} · ${formatRegisterDeathDate(entry.deathDate)}`,
      hasProfile,
    };
  });
}
