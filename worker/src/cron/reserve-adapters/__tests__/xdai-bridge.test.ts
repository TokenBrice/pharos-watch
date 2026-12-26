import { describe, expect, it, vi } from "vitest";
import {
  abiWord,
  addressWord,
  expectedSlice,
  expectAdapterWarning,
  installAdapterNetwork,
  runAdapter,
  type AdapterNetwork,
  expectWarningEffect,
  resolveAdapterCoin,
  type AdapterNetworkSpec,
  type AdapterRpcValue,
  expectWarnings,
} from "./reserve-adapter.test-support";
import { admitV10ReserveObservation } from "@shared/lib/safety-score-v9/reserve-scope";
import { HYPEREVM_HISTORY_RPC_URL as HYPER_FALLBACK } from "@shared/lib/evm-rpc-capabilities";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import * as abort from "../../../lib/abort";
import * as evmRpc from "../../../lib/evm-rpc";
import { expectRecentPinRouting } from "../../../test-helpers/recent-pin-routing";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { fetchEscrowBalanceReserves } from "../escrow-balance";
import { encodeBalanceOfCallData } from "../../../lib/evm-selectors";
import {
  fetchMegausdCustodyOnchainReserves,
  MEGAUSD_CUSTODY_DISCOVERY_URL,
  MEGAUSD_CUSTODY_ROSTER_MAX_AGE_SEC,
  type MegausdCustodyOnchainParams,
} from "../megausd-custody-onchain";
import { encodeAbiParameters } from "viem/utils";

const ADDRESSES = {
  foreign: "0x4aa42145Aa6Ebf72e164C9bBC74fbD3788045016",
  home: "0x7301CFA0e1756B71869E93d4E4Dca5C7d0Eb0AA6",
  blockReward: "0x481c034c6d9441db23Ea48De68BCAe812C5d39bA",
  deposit: "0x5C183C8A49aBA6e31049997a56D75600E27FF8c9",
  usds: "0xdC035D45d973E3EC169d2276DDab16f1e407384F",
  susds: "0xa3931d71877C0E7a3148CB7Eb4463524FEc27fbD",
  dai: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
  sdai: "0x83F20F44975D03b1b09e64809B757c47f942BEeA",
} as const;

const NOW_SEC = 1_800_000_000;
const ETHEREUM_RPC = "https://ethereum-rpc.publicnode.com";
const GNOSIS_RPC = "https://gnosis-rpc.publicnode.com";
const FOREIGN_BRIDGE_OTHER_SIDE_STORAGE_SLOT =
  "0x21ffdf150a5d180f96d98d16f50e7b4dd63e2a067adc8386cf5af55dcecd8dd9";
const ETHEREUM_BLOCK = {
  number: 20_000_000,
  timestamp: NOW_SEC - 30,
  hash: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
};
const GNOSIS_BLOCK = {
  number: 40_000_000,
  timestamp: NOW_SEC - 20,
  hash: `0x${"b".repeat(64)}`,
};

function bytes4Word(value: string): `0x${string}` {
  return `0x${value.slice(2).padEnd(64, "0")}`;
}

const DEFAULTS = {
  liquidUsds: 870_465n * 10n ** 18n,
  susdsShares: 58_007_593n * 10n ** 18n,
  susdsAssets: 64_165_985n * 10n ** 18n,
  maxWithdraw: 64_165_985n * 10n ** 18n,
  investedUsds: 64_165_329n * 10n ** 18n,
};

// Keep the fixture values readable while still exercising 18-decimal bigint arithmetic.
const MINTED = 133_089_330n * 10n ** 18n;
const OUTSTANDING = 64_623_307n * 10n ** 18n;
const BURNT = MINTED - OUTSTANDING;

type XdaiResponse = `0x${string}` | null;
type XdaiBlock = { number: number; timestamp: number; hash: string };
type BlockPlan = {
  anchors: { ethereum: XdaiBlock; gnosis: XdaiBlock };
  numeric: { ethereum: XdaiBlock; gnosis: XdaiBlock };
};
type NetworkOptions = {
  ethereum?: Record<string, XdaiResponse>;
  gnosis?: Record<string, XdaiResponse>;
  convertedAssets?: bigint;
  blockPlan?: BlockPlan;
};

function rpcTable(options: NetworkOptions): Record<string, XdaiResponse | ((call: { selector: string }) => XdaiResponse)> {
  const ethereum = {
    "foreign-daiToken": addressWord(ADDRESSES.usds),
    "foreign-sDaiToken": addressWord(ADDRESSES.susds),
    "foreign-erc20token": addressWord(ADDRESSES.usds),
    "foreign-interestEnabled": abiWord(1n),
    "foreign-investedAmount": abiWord(DEFAULTS.investedUsds),
    "foreign-bridgeMode": bytes4Word("0x18762d46"),
    "usds-balance": abiWord(DEFAULTS.liquidUsds),
    "usds-decimals": abiWord(18n),
    "susds-balance": abiWord(DEFAULTS.susdsShares),
    "susds-asset": addressWord(ADDRESSES.usds),
    "susds-decimals": abiWord(18n),
    "susds-maxWithdraw": abiWord(DEFAULTS.maxWithdraw),
    "dai-balance": abiWord(0n),
    "dai-decimals": abiWord(18n),
    "sdai-balance": abiWord(0n),
    "sdai-decimals": abiWord(18n),
    ...(options.ethereum ?? {}),
  };
  const gnosis = {
    "home-blockReward": addressWord(ADDRESSES.blockReward),
    "home-usdsDeposit": addressWord(ADDRESSES.deposit),
    "home-bridgeMode": bytes4Word("0x18762d46"),
    mintedTotallyByBridge: abiWord(MINTED),
    totalBurntCoins: abiWord(BURNT),
    ...(options.gnosis ?? {}),
  };
  const entries: Record<string, XdaiResponse | ((call: { selector: string }) => XdaiResponse)> = {
    [`ethereum:${ADDRESSES.foreign}:0xbe22f546`]: ethereum["foreign-daiToken"],
    [`ethereum:${ADDRESSES.foreign}:0x3853b7a1`]: ethereum["foreign-sDaiToken"],
    [`ethereum:${ADDRESSES.foreign}:0x1dcea427`]: ethereum["foreign-erc20token"],
    [`ethereum:${ADDRESSES.foreign}:0xd2ef8660`]: ethereum["foreign-interestEnabled"],
    [`ethereum:${ADDRESSES.foreign}:0xcff77444`]: ethereum["foreign-investedAmount"],
    [`ethereum:${ADDRESSES.foreign}:0x437764df`]: ethereum["foreign-bridgeMode"],
    [`ethereum:${ADDRESSES.usds}:0x70a08231`]: ethereum["usds-balance"],
    [`ethereum:${ADDRESSES.usds}:0x313ce567`]: ethereum["usds-decimals"],
    [`ethereum:${ADDRESSES.susds}:0x70a08231`]: ethereum["susds-balance"],
    [`ethereum:${ADDRESSES.susds}:0x38d52e0f`]: ethereum["susds-asset"],
    [`ethereum:${ADDRESSES.susds}:0x313ce567`]: ethereum["susds-decimals"],
    [`ethereum:${ADDRESSES.susds}:0xce96cb77`]: ethereum["susds-maxWithdraw"],
    [`ethereum:${ADDRESSES.susds}:0x07a2d13a`]: abiWord(options.convertedAssets ?? DEFAULTS.susdsAssets),
    [`ethereum:${ADDRESSES.dai}:0x70a08231`]: ethereum["dai-balance"],
    [`ethereum:${ADDRESSES.dai}:0x313ce567`]: ethereum["dai-decimals"],
    [`ethereum:${ADDRESSES.sdai}:0x70a08231`]: ethereum["sdai-balance"],
    [`ethereum:${ADDRESSES.sdai}:0x313ce567`]: ethereum["sdai-decimals"],
    [`gnosis:${ADDRESSES.home}:0x56b54bae`]: gnosis["home-blockReward"],
    [`gnosis:${ADDRESSES.home}:0xd7ef34bc`]: gnosis["home-usdsDeposit"],
    [`gnosis:${ADDRESSES.home}:0x437764df`]: gnosis["home-bridgeMode"],
    [`gnosis:${ADDRESSES.blockReward}:0xb4a523e8`]: gnosis.mintedTotallyByBridge,
    [`gnosis:${ADDRESSES.home}:0x0e8162ba`]: gnosis.totalBurntCoins,
    [`ethereum:eth_getStorageAt:${ADDRESSES.foreign}:${FOREIGN_BRIDGE_OTHER_SIDE_STORAGE_SLOT}`]:
      addressWord(ADDRESSES.home),
  };
  return entries;
}

