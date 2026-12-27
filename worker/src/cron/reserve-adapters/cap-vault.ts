import { mapWithConcurrency } from "../../lib/concurrency";
import { toFunctionSelector } from "viem/utils";
import { parseLiveReserveAdapterParams, type LiveReserveAdapterParamsByKey } from "@shared/lib/live-reserve-adapters";
import { formatAddress } from "@shared/lib/format";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { ReserveSlice } from "@shared/types/reserves";
import type {
  LiveReserveRedemptionOutputValuation,
  LiveReservesConfig,
  LiveReserveWarning,
} from "@shared/types/live-reserves";
import { requireChainlinkLatestRoundData } from "../../lib/chainlink-round-data";
import {
  DECIMALS_SELECTOR,
  LATEST_ROUND_DATA_SELECTOR,
  TOTAL_SUPPLY_SELECTOR,
  encodeAddress,
  encodeBalanceOfCallData,
} from "../../lib/evm-selectors";
import type { AdapterFn, AdapterResult } from "./types";
import {
  buildRedemptionSnapshotMetadata,
  decimalNumberFromBigInt,
  bindAdapterCalls,
  fetchOnchainMulticall3,
  notApplicableFreshnessMetadata,
  reserveDegradedWarning,
  reserveInfoWarning,
  requireOnchainInput,
  slicesFromValues,
} from "./helpers";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";
import { SOURCE_TOTAL_RECONCILIATION_THRESHOLD_PCT, validateDecimals } from "./slice-math";
import { multicallResultOrNull } from "./erc4626";
import { decodeAbiWordAt, decodeAddressArrayWord, decodeStrictBoolWord, strictAddressDecoder, strictUint256Decoder } from "../../lib/evm-abi-codec";
import { pinnedBlockPlan } from "../../lib/reserve-observation/evm-observation-plan";

const ADAPTER_KEY = "cap-vault";
const ASSETS_SELECTOR = "0x71a97305";
const TOTAL_SUPPLIES_SELECTOR = "0x9782e821";
const TOTAL_BORROWS_SELECTOR = "0x8d730124";
const AVAILABLE_BALANCE_SELECTOR = "0xa0821be3";
const PAUSED_SELECTOR = "0x2e48152c";
// Inherited from Cap's Minter; returns a ray (1e27 = 100%) flat redeem fee.
const GET_REDEEM_FEE_SELECTOR = "0xc6d98f1a";
const REDEEM_FEE_RAY_SCALE = 10n ** 27n;
const WTGXX_ASSET_ID = "wtgxx-wisdomtree";
const FRACTIONAL_RESERVE_VAULT_SELECTOR = toFunctionSelector("fractionalReserveVault(address)");
const LOANED_SELECTOR = toFunctionSelector("loaned(address)");
const TOTAL_IDLE_SELECTOR = toFunctionSelector("totalIdle()");
const STRATEGIES_SELECTOR = toFunctionSelector("strategies(address)");
/** Yearn V3 `strategies()` returns (activation, last_report, current_debt, max_debt). */
const STRATEGY_CURRENT_DEBT_WORD = 2;

function redeemFeeBpsFromRay(raw: bigint): number {
  return Number((raw * 10_000n + REDEEM_FEE_RAY_SCALE / 2n) / REDEEM_FEE_RAY_SCALE);
}

interface CapVaultAssetConfig {
  address: string;
  name: string;
  risk: ReserveSlice["risk"];
  coinId?: string;
  depType?: ReserveSlice["depType"];
  priceUsd?: number;
  deployment?: CapVaultDeploymentConfig;
}

type CapVaultDeploymentConfig = NonNullable<NonNullable<
  LiveReserveAdapterParamsByKey["cap-vault"]["assets"]
>[number]["deployment"]>;

/** Where the vault's accounting balance sits, in asset units. */
interface CapVaultDeploymentState {
  loans: CapVaultDeploymentConfig["loans"];
  /** `loaned(asset)`: units the vault moved into its fractional reserve vault. */
  invested: number;
  /** Units the reserve vault has not placed with a strategy. */
  uninvested: number;
  strategies: Array<CapVaultDeploymentConfig["strategies"][number] & { debt: number; held: number }>;
}

