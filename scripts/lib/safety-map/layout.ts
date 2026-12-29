import type { Rect } from "../map-annotations";
import { V9_GRADE_THRESHOLDS } from "@shared/lib/report-card-core";
import { formatScore } from "@shared/lib/format";

export const WIDTH = 1600;
export const HEIGHT = 900;

export const MARGIN_X = 48;
// No header or footer strip: the chrome lives in the four corners the
// inscribed ellipse leaves empty, so the orbital field may run to this edge
// clearance at the top and bottom of the canvas.
export const EDGE_CLEARANCE = 14;
export const BODY_TOP = EDGE_CLEARANCE;
export const BODY_BOTTOM = HEIGHT - EDGE_CLEARANCE;
export const GALAXY_CX = 800;
export const GALAXY_CY = 450;

export const TIER_ORDER = ["A", "B", "C", "D", "F"] as const;
export type Tier = (typeof TIER_ORDER)[number];

// Grade-band score range projected from the methodology policy thresholds.
export function tierRange(tier: Tier): string {
  const mins = V9_GRADE_THRESHOLDS.filter((t) => t.grade.charAt(0) === tier).map((t) => t.min);
  const min = Math.min(...mins);
  const higher = V9_GRADE_THRESHOLDS.filter((t) => t.grade.charAt(0) !== tier && t.min > min).map((t) => t.min);
  const max = higher.length > 0 ? Math.min(...higher) - 1 : 100;
  return `${min}–${max}`;
}

export interface OrbitZone {
  innerRx: number;
  innerRy: number;
  outerRx: number;
  outerRy: number;
}

// The A core is sized from what it holds (see `layoutCore`); this is the
// default used when no core has been laid out yet. B begins just outside the
// core, and the demand-derived B-F stack consumes the remaining radial budget
// out to the fixed outer bound. The B-F baselines only seed perimeter
// estimates for the thickness model.
export const DEFAULT_CORE_ZONE: OrbitZone = { innerRx: 0, innerRy: 0, outerRx: 184, outerRy: 116 };
export const CORE_ASPECT = 1.62;
const CORE_MIN_RY = 64;
const CORE_MAX_ZONE: OrbitZone = { innerRx: 0, innerRy: 0, outerRx: 330, outerRy: 204 };
const CORE_PADDING = 8;
const CORE_BAND_GAP_X = 16;
const CORE_BAND_GAP_Y = 10;
const BASE_ORBIT_ZONES: Record<Tier, OrbitZone> = {
  A: DEFAULT_CORE_ZONE,
  B: { innerRx: 200, innerRy: 126, outerRx: 340, outerRy: 200 },
  C: { innerRx: 354, innerRy: 208, outerRx: 540, outerRy: 300 },
  D: { innerRx: 554, innerRy: 308, outerRx: 626, outerRy: 346 },
  F: { innerRx: 640, innerRy: 354, outerRx: 724, outerRy: 396 },
};
export const OUTER_TIERS = ["B", "C", "D", "F"] as const;
export type OuterTier = (typeof OUTER_TIERS)[number];
const OUTER_RX = BASE_ORBIT_ZONES.F.outerRx;
const OUTER_RY = BASE_ORBIT_ZONES.F.outerRy;
// Each outer band's largest mark sits on a long-axis vertex, the widest point
// of its annulus. Adjacent bands alternate sides so stacked supply giants
// balance across the centre instead of piling up on one flank.
const OUTER_ANCHOR_PHASE: Readonly<Record<OuterTier, number>> = {
  B: 0,
  C: Math.PI,
  D: 0,
  F: Math.PI,
};
// Every grade's label sits at top centre, so the five pills read as one
// vertical A-to-F scale running out from the core.
const GRADE_LABEL_THETA = Math.PI * 1.5;
const BAND_GAP_X = 14;
const BAND_GAP_Y = 8;
const BAND_SEMANTIC_MIN = 8;
const BAND_PACKING_EFFICIENCY = 0.72;
const SUBGRADE_LANE_TARGET_Y = 15;
const SUBGRADE_LANE_DEGRADE_STEPS = 16;
const SUBGRADE_LANE_REFERENCE_POPULATION = 40;
const SUBGRADE_LANE_MAX_DEMAND_FACTOR = 2;
export const MAX_EMPTY_ARC_MEAN_MULTIPLE = 3;
const RING_ARC_SAFETY = 1;
export const MAX_GUIDES_PER_GRADE = 5;
export const MAX_GUIDE_SPLITS = 12;

// Corner chrome. Each block is a reserved region (or masthead obstacle)
// inflated toward the map by CORNER_CLEARANCE so no mark crowds the type.
const CORNER_CLEARANCE = 18;
const CORNER_BLOCK_W = 300;
export const CHART_KEY_PANEL: Rect = { x: WIDTH - MARGIN_X - 282, y: 16, w: 282, h: 106 };
export const SUPPLY_KEY_PANEL: Rect = { x: MARGIN_X, y: 790, w: CORNER_BLOCK_W, h: 94 };
export const FOOTER_PANEL: Rect = { x: WIDTH - MARGIN_X - CORNER_BLOCK_W, y: 790, w: CORNER_BLOCK_W, h: 94 };
// The two-line title steps in with the ellipse curve: the long first line
// sits above the shorter second line and deck. The title lines start at
// MARGIN_X, two pixels inside these blocks: moving them moves the widths too
// (the rendered-bounds check only runs with a real browser, at publication).
export const MASTHEAD_EYEBROW: Rect = { x: MARGIN_X - 2, y: 16, w: 500, h: 30 };
export const MASTHEAD_LOCKUP: Rect = { x: MARGIN_X - 2, y: 46, w: 354, h: 50 };
export const MASTHEAD_TAIL: Rect = { x: MARGIN_X - 2, y: 96, w: 216, h: 66 };
export const ANNOTATION_FRAME: Rect = { x: MARGIN_X - 16, y: 4, w: WIDTH - (MARGIN_X - 16) * 2, h: HEIGHT - 8 };

/**
 * Every corner block as the scene sees it: obstacles and reserved regions,
 * inflated toward the map. All of them lie outside the outer ellipse, and
 * every mark lies inside it, so no layout can ever crowd the corner type.
 */
export function chromeKeepOuts(): Array<Rect & { id: string }> {
  return [
    { id: "masthead-eyebrow", ...MASTHEAD_EYEBROW, w: MASTHEAD_EYEBROW.w + CORNER_CLEARANCE },
    { id: "masthead-lockup", ...MASTHEAD_LOCKUP, w: MASTHEAD_LOCKUP.w + CORNER_CLEARANCE },
    // The deck sits well above the field, so the tail keeps less clearance below.
    { id: "masthead-tail", ...MASTHEAD_TAIL, w: MASTHEAD_TAIL.w + CORNER_CLEARANCE, h: MASTHEAD_TAIL.h + CORNER_CLEARANCE / 2 },
    { id: "chart-key-panel", ...inflateTowardMap(CHART_KEY_PANEL, CORNER_CLEARANCE) },
    { id: "supply-key-panel", ...inflateTowardMap(SUPPLY_KEY_PANEL, CORNER_CLEARANCE) },
    { id: "footer-panel", ...inflateTowardMap(FOOTER_PANEL, CORNER_CLEARANCE) },
  ];
}

function inflateTowardMap(rect: Rect, clearance: number): Rect {
  const left = rect.x + rect.w / 2 > GALAXY_CX;
  const top = rect.y + rect.h / 2 < GALAXY_CY;
  return {
    x: left ? rect.x - clearance : rect.x,
    y: top ? rect.y : rect.y - clearance,
    w: rect.w + clearance,
    h: rect.h + clearance,
  };
}

export const BAND_GUIDE_DASHARRAY: Readonly<Record<Tier, string | null>> = {
  A: "1 3",
  B: null,
  C: "9 5",
  D: "2 4",
  F: "12 4 2 4",
};

