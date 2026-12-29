import { indexMulticallData } from "../../lib/reserve-observation/evm-observation-plan";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";
import { z } from "zod";
import type { ReserveSlice } from "@shared/types/reserves";
import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReserveWarning, LiveReservesConfig } from "@shared/types/live-reserves";
import { parseLiveReserveAdapterParams, type LiveReserveAdapterParamsByKey } from "@shared/lib/live-reserve-adapters";
import { CHAIN_META } from "@shared/types/chain-identity";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { requireReserveRead } from "./redemption";
import type { AdapterFn, AdapterContext, AdapterResult } from "./types";
import { addValueToBucket } from "./classification";
import { rethrowIfAborted } from "../../lib/abort";
import { finiteDecimalNumberFromBigInt } from "../../lib/bigint";
import { parseDecimalNumber, parseDigitString } from "./strict-amount";
import { encodeBalanceOfCallData, encodeUint256 } from "../../lib/evm-selectors";
import {
  fetchEvmBlockNumber,
  fetchEvmBlockHeader,
  fetchEvmCallHexAtBlock,
  fetchEvmCodeAtBlock,
  fetchEvmStorageAtBlock,
  type EvmBlockHeader,
} from "../../lib/evm-rpc";
import {
  buildRedemptionSnapshotMetadata,
  fetchJsonWithRetry,
  normalizeSlices,
  parseTimestampLikeToUnixSeconds,
  requireJsonInputFromConfig,
  reserveDegradedWarning,
  reserveInfoWarning,
  verifiedFreshnessMetadata,
} from "./helpers";
import { decodeNonZeroAddressWord, decodeStrictAddressWord, decodeStrictBoolWord, decodeUint256Word } from "../../lib/evm-abi-codec";
import { runAdapterIo } from "../../lib/reserve-observation/concurrency";
import { normalizeEvmAddress, resolveCoinContractAddress } from "../../lib/reserve-observation/evm";
import { fetchOnchainMulticall3, fetchOnchainUint256 } from "./onchain";
import { EIP1967_BEACON_SLOT, runtimeCodeHash } from "../../lib/reserve-observation/onchain-identity";
import { ERC4626_CONVERT_TO_ASSETS_SELECTOR as CONVERT_TO_ASSETS_SELECTOR } from "./erc4626";
import { getCachedRequest } from "./request";

const optionalTextSchema = z.string().trim().min(1).nullish().catch(null).transform((value) => value ?? null);
const chainIdSchema = z.union([
  z.string().trim().min(1),
  z.number().finite().transform(String),
]).nullish().catch(null).transform((value) => value ?? null);
const tokenSchema = z.object({
  address: optionalTextSchema,
  chainId: chainIdSchema,
  symbol: optionalTextSchema,
}).nullish().catch(null).transform((value) => value ?? null);
type MakinaToken = z.output<typeof tokenSchema>;
// Reuse authored deployments and reviewed issuance identities from the Worker
// runtime projection, not raw catalog shards or a hand-maintained address roster.
const CANONICAL_ETHEREUM_USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const usdcMeta = WORKER_TRACKED_META_BY_ID.get("usdc-circle");
if (!usdcMeta) {
  throw new Error("makina-strategy requires usdc-circle metadata in WORKER_TRACKED_META_BY_ID");
}
const usdcContracts = usdcMeta.contracts ?? [];
const canonicalUsdcDeployments: Record<string, true> = Object.fromEntries(
  (usdcMeta.bridgeRouteRisk?.routes ?? []).flatMap((route) => {
    const chain = CHAIN_META[route.destinationChain];
    if (route.reviewDisposition !== "reviewed" || route.issuanceModel !== "native-issuance"
      || route.routeClass !== "native" || route.semantics !== "native-mint" || chain?.evmChainId == null
      || !usdcContracts.some((deployment) =>
        deployment.chain === route.destinationChain && deployment.address.toLowerCase() === route.contractAddress.toLowerCase()
      )) return [];
    return [[`${chain.evmChainId}:${route.contractAddress.toLowerCase()}`, true]];
  }),
);
if (!canonicalUsdcDeployments[`1:${CANONICAL_ETHEREUM_USDC}`]) {
  throw new Error("makina-strategy requires canonical Ethereum USDC in WORKER_TRACKED_META_BY_ID");
}

const rawAmountSchema = z.string().trim().regex(/^\d+$/).transform((value) =>
  parseDigitString(value, "makina-strategy invalid raw amount")
);
const timestampSchema = z.unknown().transform((value) => parseTimestampLikeToUnixSeconds(value))
  .pipe(z.number().finite().positive());
const generatedAtSchema = z.object({ generated_at: timestampSchema });
const protocolSchema = optionalTextSchema.transform((value) => value?.toLowerCase() ?? null);
const strategySchema = z.object({
  data: z.object({
    address: z.string().trim().min(1),
    aum: rawAmountSchema,
    lastReportedAum: rawAmountSchema.nullish(),
    shareSupply: rawAmountSchema,
    shareLimit: rawAmountSchema,
    sharePrice: z.unknown().transform((value) => parseDecimalNumber(value)).pipe(z.number().finite().positive()),
    accountingToken: z.object({
      address: optionalTextSchema,
      chainId: chainIdSchema,
      symbol: optionalTextSchema,
      decimals: z.number().int().min(0).max(36).optional(),
    }),
    apy7d: z.number().finite().optional().catch(undefined),
    apy30d: z.number().finite().optional().catch(undefined),
  }),
  meta: generatedAtSchema,
});
const baseTokenSchema = z.object({
  accounting_token_value: rawAmountSchema,
  protocol: protocolSchema,
  token: tokenSchema,
});
const positionSchema = z.object({
  value: rawAmountSchema,
  is_debt: z.unknown().optional(),
  id: optionalTextSchema,
  chain_id: chainIdSchema,
  protocol: protocolSchema,
  strategy: optionalTextSchema,
  type: optionalTextSchema,
  updated_at: z.number().finite().nullish().catch(null).transform((value) => value ?? null),
  updated_at_block: optionalTextSchema,
  token: tokenSchema,
}).transform((row, ctx) => {
  if (row.value === 0n) return null;
  if (typeof row.is_debt !== "boolean") {
    ctx.addIssue({ code: "custom", path: ["is_debt"], message: "makina-strategy positive position requires boolean is_debt" });
    return z.NEVER;
  }
  return { ...row, is_debt: row.is_debt };
});
const allocationsSchema = z.object({
  data: z.object({
    base_tokens: z.array(baseTokenSchema),
    positions: z.array(positionSchema).transform((rows) => rows.filter((row) => row != null)),
  }),
  meta: generatedAtSchema,
});

