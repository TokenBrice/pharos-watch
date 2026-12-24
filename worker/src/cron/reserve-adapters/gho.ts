import { pinnedBlockPlan } from "../../lib/reserve-observation/evm-observation-plan";
import type { ReserveSlice } from "@shared/types/reserves";
import type { LiveReserveWarning } from "@shared/types/live-reserves";
import { parseLiveReserveAdapterParams, type LiveReserveAdapterParamsByKey } from "@shared/lib/live-reserve-adapters";
import { TOTAL_SUPPLY_SELECTOR, encodeAddress, encodeBalanceOfCallData, encodeUint256 } from "../../lib/evm-selectors";
import { mapWithConcurrency } from "../../lib/concurrency";
import type { AdapterContext, AdapterFn, AdapterResult } from "./types";
import {
  buildRedemptionSnapshotMetadata,
  decimalNumberFromBigInt,
  bindAdapterCalls,
  fetchOnchainMulticall3,
  notApplicableFreshnessMetadata,
  type OnchainCallers,
  reserveDegradedWarning,
  requireOnchainInput,
  slicesFromValues,
  SOURCE_TOTAL_RECONCILIATION_THRESHOLD_PCT,
} from "./helpers";
import { multicallResultOrNull } from "./erc4626";
import { decodeAddressArrayWord, decodeStrictAddressWord, decodeStrictBoolWord, decodeUint256Word } from "../../lib/evm-abi-codec";

const GHO_TOKEN = "0x40D16FC0246aD3160Ccc09B8D0D3A2cD28aE6C2f";
const GET_FACILITATORS_LIST_SELECTOR = "0x1ec90f2e";
const GET_FACILITATOR_SELECTOR = "0xd46ec0ed";
const GET_USED_SELECTOR = "0x9abeb940";
const GET_CURRENT_BACKING_SELECTOR = "0x476cce03";
const GET_IS_FROZEN_SELECTOR = "0x236fc8ad";
const GET_IS_SEIZED_SELECTOR = "0x80bc659a";
const GET_FEE_STRATEGY_SELECTOR = "0x4101d9f4";
const GET_BUY_FEE_SELECTOR = "0x45d6494d";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ONE_GHO = 10n ** 18n;
// Keep facilitator reads below the shared adapter IO cap to avoid request
// queue explosion when the rest of the cron contends for the same pool.
const FACILITATOR_READ_CONCURRENCY = 2;
const textDecoder = new TextDecoder();

type FacilitatorRiskBucket = "aave-v3-direct" | "flashminter" | "unknown";

const REVIEWED_FACILITATORS: Readonly<Record<string, {
  bucket: FacilitatorRiskBucket;
  issuerOrObligor: string;
}>> = {
  "0x5513224daaeabca31af5280727878d52097afa05": {
    bucket: "aave-v3-direct",
    issuerOrObligor: "Aave V3 Ethereum Core market",
  },
  "0xb639d208bcf0589d54fac24e655c79ec529762b8": {
    bucket: "flashminter",
    issuerOrObligor: "Aave GHO flash mint facility",
  },
  "0x2bd010ab5393ab51b601b99c4b33ba148d9466e9": {
    bucket: "unknown",
    issuerOrObligor: "Aave DAO Plasma GHO Reserve and remote GSM",
  },
  "0xe9ac5231faecb633da0fe85fcb2785b8363427d2": {
    bucket: "unknown",
    issuerOrObligor: "Aave DAO mainnet GHO stability modules",
  },
  "0x2ce01c87fec1b71a9041c52caed46fc5f4807285": {
    bucket: "aave-v3-direct",
    issuerOrObligor: "Aave V3 Lido market",
  },
  "0xe10c78a3ac7f016ed2de1a89c5479b1039eab9ea": {
    bucket: "aave-v3-direct",
    issuerOrObligor: "Aave Horizon market",
  },
};

function reviewedFacilitator(address: string): {
  bucket: FacilitatorRiskBucket;
  issuerOrObligor: string;
} {
  return REVIEWED_FACILITATORS[address.toLowerCase()] ?? {
    bucket: "unknown",
    issuerOrObligor: "Aave GHO facilitator",
  };
}

function riskForFacilitatorBucket(bucket: FacilitatorRiskBucket): ReserveSlice["risk"] {
  return bucket === "aave-v3-direct" ? "medium" : "high";
}