// Bubble sizing: area tracks circulating supply, floored for presence. The
// largest coin anchors the scale; the fit loop shrinks it until the strata
// fit the bounded field.
export const R_MAX_TARGET = 68;
const MIN_LOGO_SCALE = 1.8;
export const R_MIN_A = 7 * MIN_LOGO_SCALE;
// The fitter prefers the readable floor and steps down to the previous
// publication floor only when the census outgrows it; the floor in use is
// always computed into the disclosed size threshold.
const FALLBACK_LOGO_SCALE = 1.25 * 1.25;
export const GRAVEL_FLOORS = [5 * MIN_LOGO_SCALE, 5 * FALLBACK_LOGO_SCALE] as const;
export const BUBBLE_GAP = 2.5;

// In-map type. Pills and chips are sized from deterministic advance
// estimates before render, then measured in the browser: rendered text that
// escapes its pill fails the build.
const GRADE_PILL_H = 26;
const LEADER_TAG_H = 16;
const HERO_CHIP_H = 24;
const HERO_CHIP_MIN_R = 30;
const HERO_CHIP_GAP = 5;
const SLOT_GAP = 3;
const CORE_LABEL_CLEARANCE = 6;
const LABEL_GUIDE_MARGIN = 6;
export const MONO_ADVANCE = 0.6;

// Only these codepoints are covered by all four embedded faces. Anything else
// falls through to a machine-dependent glyph and can visibly change the map.
export const RENDERABLE_TEXT = /^[\x20-\x7e·–—°€£¥]*$/;
export const unsupportedGlyphs = new Set<string>();

export interface MapCoin {
  id: string;
  symbol: string;
  grade: string;
  score: number;
  tier: Tier;
  mcap: number | null;
  supplyUnavailableReason?: string | null;
}

export type SubgradeLane = "plus" | "base" | "minus";

// U+20AE and friends are absent from every embedded face; transliterate the
// ones we know about and record the rest so the operator hears about them.
export function mapLabel(text: string): string {
  const transliterated = text.replace(/₮/g, "T");
  for (const char of transliterated) {
    if (!RENDERABLE_TEXT.test(char)) unsupportedGlyphs.add(char);
  }
  return transliterated;
}

export interface Bubble {
  coin: MapCoin;
  cx: number;
  cy: number;
  r: number;
}

export type MapSlotKind = "grade-label" | "leader-tag" | "hero-chip";

/**
 * In-map type that owns geometry: a grade label or leader tag reserves its
 * own arc on a guide, and a hero chip reserves room below its coin in the
 * core. Every slot is an obstacle in the annotation scene, so no mark or
 * other label may touch it.
 */
export interface MapSlot {
  id: string;
  kind: MapSlotKind;
  tier: Tier;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Arc half-extent along its guide, so the bare-arc linter counts it as occupied. */
  arcHalf?: number;
  /** Where on the guide that arc was reserved; a hung tag may sit just off it. */
  arcCenter?: { x: number; y: number };
  /** Grade labels: score range and census. Tags and chips: symbol and score. */
  primary: string;
  secondary: string;
}

export interface BandLayout {
  tier: Tier;
  zone: OrbitZone;
  bubbles: Bubble[];
  slots: MapSlot[];
  laneOffsetY: number;
  totalCount: number;
  totalMcap: number;
}

export interface FitDiagnostic {
  /** The outer grade whose guide ran out of room, when a split could help. */
  openTier?: OuterTier;
  tier: string;
  count: number;
  placed: number;
  radius: number;
  reason?: string;
}

function ellipseValue(x: number, y: number, rx: number, ry: number): number {
  return (x * x) / (rx * rx) + (y * y) / (ry * ry);
}

function approximateEllipsePerimeter(rx: number, ry: number): number {
  const h = ((rx - ry) ** 2) / ((rx + ry) ** 2);
  return Math.PI * (rx + ry) * (1 + (3 * h) / (10 + Math.sqrt(4 - 3 * h)));
}

export function radiusForMcap(tier: Tier, mcap: number | null, k: number, gravelFloor: number): number {
  const floor = tier === "A" ? R_MIN_A : gravelFloor;
  return mcap === null ? floor : Math.max(floor, k * Math.sqrt(Math.max(mcap, 0)));
}

export type DemandOrbitZoneResult =
  | { ok: true; zones: Record<Tier, OrbitZone>; ringZones: Record<Tier, OrbitZone[]>; requiredThickness: Record<Tier, number> }
  | { ok: false; detail: string; requiredThickness: Record<Tier, number>; openTier?: OuterTier };

function splitPopulation<T>(items: readonly T[], count: number): T[][] {
  const groups = Array.from({ length: count }, () => [] as T[]);
  items.forEach((item, index) => groups[index % count].push(item));
  return groups;
}

function splitBandZone(zone: OrbitZone, thicknesses: readonly number[]): OrbitZone[] {
  const total = thicknesses.reduce((sum, value) => sum + value, 0);
  let fraction = 0;
  return thicknesses.map((thickness) => {
    const start = fraction;
    fraction += thickness / total;
    return {
      innerRx: zone.innerRx + (zone.outerRx - zone.innerRx) * start,
      innerRy: zone.innerRy + (zone.outerRy - zone.innerRy) * start,
      outerRx: zone.innerRx + (zone.outerRx - zone.innerRx) * fraction,
      outerRy: zone.innerRy + (zone.outerRy - zone.innerRy) * fraction,
    };
  });
}

/**
 * Allocate the bounded B-F radial span from the actual bubble footprint. The
 * area term accounts for census demand while 2r + BAND_SEMANTIC_MIN guarantees
 * a visually meaningful thickness around every mark. The bands are then
 * stacked from the compact A core to the outer map bound; C receives the
 * remaining thickness because it carries the largest census.
 *
 * The short-axis thickness only has to hold a band's runner-up mark. Its
 * largest mark is anchored on a long-axis vertex (`OUTER_ANCHOR_PHASE`), where
 * every band is `longAxisRatio` times thicker because the allocation always
 * spends the whole short-axis budget. Charging a supply giant's diameter to
 * the short axis instead would reserve that width around the entire ring and
 * leave two giants in different outer bands (USDT in B and USDC in C on
 * 2026-09-28) unplaceable at any scale.
 *
 * Dense bands may use multiple concentric guides of the same grade. Each
 * guide retains its own complete census and is linted independently; the
 * grade-band stack still stays inside the fixed poster body.
 */
export interface GuideSlotDemand {
  /** Width of the grade label pill carried, flat, at top centre of the first guide. */
  labelWidth?: number;
  /** Per guide, the arc half-extents of its leader tags, packed exactly like marks. */
  tagArcHalves?: readonly (readonly number[])[];
}

