import "../../test-helpers/reviewed-deployment-catalog.test-support";
import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { sha256HexFromBytes } from "@shared/lib/sha256";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { ReviewedDeploymentSupplyObservation } from "@shared/types/safety-score-v9-supply-attribution";
import currentWm from "@shared/data/stablecoins/coins/wm-m0.json";
import currentWmRisk from "@shared/data/stablecoins/domains/risk-review/wm-m0.json";
import { makeWmDeploymentObservations } from "../../test-helpers/v9-fixed-input";
import { uint256, addressWord, chainRpcs } from "./safety-score-v9-supply-observation.test-support";
import type { EvmMulticall3Call, EvmMulticall3Result } from "../evm-rpc";
import {
  buildReviewedDeploymentRouteInventory,
  expectedWmDeploymentIdentity,
  expectedCentrifugeDeploymentIdentity,
  reviewedDeploymentAttributionValidationError,
} from "../safety-score-v9/supply-attribution-contract";
import {
  fetchSolanaWmDeploymentObservation,
  observeWmReviewedDeploymentUnitPartitionAttempt,
  type SolanaRpcFetcher,
  WM_EVM_SAFE_BLOCK_LAG_BY_CHAIN,
} from "../safety-score-v9/wm-supply-observer";
import currentJtrsyRisk from "@shared/data/stablecoins/domains/risk-review/jtrsy-anemoy.json";
import currentJtrsyCoin from "@shared/data/stablecoins/coins/jtrsy-anemoy.json";
import type { ChainRpcConfig } from "../chain-registry";
import { makeChainRpcs } from "../../test-helpers/chain-rpc-fixtures.test-support";
import {
  fetchSolanaCentrifugeDeploymentObservation,
  observeCentrifugeReviewedDeploymentUnitPartitionAttempt,
  type CentrifugeSolanaRpcFetcher,
} from "../safety-score-v9/centrifuge-supply-observer";

const AGGREGATE_SUPPLY_USD = 87_020_618.58982982;
const CLOCK_SEC = 1_784_881_340;
const REGISTRY_FINGERPRINT = "a".repeat(64);
const HASH_A = `0x${"a".repeat(64)}` as const;
const HASH_B = `0x${"b".repeat(64)}` as const;
const WM_ADDR = "0x437cc33344a0b27a429f795ff6b469c72698b291";
const WM_UNDERLYING = "0x866a2bf4e572cbcf37d5071a7a58503bfb36be1b";
const WM_CTRL_DEFAULT = "0xd925c84b55e4e44a53749ff5f2a5a13f63d128fd";
const LINEA_ROUTE = `linea:${WM_ADDR}`;
const BASE_CHAINS = ["ethereum", "arbitrum", "base"];
const CAPTURE = { aggregateSupplyUsd: AGGREGATE_SUPPLY_USD, registryFingerprint: REGISTRY_FINGERPRINT, scoringClockSec: CLOCK_SEC };

const RAW_BY_CHAIN: Record<string, bigint> = {
  ethereum: 86_712_798_085_682n, arbitrum: 88_459_935_972n, base: 70_802_728_527n, plume: 1n,
};
const BLOCK_BY_CHAIN: Record<string, number> = {
  ethereum: 25_601_369, arbitrum: 487_159_819, base: 49_045_990, plume: 83_016_829,
};
const TIME_BY_CHAIN: Record<string, number> = {
  ethereum: 1_784_881_319, arbitrum: 1_784_881_326, base: 1_784_881_327, plume: 1_784_881_328,
};

const ARB_CODE = "0x60806040525f807f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc54368280378136915af43d5f803e15603d573d5ff35b3d5ffdfea2646970667358221220873fa86d070f0e378ace52953e252f64968354d185bab148e3a6aad8dcd9523f64736f6c634300081a0033" as const;
const p1 = (h: string): `0x${string}` => `0x6080604052600a600c565b005b60186014601a565b605d565b565b5f60587f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc5473ffffffffffffffffffffffffffffffffffffffff1690565b905090565b365f80375f80365f845af43d5f803e8080156076573d5ff35b3d5ffdfea2646970667358221220${h}64736f6c634300081a0033`;
const p2 = (h: string): `0x${string}` => `0x60806040525f8073ffffffffffffffffffffffffffffffffffffffff7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc5416368280378136915af43d5f803e156053573d5ff35b3d5ffdfea2646970667358221220${h}64736f6c634300081a0033`;
const PLUME_CODE = p1("235077aeb2ddadd8a33ba3e240b110e0341538b2f43ca3e7c2c8d7794680257a");
const SONEIUM_CODE = p1("feb6e35ad991024f887547200ccd636065a650ef9e95e8b3019f111224035e8d");
const CITREA_CODE = p1("7eed827e1a5a77b2640843c916fba392c4cd6b3a699eda9592a178baca3c8050");
const MONAD_CODE = p1("8f78540d15442c08541556b8eea395f79fd1d5476de1f7f19a53c5dc6c7de2a8");
const RUNTIME_CODE_BY_CHAIN: Record<string, `0x${string}`> = {
  ethereum: "0x60806040527f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc54365f80375f80365f845af43d5f803e808015603f573d5ff35b3d5ffdfea2646970667358221220d2631db1b18b2947844c1d7d37e70f0971180c52e4a2cab755f41723bab4648764736f6c63430008170033",
  arbitrum: ARB_CODE,
  base: p2("3fa62813d58f399d153670a92f46384f2ea4f80e48ba9cb71cfdead84a3b7f8d"),
  plume: PLUME_CODE,
  linea: "0x6080604052600a600c565b005b60186014601a565b605e565b565b600060597f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc5473ffffffffffffffffffffffffffffffffffffffff1690565b905090565b3660008037600080366000845af43d6000803e808015607c573d6000f35b3d6000fdfea2646970667358221220dfa7cc3fb513e0c0eb8e3340bed4fc2891f97948792c41d95f7df430f035891964736f6c634300081a0033",
  bsc: p1("9ed70f8fd21605a65af001ce75b81b035349777cadde805ebbe7af9a134f3ca9"),
  hyperevm: PLUME_CODE, soneium: SONEIUM_CODE, plasma: SONEIUM_CODE, citrea: CITREA_CODE,
  monad: MONAD_CODE, optimism: ARB_CODE, rise: MONAD_CODE, "0g": CITREA_CODE,
  sei: p2("e1cbe403e20e4c776b478e20c3cf0c0f4e0d8edd9a9362ecf33dc129e0368f6c"), fluent: MONAD_CODE,
};

const evmIdentity = (chainId: string | undefined) => {
  const id = chainId ? expectedWmDeploymentIdentity(`${chainId}:${WM_ADDR}`) : null;
  return id?.runtime === "evm" ? id : null;
};

const evmImplementationAddress = (chainId: string | undefined) => evmIdentity(chainId)?.implementationAddress ?? null;

