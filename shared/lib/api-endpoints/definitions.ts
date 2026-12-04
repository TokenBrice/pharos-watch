import type { ApiKeyPlan } from "@pharos/contracts/api-keys";
import { API_PATHS, DYNAMIC_API_PATHS } from "./paths";

export type EndpointMethod = "GET" | "HEAD" | "POST";
export type EndpointProbeGroup = "public" | "admin" | "manual";
export type EndpointPublicApiAccess = "protected" | "optional" | "exempt" | "site-only";
export type EndpointSiteDataAccess = "allowed" | "denied";
export type EndpointDependency =
  | "apiKeyHashPepper"
  | "cloudflareD1StatusConfig"
  | "chainRpcs"
  | "feedbackEnv"
  | "coingeckoApiKey"
  | "dwellirBudgetEnv"
  | "donorKeyClaimRateLimit"
  | "keyPickupRateLimit"
  | "emailSender"
  | "workerStatusConfig"
  | "workerVersion"
  | "telegram";

export type StatusPageActionGroup = "recovery" | "audit" | "communications";

export type StatusPageActionKind = "inspect" | "backfill" | "repair" | "reset" | "communication";
export type StatusPageActionRisk = "read-only" | "low" | "moderate" | "high";
export type StatusPageActionResultMode = "immediate" | "queued" | "continuation";
export type StatusPageActionAuditMode = "canonical" | "handler";
export type StatusPageActionRunbookPath =
  | "docs/runbooks/blacklist-sync.md"
  | "docs/data-flow-map.md"
  | "docs/depeg-detection.md"
  | "docs/dews.md"
  | "docs/mint-burn-flows.md"
  | "docs/pricing-pipeline.md"
  | "docs/stability-index.md"
  | "docs/supply-snapshot.md"
  | "docs/yield-intelligence.md";

export type StatusPageActionScope =
  | {
      type: "global" | "automatic";
      label: string;
    }
  | {
      type: "asset-or-batch";
      assetIdentifier: "stablecoin-id" | "symbol";
      assetLabel: string;
      assetPlaceholder: string;
      batchLabel: string;
      queryParam: "stablecoin" | "stablecoinId" | "symbol";
    };

export type StatusPageActionDryRun =
  | {
      supported: false;
      default: false;
      liveSupported: true;
    }
  | {
      supported: true;
      default: true;
      /** False when the endpoint supports live mode but this generic control cannot satisfy its extra execution fence. */
      liveSupported: boolean;
      queryParam: "dry-run" | "dryRun";
      dryRunMethod?: EndpointMethod;
      liveMethod?: EndpointMethod;
    };

interface EndpointStatusPageActionConfig {
  label: string;
  confirm: string;
  destructive?: boolean;
  method: EndpointMethod;
  path?: string;
  /** UI grouping in the admin actions panel. Defaults to "recovery" when omitted. */
  group?: StatusPageActionGroup;
  kind: StatusPageActionKind;
  risk: StatusPageActionRisk;
  scope: StatusPageActionScope;
  dryRun: StatusPageActionDryRun;
  expectedDuration: string;
  preconditions: readonly string[];
  blockedBy: readonly string[];
  resultMode: StatusPageActionResultMode;
  /** Canonical router audit is the default. Use handler only when the handler writes one richer audit row itself. */
  auditMode?: StatusPageActionAuditMode;
  rollback?: string;
  runbookPath?: StatusPageActionRunbookPath;
}

export interface EndpointDefinition {
  key: string;
  path: string;
  methods: readonly EndpointMethod[];
  adminRequired: boolean;
  mutatingAdmin: boolean;
  cacheBypass: boolean;
  publicApiAccess: EndpointPublicApiAccess;
  siteDataAccess: EndpointSiteDataAccess;
  /** Standard-key plans entitled to call this protected route; omitted or empty admits all authenticated keys. */
  requiredKeyPlans?: readonly ApiKeyPlan[];
  strictContract?: boolean;
  probeGroup?: EndpointProbeGroup;
  probePath?: string;
  /**
   * True when the edge-cache identity may ignore URL query parameters because
   * the route handler does not consume them. Query-bearing routes must leave
   * this unset so meaningful dimensions stay in the cache key.
   */
  cacheKeyIgnoresQuery?: boolean;
  /**
   * Query parameters that participate in the edge-cache identity. The handler
   * must read only these names; repeated or unknown parameters are ignored.
   */
  cacheKeyQueryParams?: readonly string[];
  /** Optional Pages ops-admin proxy timeout override for slow admin endpoints. */
  opsProxyTimeoutMs?: number;
  probeSemanticKind?: "health" | "status";
  statusPageAction?: EndpointStatusPageActionConfig;
  /** Worker-only dependency hydration hints consumed by the route registry/context builder. */
  routeDependencies?: readonly EndpointDependency[];
}

type BaseEndpointDefinition = Omit<EndpointDefinition, "publicApiAccess" | "siteDataAccess"> & {
  publicApiAccess?: EndpointPublicApiAccess;
  siteDataAccess?: EndpointSiteDataAccess;
};

type EndpointDefinitionFactoryInput<Key extends string = string> = Omit<
  BaseEndpointDefinition,
  "key" | "methods" | "adminRequired" | "mutatingAdmin" | "cacheBypass" | "publicApiAccess" | "siteDataAccess"
> & {
  key: Key;
  cacheBypass?: boolean;
  publicApiAccess?: EndpointPublicApiAccess;
  siteDataAccess?: EndpointSiteDataAccess;
};