interface CapVaultAssetState {
  address: string;
  name: string;
  risk: ReserveSlice["risk"];
  coinId?: string;
  depType?: ReserveSlice["depType"];
  configured?: boolean;
  decimals: number;
  totalSupplied: number;
  totalBorrowed: number;
  available: number;
  paused: boolean | null;
  /**
   * When omitted, only recognized USD-like reserves use the 1.0 peg
   * assumption. Non-USD-like assets must provide priceUsd.
   */
  priceUsd?: number;
  /** Source-bound current unit value used for the proportional output basket. */
  priceSourceId?: string;
  priceObservedAt?: number;
  /**
   * True when the asset's paused() call returned a value that could not be decoded.
   */
  pausedStatusUnavailable: boolean;
  deployment?: CapVaultDeploymentState;
}

function normalizeAssetConfigs(config: LiveReservesConfig): Map<string, CapVaultAssetConfig> {
  const params = parseLiveReserveAdapterParams(ADAPTER_KEY, config.params);
  return new Map(
    (params.assets ?? []).map((asset) => [
      asset.address.toLowerCase(),
      {
        address: asset.address.toLowerCase(),
        name: asset.name,
        risk: asset.risk,
        ...(asset.coinId ? { coinId: asset.coinId } : {}),
        ...(asset.depType ? { depType: asset.depType } : {}),
        ...(asset.priceUsd != null ? { priceUsd: asset.priceUsd } : {}),
        ...(asset.deployment ? { deployment: asset.deployment } : {}),
      },
    ]),
  );
}

function resolveAssetConfig(address: string, configs: Map<string, CapVaultAssetConfig>): CapVaultAssetConfig {
  const configured = configs.get(address.toLowerCase());
  return configured ?? {
    address: address.toLowerCase(),
    name: `Cap asset ${formatAddress(address)}`,
    risk: "high",
  };
}

function isRecognizedUsdLikeReserve(asset: CapVaultAssetState): boolean {
  if (asset.priceUsd != null) return true;
  if (asset.coinId?.match(/^(usdc|usdt|pyusd|rlusd|usdp|gusd|usds|dai)-/)) return true;
  return /^(usdc|usdt|pyusd|rlusd|usdp|gusd|usds|dai)$/i.test(asset.name);
}

function priceForCapAsset(asset: CapVaultAssetState): number {
  if (asset.priceUsd != null) return asset.priceUsd;
  if (asset.totalSupplied > 0 && !isRecognizedUsdLikeReserve(asset)) {
    throw new Error(`cap-vault asset "${asset.name}" missing priceUsd and is not USD-like`);
  }
  return 1.0;
}

/**
 * Split one asset's accounting balance into loans, idle units and strategies.
 * Units the reserve vault placed outside the reviewed strategies stay explicit
 * as unknown exposure; books that contradict each other reject the snapshot.
 */
