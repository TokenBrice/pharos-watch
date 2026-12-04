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
const CAPTURE = { aggregateSupplyUsd: AGGREGATE_SUPPLY_USD,
  registryFingerprint: REGISTRY_FINGERPRINT, scoringClockSec: CLOCK_SEC };

const RAW_BY_CHAIN: Record<string, bigint> = {
  ethereum: 86_712_798_085_682n,
  arbitrum: 88_459_935_972n,
  base: 70_802_728_527n,
  plume: 1n,
};

const BLOCK_BY_CHAIN: Record<string, number> = {
  ethereum: 25_601_369,
  arbitrum: 487_159_819,
  base: 49_045_990,
  plume: 83_016_829,
};

const TIME_BY_CHAIN: Record<string, number> = {
  ethereum: 1_784_881_319,
  arbitrum: 1_784_881_326,
  base: 1_784_881_327,
  plume: 1_784_881_328,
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
  hyperevm: PLUME_CODE,
  soneium: SONEIUM_CODE,
  plasma: SONEIUM_CODE,
  citrea: CITREA_CODE,
  monad: MONAD_CODE,
  optimism: ARB_CODE,
  rise: MONAD_CODE,
  "0g": CITREA_CODE,
  sei: p2("e1cbe403e20e4c776b478e20c3cf0c0f4e0d8edd9a9362ecf33dc129e0368f6c"),
  fluent: MONAD_CODE,
};


function evmImplementationAddress(chainId: string | undefined): string | null {
  if (!chainId) return null;
  const identity = expectedWmDeploymentIdentity(
    `${chainId}:0x437cc33344a0b27a429f795ff6b469c72698b291`,
  );
  return identity?.runtime === "evm" ? identity.implementationAddress : null;
}

function evmCodeAtBlock(
  chainId: string | undefined,
  address: string,
): `0x${string}` | null {
  if (!chainId) return null;
  const routeIdentity = expectedWmDeploymentIdentity(
    `${chainId}:0x437cc33344a0b27a429f795ff6b469c72698b291`,
  );
  if (
    routeIdentity?.runtime === "evm" &&
    address.toLowerCase() === routeIdentity.implementationAddress
  ) {
    const marker = Object.keys(RUNTIME_CODE_BY_CHAIN).indexOf(chainId) + 1;
    return marker > 0
      ? (`0x${marker.toString(16).padStart(2, "0")}` as const)
      : null;
  }
  return RUNTIME_CODE_BY_CHAIN[chainId] ?? null;
}

function solanaObservation(): ReviewedDeploymentSupplyObservation {
  const observation = makeWmDeploymentObservations({ clockSec: CLOCK_SEC })
    .find((candidate) => candidate.chainId === "solana");
  if (!observation) throw new Error("Missing Solana observation");
  return { ...observation, blockNumberOrSlot: "434885841" };
}

function dependencies() {
  return {
    sha256HexFromBytes: vi.fn((bytes: Uint8Array) => {
      if (bytes.length === 1) {
        const chainId = Object.keys(RUNTIME_CODE_BY_CHAIN)[bytes[0]! - 1];
        if (chainId) {
          const identity = expectedWmDeploymentIdentity(
            `${chainId}:0x437cc33344a0b27a429f795ff6b469c72698b291`,
          );
          if (identity?.runtime === "evm") {
            return identity.implementationCodeSha256;
          }
        }
      }
      return sha256HexFromBytes(bytes);
    }),
    fetchEvmBlockNumber: vi.fn(async (chainId: string) => BLOCK_BY_CHAIN[chainId] ?? null),
    fetchEvmBlockHeader: vi.fn(
      async (chainId: string, blockNumber: number | "finalized", _options?: unknown) =>
        blockNumber === "finalized"
          ? null
          : {
              number: blockNumber,
              timestamp: TIME_BY_CHAIN[chainId]! - Math.max(0, BLOCK_BY_CHAIN[chainId]! - WM_EVM_SAFE_BLOCK_LAG_BY_CHAIN[chainId]! - blockNumber),
              hash: `0x${"a".repeat(64)}` as const,
            },
    ),
    fetchEvmCodeAtBlock: vi.fn(
      async (chainId: string | undefined, address: string, _blockNumber?: number | "latest") =>
        evmCodeAtBlock(chainId, address),
    ),
    fetchEvmStorageAtBlock: vi.fn(async (chainId: string | undefined, _address?: string, _slot?: string, _blockNumber?: number | "latest") => {
      const implementationAddress = evmImplementationAddress(chainId);
      return implementationAddress ? addressWord(implementationAddress) : null;
    }),
    fetchEvmMulticall3Aggregate3AtBlock: vi.fn(
      async (
        chainId: string | undefined,
        calls: readonly EvmMulticall3Call[],
        _blockNumber?: number | "latest",
      ): Promise<EvmMulticall3Result[] | null> => {
        if (!chainId) return null;
        const token = "0x437cc33344a0b27a429f795ff6b469c72698b291";
        const underlying = "0x866a2bf4e572cbcf37d5071a7a58503bfb36be1b";
        const controller = chainId === "ethereum"
          ? "0xf7f9638cb444d65e5a40bf5ff98ebe4ff319f04e"
          : chainId === "plume"
            ? "0x36f586a30502ae3afb555b8aa4dcc05d233c2ece"
            : "0xd925c84b55e4e44a53749ff5f2a5a13f63d128fd";
        const values: Record<string, `0x${string}`> = {
          [`${token}:0x18160ddd`]: uint256(RAW_BY_CHAIN[chainId]!),
          [`${token}:0x313ce567`]: uint256(6n),
          [`${token}:0xc3b6f939`]: addressWord(underlying),
          [`${underlying}:${chainId === "ethereum" ? "0x48545a3c" : "0x6425666b"}`]: addressWord(controller),
        };
        return calls.map((call) => {
          const value = values[`${call.target.toLowerCase()}:${call.callData}`];
          if (!value) throw new Error("Unexpected wM request");
          return { label: call.label, success: true, returnData: value };
        });
      },
    ),
    fetchSolanaObservation: vi.fn(
      async (): Promise<ReviewedDeploymentSupplyObservation | null> => solanaObservation(),
    ),
  };
}

async function observe(overrides: ReturnType<typeof dependencies> = dependencies()) {
  const attempt = await observeWmReviewedDeploymentUnitPartitionAttempt(
    {
      ...CAPTURE,
      chainRpcs: chainRpcs(["ethereum", "arbitrum", "base"]),
    },
    overrides,
  );
  return attempt.status === "accepted" ? attempt.attribution : null;
}

function liveCapture() {
  return { ...CAPTURE, chainRpcs: chainRpcs(Object.keys(RUNTIME_CODE_BY_CHAIN)) };
}

