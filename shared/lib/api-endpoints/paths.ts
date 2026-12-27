import { STABLECOIN_HISTORY_QUERY_CONTRACTS, type SupplyHistoryWindow } from "../api-query-history";
import { YIELD_SUMMARY_QUERY } from "./queries";

const DEX_HISTORY_DEFAULT_DAYS = STABLECOIN_HISTORY_QUERY_CONTRACTS.dexLiquidity.defaultDays;
const YIELD_HISTORY_DEFAULT_DAYS = STABLECOIN_HISTORY_QUERY_CONTRACTS.yield.defaultDays;
const SAFETY_HISTORY_PATH_DAYS = STABLECOIN_HISTORY_QUERY_CONTRACTS.safetyScore.maxDays;

type QueryParamValue = string | number | boolean | null | undefined;

/** Strict YYYY-MM-DD shape; calendar and canonical-ID admission remain handler-owned. */
export const SNAPSHOT_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function defineDynamicPath<Parameter extends string>(
  template: string,
  parameters: Record<Parameter, { pattern: string; encode: boolean }>,
) {
  return {
    template,
    // eslint-disable-next-line security/detect-non-literal-regexp -- Only static endpoint templates and parameter patterns reach this private helper.
    pattern: new RegExp(`^${template.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(
      /:([A-Za-z][A-Za-z0-9]*)/g,
      (_match, name: Parameter) => `(${parameters[name].pattern})`,
    )}$`),
    build: (values: Record<Parameter, string | number>) => template.replace(
      /:([A-Za-z][A-Za-z0-9]*)/g,
      (_match, name: Parameter) => parameters[name].encode ? encodeURIComponent(values[name]) : String(values[name]),
    ),
  };
}

const STABLECOIN_PATH_ID = { pattern: "[^/]+", encode: true };
const SNAPSHOT_PATH_DATE = { pattern: SNAPSHOT_DATE_PATTERN.source.slice(1, -1), encode: false };
const API_KEY_PATH_ID = { pattern: "\\d+", encode: false };

export const DYNAMIC_API_PATHS = {
  stablecoinDetail: defineDynamicPath("/api/stablecoin/:id", { id: STABLECOIN_PATH_ID }),
  stablecoinLiveSummary: defineDynamicPath("/api/stablecoin-live-summary/:id", { id: STABLECOIN_PATH_ID }),
  stablecoinSummary: defineDynamicPath("/api/stablecoin-summary/:id", { id: STABLECOIN_PATH_ID }),
  stablecoinReserves: defineDynamicPath("/api/stablecoin-reserves/:id", { id: STABLECOIN_PATH_ID }),
  complianceCoin: defineDynamicPath("/api/compliance/:id", { id: STABLECOIN_PATH_ID }),
  safetyBadge: defineDynamicPath("/api/badge/:id.svg", { id: STABLECOIN_PATH_ID }),
  snapshotDay: defineDynamicPath("/api/snapshots/:date.json", { date: SNAPSHOT_PATH_DATE }),
  snapshotCoin: defineDynamicPath("/api/snapshot/:date/stablecoin/:id", { date: SNAPSHOT_PATH_DATE, id: STABLECOIN_PATH_ID }),
  apiKeyUpdate: defineDynamicPath("/api/api-keys/:id/update", { id: API_KEY_PATH_ID }),
  apiKeyDeactivate: defineDynamicPath("/api/api-keys/:id/deactivate", { id: API_KEY_PATH_ID }),
  apiKeyRotate: defineDynamicPath("/api/api-keys/:id/rotate", { id: API_KEY_PATH_ID }),
} as const;

export function buildQueryPath(path: string, params?: Record<string, QueryParamValue>): string {
  if (!params) return path;
  const searchParams = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value == null) continue;
    searchParams.set(key, String(value));
  }
  const query = searchParams.toString();
  return query ? `${path}?${query}` : path;
}