export type GhoTrackedModuleConfig = LiveReserveAdapterParamsByKey["gho"]["gsmModules"][number];

export interface GhoFacilitatorSnapshot {
  address: string;
  label: string;
  bucketLevel: bigint;
  bucketCapacity: bigint;
  /** Part of the bucket still held by the facilitator's GhoReserve: minted, never issued. */
  unissued?: bigint;
}

export interface GhoTrackedModuleSnapshot {
  address: string;
  facilitatorAddress: string;
  label: string;
  coinId?: string;
  depType?: ReserveSlice["depType"];
  risk: ReserveSlice["risk"];
  currentBackingGho: bigint;
  isFrozen: boolean | null;
  isSeized: boolean | null;
  buyFeeBps: number | null;
}

export interface GhoFacilitatorData {
  facilitators: GhoFacilitatorSnapshot[];
  trackedModules: GhoTrackedModuleSnapshot[];
  /** Other-chain modules back their parent's bucket but give no mainnet redemption capacity. */
  remoteModules?: (GhoTrackedModuleSnapshot & { chain: string })[];
  trackedModuleReadIncomplete?: boolean;
  totalSupply?: bigint;
}

function scale18ToUsd(value: bigint): number {
  return decimalNumberFromBigInt(value, 18);
}

function hexWords(raw: string): string[] {
  const stripped = raw.startsWith("0x") ? raw.slice(2) : raw;
  if (stripped.length === 0 || stripped.length % 64 !== 0) return [];
  const words: string[] = [];
  for (let index = 0; index < stripped.length; index += 64) {
    words.push(stripped.slice(index, index + 64));
  }
  return words;
}

function parseUintWord(word: string): bigint {
  return BigInt(`0x${word}`);
}

function decodeFacilitator(raw: string): { bucketCapacity: bigint; bucketLevel: bigint; label: string } | null {
  const words = hexWords(raw);
  if (words.length < 5) return null;
  const base = Number(parseUintWord(words[0]) / 32n);
  if (!Number.isInteger(base) || base < 0 || base + 2 >= words.length) return null;
  const bucketCapacity = parseUintWord(words[base]);
  const bucketLevel = parseUintWord(words[base + 1]);
  const labelOffset = Number(parseUintWord(words[base + 2]) / 32n);
  const labelIndex = base + labelOffset;
  if (!Number.isInteger(labelIndex) || labelIndex < 0 || labelIndex >= words.length) return null;
  const labelLength = Number(parseUintWord(words[labelIndex]));
  if (!Number.isInteger(labelLength) || labelLength < 0) return null;
  const byteWordLength = Math.ceil(labelLength / 32);
  if (labelIndex + 1 + byteWordLength > words.length) return null;
  const labelHex = words
    .slice(labelIndex + 1, labelIndex + 1 + byteWordLength)
    .join("")
    .slice(0, labelLength * 2);
  const labelBytes = new Uint8Array(labelLength);
  for (let index = 0; index < labelLength; index += 1) {
    labelBytes[index] = Number.parseInt(labelHex.slice(index * 2, index * 2 + 2), 16);
  }
  return {
    bucketCapacity,
    bucketLevel,
    label: textDecoder.decode(labelBytes),
  };
}

function currentBackingFor(used: bigint, backing: { excess: bigint; deficit: bigint }): bigint {
  if (backing.deficit === 0n) return used + backing.excess;
  return used > backing.deficit ? used - backing.deficit : 0n;
}

function decodeCurrentBacking(raw: string): { excess: bigint; deficit: bigint } | null {
  const words = hexWords(raw);
  if (words.length < 2) return null;
  return {
    excess: parseUintWord(words[0]),
    deficit: parseUintWord(words[1]),
  };
}


