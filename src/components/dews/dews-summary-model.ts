import { CLIENT_PSI_ELIGIBLE_META_BY_ID as PSI_ELIGIBLE_META_BY_ID } from "@shared/lib/psi-eligible-client";
import {
  highestBand,
  scoreToRadius,
  deterministicOffset,
  deterministicRadiusOffset,
  distributeAngles,
} from "@/lib/dews-radar-utils";
import { DEWS_THREAT_BANDS, isDewsAlertBand, isThreatBand, type ThreatBand } from "@shared/lib/classification/risk";


export const CX = 280;
export const CY = 240;
export const OUTER_R = 240;
export const VB_W = 560;
export const VB_H = 500;

export type ElevatedBand = Exclude<ThreatBand, "CALM">;
export type BandCounts = Record<ThreatBand, number>;

export const RING_BANDS: ElevatedBand[] = DEWS_THREAT_BANDS.map(({ band }) => band).filter((band) => band !== "CALM");
export const LEGEND_BANDS: ThreatBand[] = DEWS_THREAT_BANDS.map(({ band }) => band).reverse();
export const RING_RADII: Record<ElevatedBand, number> = {
  DANGER: 45,
  WARNING: 95,
  ALERT: 143,
  WATCH: 178,
};

export const CALM_INNER_R = 212;
const CALM_ZONE_WIDTH = 26; // outer edge 238 - inner edge 212

// 8 spokes at 45-degree intervals, from r=10 to OUTER_R
export const SPOKES = Array.from({ length: 8 }, (_, i) => {
  const a = (i * Math.PI) / 4;
  return {
    x1: CX + 10 * Math.cos(a),
    y1: CY + 10 * Math.sin(a),
    x2: CX + OUTER_R * Math.cos(a),
    y2: CY + OUTER_R * Math.sin(a),
  };
});

// Wake arc: 90-degree sector from 12 o'clock to 3 o'clock in the sweep group's local frame.
export const WAKE_PATH = `M ${CX} ${CY} L ${CX} ${CY - OUTER_R} A ${OUTER_R} ${OUTER_R} 0 0 1 ${CX + OUTER_R} ${CY} Z`;


export interface CalmDot {
  x: number;
  y: number;
}

export interface ElevatedCoin {
  id: string;
  score: number;
  band: ElevatedBand;
  symbol: string;
  name: string;
  logoUrl?: string;
  mcap?: number | null;
  x: number;
  y: number;
}

export interface RadarClickOutcome {
  shouldNavigate: boolean;
  nextHoveredId: string | null;
}

export interface DewsAggregateFreshnessLike {
  updatedAt: number;
}

export interface DewsSummaryViewModel {
  totalCount: number;
  unknownCount: number;
  elevated: ElevatedCoin[];
  calmDots: CalmDot[];
  bandCounts: BandCounts;
  highest: ThreatBand;
  updatedAtLabel: string;
}


/** Map a circulating supply (USD) to a dot radius. 4 tiers, fallback = undefined (caller uses band-based default). */
export function mcapDotRadius(mcap: number | null | undefined): number | undefined {
  if (mcap == null) return undefined;
  if (mcap >= 5_000_000_000) return 13; // mega: >$5B
  if (mcap >= 500_000_000) return 10;   // large: >$500M
  if (mcap >= 50_000_000) return 7;     // mid:   >$50M
  return 5;                              // small: <=50M
}

const DEWS_LOGO_SCALE_BY_BAND: Partial<Record<ElevatedBand, number>> = {
  ALERT: 2.25,
  WARNING: 2.7,
  DANGER: 3.24,
};

/** Crisp fixed radius for WATCH dots so dense WATCH populations never smear. */
export const WATCH_DOT_RADIUS = 3;

export function dewsLogoRadius(coin: Pick<ElevatedCoin, "band" | "mcap">): number {
  const scale = DEWS_LOGO_SCALE_BY_BAND[coin.band] ?? 1;
  const baseR = mcapDotRadius(coin.mcap) ?? 8;
  return baseR * scale;
}

/** Visual radius used both by rendering and ALERT+ angular repulsion. */
export function elevatedVisualRadius(coin: Pick<ElevatedCoin, "band" | "mcap" | "logoUrl">): number {
  if (coin.band === "WATCH") return WATCH_DOT_RADIUS;
  if (coin.logoUrl) return dewsLogoRadius(coin);
  const isHighTier = coin.band === "WARNING" || coin.band === "DANGER";
  return mcapDotRadius(coin.mcap) ?? (isHighTier ? 9 : 6);
}

const REPULSION_GAP_PX = 4;
const REPULSION_MAX_ITERS = 36;

function wrapAngleDelta(delta: number): number {
  let d = delta;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return d;
}

interface RepulsionNode {
  index: number;
  id: string;
  r: number;
  angle: number;
  visualR: number;
}

/**
 * Deterministically repel overlapping ALERT+ marks along their fixed score
 * rings so logos and halos stay readable without altering DEWS radial scores.
 */