export function computeDemandOrbitZones(
  radiiByTier: Readonly<Record<Tier, readonly number[]>>,
  modifierLanesByTier: Readonly<Partial<Record<Tier, boolean>>> = {},
  ringCounts: Readonly<Partial<Record<Tier, number>>> = {},
  core: OrbitZone = DEFAULT_CORE_ZONE,
  slotDemand: Readonly<Partial<Record<Tier, GuideSlotDemand>>> = {},
): DemandOrbitZoneResult {
  const outerInnerRx = core.outerRx + CORE_BAND_GAP_X;
  const outerInnerRy = core.outerRy + CORE_BAND_GAP_Y;
  const availableThickness = OUTER_RY - outerInnerRy - BAND_GAP_Y * (OUTER_TIERS.length - 1);
  const availableThicknessX = OUTER_RX - outerInnerRx - BAND_GAP_X * (OUTER_TIERS.length - 1);
  const longAxisRatio = availableThicknessX / availableThickness;
  const baseThickness = Object.fromEntries(TIER_ORDER.map((tier) => [tier, 0])) as Record<Tier, number>;
  const rings = {} as Record<(typeof OUTER_TIERS)[number], { radii: number[][]; thicknesses: number[] }>;
  for (const tier of OUTER_TIERS) {
    const radii = radiiByTier[tier];
    if (radii.some((radius) => !Number.isFinite(radius) || radius < 0)) {
      return { ok: false, detail: `Band ${tier} has an invalid radius demand`, requiredThickness: baseThickness };
    }
    const groups = splitPopulation([...radii].sort((a, b) => b - a), ringCounts[tier] ?? 1);
    const baseline = BASE_ORBIT_ZONES[tier];
    const perimeter = approximateEllipsePerimeter(
      (baseline.innerRx + baseline.outerRx) / 2,
      (baseline.innerRy + baseline.outerRy) / 2,
    );
    const thicknesses = groups.map((group) => {
      const footprint = group.reduce((sum, radius) => sum + Math.PI * (radius + BUBBLE_GAP / 2) ** 2, 0);
      const largest = group[0] ?? 0;
      const runnerUp = group[1] ?? 0;
      return Math.max(
        BAND_SEMANTIC_MIN,
        (largest * 2) / longAxisRatio + BAND_SEMANTIC_MIN,
        runnerUp * 2 + BAND_SEMANTIC_MIN,
        footprint / (perimeter * BAND_PACKING_EFFICIENCY) + BAND_SEMANTIC_MIN,
      );
    });
    baseThickness[tier] = thicknesses.reduce((sum, value) => sum + value, 0);
    rings[tier] = { radii: groups, thicknesses };
  }

  // A flat pill at top centre of a curved guide needs the guide's outer edge
  // to clear its corners, which sag by the guide's curvature across the
  // pill's width. Measured at the innermost position the stack could give the
  // guide: surplus only moves guides outward, where the sag is smaller.
  let stackRx = outerInnerRx;
  let stackRy = outerInnerRy;
  for (const tier of OUTER_TIERS) {
    const labelWidth = slotDemand[tier]?.labelWidth;
    if (labelWidth !== undefined && rings[tier].thicknesses.length > 0) {
      const reach = labelWidth / 2 / stackRx;
      const sag = reach >= 1 ? Number.POSITIVE_INFINITY : stackRy * (1 - Math.sqrt(1 - reach ** 2));
      rings[tier].thicknesses[0] = Math.max(rings[tier].thicknesses[0], GRADE_PILL_H + 2 * sag + LABEL_GUIDE_MARGIN);
      baseThickness[tier] = rings[tier].thicknesses.reduce((sum, value) => sum + value, 0);
    }
    stackRx += baseThickness[tier] * longAxisRatio + BAND_GAP_X;
    stackRy += baseThickness[tier] + BAND_GAP_Y;
  }

  const baseTotal = OUTER_TIERS.reduce((sum, tier) => sum + baseThickness[tier], 0);
  if (baseTotal > availableThickness + 1e-9) {
    return {
      ok: false,
      detail: `Outer bands require ${baseTotal.toFixed(1)}px of short-axis thickness but only ${availableThickness.toFixed(1)}px is available`,
      requiredThickness: baseThickness,
    };
  }

  // Spending the whole short-axis budget is what makes every band exactly
  // `longAxisRatio` times thicker on its long axis than on its short axis.
  const stack = (thickness: Readonly<Record<Tier, number>>): Record<Tier, OrbitZone> => {
    const zones = { A: { ...core } } as Record<Tier, OrbitZone>;
    let innerRx = outerInnerRx;
    let innerRy = outerInnerRy;
    for (const [index, tier] of OUTER_TIERS.entries()) {
      const thicknessY = thickness[tier];
      const thicknessX = thicknessY * longAxisRatio;
      const isLast = index === OUTER_TIERS.length - 1;
      zones[tier] = {
        innerRx,
        innerRy,
        outerRx: isLast ? OUTER_RX : innerRx + thicknessX,
        outerRy: isLast ? OUTER_RY : innerRy + thicknessY,
      };
      innerRx += thicknessX + BAND_GAP_X;
      innerRy += thicknessY + BAND_GAP_Y;
    }
    return zones;
  };
  // Bound chord-to-arc correction per mark, not widestPair * census. The
  // correction is convex in pair distance, so Jensen bounds every cyclic
  // order by the sum of arcs for (2 * radius + gap). A single supply giant
  // must not charge its curvature correction to hundreds of small markers.
  const ringShortfall = (entries: readonly number[], zone: OrbitZone, flatArcHalves: readonly number[] = []): number => {
    if (entries.length + flatArcHalves.length < 2) return 0;
    const guideRx = (zone.innerRx + zone.outerRx) / 2;
    const guideRy = (zone.innerRy + zone.outerRy) / 2;
    const tightestRadius = Math.min(guideRx, guideRy) ** 2 / Math.max(guideRx, guideRy);
    let demand = 0;
    for (const radius of entries) demand += pairArc(radius * 2 + BUBBLE_GAP, tightestRadius, false);
    // A flat entry's pairs cost their straight extent, which never exceeds
    // the curved bound its neighbour already carries.
    for (const half of flatArcHalves) demand += half * 2 + BUBBLE_GAP;
    // The packer walks a sampled polyline a hair shorter than the analytic
    // perimeter, so a guide closed exactly at the limit would not pack.
    return demand + RING_ARC_SAFETY - approximateEllipsePerimeter(guideRx, guideRy);
  };
  const ringZonesFor = (zones: Readonly<Record<Tier, OrbitZone>>): Record<Tier, OrbitZone[]> => ({
    A: [zones.A],
    ...Object.fromEntries(OUTER_TIERS.map((tier) => [tier, splitBandZone(zones[tier], rings[tier].thicknesses)])),
  }) as Record<Tier, OrbitZone[]>;
  const firstOpenRing = (zones: Readonly<Record<Tier, OrbitZone>>) => {
    const ringZones = ringZonesFor(zones);
    return OUTER_TIERS.flatMap((tier) => rings[tier].radii.map((radii, index) => ({
      tier,
      // Labels and tags are entries of their guide, under the same bound.
      shortfall: ringShortfall(
        [...radii, ...(slotDemand[tier]?.tagArcHalves?.[index] ?? [])],
        ringZones[tier][index],
        index === 0 && slotDemand[tier]?.labelWidth !== undefined ? [slotDemand[tier]!.labelWidth! / 2 + SLOT_GAP] : [],
      ),
    }))).find(({ shortfall }) => shortfall > 0);
  };

  let ringFailure: string | null = null;
  let openTier: OuterTier | undefined;
  for (let laneStep = SUBGRADE_LANE_DEGRADE_STEPS; laneStep >= 0; laneStep--) {
    const laneScale = laneStep / SUBGRADE_LANE_DEGRADE_STEPS;
    const requiredThickness = { ...baseThickness };
    for (const tier of OUTER_TIERS) {
      if (modifierLanesByTier[tier]) {
        const demandFactor = Math.min(
          SUBGRADE_LANE_MAX_DEMAND_FACTOR,
          Math.sqrt(radiiByTier[tier].length / SUBGRADE_LANE_REFERENCE_POPULATION),
        );
        requiredThickness[tier] += SUBGRADE_LANE_TARGET_Y * 2 * demandFactor * laneScale;
      }
    }
    const requiredTotal = OUTER_TIERS.reduce((sum, tier) => sum + requiredThickness[tier], 0);
    if (requiredTotal > availableThickness + 1e-9) continue;

    // The surplus is not empty padding: it widens C, whose census and
    // modifier lanes need the most radial room, after B has taken the least
    // share that moves every guide ring out to its census circumference.
    const surplus = availableThickness - requiredTotal;
    const withBShare = (shareB: number) => stack({
      ...requiredThickness,
      B: requiredThickness.B + shareB,
      C: requiredThickness.C + surplus - shareB,
    });
    const widestOpen = firstOpenRing(withBShare(surplus));
    if (widestOpen) {
      ringFailure = `Band ${widestOpen.tier} needs ${widestOpen.shortfall.toFixed(1)}px more guide circumference than the bounded map can give its census`;
      openTier = widestOpen.tier;
      continue;
    }
    let closed = surplus;
    if (!firstOpenRing(withBShare(0))) {
      closed = 0;
    } else {
      let open = 0;
      while (closed - open > 1e-3) {
        const middle = (open + closed) / 2;
        if (firstOpenRing(withBShare(middle))) open = middle;
        else closed = middle;
      }
    }
    const zones = withBShare(closed);
    return { ok: true, zones, ringZones: ringZonesFor(zones), requiredThickness };
  }
  return {
    ok: false,
    detail: ringFailure ?? "Outer bands cannot retain their bounded extents and semantic gaps",
    requiredThickness: baseThickness,
    ...(openTier ? { openTier } : {}),
  };
}

