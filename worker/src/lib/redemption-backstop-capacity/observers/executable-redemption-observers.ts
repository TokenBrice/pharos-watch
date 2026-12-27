import type { EvmRpcOptions } from "../../evm-rpc";
import {
  fetchEvmBlockNumber,
  fetchEvmBlockHeader,
  fetchEvmBlockTimestamp,
  fetchEvmCodeAtBlock,
  fetchEvmMulticall3Aggregate3AtBlock,
  fetchEvmStorageAtBlock,
} from "../../evm-rpc";
import { RedemptionReadUnavailableError, type ReserveObservationContext } from "../../reserve-observation/types";
import { runAdapterIo } from "../../reserve-observation/concurrency";
import { runtimeCodeHash } from "../../reserve-observation/onchain-identity";
import { EXECUTABLE_REDEMPTION_OBSERVER_DEFINITIONS, type ExecutableRedemptionObserverId } from "@shared/types/redemption";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";
import { EXECUTABLE_REDEMPTION_OBSERVATION_MAX_AGE_SEC } from "@shared/lib/redemption-backstop-capacity";
import { observeForestRoadUsdfr } from "./forest-road-usdfr-observer";
import { observeMonetrixFundedQueue } from "./monetrix-funded-queue-observer";
import { observeSaturnV2Queue } from "./saturn-v2-queue-observer";
import { observeMaiPsmQueue } from "./mai-psm-queue-observer";
import { observeHermeticaUsdh } from "./hermetica-usdh-observer";
import { observeMidasMfOneInstant } from "./midas-mfone-instant-observer";
import { observeAegisSyusdInstant } from "./aegis-syusd-instant-observer";
import { observeOnreOnyc } from "./onre-onyc-observer";
import { observeApyusdUnlockReceipt } from "./apyusd-unlock-receipt-observer";
import {
  fail,
  type ExecutableRedemptionReadClient,
  type ExecutableRedemptionObservation,
  type ExecutableRedemptionObserverDescriptor,
  type ObserverOptions,
} from "./executable-redemption-read-client";
import { observeEarn } from "./ember-eearn-observer";
import { observeSusnNoon } from "./noon-susn-observer";
import { observeLidoEarn } from "./lido-earnusd-observer";

const RPC_DEADLINE_MS = 10_000;
const RPC_TIMEOUT_MS = 3_000;
const STACKS_RPC_DEADLINE_MS = 20_000;
const STACKS_RPC_TIMEOUT_MS = 4_000;
const OBSERVATION_BLOCK_LAG = 2;

export function getStableObservationBlockNumber(
  latestBlockNumber: number | null,
): number | null {
  if (
    latestBlockNumber == null ||
    !Number.isSafeInteger(latestBlockNumber) ||
    latestBlockNumber <= OBSERVATION_BLOCK_LAG
  ) {
    return null;
  }
  return latestBlockNumber - OBSERVATION_BLOCK_LAG;
}

function createDefaultClient(chain: string): ExecutableRedemptionReadClient {
  return {
    blockNumber: async (options) =>
      getStableObservationBlockNumber(await fetchEvmBlockNumber(chain, options)),
    blockTimestamp: (blockNumber, options) => fetchEvmBlockTimestamp(chain, blockNumber, options),
    blockHeader: (blockNumber, options) => fetchEvmBlockHeader(chain, blockNumber, options),
    codeHash: async (address, blockNumber, options) =>
      runtimeCodeHash(await fetchEvmCodeAtBlock(chain, address, blockNumber, options)),
    storage: (address, position, blockNumber, options) => fetchEvmStorageAtBlock(chain, address, position, blockNumber, options),
    multicall: (calls, blockNumber, options) => fetchEvmMulticall3Aggregate3AtBlock(chain, calls, blockNumber, options),
  };
}

function defineObserver<Id extends ExecutableRedemptionObserverId>(
  observerId: Id,
  observe: ExecutableRedemptionObserverDescriptor["observe"],
): ExecutableRedemptionObserverDescriptor {
  return { ...EXECUTABLE_REDEMPTION_OBSERVER_DEFINITIONS[observerId], observerId, observe };
}

export const EXECUTABLE_REDEMPTION_OBSERVERS = {
  "ember-eearn-batched": defineObserver("ember-eearn-batched", observeEarn),
  "noon-susn-withdrawal": defineObserver("noon-susn-withdrawal", observeSusnNoon),
  "lido-earnusd-queue": defineObserver("lido-earnusd-queue", observeLidoEarn),
  "usdfr-par-controller": defineObserver("usdfr-par-controller", observeForestRoadUsdfr),
  "apyusd-unlock-receipt": defineObserver("apyusd-unlock-receipt", observeApyusdUnlockReceipt),
  "monetrix-funded-queue": defineObserver("monetrix-funded-queue", observeMonetrixFundedQueue),
  "saturn-v2-queue": defineObserver("saturn-v2-queue", observeSaturnV2Queue),
  "midas-mfone-instant": defineObserver("midas-mfone-instant", observeMidasMfOneInstant),
  "onre-onyc-offer": defineObserver("onre-onyc-offer", observeOnreOnyc),
  "hermetica-usdh-reserve": defineObserver("hermetica-usdh-reserve", observeHermeticaUsdh),
  "mai-base-psm-queue": defineObserver("mai-base-psm-queue", observeMaiPsmQueue),
  "aegis-syusd-instant": defineObserver("aegis-syusd-instant", observeAegisSyusdInstant),
} satisfies Record<ExecutableRedemptionObserverId, ExecutableRedemptionObserverDescriptor>;