async function loadFacilitators(
  onchain: OnchainCallers,
  ghoToken: string,
): Promise<{ facilitators: GhoFacilitatorSnapshot[]; warnings: LiveReserveWarning[] }> {
  const warnings: LiveReserveWarning[] = [];
  const facilitatorListRaw = await onchain.raw(ghoToken, GET_FACILITATORS_LIST_SELECTOR);
  if (!facilitatorListRaw) {
    return {
      facilitators: [],
      warnings: [
        reserveDegradedWarning(
          "facilitator-registry-unavailable",
          "GHO facilitator registry could not be read; residual issuance remains unlabeled",
        ),
      ],
    };
  }

  const facilitatorAddresses = decodeAddressArrayWord(facilitatorListRaw);
  if (!facilitatorAddresses) {
    return {
      facilitators: [],
      warnings: [
        reserveDegradedWarning(
          "facilitator-registry-unparseable",
          "GHO facilitator registry response could not be decoded; residual issuance remains unlabeled",
        ),
      ],
    };
  }

  const facilitators: GhoFacilitatorSnapshot[] = [];
  const facilitatorResults = await mapWithConcurrency(
    facilitatorAddresses,
    FACILITATOR_READ_CONCURRENCY,
    async (address) => {
      const facilitatorRaw = await onchain.raw(ghoToken, GET_FACILITATOR_SELECTOR + encodeAddress(address));
      if (!facilitatorRaw) {
        return {
          facilitator: null,
          warnings: [reserveDegradedWarning(
            "facilitator-read-failed",
            `GHO facilitator metadata could not be read for ${address}`,
          )],
        };
      }
      const decoded = decodeFacilitator(facilitatorRaw);
      if (!decoded) {
        return {
          facilitator: null,
          warnings: [reserveDegradedWarning(
            "facilitator-read-unparseable",
            `GHO facilitator metadata could not be decoded for ${address}`,
          )],
        };
      }
      return {
        facilitator: {
          address,
          label: decoded.label,
          bucketLevel: decoded.bucketLevel,
          bucketCapacity: decoded.bucketCapacity,
        } satisfies GhoFacilitatorSnapshot,
        warnings: [] as LiveReserveWarning[],
      };
    });

  for (const result of facilitatorResults) {
    warnings.push(...result.warnings);
    if (result.facilitator) {
      facilitators.push(result.facilitator);
    }
  }

  return { facilitators, warnings };
}

async function loadTrackedModule(
  trackedModule: GhoTrackedModuleConfig,
  onchain: OnchainCallers,
): Promise<{ module: GhoTrackedModuleSnapshot | null; warnings: LiveReserveWarning[] }> {
  const warnings: LiveReserveWarning[] = [];

  const [used, currentBackingRaw, isFrozenRaw, isSeizedRaw, feeStrategyRaw] = await Promise.all([
    onchain.uint256(trackedModule.address, GET_USED_SELECTOR),
    onchain.raw(trackedModule.address, GET_CURRENT_BACKING_SELECTOR),
    onchain.raw(trackedModule.address, GET_IS_FROZEN_SELECTOR),
    onchain.raw(trackedModule.address, GET_IS_SEIZED_SELECTOR),
    onchain.raw(trackedModule.address, GET_FEE_STRATEGY_SELECTOR),
  ]);

  if (used == null || !currentBackingRaw) {
    warnings.push(reserveDegradedWarning(
      "tracked-gsm-read-failed",
      `GHO tracked GSM module "${trackedModule.label}" could not be read on-chain`,
    ));
    return { module: null, warnings };
  }

  const currentBacking = decodeCurrentBacking(currentBackingRaw);
  if (!currentBacking) {
    warnings.push(reserveDegradedWarning(
      "tracked-gsm-read-unparseable",
      `GHO tracked GSM module "${trackedModule.label}" returned an unparseable backing response`,
    ));
    return { module: null, warnings };
  }

  const isFrozen = decodeStrictBoolWord(isFrozenRaw);
  const isSeized = decodeStrictBoolWord(isSeizedRaw);
  if (isFrozen == null || isSeized == null) {
    warnings.push(reserveDegradedWarning(
      "tracked-gsm-status-unavailable",
      `GHO tracked GSM module "${trackedModule.label}" status could not be fully decoded; immediate redeemability is treated conservatively`,
    ));
  }

  const currentBackingGho = currentBackingFor(used, currentBacking);

  let buyFeeBps: number | null = null;
  const feeStrategyAddress =
    feeStrategyRaw && feeStrategyRaw !== "0x" ? decodeStrictAddressWord(feeStrategyRaw as `0x${string}`) : null;
  if (feeStrategyAddress && feeStrategyAddress !== ZERO_ADDRESS) {
    const buyFee = await onchain.uint256(feeStrategyAddress, GET_BUY_FEE_SELECTOR + encodeUint256(ONE_GHO));
    if (buyFee != null) {
      buyFeeBps = Number((buyFee * 10_000n) / ONE_GHO);
    }
  }

  if (isFrozen) {
    warnings.push(reserveDegradedWarning(
      "tracked-gsm-frozen",
      `GHO tracked GSM module "${trackedModule.label}" is currently frozen and excluded from immediate redeemable capacity`,
    ));
  }
  if (isSeized) {
    warnings.push(reserveDegradedWarning(
      "tracked-gsm-seized",
      `GHO tracked GSM module "${trackedModule.label}" is currently seized and excluded from immediate redeemable capacity`,
    ));
  }

  return {
    module: {
      address: trackedModule.address,
      facilitatorAddress: trackedModule.facilitatorAddress,
      label: trackedModule.label,
      coinId: trackedModule.coinId,
      depType: trackedModule.depType,
      risk: trackedModule.risk ?? "low",
      currentBackingGho,
      isFrozen,
      isSeized,
      buyFeeBps,
    },
    warnings,
  };
}

