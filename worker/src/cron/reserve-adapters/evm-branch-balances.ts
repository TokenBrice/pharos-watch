import { bindAdapterCalls } from "./onchain";
import { mapWithConcurrency } from "../../lib/concurrency";
import { pinnedBlockPlan, readObservationBlockHeader } from "../../lib/reserve-observation/evm-observation-plan";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { MATERIAL_UNKNOWN_EXPOSURE_PCT } from "@shared/types/live-reserve-adapter-policy";
import { createAdapterIoLimiter } from "../../lib/reserve-observation/concurrency";
import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReserveWarning } from "@shared/types/live-reserves";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";
import { DECIMALS_SELECTOR, encodeAddressCallData, PAUSED_SELECTOR, TOTAL_SUPPLY_SELECTOR } from "../../lib/evm-selectors";
import type { AdapterFn } from "./types";
import {
  buildCoverageShortfallWarnings,
  buildRedemptionSnapshotMetadata,
  decimalNumberFromBigInt,
  makeOnchainCallers,
  probeOptionalRedemptionRateBps,
  requireOnchainInput,
  reserveInfoWarning,
} from "./helpers";
import {
  adaptBranchBalanceReserves,
  fetchBranchBalances,
  fetchBranchPriceMap,
  readBranchBalanceParams,
} from "./branch-balances";
import { decodeNonZeroAddressWord, decodeStrictBoolWord, decodeUint256Word } from "../../lib/evm-abi-codec";
import { addressFromWord, decodeWords, decodeUintArray } from "./evm-branch-observation";
import { observeHoneyFactoryRedemptionCapacity, type RedemptionCapacityObservation } from "./honey-factory";
import {
  buildUsdnImbalanceRedemptionObservation,
  observeNexusPoolOneTokenRedemption,
  readUsdnImbalanceHeadroomState,
  type UsdnHeadroomState,
} from "./evm-branch-redemptions";
import { applyBabelFishAccounting } from "./babelfish";
import type { BranchBalanceParams, BranchPriceObservation } from "./branch-balances";
import { hasDegradingWarnings, hasFatalWarnings } from "./validate";

const ADAPTER_KEY = "evm-branch-balances";
const DEFAULT_DEBT_DECIMALS = 18;
// Reconcile Ethereum and Plume vaults together. The owner reviewed a $0.01 cap
// on 2026-12-18, about 6x the 1,650 micro-USDC ($0.001650) shortfall measured
// on 2026-12-06 and 2026-12-18. Keep signed shortfallRaw and both totals exact.
const PUSD_MAX_DIFFERENCE_RAW = 10_000n;
const PUSD_MAX_BLOCK_AGE_SEC = 10 * 60;
const NEST_PREVIEW_SHARES = 1_000_000_000n; // 1,000 pUSD

function requirePlumeRoster(coin: ReserveAdapterCoin, params: BranchBalanceParams) {
  const bridge = coin.reserves?.find((row) => row.coinId === "usdc-circle" && row.intermediary?.kind === "bridge")?.intermediary;
  const vault = params.debtContract?.toLowerCase();
  const deployments = coin.contracts ?? [];
  if (!bridge?.verified || bridge.chain !== "plume" || !bridge.contract || !vault ||
      params.debtSelector !== TOTAL_SUPPLY_SELECTOR || params.debtDecimals !== 6 ||
      params.redemptionCapacity?.kind !== "nest-instant-redeem" ||
      deployments.length !== 2 || params.branches.length !== 3) {
    throw new Error("pusd-plume: incomplete vault or bridge identity");
  }
  const native = WORKER_TRACKED_META_BY_ID.get("usdc-circle")?.contracts;
  const expected = new Set(["ethereum", "plume"].map((chain) => {
    const usdc = native?.find((token) => token.chain === chain && token.decimals === 6);
    if (!usdc || !deployments.some((d) => d.chain === chain && d.address.toLowerCase() === vault && d.decimals === 6)) {
      throw new Error(`pusd-plume: missing reviewed deployment on ${chain}`);
    }
    return `${chain}:${usdc.address.toLowerCase()}`;
  }));
  const bridgedKey = `plume:${bridge.contract.toLowerCase()}`;
  expected.add(bridgedKey);
  for (const branch of params.branches) {
    const key = `${branch.chain}:${branch.token.address.toLowerCase()}`;
    if (!expected.delete(key) || branch.token.chain !== branch.chain || branch.token.decimals !== 6 ||
        branch.holder.toLowerCase() !== vault || branch.balanceRead || branch.receipt || branch.priceUsd !== 1 ||
        branch.coinId !== "usdc-circle" || branch.depType !== "wrapper" || branch.unclassifiedSelfReferential ||
        branch.risk !== (key === bridgedKey ? "medium" : "low")) {
      throw new Error("pusd-plume: unreviewed USDC branch");
    }
  }
  return { bridge, bridgedKey, deployments };
}