function lineaExecutionWindow() {
  return { slotStartedAtSec: Math.floor(Date.now() / 1_000), deadlineMs: Date.now() + 180_000, minimumRemainingMs: 60_000 };
}

function lineaSkewFixture(repairedTimeSec: number, initialTimeSec = CLOCK_SEC - 154) {
  const metaById = WORKER_ACTIVE_META_BY_ID as unknown as Map<string, StablecoinMeta>;
  const reviewed = metaById.get("wm-m0")!;
  const extraChains = ["linea", "monad"];
  metaById.set("wm-m0", { ...reviewed,
    contracts: [...reviewed.contracts!, ...currentWm.contracts.filter(row => extraChains.includes(row.chain))],
    bridgeRouteRisk: { ...reviewed.bridgeRouteRisk!,
      routes: [...reviewed.bridgeRouteRisk!.routes!, ...currentWmRisk.bridgeRouteRisk.routes.filter(row => extraChains.includes(row.destinationChain))] },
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
          hash: `0x${(chain === "linea" && lineaReads > 1 ? "b" : "a").repeat(64)}` as const }
      : originalHeader(chain, number, options));
  deps.fetchEvmMulticall3Aggregate3AtBlock.mockImplementation(async (chain, calls, block) =>
    chain && extraChains.includes(chain)
      ? calls.map(call => ({ label: call.label, success: true,
          returnData: call.label === "total-supply" ? uint256(chain === "linea" && lineaReads > 1 ? 2_000_000n : 1_000_000n)
            : call.label === "decimals" ? uint256(6n)
              : addressWord(call.label === "m-token" ? "0x866a2bf4e572cbcf37d5071a7a58503bfb36be1b" : "0xd925c84b55e4e44a53749ff5f2a5a13f63d128fd") }))
      : originalCalls(chain, calls, block));
  deps.fetchSolanaObservation.mockResolvedValueOnce({ ...solanaObservation(), blockTimeSec: CLOCK_SEC - 9 }).mockResolvedValue(null);
  return { metaById, reviewed, deps };
}

