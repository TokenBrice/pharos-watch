import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeAbiParameters, parseAbiParameters } from "viem/utils";
import { mockFetchStrict } from "@shared/test-utils/mock-fetch";
import { uint256, addressWord, chainRpcs } from "./safety-score-v9-supply-observation.test-support";
import * as evm from "../evm-rpc";
import * as nativeSupply from "../chain-observation";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { CHAIN_META } from "@shared/types/chain-identity";
import {
  buildXautTransparencySource,
  XAUT0_ADAPTER_ADDRESS,
  XAUT0_ADAPTER_IMPLEMENTATION_ADDRESS,
  XAUT0_ADAPTER_IMPLEMENTATION_CODE_SHA256,
  XAUT0_ADAPTER_RUNTIME_CODE_SHA256,
  XAUT0_LAYERZERO_ENDPOINT_ADDRESS,
  XAUT_CANONICAL_IMPLEMENTATION_ADDRESS,
  XAUT_CANONICAL_IMPLEMENTATION_CODE_SHA256,
  XAUT_CANONICAL_RUNTIME_CODE_SHA256,
  XAUT_CANONICAL_TOKEN_ADDRESS,
  XAUT_SUPPLY_ATTRIBUTION_MAX_AGE_SEC,
  XAUT_TRANSPARENCY_SOURCE_ID,
  XAUT_TREASURY_ADDRESS,
} from "../safety-score-v9/xaut-supply-attribution-contract";
import { readAttributionEvidence } from "../safety-score-v9/xaut-attribution-evidence";
import * as observer from "../safety-score-v9/xaut-supply-observer";
import { expectRecentPinRouting } from "../../test-helpers/recent-pin-routing";
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const BLOCK_NUMBER = 25_601_844;
const BLOCK_TIME_SEC = 1_784_887_019;
const BLOCK_HASH = `0x${"ab".repeat(32)}` as const;
const TOTAL_SUPPLY_RAW = 707_747_089_000n;
const TREASURY_BALANCE_RAW = 94_923_429_468n;
const LOCKED_SUPPLY_RAW = 29_720_802_896n;
const AGGREGATE_SUPPLY_USD = 2_480_000_000;
const OFT = "0x21caef8a43163eea865baee23b9c2e327696a3bf";
const HEADER = { number: BLOCK_NUMBER, timestamp: BLOCK_TIME_SEC, hash: BLOCK_HASH };
const CODES: Record<string, `0x${string}`> = {
  [XAUT_CANONICAL_TOKEN_ADDRESS]: "0x01",
  [XAUT0_ADAPTER_ADDRESS]: "0x02",
  [XAUT_CANONICAL_IMPLEMENTATION_ADDRESS]: "0x03",
  [XAUT0_ADAPTER_IMPLEMENTATION_ADDRESS]: "0x04",
};

function implementationSlot(address: unknown) {
  return addressWord(address === XAUT_CANONICAL_TOKEN_ADDRESS
    ? XAUT_CANONICAL_IMPLEMENTATION_ADDRESS : XAUT0_ADAPTER_IMPLEMENTATION_ADDRESS);
}

function observe(
  dependencies: Parameters<typeof observer.observeXautRepresentationGroupSupplyAttributionAttempt>[1],
  { aggregateSupplyUsd = AGGREGATE_SUPPLY_USD, scoringClockSec = BLOCK_TIME_SEC + 100 } = {},
) {
  return observer.observeXautRepresentationGroupSupplyAttributionAttempt({
    aggregateSupplyUsd, scoringClockSec, registryFingerprint: "a".repeat(64), chainRpcs: chainRpcs(),
  }, dependencies);
}

function transparencyBody({ sourceTimestampSec = BLOCK_TIME_SEC - 100, ...overrides }: {
  sourceTimestampSec?: number; totalAuthorized?: string | number; notIssued?: string | number; quarantined?: string | number;
} = {}): string {
  return JSON.stringify({ data_formatted: [{ id: sourceTimestampSec, iso: "xaut", blockChains: [
    { name: "Ethereum", totalAuthorized: "707747.089", notIssued: "94923.429468", quarantined: 0, ...overrides },
  ] }] });
}

