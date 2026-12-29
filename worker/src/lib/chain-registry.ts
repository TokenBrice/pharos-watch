import { DRPC_NETWORK } from "@shared/lib/drpc";
import { ALCHEMY_RPC_NAMES, CHAIN_META, DRPC_NETWORK_NAMES } from "@shared/types/chain-identity";
import { DWELLIR_CHAINS, dwellirRpcUrl, type DwellirChainEntry } from "@shared/lib/dwellir-chains";
import {
  getPublicRpcUrl,
  getSecondaryFallbackRpcUrl,
} from "./public-rpc-registry";
export {
  CG_CHAIN_MAP,
  DS_CHAIN_MAP,
  GT_CHAIN_MAP,
  GT_ONLY_CHAIN_MAP,
} from "@shared/lib/chains";

/**
 * Unified chain registry — single source of truth for chain name mappings
 * and RPC endpoint resolution.
 */

export type RpcOperator = "alchemy" | "dwellir" | "drpc" | "public";
export type RpcEndpointPosition = "registry" | "supplemental";
/** "archive": any historical block. "recent": latest/safe/finalized tags and near-head only. */
export type RpcStateHistory = DwellirChainEntry["stateHistory"] | "unknown";
export type RpcLogsHistory = DwellirChainEntry["logsHistory"] | "unknown";

export interface RpcEndpoint {
  /** Never contains a key; keys travel as request headers only. */
  readonly url: string;
  readonly operator: RpcOperator;
  readonly keyed: boolean;
  readonly position: RpcEndpointPosition;
  readonly stateHistory: RpcStateHistory;
  readonly logsHistory: RpcLogsHistory;
  /** Maximum inclusive eth_getLogs block span; absence preserves caller defaults. */
  readonly maxLogBlockSpan?: number;
  /** Maximum returned log count per eth_getLogs request before provider truncation. */
  readonly maxLogResults?: number;
  readonly finalizedTagUnsupported?: boolean;
  /** Send JSON-RPC calls as sequential single objects, never batch arrays. */
  readonly noBatch?: boolean;
  /** ISO date of the capability probe (Dwellir entries). */
  readonly verifiedAt?: string;
  /** Operational rollback: exclude this Dwellir route from production selection. */
  readonly routingDisabled?: boolean;
}

export interface ChainRpcConfig {
  chainId: string;
  chainName: string;
  type: "evm" | "tron" | "other";
  /** Ordered registry endpoints (including admitted promotions), then supplemental endpoints. */
  endpoints: readonly RpcEndpoint[];
  explorerUrl: string;
  /** Invocation-local telemetry; called only after a physical EVM request is admitted. */
  onRpcRequest?: (request: { providerOrigin: string; method: string; rpcCalls: number; signal?: AbortSignal }) => void;
}

function rpcConfig(chainId: string, type: ChainRpcConfig["type"], endpoints: readonly RpcEndpoint[]): ChainRpcConfig {
  const meta = CHAIN_META[chainId]!;
  return { chainId, chainName: meta.name, type, endpoints, explorerUrl: meta.explorerUrl };
}

export interface BuildChainRpcsOptions {
  dwellirApiKey?: string | null;
  dwellirRoutingDisabledChains?: ReadonlySet<string>;
}

/** Alchemy chain slugs for their JSON-RPC endpoints */
export const ALCHEMY_CHAINS: Record<string, string> = {
  ethereum: ALCHEMY_RPC_NAMES.ethereum,
  arbitrum: ALCHEMY_RPC_NAMES.arbitrum,
  base: ALCHEMY_RPC_NAMES.base,
  optimism: ALCHEMY_RPC_NAMES.optimism,
  polygon: ALCHEMY_RPC_NAMES.polygon,
  avalanche: ALCHEMY_RPC_NAMES.avalanche,
  bsc: ALCHEMY_RPC_NAMES.bsc,
};

