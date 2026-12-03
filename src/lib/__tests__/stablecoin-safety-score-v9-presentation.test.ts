import { describe, expect, it } from "vitest";
import { SafetyScoreV9CurrentCardSchema } from "@shared/types/safety-score-v9-public";
import { makeV9Card, makeV9Pillars } from "@/test/fixtures/safety-score-v9";
import {
  buildStablecoinSafetyScoreV9Presentation,
} from "@/lib/stablecoin-safety-score-v9-presentation";
import { buildSafetyScoreV9AccessRows } from "@/lib/stablecoin-safety-score-v9-presentation-access";
import { buildSafetyScoreV9Attribution } from "@/lib/stablecoin-safety-score-v9-presentation-attribution";
import type { SafetyScoreV9CurrentCard } from "@shared/types/safety-score-v9-public";
import { buildScoreWaterfall } from "../safety-score-v9-waterfall";
import { resolveMintAuthorityScoreDisplay } from "@/lib/mint-authority-display";
import { resolveControlComponentRoles } from "@/lib/pillar-evidence-strips";
import { evaluateV9AccessLookthrough } from "@shared/lib/safety-score-v9/access-lookthrough";
import { makeAccessGraph } from "@shared/lib/__tests__/safety-score-v9-access-lookthrough.test-support";
import { buildFailureDomainsView } from "../failure-domains";

// These suites author breakdowns whose published scores must match the
// card pillars, so they declare the pillars instead of tracking the shared
// fixture's default quality score.
const BREAKDOWN_PILLARS = makeV9Pillars({ backing: 88, exit: 84, control: 86 });