function installBlockPlan(network: AdapterNetwork, plan: BlockPlan): void {
  const base = network.fetchSpy.getMockImplementation();
  if (!base) throw new Error("xDAI test network has no fetch implementation");
  network.fetchSpy.mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const requestUrl = request.url.replace(/\/$/, "");
    if (request.method === "POST" && (requestUrl === ETHEREUM_RPC || requestUrl === GNOSIS_RPC)) {
      const body = JSON.parse(await request.clone().text()) as {
        id?: number;
        method?: string;
        params?: unknown[];
      };
      if (body.method === "eth_getBlockByNumber") {
        const chain = requestUrl === ETHEREUM_RPC ? "ethereum" : "gnosis";
        const tag = body.params?.[0];
        const isNumericTag = typeof tag === "string" && tag.startsWith("0x");
        const configuredBlock = isNumericTag ? plan.numeric[chain] : plan.anchors[chain];
        const block = isNumericTag
          ? { ...configuredBlock, number: Number.parseInt((tag as string).slice(2), 16) }
          : configuredBlock;
        return Response.json({
          jsonrpc: "2.0",
          id: body.id ?? 1,
          result: {
            number: `0x${block.number.toString(16)}`,
            timestamp: `0x${block.timestamp.toString(16)}`,
            hash: block.hash,
          },
        });
      }
    }
    return base(input, init);
  });
}

function installXdaiNetwork(options: NetworkOptions = {}): AdapterNetwork {
  const network = installAdapterNetwork({
    chains: { ethereum: ETHEREUM_RPC, gnosis: GNOSIS_RPC },
    block: ETHEREUM_BLOCK,
    rpc: rpcTable(options),
  });
  if (options.blockPlan) installBlockPlan(network, options.blockPlan);
  return network;
}

async function fetchFixture(
  network = installXdaiNetwork(),
  params: Record<string, unknown> = {},
) {
  const wallClock = vi.spyOn(Date, "now").mockReturnValue(NOW_SEC * 1000);
  try {
    const { result } = await runAdapter("xdai-bridge", "xdai-gnosis", {
      network,
      nowSec: NOW_SEC,
      params,
    });
    return result;
  } finally {
    wallClock.mockRestore();
  }
}