export function circleFitsOrbit(zone: OrbitZone, cx: number, cy: number, r: number): boolean {
  const x = cx - GALAXY_CX;
  const y = cy - GALAXY_CY;
  const outerRx = zone.outerRx - r;
  const outerRy = zone.outerRy - r;
  if (!(outerRx > 0 && outerRy > 0) || ellipseValue(x, y, outerRx, outerRy) > 1) return false;
  if (zone.innerRx === 0) return true;
  return ellipseValue(x, y, zone.innerRx + r, zone.innerRy + r) >= 1;
}

/**
 * `BUBBLE_GAP` is the *minimum legal* separation, so a pair sitting at exactly
 * that distance must pass. `centerHeroPair` builds the A-tier leaders at
 * precisely `r0 + r1 + BUBBLE_GAP`, but it reconstructs that separation from two
 * independent area-weighted divisions, which lands 1-2 ULP below the sum for
 * roughly 44% of radius pairs. A strict `<` therefore rejected a pair the layout
 * had just built to spec, and because the rejection depends on the rounding of
 * that day's supply values it made a successful render a coin flip: the poster
 * published on 2026-08-21 through 2026-08-24 and then could not fit at any scale
 * on 2026-08-25. The relative epsilon is ~1e-7px at these coordinates -- far
 * below one device pixel, and seven orders of magnitude above the observed
 * floating-point deficit.
 */
export function bubblesOverlap(a: Pick<Bubble, "cx" | "cy" | "r">, b: Pick<Bubble, "cx" | "cy" | "r">): boolean {
  const minimumSeparation = a.r + b.r + BUBBLE_GAP;
  return Math.hypot(a.cx - b.cx, a.cy - b.cy) < minimumSeparation * (1 - 1e-9);
}

export function centerHeroPair(leftRadius: number, rightRadius: number): readonly [number, number] {
  const distance = leftRadius + rightRadius + BUBBLE_GAP;
  const leftArea = leftRadius ** 2;
  const rightArea = rightRadius ** 2;
  const totalArea = leftArea + rightArea;
  return [
    GALAXY_CX - distance * rightArea / totalArea,
    GALAXY_CX + distance * leftArea / totalArea,
  ];
}

// Deterministic advance estimates; the browser measures the real glyphs and
// fails the build if any text escapes its pill (`validateRenderedAnnotations`).
export function monoWidth(text: string, size: number): number {
  return text.length * size * MONO_ADVANCE;
}

export function sansBoldWidth(text: string, size: number): number {
  let width = 0;
  for (const char of text) width += size * (/[A-Z0-9$]/.test(char) ? 0.66 : char === " " ? 0.3 : 0.56);
  return width;
}

// The bare census keeps pills narrow (curvature sag grows with the square of
// pill width); the headline's "n of N graded stablecoins" teaches the unit.
function censusText(count: number): string {
  return `${count}`;
}

export function gradeLabelSlot(tier: Tier, count: number, cx: number, cy: number): MapSlot {
  const primary = tierRange(tier);
  const secondary = censusText(count);
  const w = Math.ceil(14 + 13 + 9 + monoWidth(primary, 13) + 12 + monoWidth(secondary, 11.5) + 14);
  return { id: `grade-label:${tier}`, kind: "grade-label", tier, x: cx - w / 2, y: cy - GRADE_PILL_H / 2, w, h: GRADE_PILL_H, primary, secondary };
}

function nameSlot(kind: "leader-tag" | "hero-chip", coin: MapCoin, cx: number, cy: number): MapSlot {
  const primary = mapLabel(coin.symbol);
  const secondary = formatScore(coin.score, { trimInteger: true });
  const size = kind === "hero-chip" ? 15 : 11;
  const h = kind === "hero-chip" ? HERO_CHIP_H : LEADER_TAG_H;
  const w = Math.ceil(sansBoldWidth(`${primary} ${secondary}`, size) + size * 0.5 + h);
  return { id: `${kind}:${coin.id}`, kind, tier: coin.tier, x: cx - w / 2, y: cy - h / 2, w, h, primary, secondary };
}

function rectCircleOverlap(rect: Rect, circle: Pick<Bubble, "cx" | "cy" | "r">, gap = 0): boolean {
  const nearestX = Math.max(rect.x, Math.min(circle.cx, rect.x + rect.w));
  const nearestY = Math.max(rect.y, Math.min(circle.cy, rect.y + rect.h));
  return Math.hypot(circle.cx - nearestX, circle.cy - nearestY) < circle.r + gap;
}

function rectsOverlap(a: Rect, b: Rect, gap = 0): boolean {
  return a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap;
}

/** A rectangle lies in an annulus when its whole outline does. */
function rectFitsOrbit(zone: OrbitZone, rect: Rect): boolean {
  const samples = 6;
  for (let i = 0; i <= samples; i++) {
    const t = i / samples;
    for (const [x, y] of [
      [rect.x + rect.w * t, rect.y],
      [rect.x + rect.w * t, rect.y + rect.h],
      [rect.x, rect.y + rect.h * t],
      [rect.x + rect.w, rect.y + rect.h * t],
    ] as const) {
      const dx = x - GALAXY_CX;
      const dy = y - GALAXY_CY;
      if (ellipseValue(dx, dy, zone.outerRx, zone.outerRy) > 1) return false;
      if (zone.innerRx > 0 && ellipseValue(dx, dy, zone.innerRx, zone.innerRy) < 1) return false;
    }
  }
  return true;
}

interface CoreLayout {
  zone: OrbitZone;
  bubbles: Bubble[];
  slots: MapSlot[];
}

function coreZoneOfSize(ry: number): OrbitZone {
  return { innerRx: 0, innerRy: 0, outerRx: ry * CORE_ASPECT, outerRy: ry };
}

/**
 * The A core is one body, not a district map: the two supply leaders sit as
 * a tangent hero pair across an area-weighted centre, each large coin carries
 * a name chip just below it, the A label tops the pair, and every other A
 * coin walks straight out from the pair along its own fixed bearing until it
 * clears everything placed before it. Bearings alternate either side of the
 * label, largest first, so the cluster stays balanced. The core is then
 * sized to hold exactly what it holds, which is where B begins.
 */