describe("stablecoin V9 safety presentation", () => {
  it("keeps excluded backing factors null and cause-labelled beside their surviving scored factors", () => {
    const card = makeV9Card({ localCauseGaps: ["transparency"], partialEvidence: {
      reasonCode: "partial-evidence-pipeline-gap", excludedPillars: [],
      excludedComponentKeys: ["reserve:reviewed:transparency"], causeGapRefs: [0], causes: ["B"],
    } });
    card.breakdowns!.backing.components[0].factors = [
      { componentKey: "assetQuality", score: 88, normalizedWeight: 0.8, effectiveScoringWeight: 1,
        cause: null, causeGapRefs: [], scoringDisposition: "included" },
      { componentKey: "transparency", score: null, normalizedWeight: 0.2, effectiveScoringWeight: 0,
        cause: "B", causeGapRefs: [0], scoringDisposition: "excluded-uncurated" },
    ];
    const children = buildStablecoinSafetyScoreV9Presentation(
      SafetyScoreV9CurrentCardSchema.parse(card),
    ).pillars[0].breakdown!.groups[0].rows[0].children;
    expect(children).toEqual([
      expect.objectContaining({ key: "assetQuality", score: 88, weight: 1 }),
      expect.objectContaining({ key: "transparency", score: null, weight: 0, status: expect.stringContaining("awaiting curation") }),
    ]);
  });

  it("labels U breakdown factors Unresolved without changing their cause", () => {
    const card = makeV9Card();
    card.breakdowns!.backing.components[0].factors = [
      { componentKey: "assetQuality", score: 88, normalizedWeight: 1, effectiveScoringWeight: 1,
        cause: "U", causeGapRefs: [], scoringDisposition: "included" },
    ];
    const children = buildStablecoinSafetyScoreV9Presentation(card)
      .pillars[0].breakdown!.groups[0].rows[0].children;
    expect(children).toContainEqual(expect.objectContaining({ key: "assetQuality", status: "Unresolved" }));
    expect(card.breakdowns!.backing.components[0].factors[0].cause).toBe("U");
  });

  it("explains limited score inputs without changing the visible evidence label or API key", () => {
    const card = makeV9Card();
    card.pillars.backing.evidenceLevel = "limited";
    const presentation = buildStablecoinSafetyScoreV9Presentation(card);
    expect(presentation.pillars[0].evidenceSummary).toBe("Evidence: limited · current");
    expect(presentation.pillars[0].evidenceDescription).toBe(
      "Evidence: limited — the pillar score relies on undisclosed or unresolved inputs.",
    );
    expect(card.pillars.backing.evidenceLevel).toBe("limited");
    expect(presentation.pillars[1].evidenceDescription).toBeNull();

    card.pillars.backing.aggregationDisposition = "excluded-a-b";
    expect(buildStablecoinSafetyScoreV9Presentation(card).pillars[0].evidenceDescription).toBeNull();
  });

  it("annotates a limited pillar the server lists as documentation-only", () => {
    const card = makeV9Card();
    card.pillars.backing.evidenceLevel = "limited";

    const presentation = buildStablecoinSafetyScoreV9Presentation(card, ["backing"]);

    expect(presentation.pillars[0].evidenceSummary).toBe(
      "Evidence: limited · current · documentation gaps only",
    );
    expect(presentation.pillars[2].evidenceSummary).not.toContain("documentation gaps only");
  });

  it("keeps unlisted or absent documentation-only blocks as plain limited copy", () => {
    const card = makeV9Card();
    card.pillars.backing.evidenceLevel = "limited";

    expect(buildStablecoinSafetyScoreV9Presentation(card, ["control"]).pillars[0].evidenceSummary)
      .toBe("Evidence: limited · current");
    expect(buildStablecoinSafetyScoreV9Presentation(card).pillars[0].evidenceSummary)
      .toBe("Evidence: limited · current");
  });

  it("keeps the existing partial-DEX suffix beside the documentation annotation", () => {
    const card = makeV9Card();
    card.pillars.exit.evidenceLevel = "limited";
    card.scoreTrace.evidenceResponsibility.summaries = card.scoreTrace.evidenceResponsibility.summaries.map(
      (summary) => summary.responsibility === "unresearched"
        ? { ...summary, reasonCodes: ["incomplete-dex-route-coverage"] }
        : summary,
    );

    expect(buildStablecoinSafetyScoreV9Presentation(card).pillars[1].evidenceSummary)
      .toBe("Evidence: limited (selected route) · current · partial DEX coverage");
    expect(buildStablecoinSafetyScoreV9Presentation(card, ["exit"]).pillars[1].evidenceSummary)
      .toBe("Evidence: limited (selected route) · current · partial DEX coverage · documentation gaps only");
  });

  const included = () => ({ cause: null, causeGapRefs: [], scoringDisposition: "included" as const });
  const includedPillar = (score: number, aggregationWeight: number) => ({
    evaluatedScore: score, publishedScore: score, aggregationWeight,
    aggregationDisposition: "included" as const, causeGapRefs: [], limitedEvidenceCauses: [],
  });
  const exitBreakdown = (score: number) => ({
    ...includedPillar(score, 0.35), stressRequest: null, primaryRoute: null,
    diversification: null, alternatives: [], adjustments: [],
  });

  /**
   * Full three-pillar breakdown; tests override the pillar they exercise.
   * Published scores must equal the card's pillar scores (88 / 84 / 86) and
   * backing weights must sum to 1 with contributions summing to the evaluated
   * score, or SafetyScoreV9CurrentCardSchema rejects the fixture.
   */
  const breakdownsFixture = () => ({
    backing: {
      ...includedPillar(88, 0.4),
      groups: [{ key: "reserves" as const, label: "Reserves", score: 88, effectiveScoringWeight: 1, ...included() }],
      components: [{
        key: "reserve:reserve:wsteth", label: "wstETH", source: "reserve-exposure" as const, score: 88,
        effectiveScoringWeight: 1, wholeAssetWeight: 1, weightedContribution: 88, observationState: "known" as const,
        ...included(),
      }],
      adjustments: [],
    },
    exit: exitBreakdown(84),
    control: {
      ...includedPillar(86, 0.25), method: "minimum-binding-component" as const,
      components: [{
        key: "mint", label: "Mint authority", kind: "mint" as const, score: 86, binding: true,
        posture: "concentrated" as const, effectiveScoringWeight: 1, ...included(),
      }],
      adjustments: [],
    },
  });

  // Producer order and weights are fixed by the exit schema; fixtures differ
  // only in the per-component scores, and the contribution is score x weight.
  const EXIT_ROUTE_COMPONENTS = [
    { key: "access", label: "Access", weight: 0.2 },
    { key: "settlement", label: "Settlement", weight: 0.15 },
    { key: "executionCertainty", label: "Execution certainty", weight: 0.15 },
    { key: "capacity", label: "Capacity", weight: 0.25 },
    { key: "outputAssetQuality", label: "Output asset quality", weight: 0.15 },
    { key: "cost", label: "Cost", weight: 0.1 },
  ] as const;

  const exitRouteComponents = (
    scores: Record<(typeof EXIT_ROUTE_COMPONENTS)[number]["key"], number>,
  ) => EXIT_ROUTE_COMPONENTS.map(({ key, label, weight }) => ({
    key,
    label,
    weight,
    effectiveScoringWeight: weight,
    cause: null, causeGapRefs: [], scoringDisposition: "included" as const,
    score: scores[key],
    weightedContribution: Number((scores[key] * weight).toFixed(6)),
  }));

  it("labels the whole-reserve fallback as no admitted composition", () => {
    const card = makeV9Card({ pillars: BREAKDOWN_PILLARS });
    card.breakdowns = breakdownsFixture();
    card.breakdowns.backing.components[0].key = "reserve:unclassified-residual";
    expect(buildStablecoinSafetyScoreV9Presentation(card).pillars[0].breakdown!.groups[0].rows[0].label).toBe("No admitted reserve composition");
  });

  it("keeps the three named pillars without recreating V8 dimensions", () => {
    const card = makeV9Card();

    const presentation = buildStablecoinSafetyScoreV9Presentation(card);

    expect(presentation.pillars.map((pillar) => pillar.label)).toEqual([
      "Backing",
      "Exit",
      "Economic Control",
    ]);
  });

  it("renders an undisclosed primary exit as an explicit row rather than dropping it", () => {
    const card = makeV9Card({
      accessPosture: {
        transfer: "permissionless",
        freezeExposure: "none-known",
        primaryExit: "undisclosed",
        governance: "single-entity",
        unknownFields: [],
        signals: [],
        reasons: [],
      },
    });

    expect(buildSafetyScoreV9AccessRows(card)).toContainEqual({
      key: "primaryExit",
      label: "Primary exit",
      value: "Incomplete exit surface",
    });
  });

  it("splits causal attribution and names whose gap each unresolved fact is", () => {
    const card = makeV9Card();
    card.localCauseGaps = ["assurance", "backing"];
    card.scoreTrace.adverseAttribution.items = [
      {
        source: "peg-performance",
        path: "peg:historical-performance",
        message: "Measured peg multiplier is 0.804213.",
        responsibility: "measured-adverse",
      },
    ];
    card.scoreTrace.boundedUncertaintyAttribution.items = [
      {
        source: "reason",
        code: "missing-reserve-composition",
        path: "backing:reserve-envelope",
        message: "No reserve composition is present in the exact fixed input.",
        responsibility: "issuer-undisclosed",
        cause: "C", causeGapRefs: [1],
      },
      {
        source: "reason",
        code: "missing-latest-assurance-report",
        path: "backing:assurance-report",
        message: "The published assurance report is outside our freshness window.",
        responsibility: "published-evidence-expired",
        cause: "U", causeGapRefs: [0],
      },
    ];

    const presentation = buildSafetyScoreV9Attribution(card);

    expect(presentation.adverseMessages).toEqual(["Measured peg multiplier is 0.804."]);
    const visibleGroups = presentation.boundedGroups.map(({ label, messages }) => ({ label, messages }));
    expect(JSON.stringify([presentation.adverseMessages, visibleGroups])).not.toMatch(
      /peg:historical-performance|backing:(reserve-envelope|assurance-report)|missing-(reserve-composition|latest-assurance-report)/,
    );
    expect(visibleGroups).toEqual([
      {
        label: "Issuer does not disclose",
        messages: ["No reserve composition is present in the exact fixed input."],
      },
      {
        label: "This was published, but our copy is out of date",
        messages: ["The published assurance report is outside our freshness window."],
      },
    ]);
  });

  type PrimaryRoute = NonNullable<NonNullable<ReturnType<typeof makeV9Card>["breakdowns"]>["exit"]["primaryRoute"]>;
  const redemptionRoute = (
    scores: Parameters<typeof exitRouteComponents>[0],
    route: Omit<PrimaryRoute, "lane" | "components" | "confidenceFactor" | "confidenceDimensions"
      | "capacityEvidenceTier" | "rawSameNotionalCostBps" | "supportedComponentCeiling">,
  ): PrimaryRoute => {
    const components = exitRouteComponents(scores);
    const confidence = () => ({ factor: 1, cause: null, causeGapRefs: [] });
    return {
      ...route, lane: "redemption", components, confidenceFactor: 1,
      confidenceDimensions: { observation: confidence(), model: confidence(), capacityMethod: confidence() },
      capacityEvidenceTier: "live-direct", rawSameNotionalCostBps: null,
      supportedComponentCeiling: components.reduce((sum, component) => sum + component.weightedContribution, 0),
    };
  };

  it("adapts numeric V9 breakdowns without inventing control weights", () => {
    const card = makeV9Card({ pillars: BREAKDOWN_PILLARS });
    card.breakdowns = {
      ...breakdownsFixture(),
      exit: {
        ...exitBreakdown(84),
        stressRequest: {
          requestedNotionalUsd: 25_000_000,
          maxCostBps: 200,
          comparisonWindowSec: 86_400,
        },
        primaryRoute: redemptionRoute(
          { access: 90, settlement: 84, executionCertainty: 80, capacity: 78, outputAssetQuality: 92, cost: 81 },
          { key: "redemption:primary", routeId: "primary", label: "Direct redemption", routeFamily: "issuer-redemption", score: 84,
            capsApplied: [],
            capacity: {
              executableUsd: 1_000,
              requestedNotionalUsd: 25_000_000,
              completionRatio: 0.00004,
              maxCostBps: 200,
              executionCostBps: 74,
              payoutAssets: [{ key: "frxusd-frax", symbol: "frxUSD" }],
              inputCapacityUsd: 1_010, testedNotionalUsd: 100_000,
              costEvidence: "measured",
              settlementDelaySec: 600,
              capacityScoringHorizon: "immediate",
              chain: "tron",
              protocol: "SunSwap",
              poolId: "pool-1",
              evidenceKind: "measured-executable-depth",
              observedAtSec: 1_752_537_600,
            },
          },
        ),
        alternatives: [{
          key: "dex:curve", routeId: "curve", lane: "dex", label: "Curve liquidity", routeFamily: "dex-amm",
          score: 77, included: true, exclusionReason: null, confidenceDimensions: null,
          capacityEvidenceTier: "unknown", rawSameNotionalCostBps: null, confidenceFactor: 0.75,
          capacity: { executableUsd: 24_580_000, requestedNotionalUsd: 25_000_000, completionRatio: 0.9832 },
        }],
      },
      control: {
        ...breakdownsFixture().control,
        components: [
          { key: "abstract", label: "Abstract bridge", kind: "bridge" as const, score: 65, binding: false, posture: "distributed" as const, effectiveScoringWeight: 0, ...included() },
          { key: "mint", label: "Mint authority", kind: "mint" as const, score: 86, binding: true, posture: "concentrated" as const, effectiveScoringWeight: 1, ...included() },
          { key: "oracle", label: "Oracle design", kind: "oracle" as const, score: 95, binding: false, posture: "distributed" as const, effectiveScoringWeight: 0, ...included() },
        ],
      },
    };

    const presentation = buildStablecoinSafetyScoreV9Presentation(
      SafetyScoreV9CurrentCardSchema.parse(card),
    );

    expect(presentation.pillars[0].breakdown).toMatchObject({
      aggregationWeight: 0.4,
      sectionLabel: "Backing components",
    });
    // Group scores and weights head the section rather than repeating in context.
    expect(presentation.pillars[0].breakdown?.groups).toMatchObject([
      {
        key: "reserves",
        label: "Reserves",
        score: 88,
        weight: 1,
        rows: [{ label: "wstETH", score: 88, weight: 1, status: "Known" }],
        tail: null,
      },
    ]);
    expect(presentation.pillars[0].breakdown?.context).toEqual([]);
    expect(presentation.pillars[1].breakdown).toMatchObject({
      sectionLabel: "Primary route components — Direct redemption",
      exitHighlight: {
        venueLabel: "Direct redemption",
        primaryRouteScore: 84,
        redundancyCredit: 0,
      },
      alternatives: [{
        label: "Curve liquidity",
        score: 77,
        included: true,
        redundancyCredit: null,
      }],
    });
    const alternative = card.breakdowns.exit.alternatives[0]!;
    Object.assign(alternative, { included: false, score: null, capacity: null, conversion: {
      evidenceKind: "reserve-based-amm-simulation", inputCapacityUsd: 80_000, requestedNotionalUsd: 100_000, maxCostBps: 200,
    } });
    const conversion = buildStablecoinSafetyScoreV9Presentation(SafetyScoreV9CurrentCardSchema.parse(card)).pillars[1].breakdown!.alternatives[0]!;
    expect(conversion.detail).toContain("$80,000 of $100,000 tested");
    // Exit keeps one unlabelled group in producer order.
    expect(presentation.pillars[1].breakdown?.groups).toHaveLength(1);
    expect(presentation.pillars[1].breakdown?.groups[0].label).toBeNull();
    expect(presentation.pillars[1].breakdown?.groups[0].rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "Access", score: 90, weight: 0.2 }),
      expect.objectContaining({
        label: "Capacity score — selected route",
        score: 78,
        weight: 0.25,
      }),
    ]));
    expect(presentation.pillars[1].breakdown?.context).toEqual(expect.arrayContaining([
      { key: "stress-request", label: "Stress request", value: "$25m / 200 bps / 1d" },
      {
        key: "selected-route-capacity",
        label: "Selected route capacity",
        value: "Input $1,010 of $100,000 tested · $1,000 of $25,000,000 credited on selected SunSwap route",
      },
      {
        key: "selected-route-bound",
        label: "Horizon / execution cost",
        value: "10m / 74 bps execution cost / 200 bps ceiling",
      },
      { key: "selected-route-scope", label: "Chain / pool", value: "tron / pool-1" },
      { key: "selected-route-payout", label: "Payout", value: "frxUSD" },
    ]));
    // The producer emits control components alphabetically: the limiting row
    // must lead regardless of producer order, then the diagnostics cheapest
    // first. A minimum has no weights, so none is invented for display.
    const controlRows = presentation.pillars[2].breakdown!.groups[0].rows;
    expect(controlRows.map((row) => [row.key, row.role, row.weight])).toEqual([
      ["mint", "limiting", null], ["abstract", "diagnostic", null], ["oracle", "diagnostic", null],
    ]);
    expect(controlRows[0]).toMatchObject({ label: "Mint authority" });
  });

  it("keeps measured zero capacity, confidence, and its binding cap visible", () => {
    const card = makeV9Card({
      pillars: makeV9Pillars({ backing: 88, exit: 0, control: 86 }),
    });
    card.breakdowns = {
      ...breakdownsFixture(),
      exit: {
        ...exitBreakdown(0),
        stressRequest: {
          requestedNotionalUsd: 1_000_000,
          maxCostBps: 200,
          comparisonWindowSec: 300,
        },
        primaryRoute: redemptionRoute(
          { access: 100, settlement: 100, executionCertainty: 60, capacity: 0, outputAssetQuality: 100, cost: 100 },
          { key: "redemption:earn-queued", routeId: "earn-queued", label: "Queued USDC redemption", routeFamily: "protocol-redemption", score: 0,
            capsApplied: ["zero-executable-capacity"],
            capacity: {
              executableUsd: 0,
              requestedNotionalUsd: 1_000_000,
              completionRatio: 0,
              maxCostBps: 200,
              executionCostBps: 5,
              settlementDelaySec: 2_592_000,
              capacityScoringHorizon: "queued",
              chain: "ethereum",
              protocol: "eEARN",
              poolId: null,
              evidenceKind: "onchain-redeemable-liquidity",
              observedAtSec: 1_752_537_600,
            },
          },
        ),
      },
    };

    const presentation = buildStablecoinSafetyScoreV9Presentation(
      SafetyScoreV9CurrentCardSchema.parse(card),
    );
    const exit = presentation.pillars[1];

    expect(exit.breakdown?.context).toEqual(expect.arrayContaining([
      {
        key: "confidence",
        label: "Confidence",
        value: "1x",
      },
      {
        key: "selected-route-capacity",
        label: "Selected route capacity",
        value: "$0 of $1,000,000 credited on selected eEARN route",
      },
      {
        key: "cap-0",
        label: "Applied cap",
        value: "Zero executable capacity",
      },
    ]));
    expect(exit.breakdown?.exitHighlight).toMatchObject({
      venueLabel: "Queued USDC redemption",
      capacityLine: expect.stringContaining("Payout unavailable"),
      primaryRouteScore: 0,
    });
    expect(exit.reasons).toEqual([
      "The selected Queued USDC redemption route had zero executable capacity for the $1,000,000 stress request.",
    ]);
    expect(JSON.stringify(exit)).not.toContain("no confidence");
  });

  const BREAKDOWN_CHAINS = ["aptos", "arbitrum", "base", "bsc"] as const;
  const tiedMintRows = (count: number = BREAKDOWN_CHAINS.length) => BREAKDOWN_CHAINS.slice(0, count).map((chain) =>
    controlRow(`mint:bridge:bridge-meta:sfrxusd-frax:${chain}`, `${chain} bridged-token mint`, "mint", 60, true));

  /** A published control component with the fields every fixture repeats. */
  const controlRow = (
    key: string, label: string, kind: "mint" | "oracle" | "bridge", score: number, binding: boolean, posture = "unbounded-reconciled",
  ) => ({ key, label, kind, score, binding, posture, effectiveScoringWeight: binding ? 1 : 0, cause: null, causeGapRefs: [], scoringDisposition: "included" as const });
  /** One bridged deployment: its bridge route and the authority minting its token there, over one control. */
  const bridgedDeployment = (chain: string, address: string, route: number, mint: number, binding = false, mintPosture = "unbounded-reconciled") => {
    const controlKey = `bridge-meta:usdc-circle:${chain}${address.slice(2, 6)}`;
    const name = chain.charAt(0).toUpperCase() + chain.slice(1);
    return [
      controlRow(`bridge:${chain}:${address}:${controlKey}`, `${name} bridge`, "bridge", route, binding, "external-lock-mint"),
      controlRow(`mint:bridge:${controlKey}`, `${name} bridged-token mint`, "mint", mint, binding, mintPosture),
    ];
  };
  const controlPresentation = (components: ReturnType<typeof controlRow>[], score: number) => {
    const card = makeV9Card({ pillars: makeV9Pillars({ backing: 88, exit: 84, control: score }) });
    card.breakdowns = {
      ...breakdownsFixture(),
      control: {
        ...breakdownsFixture().control, evaluatedScore: score, publishedScore: score,
        components: [...components].sort((left, right) => (left.key < right.key ? -1 : 1)),
      },
    };
    return buildStablecoinSafetyScoreV9Presentation(SafetyScoreV9CurrentCardSchema.parse(card)).pillars[2].breakdown!;
  };

  it("folds a wide asset's deployment inputs behind the limiting row, one row per deployment", () => {
    // usdc-circle's production shape: one native limiting control and dozens
    // of diagnostic bridged deployments, each published as a route + mint pair.
    const breakdown = controlPresentation([
      controlRow("mint", "X Layer upgrade authority", "mint", 80, true),
      ...bridgedDeployment("fantom", "0x04068da6c83afcfa0e13ba15a6696662335d5b75", 45, 25, false, "compromised"),
      ...bridgedDeployment("taiko", "0x07d83526730c7438048d55a4fc0b850e2aab6f0b", 85, 55),
      ...bridgedDeployment("boba", "0x66a2a913e447d6b4bf33efbec43aaef87890fbbc", 85, 90),
      // A token mint whose route the producer did not select stays its own row.
      controlRow("mint:bridge:bridge-meta:usdc-circle:nibiru", "Nibiru bridged-token mint", "mint", 90, false),
    ], 80);
    const rows = breakdown.groups[0].rows;
    expect(rows.map((row) => [row.label, row.score, row.role])).toEqual([
      ["X Layer upgrade authority", 80, "limiting"],
      // Worst, not mean: the pillar rule is a minimum and an average would flatter it.
      ["Deployments (4)", 25, "diagnostic"],
    ]);
    expect(rows[1].detail).toBe("Range 25–90 · weakest Fantom 25, Taiko 55");
    expect(rows[1].children.map((child) => [child.label, child.score, child.detail])).toEqual([
      ["Fantom", 25, "Bridge route 45 · Bridged-token mint 25 (compromised)"],
      ["Taiko", 55, "Bridge route 85 · Bridged-token mint 55"],
      ["Boba", 85, "Bridge route 85 · Bridged-token mint 90"],
      ["Nibiru bridged-token mint", 90, null],
    ]);
    expect(breakdown.context.map((item) => item.label)).toEqual(["Pillar rule"]);
    // v10.31 prices bridge routes, incidents and local authority, never a bridged-token mint's own score.
    expect(breakdown.note).toBe(
      "Diagnostic inputs sit outside the minimum. Deployment risk can still charge bridge routes, control incidents and deployment-local authority by their share of supply.",
    );
  });

  it("never folds away a deployment that sets the score, and folds a large tie at the minimum", () => {
    // A bridge is the lowest eligible control on dozens of assets.
    const single = controlPresentation([
      controlRow("mint", "Ethereum mint authority", "mint", 90, true),
      ...bridgedDeployment("bsc", "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d", 50, 85, true),
    ], 50).groups[0].rows;
    expect(single.map((row) => [row.label, row.score, row.role])).toEqual([
      ["BSC", 50, "limiting"], ["Ethereum mint authority", 90, "eligible"],
    ]);

    // sfrxusd-frax: 33 bridged-token mints tie the oracle at the minimum.
    const tie = controlPresentation([
      controlRow("oracle", "Oracle design", "oracle", 60, true),
      ...tiedMintRows(),
    ], 60).groups[0].rows;
    // Asset-level inputs lead a tie: they name the whole asset.
    expect(tie.map((row) => [row.label, row.role, row.detail])).toEqual([
      ["Oracle design", "limiting", null],
      ["Deployments (4)", "limiting", "All 4 at 60"],
    ]);
  });

  it("keeps three tied limiting deployments as rows and folds only a larger tie", () => {
    const tie = (count: number) => controlPresentation(
      tiedMintRows(count),
      60,
    ).groups[0].rows.map((row) => row.key);
    expect(tie(3)).toHaveLength(3);
    expect(tie(4)).toEqual(["deployments:limiting"]);
  });

  it("pairs a Sui deployment through its control key and names an off-registry pair as a deployment", () => {
    const sui = "sui:0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC";
    const rows = controlPresentation([
      controlRow("mint", "Native mint authority", "mint", 80, true),
      controlRow(`bridge:${sui}:bridge-meta:usdc-circle:sui`, "Sui bridge", "bridge", 65, false, "external-lock-mint"),
      controlRow("mint:bridge:bridge-meta:usdc-circle:sui", "Sui bridged-token mint", "mint", 90, false),
      controlRow("bridge:representation-group:xaut:bridge-meta:xaut:group", "Bridge authority", "bridge", 45, false, "external-lock-mint"),
      controlRow("mint:bridge:bridge-meta:xaut:group", "Bridged-token mint", "mint", 90, false),
    ], 80).groups[0].rows;
    expect(rows.map((row) => [row.label, row.score, row.detail])).toEqual([
      ["Native mint authority", 80, null],
      ["Bridged deployment", 45, "Bridge route 45 · Bridged-token mint 90"],
      ["Sui", 65, "Bridge route 65 · Bridged-token mint 90"],
    ]);
  });

  it("folds unscored deployment inputs without inventing a score", () => {
    const unscored = (chain: string) => ({
      ...controlRow(`mint:bridge:bridge-meta:alpha:${chain}`, `${chain} bridged-token mint`, "mint", 0, false),
      score: null, scoringDisposition: "not-applicable" as const,
    });
    const rows = controlPresentation([
      controlRow("mint", "Native mint authority", "mint", 86, true),
      ...["aptos", "base", "bsc"].map(unscored),
    ] as ReturnType<typeof controlRow>[], 86).groups[0].rows;
    expect(rows.at(-1)).toMatchObject({ key: "deployments:excluded", score: null, detail: "3 not scored", label: "Unscored deployments (3)" });
  });

  it("counts deployment inputs rather than chains and keeps same-chain deployments apart", () => {
    const rows = controlPresentation([
      controlRow("mint", "Ethereum mint authority", "mint", 86, true),
      ...bridgedDeployment("base", "0xaaaa00000000000000000000000000000000aaaa", 85, 90),
      ...bridgedDeployment("base", "0xbbbb00000000000000000000000000000000bbbb", 65, 90),
      // Two diagnostics fold nothing: a composite of two saves no height.
    ], 86).groups[0].rows;
    expect(rows.map((row) => row.label)).toEqual(["Ethereum mint authority", "Base · 0xbbbb…bbbb", "Base · 0xaaaa…aaaa"]);
    expect(JSON.stringify(rows)).not.toContain("chains");
  });

});