/** Numbered supply/decimals probes verified 2026-10-05; state reads only. */
const CENSUS_STATE_ALCHEMY_CHAINS: Record<string, string> = {
  hyperevm: ALCHEMY_RPC_NAMES.hyperevm,
  linea: ALCHEMY_RPC_NAMES.linea,
  scroll: ALCHEMY_RPC_NAMES.scroll,
  zksync: ALCHEMY_RPC_NAMES.zksync,
  abstract: ALCHEMY_RPC_NAMES.abstract,
  unichain: ALCHEMY_RPC_NAMES.unichain,
  worldchain: ALCHEMY_RPC_NAMES.worldchain,
  megaeth: ALCHEMY_RPC_NAMES.megaeth,
  stable: ALCHEMY_RPC_NAMES.stable,
};

/** Keyless, numbered-state supply readers; deliberately outside log inventories. */
const CENSUS_STATE_PUBLIC_RPCS: Record<string, readonly Pick<RpcEndpoint, "url" | "maxLogBlockSpan" | "noBatch">[]> = {
  pharos: [
    { url: "https://rpc.pharos.xyz", maxLogBlockSpan: 1000, noBatch: true },
    { url: "https://api.zan.top/public/pharos-mainnet", maxLogBlockSpan: 1000, noBatch: true },
  ],
};

/** Finalized, hash-pinned state and historical CCIP logs, by probe date. */
const CCIP_ARCHIVE_ALCHEMY_CHAINS: Readonly<Record<string, { slug: string; verifiedAt: string }>> = {
  monad: { slug: ALCHEMY_RPC_NAMES.monad, verifiedAt: "2026-10-05" },
  ink: { slug: ALCHEMY_RPC_NAMES.ink, verifiedAt: "2026-10-05" },
  berachain: { slug: ALCHEMY_RPC_NAMES.berachain, verifiedAt: "2026-10-05" },
  // Archive state, finalized headers and 10,000-block ramp logs probed 2026-11-27 (#2325).
  xlayer: { slug: ALCHEMY_RPC_NAMES.xlayer, verifiedAt: "2026-11-27" },
};

/**
 * Keyless near-head fallbacks for the Dwellir-only chains with no other endpoint.
 * Admitted 2026-12-25: 159/159 checked state reads matched Dwellir over 2026-12-21..25 (one Cronos 503),
 * plus three serial numbered totalSupply reads per chain.
 */
export const DWELLIR_ONLY_PUBLIC_FALLBACKS = {
  flow: "https://mainnet.evm.nodes.onflow.org",
  manta: "https://pacific-rpc.manta.network/http",
  cronos: "https://evm.cronos.org",
  pulsechain: "https://rpc.pulsechain.com",
  "immutable-zkevm": "https://rpc.immutable.com",
  boba: "https://mainnet.boba.network",
  astar: "https://evm.astar.network",
  taiko: "https://rpc.mainnet.taiko.xyz",
  chiliz: "https://rpc.ankr.com/chiliz",
  viction: "https://rpc.viction.xyz",
} as const;
/** Same probe: the finalized tag is rejected, or on Chiliz answers block 0. */
const FALLBACKS_WITHOUT_FINALIZED_TAG: ReadonlySet<string> = new Set(["immutable-zkevm", "chiliz", "viction"]);

/** Reviewed keyless routes; state-only probes do not admit archive/log inventory. */
const REVIEWED_PUBLIC_ENDPOINTS: Readonly<Record<string, readonly RpcEndpoint[]>> = {
  ...Object.fromEntries(Object.entries(DWELLIR_ONLY_PUBLIC_FALLBACKS).map(([chainId, url]): [string, RpcEndpoint[]] => [chainId, [{
    url, operator: "public", keyed: false, position: "supplemental",
    stateHistory: "recent", logsHistory: "none", verifiedAt: "2026-12-25",
    ...(FALLBACKS_WITHOUT_FINALIZED_TAG.has(chainId) ? { finalizedTagUnsupported: true } : {}),
  }]])),
  // Mento numbered Multicall3, quotes and EIP-1967 storage verified on Celo (42220).
  celo: [{
    url: "https://celo-rpc.publicnode.com", operator: "public", keyed: false, position: "supplemental",
    stateHistory: "unknown", logsHistory: "none", verifiedAt: "2026-11-30",
  }],
  // 10,000-block historical ramp logs and canonical pool code verified 2026-10-06.
  berachain: [{
    url: "https://rpc.berachain.com", operator: "public", keyed: false, position: "registry",
    stateHistory: "archive", logsHistory: "full", maxLogBlockSpan: 10_000, verifiedAt: "2026-10-06",
  }],
  // Aero canonical hash reads and 150-subcall aggregate3 verified 2026-11-04.
  ink: ["https://rpc-gel.inkonchain.com", "https://rpc-qnd.inkonchain.com"].map(url => ({
    url, operator: "public", keyed: false, position: "supplemental",
    stateHistory: "unknown", logsHistory: "none", verifiedAt: "2026-11-04",
  })),
  // Aero canonical hash reads and 150-subcall aggregate3 verified 2026-12-12 (#1630).
  elysium: [{
    url: "https://elysium-rpc.publicnode.com", operator: "public", keyed: false, position: "supplemental",
    stateHistory: "unknown", logsHistory: "none", verifiedAt: "2026-12-12",
  }],
  // Latest-state reads for BUIDL's multichain totalSupply(); chain 36900 and that supply verified 2026-12-24.
  adi: ["https://rpc.adifoundation.ai", "https://adi.drpc.org"].map(url => ({
    url, operator: "public", keyed: false, position: "registry",
    stateHistory: "unknown", logsHistory: "none", verifiedAt: "2026-12-24",
  })),
};