interface EndpointDefinitionPolicy<
  Methods extends readonly EndpointMethod[],
  AdminRequired extends boolean,
  MutatingAdmin extends boolean,
  CacheBypass extends boolean,
> {
  methods: Methods;
  adminRequired: AdminRequired;
  mutatingAdmin: MutatingAdmin;
  cacheBypass: CacheBypass;
  publicApiAccess?: EndpointPublicApiAccess;
  siteDataAccess?: EndpointSiteDataAccess;
}

type PolicyDefault<Policy, Key extends "publicApiAccess" | "siteDataAccess"> =
  Policy extends Record<Key, infer Value> ? { readonly [Property in Key]: Value } : unknown;

type PolicyEndpointDefinition<
  T extends EndpointDefinitionFactoryInput,
  Policy extends EndpointDefinitionPolicy<readonly EndpointMethod[], boolean, boolean, boolean>,
> = T & {
  readonly methods: Policy["methods"];
  readonly adminRequired: Policy["adminRequired"];
  readonly mutatingAdmin: Policy["mutatingAdmin"];
  readonly cacheBypass: T["cacheBypass"] extends boolean ? T["cacheBypass"] : Policy["cacheBypass"];
} & PolicyDefault<Policy, "publicApiAccess"> & PolicyDefault<Policy, "siteDataAccess">;

const PUBLIC_GET_POLICY = {
  methods: ["GET"],
  adminRequired: false,
  mutatingAdmin: false,
  cacheBypass: false,
} as const satisfies EndpointDefinitionPolicy<readonly ["GET"], false, false, false>;

const PUBLIC_POST_EXEMPT_POLICY = {
  methods: ["POST"],
  adminRequired: false,
  mutatingAdmin: false,
  cacheBypass: true,
  publicApiAccess: "exempt",
  siteDataAccess: "denied",
} as const satisfies EndpointDefinitionPolicy<readonly ["POST"], false, false, true>;

const PUBLIC_POST_OPTIONAL_POLICY = {
  methods: ["POST"],
  adminRequired: false,
  mutatingAdmin: false,
  cacheBypass: true,
  publicApiAccess: "optional",
  siteDataAccess: "denied",
} as const satisfies EndpointDefinitionPolicy<readonly ["POST"], false, false, true>;

const ADMIN_GET_POLICY = {
  methods: ["GET"],
  adminRequired: true,
  mutatingAdmin: false,
  cacheBypass: true,
} as const satisfies EndpointDefinitionPolicy<readonly ["GET"], true, false, true>;

const ADMIN_MUTATION_POLICY = {
  methods: ["POST"],
  adminRequired: true,
  mutatingAdmin: true,
  cacheBypass: true,
} as const satisfies EndpointDefinitionPolicy<readonly ["POST"], true, true, true>;

const ADMIN_DUAL_MODE_MUTATION_POLICY = {
  methods: ["GET", "POST"],
  adminRequired: true,
  mutatingAdmin: true,
  cacheBypass: true,
} as const satisfies EndpointDefinitionPolicy<readonly ["GET", "POST"], true, true, true>;

function defineEndpoint<
  const T extends EndpointDefinitionFactoryInput,
  const Policy extends EndpointDefinitionPolicy<readonly EndpointMethod[], boolean, boolean, boolean>,
>(definition: T, policy: Policy): PolicyEndpointDefinition<T, Policy> {
  return {
    cacheBypass: policy.cacheBypass,
    ...(policy.publicApiAccess ? { publicApiAccess: policy.publicApiAccess } : {}),
    ...(policy.siteDataAccess ? { siteDataAccess: policy.siteDataAccess } : {}),
    ...definition,
    methods: policy.methods,
    adminRequired: policy.adminRequired,
    mutatingAdmin: policy.mutatingAdmin,
  } as PolicyEndpointDefinition<T, Policy>;
}

function publicGet<const T extends EndpointDefinitionFactoryInput>(definition: T) {
  return defineEndpoint(definition, PUBLIC_GET_POLICY);
}

function publicPostExempt<const T extends EndpointDefinitionFactoryInput>(definition: T) {
  return defineEndpoint(definition, PUBLIC_POST_EXEMPT_POLICY);
}

function publicPostOptional<const T extends EndpointDefinitionFactoryInput>(definition: T) {
  return defineEndpoint(definition, PUBLIC_POST_OPTIONAL_POLICY);
}

function adminGet<const T extends EndpointDefinitionFactoryInput>(definition: T) {
  return defineEndpoint(definition, ADMIN_GET_POLICY);
}

function adminMutation<const T extends EndpointDefinitionFactoryInput>(definition: T) {
  return defineEndpoint(definition, ADMIN_MUTATION_POLICY);
}

type StatusActionDefault = "group" | "dryRun" | "preconditions" | "blockedBy" | "resultMode";
type StatusActionFactoryInput = Omit<EndpointStatusPageActionConfig, "method" | StatusActionDefault> &
  Partial<Pick<EndpointStatusPageActionConfig, StatusActionDefault>>;

function defineStatusAction(
  method: EndpointMethod,
  action: StatusActionFactoryInput,
): EndpointStatusPageActionConfig {
  const { label, confirm, destructive, path, group, kind, risk, scope, dryRun = NO_DRY_RUN,
    expectedDuration, preconditions = [], blockedBy = [], resultMode = "immediate", ...details } = action;
  return {
    label,
    confirm,
    ...(destructive === undefined ? {} : { destructive }),
    method,
    ...(path === undefined ? {} : { path }),
    ...(group === undefined ? {} : { group }),
    kind, risk, scope, dryRun, expectedDuration, preconditions, blockedBy, resultMode,
    ...details,
  };
}

