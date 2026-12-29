import { createHash } from "node:crypto";
import { buildSvg } from "../lib/safety-map/svg";
import { readMapTransportFreshness, assessMapSupplyFreshness } from "../lib/maintenance-api-freshness";
import { summarizeMapCoins, summarizeSubgradeLanes } from "../lib/safety-map/summary";
import { describe, expect, it } from "vitest";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { validateAnnotationScene } from "../lib/map-annotations";
import { annotationSceneForBands, fitLayout, publicationAnnotationRequests, validateComposition, type CompositionOrbit, type CompositionRect, compositionOrbitsFor, SafetyMapCapacityError } from "../lib/safety-map/composition";
import { knownMapSupply, bubblesOverlap, GRAVEL_FLOORS, R_MIN_A } from "../lib/safety-map/layout";

type MapCoin = Parameters<typeof fitLayout>[0][number];
const { coins: captured } = readGzipJsonFixture<{ coins: MapCoin[] }>(
  new URL("./fixtures/safety-score-map-census-2026-10-08.json.gz", import.meta.url),
);

function orbit(
  tier: string,
  zone: CompositionOrbit["zone"],
  bubbles: CompositionOrbit["bubbles"] = [],
): CompositionOrbit {
  return { tier, zone, bubbles };
}

function chip(id: string, x: number, y: number, w = 60, h = 20): CompositionRect {
  return { id, x, y, w, h };
}

function goldenScene(): { orbits: CompositionOrbit[]; chips: CompositionRect[] } {
  return {
    orbits: [
      orbit("A", { innerRx: 0, innerRy: 0, outerRx: 300, outerRy: 190 }, [
        { id: "usdt-tether", cx: 800, cy: 463, r: 60 },
        { id: "usdc-circle", cx: 940, cy: 463, r: 42 },
      ]),
      orbit("B", { innerRx: 320, innerRy: 210, outerRx: 430, outerRy: 245 }, [
        { id: "pyusd-paypal", cx: 1175, cy: 463, r: 14 },
      ]),
      orbit("C", { innerRx: 450, innerRy: 260, outerRx: 550, outerRy: 285 }, [
        { id: "usdd-tron", cx: 1300, cy: 463, r: 12 },
      ]),
    ],
    chips: [
      chip("usdt-tether", 620, 552, 120, 22),
      chip("usdc-circle", 880, 536, 110, 22),
      chip("pyusd-paypal", 750, 689, 100, 20),
    ],
  };
}

describe("validateComposition — golden orbital scene", () => {
  it("passes a sound composition with no violations", () => {
    expect(validateComposition(goldenScene())).toEqual([]);
  });
});

describe("validateComposition — chip collisions", () => {
  it("reports a chip pair that overlaps", () => {
    expect(
      validateComposition({
        orbits: [],
        chips: [chip("usdt-tether", 600, 400), chip("usdc-circle", 630, 405)],
      }),
    ).toEqual(["chip overlap: usdt-tether / usdc-circle"]);
  });
});

describe("fixed publication annotations", () => {
  it("places all three mandatory panels at their published bounds in the full scene", () => {
    const annotations = publicationAnnotationRequests();
    expect(annotations).toEqual([
      { id: "grade-key", classId: "chart-key", bounds: { x: 1270, y: 16, w: 282, h: 106 } },
      { id: "supply-mass-rail", classId: "chart-key", bounds: { x: 48, y: 790, w: 300, h: 94 } },
      { id: "footer-encoding", classId: "footer", bounds: { x: 1252, y: 790, w: 300, h: 94 } },
    ]);
    const { bands } = fitLayout(captured);
    expect(validateAnnotationScene(annotationSceneForBands(bands, annotations))).toEqual([]);
  });

  it("rejects panel collisions, escaped orbits and forbidden reserved regions", () => {
    const { bands } = fitLayout(captured);
    const scene = annotationSceneForBands(bands, publicationAnnotationRequests());
    const panel = scene.annotations![0];
    const codes = (overrides: Partial<typeof scene>) => validateAnnotationScene({ ...scene, ...overrides }).map((item) => item.code);
    expect(codes({ circles: [...scene.circles!, { id: "panel-bubble", cx: 1300, cy: 50, r: 5, role: "bubble" }] })).toContain("label-bubble");
    const rectangles = scene.rectangles!.map((rect) => rect.id.startsWith("masthead-") ? rect : { ...rect, ...panel.bounds });
    expect(codes({ rectangles })).toContain("label-rectangle");
    expect(codes({ orbits: scene.orbits!.map((orbit) => ({ ...orbit, outerRx: orbit.innerRx })) })).toContain("invalid-geometry");
    expect(codes({ orbits: scene.orbits!.map((orbit) => ({ ...orbit, cx: 0 })) })).toContain("orbit-bound");
    expect(codes({ reservedRegions: scene.reservedRegions!.map((region) => ({ ...region, allowedClassIds: [] })) })).toContain("label-reserved");
  });
});

