import { mapWithConcurrency } from "../../lib/concurrency";
import { pinnedBlockPlan } from "../../lib/reserve-observation/evm-observation-plan";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC, OBSERVED_BLOCK_LAG_SEC } from "@shared/lib/live-reserve-freshness";
import { decodeAbiParameters } from "viem/utils";
import type { LiveReserveAdapterParamsByKey } from "@shared/lib/live-reserve-adapters";
import type {
  LiveReserveSnapshotMetadata,
  LiveReserveRedemptionTelemetryKnownFields,
  LiveReservesConfig,
  LiveReserveWarning,
} from "@shared/types/live-reserves";
import {
  DECIMALS_SELECTOR,
  TOTAL_SUPPLY_SELECTOR,
  encodeBalanceOfCallData,
} from "../../lib/evm-selectors";
import { rethrowIfAborted } from "../../lib/abort";
import { toErrorMessage } from "@shared/lib/error-utils";
import { RedemptionReadUnavailableError, type AdapterFn, type AdapterContext, type AdapterResult } from "./types";
import { executeEvmObservationPlan, rawObservation } from "../../lib/reserve-observation/evm-observation-plan";
import { defillamaAssetKey } from "./defillama";
import { ERC4626_ASSET_SELECTOR, ERC4626_TOTAL_ASSETS_SELECTOR } from "./erc4626";
import {
  buildRedemptionSnapshotMetadata,
  decimalNumberFromBigInt,
  fetchOnchainMulticall3,
  bindAdapterCalls,
  type OnchainMulticall3Call,
  type OnchainCallers,
  requireOnchainInput,
  reserveDegradedWarning,
  reserveInfoWarning,
  valueUsdFromBigIntPrice,
} from "./helpers";
import { redactProviderUrls } from "../../lib/safe-error-message";
import {
  adaptBranchBalanceReserves,
  fetchBranchPriceMap,
  readBranchBalanceParams,
  type BranchBalanceEntry,
} from "./branch-balances";
import {
  decodeStrictAddressWord,
  decodeStrictBoolWord,
  decodeUint8Word,
  decodeUint256Word,
} from "../../lib/evm-abi-codec";

const ADAPTER_KEY = "liquity-v2-branches";
const DEFAULT_DEBT_SELECTOR = "0x45507998"; // getBoldDebt()
const DEFAULT_SHUTDOWN_SELECTOR = "0x06ff8dfb"; // hasBeenShutDown()
const DEFAULT_DEBT_DECIMALS = 18;
const BRANCH_PRICE_SELECTOR = "0x0fdb11cf"; // fetchPrice()
const BRANCH_REDEMPTION_RATE_SELECTOR = "0xc52861f2"; // getRedemptionRateWithDecay()
const DEFAULT_MECHANISM_PRICE_SELECTOR = "0x4ea15f37"; // getUnbackedPortionPriceAndRedeemability()
const DEFAULT_MAX_SUPPLY_DEBT_DIVERGENCE_PCT = 0.5;
const BRANCH_REDEMPTION_RATE_DECIMALS = 18;

interface LiquityV2BranchDebt {
  entry: BranchBalanceEntry;
  debtRaw: bigint | null;
  shutDown: boolean | null;
  redemptionFeeBps: number | null;
}

interface LiquityV2BranchSnapshot {
  balances: BranchBalanceEntry[];
  debts: LiquityV2BranchDebt[];
  redemptionFeeBps: number | null;
}

type LiquityV2BranchParams = LiveReserveAdapterParamsByKey["liquity-v2-branches"];

interface LiquityV2MechanismMetricResult {
  metadata: Pick<
    LiveReserveSnapshotMetadata,
    "totalReserveUsd" | "collateralizationRatio" | "liquidationCapacityRatio" | "details"
  >;
  warnings: LiveReserveWarning[];
  branchRedeemability: ReadonlyMap<string, boolean> | null;
  branchPricesUsd?: ReadonlyMap<string, number>;
  redemptionHoldBlocked?: boolean;
}

function readParams(config: LiveReservesConfig): LiquityV2BranchParams {
  return readBranchBalanceParams(config, ADAPTER_KEY);
}

function sumBranchDebtUsd(
  debts: LiquityV2BranchDebt[],
  debtDecimals: number,
): number {
  return debts.reduce((sum, entry) => (
    entry.debtRaw != null && entry.debtRaw > 0n
      ? sum + decimalNumberFromBigInt(entry.debtRaw, debtDecimals)
      : sum
  ), 0);
}

function computeErc4626AssetsFromShares(
  sharesRaw: bigint,
  totalAssetsRaw: bigint,
  totalSupplyRaw: bigint,
): bigint {
  if (sharesRaw <= 0n || totalAssetsRaw <= 0n || totalSupplyRaw <= 0n) return 0n;
  return (sharesRaw * totalAssetsRaw) / totalSupplyRaw;
}

