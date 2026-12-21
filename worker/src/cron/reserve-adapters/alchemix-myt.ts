import { parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import type { ReserveSlice } from "@shared/types/reserves";
import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReservesConfig, LiveReserveWarning } from "@shared/types/live-reserves";
import { DECIMALS_SELECTOR, TOTAL_SUPPLY_SELECTOR, encodeBalanceOfCallData, encodeUint256 } from "../../lib/evm-selectors";
import {
  decimalNumberFromBigInt,
  fetchOnchainMulticall3,
  notApplicableFreshnessMetadata,
  requireOnchainInput,
  reserveDegradedWarning,
  reserveInfoWarning,
  slicesFromValues,
} from "./helpers";
import type { AdapterContext, AdapterResult } from "./types";
import { decodeStrictAddressWord, decodeUint256Word } from "../../lib/evm-abi-codec";
import { pinnedBlockPlan } from "./evm-observation-plan";

const ADAPTER_KEY = "alchemix-myt";
const SELECTORS = {
  // AlchemistV3
  myt: "0x45b01c1a",
  transmuter: "0x7239d2b9",
  totalSyntheticsIssued: "0x16c140e9",
  // Morpho VaultV2 (the MYT)
  asset: "0x38d52e0f",
  totalAssets: "0x01e1d114",
  adaptersLength: "0x5aa22bc8",
  adapters: "0x4ef501ac",
  storedTotalAssets: "0xce04bebb", // _totalAssets()
  lastUpdate: "0xc0463711",
  maxRate: "0xece1d6e5",
  // Alchemix MYTStrategy
  realAssets: "0x56c07573",
  strategyVault: "0x47e7a97d", // MYT()
  // MorphoBlueMarketStrategy: morpho() names the Morpho Blue contract and
  // marketId() the bytes32 lending market the position is held in.
  marketId: "0x6ed71ede", // marketId()
} as const;
// The immutable on each strategy type that names the position it holds.
const TARGET_GETTER_SELECTORS = {
  "vault()": "0xfbfa77cf",
  "aToken()": "0xa0c1f15e",
  "siUSD()": "0xa28469d4",
  "autoVault()": "0xfa31de55",
  "morpho()": "0xd8fbc833",
} as const satisfies Record<AlchemixMytStrategy["targetGetter"], string>;
const MAX_ADAPTERS_PER_VAULT = 16;
const WAD = 10n ** 18n;
const UINT128_BOUND = 1n << 128n;
const UINT64_BOUND = 1n << 64n;
// Flag a binding VaultV2 maxRate cap when undistributed real assets exceed 1%
// of rate-capped totalAssets(), since strategy realAssets() is otherwise only
// bounded from below once the cap binds.
const RATE_CAP_BUFFER_DEGRADE_DIVISOR = 100n;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

type AlchemixMytParams = ReturnType<typeof parseLiveReserveAdapterParams<typeof ADAPTER_KEY>>;
type AlchemixMytDeployment = AlchemixMytParams["deployments"][number];
type AlchemixMytStrategy = AlchemixMytDeployment["strategies"][number];

interface StrategyObservation {
  address: string;
  realAssetsRaw: bigint;
  reviewed?: AlchemixMytStrategy;
}

interface DeploymentObservation {
  deployment: AlchemixMytDeployment;
  observedBlock: NonNullable<AdapterContext["observedBlock"]>;
  decimals: number;
  idleRaw: bigint;
  strategies: StrategyObservation[];
  realAssetsRaw: bigint;
  totalAssetsRaw: bigint;
  totalSupplyRaw: bigint;
  alchemistSharesRaw: bigint;
  transmuterSharesRaw: bigint;
  totalSyntheticsIssuedRaw: bigint;
}

function fail(chain: string, message: string): never {
  throw new Error(`${ADAPTER_KEY}: ${chain} ${message}`);
}