type GhoReserveConfig = NonNullable<LiveReserveAdapterParamsByKey["gho"]["ghoReserves"]>[number];

/** Split one facilitator bucket into unissued GHO and, on other chains, its module's issuance. */
async function loadGhoReserve(
  reserve: GhoReserveConfig,
  facilitator: GhoFacilitatorSnapshot,
  onchain: OnchainCallers,
  ghoToken: string,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
): Promise<{ unissued: bigint; module?: GhoTrackedModuleSnapshot & { chain: string } } | null> {
  const balanceCall = encodeBalanceOfCallData(reserve.address);
  if (!reserve.remote) {
    const unissued = await onchain.uint256(ghoToken, balanceCall);
    return unissued == null || unissued > facilitator.bucketLevel ? null : { unissued };
  }
  const { chain, ghoTokenAddress, gsm, rpcUrl, fallbackRpcUrl } = reserve.remote;
  const rpc = { chain, signal, rpcUrl, fallbackRpcUrl };
  const plan = await pinnedBlockPlan({ ...rpc, ctx: { ...ctx, observedBlock: undefined } });
  const results = await fetchOnchainMulticall3({
    ...rpc,
    ctx: plan.ctx,
    calls: [
      { label: "unissued", contract: ghoTokenAddress, data: balanceCall },
      { label: "used", contract: gsm.address, data: GET_USED_SELECTOR },
      { label: "backing", contract: gsm.address, data: GET_CURRENT_BACKING_SELECTOR },
    ],
  });
  const unissued = decodeUint256Word(multicallResultOrNull(results, "unissued"));
  const used = decodeUint256Word(multicallResultOrNull(results, "used"));
  const backing = decodeCurrentBacking(multicallResultOrNull(results, "backing") ?? "0x");
  if (unissued == null || used == null || !backing || unissued > facilitator.bucketLevel) return null;
  // The chains are read at different blocks, so allow the shared source tolerance.
  const gap = facilitator.bucketLevel - unissued - used;
  if (Number(gap < 0n ? -gap : gap) * 100 > Number(facilitator.bucketLevel) * SOURCE_TOTAL_RECONCILIATION_THRESHOLD_PCT) return null;
  return {
    unissued,
    module: {
      ...gsm,
      chain,
      facilitatorAddress: reserve.facilitatorAddress,
      risk: gsm.risk ?? "low",
      currentBackingGho: currentBackingFor(used, backing),
      isFrozen: null,
      isSeized: null,
      buyFeeBps: null,
    },
  };
}

interface GhoFacilitatorAllocation {
  facilitator: GhoFacilitatorSnapshot;
  share: bigint;
}

interface GhoSliceValue {
  name: string;
  value: number;
  sourceKey?: string;
  risk: ReserveSlice["risk"];
  coinId?: string;
  depType?: ReserveSlice["depType"];
  assetClass?: ReserveSlice["assetClass"];
  issuerOrObligor?: string;
}