function rateBpsFromRaw(raw: bigint | null, decimals: number): number | null {
  if (raw == null) return null;
  const scale = 10n ** BigInt(decimals);
  return Number((raw * 10_000n + scale / 2n) / scale);
}

async function fetchLiquityV2Batch(
  input: ReturnType<typeof requireOnchainInput>,
  params: LiquityV2BranchParams,
  calls: readonly OnchainMulticall3Call[],
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<Map<string, `0x${string}` | false> | null> {
  const results = await fetchOnchainMulticall3({
    calls,
    chain: input.chain,
    signal,
    ctx,
    rpcUrl: params.rpcUrl,
    fallbackRpcUrl: params.fallbackRpcUrl,
    timeoutMs: 12_000,
  });
  if (!results) return null;
  return new Map(
    results.map((result) => [result.label, result.success ? result.returnData : false]),
  );
}

type LiquityObservationCall = OnchainMulticall3Call & { raw?: true };
type LiquityOnchainInput = Extract<LiveReservesConfig["inputs"]["primary"], { kind: "onchain-evm" }>;
// Only an executed aggregate member failure proves an unsupported selector.
// Individual nulls and unavailable aggregates carry no such evidence.
type LiquityObservationValue = string | bigint | false | null | undefined;

// Numeric individual reads retain their existing uint256 transport; raw guards
// and introspection retain their own ABI validation. Both feed one assembly path.
async function fetchLiquityV2Observations(
  input: LiquityOnchainInput,
  params: LiquityV2BranchParams,
  calls: readonly LiquityObservationCall[],
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
  onchain: OnchainCallers,
): Promise<Map<string, LiquityObservationValue>> {
  const batch = await fetchLiquityV2Batch(input, params, calls, signal, ctx);
  if (batch) return batch;
  return new Map(await mapWithConcurrency(calls, 4, async (call) => [
    call.label,
    call.raw ? await onchain.raw(call.contract, call.data) : await onchain.uint256(call.contract, call.data),
  ] as const));
}

function decodeLiquityUint(value: LiquityObservationValue): bigint | null {
  return typeof value === "bigint" ? value : decodeUint256Word(typeof value === "string" ? value : null);
}

async function fetchLiquityV2BranchState(
  input: ReturnType<typeof requireOnchainInput>,
  params: LiquityV2BranchParams,
  debtSelector: string,
  shutdownSelector: string,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
  onchain: OnchainCallers,
): Promise<LiquityV2BranchSnapshot> {
  const calls: LiquityObservationCall[] = [];
  for (const [index, branch] of params.branches.entries()) {
    calls.push(
      {
        label: `branch:balance:${index}`,
        contract: branch.balanceRead?.contract ?? branch.token.address,
        data: branch.balanceRead
          ? branch.balanceRead.selector + (branch.balanceRead.args ?? []).map((word) => word.slice(2)).join("")
          : encodeBalanceOfCallData(branch.holder),
        allowFailure: true,
      },
      {
        label: `branch:debt:${index}`,
        contract: branch.holder,
        data: debtSelector,
        allowFailure: true,
      },
      {
        label: `branch:shutdown:${index}`,
        contract: branch.holder,
        data: shutdownSelector,
        allowFailure: true,
        raw: true,
      },
    );
    if (branch.defaultPoolAddress) {
      calls.push(
        {
          label: `branch:default-balance:${index}`,
          contract: branch.token.address,
          data: encodeBalanceOfCallData(branch.defaultPoolAddress),
          allowFailure: true,
        },
        {
          label: `branch:default-debt:${index}`,
          contract: branch.defaultPoolAddress,
          data: debtSelector,
          allowFailure: true,
        },
      );
    }
    if (!params.redemptionRateProbe) {
      calls.push({
        label: `branch:fee:${index}`,
        contract: branch.holder,
        data: BRANCH_REDEMPTION_RATE_SELECTOR,
        allowFailure: true,
      });
    }
  }
  if (params.redemptionRateProbe?.decimals != null) {
    calls.push({
      label: "branch:fee:global",
      contract: params.redemptionRateProbe.contract,
      data: params.redemptionRateProbe.selector,
      allowFailure: true,
    });
  }

  const rawByLabel = await fetchLiquityV2Observations(input, params, calls, signal, ctx, onchain);
  // Collateral and debt of liquidated Troves wait in the DefaultPool and still
  // belong to the branch. An unreadable pool makes the branch unreadable.
  const readWithDefaultPool = (kind: "balance" | "debt", index: number): bigint | null => {
    const active = decodeLiquityUint(rawByLabel.get(`branch:${kind}:${index}`));
    if (!params.branches[index].defaultPoolAddress) return active;
    const pending = decodeLiquityUint(rawByLabel.get(`branch:default-${kind}:${index}`));
    return active == null || pending == null ? null : active + pending;
  };
  const balances = params.branches.map((branch, index) => ({
    branch,
    balanceRaw: readWithDefaultPool("balance", index),
  }));
  const debts = balances.map((entry, index) => {
    const shutdownRaw = rawByLabel.get(`branch:shutdown:${index}`);
    return {
      entry,
      debtRaw: readWithDefaultPool("debt", index),
      shutDown: decodeStrictBoolWord(typeof shutdownRaw === "string" ? shutdownRaw : null),
      redemptionFeeBps: params.redemptionRateProbe
        ? null
        : rateBpsFromRaw(decodeLiquityUint(rawByLabel.get(`branch:fee:${index}`)), BRANCH_REDEMPTION_RATE_DECIMALS),
    };
  });
  const redemptionFeeBps = params.redemptionRateProbe?.decimals != null
    ? rateBpsFromRaw(decodeLiquityUint(rawByLabel.get("branch:fee:global")), params.redemptionRateProbe.decimals)
    : null;
  return { balances, debts, redemptionFeeBps };
}

async function adaptErc4626ShareEntries(
  input: ReturnType<typeof requireOnchainInput>,
  params: LiquityV2BranchParams,
  entries: BranchBalanceEntry[],
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
  onchain: OnchainCallers,
): Promise<BranchBalanceEntry[]> {
  const positiveEntries = entries
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry, index }) => params.branches[index].kind !== "plain-token"
      && entry.balanceRaw != null && entry.balanceRaw > 0n);
  if (positiveEntries.length === 0) return entries;

  const assetCalls = positiveEntries.map(({ entry, index }) => ({
    label: `branch:asset:${index}`,
    contract: entry.branch.token.address,
    data: ERC4626_ASSET_SELECTOR,
    allowFailure: true,
    raw: true as const,
  }));
  const assetRawByLabel = await fetchLiquityV2Observations(input, params, assetCalls, signal, ctx, onchain);

  const unavailableIndexes = new Set<number>();
  const probedEntries = positiveEntries
    .map(({ entry, index }) => {
      const assetRaw = assetRawByLabel.get(`branch:asset:${index}`);
      const decodedAsset = decodeStrictAddressWord(typeof assetRaw === "string" ? assetRaw : null);
      const assetAddress = decodedAsset === "0x0000000000000000000000000000000000000000" ? null : decodedAsset;
      if (assetAddress == null && (params.branches[index].kind === "erc4626" || assetRaw !== false)) {
        unavailableIndexes.add(index);
      }
      return { entry, index, assetAddress };
    })
    .filter(
      (entry): entry is typeof entry & { assetAddress: `0x${string}` } => entry.assetAddress != null,
    );

  const metadataCalls = probedEntries.flatMap(({ entry, index, assetAddress }) => [
    {
      label: `branch:total-assets:${index}`,
      contract: entry.branch.token.address,
      data: ERC4626_TOTAL_ASSETS_SELECTOR,
      allowFailure: true,
    },
    {
      label: `branch:total-supply:${index}`,
      contract: entry.branch.token.address,
      data: TOTAL_SUPPLY_SELECTOR,
      allowFailure: true,
    },
    {
      label: `branch:asset-decimals:${index}`,
      contract: assetAddress,
      data: DECIMALS_SELECTOR,
      allowFailure: true,
      raw: true as const,
    },
  ]);
  const metadataRawByLabel = metadataCalls.length > 0
    ? await fetchLiquityV2Observations(input, params, metadataCalls, signal, ctx, onchain)
    : new Map<string, LiquityObservationValue>();

  const probedByIndex = new Map(probedEntries.map((entry) => [entry.index, entry]));
  return entries.map((entry, index) => {
    if (unavailableIndexes.has(index)) return { ...entry, balanceRaw: null };
    const probed = probedByIndex.get(index);
    if (!probed || entry.balanceRaw == null) return entry;
    const totalAssetsRaw = decodeLiquityUint(metadataRawByLabel.get(`branch:total-assets:${index}`));
    const totalSupplyRaw = decodeLiquityUint(metadataRawByLabel.get(`branch:total-supply:${index}`));
    const decimalsRaw = metadataRawByLabel.get(`branch:asset-decimals:${index}`);
    const balanceDecimals = decodeUint8Word(typeof decimalsRaw === "string" ? decimalsRaw : null);
    if (totalAssetsRaw == null || totalSupplyRaw == null || totalSupplyRaw <= 0n || balanceDecimals == null) {
      return { ...entry, balanceRaw: null };
    }
    return {
      ...entry,
      balanceRaw: computeErc4626AssetsFromShares(entry.balanceRaw, totalAssetsRaw, totalSupplyRaw),
      balanceDecimals,
      branch: {
        ...entry.branch,
        priceToken: entry.branch.priceToken ?? {
          chain: entry.branch.token.chain,
          address: probed.assetAddress,
        },
      },
    };
  });
}

