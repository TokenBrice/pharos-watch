import { ApiFetchError } from "@/lib/api";
import type { ReserveQualityClientSummary } from "@/lib/stablecoin-detail-reserve-quality-client";
import type { ReserveLookThroughClientSummary } from "@/lib/stablecoin-detail-reserve-look-through-client";
import type { ReserveResult } from "@shared/lib/reserve-templates";
import type { ReserveRisk, ReserveSlice } from "@shared/types/reserves";
import { formatIsoDate, formatIsoTimestamp } from "@shared/lib/format";

/** `neutral` is informational; `caution` is an active condition (amber). Nothing here is red. */
export type ReserveNoticeTone = "neutral" | "caution";

export interface ReserveNoticeModel {
  title: string;
  message: string;
  tone: ReserveNoticeTone;
}

export interface ReserveReferenceLink {
  label: string;
  url: string;
}

export interface ReserveFootnoteModel {
  text: string | null;
  references: ReserveReferenceLink[];
}

/**
 * Ops/pipeline state of the reserve feed, shaped for a header chip plus a
 * disclosure (D6): `label` is the chip, `summary` its tooltip, `rows` the
 * disclosure detail. `reason` is the machine-readable cause (data-integrity
 * rules R3/R4: the freshness budget and the reason stay visible).
 */
export interface ReserveFeedStatusModel {
  label: string;
  tone: ReserveNoticeTone;
  reason: string;
  summary: string;
  rows: string[];
  /** True when the state came from a failed fetch, so a retry can help. */
  retryable: boolean;
}

export interface ReserveSourceChipModel {
  label: string;
  /** The provenance sentence that used to sit under the module as an all-caps footnote. */
  tooltip: string | null;
}

/** One tile/segment of the reserve visual, whichever snapshot it came from. */
export interface ReserveCompositionSlice {
  key: string;
  sourceKey?: string;
  label: string;
  pct: number;
  risk: ReserveRisk;
  /** Obligor / asset-class line for the list row's hover title; never rendered as row text. */
  detail: string | null;
  /** The slice's reviewed role in the basket (its asset class label), when classified. */
  role?: string | null;
}

function isNetworkFetchError(error: unknown): boolean {
  return error instanceof TypeError
    && /failed to fetch|networkerror|load failed|network request failed/i.test(error.message);
}

/** A configured live adapter that has never attempted a sync: nothing failed yet. */
function isAwaitingFirstLiveSync(reserves: ReserveResult | null): boolean {
  const sync = reserves?.sync;
  return !!sync
    && sync.enabled
    && sync.bootstrap
    && sync.status === "skipped"
    && sync.lastAttemptedAt == null
    && !sync.lastError
    && !sync.failureCategory
    && !sync.uncertainWrite
    && !sync.warnings?.length;
}

export function buildReserveFetchNotice(
  error: unknown,
  reserves: ReserveResult | null,
): ReserveNoticeModel {
  const mode = reserves?.mode;
  const hasFallbackView = !!reserves;
  const isUnavailable = error instanceof ApiFetchError && error.status === 503;
  const isNetwork = isNetworkFetchError(error);

  if (mode === "live" || mode === "live-stale") {
    return {
      title: "Live reserve refresh delayed",
      message: "Showing the last worker-resolved reserve snapshot while refresh retries.",
      tone: "caution",
    };
  }

  if (mode === "curated-fallback") {
    return {
      title: "Live reserve feed unavailable",
      message: "Unable to load the live reserve feed right now. Showing curated reserve baseline.",
      tone: "caution",
    };
  }

  if (mode === "template-fallback") {
    return {
      title: "Live reserve feed unavailable",
      message: "Unable to load the live reserve feed right now. Showing the estimated reserve template.",
      tone: "caution",
    };
  }

  if (isUnavailable) {
    return {
      title: "Live reserve data not yet available",
      message: hasFallbackView
        ? "The live reserve feed has not been populated yet. Showing the current fallback view."
        : "The live reserve feed has not been populated yet. Please check back shortly.",
      tone: "neutral",
    };
  }

  if (isNetwork) {
    return {
      title: "Connection issue",
      message: hasFallbackView
        ? "Unable to reach the live reserve API. Showing the current fallback view."
        : "Unable to reach the live reserve API right now. Please check your connection and try again.",
      tone: "caution",
    };
  }

  return {
    title: "Live reserve feed unavailable",
    message: hasFallbackView
      ? "Unable to load the live reserve feed right now. Showing the current fallback view."
      : "Unable to load reserve composition right now.",
    tone: "caution",
  };
}