function adminAction<const T extends EndpointDefinitionFactoryInput>(
  definition: T,
  action: StatusActionFactoryInput,
) {
  return adminMutation({
    ...definition,
    probeGroup: definition.probeGroup ?? "manual",
    statusPageAction: defineStatusAction("POST", action),
  });
}

function adminDualModeMutation<const T extends EndpointDefinitionFactoryInput>(definition: T) {
  return defineEndpoint(definition, ADMIN_DUAL_MODE_MUTATION_POLICY);
}

export interface StatusPageAction {
  label: string;
  path: string;
  confirm: string;
  destructive: boolean;
  method: EndpointMethod;
  /** Compatibility projection for callers that only need to know whether an asset filter exists. */
  acceptsStablecoinFilter: boolean;
  group: StatusPageActionGroup;
  kind: StatusPageActionKind;
  risk: StatusPageActionRisk;
  scope: StatusPageActionScope;
  dryRun: StatusPageActionDryRun;
  expectedDuration: string;
  preconditions: readonly string[];
  blockedBy: readonly string[];
  resultMode: StatusPageActionResultMode;
  rollback?: string;
  runbookPath?: StatusPageActionRunbookPath;
}

export interface EndpointMethodValidationError {
  message: string;
  allowedMethods: readonly EndpointMethod[];
}

export type DynamicAdminEndpointMatch = {
  key: "api-key-update" | "api-key-deactivate" | "api-key-rotate";
  path: string;
  apiKeyId: number;
  methods: readonly EndpointMethod[];
};

const NO_DRY_RUN: StatusPageActionDryRun = {
  supported: false,
  default: false,
  liveSupported: true,
};

const CAMEL_CASE_DRY_RUN: StatusPageActionDryRun = {
  supported: true, default: true, liveSupported: true, queryParam: "dryRun",
};

function globalActionScope(label: string): StatusPageActionScope {
  return { type: "global", label };
}

function stablecoinScope(
  overrides: Pick<Extract<StatusPageActionScope, { type: "asset-or-batch" }>, "batchLabel"> &
    Partial<Omit<Extract<StatusPageActionScope, { type: "asset-or-batch" }>, "type" | "batchLabel">>,
): StatusPageActionScope {
  const { batchLabel, ...rest } = overrides;
  return {
    type: "asset-or-batch",
    assetIdentifier: "stablecoin-id",
    assetLabel: "Stablecoin ID",
    assetPlaceholder: "e.g. usdc-circle",
    batchLabel,
    queryParam: "stablecoin",
    ...rest,
  };
}

