import { LIVE_RESERVE_ADAPTER_METADATA } from "@shared/lib/live-reserve-adapter-metadata";
import type { LiveReserveAdapterKey } from "@shared/types/live-reserves";
import type { AdapterFn, ReserveAdapterDefinition } from "./types";

export type { AdapterContext, AdapterResult, AdapterFn, ReserveAdapterDefinition } from "./types";

/** Keep registry inspection cheap; initialize only the adapter actually fetched. */
interface WorkerAdapterEntry extends Pick<ReserveAdapterDefinition, "fallbackInputRole"> {
  fetch: AdapterFn;
  /** A healthy composition can mask loss of the separate redemption probe. */
  redemptionInfo?: boolean;
}

function lazyAdapter(load: () => Promise<AdapterFn>, options?: Omit<WorkerAdapterEntry, "fetch">): WorkerAdapterEntry {
  return { fetch: async (...args) => (await load())(...args), ...options };
}

// Annotated (not `satisfies`): the explicit `Record<LiveReserveAdapterKey, …>`
// makes a declaration key with no fetcher a compile error here, so the
// declaration table stays the single source of adapter identity.
const entries: Record<LiveReserveAdapterKey, WorkerAdapterEntry> = {
  "spark-usdc-v1-inventory": lazyAdapter(() =>
    import("./spark-usdc-v1-inventory").then((mod) => mod.fetchSparkUsdcV1InventoryReserves)),
  "forest-road-reserve-manager": lazyAdapter(() =>
    import("./forest-road-reserve-manager").then((mod) => mod.fetchForestRoadReserveManagerReserves)),
  "leverup-lvusd": lazyAdapter(() => import("./leverup-lvusd").then((mod) => mod.fetchLeverupLvusdReserves)),
  "hylo-solana": lazyAdapter(() => import("./hylo-solana").then((mod) => mod.fetchHyloSolanaReserves)),
  "3jane-usd3": lazyAdapter(() => import("./3jane-usd3").then((mod) => mod.fetchThreeJaneUsd3Reserves)),
  accountable: lazyAdapter(() => import("./accountable").then((mod) => mod.fetchAccountableReserves)),
  "agora-independent-assurance": lazyAdapter(() => import("./independent-assurance").then((mod) => mod.fetchIndependentAssuranceAdapter)),
  "anchorage-independent-assurance": lazyAdapter(() => import("./independent-assurance").then((mod) => mod.fetchIndependentAssuranceAdapter)),
  "axis-issuer-classes": lazyAdapter(() =>
    import("./axis-issuer-classes").then((mod) => mod.fetchAxisIssuerClassesReserves)),
  "astherus-earn-wrapper": lazyAdapter(() => import("./astherus-earn-wrapper").then((mod) => mod.fetchAstherusEarnWrapperReserves)),
  "attestation-pdf-index": lazyAdapter(() => import("./attestation-pdf-index").then((mod) => mod.fetchAttestationPdfIndexReserves)),
  "audd-independent-assurance": lazyAdapter(() => import("./independent-assurance").then((mod) => mod.fetchIndependentAssuranceAdapter)),
  "audx-independent-assurance": lazyAdapter(() => import("./independent-assurance").then((mod) => mod.fetchIndependentAssuranceAdapter)),
  "myrc-independent-assurance": lazyAdapter(() =>
    import("./myrc-independent-assurance").then((mod) => mod.fetchMyrcIndependentAssuranceReserves)),
  "brla-independent-assurance": lazyAdapter(() => import("./brla-independent-assurance").then((mod) => mod.fetchBrlaIndependentAssuranceReserves)),
  "bridge-transparency": lazyAdapter(() => import("./bridge-transparency").then((mod) => mod.fetchBridgeTransparencyReserves)),
  btcfi: lazyAdapter(() => import("./btcfi").then((mod) => mod.fetchBtcfiReserves)),
  "cadd-independent-assurance": lazyAdapter(() => import("./independent-assurance").then((mod) => mod.fetchIndependentAssuranceAdapter)),
  "cap-vault": lazyAdapter(() => import("./cap-vault").then((mod) => mod.fetchCapVaultReserves), { redemptionInfo: true }),
  "chainlink-nav": lazyAdapter(() => import("./chainlink-nav-core").then((mod) => mod.fetchChainlinkNavCore)),
  "jpmorgan-nav": lazyAdapter(() => import("./jpmorgan-nav").then((mod) => mod.fetchJpmorganNavReserves)),
  "circle-transparency": lazyAdapter(() => import("./circle-transparency").then((mod) => mod.fetchCircleReserves)),
  "chainlink-por": lazyAdapter(() => import("./chainlink-por").then((mod) => mod.fetchChainlinkPorReserves)),
  "chronicle-nav": lazyAdapter(() => import("./chronicle-nav").then((mod) => mod.fetchChronicleNavReserves)),
  "collateral-positions-api": lazyAdapter(() => import("./collateral-positions-api").then((mod) => mod.fetchCollateralPositionsApiReserves)),
  crvusd: lazyAdapter(() => import("./crvusd").then((mod) => mod.fetchCrvUsdReserves)),
  "curated-validated": lazyAdapter(() => import("./curated-validated").then((mod) => mod.fetchCuratedValidatedReserves), { redemptionInfo: true }),
  "dgld-gold-mapper": lazyAdapter(() => import("./dgld-gold-mapper").then((mod) => mod.fetchDgldGoldMapperReserves)),
  "dola-inverse": lazyAdapter(() => import("./dola-inverse").then((mod) => mod.fetchDolaInverseReserves), { redemptionInfo: true }),
  "erc4626-single-asset": lazyAdapter(() => import("./erc4626-single-asset").then((mod) => mod.fetchErc4626SingleAssetReserves), { redemptionInfo: true }),
  "escrow-balance": lazyAdapter(() => import("./escrow-balance").then((mod) => mod.fetchEscrowBalanceReserves)),
  ethena: lazyAdapter(() => import("./ethena").then((mod) => mod.fetchEthenaReserves), { redemptionInfo: true }),
  "ethena-whitelabel": lazyAdapter(() => import("./ethena-whitelabel").then((mod) => mod.fetchEthenaWhitelabelReserves)),
  "europ-independent-assurance": lazyAdapter(() => import("./independent-assurance").then((mod) => mod.fetchIndependentAssuranceAdapter)),
  "evm-branch-balances": lazyAdapter(() => import("./evm-branch-balances").then((mod) => mod.fetchEvmBranchBalancesReserves), { redemptionInfo: true }),
  falcon: lazyAdapter(() => import("./falcon").then((mod) => mod.fetchFalconReserves)),
  "fdusd-independent-assurance": lazyAdapter(() => import("./independent-assurance").then((mod) => mod.fetchIndependentAssuranceAdapter)),
  "fidd-independent-assurance": lazyAdapter(() => import("./fidd-independent-assurance").then((mod) => mod.fetchFiddIndependentAssuranceReserves)),
  "flying-tulip-ftusd": lazyAdapter(() => import("./flying-tulip-ftusd").then((mod) => mod.fetchFlyingTulipFtUsdReserves)),
  "frax-balance-sheet": lazyAdapter(() => import("./frax").then((mod) => mod.fetchFraxBalanceSheetReserves)),
  fx: lazyAdapter(() => import("./fx").then((mod) => mod.fetchFxReserves), { redemptionInfo: true }),
  "gemini-independent-assurance": lazyAdapter(() => import("./gemini-independent-assurance").then((mod) => mod.fetchGeminiIndependentAssuranceReserves)),
  gho: lazyAdapter(() => import("./gho").then((mod) => mod.fetchGhoReserves)),
  "sodax-sonic": lazyAdapter(() => import("./sodax-sonic").then((mod) => mod.fetchSodaxSonicReserves)),
  "hive-hbd-protocol": lazyAdapter(() => import("./hive-hbd-protocol").then((mod) => mod.fetchHiveHbdProtocolReserves), { fallbackInputRole: "corroboration" }),
  "idle-cdo-epoch-variant": lazyAdapter(() => import("./idle-cdo-epoch-variant").then((mod) => mod.fetchIdleCdoEpochVariantReserves)),
  "icp-gldt": lazyAdapter(() => import("./icp-gldt").then((mod) => mod.fetchIcpGldtReserves)),
  infinifi: lazyAdapter(() => import("./infinifi").then((mod) => mod.fetchInfiniFiReserves), { redemptionInfo: true }),
  "initia-wrapper-vault": lazyAdapter(() => import("./initia-wrapper-vault").then((mod) => mod.fetchInitiaWrapperVaultReserves)),
  "issuer-attested-report": lazyAdapter(() => import("./independent-assurance").then((mod) => mod.fetchIndependentAssuranceAdapter)),
  jupusd: lazyAdapter(() => import("./jupusd").then((mod) => mod.fetchJupUsdReserves)),
  "kava-cdp": lazyAdapter(() => import("./kava-cdp").then((mod) => mod.fetchKavaCdpReserves)),
  "kerne-signed-por": lazyAdapter(() => import("./kerne-signed-por").then((mod) => mod.fetchKerneSignedPorReserves)),
  "krwq-custodian": lazyAdapter(() => import("./krwq-custodian").then((mod) => mod.fetchKrwqCustodianReserves), { redemptionInfo: true }),
  "liquity-v1": lazyAdapter(() => import("./liquity-v1").then((mod) => mod.fetchLiquityV1Reserves)),
  "liquity-native-active-pool": lazyAdapter(() => import("./liquity-native-active-pool").then((mod) => mod.fetchLiquityNativeActivePoolReserves)),
  "liquity-v2-branches": lazyAdapter(() => import("./liquity-v2-branches").then((mod) => mod.fetchLiquityV2BranchReserves)),
  m0: lazyAdapter(() => import("./m0").then((mod) => mod.fetchM0Reserves)),
  "m0-wrapper-underlying": lazyAdapter(() => import("./m0-wrapper-underlying").then((mod) => mod.fetchM0WrapperUnderlyingReserves)),
  "m0-solana-wrapper": lazyAdapter(() => import("./m0-solana-wrapper").then((mod) => mod.fetchM0SolanaWrapperReserves)),
  "makina-strategy": lazyAdapter(() => import("./makina-strategy").then((mod) => mod.fetchMakinaStrategyReserves), { redemptionInfo: true }),
  "maple-syrup-pool": lazyAdapter(() => import("./maple-syrup-pool").then((mod) => mod.fetchMapleSyrupPoolReserves)),
  "matrixdock-frs": lazyAdapter(() => import("./matrixdock-frs").then((mod) => mod.fetchMatrixdockFrsReserves)),
  "megausd-custody": lazyAdapter(() => import("./custody-inventory").then((mod) => mod.fetchCustodyInventoryReserves)),
  "megausd-custody-onchain": lazyAdapter(() =>
    import("./megausd-custody-onchain").then((mod) => mod.fetchMegausdCustodyOnchainReserves)),
  mento: lazyAdapter(() => import("./mento").then((mod) => mod.fetchMentoReserves)),
  "moc-doc": lazyAdapter(() => import("./moc-doc").then((mod) => mod.fetchMocDocReserves)),
  "moc-v3-buckets": lazyAdapter(() => import("./usdrif-rif").then((mod) => mod.fetchUsdrifRifReserves)),
  "monolith-lender": lazyAdapter(() => import("./monolith-lender").then((mod) => mod.fetchMonolithLenderReserves), { redemptionInfo: true }),
  "monetrix-hypercore": lazyAdapter(() => import("./monetrix-hypercore").then((mod) => mod.fetchMonetrixHypercoreReserves)),
  "origin-vault-balances": lazyAdapter(() => import("./origin-vault-balances").then((mod) => mod.fetchOriginVaultBalancesReserves)),
  "parallelizer-balances": lazyAdapter(() => import("./parallelizer-balances").then((mod) => mod.fetchParallelizerBalancesReserves)),
  "alchemix-myt": lazyAdapter(() => import("./alchemix-myt").then((mod) => mod.fetchAlchemixMytReserves)),
  "quantoz-transparency": lazyAdapter(() => import("./quantoz-transparency").then((mod) => mod.fetchQuantozTransparencyReserves)),
  "re-metrics": lazyAdapter(() => import("./re-metrics").then((mod) => mod.fetchReMetricsReserves), { redemptionInfo: true }),
  "resupply-pairs": lazyAdapter(() => import("./resupply-pairs").then((mod) => mod.fetchResupplyPairsReserves)),
  "saturn-pyusdx": lazyAdapter(() => import("./saturn-pyusdx").then((mod) => mod.fetchSaturnPyusdxReserves)),
  "saturn-susdat": lazyAdapter(() => import("./saturn-susdat").then((mod) => mod.fetchSaturnSusdatReserves)),
  "sbc-independent-assurance": lazyAdapter(() => import("./independent-assurance").then((mod) => mod.fetchIndependentAssuranceAdapter)),
  "usda-independent-assurance": lazyAdapter(() =>
    import("./usda-independent-assurance").then((mod) => mod.fetchUsdaIndependentAssuranceReserves)),
  "reserve-protocol-dtf": lazyAdapter(() => import("./reserve-protocol-dtf").then((mod) => mod.fetchReserveProtocolDtfReserves), { redemptionInfo: true }),
  reservoir: lazyAdapter(() => import("./reservoir").then((mod) => mod.fetchReservoirReserves), { redemptionInfo: true }),
  "rlusd-independent-assurance": lazyAdapter(() => import("./independent-assurance").then((mod) => mod.fetchIndependentAssuranceAdapter)),
  "river-protocol-info": lazyAdapter(() => import("./river-protocol-info").then((mod) => mod.fetchRiverProtocolInfoReserves), { redemptionInfo: true }),
  "sgforge-coinvertible": lazyAdapter(() => import("./sgforge-coinvertible").then((mod) => mod.fetchSgForgeCoinvertibleReserves)),
  "solstice-attestation": lazyAdapter(() => import("./solstice-attestation").then((mod) => mod.fetchSolsticeAttestationReserves)),
  "single-asset": lazyAdapter(() => import("./single-asset").then((mod) => mod.fetchSingleAssetReserves)),
  "sky-makercore": lazyAdapter(() => import("./sky-makercore").then((mod) => mod.fetchSkyMakercoreReserves), { redemptionInfo: true }),
  "solomon-chancery": lazyAdapter(() => import("./solomon-chancery").then((mod) => mod.fetchSolomonChanceryReserves)),

  "superstate-liquidity": lazyAdapter(() => import("./superstate-liquidity").then((mod) => mod.fetchSuperstateLiquidityReserves)),
  "theo-thusd-redemption": lazyAdapter(() => import("./theo-thusd-redemption").then((mod) => mod.fetchTheoThusdRedemptionReserves)),
  "paxos-independent-assurance": lazyAdapter(() => import("./paxos-independent-assurance").then((mod) => mod.fetchPaxosIndependentAssuranceReserves)),
  "straitsx-independent-assurance": lazyAdapter(() => import("./independent-assurance").then((mod) => mod.fetchIndependentAssuranceAdapter)),
  "tether-transparency": lazyAdapter(() => import("./tether-transparency").then((mod) => mod.fetchTetherTransparencyReserves)),
  "tether-transparency-mxnt": lazyAdapter(() => import("./tether-transparency").then((mod) => mod.fetchTetherTransparencyReserves)),
  "united-por": lazyAdapter(() => import("./united-por").then((mod) => mod.fetchUnitedPorReserves)),
  "usdgo-transparency": lazyAdapter(() => import("./usdgo-transparency").then((mod) => mod.fetchUsdgoTransparencyReserves)),
  "usdai-proof-of-reserves": lazyAdapter(() => import("./usdai-proof-of-reserves").then((mod) => mod.fetchUsdAiProofOfReserves)),
  "usdai-hub": lazyAdapter(() => import("./usdai-hub").then((mod) => mod.fetchUsdaiHubReserves)),
  "usd1-bundle-oracle": lazyAdapter(() => import("./usd1-bundle-oracle").then((mod) => mod.fetchUsd1BundleOracleReserves)),
  "usdd-data-platform": lazyAdapter(() => import("./usdd-data-platform").then((mod) => mod.fetchUsddDataPlatformReserves)),
  "usdtb-transparency": lazyAdapter(() => import("./custody-inventory").then((mod) => mod.fetchCustodyInventoryReserves)),
  "usdxl-facilitators": lazyAdapter(() => import("./usdxl-facilitators").then((mod) => mod.fetchUsdxlFacilitatorsReserves), { redemptionInfo: true }),
  "xdai-bridge": lazyAdapter(() => import("./xdai-bridge").then((mod) => mod.fetchXdaiBridgeReserves)),
  "xpr-account-balances": lazyAdapter(() => import("./xpr-account-balances").then((mod) => mod.fetchXprAccountBalancesReserves)),
  yamato: lazyAdapter(() => import("./yamato").then((mod) => mod.fetchYamatoReserves), { redemptionInfo: true }),
  "youves-tezos": lazyAdapter(() => import("./youves-tezos").then((mod) => mod.fetchYouvesTezosReserves)),
  "zephyr-scanner": lazyAdapter(() => import("./zephyr-scanner").then((mod) => mod.fetchZephyrScannerReserves)),
  "onre-holdings-csv": lazyAdapter(() => import("./onre-holdings-csv").then((mod) => mod.fetchOnreHoldingsCsvReserves)),
  "avant-reserves-api": lazyAdapter(() => import("./avant-reserves-api").then((mod) => mod.fetchAvantReservesApiReserves)),
  "coinbase-oned-por": lazyAdapter(() => import("./coinbase-oned-por").then((mod) => mod.fetchCoinbaseOnedPorReserves)),
};