/** `YYYY-MM-DD HH:MM UTC`: the `as of` half of the sentence is UTC, so both halves share one frame. */
function formatReserveUpdatedAt(timestamp: number | undefined): string {
  return timestamp != null && Number.isFinite(timestamp)
    ? `${formatIsoTimestamp(timestamp).slice(0, 16).replace("T", " ")} UTC`
    : "the previous successful run";
}

/**
 * The visible form of a reserve feed stamp: an unknown source or composition
 * date drops out (the check already dates the reading), and a check on the
 * dated day names only its time, so the stamp fits one footer line. The
 * full label stays in the "Live reserve feed" fold.
 */
export function compactReserveStamp(label: string): string {
  const parts = label.split(" · ");
  const checked = parts.some((part) => part.startsWith("Checked "));
  const sameDay = parts
    .map((part) => /^(?:Source|Report|Composition) as of (\d{4}-\d{2}-\d{2})$/.exec(part)?.[1])
    .find(Boolean);
  return parts
    .filter((part) => !(checked && /^(?:Source|Composition) date unavailable$/.test(part)))
    .map((part) => (sameDay && part.startsWith(`Checked ${sameDay} `) ? `Checked ${part.slice(9 + sameDay.length)}` : part))
    .join(" · ");
}

export function formatReserveSnapshotLabel(reserves: ReserveResult): string {
  const sourceTimestamp = reserves.metadata?.sourceTimestamp;
  const sourceDate = typeof sourceTimestamp === "number" && Number.isFinite(sourceTimestamp)
    ? formatIsoDate(sourceTimestamp)
    : null;
  const assurance = reserves.metadata?.details?.assurance;
  const reportDate = assurance && typeof assurance === "object" && "reportDate" in assurance
    && typeof assurance.reportDate === "string" ? assurance.reportDate : null;
  const asOf = reportDate ? `Report as of ${reportDate}` : sourceDate ? `Source as of ${sourceDate}` : "Source date unavailable";
  // Neutral dates: the shared page health banner owns material staleness (ADR-42).
  return `${asOf} · Checked ${formatReserveUpdatedAt(reserves.liveAt)}`;
}

function formatReserveCompositionLabel(reserves: ReserveResult, reviewedCompositionAsOf: string | null): string {
  const details = reserves.metadata?.details;
  const compositionAsOf = details?.compositionAsOf;
  const hasCompositionDate = typeof compositionAsOf === "string"
    && /^\d{4}-\d{2}-\d{2}$/.test(compositionAsOf)
    && Number.isFinite(Date.parse(compositionAsOf))
    && new Date(compositionAsOf).toISOString().slice(0, 10) === compositionAsOf;
  if (!hasCompositionDate && details?.compositionSource !== "reviewed-config" && reserves.source !== "tether-transparency") {
    return formatReserveSnapshotLabel(reserves);
  }

  // A totals observation cannot date a separately reviewed reserve mix. An
  // undated reviewed-config feed replays the reviewed basket, so it takes the
  // review's composition date, which the caller passes only when the two match.
  const reviewedAsOf = details?.compositionSource === "reviewed-config" ? reviewedCompositionAsOf : null;
  const asOf = hasCompositionDate
    ? `Composition as of ${compositionAsOf}`
    : reviewedAsOf ? `Composition as of ${reviewedAsOf}` : "Composition date unavailable";
  return `${asOf} · Checked ${formatReserveUpdatedAt(reserves.liveAt)}`;
}