// Only opt in for reviewed local supplies. Summing a global debt getter or
// a canonical stock with bridged copies would double-count liabilities.
async function readDeploymentSupplies(
  deployments: NonNullable<ReserveAdapterCoin["contracts"]>,
  plans: ReadonlyMap<string, Awaited<ReturnType<typeof pinnedBlockPlan>>>,
  signal: AbortSignal,
  decimals: number,
) {
  const byChain: Record<string, string> = {};
  let total = 0n;
  for (const deployment of deployments) {
    const { chain, address } = deployment;
    const plan = plans.get(chain);
    if (!plan || Object.hasOwn(byChain, chain) || deployment.decimals !== decimals) {
      throw new Error(`${ADAPTER_KEY}: unbound liability on ${chain}`);
    }
    const reader = makeOnchainCallers({ chain }, { signal, ctx: plan.ctx });
    const supply = decodeUint256Word(await reader.raw(address, TOTAL_SUPPLY_SELECTOR));
    if (supply == null || decodeUint256Word(await reader.raw(address, DECIMALS_SELECTOR)) !== BigInt(decimals)) {
      throw new Error(`${ADAPTER_KEY}: invalid ${chain} liability`);
    }
    byChain[chain] = supply.toString();
    total += supply;
  }
  return { byChain, total };
}