interface OnchainSupplyOverrides {
  totalSupplyRaw?: bigint;
  treasuryBalanceRaw?: bigint;
  adapterToken?: string;
}

function requireStateHash(options?: evm.EvmRpcOptions): void {
  if (options?.stateBlockHash !== BLOCK_HASH) throw new Error("Unexpected XAUT state hash");
}

function observerDependencies(onchain: OnchainSupplyOverrides = {}) {
  const fetchEvmBlockHeader = vi.fn().mockResolvedValue({ ...HEADER });
  const fetchEvmMulticall3Aggregate3AtBlock = vi.fn(async (
    chainId: string | undefined, calls: readonly evm.EvmMulticall3Call[], block?: number | "latest",
    options?: evm.EvmRpcOptions,
  ) => {
    if (chainId !== "ethereum" || block !== BLOCK_NUMBER) throw new Error("Unexpected XAUT block");
    requireStateHash(options);
    const token = XAUT_CANONICAL_TOKEN_ADDRESS, adapter = XAUT0_ADAPTER_ADDRESS;
    const values: Record<string, `0x${string}`> = {
      [`${token}:0x18160ddd`]: uint256(onchain.totalSupplyRaw ?? TOTAL_SUPPLY_RAW),
      [`${token}:0x313ce567`]: uint256(6n),
      [`${token}:0x70a082310000000000000000000000005754284f345afc66a98fbb0a0afe71e0f007b949`]: uint256(onchain.treasuryBalanceRaw ?? TREASURY_BALANCE_RAW),
      [`${token}:0x70a08231000000000000000000000000b9c2321bb7d0db468f570d10a424d1cc8efd696c`]: uint256(LOCKED_SUPPLY_RAW),
      [`${adapter}:0xbb0b6a53${uint256(30168n).slice(2)}`]: "0x07d14aef03aacfde37c37ac84805f0265d8936e95426b86af95b082f5a567f00",
      [`${adapter}:0xbb0b6a53${uint256(30343n).slice(2)}`]: "0x90d9ff1c7814705fcc74f8b7598476d65f3b9536fc132729b0606f0be82e617f",
      [`${adapter}:0xfc0c546a`]: addressWord(onchain.adapterToken ?? token),
      [`${adapter}:0x5e280f11`]: addressWord("0x1a44076050125825900e736c501f859c50fe728c"),
    };
    return calls.map((call) => {
      const value = values[`${call.target.toLowerCase()}:${call.callData}`] ??
        (call.target === adapter && call.callData.startsWith("0xbb0b6a53") ? addressWord(OFT) : null);
      if (!value) throw new Error("Unexpected XAUT request");
      return { label: call.label, success: true, returnData: value };
    });
  });
  const fetchEvmCodeAtBlock = vi.fn(
    async (_chainId: string | undefined, address: string, _block?: number | "latest", options?: evm.EvmRpcOptions) => {
      requireStateHash(options);
      return CODES[address.toLowerCase()] ?? null;
    },
  );
  const fetchEvmStorageAtBlock = vi.fn(
    async (_chainId: string | undefined, address: string, _slot: string, _block?: number | "latest", options?: evm.EvmRpcOptions) => {
      requireStateHash(options);
      return implementationSlot(address.toLowerCase());
    },
  );
  const hashes = [XAUT_CANONICAL_RUNTIME_CODE_SHA256, XAUT0_ADAPTER_RUNTIME_CODE_SHA256,
    XAUT_CANONICAL_IMPLEMENTATION_CODE_SHA256, XAUT0_ADAPTER_IMPLEMENTATION_CODE_SHA256];
  return {
    fetchEvmBlockHeader, fetchEvmMulticall3Aggregate3AtBlock, fetchEvmCodeAtBlock, fetchEvmStorageAtBlock,
    sha256HexFromBytes: vi.fn((bytes: Uint8Array) => hashes[bytes[0] - 1] ?? "0".repeat(64)),
    fetchTetherTransparencyText: vi.fn().mockResolvedValue(transparencyBody()),
  };
}