function reserveReferenceLinks(reserves: ReserveResult): ReserveReferenceLink[] {
  return [
    ...(reserves.displayUrl ? [{ label: "Source", url: reserves.displayUrl }] : []),
    ...((reserves.evidenceUrls ?? []).map((url, index) => ({
      label: index === 0 ? "Evidence" : `Evidence ${index + 1}`,
      url,
    }))),
  ];
}

export function buildReserveFootnoteModel(
  reserves: ReserveResult,
  isLiveEnabled: boolean,
  backingLabel: string,
  /** The reviewed basket's as-of date, passed only when the live composition matches it. */
  reviewedCompositionAsOf: string | null = null,
): ReserveFootnoteModel | null {
  const references = reserveReferenceLinks(reserves);

  switch (reserves.mode) {
    case "live":
      return {
        text: formatReserveCompositionLabel(reserves, reviewedCompositionAsOf),
        references,
      };
    case "live-stale":
      return {
        text: formatReserveCompositionLabel(reserves, reviewedCompositionAsOf),
        references,
      };
    case "curated-fallback":
      return isLiveEnabled
        ? {
            text: isAwaitingFirstLiveSync(reserves)
              ? "Live sync pending first run; showing curated reserve baseline"
              : "Live sync unavailable; showing curated reserve baseline",
            references: [],
          }
        : null;
    case "template-fallback":
      return isLiveEnabled
        ? {
            text: isAwaitingFirstLiveSync(reserves)
              ? "Live sync pending first run; showing estimated classification template"
              : "Live sync unavailable; showing estimated classification template",
            references: [],
          }
        : reserves.estimated
          ? { text: `Estimated composition based on ${backingLabel} classification`, references: [] }
          : null;
    case "unavailable":
      return { text: "Reserve composition unavailable", references: [] };
    default:
      return reserves.estimated
        ? { text: `Estimated composition based on ${backingLabel} classification`, references: [] }
        : null;
  }
}

export function buildReserveCompositionNote(reserves: ReserveResult | null): string | null {
  if (!reserves || (reserves.mode !== "live" && reserves.mode !== "live-stale")) {
    return null;
  }

  const notes: string[] = [];
  if (reserves.metadata?.balanceSheetScope === "shared-sky-maker"
    && reserves.metadata.sharedBookAssetIds?.includes("dai-makerdao")
    && reserves.metadata.sharedBookAssetIds.includes("usds-sky")) {
    notes.push("Composition covers the shared Sky/Maker balance sheet backing DAI and USDS; shared totals are not additive across these assets.");
  }
  const compositionScope = reserves.metadata?.details?.compositionScope;
  if (compositionScope === "gross-assets") {
    const formatUsd = (value: number) => new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(value);
    const denominator = reserves.metadata?.details?.compositionDenominatorUsd;
    const liabilities = reserves.metadata?.totalLiabilitiesUsd;
    const denominatorNote = typeof denominator === "number" && Number.isFinite(denominator) && denominator > 0
      ? ` (${formatUsd(denominator)})`
      : "";
    const liabilitiesNote = typeof liabilities === "number" && Number.isFinite(liabilities) && liabilities > 0
      ? `; ${formatUsd(liabilities)} of protocol financing debt is excluded and shown separately`
      : "";
    notes.push(`Composition shares are of gross assets${denominatorNote}${liabilitiesNote}.`);
  }
  if (compositionScope === "whole-v3-myt-vaults") {
    notes.push("Composition shares are of gross assets of the configured Alchemix V3 MYT vaults (including borrower equity and non-Alchemist share holders), not backing attributed to the token alone nor necessarily the token's whole backing.");
  }
  const referenceNavUsd = reserves.metadata?.referenceNavUsd;
  if (typeof referenceNavUsd === "number" && Number.isFinite(referenceNavUsd) && referenceNavUsd > 0) {
    const formattedNav = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 4,
      maximumFractionDigits: 4,
    }).format(referenceNavUsd);
    notes.push(`Strategy reference NAV is ${formattedNav}.`);
  }

  const yieldBasisShare = reserves.metadata?.yieldBasisCollateralPct;
  if (typeof yieldBasisShare === "number" && Number.isFinite(yieldBasisShare) && yieldBasisShare > 0) {
    const formattedShare = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 }).format(yieldBasisShare);
    notes.push(`Yield Basis positions account for ${formattedShare}% of this live reserve mix.`);
  }

  return notes.length > 0 ? notes.join(" ") : null;
}