export function layoutCore(coins: readonly MapCoin[], radii: readonly number[]): CoreLayout | null {
  const bubbles: Bubble[] = [];
  const slots: MapSlot[] = [];
  const clear = (bubble: Pick<Bubble, "cx" | "cy" | "r">, chip: MapSlot | null) =>
    circleFitsOrbit(CORE_MAX_ZONE, bubble.cx, bubble.cy, bubble.r) &&
    !bubbles.some((other) => bubblesOverlap(bubble, other)) &&
    !slots.some((slot) => rectCircleOverlap(slot, bubble, CORE_LABEL_CLEARANCE)) &&
    (!chip || (
      rectFitsOrbit(CORE_MAX_ZONE, chip) &&
      !bubbles.some((other) => rectCircleOverlap(chip, other, CORE_LABEL_CLEARANCE)) &&
      !slots.some((slot) => rectsOverlap(slot, chip, SLOT_GAP))
    ));
  const chipFor = (coin: MapCoin, cx: number, cy: number, r: number) =>
    r >= HERO_CHIP_MIN_R ? nameSlot("hero-chip", coin, cx, cy + r + HERO_CHIP_GAP + HERO_CHIP_H / 2) : null;
  const place = (coin: MapCoin, cx: number, cy: number, r: number): boolean => {
    const chip = chipFor(coin, cx, cy, r);
    if (!clear({ cx, cy, r }, chip)) return false;
    bubbles.push({ coin, cx, cy, r });
    if (chip) slots.push(chip);
    return true;
  };

  const heroCount = Math.min(2, coins.length);
  const heroX = heroCount === 2 ? centerHeroPair(radii[0], radii[1]) : [GALAXY_CX];
  for (let i = 0; i < heroCount; i++) {
    if (!place(coins[i], heroX[i], GALAXY_CY, radii[i])) return null;
  }
  const heroTop = heroCount > 0 ? Math.min(...bubbles.map((bubble) => bubble.cy - bubble.r)) : GALAXY_CY;
  const label = gradeLabelSlot("A", coins.length, GALAXY_CX, heroCount > 0 ? heroTop - SLOT_GAP * 3 - GRADE_PILL_H / 2 : GALAXY_CY);
  if (bubbles.some((bubble) => rectCircleOverlap(label, bubble, CORE_LABEL_CLEARANCE))) return null;
  slots.push(label);

  const satellites = coins.length - heroCount;
  const cone = 0.5;
  const span = Math.PI * 2 - cone * 2;
  for (let i = 0; i < satellites; i++) {
    const step = Math.floor(i / 2);
    const fromRight = i % 2 === 0;
    const pairs = Math.ceil(satellites / 2);
    const offset = span * ((step + 0.5) / (pairs * 2));
    const theta = -Math.PI / 2 + (fromRight ? cone + offset : -cone - offset);
    const index = heroCount + i;
    let placed = false;
    for (let distance = 0; distance <= CORE_MAX_ZONE.outerRy && !placed; distance += 0.5) {
      placed = place(
        coins[index],
        GALAXY_CX + distance * CORE_ASPECT * Math.cos(theta),
        GALAXY_CY + distance * Math.sin(theta),
        radii[index],
      );
    }
    if (!placed) return null;
  }

  // Smallest core of the fixed aspect that holds every mark and slot.
  const holds = (zone: OrbitZone) =>
    bubbles.every((bubble) => circleFitsOrbit(zone, bubble.cx, bubble.cy, bubble.r)) &&
    slots.every((slot) => rectFitsOrbit(zone, slot));
  let low = CORE_MIN_RY;
  let high = CORE_MAX_ZONE.outerRy;
  if (!holds(coreZoneOfSize(high))) return null;
  if (!holds(coreZoneOfSize(low))) {
    while (high - low > 0.25) {
      const middle = (low + high) / 2;
      if (holds(coreZoneOfSize(middle))) high = middle;
      else low = middle;
    }
    low = high;
  }
  return { zone: coreZoneOfSize(Math.min(CORE_MAX_ZONE.outerRy, low + CORE_PADDING)), bubbles, slots };
}

interface EllipseArcSampler {
  perimeter: number;
  /** Arc length from theta 0, measured along the ellipse rather than a circle. */
  arcAtTheta(theta: number): number;
  thetaAtArc(arc: number): number;
  pointAtArc(arc: number): { x: number; y: number };
}

/**
 * Sample an ellipse centerline densely enough to convert between angle and
 * true arc length in both directions. Equal angles are not equal distances on
 * an ellipse, so both placement and the emptiness linter need this rather than
 * a mean-radius approximation.
 */
export function createEllipseArcSampler(rx: number, ry: number): EllipseArcSampler {
  const sampleCount = 4096;
  const fullTurn = Math.PI * 2;
  const cumulative = new Array<number>(sampleCount + 1).fill(0);
  let previousX = rx;
  let previousY = 0;
  for (let i = 1; i <= sampleCount; i++) {
    const theta = (i / sampleCount) * fullTurn;
    const x = rx * Math.cos(theta);
    const y = ry * Math.sin(theta);
    cumulative[i] = cumulative[i - 1]! + Math.hypot(x - previousX, y - previousY);
    previousX = x;
    previousY = y;
  }
  const perimeter = cumulative[sampleCount]!;
  const thetaAtArc = (rawArc: number): number => {
    const arc = ((rawArc % perimeter) + perimeter) % perimeter;
    let low = 0;
    let high = sampleCount;
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2);
      if (cumulative[mid]! <= arc) low = mid;
      else high = mid;
    }
    const span = cumulative[high]! - cumulative[low]!;
    const fraction = span > 0 ? (arc - cumulative[low]!) / span : 0;
    return ((low + fraction) / sampleCount) * fullTurn;
  };
  return {
    perimeter,
    arcAtTheta(theta: number): number {
      const turns = ((theta % fullTurn) + fullTurn) % fullTurn;
      const position = (turns / fullTurn) * sampleCount;
      const low = Math.min(sampleCount - 1, Math.floor(position));
      return cumulative[low]! + (position - low) * (cumulative[low + 1]! - cumulative[low]!);
    },
    thetaAtArc,
    pointAtArc(arc: number): { x: number; y: number } {
      const theta = thetaAtArc(arc);
      return { x: GALAXY_CX + rx * Math.cos(theta), y: GALAXY_CY + ry * Math.sin(theta) };
    },
  };
}

/**
 * Guide arc a neighbouring pair needs. Marks get the chord-to-arc allowance of
 * the guide's tightest bend. A flat entry (a grade label, pinned at top centre
 * where the guide is at its flattest) is charged its straight extent; its
 * exact rectangle is checked against every mark once placed.
 */
function pairArc(distance: number, tightestRadius: number, flat: boolean): number {
  if (flat) return distance;
  return distance >= 2 * tightestRadius ? Number.POSITIVE_INFINITY : 2 * tightestRadius * Math.asin(distance / (2 * tightestRadius));
}

export interface OrbitAnchor {
  /** Entry index pinned to this angle. */
  index: number;
  theta: number;
}

/**
 * Pack a cyclic sequence of entries round an ellipse with some entries pinned
 * to fixed angles: the supply leader on a long-axis vertex and, on a grade's
 * first guide, its label at top centre. Between consecutive anchors the
 * entries share that segment's surplus arc equally, so no segment pools slack
 * into a bare arc. Each neighbour gets its own chord-to-arc curvature
 * allowance instead of the largest pair's allowance everywhere.
 */