export type RpcAuthProvider = "alchemy" | "dwellir";

// Keep auth separate from the URL so request/log metadata never contains the API key.
const RPC_AUTH_BY_ORIGIN = new Map<
  string,
  { provider: RpcAuthProvider; headers: Readonly<Record<string, string>> }
>();

/** @internal Clear per-isolate provider auth registrations so test files can share a process. */
export function resetChainRegistryStateForTests(): void {
  RPC_AUTH_BY_ORIGIN.clear();
}

/**
 * Registers auth headers for the url's origin. Re-registering the same provider
 * replaces the headers (key rotation / tests); a different provider claiming an
 * already-registered origin throws instead of silently rerouting credentials.
 */
export function registerRpcAuth(
  provider: RpcAuthProvider,
  url: string,
  headers: Readonly<Record<string, string>>,
): void {
  const origin = new URL(url).origin;
  const existing = RPC_AUTH_BY_ORIGIN.get(origin);
  if (existing && existing.provider !== provider) {
    throw new Error(`RPC auth origin ${origin} is already registered for provider ${existing.provider}`);
  }
  RPC_AUTH_BY_ORIGIN.set(origin, { provider, headers: { ...headers } });
}

export function getRpcAuth(
  url: string,
): { provider: RpcAuthProvider; headers: Readonly<Record<string, string>> } | undefined {
  return RPC_AUTH_BY_ORIGIN.get(new URL(url).origin);
}

export function getRpcAuthHeaders(url: string): Record<string, string> | undefined {
  const registration = getRpcAuth(url);
  return registration ? { ...registration.headers } : undefined;
}

export function buildAlchemyRpcUrl(slug: string, apiKey?: string): string {
  const url = `https://${slug}.g.alchemy.com/v2/`;
  if (apiKey) {
    registerRpcAuth("alchemy", url, { Authorization: `Bearer ${apiKey}` });
    return url;
  }
  // A keyless build clears a stale Alchemy bearer for this origin. Dwellir registrations
  // are never cleared: a route building without a key must not break a concurrent
  // scheduled slot in the same isolate.
  const origin = new URL(url).origin;
  if (RPC_AUTH_BY_ORIGIN.get(origin)?.provider === "alchemy") {
    RPC_AUTH_BY_ORIGIN.delete(origin);
  }
  return url;
}

/** dRPC chain slugs */
const DRPC_CHAINS: Record<string, string> = {
  gnosis: DRPC_NETWORK_NAMES.gnosis,
  fantom: DRPC_NETWORK_NAMES.fantom,
  celo: DRPC_NETWORK_NAMES.celo,
};

/** dRPC authenticates with a `dkey` query parameter, so its URL is keyed by construction. */
function drpcRpcUrl(slug: string, apiKey: string): string {
  return `https://lb.drpc.org/ogrpc?network=${slug}&dkey=${apiKey}`;
}

type RegistryRpcOperator = "alchemy" | "drpc" | "public";

/** Inclusive CCIP ramp-log ranges probed against the keyed endpoints.
 * Result/body limits still require the observer to subdivide dense pages. */