export function buildReserveProvenanceNotice(
  reserves: ReserveResult | null,
): ReserveNoticeModel | null {
  if (!reserves?.provenance || (reserves.mode !== "live" && reserves.mode !== "live-stale")) {
    return null;
  }

  if (reserves.displayBadge?.kind === "curated-validated") {
    return {
      title: "Curated-validated reserve baseline",
      message: "This reserve view uses the reviewed reserve baseline, kept current through live validation rather than a fully independent live reserve composition feed.",
      tone: "neutral",
    };
  }

  if (reserves.displayBadge?.kind === "proof") {
    return {
      title: "Reserve evidence",
      message: "This reserve view reflects a dated attestation, proof, or liveness check. The checked date records collection; it does not advance the underlying evidence date.",
      tone: "neutral",
    };
  }

  switch (reserves.provenance.evidenceClass) {
    case "independent":
      return {
        title: "Independent live reserve disclosure",
        message: reserves.provenance.scoringEligible
          ? "This reserve view comes from an independently measured live reserve feed."
          : reserves.provenance.freshnessMode === "unverified"
            ? "This reserve view comes from an independently measured live reserve feed, but freshness is not verified strongly enough for collateral scoring."
            : "This reserve view comes from an independently measured live reserve feed, but the current snapshot is not scoring-eligible.",
        tone: "neutral",
      };
    case "static-validated":
      return {
        title: "Live reserve disclosure",
        message: "This reserve view comes from a live reserve feed, but the current source is not treated as independent evidence for collateral scoring.",
        tone: "neutral",
      };
    case "weak-live-probe":
      return {
        title: "Proof-based reserve view",
        message: "This reserve view reflects a live proof, attestation, or liveness check rather than a full live reserve composition feed.",
        tone: "neutral",
      };
    default:
      return null;
  }
}

/** Date the separate feed check, never the reviewed allocation, from the retained fetch clock. */
export function buildReserveSourceChip(reserves: ReserveResult | null): ReserveSourceChipModel | null {
  if (!reserves?.displayBadge || (reserves.mode !== "live" && reserves.mode !== "live-stale")) return null;
  const { displayBadge, liveAt } = reserves;
  const details = reserves.metadata?.details;
  const weakProbe = displayBadge.kind === "proof" && reserves.provenance?.evidenceClass === "weak-live-probe";
  let label = weakProbe ? "Limited feed" : displayBadge.label;
  let tooltip = buildReserveProvenanceNotice(reserves)?.message ?? null;
  if (details?.compositionMeasured === false) {
    const issuerTotals = details.proofKind === "issuer-native-reserve-and-liability-diagnostics"
      || details.proofKind === "reserve-and-supply-probe";
    label = issuerTotals ? "Issuer totals" : details.proofKind === "erc20-total-supply-liveness" ? "Token supply" : "Limited feed";
    tooltip = issuerTotals
      ? "The feed checks issuer-reported reserve and supply totals. It does not measure the mix of reserve assets."
      : "This check does not measure the mix of reserve assets.";
  }
  const checked = liveAt != null && liveAt > 0 && Number.isFinite(liveAt) ? ` · checked ${formatIsoDate(liveAt)}` : "";
  return { label: `${label}${checked}`, tooltip };
}

function buildSyncFeedStatus(reserves: ReserveResult): ReserveFeedStatusModel | null {
  const sync = reserves.sync;
  if (!sync || (sync.status === "ok" && !sync.uncertainWrite)) return null;

  if (isAwaitingFirstLiveSync(reserves)) {
    return {
      label: "Live sync pending first run",
      tone: "neutral",
      reason: "bootstrap-pending",
      summary: "The first scheduled live reserve sync has not run yet.",
      rows: ["The first scheduled live reserve sync has not run yet."],
      retryable: false,
    };
  }

  // Other sync faults over a served live book (source age past its budget, partial reads, uncertain
  // writes, adapter errors) are operator signal (Telegram, /status); unreadable constituents and
  // out-of-window evidence stay marked at the value itself.
  return null;
}