function evmCodeAtBlock(chainId: string | undefined, address: string): `0x${string}` | null {
  if (!chainId) return null;
  if (address.toLowerCase() === evmImplementationAddress(chainId)) {
    const marker = Object.keys(RUNTIME_CODE_BY_CHAIN).indexOf(chainId) + 1;
    return marker > 0 ? (`0x${marker.toString(16).padStart(2, "0")}` as const) : null;
  }
  return RUNTIME_CODE_BY_CHAIN[chainId] ?? null;
}

function solanaObservation(): ReviewedDeploymentSupplyObservation {
  const observation = makeWmDeploymentObservations({ clockSec: CLOCK_SEC }).find((c) => c.chainId === "solana");
  if (!observation) throw new Error("Missing Solana observation");
  return { ...observation, blockNumberOrSlot: "434885841" };
}

function defaultWmCallResult(call: EvmMulticall3Call, totalSupply: bigint): EvmMulticall3Result {
  return {
    label: call.label, success: true,
    returnData: call.label === "total-supply" ? uint256(totalSupply)
      : call.label === "decimals" ? uint256(6n)
        : addressWord(call.label === "m-token" ? WM_UNDERLYING : WM_CTRL_DEFAULT),
  };
}

function dependencies() {
  return {
    sha256HexFromBytes: vi.fn((bytes: Uint8Array) => {
      const id = bytes.length === 1 ? evmIdentity(Object.keys(RUNTIME_CODE_BY_CHAIN)[bytes[0]! - 1]) : null;
      return id ? id.implementationCodeSha256 : sha256HexFromBytes(bytes);
    }),
    fetchEvmBlockNumber: vi.fn(async (chainId: string) => BLOCK_BY_CHAIN[chainId] ?? null),
    fetchEvmBlockHeader: vi.fn(async (chainId: string, blockNumber: number | "finalized", _options?: unknown) =>
      blockNumber === "finalized" ? null : {
        number: blockNumber,
        timestamp: TIME_BY_CHAIN[chainId]! - Math.max(0, BLOCK_BY_CHAIN[chainId]! - WM_EVM_SAFE_BLOCK_LAG_BY_CHAIN[chainId]! - blockNumber),
        hash: HASH_A,
      }),
    fetchEvmCodeAtBlock: vi.fn(async (chainId: string | undefined, address: string, _blockNumber?: number | "latest") =>
      evmCodeAtBlock(chainId, address)),
    fetchEvmStorageAtBlock: vi.fn(async (chainId: string | undefined, _address?: string, _slot?: string, _blockNumber?: number | "latest") => {
      const impl = evmImplementationAddress(chainId);
      return impl ? addressWord(impl) : null;
    }),
    fetchEvmMulticall3Aggregate3AtBlock: vi.fn(
      async (chainId: string | undefined, calls: readonly EvmMulticall3Call[], _blockNumber?: number | "latest"): Promise<EvmMulticall3Result[] | null> => {
        if (!chainId) return null;
        const controller = chainId === "ethereum" ? "0xf7f9638cb444d65e5a40bf5ff98ebe4ff319f04e"
          : chainId === "plume" ? "0x36f586a30502ae3afb555b8aa4dcc05d233c2ece" : WM_CTRL_DEFAULT;
        const values: Record<string, `0x${string}`> = {
          [`${WM_ADDR}:0x18160ddd`]: uint256(RAW_BY_CHAIN[chainId]!),
          [`${WM_ADDR}:0x313ce567`]: uint256(6n),
          [`${WM_ADDR}:0xc3b6f939`]: addressWord(WM_UNDERLYING),
          [`${WM_UNDERLYING}:${chainId === "ethereum" ? "0x48545a3c" : "0x6425666b"}`]: addressWord(controller),
        };
        return calls.map((call) => {
          const value = values[`${call.target.toLowerCase()}:${call.callData}`];
          if (!value) throw new Error("Unexpected wM request");
          return { label: call.label, success: true, returnData: value };
        });
      },
    ),
    fetchSolanaObservation: vi.fn(async (): Promise<ReviewedDeploymentSupplyObservation | null> => solanaObservation()),
  };
}

type WmAttemptInput = Parameters<typeof observeWmReviewedDeploymentUnitPartitionAttempt>[0];
const observeAttempt = (deps = dependencies(), extra: Partial<WmAttemptInput> = {}) =>
  observeWmReviewedDeploymentUnitPartitionAttempt({ ...CAPTURE, chainRpcs: chainRpcs(BASE_CHAINS), ...extra }, deps);

async function observe(overrides = dependencies()) {
  const attempt = await observeAttempt(overrides);
  return attempt.status === "accepted" ? attempt.attribution : null;
}

const liveCapture = () => ({ ...CAPTURE, chainRpcs: chainRpcs(Object.keys(RUNTIME_CODE_BY_CHAIN)) });
const liveAttempt = (deps: Parameters<typeof observeWmReviewedDeploymentUnitPartitionAttempt>[1], extra: Partial<WmAttemptInput> = {}) =>
  observeWmReviewedDeploymentUnitPartitionAttempt({ ...liveCapture(), ...extra }, deps);
const lineaExecutionWindow = (nowMs = Date.now(), remainingMs = 180_000) =>
  ({ slotStartedAtSec: Math.floor(nowMs / 1_000), deadlineMs: nowMs + remainingMs, minimumRemainingMs: 60_000 });

function lineaSkewFixture(repairedTimeSec: number, initialTimeSec = CLOCK_SEC - 154) {
  const metaById = WORKER_ACTIVE_META_BY_ID as unknown as Map<string, StablecoinMeta>;
  const reviewed = metaById.get("wm-m0")!;
  const extraChains = ["linea", "monad"];
  metaById.set("wm-m0", {
    ...reviewed,
    contracts: [...reviewed.contracts!, ...currentWm.contracts.filter(r => extraChains.includes(r.chain))],
    bridgeRouteRisk: {
      ...reviewed.bridgeRouteRisk!,
      routes: [...reviewed.bridgeRouteRisk!.routes!, ...currentWmRisk.bridgeRouteRisk.routes.filter(r => extraChains.includes(r.destinationChain))],
    },
  } as StablecoinMeta);
  const deps = dependencies();
  const originalHead = deps.fetchEvmBlockNumber.getMockImplementation()!;
  const originalHeader = deps.fetchEvmBlockHeader.getMockImplementation()!;
  const originalCalls = deps.fetchEvmMulticall3Aggregate3AtBlock.getMockImplementation()!;
  let lineaReads = 0;
  deps.fetchEvmBlockNumber.mockImplementation(async chain =>
    chain === "linea" ? 1000 + (++lineaReads - 1) * 4 : chain === "monad" ? 2000 : originalHead(chain));
  deps.fetchEvmBlockHeader.mockImplementation(async (chain, number, options) =>
    extraChains.includes(chain) && typeof number === "number"
      ? { number, timestamp: chain === "linea" ? lineaReads === 1 ? initialTimeSec : repairedTimeSec : CLOCK_SEC - 3 - Math.max(0, 1990 - number),
          hash: chain === "linea" && lineaReads > 1 ? HASH_B : HASH_A }
      : originalHeader(chain, number, options));
  deps.fetchEvmMulticall3Aggregate3AtBlock.mockImplementation(async (chain, calls, block) =>
    chain && extraChains.includes(chain)
      ? calls.map(call => defaultWmCallResult(call, chain === "linea" && lineaReads > 1 ? 2_000_000n : 1_000_000n))
      : originalCalls(chain, calls, block));
  deps.fetchSolanaObservation.mockResolvedValueOnce({ ...solanaObservation(), blockTimeSec: CLOCK_SEC - 9 }).mockResolvedValue(null);
  return { metaById, reviewed, deps };
}