async function fetchBranchProtocolPriceMap(
  input: ReturnType<typeof requireOnchainInput>,
  params: LiquityV2BranchParams,
  onchain: OnchainCallers,
  balances: BranchBalanceEntry[],
  existingPriceMap: Map<string, number>,
  warnings: LiveReserveWarning[],
  signal: AbortSignal,
  ctx?: AdapterContext,
  mechanismPricesUsd?: ReadonlyMap<string, number>,
): Promise<Map<string, number>> {
  const missingPricedBranches = balances.filter(
    ({ branch, balanceRaw }) => balanceRaw != null
      && balanceRaw > 0n
      && branch.priceUsd == null
      && !existingPriceMap.has(branch.name),
  );
  if (missingPricedBranches.length === 0) return new Map();

  const protocolPriceMap = new Map<string, number>();
  const calls = missingPricedBranches.map(({ branch }, index) => ({
    label: `branch:protocol-price:${index}`,
    contract: branch.holder,
    data: BRANCH_PRICE_SELECTOR,
    allowFailure: true,
  }));
  const rawByLabel = await fetchLiquityV2Batch(input, params, calls, signal, ctx);
  await mapWithConcurrency(missingPricedBranches, 4, async ({ branch }, index) => {
    const priceRaw = rawByLabel
      ? decodeLiquityUint(rawByLabel.get(`branch:protocol-price:${index}`))
      : await onchain.uint256(branch.holder, BRANCH_PRICE_SELECTOR);
    if (priceRaw != null && priceRaw > 0n) {
      const priceUsd = decimalNumberFromBigInt(priceRaw, 18);
      if (Number.isFinite(priceUsd) && priceUsd > 0) {
        protocolPriceMap.set(branch.name, priceUsd);
        return;
      }
    }
    const mechanismPrice = mechanismPricesUsd?.get(branch.name);
    if (mechanismPrice != null && Number.isFinite(mechanismPrice) && mechanismPrice > 0) {
      protocolPriceMap.set(branch.name, mechanismPrice);
    }
  });

  if (protocolPriceMap.size > 0) {
    warnings.push(reserveInfoWarning(
      "branch-protocol-price-fallback",
      `Used branch oracle price fallback for: ${[...protocolPriceMap.keys()].join(", ")}`,
    ));
    // A DefiLlama gap on a branch this same-run branch oracle priced is not a
    // degraded observation: the price is live, protocol-sourced, and disclosed
    // by the informational fallback warning above. Only branches with no
    // reviewed price path keep the degraded defillama-quote-missing warning
    // (and a branch priced by neither path still fails closed).
    const oraclePricedAssetKeys = new Set(
      missingPricedBranches
        .filter(({ branch }) => protocolPriceMap.has(branch.name))
        .map(({ branch }) => defillamaAssetKey(
          branch.priceToken?.chain ?? branch.token.chain,
          branch.priceToken?.address ?? branch.token.address,
        )),
    );
    if (oraclePricedAssetKeys.size > 0) {
      for (let index = warnings.length - 1; index >= 0; index -= 1) {
        const warning = warnings[index];
        if (warning.code === "defillama-quote-missing"
          && [...oraclePricedAssetKeys].some((assetKey) => warning.message.includes(assetKey))) {
          warnings.splice(index, 1);
        }
      }
    }
  }
  return protocolPriceMap;
}


