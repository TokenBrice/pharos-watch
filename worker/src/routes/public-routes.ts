import {
  defineLazyDbRequestRoute,
  defineLazyDbRoute,
  defineLazyDbUrlRoute,
  defineLazyNoContextRoute,
  defineLazyStaticRoute,
  type StaticRouteDefinition,
} from "./shared";

export const PUBLIC_STATIC_ROUTES = [
  defineLazyDbRoute("stablecoins", () => import("../api/cache-handlers").then(({ handleStablecoins }) => handleStablecoins)),
  defineLazyDbRoute("stablecoin-mcaps", () => import("../api/stablecoin-mcaps").then(({ handleStablecoinMcaps }) => handleStablecoinMcaps)),
  defineLazyStaticRoute("homepage-snapshot", async () => {
    const { handleHomepageSnapshot } = await import("../api/homepage");
    return ({ db, execCtx }) => handleHomepageSnapshot(db, execCtx);
  }),
  defineLazyDbRoute("homepage-history", () => import("../api/homepage").then(({ handleHomepageHistory }) => handleHomepageHistory)),
  defineLazyDbUrlRoute("stablecoin-detail-snapshot-inputs", () => import("../api/stablecoin-detail/snapshot-inputs").then(({ handleDetailSnapshotInputs }) => handleDetailSnapshotInputs)),
  defineLazyDbRoute("stablecoin-charts", () => import("../api/cache-handlers").then(({ handleStablecoinCharts }) => handleStablecoinCharts)),
  defineLazyDbUrlRoute("blacklist", () => import("../api/blacklist").then(({ handleBlacklist }) => handleBlacklist)),
  defineLazyStaticRoute("blacklist-summary", async () => {
    const { handleBlacklistSummary } = await import("../lib/blacklist-summary-service");
    return ({ db, execCtx }) => handleBlacklistSummary(db, execCtx);
  }),
  defineLazyStaticRoute("depeg-events", async () => {
    const { handleDepegEvents } = await import("../api/depeg-events");
    return ({ db, url, request, requestLane }) => handleDepegEvents(db, url, requestLane, request);
  }),
  defineLazyDbUrlRoute("events", () => import("../api/events").then(({ handleEvents }) => handleEvents)),
  defineLazyDbUrlRoute("peg-summary", () => import("../api/peg-summary").then(({ handlePegSummary }) => (db, url) => handlePegSummary(db, { url }))),
  defineLazyDbRoute("health", () => import("../api/health").then(({ handleHealth }) => handleHealth)),
  defineLazyDbRoute("usds-status", () => import("../api/cache-handlers").then(({ handleUsdsStatus }) => handleUsdsStatus)),
  defineLazyDbRoute("dex-liquidity", () => import("../api/dex-liquidity").then(({ handleDexLiquidity }) => handleDexLiquidity)),
  // Projection handlers stay lazy to preserve the Worker module-initialization boundary.
  defineLazyDbUrlRoute("dex-liquidity-coin", () => import("../api/dex-liquidity").then(({ handleDexLiquidityCoin }) => handleDexLiquidityCoin)),
  defineLazyDbRoute("dex-liquidity-table", () => import("../api/dex-liquidity").then(({ handleDexLiquidityTable }) => handleDexLiquidityTable)),
  defineLazyDbUrlRoute("redemption-backstop-coin", () => import("../api/redemption-backstops").then(({ handleRedemptionBackstopCoin }) => handleRedemptionBackstopCoin)),
  defineLazyDbUrlRoute("yield-rankings-coin", () => import("../api/yield-rankings-cache").then(({ handleYieldRankingsCoin }) => handleYieldRankingsCoin)),
  defineLazyDbUrlRoute("dex-liquidity-history", () => import("../api/dex-liquidity-history").then(({ handleDexLiquidityHistory }) => handleDexLiquidityHistory)),
  defineLazyDbUrlRoute("dex-liquidity-chart-history", () => import("../api/dex-liquidity-history").then(({ handleDexLiquidityChartHistory }) => handleDexLiquidityChartHistory)),
  defineLazyDbUrlRoute("supply-history", () => import("../api/supply-history").then(({ handleSupplyHistory }) => handleSupplyHistory)),
  defineLazyDbRoute("daily-digest", () => import("../api/daily-digest").then(({ handleDailyDigest }) => handleDailyDigest)),
  defineLazyDbUrlRoute("digest-archive", () => import("../api/digest-archive").then(({ handleDigestArchive }) => handleDigestArchive)),
  defineLazyDbRoute("digest-promo", () => import("../api/digest-promo").then(({ handleDigestPromo }) => handleDigestPromo)),
  defineLazyDbUrlRoute("digest-snapshot", () => import("../api/digest-snapshot").then(({ handleDigestSnapshot }) => handleDigestSnapshot)),
  defineLazyDbUrlRoute("snapshots-index", () => import("../api/snapshot").then(({ handleSnapshotsIndex }) => handleSnapshotsIndex)),
  defineLazyDbUrlRoute("stability-index", () => import("../api/stability-index").then(({ handleStabilityIndex }) => handleStabilityIndex)),
  defineLazyDbUrlRoute("report-cards-v9", () => import("../api/report-cards-v9").then(({ handleReportCardsV9 }) => handleReportCardsV9)),
  defineLazyDbRoute("report-cards-v9-table", () => import("../api/report-cards-v9-projections").then(({ handleReportCardsV9Table }) => handleReportCardsV9Table)),
  defineLazyDbUrlRoute("report-cards-v9-detail", () => import("../api/report-cards-v9-projections").then(({ handleReportCardsV9Detail }) => handleReportCardsV9Detail)),
  defineLazyDbRoute("safety-grades", () => import("../api/safety-grades").then(({ handleSafetyGrades }) => handleSafetyGrades)),
  // Keep the handler outside the eager Worker graph, as required by the lazy route registry.
  defineLazyDbRoute("dependency-graph-v1", () => import("../api/dependency-graph").then(({ handleDependencyGraph }) => handleDependencyGraph)),
  defineLazyStaticRoute("dependency-scenarios", async () => {
    // The Worker lazy registry forbids static handler imports into the eager isolate graph.
    const { handleDependencyScenarios } = await import("../api/dependency-scenarios");
    return ({ db, workerVersionId }) => handleDependencyScenarios(db, workerVersionId);
  }),
  defineLazyStaticRoute("compliance", async () => {
    const { handleCompliance } = await import("../api/compliance");
    return ({ url }) => handleCompliance(url);
  }),
  defineLazyStaticRoute("resolve", async () => {
    const { handleResolve } = await import("../api/resolve");
    return ({ url }) => handleResolve(url);
  }),
  defineLazyDbUrlRoute("risk-check", () => import("../api/risk-check").then(({ handleRiskCheck }) => handleRiskCheck)),
  defineLazyStaticRoute("mcp", async () => {
    const { handleMcp } = await import("../api/mcp");
    return ({ db, request, execCtx, apiKey, trustedAdmin, publicSnapshotArchiveBucket }) =>
      handleMcp(db, request, execCtx, apiKey, trustedAdmin, publicSnapshotArchiveBucket);
  }),
  defineLazyDbRoute("depeg-resolver", () => import("../api/depeg-resolver").then(({ handleDepegResolver }) => handleDepegResolver)),
  defineLazyDbRoute("depeg-resolver-review", () => import("../api/depeg-resolver-review").then(({ handleDepegResolverReview }) => handleDepegResolverReview)),
  defineLazyDbRoute("redemption-backstops", () => import("../api/redemption-backstops").then(({ handleRedemptionBackstops }) => handleRedemptionBackstops)),
  defineLazyDbUrlRoute("yield-rankings", () => import("../api/cache-handlers").then(({ handleYieldRankings }) => handleYieldRankings)),
  defineLazyNoContextRoute("yield-adapter-manifest", () => import("../api/yield-adapter-manifest").then(({ handleYieldAdapterManifest }) => handleYieldAdapterManifest)),
  defineLazyDbUrlRoute("yield-history", () => import("../api/yield-history").then(({ handleYieldHistory }) => handleYieldHistory)),
  defineLazyDbUrlRoute("safety-score-history", () => import("../api/safety-score-history").then(({ handleSafetyScoreHistory }) => handleSafetyScoreHistory)),
  defineLazyDbUrlRoute("safety-score-history-v2", () => import("../api/safety-score-history-v2").then(({ handleSafetyScoreHistoryV2 }) => handleSafetyScoreHistoryV2)),
  defineLazyDbUrlRoute("mint-burn-flows", () => import("../api/mint-burn-flows").then(({ handleMintBurnFlows }) => handleMintBurnFlows)),
  defineLazyDbUrlRoute("mint-burn-events", () => import("../api/mint-burn-events").then(({ handleMintBurnEvents }) => handleMintBurnEvents)),
  defineLazyDbUrlRoute("stress-signals", () => import("../api/stress-signals").then(({ handleStressSignals }) => handleStressSignals)),
  defineLazyDbUrlRoute("chains", () => import("../api/chains").then(({ handleChains }) => handleChains)),
  defineLazyDbUrlRoute("non-usd-share", () => import("../api/non-usd-share").then(({ handleNonUsdShare }) => handleNonUsdShare)),
  defineLazyDbRequestRoute("public-status-history", () => import("../api/public-status-history").then(({ handlePublicStatusHistory }) => handlePublicStatusHistory)),
  defineLazyDbRoute("telegram-pulse", () => import("../telegram/webhook/telegram-pulse").then(({ handleTelegramPulse }) => handleTelegramPulse)),
] as const satisfies readonly StaticRouteDefinition[];