function applyAlertPlusAngularRepulsion(nodes: RepulsionNode[]): void {
  if (nodes.length < 2) return;
  // Deterministic pair iteration order independent of input object order.
  const ordered = [...nodes].sort((a, b) => a.id.localeCompare(b.id));

  for (let iter = 0; iter < REPULSION_MAX_ITERS; iter += 1) {
    let maxOverlap = 0;
    const damping = 0.55 * (1 - (iter / REPULSION_MAX_ITERS) * 0.35);

    for (let i = 0; i < ordered.length; i += 1) {
      const a = ordered[i];
      const ax = CX + a.r * Math.cos(a.angle);
      const ay = CY + a.r * Math.sin(a.angle);

      for (let j = i + 1; j < ordered.length; j += 1) {
        const b = ordered[j];
        const bx = CX + b.r * Math.cos(b.angle);
        const by = CY + b.r * Math.sin(b.angle);

        const dist = Math.hypot(bx - ax, by - ay);
        const minDist = a.visualR + b.visualR + REPULSION_GAP_PX;
        if (dist >= minDist) continue;

        const overlap = minDist - dist;
        if (overlap > maxOverlap) maxOverlap = overlap;

        const dTheta = wrapAngleDelta(b.angle - a.angle);
        const sign = Math.abs(dTheta) < 1e-4 ? (a.id < b.id ? 1 : -1) : Math.sign(dTheta);
        const avgR = Math.max(24, (a.r + b.r) / 2);
        const step = Math.min(0.32, (overlap / avgR) * damping + 0.015);
        a.angle -= sign * step;
        b.angle += sign * step;
      }
    }

    if (maxOverlap <= 0.5) break;
  }
}

function computePositions(
  signals: ReadonlyArray<AdmittedSignal>,
  logos: Record<string, string> | undefined,
  mcapById?: ReadonlyMap<string, number | null>,
): ElevatedCoin[] {
  const byBand: Record<ElevatedBand, Array<{ id: string; score: number }>> = {
    WATCH: [],
    ALERT: [],
    WARNING: [],
    DANGER: [],
  };

  for (const { id, band, entry } of signals) {
    if (band !== "CALM") byBand[band].push({ id, score: entry.score });
  }

  const result: ElevatedCoin[] = [];
  const alertPlusNodes: RepulsionNode[] = [];

  for (const band of RING_BANDS) {
    const coins = byBand[band];
    const angles = distributeAngles(coins.length);
    coins.forEach((coin, i) => {
      const r = scoreToRadius(coin.score, band);
      const angle = angles[i] + deterministicOffset(coin.id);
      const meta = PSI_ELIGIBLE_META_BY_ID.get(coin.id);
      const logoUrl = logos?.[coin.id];
      const mcap = mcapById?.get(coin.id);
      const entryIndex = result.length;
      result.push({
        id: coin.id,
        score: coin.score,
        band,
        symbol: meta?.symbol ?? coin.id,
        name: meta?.name ?? coin.id,
        logoUrl,
        mcap,
        x: CX + r * Math.cos(angle),
        y: CY + r * Math.sin(angle),
      });
      if (band !== "WATCH") {
        alertPlusNodes.push({
          index: entryIndex,
          id: coin.id,
          r,
          angle,
          visualR: elevatedVisualRadius({ band, mcap, logoUrl }),
        });
      }
    });
  }

  if (alertPlusNodes.length >= 2) {
    applyAlertPlusAngularRepulsion(alertPlusNodes);
    for (const node of alertPlusNodes) {
      result[node.index].x = CX + node.r * Math.cos(node.angle);
      result[node.index].y = CY + node.r * Math.sin(node.angle);
    }
  }

  return result;
}

function computeCalmDots(signals: readonly AdmittedSignal[]): CalmDot[] {
  const calmIds = signals.filter(({ band }) => band === "CALM").map(({ id }) => id);
  const angles = distributeAngles(calmIds.length);
  return calmIds.map((id, i) => {
    const r = CALM_INNER_R + deterministicRadiusOffset(id, CALM_ZONE_WIDTH);
    const angle = angles[i] + deterministicOffset(id);
    return {
      x: CX + r * Math.cos(angle),
      y: CY + r * Math.sin(angle),
    };
  });
}

type AdmittedSignal<T = { score: number }> = { id: string; band: ThreatBand; entry: T };

/** Scope first. Unrecognized wire bands cannot substantiate a zero-alert count. */
export function collectDewsCensus<T extends { band: string }>(
  signals: Record<string, T>,
  allowedIds?: ReadonlySet<string>,
) {
  const admitted: AdmittedSignal<T>[] = [];
  const alerts: AdmittedSignal<T>[] = [];
  const bandCounts: BandCounts = { CALM: 0, WATCH: 0, ALERT: 0, WARNING: 0, DANGER: 0 };
  let unknownCount = 0;
  for (const [id, entry] of Object.entries(signals)) {
    if (allowedIds && !allowedIds.has(id)) continue;
    if (!isThreatBand(entry.band)) {
      unknownCount++;
      continue;
    }
    const signal = { id, band: entry.band, entry };
    admitted.push(signal);
    bandCounts[entry.band]++;
    if (isDewsAlertBand(entry.band)) alerts.push(signal);
  }
  const alertCount = admitted.length && !unknownCount ? alerts.length : null;
  return { admitted, alerts, bandCounts, unknownCount, alertCount };
}

export function resolveRadarClick(
  isFinePointer: boolean,
  hoveredId: string | null,
  tappedId: string,
): RadarClickOutcome {
  if (isFinePointer) {
    return { shouldNavigate: true, nextHoveredId: hoveredId };
  }
  if (hoveredId === tappedId) {
    return { shouldNavigate: true, nextHoveredId: null };
  }
  return { shouldNavigate: false, nextHoveredId: tappedId };
}


export function buildDewsSummaryViewModel(
  data: DewsAggregateFreshnessLike & { signals: Record<string, { score: number; band: string }> },
  logos: Record<string, string> | undefined,
  mcapById?: ReadonlyMap<string, number | null>,
): DewsSummaryViewModel {
  const { admitted, bandCounts, unknownCount } = collectDewsCensus(data.signals);
  const elevated = computePositions(admitted, logos, mcapById);

  return {
    totalCount: admitted.length,
    unknownCount,
    elevated,
    calmDots: computeCalmDots(admitted),
    bandCounts,
    highest: highestBand(elevated.map((coin) => coin.band)),
    updatedAtLabel: new Date(data.updatedAt * 1000).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    }),
  };
}