/** Replace backing only inside the issuing parent; never spread deductions across unrelated buckets. */
function allocateGhoExposure(data: GhoFacilitatorData) {
  const modulesByParent = new Map<string, GhoTrackedModuleSnapshot[]>();
  for (const gsmModule of [...data.trackedModules, ...(data.remoteModules ?? [])]) {
    const key = gsmModule.facilitatorAddress.toLowerCase();
    const modules = modulesByParent.get(key) ?? [];
    modules.push(gsmModule);
    modulesByParent.set(key, modules);
  }
  const coveredModules: GhoTrackedModuleSnapshot[] = [];
  const allocations: GhoFacilitatorAllocation[] = [];
  let issuedRaw = 0n;
  let coveredRaw = 0n;
  let unissuedRaw = 0n;
  for (const facilitator of data.facilitators) {
    const unissued = facilitator.unissued ?? 0n;
    const level = facilitator.bucketLevel - unissued;
    unissuedRaw += unissued;
    if (level <= 0n) continue;
    issuedRaw += level;
    const modules = (modulesByParent.get(facilitator.address.toLowerCase()) ?? [])
      .filter((module) => module.currentBackingGho > 0n);
    const backingRaw = modules.reduce((sum, module) => sum + module.currentBackingGho, 0n);
    const parentCoveredRaw = backingRaw < level ? backingRaw : level;
    let allocatedRaw = 0n;
    for (const [index, module] of modules.entries()) {
      const share = index === modules.length - 1
        ? parentCoveredRaw - allocatedRaw
        : parentCoveredRaw * module.currentBackingGho / backingRaw;
      allocatedRaw += share;
      coveredModules.push({ ...module, currentBackingGho: share });
    }
    coveredRaw += parentCoveredRaw;
    allocations.push({ facilitator, share: level - parentCoveredRaw });
  }
  const issuedSupply = (data.totalSupply ?? 0n) - unissuedRaw;
  const exposureRaw = issuedSupply > issuedRaw ? issuedSupply : issuedRaw;
  return { coveredModules, allocations, issuedRaw, unissuedRaw, exposureRaw, coveredRaw };
}

/** Preserve measured parent remainders plus any supply not reconciled to the registry. */
function buildGhoSlices(
  trackedModules: readonly (GhoTrackedModuleSnapshot & { chain?: string })[],
  facilitatorAllocations: readonly GhoFacilitatorAllocation[],
  residualRaw: bigint,
): { values: GhoSliceValue[]; unknownResidualRaw: bigint } {
  const values: GhoSliceValue[] = [];
  for (const trackedModule of trackedModules) {
    if (trackedModule.currentBackingGho <= 0n) continue;
    values.push({
      sourceKey: `gho:${trackedModule.chain ? `${trackedModule.chain}:` : ""}${trackedModule.address.toLowerCase()}`,
      name: trackedModule.label,
      value: scale18ToUsd(trackedModule.currentBackingGho),
      risk: trackedModule.risk,
      ...(trackedModule.coinId ? { coinId: trackedModule.coinId } : {}),
      ...(trackedModule.depType ? { depType: trackedModule.depType } : {}),
      assetClass: "stablecoin",
      issuerOrObligor: trackedModule.coinId === "usdc-circle"
        ? "Circle (USDC issuer) held at Aave GHO Stability Module"
        : trackedModule.coinId === "usdt-tether"
          ? "Tether (USDT issuer) held at Aave GHO Stability Module"
          : trackedModule.coinId === "usat-tether"
          ? "Anchorage Digital Bank (USAT issuer) held at Aave GHO Stability Module"
          : "Aave GHO Stability Module backing asset",
    });
  }

  let unknownResidualRaw = 0n;
  if (residualRaw > 0n) {
    if (facilitatorAllocations.length > 0) {
      for (const { facilitator, share } of facilitatorAllocations) {
        if (share <= 0n) continue;
        const review = reviewedFacilitator(facilitator.address);
        if (review.bucket === "unknown") unknownResidualRaw += share;
        values.push({
          sourceKey: `gho:${facilitator.address.toLowerCase()}`,
          name: facilitator.label,
          value: scale18ToUsd(share),
          risk: riskForFacilitatorBucket(review.bucket),
          assetClass: "protocol-position",
          issuerOrObligor: review.issuerOrObligor,
        });
      }
    }
    const allocatedRaw = facilitatorAllocations.reduce((sum, allocation) => sum + allocation.share, 0n);
    const unallocatedRaw = residualRaw - allocatedRaw;
    if (unallocatedRaw > 0n) {
      unknownResidualRaw += unallocatedRaw;
      values.push({
        sourceKey: "gho:residual",
        name: "Residual facilitators / reserve buffer",
        value: scale18ToUsd(unallocatedRaw),
        risk: "high",
        assetClass: "protocol-position",
        issuerOrObligor: "Aave GHO facilitator pool",
      });
    }
  }

  return { values, unknownResidualRaw };
}