const ALCHEMY_LOG_BLOCK_SPANS: Readonly<Record<string, number>> = {
  "eth-mainnet": 10_000,
  "arb-mainnet": 2_000_000,
  "base-mainnet": 100_000,
  "opt-mainnet": 2_000_000,
  // Historical ramp pages re-probed 2026-10-19; state retention is unchanged.
  "monad-mainnet": 100_000,
  // Wider ranges return -32600 "up to a 10000 block range" (2026-11-27).
  "xlayer-mainnet": 10_000,
};

/** Inclusive eth_getLogs block spans probed on public registry endpoints. */
const PUBLIC_LOG_BLOCK_SPANS: Readonly<Record<string, number>> = {
  // Verified 2026-11-23..24: both X Layer public endpoints cap eth_getLogs at 100 blocks.
  "rpc.xlayer.tech": 100,
  "xlayer.drpc.org": 100,
};

/** Registry membership is not proof of arbitrary state or log retention. */
function registryEndpoint(url: string, operator: RegistryRpcOperator): RpcEndpoint {
  const hostname = new URL(url).hostname;
  const maxLogBlockSpan = operator === "alchemy"
    ? ALCHEMY_LOG_BLOCK_SPANS[hostname.split(".")[0]!]
    : operator === "public"
      ? PUBLIC_LOG_BLOCK_SPANS[hostname]
      : undefined;
  return {
    url,
    operator,
    keyed: operator !== "public",
    position: "registry",
    stateHistory: "unknown",
    logsHistory: "unknown",
    ...(maxLogBlockSpan ? { maxLogBlockSpan } : {}),
  };
}

/** Today's [rpcUrl, fallbackRpcUrl] pair, in order, as registry endpoints. */
function publicRegistryEndpoints(...urls: readonly (string | undefined)[]): RpcEndpoint[] {
  return urls
    .filter((url): url is string => typeof url === "string" && url.length > 0)
    .map((url) => registryEndpoint(url, "public"));
}

// `plasma` retains public-only RPC capability for multichain on-chain reads
// (Curve StableSwap-NG pools on Plasma are fetched via Curve API Core).
// `plume`, `monad`, `mantle`, `morph-l2`, `abcore`, and `xlayer` are public-only
// EVM chains required for usd1-bundle-oracle's multichain totalSupply() supply
// aggregation.
// `arc` retains public-only RPC capability.
// Hemi retains public-only RPC capability for historical contract research;
// registry capability does not authorize collection for delisted assets.
const PUBLIC_ONLY_EVM_CHAINS = ["tempo", "plasma", "plume", "monad", "mantle", "morph-l2", "abcore", "xlayer", "sonic", "etherlink", "arc", "hemi", "robinhood"] as const;
const PUBLIC_ONLY_OTHER_CHAINS = ["movement"] as const;
const SOLANA_PUBLIC_RPC_CHAIN_ID = "solana";

/** Owner-reviewed 2026-10-28 seven-day qualification passes, plus chiliz and viction from the
 * 2026-11-06 gate (#1723); capability alone is not admission.
 * Membership survives missing keys, ledger/circuit denial and routing rollback.
 * Re-admission requires reviewed live/pinned verification evidence (including freshness),
 * resolution of the recorded failure, and a reviewed edit here. Short-window
 * checks do not prove long-span log completeness; scanners own that frontier.
 * Excluded: hyperevm (stale latest), xdc (freshness deficit); elysium stays supplemental pending review.
 * Incumbent-registry chains (including xlayer via Alchemy/public registry) attach Dwellir without this set.
 * Blast halted 2026-11-04. Flow re-admitted state-only 2026-12-21: 28/28 runs,
 * 27/27 matching states, 25 discriminating sentinels, p95 lag 6 <= 6 (finalized tag verified).
 * See docs/worker-infrastructure.md#module-initialization for RPC routing boundaries. */
export const DWELLIR_ONLY_REGISTRY_CHAINS: ReadonlySet<string> = new Set([
  "linea", "zksync", "stable", "megaeth", "worldchain", "scroll", "unichain",
  "flow", "manta", "cronos", "pulsechain", "immutable-zkevm", "boba", "astar", "taiko",
  "chiliz", "viction",
]);