// Instant redemption burns pUSD and pays native USDC from the vault on the same
// chain. Moving pUSD to the other chain first is not atomic, so each vault counts
// only up to the pUSD that exists beside it. USDC.e is never paid out.
async function readNestInstantRedemption(
  capacity: Extract<NonNullable<BranchBalanceParams["redemptionCapacity"]>, { kind: "nest-instant-redeem" }>,
  vault: string,
  bridgedKey: string,
  plans: ReadonlyMap<string, Awaited<ReturnType<typeof pinnedBlockPlan>>>,
  balances: Awaited<ReturnType<typeof fetchBranchBalances>>,
  supplyByChain: Record<string, string>,
  signal: AbortSignal,
) {
  const chains = [];
  let feeBps = 0;
  for (const [chain, { ctx }] of plans) {
    const reader = makeOnchainCallers({ chain }, { signal, ctx });
    const [assetRaw, shareRaw, previewRaw, pausedRaw] = await Promise.all([
      reader.raw(capacity.nestVault, "0x38d52e0f"), // asset()
      reader.raw(capacity.nestVault, "0xa8d5fd65"), // share()
      reader.raw(capacity.nestVault, `0xca1435f3${NEST_PREVIEW_SHARES.toString(16).padStart(64, "0")}`), // previewInstantRedeem(uint256)
      reader.raw(capacity.complianceProxy, PAUSED_SELECTOR),
    ]);
    const asset = decodeNonZeroAddressWord(assetRaw)?.toLowerCase();
    const paused = decodeStrictBoolWord(pausedRaw);
    const [paid, fee] = previewRaw ? decodeWords(previewRaw, "previewInstantRedeem") : [];
    // The roster holds native USDC and one bridged token; only the native branch is a reviewed payout.
    const held = `${chain}:${asset}` === bridgedKey ? null
      : balances.find(({ branch }) => branch.chain === chain && branch.token.address.toLowerCase() === asset)?.balanceRaw;
    const share = decodeNonZeroAddressWord(shareRaw)?.toLowerCase();
    if (share !== vault.toLowerCase() || held == null || paused == null ||
        paid == null || fee == null || paid + fee === 0n) {
      if (paused || chains.some((leg) => leg.paused) || (share && share !== vault.toLowerCase()) ||
          (asset && held == null)) return "blocked";
      return null;
    }
    const supply = BigInt(supplyByChain[chain]!);
    const redeemable = paused ? 0n : held < supply ? held : supply;
    feeBps = Math.max(feeBps, Number((fee * 1_000_000n) / (paid + fee)) / 100);
    chains.push({
      chain, paused, nativeUsdc: decimalNumberFromBigInt(held, 6), supply: decimalNumberFromBigInt(supply, 6),
      capacityUsd: decimalNumberFromBigInt(redeemable, 6),
    });
  }
  const closed = chains.every(({ paused }) => paused);
  return buildRedemptionSnapshotMetadata({
    capacityUsd: chains.reduce((sum, { capacityUsd }) => sum + capacityUsd, 0),
    capacityKind: "live-direct",
    freshnessKind: "same-run-onchain",
    routeStatus: closed ? "paused" : "open",
    routeStatusSource: "onchain",
    routeObserved: true,
    ...(closed ? { routeStatusReason: "The pUSD compliance proxy is paused on every chain" } : {}),
    holderEligibility: "whitelisted-primary",
    settlementDelaySec: 0,
    feeBps,
    outputAssetKeys: ["usdc-circle"],
    sourceUrls: [...capacity.sourceUrls],
    chainCapacities: chains,
  });
}

