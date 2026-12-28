import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  diffPagesDomManifestFiles,
  diffPagesDomManifests,
  formatOperatorVisibilityReport,
  parsePagesDomManifest,
  shouldEmitLoudOperatorVisibilityReport,
  type PagesDomManifest,
  type PagesDomManifestRoute,
} from "../ci/diff-pages-dom-manifest.ts";
import { collectElementTags, stripNonElementMarkup } from "../lib/seo-static/markup.mjs";
import {
  CORE_FLAGSHIP_FAILURE_SCENARIO_IDS,
  CORE_PROFILE_IDS,
  collectStablecoinProfileRenderErrors,
  inspectFailureScenarioModule,
  validateFailureScenarioDossiers,
} from "../lib/seo-static/profiles.mjs";
import { withTempRepo } from "./helpers/test-state";

function makeRoute(overrides: Partial<PagesDomManifestRoute> & { route: string }): PagesDomManifestRoute {
  return {
    landmarkIds: ["overview", "report-card", "reserves"],
    routeLayoutCount: 0,
    chartCount: 1,
    tableCount: 1,
    hasKeyFigures: false,
    landmarkTextLengths: {
      main: 4200,
      overview: 3200,
      "report-card": 850,
      reserves: 700,
    },
    ...overrides,
  };
}

function makeManifest(routes: PagesDomManifestRoute[]): PagesDomManifest {
  return {
    schemaVersion: 1,
    dataStatus: "release-snapshot",
    routes: Object.fromEntries(routes.map((entry) => [entry.route, entry])),
  };
}

// PR #2872 baseline: full FailureScenarioModule rendered on /stablecoin/usdt-tether/.
const USDT_FULL_SCENARIO_ROUTE = makeRoute({
  route: "/stablecoin/usdt-tether/",
  landmarkIds: ["failure-scenario", "how-it-breaks", "overview", "report-card", "reserves"],
  routeLayoutCount: 2,
  chartCount: 2,
  tableCount: 1,
  hasKeyFigures: true,
  landmarkTextLengths: {
    main: 12_400,
    overview: 7_200,
    "report-card": 880,
    reserves: 720,
    "how-it-breaks": 980,
    "failure-scenario": 920,
  },
});

// PR #2872 candidate: stripped FailureScenarioModule down to a bare teaser link under #how-it-breaks.
const USDT_TEASER_ONLY_ROUTE = makeRoute({
  route: "/stablecoin/usdt-tether/",
  landmarkIds: ["how-it-breaks", "overview", "report-card", "reserves"],
  routeLayoutCount: 0,
  chartCount: 2,
  tableCount: 1,
  hasKeyFigures: false,
  landmarkTextLengths: {
    main: 11_550,
    overview: 7_200,
    "report-card": 880,
    reserves: 720,
    "how-it-breaks": 140,
  },
});

// PR #2899 candidate: restored FailureScenarioPreviewCard with RouteMap ([data-route-layout]) + Key figures.
const USDT_RESTORED_PREVIEW_ROUTE = makeRoute({
  route: "/stablecoin/usdt-tether/",
  landmarkIds: ["failure-scenario", "how-it-breaks", "overview", "report-card", "reserves"],
  routeLayoutCount: 2,
  chartCount: 2,
  tableCount: 1,
  hasKeyFigures: true,
  landmarkTextLengths: {
    main: 12_250,
    overview: 7_200,
    "report-card": 880,
    reserves: 720,
    "how-it-breaks": 810,
    "failure-scenario": 760,
  },
});