const BASE_ENDPOINT_DEFINITIONS = [
  publicGet({
    key: "stablecoins",
    path: API_PATHS.stablecoins(),
    cacheKeyIgnoresQuery: true,
    strictContract: true,
    probeGroup: "public",
  }),
  publicGet({
    // Dynamic shape; runtime routing is registered via DYNAMIC_ENDPOINT_DESCRIPTORS.
    key: "stablecoin-detail",
    path: DYNAMIC_API_PATHS.stablecoinDetail.template,
    routeDependencies: ["coingeckoApiKey"],
    probeGroup: "public",
    // Probe a smaller detail canary than USDT to avoid oversized-history false negatives.
    probePath: API_PATHS.stablecoinDetail("pyusd-paypal"),
    // The handler consumes only the path parameter; unknown query parameters
    // must not create fresh provider-refresh cache keys.
    cacheKeyIgnoresQuery: true,
  }),
  publicGet({
    key: "stablecoin-live-summary",
    path: DYNAMIC_API_PATHS.stablecoinLiveSummary.template,
    routeDependencies: ["coingeckoApiKey"],
    publicApiAccess: "site-only",
    strictContract: true,
    cacheKeyIgnoresQuery: true,
  }),
  publicGet({
    key: "stablecoin-detail-snapshot-inputs",
    path: "/api/stablecoin-detail-snapshot-inputs",
    siteDataAccess: "denied",
    cacheBypass: true,
    publicApiAccess: "site-only",
  }),
  publicGet({
    // Dynamic shape; runtime routing is registered via DYNAMIC_ENDPOINT_DESCRIPTORS.
    key: "stablecoin-summary",
    path: DYNAMIC_API_PATHS.stablecoinSummary.template,
    cacheKeyIgnoresQuery: true,
    probeGroup: "public",
    probePath: API_PATHS.stablecoinSummary("usdt-tether"),
  }),
  publicGet({
    // Dynamic shape; runtime routing is registered via DYNAMIC_ENDPOINT_DESCRIPTORS.
    key: "stablecoin-reserves",
    path: DYNAMIC_API_PATHS.stablecoinReserves.template,
    cacheKeyIgnoresQuery: true,
    probeGroup: "public",
    probePath: API_PATHS.stablecoinReserves("iusd-infinifi"),
  }),
  publicGet({
    key: "stablecoin-charts",
    path: API_PATHS.stablecoinCharts(),
    cacheKeyIgnoresQuery: true,
    probeGroup: "public",
  }),
  publicGet({
    key: "homepage-snapshot",
    path: API_PATHS.homepageSnapshot(),
    cacheKeyIgnoresQuery: true,
    publicApiAccess: "site-only",
    strictContract: true,
  }),
  publicGet({
    key: "homepage-history",
    path: API_PATHS.homepageHistory(),
    cacheKeyIgnoresQuery: true,
    publicApiAccess: "site-only",
    strictContract: true,
  }),
  publicGet({
    key: "peg-summary",
    path: API_PATHS.pegSummary(),
    cacheKeyIgnoresQuery: true,
    strictContract: true,
    probeGroup: "public",
  }),
  publicGet({
    key: "health",
    path: API_PATHS.health(),
    cacheKeyIgnoresQuery: true,
    publicApiAccess: "exempt",
    probeGroup: "public",
    probeSemanticKind: "health",
  }),
  publicGet({
    key: "public-status-history",
    path: API_PATHS.publicStatusHistory(),
    probeGroup: "public",
    // The handler reads only these two names; keep junk parameters out of the
    // cache identity so each one cannot force a fresh public-health assessment.
    cacheKeyQueryParams: ["limit", "window"],
  }),
  publicGet({
    key: "blacklist",
    path: API_PATHS.blacklist(),
    strictContract: true,
    probeGroup: "public",
    cacheKeyQueryParams: ["stablecoin", "chain", "chainId", "eventType", "q", "sortBy", "sortDirection", "limit", "offset", "includeTotal", "cursor"],
  }),
  publicGet({
    key: "blacklist-summary",
    path: API_PATHS.blacklistSummary(),
    cacheKeyIgnoresQuery: true,
    strictContract: true,
    probeGroup: "public",
  }),
  publicGet({
    key: "depeg-events",
    path: API_PATHS.depegEvents(),
    cacheKeyQueryParams: ["stablecoin", "limit", "offset", "cursor", "active", "includeTotal", "ledgerGeneration", "includePending"],
    strictContract: true,
    probeGroup: "public",
  }),
  publicGet({
    key: "events",
    path: API_PATHS.events(),
    strictContract: true,
    probeGroup: "public",
    cacheKeyQueryParams: ["event", "type", "class", "severityFloor", "since", "until", "limit", "includeTotal", "cursor", "coin", "pegCurrency", "chain", "q"],
  }),
  publicGet({
    key: "usds-status",
    path: API_PATHS.usdsStatus(),
    cacheKeyIgnoresQuery: true,
    probeGroup: "public",
  }),
  publicGet({
    key: "dex-liquidity",
    path: API_PATHS.dexLiquidity(),
    cacheKeyIgnoresQuery: true,
    strictContract: true,
    probeGroup: "public",
  }),
  publicGet({
    key: "dex-liquidity-coin",
    path: API_PATHS.dexLiquidityCoin(),
    publicApiAccess: "site-only",
    strictContract: true,
    cacheKeyQueryParams: ["stablecoin"],
  }),
  publicGet({
    key: "dex-liquidity-table",
    path: API_PATHS.dexLiquidityTable(),
    publicApiAccess: "site-only",
    cacheKeyIgnoresQuery: true,
    strictContract: true,
  }),
  publicGet({
    key: "dex-liquidity-history",
    path: API_PATHS.dexLiquidityHistoryBase(),
    probeGroup: "public",
    probePath: API_PATHS.dexLiquidityHistoryProbe("usdt-tether"),
    // Multi-megabyte executable-route evidence stays on the keyed public API;
    // the frontend reads the evidence-free chart-history route instead.
    siteDataAccess: "denied",
    cacheKeyQueryParams: ["stablecoin", "days"],
  }),
  publicGet({
    key: "dex-liquidity-chart-history",
    path: API_PATHS.dexLiquidityChartHistoryBase(),
    publicApiAccess: "site-only",
    strictContract: true,
    cacheKeyQueryParams: ["stablecoin", "days"],
  }),
  publicGet({
    key: "supply-history",
    path: API_PATHS.supplyHistoryBase(),
    probeGroup: "public",
    probePath: API_PATHS.supplyHistory("usdt-tether"),
    cacheKeyQueryParams: ["stablecoin", "days", "range"],
  }),
  publicGet({
    key: "daily-digest",
    path: API_PATHS.dailyDigest(),
    cacheKeyIgnoresQuery: true,
    probeGroup: "public",
  }),
  publicGet({
    key: "digest-archive",
    path: API_PATHS.digestArchive(),
    probeGroup: "public",
    cacheKeyQueryParams: ["history", "cursor"],
  }),
  publicGet({
    key: "digest-promo",
    path: API_PATHS.digestPromo(),
    publicApiAccess: "site-only",
    cacheKeyIgnoresQuery: true,
    strictContract: true,
  }),
  publicGet({
    key: "digest-snapshot",
    path: API_PATHS.digestSnapshotBase(),
    // Requires a date-specific snapshot that is not stable enough for a generic canary probe.
    cacheKeyQueryParams: ["date"],
  }),
  publicGet({
    key: "snapshots-index",
    path: API_PATHS.snapshotsIndex(),
    probeGroup: "public",
    cacheKeyQueryParams: ["cursor", "limit"],
  }),
  publicGet({
    // Dynamic shape; runtime routing is registered via DYNAMIC_ENDPOINT_DESCRIPTORS.
    // Keep this out of public probes because valid dates come from /api/snapshots/index.
    key: "snapshot-day",
    path: DYNAMIC_API_PATHS.snapshotDay.template,
    cacheKeyIgnoresQuery: true,
  }),
  publicGet({
    // Dynamic shape; runtime routing is registered via DYNAMIC_ENDPOINT_DESCRIPTORS.
    // Keep this out of public probes because valid dates come from /api/snapshots/index.
    key: "snapshot-coin",
    path: DYNAMIC_API_PATHS.snapshotCoin.template,
    cacheKeyIgnoresQuery: true,
  }),
  publicGet({
    key: "yield-rankings",
    path: API_PATHS.yieldRankings(),
    probeGroup: "public",
    cacheKeyQueryParams: ["projection"],
  }),
  publicGet({
    key: "yield-rankings-coin",
    path: API_PATHS.yieldRankingsCoin(),
    publicApiAccess: "site-only",
    strictContract: true,
    cacheKeyQueryParams: ["stablecoin"],
  }),
  publicGet({
    key: "yield-adapter-manifest",
    path: API_PATHS.yieldAdapterManifest(),
    cacheKeyIgnoresQuery: true,
    probeGroup: "public",
  }),
  publicGet({
    key: "yield-history",
    path: API_PATHS.yieldHistoryBase(),
    probeGroup: "public",
    probePath: API_PATHS.yieldHistoryProbe("usdt-tether"),
    cacheKeyQueryParams: ["stablecoin", "days", "mode", "sourceKey"],
  }),
  publicGet({
    key: "safety-score-history",
    path: API_PATHS.safetyScoreHistoryBase(),
    probeGroup: "public",
    probePath: API_PATHS.safetyScoreHistoryProbe("usdt-tether"),
    cacheKeyQueryParams: ["stablecoin", "days"],
  }),
  publicGet({
    key: "safety-score-history-v2",
    path: API_PATHS.safetyScoreHistoryV2Base(),
    probeGroup: "public",
    probePath: API_PATHS.safetyScoreHistoryV2("usdt-tether"),
    cacheKeyQueryParams: ["stablecoin", "days"],
  }),
  publicGet({
    key: "stability-index",
    path: API_PATHS.stabilityIndex(),
    strictContract: true,
    probeGroup: "public",
    cacheKeyQueryParams: ["detail", "days"],
  }),
  publicGet({
    key: "report-cards-v9",
    path: API_PATHS.reportCardsV9(),
    cacheBypass: true,
    strictContract: true,
    probeGroup: "public",
  }),
  publicGet({
    key: "report-cards-v9-table",
    path: API_PATHS.reportCardsV9Table(),
    publicApiAccess: "site-only",
    cacheBypass: true,
    strictContract: true,
  }),
  publicGet({
    key: "report-cards-v9-detail",
    path: API_PATHS.reportCardsV9Detail(),
    cacheBypass: true,
    strictContract: true,
    probeGroup: "public",
    probePath: API_PATHS.reportCardsV9Detail("usdt-tether"),
  }),
  // Free lane: grade-only projection of the V9 publication, no X-API-Key.
  publicGet({
    key: "safety-grades",
    path: API_PATHS.safetyGrades(),
    cacheKeyIgnoresQuery: true,
    publicApiAccess: "exempt",
    probeGroup: "public",
  }),
  publicGet({
    key: "dependency-graph-v1",
    path: API_PATHS.dependencyGraph(),
    cacheKeyIgnoresQuery: true,
    publicApiAccess: "exempt",
    strictContract: true,
    probeGroup: "public",
  }),
  publicGet({
    key: "dependency-scenarios",
    path: API_PATHS.dependencyScenarios(),
    cacheKeyIgnoresQuery: true,
    cacheBypass: true,
    publicApiAccess: "exempt",
    strictContract: true,
    probeGroup: "public",
    routeDependencies: ["workerVersion"],
  }),
  publicGet({
    key: "compliance",
    path: API_PATHS.compliance(),
    requiredKeyPlans: ["commercial", "institutional"],
    siteDataAccess: "denied",
    cacheKeyQueryParams: ["regime", "micaStatus", "geniusStatus", "tokenType", "peg", "includePreLaunch"],
    probeGroup: "public",
  }),
  publicGet({
    // Dynamic shape; runtime routing is registered via DYNAMIC_ENDPOINT_DESCRIPTORS.
    key: "compliance-coin",
    path: DYNAMIC_API_PATHS.complianceCoin.template,
    requiredKeyPlans: ["commercial", "institutional"],
    siteDataAccess: "denied",
    cacheKeyIgnoresQuery: true,
    probeGroup: "public",
    probePath: API_PATHS.complianceCoin("usdc-circle"),
  }),
  publicGet({
    key: "resolve",
    path: API_PATHS.resolve(),
    siteDataAccess: "denied",
    cacheKeyQueryParams: ["chain", "address", "id", "geckoId", "contracts"],
    probeGroup: "public",
    probePath: API_PATHS.resolve({
      chain: "ethereum",
      address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    }),
  }),
  publicGet({
    key: "risk-check",
    path: API_PATHS.riskCheck(),
    requiredKeyPlans: ["commercial", "institutional"],
    siteDataAccess: "denied",
    cacheKeyQueryParams: ["ids", "contracts"],
    probeGroup: "public",
    probePath: API_PATHS.riskCheck({ ids: ["usdc-circle", "usdt-tether"] }),
  }),
  publicPostOptional({
    key: "mcp",
    path: API_PATHS.mcp(),
  }),
  publicGet({
    key: "depeg-resolver",
    path: API_PATHS.depegResolver(),
    cacheKeyIgnoresQuery: true,
    strictContract: true,
    probeGroup: "public",
  }),
  publicGet({
    key: "depeg-resolver-review",
    path: API_PATHS.depegResolverReview(),
    cacheKeyIgnoresQuery: true,
    strictContract: true,
    probeGroup: "public",
  }),
  publicGet({
    key: "redemption-backstops",
    path: API_PATHS.redemptionBackstops(),
    cacheKeyIgnoresQuery: true,
    strictContract: true,
    probeGroup: "public",
  }),
  publicGet({
    key: "redemption-backstop-coin",
    path: API_PATHS.redemptionBackstopCoin(),
    publicApiAccess: "site-only",
    strictContract: true,
    cacheKeyQueryParams: ["stablecoin"],
  }),
  publicGet({
    key: "mint-burn-flows",
    path: API_PATHS.mintBurnFlowsBase(),
    strictContract: true,
    probeGroup: "public",
    cacheKeyQueryParams: ["stablecoin", "hours"],
  }),
  publicGet({
    key: "mint-burn-events",
    path: API_PATHS.mintBurnEventsBase(),
    probeGroup: "public",
    probePath: API_PATHS.mintBurnEvents({ stablecoin: "usdt-tether" }),
    cacheKeyQueryParams: ["stablecoin", "direction", "chain", "burnType", "scope", "minAmount", "limit", "offset", "includeTotal", "cursor"],
  }),
  publicGet({
    key: "stress-signals",
    path: API_PATHS.stressSignalsBase(),
    strictContract: true,
    probeGroup: "public",
    cacheKeyQueryParams: ["stablecoin", "days"],
  }),
  publicGet({
    key: "chains",
    path: API_PATHS.chains(),
    probeGroup: "public",
    cacheKeyQueryParams: ["chain"],
  }),
  publicGet({
    key: "non-usd-share",
    path: API_PATHS.nonUsdShareBase(),
    probeGroup: "public",
    probePath: API_PATHS.nonUsdShare(90),
    cacheKeyQueryParams: ["days"],
  }),
  publicGet({
    key: "telegram-pulse",
    path: API_PATHS.telegramPulse(),
    cacheKeyIgnoresQuery: true,
    probeGroup: "public",
  }),
  publicPostExempt({
    key: "telegram-mini-app-session",
    path: API_PATHS.telegramMiniAppSession(),
    routeDependencies: ["telegram"],
  }),
  publicPostExempt({
    key: "telegram-mini-app-mutation",
    path: API_PATHS.telegramMiniAppMutation(),
    routeDependencies: ["telegram"],
  }),
  publicPostExempt({
    key: "feedback",
    path: API_PATHS.feedback(),
    routeDependencies: ["feedbackEnv"],
  }),
  // Wallet-signed supporter key claim (SIWE). Exempt from X-API-Key; the
  // Cloudflare ratelimit binding runs before the body is read.
  publicPostExempt({
    key: "donor-key-claim",
    path: API_PATHS.donorKeyClaims(),
    routeDependencies: ["apiKeyHashPepper", "donorKeyClaimRateLimit"],
  }),
  publicPostExempt({
    key: "key-pickup-redeem",
    path: API_PATHS.keyPickupRedeem(),
    routeDependencies: ["apiKeyHashPepper", "keyPickupRateLimit", "emailSender"],
  }),
  publicPostExempt({
    key: "telegram-webhook",
    path: API_PATHS.telegramWebhook(),
    routeDependencies: ["telegram"],
  }),

  adminGet({
    key: "status",
    path: API_PATHS.status(),
    routeDependencies: ["coingeckoApiKey", "cloudflareD1StatusConfig", "workerStatusConfig"],
    probeGroup: "admin",
    opsProxyTimeoutMs: 20_000,
    probeSemanticKind: "status",
  }),
  adminGet({
    key: "status-history",
    path: API_PATHS.statusHistoryBase(),
    probeGroup: "admin",
    probePath: API_PATHS.statusHistory({ limit: 10 }),
    opsProxyTimeoutMs: 20_000,
  }),
  // Per-job cron detail (full run/progress metadata) opened from the workbench;
  // the default /api/status serves only the per-job summary.
  adminGet({
    key: "status-cron-detail",
    path: API_PATHS.statusCronDetailBase(),
    opsProxyTimeoutMs: 20_000,
  }),
  adminGet({
    key: "reserve-attempt-history",
    path: API_PATHS.reserveAttemptHistoryBase(),
    probeGroup: "admin",
    probePath: API_PATHS.reserveAttemptHistory({ coin: "usdc-circle", limit: 10 }),
  }),
  adminGet({
    key: "request-source-stats",
    path: API_PATHS.requestSourceStatsBase(),
  }),
  {
    // GET lists keys; POST creates a key. No factory matches because the admin
    // mutation gate is enforced inside the route handler: this endpoint
    // intentionally supports both read and write operations on the same path.
    key: "api-keys",
    path: API_PATHS.apiKeys(),
    methods: ["GET", "POST"],
    adminRequired: true,
    mutatingAdmin: false,
    cacheBypass: true,
    routeDependencies: ["apiKeyHashPepper"],
  },
  {
    key: "api-key-email-deliveries",
    path: API_PATHS.apiKeyEmailDeliveries(),
    methods: ["GET", "POST"],
    adminRequired: true,
    mutatingAdmin: false,
    cacheBypass: true,
    opsProxyTimeoutMs: 20_000,
    routeDependencies: ["apiKeyHashPepper", "emailSender"],
  },
  adminMutation({
    key: "api-key-email-delivery-revoke",
    path: API_PATHS.apiKeyEmailDeliveryRevoke(),
    routeDependencies: [],
  }),
  adminGet({
    key: "credential-lifecycle-summary",
    path: API_PATHS.credentialLifecycleSummary(),
  }),
  adminGet({
    key: "api-key-audit-log",
    path: API_PATHS.apiKeyAuditLog(),
  }),
  adminGet({
    key: "admin-action-log",
    path: API_PATHS.adminActionLog(),
  }),
  // Operator-only trial diagnostic. Deliberately not in the "admin" probe group:
  // the status self-check builds route contexts without hydrating dependencies,
  // and this handler requires the hydrated Dwellir env subset.
  adminGet({
    key: "rpc-provider-trial",
    path: API_PATHS.rpcProviderTrial(),
    routeDependencies: ["dwellirBudgetEnv"],
  }),
  adminAction({
    key: "trigger-digest",
    path: API_PATHS.triggerDigest(),
  }, {
      label: "Trigger Digest",
      confirm: "Trigger daily digest? Bypasses 1h dedup window.",
      group: "communications",
      kind: "communication",
      risk: "moderate",
      scope: globalActionScope("All digest recipients"),
      expectedDuration: "Queued; starts within 5 minutes",
      preconditions: ["Review current digest state and downstream delivery health."],
      resultMode: "queued",
      rollback: "No automatic recall is available after downstream delivery begins.",
  }),
  adminAction({
    key: "trigger-yield-coverage-audit",
    path: API_PATHS.triggerYieldCoverageAudit(),
    opsProxyTimeoutMs: 330_000,
    routeDependencies: ["chainRpcs"],
  }, {
      label: "Run Yield Coverage Audit",
      confirm: "Recompute the yield coverage audit using current configuration and cached inputs?",
      group: "audit",
      kind: "repair",
      risk: "low",
      scope: globalActionScope("Yield coverage audit cache"),
      expectedDuration: "Synchronous; keep the connection open until completion",
      preconditions: ["Deploy reviewed yield configuration first and verify yield rankings are available."],
      resultMode: "immediate",
      rollback: "No automatic rollback; the next audit replaces this report.",
      runbookPath: "docs/yield-intelligence.md",
  }),
  adminAction({
    key: "reset-blacklist-sync",
    path: API_PATHS.resetBlacklistSync(),
  }, {
      label: "Reset Blacklist Sync",
      confirm: "Reset blacklist sync? Rolls back EVM 50k blocks, Tron 7 days.",
      destructive: true,
      kind: "reset",
      risk: "high",
      scope: globalActionScope("All blacklist sync configurations"),
      expectedDuration: "Seconds; replay continues on scheduled syncs",
      preconditions: ["Use only when blacklist cursors require a controlled replay."],
      rollback: "No direct rollback; later syncs advance the rewound cursors.",
      runbookPath: "docs/runbooks/blacklist-sync.md",
  }),
  adminGet({
    key: "debug-sync-state",
    path: API_PATHS.debugSyncState(),
    probeGroup: "admin",
    statusPageAction: {
      label: "Debug Sync State",
      confirm: "Fetch sync state debug dump?",
      method: "GET",
      group: "audit",
      kind: "inspect",
      risk: "read-only",
      scope: globalActionScope("Blacklist sync state"),
      dryRun: NO_DRY_RUN,
      expectedDuration: "Seconds",
      preconditions: [],
      blockedBy: [],
      resultMode: "immediate",
      runbookPath: "docs/runbooks/blacklist-sync.md",
    },
  }),
  adminAction({
    key: "remediate-blacklist-amount-gaps",
    path: API_PATHS.remediateBlacklistAmountGaps(),
    routeDependencies: ["chainRpcs"],
  }, {
      label: "Remediate Blacklist Gaps",
      confirm: "Run targeted blacklist amount-gap remediation? Prefer dry-run first.",
      kind: "repair",
      risk: "moderate",
      scope: stablecoinScope({
        assetIdentifier: "symbol",
        assetLabel: "Stablecoin symbol",
        assetPlaceholder: "e.g. USDT",
        batchLabel: "Bounded eligible gap rows",
      }),
      dryRun: CAMEL_CASE_DRY_RUN,
      expectedDuration: "Seconds to minutes; bounded to 200 rows",
      preconditions: ["Review the dry-run candidate and resolution counts before live remediation."],
      blockedBy: ["Live mode requires configured chain RPCs."],
      runbookPath: "docs/runbooks/blacklist-sync.md",
  }),
  adminDualModeMutation({
    key: "backfill-dews",
    path: API_PATHS.backfillDews(),
    probeGroup: "manual",
    statusPageAction: {
      label: "Validate DEWS History",
      confirm: "Run the read-only DEWS historical backtest?",
      method: "GET",
      group: "audit",
      kind: "inspect",
      risk: "read-only",
      scope: globalActionScope("Completed depeg-event history"),
      dryRun: NO_DRY_RUN,
      expectedDuration: "Seconds to minutes",
      preconditions: ["Completed depeg events and historical supply/liquidity inputs must exist."],
      blockedBy: ["The endpoint returns no result when completed depeg history is unavailable."],
      resultMode: "immediate",
      runbookPath: "docs/dews.md",
    },
  }),
  // Operator broadcast. Driven from the admin comms section (its JSON body does
  // not fit the generic `AdminActionButton`), so it carries no `statusPageAction`.
  adminMutation({
    key: "admin-telegram-broadcast",
    path: API_PATHS.adminTelegramBroadcast(),
    routeDependencies: ["telegram"],
    probeGroup: "manual",
  }),
] as const satisfies readonly BaseEndpointDefinition[];