/** Single attachment authority; callers must admit the scheduled runtime first. */
function appendDwellirEndpoints(
  configs: Map<string, ChainRpcConfig>,
  apiKey: string,
  disabledChains?: ReadonlySet<string>,
): void {
  for (const entry of DWELLIR_CHAINS) {
    const config = configs.get(entry.chainId);
    const meta = CHAIN_META[entry.chainId];
    // A Dwellir URL is only ever reachable through a config built here, so an
    // entry whose CHAIN_META key is missing is skipped rather than half-wired.
    if (!config && !meta) continue;

    const url = dwellirRpcUrl(entry);
    registerRpcAuth("dwellir", url, { "X-Api-Key": apiKey });
    const routingDisabled = disabledChains?.has(entry.chainId) === true;
    const endpoints = config?.endpoints.filter((row) => row.operator !== "dwellir") ?? [];
    const promoted = DWELLIR_ONLY_REGISTRY_CHAINS.has(entry.chainId)
      || (!routingDisabled && endpoints.some((row) => row.position === "registry"));
    const endpoint: RpcEndpoint = {
      url,
      operator: "dwellir",
      keyed: true,
      position: promoted ? "registry" : "supplemental",
      stateHistory: entry.stateHistory,
      logsHistory: entry.logsHistory,
      verifiedAt: entry.verifiedAt,
      maxLogBlockSpan: entry.maxLogBlockSpan,
      ...(entry.maxLogResults != null ? { maxLogResults: entry.maxLogResults } : {}),
      ...(entry.finalizedTagUnsupported ? { finalizedTagUnsupported: true } : {}),
      routingDisabled,
    };

    if (config) {
      if (routingDisabled) endpoints.push(endpoint);
      else endpoints.unshift(endpoint);
      config.endpoints = endpoints;
      continue;
    }
    configs.set(entry.chainId, rpcConfig(entry.chainId, "evm", [endpoint]));
  }
}