type Stages = ReturnType<typeof makeV9Card>["scoreTrace"]["stages"];

function cardWithStages(stages: Partial<Stages>, bindingCap: unknown = null) {
  const base = makeV9Card();
  return {
    ...base,
    ...(bindingCap === null ? {} : { bindingCap }),
    scoreTrace: { ...base.scoreTrace, stages: { ...base.scoreTrace.stages, ...stages } },
  } as ReturnType<typeof makeV9Card>;
}

describe("buildScoreWaterfall", () => {
  it("stays silent when no stage moved the score", () => {
    const card = cardWithStages({
      aggregatedQualityScore: 84,
      pegMultiplier: 1,
      baseAssetScore: 84,
      deploymentAdjustmentPoints: 0,
      deploymentAdjustedScore: 84,
      preCapScore: 84,
      publishedScore: 84,
    });
    expect(buildScoreWaterfall(card)).toEqual([]);
  });

  it("shows the peg haircut that the pillar bars cannot explain", () => {
    // alUSD's real shape: structural quality 49, peg multiplier 0.609, final 29.
    const card = cardWithStages({
      aggregatedQualityScore: 48.996,
      pegMultiplier: 0.609,
      baseAssetScore: 29.838,
      deploymentAdjustmentPoints: 0,
      deploymentAdjustedScore: 29.838,
      preCapScore: 29.838,
      publishedScore: 29.838,
    });
    const steps = buildScoreWaterfall(card);
    expect(steps.map((step) => step.key)).toEqual(["quality", "peg"]);
    expect(steps[1]?.operator).toBe("x0.609");
    // The peg row lands on the published number, so it becomes the anchor row
    // rather than printing the same value twice.
    expect(steps[1]?.kind).toBe("published");
  });

  it("chains peg, common-mode exposure, and a binding cap in order", () => {
    const card = cardWithStages(
      {
        aggregatedQualityScore: 80,
        pegMultiplier: 0.95,
        baseAssetScore: 76,
        deploymentAdjustmentPoints: 2.5,
        deploymentAdjustedScore: 73.5,
        preCapScore: 73.5,
        publishedScore: 60,
      },
      {
        kind: "parent",
        limit: 60,
        source: "parent",
        reason: "The required parent limits the published score.",
        binding: true,
      },
    );
    const steps = buildScoreWaterfall(card);
    expect(steps.map((step) => step.key)).toEqual(["quality", "peg", "deployment", "cap"]);
    expect(steps.map((step) => step.value)).toEqual([80, 76, 73.5, 60]);
    expect(steps.at(-1)?.operator).toBe("max 60");
    // CapSection renders the reason directly beneath; the row must not repeat it.
    expect(steps.at(-1)?.detail).toBeNull();
  });

  it("itemises a published score adjustment instead of leaving a silent gap", () => {
    const base = cardWithStages({
      aggregatedQualityScore: 80,
      pegMultiplier: 1,
      baseAssetScore: 80,
      deploymentAdjustmentPoints: 2,
      deploymentAdjustedScore: 78,
      preCapScore: 83,
      publishedScore: 83,
    });
    const card = {
      ...base,
      scoreTrace: {
        ...base.scoreTrace,
        scoreAdjustments: [
          {
            source: "asset-premium",
            kind: "market-anchor-longevity",
            label: "Market anchor longevity",
            configuredPoints: 5,
            appliedPoints: 5,
            scoreBefore: 78,
            scoreAfter: 83,
            publishedScoreBefore: 78,
            publishedScoreAfter: 83,
          },
        ],
      },
    } as SafetyScoreV9CurrentCard;
    const steps = buildScoreWaterfall(card);
    expect(steps.map((step) => step.key)).toEqual([
      "quality",
      "deployment",
      "adjustment-market-anchor-longevity",
    ]);
    expect(steps.at(-1)?.operator).toBe("+5.0");
    expect(steps.at(-1)?.value).toBe(83);
    expect(steps.at(-1)?.kind).toBe("published");
  });

  it("explains a premium truncated by the publication maximum", () => {
    // USDT's real shape: quality 82.5364, +12.0 premium to 94.5364, published
    // at the 87 A+ floor. The premium row keeps its pre-publication value.
    const base = cardWithStages({
      aggregatedQualityScore: 82.5364,
      pegMultiplier: 1,
      baseAssetScore: 82.5364,
      deploymentAdjustmentPoints: 0,
      deploymentAdjustedScore: 82.5364,
      preCapScore: 94.5364,
      publishedScore: 87,
    });
    const card = {
      ...base,
      scoreTrace: {
        ...base.scoreTrace,
        scoreAdjustments: [
          {
            source: "asset-premium",
            kind: "market-anchor-longevity",
            label: "#1 & Longevity Premium",
            configuredPoints: 12,
            appliedPoints: 12,
            scoreBefore: 82.5364,
            scoreAfter: 94.5364,
            publishedScoreBefore: 83,
            publishedScoreAfter: 87,
          },
        ],
      },
    } as SafetyScoreV9CurrentCard;

    const steps = buildScoreWaterfall(card);
    expect(steps.map((step) => step.key)).toEqual([
      "quality",
      "adjustment-market-anchor-longevity",
      "publication-maximum",
    ]);
    expect(steps[1]).toMatchObject({ operator: "+12.0", value: 94.5364 });
    expect(steps[2]).toMatchObject({
      label: "Publication maximum",
      operator: "max 87",
      value: 87,
    });
  });

  it("does not invent a publication maximum for ordinary rounding", () => {
    const card = cardWithStages({
      aggregatedQualityScore: 86.7,
      pegMultiplier: 0.95,
      baseAssetScore: 82.365,
      deploymentAdjustmentPoints: 0,
      deploymentAdjustedScore: 82.365,
      preCapScore: 82.365,
      publishedScore: 82,
    });

    expect(buildScoreWaterfall(card).map((step) => step.key)).toEqual(["quality", "peg", "published"]);
  });

  it("does not invent a publication maximum when a suppressed peg row explains the gap", () => {
    // Quality 87.55 with a 0.996 peg multiplier: the peg row is suppressed by
    // PEG_EPSILON, but the pre-cap score 87.1998 publishes as 87. Plain rounding
    // of the full chain explains the gap; no publication ceiling is involved.
    const base = cardWithStages({
      aggregatedQualityScore: 87.55,
      pegMultiplier: 0.996,
      baseAssetScore: 87.1998,
      deploymentAdjustmentPoints: 0,
      deploymentAdjustedScore: 87.1998,
      preCapScore: 87.1998,
      publishedScore: 87,
    });
    // Subcomponent-only partial evidence keeps the otherwise single-pillar
    // chain visible, which is where the false cap row appeared.
    const card = {
      ...base,
      partialEvidence: {
        reasonCode: "partial-evidence-pipeline-gap",
        excludedPillars: [],
        excludedComponentKeys: ["redemption:reviewed:cost"],
        causeGapRefs: [2],
        causes: ["B"],
      },
    } as SafetyScoreV9CurrentCard;

    expect(buildScoreWaterfall(card).map((step) => step.key)).toEqual(["quality", "published"]);
  });

  it("keeps the three-pillar caption when only a subcomponent carries partial evidence", () => {
    const base = makeV9Card();
    const card = {
      ...base,
      partialEvidence: {
        reasonCode: "partial-evidence-pipeline-gap",
        excludedPillars: [],
        excludedComponentKeys: ["redemption:reviewed:cost"],
        causeGapRefs: [2],
        causes: ["B"],
      },
      scoreTrace: {
        ...base.scoreTrace,
        stages: {
          ...base.scoreTrace.stages,
          aggregatedQualityScore: 69,
          pegMultiplier: 1,
          baseAssetScore: 69,
          deploymentAdjustmentPoints: 0,
          deploymentAdjustedScore: 69,
          preCapScore: 69,
          publishedScore: 69,
        },
      },
    } as SafetyScoreV9CurrentCard;
    const quality = buildScoreWaterfall(card).find((step) => step.key === "quality");
    expect(quality?.detail).toContain("Backing, Exit, and Control");
    expect(quality?.detail).not.toContain("renormalized");
  });

  it("returns nothing when the asset is not rated", () => {
    expect(buildScoreWaterfall(cardWithStages({ aggregatedQualityScore: null, publishedScore: null }))).toEqual([]);
  });
});