describe("diff-pages-dom-manifest", () => {
  it("catches PR #2872 regression (stripping FailureScenarioModule to a teaser) as sizeable-public-change", () => {
    const baseline = makeManifest([makeRoute({ route: "/" }), USDT_FULL_SCENARIO_ROUTE]);
    const candidate = makeManifest([makeRoute({ route: "/" }), USDT_TEASER_ONLY_ROUTE]);
    const report = diffPagesDomManifests(baseline, candidate);

    expect(report.status).toBe("ok");
    expect(report.visualTier).toBe("sizeable-public-change");
    expect(report.comparedRoutes).toBe(2);
    expect(report.findings.map((finding) => finding.kind)).toEqual(
      expect.arrayContaining([
        "landmark-removed",
        "route-layout-removed",
        "key-figures-removed",
        "landmark-text-swing",
      ]),
    );
    expect(report.findings).toContainEqual(expect.objectContaining({
      route: "/stablecoin/usdt-tether/",
      kind: "landmark-removed",
      landmarkId: "failure-scenario",
      severity: "sizeable-public-change",
    }));
    expect(report.findings).toContainEqual(expect.objectContaining({
      route: "/stablecoin/usdt-tether/",
      kind: "landmark-text-swing",
      landmarkId: "how-it-breaks",
      severity: "sizeable-public-change",
    }));

    const md = formatOperatorVisibilityReport({
      domDiff: report,
      domainTier: "none",
      domainReasons: [],
      visualQa: { status: "ok", captured: 8, total: 8, issueCount: 0, artifactName: "visual-qa-2872" },
      commitSha: "2872",
    });
    expect(md).toContain("Operator Visibility Report — Sizeable public-facing change detected");
    expect(md).toContain("Pause before merging");
    expect(md).toContain("visual-qa-2872");
    expect(md).toContain("#failure-scenario");
  });

  it("catches PR #2899 restoration (restoring RouteMap [data-route-layout] + Key figures) as sizeable-public-change", () => {
    const baseline = makeManifest([makeRoute({ route: "/" }), USDT_TEASER_ONLY_ROUTE]);
    const candidate = makeManifest([makeRoute({ route: "/" }), USDT_RESTORED_PREVIEW_ROUTE]);
    const report = diffPagesDomManifests(baseline, candidate);

    expect(report.status).toBe("ok");
    expect(report.visualTier).toBe("sizeable-public-change");
    expect(report.findings.map((finding) => finding.kind)).toEqual(
      expect.arrayContaining([
        "landmark-added",
        "route-layout-added",
        "key-figures-added",
        "landmark-text-swing",
      ]),
    );
    expect(report.findings).toContainEqual(expect.objectContaining({
      route: "/stablecoin/usdt-tether/",
      kind: "landmark-added",
      landmarkId: "failure-scenario",
      severity: "sizeable-public-change",
    }));
    expect(report.findings).toContainEqual(expect.objectContaining({
      route: "/stablecoin/usdt-tether/",
      kind: "route-layout-added",
      before: 0,
      after: 2,
      severity: "sizeable-public-change",
    }));
    expect(report.findings).toContainEqual(expect.objectContaining({
      route: "/stablecoin/usdt-tether/",
      kind: "key-figures-added",
      before: false,
      after: true,
      severity: "sizeable-public-change",
    }));
  });

  it("stays quiet on identical manifests and minor text jitter, while surfacing chart/table drops", () => {
    const base = makeManifest([USDT_FULL_SCENARIO_ROUTE]);
    const minorJitter = makeManifest([
      {
        ...USDT_FULL_SCENARIO_ROUTE,
        landmarkTextLengths: {
          ...USDT_FULL_SCENARIO_ROUTE.landmarkTextLengths,
          reserves: 740, // +2.8%
        },
      },
    ]);
    const clean = diffPagesDomManifests(base, minorJitter);
    expect(clean.visualTier).toBe("none");
    expect(clean.findings).toEqual([]);
    expect(shouldEmitLoudOperatorVisibilityReport({
      domDiff: clean,
      domainTier: "none",
      visualQa: { status: "ok", captured: 4, total: 4, issueCount: 0 },
    })).toBe(false);

    const droppedChart = makeManifest([
      { ...USDT_FULL_SCENARIO_ROUTE, chartCount: 1, tableCount: 0 },
    ]);
    const degraded = diffPagesDomManifests(base, droppedChart);
    expect(degraded.visualTier).toBe("sizeable-public-change");
    expect(degraded.findings.map((finding) => finding.kind)).toEqual(["chart-removed", "table-removed"]);
  });

  it("handles missing or invalid main baseline gracefully as baseline-unavailable (ADR-28)", () => {
    const candidate = makeManifest([USDT_FULL_SCENARIO_ROUTE]);
    withTempRepo("dom-diff", {}, (dir) => {
      const candidatePath = join(dir, "candidate.json");
      writeFileSync(candidatePath, JSON.stringify(candidate));

      const missing = diffPagesDomManifestFiles({ baselinePath: join(dir, "missing.json"), candidatePath });
      expect(missing).toEqual({
        schemaVersion: 1,
        status: "baseline-unavailable",
        reason: "baseline-manifest-missing",
        visualTier: "baseline-unavailable",
        comparedRoutes: 0,
        findings: [],
      });

      const badBaseline = join(dir, "bad.json");
      writeFileSync(badBaseline, "{not-valid");
      const invalid = diffPagesDomManifestFiles({ baselinePath: badBaseline, candidatePath });
      expect(invalid).toMatchObject({
        status: "baseline-unavailable",
        reason: "baseline-manifest-invalid",
        visualTier: "baseline-unavailable",
      });

      const quietSummary = formatOperatorVisibilityReport({
        domDiff: missing,
        domainTier: "none",
        domainReasons: [],
        visualQa: { status: "skipped", reason: "no visual routes changed" },
      });
      expect(quietSummary).toContain("baseline-unavailable");
      expect(quietSummary).not.toContain("Pause before merging");
    });

    expect(parsePagesDomManifest({ schemaVersion: 2, dataStatus: "release-snapshot", routes: {} })).toBeNull();
  });

  it("emits a loud Operator Visibility Report on domain changes or visual-qa-unavailable", () => {
    const clean = diffPagesDomManifests(
      makeManifest([USDT_FULL_SCENARIO_ROUTE]),
      makeManifest([USDT_FULL_SCENARIO_ROUTE]),
    );
    expect(shouldEmitLoudOperatorVisibilityReport({
      domDiff: clean,
      domainTier: "sizeable-public-change",
      visualQa: { status: "skipped" },
    })).toBe(true);

    const unavailableMd = formatOperatorVisibilityReport({
      domDiff: clean,
      domainTier: "none",
      domainReasons: [],
      visualQa: { status: "visual-qa-unavailable", reason: "capture exited 137 (SIGKILL)", artifactName: "visual-qa-abc" },
      commitSha: "abc",
    });
    expect(unavailableMd).toContain("Operator Visibility Report — Visual QA evidence unavailable");
    expect(unavailableMd).toContain("visual-qa-unavailable");
    expect(unavailableMd).toContain("SIGKILL");
  });
});