export function buildChainRpcs(
  alchemyApiKey?: string,
  drpcApiKey?: string,
  options?: BuildChainRpcsOptions,
): Map<string, ChainRpcConfig> {
  const configs: ChainRpcConfig[] = [];

  for (const [chainId, slug] of Object.entries(ALCHEMY_CHAINS)) {
    const publicRpc = getPublicRpcUrl(chainId);
    if (!publicRpc) continue;
    if (alchemyApiKey) {
      configs.push(rpcConfig(chainId, "evm", [
        registryEndpoint(buildAlchemyRpcUrl(slug, alchemyApiKey), "alchemy"),
        ...(chainId === "base" ? publicRegistryEndpoints(getSecondaryFallbackRpcUrl(chainId)) : []),
        registryEndpoint(publicRpc, "public"),
      ]));
    } else {
      configs.push(rpcConfig(chainId, "evm", publicRegistryEndpoints(publicRpc, getSecondaryFallbackRpcUrl(chainId))));
    }
  }

  for (const [chainId, slug] of Object.entries(DRPC_CHAINS)) {
    const publicRpc = getPublicRpcUrl(chainId);
    if (!publicRpc) continue;
    if (drpcApiKey) {
      configs.push(rpcConfig(chainId, "evm", [
        registryEndpoint(drpcRpcUrl(slug, drpcApiKey), "drpc"),
        registryEndpoint(publicRpc, "public"),
      ]));
    } else {
      configs.push(rpcConfig(chainId, "evm", publicRegistryEndpoints(publicRpc)));
    }
  }

  for (const chainId of PUBLIC_ONLY_EVM_CHAINS) {
    if (configs.some((config) => config.chainId === chainId)) continue;
    const meta = CHAIN_META[chainId];
    const publicRpc = getPublicRpcUrl(chainId);
    if (!meta || meta.type !== "evm" || !publicRpc) continue;

    configs.push(rpcConfig(chainId, "evm", publicRegistryEndpoints(publicRpc, getSecondaryFallbackRpcUrl(chainId))));
  }

  for (const chainId of PUBLIC_ONLY_OTHER_CHAINS) {
    const meta = CHAIN_META[chainId];
    const publicRpc = getPublicRpcUrl(chainId);
    if (!meta || !publicRpc) continue;
    configs.push(rpcConfig(chainId, "other", publicRegistryEndpoints(publicRpc)));
  }

  const keyedSolanaEndpoints = [
    alchemyApiKey
      ? registryEndpoint(buildAlchemyRpcUrl(ALCHEMY_RPC_NAMES.solana, alchemyApiKey), "alchemy")
      : undefined,
    drpcApiKey ? registryEndpoint(drpcRpcUrl(DRPC_NETWORK_NAMES.solana, drpcApiKey), "drpc") : undefined,
  ].filter((endpoint): endpoint is RpcEndpoint => endpoint !== undefined);
  if (keyedSolanaEndpoints.length > 0) {
    configs.push(rpcConfig(SOLANA_PUBLIC_RPC_CHAIN_ID, "other", keyedSolanaEndpoints));
  }

  if (alchemyApiKey) {
    configs.push(rpcConfig("tron", "tron", [
      registryEndpoint(buildAlchemyRpcUrl(ALCHEMY_RPC_NAMES.tron, alchemyApiKey), "alchemy"),
      ...publicRegistryEndpoints(getPublicRpcUrl("tron")),
    ]));
  } else {
    const tronRpc = getPublicRpcUrl("tron");
    if (!tronRpc) throw new Error("No public RPC for tron");
    configs.push(rpcConfig("tron", "tron", publicRegistryEndpoints(tronRpc)));
  }

  const map = new Map<string, ChainRpcConfig>();
  for (const config of configs) {
    map.set(config.chainId, config);
  }
  // Reviewed keyless routes are static inventory: an unrelated
  // credential's absence must not delete them from the registry.
  for (const [chainId, endpoints] of Object.entries(REVIEWED_PUBLIC_ENDPOINTS)) {
    const existing = map.get(chainId);
    if (existing) {
      existing.endpoints = [...existing.endpoints, ...endpoints];
    } else {
      map.set(chainId, rpcConfig(chainId, "evm", [...endpoints]));
    }
  }
  if (alchemyApiKey) {
    for (const [chainId, { slug, verifiedAt }] of Object.entries(CCIP_ARCHIVE_ALCHEMY_CHAINS)) {
      const endpoint: RpcEndpoint = {
        url: buildAlchemyRpcUrl(slug, alchemyApiKey),
        operator: "alchemy", keyed: true, position: "registry",
        stateHistory: "archive", logsHistory: "full",
        maxLogBlockSpan: ALCHEMY_LOG_BLOCK_SPANS[slug] ?? 1000, noBatch: false, verifiedAt,
      };
      const existing = map.get(chainId);
      map.set(chainId, rpcConfig(chainId, "evm", [
        endpoint, ...(existing?.endpoints ?? []),
      ]));
    }
  }
  for (const [chainId, endpointConfigs] of Object.entries(CENSUS_STATE_PUBLIC_RPCS)) {
    const endpoints: RpcEndpoint[] = endpointConfigs.map(endpoint => ({
      ...endpoint, operator: "public", keyed: false, position: "supplemental",
      stateHistory: "archive", logsHistory: "none", verifiedAt: "2026-10-05",
    }));
    const existing = map.get(chainId);
    map.set(chainId, rpcConfig(chainId, "evm", [...(existing?.endpoints ?? []), ...endpoints]));
  }
  if (alchemyApiKey) {
    for (const [chainId, slug] of Object.entries(CENSUS_STATE_ALCHEMY_CHAINS)) {
      const endpoint: RpcEndpoint = {
        url: buildAlchemyRpcUrl(slug, alchemyApiKey),
        operator: "alchemy",
        keyed: true,
        position: "supplemental",
        stateHistory: "archive",
        logsHistory: "none",
        verifiedAt: "2026-10-05",
      };
      const existing = map.get(chainId);
      if (existing) {
        existing.endpoints = [...existing.endpoints, endpoint];
      } else {
        map.set(chainId, rpcConfig(chainId, "evm", [endpoint]));
      }
    }
  }

  // Required inventory must not disappear when scheduled provider admission fails.
  for (const chainId of DWELLIR_ONLY_REGISTRY_CHAINS) {
    if (!map.has(chainId)) map.set(chainId, rpcConfig(chainId, "evm", []));
  }

  const dwellirApiKey = options?.dwellirApiKey;
  if (typeof dwellirApiKey === "string" && dwellirApiKey.length > 0) {
    appendDwellirEndpoints(map, dwellirApiKey, options?.dwellirRoutingDisabledChains);
  }
  return map;
}