type ControlComponent = NonNullable<SafetyScoreV9CurrentCard["breakdowns"]>["control"]["components"][number];

function component(
  key: string,
  kind: ControlComponent["kind"],
  score: number | null,
  binding: boolean,
): ControlComponent {
  return {
    key, label: `${key} label`, kind, score, binding, posture: "external-lock-mint",
    cause: null, causeGapRefs: [], scoringDisposition: "included", effectiveScoringWeight: score === null ? 0 : 1,
  } as ControlComponent;
}

function cardWithControl(
  components: ControlComponent[],
  scores: { evaluated: number | null; published: number | null } = { evaluated: 45, published: 45 },
): SafetyScoreV9CurrentCard {
  const card = makeV9Card({ pillars: makeV9Pillars({ backing: 76, exit: 85, control: scores.published }) });
  const control = card.breakdowns!.control;
  control.components = components;
  control.evaluatedScore = scores.evaluated;
  control.publishedScore = scores.published;
  return card;
}

const USDE_BRIDGES = Array.from({ length: 31 }, (_, index) =>
  component(`bridge:chain-${String(index).padStart(2, "0")}`, "bridge", 45, false));

function rolesByKey(card: SafetyScoreV9CurrentCard) {
  return Object.fromEntries(resolveControlComponentRoles(card)!.components.map((row) => [row.key, row.role]));
}