export type EndpointKey = (typeof BASE_ENDPOINT_DEFINITIONS)[number]["key"];
/** Integration artifacts cover every non-admin GET except internal site-only transports. */
export type PublicApiEndpointKey = Exclude<
  Extract<(typeof BASE_ENDPOINT_DEFINITIONS)[number], { adminRequired: false; methods: readonly ["GET"] }>,
  { publicApiAccess: "site-only" }
>["key"];
type AnonymousThrottleLane = "public-api" | "site-api";

/** Anonymous publication limiter membership, including credentialed Pages reads. */
const ANONYMOUS_THROTTLE_LANES: Partial<Record<EndpointKey, readonly AnonymousThrottleLane[]>> = {
  "safety-grades": ["public-api"],
  "dependency-graph-v1": ["public-api"],
  "dependency-scenarios": ["public-api", "site-api"],
  "public-status-history": ["site-api"],
};

export type EndpointDefinitionByKey<K extends EndpointKey> =
  Extract<(typeof BASE_ENDPOINT_DEFINITIONS)[number], { key: K }>
  & Pick<EndpointDefinition, "publicApiAccess" | "siteDataAccess">;
export type EndpointDependenciesForKey<K extends EndpointKey> =
  Extract<(typeof BASE_ENDPOINT_DEFINITIONS)[number], { key: K }> extends {
    routeDependencies: infer Deps extends readonly EndpointDependency[];
  }
    ? Deps
    : readonly [];