describe("xdai-bridge adapter", () => {
  it("keeps a raw 1-wei liquid USDS balance as a positive share and omits an observed zero", async () => {
    const dust = await fetchFixture(installXdaiNetwork({ ethereum: { "usds-balance": abiWord(1n) } }));
    const liquid = dust.slices.find((slice) => slice.coinId === "usds-sky");
    expect(liquid?.pct).toBeGreaterThan(0);
    expect(liquid?.pct).toBeLessThan(1e-18);
    const zero = await fetchFixture(installXdaiNetwork({ ethereum: { "usds-balance": abiWord(0n) } }));
    expect(zero.slices.some((slice) => slice.coinId === "usds-sky")).toBe(false);
  });

  it("publishes the two reviewed collateral slices and bridge coverage", async () => {
    const output = await fetchFixture();

    expect(output.slices).toEqual([
      expect.objectContaining({ name: "sUSDS held by the Ethereum xDAI Foreign Bridge", coinId: "susds-sky", depType: "collateral" }),
      expect.objectContaining({ name: "Liquid USDS held by the Ethereum xDAI Foreign Bridge", coinId: "usds-sky", depType: "collateral" }),
    ]);
    expect(output.slices.reduce((sum, slice) => sum + slice.pct, 0)).toBeCloseTo(100, 10);
    expect(output.metadata).toMatchObject({ freshnessMode: "not-applicable", supplyUsd: 64_623_307, totalReserveUsd: 65_036_450 });
    expect(output.metadata?.collateralizationRatio).toBeCloseTo(65_036_450 / 64_623_307, 9);
    expect(output.metadata?.redemption).toBeUndefined();
    expect(output.metadata?.details).toMatchObject({ finalityTag: "safe", crossChainTimestampSkewSec: 0 });
  });

  it("admits only partial technical accounting, retaining unresolved obligations and exact counter arithmetic", async () => {
    const output = await fetchFixture();
    const observation = output.metadata!.reserveObservation!;
    if (observation.kind !== "onchain-observation") throw new Error("Expected onchain accounting");
    const quantities = Object.fromEntries(observation.quantities.map(row => [row.key, BigInt(row.rawAmount)]));
    expect(quantities["bridge-minted"] - quantities["bridge-burnt"]).toBe(BigInt(observation.ratio!.denominator));
    expect(quantities["liquid-usds"] + quantities["susds-assets"]).toBe(BigInt(observation.ratio!.numerator));
    const input = { observation, deploymentRefs: observation.deploymentRefs, clockSec: NOW_SEC, policy: V9_CANDIDATE_POLICY_V1.policy };
    expect(admitV10ReserveObservation(input)).toMatchObject({ admitted: true, currentLiabilityShare: null, wholeAssetComposition: false });
    expect(observation.obligations.filter(row => row.disposition === "unresolved").map(row => row.key)).toEqual(
      ["pending-burns", "pending-mints", "non-bridge-native-issuance", "fees", "interest"],
    );
    const skewed = structuredClone(observation);
    skewed.blocks[1].timestamp = skewed.blocks[0].timestamp - 121;
    skewed.observedAtSec = skewed.blocks[1].timestamp;
    expect(admitV10ReserveObservation({ ...input, observation: skewed }).rejectionCodes).toContain("block-skew");
    const zero = structuredClone(observation); zero.ratio!.denominator = "0";
    expect(admitV10ReserveObservation({ ...input, observation: zero }).admitted).toBe(false);
  });
  it.each(["finalized", "safe"] as const)("propagates only genuinely finalized xDAI pins: %s", async finalityTag => {
    const batch = vi.spyOn(evmRpc, "fetchEvmMulticall3Aggregate3AtBlock");
    try {
      await fetchFixture(installXdaiNetwork(), { finalityTag });
      const options = batch.mock.calls[0][3]!;
      if (finalityTag === "safe") {
        expect(options.recentStatePin).toBeUndefined();
      } else {
        expect(options.recentStatePin).toMatchObject({ chainId: "ethereum", header: ETHEREUM_BLOCK,
          finalized: ETHEREUM_BLOCK, observedAtSec: NOW_SEC, maxAgeSec: 1800 });
        await expectRecentPinRouting(options);
      }
    } finally {
      batch.mockRestore();
    }
  });

  it("fails closed when a bridge identity getter drifts", async () => {
    const network = installXdaiNetwork({
      ethereum: { "foreign-erc20token": addressWord(ADDRESSES.dai) },
    });

    await expect(fetchFixture(network)).rejects.toThrow("foreign.erc20token() identity mismatch");
  });

  it("fails closed on malformed ABI payloads", async () => {
    const network = installXdaiNetwork({
      ethereum: { "susds-asset": ("0x" + "1".repeat(64)) as `0x${string}` },
    });

    await expect(fetchFixture(network)).rejects.toThrow("susds-asset returned malformed address payload");
  });

  it("rejects invalid mint-minus-burn arithmetic", async () => {
    const network = installXdaiNetwork({
      gnosis: { totalBurntCoins: abiWord(MINTED + 1n) },
    });

    await expect(fetchFixture(network)).rejects.toThrow("burnt xDAI exceeds minted xDAI");
  });

  it("keeps the observed coverage ratio and degrades on a material shortfall", async () => {
    const network = installXdaiNetwork({
      ethereum: { "usds-balance": abiWord(0n) },
      convertedAssets: 60_000_000n * 10n ** 18n,
    });

    const output = await fetchFixture(network);

    expect(output.metadata?.collateralizationRatio).toBeLessThan(1);
    expectAdapterWarning(output, "xdai-reserve-undercollateralized", "degraded");
  });

  it("rejects excessive cross-chain timestamp skew", async () => {
    const network = installXdaiNetwork({
      blockPlan: {
        anchors: {
          ethereum: ETHEREUM_BLOCK,
          gnosis: { ...GNOSIS_BLOCK, timestamp: NOW_SEC - 200 },
        },
        numeric: {
          ethereum: { ...ETHEREUM_BLOCK, timestamp: NOW_SEC - 300 },
          gnosis: { ...GNOSIS_BLOCK, timestamp: NOW_SEC - 200 },
        },
      },
    });

    await expect(fetchFixture(network, { maxCrossChainSkewSec: 60 })).rejects.toThrow(
      "cross-chain finalized block timestamp skew 100s exceeds 60s",
    );
  });

  it("reads balances at the historical block selected to align finalized anchors", async () => {
    const aligned = { ...ETHEREUM_BLOCK, number: ETHEREUM_BLOCK.number - 15, timestamp: NOW_SEC - 200 };
    const olderGnosis = { ...GNOSIS_BLOCK, timestamp: NOW_SEC - 200 };
    const network = installXdaiNetwork({
      blockPlan: {
        anchors: { ethereum: ETHEREUM_BLOCK, gnosis: olderGnosis },
        numeric: { ethereum: aligned, gnosis: olderGnosis },
      },
    });

    const output = await fetchFixture(network, { maxCrossChainSkewSec: 60 });

    expect(output.metadata?.details).toMatchObject({
      ethereumBlock: { number: aligned.number },
      crossChainTimestampSkewSec: 0,
    });
    expect(output.metadata?.totalReserveUsd).toBe(65_036_450);
  });

  it("rejects a closing block hash that changed during observation", async () => {
    const network = installXdaiNetwork({
      blockPlan: {
        anchors: { ethereum: ETHEREUM_BLOCK, gnosis: GNOSIS_BLOCK },
        numeric: {
          ethereum: { ...ETHEREUM_BLOCK, hash: GNOSIS_BLOCK.hash },
          gnosis: GNOSIS_BLOCK,
        },
      },
    });

    await expect(fetchFixture(network)).rejects.toThrow("ethereum finalized block changed during the read");
  });

  it("fails closed when legacy DAI/sDAI exposure becomes material", async () => {
    const network = installXdaiNetwork({
      ethereum: { "dai-balance": abiWord(100_000n * 10n ** 18n) },
    });

    await expect(fetchFixture(network)).rejects.toThrow("material legacy DAI/sDAI balance");
  });
});