describe("resolveControlComponentRoles", () => {
  it("limits only on eligible components at the minimum; non-binding peers at the same score stay diagnostic", () => {
    const card = cardWithControl([
      ...USDE_BRIDGES,
      component("mint", "mint", 68, true),
      component("oracle", "oracle", 45, true),
    ]);
    const roles = resolveControlComponentRoles(card)!;
    expect(roles.minimum).toBe(45);
    const byKey = rolesByKey(card);
    expect(byKey.oracle).toBe("limiting");
    expect(byKey.mint).toBe("eligible");
    expect(USDE_BRIDGES.every((bridge) => byKey[bridge.key] === "diagnostic")).toBe(true);
    expect(roles.components.filter((row) => row.role === "limiting")).toHaveLength(1);
  });

  it("marks every eligible component tied at the minimum as limiting", () => {
    const byKey = rolesByKey(cardWithControl([
      component("mint", "mint", 70, true),
      component("oracle", "oracle", 70, true),
      component("bridge:a", "bridge", 90, true),
    ], { evaluated: 70, published: 70 }));
    expect(byKey).toMatchObject({ mint: "limiting", oracle: "limiting", "bridge:a": "eligible" });
  });

  it("has no limiting component when the eligible set is empty", () => {
    const roles = resolveControlComponentRoles(cardWithControl([
      component("bridge:a", "bridge", 30, false),
    ], { evaluated: 50, published: 50 }))!;
    expect(roles.minimum).toBeNull();
    expect(roles.components.some((row) => row.role === "limiting")).toBe(false);
    expect(roles.adjusted).toBe(false);
  });

  it("excludes null-scored components, which never set the minimum", () => {
    const card = cardWithControl([
      component("mint", "mint", 60, true),
      component("inventory", "inventory", null, false),
    ], { evaluated: 60, published: 60 });
    expect(rolesByKey(card)).toMatchObject({ mint: "limiting", inventory: "excluded" });
    expect(resolveControlComponentRoles(card)!.minimum).toBe(60);
  });

  it("flags adjustment only when the published score moves off the minimum at display precision", () => {
    const components = [component("mint", "mint", 65, true)];
    expect(resolveControlComponentRoles(cardWithControl(components, { evaluated: 65, published: 64.03 }))!.adjusted).toBe(true);
    expect(resolveControlComponentRoles(cardWithControl(components, { evaluated: 65, published: 64.98 }))!.adjusted).toBe(false);
    expect(resolveControlComponentRoles(cardWithControl(components, { evaluated: 65, published: 65 }))!.adjusted).toBe(false);
  });

  it("tones mint rows by the Mint Authority band, never by the score's grade range", () => {
    const hardened = { ...component("mint", "mint", 55, true), posture: "bounded-admin" };
    const exposed = { ...component("mint:binding", "mint", 90, true), posture: "unbounded-adverse" };
    const roles = resolveControlComponentRoles(cardWithControl([hardened, exposed], { evaluated: 55, published: 55 }))!;
    const byKey = Object.fromEntries(roles.components.map((row) => [row.key, row]));
    // A "Hardened 55" reads as the module pill does (its band), not as a D-range warning.
    expect(resolveMintAuthorityScoreDisplay(hardened).bandKey).toBe("hardened");
    expect(byKey.mint!.tone).toBe("neutral");
    expect(byKey["mint:binding"]!.tone).toBe("critical");
  });
});

