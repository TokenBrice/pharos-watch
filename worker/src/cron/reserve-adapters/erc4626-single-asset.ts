import { toFunctionSelector } from "viem/utils";
import type { ReserveSlice } from "@shared/types/reserves";
import type { LiveReserveWarning } from "@shared/types/live-reserves";
import {
  parseLiveReserveAdapterParams,
  type LiveReserveAdapterParamsByKey,
} from "@shared/lib/live-reserve-adapters";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import {
  DECIMALS_SELECTOR,
  PAUSED_SELECTOR,
  TOTAL_SUPPLY_SELECTOR,
  encodeAddress,
  encodeBalanceOfCallData,
  encodeUint256,
} from "../../lib/evm-selectors";
import { mapWithConcurrency } from "../../lib/concurrency";
import type { AdapterContext, AdapterFn } from "./types";
import { decodeNonZeroAddressWord, decodeStrictAddressWord, decodeStrictBoolWord, decodeUint256Word, strictUint256Decoder } from "../../lib/evm-abi-codec";
import { MULTICALL3_ADDRESS } from "../../lib/evm-rpc";
import { resolveCoinContractAddress } from "../../lib/reserve-observation/evm";
import {
  fetchOnchainMulticall3,
  notApplicableFreshnessMetadata,
  requireOnchainInput,
  reserveDegradedWarning,
} from "./helpers";
import {
  SOURCE_TOTAL_RECONCILIATION_THRESHOLD_PCT,
  compositionPctFromRaw,
  ratioFromRaw,
} from "./slice-math";
import {
  CORE_SELECTOR,
  GATEWAY_ENTRY_POINT_ROLE_CALLDATA,
  GATEWAY_RECEIPT_TOKEN_CALLDATA,
  GATEWAY_STAKED_TOKEN_CALLDATA,
  GATEWAY_YIELD_SHARING_CALLDATA,
  INFINIFI_GATEWAY,
  INFINIFI_RECEIPT_DECIMALS,
  INFINIFI_RECEIPT_TOKEN,
  UNACCRUED_YIELD_SELECTOR,
  YIELD_SHARING_SELECTOR,
  decodeInt256Word,
} from "./infinifi";
import { indexMulticallData, pinnedBlockPlan } from "../../lib/reserve-observation/evm-observation-plan";
import { hasDegradingWarnings } from "./validate";
import { reserveInfoWarning } from "./warnings";
import {
  ERC4626_ASSET_SELECTOR,
  ERC4626_CONVERT_TO_ASSETS_SELECTOR,
  ERC4626_TOTAL_ASSETS_SELECTOR,
  computeErc4626NavConsistencyFromResult,
  makeContractRawCaller,
} from "./erc4626";
import type { Erc4626CapacityPauseProbe, RedemptionCapacityTelemetry, Erc4626CapacityObservation } from "./erc4626/capacity-observation";
import {
  buildExecutableRedemptionCapacityTelemetry,
  finalizeErc4626RedemptionCapacity,
  observeConfiguredErc4626Capacity,
  projectErc4626RedemptionMetadata,
  projectErc4626RedemptionTelemetry,
} from "./erc4626/redemption-capacity";
import {
  hasExecutableRedemptionObserver,
  observeExecutableRedemptionRoute,
} from "../../lib/redemption-backstop-capacity/observers/executable-redemption-observers";
import { supportsLenderBookObservation } from "@shared/lib/safety-score-v9/lender-book-registry";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { parseIsoDateOrUtcInstantSec, reviewAdmissionSec } from "@shared/types/date-primitives";

const YEARN_V3_IS_SHUTDOWN_SELECTOR = "0xbf86d690";
/** A reviewed `unheldSliceName` explains only a small gap (percent of totalAssets()); a larger one is not what was reviewed. */
const UNHELD_SLICE_NAME_MAX_PCT = 0.1;
/** Standing-structure review horizon for ERC-4626 `deployedExposure` attributions (90 days). */
export const DEPLOYED_EXPOSURE_MAX_AGE_SEC =
  V9_CANDIDATE_POLICY_V1.policy.semantic.evidence.evidenceExpiry.standingStructureMaxAgeSec;

type Erc4626DeployedExposure = NonNullable<LiveReserveAdapterParamsByKey["erc4626-single-asset"]["deployedExposure"]>;

function evaluateDeployedExposure(
  exposure: Erc4626DeployedExposure,
  nowSec: number,
): { valid: true; exposure: Erc4626DeployedExposure } | { valid: false; reason: string } {
  // Date-only reviews admit after their UTC day elapses (reviewAdmissionSec);
  // age counts from UTC midnight, matching admitV10ReserveObservation.
  if (reviewAdmissionSec(exposure.reviewedAt) > nowSec) {
    return {
      valid: false,
      reason: `Reviewed deployedExposure date ${exposure.reviewedAt} is not yet admitted at the run clock; deployed share stays unattributed`,
    };
  }
  const ageSec = nowSec - parseIsoDateOrUtcInstantSec(exposure.reviewedAt);
  if (ageSec > DEPLOYED_EXPOSURE_MAX_AGE_SEC) {
    const ageDays = Math.floor(ageSec / 86_400);
    const maxDays = Math.floor(DEPLOYED_EXPOSURE_MAX_AGE_SEC / 86_400);
    return {
      valid: false,
      reason: `Reviewed deployedExposure (${exposure.reviewedAt}, ${ageDays}d old) exceeded the ${maxDays}d standing-structure review budget; deployed share stays unattributed`,
    };
  }
  return { valid: true, exposure };
}

type Erc4626WrapperProfile = Pick<LiveReserveAdapterParamsByKey["erc4626-single-asset"],
  "redemptionLiquidity" | "redemptionRoute" | "walletCashAccounting">;