export function packAnchoredOrbit(
  radii: readonly number[],
  orbitRx: number,
  orbitRy: number,
  anchors: readonly OrbitAnchor[],
  flat: ReadonlySet<number> = new Set(),
): Array<{ x: number; y: number }> | null {
  const count = radii.length;
  if (count === 0) return [];
  const sampler = createEllipseArcSampler(orbitRx, orbitRy);
  const sorted = [...anchors].sort((left, right) => left.index - right.index);
  if (sorted.length === 0 || sorted.some((anchor, index) => anchor.index < 0 || anchor.index >= count || anchor.index === sorted[index - 1]?.index)) return null;
  if (count === 1) return [sampler.pointAtArc(sampler.arcAtTheta(sorted[0].theta))];

  const required = radii.map((radius, index) => radius + radii[(index + 1) % count]! + BUBBLE_GAP);
  const tightestRadius = Math.min(orbitRx, orbitRy) ** 2 / Math.max(orbitRx, orbitRy);
  const requiredArcs = required.map((distance, index) => pairArc(distance, tightestRadius, flat.has(index) || flat.has((index + 1) % count)));
  if (requiredArcs.some((arc) => !Number.isFinite(arc)) || !Number.isFinite(sampler.perimeter)) return null;

  const arcs = new Array<number>(count);
  for (const [position, from] of sorted.entries()) {
    const to = sorted[(position + 1) % sorted.length]!;
    const startArc = sampler.arcAtTheta(from.theta);
    const steps = sorted.length === 1 ? count : (to.index - from.index + count) % count;
    const span = sorted.length === 1
      ? sampler.perimeter
      : (sampler.arcAtTheta(to.theta) - startArc + sampler.perimeter) % sampler.perimeter;
    let needed = 0;
    for (let step = 0; step < steps; step++) needed += requiredArcs[(from.index + step) % count]!;
    if (needed > span) return null;
    const slack = (span - needed) / steps;
    let arc = startArc;
    for (let step = 0; step < steps; step++) {
      const index = (from.index + step) % count;
      arcs[index] = arc;
      arc += requiredArcs[index]! + slack;
    }
  }
  const centers = arcs.map((arc) => sampler.pointAtArc(arc));
  for (let i = 0; i < count; i++) {
    const next = centers[(i + 1) % count]!;
    if (Math.hypot(centers[i]!.x - next.x, centers[i]!.y - next.y) < required[i]! * (1 - 1e-9)) return null;
  }
  return centers;
}

/**
 * Choose where a fixed-angle entry (the grade label) joins a sequence whose
 * entry 0 is already pinned: the insertion that leaves the two segments'
 * per-gap slack most nearly equal, so the label does not crowd one side of
 * the ring and strand the other. `blocked` positions are never chosen. The
 * inserted entry is flat (see `pairArc`).
 */
export function chooseAnchorInsertion(
  radii: readonly number[],
  insertRadius: number,
  orbitRx: number,
  orbitRy: number,
  leaderTheta: number,
  insertTheta: number,
  blocked: ReadonlySet<number> = new Set(),
): number | null {
  const count = radii.length;
  const sampler = createEllipseArcSampler(orbitRx, orbitRy);
  const tightestRadius = Math.min(orbitRx, orbitRy) ** 2 / Math.max(orbitRx, orbitRy);
  const arcFor = (a: number, b: number, flat = false) => pairArc(a + b + BUBBLE_GAP, tightestRadius, flat);
  const leaderArc = sampler.arcAtTheta(leaderTheta);
  const firstSpan = (sampler.arcAtTheta(insertTheta) - leaderArc + sampler.perimeter) % sampler.perimeter;
  const secondSpan = sampler.perimeter - firstSpan;
  const pairArcs = radii.map((radius, index) => arcFor(radius, radii[(index + 1) % count]!));
  const prefix = [0];
  for (const arc of pairArcs) prefix.push(prefix[prefix.length - 1]! + arc);
  let best: { position: number; imbalance: number } | null = null;
  // Inserting at `position` puts the entry between radii[position - 1] and
  // radii[position % count]; positions run 1..count.
  for (let position = 1; position <= count; position++) {
    if (blocked.has(position)) continue;
    const before = radii[position - 1]!;
    const after = radii[position % count]!;
    const firstNeed = prefix[position - 1]! + arcFor(before, insertRadius, true);
    const secondNeed = prefix[count]! - prefix[position]! + arcFor(insertRadius, after, true);
    const firstSlack = (firstSpan - firstNeed) / position;
    const secondSlack = (secondSpan - secondNeed) / (count - position + 1);
    if (!(firstSlack >= 0 && secondSlack >= 0)) continue;
    const imbalance = Math.abs(firstSlack - secondSlack);
    if (!best || imbalance < best.imbalance) best = { position, imbalance };
  }
  return best?.position ?? null;
}

export function subgradeLaneForGrade(grade: string): SubgradeLane {
  if (grade.endsWith("+")) return "plus";
  if (grade.endsWith("-")) return "minus";
  return "base";
}

function subgradeLaneDirection(grade: string): -1 | 0 | 1 {
  const lane = subgradeLaneForGrade(grade);
  return lane === "plus" ? -1 : lane === "minus" ? 1 : 0;
}

function interleaveSubgradeLanes(coins: readonly MapCoin[]): MapCoin[] {
  const laneOrder: readonly SubgradeLane[] = ["plus", "base", "minus"];
  const buckets = new Map(laneOrder.map((lane) => [
    lane,
    coins.filter((coin) => subgradeLaneForGrade(coin.grade) === lane),
  ]));
  const populated = laneOrder.filter((lane) => buckets.get(lane)!.length > 0);
  if (populated.length <= 1) return [...coins];

  // Weighted fair queuing keeps each modifier population present throughout
  // the full turn instead of exhausting the smallest bucket into a bare arc.
  // Bucket order remains supply order; laneOrder is the stable tie-break.
  const weights = new Map(populated.map((lane) => [lane, buckets.get(lane)!.length]));
  const deficits = new Map(populated.map((lane) => [lane, 0]));
  const used = new Map(populated.map((lane) => [lane, 0]));
  const result: MapCoin[] = [];
  while (result.length < coins.length) {
    for (const lane of populated) deficits.set(lane, deficits.get(lane)! + weights.get(lane)!);
    const lane = populated
      .filter((candidate) => used.get(candidate)! < weights.get(candidate)!)
      .sort((a, b) => deficits.get(b)! - deficits.get(a)! || laneOrder.indexOf(a) - laneOrder.indexOf(b))[0]!;
    const index = used.get(lane)!;
    result.push(buckets.get(lane)![index]);
    used.set(lane, index + 1);
    deficits.set(lane, deficits.get(lane)! - coins.length);
  }
  return result;
}

export interface SubgradeLanePlacement {
  centers: Array<{ x: number; y: number }>;
  offsetY: number;
}

/**
 * Radial lanes displace each mark along its own parametric angle, so the
 * packed arc positions - including every pinned anchor and the equal
 * edge-to-edge slack between them - survive the lane offset unchanged.
 */
function displaceSubgradeLanes(
  centers: readonly { x: number; y: number }[],
  directions: readonly (-1 | 0 | 1)[],
  orbitRx: number,
  orbitRy: number,
  offsetX: number,
  offsetY: number,
): Array<{ x: number; y: number }> {
  return centers.map((center, index) => {
    const direction = directions[index]!;
    if (direction === 0) return { ...center };
    const theta = Math.atan2((center.y - GALAXY_CY) / orbitRy, (center.x - GALAXY_CX) / orbitRx);
    return {
      x: GALAXY_CX + (orbitRx + direction * offsetX) * Math.cos(theta),
      y: GALAXY_CY + (orbitRy + direction * offsetY) * Math.sin(theta),
    };
  });
}