function assertCompleteLayout(coins: readonly MapCoin[]) {
  const layout = fitLayout(coins);
  const bubbles = layout.bands.flatMap((band) => band.bubbles);
  expect(bubbles.map((bubble) => bubble.coin.id).sort()).toEqual(coins.map((coin) => coin.id).sort());
  expect(new Set(bubbles.map((bubble) => bubble.coin.id)).size).toBe(coins.length);
  for (const bubble of bubbles) {
    expect(bubble.r).toBeGreaterThanOrEqual(bubble.coin.tier === "A" ? R_MIN_A : GRAVEL_FLOORS[0]);
  }
  for (let i = 0; i < bubbles.length; i++) {
    for (let j = i + 1; j < bubbles.length; j++) {
      expect(bubblesOverlap(bubbles[i], bubbles[j]), `${bubbles[i].coin.id} / ${bubbles[j].coin.id}`).toBe(false);
    }
  }
  expect(validateComposition({ orbits: compositionOrbitsFor(layout.bands), chips: [] })).toEqual([]);
  // Every populated grade carries exactly one label, at top centre.
  const labels = layout.bands.flatMap((band) => band.slots).filter((slot) => slot.kind === "grade-label");
  const populated = new Set(coins.map((coin) => coin.tier));
  expect(labels.map((slot) => slot.tier).sort()).toEqual([...populated].sort());
  for (const label of labels) expect(label.x + label.w / 2).toBeCloseTo(800, 0);
}

describe("Safety Map captured-census capacity", () => {
  it("places every graded entry from the public 2026-10-08 census at readable size", () => {
    expect(captured).toHaveLength(367);
    assertCompleteLayout(captured);
  });

  it("keeps the readable floor through 50% growth, then steps down rather than fail", () => {
    const grown = (fraction: number) => [...captured, ...["A", "B", "C", "D", "F"].flatMap((tier) => {
      const population = captured.filter((coin) => coin.tier === tier);
      return population.slice(-Math.ceil(population.length * fraction)).map((coin) => ({ ...coin, id: `growth-${coin.id}` }));
    })];
    expect(fitLayout(grown(0.5)).gravelFloor).toBe(GRAVEL_FLOORS[0]);
    const coins = grown(0.8);
    const layout = fitLayout(coins);
    expect(layout.gravelFloor).toBe(GRAVEL_FLOORS[1]);
    expect(layout.bands.flatMap((band) => band.bubbles)).toHaveLength(coins.length);
    expect(validateComposition({ orbits: compositionOrbitsFor(layout.bands), chips: [] })).toEqual([]);
  });

  it("fails loudly with a machine-readable reason when readable capacity is exhausted", () => {
    const coin = captured.find((entry) => entry.tier === "C")!;
    const exhausted = Array.from({ length: 3000 }, (_, index) => ({ ...coin, id: `overflow-${index}` }));
    let failure: unknown;
    try {
      fitLayout(exhausted);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(SafetyMapCapacityError);
    expect(failure).toMatchObject({ code: "layout-capacity-exhausted" });
  });
});

it.each([
  ["daily", "49bf59795070b24795e3e19a3562423d98cd77a8ef76e08b69704655d0e5da73"],
  ["monthly", "d679eae7fb94043ce93fd489dd1b63c3e1c8646c7da6aa167b2d1ac17b4e431a"],
] as const)("preserves the pre-split %s census SVG byte for byte", (edition, expected) => {
  const { bands, k, gravelFloor } = fitLayout(captured);
  const asOfSec = 1_777_000_000;
  const supplyFreshness = assessMapSupplyFreshness(readMapTransportFreshness(new Headers({ "X-Data-Updated-At": String(asOfSec) })), asOfSec);
  const svg = buildSvg({
    bands, logos: new Map(), brandMark: "fixture", psi: { score: 94, band: "BEDROCK", basis: "RAW", computedAt: asOfSec },
    methodologyVersion: "9.0", gradedCount: captured.length, asOfSec, edition, issue: 7,
    chartKey: { tiers: summarizeMapCoins(captured), totalMcap: knownMapSupply(captured),
      floorMcapByTier: { a: (R_MIN_A / k) ** 2, other: (gravelFloor / k) ** 2 }, lanes: summarizeSubgradeLanes(captured) },
    annotations: publicationAnnotationRequests(), publicationHealth: { status: "current", heldSinceSec: null }, supplyFreshness,
  });
  expect(createHash("sha256").update(svg).digest("hex")).toBe(expected);
});