function wrapperCapacityProfile(coinId: string, params: Erc4626WrapperProfile) {
  const configured = params.redemptionLiquidity;
  const usesInfiniFiUnstake = params.redemptionRoute === "infinifi-unstake";
  const usesExecutableRedemptionRoute = !usesInfiniFiUnstake && hasExecutableRedemptionObserver(coinId);
  const usesSfrxusdCrosschainRoute = configured?.source === "fraxtal-hop-withdrawable";
  return {
    configured,
    usesInfiniFiUnstake,
    usesExecutableRedemptionRoute,
    usesSfrxusdCrosschainRoute,
    usesGenericBatch: !usesExecutableRedemptionRoute && !usesSfrxusdCrosschainRoute,
    probesYearnShutdown: configured?.source === "yearn-v3-withdrawable",
    excludesWalletCash: params.walletCashAccounting?.mode === "excluded" || configured?.source === "morpho-vault-v1",
  };
}

// Underlying units count as USD only for a tracked, non-NAV USD stablecoin.
function isTrackedParUsdContract(chain: string, address: string): boolean {
  for (const meta of WORKER_TRACKED_META_BY_ID.values()) {
    if (meta.flags.pegCurrency !== "USD" || meta.flags.navToken) continue;
    if (meta.contracts?.some((c) => c.chain === chain && c.address.toLowerCase() === address)) return true;
  }
  return false;
}

type Erc4626Params = LiveReserveAdapterParamsByKey["erc4626-single-asset"];
/** sUSDS-style share rates carry 27 decimals; probe at that scale to keep the holding value exact. */
const HOLDING_RATE_PROBE = 10n ** 27n;

/**
 * Value of the reviewed ERC-4626 position held by the contract that takes this
 * vault's idle assets, in vault-asset units. Null when any read or identity
 * check fails, so the deployed share stays unattributed instead of guessed.
 */
async function readDeployedHoldingRaw(
  holding: NonNullable<Erc4626Params["deployedHolding"]>,
  vault: string,
  underlyingDecimals: bigint | null,
  batchOptions: Omit<Parameters<typeof fetchOnchainMulticall3>[0], "calls">,
): Promise<bigint | null> {
  const results = await fetchOnchainMulticall3({
    ...batchOptions,
    calls: [
      { label: "taker", contract: vault, data: `${toFunctionSelector("hasRole(bytes32,address)")}${holding.takerRole.slice(2)}${encodeAddress(holding.holder)}` },
      { label: "asset", contract: holding.token, data: ERC4626_ASSET_SELECTOR },
      { label: "balance", contract: holding.token, data: encodeBalanceOfCallData(holding.holder) },
      { label: "rate", contract: holding.token, data: `${ERC4626_CONVERT_TO_ASSETS_SELECTOR}${encodeUint256(HOLDING_RATE_PROBE)}` },
      { label: "decimals", contract: holding.tokenAsset, data: DECIMALS_SELECTOR },
    ],
  });
  const word = indexMulticallData("erc4626-single-asset", results);
  const [balance, rate, decimals] = ["balance", "rate", "decimals"].map((label) => decodeUint256Word(word(label)));
  if (
    decodeStrictBoolWord(word("taker")) !== true || decodeStrictAddressWord(word("asset")) !== holding.tokenAsset.toLowerCase()
    || balance == null || rate == null || rate === 0n || decimals == null || decimals > 36n || underlyingDecimals == null
  ) return null;
  return balance * rate * 10n ** underlyingDecimals / (HOLDING_RATE_PROBE * 10n ** decimals);
}

/** Totals and idle balances of the token's other-chain vaults. A partial book is never published. */
async function readAdditionalVaults(
  vaults: NonNullable<Erc4626Params["additionalVaults"]>,
  underlyingDecimals: bigint | null,
  options: { signal: AbortSignal; ctx?: AdapterContext; timeoutMs: number },
) {
  return mapWithConcurrency(vaults, 2, async (vault) => {
    const rpc = { ...options, chain: vault.chain, rpcUrl: vault.rpcUrl, fallbackRpcUrl: vault.fallbackRpcUrl };
    const plan = await pinnedBlockPlan({ ...rpc, ctx: { ...options.ctx, observedBlock: undefined } });
    const results = await fetchOnchainMulticall3({
      ...rpc,
      ctx: plan.ctx,
      calls: [
        { label: "asset", contract: vault.address, data: ERC4626_ASSET_SELECTOR },
        { label: "total", contract: vault.address, data: ERC4626_TOTAL_ASSETS_SELECTOR },
        { label: "idle", contract: vault.assetAddress, data: encodeBalanceOfCallData(vault.address) },
        { label: "decimals", contract: vault.assetAddress, data: DECIMALS_SELECTOR },
      ],
    });
    const word = indexMulticallData("erc4626-single-asset", results);
    const [totalRaw, idleRaw, decimals] = ["total", "idle", "decimals"].map((label) => decodeUint256Word(word(label)));
    if (
      decodeStrictAddressWord(word("asset")) !== vault.assetAddress.toLowerCase()
      || totalRaw == null || idleRaw == null || decimals == null || decimals !== underlyingDecimals
    ) {
      throw new Error(`ERC-4626 vault on ${vault.chain} could not be read or does not match its reviewed asset`);
    }
    return { ...vault, totalRaw, heldRaw: idleRaw < totalRaw ? idleRaw : totalRaw, observedBlock: plan.observedBlock };
  });
}