export const API_PATHS = {
  stablecoins: () => "/api/stablecoins",
  stablecoinMcaps: () => "/api/stablecoin-mcaps",
  homepageSnapshot: () => "/api/homepage-snapshot",
  homepageHistory: () => "/api/homepage-history",
  reportCardsV9Table: () => "/api/report-cards/v9-table",
  reportCardsV9Detail: (stablecoinId?: string) => buildQueryPath("/api/report-cards/v9-detail", { stablecoin: stablecoinId }),
  stablecoinDetail: (stablecoinId: string) => DYNAMIC_API_PATHS.stablecoinDetail.build({ id: stablecoinId }),
  stablecoinLiveSummary: (stablecoinId: string) => DYNAMIC_API_PATHS.stablecoinLiveSummary.build({ id: stablecoinId }),
  stablecoinDetailSnapshotInputs: (ids: readonly string[]) =>
    buildQueryPath("/api/stablecoin-detail-snapshot-inputs", { ids: ids.join(",") }),
  stablecoinSummary: (stablecoinId: string) => DYNAMIC_API_PATHS.stablecoinSummary.build({ id: stablecoinId }),
  stablecoinReserves: (stablecoinId: string) => DYNAMIC_API_PATHS.stablecoinReserves.build({ id: stablecoinId }),
  stablecoinCharts: () => "/api/stablecoin-charts",
  pegSummary: (stablecoinId?: string) => buildQueryPath("/api/peg-summary", { stablecoin: stablecoinId }),
  health: () => "/api/health",
  blacklist: (params?: Record<string, QueryParamValue>) => buildQueryPath("/api/blacklist", params),
  blacklistSummary: () => "/api/blacklist-summary",
  depegEvents: (params?: {
    stablecoinId?: string;
    limit?: number;
    offset?: number;
    active?: boolean;
    cursor?: string;
    includeTotal?: boolean;
    includePending?: boolean;
  }) =>
    buildQueryPath("/api/depeg-events", {
      stablecoin: params?.stablecoinId,
      limit: params?.limit,
      offset: params?.offset,
      active: params?.active,
      cursor: params?.cursor,
      includeTotal: params?.includeTotal,
      includePending: params?.includePending,
    }),
  events: (params?: Record<string, QueryParamValue>) => buildQueryPath("/api/events", params),
  usdsStatus: () => "/api/usds-status",
  dexLiquidity: () => "/api/dex-liquidity",
  dexLiquidityCoin: (stablecoinId?: string) => buildQueryPath("/api/dex-liquidity-coin", { stablecoin: stablecoinId }),
  dexLiquidityTable: () => "/api/dex-liquidity-table",
  dexLiquidityHistoryBase: () => "/api/dex-liquidity-history",
  dexLiquidityHistory: (stablecoinId: string, days: number = DEX_HISTORY_DEFAULT_DAYS) =>
    buildQueryPath("/api/dex-liquidity-history", { stablecoin: stablecoinId, days }),
  dexLiquidityChartHistoryBase: () => "/api/dex-liquidity-chart-history",
  dexLiquidityChartHistory: (stablecoinId: string, days: number = DEX_HISTORY_DEFAULT_DAYS) =>
    buildQueryPath("/api/dex-liquidity-chart-history", { stablecoin: stablecoinId, days }),
  dexLiquidityHistoryProbe: (stablecoinId: string) =>
    buildQueryPath("/api/dex-liquidity-history", { stablecoin: stablecoinId }),
  supplyHistoryBase: () => "/api/supply-history",
  supplyHistory: (stablecoinId: string, window?: SupplyHistoryWindow) =>
    buildQueryPath("/api/supply-history", {
      stablecoin: stablecoinId,
      days: window === "all" ? undefined : window,
      range: window === "all" ? "all" : undefined,
    }),
  dailyDigest: () => "/api/daily-digest",
  digestArchive: () => "/api/digest-archive",
  digestPromo: () => "/api/digest-promo",
  digestSnapshotBase: () => "/api/digest-snapshot",
  digestSnapshot: (date: string) => buildQueryPath("/api/digest-snapshot", { date }),
  snapshotsIndex: () => "/api/snapshots/index",
  snapshotDay: (date: string) => DYNAMIC_API_PATHS.snapshotDay.build({ date }),
  snapshotCoin: (date: string, stablecoinId: string) =>
    DYNAMIC_API_PATHS.snapshotCoin.build({ date, id: stablecoinId }),
  yieldRankings: () => "/api/yield-rankings",
  yieldRankingsSummary: () => buildQueryPath("/api/yield-rankings", YIELD_SUMMARY_QUERY),
  yieldRankingsCoin: (stablecoinId?: string) => buildQueryPath("/api/yield-rankings-coin", { stablecoin: stablecoinId }),
  yieldAdapterManifest: () => "/api/yield-adapter-manifest",
  yieldHistoryBase: () => "/api/yield-history",
  yieldHistory: (stablecoinId: string, days: number = YIELD_HISTORY_DEFAULT_DAYS, mode?: string, sourceKey?: string) =>
    buildQueryPath("/api/yield-history", {
      stablecoin: stablecoinId,
      days,
      mode,
      sourceKey,
    }),
  yieldHistoryProbe: (stablecoinId: string) => buildQueryPath("/api/yield-history", { stablecoin: stablecoinId }),
  safetyScoreHistoryBase: () => "/api/safety-score-history",
  safetyScoreHistory: (stablecoinId: string, days: number = SAFETY_HISTORY_PATH_DAYS) =>
    buildQueryPath("/api/safety-score-history", { stablecoin: stablecoinId, days }),
  safetyScoreHistoryProbe: (stablecoinId: string) =>
    buildQueryPath("/api/safety-score-history", { stablecoin: stablecoinId }),
  safetyScoreHistoryV2Base: () => "/api/safety-score-history-v2",
  safetyScoreHistoryV2: (stablecoinId: string, days: number = SAFETY_HISTORY_PATH_DAYS) =>
    buildQueryPath("/api/safety-score-history-v2", { stablecoin: stablecoinId, days }),
  stabilityIndex: (detail = false, days?: number) =>
    buildQueryPath("/api/stability-index", detail ? { detail: true, days } : undefined),
  reportCardsV9: () => "/api/report-cards/v9",
  safetyGrades: () => "/api/safety-grades",
  dependencyGraph: () => "/api/dependency-graph/v1",
  dependencyScenarios: () => "/api/dependency-scenarios/v1",
  compliance: (params?: Record<string, QueryParamValue>) => buildQueryPath("/api/compliance", params),
  complianceCoin: (stablecoinId: string) => DYNAMIC_API_PATHS.complianceCoin.build({ id: stablecoinId }),
  resolve: (params?: Record<string, QueryParamValue>) => buildQueryPath("/api/resolve", params),
  riskCheck: (params?: { ids?: readonly string[]; contracts?: readonly string[] }) =>
    buildQueryPath("/api/risk-check", {
      ids: params?.ids?.length ? params.ids.join(",") : undefined,
      contracts: params?.contracts?.length ? params.contracts.join(",") : undefined,
    }),
  mcp: () => "/api/mcp",
  safetyBadge: (stablecoinId: string) => DYNAMIC_API_PATHS.safetyBadge.build({ id: stablecoinId }),
  donorKeyClaims: () => "/api/donor-key-claims",
  depegResolver: () => "/api/depeg-resolver",
  depegResolverReview: () => "/api/depeg-resolver-review",
  redemptionBackstops: () => "/api/redemption-backstops",
  redemptionBackstopCoin: (stablecoinId?: string) => buildQueryPath("/api/redemption-backstop-coin", { stablecoin: stablecoinId }),
  mintBurnFlowsBase: () => "/api/mint-burn-flows",
  mintBurnFlows: (params?: Record<string, QueryParamValue>) => buildQueryPath("/api/mint-burn-flows", params),
  mintBurnEventsBase: () => "/api/mint-burn-events",
  mintBurnEvents: (params?: Record<string, QueryParamValue>) => buildQueryPath("/api/mint-burn-events", params),
  stressSignalsBase: () => "/api/stress-signals",
  stressSignals: (stablecoinId?: string, days?: number) =>
    buildQueryPath("/api/stress-signals", { stablecoin: stablecoinId, days }),
  chains: () => "/api/chains",
  chainsDetail: (chainId: string) => buildQueryPath("/api/chains", { chain: chainId }),
  nonUsdShareBase: () => "/api/non-usd-share",
  nonUsdShare: (days?: number) => buildQueryPath("/api/non-usd-share", days ? { days } : undefined),
  ogDepegBriefing: () => "/api/og/v2/depeg/briefing",
  ogScorecard: (stablecoinId: string) => `/api/og/v2/scorecard/${encodeURIComponent(stablecoinId)}`,
  ogDossier: (stablecoinId: string, fallback: string) =>
    buildQueryPath(`/api/og/v2/dossier/${encodeURIComponent(stablecoinId)}`, { fallback }),
  publicStatusHistory: (params?: { limit?: number; window?: "24h" | "7d" | "30d" }) =>
    buildQueryPath("/api/public-status-history", {
      limit: params?.limit,
      window: params?.window,
    }),
  telegramPulse: () => "/api/telegram-pulse",
  telegramMiniAppSession: () => "/api/telegram-mini-app/session",
  telegramMiniAppMutation: () => "/api/telegram-mini-app/mutate",
  feedback: () => "/api/feedback",
  telegramWebhook: () => "/api/telegram-webhook",
  status: () => "/api/status",
  statusHistoryBase: () => "/api/status-history",
  statusHistory: (params?: { limit?: number }) => buildQueryPath("/api/status-history", { limit: params?.limit }),
  statusCronDetailBase: () => "/api/status-cron-detail",
  statusCronDetail: (job: string) => buildQueryPath("/api/status-cron-detail", { job }),
  reserveAttemptHistoryBase: () => "/api/reserve-attempt-history",
  reserveAttemptHistory: (params?: { coin?: string; limit?: number }) =>
    buildQueryPath("/api/reserve-attempt-history", { coin: params?.coin, limit: params?.limit }),
  requestSourceStatsBase: () => "/api/request-source-stats",
  requestSourceStats: (params: { measurementVersion: number; hours?: number; bucketSec?: number; routeLimit?: number; apiKeyLimit?: number }) =>
    buildQueryPath("/api/request-source-stats", {
      measurementVersion: params.measurementVersion,
      hours: params.hours,
      bucketSec: params.bucketSec,
      routeLimit: params.routeLimit,
      apiKeyLimit: params.apiKeyLimit,
    }),
  apiKeys: () => "/api/api-keys",
  apiKeyEmailDeliveries: () => "/api/api-keys/email-deliveries",
  apiKeyEmailDeliveryRevoke: () => "/api/api-keys/email-deliveries/revoke",
  keyPickupRedeem: () => "/api/key-pickup/redeem",
  credentialLifecycleSummary: () => "/api/api-keys/lifecycle-summary",
  apiKeyAuditLog: () => "/api/api-keys/audit-log",
  apiKeyUpdate: (id: number) => DYNAMIC_API_PATHS.apiKeyUpdate.build({ id }),
  apiKeyDeactivate: (id: number) => DYNAMIC_API_PATHS.apiKeyDeactivate.build({ id }),
  apiKeyRotate: (id: number) => DYNAMIC_API_PATHS.apiKeyRotate.build({ id }),
  triggerDigest: () => "/api/trigger-digest",
  triggerYieldCoverageAudit: () => "/api/trigger-yield-coverage-audit",
  adminActionLog: () => "/api/admin-action-log",
  resetBlacklistSync: () => "/api/reset-blacklist-sync",
  debugSyncState: () => "/api/debug-sync-state",
  rpcProviderTrial: () => "/api/rpc-provider-trial",
  remediateBlacklistAmountGaps: () => "/api/remediate-blacklist-amount-gaps",
  backfillDews: () => "/api/backfill-dews",
  adminTelegramBroadcast: () => "/api/admin-telegram-broadcast",
} as const;