describe("reserve-access diagnostic presentation", () => {
  it("keeps the unknown remainder visible alongside an upstream result and never formats null as zero", () => {
    const graph = makeAccessGraph(); graph.edges[0]!.weight = null;
    const card = makeV9Card();
    card.accessPosture.freezeExposure = "upstream";
    card.accessPosture.freezeLookthrough = evaluateV9AccessLookthrough(graph);
    const rows = buildSafetyScoreV9AccessRows(card);
    expect(rows.find((r) => r.key === "reserve-access-unknown")!.value).toBe("Unknown / unquantified");
    expect(rows.find((r) => r.key === "reserve-access:origin:freeze")!.value).toContain("unquantified");
    expect(rows.find((r) => r.key === "reserve-access-coverage")!.label).toBe("Reserve-access coverage");
    for (const row of rows) {
      expect(row.label).not.toContain("(diagnostic)");
      expect(row.value).not.toContain("not additive");
    }
    expect(rows.find((r) => r.key === "freezeExposure")!.value).toBe("Upstream");
  });
  it("shows a measured zero remainder separately from absent historical look-through", () => {
    const card = makeV9Card();
    expect(buildSafetyScoreV9AccessRows(card).some((r) => r.key === "reserve-access-unknown")).toBe(false);
    card.accessPosture.freezeLookthrough = evaluateV9AccessLookthrough(makeAccessGraph());
    expect(buildSafetyScoreV9AccessRows(card).find((r) => r.key === "reserve-access-unknown")!.value).toBe("0.0%");
  });
});

