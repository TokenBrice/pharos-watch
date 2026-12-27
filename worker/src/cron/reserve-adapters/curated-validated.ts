import {
  parseLiveReserveAdapterParams,
  type LiveReserveAdapterParamsByKey,
} from "@shared/lib/live-reserve-adapters";
import { REDEMPTION_BACKSTOP_CONFIGS } from "@shared/lib/redemption-backstop-configs";
import { encodeAddressCallData, TOTAL_SUPPLY_SELECTOR } from "../../lib/evm-selectors";
import { addressObservation, boolObservation, executeEvmObservationPlan, pinnedBlockPlan, uint256Observation } from "../../lib/reserve-observation/evm-observation-plan";
import type { AdapterContext, AdapterFn } from "./types";
import {
  buildRedemptionSnapshotMetadata,
  decimalNumberFromBigInt,
  fetchOnchainMulticall3,
  notApplicableFreshnessMetadata,
  probeTrackedTokenSupply,
  reserveInfoWarning,
} from "./helpers";

type CuratedParams = LiveReserveAdapterParamsByKey["curated-validated"];

/**
 * Redemption inventory behind Ondo's token router. The router reports the lesser
 * of balance and allowance at each configured source, and zero for a paused one.
 */
async function readOndoRouterRedemption(
  tokenAddress: string,
  tokenDecimals: number,
  capacity: NonNullable<CuratedParams["redemptionCapacity"]>,
  rpc: Pick<CuratedParams, "rpcUrl" | "fallbackRpcUrl">,
  signal: AbortSignal,
  ctx?: AdapterContext,
) {
  const { managerAddress, routerAddress, outputTokenAddress, outputDecimals } = capacity;
  const token = tokenAddress.toLowerCase();
  const { observedBlock, ctx: pinned } = await pinnedBlockPlan({ chain: "ethereum", signal, ctx, ...rpc });
  const { values } = await executeEvmObservationPlan({
    adapterKey: "curated-validated",
    fields: [
      addressObservation({ label: "router", contract: managerAddress, data: "0x8f4f9613", optional: true }), // ondoTokenRouter()
      addressObservation({ label: "token", contract: managerAddress, data: "0x0c5bf351", optional: true }), // rwaToken()
      boolObservation({ optional: true, label: "paused", contract: managerAddress, data: "0xb235d468" }), // redeemPaused()
      boolObservation({ optional: true, label: "accepted", contract: managerAddress, data: encodeAddressCallData("0x884a0501", outputTokenAddress) }), // acceptedRedemptionTokens(address)
      uint256Observation({ // availableToWithdraw(address,address,bytes32) with no user-specific sources
        optional: true, label: "available", contract: routerAddress, data: `${encodeAddressCallData("0x6cde714a", token, outputTokenAddress)}${"0".repeat(64)}`,
      }),
      uint256Observation({ optional: true, label: "supply", contract: token, data: TOTAL_SUPPLY_SELECTOR }),
    ] as const,
    read: (calls) => fetchOnchainMulticall3({
      calls: [...calls], chain: "ethereum", signal, ctx: pinned, blockNumberOrTag: observedBlock.number, ...rpc,
    }),
  });
  if ((values.router && values.router !== routerAddress.toLowerCase()) ||
      (values.token && values.token !== token)) return "blocked";
  if (!values.router || !values.token || values.available == null || values.supply == null ||
      values.paused == null || values.accepted == null) {
    return values.paused || values.accepted === false || values.available === 0n || values.supply === 0n ? "blocked" : null;
  }
  const open = !values.paused && values.accepted;
  return buildRedemptionSnapshotMetadata({
    capacityUsd: open
      ? Math.min(decimalNumberFromBigInt(values.available, outputDecimals), decimalNumberFromBigInt(values.supply, tokenDecimals))
      : 0,
    capacityKind: "live-direct",
    freshnessKind: "same-run-onchain",
    sourceTimestamp: observedBlock.timestamp,
    blockNumber: observedBlock.number,
    routeStatus: open ? "open" : "paused",
    routeStatusSource: "onchain",
    routeObserved: true,
    ...(open ? {} : { routeStatusReason: "The redemption manager is paused or does not accept the payout token" }),
    holderEligibility: "whitelisted-primary",
    settlementDelaySec: 0,
    outputAssetKeys: [capacity.outputCoinId],
    sourceUrls: [...capacity.sourceUrls],
  });
}

/**
 * Adapter that validates on-chain supply is non-zero, then returns the
 * coin's curated `reserves` array as live slices.  This gives multi-component
 * reserve visibility for coins that lack a dedicated transparency API but
 * have well-researched curated reserve breakdowns.
 */
export const fetchCuratedValidatedReserves: AdapterFn = async (coin, config, signal, ctx) => {
  if (!coin.reserves || coin.reserves.length === 0) {
    throw new Error("curated-validated adapter requires coin.reserves to be defined and non-empty");
  }

  const params = parseLiveReserveAdapterParams("curated-validated", config.params);
  const totalSupply = await probeTrackedTokenSupply(
    coin, config.inputs.primary, signal, "curated-validated", ctx, params.rpcUrl, params.fallbackRpcUrl,
  );
  const routeStatus = REDEMPTION_BACKSTOP_CONFIGS[coin.id]?.routeStatus ?? "unknown";

  const capacity = params.redemptionCapacity;
  const deployment = coin.contracts?.find(({ chain }) => chain === "ethereum");
  // The curated book stands on its own; a failed inventory read only withholds capacity.
  const probe = capacity && deployment?.decimals != null
    ? await readOndoRouterRedemption(
        deployment.address, deployment.decimals, capacity,
        { rpcUrl: params.rpcUrl, fallbackRpcUrl: params.fallbackRpcUrl }, signal, ctx,
      ).catch((error: unknown) => {
        if (signal.aborted) throw error;
        return null;
      })
    : null;

  const observed = probe === "blocked" ? null : probe;
  return {
    ...(probe === "blocked" ? { redemptionHoldBlocked: true } : {}),
    slices: coin.reserves,
    ...(capacity && !observed ? {
      warnings: [reserveInfoWarning("redemption-inventory-unread", "Redemption inventory could not be read; capacity is unavailable")],
    } : {}),
    metadata: {
      // The curated composition is static; the same-run probe establishes
      // supply liveness, not a dated composition clock. Say so explicitly so
      // the declared not-applicable freshness policy is met instead of being
      // read back as an invalid/absent mode.
      ...notApplicableFreshnessMetadata(),
      totalSupplyRaw: totalSupply.toString(),
      ...(observed ?? {
        redemption: {
          capacityKind: "documented-eventual" as const,
          freshnessKind: "same-run-onchain" as const,
          routeStatus,
          routeStatusSource: "static-config" as const,
        },
      }),
    },
  };
};