describe("static SEO profile #failure-scenario structure checks", () => {
  it("tracks failure-scenario in CORE_PROFILE_IDS and flags PR #2872 stripped profiles while passing PR #2899 structure", () => {
    expect(CORE_PROFILE_IDS.has("failure-scenario")).toBe(true);
    expect([...CORE_FLAGSHIP_FAILURE_SCENARIO_IDS]).toEqual(["usdt-tether", "usdc-circle", "usde-ethena"]);

    const validHtml = `<main><section id="how-it-breaks"></section><section id="failure-scenario"><div aria-label="Key figures">4 figures</div><div data-route-layout="horizontal">Route</div></section></main>`;
    const validTags = collectElementTags(stripNonElementMarkup(validHtml));
    expect(inspectFailureScenarioModule(validTags)).toEqual({
      hasHowItBreaks: true,
      hasSection: true,
      hasRouteLayout: true,
      hasKeyFigures: true,
    });
    expect(collectStablecoinProfileRenderErrors("/stablecoin/usdt-tether/", validHtml, "/tmp/nonexistent/index.html", validTags)
      .filter((error: string) => error.includes("failure-scenario"))).toEqual([]);

    // PR #2872 teaser: #how-it-breaks exists without #failure-scenario.
    const teaserHtml = `<main><section id="how-it-breaks"><a href="/learn/scenarios/usdt-tether/">Read failure scenario</a></section></main>`;
    const teaserTags = collectElementTags(stripNonElementMarkup(teaserHtml));
    expect(collectStablecoinProfileRenderErrors("/stablecoin/usdt-tether/", teaserHtml, "/tmp/nonexistent/index.html", teaserTags))
      .toContain("/stablecoin/usdt-tether/: #how-it-breaks is missing the #failure-scenario module");

    // Partial module missing [data-route-layout] and [aria-label="Key figures"].
    const partialHtml = `<main><section id="how-it-breaks"></section><section id="failure-scenario"><p>Prose only</p></section></main>`;
    const partialTags = collectElementTags(stripNonElementMarkup(partialHtml));
    const partialErrors = collectStablecoinProfileRenderErrors("/stablecoin/usdt-tether/", partialHtml, "/tmp/nonexistent/index.html", partialTags);
    expect(partialErrors).toContain("/stablecoin/usdt-tether/: #failure-scenario is missing [data-route-layout]");
    expect(partialErrors).toContain('/stablecoin/usdt-tether/: #failure-scenario is missing [aria-label="Key figures"]');

    // Complete removal of both #how-it-breaks and #failure-scenario on a core flagship profile when /learn/scenarios/ exists.
    const strippedErrors: string[] = [];
    validateFailureScenarioDossiers([
      { route: "/learn/scenarios/", indexable: true, hrefs: ["/learn/scenarios/usdt-tether/"], structuredDataNodes: [] },
      {
        route: "/learn/scenarios/usdt-tether/",
        indexable: true,
        hrefs: ["/stablecoin/usdt-tether/#how-it-breaks"],
        structuredDataNodes: [{ "@type": "Article", about: { "@id": "https://pharos.watch/stablecoin/usdt-tether/#stablecoin" } }],
      },
      {
        route: "/stablecoin/usdt-tether/",
        indexable: true,
        hrefs: ["/learn/scenarios/usdt-tether/"],
        structuredDataNodes: [],
        failureScenarioModule: { hasHowItBreaks: false, hasSection: false, hasRouteLayout: false, hasKeyFigures: false },
      },
      {
        route: "/stablecoin/usdc-circle/",
        indexable: true,
        hrefs: [],
        structuredDataNodes: [],
        failureScenarioModule: { hasHowItBreaks: false, hasSection: false, hasRouteLayout: false, hasKeyFigures: false },
      },
    ], strippedErrors);
    expect(strippedErrors).toContain("/stablecoin/usdt-tether/: profile for indexable dossier /learn/scenarios/usdt-tether/ is missing the #failure-scenario module");
    expect(strippedErrors).toContain("/stablecoin/usdc-circle/: core flagship profile is missing the #failure-scenario module");
  });
});