function deploymentRows(asset: CapVaultAssetState, deployment: CapVaultDeploymentState) {
  // Whole millionths keep sums and thresholds exact, where float units miss them.
  const micro = (units: number) => Math.round(units * 1e6);
  const tolerance = micro(asset.totalSupplied) * SOURCE_TOTAL_RECONCILIATION_THRESHOLD_PCT / 100;
  const placed = deployment.strategies.reduce((sum, strategy) => sum + micro(strategy.debt), 0);
  if (Math.abs(micro(asset.totalSupplied) - micro(asset.totalBorrowed) - micro(asset.available)) > tolerance) {
    throw new Error(`cap-vault: ${asset.name} loans and available balance do not add up to totalSupplies()`);
  }
  const unmapped = micro(deployment.invested) - micro(deployment.uninvested) - placed;
  if (unmapped < -tolerance || micro(deployment.invested) - micro(asset.available) > tolerance) {
    throw new Error(`cap-vault: ${asset.name} strategy debts exceed the balance the vault invested`);
  }
  for (const strategy of deployment.strategies) {
    if (strategy.debt - strategy.held > strategy.debt * SOURCE_TOTAL_RECONCILIATION_THRESHOLD_PCT / 100) {
      throw new Error(`cap-vault: strategy "${strategy.name}" holds less than its recorded debt`);
    }
  }
  // The tolerance decides rejection and severity, never where units sit.
  const unmappedUnits = Math.max(0, unmapped) / 1e6;
  const key = `cap-vault:${asset.address.toLowerCase()}`;
  return {
    unmappedUnits,
    material: unmapped > tolerance,
    rows: [
      { sourceKey: key, name: `Idle ${asset.name}`, units: Math.max(0, micro(asset.available) - placed - Math.max(0, unmapped)) / 1e6, exposure: asset },
      { sourceKey: `${key}:loans`, name: deployment.loans.name, units: asset.totalBorrowed, exposure: deployment.loans },
      ...deployment.strategies.map((strategy) => ({
        sourceKey: `${key}:${strategy.address.toLowerCase()}`, name: strategy.name, units: strategy.debt, exposure: strategy,
      })),
      { sourceKey: `${key}:unmapped`, name: `${asset.name} in unreviewed Cap strategies`, units: unmappedUnits, exposure: { risk: "high" as const } },
    ].filter((row) => row.units > 0),
  };
}

function buildOutputValuation(args: {
  assets: readonly CapVaultAssetState[];
  totalReserveUsd: number;
  supplyUsd: number | null;
}): LiveReserveRedemptionOutputValuation | null {
  if (
    args.assets.length < 1 ||
    args.supplyUsd == null ||
    !Number.isFinite(args.supplyUsd) ||
    args.supplyUsd <= 0 ||
    !Number.isFinite(args.totalReserveUsd) ||
    args.totalReserveUsd <= 0
  ) {
    return null;
  }
  if (
    args.assets.some(
      (asset) =>
        !asset.coinId || asset.priceUsd == null || !Number.isFinite(asset.priceUsd) || asset.priceUsd <= 0 ||
        !asset.priceSourceId || asset.priceObservedAt == null,
    )
  ) {
    return null;
  }
  const sourceBoundAssets = args.assets.filter(
    (asset) => asset.priceSourceId && asset.priceObservedAt != null,
  );
  if (sourceBoundAssets.length === 0) return null;
  const unitValueUsd = args.totalReserveUsd / args.supplyUsd;
  if (!Number.isFinite(unitValueUsd) || unitValueUsd <= 0) return null;
  return {
    sourceId: `cap-vault:${[...new Set(sourceBoundAssets.map((asset) => asset.priceSourceId!))].sort().join("+")}`,
    observedAt: Math.min(...sourceBoundAssets.map((asset) => asset.priceObservedAt!)),
    unitValueUsd,
    basketWeights: args.assets.map((asset) => ({
      assetId: asset.coinId!,
      weight: (asset.totalSupplied * priceForCapAsset(asset)) / args.totalReserveUsd,
    })),
  };
}