export function adaptGhoFacilitators(data: GhoFacilitatorData): AdapterResult {
  const { coveredModules, allocations, issuedRaw, unissuedRaw, exposureRaw, coveredRaw } = allocateGhoExposure(data);
  const trackedObservationsComplete = !data.trackedModuleReadIncomplete
    && data.trackedModules.every((module) => module.isFrozen != null && module.isSeized != null);
  const trackedBackingRaw = data.trackedModules.reduce((sum, module) => sum + module.currentBackingGho, 0n);
  const residualRaw = exposureRaw - coveredRaw;
  const immediateRedeemableRaw = data.trackedModules
    .filter((trackedModule) => trackedModule.isFrozen === false && trackedModule.isSeized === false)
    .reduce((sum, trackedModule) => sum + trackedModule.currentBackingGho, 0n);

  const { values, unknownResidualRaw } = buildGhoSlices(coveredModules, allocations, residualRaw);
  const routeStatus = data.trackedModules.some((module) => module.isFrozen === false && module.isSeized === false)
    ? "open"
    : !data.trackedModuleReadIncomplete && data.trackedModules.length > 0
        && data.trackedModules.every((module) => module.isFrozen === true || module.isSeized === true)
      ? "paused"
      : "unknown";

  if (values.length === 0) return { slices: [] };

  const activeFacilitators = data.facilitators.filter((facilitator) => facilitator.bucketLevel > 0n);
  const immediateRedeemableUsd = trackedObservationsComplete ? scale18ToUsd(immediateRedeemableRaw) : undefined;
  const immediateRedeemableRatio =
    immediateRedeemableUsd != null && typeof data.totalSupply === "bigint" && data.totalSupply > 0n
      ? immediateRedeemableUsd / scale18ToUsd(data.totalSupply)
      : undefined;
  const buyFeeBpsValues = data.trackedModules
    .map((trackedModule) => trackedModule.buyFeeBps)
    .filter((fee): fee is number => typeof fee === "number" && Number.isFinite(fee));
  const redemptionFeeBps = buyFeeBpsValues.length > 0 ? Math.max(...buyFeeBpsValues) : undefined;

  const supplyUsd = typeof data.totalSupply === "bigint" ? scale18ToUsd(data.totalSupply) : 0;
  const exposureUsd = scale18ToUsd(exposureRaw);
  const unknownExposurePct = exposureUsd > 0
    ? (scale18ToUsd(unknownResidualRaw) / exposureUsd) * 100
    : 0;

  return {
    slices: slicesFromValues(values),
    ...(data.totalSupply != null && issuedRaw + unissuedRaw > data.totalSupply
      ? { warnings: [reserveDegradedWarning(
          "facilitator-issuance-exceeds-supply",
          "Observed facilitator issuance exceeds the supply observation; measured exposures are retained without global reallocation",
        )] }
      : {}),
    metadata: {
      ...notApplicableFreshnessMetadata({
        proofKind: "aave-gho-onchain-facilitators",
      }),
      facilitatorCount: data.facilitators.length,
      activeFacilitatorCount: activeFacilitators.length,
      trackedGsmCount: data.trackedModules.length,
      activeTrackedGsmCount: data.trackedModules.filter((trackedModule) => trackedModule.currentBackingGho > 0n).length,
      swappableTrackedGsmCount: data.trackedModules.filter(
        (trackedModule) => trackedModule.isFrozen === false && trackedModule.isSeized === false && trackedModule.currentBackingGho > 0n,
      ).length,
      ...(trackedObservationsComplete ? { trackedGsmBackingUsd: scale18ToUsd(trackedBackingRaw) } : {}),
      residualSupplyUsd: residualRaw > 0n ? scale18ToUsd(residualRaw) : 0,
      ...(typeof data.totalSupply === "bigint" ? { supplyUsd, totalReserveUsd: exposureUsd } : {}),
      ...(typeof data.totalSupply === "bigint" ? { onchainSupplyUsd: supplyUsd } : {}),
      ...(unissuedRaw > 0n ? { unissuedGho: scale18ToUsd(unissuedRaw) } : {}),
      ...(unknownExposurePct > 0 ? { unknownExposurePct } : {}),
      ...(buyFeeBpsValues.length > 0
        ? {
            buyFeeBpsMin: Math.min(...buyFeeBpsValues),
            buyFeeBpsMax: redemptionFeeBps,
          }
        : {}),
      /** Route state is observed from flags independently of available liquidity. */
      ...buildRedemptionSnapshotMetadata({
        ...(immediateRedeemableUsd != null ? { capacityUsd: immediateRedeemableUsd } : {}),
        ...(immediateRedeemableRatio != null ? { capacityRatioOfSupply: immediateRedeemableRatio } : {}),
        capacityKind: "live-direct",
        freshnessKind: "same-run-onchain",
        routeStatus,
        routeStatusSource: "onchain",
        routeObserved: true,
        holderEligibility: "any-holder",
        settlementDelaySec: 0,
        feeBps: redemptionFeeBps,
        sourceUrls: ["https://aave.com/help/gho-stablecoin/stability-module"],
      }),
      facilitatorLabels: activeFacilitators.map((facilitator) => facilitator.label),
      trackedGsmLabels: data.trackedModules.map((trackedModule) => trackedModule.label),
    },
  };
}

