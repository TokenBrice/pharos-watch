import { sleepWithSignal } from "../../lib/abort";
import { mapWithConcurrency } from "../../lib/concurrency";
import { toErrorMessage } from "@shared/lib/error-utils";
import { parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import type { ReserveSlice } from "@shared/types/reserves";
import { decodeAbiParameters } from "viem/utils";
import { encodeAddressCallData, encodeUint256, BALANCE_OF_SELECTOR } from "../../lib/evm-selectors";
import {
  buildRedemptionSnapshotMetadata,
  decimalNumberFromBigInt,
  fetchOnchainMulticall3,
  notApplicableFreshnessMetadata,
  requireOnchainInput,
  reserveInfoWarning,
  slicesFromValues,
  valueUsdFromBigIntPrice,
} from "./helpers";
import type { AdapterFn, AdapterContext } from "./types";
import { decodeStrictBoolWord, decodeUint256Word } from "../../lib/evm-abi-codec";
import { isRpcExecutionRevertError, type JsonRpcTransportOutcome } from "../../lib/evm-rpc";
import { getRpcRequestObserver, withRpcRequestObserver } from "../../lib/rpc-request-observer";
import { addressObservation, customObservation, executeEvmObservationPlan, pinnedBlockPlan } from "../../lib/reserve-observation/evm-observation-plan";

const ADAPTER_KEY = "parallelizer-balances";
const SELECTORS = {
  tokenP: "0x1978a5ed",
  getCollateralList: "0xb7181361",
  getCollateralDecimals: "0xeb7aac5f",
  getOracleValues: "0x38c269eb",
  isPaused: "0x0d126627",
  quoteRedemptionCurve: "0xd703a0cd",
} as const;
const REDEEM_ACTION = 2n;
const MAX_COLLATERALS_PER_DEPLOYMENT = 32;
const WAD = 10n ** 18n;
const REDEMPTION_PROBE_UNITS = 1_000n;
const REDEMPTION_PROBE_RAW = REDEMPTION_PROBE_UNITS * WAD; // 1,000 USDp avoids 6-decimal USDC dust truncation

type ParallelizerBalancesParams = ReturnType<typeof parseLiveReserveAdapterParams<typeof ADAPTER_KEY>>;
type ParallelizerAsset = ParallelizerBalancesParams["deployments"][number]["assets"][number];
type ParallelizerDeployment = ParallelizerBalancesParams["deployments"][number];

interface ParallelizerBalanceObservation {
  chain: string;
  vaultAddress: string;
  address: string;
  value: number;
  balanceRaw: string;
  priceUsd: number;
  descriptor?: ParallelizerAsset;
  paused: boolean;
}

function encodePauseCall(address: string): string {
  return `${encodeAddressCallData(SELECTORS.isPaused, address)}${encodeUint256(REDEEM_ACTION)}`;
}

function parseAddressArray(raw: string | null, label: string): string[] {
  if (raw == null || !/^0x[0-9a-fA-F]+$/.test(raw)) {
    throw new Error(`${ADAPTER_KEY}: ${label} returned malformed data`);
  }
  try {
    const [addresses] = decodeAbiParameters([{ type: "address[]" }], raw as `0x${string}`);
    if (addresses.length === 0 || addresses.length > MAX_COLLATERALS_PER_DEPLOYMENT) {
      throw new Error("unexpected collateral count");
    }
    const normalized = addresses.map((address) => address.toLowerCase());
    if (new Set(normalized).size !== normalized.length) {
      throw new Error("duplicate collateral address");
    }
    return normalized;
  } catch (error) {
    const message = toErrorMessage(error);
    throw new Error(`${ADAPTER_KEY}: ${label} could not be decoded (${message})`);
  }
}

function parseOraclePrice(raw: string | null, label: string): { priceRaw: bigint; priceUsd: number } {
  if (raw == null || !/^0x[0-9a-fA-F]{320,}$/.test(raw)) {
    throw new Error(`${ADAPTER_KEY}: ${label} returned malformed oracle data`);
  }
  const priceRaw = BigInt(`0x${raw.slice(2 + 4 * 64, 2 + 5 * 64)}`);
  const priceUsd = decimalNumberFromBigInt(priceRaw, 18);
  if (!Number.isFinite(priceUsd) || priceUsd <= 0) {
    throw new Error(`${ADAPTER_KEY}: ${label} returned a non-positive oracle price`);
  }
  return { priceRaw, priceUsd };
}

function parseRedemptionQuote(raw: string | null, label: string): { tokens: string[]; amounts: bigint[] } {
  if (raw == null || !/^0x[0-9a-fA-F]+$/.test(raw)) {
    throw new Error(`${ADAPTER_KEY}: ${label} returned malformed data`);
  }
  try {
    const [tokens, amounts] = decodeAbiParameters([{ type: "address[]" }, { type: "uint256[]" }], raw as `0x${string}`);
    if (tokens.length === 0 || tokens.length !== amounts.length || tokens.length > MAX_COLLATERALS_PER_DEPLOYMENT) {
      throw new Error("inconsistent quote dimensions");
    }
    return { tokens: tokens.map((token) => token.toLowerCase()), amounts: [...amounts] };
  } catch (error) {
    const message = toErrorMessage(error);
    throw new Error(`${ADAPTER_KEY}: ${label} could not be decoded (${message})`);
  }
}

// Keep provider URLs, exception text and RPC bodies out of persisted errors.
function identityFailure(outcome: JsonRpcTransportOutcome) {
  if (outcome.status === "http-error") {
    const status = outcome.response.status;
    return { reason: `HTTP ${status}`, transient: status === 408 || status === 429 || status >= 500 };
  }
  if (outcome.status === "rpc-error") {
    const error = outcome.rows.get(1)?.error;
    const code = error?.code;
    return {
      reason: Number.isSafeInteger(code) ? `RPC error ${code}` : "RPC error",
      transient: error != null && !isRpcExecutionRevertError(error)
        && (code === -32603 || code === -32000 || code === -32005 || code === 429),
    };
  }
  if (outcome.status === "transport-error") {
    return { reason: outcome.responseReceived ? "unreadable response body" : "no-response", transient: true };
  }
  if (outcome.status === "response" && outcome.rows.get(1)?.result == null) {
    return { reason: "null RPC result", transient: true };
  }
  return { reason: outcome.status === "response" ? "invalid multicall result" : outcome.status, transient: false };
}

async function readHyperEvmIdentity(options: Parameters<typeof fetchOnchainMulticall3>[0]) {
  const parent = getRpcRequestObserver();
  const reasons = new Set<string>();
  let transient = false;
  // The shared RPC reader exhausts eligible endpoints before returning null.
  // Retry that pinned read once, without multiplying per-endpoint retries.
  const read = () => withRpcRequestObserver({
    ...parent,
    beforeRequest: (url) => parent?.beforeRequest(url) ?? true,
    onOutcome: (url, outcome, scope) => {
      parent?.onOutcome(url, outcome, scope);
      const failure = identityFailure(outcome);
      reasons.add(failure.reason);
      transient ||= failure.transient;
    },
  }, () => fetchOnchainMulticall3({ ...options, maxRetries: 0 }));
  let results = await read();
  if (!results && transient) {
    await sleepWithSignal(1_000, options.signal);
    results = await read();
  }
  if (!results) {
    throw new Error(`${ADAPTER_KEY}: hyperevm identity multicall failed (${[...reasons].join(", ") || "no eligible RPC"})`);
  }
  return results;
}

async function readDeployment(
  primaryInput: ReturnType<typeof requireOnchainInput>,
  deployment: ParallelizerDeployment,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<{
  observations: ParallelizerBalanceObservation[];
  observedBlock: NonNullable<AdapterContext["observedBlock"]>;
  paused: boolean;
  redemptionFeeBps: number | null;
}> {
  const input = { chain: deployment.chain, rpcMode: primaryInput.rpcMode };
  const plan = await pinnedBlockPlan({
    chain: input.chain, signal,
    ctx: { ...ctx, observedBlock: ctx?.observedBlock?.chain === input.chain ? ctx.observedBlock : undefined },
    rpcUrl: deployment.rpcUrl, fallbackRpcUrl: deployment.fallbackRpcUrl,
  });
  const callOptions = {
    chain: input.chain,
    signal,
    ctx: plan.ctx,
    rpcUrl: deployment.rpcUrl,
    fallbackRpcUrl: deployment.fallbackRpcUrl,
  };

  const identityStage = await executeEvmObservationPlan({
    adapterKey: ADAPTER_KEY,
    fields: [
      addressObservation({
        label: "token-p", contract: deployment.vaultAddress, data: SELECTORS.tokenP,
        verify: (tokenP) => {
          if (tokenP === "0x0000000000000000000000000000000000000000") {
            throw new Error(`${ADAPTER_KEY}: tokenP() returned an invalid address`);
          }
          if (tokenP !== deployment.expectedTokenP.toLowerCase()) {
            throw new Error(`${ADAPTER_KEY}: ${deployment.chain} tokenP identity mismatch (${tokenP} != ${deployment.expectedTokenP})`);
          }
          return null;
        },
      }),
      customObservation({
        label: "collateral-list", contract: deployment.vaultAddress, data: SELECTORS.getCollateralList,
        decode: (raw) => parseAddressArray(raw, `${deployment.chain} getCollateralList()`),
      }),
    ] as const,
    onFailure: (label) => {
      if (label === "collateral-list") parseAddressArray(null, `${deployment.chain} getCollateralList()`);
      throw new Error(`${ADAPTER_KEY}: tokenP() returned an invalid address`);
    },
    onDecodeError: (error, label) => {
      if (label === "token-p") throw new Error(`${ADAPTER_KEY}: tokenP() returned an invalid address`);
      throw error;
    },
    read: async (calls) => {
      if (deployment.chain === "hyperevm") return readHyperEvmIdentity({ ...callOptions, calls });
      const results = await fetchOnchainMulticall3({ ...callOptions, calls });
      if (!results) throw new Error(`${ADAPTER_KEY}: ${deployment.chain} identity multicall failed`);
      return results;
    },
  });
  const collateralAddresses = identityStage.values["collateral-list"];
  const configuredByAddress = new Map(
    deployment.assets.map((asset) => [asset.address.toLowerCase(), asset]),
  );
  const missingConfigured = deployment.assets
    .map((asset) => asset.address.toLowerCase())
    .filter((address) => !collateralAddresses.includes(address));
  if (missingConfigured.length > 0) {
    throw new Error(
      `${ADAPTER_KEY}: ${deployment.chain} collateral list is missing configured assets: ${missingConfigured.join(", ")}`,
    );
  }

  // Redeem pause is GLOBAL per Parallelizer vault: LibSetters._setPauseState in
  // parallel-protocol/parallel-parallelizer routes Mint/Burn to per-collateral
  // flags but Redeem to the vault-wide `isRedemptionLive`, ignoring the
  // collateral argument. One read per deployment; the flag applies to every
  // collateral held by that vault.
  const pauseStage = await executeEvmObservationPlan({
    adapterKey: ADAPTER_KEY,
    fields: [customObservation({
      label: "redemption-paused", contract: deployment.vaultAddress,
      data: encodePauseCall(collateralAddresses[0]!),
      optional: true, decode: decodeStrictBoolWord,
    })] as const,
    read: async (calls) => {
      const results = await fetchOnchainMulticall3({ ...callOptions, calls });
      if (!results) throw new Error(`${ADAPTER_KEY}: ${deployment.chain} redemption pause multicall failed`);
      return results;
    },
  });
  const paused = pauseStage.values["redemption-paused"];
  if (paused == null) throw new Error(`${ADAPTER_KEY}: ${deployment.chain} redemption pause check failed`);

  const assetStage = await executeEvmObservationPlan({
    adapterKey: ADAPTER_KEY,
    fields: collateralAddresses.flatMap((address, index) => [
      customObservation({
        label: `asset:${index}:decimals`, contract: deployment.vaultAddress,
        data: encodeAddressCallData(SELECTORS.getCollateralDecimals, address),
        optional: true, decode: decodeUint256Word,
      }),
      customObservation({
        label: `asset:${index}:balance`, contract: address,
        data: encodeAddressCallData(BALANCE_OF_SELECTOR, deployment.vaultAddress),
        optional: true, decode: decodeUint256Word,
      }),
      customObservation({
        label: `asset:${index}:oracle`, contract: deployment.vaultAddress,
        data: encodeAddressCallData(SELECTORS.getOracleValues, address),
        decode: (raw) => parseOraclePrice(raw, `${deployment.chain} ${address} getOracleValues()`),
      }),
    ]),
    onDecodeError: (error) => { throw error; },
    read: async (calls) => {
      const results = await fetchOnchainMulticall3({ ...callOptions, calls });
      if (!results) throw new Error(`${ADAPTER_KEY}: ${deployment.chain} asset multicall failed`);
      return results;
    },
  });

  const valuationByAddress = new Map<string, { priceRaw: bigint; decimals: number }>();
  const observations = collateralAddresses.map((address, index) => {
    const descriptor = configuredByAddress.get(address);
    // Decimals are always read from the vault (addCollateral stores the
    // token's on-chain decimals), so a configured descriptor is verified
    // against chain truth instead of being trusted.
    const decimalsRaw = assetStage.values[`asset:${index}:decimals`];
    const balanceRaw = assetStage.values[`asset:${index}:balance`];
    const oraclePrice = assetStage.values[`asset:${index}:oracle`];
    if (decimalsRaw == null || decimalsRaw < 0n || decimalsRaw > 36n) {
      throw new Error(`${ADAPTER_KEY}: ${deployment.chain} ${address} returned invalid decimals`);
    }
    const decimals = Number(decimalsRaw);
    if (descriptor && decimals !== descriptor.decimals) {
      throw new Error(
        `${ADAPTER_KEY}: ${deployment.chain} ${address} decimals mismatch (${decimals} != ${descriptor.decimals})`,
      );
    }
    if (balanceRaw == null) {
      throw new Error(`${ADAPTER_KEY}: ${deployment.chain} ${address} balance read failed`);
    }
    const value = valueUsdFromBigIntPrice(balanceRaw, decimals, oraclePrice.priceUsd);
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`${ADAPTER_KEY}: ${deployment.chain} ${address} produced an invalid USD value`);
    }
    valuationByAddress.set(address, { priceRaw: oraclePrice.priceRaw, decimals });
    return {
      chain: deployment.chain,
      vaultAddress: deployment.vaultAddress,
      address,
      value,
      balanceRaw: balanceRaw.toString(),
      priceUsd: oraclePrice.priceUsd,
      ...(descriptor ? { descriptor } : {}),
      paused,
    };
  });

  let redemptionFeeBps: number | null = null;
  if (!paused && observations.some((observation) => observation.value > 0)) {
    const quoteStage = await executeEvmObservationPlan({
      adapterKey: ADAPTER_KEY,
      fields: [customObservation({
        label: "redemption-quote",
        contract: deployment.vaultAddress,
        data: `${SELECTORS.quoteRedemptionCurve}${encodeUint256(REDEMPTION_PROBE_RAW)}`,
        decode: (raw) => parseRedemptionQuote(raw, `${deployment.chain} quoteRedemptionCurve()`),
      })] as const,
      onDecodeError: (error) => { throw error; },
      read: async (calls) => {
        const results = await fetchOnchainMulticall3({ ...callOptions, calls });
        if (!results) throw new Error(`${ADAPTER_KEY}: ${deployment.chain} redemption quote multicall failed`);
        return results;
      },
    });
    const quote = quoteStage.values["redemption-quote"];
    let totalPayoutWad = 0n;
    for (const [i, token] of quote.tokens.entries()) {
      const leg = valuationByAddress.get(token);
      // Managed sub-collateral or any unlisted token has no reviewed valuation: fail closed.
      if (!leg) {
        throw new Error(`${ADAPTER_KEY}: ${deployment.chain} redemption quote names unlisted token ${token}`);
      }
      totalPayoutWad += quote.amounts[i]! * leg.priceRaw / (10n ** BigInt(leg.decimals));
    }
    const probeWad = REDEMPTION_PROBE_UNITS * WAD;
    if (totalPayoutWad <= 0n || totalPayoutWad > (probeWad * 105n) / 100n) {
      throw new Error(`${ADAPTER_KEY}: ${deployment.chain} invalid redemption quote value`);
    }
    const feeWad = totalPayoutWad >= probeWad ? 0n : probeWad - totalPayoutWad;
    // Round to nearest 1e-4 bps so 1-wei Solidity integer-division dust (~1e-5 bps
    // on a 1,000-USDp probe) does not falsely push an exact 50 bps curve above 50.
    redemptionFeeBps = Number((feeWad * 100_000_000n + probeWad / 2n) / probeWad) / 10_000;
  }

  return { observations, observedBlock: plan.observedBlock, paused, redemptionFeeBps };
}