async function resolveSourceBoundOutputPrice(
  asset: CapVaultAssetState,
  onchain: ReturnType<typeof bindAdapterCalls>,
  now: number,
): Promise<CapVaultAssetState> {
  if (asset.coinId !== WTGXX_ASSET_ID) return asset;
  const navConfig = WORKER_TRACKED_META_BY_ID.get(WTGXX_ASSET_ID)?.liveReservesConfig;
  if (navConfig?.adapter !== "chainlink-nav") {
    throw new Error("cap-vault: WTGXX output valuation requires the tracked Chainlink NAV config");
  }
  const params = parseLiveReserveAdapterParams("chainlink-nav", navConfig.params);
  const [rawDecimals, rawRoundData] = await Promise.all([
    onchain.uint256(params.oracleAddress, DECIMALS_SELECTOR),
    onchain.raw(params.oracleAddress, LATEST_ROUND_DATA_SELECTOR),
  ]);
  if (rawDecimals == null || rawRoundData == null) {
    throw new Error("cap-vault: WTGXX Chainlink NAV read failed");
  }
  const decimals = validateDecimals(rawDecimals, "cap-vault: WTGXX Chainlink NAV decimals");
  const round = requireChainlinkLatestRoundData(rawRoundData, "cap-vault: WTGXX Chainlink NAV");
  if (round.updatedAt > now + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC) {
    throw new Error(`cap-vault: WTGXX Chainlink NAV timestamp is in the future (${round.updatedAt - now}s)`);
  }
  const maxAgeSec = params.maxOracleAgeSec ?? 345_600;
  if (now - round.updatedAt > maxAgeSec) {
    throw new Error(`cap-vault: WTGXX Chainlink NAV is stale (${now - round.updatedAt}s > ${maxAgeSec}s)`);
  }
  const priceUsd = decimalNumberFromBigInt(round.answer, decimals);
  if (!Number.isFinite(priceUsd) || priceUsd <= 0) {
    throw new Error("cap-vault: WTGXX Chainlink NAV is not a positive finite value");
  }
  return {
    ...asset,
    priceUsd,
    priceSourceId: `chainlink-nav:${params.oracleAddress.toLowerCase()}`,
    priceObservedAt: round.updatedAt,
  };
}

