import { type AnnotationScene, type PlacedAnnotation, validateAnnotationScene } from "../map-annotations";
import {
  ANNOTATION_FRAME,
  BODY_BOTTOM,
  BODY_TOP,
  BUBBLE_GAP,
  type BandLayout,
  CHART_KEY_PANEL,
  EDGE_CLEARANCE,
  FOOTER_PANEL,
  type FitDiagnostic,
  GALAXY_CX,
  GALAXY_CY,
  GRAVEL_FLOORS,
  MARGIN_X,
  MAX_EMPTY_ARC_MEAN_MULTIPLE,
  MAX_GUIDES_PER_GRADE,
  MAX_GUIDE_SPLITS,
  type MapCoin,
  type OrbitZone,
  type OuterTier,
  R_MAX_TARGET,
  R_MIN_A,
  SUPPLY_KEY_PANEL,
  WIDTH,
  bubblesOverlap,
  chromeKeepOuts,
  circleFitsOrbit,
  createEllipseArcSampler,
  layoutBands,
} from "./layout";

function intersects(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): boolean {
  return a.x < b.x + b.w + 1 && b.x < a.x + a.w + 1 && a.y < b.y + b.h + 1 && b.y < a.y + a.h + 1;
}

export interface CompositionRect {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CompositionOrbit {
  tier: string;
  zone: OrbitZone;
  bubbles: ReadonlyArray<{ id: string; cx: number; cy: number; r: number }>;
  /** Labels that reserve guide arc; they occupy their arc half-extent. */
  slots?: ReadonlyArray<{ id: string; cx: number; cy: number; arcHalf: number }>;
}

export interface AngularDistribution {
  count: number;
  /** Widest span between two neighbours that no mark occupies, in px. */
  maxEmptyArc: number;
  /** Mean unoccupied span, so anomalous emptiness can be told from uniform sparseness. */
  meanEmptyArc: number;
  /** Diameter of the median mark plus its gaps: the smallest hole a mark could have filled. */
  markFootprint: number;
}

/**
 * Measure how much of a band's circumference is genuinely EMPTY.
 *
 * This used to compare centre-to-centre angles against the uniform mean, which
 * measures the wrong thing: bubble area encodes supply, so a single dominant
 * asset legitimately spans a wide angle while leaving no space beside it. That
 * flagged the largest holding in a band as if it were a hole. What the poster
 * actually must not ship is a bare arc, so subtract the marks and measure what
 * is left between their edges.
 */
export function measureAngularDistribution(orbit: CompositionOrbit): AngularDistribution | null {
  if (orbit.zone.innerRx <= 0 || orbit.bubbles.length + (orbit.slots?.length ?? 0) < 2 || orbit.bubbles.length === 0) return null;
  const guideRx = (orbit.zone.innerRx + orbit.zone.outerRx) / 2;
  const guideRy = (orbit.zone.innerRy + orbit.zone.outerRy) / 2;
  if (![guideRx, guideRy].every((value) => Number.isFinite(value) && value > 0)) return null;
  const marks = [
    ...orbit.bubbles.map((bubble) => ({ r: bubble.r, cx: bubble.cx, cy: bubble.cy })),
    ...(orbit.slots ?? []).map((slot) => ({ r: slot.arcHalf, cx: slot.cx, cy: slot.cy })),
  ]
    .map((mark) => ({
      r: mark.r,
      theta: Math.atan2((mark.cy - GALAXY_CY) / guideRy, (mark.cx - GALAXY_CX) / guideRx),
    }))
    .sort((left, right) => left.theta - right.theta);
  if (!marks.every((mark) => Number.isFinite(mark.theta))) return null;
  // True ellipse arc length via the shared cumulative sampler, not a
  // mean-radius approximation: equal angles are not equal distances, and the
  // widest dead zone can span more than half the turn, where the chord between
  // its two edges is short precisely because it measures the full way round.
  const { arcAtTheta, perimeter } = createEllipseArcSampler(guideRx, guideRy);
  const empties = marks.map((mark, index) => {
    const next = marks[(index + 1) % marks.length]!;
    const sweep = (arcAtTheta(next.theta) - arcAtTheta(mark.theta) + perimeter) % perimeter;
    return sweep - mark.r - next.r;
  });
  const diameters = orbit.bubbles.map((bubble) => bubble.r * 2).sort((left, right) => left - right);
  const median = diameters[Math.floor(diameters.length / 2)]!;
  return {
    count: marks.length,
    maxEmptyArc: Math.max(...empties),
    meanEmptyArc: empties.reduce((sum, value) => sum + value, 0) / empties.length,
    markFootprint: median + BUBBLE_GAP * 2,
  };
}

/**
 * Pure-geometry validation of a laid-out scene: chip-vs-chip overlap, chips
 * crossing the body or poster bounds, bubbles escaping their assigned
 * orbit, bubble collisions, and any non-finite coordinate. Returns one string
 * per violation; an empty array means the composition is sound.
 */
export function validateComposition(input: {
  orbits: readonly CompositionOrbit[];
  chips: readonly CompositionRect[];
  bodyBottom?: number;
  bodyTop?: number;
}): string[] {
  const bodyBottom = input.bodyBottom ?? BODY_BOTTOM;
  const bodyTop = input.bodyTop ?? BODY_TOP;
  const violations: string[] = [];

  const allBubbles: Array<{ id: string; cx: number; cy: number; r: number }> = [];
  for (const orbit of input.orbits) {
    for (const [label, value] of Object.entries(orbit.zone)) {
      if (!Number.isFinite(value)) violations.push(`orbit ${orbit.tier}: non-finite ${label} (${value})`);
    }
    if (
      orbit.zone.innerRx < 0 ||
      orbit.zone.innerRy < 0 ||
      orbit.zone.outerRx <= orbit.zone.innerRx ||
      orbit.zone.outerRy <= orbit.zone.innerRy
    ) {
      violations.push(`orbit ${orbit.tier}: invalid inner/outer radii`);
    }
    if (
      GALAXY_CX - orbit.zone.outerRx < MARGIN_X - 8 ||
      GALAXY_CX + orbit.zone.outerRx > WIDTH - MARGIN_X + 8 ||
      GALAXY_CY - orbit.zone.outerRy < bodyTop ||
      GALAXY_CY + orbit.zone.outerRy > bodyBottom
    ) {
      violations.push(`orbit ${orbit.tier}: crosses the body bounds`);
    }
    for (const bubble of orbit.bubbles) {
      if (!Number.isFinite(bubble.cx) || !Number.isFinite(bubble.cy) || !Number.isFinite(bubble.r)) {
        violations.push(`bubble ${bubble.id}: non-finite geometry (${bubble.cx}, ${bubble.cy}, r=${bubble.r})`);
        continue;
      }
      if (!circleFitsOrbit(orbit.zone, bubble.cx, bubble.cy, bubble.r)) {
        violations.push(`bubble ${bubble.id}: escapes orbit ${orbit.tier}`);
      }
      if (bubble.cy - bubble.r < bodyTop || bubble.cy + bubble.r > bodyBottom) {
        violations.push(`bubble ${bubble.id}: crosses the ${EDGE_CLEARANCE}px edge clearance`);
      }
      allBubbles.push(bubble);
    }
    const angularDistribution = measureAngularDistribution(orbit);
    // A bare arc is a hole a mark could have filled: big enough for the median
    // mark, and anomalous rather than uniform sparseness across a thin band.
    if (
      angularDistribution &&
      angularDistribution.maxEmptyArc > angularDistribution.markFootprint &&
      angularDistribution.maxEmptyArc > angularDistribution.meanEmptyArc * MAX_EMPTY_ARC_MEAN_MULTIPLE
    ) {
      violations.push(
        `orbit ${orbit.tier}: bare arc ${
          angularDistribution.maxEmptyArc.toFixed(1)
        }px fits a ${angularDistribution.markFootprint.toFixed(1)}px mark and exceeds ${MAX_EMPTY_ARC_MEAN_MULTIPLE}x mean ${
          angularDistribution.meanEmptyArc.toFixed(1)
        }px`,
      );
    }
  }
  for (let i = 0; i < allBubbles.length; i++) {
    for (let j = i + 1; j < allBubbles.length; j++) {
      if (bubblesOverlap(allBubbles[i], allBubbles[j])) {
        violations.push(`bubble overlap: ${allBubbles[i].id} / ${allBubbles[j].id}`);
      }
    }
  }

  for (const chip of input.chips) {
    if (![chip.x, chip.y, chip.w, chip.h].every(Number.isFinite)) {
      violations.push(`chip ${chip.id}: non-finite geometry`);
      continue;
    }
    if (chip.y + chip.h > bodyBottom || chip.y < bodyTop) {
      violations.push(`chip ${chip.id}: crosses the body bounds (y ${chip.y.toFixed(1)}..${(chip.y + chip.h).toFixed(1)})`);
    }
    if (chip.x < MARGIN_X - 8 || chip.x + chip.w > WIDTH - MARGIN_X + 8) {
      violations.push(`chip ${chip.id}: crosses the side margin (x ${chip.x.toFixed(1)}..${(chip.x + chip.w).toFixed(1)})`);
    }
  }
  for (let i = 0; i < input.chips.length; i++) {
    for (let j = i + 1; j < input.chips.length; j++) {
      if (intersects(input.chips[i], input.chips[j])) {
        violations.push(`chip overlap: ${input.chips[i].id} / ${input.chips[j].id}`);
      }
    }
  }
  return violations;
}

export function annotationSceneForBands(bands: readonly BandLayout[], annotations: readonly PlacedAnnotation[] = []): AnnotationScene {
  const circles = bands.flatMap((band) => band.bubbles.map((bubble) => ({
    id: bubble.coin.id,
    cx: bubble.cx,
    cy: bubble.cy,
    r: bubble.r,
    role: "bubble" as const,
  })));
  // In-map type is an obstacle like any other: nothing may touch a label.
  const slotRects = bands.flatMap((band) => band.slots.map((slot) => ({
    id: slot.id,
    x: slot.x,
    y: slot.y,
    w: slot.w,
    h: slot.h,
    role: "obstacle" as const,
  })));
  return {
    frame: ANNOTATION_FRAME,
    circles,
    rectangles: [
      // The stepped title: each block clears the map to its right, and the
      // shorter tail also clears it below.
      ...chromeKeepOuts().filter((rect) => rect.id.startsWith("masthead-")).map((rect) => ({ ...rect, role: "obstacle" as const })),
      ...slotRects,
    ],
    orbits: bands.map((band, index) => ({
      id: `band-${band.tier}-${index}`,
      cx: GALAXY_CX,
      cy: GALAXY_CY,
      ...band.zone,
      circleIds: band.bubbles.map((bubble) => bubble.coin.id),
    })),
    reservedRegions: chromeKeepOuts()
      .filter((rect) => rect.id.endsWith("-panel"))
      .map((rect) => ({ ...rect, allowedClassIds: [rect.id === "footer-panel" ? "footer" : "chart-key"] })),
    annotations,
  };
}

export function publicationAnnotationRequests(): PlacedAnnotation[] {
  return [
    { id: "grade-key", classId: "chart-key", bounds: { ...CHART_KEY_PANEL } },
    { id: "supply-mass-rail", classId: "chart-key", bounds: { ...SUPPLY_KEY_PANEL } },
    { id: "footer-encoding", classId: "footer", bounds: { ...FOOTER_PANEL } },
  ];
}

export class SafetyMapCapacityError extends Error {
  readonly code = "layout-capacity-exhausted";