/**
 * The reserve feed's ops state as one amber/neutral header chip plus disclosure
 * rows: a failed fetch first (it is the freshest signal), else the sync state.
 * Never carries raw adapter error text.
 */
export function buildReserveFeedStatus(
  reserves: ReserveResult | null,
  fetchError: unknown | null,
): ReserveFeedStatusModel | null {
  const sync = reserves ? buildSyncFeedStatus(reserves) : null;
  const review = reserves?.sync?.acknowledgedFeed;
  if (sync && review) sync.rows.push(
    `Reviewed health exclusion (${review.owner}): ${review.reason}`,
    `Reviewed: ${new Date(review.reviewedAt * 1000).toISOString().slice(0, 10)}; expires: ${new Date(review.expiresAt * 1000).toISOString()}`,
    ...review.sources.map((source) => `Evidence (${source.evidenceDate}): ${source.url}`),
    "This acknowledgement does not change stale/error evidence or scoring admission.",
  );
  // A failed refetch over a retained reserve read is not a reader notice.
  if (!fetchError || reserves) return sync;

  const notice = buildReserveFetchNotice(fetchError, reserves);
  const reason = fetchError instanceof ApiFetchError && fetchError.status === 503
    ? "api-unavailable"
    : isNetworkFetchError(fetchError) ? "network" : "fetch-failed";
  return {
    label: notice.title,
    tone: notice.tone,
    reason,
    summary: notice.message,
    rows: [`Reason: ${reason}`, notice.message],
    retryable: true,
  };
}

/**
 * A reserve name that is a contract/facilitator identifier ("GhoDirectFacilitator
 * GSMs Mainnet", a bare address) rather than words a reader can parse: a long
 * CamelCase token. A parenthetical expansion ("cbBTC (Coinbase Wrapped BTC)")
 * counts as human, and short tickers ("wstETH", "stataUSDT") are left alone.
 */
function isIdentifierLike(name: string): boolean {
  if (name.includes("(")) return false;
  if (/0x[0-9a-f]{6,}/i.test(name)) return true;
  return name.split(/\s+/).some((token) =>
    token.length >= 12 && (token.match(/[a-z][A-Z]/g)?.length ?? 0) >= 2,
  );
}

/**
 * The label a reader sees on a tile or bar segment. Identifier-like names fall
 * back to the reviewed obligor description ("Aave V3 Plasma market"), else to the
 * name with its CamelCase split; contract identifiers never reach the visual.
 */
export function reserveSliceLabel(name: string, obligor: string | null | undefined): string {
  if (!isIdentifierLike(name)) return name;
  return obligor?.trim() ? obligor.trim() : name.replace(/([a-z])([A-Z])/g, "$1 $2");
}

export function reviewedCompositionSlices(summary: ReserveQualityClientSummary): ReserveCompositionSlice[] {
  return summary.slices
    .map((slice) => ({
      key: slice.key,
      sourceKey: slice.sourceKey,
      label: reserveSliceLabel(slice.name, slice.obligor),
      pct: slice.pct,
      risk: slice.risk,
      detail: [slice.obligor, slice.assetClassLabel, slice.horizonLabel].filter(Boolean).join(" · ") || null,
      role: slice.assetClassLabel,
    }))
    .sort((a, b) => b.pct - a.pct);
}

/** The wrapped parent's reviewed slices, drawn in the wrapper's Reserves module as a look-through. */
export function lookThroughCompositionSlices(lookThrough: ReserveLookThroughClientSummary): ReserveCompositionSlice[] {
  return lookThrough.slices
    .filter((slice) => Number.isFinite(slice.pct) && slice.pct > 0)
    .map((slice) => ({
      key: slice.key,
      label: reserveSliceLabel(slice.name, slice.obligor),
      pct: slice.pct,
      risk: slice.risk,
      detail: [slice.obligor, slice.assetClassLabel].filter(Boolean).join(" · ") || null,
      role: slice.assetClassLabel,
    }))
    .sort((a, b) => b.pct - a.pct);
}