export const fetchEvmBranchBalancesReserves: AdapterFn = async (coin, config, signal, ctx) => {
  const input = requireOnchainInput(config.inputs.primary, ADAPTER_KEY);
  const params = readBranchBalanceParams(config, ADAPTER_KEY);
  // A deployment-local totalSupply is opt-in. Other branch adapters keep
  // their primary-chain system debt, even if custody spans multiple chains.
  const plume = coin.id === "pusd-plume" ? requirePlumeRoster(coin, params) : null;
  const attemptCtx = { ...ctx, ioLimiter: ctx?.ioLimiter ?? createAdapterIoLimiter(2) };
  const plan = await pinnedBlockPlan({ chain: input.chain, signal, ctx: attemptCtx, requireHash: !!plume, ...params });
  ctx = plan.ctx;
  const onchain = bindAdapterCalls(input, params, signal, ctx);
  if (params.priceOracle && params.branches.some((branch) =>
    (branch.chain ?? branch.token.chain) !== input.chain || branch.priceUsd != null
  )) {
    throw new Error(`${ADAPTER_KEY}: pinned price oracle requires same-chain branches without fixed prices`);
  }
  const reviewedCensusStartSec = params.census?.kind === "reviewed-roster"
    ? Date.parse(`${params.census.reviewedAt}T00:00:00Z`) / 1000 : null;
  let censusComplete = false;
  if (params.census?.kind === "reviewed-roster") {
    const reviewStartSec = reviewedCensusStartSec!;
    const clockSec = attemptCtx.nowSec ?? Math.floor(Date.now() / 1000);
    const maxAgeSec = V9_CANDIDATE_POLICY_V1.policy.semantic.evidence.evidenceExpiry.reviewedResearchMaxAgeSec;
    // Date-only reviews must have elapsed before both the attempt and its
    // pinned observation, and freshness conservatively starts at midnight.
    censusComplete = Number.isFinite(reviewStartSec) &&
      reviewStartSec + 86400 <= Math.min(clockSec, plan.observedBlock.timestamp) &&
      clockSec - reviewStartSec <= maxAgeSec;
  }
  if (params.census?.kind === "onchain-registry") {
    const census = params.census;
    if (params.branches.length > census.maxAssets ||
        params.branches.some((branch) => (branch.chain ?? branch.token.chain) !== input.chain)) {
      throw new Error(`${ADAPTER_KEY}: registry census exceeds its bound or crosses chains`);
    }
    const registryRaw = await onchain.raw(census.contract, census.selector);
    const registryWords = decodeWords(registryRaw, "reserve registry");
    if (registryWords[0] !== 32n || registryWords.length !== params.branches.length + 2) {
      throw new Error(`${ADAPTER_KEY}: reserve registry census length or ABI layout changed`);
    }
    const assets = decodeUintArray(
      registryRaw,
      params.branches.length,
      "reserve registry",
    ).map((address) => addressFromWord(address, "reserve registry asset").toLowerCase());
    const configured = new Set(params.branches.map((branch) =>
      (census.identity === "holder" ? branch.holder : branch.token.address).toLowerCase()));
    if (configured.size !== params.branches.length || new Set(assets).size !== assets.length ||
        assets.some((address) => !configured.has(address))) {
      throw new Error(`${ADAPTER_KEY}: reserve registry drift; reviewed constituents no longer match`);
    }
    censusComplete = true;
  }
  const chainPlans = new Map([[input.chain, plan]]);
  for (const branch of params.branches) {
    const chain = branch.chain ?? input.chain;
    if (!chainPlans.has(chain)) {
      chainPlans.set(chain, await pinnedBlockPlan({
        chain, signal, requireHash: !!plume, ctx: { ...attemptCtx, observedBlock: undefined },
      }));
    }
  }
  if (censusComplete && reviewedCensusStartSec !== null) {
    for (const chainPlan of chainPlans.values()) {
      if (reviewedCensusStartSec + 86400 > chainPlan.observedBlock.timestamp) {
        censusComplete = false;
        break;
      }
    }
  }
  const debtDecimals = params.debtDecimals ?? DEFAULT_DEBT_DECIMALS;
  if (plume) {
    if (!censusComplete || chainPlans.size !== 2) throw new Error("pusd-plume: vault census incomplete or expired");
    const now = attemptCtx.nowSec ?? Math.floor(Date.now() / 1000);
    for (const [chain, chainPlan] of chainPlans) {
      const { timestamp } = chainPlan.observedBlock;
      if (!Number.isSafeInteger(timestamp) || timestamp < now - PUSD_MAX_BLOCK_AGE_SEC || timestamp > now + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC) {
        throw new Error(`pusd-plume: invalid ${chain} block clock`);
      }
    }
  }
  const deploymentDebt = plume ? await readDeploymentSupplies(plume.deployments, chainPlans, signal, debtDecimals) : null;
  const balanceGroups = [...chainPlans].map(([chain, chainPlan]) => {
    const branches = params.branches.filter((branch) => (branch.chain ?? input.chain) === chain);
    return branches.length === 0 ? Promise.resolve([]) : fetchBranchBalances(
      { ...input, chain },
      { ...params, branches, ...(chain !== input.chain ? { rpcUrl: undefined, fallbackRpcUrl: undefined } : {}) },
      signal, chainPlan.ctx,
    );
  });
  const observationDetails = {
    ...(chainPlans.size > 1
      ? { observedBlocks: [...chainPlans.values()].map((entry) => entry.observedBlock) }
      : {}),
    censusScope: params.census?.kind ?? "configured-branches",
    ...(params.census ? { census: params.census } : {}),
    ...(params.priceOracle ? { priceOracle: params.priceOracle } : {}),
  };
  const debtSelector = params.debtSelector;
  const redemptionCapacityParams = params.redemptionCapacity;

  const [balances, redemptionFeeBps, debtRaw, redemptionCapacity, usdnHeadroomRead] = await Promise.all([
    Promise.all(balanceGroups).then((groups) => groups.flat()),
    probeOptionalRedemptionRateBps(
      input,
      params.redemptionRateProbe,
      signal,
      ctx,
      params.rpcUrl,
      params.fallbackRpcUrl,
    ),
    deploymentDebt?.total ?? (debtSelector
      ? onchain.raw(params.debtContract ?? params.branches[0].holder, debtSelector).then(decodeUint256Word)
      : Promise.resolve(null)),
    redemptionCapacityParams?.kind === "honey-factory-vaults"
      ? observeHoneyFactoryRedemptionCapacity(
          input,
          redemptionCapacityParams,
          signal,
          ctx,
          params.rpcUrl,
          params.fallbackRpcUrl,
        )
      : redemptionCapacityParams?.kind === "nexus-pool-one-token"
        ? observeNexusPoolOneTokenRedemption(
            input,
            redemptionCapacityParams,
            signal,
            ctx,
            params.rpcUrl,
            params.fallbackRpcUrl,
          )
        : Promise.resolve<RedemptionCapacityObservation>({ warnings: [] }),
    redemptionCapacityParams?.kind === "usdn-imbalance-headroom"
      ? readUsdnImbalanceHeadroomState(
          input,
          redemptionCapacityParams,
          signal,
          ctx,
          params.rpcUrl,
          params.fallbackRpcUrl,
        )
      : Promise.resolve<{ state?: UsdnHeadroomState; warning?: LiveReserveWarning }>({}),
  ]);

  // A configured liability read is mandatory, not optional telemetry: do not
  // publish collateral alone when the reserve/supply reconciliation is missing.
  if (debtSelector && debtRaw == null) {
    throw new Error(`${ADAPTER_KEY}: configured liability read unavailable or malformed; cannot reconcile reserves`);
  }

  // Honey custody composition: a custody-mode vault's idle balance is not the
  // backing. The factory-owned net vault shares (shares minus collected fees)
  // converted to underlying assets are the vault's claim, so branch balances
  // whose holder is a custody vault (or its custody wallet) are replaced by
  // the net-share conversion observed in the same multicall round.
  if (redemptionCapacityParams?.kind === "honey-factory-vaults") {
    const custodyBackingByHolder = redemptionCapacity.custodyBackingByHolder;
    if (custodyBackingByHolder == null) {
      throw new Error(
        `${ADAPTER_KEY}: HoneyFactory vault state unavailable; cannot derive custody-mode branch composition: ${
          redemptionCapacity.errorMessage ?? "unknown failure"
        }`,
      );
    }
    for (const entry of balances) {
      const chain = entry.branch.chain ?? input.chain;
      const custodyBacking = custodyBackingByHolder.get(
        `${chain}:${entry.branch.holder.toLowerCase()}`,
      );
      if (custodyBacking != null) {
        entry.balanceRaw = custodyBacking;
      }
    }
  }

  let nominalReconciliation;
  if (deploymentDebt) {
    for (const [chain, { observedBlock, ctx: chainCtx }] of chainPlans) {
      const closing = await readObservationBlockHeader({ chain, signal, ctx: chainCtx }, observedBlock.number);
      if (!closing || closing.hash !== observedBlock.blockHash || closing.timestamp !== observedBlock.timestamp) {
        throw new Error(`pusd-plume: ${chain} observation block changed or unavailable`);
      }
    }
    const reserveRaw = balances.reduce((sum, entry) => {
      if (entry.balanceRaw == null || entry.observedDecimals !== 6n) throw new Error("pusd-plume: incomplete USDC balance");
      return sum + entry.balanceRaw;
    }, 0n);
    if (!debtRaw || !reserveRaw) throw new Error("pusd-plume: empty liability or backing");
    const shortfall = debtRaw - reserveRaw;
    if (shortfall > PUSD_MAX_DIFFERENCE_RAW || shortfall < -PUSD_MAX_DIFFERENCE_RAW) {
      throw new Error(`pusd-plume: nominal reconciliation failed (${shortfall} micro-USDC shortfall)`);
    }
    nominalReconciliation = {
      basis: "USDC-claims-at-par", decimals: debtDecimals, deploymentDebt: deploymentDebt.byChain,
      maxBlockAgeSec: PUSD_MAX_BLOCK_AGE_SEC, reserveRaw: reserveRaw.toString(),
      liabilityRaw: debtRaw.toString(), shortfallRaw: shortfall.toString(), maxDifferenceRaw: PUSD_MAX_DIFFERENCE_RAW.toString(),
    };
  }

  const nestRedemption = plume && deploymentDebt && redemptionCapacityParams?.kind === "nest-instant-redeem"
    ? await readNestInstantRedemption(
        redemptionCapacityParams, params.debtContract!, plume.bridgedKey, chainPlans, balances, deploymentDebt.byChain, signal,
      )
    : null;

  const priceMapWarnings: LiveReserveWarning[] = [];
  const priceObservations = new Map<string, BranchPriceObservation>();
  const priceMap = params.priceOracle
    ? new Map((await mapWithConcurrency(balances, 4, async ({ branch, balanceRaw }) => {
        if (balanceRaw == null || balanceRaw === 0n) return null;
        const oracle = params.priceOracle!;
        const raw = await onchain.uint256(
          oracle.contract, encodeAddressCallData(oracle.selector, branch.token.address),
        );
        if (raw != null && raw > 0n) {
          priceObservations.set(branch.name, {
            sourceKind: "pinned-oracle",
            sourceLookup: `${input.chain}:${oracle.contract}:${oracle.selector}:${branch.token.address}`,
            quoteTimestamp: plan.observedBlock.timestamp,
            quoteConfidence: null,
          });
        }
        return raw != null && raw > 0n
          ? [branch.name, decimalNumberFromBigInt(raw, oracle.decimals)] as const
          : null;
      })).filter((entry): entry is readonly [string, number] => entry != null))
    : await fetchBranchPriceMap(balances, signal, priceMapWarnings, ctx, priceObservations);

  const totalDebtUsd = debtRaw != null ? decimalNumberFromBigInt(debtRaw, debtDecimals) : undefined;
  let usdnRedemption: RedemptionCapacityObservation = { warnings: usdnHeadroomRead.warning ? [usdnHeadroomRead.warning] : [] };
  if (redemptionCapacityParams?.kind === "usdn-imbalance-headroom" && usdnHeadroomRead.state) {
    const assetBranch = balances.find(
      ({ branch }) => branch.token.address.toLowerCase() === redemptionCapacityParams.expectedAssetAddress.toLowerCase(),
    );
    usdnRedemption = buildUsdnImbalanceRedemptionObservation(
      usdnHeadroomRead.state,
      assetBranch ? priceMap.get(assetBranch.branch.name) : undefined,
      assetBranch?.balanceRaw ?? null,
      totalDebtUsd,
    );
  }

  const baseMetadata = {
    observedBlock: plan.observedBlock,
    ...(redemptionFeeBps != null
      ? buildRedemptionSnapshotMetadata({
          feeBps: redemptionFeeBps,
          freshnessKind: "same-run-onchain",
        })
      : {}),
    ...(redemptionCapacity.metadata ?? {}),
    ...(usdnRedemption.metadata ?? {}),
    ...(nestRedemption === "blocked" ? {} : nestRedemption),
  };
  const commonWarnings = [...priceMapWarnings, ...redemptionCapacity.warnings, ...usdnRedemption.warnings];
  if (plume && (!nestRedemption || nestRedemption === "blocked")) {
    commonWarnings.push(reserveInfoWarning(
      "pusd-redemption-unread",
      "The pUSD instant redemption contracts could not be read; redemption capacity is unavailable",
    ));
  }

  const result = adaptBranchBalanceReserves({
    adapterKey: ADAPTER_KEY,
    balances,
    priceMap,
    priceObservations,
    censusComplete,
    liabilityUsd: totalDebtUsd,
    details: { ...observationDetails, ...(nominalReconciliation ? { nominalReconciliation } : {}) },
    metadata: { ...baseMetadata, ...(totalDebtUsd != null ? { totalDebtUsd } : {}) },
  });
  if (nestRedemption === "blocked" ||
      ("redemptionHoldBlocked" in redemptionCapacity && redemptionCapacity.redemptionHoldBlocked) ||
      ("redemptionHoldBlocked" in usdnHeadroomRead && usdnHeadroomRead.redemptionHoldBlocked)) {
    result.redemptionHoldBlocked = true;
  }
  if (plume) {
    const bridged = result.slices.find((slice) => slice.sourceKey === `${ADAPTER_KEY}:${plume.bridgedKey}`);
    if (bridged) bridged.intermediary = plume.bridge;
  }
  applyBabelFishAccounting({ coinId: coin.id, debtSelector, debtRaw, debtDecimals, balances, censusComplete, result, totalDebtUsd });
  // Unknown or circular claims cannot become a full collateralization numerator.
  if (
    totalDebtUsd != null && totalDebtUsd > 0 && censusComplete && result.metadata?.valuationComplete === true
    && result.metadata.ratioUnavailableReason == null && result.metadata.ratioWithheldReason == null
  ) {
    const details = result.metadata.details as { knownReserveValueUsd: number; selfReferentialValueUsd?: number };
    const selfReferentialValueUsd = details.selfReferentialValueUsd ?? 0;
    const measuredBookUsd = details.knownReserveValueUsd + selfReferentialValueUsd;
    // Material circular claims make an external-only ratio a misleading
    // solvency statistic; withhold it (self-referential-reserve already degrades).
    if (measuredBookUsd > 0 && (selfReferentialValueUsd / measuredBookUsd) * 100 > MATERIAL_UNKNOWN_EXPOSURE_PCT) {
      result.metadata.ratioWithheldReason = "self-referential-claims";
    } else {
      const ratio = details.knownReserveValueUsd / totalDebtUsd;
      result.metadata.collateralizationRatio = ratio;
      commonWarnings.push(...buildCoverageShortfallWarnings({
        code: "undercollateralized",
        message: (pct) => `${ADAPTER_KEY} collateralization ratio ${pct}% below the coverage threshold (collateral ${details.knownReserveValueUsd.toFixed(2)} USD vs debt ${totalDebtUsd.toFixed(2)} USD)`,
        coverageRatio: ratio,
      }));
    }
  }
  // Only independently complete custody composition can separate these
  // operational conditions from reserve admission. Other defects stay degraded.
  if (
    censusComplete && result.metadata?.valuationComplete === true
    && !hasDegradingWarnings(result.warnings) && !hasFatalWarnings(result.warnings)
    && commonWarnings.every((warning) => warning.effect === "info"
      || warning.code === "redemption-capacity-non-stable-assets-skipped"
      || warning.code === "honey-redemption-paused")
  ) {
    for (let index = 0; index < commonWarnings.length; index++) {
      const warning = commonWarnings[index];
      if (warning.code === "redemption-capacity-non-stable-assets-skipped" || warning.code === "honey-redemption-paused") {
        commonWarnings[index] = reserveInfoWarning(warning.code, warning.message);
      }
    }
  }
  return commonWarnings.length > 0
    ? { ...result, warnings: [...(result.warnings ?? []), ...commonWarnings] }
    : result;
};