function chooseSnapshotRedemptionFeeBps(
  explicitFeeBps: number | null,
  debts: LiquityV2BranchDebt[],
): number | null {
  if (explicitFeeBps != null) return explicitFeeBps;
  const readableFees = debts
    .map((entry) => entry.redemptionFeeBps)
    .filter((fee): fee is number => fee != null);
  if (readableFees.length === 0) return null;
  return Math.max(...readableFees);
}

function decodeMechanismBranchPrice(
  raw: `0x${string}` | undefined,
  branchName: string,
): { priceRaw: bigint; redeemable: boolean } {
  if (!raw) throw new Error(`missing protocol-price result for ${branchName}`);
  try {
    const [, priceRaw, redeemable] = decodeAbiParameters(
      [{ type: "uint256" }, { type: "uint256" }, { type: "bool" }],
      raw,
    ) as readonly [bigint, bigint, boolean];
    return { priceRaw, redeemable };
  } catch (error) {
    throw new Error(
      `invalid protocol-price result for ${branchName}: ${toErrorMessage(error)}`,
    );
  }
}

function decodeRequiredUint256(
  raw: `0x${string}` | undefined,
  label: string,
): bigint {
  const value = decodeUint256Word(raw);
  if (value == null) throw new Error(`missing or invalid ${label} result`);
  if (value < 0n) throw new Error(`${label} result is negative`);
  return value;
}