export function compositionSlices(slices: readonly ReserveSlice[]): ReserveCompositionSlice[] {
  return slices
    .filter((slice) => Number.isFinite(slice.pct) && slice.pct > 0)
    .map((slice, index) => ({
      key: `${slice.name}:${index}`,
      sourceKey: slice.sourceKey,
      label: reserveSliceLabel(slice.name, slice.issuerOrObligor),
      pct: slice.pct,
      risk: slice.risk,
      detail: slice.issuerOrObligor ?? null,
    }))
    .sort((a, b) => b.pct - a.pct);
}

/** Largest per-rank share gap, in points, below which two snapshots read as the same composition. */
const SAME_COMPOSITION_TOLERANCE_PCT = 0.5;

/** Parenthetical expansions are optional except when they name the claim itself. */
function sliceIdentity(label: string): string {
  const name = label.toLowerCase();
  return (name.startsWith("self-referential claim (") ? name : name.replace(/\(.*?\)/g, ""))
    .replace(/[^a-z0-9]+/g, "");
}

/**
 * Whether the live attestation/proof composition differs from the reviewed
 * slices. It reads as the same only when, rank by rank, both the share (within
 * half a point) and the slice identity (source key or normalized name) match: 100% ETH against
 * 100% USDC has identical shares and is still a different composition. Reviewed
 * and live feeds often name the same asset differently, so a "differs" result
 * means "not provably the same", which is the conservative wording.
 */
export function liveCompositionDiffers(
  live: readonly ReserveCompositionSlice[],
  reviewed: readonly ReserveCompositionSlice[],
): boolean {
  if (live.length !== reviewed.length) return true;
  return live.some((slice, index) => {
    const counterpart = reviewed[index]!;
    const sameIdentity = slice.sourceKey && counterpart.sourceKey
      ? slice.sourceKey === counterpart.sourceKey
      : sliceIdentity(slice.label) === sliceIdentity(counterpart.label);
    return Math.abs(slice.pct - counterpart.pct) > SAME_COMPOSITION_TOLERANCE_PCT
      || !sameIdentity;
  });
}

/** Ranked rows the Reserves composition list shows before folding the rest. */
const RESERVE_LIST_ROW_LIMIT = 8;

export interface ReserveCompositionSegment {
  key: string;
  pct: number;
  risk: ReserveRisk;
}

export interface ReserveCompositionRows {
  /** Ranked rows listed under the bar. */
  shown: ReserveCompositionSlice[];
  /** Rows folded beneath the list with their count and share. */
  rest: ReserveCompositionSlice[];
  restPct: number;
  /**
   * Bar segments: one per shown row, then the folded rows merged per risk
   * tier, so every slice keeps its full weight and actual tier in the bar
   * without a crumb per slice or an invented mixed-risk "Other".
   */
  segments: ReserveCompositionSegment[];
}

/**
 * Splits a largest-first basket into the listed rows, the folded rest and the
 * bar segments. Authored shares are never normalized to 100.
 */
export function splitReserveCompositionRows(slices: readonly ReserveCompositionSlice[]): ReserveCompositionRows {
  const shown = slices.slice(0, RESERVE_LIST_ROW_LIMIT);
  const rest = slices.slice(RESERVE_LIST_ROW_LIMIT);
  const restByRisk = new Map<ReserveRisk, number>();
  for (const slice of rest) restByRisk.set(slice.risk, (restByRisk.get(slice.risk) ?? 0) + slice.pct);
  return {
    shown,
    rest,
    restPct: rest.reduce((sum, slice) => sum + slice.pct, 0),
    segments: [
      ...shown.map(({ key, pct, risk }) => ({ key, pct, risk })),
      ...[...restByRisk].sort((a, b) => b[1] - a[1]).map(([risk, pct]) => ({ key: `rest:${risk}`, pct, risk })),
    ],
  };
}