function normalizeMakinaInput(strategy: unknown, allocations: unknown, params: MakinaStrategyParams) {
  const strategyWire = strategySchema.parse(strategy);
  const allocationWire = allocationsSchema.parse(allocations);
  const decimals = params.accountingTokenDecimals
    ?? strategyWire.data.accountingToken.decimals
    ?? DEFAULT_ACCOUNTING_DECIMALS;
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new Error("makina-strategy invalid accounting token decimals");
  }
  const amount = (value: bigint, scale = decimals): number => {
    const result = finiteDecimalNumberFromBigInt(value, scale);
    if (result == null) throw new Error("makina-strategy invalid accounting value");
    return result;
  };
  return {
    strategyData: {
      ...strategyWire.data,
      aum: amount(strategyWire.data.aum),
      lastReportedAum: strategyWire.data.lastReportedAum == null ? null : amount(strategyWire.data.lastReportedAum),
      shareSupply: amount(strategyWire.data.shareSupply, 18),
      shareLimit: amount(strategyWire.data.shareLimit, 18),
    },
    allocationData: {
      base_tokens: allocationWire.data.base_tokens.map((row) => ({
        ...row, accounting_token_value: amount(row.accounting_token_value),
      })),
      positions: allocationWire.data.positions.map((row) => ({ ...row, value: amount(row.value) })),
    },
    latestGeneratedAt: Math.max(strategyWire.meta.generated_at, allocationWire.meta.generated_at),
    sourceTimestamp: Math.min(strategyWire.meta.generated_at, allocationWire.meta.generated_at),
  };
}

type MakinaBucketKind = "protocol" | "base-token" | "unknown" | "other";

interface MakinaBucketValue {
  key: string;
  name: string;
  value: number;
  risk: ReserveSlice["risk"];
  kind: MakinaBucketKind;
  coinId?: string;
  depType?: ReserveSlice["depType"];
  sourceKey?: string;
}

type MakinaStrategyParams = LiveReserveAdapterParamsByKey["makina-strategy"];

export interface MakinaMachineAccounting {
  aumUsd: number;
  idleUsdcUsd?: number;
  hubCaliberUsdcUsd?: number;
  accountedAt: number;
  blockNumber: number;
  blockTimestamp: number;
  blockHash?: string;
}

export interface MakinaRedemptionState {
  machineAccounting?: MakinaMachineAccounting;
  whitelistEnabled: boolean;
  sanctionsCheckEnabled: boolean;
  minimumFinalizationDelaySec: number;
  nextRequestId: number;
  lastFinalizedRequestId: number;
  pendingRequestCount: number;
  lockedShares: number;
  grossIdleCapacityUsd: number;
  queueDepthUsd: number;
  reservedUnclaimedUsdc: number;
  minimumRedeemShares: number;
  capacityUsd: number;
  blockNumber: number;
  asyncRedeemerAddress: string;
  implementationAddress: string;
  implementationRuntimeCodeHash: string;
}

interface MakinaRedemptionRead {
  state: MakinaRedemptionState | null;
  redemptionHoldBlocked?: boolean;
  /** Same-run Machine AUM anchor, retained when only the redeemer proof fails. */
  machineAccounting?: MakinaMachineAccounting;
  warning?: LiveReserveWarning;
}

const DEFAULT_ACCOUNTING_DECIMALS = 6;
// Match executable-redemption-observers.ts observation windows; this bounds
// the read block independently of the older reserve-accounting source clock.
const MACHINE_ACCOUNTING_BLOCK_MAX_AGE_SEC = 10 * 60;
const MACHINE_ACCOUNTING_BLOCK_FUTURE_SKEW_SEC = 60;
const DEFAULT_OTHER_THRESHOLD_PCT = 2;
const DEFAULT_RECONCILIATION_TOLERANCE_PCT = 0.5;
const ETHEREUM_CHAIN = "ethereum";
// Beacon 0x1f20cdfa19b860f0dd78fefbb052be5aa5003dd9 was repointed around
// 2026-10-27 from 0x49c4...74511 to 0x18a6...93baf. The verified main
// AsyncRedeemer source at both addresses is line-identical (only the
// interface-file layout differs), so the redeployment is a re-pin, not a
// semantic drift; re-verified against eth.blockscout sources and live
// eth_getCode keccak on 2026-11-03.
const REVIEWED_ASYNC_REDEEMER_IMPLEMENTATION = "0x18a68a9ef93960c27894b5661b510980a6a93baf";
const REVIEWED_ASYNC_REDEEMER_IMPLEMENTATION_CODE_HASH =
  "0x16650c691f2c846f529f23c1050d07ceb4919bfacae4f71e83b54f55837fb5e2";
const REVIEWED_PENDLE_PT_AUSD_MONAD = "143:0x9fc74f8ed616b5baf52a170caa97d6d3898602d1";
const REDEEMER_MACHINE_SELECTOR = "0x75c60225";
const MACHINE_LAST_TOTAL_AUM_SELECTOR = "0x74c59381";
const MACHINE_LAST_GLOBAL_ACCOUNTING_TIME_SELECTOR = "0x1182570e";
const MACHINE_ACCOUNTING_TOKEN_SELECTOR = "0xda68cf8b";
const MACHINE_SHARE_TOKEN_SELECTOR = "0x6c9fa59e";
const MACHINE_HUB_CALIBER_SELECTOR = "0x34a41188";
const IS_WHITELIST_ENABLED_SELECTOR = "0x184d69ab";
const IS_SANCTIONS_CHECK_ENABLED_SELECTOR = "0x1c34eb35";
const FINALIZATION_DELAY_SELECTOR = "0xf9823a5c";
const NEXT_REQUEST_ID_SELECTOR = "0x6a84a985";
const LAST_FINALIZED_REQUEST_ID_SELECTOR = "0x667a739e";
const MIN_REDEEM_AMOUNT_SELECTOR = "0x0912ae6d";
const BEACON_IMPLEMENTATION_SELECTOR = "0x5c60da1b";

function readParams(config: LiveReservesConfig): MakinaStrategyParams {
  return parseLiveReserveAdapterParams("makina-strategy", config.params);
}