async function withLineaSkew(
  repairedTimeSec: number,
  fn: (f: ReturnType<typeof lineaSkewFixture>, startedAtMs: number) => Promise<void>,
  initialTimeSec?: number,
) {
  vi.useFakeTimers();
  const f = lineaSkewFixture(repairedTimeSec, initialTimeSec), startedAtMs = Date.now();
  try {
    await fn(f, startedAtMs);
  } finally {
    f.metaById.set("wm-m0", f.reviewed);
    vi.useRealTimers();
  }
}

function makeSolanaRpc(opts: {
  slot: number;
  contractAddress: string;
  controllerAddress: string;
  programOwner: string;
  controllerProgramOwner: string;
  executable: boolean;
  info: () => Record<string, unknown>;
  blocks: () => number[];
  blockhash: string;
  blockTime: number;
  assertParams?: boolean;
  assertGetBlockParams?: boolean;
}) {
  return vi.fn(async (method: string, params: unknown[]) => {
    if (method === "getMultipleAccounts") {
      if (opts.assertParams) {
        expect(params).toEqual([[opts.contractAddress, opts.controllerAddress], { commitment: "finalized", encoding: "jsonParsed" }]);
      }
      return {
        context: { slot: opts.slot },
        value: [
          { owner: opts.programOwner, data: { parsed: { info: opts.info() } } },
          { owner: opts.controllerProgramOwner, executable: opts.executable },
        ],
      };
    }
    if (method === "getBlocks") {
      if (opts.assertParams) {
        expect(params).toEqual([opts.slot - 64, opts.slot, { commitment: "finalized", minContextSlot: opts.slot }]);
      }
      return opts.blocks();
    }
    if (opts.assertParams) expect(method).toBe("getBlock");
    else if (method !== "getBlock") throw new Error(`Unexpected RPC method ${method}`);
    if (opts.assertGetBlockParams) {
      expect(params).toEqual([opts.slot, { commitment: "finalized", transactionDetails: "none", rewards: false, maxSupportedTransactionVersion: 0 }]);
    }
    return { blockhash: opts.blockhash, blockTime: opts.blockTime };
  });
}