export function placeSubgradeRadialLanes(
  centers: readonly { x: number; y: number }[],
  radii: readonly number[],
  grades: readonly string[],
  zone: OrbitZone,
  occupied: readonly Pick<Bubble, "cx" | "cy" | "r">[] = [],
  fitRadii: readonly number[] = radii,
): SubgradeLanePlacement | null {
  if (centers.length !== radii.length || centers.length !== grades.length || fitRadii.length !== radii.length) return null;
  const orbitRx = (zone.innerRx + zone.outerRx) / 2;
  const orbitRy = (zone.innerRy + zone.outerRy) / 2;
  const halfX = (zone.outerRx - zone.innerRx) / 2;
  const halfY = (zone.outerRy - zone.innerRy) / 2;
  const directions = grades.map(subgradeLaneDirection);
  const valid = (placed: readonly { x: number; y: number }[]) => {
    for (let i = 0; i < placed.length; i++) {
      if (!circleFitsOrbit(zone, placed[i].x, placed[i].y, fitRadii[i])) return false;
      // Slots report their radial half-extent here; the caller checks their
      // exact rectangles once placed.
      const bubble = { cx: placed[i].x, cy: placed[i].y, r: fitRadii[i] };
      if (occupied.some((other) => bubblesOverlap(bubble, other))) return false;
      for (let j = 0; j < i; j++) {
        if (bubblesOverlap(bubble, { cx: placed[j].x, cy: placed[j].y, r: fitRadii[j] })) return false;
      }
    }
    return true;
  };
  if (directions.every((direction) => direction === 0)) return valid(centers) ? { centers: [...centers], offsetY: 0 } : null;

  // Lane offsets scale with the band's local half-thickness, which grows from
  // halfY on the short axis to halfX on the long axis. Measure each modifier
  // mark's clearance where it actually sits: a band leader anchored on a
  // long-axis vertex may be wider than the short-axis half-thickness.
  const modifierClearances = radii.map((radius, index) => {
    if (directions[index] === 0) return Number.POSITIVE_INFINITY;
    const t = Math.atan2((centers[index].y - GALAXY_CY) / orbitRy, (centers[index].x - GALAXY_CX) / orbitRx);
    const localHalf = Math.hypot(halfX * Math.cos(t), halfY * Math.sin(t));
    return localHalf > 0 ? (halfY * (localHalf - radius - BUBBLE_GAP / 2)) / localHalf : 0;
  });
  const boundedTarget = Math.max(0, Math.min(SUBGRADE_LANE_TARGET_Y, ...modifierClearances));
  for (let step = SUBGRADE_LANE_DEGRADE_STEPS; step > 0; step--) {
    const offsetY = boundedTarget * (step / SUBGRADE_LANE_DEGRADE_STEPS);
    const offsetX = halfY > 0 ? offsetY * (halfX / halfY) : 0;
    const placed = displaceSubgradeLanes(centers, directions, orbitRx, orbitRy, offsetX, offsetY);
    if (valid(placed)) return { centers: placed, offsetY };
  }

  // Angular coverage is invariant. If no separated radial-lane arrangement
  // fits, collapse the band onto the already-even centerline.
  return valid(centers) ? { centers: [...centers], offsetY: 0 } : null;
}

/**
 * A grade's supply leader earns a name tag when it is drawn above the size
 * floor. The tag reserves arc just past the leader on the long-axis vertex,
 * where the guide runs vertically and the band is widest, so the tag reads
 * horizontally across the band below its coin.
 */
function leaderTagSlot(leader: MapCoin, radius: number): MapSlot {
  // A supply giant outside A is named like the core's heroes.
  return nameSlot(radius >= HERO_CHIP_MIN_R ? "hero-chip" : "leader-tag", leader, 0, 0);
}

/** The allocator reserves a tag's full width of arc: safe at any packed angle. */
function leaderTagArcHalf(tag: MapSlot): number {
  return tag.w / 2 + SLOT_GAP;
}

/**
 * The packer reserves what the tag actually spans along its guide where it
 * sits: just past a leader pinned on the long-axis vertex, where the guide
 * runs nearly vertically, so a horizontal tag spans little more than its
 * height. The tangent tilt is found from the tag's arc distance off the
 * vertex (arc length there is ry per radian), refined once.
 */
function projectedTagArcHalf(tag: MapSlot, leaderRadius: number, orbitRx: number, orbitRy: number): number {
  let half = tag.h / 2 + SLOT_GAP;
  for (let pass = 0; pass < 2; pass++) {
    const t = Math.min(Math.PI / 2, (leaderRadius + BUBBLE_GAP + half) / orbitRy);
    const tx = orbitRx * Math.sin(t);
    const ty = orbitRy * Math.cos(t);
    const norm = Math.hypot(tx, ty);
    half = (tag.w / 2) * (tx / norm) + (tag.h / 2) * (ty / norm) + SLOT_GAP;
  }
  return Math.min(half, leaderTagArcHalf(tag));
}

function leaderTagFor(leader: MapCoin, radius: number, floor: number, zone: OrbitZone): MapSlot | null {
  if (radius <= floor + 1e-6) return null;
  const tag = leaderTagSlot(leader, radius);
  // The vertex has (outerRx - innerRx) of radial room; the tag spans its width.
  return tag.w + SLOT_GAP * 2 <= zone.outerRx - zone.innerRx ? tag : null;
}

type RingEntry = { kind: "mark"; coin: MapCoin; radius: number } | { kind: "slot"; slot: MapSlot; arcHalf: number };