function cardWithDeploymentRisk(
  trace: Partial<{
    totalAdjustmentPoints: number | null;
    adjustments: unknown[];
    unresolvedExposures: unknown[];
  }>,
) {
  const base = makeV9Card();
  return {
    ...base,
    scoreTrace: {
      ...base.scoreTrace,
      deploymentRisk: {
        method: "holder-slice-exposure-weighted-v2" as const,
        totalAdjustmentPoints: 0,
        adjustments: [],
        unresolvedExposures: [],
        ...trace,
      },
    },
  } as ReturnType<typeof makeV9Card>;
}

function adjustment(overrides: Record<string, unknown> = {}) {
  return {
    signalKey: "signal:a",
    sourceSignalKeys: ["signal:a"],
    exposureKey: "deployment-slice:arbitrum:0xabc",
    riskEventKey: "deployment-event:common-mode",
    failureDomainKey: "bridge-route:protocol:layerzero-v2",
    nominalExposureShare: 0.34,
    exposureShare: 0.34,
    exposedScore: 64,
    scoreBefore: 30,
    scoreAfter: 30,
    adjustmentPoints: 0,
    modeledLossPoints: 0,
    reason: "This asset's own reviewed share is 33.7% at bridge-route:protocol:layerzero-v2.",
    ...overrides,
  };
}