describe("wM reviewed deployment observer", () => {
  it.each([2, 19, 0, null])("captures every deployment with %ss Linea blocks (null = unreadable header)", async interval => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(CLOCK_SEC * 1_000);
    const metaById = WORKER_ACTIVE_META_BY_ID as unknown as Map<string, StablecoinMeta>;
    const reviewed = metaById.get("wm-m0")!;
    const deps = dependencies();
    metaById.set("wm-m0", {
      ...reviewed,
      contracts: currentWm.contracts,
      bridgeRouteRisk: currentWmRisk.bridgeRouteRisk,
    } as unknown as StablecoinMeta);
    const addedChains = currentWm.contracts.map((route) => route.chain)
      .filter((chain) => chain !== "solana" && !(chain in RAW_BY_CHAIN));
    const fetchBlockNumber = deps.fetchEvmBlockNumber.getMockImplementation()!;
    const fetchBlockHeader = deps.fetchEvmBlockHeader.getMockImplementation()!;
    const fetchMulticall = deps.fetchEvmMulticall3Aggregate3AtBlock.getMockImplementation()!;
    deps.fetchEvmBlockNumber.mockImplementation(async (chain) =>
      addedChains.includes(chain) ? 1_000 : fetchBlockNumber(chain),
    );
    deps.fetchEvmBlockHeader.mockImplementation(async (chain, block, options) =>
      addedChains.includes(chain) && typeof block === "number"
        ? chain === "linea" && interval === null && block < 1000 ? null
          : { number: block, timestamp: chain === "linea" ? CLOCK_SEC - (1000 - block) * (interval ?? 2) : CLOCK_SEC - 20,
              hash: `0x${"b".repeat(64)}` as const }
        : fetchBlockHeader(chain, block, options),
    );
    deps.fetchEvmMulticall3Aggregate3AtBlock.mockImplementation(async (chain, calls, block) =>
      chain && addedChains.includes(chain)
        ? calls.map((call) => ({
            label: call.label,
            success: true,
            returnData: call.label === "total-supply" ? uint256(1_000_000n)
              : call.label === "decimals" ? uint256(6n)
                : addressWord(call.label === "m-token"
                  ? "0x866a2bf4e572cbcf37d5071a7a58503bfb36be1b"
                  : "0xd925c84b55e4e44a53749ff5f2a5a13f63d128fd"),
          }))
        : fetchMulticall(chain, calls, block),
    );
    try {
      const attempt = await observeWmReviewedDeploymentUnitPartitionAttempt({
        ...CAPTURE,
        chainRpcs: chainRpcs(Object.keys(RUNTIME_CODE_BY_CHAIN)),
      }, deps);
      const headers = deps.fetchEvmBlockHeader.mock.calls.filter(([chain]) => chain === "linea");
      expect(headers[0]![1]).toBe(1000);
      expect(headers.length).toBeLessThanOrEqual(9);
      expect(new Set(headers.map(([, block]) => block)).size).toBe(headers.length);
      if (!interval) {
        if (interval === 0) expect(headers[headers.length - 1]![1]).toBe(872);
        expect(attempt).toEqual({ status: "rejected", rejectionCode: "safe-block-unavailable",
          failedRouteId: "linea:0x437cc33344a0b27a429f795ff6b469c72698b291" });
        expect(deps.fetchEvmMulticall3Aggregate3AtBlock.mock.calls.some(([chain]) => chain === "linea")).toBe(false);
        return;
      }
      expect(attempt.status).toBe("accepted");
      if (attempt.status !== "accepted") throw new Error("Expected complete attribution");
      expect(attempt.attribution.deployments.find(row => row.chainId === "linea")).toMatchObject({
        blockNumberOrSlot: String(1000 - Math.ceil(24 / interval)), blockTimeSec: CLOCK_SEC - Math.ceil(24 / interval) * interval,
      });
      expect(attempt.attribution.deployments.map((row) => row.routeId).sort()).toEqual(
        currentWm.contracts.map((route) => `${route.chain}:${route.address}`).sort(),
      );
      const totalRaw = attempt.attribution.deployments.reduce(
        (sum, row) => sum + BigInt(row.rawSupply), 0n,
      );
      for (const chain of addedChains) {
        const deployment = attempt.attribution.deployments.find((row) => row.chainId === chain)!;
        // Allocation floors each raw share to SHARE_SCALE before pricing, so allow micro-USD drift.
        expect(deployment.currentSupplyUsd).toBeCloseTo(
          AGGREGATE_SUPPLY_USD * 1_000_000 / Number(totalRaw),
          6,
        );
      }
      const validCode = deps.fetchEvmCodeAtBlock.getMockImplementation()!;
      deps.fetchEvmCodeAtBlock.mockImplementation(async (chain, address, block) =>
        chain === "monad" && address.toLowerCase() === "0x437cc33344a0b27a429f795ff6b469c72698b291"
          ? "0x6000"
          : validCode(chain, address, block),
      );
      await expect(observeWmReviewedDeploymentUnitPartitionAttempt({
        ...CAPTURE,
        chainRpcs: chainRpcs(Object.keys(RUNTIME_CODE_BY_CHAIN)),
      }, deps)).resolves.toEqual({
        status: "rejected",
        rejectionCode: "deployment-identity-mismatch",
        failedRouteId: "monad:0x437cc33344a0b27a429f795ff6b469c72698b291",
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
    expect(attribution!.deployments.reduce((sum, row) => sum + row.currentSupplyUsd, 0)).toBe(
      AGGREGATE_SUPPLY_USD,
    );
    expect(attribution!.deployments.find((row) => row.chainId === "solana")).toMatchObject({
      programOwner: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
      controllerAddress: "mzp1q2j5Hr1QuLC3KFBCAUz5aUckT6qyuZKZ3WJnMmY",
    });
    expect(deps.fetchEvmBlockNumber).toHaveBeenCalledTimes(4);
    expect(deps.fetchSolanaObservation).toHaveBeenCalledTimes(1);
    expect(deps.fetchSolanaObservation).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      undefined,
      undefined,
      expect.any(Map),
    );
  });

  it("accepts a finalized Solana observation just after the fixed clock", async () => {
    const deps = dependencies();
    deps.fetchSolanaObservation.mockResolvedValue({
      ...solanaObservation(),
      blockTimeSec: CLOCK_SEC + 5,
    });

    const attempt = await observeWmReviewedDeploymentUnitPartitionAttempt(
      {
        ...CAPTURE,
        chainRpcs: chainRpcs(["ethereum", "arbitrum", "base"]),
      },
      deps,
    );

    expect(attempt.status).toBe("accepted");
    if (attempt.status !== "accepted") throw new Error("Expected accepted wM attribution");
    expect(attempt.attribution.observedAtSec).toBe(CLOCK_SEC + 5);
  });

  it("reports an over-wide cross-chain observation envelope as skew", async () => {
    const deps = dependencies();
    const solana = solanaObservation();
    deps.fetchSolanaObservation.mockResolvedValue({
      ...solana,
      blockTimeSec: CLOCK_SEC + 121,
    });

    await expect(
      observeWmReviewedDeploymentUnitPartitionAttempt(
        {
          ...CAPTURE,
          chainRpcs: chainRpcs(["ethereum", "arbitrum", "base"]),
        },
        deps,
      ),
    ).resolves.toEqual({
      status: "rejected",
      rejectionCode: "deployment-observation-skew",
      failedRouteId: solana.routeId,
    });
  });

  it("waits for the Solana-bound deficit and rewinds newer EVM peers without changing the capture clock", async () => {
    vi.useFakeTimers();
    const f = lineaSkewFixture(CLOCK_SEC - 90), startedAtMs = Date.now();
    try {
      const pending = observeWmReviewedDeploymentUnitPartitionAttempt({
        ...liveCapture(),
        executionWindow: { slotStartedAtSec: Math.floor(startedAtMs / 1_000), deadlineMs: startedAtMs + 180_000, minimumRemainingMs: 60_000 },
        assetDeadlineMs: startedAtMs + 90_000,
      }, f.deps);
      await vi.advanceTimersByTimeAsync(40_000);
      const attempt = await pending;
      expect(Date.now() - startedAtMs).toBe(40_000);
      expect(attempt.status).toBe("accepted");
      if (attempt.status !== "accepted") throw new Error("Expected repaired wM attribution");
      expect(attempt.attribution.deployments.find(row => row.chainId === "linea")).toMatchObject({
        blockNumberOrSlot: "1004", blockTimeSec: CLOCK_SEC - 90, blockHash: `0x${"b".repeat(64)}`, rawSupply: "2000000",
      });
      expect(attempt.attribution.deployments.find(row => row.chainId === "ethereum")).toMatchObject({
        blockTimeSec: TIME_BY_CHAIN.ethereum, rawSupply: RAW_BY_CHAIN.ethereum!.toString(),
      });
      expect(attempt.attribution.deployments.find(row => row.chainId === "solana")).toMatchObject({ blockTimeSec: CLOCK_SEC - 9 });
      expect(attempt.attribution.captureEndedAtSec - attempt.attribution.captureStartedAtSec).toBeLessThanOrEqual(120);
    } finally {
      f.metaById.set("wm-m0", f.reviewed);
      vi.useRealTimers();
    }
  });

  it.each(["valid", "unavailable", "identity-drift"] as const)("aligns newer EVM peers backward to the fixed Solana/Linea window: %s", async scenario => {
    vi.useFakeTimers();
    const f = lineaSkewFixture(CLOCK_SEC - 154), startedAtMs = Date.now();
    f.deps.fetchSolanaObservation.mockReset().mockResolvedValue({ ...solanaObservation(), blockTimeSec: CLOCK_SEC - 40 });
    const code = f.deps.fetchEvmCodeAtBlock.getMockImplementation()!;
    f.deps.fetchEvmCodeAtBlock.mockImplementation(async (chain, address, block) =>
      chain === "ethereum" && typeof block === "number" && block < BLOCK_BY_CHAIN.ethereum! - WM_EVM_SAFE_BLOCK_LAG_BY_CHAIN.ethereum!
        ? scenario === "unavailable" ? null : scenario === "identity-drift" ? "0x6000" : code(chain, address, block)
        : code(chain, address, block));
    try {
      const attempt = await observeWmReviewedDeploymentUnitPartitionAttempt({
        ...liveCapture(),
      }, f.deps);
      expect(Date.now()).toBe(startedAtMs);
      expect(f.deps.fetchSolanaObservation).toHaveBeenCalledTimes(1);
      expect(f.deps.fetchSolanaObservation.mock.invocationCallOrder[0])
        .toBeLessThan(f.deps.fetchEvmBlockNumber.mock.invocationCallOrder[0]!);
      expect(f.deps.fetchEvmBlockNumber.mock.calls.filter(([chain]) => chain === "linea")).toHaveLength(1);
      if (scenario !== "valid") {
        expect(attempt).toMatchObject({ status: "rejected",
          rejectionCode: scenario === "unavailable" ? "deployment-state-unavailable" : "deployment-identity-mismatch" });
        return;
      }
      if (attempt.status !== "accepted") throw new Error("Expected backward-aligned attribution");
      expect(attempt.attribution.deployments.find(row => row.chainId === "linea")?.blockTimeSec).toBe(CLOCK_SEC - 154);
      expect(attempt.attribution.deployments.find(row => row.chainId === "solana")?.blockTimeSec).toBe(CLOCK_SEC - 40);
      expect(attempt.attribution.captureEndedAtSec - attempt.attribution.captureStartedAtSec).toBeLessThanOrEqual(120);
      expect(attempt.attribution.deployments.find(row => row.chainId === "ethereum")!.blockTimeSec).toBeLessThanOrEqual(CLOCK_SEC - 34);
    } finally {
      f.metaById.set("wm-m0", f.reviewed);
      vi.useRealTimers();
    }
  });

  it("fails closed after its single bounded repair if Linea's safe head remains too old", async () => {
    vi.useFakeTimers();
    const f = lineaSkewFixture(CLOCK_SEC - 154);
    try {
      const pending = observeWmReviewedDeploymentUnitPartitionAttempt({
        ...liveCapture(),
        executionWindow: lineaExecutionWindow(),
      }, f.deps);
      await vi.advanceTimersByTimeAsync(46_000);
      expect(await pending).toEqual({ status: "rejected", rejectionCode: "deployment-observation-skew",
        failedRouteId: "linea:0x437cc33344a0b27a429f795ff6b469c72698b291" });
    } finally {
      f.metaById.set("wm-m0", f.reviewed);
      vi.useRealTimers();
    }
  });

  it("reserves sixty seconds of the slot by bounding the wait at 120s and refusing larger maturity deficits", async () => {
    vi.useFakeTimers();
    const f = lineaSkewFixture(CLOCK_SEC - 90, CLOCK_SEC - 236);
    try {
      const pending = observeWmReviewedDeploymentUnitPartitionAttempt({
        ...liveCapture(),
        executionWindow: lineaExecutionWindow(),
      }, f.deps);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await pending).toMatchObject({ status: "accepted" });
      const header = f.deps.fetchEvmBlockHeader.getMockImplementation()!;
      f.deps.fetchEvmBlockHeader.mockImplementation(async (chain, number, options) =>
        chain === "linea" && typeof number === "number"
          ? { number, timestamp: CLOCK_SEC - 251, hash: `0x${"a".repeat(64)}` as const }
          : header(chain, number, options));
      expect(await observeWmReviewedDeploymentUnitPartitionAttempt({
        ...liveCapture(),
        executionWindow: lineaExecutionWindow(),
      }, { ...f.deps, fetchSolanaObservation: async () => ({ ...solanaObservation(), blockTimeSec: CLOCK_SEC - 9 }) }))
        .toEqual({ status: "rejected", rejectionCode: "deployment-observation-window-insufficient",
          failedRouteId: "linea:0x437cc33344a0b27a429f795ff6b469c72698b291" });
    } finally {
      f.metaById.set("wm-m0", f.reviewed);
      vi.useRealTimers();
    }
  });


  it.each([
    ["remaining slot budget of 99999ms", 99_999, undefined],
    ["no remaining slot budget", undefined, undefined],
    ["asset deadline of 30000ms with slot headroom", 180_000, 30_000],
    ["asset deadline of 54999ms with slot headroom", 180_000, 54_999],
  ] as const)("refuses a repair without sleeping for %s", async (_label, remainingMs, assetBudgetMs) => {
    vi.useFakeTimers();
    const f = lineaSkewFixture(CLOCK_SEC - 90), startedAtMs = Date.now();
    try {
      const attempt = await observeWmReviewedDeploymentUnitPartitionAttempt({
        ...liveCapture(),
        executionWindow: remainingMs === undefined ? undefined :
          { slotStartedAtSec: Math.floor(startedAtMs / 1_000), deadlineMs: startedAtMs + remainingMs, minimumRemainingMs: 60_000 },
        ...(assetBudgetMs === undefined ? {} : { assetDeadlineMs: startedAtMs + assetBudgetMs }),
      }, f.deps);
      expect(attempt).toEqual({ status: "rejected", rejectionCode: "deployment-observation-window-insufficient",
        failedRouteId: "linea:0x437cc33344a0b27a429f795ff6b469c72698b291" });
      expect(Date.now()).toBe(startedAtMs);
    } finally {
      f.metaById.set("wm-m0", f.reviewed);
      vi.useRealTimers();
    }
  });

  it("charges elapsed initial RPC work against the remaining repair budget", async () => {
    vi.useFakeTimers();
    const f = lineaSkewFixture(CLOCK_SEC - 90), startedAtMs = Date.now();
    const head = f.deps.fetchEvmBlockNumber.getMockImplementation()!;
    f.deps.fetchEvmBlockNumber.mockImplementation(async chain => {
      if (chain === "linea") vi.setSystemTime(startedAtMs + 20_000);
      return head(chain);
    });
    try {
      const attempt = await observeWmReviewedDeploymentUnitPartitionAttempt({
        ...liveCapture(),
        executionWindow: { slotStartedAtSec: Math.floor(startedAtMs / 1_000), deadlineMs: startedAtMs + 119_999, minimumRemainingMs: 60_000 },
      }, f.deps);
      expect(attempt).toMatchObject({ status: "rejected", rejectionCode: "deployment-observation-window-insufficient" });
      expect(Date.now() - startedAtMs).toBe(20_000);
    } finally {
      f.metaById.set("wm-m0", f.reviewed);
      vi.useRealTimers();
    }
  });

  it("propagates cancellation during the maturity wait without publishing a rejection packet", async () => {
    vi.useFakeTimers();
    const f = lineaSkewFixture(CLOCK_SEC - 90), controller = new AbortController();
    try {
      const pending = observeWmReviewedDeploymentUnitPartitionAttempt({
        ...liveCapture(), signal: controller.signal,
        executionWindow: lineaExecutionWindow(),
      }, f.deps);
      const cancelled = expect(pending).rejects.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(1);
      controller.abort();
      await cancelled;
    } finally {
      f.metaById.set("wm-m0", f.reviewed);
      vi.useRealTimers();
    }
  });

  it("walks back from a head newer than the fixed scoring clock", async () => {
    const deps = dependencies();
    const selectedBlock = (chainId: string) =>
      BLOCK_BY_CHAIN[chainId]! - WM_EVM_SAFE_BLOCK_LAG_BY_CHAIN[chainId]! - 1;
    const readMulticall = deps.fetchEvmMulticall3Aggregate3AtBlock.getMockImplementation()!;
    deps.fetchEvmMulticall3Aggregate3AtBlock.mockImplementation(async (chainId, calls, block) =>
      chainId && block === selectedBlock(chainId) ? readMulticall(chainId, calls) : null,
    );
    deps.fetchEvmCodeAtBlock.mockImplementation(async (chainId, address, block) =>
      chainId && block === selectedBlock(chainId) ? evmCodeAtBlock(chainId, address) : "0x6000",
    );
    deps.fetchEvmStorageAtBlock.mockImplementation(async (chainId, _address, _slot, block) =>
      chainId && block === selectedBlock(chainId)
        ? addressWord(evmImplementationAddress(chainId)!)
        : addressWord("0x0000000000000000000000000000000000000001"),
    );
    deps.fetchEvmBlockHeader.mockImplementation(async (chainId, blockNumber) =>
      blockNumber === "finalized"
        ? null
        : {
            number: blockNumber,
            timestamp: blockNumber === BLOCK_BY_CHAIN[chainId]! - WM_EVM_SAFE_BLOCK_LAG_BY_CHAIN[chainId]!
              ? CLOCK_SEC + 2
              : TIME_BY_CHAIN[chainId]!,
            hash: `0x${"a".repeat(64)}` as const,
          },
    );

    const attribution = await observe(deps);

    expect(attribution).not.toBeNull();
    for (const chainId of Object.keys(BLOCK_BY_CHAIN)) {
      expect(deps.fetchEvmBlockHeader).toHaveBeenCalledWith(
        chainId,
        BLOCK_BY_CHAIN[chainId]! - WM_EVM_SAFE_BLOCK_LAG_BY_CHAIN[chainId]! - 1,
        expect.any(Object),
      );
    }
    for (const chainId of Object.keys(BLOCK_BY_CHAIN)) {
      expect(deps.fetchEvmMulticall3Aggregate3AtBlock).toHaveBeenCalledWith(
        chainId, expect.any(Array), selectedBlock(chainId), expect.any(Object),
      );
      expect(attribution!.deployments.find((row) => row.chainId === chainId)).toMatchObject({
        blockNumberOrSlot: String(selectedBlock(chainId)),
        blockTimeSec: TIME_BY_CHAIN[chainId],
        rawSupply: RAW_BY_CHAIN[chainId]!.toString(),
      });
    }
  });

  it("rejects without state reads when every bounded rewind header is too new", async () => {
    const deps = dependencies();
    deps.fetchEvmBlockHeader.mockImplementation(async (_chainId, block) => ({
      number: block as number, timestamp: CLOCK_SEC + 1, hash: `0x${"a".repeat(64)}`,
    }));
    await expect(observe(deps)).resolves.toBeNull();
    expect(deps.fetchEvmMulticall3Aggregate3AtBlock).not.toHaveBeenCalled();
    expect(deps.fetchEvmCodeAtBlock).not.toHaveBeenCalled();
    expect(deps.fetchEvmStorageAtBlock).not.toHaveBeenCalled();
  });

  it("rejects the whole packet when Plume or Solana is unavailable", async () => {
    const missingPlume = dependencies();
    missingPlume.fetchEvmCodeAtBlock.mockImplementation(async (chainId, address) =>
      chainId === "plume" ? null : evmCodeAtBlock(chainId, address),
    );
    await expect(observe(missingPlume)).resolves.toBeNull();

    const missingSolana = dependencies();
    missingSolana.fetchSolanaObservation.mockResolvedValue(null);
    await expect(observe(missingSolana)).resolves.toBeNull();
  });

  it("returns bounded route-specific rejection provenance", async () => {
    const unavailable = dependencies();
    unavailable.fetchEvmCodeAtBlock.mockImplementation(async (chainId, address) =>
      chainId === "base" ? null : evmCodeAtBlock(chainId, address),
    );

    await expect(
      observeWmReviewedDeploymentUnitPartitionAttempt(
        {
          ...CAPTURE,
          chainRpcs: chainRpcs(["ethereum", "arbitrum", "base"]),
        },
        unavailable,
      ),
    ).resolves.toEqual({
      status: "rejected",
      rejectionCode: "deployment-state-unavailable",
      failedRouteId: "base:0x437cc33344a0b27a429f795ff6b469c72698b291",
    });
  });

  it("rejects a runtime-code or controller identity change", async () => {
    const wrongCode = dependencies();
    wrongCode.fetchEvmCodeAtBlock.mockImplementation(async (chainId, address) =>
      chainId === "base" && address.toLowerCase() !== evmImplementationAddress("base")
        ? "0x6000"
        : evmCodeAtBlock(chainId, address),
    );
    await expect(observe(wrongCode)).resolves.toBeNull();

    const wrongController = dependencies();
    const validMulticall = wrongController.fetchEvmMulticall3Aggregate3AtBlock.getMockImplementation()!;
    wrongController.fetchEvmMulticall3Aggregate3AtBlock.mockImplementation(
      async (chainId, calls) => {
        const results = await validMulticall(chainId, calls);
        return results?.map((result, index) => ({
          ...result,
          returnData: chainId === "arbitrum" && calls[index]!.callData === "0x6425666b"
            ? addressWord("0x0000000000000000000000000000000000000001")
            : result.returnData,
        })) ?? null;
      },
    );
    await expect(observe(wrongController)).resolves.toBeNull();
  });

  it("rejects implementation bytecode drift at the pinned block", async () => {
    const baseImplementation = evmImplementationAddress("base");
    if (!baseImplementation) throw new Error("Missing Base implementation identity");
    const drifted = dependencies();
    drifted.fetchEvmCodeAtBlock.mockImplementation(async (chainId, address) =>
      chainId === "base" &&
      address.toLowerCase() === baseImplementation
        ? "0x6000"
        : evmCodeAtBlock(chainId, address),
    );

    await expect(observe(drifted)).resolves.toBeNull();
    expect(drifted.fetchEvmCodeAtBlock).toHaveBeenCalledWith(
      "base",
      baseImplementation,
      expect.any(Number),
      expect.any(Object),
    );
  });

  it("rejects the retired V1 implementation on every migrated chain", async () => {
    for (const migratedChain of ["arbitrum", "base", "ethereum"]) {
      const outdated = dependencies();
      outdated.fetchEvmStorageAtBlock.mockImplementation(async (chainId) => {
        const implementationAddress = chainId === migratedChain
          ? "0x813b926b1d096e117721bd1eb017fba122302da0"
          : evmImplementationAddress(chainId);
        return implementationAddress ? addressWord(implementationAddress) : null;
      });

      await expect(
        observeWmReviewedDeploymentUnitPartitionAttempt(
          {
            ...CAPTURE,
            chainRpcs: chainRpcs(["ethereum", "arbitrum", "base"]),
          },
          outdated,
        ),
      ).resolves.toEqual({
        status: "rejected",
        rejectionCode: "deployment-identity-mismatch",
        failedRouteId: `${migratedChain}:0x437cc33344a0b27a429f795ff6b469c72698b291`,
      });
    }
  });

  it("reads Solana mint and controller from one finalized context and binds its block hash", async () => {
    const inventory = buildReviewedDeploymentRouteInventory("wm-m0")!;
    const route = inventory.routes.find((candidate) => candidate.chainId === "solana")!;
    const identity = expectedWmDeploymentIdentity(route.routeId);
    if (!identity || identity.runtime !== "solana") throw new Error("Missing Solana identity");
    const rpc = vi.fn(async (method: string, params: unknown[]) => {
      if (method === "getMultipleAccounts") {
        expect(params).toEqual([
          [route.contractAddress, identity.controllerAddress],
          { commitment: "finalized", encoding: "jsonParsed" },
        ]);
        return {
          context: { slot: 434_885_841 },
          value: [
            {
              owner: identity.programOwner,
              data: {
                parsed: {
                  info: {
                    decimals: route.decimals,
                    supply: "247794997129",
                    mintAuthority: identity.mintAuthority,
                  },
                },
              },
            },
            {
              owner: identity.controllerProgramOwner,
              executable: true,
            },
          ],
        };
      }
      if (method === "getBlocks") {
        expect(params).toEqual([
          434_885_777,
          434_885_841,
          { commitment: "finalized", minContextSlot: 434_885_841 },
        ]);
        return [434_885_839, 434_885_841];
      }
      expect(method).toBe("getBlock");
      expect(params).toEqual([
        434_885_841,
        {
          commitment: "finalized",
          transactionDetails: "none",
          rewards: false,
          maxSupportedTransactionVersion: 0,
        },
      ]);
      return {
        blockhash: "B".repeat(44),
        blockTime: 1_784_881_315,
      };
    });

    await expect(
      fetchSolanaWmDeploymentObservation(
        route.routeId,
        route.contractAddress,
        undefined,
        rpc as unknown as SolanaRpcFetcher,
      ),
    ).resolves.toMatchObject({
      blockNumberOrSlot: "434885841",
      blockTimeSec: 1_784_881_315,
      blockHash: "B".repeat(44),
      controllerProgramOwner: identity.controllerProgramOwner,
    });
    expect(rpc).toHaveBeenCalledTimes(3);
  });

  it("anchors a skipped Solana context slot to the latest produced finalized block", async () => {
    const inventory = buildReviewedDeploymentRouteInventory("wm-m0")!;
    const route = inventory.routes.find((candidate) => candidate.chainId === "solana")!;
    const identity = expectedWmDeploymentIdentity(route.routeId);
    if (!identity || identity.runtime !== "solana") throw new Error("Missing Solana identity");
    const contextSlot = 434_885_841;
    const producedBlockSlot = contextSlot - 1;
    let producedBlockSlots = [contextSlot - 3, producedBlockSlot];
    const rpc = vi.fn(async (method: string) => {
      if (method === "getMultipleAccounts") {
        return {
          context: { slot: contextSlot },
          value: [
            {
              owner: identity.programOwner,
              data: {
                parsed: {
                  info: {
                    decimals: route.decimals,
                    supply: "247794997129",
                    mintAuthority: identity.mintAuthority,
                  },
                },
              },
            },
            {
              owner: identity.controllerProgramOwner,
              executable: true,
            },
          ],
        };
      }
      if (method === "getBlocks") return producedBlockSlots;
      if (method === "getBlock") {
        return {
          blockhash: "B".repeat(44),
          blockTime: 1_784_881_315,
        };
      }
      throw new Error(`Unexpected RPC method ${method}`);
    });

    await expect(
      fetchSolanaWmDeploymentObservation(
        route.routeId,
        route.contractAddress,
        undefined,
        rpc as unknown as SolanaRpcFetcher,
      ),
    ).resolves.toMatchObject({
      blockNumberOrSlot: producedBlockSlot.toString(),
      blockTimeSec: 1_784_881_315,
    });
    expect(rpc).toHaveBeenNthCalledWith(
      3,
      "getBlock",
      [
        producedBlockSlot,
        {
          commitment: "finalized",
          transactionDetails: "none",
          rewards: false,
          maxSupportedTransactionVersion: 0,
        },
      ],
      undefined,
    );

    producedBlockSlots = [contextSlot - 65];
    await expect(
      fetchSolanaWmDeploymentObservation(
        route.routeId,
        route.contractAddress,
        undefined,
        rpc as unknown as SolanaRpcFetcher,
      ),
    ).resolves.toBeNull();
  });

  it("propagates cancellation instead of turning it into missing evidence", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      observeWmReviewedDeploymentUnitPartitionAttempt(
        {
          ...CAPTURE,
          chainRpcs: chainRpcs(["ethereum", "arbitrum", "base"]),
          signal: controller.signal,
        },
        dependencies(),
      ),
    ).rejects.toThrow();
  });
});