const escrowWord = (hex: string) => `0x${hex.replace(/^0x/, "").toLowerCase().padStart(64, "0")}`;
const XRESERVE = "0x8888888199b2Df864bf678259607d6D5EBb4e3Ce";
const USDC_WORD = escrowWord("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
const MOVEMENT_DOMAIN_WORD = escrowWord("2715");
const PARALLELIZER = "0x6efeDDF9269c3683Ba516cb0e2124FE335F262a2";
const PARALLEL_USDP = "0x9B3a8f7CEC208e247d97dEE13313690977e24459";
const FRXUSD = "0xCAcd6fd266aF91b8AeD52aCCc382b4e165586E29";
const FRXUSD_WORD = escrowWord(FRXUSD);

const coin = { id: "usdcx-movement", symbol: "USDCx" } as StablecoinMeta;
const usdpCoin = { id: "usdp-parallel", symbol: "USDp" } as StablecoinMeta;
const baseConfig: Omit<LiveReservesConfig, "params"> = {
  adapter: "escrow-balance",
  version: 1,
  semantics: "single-asset",
  inputs: { primary: { kind: "onchain-evm", chain: "ethereum", rpcMode: "public-rpc" } },
};

const escrowConfig: LiveReservesConfig = {
  ...baseConfig,
  params: {
    contract: XRESERVE, selector: "0xc47cf5ef", args: [USDC_WORD, MOVEMENT_DOMAIN_WORD], decimals: 6, pausedSelector: "0x5c975abb",
    slice: { name: "USDC held as Circle xReserve native collateral for the Movement domain", risk: "very-low", coinId: "usdc-circle", depType: "wrapper" },
    sourceUrls: ["https://developers.circle.com/xreserve/concepts/technical-guide"], holderEligibility: "any-holder", settlementDelaySec: 0,
  },
};

const multiReadConfig: LiveReservesConfig = {
  ...baseConfig,
  params: {
    reads: [
      { contract: PARALLELIZER, selector: "0x94e35d9e", args: [FRXUSD_WORD], decimals: 6, identityCheck: { selector: "0x1978a5ed", expectedAddress: PARALLEL_USDP } },
      { contract: FRXUSD, erc20BalanceOf: PARALLELIZER, decimals: 18 },
    ],
    pauseCheck: { contract: PARALLELIZER, selector: "0x0d126627", args: [FRXUSD_WORD, escrowWord("2")] },
    slice: { name: "Parallelizer redemption capacity", risk: "medium" },
    sourceUrls: ["https://docs.parallel.best/"], holderEligibility: "any-holder", settlementDelaySec: 0, redemptionOutputAssetKey: "usdp-parallel",
  },
};

const escrowCall = `0xc47cf5ef${USDC_WORD.slice(2)}${MOVEMENT_DOMAIN_WORD.slice(2)}`;
const pauseCall = "0x5c975abb";
const multiSelectorCall = `0x94e35d9e${FRXUSD_WORD.slice(2)}`;
const multiBalanceCall = `0x70a08231${escrowWord(PARALLELIZER).slice(2)}`;
const multiPauseCall = `0x0d126627${FRXUSD_WORD.slice(2)}${escrowWord("2").slice(2)}`;

function escrowNetwork(o: {
  balance?: bigint | null; paused?: bigint | null; identity?: bigint | null; selectorBalance?: string | null;
  tokenBalance?: bigint | null; pauseCheck?: bigint | null; supply?: bigint | null; redeemFee?: bigint | null;
} = {}) {
  const def = <T>(v: T | undefined, fallback: T) => (v === undefined ? fallback : v);
  return installAdapterNetwork({
    chains: { ethereum: "https://rpc.example" },
    rpc: {
      [`${XRESERVE}:${escrowCall}`]: def(o.balance, 1_791_066_499_458n),
      [`${XRESERVE}:${pauseCall}`]: def(o.paused, 0n),
      [`${XRESERVE}:0x965fa21e`]: def(o.redeemFee, 0n),
      [`${PARALLELIZER}:0x1978a5ed`]: def(o.identity, BigInt(PARALLEL_USDP)),
      [`${PARALLELIZER}:${multiSelectorCall}`]: def(o.selectorBalance, `0x${1_250_000n.toString(16).padStart(64, "0")}${4_000_000n.toString(16).padStart(64, "0")}`),
      [`${FRXUSD}:${multiBalanceCall}`]: def(o.tokenBalance, 2_000_000_000_000_000_000n),
      [`${PARALLELIZER}:${multiPauseCall}`]: def(o.pauseCheck, 0n),
      [`${XRESERVE}:0x18160ddd`]: def(o.supply, 100_000_000n),
    },
  });
}

async function runEscrow(testCoin: StablecoinMeta, testConfig: LiveReservesConfig, options: Parameters<typeof escrowNetwork>[0] = {}) {
  const network = escrowNetwork(options);
  const result = await fetchEscrowBalanceReserves(testCoin, testConfig, new AbortController().signal, { chainRpcs: network.chainRpcs });
  return { result, network };
}

describe("fetchEscrowBalanceReserves", () => {
  it("emits the escrowed slice and same-run direct capacity from one pinned view call", async () => {
    const { result, network } = await runEscrow(coin, escrowConfig);
    expect(network.rpcCalls[0]).toMatchObject({ chain: "ethereum", contract: XRESERVE.toLowerCase(), data: escrowCall });
    expect(result.slices).toEqual([expectedSlice(`escrow-balance:${XRESERVE.toLowerCase()}`, "USDC held as Circle xReserve native collateral for the Movement domain", 100, "very-low", "usdc-circle", "wrapper")]);
    expect(result.metadata).toMatchObject({
      freshnessMode: "not-applicable", chain: "ethereum", contractAddress: XRESERVE,
      escrowBalanceRaw: "1791066499458", escrowBalanceUsd: 1_791_066.499458,
      redemption: { capacityUsd: 1_791_066.499458, capacityKind: "live-direct", freshnessKind: "same-run-onchain", routeStatus: "open", routeStatusSource: "onchain", holderEligibility: "any-holder", settlementDelaySec: 0 },
    });
  });

  it("marks the route paused when the pause view reports true", async () => {
    expect((await runEscrow(coin, escrowConfig, { paused: 1n })).result.metadata?.redemption).toMatchObject({ routeStatus: "paused" });
  });

  it("skips the pause call when no pause selector is configured", async () => {
    const { pausedSelector: _p, ...params } = escrowConfig.params as Record<string, unknown>;
    const { result, network } = await runEscrow(coin, { ...escrowConfig, params });
    expect(network.rpcCalls).toHaveLength(1);
    expect(result.metadata?.redemption).toMatchObject({ routeStatus: "unknown", routeStatusSource: "static-config" });
  });

  it("throws when the escrow read fails", async () => {
    await expect(runEscrow(coin, escrowConfig, { balance: null })).rejects.toThrow("escrow balance call failed");
  });

  it("publishes an observed zero with its asset identity and still probes the pause gate", async () => {
    const { result, network } = await runEscrow(coin, escrowConfig, { balance: 0n });
    expect(result.slices).toMatchObject([{ coinId: "usdc-circle", depType: "wrapper", pct: 100 }]);
    expect(result.metadata).toMatchObject({ escrowBalanceRaw: "0", escrowBalanceUsd: 0, redemption: { capacityUsd: 0, routeStatus: "open", routeStatusSource: "onchain" } });
    expectAdapterWarning(result, "escrow-balance-zero", "degraded");
    expect(network.rpcCalls.map((c) => c.data)).toContain(pauseCall);
  });

  it("uses the same observed-zero accounting for bounded multi-read capacity", async () => {
    const { result } = await runEscrow(coin, multiReadConfig, { selectorBalance: `0x${"0".repeat(128)}`, tokenBalance: 0n });
    expect(result.metadata).toMatchObject({ escrowBalancesRaw: ["0", "0"], redemption: { capacityUsd: 0 } });
    expectAdapterWarning(result, "escrow-balance-zero", "degraded");
  });

  it.each([0n, 100_000_000n])("keeps zero escrow ratios defined only for positive liabilities (%s)", async (supply) => {
    const { result } = await runEscrow({ ...coin, contracts: [{ chain: "ethereum", address: XRESERVE, decimals: 6 }] }, { ...escrowConfig, params: { ...escrowConfig.params, compareToCoinSupply: true } }, { balance: 0n, supply });
    expect(result.metadata?.redemption?.capacityUsd).toBe(0);
    if (supply === 0n) {
      expect(result.metadata).not.toHaveProperty("collateralizationRatio");
      expect(result.metadata?.redemption).not.toHaveProperty("capacityRatioOfSupply");
    } else {
      expect(result.metadata?.collateralizationRatio).toBe(0);
      expect(result.metadata?.redemption?.capacityRatioOfSupply).toBe(0);
    }
  });

  it("throws when the pause read fails rather than assuming an open route", async () => {
    await expect(runEscrow(coin, escrowConfig, { paused: null })).rejects.toThrow("pause check failed");
  });

  it("sums bounded selector and ERC-20 balance reads after checking identity", async () => {
    const { result, network } = await runEscrow(usdpCoin, multiReadConfig);
    expect(network.rpcCalls.map((c) => c.data)).toEqual(["0x1978a5ed", multiSelectorCall, multiBalanceCall, multiPauseCall]);
    expect(result.metadata).toMatchObject({
      contractAddresses: [PARALLELIZER, FRXUSD], escrowBalanceReadCount: 2,
      escrowBalancesRaw: ["1250000", "2000000000000000000"], escrowBalanceUsd: 3.25,
      redemption: { capacityUsd: 3.25, capacityKind: "live-direct", freshnessKind: "same-run-onchain", outputAssetKeys: ["usdp-parallel"], routeStatus: "open", routeStatusSource: "onchain", routeStatusReason: expect.stringContaining("positive sum") },
    });
  });

  it("withholds the whole multi-read observation when one capacity read fails", async () => {
    await expect(runEscrow(usdpCoin, multiReadConfig, { tokenBalance: null })).rejects.toThrow("capacity read 2 failed");
  });

  it("emits redemption feeBps when configured and withholds failed or out-of-range fee reads", async () => {
    const feeConfig: LiveReservesConfig = { ...escrowConfig, params: { ...escrowConfig.params, redemptionFee: { contract: XRESERVE, selector: "0x965fa21e", unit: "wad-fraction" } } };
    expect((await runEscrow(coin, feeConfig, { redeemFee: 0n })).result.metadata?.redemption?.feeBps).toBe(0);
    expect((await runEscrow(coin, feeConfig, { redeemFee: 15n * 10n ** 14n })).result.metadata?.redemption?.feeBps).toBe(15);
    for (const badFee of [null, 10n ** 18n]) {
      const { result } = await runEscrow(coin, feeConfig, { redeemFee: badFee });
      expect(result.metadata?.redemption?.feeBps).toBeUndefined();
      expectAdapterWarning(result, "escrow-redemption-fee-unavailable", "info");
    }
  });

  it("rejects multi-read configs above the bounded item cap", async () => {
    const params = multiReadConfig.params as Record<string, unknown>;
    const overCap: LiveReservesConfig = { ...multiReadConfig, params: { ...params, reads: Array.from({ length: 17 }, () => (params.reads as unknown[])[0]) } };
    const network = escrowNetwork();
    await expect(fetchEscrowBalanceReserves(usdpCoin, overCap, new AbortController().signal, { chainRpcs: network.chainRpcs })).rejects.toThrow("adapter params invalid");
    expect(network.rpcCalls).toHaveLength(0);
  });
});

const NOW = Math.floor(Date.parse("2026-10-29T18:25:11.000Z") / 1000);
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const USDTB = "0xc139190f447e929f090edeb554d95abb8b18ac1c";
const ZERO_CUSTODIAN = "0x000000000000000000000000000000000000dead";

/**
 * RA-3b reviewed roster (`exec/notes/RA-3b-megausd-roster.md` §2–3): five
 * custodians × USDC/USDtb, all Ethereum. Amounts are the packet's exact
 * on-chain `balanceOf` raws at block 26300177 (2026-10-29T18:25:11Z), which
 * matched the issuer payload row-for-row. Production params arrive through the
 * shared declaration/coin config, not from this file.
 */
const CUSTODIANS = [
  "0xe0406bee6d58bcd7c1ca78191b6fde9ca060f6f2",
  "0x343c18b0f1710b65ce33a7ce720b5d540215d343",
  "0x01b3afebda3ed0e55fedb10dada5ef8dbe8f8d0c",
  "0x99f97f2822478f71e6ea8bd872e61df10ae19ccd",
  "0xf6a4347fe4f2c8d7228d3d53ab8e0d0cfc507ddc",
] as const;

const ROSTER = [
  ...CUSTODIANS.map((custodian) => ({ chain: "ethereum", token: USDC, custodian, assetKey: "usdc" })),
  ...CUSTODIANS.map((custodian) => ({ chain: "ethereum", token: USDTB, custodian, assetKey: "usdtb" })),
];

const USDC_RAW = [1_439_084_060_991n, 13_906_617_077_171n, 438_000_622n, 1_000_109_000n, 0n];
const USDTB_RAW = [
  1_607_822_777_000_000_000_000n,
  19_187_018_863_100_000_000_000n,
  121_000_000_000_000_000_000n,
  0n,
  0n,
];
const USDC_TOTAL = USDC_RAW.reduce((sum, raw) => sum + Number(raw) / 1e6, 0);
const USDTB_TOTAL = USDTB_RAW.reduce((sum, raw) => sum + Number(raw) / 1e18, 0);
const TOTAL = USDC_TOTAL + USDTB_TOTAL;

const BLOCK = {
  number: 26_300_177,
  timestamp: NOW,
  hash: "0x1b5fbdd505a18ba64354cec733c7bf147210f62d60b1b1dbd1e0b6220aa105fe",
};

const base = resolveAdapterCoin("megausd-custody-onchain", "usdm-mega");

function megaUsdConfig(params: Record<string, unknown>): LiveReservesConfig {
  return {
    ...base.config,
    inputs: { primary: { kind: "onchain-evm", chain: "ethereum", rpcMode: "public-rpc" } },
    params,
  };
}

function params(overrides: Partial<MegausdCustodyOnchainParams> = {}): Record<string, unknown> {
  const value: MegausdCustodyOnchainParams = {
    rosterReviewedAt: "2026-10-29T18:25:11Z",
    roster: ROSTER,
    ...overrides,
  };
  return { rosterReviewedAt: value.rosterReviewedAt, roster: value.roster };
}

function megaUsdRpcTable(): Record<string, AdapterRpcValue> {
  const rpc: Record<string, AdapterRpcValue> = {
    [`${USDC}:decimals()`]: 6,
    [`${USDTB}:decimals()`]: 18,
  };
  CUSTODIANS.forEach((custodian, index) => {
    rpc[`${USDC}:${encodeBalanceOfCallData(custodian)}`] = USDC_RAW[index]!;
    rpc[`${USDTB}:${encodeBalanceOfCallData(custodian)}`] = USDTB_RAW[index]!;
  });
  return rpc;
}

function disclosure(custodians: readonly string[] = CUSTODIANS) {
  return {
    backingAssets: {
      USDC: custodians.map((custodian) => ({ amount: 0, custodian })),
      USDm: custodians.map((custodian) => ({ amount: 0, custodian })),
      USDtb: custodians.map((custodian) => ({ amount: 0, custodian })),
    },
    lastUpdatedAt: "2026-10-29T18:19:11.000Z",
  };
}

function networkSpec(overrides: Partial<AdapterNetworkSpec> = {}): AdapterNetworkSpec {
  return {
    json: { [MEGAUSD_CUSTODY_DISCOVERY_URL]: disclosure() },
    rpc: megaUsdRpcTable(),
    block: BLOCK,
    ...overrides,
  };
}

async function run(
  options: { network?: AdapterNetworkSpec; params?: Record<string, unknown>; nowSec?: number } = {},
) {
  const network = installAdapterNetwork(options.network ?? networkSpec());
  const result = await fetchMegausdCustodyOnchainReserves(
    base.coin,
    megaUsdConfig(options.params ?? params()),
    new AbortController().signal,
    { chainRpcs: network.chainRpcs, nowSec: options.nowSec ?? NOW },
  );
  return { result, network };
}

describe("MegaUSD on-chain custody roster", () => {
  it("aggregates every custodian into the two unchanged reviewed keys", async () => {
    const { result } = await run();

    expect(result.slices).toEqual([
      expectedSlice(
        "megausd-custody:usdc", "USDC cash-equivalent reserves",
        expect.closeTo((USDC_TOTAL / TOTAL) * 100, 10), "low", "usdc-circle", "collateral",
      ),
      expectedSlice(
        "megausd-custody:usdtb", "USDtb cash-equivalent reserves",
        expect.closeTo((USDTB_TOTAL / TOTAL) * 100, 10), "low", "usdtb-ethena", "collateral",
      ),
    ]);
    expect(result.warnings).toBeUndefined();
    expect(result.metadata).toMatchObject({
      sourceTimestamp: BLOCK.timestamp,
      freshnessMode: "verified",
      details: {
        chain: "ethereum",
        blockNumber: BLOCK.number,
        blockHash: BLOCK.hash,
        rosterReviewedAt: "2026-10-29T18:25:11Z",
        rosterDiscovery: "matched",
        rosterDiscoveryUrl: MEGAUSD_CUSTODY_DISCOVERY_URL,
      },
    });
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(TOTAL, 6);
    expect(result.metadata?.details?.custodians).toHaveLength(10);
    expect(result.metadata?.details?.custodians).toContainEqual(
      expect.objectContaining({ assetKey: "usdc", custodian: CUSTODIANS[4], raw: "0" }),
    );
    expect(result.metadata?.details?.tokens).toEqual([
      { assetKey: "usdc", token: USDC, decimals: 6 },
      { assetKey: "usdtb", token: USDTB, decimals: 18 },
    ]);
  });

  it("fails the whole snapshot when one custodian balance is unreadable", async () => {
    const rpc = megaUsdRpcTable();
    rpc[`${USDC}:${encodeBalanceOfCallData(CUSTODIANS[2]!)}`] = null;

    await expect(run({ network: networkSpec({ rpc }) })).rejects.toThrow(
      "observation failed: balance:usdc:",
    );
  });

  it("fails closed with custody-roster-unverified after 30 days without review", async () => {
    const stale = new Date((NOW - MEGAUSD_CUSTODY_ROSTER_MAX_AGE_SEC - 1) * 1000).toISOString();
    const network = installAdapterNetwork({});

    await expect(
      fetchMegausdCustodyOnchainReserves(
        base.coin,
        megaUsdConfig(params({ rosterReviewedAt: stale })),
        new AbortController().signal,
        { chainRpcs: network.chainRpcs, nowSec: NOW },
      ),
    ).rejects.toThrow("custody-roster-unverified");
    expect(network.requests).toHaveLength(0);
  });

  it("publishes at exactly the 30-day review boundary", async () => {
    const boundary = new Date((NOW - MEGAUSD_CUSTODY_ROSTER_MAX_AGE_SEC) * 1000).toISOString();
    const { result } = await run({ params: params({ rosterReviewedAt: boundary }) });

    expect(result.slices.map((slice) => slice.sourceKey)).toEqual([
      "megausd-custody:usdc",
      "megausd-custody:usdtb",
    ]);
  });

  it("degrades with custody-roster-drift when the issuer discloses a different custodian set", async () => {
    const drifted = [ZERO_CUSTODIAN, ...CUSTODIANS.slice(1)];
    const { result } = await run({
      network: networkSpec({ json: { [MEGAUSD_CUSTODY_DISCOVERY_URL]: disclosure(drifted) } }),
    });

    expectWarningEffect(result, "custody-roster-drift", "degraded");
    expect(result.metadata?.details?.rosterDiscovery).toBe("drift");
    expect(String(result.metadata?.details?.rosterDrift)).toContain("undisclosed roster custodians");
    // Drift is an advisory on the roster identity; measured balances still publish.
    expect(result.slices[0]?.sourceKey).toBe("megausd-custody:usdc");
  });

  it("keeps the measured snapshot when the geo-gated issuer JSON is unavailable", async () => {
    const { result } = await run({ network: networkSpec({ json: {} }) });

    expect(result.warnings).toBeUndefined();
    expect(result.metadata?.details?.rosterDiscovery).toBe("unavailable");
    expect(result.metadata?.details?.rosterDiscoveryReason).toBeTruthy();
    expect(result.slices).toHaveLength(2);
  });

  it("fails closed when every custodian reports a zero balance", async () => {
    const rpc = megaUsdRpcTable();
    for (const custodian of CUSTODIANS) {
      rpc[`${USDC}:${encodeBalanceOfCallData(custodian)}`] = 0n;
      rpc[`${USDTB}:${encodeBalanceOfCallData(custodian)}`] = 0n;
    }

    await expect(run({ network: networkSpec({ rpc }) })).rejects.toThrow(
      "no positive custodian balances",
    );
  });
});

const ETH_VAULT = "0x1000000000000000000000000000000000000001";
const HYPER_VAULT = "0x2000000000000000000000000000000000000002";
const ETH_USDP = "0x3000000000000000000000000000000000000003";
const HYPER_USDP = "0x4000000000000000000000000000000000000004";
const PARALLELIZER_FRXUSD = "0x5000000000000000000000000000000000000005";
const SUSDE = "0x6000000000000000000000000000000000000006";
const UNKNOWN = "0x7000000000000000000000000000000000000007";
const ETH_RPC = "https://ethereum.example/rpc";
const HYPER_RPC = "https://rpc.hyperliquid.xyz/evm";
const BLOCK_NUMBER = 23_000_000;
const BLOCK_TIMESTAMP = 1_757_000_000;

const TEST_DEPLOYMENTS = [
  { chain: "ethereum", vaultAddress: ETH_VAULT, expectedTokenP: ETH_USDP, rpcUrl: ETH_RPC, assets: [{ address: PARALLELIZER_FRXUSD, decimals: 18, name: "frxUSD (Ethereum branch)", risk: "low", coinId: "frxusd-frax", depType: "collateral" }] },
  { chain: "hyperevm", vaultAddress: HYPER_VAULT, expectedTokenP: HYPER_USDP, rpcUrl: HYPER_RPC, fallbackRpcUrl: HYPER_FALLBACK, assets: [{ address: SUSDE, decimals: 18, name: "sUSDe (Ethereum + HyperEVM branches)", risk: "medium", coinId: "susde-ethena", depType: "collateral" }] },
];
const oracleResult = (p: bigint) => encodeAbiParameters(Array.from({ length: 5 }, () => ({ type: "uint256" as const })), [p * 2n, p, 1n, 1n, p]);
const quoteResult = (t: `0x${string}`[], a: bigint[]) => encodeAbiParameters([{ type: "address[]" }, { type: "uint256[]" }], [t, a]);

interface ParallelizerNetworkOptions {
  pausedVaults?: string[];
  decimalsByAddress?: Record<string, bigint>;
  tokenP?: bigint;
  quoteByChain?: Record<string, string | null>;
}

function parallelizerNetwork(options: ParallelizerNetworkOptions = {}): AdapterNetworkSpec {
  const pausedVaults = (options.pausedVaults ?? []).map((v) => v.toLowerCase());
  const decimalsByAddress: Record<string, bigint> = {
    [PARALLELIZER_FRXUSD.toLowerCase()]: 18n, [SUSDE.toLowerCase()]: 18n, [UNKNOWN.toLowerCase()]: 6n, ...options.decimalsByAddress,
  };
  return {
    chains: { ethereum: ETH_RPC, hyperevm: [HYPER_RPC, HYPER_FALLBACK] },
    block: { number: BLOCK_NUMBER, timestamp: BLOCK_TIMESTAMP },
    rpc: {
      "0x1978a5ed": ({ chain }) => options.tokenP ?? BigInt(chain === "ethereum" ? ETH_USDP : HYPER_USDP),
      "0x0d126627": ({ contract }) => pausedVaults.includes(contract.toLowerCase()) ? 1n : 0n,
      "0xeb7aac5f": ({ data }) => decimalsByAddress[`0x${data.slice(-40)}`.toLowerCase()] ?? 6n,
      "0x70a08231": ({ contract }) => ({ [PARALLELIZER_FRXUSD.toLowerCase()]: 100n * 10n ** 18n, [SUSDE.toLowerCase()]: 300n * 10n ** 18n, [UNKNOWN.toLowerCase()]: 50n * 10n ** 6n }[contract] ?? null),
      "0xb7181361": ({ chain }) => encodeAbiParameters([{ type: "address[]" }], [chain === "ethereum" ? [PARALLELIZER_FRXUSD] : [SUSDE, UNKNOWN]]),
      "0x38c269eb": oracleResult(10n ** 18n),
      "0xd703a0cd": ({ chain }) => chain && options.quoteByChain && chain in options.quoteByChain
        ? options.quoteByChain[chain]!
        : (chain === "ethereum" ? quoteResult([PARALLELIZER_FRXUSD], [995_000n * 10n ** 15n]) : quoteResult([SUSDE, UNKNOWN], [800_000n * 10n ** 15n, 190_000_000n])),
    },
  };
}

function runParallel(network: AdapterNetworkSpec, validate = true) {
  return runAdapter("parallelizer-balances", "usdp-parallel", {
    network: installAdapterNetwork(network), params: { deployments: TEST_DEPLOYMENTS }, nowSec: BLOCK_TIMESTAMP,
    ...(validate ? {} : { validate: false as const }),
  });
}

describe("fetchParallelizerBalancesReserves", () => {
  it.each([1, 2])("keeps the original pin across %i HyperEVM identity failures", async (failures) => {
    const network = installAdapterNetwork(parallelizerNetwork());
    network.chainRpcs.delete("hyperevm"); // Only the deployment supplies the endpoints.
    const respond = network.fetchSpy.getMockImplementation()!;
    const attempts: [string, string][] = [];
    const sleep = vi.spyOn(abort, "sleepWithSignal").mockResolvedValue();
    network.fetchSpy.mockImplementation(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const { method, params } = JSON.parse(await request.clone().text()) as evmRpc.EvmRpcBatchCall;
      if (request.url !== ETH_RPC && method === "eth_call" && JSON.stringify(params[0]).includes("1978a5ed")) {
        attempts.push([request.url.replace(/\/$/, ""), String(params[1])]);
        if (attempts.length <= failures) return new Response("https://private.example/token?key=secret", { status: 503 });
      }
      return respond(input, init);
    });
    const run = runAdapter("parallelizer-balances", "usdp-parallel", { network, params: { deployments: TEST_DEPLOYMENTS }, nowSec: BLOCK_TIMESTAMP });
    if (failures === 2) await expect(run).rejects.toThrow(/^parallelizer-balances: hyperevm identity multicall failed \(HTTP 503\)$/);
    else expect((await run).result.metadata?.totalReserveUsd).toBe(450);
    expect(sleep.mock.calls).toEqual([[1_000, expect.any(AbortSignal)]]);
    expect(attempts).toEqual(Array(2).fill([HYPER_FALLBACK, evmRpc.toBlockTag(BLOCK_NUMBER)]));
  });

  it("enumerates balances, aggregates reviewed names, and quantifies unlinked residuals", async () => {
    const { result, network } = await runParallel(parallelizerNetwork());
    expect(result.slices).toEqual([
      expectedSlice(
        `parallelizer-balances:${SUSDE}`, "sUSDe (Ethereum + HyperEVM branches)",
        expect.closeTo(200 / 3, 8), "medium", "susde-ethena", "collateral",
      ),
      expectedSlice(
        `parallelizer-balances:${PARALLELIZER_FRXUSD}`, "frxUSD (Ethereum branch)",
        expect.closeTo(200 / 9, 8), "low", "frxusd-frax", "collateral",
      ),
      expectedSlice(
        `parallelizer-balances:${UNKNOWN}`, `Untracked Parallelizer collateral ${UNKNOWN.toLowerCase()}`,
        expect.closeTo(100 / 9, 8), "high",
      ),
    ]);
    expectWarnings(result, ["parallelizer-unlinked-collateral"]);
    expect(result.metadata).toMatchObject({
      freshnessMode: "not-applicable", totalReserveUsd: 450,
      unlinkedCollateralPct: expect.closeTo(100 / 9, 8), unknownExposurePct: expect.closeTo(100 / 9, 8),
      redemption: { capacityUsd: 450, feeBps: 100, routeStatus: "open", routeStatusSource: "onchain" },
    });
    expect(network.rpcCalls.filter((call) => call.viaMulticall)).toHaveLength(17);
    expect(network.rpcCalls.every((call) => call.viaMulticall)).toBe(true);
  });

  it("pins each chain's identity, pause and asset waves to its own advancing head", async () => {
    expect(resolveAdapterCoin("parallelizer-balances", "usdp-parallel").config.params?.deployments)
      .toContainEqual(expect.objectContaining({ chain: "hyperevm", rpcUrl: HYPER_RPC, fallbackRpcUrl: HYPER_FALLBACK }));
    const heads: Record<string, number> = { ethereum: 100, hyperevm: 200 };
    const spec = parallelizerNetwork();
    spec.rpc!["eth_getBlockByNumber:latest"] = ({ chain }) => ({ number: heads[chain!]++, timestamp: BLOCK_TIMESTAMP });
    spec.rpc!["0x0d126627"] = ({ chain, block }) => block === (chain === "ethereum" ? "0x64" : "0xc8") ? 0n : 1n;
    const { result, network } = await runParallel(spec);
    expect(result.metadata).toMatchObject({
      totalReserveUsd: 450, redemption: { capacityUsd: 450, routeStatus: "open" },
      observedBlocks: [{ chain: "ethereum", number: 100, timestamp: BLOCK_TIMESTAMP }, { chain: "hyperevm", number: 200, timestamp: BLOCK_TIMESTAMP }],
    });
    expect(heads).toEqual({ ethereum: 101, hyperevm: 201 });
    expect(network.rpcCalls.every((c) => c.block === (c.chain === "ethereum" ? "0x64" : "0xc8"))).toBe(true);
  });

  it("retains an injected Ethereum pin but establishes a separate HyperEVM pin", async () => {
    const spec = parallelizerNetwork();
    spec.rpc!["eth_getBlockByNumber:latest"] = ({ chain }) => {
      if (chain === "ethereum") throw new Error("must retain the original Ethereum pin");
      return { number: 200, timestamp: BLOCK_TIMESTAMP };
    };
    const { result, network } = await runAdapter("parallelizer-balances", "usdp-parallel", {
      network: spec, params: { deployments: TEST_DEPLOYMENTS }, nowSec: BLOCK_TIMESTAMP,
      ctx: { observedBlock: { chain: "ethereum", number: 77, timestamp: BLOCK_TIMESTAMP - 60 } },
    });
    expect(result.metadata?.observedBlocks).toEqual([
      { chain: "ethereum", number: 77, timestamp: BLOCK_TIMESTAMP - 60 }, { chain: "hyperevm", number: 200, timestamp: BLOCK_TIMESTAMP },
    ]);
    expect(network.rpcCalls.every((c) => c.block === (c.chain === "ethereum" ? "0x4d" : "0xc8"))).toBe(true);
  });

  it("rejects the complete book when one deployment cannot establish a pin", async () => {
    const spec = parallelizerNetwork();
    spec.rpc!["hyperevm:eth_getBlockByNumber:latest"] = null;
    await expect(runParallel(spec)).rejects.toThrow("hyperevm observation block header");
  });

  it("degrades the route and excludes a paused deployment's basket from capacity", async () => {
    const { result } = await runParallel(parallelizerNetwork({ pausedVaults: [HYPER_VAULT] }));
    expect(result.slices.map((s) => s.name)).toContain("sUSDe (Ethereum + HyperEVM branches)");
    expect(result.metadata).toMatchObject({ totalReserveUsd: 450, redemption: { capacityUsd: 100, feeBps: 50, routeStatus: "degraded", routeStatusReason: expect.any(String) } });
  });

  it("pauses the route with zero capacity when every deployment is paused", async () => {
    const { result } = await runParallel(parallelizerNetwork({ pausedVaults: [ETH_VAULT, HYPER_VAULT] }));
    expect(result.metadata).toMatchObject({ totalReserveUsd: 450, redemption: { capacityUsd: 0, routeStatus: "paused" } });
    expect(result.metadata?.redemption?.feeBps).toBeUndefined();
  });

  it("fails closed when quoteRedemptionCurve returns an unlisted token or invalid payout", async () => {
    await expect(runParallel(parallelizerNetwork({ quoteByChain: { ethereum: quoteResult(["0x9000000000000000000000000000000000000009"], [995_000_000_000_000_000n]) } }), false)).rejects.toThrow("unlisted token");
    await expect(runParallel(parallelizerNetwork({ quoteByChain: { ethereum: quoteResult([PARALLELIZER_FRXUSD], [0n]) } }), false)).rejects.toThrow("invalid redemption quote value");
  });

  it("fails closed when configured decimals disagree with the vault's on-chain decimals", async () => {
    await expect(runParallel(parallelizerNetwork({ decimalsByAddress: { [PARALLELIZER_FRXUSD.toLowerCase()]: 6n } }), false)).rejects.toThrow("decimals mismatch (6 != 18)");
  });

  it("fails closed when a deployment identity changes", async () => {
    await expect(runParallel(parallelizerNetwork({ tokenP: BigInt("0xdead") }), false)).rejects.toThrow("tokenP identity mismatch");
  });

  it("rejects a renamed collateral-list field instead of publishing a plausible snapshot", async () => {
    const spec = parallelizerNetwork();
    spec.rpc!["0xb7181361"] = null;
    await expect(runParallel(spec, false)).rejects.toThrow("getCollateralList");
  });
});