async function readDeployment(
  deployment: AlchemixMytDeployment,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<DeploymentObservation> {
  const { chain } = deployment;
  const alchemist = deployment.alchemistAddress.toLowerCase();
  const vault = deployment.vaultAddress.toLowerCase();
  const transmuter = deployment.transmuterAddress.toLowerCase();
  const asset = deployment.assetAddress.toLowerCase();

  // Every read on a chain is bound to one block hash (not just its number), so the
  // roster, each strategy's realAssets() and the vault totals describe one state.
  const plan = await pinnedBlockPlan({
    chain, signal, requireHash: true,
    ctx: { ...ctx, observedBlock: ctx?.observedBlock?.chain === chain ? ctx.observedBlock : undefined },
    rpcUrl: deployment.rpcUrl, fallbackRpcUrl: deployment.fallbackRpcUrl,
  });
  const read = async (stage: string, calls: Array<{ label: string; contract: string; data: string; allowFailure?: boolean }>) => {
    const results = calls.length === 0 ? [] : await fetchOnchainMulticall3({
      chain, signal, ctx: plan.ctx,
      rpcUrl: deployment.rpcUrl, fallbackRpcUrl: deployment.fallbackRpcUrl, calls,
      stateBlockHash: plan.observedBlock.blockHash,
    });
    if (!results || results.length !== calls.length) fail(chain, `${stage} multicall failed`);
    const byLabel = new Map(results.map((result) => [result.label, result]));
    // Fails closed unless the caller checks hasData() first.
    const raw = (label: string): string => {
      const result = byLabel.get(label);
      if (!result?.success) fail(chain, `${label} read failed`);
      return result.returnData;
    };
    return {
      hasData: (label: string): boolean => {
        const result = byLabel.get(label);
        return result?.success === true && result.returnData !== "0x";
      },
      uint: (label: string): bigint => decodeUint256Word(raw(label)) ?? fail(chain, `${label} returned malformed data`),
      address: (label: string): string => {
        const decoded = decodeStrictAddressWord(raw(label));
        if (decoded == null) fail(chain, `${label} returned malformed data`);
        return decoded.toLowerCase();
      },
      bytes32: (label: string): string => {
        const value = raw(label);
        if (!/^0x[0-9a-fA-F]{64}$/.test(value)) fail(chain, `${label} returned malformed data`);
        return value.toLowerCase();
      },
    };
  };

  const head = await read("vault", [
    { label: "alchemist.myt()", contract: alchemist, data: SELECTORS.myt },
    { label: "alchemist.transmuter()", contract: alchemist, data: SELECTORS.transmuter },
    { label: "alchemist.totalSyntheticsIssued()", contract: alchemist, data: SELECTORS.totalSyntheticsIssued },
    { label: "vault.asset()", contract: vault, data: SELECTORS.asset },
    { label: "vault.totalAssets()", contract: vault, data: SELECTORS.totalAssets },
    { label: "vault.totalSupply()", contract: vault, data: TOTAL_SUPPLY_SELECTOR },
    { label: "vault.adaptersLength()", contract: vault, data: SELECTORS.adaptersLength },
    { label: "vault._totalAssets()", contract: vault, data: SELECTORS.storedTotalAssets },
    { label: "vault.lastUpdate()", contract: vault, data: SELECTORS.lastUpdate },
    { label: "vault.maxRate()", contract: vault, data: SELECTORS.maxRate },
    { label: "asset.decimals()", contract: asset, data: DECIMALS_SELECTOR },
    { label: "asset.balanceOf(vault)", contract: asset, data: encodeBalanceOfCallData(vault) },
    { label: "vault.balanceOf(alchemist)", contract: vault, data: encodeBalanceOfCallData(alchemist) },
    { label: "vault.balanceOf(transmuter)", contract: vault, data: encodeBalanceOfCallData(transmuter) },
  ]);
  if (head.address("alchemist.myt()") !== vault) fail(chain, "Alchemist myt() does not match the reviewed vault");
  if (head.address("alchemist.transmuter()") !== transmuter) fail(chain, "Alchemist transmuter() does not match the reviewed Transmuter");
  if (head.address("vault.asset()") !== asset) fail(chain, "vault asset() does not match the reviewed asset");
  if (head.uint("asset.decimals()") !== BigInt(deployment.assetDecimals)) fail(chain, "asset decimals() do not match the reviewed decimals");
  const adapterCount = head.uint("vault.adaptersLength()");
  if (adapterCount > BigInt(MAX_ADAPTERS_PER_VAULT)) {
    fail(chain, `vault lists ${adapterCount} adapters, above the ${MAX_ADAPTERS_PER_VAULT} bound`);
  }

  const indexes = Array.from({ length: Number(adapterCount) }, (_, index) => index);
  const roster = await read("roster", indexes.map((index) => ({
    label: `vault.adapters(${index})`, contract: vault, data: `${SELECTORS.adapters}${encodeUint256(index)}`,
  })));
  const adapters = indexes.map((index) => roster.address(`vault.adapters(${index})`));
  if (adapters.includes(ZERO_ADDRESS) || new Set(adapters).size !== adapters.length) {
    fail(chain, "vault adapter roster contains a zero or duplicate address");
  }

  // The strategy's own params() name/protocol are owner-set free text and are not read.
  const reviewedByAddress = new Map(deployment.strategies.map((strategy) => [strategy.address.toLowerCase(), strategy]));
  const positions = await read("strategy", adapters.flatMap((adapter) => {
    const reviewed = reviewedByAddress.get(adapter);
    return [
      { label: `${adapter}.realAssets()`, contract: adapter, data: SELECTORS.realAssets },
      // Required for a reviewed strategy. An unreviewed adapter need not be an Alchemix
      // strategy (VaultV2 only requires realAssets()), so there a revert or empty 0x reply
      // is tolerated; any non-empty answer that is not the vault's address still fails.
      { label: `${adapter}.MYT()`, contract: adapter, data: SELECTORS.strategyVault },
      ...(reviewed
        ? [
            { label: `${adapter}.${reviewed.targetGetter}`, contract: adapter, data: TARGET_GETTER_SELECTORS[reviewed.targetGetter] },
            // A Morpho Blue position is identified by its market, not only the Morpho contract.
            ...(reviewed.marketId ? [{ label: `${adapter}.marketId()`, contract: adapter, data: SELECTORS.marketId }] : []),
          ]
        : []),
    ];
  }));
  const strategies = adapters.map((adapter): StrategyObservation => {
    const reviewed = reviewedByAddress.get(adapter);
    if ((reviewed || positions.hasData(`${adapter}.MYT()`)) && positions.address(`${adapter}.MYT()`) !== vault) {
      fail(chain, `adapter ${adapter} MYT() does not point at the reviewed vault`);
    }
    if (reviewed && positions.address(`${adapter}.${reviewed.targetGetter}`) !== reviewed.targetAddress.toLowerCase()) {
      fail(chain, `adapter ${adapter} ${reviewed.targetGetter} does not match the reviewed target`);
    }
    if (reviewed?.marketId && positions.bytes32(`${adapter}.marketId()`) !== reviewed.marketId.toLowerCase()) {
      fail(chain, `adapter ${adapter} marketId() does not match the reviewed Morpho Blue market`);
    }
    return { address: adapter, realAssetsRaw: positions.uint(`${adapter}.realAssets()`), ...(reviewed ? { reviewed } : {}) };
  });

  // VaultV2.accrueInterestView: realAssets = idle + sum(adapter.realAssets()), and
  // totalAssets() = min(realAssets, _totalAssets + _totalAssets * elapsed * maxRate / WAD).
  // Weights use real assets; totalAssets() is only verified against that formula, so a
  // rate-capped vault reports an undistributed buffer and does not fail the read.
  const idleRaw = head.uint("asset.balanceOf(vault)");
  const realAssetsRaw = strategies.reduce((sum, strategy) => sum + strategy.realAssetsRaw, idleRaw);
  const totalAssetsRaw = head.uint("vault.totalAssets()");
  const stored = head.uint("vault._totalAssets()");
  const lastUpdate = head.uint("vault.lastUpdate()");
  const maxRate = head.uint("vault.maxRate()");
  const blockTimestamp = BigInt(plan.observedBlock.timestamp);
  if (stored >= UINT128_BOUND || lastUpdate >= UINT64_BOUND || maxRate >= UINT64_BOUND) {
    fail(chain, "vault rate-cap accounting parameters are out of range");
  }
  if (lastUpdate > blockTimestamp) fail(chain, "vault lastUpdate() is after the observed block");
  const cappedTotal = stored + (stored * (blockTimestamp - lastUpdate) * maxRate) / WAD;
  if (totalAssetsRaw !== (realAssetsRaw < cappedTotal ? realAssetsRaw : cappedTotal)) {
    fail(chain, `vault totalAssets() ${totalAssetsRaw} does not reconcile with real assets ${realAssetsRaw} and rate cap ${cappedTotal}`);
  }

  return {
    deployment,
    observedBlock: plan.observedBlock,
    decimals: deployment.assetDecimals,
    idleRaw,
    strategies,
    realAssetsRaw,
    totalAssetsRaw,
    totalSupplyRaw: head.uint("vault.totalSupply()"),
    alchemistSharesRaw: head.uint("vault.balanceOf(alchemist)"),
    transmuterSharesRaw: head.uint("vault.balanceOf(transmuter)"),
    totalSyntheticsIssuedRaw: head.uint("alchemist.totalSyntheticsIssued()"),
  };
}

export async function fetchAlchemixMytReserves(
  _coin: ReserveAdapterCoin,
  config: LiveReservesConfig,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<AdapterResult> {
  requireOnchainInput(config.inputs.primary, ADAPTER_KEY);
  const params = parseLiveReserveAdapterParams(ADAPTER_KEY, config.params);
  // Fail closed across chains serially: one unreadable deployment withholds the
  // snapshot immediately without leaving sibling chain RPCs running in flight.
  const observations: DeploymentObservation[] = [];
  for (const deployment of params.deployments) {
    observations.push(await readDeployment(deployment, signal, ctx));
  }

  const warnings: LiveReserveWarning[] = [];
  const values: Array<{
    sourceKey: string;
    name: string;
    value: number;
    risk: ReserveSlice["risk"];
    coinId?: string;
    depType?: ReserveSlice["depType"];
  }> = [];
  let unreviewedUsd = 0;
  for (const observation of observations) {
    const { chain, idle } = observation.deployment;
    if (observation.realAssetsRaw === 0n) {
      if (observation.totalSupplyRaw === 0n && observation.totalSyntheticsIssuedRaw === 0n) {
        warnings.push(reserveInfoWarning(
          "alchemix-myt-empty-deployment",
          `Alchemix MYT vault on ${chain} holds zero real assets with zero shares and issuance; remove this deployment with a config version bump once retired`,
        ));
      } else {
        warnings.push(reserveDegradedWarning(
          "alchemix-myt-empty-deployment",
          `Alchemix MYT vault on ${chain} holds zero real assets while vault shares or synthetic issuance remain non-zero`,
        ));
      }
    }
    const undistributedRaw = observation.realAssetsRaw - observation.totalAssetsRaw;
    if (undistributedRaw > 0n && undistributedRaw * RATE_CAP_BUFFER_DEGRADE_DIVISOR > observation.totalAssetsRaw) {
      const detail = observation.totalAssetsRaw > 0n
        ? `${((Number(undistributedRaw) / Number(observation.totalAssetsRaw)) * 100).toFixed(2)}% undistributed real assets above rate-capped totalAssets()`
        : `${undistributedRaw.toString()} raw undistributed real assets above zero rate-capped totalAssets()`;
      warnings.push(reserveDegradedWarning(
        "rate-cap-undistributed-buffer",
        `Alchemix MYT vault on ${chain} has ${detail}`,
      ));
    }
    // Values are vault-asset units at 1 USD; no price is read.
    const usd = (raw: bigint) => decimalNumberFromBigInt(raw, observation.decimals);
    for (const strategy of observation.strategies) {
      const value = usd(strategy.realAssetsRaw);
      const reviewed = strategy.reviewed;
      if (!reviewed && value > 0) {
        unreviewedUsd += value;
        warnings.push(reserveDegradedWarning(
          "unknown-vault-asset",
          `Alchemix MYT vault on ${chain} lists unreviewed strategy adapter ${strategy.address}; exposure is classified high risk`,
        ));
      }
      values.push({
        sourceKey: `${ADAPTER_KEY}:${chain}:${strategy.address}`,
        name: reviewed?.name ?? `Unreviewed Alchemix MYT strategy ${strategy.address} (${chain})`,
        value,
        risk: reviewed?.risk ?? "high",
        ...(reviewed?.coinId ? { coinId: reviewed.coinId } : {}),
        ...(reviewed?.depType ? { depType: reviewed.depType } : {}),
      });
    }
    values.push({
      sourceKey: `${ADAPTER_KEY}:${chain}:idle`,
      name: idle.name,
      value: usd(observation.idleRaw),
      risk: idle.risk,
      ...(idle.coinId ? { coinId: idle.coinId } : {}),
      ...(idle.depType ? { depType: idle.depType } : {}),
    });
  }

  const slices = slicesFromValues(values);
  if (slices.length === 0) throw new Error(`${ADAPTER_KEY}: no positive reserve slices were produced`);
  const totalReserveUsd = values.reduce((sum, row) => sum + row.value, 0);

  return {
    slices,
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      ...notApplicableFreshnessMetadata({
        proofKind: "onchain-alchemix-myt",
        compositionScope: "whole-v3-myt-vaults",
        valuationBasis: "usdc-par-assumed",
      }),
      observedBlocks: observations.map((observation) => observation.observedBlock),
      totalReserveUsd,
      // Share held by strategies with no reviewed entry. Reviewed baskets that
      // stay unlinked (for example Base Morpho VaultV2 claims) are not unknown exposure.
      unknownExposurePct: totalReserveUsd > 0 ? (unreviewedUsd / totalReserveUsd) * 100 : 0,
      // Vault real assets include borrower equity above debt, so they are not
      // compared with issuance: no supplyUsd and no collateralization ratio.
      totalSyntheticsIssuedRaw: observations
        .reduce((sum, observation) => sum + observation.totalSyntheticsIssuedRaw, 0n)
        .toString(),
      alchemixMytDeployments: observations.map((observation) => ({
        chain: observation.deployment.chain,
        alchemistAddress: observation.deployment.alchemistAddress.toLowerCase(),
        vaultAddress: observation.deployment.vaultAddress.toLowerCase(),
        transmuterAddress: observation.deployment.transmuterAddress.toLowerCase(),
        assetAddress: observation.deployment.assetAddress.toLowerCase(),
        assetDecimals: observation.decimals,
        observedBlock: observation.observedBlock,
        adapterCount: observation.strategies.length,
        realAssetsRaw: observation.realAssetsRaw.toString(),
        totalAssetsRaw: observation.totalAssetsRaw.toString(),
        // Real assets above the rate-capped totalAssets(); zero when the cap is not binding.
        undistributedAssetsRaw: (observation.realAssetsRaw - observation.totalAssetsRaw).toString(),
        idleAssetsRaw: observation.idleRaw.toString(),
        totalSupplyRaw: observation.totalSupplyRaw.toString(),
        alchemistSharesRaw: observation.alchemistSharesRaw.toString(),
        transmuterSharesRaw: observation.transmuterSharesRaw.toString(),
        totalSyntheticsIssuedRaw: observation.totalSyntheticsIssuedRaw.toString(),
        strategies: observation.strategies.map((strategy) => ({
          address: strategy.address,
          realAssetsRaw: strategy.realAssetsRaw.toString(),
          reviewed: strategy.reviewed != null,
          ...(strategy.reviewed ? { targetAddress: strategy.reviewed.targetAddress.toLowerCase() } : {}),
          ...(strategy.reviewed?.marketId ? { marketId: strategy.reviewed.marketId.toLowerCase() } : {}),
        })),
      })),
    },
  };
}