export function getChainRpc(chainRpcs: Map<string, ChainRpcConfig>, chainId: string): ChainRpcConfig | undefined {
  return chainRpcs.get(chainId);
}

export function registryRpcEndpoints(config: ChainRpcConfig | undefined): readonly RpcEndpoint[] {
  return config?.endpoints.filter((endpoint) => endpoint.position === "registry" && !endpoint.routingDisabled) ?? [];
}

/** Registry-position URLs in admitted runtime order; may include Dwellir. */
export function registryRpcUrls(config: ChainRpcConfig | undefined): string[] {
  return registryRpcEndpoints(config).map((endpoint) => endpoint.url);
}

/** First admitted registry URL; undefined also means a required route is unavailable. */
export function primaryRpcUrl(config: ChainRpcConfig | undefined): string | undefined {
  return registryRpcEndpoints(config)[0]?.url;
}

/** Static read inventory, not availability: a required but unadmitted route must fail. */
export function hasRegistryRpc(config: ChainRpcConfig | undefined): boolean {
  return config != null && (DWELLIR_ONLY_REGISTRY_CHAINS.has(config.chainId)
    || config.endpoints.some((endpoint) => endpoint.position === "registry"));
}

/** Admitted full-history log routes; retained ranges need explicit resolver context. */
export function logScanRpcEndpoints(config: ChainRpcConfig | undefined): readonly RpcEndpoint[] {
  if (!hasRegistryRpc(config)) return [];
  const endpoints = config?.endpoints.filter((endpoint) => endpoint.operator === "dwellir"
    ? !endpoint.routingDisabled && endpoint.logsHistory === "full"
    : endpoint.position === "registry") ?? [];
  const dwellirIndex = endpoints.findIndex(endpoint => endpoint.operator === "dwellir");
  if (dwellirIndex > 0) endpoints.unshift(...endpoints.splice(dwellirIndex, 1));
  return endpoints;
}

/** Historical balance attempts prefer dRPC, incumbents, then archive Dwellir.
 * Log walks may also use full-log Dwellir routes without archive state, last.
 * A batch proof needs both capabilities on the same admitted route. */
export function resolveArchiveRpcTargets(
  chainId: string, rpc: ChainRpcConfig | undefined, drpcApiKey?: string | null, mode: "balance" | "logs" = "balance",
) {
  const network = DRPC_NETWORK[chainId];
  const drpcUrl = drpcApiKey && network ? drpcRpcUrl(network, drpcApiKey) : null;
  const registry = registryRpcEndpoints(rpc);
  const endpoints = mode === "logs" ? logScanRpcEndpoints(rpc) : registry;
  const incumbents = endpoints.filter((endpoint) => endpoint.operator !== "dwellir");
  const dwellir = endpoints.filter((endpoint) => endpoint.operator === "dwellir");
  const ordered = [
    ...incumbents,
    ...dwellir.filter((endpoint) => endpoint.stateHistory === "archive"),
    ...(mode === "logs" ? dwellir.filter((endpoint) => endpoint.stateHistory !== "archive") : []),
  ];
  const targets: { url: string; provider: "drpc" | "chain_rpc"; endpoint?: RpcEndpoint; canBatch: boolean }[] = [];
  if (drpcUrl) targets.push({ url: drpcUrl, provider: "drpc", canBatch: false });
  for (const endpoint of ordered) {
    const { url, operator } = endpoint;
    if (targets.some((target) => target.url === url)) continue;
    // dRPC's free plan only permits three calls. A bracket proof needs four.
    const canBatch = mode === "logs" && !endpoint.noBatch && operator !== "drpc"
      && !new URL(url).hostname.endsWith(".drpc.org")
      && (operator === "dwellir" ? endpoint.stateHistory === "archive" : registry.some((entry) => entry.url === url));
    targets.push({ url, provider: "chain_rpc", endpoint, canBatch });
  }
  return targets;
}