describe("Centrifuge reviewed deployment observer", () => {
  const ASSET_ID = "jtrsy-anemoy";
  const AGGREGATE_SUPPLY_USD = 51_033_069.79770032;
  const CLOCK_SEC = 1_784_904_600;
  const REGISTRY_FINGERPRINT = "a".repeat(64);

  const RAW_BY_CHAIN: Record<string, bigint> = {
    ethereum: 378_869_494_500_836_268_665_209n,
    arbitrum: 19_837_361_464_973_825_379_103n,
    avalanche: 8_837_361_464_973_825_379_103n,
    base: 0n, xlayer: 0n, arc: 0n,
    bsc: 4_837_361_464_973_825_379_103n,
    plume: 32_320_262_971_888_335_278_993_277n,
    monad: 9_837_361_464_973_825_379_103_908n,
    pharos: 3_419_937_985_239n,
  };

  const BLOCK_BY_CHAIN: Record<string, number> = {
    ethereum: 25_603_299,
    arbitrum: 487_200_000,
    avalanche: 73_000_000,
    base: 49_057_583,
    bsc: 52_000_000,
    plume: 83_072_568,
    monad: 89_944_923,
    pharos: 22_124_698,
    xlayer: 75_356_641,
    arc: 30_150_645,
  };

  const TIME_BY_CHAIN: Record<string, number> = {
    ethereum: CLOCK_SEC - 30,
    arbitrum: CLOCK_SEC - 25,
    avalanche: CLOCK_SEC - 15,
    base: CLOCK_SEC - 20,
    bsc: CLOCK_SEC - 10,
    plume: CLOCK_SEC - 7,
    monad: CLOCK_SEC - 4,
    pharos: CLOCK_SEC - 5,
    xlayer: CLOCK_SEC - 4,
    arc: CLOCK_SEC - 2,
  };

  const EVM_CHAINS = [
    "ethereum", "arbitrum", "avalanche", "base", "bsc", "plume", "monad", "pharos", "xlayer", "arc",
  ] as const;

  function uint256(value: bigint): `0x${string}` {
    return `0x${value.toString(16).padStart(64, "0")}`;
  }

  function chainRpcs(): Map<string, ChainRpcConfig> {
    return makeChainRpcs(["ethereum", "arbitrum", "avalanche", "base", "bsc", "xlayer", "arc"]);
  }

  function routeForChain(chainId: string) {
    return buildReviewedDeploymentRouteInventory(ASSET_ID)!.routes.find(route => route.chainId === chainId)!;
  }

  function solanaObservation(): ReviewedDeploymentSupplyObservation {
    const route = routeForChain("solana");
    const identity = expectedCentrifugeDeploymentIdentity(ASSET_ID, route.routeId);
    if (!identity || identity.runtime !== "solana") {
      throw new Error("Missing JTRSY Solana identity");
    }
    return {
      routeId: route.routeId,
      chainId: route.chainId,
      contractAddress: route.contractAddress,
      decimals: route.decimals,
      rawSupply: "0",
      blockNumberOrSlot: "434941163",
      blockTimeSec: CLOCK_SEC - 3,
      blockHash: "B".repeat(44),
      programOwner: identity.programOwner,
      mintAuthority: identity.mintAuthority,
      controllerAddress: identity.controllerAddress,
      controllerProgramOwner: identity.controllerProgramOwner,
    };
  }

  function dependencies() {
    return {
      sha256HexFromBytes: vi.fn((bytes: Uint8Array) => {
        const chainId = EVM_CHAINS[bytes[0]! - 1];
        const route = chainId ? routeForChain(chainId) : null;
        const identity = route
          ? expectedCentrifugeDeploymentIdentity(ASSET_ID, route.routeId)
          : null;
        return identity?.runtime === "evm"
          ? identity.runtimeCodeSha256
          : "0".repeat(64);
      }),
      fetchEvmBlockNumber: vi.fn(
        async (chainId: string) => BLOCK_BY_CHAIN[chainId] ?? null,
      ),
      fetchEvmBlockHeader: vi.fn(
        async (
          chainId: string,
          blockNumber: number | "finalized",
          _options?: unknown,
        ) =>
          blockNumber === "finalized"
            ? null
            : {
                number: blockNumber,
                timestamp: TIME_BY_CHAIN[chainId]!,
                hash: `0x${"a".repeat(64)}` as const,
              },
      ),
      fetchEvmCodeAtBlock: vi.fn(
        async (chainId: string | undefined) => {
          const marker = EVM_CHAINS.indexOf(
            chainId as (typeof EVM_CHAINS)[number],
          );
          return marker >= 0
            ? (`0x${(marker + 1).toString(16).padStart(2, "0")}` as const)
            : null;
        },
      ),
      fetchEvmStorageAtBlock: vi.fn(
        async (_chainId: string | undefined) =>
          `0x${"0".repeat(64)}` as const,
      ),
      fetchEvmMulticall3Aggregate3AtBlock: vi.fn(
        async (
          chainId: string | undefined,
          calls: readonly EvmMulticall3Call[],
        ): Promise<EvmMulticall3Result[] | null> => {
          if (!chainId || RAW_BY_CHAIN[chainId] == null) return null;
          const values: Record<string, `0x${string}`> = {
            "total-supply": uint256(RAW_BY_CHAIN[chainId]!),
            decimals: uint256(6n),
            "spoke-ward": uint256(1n),
          };
          return calls.map((call) => ({
            label: call.label,
            success: true,
            returnData: values[call.label]!,
          }));
        },
      ),
      fetchSolanaObservation: vi.fn(
        async (): Promise<ReviewedDeploymentSupplyObservation | null> =>
          solanaObservation(),
      ),
    };
  }

  function observeAttempt(deps = dependencies()) {
    return observeCentrifugeReviewedDeploymentUnitPartitionAttempt({
      assetId: ASSET_ID, aggregateSupplyUsd: AGGREGATE_SUPPLY_USD,
      registryFingerprint: REGISTRY_FINGERPRINT, scoringClockSec: CLOCK_SEC, chainRpcs: chainRpcs(),
    }, deps);
  }

  async function observe(deps = dependencies()) {
    const attempt = await observeAttempt(deps);
    return attempt.status === "accepted" ? attempt.attribution : null;
  }

  const metaById = WORKER_ACTIVE_META_BY_ID as unknown as Map<string, StablecoinMeta>;
  const historical = metaById.get(ASSET_ID)!;
  beforeEach(() => metaById.set(ASSET_ID, {
    ...historical, contracts: currentJtrsyCoin.contracts, bridgeRouteRisk: structuredClone(currentJtrsyRisk.bridgeRouteRisk),
  } as unknown as StablecoinMeta));
  afterEach(() => metaById.set(ASSET_ID, historical));

  it.each(["0", "1", null])("admits an unreviewed Solana route only at observed zero within the current inventory (%s)", async (rawSupply) => {
    const reviewed = metaById.get(ASSET_ID)!;
    metaById.set(ASSET_ID, { ...reviewed, bridgeRouteRisk: { ...reviewed.bridgeRouteRisk!,
      routes: reviewed.bridgeRouteRisk!.routes!.map(route => route.destinationChain === "solana"
        ? { ...route, reviewDisposition: "unresolved", issuanceModel: "unknown", semantics: "unknown" } : route),
    } });
    try {
      const deps = dependencies();
      deps.fetchSolanaObservation.mockResolvedValue(rawSupply === null ? null : { ...solanaObservation(), rawSupply });
      const attempt = await observeAttempt(deps);
      if (rawSupply === "0") expect(attempt.status).toBe("accepted");
      else expect(attempt).toEqual({ status: "rejected",
        rejectionCode: rawSupply === null ? "deployment-state-unavailable" : "packet-reconciliation-failed",
        failedRouteId: rawSupply === null ? routeForChain("solana").routeId : null,
      });
    } finally {
      metaById.set(ASSET_ID, reviewed);
    }
  });
  it("accepts the current JTRSY packet with positive Pharos supply on its reviewed provider route", async () => {
    const pharos = routeForChain("pharos");
    const review = metaById.get(ASSET_ID)!.bridgeRouteRisk!.routes!.find(row => row.id === pharos.routeId)!;
    expect(review).toMatchObject({
      reviewDisposition: "reviewed", semantics: "burn-mint", issuanceModel: "bridge-representation",
      routeClass: "third-party", providerKeys: ["layerzero", "chainlink-ccip"], controllerChain: "pharos",
    });
    expect(review.rail).toBeUndefined();
    const attempt = await observeAttempt();
    expect(attempt.status).toBe("accepted");
    if (attempt.status !== "accepted") throw new Error("Expected complete JTRSY attribution");
    expect(attempt.attribution.deployments.find(row => row.chainId === "pharos"))
      .toMatchObject({ rawSupply: RAW_BY_CHAIN.pharos!.toString() });
    expect(reviewedDeploymentAttributionValidationError({
      assetId: ASSET_ID, attribution: attempt.attribution, aggregateSupplyUsd: AGGREGATE_SUPPLY_USD,
      registryFingerprint: REGISTRY_FINGERPRINT, clockSec: CLOCK_SEC,
    })).toBeNull();
  });

  it("finishes finalized Solana first and rewinds newer EVM pins into its actual clock window", async () => {
    const deps = dependencies();
    const solanaTime = CLOCK_SEC - 240;
    deps.fetchSolanaObservation.mockResolvedValue({ ...solanaObservation(), blockTimeSec: solanaTime });
    deps.fetchEvmBlockNumber.mockImplementation(async chainId => {
      expect(deps.fetchSolanaObservation).toHaveBeenCalledTimes(1);
      return BLOCK_BY_CHAIN[chainId] ?? null;
    });
    deps.fetchEvmBlockHeader.mockImplementation(async (chainId, number) => {
      if (number === "finalized") return null;
      const route = routeForChain(chainId), identity = expectedCentrifugeDeploymentIdentity(ASSET_ID, route.routeId);
      if (!identity || identity.runtime !== "evm") throw new Error("fixture");
      const safeHead = BLOCK_BY_CHAIN[chainId]! - identity.safeBlockLag;
      return { number, timestamp: CLOCK_SEC - 30 - (safeHead - number) * 12, hash: `0x${"a".repeat(64)}` };
    });
    const result = await observe(deps);
    expect(result).not.toBeNull();
    expect(result!.deployments.find(row => row.chainId === "solana")).toMatchObject({ rawSupply: "0", blockTimeSec: solanaTime });
    const times = result!.deployments.map(row => row.blockTimeSec);
    expect(Math.max(...times) - Math.min(...times)).toBeLessThanOrEqual(120);
  });
  it("rejects when the safe EVM head is older than the non-rewindable Solana interval", async () => {
    const deps = dependencies();
    deps.fetchEvmBlockHeader.mockImplementation(async (_chain, number) => number === "finalized" ? null :
      { number, timestamp: CLOCK_SEC - 400, hash: `0x${"a".repeat(64)}` });
    expect(await observe(deps)).toBeNull();
    expect(deps.fetchEvmMulticall3Aggregate3AtBlock).not.toHaveBeenCalled();
  });
  it("captures the complete EVM and Solana burn/mint inventory atomically", async () => {
    const deps = dependencies();
    const attribution = await observe(deps);

    expect(attribution).not.toBeNull();
    expect(attribution!.deployments).toHaveLength(currentJtrsyCoin.contracts.length);
    expect(attribution!.deployments.reduce((sum, row) => sum + row.currentSupplyUsd, 0)).toBe(AGGREGATE_SUPPLY_USD);
    expect(
      attribution!.deployments.filter((row) => row.rawSupply === "0"),
    ).toEqual(["arc", "base", "solana", "xlayer"].map(chainId => expect.objectContaining({ chainId, currentSupplyUsd: 0 })));
  });

  it("rejects the whole packet when Spoke authorization or Solana is unavailable", async () => {
    const wrongWard = dependencies();
    wrongWard.fetchEvmMulticall3Aggregate3AtBlock.mockImplementation(
      async (chainId, calls): Promise<EvmMulticall3Result[] | null> => {
        if (!chainId || RAW_BY_CHAIN[chainId] == null) return null;
        return calls.map((call) => ({
          label: call.label,
          success: true,
          returnData:
            call.label === "total-supply"
              ? uint256(RAW_BY_CHAIN[chainId]!)
              : call.label === "decimals"
                ? uint256(6n)
                : uint256(chainId === "monad" ? 0n : 1n),
        }));
      },
    );
    await expect(observe(wrongWard)).resolves.toBeNull();

    const missingSolana = dependencies();
    missingSolana.fetchSolanaObservation.mockResolvedValue(null);
    await expect(observe(missingSolana)).resolves.toBeNull();
  });

  it("fails closed if a supposedly immutable share token becomes a proxy", async () => {
    const proxyDrift = dependencies();
    proxyDrift.fetchEvmStorageAtBlock.mockImplementation(
      async (chainId) =>
        chainId === "base"
          ? (`0x${"1".padStart(64, "0")}` as const)
          : (`0x${"0".repeat(64)}` as const),
    );

    await expect(observeAttempt(proxyDrift)).resolves.toEqual({
      status: "rejected",
      rejectionCode: "deployment-state-invalid",
      failedRouteId: routeForChain("base").routeId,
    });
  });

  it.each(["jtrsy-anemoy"])("reads the rotated Token-2022 authority for %s and rejects its predecessor", async (assetId) => {
    const route = buildReviewedDeploymentRouteInventory(assetId)!.routes.find(row => row.chainId === "solana")!;
    const identity = expectedCentrifugeDeploymentIdentity(
      assetId,
      route.routeId,
    );
    if (!identity || identity.runtime !== "solana") {
      throw new Error("Missing JTRSY Solana identity");
    }
    const authority = "BUo4FKP1hSAZ1zcNGzJHTS1V9zcQM8fzUFpYj1NboRK4";
    expect(identity).toMatchObject({
      mintAuthority: authority, controllerAddress: authority,
      programOwner: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
      controllerProgramOwner: "11111111111111111111111111111111",
    });
    let observedAuthority = authority;
    const rpc = vi.fn(async (method: string, params: unknown[]) => {
      if (method === "getMultipleAccounts") {
        expect(params).toEqual([
          [route.contractAddress, identity.controllerAddress],
          { commitment: "finalized", encoding: "jsonParsed" },
        ]);
        return {
          context: { slot: 465_239_190 },
          value: [
            {
              owner: identity.programOwner,
              data: {
                parsed: {
                  info: {
                    decimals: 6,
                    supply: "0",
                    mintAuthority: observedAuthority,
                    freezeAuthority: observedAuthority,
                  },
                },
              },
            },
            {
              owner: identity.controllerProgramOwner,
              executable: false,
            },
          ],
        };
      }
      if (method === "getBlocks") {
        expect(params).toEqual([
          465_239_126,
          465_239_190,
          { commitment: "finalized", minContextSlot: 465_239_190 },
        ]);
        return [465_239_190];
      }
      expect(method).toBe("getBlock");
      return {
        blockhash: "8CyVUSfa6dgiAgAFNQY261sEMYrCSktpSfdsq1UwbMAD",
        blockTime: 1_793_781_842,
      };
    });

    const fetch = () => fetchSolanaCentrifugeDeploymentObservation(
      assetId, route.routeId, route.contractAddress, undefined, rpc as unknown as CentrifugeSolanaRpcFetcher,
    );
    await expect(fetch()).resolves.toMatchObject({
      rawSupply: "0",
      blockNumberOrSlot: "465239190",
      blockTimeSec: 1_793_781_842,
      decimals: 6,
      programOwner: identity.programOwner,
      mintAuthority: identity.mintAuthority,
      controllerProgramOwner: identity.controllerProgramOwner,
    });
    observedAuthority = "3JiU6sJt94WcD6r7EFTUnJo6By9DJ9WJxovRGfY9oseb";
    await expect(fetch()).resolves.toBeNull();
  });
});