export const fetchParallelizerBalancesReserves: AdapterFn = async (_coin, config, signal, ctx) => {
  const primaryInput = requireOnchainInput(config.inputs.primary, ADAPTER_KEY);
  const params = parseLiveReserveAdapterParams(ADAPTER_KEY, config.params);
  const deployments = await mapWithConcurrency(
    params.deployments,
    4,
    (deployment) => readDeployment(primaryInput, deployment, signal, ctx),
  );
  const observations = deployments.flatMap((deployment) => deployment.observations);

  const positiveObservations = observations.filter((observation) => observation.value > 0);
  if (positiveObservations.length === 0) {
    throw new Error(`${ADAPTER_KEY}: all configured collateral balances are zero`);
  }

  const grouped = new Map<string, {
    sourceKey: string;
    value: number;
    name: ReserveSlice["name"];
    risk: ReserveSlice["risk"];
    coinId?: string;
    depType?: ReserveSlice["depType"];
  }>();
  for (const observation of positiveObservations) {
    const descriptor = observation.descriptor;
    const key = descriptor?.name ?? `untracked:${observation.address}`;
    const existing = grouped.get(key);
    if (existing) {
      if (
        existing.risk !== (descriptor?.risk ?? "high")
        || existing.coinId !== descriptor?.coinId
        || existing.depType !== descriptor?.depType
      ) {
        throw new Error(`${ADAPTER_KEY}: conflicting metadata for reserve slice ${key}`);
      }
      existing.value += observation.value;
      continue;
    }
    grouped.set(key, {
      sourceKey: `parallelizer-balances:${(descriptor?.address ?? observation.address).toLowerCase()}`,
      value: observation.value,
      name: descriptor?.name ?? `Untracked Parallelizer collateral ${observation.address}`,
      risk: descriptor?.risk ?? "high",
      ...(descriptor?.coinId ? { coinId: descriptor.coinId } : {}),
      ...(descriptor?.depType ? { depType: descriptor.depType } : {}),
    });
  }

  const slices = slicesFromValues([...grouped.values()]);
  if (slices.length === 0) {
    throw new Error(`${ADAPTER_KEY}: no positive reserve slices were produced`);
  }

  const totalReserveUsd = positiveObservations.reduce((sum, observation) => sum + observation.value, 0);
  // Redeem pause is global per vault (per chain deployment): a paused vault's
  // whole basket is unavailable while other deployments keep redeeming, so
  // capacity counts unpaused deployments only and a partially paused route
  // publishes degraded.
  const unpausedReserveUsd = positiveObservations
    .filter((observation) => !observation.paused)
    .reduce((sum, observation) => sum + observation.value, 0);
  const pausedDeployments = [...new Set(
    observations.filter((observation) => observation.paused).map((observation) => observation.chain),
  )];
  const unlinked = slices.filter((slice) => !slice.coinId);
  const unlinkedCollateralPct = unlinked.reduce((sum, slice) => sum + slice.pct, 0);
  const warnings = unlinked.length > 0
    ? [reserveInfoWarning(
        "parallelizer-unlinked-collateral",
        `Parallelizer emitted ${unlinked.length} unlinked collateral slice(s) covering ${unlinkedCollateralPct.toFixed(6)}% of reserves: ${unlinked.map((slice) => slice.name).join(", ")}`,
      )]
    : [];
  const routeStatus = pausedDeployments.length === 0
    ? "open" as const
    : unpausedReserveUsd > 0
      ? "degraded" as const
      : "paused" as const;
  const openFees = deployments
    .filter((deployment) => !deployment.paused && deployment.redemptionFeeBps != null)
    .map((deployment) => deployment.redemptionFeeBps!);
  const feeBps = openFees.length > 0 ? Math.max(...openFees) : undefined;

  return {
    slices,
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      ...notApplicableFreshnessMetadata({ proofKind: "onchain-parallelizer-balances" }),
      observedBlocks: deployments.map((deployment) => deployment.observedBlock),
      parallelizerDeployments: params.deployments.map((deployment, index) => ({
        chain: deployment.chain,
        vaultAddress: deployment.vaultAddress,
        assetCount: deployment.assets.length,
        observedBlock: deployments[index].observedBlock,
        ...(deployments[index].redemptionFeeBps != null
          ? { redemptionFeeBps: deployments[index].redemptionFeeBps }
          : {}),
      })),
      parallelizerBalanceObservations: positiveObservations.map((observation) => ({
        chain: observation.chain,
        vaultAddress: observation.vaultAddress,
        address: observation.address,
        balanceRaw: observation.balanceRaw,
        priceUsd: observation.priceUsd,
        valueUsd: observation.value,
        ...(observation.descriptor?.coinId ? { coinId: observation.descriptor.coinId } : {}),
      })),
      totalReserveUsd,
      unlinkedCollateralPct,
      // Canonical field consumed by adapter validation's material-unknown gate.
      unknownExposurePct: unlinkedCollateralPct,
      ...buildRedemptionSnapshotMetadata({
        capacityUsd: unpausedReserveUsd,
        capacityKind: "live-direct-bounded",
        freshnessKind: "same-run-onchain",
        routeStatus,
        routeStatusSource: "onchain",
        routeObserved: true,
        routeStatusReason: pausedDeployments.length > 0
          ? `Parallelizer redemption is paused on ${pausedDeployments.join(", ")}`
          : "All Parallelizer deployment redemption pause checks returned false",
        ...(feeBps != null ? { feeBps } : {}),
        ...(params.holderEligibility ? { holderEligibility: params.holderEligibility } : {}),
        ...(params.settlementDelaySec != null ? { settlementDelaySec: params.settlementDelaySec } : {}),
        sourceUrls: params.sourceUrls,
      }),
    },
  };
};
