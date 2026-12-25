import { mapWithConcurrency } from "../../lib/concurrency";
import { ReserveBoundedFactSchema } from "@shared/types/reserve-bounded-facts";
import { domainDigest } from "@shared/lib/safety-score-v9/primitives";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import type { ReserveSlice } from "@shared/types/reserves";
import { parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import type { AdapterFn } from "./types";
import {
  DECIMALS_SELECTOR,
  encodeAddress,
  encodeBalanceOfCallData,
  encodeUint256,
  TOTAL_SUPPLY_SELECTOR,
  TOTAL_VALUE_SELECTOR,
} from "../../lib/evm-selectors";
import { buildCoverageShortfallWarnings, decimalNumberFromBigInt, slicesFromValues, validateDecimals } from "./slice-math";
import { buildRedemptionSnapshotMetadata } from "./redemption";
import { bindAdapterCalls, requireNonZeroAddressWord } from "./onchain";
import { notApplicableFreshnessMetadata } from "./freshness";
import { requireOnchainInput } from "./input-guards";
import { pinnedBlockPlan } from "../../lib/reserve-observation/evm-observation-plan";

const CHECK_BALANCE_SELECTOR = "0x5f515226";
const VAULT_ADDRESS_SELECTOR = "0x430bf08a";
const OTOKEN_SELECTOR = "0x1a32aad6";
const HARD_ASSET_SELECTOR = "0x9642913c";
const CURVE_POOL_SELECTOR = "0x218751b2";
const GAUGE_SELECTOR = "0xa6f19c84";
const OTOKEN_COIN_INDEX_SELECTOR = "0x47de4b7d";
const HARD_ASSET_COIN_INDEX_SELECTOR = "0xb60ce400";
const CURVE_BALANCES_SELECTOR = "0x4903b0d1";


interface OriginVaultAssetState {
  sourceKey?: string;
  address: string;
  decimals: number;
  value: number;
  idleValue: number;
  idleRaw: string;
  name: ReserveSlice["name"];
  risk: ReserveSlice["risk"];
  coinId?: string;
  depType?: ReserveSlice["depType"];
}

export const fetchOriginVaultBalancesReserves: AdapterFn = async (coin, config, signal, ctx) => {
  const input = requireOnchainInput(config.inputs.primary, "origin-vault-balances");
  const params = parseLiveReserveAdapterParams("origin-vault-balances", config.params);
  const coinDeployment = coin.contracts?.find((entry) => entry.chain === input.chain);
  if (!coinDeployment) {
    throw new Error(`origin-vault-balances has no reviewed ${input.chain} deployment for ${coin.id}`);
  }
  const timeoutMs = 12_000;
  const plan = await pinnedBlockPlan({ chain: input.chain, signal, ctx, rpcUrl: params.rpcUrl, fallbackRpcUrl: params.fallbackRpcUrl, timeoutMs });
  ctx = plan.ctx;
  const onchain = bindAdapterCalls(input, params, signal, ctx, timeoutMs);
  const values: OriginVaultAssetState[] = await mapWithConcurrency(params.assets, 4, async (asset) => {
    const [raw, idleRaw] = await Promise.all([
      onchain.uint256(params.vaultAddress, `${CHECK_BALANCE_SELECTOR}${encodeAddress(asset.address)}`),
      onchain.uint256(asset.address, encodeBalanceOfCallData(params.vaultAddress)),
    ]);
    if (raw == null) {
      throw new Error(`origin-vault-balances checkBalance failed for ${asset.name}`);
    }
    if (idleRaw == null) {
      throw new Error(`origin-vault-balances idle balance probe failed for ${asset.name}`);
    }
    return {
      sourceKey: `origin-vault-balances:${asset.address.toLowerCase()}`,
      address: asset.address.toLowerCase(),
      decimals: asset.decimals,
      value: decimalNumberFromBigInt(raw, asset.decimals),
      idleValue: decimalNumberFromBigInt(idleRaw, asset.decimals),
      idleRaw: idleRaw.toString(),
      name: asset.name,
      risk: asset.risk,
      ...(asset.coinId ? { coinId: asset.coinId } : {}),
      ...(asset.depType ? { depType: asset.depType } : {}),
    };
  });

  // `totalValue()` is denominated in the coin's own unit, and the vault contract exposes no
  // ERC-20 `decimals()` of its own (verified live against the reviewed OUSD vault), so the
  // published scale comes from reading the tracked deployment's `decimals()` at the pinned
  // block and requiring it to match the reviewed deployment instead of assuming a scale.
  const [totalValueRaw, totalValueDecimalsRaw] = await Promise.all([
    onchain.uint256(params.vaultAddress, TOTAL_VALUE_SELECTOR),
    onchain.uint256(coinDeployment.address, DECIMALS_SELECTOR),
  ]);
  if (totalValueRaw == null || totalValueRaw <= 0n) {
    throw new Error("origin-vault-balances totalValue probe failed");
  }
  if (totalValueDecimalsRaw == null) {
    throw new Error(`origin-vault-balances decimals() probe failed for ${coin.id}`);
  }
  const totalValueDecimals = validateDecimals(totalValueDecimalsRaw, `origin-vault-balances ${coin.id} decimals()`);
  if (totalValueDecimals !== coinDeployment.decimals) {
    throw new Error(
      `origin-vault-balances ${coin.id} totalValue scale drifted (decimals() ${totalValueDecimals}, reviewed ${coinDeployment.decimals})`,
    );
  }

  const grossReserveUsd = values.reduce((sum, value) => sum + value.value, 0);
  if (grossReserveUsd <= 0) {
    throw new Error("origin-vault-balances produced zero reserve value");
  }

  // Curve AMO strategies report total LP value (including self-held oToken) inside Vault.checkBalance().
  // Deduct the strategy's proportional oToken share from the hard-asset slice and publish it as
  // selfReferential so v10.47 (#2150) retains it in the denominator at zero Backing credit.
  const selfHeldSlices: Array<{ sourceKey: string; name: string; value: number; risk: "very-high"; selfReferential: true }> = [];
  for (const amo of params.curveAmoStrategies ?? []) {
    const assetAddr = amo.assetAddress.toLowerCase();
    const strategyAddr = amo.strategyAddress.toLowerCase();
    const target = values.find((entry) => entry.address === assetAddr);
    if (!target) {
      throw new Error(`origin-vault-balances curveAmoStrategies asset ${amo.assetAddress} not in params.assets`);
    }
    const [amoVaultRaw, amoOTokenRaw, amoHardAssetRaw, curvePoolRaw, gaugeRaw, otokenIdx, hardIdx, amoCheckRaw, amoHardBalRaw] = await Promise.all([
      onchain.raw(strategyAddr, VAULT_ADDRESS_SELECTOR),
      onchain.raw(strategyAddr, OTOKEN_SELECTOR),
      onchain.raw(strategyAddr, HARD_ASSET_SELECTOR),
      onchain.raw(strategyAddr, CURVE_POOL_SELECTOR),
      onchain.raw(strategyAddr, GAUGE_SELECTOR),
      onchain.uint256(strategyAddr, OTOKEN_COIN_INDEX_SELECTOR),
      onchain.uint256(strategyAddr, HARD_ASSET_COIN_INDEX_SELECTOR),
      onchain.uint256(strategyAddr, `${CHECK_BALANCE_SELECTOR}${encodeAddress(assetAddr)}`),
      onchain.uint256(assetAddr, encodeBalanceOfCallData(strategyAddr)),
    ]);
    const amoVault = requireNonZeroAddressWord(amoVaultRaw, `origin-vault-balances AMO ${strategyAddr} vaultAddress()`);
    const amoOToken = requireNonZeroAddressWord(amoOTokenRaw, `origin-vault-balances AMO ${strategyAddr} oToken()`);
    const amoHardAsset = requireNonZeroAddressWord(amoHardAssetRaw, `origin-vault-balances AMO ${strategyAddr} hardAsset()`);
    const curvePool = requireNonZeroAddressWord(curvePoolRaw, `origin-vault-balances AMO ${strategyAddr} curvePool()`);
    const gauge = requireNonZeroAddressWord(gaugeRaw, `origin-vault-balances AMO ${strategyAddr} gauge()`);
    if (amoVault !== params.vaultAddress.toLowerCase()) {
      throw new Error(`origin-vault-balances AMO ${strategyAddr} vaultAddress mismatch (${amoVault})`);
    }
    if (amoOToken !== coinDeployment.address.toLowerCase()) {
      throw new Error(`origin-vault-balances AMO ${strategyAddr} oToken mismatch (${amoOToken})`);
    }
    if (amoHardAsset !== assetAddr) {
      throw new Error(`origin-vault-balances AMO ${strategyAddr} hardAsset mismatch (${amoHardAsset})`);
    }
    if (otokenIdx == null || hardIdx == null || otokenIdx === hardIdx) {
      throw new Error(`origin-vault-balances AMO ${strategyAddr} coin indices invalid`);
    }
    if (amoCheckRaw == null || amoHardBalRaw == null) {
      throw new Error(`origin-vault-balances AMO ${strategyAddr} balance probe failed`);
    }
    const gaugeLpRaw = await onchain.uint256(gauge, encodeBalanceOfCallData(strategyAddr));
    if (gaugeLpRaw == null) {
      throw new Error(`origin-vault-balances AMO ${strategyAddr} gauge balance probe failed`);
    }
    const amoLpReportedUsd = Math.max(
      0,
      decimalNumberFromBigInt(amoCheckRaw, target.decimals) - decimalNumberFromBigInt(amoHardBalRaw, target.decimals),
    );
    if (gaugeLpRaw === 0n) {
      if (amoLpReportedUsd > 1) {
        throw new Error(
          `origin-vault-balances AMO ${strategyAddr} reports $${amoLpReportedUsd.toFixed(2)} non-idle balance with zero gauge LP`,
        );
      }
      continue;
    }
    const [lpTotalSupply, poolOTokenRaw, poolHardAssetRaw] = await Promise.all([
      onchain.uint256(curvePool, TOTAL_SUPPLY_SELECTOR),
      onchain.uint256(curvePool, `${CURVE_BALANCES_SELECTOR}${encodeUint256(otokenIdx)}`),
      onchain.uint256(curvePool, `${CURVE_BALANCES_SELECTOR}${encodeUint256(hardIdx)}`),
    ]);
    if (lpTotalSupply == null || lpTotalSupply <= 0n || poolOTokenRaw == null || poolHardAssetRaw == null || gaugeLpRaw > lpTotalSupply) {
      throw new Error(`origin-vault-balances AMO ${strategyAddr} Curve pool probe failed`);
    }
    const selfHeldOTokenValue = decimalNumberFromBigInt((poolOTokenRaw * gaugeLpRaw) / lpTotalSupply, totalValueDecimals);
    const gaugeHardAssetValue = decimalNumberFromBigInt((poolHardAssetRaw * gaugeLpRaw) / lpTotalSupply, target.decimals);
    const gaugeUnderlyingValue = selfHeldOTokenValue + gaugeHardAssetValue;
    if (amoLpReportedUsd > Math.max(1, gaugeUnderlyingValue * 1.05)) {
      throw new Error(
        `origin-vault-balances AMO ${strategyAddr} non-idle balance ($${amoLpReportedUsd.toFixed(2)}) exceeds staked gauge LP value ($${gaugeUnderlyingValue.toFixed(2)})`,
      );
    }
    const selfHeldValue = Math.min(amoLpReportedUsd, selfHeldOTokenValue);
    if (selfHeldValue > target.value) {
      throw new Error(`origin-vault-balances AMO ${strategyAddr} self-held value exceeds vault asset balance`);
    }
    if (selfHeldValue > 0) {
      target.value -= selfHeldValue;
      selfHeldSlices.push({
        sourceKey: `origin-vault-balances:self-held:${strategyAddr}`,
        name: `Self-referential claim (${coin.symbol} in Curve AMO)`,
        value: selfHeldValue,
        risk: "very-high",
        selfReferential: true,
      });
    }
  }

  const selfReferentialValueUsd = selfHeldSlices.reduce((sum, slice) => sum + slice.value, 0);
  const totalReserveUsd = grossReserveUsd - selfReferentialValueUsd;
  const totalValueUsd = decimalNumberFromBigInt(totalValueRaw, totalValueDecimals);
  const immediateRedeemableUsd = values.reduce((sum, value) => sum + value.idleValue, 0);
  const assetCoverageRatio = grossReserveUsd / totalValueUsd;
  const unknownValue = Math.max(0, totalValueUsd - grossReserveUsd);
  const warnings = buildCoverageShortfallWarnings({
    code: "origin-vault-coverage-gap",
    message: (pct) => `Origin vault asset probes cover ${pct}% of totalValue()`,
    coverageRatio: assetCoverageRatio,
  });

  const slices = slicesFromValues([
    ...values,
    ...selfHeldSlices,
    { sourceKey: "origin-vault-balances:unknown", name: "Unmapped Origin vault exposure", value: unknownValue, risk: "high" },
  ]);
  for (const slice of slices) {
    const value = values.find((entry) => entry.sourceKey === slice.sourceKey);
    if (!value || value.coinId !== "usdc-circle" || value.value <= 0) continue;
    if (value.idleValue > value.value) {
      warnings.push({ code: "origin-idle-fraction-invalid", message: "Idle native balance exceeds the same-pin held balance; bounded fact rejected", severity: "info", effect: "info" });
      continue;
    }
    const pin = plan.observedBlock;
    slice.boundedFacts = [ReserveBoundedFactSchema.parse({
      factKey: `idle-native:${slice.sourceKey}`,
      kind: "currently-liquid-fraction",
      scope: { kind: "exposure", exposureKey: slice.sourceKey },
      asOfSec: pin.timestamp,
      publisher: "Origin vault onchain balances",
      sourceUrls: [`https://etherscan.io/address/${params.vaultAddress}`],
      assertion: "Same-block idle USDC balance divided by total vault USDC checkBalance; not stressed cash realization",
      contentDigest: domainDigest("origin-vault-idle-fraction.v1", { pin, sourceKey: slice.sourceKey, idleRaw: value.idleRaw, totalHeld: value.value }),
      provenance: { kind: "producer-observation", observer: "origin-vault-balances", sourceId: "origin-vault-check-balance", sourceGenerationId: `${pin.chain}:${pin.number}`, observedAtSec: pin.timestamp, maxAgeSec: V9_CANDIDATE_POLICY_V1.policy.semantic.backing.reserve.boundedFacts.currentLiquidFractionMaxAgeSec, confidence: "high" },
      assetId: value.coinId, unit: "USDC", chain: pin.chain,
      currentlyWithdrawable: value.idleValue, totalHeld: value.value, snapshotAtSec: pin.timestamp,
      availabilityMeaning: "currently-withdrawable-native-asset",
    })];
  }
  return {
    slices,
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      observedBlock: plan.observedBlock,
      boundedFactsGeneration: {
        sourceGenerationId: `${plan.observedBlock.chain}:${plan.observedBlock.number}`,
        observedAtSec: plan.observedBlock.timestamp,
        maxAgeSec: V9_CANDIDATE_POLICY_V1.policy.semantic.backing.reserve.boundedFacts.currentLiquidFractionMaxAgeSec,
      },
      ...notApplicableFreshnessMetadata(),
      details: {
        proofKind: "origin-vault-check-balance",
        vaultAddress: params.vaultAddress,
        totalValueDecimals,
        ...(selfReferentialValueUsd > 0 ? { grossReserveUsd, selfReferentialValueUsd } : {}),
      },
      totalReserveUsd,
      totalValueUsd,
      assetCoverageRatio,
      unknownExposurePct: unknownValue / Math.max(grossReserveUsd, totalValueUsd) * 100,
      totalValueRaw: totalValueRaw.toString(),
      idleVaultBalances: values.map((value) => ({
        name: value.name,
        value: value.idleValue,
        raw: value.idleRaw,
        ...(value.coinId ? { coinId: value.coinId } : {}),
      })),
      ...buildRedemptionSnapshotMetadata({
        capacityUsd: immediateRedeemableUsd,
        capacityKind: "live-direct-bounded",
        freshnessKind: "same-run-onchain",
        holderEligibility: "any-holder",
        settlementDelaySec: 0,
        ...(config.display?.url ? { sourceUrls: [config.display.url] } : {}),
      }),
    },
  };
};