function resolveEndpointSiteDataAccess(endpoint: BaseEndpointDefinition): EndpointSiteDataAccess {
  if (endpoint.siteDataAccess) return endpoint.siteDataAccess;
  return !endpoint.adminRequired && endpoint.methods.includes("GET") ? "allowed" : "denied";
}

function resolveEndpointPublicApiAccess(endpoint: BaseEndpointDefinition): EndpointPublicApiAccess {
  return endpoint.publicApiAccess ?? (endpoint.adminRequired ? "exempt" : "protected");
}

export const ENDPOINT_DEFINITIONS: readonly EndpointDefinition[] = BASE_ENDPOINT_DEFINITIONS.map((endpoint) => ({
  ...endpoint,
  publicApiAccess: resolveEndpointPublicApiAccess(endpoint),
  siteDataAccess: resolveEndpointSiteDataAccess(endpoint),
}));

const ENDPOINT_DEFINITION_BY_PATH = new Map<string, EndpointDefinition>(
  ENDPOINT_DEFINITIONS.map((endpoint) => [endpoint.path, endpoint]),
);

const ENDPOINT_DEFINITION_BY_KEY = new Map<EndpointKey, EndpointDefinition>(
  ENDPOINT_DEFINITIONS.map((endpoint) => [endpoint.key as EndpointKey, endpoint] as const),
);