describe("XAUT representation-group supply observer", () => {
  it("parses the configured XAUT Ethereum disclosure as exact six-decimal raw units", () => {
    const parse = (body: string) => observer.parseXautTransparencyDisclosure(JSON.parse(body));
    expect(parse(transparencyBody())).toEqual({
      sourceTimestampSec: BLOCK_TIME_SEC - 100,
      totalAuthorizedRaw: TOTAL_SUPPLY_RAW.toString(),
      notIssuedRaw: TREASURY_BALANCE_RAW.toString(),
      quarantinedRaw: "0",
    });
    expect(parse(transparencyBody({ totalAuthorized: "707747.0890001" }))).toBeNull();
    expect(buildXautTransparencySource()).toMatchObject({
      sourceId: XAUT_TRANSPARENCY_SOURCE_ID,
      url: "https://app.tether.to/transparency.json",
    });
  });

  it("binds one finalized block to token, adapter, inventory, and conserved supply", async () => {
    const dependencies = observerDependencies();
    const attempt = await observe(dependencies);

    expect(attempt.status).toBe("accepted");
    if (attempt.status !== "accepted") return;
    expect(attempt.attribution).toMatchObject({
      model: "canonical-lock-mint-group-partition-v2",
      observedAtSec: BLOCK_TIME_SEC,
      observation: {
        blockNumber: BLOCK_NUMBER,
        blockHash: BLOCK_HASH,
        canonicalTokenAddress: XAUT_CANONICAL_TOKEN_ADDRESS,
        treasuryAddress: XAUT_TREASURY_ADDRESS,
        treasuryBalanceRaw: TREASURY_BALANCE_RAW.toString(),
        adapterAddress: XAUT0_ADAPTER_ADDRESS,
        adapterTokenAddress: XAUT_CANONICAL_TOKEN_ADDRESS,
        adapterEndpointAddress: XAUT0_LAYERZERO_ENDPOINT_ADDRESS,
        disclosure: {
          sourceId: XAUT_TRANSPARENCY_SOURCE_ID,
          sourceConfigDigest:
            buildXautTransparencySource()!.configDigest,
          sourceTimestampSec: BLOCK_TIME_SEC - 100,
          responseSha256: "0".repeat(64),
          totalAuthorizedRaw: TOTAL_SUPPLY_RAW.toString(),
          notIssuedRaw: TREASURY_BALANCE_RAW.toString(),
          quarantinedRaw: "0",
        },
      },
      representationGroup: {
        representationId: "xaut0-omnichain",
        riskTier: "external-lock-mint",
      },
    });
    expect(attempt.attribution.representationGroup.routeIds).toHaveLength(14);
    const { canonical, representationGroup } = attempt.attribution;
    expect(canonical.currentSupplyUsd + representationGroup.currentSupplyUsd).toBe(AGGREGATE_SUPPLY_USD);
    expect(representationGroup.currentSupplyUsd / AGGREGATE_SUPPLY_USD).toBeCloseTo(0.04849813227, 10);
    expect(dependencies.fetchTetherTransparencyText).toHaveBeenCalledWith("https://app.tether.to/transparency.json", undefined);
    expect(dependencies.fetchEvmMulticall3Aggregate3AtBlock).toHaveBeenCalledWith("ethereum", expect.any(Array), BLOCK_NUMBER,
      expect.objectContaining({ chainRpcs: expect.any(Map), stateBlockHash: BLOCK_HASH }));
    const options = dependencies.fetchEvmMulticall3Aggregate3AtBlock.mock.calls[0][3]!;
    expect(options.recentStatePin).toEqual({ chainId: "ethereum",
      header: HEADER,
      finalized: HEADER,
      observedAtSec: BLOCK_TIME_SEC + 100, maxAgeSec: XAUT_SUPPLY_ATTRIBUTION_MAX_AGE_SEC });
    const { fetchEvmCodeAtBlock: code, fetchEvmStorageAtBlock: storage } = dependencies;
    expect(code.mock.calls.map(([, address]) => address)).toEqual(Object.keys(CODES));
    expect(storage).toHaveBeenCalledTimes(2);
    for (const args of [...code.mock.calls, ...storage.mock.calls]) {
      expect(args.at(-2)).toBe(BLOCK_NUMBER);
      expect(args.at(-1)).toMatchObject({ stateBlockHash: BLOCK_HASH });
    }
    await expectRecentPinRouting(options);
    expect(dependencies.fetchEvmBlockHeader).toHaveBeenNthCalledWith(1, "ethereum", "finalized", expect.any(Object));
    expect(dependencies.fetchEvmBlockHeader).toHaveBeenLastCalledWith("ethereum", BLOCK_NUMBER, expect.any(Object));
    expect(dependencies.sha256HexFromBytes).toHaveBeenCalledWith(new TextEncoder().encode(transparencyBody()));
  });

  it.each([true, false])("keeps state on the admitted fork when EIP-1898 support is %s", async supportsHash => {
    vi.spyOn(Date, "now").mockReturnValue((BLOCK_TIME_SEC + 100) * 1_000);
    const selectors: unknown[] = [];
    const transport = mockFetchStrict([{ match: request => new URL(request.url).href === "https://ethereum.example/", respond: async request => {
      const rpc = await request.json() as { id: number; method: string; params: unknown[] };
      const selector = rpc.params[rpc.method === "eth_getStorageAt" ? 2 : 1];
      selectors.push(selector);
      const pinned = typeof selector === "object" && selector !== null && "blockHash" in selector &&
        selector.blockHash === BLOCK_HASH && "requireCanonical" in selector && selector.requireCanonical === true;
      if (pinned && !supportsHash) return { body: { jsonrpc: "2.0", id: rpc.id, error: { code: -32602, message: "EIP-1898 unsupported" } } };
      let result: `0x${string}`;
      if (rpc.method === "eth_call") {
        const call = rpc.params[0];
        if (!call || typeof call !== "object" || !("to" in call) || call.to !== evm.MULTICALL3_ADDRESS) throw new Error("Unexpected direct XAUT call");
        // Numbered reads see a different fork despite unchanged header rechecks.
        const values = [uint256(1_000_000_000n), uint256(6n), uint256(0n),
          uint256(pinned ? 100_000_000n : 200_000_000n),
          addressWord(XAUT_CANONICAL_TOKEN_ADDRESS), addressWord(XAUT0_LAYERZERO_ENDPOINT_ADDRESS)];
        result = encodeAbiParameters(parseAbiParameters("(bool success,bytes returnData)[]"),
          [values.map(returnData => ({ success: true, returnData }))]);
      } else if (rpc.method === "eth_getCode" && typeof rpc.params[0] === "string" && CODES[rpc.params[0]]) {
        result = CODES[rpc.params[0]]!;
      } else if (rpc.method === "eth_getStorageAt") {
        result = implementationSlot(rpc.params[0]);
      } else throw new Error(`Unexpected XAUT RPC method ${rpc.method}`);
      return { body: { jsonrpc: "2.0", id: rpc.id, result } };
    } }]);
    const { fetchEvmBlockHeader, sha256HexFromBytes } = observerDependencies();
    const result = await observe({
      fetchEvmBlockHeader, sha256HexFromBytes,
      fetchTetherTransparencyText: async () => transparencyBody({ totalAuthorized: "1000", notIssued: "0" }),
    }, { aggregateSupplyUsd: 1000 });
    if (supportsHash) {
      expect(result).toMatchObject({ status: "accepted", attribution: { representationGroup: { currentSupplyUsd: 100 } } });
      expect(selectors).toHaveLength(7);
    } else {
      expect(result).toMatchObject({ status: "rejected", rejectionCode: "deployment-state-unavailable" });
      expect(result).not.toHaveProperty("attribution");
      expect(selectors.length).toBeGreaterThan(0);
    }
    for (const selector of selectors) expect(selector).toEqual({ blockHash: BLOCK_HASH, requireCanonical: true });
    transport.assertAllRoutesUsed();
  });

  it.each([
    ["transparency-source-unavailable", null, null],
    ["transparency-payload-invalid", "{}", null],
    ["transparency-clock-skew", transparencyBody({ sourceTimestampSec: BLOCK_TIME_SEC + 101 }), BLOCK_TIME_SEC + 101],
    ["transparency-stale", transparencyBody({ sourceTimestampSec: BLOCK_TIME_SEC - 604_801 }), BLOCK_TIME_SEC - 604_801],
    ["transparency-liability-state-invalid", transparencyBody({ quarantined: "0.000001" }), null],
    ["transparency-onchain-mismatch", transparencyBody({ notIssued: "94923.429467" }), null],
  ] as const)("rejects %s", async (rejectionCode, body, rejectedSourceObservedAtSec) => {
    const dependencies = observerDependencies();
    dependencies.fetchTetherTransparencyText.mockResolvedValueOnce(body);
    await expect(observe(dependencies, { scoringClockSec: BLOCK_TIME_SEC })).resolves.toMatchObject({
      status: "rejected", rejectionCode, rejectedSourceObservedAtSec,
    });
    if (rejectionCode === "transparency-stale") expect(dependencies.fetchEvmBlockHeader).not.toHaveBeenCalled();
  });

  it("reconciles a treasury-only mint after the daily disclosure on the circulating liability", async () => {
    const observeSupply = (onchain?: OnchainSupplyOverrides) => {
      const dependencies = observerDependencies(onchain);
      // The oldest disclosure still accepted: seven days at the scoring clock.
      dependencies.fetchTetherTransparencyText.mockResolvedValue(transparencyBody({ sourceTimestampSec: BLOCK_TIME_SEC - 604_700 }));
      return observe(dependencies);
    };
    // Tether's 2026-09-28 treasury mint.
    const treasuryMintRaw = 119_670_541_000n;
    const baseline = await observeSupply();
    const minted = await observeSupply({
      totalSupplyRaw: TOTAL_SUPPLY_RAW + treasuryMintRaw,
      treasuryBalanceRaw: TREASURY_BALANCE_RAW + treasuryMintRaw,
    });
    if (baseline.status !== "accepted" || minted.status !== "accepted") {
      throw new Error("expected both XAUT observations to be accepted");
    }
    expect(minted.attribution.observation).toMatchObject({
      canonicalTotalSupplyRaw: (TOTAL_SUPPLY_RAW + treasuryMintRaw).toString(),
      treasuryBalanceRaw: (TREASURY_BALANCE_RAW + treasuryMintRaw).toString(),
      disclosure: baseline.attribution.observation.disclosure,
    });
    for (const key of ["canonical", "representationGroup"] as const) expect(minted.attribution[key]).toEqual(baseline.attribution[key]);
    await expect(observeSupply({ totalSupplyRaw: TOTAL_SUPPLY_RAW + treasuryMintRaw }))
      .resolves.toMatchObject({ status: "rejected", rejectionCode: "transparency-onchain-mismatch" });
  });

  it("rejects adapter identity drift", async () => {
    const dependencies = observerDependencies({ adapterToken: "0x0000000000000000000000000000000000000001" });
    await expect(observe(dependencies)).resolves.toMatchObject({
      status: "rejected",
      rejectionCode: "deployment-identity-mismatch",
    });
  });

  it.each(["ok", "drift", "skew", "wrong-chain", "wrong-eid", "stale"])("checks issuer and Tenet receipt stocks (%s)", async mode => {
    const drift = mode === "drift";
    const contracts = ACTIVE_META_BY_ID.get("xaut-tether")!.contracts!;
    const token = contracts.find(c => c.chain === "monad")!.address;
    const names: Record<string, string> = { solana: "Solana", ton: "TON", hyperliquid: "HyperCore" };
    const eids: Record<string, number> = { ethereum: 30101, solana: 30168, ton: 30343, monad: 30390, zero: 33002,
      arbitrum: 30110, avalanche: 30106, bsc: 30102, celo: 30125, conflux: 30212, hyperevm: 30367,
      ink: 30339, plasma: 30383, polygon: 30109, stable: 30396 };
    const native = [...contracts, { chain: "zero", address: token }].map(({ chain, address }) => {
      const chainId = chain === "zero" ? 33002 : CHAIN_META[chain].evmChainId ?? undefined;
      const isSource = chain === "ethereum";
      const oft = chain === "ton" ? "EQCQ2f8ceBRwX8x0-LdZhHbWXzuVNvwTJymwYG8L6C5hf_5V"
        : chain === "solana" ? "XWxJJE6Dq8EgdnhMWYU587f7St4HJuWbBHPstV2GtKR"
        : drift && (isSource || chain === "monad") ? token : isSource ? XAUT0_ADAPTER_ADDRESS : OFT;
      return { name: names[chain] ?? chain, chainId, isSource, lzEid: chain === "hyperliquid" ? undefined : String(eids[chain]),
        contracts: [{ name: isSource ? "Source Token (XAUT)" : "Token", address },
          ...(chain === "hyperliquid" ? [] : [{ name: isSource ? "OFT Adapter" : "OFT", address: oft }])] };
    });
    vi.spyOn(evm, "resolveClosestBlockAtOrBeforeTimestamp").mockResolvedValue(777);
    vi.spyOn(evm, "fetchEvmBlockHeader").mockResolvedValue({ ...HEADER, number: 777 });
    vi.spyOn(evm, "fetchEvmMulticall3Aggregate3AtBlock").mockImplementation(async (chain, calls, _, options) => {
      requireStateHash(options);
      const id = CHAIN_META[chain!]?.evmChainId ?? (mode === "wrong-chain" ? 143 : 33002);
      const words = [uint256(BigInt(id)), uint256(chain === "monad" ? 0n : 10n), uint256(6n),
        addressWord(calls[1].target), uint256(6n), addressWord(XAUT0_ADAPTER_ADDRESS), addressWord(OFT), uint256(7n)];
      return calls.map(({ label }, i) => ({ label, success: true, returnData: words[i] }));
    });
    vi.spyOn(evm, "fetchEvmCallHexAtBlock").mockImplementation(async (chain, _, _data, _block, options) => {
      requireStateHash(options);
      const net = chain === "eip155:33002" ? "zero" : chain!;
      return uint256(BigInt(eids[mode === "wrong-eid" && net === "celo" ? "monad" : net]!));
    });
    vi.spyOn(nativeSupply, "fetchTonJettonSupply").mockResolvedValue({ blockTimestampSec: BLOCK_TIME_SEC - (mode === "skew" ? 121 : 120),
      rawSupply: 5n, masterchainSeqno: 42, decimals: 6, blockHash: "ton", responseSha256: "a".repeat(64) });
    const sourceTimestampSec = BLOCK_TIME_SEC - 604_800 - Number(mode === "stale");
    const transport = mockFetchStrict([
      { match: "https://app.tether.to/transparency.json", body: { ...JSON.parse(transparencyBody({ sourceTimestampSec })),
        data: { xaut: { id: sourceTimestampSec, currency_iso: "xaut", totaltokens_eth: "707747.089",
          reserve_balance_eth: drift ? "94923.429469" : "94923.429468", quarantined_eth: 0 } } } },
      { match: "https://gold.tether.to/api/stats", body: { success: true, data: { marketCap: 1, massKg: 2, barsCount: 3 } } },
      { match: "https://docs.tenet.network/api/deployments", body: { xaut0: { native, legacyMesh: [] } } },
    ]);
    const read = observer.readXautLockMintState, mocks = observerDependencies({ treasuryBalanceRaw: TREASURY_BALANCE_RAW + BigInt(drift) });
    vi.spyOn(observer, "readXautLockMintState").mockImplementation(input => read(input, mocks));
    const row = { deploymentKey: `monad:${token}`, status: "accepted" as const, rawTokenUnits: "0", decimals: 6,
      blockNumber: "777", blockHash: BLOCK_HASH, observedAtSec: BLOCK_TIME_SEC };
    const result = await readAttributionEvidence({ clockSec: BLOCK_TIME_SEC, signal: new AbortController().signal,
      observations: [row, ...(drift ? [row] : []),
        { ...row, deploymentKey: "solana:" + contracts.find(c => c.chain === "solana")!.address }] });
    expect(result.sources.transparency).toMatchObject({ observedAtSec: sourceTimestampSec, rejection: mode === "stale" ? "transparency-stale" : null,
      rawMirror: { issue: drift ? "transparency-amount-mismatch" : null } });
    expect(result.sources.goldStats.blockers).toContain("gold-stats-no-observation-clock");
    expect(result.sources.lockbox).toMatchObject({ state: { adapterLockedSupplyRaw: String(LOCKED_SUPPLY_RAW) },
      identityAndLiabilityComparison: drift ? "transparency-onchain-mismatch" : "matched" });
    expect(result.deployments.find(d => d.deploymentKey === row.deploymentKey)).toMatchObject({
      rawTokenUnits: drift ? null : "0", issues: drift ? ["lockbox-peer-mismatch", "quantity-duplicate"] : [] });
    expect(result.deployments.find(d => d.tenet?.chainId === 33002)).toMatchObject({
      ethereumPeer: OFT, rawTokenUnits: null, issues: ["unreviewed-deployment", "quantity-missing"] });
    expect(result.blockers.includes("tenet-lockbox-identity-mismatch")).toBe(drift);
    expect(result.tenetStock).toMatchObject({
      destinationStockRaw: ["ok", "stale"].includes(mode) ? "115" : null,
      lockboxMinusStockRaw: mode === "ok" ? String(LOCKED_SUPPLY_RAW - 115n) : null,
    });
    expect(result.tenetStock.receipts.find(r => r.deploymentKey.startsWith("hyperevm:"))?.stock)
      .toMatchObject({ rawTokenUnits: "10", systemEscrow: { heldRaw: "7", outsideRaw: "3" } });
    expect(JSON.parse(JSON.stringify(result))).toMatchObject({ status: "diagnostic-only", observedQuantityCount: drift ? 1 : 3 });
    transport.assertAllRoutesUsed();
  });

  it("withholds a Tenet registry with an unreviewed lockbox and a rejected quantity", async () => {
    const network = { name: "Zero", chainId: 33002, lzEid: "1",
      contracts: ["Token", "OFT", "OFT Adapter"].map(name => ({ name, address: OFT })) };
    mockFetchStrict([
      { match: "https://app.tether.to/transparency.json", body: {} }, { match: "https://gold.tether.to/api/stats", body: {} },
      { match: "https://docs.tenet.network/api/deployments", body: { xaut0: { native: [network, network], legacyMesh: [] } } },
    ]);
    vi.spyOn(observer, "readXautLockMintState").mockRejectedValue(new Error("offline"));
    const result = await readAttributionEvidence({ clockSec: BLOCK_TIME_SEC, signal: new AbortController().signal, observations: [{
      deploymentKey: `ethereum:${XAUT_CANONICAL_TOKEN_ADDRESS}`, status: "rejected", rejectionCode: "x" } as never] });
    expect(result.blockers).toEqual(expect.arrayContaining(["tenet-payload-invalid", "quantity-rejected"]));
    expect(result.tenetStock.destinationStockRaw).toBeNull();
  });

  it("rejects stale finalized state and a changed confirmation hash", async () => {
    const stale = observerDependencies();
    const scoringClockSec = BLOCK_TIME_SEC + XAUT_SUPPLY_ATTRIBUTION_MAX_AGE_SEC + 1;
    await expect(observe(stale, { scoringClockSec })).resolves.toMatchObject({
      status: "rejected",
      rejectionCode: "observation-stale",
      rejectedSourceObservedAtSec: BLOCK_TIME_SEC,
    });
    expect(stale.fetchEvmMulticall3Aggregate3AtBlock).not.toHaveBeenCalled();

    const reorg = observerDependencies();
    reorg.fetchEvmBlockHeader
      .mockResolvedValueOnce({ ...HEADER })
      .mockResolvedValueOnce({ ...HEADER, hash: `0x${"cd".repeat(32)}` });
    await expect(observe(reorg)).resolves.toMatchObject({
      status: "rejected",
      rejectionCode: "finalized-block-unavailable",
    });
  });
});