export function adaptCapVaultState(args: {
  assets: CapVaultAssetState[];
  supplyUsd: number | null;
  contractAddress: string;
  redemptionFeeBps?: number | null;
}): AdapterResult {
  const warnings: LiveReserveWarning[] = [];
  const activeAssets = args.assets.filter((asset) => asset.totalSupplied > 0);
  const unknownAssets = activeAssets.filter((asset) => asset.configured === false);
  for (const asset of unknownAssets) {
    warnings.push(reserveDegradedWarning(
      "unknown-vault-asset",
      `Cap vault returned unconfigured asset "${asset.name}" (${asset.address}); exposure is classified high risk`,
    ));
  }
  const unknownUsdLikeAssets = unknownAssets.filter((asset) => (
    asset.priceUsd == null && isRecognizedUsdLikeReserve(asset)
  ));
  for (const asset of unknownUsdLikeAssets) {
    warnings.push(reserveInfoWarning(
      "cap-vault-unknown-asset-peg-assumed",
      `Cap vault unconfigured asset "${asset.name}" (${asset.address}) is recognized as USD-like; valued at 1 USD per unit`,
    ));
  }
  const unpricedNonUsdAssets = activeAssets.filter((asset) => (
    asset.configured !== false
    && asset.priceUsd == null
    && !isRecognizedUsdLikeReserve(asset)
  ));
  if (unpricedNonUsdAssets.length > 0) {
    throw new Error(
      `cap-vault configured non-USD-like asset(s) missing priceUsd: ${unpricedNonUsdAssets.map((a) => a.name).join(", ")}`,
    );
  }
  const pegAssumedAssets = activeAssets.filter((asset) => (
    asset.configured !== false
    && asset.priceUsd == null
    && isRecognizedUsdLikeReserve(asset)
  ));
  if (pegAssumedAssets.length > 0) {
    warnings.push(reserveInfoWarning(
      "cap-vault-peg-assumed",
      `Cap vault asset(s) without configured priceUsd treated as 1 USD per unit: ${pegAssumedAssets.map((a) => a.name).join(", ")}`,
    ));
  }
  const totalReserveUsd = activeAssets.reduce(
    (sum, asset) => sum + asset.totalSupplied * priceForCapAsset(asset),
    0,
  );
  const outputValuation = buildOutputValuation({
    assets: args.assets,
    totalReserveUsd,
    supplyUsd: args.supplyUsd,
  });
  const immediateRedeemableUsd = activeAssets.reduce(
    (sum, asset) => sum + (asset.paused ? 0 : Math.max(0, asset.available) * priceForCapAsset(asset)),
    0,
  );
  const capacityRatioOfSupply = args.supplyUsd != null && args.supplyUsd > 0
    ? immediateRedeemableUsd / args.supplyUsd : undefined;
  const pausedAssets = activeAssets.filter((asset) => asset.paused === true);
  for (const asset of pausedAssets) {
    warnings.push(reserveDegradedWarning(
      "cap-asset-paused",
      `Cap vault asset "${asset.name}" is paused and excluded from immediate redeemable capacity`,
    ));
  }
  const statusUnavailableAssets = activeAssets.filter((asset) => asset.paused == null || asset.pausedStatusUnavailable);
  for (const asset of statusUnavailableAssets) {
    warnings.push(reserveInfoWarning(
      "cap-vault-asset-status-unavailable",
      `Cap vault asset "${asset.name}" paused status could not be read; direct capacity and route claims are withheld`,
    ));
  }

  let unmappedStrategyUsd = 0;
  const rows = activeAssets.flatMap((asset) => {
    if (!asset.deployment) {
      return [{ sourceKey: `cap-vault:${asset.address}`, name: asset.name, units: asset.totalSupplied, exposure: asset, asset }];
    }
    const split = deploymentRows(asset, asset.deployment);
    if (split.unmappedUnits > 0) {
      unmappedStrategyUsd += split.unmappedUnits * priceForCapAsset(asset);
      warnings.push((split.material ? reserveDegradedWarning : reserveInfoWarning)(
        "cap-vault-unmapped-strategy",
        `Cap placed ${split.unmappedUnits} ${asset.name} in strategies outside the reviewed list`,
      ));
    }
    return split.rows.map((row) => ({ ...row, asset }));
  });

  return {
    // With a missing pause flag, counting every possibly open asset is only an upper bound.
    ...(statusUnavailableAssets.length ? { redemptionHoldLimits: {
      capacityUsd: immediateRedeemableUsd, capacityRatioOfSupply, feeBps: args.redemptionFeeBps ?? undefined,
    } } : {}),
    ...(immediateRedeemableUsd === 0 ? { redemptionHoldBlocked: true } : {}),
    slices: slicesFromValues(rows.map(({ sourceKey, name, units, exposure, asset }: {
      sourceKey: string; name: string; units: number; asset: CapVaultAssetState;
      exposure: Pick<ReserveSlice, "risk" | "coinId" | "depType">;
    }) => ({
      sourceKey,
      name,
      value: units * priceForCapAsset(asset),
      risk: exposure.risk,
      ...(exposure.coinId ? { coinId: exposure.coinId } : {}),
      ...(exposure.depType ? { depType: exposure.depType } : {}),
    }))),
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      ...notApplicableFreshnessMetadata({ proofKind: "cap-vault-onchain" }),
      contractAddress: args.contractAddress,
      assetCount: activeAssets.length,
      pausedAssetCount: pausedAssets.length,
      totalReserveUsd,
      unknownExposurePct: totalReserveUsd > 0
        ? unknownAssets.reduce((sum, asset) => sum + asset.totalSupplied * priceForCapAsset(asset), unmappedStrategyUsd) / totalReserveUsd * 100
        : 0,
      ...(args.supplyUsd != null ? { supplyUsd: args.supplyUsd } : {}),
      assets: activeAssets.map((asset) => ({
        address: asset.address,
        name: asset.name,
        totalSupplied: asset.totalSupplied,
        totalBorrowed: asset.totalBorrowed,
        available: asset.available,
        paused: asset.paused,
        ...(asset.priceUsd != null ? { priceUsd: asset.priceUsd } : {}),
        ...(asset.configured === false ? { configured: false } : {}),
      })),
      ...(statusUnavailableAssets.length === 0 ? buildRedemptionSnapshotMetadata({
        capacityUsd: immediateRedeemableUsd,
        capacityRatioOfSupply,
        capacityKind: "live-direct-bounded",
        freshnessKind: "same-run-onchain",
        routeStatus: immediateRedeemableUsd > 0 && pausedAssets.length === 0
          ? "open"
          : immediateRedeemableUsd > 0
            ? "degraded"
            : pausedAssets.length > 0 ? "paused" : "degraded",
        routeStatusSource: "onchain",
        routeObserved: true,
        holderEligibility: "any-holder",
        settlementDelaySec: 0,
        sourceUrls: ["https://docs.cap.app/concepts/vault"],
        feeBps: args.redemptionFeeBps,
        ...(outputValuation ? { outputValuation } : {}),
      }) : {}),
    },
  };
}