export function getExecutableRedemptionObserver(id: ExecutableRedemptionObserverId): ExecutableRedemptionObserverDescriptor | null {
  return Object.prototype.hasOwnProperty.call(EXECUTABLE_REDEMPTION_OBSERVERS, id)
    ? EXECUTABLE_REDEMPTION_OBSERVERS[id as keyof typeof EXECUTABLE_REDEMPTION_OBSERVERS]
    : null;
}

export function hasExecutableRedemptionObserver(coinId: string): boolean {
  return Object.values(EXECUTABLE_REDEMPTION_OBSERVERS).some((descriptor) =>
    descriptor.coinId === coinId && descriptor.sourceLane === "reserve-backed");
}

export async function observeExecutableRedemptionRoute(
  coinId: string,
  contractAddress: string,
  signal: AbortSignal,
  ctx?: ReserveObservationContext,
  options: ObserverOptions = {},
  observerId?: ExecutableRedemptionObserverId,
): Promise<ExecutableRedemptionObservation | null> {
  const descriptor = observerId
    ? getExecutableRedemptionObserver(observerId)
    : Object.values(EXECUTABLE_REDEMPTION_OBSERVERS).find((entry) => entry.coinId === coinId);
  if (!descriptor) {
    if (observerId) fail(coinId, `unknown observer ${observerId}`);
    return null;
  }
  if (descriptor.coinId !== coinId || contractAddress.toLowerCase() !== descriptor.inputContract.toLowerCase()) {
    fail(coinId, `tracked contract identity drift (${contractAddress})`);
  }
  if (signal.aborted) throw signal.reason ?? new Error("Executable observer aborted");
  const client = options.client ?? createDefaultClient(descriptor.chain);
  // This observer reads a current chain head late in a long sequential reserve
  // run. The run-scoped context clock can be several minutes old by then, so
  // compare the block against the wall clock unless a test explicitly pins it.
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1_000);
  const isStacks = descriptor.chain === "stacks";
  const deadlineBudgetMs = isStacks ? STACKS_RPC_DEADLINE_MS : RPC_DEADLINE_MS;
  const timeoutMs = isStacks ? STACKS_RPC_TIMEOUT_MS : RPC_TIMEOUT_MS;
  const rpcOptions: EvmRpcOptions = {
    ...options.rpcOptions,
    chainRpcs: ctx?.chainRpcs ?? options.rpcOptions?.chainRpcs,
    extraRpcUrls: options.extraRpcUrls ?? options.rpcOptions?.extraRpcUrls,
    signal,
    timeoutMs,
    deadlineMs: Math.min(options.rpcOptions?.deadlineMs ?? Infinity, Date.now() + deadlineBudgetMs),
    maxRetries: 0,
  };
  const withFailureReason = (message: string) => {
    const detail = client.lastFailureReason?.();
    return detail ? `${message} (${detail})` : message;
  };
  const blockNumber = await runAdapterIo(
    ctx,
    `${coinId}-redemption-block-number`,
    () => client.blockNumber(rpcOptions),
    { signal },
  );
  if (blockNumber == null && descriptor.sourceLane === "reserve-backed") {
    throw new RedemptionReadUnavailableError(`${coinId} executable redemption observer failed closed: ${withFailureReason("block number unavailable")}`);
  }
  if (blockNumber == null || !Number.isSafeInteger(blockNumber) || blockNumber <= 0) {
    fail(coinId, withFailureReason("block number unavailable"));
  }
  let blockTimestamp: number | null;
  let observedBlockHash: string | undefined;
  if (descriptor.sourceLane === "direct" && descriptor.capacityCapability === "measured") {
    if (!client.blockHeader) fail(coinId, "block header transport unavailable");
    const header = await runAdapterIo(ctx, `${coinId}-redemption-block-header`,
      () => client.blockHeader!(blockNumber, rpcOptions), { signal });
    if (!header || header.number !== blockNumber || !/^0x[0-9a-f]{64}$/i.test(header.hash)) {
      fail(coinId, !header ? withFailureReason("block header identity unavailable") : "block header identity unavailable");
    }
    blockTimestamp = header.timestamp;
    observedBlockHash = header.hash;
    rpcOptions.stateBlockHash = header.hash;
    rpcOptions.multicallFallbackBlockHash = header.hash;
  } else {
    blockTimestamp = await runAdapterIo(ctx, `${coinId}-redemption-block-timestamp`,
      () => client.blockTimestamp(blockNumber, rpcOptions), { signal });
  }
  if (
    blockTimestamp == null || !Number.isSafeInteger(blockTimestamp) || blockTimestamp <= 0 ||
    blockTimestamp < nowSec - EXECUTABLE_REDEMPTION_OBSERVATION_MAX_AGE_SEC ||
    blockTimestamp > nowSec + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC
  ) {
    fail(
      coinId,
      blockTimestamp == null
        ? withFailureReason("block timestamp is unavailable or out of range")
        : "block timestamp is unavailable or out of range",
    );
  }
  const observation = await descriptor.observe(blockNumber, blockTimestamp, rpcOptions, client, ctx, signal);
  if (signal.aborted) throw signal.reason ?? new Error("Executable observer aborted");
  if (observation.outputAssetKeys.length !== descriptor.outputAssetKeys.length ||
      !descriptor.outputAssetKeys.every((key) => observation.outputAssetKeys.includes(key))) {
    fail(coinId, "output asset identity drift");
  }
  return observedBlockHash
    ? { ...observation, diagnostics: { ...observation.diagnostics, observedBlockHash } }
    : observation;
}