const MUTATING_ADMIN_PATHS = new Set<string>(
  ENDPOINT_DEFINITIONS.filter((endpoint) => endpoint.mutatingAdmin).map((endpoint) => endpoint.path),
);

const CACHE_BYPASS_PATHS = new Set<string>(
  ENDPOINT_DEFINITIONS.filter((endpoint) => endpoint.cacheBypass).map((endpoint) => endpoint.path),
);
const QUERY_FREE_CACHE_KEY_PATHS = new Set<string>(
  ENDPOINT_DEFINITIONS.filter((endpoint) => endpoint.cacheKeyIgnoresQuery).map((endpoint) => endpoint.path),
);

const STRICT_CONTRACT_PATHS = ENDPOINT_DEFINITIONS.filter((endpoint) => endpoint.strictContract).map(
  (endpoint) => endpoint.path,
);

export function isMutatingAdminPath(path: string): boolean {
  return MUTATING_ADMIN_PATHS.has(path);
}

export function isCacheBypassPath(path: string): boolean {
  return CACHE_BYPASS_PATHS.has(path);
}

export function isCacheKeyQueryFreePath(path: string): boolean {
  return QUERY_FREE_CACHE_KEY_PATHS.has(path);
}

export function getEndpointCacheKeyQueryParams(path: string): readonly string[] | null {
  return ENDPOINT_DEFINITION_BY_PATH.get(path)?.cacheKeyQueryParams ?? null;
}

export function getEndpointDefinition(path: string): EndpointDefinition | undefined {
  return ENDPOINT_DEFINITION_BY_PATH.get(path);
}

export function getEndpointDefinitionByKey(key: EndpointKey): EndpointDefinition | undefined {
  return ENDPOINT_DEFINITION_BY_KEY.get(key);
}

export function isAnonymousThrottlePath(path: string, lane: AnonymousThrottleLane): boolean {
  const endpoint = ENDPOINT_DEFINITION_BY_PATH.get(path);
  return endpoint != null && (ANONYMOUS_THROTTLE_LANES[endpoint.key as EndpointKey]?.includes(lane) ?? false);
}

export function getEndpointOpsProxyTimeoutMs(path: string, fallbackMs: number): number {
  return ENDPOINT_DEFINITION_BY_PATH.get(path)?.opsProxyTimeoutMs ?? fallbackMs;
}

/** Pre-computed strict contract paths (module-load-time). */
export const STRICT_CONTRACT_PATHS_LIST = STRICT_CONTRACT_PATHS;