describe("buildFailureDomainsView", () => {
  it("publishes nominal exposure rather than the capped scoring contribution", () => {
    const view = buildFailureDomainsView(cardWithDeploymentRisk({
      adjustments: [adjustment({ nominalExposureShare: 0.9097, exposureShare: 0.5 })],
    }));
    expect(view!.rows[0]!.share).toEqual({ status: "quantified", exposureShare: 0.9097, modeledExposureShare: 0.5 });
    expect(view!.rows[0]!.members[0]).toMatchObject({ exposureShare: 0.9097, modeledExposureShare: 0.5 });
  });

  it("keeps a zero-point domain — no penalty is not no exposure", () => {
    const view = buildFailureDomainsView(cardWithDeploymentRisk({ adjustments: [adjustment()] }));
    expect(view?.rows).toHaveLength(1);
    expect(view?.rows[0]?.adjustmentPoints).toBe(0);
    expect(view?.rows[0]?.share).toMatchObject({ status: "quantified" });
    expect(view?.rows[0]?.share.status === "quantified" && view.rows[0].share.exposureShare).toBeCloseTo(0.34, 6);
    expect(view?.rows[0]?.members[0]).toMatchObject({ resolved: true, adjustmentPoints: 0 });
  });

  it("carries unresolved exposures last and marks them unquantified", () => {
    const view = buildFailureDomainsView(
      cardWithDeploymentRisk({
        adjustments: [adjustment()],
        unresolvedExposures: [
          {
            signalKey: "signal:u",
            exposureKey: "deployment-slice:base:0x94",
            riskEventKey: "deployment-event:common-mode",
            failureDomainKeys: ["bridge-route:contract:base:0xec35"],
            economicLossScope: "deployment",
            exposedScore: 64,
            exposureShare: null,
            reason: "2 reviewed paths share this bridge contract.",
          },
        ],
      }),
    );
    const last = view?.rows.at(-1);
    expect(last?.share).toEqual({ status: "unquantified", unquantifiedMemberCount: 1 });
    expect(last?.members).toEqual([
      expect.objectContaining({ resolved: false, exposureShare: null, modeledExposureShare: null, adjustmentPoints: null }),
    ]);
    expect(last?.members[0]?.reason).toMatch(/bridge contract/);
  });

  // USDe shape from the live card: two LayerZero deployment slices plus the
  // protocol-wide common-mode slice, which the engine could not quantify.
  const plasmaSlice = adjustment({
    exposureKey: "deployment-slice:plasma:0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34",
    failureDomainKey:
      "bridge-route:contract:ethereum:0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34+bridge-route:contract:plasma:0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34+bridge-route:protocol:layerzero-v2",
    nominalExposureShare: 0.108,
    exposureShare: 0.108,
    reason: "Bridge control topology is external-lock-mint.",
  });
  const solanaSlice = adjustment({
    exposureKey: "deployment-slice:solana:DEkqHyPN7GMRJ5cArtQFAWefqbZb33Hyf6s5iCwjEonT",
    failureDomainKey:
      "bridge-route:contract:ethereum:0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34+bridge-route:contract:solana:4x3oQtX4MhjTKGBeXDZbtTSLZ9cUWo5waN2UChAuthtS+bridge-route:protocol:layerzero-v2",
    nominalExposureShare: 0.103,
    exposureShare: 0.103,
    reason: "Bridge control topology is external-lock-mint.",
  });
  const protocolWide = {
    signalKey: "signal:lz",
    exposureKey: "common-mode-slice:usde-ethena:bridge-route:protocol:layerzero-v2",
    riskEventKey: "deployment-event:common-mode:bridge-route:protocol:layerzero-v2",
    failureDomainKeys: ["bridge-route:protocol:layerzero-v2"],
    economicLossScope: "deployment",
    exposedScore: 64,
    exposureShare: null,
    reason: "214 reviewed paths across 32 assets share bridge-route:protocol:layerzero-v2; unknown/unattributed bridge exposure.",
  };

  it("groups entries that resolve to one label without dropping any member's share or reason", () => {
    const view = buildFailureDomainsView(cardWithDeploymentRisk({
      adjustments: [plasmaSlice, solanaSlice],
      unresolvedExposures: [protocolWide],
    }));
    expect(view?.rows).toHaveLength(1);
    const row = view!.rows[0]!;
    expect(row.label).toBe("LayerZero V2");
    // Published order: resolved adjustments, then unresolved exposures.
    expect(row.members.map((member) => [member.label, member.exposureShare, member.resolved])).toEqual([
      ["Plasma", 0.108, true],
      ["Solana", 0.103, true],
      ["Domain-wide", null, false],
    ]);
    expect(new Set(row.members.map((member) => member.key)).size).toBe(3);
    for (const member of row.members) expect(member.reason).toBeTruthy();
    expect(row.members[2]?.reason).toMatch(/214 reviewed paths/);

    // The known members bound the share from below; the unquantified one is counted, not zeroed.
    expect(row.share).toMatchObject({ status: "partial", unquantifiedMemberCount: 1 });
    expect(row.share.status === "partial" && row.share.knownShareLowerBound).toBeCloseTo(0.211, 6);
    expect(row.span).toEqual({
      chainIds: [],
      routeKeys: [
        "plasma:0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34",
        "solana:DEkqHyPN7GMRJ5cArtQFAWefqbZb33Hyf6s5iCwjEonT",
      ],
      protocolKeys: ["layerzero-v2"],
    });
  });

  it("adds distinct deployment slices but never double counts overlapping supply", () => {
    const disjoint = buildFailureDomainsView(cardWithDeploymentRisk({ adjustments: [plasmaSlice, solanaSlice] }));
    expect(disjoint?.rows[0]?.share).toMatchObject({ status: "quantified" });
    expect(disjoint?.rows[0]?.share.status === "quantified" && disjoint.rows[0].share.exposureShare).toBeCloseTo(0.211, 6);

    // A protocol common-mode slice already covers the deployment routed through it.
    const overlapping = buildFailureDomainsView(cardWithDeploymentRisk({
      adjustments: [
        adjustment({ exposureKey: "common-mode-slice:a:bridge-route:protocol:layerzero-v2", nominalExposureShare: 0.15, exposureShare: 0.12 }),
        adjustment({ ...plasmaSlice, nominalExposureShare: 0.15, exposureShare: 0.12 }),
      ],
    }));
    const row = overlapping!.rows[0]!;
    expect(row.members.map((member) => member.exposureShare)).toEqual([0.15, 0.15]);
    expect(row.share.status).toBe("quantified");
    if (row.share.status !== "quantified") return;
    expect(row.share.exposureShare).toBeCloseTo(0.15, 6);
    expect(row.share.modeledExposureShare).toBeCloseTo(0.12, 6);

    // The same overlap with an unquantified sibling: the lower bound follows the same rule.
    const partial = buildFailureDomainsView(cardWithDeploymentRisk({
      adjustments: [
        adjustment({ exposureKey: "common-mode-slice:a:bridge-route:protocol:layerzero-v2", nominalExposureShare: 0.15, exposureShare: 0.12 }),
        adjustment({ ...plasmaSlice, nominalExposureShare: 0.15, exposureShare: 0.12 }),
      ],
      unresolvedExposures: [protocolWide],
    }));
    expect(partial?.rows[0]?.share).toMatchObject({ status: "partial", unquantifiedMemberCount: 1 });
    expect(partial?.rows[0]?.share.status === "partial" && partial.rows[0].share.knownShareLowerBound).toBeCloseTo(0.15, 6);
  });
});