  constructor(detail: string) {
    super(`layout-capacity-exhausted: Could not fit the orbital map inside its bounded field with readable markers and adaptive guide rings (tried floors ${GRAVEL_FLOORS.join("/")}). ${detail || "no diagnostics captured"}`);
    this.name = "SafetyMapCapacityError";
  }
}

/** The linter's view of a layout: marks plus the guide arc each label reserves. */
export function compositionOrbitsFor(bands: readonly BandLayout[]): CompositionOrbit[] {
  return bands.map((band) => ({
    tier: band.tier,
    zone: band.zone,
    bubbles: band.bubbles.map((bubble) => ({ id: bubble.coin.id, cx: bubble.cx, cy: bubble.cy, r: bubble.r })),
    slots: band.slots.flatMap((slot) => slot.arcHalf === undefined ? [] : [{
      id: slot.id,
      cx: slot.arcCenter?.x ?? slot.x + slot.w / 2,
      cy: slot.arcCenter?.y ?? slot.y + slot.h / 2,
      arcHalf: slot.arcHalf,
    }]),
  }));
}

export function fitLayout(graded: readonly MapCoin[]): { bands: BandLayout[]; k: number; gravelFloor: number } {
  let diag: FitDiagnostic[] = [];
  // A grade whose guide runs out of room first gains one more guide; only
  // when no split can help do the large bubbles shrink, and only after every
  // scale has failed does the marker floor step down. Splits are kept as the
  // scale shrinks, and only the grade that overflowed is split, so capacity
  // is monotonic: one more coin never forces every grade apart at once, and
  // supply giants keep their size whenever another guide can make room.
  for (const gravelFloor of GRAVEL_FLOORS) {
    const minScale = Math.min(R_MIN_A, gravelFloor) / R_MAX_TARGET;
    const guideCounts: Record<OuterTier, number> = { B: 1, C: 1, D: 1, F: 1 };
    let splits = 0;
    for (let scale = 1; ;) {
      diag = [];
      const layout = layoutBands(graded, scale, gravelFloor, diag, guideCounts);
      if (layout) {
        const annotationViolations = validateAnnotationScene(annotationSceneForBands(layout.bands), {
          bubbleGap: BUBBLE_GAP,
          labelGap: 1,
        });
        const compositionViolations = validateComposition({
          orbits: compositionOrbitsFor(layout.bands),
          // Corner chrome and in-map type are owned by the annotation scene.
          chips: [],
        });
        if (annotationViolations.length === 0 && compositionViolations.length === 0) return layout;
        const details = [...annotationViolations.map((item) => `${item.code}: ${item.ids.join(" / ")}`), ...compositionViolations];
        diag.push({ tier: "scene", count: graded.length, placed: 0, radius: 0, reason: details.slice(0, 3).join(", ") });
      }
      const openTier = diag.find((item) => item.openTier)?.openTier;
      if (openTier && guideCounts[openTier] < MAX_GUIDES_PER_GRADE && splits < MAX_GUIDE_SPLITS) {
        guideCounts[openTier] += 1;
        splits += 1;
        continue;
      }
      if (scale === minScale) break;
      scale = Math.max(minScale, scale * 0.96);
    }
  }
  const detail = diag
    .map((d) => d.reason ?? `${d.tier}: placed ${d.placed}/${d.count} coins before radius ${d.radius.toFixed(1)} stopped fitting`)
    .join("; ");
  throw new SafetyMapCapacityError(detail);
}