// The entry record enforces exhaustive coverage before Object.entries widens its keys.
const keys = Object.keys(entries) as LiveReserveAdapterKey[];
export const REDEMPTION_INFO_ADAPTERS = new Set(keys.filter((key) => entries[key].redemptionInfo));
export const LIVE_RESERVE_ADAPTER_FETCHERS = Object.fromEntries(
  keys.map((key) => [key, entries[key].fetch]),
) as Record<LiveReserveAdapterKey, AdapterFn>;

const ADAPTERS = new Map<string, ReserveAdapterDefinition>(keys.map((key) => {
  const definition = LIVE_RESERVE_ADAPTER_METADATA[key];
  const { fetch, fallbackInputRole } = entries[key];
  return [key, {
    key, fetch,
    sourceModel: definition.sourceModel,
    evidenceClass: definition.evidenceClass,
    sharedSourceMode: definition.sharedSourceMode,
    redemptionTelemetry: definition.redemptionTelemetry,
    ...("validation" in definition ? { validation: definition.validation } : {}),
    ...(fallbackInputRole ? { fallbackInputRole } : {}),
  }];
}));

/** Returns the adapter definition for the given key, or null if unknown. */
export function getReserveAdapter(adapterKey: string): ReserveAdapterDefinition | null {
  return ADAPTERS.get(adapterKey) ?? null;
}