export function layoutBands(
  graded: readonly MapCoin[],
  scale: number,
  gravelFloor: number,
  diag?: FitDiagnostic[],
  guideCounts: Readonly<Partial<Record<OuterTier, number>>> = {},
): { bands: BandLayout[]; k: number; gravelFloor: number } | null {
  const maxMcap = Math.max(...graded.flatMap((coin) => coin.mcap === null ? [] : [coin.mcap]));
  const k = (R_MAX_TARGET * scale) / Math.sqrt(maxMcap);
  // maxMcap = 0 (an empty or unjoined list endpoint) yields k = Infinity and
  // NaN radii; every NaN comparison downstream is false, so the layout would
  // "fit" and a chrome-only poster would ship with exit code 0.
  if (!Number.isFinite(k) || k <= 0) {
    throw new Error(`Bubble scale is not finite (k=${k}, maxMcap=${maxMcap}) — the supply join produced no usable values`);
  }
  const radiusOf = (coin: MapCoin) => radiusForMcap(coin.tier, coin.mcap, k, gravelFloor);
  for (const coin of graded) {
    if (!Number.isFinite(radiusOf(coin))) throw new Error(`Non-finite radius for ${coin.id} (mcap=${coin.mcap})`);
  }
  const byTier = Object.fromEntries(TIER_ORDER.map((tier) => [
    tier,
    graded.filter((coin) => coin.tier === tier).sort(compareMapCoinSupply),
  ])) as Record<Tier, MapCoin[]>;

  // The core goes first: what it holds decides where B begins.
  const core = layoutCore(byTier.A, byTier.A.map(radiusOf));
  if (!core) {
    diag?.push({ tier: "A", count: byTier.A.length, placed: 0, radius: Math.max(0, ...byTier.A.map(radiusOf)), reason: "A core cannot hold its coins, chips and label" });
    return null;
  }

  const radiiByTier = Object.fromEntries(TIER_ORDER.map((tier) => [tier, byTier[tier].map(radiusOf)])) as Record<Tier, number[]>;
  const modifierLanesByTier = Object.fromEntries(TIER_ORDER.map((tier) => [
    tier,
    byTier[tier].some((coin) => subgradeLaneForGrade(coin.grade) !== "base"),
  ])) as Record<Tier, boolean>;
  const ringCounts = Object.fromEntries(TIER_ORDER.map((tier) => [
    tier, tier === "A" ? 1 : Math.max(1, Math.min(guideCounts[tier as OuterTier] ?? 1, radiiByTier[tier].length)),
  ])) as Record<Tier, number>;
  // Reserve every label and every possible leader tag up front, guide by
  // guide, so the allocator and the packer agree on what each guide holds.
  const slotDemand = Object.fromEntries(OUTER_TIERS.map((tier) => {
    if (byTier[tier].length === 0) return [tier, {}];
    const label = gradeLabelSlot(tier, byTier[tier].length, 0, 0);
    const tagArcHalves = splitPopulation(byTier[tier], ringCounts[tier]).map((group) => {
      const leader = group[0];
      return leader && radiusOf(leader) > gravelFloor + 1e-6 ? [leaderTagArcHalf(leaderTagSlot(leader, radiusOf(leader)))] : [];
    });
    return [tier, { labelWidth: label.w, tagArcHalves }];
  })) as Record<OuterTier, GuideSlotDemand>;
  const zoneResult = computeDemandOrbitZones(radiiByTier, modifierLanesByTier, ringCounts, core.zone, slotDemand);
  if (!zoneResult.ok) {
    diag?.push({ openTier: zoneResult.openTier, tier: "B-F", count: OUTER_TIERS.reduce((sum, tier) => sum + radiiByTier[tier].length, 0), placed: 0, radius: Math.max(...OUTER_TIERS.flatMap((tier) => radiiByTier[tier]), 0), reason: zoneResult.detail });
    return null;
  }

  const bands: BandLayout[] = [{
    tier: "A",
    zone: core.zone,
    bubbles: core.bubbles,
    slots: core.slots,
    laneOffsetY: 0,
    totalCount: byTier.A.length,
    totalMcap: knownMapSupply(byTier.A),
  }];
  const placedMarks: Bubble[] = [...core.bubbles];
  const placedSlots: MapSlot[] = [...core.slots];
  for (const tier of OUTER_TIERS) {
    const phase = OUTER_ANCHOR_PHASE[tier];
    const rings = splitPopulation(byTier[tier], ringCounts[tier]);
    for (const [ringIndex, population] of rings.entries()) {
      if (population.length === 0) continue;
      const zone = zoneResult.ringZones[tier][ringIndex]!;
      const orbitRx = (zone.innerRx + zone.outerRx) / 2;
      const orbitRy = (zone.innerRy + zone.outerRy) / 2;
      // Interleave published subgrades, then rotate so the guide's supply
      // leader is entry 0, anchored on its long-axis vertex.
      const interleaved = interleaveSubgradeLanes(population);
      const leaderIndex = interleaved.indexOf(population[0]);
      const coins = [...interleaved.slice(leaderIndex), ...interleaved.slice(0, leaderIndex)];
      const entries: RingEntry[] = coins.map((coin) => ({ kind: "mark", coin, radius: radiusOf(coin) }));

      // The tag follows the leader down the page: increasing angle from the
      // right vertex, decreasing angle from the left one.
      const tag = leaderTagFor(coins[0], radiusOf(coins[0]), gravelFloor, zone);
      if (tag) {
        const tagEntry: RingEntry = { kind: "slot", slot: tag, arcHalf: projectedTagArcHalf(tag, radiusOf(coins[0]), orbitRx, orbitRy) };
        if (phase === 0) entries.splice(1, 0, tagEntry);
        else entries.push(tagEntry);
      }
      const entryRadius = (entry: RingEntry) => entry.kind === "mark" ? entry.radius : entry.arcHalf;
      const anchors: OrbitAnchor[] = [{ index: 0, theta: phase }];
      const flat = new Set<number>();
      if (ringIndex === 0) {
        const label = gradeLabelSlot(tier, byTier[tier].length, 0, 0);
        const arcHalf = label.w / 2 + SLOT_GAP;
        const blocked = new Set<number>();
        if (tag) blocked.add(phase === 0 ? 1 : entries.length);
        const position = chooseAnchorInsertion(entries.map(entryRadius), arcHalf, orbitRx, orbitRy, phase, GRADE_LABEL_THETA, blocked);
        if (position === null) {
          diag?.push({ openTier: tier, tier, count: coins.length, placed: 0, radius: arcHalf, reason: `Band ${tier} has no arc left for its grade label` });
          return null;
        }
        entries.splice(position, 0, { kind: "slot", slot: label, arcHalf });
        anchors.push({ index: position, theta: GRADE_LABEL_THETA });
        flat.add(position);
      }

      const radii = entries.map(entryRadius);
      const packed = packAnchoredOrbit(radii, orbitRx, orbitRy, anchors, flat);
      // Slots stay on the guide; their radial half-extent is what must fit.
      const grades = entries.map((entry) => entry.kind === "mark" ? entry.coin.grade : entry.slot.tier);
      const fitRadii = entries.map((entry) => entry.kind === "mark" ? entry.radius : Math.min(entry.slot.w, entry.slot.h) / 2);
      const lanePlacement = packed
        ? placeSubgradeRadialLanes(packed, radii, grades, zone, placedMarks, fitRadii)
        : null;
      if (!lanePlacement) {
        diag?.push({ openTier: tier, tier, count: coins.length, placed: 0, radius: Math.max(...radii) });
        return null;
      }

      const bubbles: Bubble[] = [];
      const slots: MapSlot[] = [];
      for (const [index, entry] of entries.entries()) {
        const center = lanePlacement.centers[index]!;
        if (entry.kind === "mark") {
          const bubble = { coin: entry.coin, cx: center.x, cy: center.y, r: entry.radius };
          if (!circleFitsOrbit(zone, bubble.cx, bubble.cy, bubble.r) || placedMarks.some((other) => bubblesOverlap(bubble, other))) {
            diag?.push({ tier, count: coins.length, placed: index, radius: bubble.r });
            return null;
          }
          bubbles.push(bubble);
          continue;
        }
        const slot: MapSlot = { ...entry.slot, x: center.x - entry.slot.w / 2, y: center.y - entry.slot.h / 2, arcHalf: entry.arcHalf, arcCenter: center };
        if (!rectFitsOrbit(zone, slot)) {
          diag?.push({ tier, count: coins.length, placed: index, radius: entry.arcHalf, reason: `${slot.id} does not fit band ${tier}` });
          return null;
        }
        slots.push(slot);
      }
      // Lanes may have moved the leader across the band: hang its name just
      // beneath it, else just above it, else keep the packed position.
      for (const [index, slot] of slots.entries()) {
        const leader = bubbles[0];
        if (slot.kind === "grade-label" || !leader) continue;
        // Below, else above, each nudged sideways a little at most.
        const sides = [leader.cy + leader.r + SLOT_GAP, leader.cy - leader.r - SLOT_GAP - slot.h];
        const nudges = [0, -8, 8, -16, 16, -24, 24];
        const hung = sides
          .flatMap((y) => nudges.map((dx) => ({ ...slot, x: leader.cx - slot.w / 2 + dx, y })))
          .find((candidate) => rectFitsOrbit(zone, candidate) &&
            ![...placedMarks, ...bubbles].some((bubble) => rectCircleOverlap(candidate, bubble, SLOT_GAP / 2)) &&
            ![...placedSlots, ...slots].some((other) => other !== slot && rectsOverlap(candidate, other, SLOT_GAP)));
        if (hung) slots[index] = hung;
      }
      // Slots against every mark and slot placed so far, this guide included.
      for (const slot of slots) {
        if ([...placedMarks, ...bubbles].some((bubble) => rectCircleOverlap(slot, bubble, SLOT_GAP / 2)) ||
          [...placedSlots, ...slots].some((other) => other !== slot && rectsOverlap(slot, other, SLOT_GAP))) {
          diag?.push({ tier, count: coins.length, placed: 0, radius: 0, reason: `${slot.id} collides with a neighbouring mark` });
          return null;
        }
      }
      placedMarks.push(...bubbles);
      placedSlots.push(...slots);
      bands.push({
        tier,
        zone,
        bubbles,
        slots,
        laneOffsetY: lanePlacement.offsetY,
        totalCount: coins.length,
        totalMcap: knownMapSupply(coins),
      });
    }
  }
  return { bands, k, gravelFloor };
}

export function knownMapSupply(coins: readonly MapCoin[]): number {
  return coins.reduce((sum, coin) => coin.mcap === null ? sum : sum + coin.mcap, 0);
}

export function compareMapCoinSupply(a: MapCoin, b: MapCoin): number {
  const supplyOrder = a.mcap === null ? (b.mcap === null ? 0 : 1)
    : b.mcap === null ? -1 : b.mcap - a.mcap;
  return supplyOrder || b.score - a.score || a.id.localeCompare(b.id);
}