async function fetchLiquityV2MechanismMetrics(
  input: ReturnType<typeof requireOnchainInput>,
  params: LiquityV2BranchParams,
  snapshot: LiquityV2BranchSnapshot,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
): Promise<LiquityV2MechanismMetricResult | null> {
  const config = params.mechanismMetrics;
  if (!config) return null;
  let branchRedeemability: ReadonlyMap<string, boolean> | null = null;
  let redemptionHoldBlocked = false;

  const calls: OnchainMulticall3Call[] = [
    {
      label: "mechanism:total-supply",
      contract: config.supplyTokenAddress,
      data: TOTAL_SUPPLY_SELECTOR,
      allowFailure: true,
    },
  ];
  for (const branch of config.branches) {
    calls.push(
      {
        label: `mechanism:price:${branch.name}`,
        contract: branch.troveManagerAddress,
        data: config.branchPriceSelector ?? DEFAULT_MECHANISM_PRICE_SELECTOR,
        allowFailure: true,
      },
      {
        label: `mechanism:stability-pool:${branch.name}`,
        contract: branch.stabilityPoolAddress,
        data: config.stabilityPoolDepositsSelector,
        allowFailure: true,
      },
    );
  }

  try {
    const observation = await executeEvmObservationPlan({
      adapterKey: "liquity-v2-branches:mechanism-metrics",
      fields: calls.map((entry) => rawObservation({
        label: entry.label,
        contract: entry.contract,
        data: entry.data,
        allowFailure: entry.allowFailure,
        optional: true,
      })),
      read: (planCalls) => fetchOnchainMulticall3({
        calls: planCalls,
        chain: input.chain,
        signal,
        ctx,
        rpcUrl: params.rpcUrl,
        fallbackRpcUrl: params.fallbackRpcUrl,
        timeoutMs: 12_000,
      }),
    });
    const byLabel = observation.rawByLabel;

    const branchPrices = new Map<string, { priceRaw: bigint; redeemable: boolean }>();
    // Withhold incomplete totals, but keep any observed veto across sibling failures.
    let priceError: unknown;
    for (const { name } of config.branches) {
      try {
        const state = decodeMechanismBranchPrice(byLabel.get(`mechanism:price:${name}`), name);
        redemptionHoldBlocked ||= !state.redeemable;
        if (state.priceRaw <= 0n) throw new Error(`invalid protocol-price result for ${name}: protocol price is zero`);
        branchPrices.set(name, state);
      } catch (error) {
        priceError ??= error;
      }
    }
    if (priceError) throw priceError;
    branchRedeemability = new Map(
      [...branchPrices].map(([name, state]) => [name, state.redeemable]),
    );

    const totalSupplyRaw = decodeRequiredUint256(
      byLabel.get("mechanism:total-supply"),
      "total supply",
    );
    if (totalSupplyRaw <= 0n) throw new Error("total supply is zero");

    const balancesByName = new Map(snapshot.balances.map((entry) => [entry.branch.name, entry]));
    const debtsByName = new Map(snapshot.debts.map((entry) => [entry.entry.branch.name, entry]));
    let totalCollateralUsd = 0;
    let totalDebtRaw = 0n;
    let totalStabilityPoolDepositsRaw = 0n;
    let branchCappedDepositsRaw = 0n;
    const branchDetails: Array<Record<string, unknown>> = [];

    for (const binding of config.branches) {
      const balance = balancesByName.get(binding.name);
      const debt = debtsByName.get(binding.name);
      if (!balance || balance.balanceRaw == null || !debt || debt.debtRaw == null) {
        throw new Error(`missing reserve/debt state for ${binding.name}`);
      }
      const { priceRaw, redeemable } = branchPrices.get(binding.name)!;
      const stabilityPoolDepositsRaw = decodeRequiredUint256(
        byLabel.get(`mechanism:stability-pool:${binding.name}`),
        `Stability Pool deposits for ${binding.name}`,
      );
      const priceUsd = decimalNumberFromBigInt(priceRaw, 18);
      const collateralUsd = valueUsdFromBigIntPrice(
        balance.balanceRaw,
        balance.balanceDecimals ?? balance.branch.token.decimals,
        priceUsd,
      );
      if (!Number.isFinite(collateralUsd) || collateralUsd < 0) {
        throw new Error(`invalid protocol-priced collateral value for ${binding.name}`);
      }

      totalCollateralUsd += collateralUsd;
      totalDebtRaw += debt.debtRaw;
      totalStabilityPoolDepositsRaw += stabilityPoolDepositsRaw;
      branchCappedDepositsRaw += stabilityPoolDepositsRaw < debt.debtRaw
        ? stabilityPoolDepositsRaw
        : debt.debtRaw;
      branchDetails.push({
        name: binding.name,
        troveManagerAddress: binding.troveManagerAddress,
        stabilityPoolAddress: binding.stabilityPoolAddress,
        collateralRaw: balance.balanceRaw.toString(),
        debtRaw: debt.debtRaw.toString(),
        stabilityPoolDepositsRaw: stabilityPoolDepositsRaw.toString(),
        priceRaw: priceRaw.toString(),
        priceUsd,
        redeemable,
      });
    }

    if (totalDebtRaw <= 0n) throw new Error("aggregate branch debt is zero");
    const totalDebtUsd = decimalNumberFromBigInt(totalDebtRaw, params.debtDecimals ?? DEFAULT_DEBT_DECIMALS);
    const totalSupply = decimalNumberFromBigInt(totalSupplyRaw, params.debtDecimals ?? DEFAULT_DEBT_DECIMALS);
    const totalStabilityPoolDeposits = decimalNumberFromBigInt(
      totalStabilityPoolDepositsRaw,
      params.debtDecimals ?? DEFAULT_DEBT_DECIMALS,
    );
    const branchCappedDeposits = decimalNumberFromBigInt(
      branchCappedDepositsRaw,
      params.debtDecimals ?? DEFAULT_DEBT_DECIMALS,
    );
    if (totalDebtUsd <= 0 || totalSupply <= 0) {
      throw new Error("aggregate branch debt or token supply is not positive");
    }

    const supplyDebtDivergencePct = Math.abs(totalDebtUsd - totalSupply) / totalSupply * 100;
    const maxSupplyDebtDivergencePct =
      config.maxSupplyDebtDivergencePct ?? DEFAULT_MAX_SUPPLY_DEBT_DIVERGENCE_PCT;
    if (supplyDebtDivergencePct > maxSupplyDebtDivergencePct) {
      throw new Error(
        `branch debt diverges ${supplyDebtDivergencePct.toFixed(4)}% from token supply ` +
          `(max ${maxSupplyDebtDivergencePct}%)`,
      );
    }

    const collateralizationRatio = totalCollateralUsd / totalDebtUsd;
    const liquidationCapacityRatio = totalStabilityPoolDeposits / totalSupply;
    const branchCappedLiquidationCapacityRatio = branchCappedDeposits / totalDebtUsd;
    const warnings: LiveReserveWarning[] = [];
    if (collateralizationRatio < 1) {
      warnings.push(reserveDegradedWarning(
        "liquity-v2-undercollateralized",
        `Liquity V2 protocol-priced collateralization ratio ${collateralizationRatio.toFixed(4)} is below 1.0`,
      ));
    }

    return {
      metadata: {
        totalReserveUsd: totalCollateralUsd,
        collateralizationRatio,
        liquidationCapacityRatio,
        details: {
          mechanismMetrics: {
            proofKind: "liquity-v2-protocol-priced-system-state",
            totalSupplyRaw: totalSupplyRaw.toString(),
            totalDebtRaw: totalDebtRaw.toString(),
            totalStabilityPoolDepositsRaw: totalStabilityPoolDepositsRaw.toString(),
            supplyDebtDivergencePct,
            branchCappedLiquidationCapacityRatio,
            branches: branchDetails,
          },
        },
      },
      warnings,
      branchRedeemability,
      branchPricesUsd: new Map(
        [...branchPrices].map(([name, state]) => [name, decimalNumberFromBigInt(state.priceRaw, 18)]),
      ),
    };
  } catch (error) {
    rethrowIfAborted(error, signal);
    const detail = redactProviderUrls(toErrorMessage(error));
    return {
      metadata: {},
      redemptionHoldBlocked,
      warnings: [
        reserveInfoWarning(
          "liquity-v2-mechanism-metrics-unavailable",
          `Live collateralization/backstop metrics omitted: ${detail}`,
        ),
        ...(branchRedeemability == null
          ? [reserveDegradedWarning(
              "liquity-v2-redeemability-unavailable",
              `Live redemption capacity omitted because branch redeemability was unreadable: ${detail}`,
            )]
          : []),
      ],
      branchRedeemability,
    };
  }
}