export const fetchGhoReserves: AdapterFn = async (_coin, config, signal, ctx) => {
  const input = requireOnchainInput(config.inputs.primary, "gho");
  if (input.chain !== "ethereum") {
    throw new Error(`gho adapter only supports ethereum, got "${input.chain}"`);
  }

  const params = parseLiveReserveAdapterParams("gho", config.params);
  const plan = await pinnedBlockPlan({ chain: input.chain, signal, ctx, ...params });
  ctx = plan.ctx;
  const ghoToken = params.ghoTokenAddress ?? GHO_TOKEN;
  const onchain = bindAdapterCalls(input, params, signal, ctx);

  // GHO originates on Ethereum: CCIP locks canonical GHO here and mints remote
  // representations. This is the canonical issuance denominator, not additive
  // chain-local circulation (https://aave.com/docs/ecosystem/gho).
  const totalSupply = await onchain.uint256(ghoToken, TOTAL_SUPPLY_SELECTOR);
  if (totalSupply == null) {
    throw new Error("gho: failed to read totalSupply()");
  }

  const [{ facilitators, warnings: facilitatorWarnings }, trackedResults] = await Promise.all([
    loadFacilitators(onchain, ghoToken),
    mapWithConcurrency(params.gsmModules, 4, (trackedModule) => loadTrackedModule(trackedModule, onchain)),
  ]);

  const trackedModules = trackedResults.flatMap((result) => (result.module ? [result.module] : []));
  const warnings: LiveReserveWarning[] = [
    ...facilitatorWarnings,
    ...trackedResults.flatMap((result) => result.warnings),
  ];

  const remoteModules: NonNullable<GhoFacilitatorData["remoteModules"]> = [];
  await mapWithConcurrency(params.ghoReserves ?? [], FACILITATOR_READ_CONCURRENCY, async (reserve) => {
    const facilitator = facilitators.find(({ address }) => address.toLowerCase() === reserve.facilitatorAddress.toLowerCase());
    if (!facilitator) return;
    const split = await loadGhoReserve(reserve, facilitator, onchain, ghoToken, signal, ctx).catch((error: unknown) => {
      if (signal.aborted) throw error;
      return null;
    });
    if (!split) {
      warnings.push(reserveDegradedWarning(
        "gho-reserve-unreconciled",
        `${facilitator.label}: unissued GHO could not be read or does not reconcile with the facilitator bucket; the whole bucket stays unattributed`,
      ));
      return;
    }
    facilitator.unissued = split.unissued;
    if (split.module) remoteModules.push(split.module);
  });

  const adapted = adaptGhoFacilitators({
    facilitators,
    trackedModules,
    remoteModules,
    trackedModuleReadIncomplete: trackedModules.length !== params.gsmModules.length,
    totalSupply,
  });
  adapted.metadata = { ...adapted.metadata, observedBlock: plan.observedBlock };

  // Residual decomposition and unknownExposurePct are now computed inside
  // adaptGhoFacilitators. The standard material-unknown-exposure validator
  // picks up unmapped facilitator labels from metadata.unknownExposurePct.
  return warnings.length > 0
    ? { ...adapted, warnings: [...(adapted.warnings ?? []), ...warnings] }
    : adapted;
};