function readSafeOnchainNumber(value: bigint | null): number | null {
  if (value == null || value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(value);
}

function redemptionIdentityMismatch(message: string, accounting?: MakinaMachineAccounting): MakinaRedemptionRead {
  return { ...redemptionTelemetryUnavailable(message, accounting), redemptionHoldBlocked: true };
}

function redemptionTelemetryUnavailable(
  message: string,
  machineAccounting?: MakinaMachineAccounting,
): MakinaRedemptionRead {
  return {
    state: null,
    ...(machineAccounting ? { machineAccounting } : {}),
    warning: reserveInfoWarning("makina-redemption-telemetry-unavailable", message),
  };
}

/**
 * Machine `lastTotalAum`/`lastGlobalAccountingTime` is independent of the
 * AsyncRedeemer: the identity checks that precede this anchor prove canonical
 * Ethereum USDC and the tracked share token. Incomplete accounting evidence
 * cannot create an anchor.
 */
function buildMachineAccounting(args: {
  accountingDecimals: number;
  machineAumRaw: bigint | null;
  idleUsdcUsd: number | null;
  machineAccountedAt: number | null;
  blockHeader: EvmBlockHeader | null;
  blockNumber: number;
  nowSec: number;
}): MakinaMachineAccounting | undefined {
  const machineAumUsd = args.machineAumRaw == null ? null : finiteDecimalNumberFromBigInt(args.machineAumRaw, 6);
  return args.accountingDecimals === 6 && args.blockHeader != null &&
    Number.isFinite(args.nowSec) && args.nowSec > 0 &&
    args.blockHeader.timestamp <= args.nowSec + MACHINE_ACCOUNTING_BLOCK_FUTURE_SKEW_SEC &&
    args.nowSec - args.blockHeader.timestamp <= MACHINE_ACCOUNTING_BLOCK_MAX_AGE_SEC &&
    machineAumUsd != null && machineAumUsd > 0 && args.machineAccountedAt != null &&
    args.machineAccountedAt > 0 && args.machineAccountedAt <= args.blockHeader.timestamp
    ? {
        aumUsd: machineAumUsd,
        ...(args.idleUsdcUsd != null ? { idleUsdcUsd: args.idleUsdcUsd } : {}),
        accountedAt: args.machineAccountedAt,
        blockNumber: args.blockNumber,
        blockTimestamp: args.blockHeader.timestamp,
        blockHash: args.blockHeader.hash,
      }
    : undefined;
}

export function buildMakinaRedemptionMetadata(state: MakinaRedemptionState) {
  return {
    ...buildRedemptionSnapshotMetadata({
      capacityUsd: state.capacityUsd,
      settlementBoundUnproven: true,
      capacityKind: "live-queue",
      freshnessKind: "same-run-onchain",
      blockNumber: state.blockNumber,
      holderEligibility: state.whitelistEnabled ? "whitelisted-primary" : "any-holder",
      queueDepthUsd: state.queueDepthUsd,
      routeStatus: state.whitelistEnabled ? "cohort-limited" : "open",
      routeStatusSource: "onchain",
      routeObserved: true,
      routeStatusReason: state.whitelistEnabled
        ? "AsyncRedeemer whitelist is enabled; requests and claims are limited to the active allowlist"
        : state.sanctionsCheckEnabled
          ? "AsyncRedeemer whitelist is disabled and its sanctions check is enabled"
          : "AsyncRedeemer whitelist and sanctions check are disabled",
      sourceUrls: [
        "https://docs.makina.finance/concepts/architecture/machine/redemptions",
        `https://eth.blockscout.com/address/${state.asyncRedeemerAddress}?tab=contract`,
        `https://eth.blockscout.com/address/${state.implementationAddress}?tab=contract`,
      ],
    }),
    redemptionQueue: {
      nextRequestId: state.nextRequestId,
      lastFinalizedRequestId: state.lastFinalizedRequestId,
      unfinalizedRequestSpan: state.pendingRequestCount,
      pendingRequestCount: state.pendingRequestCount,
      minimumFinalizationDelaySec: state.minimumFinalizationDelaySec,
      minimumRedeemShares: state.minimumRedeemShares,
      lockedShares: state.lockedShares,
      grossIdleCapacityUsd: state.grossIdleCapacityUsd,
      queueDepthUsd: state.queueDepthUsd,
      reservedUnclaimedUsdc: state.reservedUnclaimedUsdc,
      settlementBoundUnproven: true,
      usableCapacityFormula: "max(0, Machine idle Ethereum USDC - convertToAssets(DUSD locked in AsyncRedeemer))",
      capacityBasis: "live-proxy-buffer",
      implementationAddress: state.implementationAddress,
      implementationRuntimeCodeHash: state.implementationRuntimeCodeHash,
      whitelistEnabled: state.whitelistEnabled,
      sanctionsCheckEnabled: state.sanctionsCheckEnabled,
    },
  };
}

async function fetchMakinaRedemptionState(
  coin: ReserveAdapterCoin,
  params: MakinaStrategyParams,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<MakinaRedemptionRead> {
  if (!params.asyncRedeemerAddress) return { state: null };

  let machineAccounting: MakinaMachineAccounting | undefined;
  try {
    const machineAddress = normalizeEvmAddress(params.machineAddress);
    const asyncRedeemerAddress = normalizeEvmAddress(params.asyncRedeemerAddress);
    const shareTokenAddress = normalizeEvmAddress(resolveCoinContractAddress(coin, ETHEREUM_CHAIN) ?? undefined);
    if (!machineAddress || !asyncRedeemerAddress || !shareTokenAddress) {
      return redemptionTelemetryUnavailable("Makina AsyncRedeemer telemetry skipped: missing reviewed Ethereum addresses");
    }

    const rpcOptions = {
      signal,
      timeoutMs: 10_000,
      chainRpcs: ctx?.chainRpcs,
    };
    const blockNumber = await runAdapterIo(
      ctx,
      "makina-redemption-block:ethereum",
      () => fetchEvmBlockNumber(ETHEREUM_CHAIN, rpcOptions),
      { signal },
    );
    if (blockNumber == null) {
      return redemptionTelemetryUnavailable("Makina AsyncRedeemer telemetry unavailable: Ethereum block pin failed");
    }

    const blockHeader = await runAdapterIo(
      ctx,
      `makina-accounting-block-header:${blockNumber}`,
      () => fetchEvmBlockHeader(ETHEREUM_CHAIN, blockNumber, rpcOptions),
      { signal },
    );

    const reads = await fetchOnchainMulticall3({
      chain: ETHEREUM_CHAIN,
      signal,
      ctx,
      blockNumberOrTag: blockNumber,
      calls: [
        { label: "redeemer-machine", contract: asyncRedeemerAddress, data: REDEEMER_MACHINE_SELECTOR },
        { label: "machine-accounting-token", contract: machineAddress, data: MACHINE_ACCOUNTING_TOKEN_SELECTOR },
        { label: "machine-last-total-aum", contract: machineAddress, data: MACHINE_LAST_TOTAL_AUM_SELECTOR },
        { label: "machine-last-global-accounting-time", contract: machineAddress, data: MACHINE_LAST_GLOBAL_ACCOUNTING_TIME_SELECTOR },
        { label: "machine-share-token", contract: machineAddress, data: MACHINE_SHARE_TOKEN_SELECTOR },
        { label: "machine-hub-caliber", contract: machineAddress, data: MACHINE_HUB_CALIBER_SELECTOR },
        { label: "machine-idle-usdc", contract: CANONICAL_ETHEREUM_USDC, data: encodeBalanceOfCallData(machineAddress) },
        { label: "redeemer-locked-shares", contract: shareTokenAddress, data: encodeBalanceOfCallData(asyncRedeemerAddress) },
        { label: "redeemer-reserved-usdc", contract: CANONICAL_ETHEREUM_USDC, data: encodeBalanceOfCallData(asyncRedeemerAddress) },
        { label: "redeemer-whitelist", contract: asyncRedeemerAddress, data: IS_WHITELIST_ENABLED_SELECTOR },
        { label: "redeemer-sanctions-check", contract: asyncRedeemerAddress, data: IS_SANCTIONS_CHECK_ENABLED_SELECTOR },
        { label: "redeemer-finalization-delay", contract: asyncRedeemerAddress, data: FINALIZATION_DELAY_SELECTOR },
        { label: "redeemer-next-request-id", contract: asyncRedeemerAddress, data: NEXT_REQUEST_ID_SELECTOR },
        { label: "redeemer-last-finalized-request-id", contract: asyncRedeemerAddress, data: LAST_FINALIZED_REQUEST_ID_SELECTOR },
        { label: "redeemer-min-redeem-amount", contract: asyncRedeemerAddress, data: MIN_REDEEM_AMOUNT_SELECTOR },
      ],
    });
    if (!reads) {
      return redemptionTelemetryUnavailable("Makina AsyncRedeemer telemetry unavailable: same-block route state read failed");
    }

    const readWord = indexMulticallData("makina-strategy", reads);
    const accountingToken = decodeStrictAddressWord(readWord("machine-accounting-token"));
    if (accountingToken !== CANONICAL_ETHEREUM_USDC) {
      return redemptionIdentityMismatch("Makina AsyncRedeemer telemetry withheld: Machine accounting token is not canonical Ethereum USDC");
    }
    const shareToken = decodeStrictAddressWord(readWord("machine-share-token"));
    if (shareToken !== shareTokenAddress) {
      return redemptionIdentityMismatch("Makina AsyncRedeemer telemetry withheld: Machine share token does not match the tracked DUSD contract");
    }

    const accountingDecimals = params.accountingTokenDecimals ?? DEFAULT_ACCOUNTING_DECIMALS;
    const machineIdleRaw = decodeUint256Word(readWord("machine-idle-usdc"));
    const grossIdleCapacityUsd = machineIdleRaw == null ? null : finiteDecimalNumberFromBigInt(machineIdleRaw, accountingDecimals);
    // The Machine accounting read is part of the same batch and does not need
    // the reviewed AsyncRedeemer: keep it when only the redeemer proof fails.
    machineAccounting = buildMachineAccounting({
      accountingDecimals,
      idleUsdcUsd: grossIdleCapacityUsd,
      blockHeader,
      blockNumber,
      nowSec: ctx?.nowSec ?? Math.floor(Date.now() / 1000),
      machineAumRaw: decodeUint256Word(readWord("machine-last-total-aum")),
      machineAccountedAt: readSafeOnchainNumber(decodeUint256Word(
        readWord("machine-last-global-accounting-time"),
      )),
    });

    const hubCaliber = canonicalEvmAddress(decodeStrictAddressWord(readWord("machine-hub-caliber")), { allowZero: false });
    if (machineAccounting && grossIdleCapacityUsd != null && grossIdleCapacityUsd > 0 && hubCaliber && hubCaliber !== machineAddress) {
      try {
        const key = `makina-hub-caliber-usdc:${hubCaliber}:${machineAccounting.blockHash ?? blockNumber}`;
        const hubBalance = await getCachedRequest(key, async () => ({
          value: await runAdapterIo(ctx, key, () => fetchEvmCallHexAtBlock(
            ETHEREUM_CHAIN, CANONICAL_ETHEREUM_USDC, encodeBalanceOfCallData(hubCaliber), blockNumber, rpcOptions,
          ), { signal }),
          cacheBytes: 512,
          basis: "declared-estimate",
        }), ctx);
        const hubUsdc = decodeUint256Word(hubBalance);
        const hubCaliberUsdcUsd = hubUsdc == null ? null : finiteDecimalNumberFromBigInt(hubUsdc, accountingDecimals);
        if (hubCaliberUsdcUsd != null) machineAccounting.hubCaliberUsdcUsd = hubCaliberUsdcUsd;
      } catch (error) {
        rethrowIfAborted(error, signal);
      }
    }

    const redeemerMachine = decodeStrictAddressWord(readWord("redeemer-machine"));
    if (redeemerMachine !== machineAddress) {
      return redemptionIdentityMismatch("Makina AsyncRedeemer telemetry withheld: redeemer machine() does not match the configured Machine", machineAccounting);
    }
    const beaconSlot = await runAdapterIo(
      ctx,
      `makina-redemption-beacon-slot:${asyncRedeemerAddress}`,
      () => fetchEvmStorageAtBlock(ETHEREUM_CHAIN, asyncRedeemerAddress, EIP1967_BEACON_SLOT, blockNumber, rpcOptions),
      { signal },
    );
    const beaconAddress = decodeNonZeroAddressWord(beaconSlot);
    if (!beaconAddress) {
      return redemptionIdentityMismatch("Makina AsyncRedeemer telemetry withheld: AsyncRedeemer proxy beacon was not resolved", machineAccounting);
    }
    const implementationRaw = await runAdapterIo(
      ctx,
      `makina-redemption-beacon-implementation:${beaconAddress}`,
      () => fetchEvmCallHexAtBlock(
        ETHEREUM_CHAIN,
        beaconAddress,
        BEACON_IMPLEMENTATION_SELECTOR,
        blockNumber,
        rpcOptions,
      ),
      { signal },
    );
    const implementationAddress = decodeNonZeroAddressWord(implementationRaw);
    if (implementationAddress !== REVIEWED_ASYNC_REDEEMER_IMPLEMENTATION) {
      return redemptionIdentityMismatch(
        "Makina AsyncRedeemer telemetry withheld: proxy implementation changed from the reviewed standard AsyncRedeemer",
        machineAccounting,
      );
    }
    const implementationCode = await runAdapterIo(
      ctx,
      `makina-redemption-implementation-code:${implementationAddress}`,
      () => fetchEvmCodeAtBlock(ETHEREUM_CHAIN, implementationAddress, blockNumber, rpcOptions),
      { signal },
    );
    const implementationRuntimeCodeHash = runtimeCodeHash(implementationCode);
    if (implementationRuntimeCodeHash !== REVIEWED_ASYNC_REDEEMER_IMPLEMENTATION_CODE_HASH) {
      return redemptionIdentityMismatch(
        "Makina AsyncRedeemer telemetry withheld: reviewed AsyncRedeemer runtime code hash did not match",
        machineAccounting,
      );
    }

    const lockedSharesRaw = decodeUint256Word(readWord("redeemer-locked-shares"));
    if (lockedSharesRaw == null) {
      return redemptionTelemetryUnavailable("Makina AsyncRedeemer telemetry unavailable: locked DUSD share balance read failed", machineAccounting);
    }
    const queueDepthRaw = await fetchOnchainUint256({
      contract: machineAddress,
      data: `${CONVERT_TO_ASSETS_SELECTOR}${encodeUint256(lockedSharesRaw)}`,
      signal,
      ctx,
      chain: ETHEREUM_CHAIN,
      blockNumberOrTag: blockNumber,
    });
    if (queueDepthRaw == null) {
      return redemptionTelemetryUnavailable("Makina AsyncRedeemer telemetry unavailable: queued-share liability conversion failed", machineAccounting);
    }

    const whitelistEnabled = decodeStrictBoolWord(readWord("redeemer-whitelist"));
    const sanctionsCheckEnabled = decodeStrictBoolWord(readWord("redeemer-sanctions-check"));
    const minimumFinalizationDelaySec = readSafeOnchainNumber(decodeUint256Word(
      readWord("redeemer-finalization-delay"),
    ));
    const nextRequestId = readSafeOnchainNumber(decodeUint256Word(
      readWord("redeemer-next-request-id"),
    ));
    const lastFinalizedRequestId = readSafeOnchainNumber(decodeUint256Word(
      readWord("redeemer-last-finalized-request-id"),
    ));
    const minimumRedeemRaw = decodeUint256Word(readWord("redeemer-min-redeem-amount"));
    const reservedUnclaimedRaw = decodeUint256Word(readWord("redeemer-reserved-usdc"));
    if (
      whitelistEnabled == null ||
      sanctionsCheckEnabled == null ||
      minimumFinalizationDelaySec == null ||
      nextRequestId == null ||
      lastFinalizedRequestId == null ||
      minimumRedeemRaw == null ||
      reservedUnclaimedRaw == null ||
      lastFinalizedRequestId >= nextRequestId
    ) {
      return redemptionTelemetryUnavailable("Makina AsyncRedeemer telemetry unavailable: route counters or balances failed validation", machineAccounting);
    }

    const queueDepthUsd = finiteDecimalNumberFromBigInt(queueDepthRaw, accountingDecimals);
    const reservedUnclaimedUsdc = finiteDecimalNumberFromBigInt(reservedUnclaimedRaw, accountingDecimals);
    const lockedShares = finiteDecimalNumberFromBigInt(lockedSharesRaw, 18);
    const minimumRedeemShares = finiteDecimalNumberFromBigInt(minimumRedeemRaw, 18);
    if (
      grossIdleCapacityUsd == null ||
      queueDepthUsd == null ||
      reservedUnclaimedUsdc == null ||
      lockedShares == null ||
      minimumRedeemShares == null
    ) {
      return redemptionTelemetryUnavailable("Makina AsyncRedeemer telemetry unavailable: route amounts failed decimal normalization", machineAccounting);
    }

    return {
      state: {
        ...(machineAccounting ? { machineAccounting } : {}),
        whitelistEnabled,
        sanctionsCheckEnabled,
        minimumFinalizationDelaySec,
        nextRequestId,
        lastFinalizedRequestId,
        pendingRequestCount: nextRequestId - lastFinalizedRequestId - 1,
        lockedShares,
        grossIdleCapacityUsd,
        queueDepthUsd,
        reservedUnclaimedUsdc,
        minimumRedeemShares,
        capacityUsd: Math.max(0, grossIdleCapacityUsd - queueDepthUsd),
        blockNumber,
        asyncRedeemerAddress,
        implementationAddress,
        implementationRuntimeCodeHash,
      },
    };
  } catch (error) {
    rethrowIfAborted(error, signal);
    return redemptionTelemetryUnavailable(
      `Makina AsyncRedeemer telemetry unavailable: ${error instanceof Error ? error.message : "unknown error"}`,
      machineAccounting,
    );
  }
}

function displayProtocol(protocol: string): string {
  switch (protocol) {
    case "aave-v3":
      return "Aave V3 positions";
    case "aave-v4":
      return "Aave V4 positions";
    case "morpho":
      return "Morpho lending positions";
    case "fluid-lite":
      return "Fluid Lite positions";
    case "makina":
      return "Makina Machine exposure";
    case "pareto":
      return "Pareto / FalconX credit exposure";
    case "pendle":
      return "Pendle positions";
    case "re":
      return "Re Protocol exposure";
    case "royco":
      return "Royco incentive positions";
    default:
      return `${protocol} positions`;
  }
}

function protocolRisk(protocol: string): ReserveSlice["risk"] {
  switch (protocol) {
    case "aave-v3":
    case "aave-v4":
    case "morpho":
      return "medium";
    case "pendle":
      return "high";
    case "pareto":
    case "re":
    case "royco":
      return "high";
    default:
      return "high";
  }
}

function pushBucket(
  buckets: Map<string, MakinaBucketValue>,
  value: Omit<MakinaBucketValue, "value">,
  amount: number,
): void {
  if (!Number.isFinite(amount) || amount === 0) return;
  addValueToBucket(buckets, value.key, { ...value, value: amount });
}

function isKnownAccountingToken(token: MakinaToken | undefined): boolean {
  return token?.chainId != null && token.address != null
    && canonicalUsdcDeployments[`${token.chainId}:${token.address.toLowerCase()}`] === true;
}

function reserveSliceFromBucket(bucket: MakinaBucketValue): ReserveSlice {
  return {
    ...(bucket.sourceKey ? { sourceKey: bucket.sourceKey } : {}),
    name: bucket.name,
    pct: bucket.value,
    risk: bucket.risk,
    ...(bucket.coinId ? { coinId: bucket.coinId } : {}),
    ...(bucket.depType ? { depType: bucket.depType } : {}),
  };
}

function reviewedBaseTokenProtocol(token: MakinaToken | undefined): string | null {
  const chainId = token?.chainId;
  const address = token?.address?.toLowerCase();
  if (!chainId || !address) return null;
  return `${chainId}:${address}` === REVIEWED_PENDLE_PT_AUSD_MONAD ? "pendle" : null;
}

function makeOtherBucket(buckets: MakinaBucketValue[]): MakinaBucketValue {
  const risk = buckets.some((bucket) => bucket.risk === "very-high")
    ? "very-high"
    : buckets.some((bucket) => bucket.risk === "high")
      ? "high"
      : buckets.some((bucket) => bucket.risk === "medium")
        ? "medium"
        : "low";
  return {
    key: "other",
    name: "Other identified Makina positions",
    value: buckets.reduce((sum, bucket) => sum + bucket.value, 0),
    risk,
    kind: "other",
  };
}

export function adaptMakinaStrategyReserves(
  strategy: unknown,
  allocations: unknown,
  params: MakinaStrategyParams,
  redemptionState?: MakinaRedemptionState | null,
  redemptionWarning?: LiveReserveWarning,
  sameRunMachineAccounting?: MakinaMachineAccounting,
  nowSec = Math.floor(Date.now() / 1000),
): AdapterResult {
  const { strategyData, allocationData, latestGeneratedAt, sourceTimestamp: inputTimestamp } = normalizeMakinaInput(strategy, allocations, params);
  const latestAllowed = nowSec + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC;
  if (latestGeneratedAt > latestAllowed) throw new Error("makina-strategy future generated_at");
  const strategyAddress = strategyData.address;
  if (strategyAddress?.toLowerCase() !== params.machineAddress.toLowerCase()) {
    throw new Error("makina-strategy machine address mismatch");
  }

  if (!isKnownAccountingToken(strategyData.accountingToken)
    || strategyData.accountingToken.chainId !== "1"
    || (params.accountingTokenSymbol?.toUpperCase() ?? "USDC") !== "USDC") {
    throw new Error("makina-strategy accounting token mismatch");
  }

  // The result combines accounting state with allocation-driven reserve slices, so
  // its freshness cannot be newer than either source.
  let sourceTimestamp = inputTimestamp;
  const currentAumUsd = strategyData.aum;
  const lastReportedAumUsd = strategyData.lastReportedAum;
  const shareSupply = strategyData.shareSupply;
  const shareLimit = strategyData.shareLimit;
  const sharePrice = strategyData.sharePrice;
  if (currentAumUsd <= 0 || shareSupply <= 0 || sharePrice <= 0) {
    throw new Error("makina-strategy non-positive accounting state");
  }

  const warnings: LiveReserveWarning[] = [];
  const buckets = new Map<string, MakinaBucketValue>();
  let totalDebtUsd = 0;
  let grossAssetsUsd = 0;
  let positionCount = 0;
  let debtPositionCount = 0;
  let missingTimestampPositionCount = 0;
  let oldestPositionUpdatedAt: number | null = null;
  let oldestMaterialPositionUpdatedAt: number | null = null;
  const positionDetails: Array<Record<string, unknown>> = [];
  const chainTotals = new Map<string, number>();

  for (const entry of allocationData.base_tokens) {
    const value = entry.accounting_token_value;
    if (value <= 0) continue;
    grossAssetsUsd += value;
    const chainId = entry.token?.chainId ?? "unknown";
    chainTotals.set(chainId, (chainTotals.get(chainId) ?? 0) + value);
    if (isKnownAccountingToken(entry.token)) {
      pushBucket(buckets, {
        key: "base-token",
        sourceKey: "makina:base-token:usdc",
        name: "Unallocated USDC balances",
        risk: "low",
        kind: "base-token",
        coinId: "usdc-circle",
        depType: "collateral",
      }, value);
      continue;
    }
    const protocol = entry.protocol ?? reviewedBaseTokenProtocol(entry.token);
    if (protocol) {
      pushBucket(buckets, {
        key: `protocol:${protocol}`,
        sourceKey: `makina:protocol:${protocol}`,
        name: displayProtocol(protocol),
        risk: protocolRisk(protocol),
        kind: "protocol",
      }, value);
      continue;
    }
    pushBucket(buckets, {
      key: "unknown",
      sourceKey: "makina:unknown:unlabelled",
      name: "Unknown Makina exposure",
      risk: "high",
      kind: "unknown",
    }, value);
  }

  // Financing has no supported asset-level attribution. Keep the signed book
  // for AUM reconciliation, but compose exposures from gross assets only.
  const assetBuckets = new Map([...buckets].map(([key, bucket]) => [key, { ...bucket }]));
  const financingBuckets = new Map<string, MakinaBucketValue>();

  for (const entry of allocationData.positions) {
    const unsignedValue = entry.value;
    if (unsignedValue <= 0) continue;
    positionCount += 1;
    const signedValue = entry.is_debt ? -unsignedValue : unsignedValue;
    if (signedValue < 0) {
      totalDebtUsd += unsignedValue;
      debtPositionCount += 1;
    } else {
      grossAssetsUsd += unsignedValue;
    }
    const chainId = entry.chain_id ?? "unknown";
    chainTotals.set(chainId, (chainTotals.get(chainId) ?? 0) + signedValue);

    const updatedAt = entry.updated_at;
    if (updatedAt != null && updatedAt > latestAllowed) throw new Error("makina-strategy future position updated_at");
    if (updatedAt == null) missingTimestampPositionCount += 1;
    else if (oldestPositionUpdatedAt == null || updatedAt < oldestPositionUpdatedAt) {
      oldestPositionUpdatedAt = updatedAt;
    }
    const protocol = entry.protocol;
    const name = protocol ? displayProtocol(protocol) : "Unknown Makina exposure";
    const key = protocol ? `protocol:${protocol}` : "unknown";
    const risk = protocol ? protocolRisk(protocol) : "high";
    pushBucket(buckets, {
      key,
      sourceKey: protocol ? `makina:protocol:${protocol}` : "makina:unknown:unlabelled",
      name,
      risk,
      kind: protocol ? "protocol" : "unknown",
    }, signedValue);
    pushBucket(signedValue < 0 ? financingBuckets : assetBuckets, {
      key,
      sourceKey: protocol ? `makina:protocol:${protocol}` : "makina:unknown:unlabelled",
      name,
      risk,
      kind: protocol ? "protocol" : "unknown",
    }, unsignedValue);

    positionDetails.push({
      id: entry.id,
      protocol,
      strategy: entry.strategy,
      type: entry.type,
      chainId,
      valueUsd: signedValue,
      isDebt: signedValue < 0,
      updatedAt,
      updatedAtBlock: entry.updated_at_block,
      tokenSymbol: entry.token?.symbol ?? null,
      materialPct: null,
    });
  }

  const rawAllocationNetUsd = [...buckets.values()].reduce((sum, bucket) => sum + bucket.value, 0);
  if (!Number.isFinite(rawAllocationNetUsd) || rawAllocationNetUsd <= 0) {
    throw new Error("makina-strategy produced zero net reserve value");
  }
  const reconciliationTolerancePct =
    params.reconciliationTolerancePct ?? DEFAULT_RECONCILIATION_TOLERANCE_PCT;
  const machineAccounting = redemptionState?.machineAccounting ?? sameRunMachineAccounting;
  const machineIdleUsdcUsd = machineAccounting?.idleUsdcUsd ?? 0;
  let addedMachineIdleUsdcUsd = 0;
  if (machineAccounting && machineIdleUsdcUsd > 0) {
    const rawShortfall = machineAccounting.aumUsd - rawAllocationNetUsd;
    const toleranceUsd = machineAccounting.aumUsd * reconciliationTolerancePct / 100;
    const cent = 0.01;
    const hasAmbiguousBaseTokenIdentity = allocationData.base_tokens.some(({ token, accounting_token_value }) => {
      if (accounting_token_value <= 0) return false;
      const chainId = token?.chainId ?? null;
      const address = token?.address ?? null;
      if (chainId != null && chainId !== "1") return false;
      if (address != null && address.toLowerCase() !== CANONICAL_ETHEREUM_USDC) return false;
      return chainId == null || address == null;
    });
    const allocatedEthereumUsdc = allocationData.base_tokens
      .filter(({ token, accounting_token_value }) =>
        accounting_token_value > 0 && token?.chainId === "1" && isKnownAccountingToken(token))
      .reduce((sum, row) => sum + row.accounting_token_value, 0);
    const hubCaliberUsdcUsd = machineAccounting.hubCaliberUsdcUsd;
    const allocatedUsdcIsDisjoint = !hasAmbiguousBaseTokenIdentity && (allocatedEthereumUsdc <= cent ||
      (hubCaliberUsdcUsd != null && Math.abs(allocatedEthereumUsdc - hubCaliberUsdcUsd) <= cent));
    if (rawShortfall > toleranceUsd && Math.abs(rawShortfall - machineIdleUsdcUsd) <= Math.min(toleranceUsd, cent)
      && allocatedUsdcIsDisjoint) {
      const machineIdleUsdc = {
        key: "machine-idle-usdc",
        sourceKey: "makina:machine-idle-usdc",
        name: "Machine idle Ethereum USDC",
        risk: "low",
        kind: "base-token",
        coinId: "usdc-circle",
        depType: "collateral",
      } as const;
      pushBucket(assetBuckets, machineIdleUsdc, machineIdleUsdcUsd);
      grossAssetsUsd += machineIdleUsdcUsd;
      chainTotals.set("1", (chainTotals.get("1") ?? 0) + machineIdleUsdcUsd);
      addedMachineIdleUsdcUsd = machineIdleUsdcUsd;
    }
  }
  const netReserveUsd = rawAllocationNetUsd + addedMachineIdleUsdcUsd;
  const reconciliationDiffPct = Math.abs(netReserveUsd - currentAumUsd) / currentAumUsd * 100;
  let reconciliationAumUsd = currentAumUsd;
  let reconciliationKind = "allocation-net-value-equals-current-aum";
  const onchainDiffPct = machineAccounting
    ? Math.abs(netReserveUsd - machineAccounting.aumUsd) / machineAccounting.aumUsd * 100
    : null;
  if (machineAccounting) {
    // lastTotalAum is the actual mint/redeem authority, adjusted for flows.
    // Never choose an older issuer anchor when the same-run authority disagrees.
    if (onchainDiffPct == null || onchainDiffPct > reconciliationTolerancePct) {
      throw new Error(`makina-strategy allocation net value differs from onchain Machine AUM by ${onchainDiffPct?.toFixed(3)}%`);
    }
    reconciliationAumUsd = machineAccounting.aumUsd;
    reconciliationKind = "allocation-net-value-equals-onchain-machine-aum";
    sourceTimestamp = Math.min(sourceTimestamp, machineAccounting.accountedAt);
    const reportedDiffPct = lastReportedAumUsd != null && lastReportedAumUsd > 0
      ? Math.abs(netReserveUsd - lastReportedAumUsd) / lastReportedAumUsd * 100
      : null;
    if (reconciliationDiffPct > reconciliationTolerancePct ||
      (reportedDiffPct != null && reportedDiffPct > reconciliationTolerancePct)) {
      warnings.push(reserveDegradedWarning(
        "makina-api-aum-disagreement",
        `Allocation book reconciles to same-block Machine AUM; issuer current AUM differs by ${reconciliationDiffPct.toFixed(3)}%`
          + (reportedDiffPct != null ? ` and issuer last reported AUM by ${reportedDiffPct.toFixed(3)}%` : ""),
      ));
    }
  } else if (reconciliationDiffPct > reconciliationTolerancePct) {
    // Makina assembles `aum` on demand from idle balances plus Caliber
    // accounting (docs.makina.finance/concepts/architecture/machine/share-price),
    // so deposits and redemptions move it immediately, while allocation
    // positions are re-accounted only on the operator's batch cadence. Between
    // accountings the position book reconciles to `lastReportedAum` — the
    // on-chain AUM the book was accounted against — rather than to the
    // indexer's live AUM. Accept that anchor with a degraded lag warning
    // instead of erroring through every flow window (production error plateaus
    // on 2026-09-21..22 and 2026-09-26 sat 0.5-0.7% apart for hours); a book
    // matching neither issuer anchor still aborts the run.
    const reportedDiffPct = lastReportedAumUsd != null && lastReportedAumUsd > 0
      ? Math.abs(netReserveUsd - lastReportedAumUsd) / lastReportedAumUsd * 100
      : null;
    if (lastReportedAumUsd != null && reportedDiffPct != null && reportedDiffPct <= reconciliationTolerancePct) {
      reconciliationAumUsd = lastReportedAumUsd;
      reconciliationKind = "allocation-net-value-equals-last-reported-aum";
      warnings.push(reserveDegradedWarning(
        "makina-allocation-aum-lag",
        `Makina allocation book reconciles to the last reported AUM but lags the current AUM`
          + ` by ${reconciliationDiffPct.toFixed(3)}%`,
      ));
    } else {
      throw new Error(
        `makina-strategy allocation net value differs from current AUM by ${reconciliationDiffPct.toFixed(3)}%`
          + (reportedDiffPct != null
            ? ` and from last reported AUM by ${reportedDiffPct.toFixed(3)}%`
            : ""),
      );
    }
  }

  const otherThresholdPct = params.otherThresholdPct ?? DEFAULT_OTHER_THRESHOLD_PCT;
  const positiveBuckets = [...assetBuckets.values()].filter((bucket) => bucket.value > 0);
  const unknownBuckets = positiveBuckets.filter((bucket) => bucket.kind === "unknown");
  const knownBuckets = positiveBuckets.filter((bucket) => bucket.kind !== "unknown");
  const major = knownBuckets.filter((bucket) => bucket.key === "machine-idle-usdc" || (bucket.value / grossAssetsUsd) * 100 >= otherThresholdPct);
  const minor = knownBuckets.filter((bucket) => bucket.key !== "machine-idle-usdc" && (bucket.value / grossAssetsUsd) * 100 < otherThresholdPct);
  const displayedBuckets = [
    ...major,
    ...(minor.length > 0 ? [makeOtherBucket(minor)] : []),
    ...unknownBuckets,
  ];
  const unknownExposureUsd = unknownBuckets.reduce((sum, bucket) => sum + bucket.value, 0);
  const unknownExposurePct = unknownExposureUsd / grossAssetsUsd * 100;
  if (unknownExposurePct >= otherThresholdPct) {
    warnings.push(reserveInfoWarning(
      "makina-unknown-exposure",
      `Makina allocation includes ${unknownExposurePct.toFixed(2)}% unlabelled exposure`,
    ));
  }
  if (missingTimestampPositionCount > 0) {
    warnings.push(reserveDegradedWarning(
      "makina-position-timestamp-missing",
      `Makina allocation omitted updated_at for ${missingTimestampPositionCount} of ${positionCount} positions;`
        + " position-accounting freshness cannot be fully bounded",
    ));
  }
  if (redemptionWarning) {
    warnings.push(redemptionWarning);
  }

  for (const detail of positionDetails) {
    const valueUsd = typeof detail.valueUsd === "number" ? Math.abs(detail.valueUsd) : 0;
    const materialPct = valueUsd / netReserveUsd * 100;
    detail.materialPct = materialPct;
    if (
      materialPct >= otherThresholdPct &&
      typeof detail.updatedAt === "number" &&
      (oldestMaterialPositionUpdatedAt == null || detail.updatedAt < oldestMaterialPositionUpdatedAt)
    ) {
      oldestMaterialPositionUpdatedAt = detail.updatedAt;
    }
  }

  // The API envelopes can be regenerated without the underlying Caliber
  // positions being re-accounted. Bound reserve freshness by the oldest
  // position update so a freshly indexed response cannot make stale on-chain
  // accounting appear current.
  if (oldestPositionUpdatedAt != null) {
    sourceTimestamp = Math.min(sourceTimestamp, oldestPositionUpdatedAt);
  }

  return {
    slices: normalizeSlices(
      displayedBuckets.map((bucket) => reserveSliceFromBucket({
        ...bucket,
        value: bucket.value / grossAssetsUsd * 100,
      })),
    ),
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      ...verifiedFreshnessMetadata(sourceTimestamp),
      totalReserveUsd: netReserveUsd,
      totalAssetsUsd: grossAssetsUsd,
      totalLiabilitiesUsd: totalDebtUsd,
      totalDebtUsd,
      shareSupply,
      shareLimit,
      referenceNavUsd: sharePrice,
      sharePrice,
      currentAumUsd,
      reportedAumUsd: lastReportedAumUsd ?? currentAumUsd,
      ...(lastReportedAumUsd != null ? { lastReportedAumUsd } : {}),
      apy7d: strategyData.apy7d,
      apy30d: strategyData.apy30d,
      unknownExposurePct,
      ...(redemptionState ? buildMakinaRedemptionMetadata(redemptionState) : {}),
      details: {
        proofKind: "makina-strategy-accounting-api",
        compositionScope: "gross-assets",
        compositionDenominatorUsd: grossAssetsUsd,
        financingScope: "unallocated-protocol-debt",
        netAumUsd: netReserveUsd,
        rawAllocationNetUsd,
        addedMachineIdleUsdcUsd,
        financingBuckets: [...financingBuckets.values()].map((bucket) => ({
          key: bucket.key,
          name: bucket.name,
          liabilityUsd: bucket.value,
        })),
        reconciliationKind,
        reconciliationDiffPct,
        reconciliationAumUsd,
        ...(machineAccounting ? {
          onchainMachineAumUsd: machineAccounting.aumUsd,
          onchainMachineAumDiffPct: onchainDiffPct,
          onchainMachineAccountingTimestamp: machineAccounting.accountedAt,
          onchainMachineAccountingBlock: machineAccounting.blockNumber,
          onchainMachineAccountingBlockTimestamp: machineAccounting.blockTimestamp,
          onchainMachineAccountingBlockHash: machineAccounting.blockHash,
          ...(machineAccounting.hubCaliberUsdcUsd != null ? { onchainHubCaliberUsdcUsd: machineAccounting.hubCaliberUsdcUsd } : {}),
          onchainMachineAccountingSource: `https://eth.blockscout.com/address/${params.machineAddress}?tab=contract`,
        } : {}),
        ...(lastReportedAumUsd != null && lastReportedAumUsd > 0
          ? { lastReportedAumDiffPct: Math.abs(netReserveUsd - lastReportedAumUsd) / lastReportedAumUsd * 100 }
          : {}),
        oldestPositionUpdatedAt,
        oldestMaterialPositionUpdatedAt,
        positionCount,
        debtPositionCount,
        chainTotalsUsd: Object.fromEntries(chainTotals),
        protocolBuckets: displayedBuckets.map((bucket) => ({
          key: bucket.key,
          name: bucket.name,
          valueUsd: bucket.value,
          pct: bucket.value / grossAssetsUsd * 100,
          kind: bucket.kind,
        })),
        positions: positionDetails,
      },
    },
  };
}

export const fetchMakinaStrategyReserves: AdapterFn = async (coin, config, signal, ctx) => {
  const primary = requireJsonInputFromConfig(config, "makina-strategy");
  const params = readParams(config);
  const [strategy, allocations, redemption] = await Promise.allSettled([
    fetchJsonWithRetry<unknown>(primary.url, signal, 12_000, ctx),
    fetchJsonWithRetry<unknown>(params.allocationsUrl, signal, 12_000, ctx),
    fetchMakinaRedemptionState(coin, params, signal, ctx),
  ]);
  const redemptionRead = requireReserveRead(redemption);
  const blocked = redemptionRead.redemptionHoldBlocked || redemptionRead.state?.capacityUsd === 0;
  const limits = redemptionRead.state ? { capacityUsd: redemptionRead.state.capacityUsd } : undefined;
  const result = adaptMakinaStrategyReserves(
    requireReserveRead(strategy, blocked, limits),
    requireReserveRead(allocations, blocked, limits),
    params,
    redemptionRead.state,
    redemptionRead.warning,
    redemptionRead.machineAccounting,
    ctx?.nowSec,
  );
  if (redemptionRead.redemptionHoldBlocked) result.redemptionHoldBlocked = true;
  return result;
};