/**
 * Debt-bound audit (2026-12-18). LUSD uses entire-system debt with a
 * protocol-priced TCR/MCR status gate. Mezo and USDFC use that gate only
 * for status: gross native ActivePool debt cannot prove eligible Trove debt.
 * BOLD and Quill also require each TroveManager's redeemability flag.
 * None of these checks simulates a holder fill.
 *
 * NECT lacks mechanismMetrics in the fingerprinted reserve params.
 * A clean sunset/shutdown read alone leaves status unknown. A disabled
 * branch degrades the route even when other debt remains. At Scroll block
 * 36893168 the registered Quill pools reported ~28431 USDQ across enabled
 * WETH/wstETH/weETH vs ~89734 USDQ in shut-down, non-redeemable SCR.
 * Keep SCR in liabilities and require all four bindings before using flags.
 * https://docs.quill.finance/documentation/contract-addresses.md
 */
export function buildLiquityV2RedemptionMetadata(
  snapshot: LiquityV2BranchSnapshot,
  debtDecimals = DEFAULT_DEBT_DECIMALS,
  sourceUrls: string[] = [
    "https://docs.liquity.org/v2-faq/redemptions-and-delegation",
    "https://docs.liquity.org/v2-faq/technical-resources",
  ],
  branchRedeemability?: ReadonlyMap<string, boolean> | null,
): NonNullable<AdapterResult["metadata"]> {
  const totalDebtUsd = sumBranchDebtUsd(snapshot.debts, debtDecimals);
  if (totalDebtUsd <= 0) {
    throw new Error(`${ADAPTER_KEY} active-pool debt reads returned zero capacity`);
  }

  const branchDebt = snapshot.debts.map((entry) => ({
    name: entry.entry.branch.name,
    debtRaw: entry.debtRaw?.toString() ?? null,
    shutDown: entry.shutDown,
    redemptionFeeBps: entry.redemptionFeeBps,
    ...(branchRedeemability !== undefined
      ? { redeemable: branchRedeemability?.get(entry.entry.branch.name) ?? null }
      : {}),
  }));
  const unreadableRedeemabilityBranches = branchRedeemability !== undefined
    ? snapshot.debts
        .filter((entry) => branchRedeemability?.has(entry.entry.branch.name) !== true)
        .map((entry) => entry.entry.branch.name)
    : [];
  if (unreadableRedeemabilityBranches.length > 0) {
    return {
      totalDebtUsd,
      details: {
        proofKind: "liquity-v2-active-pool-debt",
        branchDebt,
        unreadableRedeemabilityBranches,
        redemptionCapacityUnratedReason:
          `Could not verify branch redeemability for: ${unreadableRedeemabilityBranches.join(", ")}`,
      },
    };
  }

  const nonRedeemableBranches = branchRedeemability
    ? snapshot.debts
        .filter((entry) => branchRedeemability.get(entry.entry.branch.name) === false)
        .map((entry) => entry.entry.branch.name)
    : [];
  const shutdownBranches = snapshot.debts
    .filter((entry) => entry.shutDown === true)
    .map((entry) => entry.entry.branch.name);
  const unreadableShutdownBranches = snapshot.debts
    .filter((entry) => entry.shutDown == null)
    .map((entry) => entry.entry.branch.name);
  // Shutdown vetoes even a positive TroveManager flag. Keep the whole
  // liability book above, but never turn an unreadable gate into zero debt.
  const capacityUsd = unreadableShutdownBranches.length > 0 ? null : sumBranchDebtUsd(
    snapshot.debts.filter(({ entry, shutDown }) =>
      shutDown === false && (!branchRedeemability || branchRedeemability.get(entry.branch.name) === true)),
    debtDecimals,
  );
  const routeObserved = branchRedeemability !== undefined || shutdownBranches.length > 0;
  const routeStatus: NonNullable<LiveReserveRedemptionTelemetryKnownFields["routeStatus"]> = !routeObserved
    ? "unknown"
    : shutdownBranches.length > 0 || nonRedeemableBranches.length > 0
      ? "degraded"
      : unreadableShutdownBranches.length > 0
        ? "unknown"
        : "open";
  const routeStatusReasons = [
    ...(!routeObserved
      ? ["No same-run branch redeemability gate was configured"]
      : []),
    ...(shutdownBranches.length > 0
      ? [`Collateral branch shutdown/sunset detected for: ${shutdownBranches.join(", ")}`]
      : []),
    ...(nonRedeemableBranches.length > 0
      ? [`Protocol redemption disabled for: ${nonRedeemableBranches.join(", ")}`]
      : []),
    ...(unreadableShutdownBranches.length > 0
      ? [`Could not verify branch shutdown status for: ${unreadableShutdownBranches.join(", ")}`]
      : []),
  ];
  const routeStatusReason = routeStatusReasons.length > 0 ? routeStatusReasons.join("; ") : undefined;
  const routeStatusEvidence = routeObserved
    ? { routeStatus, routeStatusSource: "onchain" as const, routeObserved: true as const }
    : { routeStatus, routeStatusSource: "static-config" as const };

  return {
    totalDebtUsd,
    ...buildRedemptionSnapshotMetadata({
      ...(capacityUsd != null ? { capacityUsd, capacityKind: "live-direct-bounded" as const } : {}),
      freshnessKind: "same-run-onchain",
      ...routeStatusEvidence,
      ...(routeStatusReason ? { routeStatusReason } : {}),
      holderEligibility: "any-holder",
      settlementDelaySec: 0,
      sourceUrls,
      feeBps: snapshot.redemptionFeeBps,
    }),
    details: {
      proofKind: "liquity-v2-active-pool-debt",
      branchDebt,
      ...(unreadableShutdownBranches.length > 0 ? { unreadableShutdownBranches } : {}),
      ...(nonRedeemableBranches.length > 0 ? { nonRedeemableBranches } : {}),
    },
  };
}