export const fetchCapVaultReserves: AdapterFn = async (coin, config, signal, ctx) => {
  const input = requireOnchainInput(config.inputs.primary, ADAPTER_KEY);
  const params = parseLiveReserveAdapterParams(ADAPTER_KEY, config.params);
  const deployment = coin.contracts?.find((item) => item.chain === input.chain);
  const contractAddress = deployment?.address;
  if (!contractAddress) {
    throw new Error(`${ADAPTER_KEY} could not find a ${input.chain} contract for ${coin.id}`);
  }

  const assetConfigs = normalizeAssetConfigs(config);
  const plan = await pinnedBlockPlan({ chain: input.chain, signal, ctx, rpcUrl: params.rpcUrl, fallbackRpcUrl: params.fallbackRpcUrl });
  ctx = plan.ctx;
  const onchain = bindAdapterCalls(input, params, signal, ctx);
  const assetsRaw = await onchain.raw(contractAddress, ASSETS_SELECTOR);
  const assetAddresses = decodeAddressArrayWord(assetsRaw) ?? [];
  if (assetAddresses.length === 0) {
    throw new Error(`${ADAPTER_KEY} assets() returned no assets for ${coin.id}`);
  }

  const [tokenSupplyRaw, shareDecimals, redeemFeeRaw] = await Promise.all([
    onchain.uint256(contractAddress, TOTAL_SUPPLY_SELECTOR),
    onchain.uint256(contractAddress, DECIMALS_SELECTOR),
    onchain.uint256(contractAddress, GET_REDEEM_FEE_SELECTOR),
  ]);
  const decimals = deployment.decimals;
  if (decimals == null || shareDecimals !== BigInt(decimals)) {
    throw new Error(`${ADAPTER_KEY}: share decimals unavailable or inconsistent with catalog`);
  }
  const supplyUsd = tokenSupplyRaw != null ? decimalNumberFromBigInt(tokenSupplyRaw, decimals) : null;
  const redemptionFeeBps = redeemFeeRaw != null ? redeemFeeBpsFromRay(redeemFeeRaw) : null;

  const readDeployment = async (
    asset: string, decimals: number, deployment: CapVaultDeploymentConfig,
  ): Promise<CapVaultDeploymentState> => {
    const results = await fetchOnchainMulticall3({
      calls: [
        { label: "reserve-vault", contract: contractAddress, data: `${FRACTIONAL_RESERVE_VAULT_SELECTOR}${encodeAddress(asset)}` },
        { label: "invested", contract: contractAddress, data: `${LOANED_SELECTOR}${encodeAddress(asset)}` },
        { label: "uninvested", contract: deployment.reserveVault, data: TOTAL_IDLE_SELECTOR },
        ...deployment.strategies.flatMap((strategy, index) => [
          { label: `debt-${index}`, contract: deployment.reserveVault, data: `${STRATEGIES_SELECTOR}${encodeAddress(strategy.address)}` },
          { label: `held-${index}`, contract: strategy.holding, data: encodeBalanceOfCallData(strategy.address) },
          { label: `held-decimals-${index}`, contract: strategy.holding, data: DECIMALS_SELECTOR },
        ]),
      ],
      signal, ctx, chain: input.chain, rpcUrl: params.rpcUrl, fallbackRpcUrl: params.fallbackRpcUrl,
    });
    const word = (label: string) => multicallResultOrNull(results, label);
    const decodeUint = strictUint256Decoder(ADAPTER_KEY);
    if (strictAddressDecoder(ADAPTER_KEY)(word("reserve-vault"), "fractionalReserveVault()") !== deployment.reserveVault.toLowerCase()) {
      throw new Error(`${ADAPTER_KEY}: fractional reserve vault for ${asset} is not the reviewed contract`);
    }
    return {
      loans: deployment.loans,
      invested: decimalNumberFromBigInt(decodeUint(word("invested"), "loaned()"), decimals),
      uninvested: decimalNumberFromBigInt(decodeUint(word("uninvested"), "totalIdle()"), decimals),
      strategies: deployment.strategies.map((strategy, index) => ({
        ...strategy,
        debt: decimalNumberFromBigInt(
          decodeUint(decodeAbiWordAt(word(`debt-${index}`), STRATEGY_CURRENT_DEBT_WORD), `strategies(${strategy.address})`), decimals,
        ),
        held: decimalNumberFromBigInt(
          decodeUint(word(`held-${index}`), `${strategy.name} balance`),
          validateDecimals(decodeUint(word(`held-decimals-${index}`), `${strategy.name} decimals`), `${strategy.name} decimals`),
        ),
      })),
    };
  };

  const assetStates = await mapWithConcurrency(assetAddresses, 4, async (address) => {
    const encodedAddress = encodeAddress(address);
    const [decimalsRaw, totalSuppliesRaw, totalBorrowsRaw, availableRaw, pausedRaw] = await Promise.all([
      onchain.uint256(address, DECIMALS_SELECTOR),

      onchain.uint256(contractAddress, `${TOTAL_SUPPLIES_SELECTOR}${encodedAddress}`),
      onchain.uint256(contractAddress, `${TOTAL_BORROWS_SELECTOR}${encodedAddress}`),
      onchain.uint256(contractAddress, `${AVAILABLE_BALANCE_SELECTOR}${encodedAddress}`),
      onchain.raw(contractAddress, `${PAUSED_SELECTOR}${encodedAddress}`),
    ]);

    // Fail closed: required reads must not be null. A partial RPC failure
    // would otherwise silently drop an asset or mis-scale values.
    if (decimalsRaw == null) {
      throw new Error(`${ADAPTER_KEY}: failed to read decimals() for asset ${address}`);
    }
    if (totalSuppliesRaw == null) {
      throw new Error(`${ADAPTER_KEY}: failed to read totalSupplies() for asset ${address}`);
    }
    if (totalBorrowsRaw == null) {
      throw new Error(`${ADAPTER_KEY}: failed to read totalBorrows() for asset ${address}`);
    }
    if (availableRaw == null) {
      throw new Error(`${ADAPTER_KEY}: failed to read available() for asset ${address}`);
    }

    const decimals = validateDecimals(decimalsRaw, `${ADAPTER_KEY}: decimals() for asset ${address}`);
    const paused = decodeStrictBoolWord(pausedRaw);
    const pausedStatusUnavailable = paused == null;

    const assetConfig = resolveAssetConfig(address, assetConfigs);
    const deployment = assetConfig.deployment && totalSuppliesRaw > 0n
      ? await readDeployment(address, decimals, assetConfig.deployment)
      : null;
    return {
      address,
      name: assetConfig.name,
      risk: assetConfig.risk,
      ...(assetConfig.coinId ? { coinId: assetConfig.coinId } : {}),
      ...(assetConfig.depType ? { depType: assetConfig.depType } : {}),
      configured: assetConfigs.has(address.toLowerCase()),
      decimals,
      totalSupplied: decimalNumberFromBigInt(totalSuppliesRaw, decimals),
      totalBorrowed: decimalNumberFromBigInt(totalBorrowsRaw, decimals),
      available: decimalNumberFromBigInt(availableRaw, decimals),
      paused,
      pausedStatusUnavailable,
      ...(assetConfig.priceUsd != null ? { priceUsd: assetConfig.priceUsd } : {}),
      ...(deployment ? { deployment } : {}),
    } satisfies CapVaultAssetState;
  });

  const now = ctx?.nowSec ?? Math.floor(Date.now() / 1000);
  const sourceBoundAssetStates = await mapWithConcurrency(
    assetStates,
    4,
    (asset) => resolveSourceBoundOutputPrice(asset, onchain, now),
  );

  const result = adaptCapVaultState({
    assets: sourceBoundAssetStates,
    supplyUsd,
    contractAddress,
    redemptionFeeBps,
  });
  return { ...result, metadata: { ...result.metadata, observedBlock: plan.observedBlock } };
};