describe("wM reviewed deployment observer", () => {
  it.each([2, 19, 0, null])("captures every deployment with %ss Linea blocks (null = unreadable header)", async interval => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(CLOCK_SEC * 1_000);
    const metaById = WORKER_ACTIVE_META_BY_ID as unknown as Map<string, StablecoinMeta>;
    const reviewed = metaById.get("wm-m0")!;
    const deps = dependencies();
    metaById.set("wm-m0", { ...reviewed, contracts: currentWm.contracts, bridgeRouteRisk: currentWmRisk.bridgeRouteRisk } as unknown as StablecoinMeta);
    const addedChains = currentWm.contracts.map((r) => r.chain).filter((c) => c !== "solana" && !(c in RAW_BY_CHAIN));
    const fetchBlockNumber = deps.fetchEvmBlockNumber.getMockImplementation()!;
    const fetchBlockHeader = deps.fetchEvmBlockHeader.getMockImplementation()!;
    const fetchMulticall = deps.fetchEvmMulticall3Aggregate3AtBlock.getMockImplementation()!;
    deps.fetchEvmBlockNumber.mockImplementation(async (chain) => addedChains.includes(chain) ? 1_000 : fetchBlockNumber(chain));
    deps.fetchEvmBlockHeader.mockImplementation(async (chain, block, options) =>
      addedChains.includes(chain) && typeof block === "number"
        ? chain === "linea" && interval === null && block < 1000 ? null
          : { number: block, timestamp: chain === "linea" ? CLOCK_SEC - (1000 - block) * (interval ?? 2) : CLOCK_SEC - 20, hash: HASH_B }
        : fetchBlockHeader(chain, block, options));
    deps.fetchEvmMulticall3Aggregate3AtBlock.mockImplementation(async (chain, calls, block) =>
      chain && addedChains.includes(chain) ? calls.map((call) => defaultWmCallResult(call, 1_000_000n)) : fetchMulticall(chain, calls, block));
    try {
      const attempt = await liveAttempt(deps);
      const headers = deps.fetchEvmBlockHeader.mock.calls.filter(([chain]) => chain === "linea");
      expect(headers[0]![1]).toBe(1000);
      expect(headers.length).toBeLessThanOrEqual(9);
      expect(new Set(headers.map(([, block]) => block)).size).toBe(headers.length);
      if (!interval) {
        if (interval === 0) expect(headers[headers.length - 1]![1]).toBe(872);
        expect(attempt).toEqual({ status: "rejected", rejectionCode: "safe-block-unavailable", failedRouteId: LINEA_ROUTE });
        expect(deps.fetchEvmMulticall3Aggregate3AtBlock.mock.calls.some(([chain]) => chain === "linea")).toBe(false);
        return;
      }
      expect(attempt.status).toBe("accepted");
      if (attempt.status !== "accepted") throw new Error("Expected complete attribution");
      expect(attempt.attribution.deployments.find(r => r.chainId === "linea")).toMatchObject({
        blockNumberOrSlot: String(1000 - Math.ceil(24 / interval)), blockTimeSec: CLOCK_SEC - Math.ceil(24 / interval) * interval,
      });
      expect(attempt.attribution.deployments.map((r) => r.routeId).sort()).toEqual(currentWm.contracts.map((r) => `${r.chain}:${r.address}`).sort());
      const totalRaw = attempt.attribution.deployments.reduce((sum, r) => sum + BigInt(r.rawSupply), 0n);
      for (const chain of addedChains) {
        // Allocation floors each raw share to SHARE_SCALE before pricing, so allow micro-USD drift.
        expect(attempt.attribution.deployments.find((r) => r.chainId === chain)!.currentSupplyUsd)
          .toBeCloseTo(AGGREGATE_SUPPLY_USD * 1_000_000 / Number(totalRaw), 6);
      }
      const validCode = deps.fetchEvmCodeAtBlock.getMockImplementation()!;
      deps.fetchEvmCodeAtBlock.mockImplementation(async (chain, address, block) =>
        chain === "monad" && address.toLowerCase() === WM_ADDR ? "0x6000" : validCode(chain, address, block));
      await expect(liveAttempt(deps)).resolves.toEqual({
        status: "rejected", rejectionCode: "deployment-identity-mismatch", failedRouteId: `monad:${WM_ADDR}`,
      });
    } finally {
      metaById.set("wm-m0", reviewed);
      vi.useRealTimers();
    }
  });

  it("captures all EVM and Solana routes atomically at reviewed identities", async () => {
    const deps = dependencies();
    const attribution = await observe(deps);
    expect(attribution).not.toBeNull();
    expect(attribution!.deployments).toHaveLength(5);
    expect(attribution!.deployments.reduce((sum, r) => sum + r.currentSupplyUsd, 0)).toBe(AGGREGATE_SUPPLY_USD);
    expect(attribution!.deployments.find((r) => r.chainId === "solana")).toMatchObject({
      programOwner: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
      controllerAddress: "mzp1q2j5Hr1QuLC3KFBCAUz5aUckT6qyuZKZ3WJnMmY",
    });
    expect(deps.fetchEvmBlockNumber).toHaveBeenCalledTimes(4);
    expect(deps.fetchSolanaObservation).toHaveBeenCalledTimes(1);
    expect(deps.fetchSolanaObservation).toHaveBeenCalledWith(expect.any(String), expect.any(String), undefined, undefined, expect.any(Map));
  });

  it("accepts a finalized Solana observation just after the fixed clock", async () => {
    const deps = dependencies();
    deps.fetchSolanaObservation.mockResolvedValue({ ...solanaObservation(), blockTimeSec: CLOCK_SEC + 5 });
    const attempt = await observeAttempt(deps);
    expect(attempt.status).toBe("accepted");
    if (attempt.status !== "accepted") throw new Error("Expected accepted wM attribution");
    expect(attempt.attribution.observedAtSec).toBe(CLOCK_SEC + 5);
  });

  it("reports an over-wide cross-chain observation envelope as skew", async () => {
    const deps = dependencies();
    const solana = solanaObservation();
    deps.fetchSolanaObservation.mockResolvedValue({ ...solana, blockTimeSec: CLOCK_SEC + 121 });
    await expect(observeAttempt(deps)).resolves.toEqual({
      status: "rejected", rejectionCode: "deployment-observation-skew", failedRouteId: solana.routeId,
    });
  });

  it("waits for the Solana-bound deficit and rewinds newer EVM peers without changing the capture clock", () =>
    withLineaSkew(CLOCK_SEC - 90, async (f, startedAtMs) => {
      const pending = liveAttempt(f.deps, { executionWindow: lineaExecutionWindow(startedAtMs), assetDeadlineMs: startedAtMs + 90_000 });
      await vi.advanceTimersByTimeAsync(40_000);
      const attempt = await pending;
      expect(Date.now() - startedAtMs).toBe(40_000);
      expect(attempt.status).toBe("accepted");
      if (attempt.status !== "accepted") throw new Error("Expected repaired wM attribution");
      expect(attempt.attribution.deployments.find(r => r.chainId === "linea")).toMatchObject({
        blockNumberOrSlot: "1004", blockTimeSec: CLOCK_SEC - 90, blockHash: HASH_B, rawSupply: "2000000",
      });
      expect(attempt.attribution.deployments.find(r => r.chainId === "ethereum")).toMatchObject({
        blockTimeSec: TIME_BY_CHAIN.ethereum, rawSupply: RAW_BY_CHAIN.ethereum!.toString(),
      });
      expect(attempt.attribution.deployments.find(r => r.chainId === "solana")).toMatchObject({ blockTimeSec: CLOCK_SEC - 9 });
      expect(attempt.attribution.captureEndedAtSec - attempt.attribution.captureStartedAtSec).toBeLessThanOrEqual(120);
    }));

  it.each(["valid", "unavailable", "identity-drift"] as const)("aligns newer EVM peers backward to the fixed Solana/Linea window: %s", (scenario) =>
    withLineaSkew(CLOCK_SEC - 154, async (f, startedAtMs) => {
      f.deps.fetchSolanaObservation.mockReset().mockResolvedValue({ ...solanaObservation(), blockTimeSec: CLOCK_SEC - 40 });
      const code = f.deps.fetchEvmCodeAtBlock.getMockImplementation()!;
      f.deps.fetchEvmCodeAtBlock.mockImplementation(async (chain, address, block) =>
        chain === "ethereum" && typeof block === "number" && block < BLOCK_BY_CHAIN.ethereum! - WM_EVM_SAFE_BLOCK_LAG_BY_CHAIN.ethereum!
          ? scenario === "unavailable" ? null : scenario === "identity-drift" ? "0x6000" : code(chain, address, block)
          : code(chain, address, block));
      const attempt = await liveAttempt(f.deps);
      expect(Date.now()).toBe(startedAtMs);
      expect(f.deps.fetchSolanaObservation).toHaveBeenCalledTimes(1);
      expect(f.deps.fetchSolanaObservation.mock.invocationCallOrder[0]).toBeLessThan(f.deps.fetchEvmBlockNumber.mock.invocationCallOrder[0]!);
      expect(f.deps.fetchEvmBlockNumber.mock.calls.filter(([chain]) => chain === "linea")).toHaveLength(1);
      if (scenario !== "valid") {
        expect(attempt).toMatchObject({ status: "rejected",
          rejectionCode: scenario === "unavailable" ? "deployment-state-unavailable" : "deployment-identity-mismatch" });
        return;
      }
      if (attempt.status !== "accepted") throw new Error("Expected backward-aligned attribution");
      expect(attempt.attribution.deployments.find(r => r.chainId === "linea")?.blockTimeSec).toBe(CLOCK_SEC - 154);
      expect(attempt.attribution.deployments.find(r => r.chainId === "solana")?.blockTimeSec).toBe(CLOCK_SEC - 40);
      expect(attempt.attribution.captureEndedAtSec - attempt.attribution.captureStartedAtSec).toBeLessThanOrEqual(120);
      expect(attempt.attribution.deployments.find(r => r.chainId === "ethereum")!.blockTimeSec).toBeLessThanOrEqual(CLOCK_SEC - 34);
    }));

  it("fails closed after its single bounded repair if Linea's safe head remains too old", () =>
    withLineaSkew(CLOCK_SEC - 154, async (f) => {
      const pending = liveAttempt(f.deps, { executionWindow: lineaExecutionWindow() });
      await vi.advanceTimersByTimeAsync(46_000);
      expect(await pending).toEqual({ status: "rejected", rejectionCode: "deployment-observation-skew", failedRouteId: LINEA_ROUTE });
    }));

  it("reserves sixty seconds of the slot by bounding the wait at 120s and refusing larger maturity deficits", () =>
    withLineaSkew(CLOCK_SEC - 90, async (f) => {
      const pending = liveAttempt(f.deps, { executionWindow: lineaExecutionWindow() });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await pending).toMatchObject({ status: "accepted" });
      const header = f.deps.fetchEvmBlockHeader.getMockImplementation()!;
      f.deps.fetchEvmBlockHeader.mockImplementation(async (chain, number, options) =>
        chain === "linea" && typeof number === "number"
          ? { number, timestamp: CLOCK_SEC - 251, hash: HASH_A }
          : header(chain, number, options));
      expect(await liveAttempt(
        { ...f.deps, fetchSolanaObservation: async () => ({ ...solanaObservation(), blockTimeSec: CLOCK_SEC - 9 }) },
        { executionWindow: lineaExecutionWindow() },
      )).toEqual({ status: "rejected", rejectionCode: "deployment-observation-window-insufficient", failedRouteId: LINEA_ROUTE });
    }, CLOCK_SEC - 236));

  it.each([
    ["remaining slot budget of 99999ms", 99_999, undefined],
    ["no remaining slot budget", undefined, undefined],
    ["asset deadline of 30000ms with slot headroom", 180_000, 30_000],
    ["asset deadline of 54999ms with slot headroom", 180_000, 54_999],
  ] as const)("refuses a repair without sleeping for %s", (_label, remainingMs, assetBudgetMs) =>
    withLineaSkew(CLOCK_SEC - 90, async (f, startedAtMs) => {
      const attempt = await liveAttempt(f.deps, {
        executionWindow: remainingMs === undefined ? undefined : lineaExecutionWindow(startedAtMs, remainingMs),
        ...(assetBudgetMs === undefined ? {} : { assetDeadlineMs: startedAtMs + assetBudgetMs }),
      });
      expect(attempt).toEqual({ status: "rejected", rejectionCode: "deployment-observation-window-insufficient", failedRouteId: LINEA_ROUTE });
      expect(Date.now()).toBe(startedAtMs);
    }));

  it("charges elapsed initial RPC work against the remaining repair budget", () =>
    withLineaSkew(CLOCK_SEC - 90, async (f, startedAtMs) => {
      const head = f.deps.fetchEvmBlockNumber.getMockImplementation()!;
      f.deps.fetchEvmBlockNumber.mockImplementation(async chain => {
        if (chain === "linea") vi.setSystemTime(startedAtMs + 20_000);
        return head(chain);
      });
      const attempt = await liveAttempt(f.deps, { executionWindow: lineaExecutionWindow(startedAtMs, 119_999) });
      expect(attempt).toMatchObject({ status: "rejected", rejectionCode: "deployment-observation-window-insufficient" });
      expect(Date.now() - startedAtMs).toBe(20_000);
    }));

  it("propagates cancellation during the maturity wait without publishing a rejection packet", () =>
    withLineaSkew(CLOCK_SEC - 90, async (f) => {
      const controller = new AbortController();
      const pending = liveAttempt(f.deps, { signal: controller.signal, executionWindow: lineaExecutionWindow() });
      const cancelled = expect(pending).rejects.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(1);
      controller.abort();
      await cancelled;
    }));

  it("walks back from a head newer than the fixed scoring clock", async () => {
    const deps = dependencies();
    const selectedBlock = (chainId: string) => BLOCK_BY_CHAIN[chainId]! - WM_EVM_SAFE_BLOCK_LAG_BY_CHAIN[chainId]! - 1;
    const readMulticall = deps.fetchEvmMulticall3Aggregate3AtBlock.getMockImplementation()!;
    deps.fetchEvmMulticall3Aggregate3AtBlock.mockImplementation(async (chainId, calls, block) =>
      chainId && block === selectedBlock(chainId) ? readMulticall(chainId, calls) : null);
    deps.fetchEvmCodeAtBlock.mockImplementation(async (chainId, address, block) =>
      chainId && block === selectedBlock(chainId) ? evmCodeAtBlock(chainId, address) : "0x6000");
    deps.fetchEvmStorageAtBlock.mockImplementation(async (chainId, _address, _slot, block) =>
      chainId && block === selectedBlock(chainId)
        ? addressWord(evmImplementationAddress(chainId)!)
        : addressWord("0x0000000000000000000000000000000000000001"));
    deps.fetchEvmBlockHeader.mockImplementation(async (chainId, blockNumber) =>
      blockNumber === "finalized" ? null : {
        number: blockNumber,
        timestamp: blockNumber === BLOCK_BY_CHAIN[chainId]! - WM_EVM_SAFE_BLOCK_LAG_BY_CHAIN[chainId]! ? CLOCK_SEC + 2 : TIME_BY_CHAIN[chainId]!,
        hash: HASH_A,
      });

    const attribution = await observe(deps);
    expect(attribution).not.toBeNull();
    for (const chainId of Object.keys(BLOCK_BY_CHAIN)) {
      const block = selectedBlock(chainId);
      expect(deps.fetchEvmBlockHeader).toHaveBeenCalledWith(chainId, block, expect.any(Object));
      expect(deps.fetchEvmMulticall3Aggregate3AtBlock).toHaveBeenCalledWith(chainId, expect.any(Array), block, expect.any(Object));
      expect(attribution!.deployments.find((r) => r.chainId === chainId)).toMatchObject({
        blockNumberOrSlot: String(block), blockTimeSec: TIME_BY_CHAIN[chainId], rawSupply: RAW_BY_CHAIN[chainId]!.toString(),
      });
    }
  });

  it("rejects without state reads when every bounded rewind header is too new", async () => {
    const deps = dependencies();
    deps.fetchEvmBlockHeader.mockImplementation(async (_chainId, block) => ({ number: block as number, timestamp: CLOCK_SEC + 1, hash: HASH_A }));
    await expect(observe(deps)).resolves.toBeNull();
    expect(deps.fetchEvmMulticall3Aggregate3AtBlock).not.toHaveBeenCalled();
    expect(deps.fetchEvmCodeAtBlock).not.toHaveBeenCalled();
    expect(deps.fetchEvmStorageAtBlock).not.toHaveBeenCalled();
  });

  it("rejects the whole packet when Plume or Solana is unavailable", async () => {
    const missingPlume = dependencies();
    missingPlume.fetchEvmCodeAtBlock.mockImplementation(async (chainId, address) => chainId === "plume" ? null : evmCodeAtBlock(chainId, address));
    await expect(observe(missingPlume)).resolves.toBeNull();

    const missingSolana = dependencies();
    missingSolana.fetchSolanaObservation.mockResolvedValue(null);
    await expect(observe(missingSolana)).resolves.toBeNull();
  });

  it("returns bounded route-specific rejection provenance", async () => {
    const unavailable = dependencies();
    unavailable.fetchEvmCodeAtBlock.mockImplementation(async (chainId, address) => chainId === "base" ? null : evmCodeAtBlock(chainId, address));
    await expect(observeAttempt(unavailable)).resolves.toEqual({
      status: "rejected", rejectionCode: "deployment-state-unavailable", failedRouteId: `base:${WM_ADDR}`,
    });
  });

  it("rejects a runtime-code or controller identity change", async () => {
    const wrongCode = dependencies();
    wrongCode.fetchEvmCodeAtBlock.mockImplementation(async (chainId, address) =>
      chainId === "base" && address.toLowerCase() !== evmImplementationAddress("base") ? "0x6000" : evmCodeAtBlock(chainId, address));
    await expect(observe(wrongCode)).resolves.toBeNull();

    const wrongController = dependencies();
    const validMulticall = wrongController.fetchEvmMulticall3Aggregate3AtBlock.getMockImplementation()!;
    wrongController.fetchEvmMulticall3Aggregate3AtBlock.mockImplementation(async (chainId, calls) => {
      const results = await validMulticall(chainId, calls);
      return results?.map((result, index) => ({
        ...result,
        returnData: chainId === "arbitrum" && calls[index]!.callData === "0x6425666b"
          ? addressWord("0x0000000000000000000000000000000000000001") : result.returnData,
      })) ?? null;
    });
    await expect(observe(wrongController)).resolves.toBeNull();
  });

  it("rejects implementation bytecode drift at the pinned block", async () => {
    const baseImplementation = evmImplementationAddress("base");
    if (!baseImplementation) throw new Error("Missing Base implementation identity");
    const drifted = dependencies();
    drifted.fetchEvmCodeAtBlock.mockImplementation(async (chainId, address) =>
      chainId === "base" && address.toLowerCase() === baseImplementation ? "0x6000" : evmCodeAtBlock(chainId, address));
    await expect(observe(drifted)).resolves.toBeNull();
    expect(drifted.fetchEvmCodeAtBlock).toHaveBeenCalledWith("base", baseImplementation, expect.any(Number), expect.any(Object));
  });

  it("rejects the retired V1 implementation on every migrated chain", async () => {
    for (const migratedChain of ["arbitrum", "base", "ethereum"]) {
      const outdated = dependencies();
      outdated.fetchEvmStorageAtBlock.mockImplementation(async (chainId) => {
        const impl = chainId === migratedChain ? "0x813b926b1d096e117721bd1eb017fba122302da0" : evmImplementationAddress(chainId);
        return impl ? addressWord(impl) : null;
      });
      await expect(observeAttempt(outdated)).resolves.toEqual({
        status: "rejected", rejectionCode: "deployment-identity-mismatch", failedRouteId: `${migratedChain}:${WM_ADDR}`,
      });
    }
  });

  function wmSolanaRoute() {
    const route = buildReviewedDeploymentRouteInventory("wm-m0")!.routes.find((c) => c.chainId === "solana")!;
    const identity = expectedWmDeploymentIdentity(route.routeId);
    if (!identity || identity.runtime !== "solana") throw new Error("Missing Solana identity");
    return { route, identity };
  }

  it("reads Solana mint and controller from one finalized context and binds its block hash", async () => {
    const { route, identity } = wmSolanaRoute();
    const rpc = makeSolanaRpc({
      slot: 434_885_841, contractAddress: route.contractAddress, controllerAddress: identity.controllerAddress,
      programOwner: identity.programOwner, controllerProgramOwner: identity.controllerProgramOwner, executable: true,
      info: () => ({ decimals: route.decimals, supply: "247794997129", mintAuthority: identity.mintAuthority }),
      blocks: () => [434_885_839, 434_885_841], blockhash: "B".repeat(44), blockTime: 1_784_881_315,
      assertParams: true, assertGetBlockParams: true,
    });
    await expect(fetchSolanaWmDeploymentObservation(route.routeId, route.contractAddress, undefined, rpc as unknown as SolanaRpcFetcher))
      .resolves.toMatchObject({
        blockNumberOrSlot: "434885841", blockTimeSec: 1_784_881_315,
        blockHash: "B".repeat(44), controllerProgramOwner: identity.controllerProgramOwner,
      });
    expect(rpc).toHaveBeenCalledTimes(3);
  });

  it("anchors a skipped Solana context slot to the latest produced finalized block", async () => {
    const { route, identity } = wmSolanaRoute();
    const contextSlot = 434_885_841, producedBlockSlot = contextSlot - 1;
    let producedBlockSlots = [contextSlot - 3, producedBlockSlot];
    const rpc = makeSolanaRpc({
      slot: contextSlot, contractAddress: route.contractAddress, controllerAddress: identity.controllerAddress,
      programOwner: identity.programOwner, controllerProgramOwner: identity.controllerProgramOwner, executable: true,
      info: () => ({ decimals: route.decimals, supply: "247794997129", mintAuthority: identity.mintAuthority }),
      blocks: () => producedBlockSlots, blockhash: "B".repeat(44), blockTime: 1_784_881_315,
    });
    const fetch = () => fetchSolanaWmDeploymentObservation(route.routeId, route.contractAddress, undefined, rpc as unknown as SolanaRpcFetcher);
    await expect(fetch()).resolves.toMatchObject({ blockNumberOrSlot: producedBlockSlot.toString(), blockTimeSec: 1_784_881_315 });
    expect(rpc).toHaveBeenNthCalledWith(3, "getBlock", [
      producedBlockSlot, { commitment: "finalized", transactionDetails: "none", rewards: false, maxSupportedTransactionVersion: 0 },
    ], undefined);
    producedBlockSlots = [contextSlot - 65];
    await expect(fetch()).resolves.toBeNull();
  });

  it("propagates cancellation instead of turning it into missing evidence", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(observeAttempt(dependencies(), { signal: controller.signal })).rejects.toThrow();
  });
});