export function buildLiquityV2Warnings(
  snapshot: LiquityV2BranchSnapshot,
): LiveReserveWarning[] {
  const unreadableShutdownBranches = snapshot.debts
    .filter((entry) => entry.shutDown == null)
    .map((entry) => entry.entry.branch.name);
  if (unreadableShutdownBranches.length === 0) return [];
  return [
    reserveDegradedWarning(
      "redemption-route-status-unreadable",
      `Could not verify branch shutdown status for: ${unreadableShutdownBranches.join(", ")}`,
    ),
  ];
}

export const fetchLiquityV2BranchReserves: AdapterFn = async (_coin, config, signal, ctx) => {
  const input = requireOnchainInput(config.inputs.primary, ADAPTER_KEY);
  const params = readParams(config);
  const plan = await pinnedBlockPlan({ chain: input.chain, signal, ctx, ...params });
  const nowSec = ctx?.nowSec ?? Math.floor(Date.now() / 1000);
  const blockTimestamp = plan.observedBlock.timestamp;
  if (!Number.isSafeInteger(blockTimestamp)
    || blockTimestamp <= 0
    || blockTimestamp > nowSec + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC
    || nowSec - blockTimestamp > OBSERVED_BLOCK_LAG_SEC) {
    throw new RedemptionReadUnavailableError(
      `${ADAPTER_KEY} observed ${input.chain} block ${plan.observedBlock.number} has stale or invalid timestamp ${blockTimestamp} (now=${nowSec})`,
    );
  }
  ctx = plan.ctx;
  const debtSelector = params.debtSelector ?? DEFAULT_DEBT_SELECTOR;
  const shutdownSelector = params.shutdownSelector ?? DEFAULT_SHUTDOWN_SELECTOR;
  const debtDecimals = params.debtDecimals ?? DEFAULT_DEBT_DECIMALS;
  const timeoutMs = 12_000;
  const onchain = bindAdapterCalls(input, params, signal, ctx, timeoutMs);

  const branchState = await fetchLiquityV2BranchState(
    input,
    params,
    debtSelector,
    shutdownSelector,
    signal,
    ctx,
    onchain,
  );
  const balances = await adaptErc4626ShareEntries(
    input,
    params,
    branchState.balances,
    signal,
    ctx,
    onchain,
  );
  const debts = branchState.debts.map((debt, index) => ({
    ...debt,
    entry: balances[index] ?? debt.entry,
  }));

  const unreadableDebtBranches = debts
    .filter((entry) => entry.debtRaw == null)
    .map((entry) => entry.entry.branch.name);
  if (unreadableDebtBranches.length > 0) {
    const message = `${ADAPTER_KEY} could not read active-pool debt for: ${unreadableDebtBranches.join(", ")}`;
    if (debts.some((branch) => branch.shutDown === true)) throw new Error(message);
    throw new RedemptionReadUnavailableError(message);
  }

  const snapshot = {
    balances,
    debts,
    redemptionFeeBps: chooseSnapshotRedemptionFeeBps(branchState.redemptionFeeBps, debts),
  };
  const priceMapWarnings: LiveReserveWarning[] = [];
  const [priceMap, mechanismMetrics] = await Promise.all([
    fetchBranchPriceMap(balances, signal, priceMapWarnings, ctx),
    fetchLiquityV2MechanismMetrics(input, params, snapshot, signal, ctx),
  ]);
  const protocolPriceMap = await fetchBranchProtocolPriceMap(
    input,
    params,
    onchain,
    balances,
    priceMap,
    priceMapWarnings,
    signal,
    ctx,
    mechanismMetrics?.branchPricesUsd,
  );
  for (const [name, price] of protocolPriceMap) {
    if (!priceMap.has(name)) {
      priceMap.set(name, price);
    }
  }
  const redemptionMetadata = buildLiquityV2RedemptionMetadata(
    snapshot,
    debtDecimals,
    params.sourceUrls,
    params.mechanismMetrics ? mechanismMetrics?.branchRedeemability ?? null : undefined,
  );
  const result = adaptBranchBalanceReserves({
    adapterKey: ADAPTER_KEY,
    balances,
    priceMap,
    metadata: {
      observedBlock: plan.observedBlock,
      ...redemptionMetadata,
      ...(mechanismMetrics?.metadata ?? {}),
      details: {
        ...(redemptionMetadata.details ?? {}),
        ...(mechanismMetrics?.metadata.details ?? {}),
      },
    },
  });
  if (mechanismMetrics?.redemptionHoldBlocked) result.redemptionHoldBlocked = true;
  const warnings = [
    ...buildLiquityV2Warnings(snapshot),
    ...priceMapWarnings,
    ...(mechanismMetrics?.warnings ?? []),
  ];
  return warnings.length > 0
    ? { ...result, warnings: [...(result.warnings ?? []), ...warnings] }
    : result;
};