export const fetchErc4626SingleAssetReserves: AdapterFn = async (coin, config, signal, _ctx) => {
  const primaryInput = requireOnchainInput(config.inputs.primary, "erc4626-single-asset");
  const params = parseLiveReserveAdapterParams("erc4626-single-asset", config.params);
  const sliceConfig = params.slice;
  const expectedAssetAddress = sliceConfig.expectedAssetAddress?.toLowerCase();
  const contractAddress = resolveCoinContractAddress(coin, primaryInput.chain);
  if (!contractAddress) {
    throw new Error(`No ${primaryInput.chain} contract configured for ${coin.id}`);
  }

  const timeout = 12_000;
  const rpcOptions = {
    signal,
    ctx: _ctx,
    chain: primaryInput.chain,
    rpcUrl: params.rpcUrl,
    fallbackRpcUrl: params.fallbackRpcUrl,
    timeoutMs: timeout,
  };
  const {
    configured, usesInfiniFiUnstake, usesExecutableRedemptionRoute, usesSfrxusdCrosschainRoute,
    usesGenericBatch, probesYearnShutdown, excludesWalletCash,
  } = wrapperCapacityProfile(coin.id, params);
  if (usesInfiniFiUnstake && (coin.id !== "siusd-infinifi" || primaryInput.chain !== "ethereum")) {
    throw new Error("InfiniFi unstake observation requires the Ethereum siUSD vault");
  }
  // Resolve the optional module before starting the timed observation. Its
  // network work still follows the ordinary reserve and redemption probes.
  const lenderBook = supportsLenderBookObservation(config) ? await import("./erc4626/morpho") : null;
  // Reserve-backed observers already resolve a lagged block. Use their clock
  // for the vault too, so the capacity numerator and supply share one state.
  const executableObservation = usesExecutableRedemptionRoute ? await observeExecutableRedemptionRoute(
    coin.id, contractAddress, signal, _ctx,
    { extraRpcUrls: [params.rpcUrl, params.fallbackRpcUrl].filter((url): url is string => Boolean(url)) },
  ) : null;
  const vault = executableObservation?.vault;
  if (vault && (vault.chain !== primaryInput.chain || vault.address.toLowerCase() !== contractAddress.toLowerCase())) {
    throw new Error(`ERC-4626 executable vault identity mismatch for ${coin.id}`);
  }
  const observedBlock = executableObservation ? {
    chain: primaryInput.chain, number: executableObservation.blockNumber, timestamp: executableObservation.sourceTimestamp,
  } : _ctx?.observedBlock;
  if (observedBlock && _ctx?.observedBlock && (observedBlock.number !== _ctx.observedBlock.number
    || observedBlock.chain !== _ctx.observedBlock.chain || observedBlock.timestamp !== _ctx.observedBlock.timestamp)) {
    throw new Error(`ERC-4626 executable observation block mismatch for ${coin.id}`);
  }
  const pin = await pinnedBlockPlan({
    ...rpcOptions, ctx: { ..._ctx, observedBlock }, requireHash: usesInfiniFiUnstake,
  });
  const batchOptions = {
    ...rpcOptions,
    ctx: pin.ctx,
    ...(usesInfiniFiUnstake ? { stateBlockHash: pin.observedBlock.blockHash } : {}),
  };
  const call = makeContractRawCaller({ ...batchOptions, contractAddress, rpcMode: primaryInput.rpcMode });

  let pauseProbe: Erc4626CapacityPauseProbe = { paused: null, shutdown: null };
  let assetResult: string | null = null;
  let totalAssetsResult: string | null = null;
  let totalSupplyResult: string | null;
  let stateWord: ReturnType<typeof indexMulticallData> = () => null;
  const locks = params.redemptionLock ?? [];
  let settlementDelaySec: number | undefined;
  let unstakeWindowSec: number | undefined;
  let lockPaused = false;

  if (usesGenericBatch || locks.length > 0) {
    const stateResults = await fetchOnchainMulticall3({
      calls: [
        ...(!vault ? [
          { label: "asset", contract: contractAddress, data: ERC4626_ASSET_SELECTOR },
          { label: "total-assets", contract: contractAddress, data: ERC4626_TOTAL_ASSETS_SELECTOR },
        ] : []),
        { label: "total-supply", contract: contractAddress, data: TOTAL_SUPPLY_SELECTOR },
        { label: "paused", contract: contractAddress, data: PAUSED_SELECTOR },
        ...(usesInfiniFiUnstake ? [
          { label: "block-number", contract: MULTICALL3_ADDRESS, data: toFunctionSelector("getBlockNumber()") },
          { label: "gateway-paused", contract: INFINIFI_GATEWAY, data: PAUSED_SELECTOR },
          { label: "gateway-staked-token", contract: INFINIFI_GATEWAY, data: GATEWAY_STAKED_TOKEN_CALLDATA },
          { label: "gateway-receipt-token", contract: INFINIFI_GATEWAY, data: GATEWAY_RECEIPT_TOKEN_CALLDATA },
          { label: "gateway-yield-sharing", contract: INFINIFI_GATEWAY, data: GATEWAY_YIELD_SHARING_CALLDATA },
          { label: "gateway-core", contract: INFINIFI_GATEWAY, data: CORE_SELECTOR },
          { label: "vault-yield-sharing", contract: contractAddress, data: YIELD_SHARING_SELECTOR },
        ] : []),
        // Asset-targeted locks read the reviewed expected asset; the asset()
        // identity check below rejects the snapshot if that address drifted.
        ...locks.map((lock, index) => ({
          label: `redemption-lock-${index}`,
          contract: lock.target === "asset" ? expectedAssetAddress! : contractAddress,
          data: lock.selector.startsWith("0x") ? lock.selector : toFunctionSelector(lock.selector),
        })),
        ...(probesYearnShutdown
          ? [{ label: "yearn-shutdown", contract: contractAddress, data: YEARN_V3_IS_SHUTDOWN_SELECTOR }]
          : []),
      ],
      ...batchOptions,
    });
    stateWord = indexMulticallData("erc4626-single-asset", stateResults);
    assetResult = stateWord("asset");
    totalAssetsResult = stateWord("total-assets");
    totalSupplyResult = stateWord("total-supply");
    pauseProbe = {
      paused: decodeStrictBoolWord(stateWord("paused")),
      shutdown: probesYearnShutdown
        ? decodeStrictBoolWord(stateWord("yearn-shutdown"))
        : null,
    };
    for (const [index, lock] of locks.entries()) {
      const result = stateWord(`redemption-lock-${index}`);
      if (lock.kind === "paused-bool") {
        const paused = decodeStrictBoolWord(result);
        if (paused == null) throw new Error(`ERC-4626 redemption lock ${lock.selector} unreadable for ${coin.id}`);
        lockPaused ||= paused;
      } else {
        const seconds = decodeUint256Word(result);
        if (seconds == null || seconds > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new Error(`ERC-4626 redemption lock ${lock.selector} malformed or unreadable for ${coin.id}`);
        }
        if (lock.kind === "cooldown-seconds") {
          settlementDelaySec = Math.max(settlementDelaySec ?? 0, Number(seconds));
        } else {
          unstakeWindowSec = Math.max(unstakeWindowSec ?? 0, Number(seconds));
        }
      }
    }
  } else {
    if (!vault) {
      [assetResult, totalAssetsResult] = await Promise.all([
        call(ERC4626_ASSET_SELECTOR),
        call(ERC4626_TOTAL_ASSETS_SELECTOR),
      ]);
    }
    totalSupplyResult = await call(TOTAL_SUPPLY_SELECTOR);
  }

  if (!vault && !totalAssetsResult) {
    throw new Error(`ERC-4626 totalAssets() call failed for ${coin.id}`);
  }
  const decodeAmount = strictUint256Decoder(`ERC-4626 ${coin.id}`);
  const totalAssetsRaw = vault?.totalAssetsRaw ?? decodeAmount(totalAssetsResult!, "totalAssets()");
  if (totalAssetsRaw <= 0n) {
    throw new Error(`ERC-4626 totalAssets() is zero for ${coin.id}`);
  }

  const warnings: LiveReserveWarning[] = [];
  const assetAddress = vault?.assetAddress ?? (assetResult ? decodeStrictAddressWord(assetResult as `0x${string}`) : null);
  if (!assetAddress && expectedAssetAddress) {
    throw new Error(
      `ERC-4626 asset() could not be read for ${coin.id}; expected ${expectedAssetAddress}`,
    );
  }
  if (
    assetAddress
    && expectedAssetAddress
    && assetAddress !== expectedAssetAddress
  ) {
    throw new Error(
      `ERC-4626 asset() returned ${assetAddress}, expected ${expectedAssetAddress} for ${coin.id}`,
    );
  }

  // NAV cross-check: totalSupply() shares valued through convertToAssets() vs totalAssets()
  let totalSupplyRaw: bigint | undefined;
  if (totalSupplyResult != null) {
    totalSupplyRaw = decodeAmount(totalSupplyResult, "totalSupply()");
  }
  const yieldSharing = decodeNonZeroAddressWord(stateWord("gateway-yield-sharing"));
  const gatewayCore = decodeNonZeroAddressWord(stateWord("gateway-core"));
  const dependentCalls = [
    ...(totalSupplyRaw != null && totalSupplyRaw > 0n
      ? [{
          label: "convert-to-assets",
          contract: contractAddress,
          data: `${ERC4626_CONVERT_TO_ASSETS_SELECTOR}${encodeUint256(totalSupplyRaw)}`,
        }]
      : []),
    ...(yieldSharing != null ? [
      { label: "unaccrued-yield", contract: yieldSharing, data: UNACCRUED_YIELD_SELECTOR },
      { label: "yield-sharing-core", contract: yieldSharing, data: CORE_SELECTOR },
    ] : []),
    // The first batch supplies the Core target. YieldSharing must confirm it in this batch.
    ...(gatewayCore != null
      ? [{ label: "gateway-entry-point-role", contract: gatewayCore, data: GATEWAY_ENTRY_POINT_ROLE_CALLDATA }]
      : []),
    ...(assetAddress && !vault ? [{
      label: "idle-underlying-balance", contract: assetAddress, data: encodeBalanceOfCallData(contractAddress),
    }] : []),
    ...(assetAddress && vault?.assetDecimals == null
      ? [{ label: "underlying-decimals", contract: assetAddress, data: DECIMALS_SELECTOR }]
      : []),
  ];
  const dependentWord = indexMulticallData("erc4626-single-asset", dependentCalls.length
    ? await fetchOnchainMulticall3({ calls: dependentCalls, ...batchOptions })
    : null);
  const convertResult = dependentWord("convert-to-assets");
  if (convertResult != null) decodeAmount(convertResult, "convertToAssets()");
  const navCheck = computeErc4626NavConsistencyFromResult({
    totalAssetsRaw,
    totalSupplyRaw,
    convertResult,
    warningCode: "erc4626-nav-divergence",
  });
  const idleBalanceResult = dependentWord("idle-underlying-balance");
  const decimalsResult = dependentWord("underlying-decimals");
  const idleUnderlyingBalanceRaw = vault?.idleUnderlyingBalanceRaw ?? decodeUint256Word(idleBalanceResult);
  const underlyingDecimalsRaw = vault?.assetDecimals != null ? BigInt(vault.assetDecimals) : decodeUint256Word(decimalsResult);
  const { navConsistencyRatio, convertToAssetsRaw } = navCheck;
  warnings.push(...navCheck.warnings);

  let redemptionCapacity: RedemptionCapacityTelemetry | null = null;
  let configuredCapacity: Erc4626CapacityObservation | null = null;
  let unstakeRatioCeiling: number | undefined;
  let unstakeUnavailableReason: string | undefined;
  let redemptionHoldBlocked = false;
  if (usesInfiniFiUnstake) {
    const { number: blockNumber, timestamp: sourceTimestamp } = pin.observedBlock;
    const gatewayPaused = decodeStrictBoolWord(stateWord("gateway-paused"));
    const unaccruedYield = decodeInt256Word(dependentWord("unaccrued-yield"));
    const core = decodeStrictAddressWord(dependentWord("yield-sharing-core"));
    const gatewayHasEntryPoint = decodeStrictBoolWord(dependentWord("gateway-entry-point-role"));
    const receipt = decodeStrictAddressWord(stateWord("gateway-receipt-token"));
    const staked = decodeStrictAddressWord(stateWord("gateway-staked-token"));
    const vaultYieldSharing = decodeStrictAddressWord(stateWord("vault-yield-sharing"));
    const observedBlock = decodeUint256Word(stateWord("block-number"));
    const convertible = decodeUint256Word(convertResult);
    // The cash-to-conversion ratio bounds even an unverified gate. Both amounts are in iUSD base units.
    const availableRaw = idleUnderlyingBalanceRaw != null && convertible != null && convertible > 0n
      ? (idleUnderlyingBalanceRaw < convertible ? idleUnderlyingBalanceRaw : convertible)
      : null;
    if (availableRaw != null && convertible != null) unstakeRatioCeiling = ratioFromRaw(availableRaw, convertible);
    // Inspect every decoded veto before the first missing sibling can short-circuit the probe.
    const mismatched = (left: string | null, right: string | null) =>
      left != null && (BigInt(left) === 0n || (right != null && left !== right));
    redemptionHoldBlocked = mismatched(assetAddress, INFINIFI_RECEIPT_TOKEN) ||
      mismatched(receipt, INFINIFI_RECEIPT_TOKEN) || mismatched(staked, contractAddress.toLowerCase()) ||
      mismatched(vaultYieldSharing, yieldSharing) || mismatched(core, gatewayCore) ||
      decodeUint256Word(stateWord("gateway-yield-sharing")) === 0n || decodeUint256Word(stateWord("gateway-core")) === 0n ||
      (observedBlock != null && observedBlock !== BigInt(blockNumber)) ||
      (underlyingDecimalsRaw != null && underlyingDecimalsRaw !== BigInt(INFINIFI_RECEIPT_DECIMALS)) ||
      gatewayPaused === true || pauseProbe.paused === true || gatewayHasEntryPoint === false ||
      (unaccruedYield != null && unaccruedYield < 0n) ||
      idleUnderlyingBalanceRaw === 0n || convertible === 0n || totalSupplyRaw === 0n;
    if (assetAddress !== INFINIFI_RECEIPT_TOKEN || receipt !== assetAddress ||
        staked !== contractAddress.toLowerCase() || yieldSharing == null || yieldSharing !== vaultYieldSharing) {
      unstakeUnavailableReason = "InfiniFi gateway, vault or YieldSharing identity could not be verified";
    } else if (observedBlock !== BigInt(blockNumber)) {
      unstakeUnavailableReason = "InfiniFi unstake observation block could not be verified";
    } else if (gatewayCore == null || core !== gatewayCore) {
      unstakeUnavailableReason = "InfiniFi YieldSharing Core identity could not be verified";
    } else if (gatewayHasEntryPoint == null) {
      unstakeUnavailableReason = "InfiniFi gateway ENTRY_POINT role could not be read";
    } else {
      const pauseReason = !gatewayHasEntryPoint ? "InfiniFi gateway lacks the ENTRY_POINT role in YieldSharing Core"
        : gatewayPaused === true ? "InfiniFi gateway is paused"
          : pauseProbe.paused === true ? "InfiniFi StakedToken is paused"
            : unaccruedYield != null && unaccruedYield < 0n ? "InfiniFi YieldSharing has unaccrued losses" : null;
      const paused = pauseReason != null;
      const capacityRaw = paused ? 0n : underlyingDecimalsRaw === BigInt(INFINIFI_RECEIPT_DECIMALS) ? availableRaw : null;
      if (!paused && (gatewayPaused == null || pauseProbe.paused == null || unaccruedYield == null)) {
        unstakeUnavailableReason = "InfiniFi unstake gate could not be read";
      } else if (capacityRaw == null) {
        unstakeUnavailableReason = "InfiniFi unstake backing could not be measured";
      } else {
        redemptionCapacity = {
          capacityRaw: capacityRaw.toString(),
          capacityRatioOfSupply: capacityRaw === 0n ? 0 : unstakeRatioCeiling,
          ...(capacityRaw === 0n ? { capacityUsd: 0 } : {}),
          underlyingDecimals: INFINIFI_RECEIPT_DECIMALS,
          capacitySource: "infinifi-unstake",
          capacityKind: "live-direct-bounded",
          freshnessKind: "same-run-onchain",
          blockNumber,
          sourceTimestamp,
          holderEligibility: "any-holder",
          outputAssetKeys: ["iusd-infinifi"],
          settlementDelaySec: 0,
          routeStatus: paused ? "paused" : "open",
          routeStatusSource: "onchain",
          routeStatusReason: pauseReason ?? "InfiniFi unstake gates are open and vault iUSD is measured at the same block",
        };
      }
    }
    if (unstakeUnavailableReason) {
      warnings.push(reserveInfoWarning("infinifi-unstake-unavailable", unstakeUnavailableReason));
    }
  } else if (assetAddress) {
    const supplyAssetsRaw = convertToAssetsRaw ?? totalAssetsRaw;
    if (executableObservation) {
      redemptionCapacity = buildExecutableRedemptionCapacityTelemetry(
        executableObservation,
        convertToAssetsRaw ?? totalAssetsRaw,
      );
      if (!redemptionCapacity) {
        throw new Error(
          `${coin.id} executable redemption observer returned invalid capacity telemetry`,
        );
      }
    } else {
      configuredCapacity = await observeConfiguredErc4626Capacity({
        coinId: coin.id,
        contractAddress,
        assetAddress,
        configured,
        idleCapacityRaw: excludesWalletCash ? null : idleUnderlyingBalanceRaw,
        underlyingDecimalsRaw,
        supplyAssetsRaw,
        call,
        signal,
        ctx: usesSfrxusdCrosschainRoute ? _ctx : pin.ctx,
        rpcMode: primaryInput.rpcMode,
        chain: primaryInput.chain,
        rpcUrl: params.rpcUrl,
        fallbackRpcUrl: params.fallbackRpcUrl,
        timeoutMs: timeout,
      });
      warnings.push(...(configuredCapacity?.warnings ?? []));

      // Route-openness evidence. The generic path already included these probes
      // in its state batch. Executable observers own their route state, while the
      // fraxtal hop manages its special cross-chain route independently.
      if (!usesGenericBatch && !usesSfrxusdCrosschainRoute) {
        const [pausedResult, shutdownResult] = await Promise.all([
          call(PAUSED_SELECTOR),
          probesYearnShutdown ? call(YEARN_V3_IS_SHUTDOWN_SELECTOR) : Promise.resolve(null),
        ]);
        pauseProbe = {
          paused: decodeStrictBoolWord(pausedResult),
          shutdown: probesYearnShutdown ? decodeStrictBoolWord(shutdownResult) : null,
        };
      }
      redemptionCapacity = finalizeErc4626RedemptionCapacity({
        supplyAssetsRaw,
        idleCapacityRaw: excludesWalletCash ? null : idleUnderlyingBalanceRaw,
        diagnosticIdleBalanceRaw: idleUnderlyingBalanceRaw,
        configured: configuredCapacity,
        pause: pauseProbe,
      });
      const underlyingPeg = (sliceConfig.coinId
        ? WORKER_TRACKED_META_BY_ID.get(sliceConfig.coinId)?.flags.pegCurrency
        : undefined) ?? coin.flags.pegCurrency;
      if (redemptionCapacity && underlyingPeg !== "USD") {
        redemptionCapacity = null;
        warnings.push(reserveInfoWarning(
          "erc4626-capacity-non-usd-unvalued",
          `Underlying denomination ${underlyingPeg} has no same-path USD valuation; nominal asset units are not USD redemption capacity`,
        ));
      } else if (
        redemptionCapacity
        && !sliceConfig.coinId
        && !isTrackedParUsdContract(primaryInput.chain, assetAddress)
      ) {
        // An untracked underlying (e.g. fxSP pool shares) is not proven par:
        // its units are not USD. Publish the unit-free share of backing and let
        // the consumer value it against supply; without a ratio, withhold.
        const { capacityUsd: _unvaluedUnits, ...ratioOnly } = redemptionCapacity;
        redemptionCapacity = ratioOnly.capacityRatioOfSupply != null ? ratioOnly : null;
      }
    }
  }
  // A withdrawal window limits when a matured request can execute; it is not
  // additional waiting time. Keep its measured duration separate from cooldown.
  if (redemptionCapacity) {
    if (settlementDelaySec != null) {
      redemptionCapacity.settlementDelaySec = Math.max(redemptionCapacity.settlementDelaySec ?? 0, settlementDelaySec);
    }
    if (
      executableObservation == null
      && ((redemptionCapacity.settlementDelaySec ?? 0) > 0 || (unstakeWindowSec ?? 0) > 0)
    ) {
      redemptionCapacity.capacityKind = "documented-bound";
    }
    if (params.redemptionRoute === "async-request") {
      // Held backing does not prove when any particular withdrawal request
      // can settle. Preserve the balance as a bound, never executable capacity.
      redemptionCapacity.capacityKind = "documented-bound";
      redemptionCapacity.settlementBoundUnproven = true;
    }
    if (lockPaused) {
      redemptionCapacity.routeStatus = "paused";
      redemptionCapacity.routeStatusSource = "onchain";
      redemptionCapacity.routeStatusReason = "Configured redemption pause flag is active on-chain";
    }
  }

  // totalAssets includes strategy accounting, not just tokens held by the vault.
  // An unreadable holding is unattributed, never an assumed token dependency.
  if (idleUnderlyingBalanceRaw == null) {
    warnings.push(reserveDegradedWarning(
      "erc4626-idle-balance-unavailable",
      "Vault underlying holdings could not be measured; reserve exposure is unattributed",
    ));
  }
  // MetaMorpho V1 excludes skimmable donations; an explicit reviewed exclusion
  // also covers vaults whose accounting and burn path omit wallet balances.
  // A reviewed idle/deployed split cannot be published from a clamped share:
  // when the wallet holds more than `totalAssets()` (donation, skim or stale
  // NAV accounting) the split is unknown, and clamping would report the
  // reviewed deployed leg as idle cash. Vaults without a reviewed split keep
  // publishing the single reviewed category at `totalAssets()`.
  const idleExcessRaw = idleUnderlyingBalanceRaw != null && !excludesWalletCash
    && idleUnderlyingBalanceRaw > totalAssetsRaw
    ? idleUnderlyingBalanceRaw - totalAssetsRaw
    : 0n;
  // The shared tolerance is a percentage; compare in basis points to stay exact.
  const idleExcessToleranceBps = BigInt(SOURCE_TOTAL_RECONCILIATION_THRESHOLD_PCT * 100);
  if (params.deployedExposure && idleExcessRaw * 10_000n > totalAssetsRaw * idleExcessToleranceBps) {
    throw new Error(
      `erc4626-single-asset ${coin.id} underlying balance ${idleUnderlyingBalanceRaw} exceeds totalAssets ${totalAssetsRaw}`,
    );
  }
  const heldRaw = idleUnderlyingBalanceRaw == null || excludesWalletCash
    ? 0n
    : idleUnderlyingBalanceRaw < totalAssetsRaw ? idleUnderlyingBalanceRaw : totalAssetsRaw;
  const additionalVaults = params.additionalVaults
    ? await readAdditionalVaults(params.additionalVaults, underlyingDecimalsRaw, { signal, ctx: _ctx, timeoutMs: timeout })
    : [];
  const bookRaw = additionalVaults.reduce((sum, vault) => sum + vault.totalRaw, totalAssetsRaw);
  const bookIdleRaw = additionalVaults.reduce((sum, vault) => sum + vault.heldRaw, heldRaw);
  const idlePct = compositionPctFromRaw(bookIdleRaw, bookRaw, "erc4626-single-asset idle share");
  const holding = params.deployedHolding;
  const holdingRaw = holding && idleUnderlyingBalanceRaw != null
    ? await readDeployedHoldingRaw(holding, contractAddress, underlyingDecimalsRaw, batchOptions)
    : null;
  // Attribute no more than the vault placed: the holder may also back other chains' vaults.
  const attributedRaw = holdingRaw == null ? 0n
    : holdingRaw < totalAssetsRaw - heldRaw ? holdingRaw : totalAssetsRaw - heldRaw;
  if (holding && holdingRaw == null) {
    warnings.push(reserveDegradedWarning(
      "erc4626-deployed-holding-unverified",
      `${holding.name} could not be read or no longer matches the reviewed holder; the deployed share is unattributed`,
    ));
  }
  // A reviewed `deployedExposure` covers the non-idle positions, not idle
  // holdings. Publish measured shares under distinct keys only while the review
  // is admitted and within the standing-structure expiry budget; expired,
  // not-yet-admitted, or unreadable holdings fall back to unattributed deployed
  // exposure while keeping the live snapshot and any Morpho lender book admitted.
  const nowSec = _ctx?.nowSec ?? Math.floor(Date.now() / 1000);
  let reviewedDeployedExposure: Erc4626DeployedExposure | null = null;
  if (params.deployedExposure) {
    const deployedReview = evaluateDeployedExposure(params.deployedExposure, nowSec);
    if (!deployedReview.valid) {
      warnings.push(reserveInfoWarning("erc4626-deployed-exposure-expired", deployedReview.reason));
    } else if (idleUnderlyingBalanceRaw != null) {
      reviewedDeployedExposure = deployedReview.exposure;
    }
  }
  const deployedPct = compositionPctFromRaw(bookRaw - bookIdleRaw, bookRaw, "erc4626-single-asset deployed share");
  const attributedPct = compositionPctFromRaw(attributedRaw, bookRaw, "erc4626-single-asset attributed share");
  const unknownExposurePct = params.pooledClaim ? 100 : reviewedDeployedExposure ? 0
    : attributedRaw > 0n
      ? compositionPctFromRaw(bookRaw - bookIdleRaw - attributedRaw, bookRaw, "erc4626-single-asset unattributed share")
      : 100 - idlePct;
  const slices: ReserveSlice[] = [];
  if (params.pooledClaim) {
    slices.push({
      sourceKey: `erc4626-single-asset:${primaryInput.chain}:${contractAddress.toLowerCase()}:pooled-claim`,
      name: sliceConfig.name,
      pct: 100,
      risk: sliceConfig.risk,
      assetClass: "protocol-position",
    });
    warnings.push(reserveInfoWarning(
      "erc4626-opaque-pooled-claim",
      "Whole-token pooled claim has unknown look-through; accounting asset and observed idle cash do not establish reserve allocation or token dependencies.",
    ));
  } else if (reviewedDeployedExposure) {
    if (idlePct > 0) {
      slices.push({
        sourceKey: `erc4626-single-asset:${primaryInput.chain}:${assetAddress}`,
        name: `${coin.name} idle underlying`,
        pct: idlePct,
        risk: sliceConfig.risk,
        ...(sliceConfig.coinId ? { coinId: sliceConfig.coinId } : {}),
        ...(sliceConfig.depType ? { depType: sliceConfig.depType } : {}),
      });
    }
    if (deployedPct > 0) {
      slices.push({
        sourceKey: `erc4626-single-asset:${primaryInput.chain}:${contractAddress.toLowerCase()}:deployed`,
        name: sliceConfig.name,
        pct: deployedPct,
        risk: sliceConfig.risk,
        ...(sliceConfig.coinId ? { coinId: sliceConfig.coinId } : {}),
        ...(sliceConfig.depType ? { depType: sliceConfig.depType } : {}),
      });
    }
    warnings.push(reserveInfoWarning(
      "erc4626-deployed-exposure-reviewed",
      `Deployed share ${deployedPct.toFixed(2)}% of totalAssets() is attributed to the reviewed slice: ${reviewedDeployedExposure.basis}`,
    ));
  } else {
    if (idlePct > 0) {
      slices.push({
        sourceKey: `erc4626-single-asset:${primaryInput.chain}:${assetAddress}`,
        name: idlePct === 100 ? sliceConfig.name : `${coin.name} idle underlying`,
        pct: idlePct,
        risk: sliceConfig.risk,
        ...(sliceConfig.coinId ? { coinId: sliceConfig.coinId } : {}),
        ...(sliceConfig.depType ? { depType: sliceConfig.depType } : {}),
      });
    }
    if (holding && attributedPct > 0) {
      slices.push({
        sourceKey: `erc4626-single-asset:${primaryInput.chain}:${holding.holder.toLowerCase()}:${holding.token.toLowerCase()}`,
        name: holding.name,
        pct: attributedPct,
        risk: holding.risk,
        ...(holding.coinId ? { coinId: holding.coinId } : {}),
        ...(holding.depType ? { depType: holding.depType } : {}),
      });
    }
    if (unknownExposurePct > 0) {
      slices.push({
        sourceKey: `erc4626-single-asset:${primaryInput.chain}:${contractAddress.toLowerCase()}:deployed`,
        name: idleUnderlyingBalanceRaw != null && params.unheldSliceName && unknownExposurePct <= UNHELD_SLICE_NAME_MAX_PCT
          ? params.unheldSliceName
          : `${coin.name} ${idleUnderlyingBalanceRaw == null ? "unattributed reserve exposure" : "deployed strategy positions"}`,
        pct: unknownExposurePct,
        risk: "high",
      });
    }
  }

  const onchainPaused = !usesInfiniFiUnstake && (lockPaused || pauseProbe.paused === true || pauseProbe.shutdown === true);
  const observedRoute = redemptionCapacity ?? configuredCapacity?.route;
  const routeStatus = onchainPaused ? "paused" as const : observedRoute?.routeStatus ?? "unknown" as const;
  const routeStatusSource = onchainPaused ? "onchain" as const : observedRoute?.routeStatusSource;
  const routeStatusReason = redemptionCapacity?.routeStatusReason
    ?? (onchainPaused
      ? "Vault pause or shutdown flag is active on-chain"
      : configuredCapacity?.route.routeStatusReason ?? unstakeUnavailableReason);
  const unboundedCrosschainRoute = !redemptionCapacity && configuredCapacity?.route.settlementBoundUnproven
    ? configuredCapacity.route
    : null;
  if (routeStatus === "paused") {
    const warning = unknownExposurePct === 0 && !hasDegradingWarnings(warnings)
      ? reserveInfoWarning
      : reserveDegradedWarning;
    warnings.push(warning("erc4626-redemption-paused", "ERC-4626 redemption route is paused on-chain"));
  }

  // Run only after ordinary reserve and redemption I/O has settled. The census
  // uses ctx.attemptDeadlineMs with a return margin, preserving these results.
  const lenderBookObservation = await lenderBook?.observeMorphoLenderBook(coin, config, signal, _ctx);

  return {
    slices,
    ...(unstakeUnavailableReason && unstakeRatioCeiling != null
      ? { redemptionHoldLimits: { capacityRatioOfSupply: unstakeRatioCeiling } } : {}),
    ...(redemptionHoldBlocked ? { redemptionHoldBlocked } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      ...notApplicableFreshnessMetadata({
        proofKind: "erc4626-total-assets",
        ...(params.redemptionRoute === "async-request"
          ? { redemptionMechanism: "async-request", settlementBoundReason: "Per-request withdrawal or receipt maturity; no global settlement bound observed" }
          : {}),
        ...(params.pooledClaim
          ? { compositionBasis: "opaque-pooled-claim", pooledClaimBasis: params.pooledClaim.basis, contextualObservationsOnly: true }
          : {}),
        ...(params.walletCashAccounting
          ? { walletCashAccounting: params.walletCashAccounting }
          : {}),
        ...(assetAddress
          ? { assetAddressMatchesExpected: expectedAssetAddress == null || assetAddress === expectedAssetAddress }
          : {}),
        ...(navConsistencyRatio != null && Number.isFinite(navConsistencyRatio)
          ? { navConsistencyRatio }
          : {}),
      }),
      chain: primaryInput.chain,
      contractAddress,
      ...(lenderBookObservation ? { lenderBookObservation } : {}),
      totalAssetsRaw: totalAssetsRaw.toString(),
      unknownExposurePct,
      ...(reviewedDeployedExposure
        ? { deployedPct, deployedExposureBasis: reviewedDeployedExposure.basis }
        : {}),
      ...(holding && holdingRaw != null ? { deployedHoldingRaw: holdingRaw.toString() } : {}),
      ...(additionalVaults.length > 0 ? {
        additionalVaults: additionalVaults.map(({ chain, totalRaw, heldRaw: idleRaw, observedBlock }) => ({
          chain, totalAssetsRaw: totalRaw.toString(), idleRaw: idleRaw.toString(), observedBlock,
        })),
      } : {}),
      ...(unstakeWindowSec != null ? { unstakeWindowSec } : {}),
      ...(assetAddress ? { assetAddress } : {}),
      ...(redemptionCapacity
        ? projectErc4626RedemptionMetadata(redemptionCapacity)
        : excludesWalletCash && idleUnderlyingBalanceRaw != null
          ? { idleUnderlyingBalanceRaw: idleUnderlyingBalanceRaw.toString() }
          : {}),
      ...(totalSupplyRaw != null ? { totalSupplyRaw: totalSupplyRaw.toString() } : {}),
      ...(convertToAssetsRaw != null ? { convertToAssetsRaw: convertToAssetsRaw.toString() } : {}),
      redemption: {
        ...(redemptionCapacity
          ? projectErc4626RedemptionTelemetry(redemptionCapacity)
          : usesInfiniFiUnstake ? {}
            : { capacityKind: unboundedCrosschainRoute ? "documented-bound" as const : "documented-eventual" as const }),
        ...(unboundedCrosschainRoute ? {
          settlementBoundUnproven: true,
          freshnessKind: unboundedCrosschainRoute.freshnessKind,
          sourceTimestamp: unboundedCrosschainRoute.sourceTimestamp,
          sourceUrls: unboundedCrosschainRoute.sourceUrls,
          holderEligibility: unboundedCrosschainRoute.holderEligibility,
        } : {}),
        routeStatus,
        ...(routeStatusSource != null ? { routeStatusSource } : {}),
        ...(routeStatusReason != null ? { routeStatusReason } : {}),
        ...(configuredCapacity?.v9RouteAttempt
          ? { v9RouteAttempt: configuredCapacity.v9RouteAttempt }
          : {}),
      },
    },
  };
};