describe("Centrifuge reviewed deployment observer", () => {
  const ASSET_ID = "jtrsy-anemoy";
  const AGGREGATE_SUPPLY_USD = 51_033_069.79770032;
  const CLOCK_SEC = 1_784_904_600;
  const REGISTRY_FINGERPRINT = "a".repeat(64);
  const EVM_CHAINS = ["ethereum", "arbitrum", "avalanche", "base", "bsc", "plume", "monad", "pharos", "xlayer", "arc"] as const;

  // Live V3.3 wards; the old Spoke has none.
  const REGISTRAR = "0x40528a15450a9347e4459cdce8fa79ef08eed4b4";
  const WARDS: Record<string, string> = { [REGISTRAR]: "0xfd45a51c54d9a5c96019a61664ad69480c52ee97" };
  const RAW_BY_CHAIN: Record<string, bigint> = {
    ethereum: 378_869_494_500_836_268_665_209n, arbitrum: 19_837_361_464_973_825_379_103n,
    avalanche: 8_837_361_464_973_825_379_103n, base: 0n, xlayer: 0n, arc: 0n,
    bsc: 4_837_361_464_973_825_379_103n, plume: 32_320_262_971_888_335_278_993_277n,
    monad: 9_837_361_464_973_825_379_103_908n, pharos: 3_419_937_985_239n,
  };
  const BLOCK_BY_CHAIN: Record<string, number> = {
    ethereum: 25_603_299, arbitrum: 487_200_000, avalanche: 73_000_000, base: 49_057_583, bsc: 52_000_000,
    plume: 83_072_568, monad: 89_944_923, pharos: 22_124_698, xlayer: 75_356_641, arc: 30_150_645,
  };
  const TIME_BY_CHAIN: Record<string, number> = {
    ethereum: CLOCK_SEC - 30, arbitrum: CLOCK_SEC - 25, avalanche: CLOCK_SEC - 15, base: CLOCK_SEC - 20, bsc: CLOCK_SEC - 10,
    plume: CLOCK_SEC - 7, monad: CLOCK_SEC - 4, pharos: CLOCK_SEC - 5, xlayer: CLOCK_SEC - 4, arc: CLOCK_SEC - 2,
  };

  const centrifugeChainRpcs = (): Map<string, ChainRpcConfig> => makeChainRpcs(["ethereum", "arbitrum", "avalanche", "base", "bsc", "xlayer", "arc"]);
  const routeForChain = (chainId: string) => buildReviewedDeploymentRouteInventory(ASSET_ID)!.routes.find(r => r.chainId === chainId)!;

  function solanaObservation(): ReviewedDeploymentSupplyObservation {
    const route = routeForChain("solana");
    const identity = expectedCentrifugeDeploymentIdentity(ASSET_ID, route.routeId);
    if (!identity || identity.runtime !== "solana") throw new Error("Missing JTRSY Solana identity");
    return {
      routeId: route.routeId, chainId: route.chainId, contractAddress: route.contractAddress,
      decimals: route.decimals, rawSupply: "0", blockNumberOrSlot: "434941163", blockTimeSec: CLOCK_SEC - 3, blockHash: "B".repeat(44),
      programOwner: identity.programOwner, mintAuthority: identity.mintAuthority,
      controllerAddress: identity.controllerAddress, controllerProgramOwner: identity.controllerProgramOwner,
    };
  }

  function dependencies() {
    return {
      sha256HexFromBytes: vi.fn((bytes: Uint8Array) => {
        const chainId = EVM_CHAINS[bytes[0]! - 1];
        const route = chainId ? routeForChain(chainId) : null;
        const identity = route ? expectedCentrifugeDeploymentIdentity(ASSET_ID, route.routeId) : null;
        return identity?.runtime === "evm" ? identity.runtimeCodeSha256 : "0".repeat(64);
      }),
      fetchEvmBlockNumber: vi.fn(async (chainId: string) => BLOCK_BY_CHAIN[chainId] ?? null),
      fetchEvmBlockHeader: vi.fn(async (chainId: string, blockNumber: number | "finalized", _options?: unknown) =>
        blockNumber === "finalized" ? null : { number: blockNumber, timestamp: TIME_BY_CHAIN[chainId]!, hash: HASH_A }),
      fetchEvmCodeAtBlock: vi.fn(async (chainId: string | undefined) => {
        const marker = EVM_CHAINS.indexOf(chainId as (typeof EVM_CHAINS)[number]);
        return marker >= 0 ? (`0x${(marker + 1).toString(16).padStart(2, "0")}` as const) : null;
      }),
      fetchEvmStorageAtBlock: vi.fn(async (_chainId: string | undefined) => `0x${"0".repeat(64)}` as const),
      fetchEvmMulticall3Aggregate3AtBlock: vi.fn(async (chainId: string | undefined, calls: readonly EvmMulticall3Call[]): Promise<EvmMulticall3Result[] | null> => {
        if (!chainId || RAW_BY_CHAIN[chainId] == null) return null;
        return calls.map(({ label, target, callData }) => ({ label, success: true, returnData: uint256(
          label === "total-supply" ? RAW_BY_CHAIN[chainId]! : label === "decimals" ? 6n
            : BigInt((WARDS[target] ?? REGISTRAR) === `0x${callData.slice(-40)}`)) }));
      }),
      fetchSolanaObservation: vi.fn(async (): Promise<ReviewedDeploymentSupplyObservation | null> => solanaObservation()),
    };
  }

  const observeAttempt = (deps = dependencies()) => observeCentrifugeReviewedDeploymentUnitPartitionAttempt({
    assetId: ASSET_ID, aggregateSupplyUsd: AGGREGATE_SUPPLY_USD,
    registryFingerprint: REGISTRY_FINGERPRINT, scoringClockSec: CLOCK_SEC, chainRpcs: centrifugeChainRpcs(),
  }, deps);
  const observe = async (deps = dependencies()) => {
    const attempt = await observeAttempt(deps);
    return attempt.status === "accepted" ? attempt.attribution : null;
  };

  const metaById = WORKER_ACTIVE_META_BY_ID as unknown as Map<string, StablecoinMeta>;
  const historical = metaById.get(ASSET_ID)!;
  beforeEach(() => metaById.set(ASSET_ID, {
    ...historical, contracts: currentJtrsyCoin.contracts, bridgeRouteRisk: structuredClone(currentJtrsyRisk.bridgeRouteRisk),
  } as unknown as StablecoinMeta));
  afterEach(() => metaById.set(ASSET_ID, historical));

  it.each(["0", "1", null])("admits an unreviewed Solana route only at observed zero within the current inventory (%s)", async (rawSupply) => {
    const reviewed = metaById.get(ASSET_ID)!;
    metaById.set(ASSET_ID, {
      ...reviewed,
      bridgeRouteRisk: {
        ...reviewed.bridgeRouteRisk!,
        routes: reviewed.bridgeRouteRisk!.routes!.map(r => r.destinationChain === "solana"
          ? { ...r, reviewDisposition: "unresolved", issuanceModel: "unknown", semantics: "unknown" } : r),
      },
    });
    try {
      const deps = dependencies();
      deps.fetchSolanaObservation.mockResolvedValue(rawSupply === null ? null : { ...solanaObservation(), rawSupply });
      const attempt = await observeAttempt(deps);
      if (rawSupply === "0") expect(attempt.status).toBe("accepted");
      else expect(attempt).toEqual({
        status: "rejected",
        rejectionCode: rawSupply === null ? "deployment-state-unavailable" : "packet-reconciliation-failed",
        failedRouteId: rawSupply === null ? routeForChain("solana").routeId : null,
      });
    } finally {
      metaById.set(ASSET_ID, reviewed);
    }
  });

  it("accepts the current JTRSY packet with positive Pharos supply on its reviewed provider route", async () => {
    const pharos = routeForChain("pharos");
    const review = metaById.get(ASSET_ID)!.bridgeRouteRisk!.routes!.find(r => r.id === pharos.routeId)!;
    expect(review).toMatchObject({
      reviewDisposition: "reviewed", semantics: "burn-mint", issuanceModel: "bridge-representation",
      routeClass: "third-party", providerKeys: ["layerzero", "chainlink-ccip"], controllerChain: "pharos",
    });
    expect(review.rail).toBeUndefined();
    const attempt = await observeAttempt();
    expect(attempt.status).toBe("accepted");
    if (attempt.status !== "accepted") throw new Error("Expected complete JTRSY attribution");
    expect(attempt.attribution.deployments.find(r => r.chainId === "pharos")).toMatchObject({ rawSupply: RAW_BY_CHAIN.pharos!.toString() });
    expect(reviewedDeploymentAttributionValidationError({
      assetId: ASSET_ID, attribution: attempt.attribution, aggregateSupplyUsd: AGGREGATE_SUPPLY_USD,
      registryFingerprint: REGISTRY_FINGERPRINT, clockSec: CLOCK_SEC,
    })).toBeNull();
  });

  it("finishes finalized Solana first and rewinds newer EVM pins into its actual clock window", async () => {
    const deps = dependencies(), solanaTime = CLOCK_SEC - 240;
    deps.fetchSolanaObservation.mockResolvedValue({ ...solanaObservation(), blockTimeSec: solanaTime });
    deps.fetchEvmBlockNumber.mockImplementation(async chainId => {
      expect(deps.fetchSolanaObservation).toHaveBeenCalledTimes(1);
      return BLOCK_BY_CHAIN[chainId] ?? null;
    });
    deps.fetchEvmBlockHeader.mockImplementation(async (chainId, number) => {
      if (number === "finalized") return null;
      const identity = expectedCentrifugeDeploymentIdentity(ASSET_ID, routeForChain(chainId).routeId);
      if (!identity || identity.runtime !== "evm") throw new Error("fixture");
      return { number, timestamp: CLOCK_SEC - 30 - (BLOCK_BY_CHAIN[chainId]! - identity.safeBlockLag - number) * 12, hash: HASH_A };
    });
    const result = await observe(deps);
    expect(result).not.toBeNull();
    expect(result!.deployments.find(r => r.chainId === "solana")).toMatchObject({ rawSupply: "0", blockTimeSec: solanaTime });
    const times = result!.deployments.map(r => r.blockTimeSec);
    expect(Math.max(...times) - Math.min(...times)).toBeLessThanOrEqual(120);
  });

  it("rejects when the safe EVM head is older than the non-rewindable Solana interval", async () => {
    const deps = dependencies();
    deps.fetchEvmBlockHeader.mockImplementation(async (_chain, number) => number === "finalized" ? null : { number, timestamp: CLOCK_SEC - 400, hash: HASH_A });
    expect(await observe(deps)).toBeNull();
    expect(deps.fetchEvmMulticall3Aggregate3AtBlock).not.toHaveBeenCalled();
  });

  it("captures the complete EVM and Solana burn/mint inventory atomically", async () => {
    const attribution = await observe();
    expect(attribution).not.toBeNull();
    expect(attribution!.deployments).toHaveLength(currentJtrsyCoin.contracts.filter(({ chain }) => chain !== "stellar").length);
    expect(attribution!.deployments.reduce((sum, r) => sum + r.currentSupplyUsd, 0)).toBe(AGGREGATE_SUPPLY_USD);
    expect(attribution!.deployments.filter((r) => r.rawSupply === "0"))
      .toEqual(["arc", "base", "solana", "xlayer"].map(chainId => expect.objectContaining({ chainId, currentSupplyUsd: 0 })));
  });

  it.each([
    ["registrar-ward", "monad", "deployment-state-invalid"], ["spoke-ward", "monad", "deployment-state-invalid"],
    ["solana", "solana", "deployment-state-unavailable"],
  ])("rejects the whole packet without %s", async (label, failed, rejectionCode) => {
    const deps = dependencies(), read = deps.fetchEvmMulticall3Aggregate3AtBlock.getMockImplementation()!;
    if (label === "solana") deps.fetchSolanaObservation.mockResolvedValue(null);
    deps.fetchEvmMulticall3Aggregate3AtBlock.mockImplementation(async (chainId, calls) =>
      (await read(chainId, calls))!.map(r => chainId === failed && r.label === label ? { ...r, returnData: uint256(0n) } : r));
    expect(await observeAttempt(deps)).toEqual({ status: "rejected", rejectionCode, failedRouteId: routeForChain(failed).routeId });
  });

  it("fails closed if a supposedly immutable share token becomes a proxy", async () => {
    const proxyDrift = dependencies();
    proxyDrift.fetchEvmStorageAtBlock.mockImplementation(async (chainId) =>
      chainId === "base" ? (`0x${"1".padStart(64, "0")}` as const) : (`0x${"0".repeat(64)}` as const));
    await expect(observeAttempt(proxyDrift)).resolves.toEqual({
      status: "rejected", rejectionCode: "deployment-state-invalid", failedRouteId: routeForChain("base").routeId,
    });
  });

  it.each(["jtrsy-anemoy"])("reads the rotated Token-2022 authority for %s and rejects its predecessor", async (assetId) => {
    const route = buildReviewedDeploymentRouteInventory(assetId)!.routes.find(r => r.chainId === "solana")!;
    const identity = expectedCentrifugeDeploymentIdentity(assetId, route.routeId);
    if (!identity || identity.runtime !== "solana") throw new Error("Missing JTRSY Solana identity");
    const authority = "BUo4FKP1hSAZ1zcNGzJHTS1V9zcQM8fzUFpYj1NboRK4";
    expect(identity).toMatchObject({
      mintAuthority: authority, controllerAddress: authority,
      programOwner: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", controllerProgramOwner: "11111111111111111111111111111111",
    });
    let observedAuthority = authority;
    const rpc = makeSolanaRpc({
      slot: 465_239_190, contractAddress: route.contractAddress, controllerAddress: identity.controllerAddress,
      programOwner: identity.programOwner, controllerProgramOwner: identity.controllerProgramOwner, executable: false,
      info: () => ({ decimals: 6, supply: "0", mintAuthority: observedAuthority, freezeAuthority: observedAuthority }),
      blocks: () => [465_239_190], blockhash: "8CyVUSfa6dgiAgAFNQY261sEMYrCSktpSfdsq1UwbMAD", blockTime: 1_793_781_842,
      assertParams: true,
    });
    const fetch = () => fetchSolanaCentrifugeDeploymentObservation(
      assetId, route.routeId, route.contractAddress, undefined, rpc as unknown as CentrifugeSolanaRpcFetcher,
    );
    await expect(fetch()).resolves.toMatchObject({
      rawSupply: "0", blockNumberOrSlot: "465239190", blockTimeSec: 1_793_781_842, decimals: 6,
      programOwner: identity.programOwner, mintAuthority: identity.mintAuthority, controllerProgramOwner: identity.controllerProgramOwner,
    });
    observedAuthority = "3JiU6sJt94WcD6r7EFTUnJo6By9DJ9WJxovRGfY9oseb";
    await expect(fetch()).resolves.toBeNull();
  });
});
