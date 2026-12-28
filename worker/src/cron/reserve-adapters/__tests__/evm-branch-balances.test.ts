import { URL } from "node:url";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { describe, it, expect } from "vitest";
import { toFunctionSelector } from "viem/utils";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { mockD1Strict } from "@shared/test-utils/mock-d1";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import babelFish from "@shared/data/stablecoins/coins/xusd-babelfish.json";
import usual from "@shared/data/stablecoins/coins/usd0-usual.json";
import {
  abiWord,
  abiWords,
  expectedSlice,
  expectAdapterWarning,
  runAdapter,
  expectWarnings,
  installAdapterNetwork,
  type AdapterNetwork,
  type AdapterNetworkSpec,
  type AdapterRpcCall,
  type AdapterRpcValue,
} from "./reserve-adapter.test-support";
import { hasFatalWarnings } from "../validate";
import { adaptBranchBalanceReserves, readBranchBalanceParams } from "../branch-balances";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import usualWire from "./fixtures/usual-circular-oct7-2026.json";
import usualContext from "./fixtures/usual-production-oct7-2026.json";

interface XusdRpcCapture {
  block: { result: { number: string; timestamp: string; hash: string } };
  reads: { method: string; params: [{ to: string; data: string }, string]; response: { result: string } | { error: object } }[];
}
const xusdWire = readGzipJsonFixture<XusdRpcCapture>(new URL("./fixtures/xusd-balances-oct7-2026.json.gz", import.meta.url));
const xusdDecimals = readGzipJsonFixture<XusdRpcCapture>(new URL("./fixtures/xusd-decimals-oct7-2026.json.gz", import.meta.url));

const coin = { id: "test-coin" } as unknown as StablecoinMeta;
const ADDR_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ADDR_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const ADDR_C = "0xcccccccccccccccccccccccccccccccccccccccc";
const ADDR_D = "0xdddddddddddddddddddddddddddddddddddddddd";
const HONEY_FACTORY = "0xa4afef880f5ce1f63c9fb48f661e27f8b4216401";
const HONEY_TOKEN = "0xfcbd14dc51f0a4d49d5e53c2e0950e0bc26d0dce";
const HONEY_ASSET = "0x549943e04f40284185054145c6e4e9568c1d3241";
const HONEY_VAULT = "0x90bc07408f5b5eac4de38af76ea6069e1fcee363";
const WAD = 10n ** 18n, NOW_SEC = 1_700_000_000;
const BERACHAIN_RPC_URL = "https://rpc.example/berachain", ROOTSTOCK_RPC_URL = "https://rpc.example/rootstock";
const BALANCE_OF_SELECTOR = toFunctionSelector("balanceOf(address)"), DECIMALS_SELECTOR = toFunctionSelector("decimals()");
const PRICES_BASE = "https://coins.llama.fi/prices/current";
const REVIEWED_CENSUS = { kind: "reviewed-roster", reviewedAt: "2023-11-13", sourceUrls: ["https://example.com/census"] };
const UNKNOWN_SLICE = { name: "Unclassified or unavailable reserve residual", pct: 100, risk: "high" };
function testAddress(suffix: string) {
  return `0x${suffix.padStart(40, "0")}`;
}

const addressWord = (address: string) => BigInt(address);
const uintArrayResult = (values: bigint[]) => abiWords(32n, BigInt(values.length), ...values);
const callArg = (call: AdapterRpcCall) => BigInt(`0x${call.data.slice(10)}`);
const callAddressArg = (call: AdapterRpcCall) => `0x${call.data.slice(-40)}`;
const assetKey = (chain: string, address: string) => `${chain}:${address.toLowerCase()}`;
function ethToken(address: string, decimals: number) {
  return { chain: "ethereum", address, decimals };
}

const wstEthBranch = (overrides: Record<string, unknown> = {}) => ({ name: "wstETH", holder: ADDR_A, token: ethToken(ADDR_B, 18), risk: "low", ...overrides });
const wbtcBranch = (overrides: Record<string, unknown> = {}) => ({ name: "WBTC", holder: ADDR_C, token: ethToken(ADDR_D, 8), risk: "medium", ...overrides });
const honeyBranch = (overrides: Record<string, unknown> = {}) => ({ name: "USDC.e", holder: HONEY_VAULT, token: { chain: "berachain", address: HONEY_ASSET, decimals: 6 }, risk: "low", priceUsd: 1, ...overrides });
const usdcBranch = (overrides: Record<string, unknown> = {}) => ({ name: "USDC branch", holder: ADDR_A, token: ethToken(ADDR_B, 6), risk: "low", coinId: "usdc-circle", ...overrides });

function makeBranchConfig(branches?: unknown[], options: { chain?: string; params?: Record<string, unknown> } = {}): LiveReservesConfig {
  return {
    adapter: "evm-branch-balances", version: 1, semantics: "collateral-mix",
    inputs: { primary: { kind: "onchain-evm", chain: options.chain ?? "ethereum", rpcMode: "public-rpc" } },
    params: { ...(branches === undefined ? {} : { branches }), ...options.params },
  } as LiveReservesConfig;
}

function makeHoneyConfig(opts: { branches?: unknown[]; maxAssets?: number; stableAssets?: Array<{ address: string; decimals: number }>; census?: boolean } = {}): LiveReservesConfig {
  return makeBranchConfig(opts.branches ?? [honeyBranch()], {
    chain: "berachain",
    params: {
      ...(opts.census ? { census: REVIEWED_CENSUS } : {}),
      redemptionCapacity: {
        kind: "honey-factory-vaults", factoryAddress: HONEY_FACTORY, expectedHoneyAddress: HONEY_TOKEN,
        maxAssets: opts.maxAssets ?? 4, stableAssets: opts.stableAssets ?? [{ address: HONEY_ASSET, decimals: 6 }],
        sourceUrls: ["https://docs.berachain.com/general/tokens/honey"],
      },
    },
  });
}

function priceJson(entries: Record<string, number>): Record<string, unknown> {
  const coins = Object.fromEntries(Object.entries(entries).map(([k, price]) => [k, { price, timestamp: NOW_SEC, confidence: 0.99 }]));
  return { [`${PRICES_BASE}/${Object.keys(coins).sort().join(",")}`]: { coins } };
}

function ethereumPrice(address: string, price: number) {
  return priceJson({ [assetKey("ethereum", address)]: price });
}

interface BranchRpcOptions { balances?: Record<string, bigint | null>; decimals?: Record<string, bigint | null>; extra?: Record<string, AdapterRpcValue>; }
function branchRpc(options: BranchRpcOptions = {}): Record<string, AdapterRpcValue> {
  const rpc: Record<string, AdapterRpcValue> = {};
  for (const [token, balance] of Object.entries(options.balances ?? {})) {
    rpc[`${token}:${BALANCE_OF_SELECTOR}`] = balance;
    rpc[`${token}:${DECIMALS_SELECTOR}`] = null;
  }
  for (const [token, decimals] of Object.entries(options.decimals ?? {})) rpc[`${token}:${DECIMALS_SELECTOR}`] = decimals;
  return { ...rpc, ...options.extra };
}

const singleTokenRpc = (token: string, balance: bigint | null, decimals: bigint | null, extra?: BranchRpcOptions["extra"]) =>
  branchRpc({ balances: { [token]: balance }, decimals: { [token]: decimals }, extra });

interface HoneyOptions {
  assetCount?: number; assetAddresses?: string[]; vaultAddresses?: string[]; custody?: boolean;
  failVaultAsset?: boolean; failConvertToAssets?: boolean; convertToAssets?: bigint | null;
  factoryShares?: bigint; collectedFees?: bigint; factoryPaused?: boolean;
  globalCap?: bigint; relativeCap?: bigint; assetBalanceByHolder?: (holder: string) => bigint;
}

function honeyNetwork(options: HoneyOptions = {}): AdapterNetworkSpec {
  const assetCount = options.assetCount ?? 1;
  const addresses = (start: number) => Array.from({ length: assetCount }, (_, i) => testAddress((start + i).toString(16)));
  const assets = options.assetAddresses ?? addresses(0xa1);
  const vaults = options.vaultAddresses ?? addresses(0xb1);
  const custodyHolders = addresses(0xc1);
  const custody = options.custody ?? false;
  const vaultOfAsset = Object.fromEntries(assets.map((a, i) => [a.toLowerCase(), vaults[i]]));
  const rpc: Record<string, AdapterRpcValue> = {
    [`${HONEY_ASSET}:balanceOf(address)`]: 8_000_000n, [`${HONEY_ASSET}:decimals()`]: 6n,
    [`${HONEY_FACTORY}:honey()`]: HONEY_TOKEN, [`${HONEY_FACTORY}:numRegisteredAssets()`]: BigInt(assetCount),
    [`${HONEY_FACTORY}:registeredAssets(uint256)`]: (call: AdapterRpcCall) => assets[Number(callArg(call))],
    [`${HONEY_FACTORY}:vaults(address)`]: (call: AdapterRpcCall) => vaultOfAsset[callAddressArg(call).toLowerCase()],
    [`${HONEY_FACTORY}:paused()`]: options.factoryPaused ? 1n : 0n, [`${HONEY_FACTORY}:forcedBasketMode()`]: 0n,
    [`${HONEY_FACTORY}:isBasketModeEnabled(bool)`]: 0n, [`${HONEY_FACTORY}:getWeights()`]: uintArrayResult(Array.from({ length: assetCount }, () => WAD)),
    [`${HONEY_FACTORY}:globalCap()`]: options.globalCap ?? WAD, [`${HONEY_FACTORY}:collectedAssetFees(address)`]: options.collectedFees ?? 0n,
    [`${HONEY_FACTORY}:redeemRates(address)`]: 999_500_000_000_000_000n, [`${HONEY_FACTORY}:isPegged(address)`]: 1n, [`${HONEY_FACTORY}:relativeCap(address)`]: options.relativeCap ?? WAD,
  };
  assets.forEach((asset, i) => {
    const vault = vaults[i];
    rpc[`${vault}:asset()`] = options.failVaultAsset ? null : asset;
    rpc[`${vault}:paused()`] = 0n;
    rpc[`${vault}:custodyInfo()`] = custody ? abiWords(1n, addressWord(custodyHolders[i])) : abiWords(0n, 0n);
    rpc[`${vault}:${BALANCE_OF_SELECTOR}`] = options.factoryShares ?? 10n * WAD;
    rpc[`${vault}:convertToAssets(uint256)`] = options.failConvertToAssets ? null : options.convertToAssets ?? 10_000_000n;
    rpc[`${asset}:${DECIMALS_SELECTOR}`] = 6n;
    if (options.assetBalanceByHolder) {
      for (const h of [vault, custodyHolders[i]]) rpc[`${asset}:${BALANCE_OF_SELECTOR}${abiWord(addressWord(h)).slice(2)}`] = options.assetBalanceByHolder(h.toLowerCase());
    } else rpc[`${asset}:${BALANCE_OF_SELECTOR}`] = 8_000_000n;
    if (custody) rpc[`${asset}:allowance(address,address)`] = 7_000_000n;
  });
  return { chains: { berachain: BERACHAIN_RPC_URL }, rpc };
}

async function runBranches(config: LiveReservesConfig, network: AdapterNetworkSpec | AdapterNetwork = {}, options: { ctx?: Record<string, unknown>; validate?: false } = {}) {
  return runAdapter("evm-branch-balances", "jpyt-dephaser", {
    network, config, nowSec: NOW_SEC,
    ...(options.ctx ? { ctx: options.ctx } : {}), ...(options.validate === false ? { validate: false as const } : {}),
  });
}

type BranchResult = Awaited<ReturnType<typeof runBranches>>["result"];

const expectNoShortfall = (r: BranchResult) => expect(r.warnings?.some((w) => w.code === "undercollateralized") ?? false).toBe(false);
const expectPartialBook = (r: BranchResult) => expectAdapterWarning(r, "branch-reserve-book-partial", "degraded");

describe("branch valuation provenance", () => {
  const expectPrice = (r: BranchResult, priceObservation: Record<string, unknown>) =>
    expect(r.metadata?.details).toMatchObject({ branchObservations: [expect.objectContaining({ priceObservation })] });
  const runValuation = (branch: unknown, network: AdapterNetworkSpec, params?: Record<string, unknown>) =>
    runAdapter("evm-branch-balances", { ...coin, liveReservesConfig: makeBranchConfig([branch]) }, { config: makeBranchConfig([branch], { params }), nowSec: NOW_SEC, network });

  it.each([
    ["current market", { price: 1, timestamp: NOW_SEC - 30, confidence: 0.95 }, false],
    ["stale market", { price: 1, timestamp: NOW_SEC - 86401, confidence: 0.95 }, true],
    ["undated market", { price: 1, confidence: 0.95 }, true],
  ])("retains %s quote clocks without replacing them with the block clock", async (_label, quote, degraded) => {
    const branch = usdcBranch(), key = assetKey("ethereum", branch.token.address);
    const { result } = await runValuation(branch, { block: { timestamp: NOW_SEC }, rpc: singleTokenRpc(branch.token.address, 1_000_000n, 6n), json: { [`${PRICES_BASE}/${key}`]: { coins: { [key]: quote } } } });
    expectPrice(result, { sourceKind: "market-api", sourceLookup: key, quoteTimestamp: "timestamp" in quote ? quote.timestamp : null, quoteConfidence: quote.confidence });
    expect(result.warnings?.some((w) => w.code === "defillama-quote-quality") ?? false).toBe(degraded);
    expect(result.metadata?.details?.nominalReconciliation).toBeUndefined();
  });

  it("keeps a configured nominal price undated", async () => {
    const branch = wbtcBranch({ priceUsd: 60_000 });
    const { result } = await runValuation(branch, { rpc: singleTokenRpc(branch.token.address, 100_000_000n, 8n) });
    expectPrice(result, { sourceKind: "configured-nominal", sourceLookup: "config:WBTC:priceUsd", quoteTimestamp: null, quoteConfidence: null });
    expect(result.metadata?.details?.nominalReconciliation).toBeUndefined();
  });

  it("identifies a pinned oracle quote by contract, selector, token and the numbered block clock", async () => {
    const branch = usdcBranch(), oracle = "0x1111111111111111111111111111111111111111", selector = "0x41976e09";
    const oracleCall = `${oracle}:${selector}${branch.token.address.slice(2).padStart(64, "0")}`;
    const { result } = await runValuation(branch, { block: { timestamp: NOW_SEC }, rpc: singleTokenRpc(branch.token.address, 1_000_000n, 6n, { [oracleCall]: WAD }) }, { priceOracle: { contract: oracle, selector, decimals: 18 } });
    expectPrice(result, { sourceKind: "pinned-oracle", sourceLookup: `ethereum:${oracle}:${selector}:${branch.token.address}`, quoteTimestamp: NOW_SEC, quoteConfidence: null });
  });
});

describe("fetchEvmBranchBalancesReserves", () => {
  const ethSlice = (address: string, name: string, pct: number) => ({ sourceKey: `evm-branch-balances:ethereum:${address}`, name, pct, risk: "low" });
  const runHoneyVault = (options: HoneyOptions = {}, config = makeHoneyConfig()) => runBranches(config, honeyNetwork({ assetAddresses: [HONEY_ASSET], vaultAddresses: [HONEY_VAULT], ...options }));
  const runWstEthBook = () => runBranches(makeBranchConfig([wstEthBranch()]), { json: ethereumPrice(ADDR_B, 2000), rpc: singleTokenRpc(ADDR_B, WAD, 18n) });

  it("preserves the legacy reserve result without redemption opt-in", async () => {
    const { result, network } = await runWstEthBook();
    expect(result.slices).toEqual([ethSlice(ADDR_B, "wstETH", 100)]);
    expect(result.metadata).not.toHaveProperty("redemption");
    expect(network.rpcCalls.filter((c) => c.method === "eth_call").map((c) => c.selector)).toEqual([BALANCE_OF_SELECTOR, DECIMALS_SELECTOR]);
  });

  it("emits HoneyFactory live direct capacity without changing reserve slices", async () => {
    const { result } = await runHoneyVault();
    expect(result.slices).toEqual([expectedSlice(`evm-branch-balances:berachain:${HONEY_ASSET}`, "USDC.e", 100, "low")]);
    expect(result.metadata?.redemption).toEqual(expect.objectContaining({ capacityUsd: 8, capacityKind: "live-direct", freshnessKind: "same-run-onchain", routeStatus: "open", routeStatusSource: "onchain", feeBps: 5 }));
    expect(result.metadata).not.toHaveProperty("redemptionFeeBps");
  });

  it("values HONEY's BYUSD through Ethereum PYUSD while factory capacity stays at par", async () => {
    const { branches } = readBranchBalanceParams(TRACKED_META_BY_ID.get("honey-berachain")!.liveReservesConfig!, "evm-branch-balances");
    const byusd = branches.find((branch) => branch.coinId === "pyusd-paypal")!;
    const pyusd = assetKey("ethereum", "0x6c3ea9036406852006290770bedfcaba0e23a0e8");
    expect(byusd.priceToken).toEqual({ chain: "ethereum", address: pyusd.split(":")[1] });
    const network = honeyNetwork({ assetAddresses: [byusd.token.address], vaultAddresses: [byusd.holder] });
    // Only PYUSD is quoted: a lookup of the unquoted Berachain address would hit an unrouted URL.
    const { result } = await runBranches(
      makeHoneyConfig({ branches: [byusd], stableAssets: [{ address: byusd.token.address, decimals: 6 }] }),
      { ...network, json: priceJson({ [pyusd]: 0.99 }) },
    );
    expect(result.warnings).toBeUndefined();
    expect(result.slices).toEqual([expectedSlice(`evm-branch-balances:${assetKey("berachain", byusd.token.address)}`, byusd.name, 100, "low", "pyusd-paypal", "collateral")]);
    expect(result.metadata).toMatchObject({
      valuationComplete: true,
      details: { knownReserveValueUsd: expect.closeTo(7.92, 8), branchObservations: [expect.objectContaining({ priceUsd: 0.99, priceObservation: expect.objectContaining({ sourceLookup: pyusd }) })] },
      redemption: { capacityUsd: 8, routeStatus: "open" },
    });
  });

  it("publishes observed HoneyFactory closure and guard degradation", async () => {
    const config = makeHoneyConfig();
    expect((await runHoneyVault({ factoryPaused: true }, config)).result.metadata?.redemption).toMatchObject({ capacityUsd: 0, routeStatus: "paused", routeStatusSource: "onchain", routeStatusReason: "HoneyFactory paused() returned true" });
    expect((await runHoneyVault({ relativeCap: WAD - 1n }, config)).result.metadata?.redemption).toMatchObject({ capacityUsd: 0, routeStatus: "degraded", routeStatusSource: "onchain" });
  });

  it.each([{ custody: false, wave5Length: 8, expectedCapacity: 32 }, { custody: true, wave5Length: 12, expectedCapacity: 28 }])("batches the configured four Honey assets into five dependency waves (custody=$custody)", async ({ custody, wave5Length, expectedCapacity }) => {
    const config = makeHoneyConfig({ stableAssets: Array.from({ length: 4 }, (_, i) => ({ address: testAddress((0xa1 + i).toString(16)), decimals: 6 })) });
    const { result, network } = await runBranches(config, honeyNetwork({ assetCount: 4, custody }));
    expect(result.metadata?.redemption).toMatchObject({ capacityUsd: expectedCapacity });
    const honeyMembers = network.rpcCalls.filter((c) => c.viaMulticall && c.contract !== HONEY_ASSET), selectors = honeyMembers.map((c) => c.selector);
    expect(honeyMembers).toHaveLength(2 + 9 + 20 + 20 + wave5Length);
    expect(selectors.slice(0, 2)).toEqual([toFunctionSelector("honey()"), toFunctionSelector("numRegisteredAssets()")]);
    expect([selectors[2], selectors[11], selectors[31], selectors[51]]).toEqual(["registeredAssets(uint256)", "vaults(address)", "asset()", "convertToAssets(uint256)"].map(toFunctionSelector));
  });

  it("batches four same-chain branch balances and decimals reads into one Multicall3 wave", async () => {
    const branches = Array.from({ length: 4 }, (_, i) => ({ name: `branch-${i}`, holder: testAddress((0xd1 + i).toString(16)), token: { chain: "ethereum", address: testAddress((0xe1 + i).toString(16)), decimals: 6 }, risk: "low", priceUsd: 1 }));
    const { result, network } = await runBranches(makeBranchConfig(branches), { rpc: Object.fromEntries(branches.flatMap((b, i) => [[`${b.token.address}:${BALANCE_OF_SELECTOR}`, BigInt(i + 1) * 1_000_000n], [`${b.token.address}:${DECIMALS_SELECTOR}`, 6n]])) });
    expect(result.slices).toHaveLength(4);
    expect(network.rpcCalls).toHaveLength(8);
    expect(network.rpcCalls.every((c) => c.viaMulticall)).toBe(true);
  });

  const stableBranch = (name: string, decimals: number, suffix = "1") => ({ name, holder: testAddress(`a${suffix}`), token: { chain: "ethereum", address: testAddress(`b${suffix}`), decimals }, risk: "low", priceUsd: 1 });

  it("values a mixed-decimals basket correctly when on-chain decimals match config", async () => {
    const b1 = testAddress("b1"), b2 = testAddress("b2");
    const { result } = await runBranches(makeBranchConfig([stableBranch("Six-decimals stable", 6), stableBranch("Eighteen-decimals stable", 18, "2")]), { rpc: branchRpc({ balances: { [b1]: 3_000_000n, [b2]: 2n * WAD }, decimals: { [b1]: 6n, [b2]: 18n } }) });
    expect(result.warnings).toBeUndefined();
    expect(result.slices).toEqual([ethSlice(b1, "Six-decimals stable", 60), ethSlice(b2, "Eighteen-decimals stable", 40)]);
  });

  it("emits a fatal warning when a branch token's on-chain decimals differ from config", async () => {
    const { result } = await runBranches(makeBranchConfig([stableBranch("M by M^0 (via UsualM wrapper)", 18)]), { rpc: singleTokenRpc(testAddress("b1"), 50_000_000n, 6n) }, { validate: false });
    expectAdapterWarning(result, "branch-token-decimals-mismatch", "fatal");
    expect(hasFatalWarnings(result.warnings)).toBe(true);
  });

  it("keeps the configured scale with an info warning when decimals() reverts", async () => {
    const b1 = testAddress("b1");
    const { result } = await runBranches(makeBranchConfig([stableBranch("Non-ERC20 branch", 6)]), { rpc: singleTokenRpc(b1, 1_000_000n, null) });
    await expect(runBranches(
      makeBranchConfig([stableBranch("Non-ERC20 branch", 6)]),
      { rpc: { [`${b1}:${BALANCE_OF_SELECTOR}`]: 1_000_000n } },
    )).rejects.toThrow(`ethereum:${b1}:${DECIMALS_SELECTOR}`);
    expect(result.slices).toEqual([ethSlice(b1, "Non-ERC20 branch", 100)]);
    expect(result.warnings).toEqual([expect.objectContaining({ code: "branch-token-decimals-unavailable", effect: "info" })]);
  });

  it.each([
    { name: "enumeration exceeds the configured bound", honeyOptions: { assetCount: 2 }, maxAssets: 1 },
    { name: "any required vault read fails", honeyOptions: { failVaultAsset: true }, maxAssets: 4 },
  ])("fails closed when $name", async ({ honeyOptions, maxAssets }) => {
    await expect(runBranches(makeHoneyConfig({ maxAssets }), honeyNetwork(honeyOptions)))
      .rejects.toThrow(/HoneyFactory vault state unavailable; cannot derive custody-mode branch composition/);
  });

  it("derives custody-mode branch composition from factory-owned net shares", async () => {
    const { result } = await runHoneyVault({
      custody: true,
      factoryShares: 184_630_645_591_044_543n, collectedFees: 155_489_553_000_000_000n, convertToAssets: 29_141n,
      assetBalanceByHolder: (holder) => (holder === HONEY_VAULT.toLowerCase() ? 0n : 274_114n),
    });
    expect(result.slices).toEqual([expectedSlice(`evm-branch-balances:berachain:${HONEY_ASSET}`, "USDC.e", 100, "low")]);
    expect(result.warnings).toBeUndefined();
    expect(result.metadata).toMatchObject({ branchCount: 1, redemption: { capacityUsd: 0.029141, routeStatus: "open" } });
  });

  it("fails closed when custody vault share conversion is unreadable", async () => {
    await expect(runBranches(makeHoneyConfig(), honeyNetwork({ custody: true, failConvertToAssets: true })))
      .rejects.toThrow(/HoneyFactory vault state unavailable; cannot derive custody-mode branch composition/);
  });

  it.each([true, false])("keeps skipped-asset capacity conservative with complete census %s", async (complete) => {
    const skippedAsset = testAddress("a2");
    const skippedVault = testAddress("b2");
    const config = makeHoneyConfig({
      census: complete,
      branches: [
        honeyBranch(),
        { name: "Unconfigured capacity collateral", holder: skippedVault, token: { chain: "berachain", address: skippedAsset, decimals: 6 }, risk: "high", priceUsd: 1 },
      ],
    });
    const { result } = await runBranches(config, honeyNetwork({
      assetCount: 2, assetAddresses: [HONEY_ASSET, skippedAsset], vaultAddresses: [HONEY_VAULT, skippedVault],
      custody: true, convertToAssets: 20_000_000n,
    }));
    expect(result.metadata).toMatchObject({ censusComplete: complete, valuationComplete: true, redemption: { capacityUsd: 7, routeStatus: "open", routeStatusSource: "onchain" } });
    expect(result.slices).toHaveLength(2);
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "redemption-capacity-non-stable-assets-skipped", effect: complete ? "info" : "degraded" }));
  });

  it.each([true, false])("separates a Honey pause only when composition is complete %s", async (complete) => {
    const { result } = await runHoneyVault({ custody: true, factoryPaused: true }, makeHoneyConfig({ census: complete }));
    expect(result.slices[0]).toMatchObject({ pct: 100 });
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "honey-redemption-paused", effect: complete ? "info" : "degraded" }));
    expect(result.metadata?.redemption).toMatchObject({ capacityUsd: 0, routeStatus: "paused", routeStatusSource: "onchain" });
  });

  it("never excuses a failed custody-critical probe even with a reviewed complete roster", async () => {
    const options = { custody: true, factoryPaused: true, failConvertToAssets: true };
    await expect(runHoneyVault(options, makeHoneyConfig({ census: true }))).rejects.toThrow(/cannot derive custody-mode branch composition/);
  });

  it("computes percentage slices from branch balances and prices", async () => {
    const { result } = await runBranches(makeBranchConfig([wstEthBranch(), wbtcBranch()]), {
      json: priceJson({ [assetKey("ethereum", ADDR_B)]: 2000, [assetKey("ethereum", ADDR_D)]: 60000 }),
      rpc: branchRpc({ balances: { [ADDR_B]: WAD, [ADDR_D]: 100_000_000n }, decimals: { [ADDR_B]: 18n, [ADDR_D]: 8n } }),
    });
    expect(result.slices).toHaveLength(2);
    expect(Math.round(result.slices.reduce((s, r) => s + r.pct, 0) * 10) / 10).toBe(100);
    expect(result.slices[0]).toMatchObject({ name: "WBTC", risk: "medium" });
    expect(result.slices[1]).toMatchObject({ name: "wstETH", risk: "low" });
    expect(result.slices[0].pct).toBeCloseTo(96.8, 0);
    expect(result.slices[1].pct).toBeCloseTo(3.2, 0);
    expect(result.metadata).toMatchObject({ branchCount: 2, freshnessMode: "not-applicable", details: { proofKind: "onchain-branch-balances" } });
  });

  it.each([
    { name: "retains a measured sub-tenth-percent tracked branch", secondBalance: 428n, total: 1_000_428 },
    { name: "retains a measured branch far below any display precision", secondBalance: 4n, total: 1_000_004 },
  ])("$name", async ({ secondBalance, total }) => {
    const config = makeBranchConfig([
      { name: "Sovryn Zero ZUSD", holder: ADDR_A, token: { chain: "rootstock", address: ADDR_B, decimals: 0 }, risk: "medium", priceUsd: 1 },
      { name: "Dollar on Chain DOC", holder: ADDR_A, token: { chain: "rootstock", address: ADDR_C, decimals: 0 }, risk: "medium", coinId: "doc-money-on-chain", depType: "collateral", priceUsd: 1 },
    ], { chain: "rootstock" });

    const { result } = await runBranches(config, {
      chains: { rootstock: ROOTSTOCK_RPC_URL },
      json: priceJson({ [assetKey("rootstock", ADDR_B)]: 1, [assetKey("rootstock", ADDR_C)]: 1 }),
      rpc: branchRpc({ balances: { [ADDR_B]: 1_000_000n, [ADDR_C]: secondBalance }, decimals: { [ADDR_B]: 0n, [ADDR_C]: 0n } }),
    });
    expect(result.slices).toEqual([
      expectedSlice(`evm-branch-balances:rootstock:${ADDR_B}`, "Sovryn Zero ZUSD", expect.closeTo((1_000_000 / total) * 100, 10), "medium"),
      expectedSlice(
        `evm-branch-balances:rootstock:${ADDR_C}`, "Dollar on Chain DOC",
        expect.closeTo((Number(secondBalance) / total) * 100, 10), "medium", "doc-money-on-chain", "collateral",
      ),
    ]);
  });

  it("uses an explicit branch price token for DefiLlama price lookup", async () => {
    const receiptToken = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    const priceToken = "0xffffffffffffffffffffffffffffffffffffffff";
    const { result } = await runBranches(makeBranchConfig([{
      name: "Receipt token", holder: ADDR_A, token: { chain: "berachain", address: receiptToken, decimals: 18 },
      priceToken: { chain: "berachain", address: priceToken }, risk: "high",
    }], { chain: "berachain" }), {
      chains: { berachain: BERACHAIN_RPC_URL },
      json: priceJson({ [assetKey("berachain", priceToken)]: 75_000 }),
      rpc: singleTokenRpc(receiptToken, WAD, 18n),
    });
    expect(result.slices).toEqual([expectedSlice(`evm-branch-balances:berachain:${receiptToken}`, "Receipt token", 100, "high")]);
  });

  it("includes live redemption fee metadata when a probe is configured", async () => {
    const config = makeBranchConfig([wstEthBranch()], {
      params: { redemptionRateProbe: { contract: "0xf949982b91c8c61e952b3ba942cbbfaef5386684", selector: "0xc52861f2", decimals: 18 } },
    });
    const { result } = await runBranches(config, {
      json: ethereumPrice(ADDR_B, 2000),
      rpc: singleTokenRpc(ADDR_B, WAD, 18n, { "0xf949982b91c8c61e952b3ba942cbbfaef5386684:0xc52861f2": 5_000_000_000_000_000n }),
    }, { validate: false });
    expect(result.metadata).toMatchObject({ branchCount: 1, freshnessMode: "not-applicable", redemption: { feeBps: 50 }, details: { proofKind: "onchain-branch-balances" } });
  });

  function runWbtcWithUnpricedEth(eth: bigint | null, btc: bigint) {
    return runBranches(makeBranchConfig([wstEthBranch(), wbtcBranch()]), {
      json: ethereumPrice(ADDR_D, 60000),
      rpc: branchRpc({ balances: { [ADDR_B]: eth, [ADDR_D]: btc } }),
    });
  }

  it("preserves unreadable constituents as unknown instead of normalizing the remaining balance", async () => {
    const { result } = await runWbtcWithUnpricedEth(null, 500_000_000n);
    expect(result.metadata).toMatchObject({ unknownExposurePct: 100, valuationComplete: false });
    expect(result.slices).toEqual([UNKNOWN_SLICE]);
  });

  it("filters out branches with zero balances", async () => {
    const { result } = await runWbtcWithUnpricedEth(0n, 100_000_000n);
    expect(result.slices).toHaveLength(1);
    expect(result.slices[0]).toMatchObject({ name: "WBTC", pct: 100 });
  });

  it("rejects an empty observed book without a liability denominator", async () => {
    await expect(runBranches(makeBranchConfig([wstEthBranch()]), { rpc: branchRpc({ balances: { [ADDR_B]: 0n } }) })).rejects.toThrow();
  });

  it("publishes an unreadable book as unknown rather than observed zero", async () => {
    const { result } = await runBranches(makeBranchConfig([wstEthBranch()]), { rpc: branchRpc({ balances: { [ADDR_B]: null } }) });
    expect(result.metadata?.unknownExposurePct).toBe(100);
    expectPartialBook(result);
  });

  it("uses fixed price overrides for branches without DefiLlama pricing", async () => {
    const { result } = await runBranches(makeBranchConfig([
      { name: "USYC", holder: ADDR_A, token: ethToken(ADDR_B, 6), risk: "low" },
      { name: "Wrapped stable", holder: ADDR_C, token: ethToken(ADDR_D, 18), risk: "low", priceUsd: 1 },
    ]), { json: ethereumPrice(ADDR_B, 1.12), rpc: branchRpc({ balances: { [ADDR_B]: 1_000_000n, [ADDR_D]: 2n * WAD }, decimals: { [ADDR_B]: 6n, [ADDR_D]: 18n } }) });
    expect(result.slices).toEqual([ethSlice(ADDR_D, "Wrapped stable", expect.closeTo((2 / 3.12) * 100, 8)), ethSlice(ADDR_B, "USYC", expect.closeTo((1.12 / 3.12) * 100, 8))]);
  });

  function ethereumAddress(id: string) {
    return TRACKED_META_BY_ID.get(id)!.contracts!.find((c) => c.chain === "ethereum")!.address;
  }

  function missingPrice(address: string) {
    return { [`${PRICES_BASE}/${assetKey("ethereum", address)}`]: { coins: {} } };
  }

  function runWrapper(json: Record<string, unknown>, overrides?: Record<string, unknown>) {
    return runBranches(makeBranchConfig([usdcBranch(overrides)]), { json, rpc: singleTokenRpc(ADDR_B, 50_000_000n, 6n) });
  }

  it("falls through to the underlying coin price when the wrapper address lookup is missing", async () => {
    const usdcUnderlying = ethereumAddress("usdc-circle");
    const { result } = await runWrapper({ ...missingPrice(ADDR_B), ...ethereumPrice(usdcUnderlying, 1.0) }, { underlyingPrice1to1: true });
    expect(result.slices).toEqual([{ ...ethSlice(ADDR_B, "USDC branch", 100), coinId: "usdc-circle" }]);
    expect(result.warnings).toEqual([expect.objectContaining({ code: "defillama-quote-missing", effect: "degraded" })]);
  });

  it("fails closed when an underlying price substitution has not been reviewed", async () => {
    const { result } = await runWrapper(missingPrice(ADDR_B));
    expect(result.metadata?.unknownExposurePct).toBe(100);
    expect(result.slices.some((s) => s.coinId === "usdc-circle")).toBe(false);
    expectPartialBook(result);
  });

  it("falls back to the stablecoins cache price for tracked branches missing DefiLlama address prices", async () => {
    const usycUnderlying = ethereumAddress("usyc-hashnote");
    const db = mockD1Strict([{
      match: "SELECT value, updated_at FROM cache WHERE key = ?", matchBinds: ["stablecoins"],
      rows: [{
        key: "stablecoins", updated_at: NOW_SEC - 60,
        value: JSON.stringify({ peggedAssets: [{ id: "usyc-hashnote", name: "Hashnote USYC", symbol: "USYC", price: 1.1245 }] }),
      }],
    }]);
    const { result, network } = await runBranches(
      makeBranchConfig([{ ...usdcBranch(), name: "Hashnote USYC", coinId: "usyc-hashnote", underlyingPrice1to1: true }]),
      { json: { ...missingPrice(ADDR_B), ...missingPrice(usycUnderlying) }, rpc: singleTokenRpc(ADDR_B, 1_000_000n, 6n) },
      { ctx: { db } },
    );
    expect(result.slices).toEqual([{ ...ethSlice(ADDR_B, "Hashnote USYC", 100), coinId: "usyc-hashnote" }]);
    expect(network.requests.filter((r) => r.url.startsWith(PRICES_BASE))).toHaveLength(2);
  });

  it("does not emit USD peg warnings for explicit wrapper dependencies", async () => {
    const { result } = await runBranches(makeBranchConfig([{
      ...usdcBranch(), name: "sUSDe branch", token: ethToken(ADDR_B, 18),
      risk: "medium", coinId: "usde-ethena", depType: "wrapper",
    }]), { json: ethereumPrice(ADDR_B, 1.23), rpc: singleTokenRpc(ADDR_B, 50n * WAD, 18n) });
    expect(result.warnings).toBeUndefined();
    expect(result.slices).toEqual([expectedSlice(`evm-branch-balances:ethereum:${ADDR_B}`, "sUSDe branch", 100, "medium", "usde-ethena", "wrapper")]);
  });

  it.each([[1.02, "none"], [0.9, "warn"], [0.4, "throw"]] as const)("handles a USD-pegged wrapper price of %s (%s)", async (price, outcome) => {
    const run = runWrapper(ethereumPrice(ADDR_B, price));
    if (outcome === "throw") {
      await expect(run).rejects.toThrow(/extreme depeg/);
    } else {
      const { result } = await run;
      if (outcome === "warn") {
        expect(result.warnings).toEqual([expect.objectContaining({ code: "wrapper-depeg-detected", severity: "warning" })]);
      } else {
        expect(result.warnings).toBeUndefined();
      }
    }
  });

  it.each([
    { name: "params.branches is missing", branches: undefined },
    { name: "params.branches is empty", branches: [] as unknown[] },
    { name: "invalid fixed price overrides", branches: [{ name: "USYC", holder: ADDR_A, token: ethToken(ADDR_B, 6), risk: "low", priceUsd: 0 }] },
  ])("throws when $name", async ({ branches }) => {
    const network = installAdapterNetwork({ rpc: branchRpc() });
    await expect(runBranches(makeBranchConfig(branches), network)).rejects.toThrow("evm-branch-balances adapter params invalid");
    expect(network.rpcCalls).toEqual([]);
  });

  const runWbtcWithDebt = (debt: bigint) => runBranches(
    makeBranchConfig([wbtcBranch({ holder: ADDR_A, token: ethToken(ADDR_B, 8) })], { params: { debtSelector: "0x18160ddd", debtDecimals: 18, census: REVIEWED_CENSUS } }),
    { json: ethereumPrice(ADDR_B, 60000), rpc: singleTokenRpc(ADDR_B, 100_000_000n, 8n, { [`${ADDR_A}:totalSupply()`]: debt }) },
  );

  it("emits collateralizationRatio metadata when a debtSelector is configured", async () => {
    const { result } = await runWbtcWithDebt(50_000n * WAD);
    expect(result.metadata?.totalDebtUsd).toBe(50000);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(1.2, 2);
    expectNoShortfall(result);
  });

  function runUsdcWithDebt(debt: AdapterRpcValue) {
    return runBranches(
      makeBranchConfig([usdcBranch({ priceUsd: 1 })], { params: { debtSelector: "0x18160ddd", debtDecimals: 18 } }),
      { rpc: singleTokenRpc(ADDR_B, 100_000_000n, 6n, { [`${ADDR_A}:totalSupply()`]: debt }) }
    );
  }

  it.each([
    ["reverted", null],
    ["oversized", `0x${"00".repeat(33)}`],
    ["non-hex", "0xnot-a-uint256"],
  ] as const)("withholds collateral when the configured liability read is %s", async (_label, debt) => {
    await expect(runUsdcWithDebt(debt)).rejects.toThrow(/configured liability read/);
  });

  it("publishes observed zero debt without an undefined or infinite coverage quotient", async () => {
    const { result } = await runUsdcWithDebt(0n);
    expect(result.metadata?.totalDebtUsd).toBe(0);
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.slices).toEqual([expect.objectContaining({ coinId: "usdc-circle", pct: 100 })]);
    expectNoShortfall(result);
  });

  it("computes USDN wstETH balance, debt and live imbalance headroom (including measured zero)", async () => {
    const wstEth = "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0", usdn = "0xde17a000ba631c5d7c2bd9fb692efea52d90dee2", proto = "0x656cb8c6d154aad29d8771384089be5b5141f01a";
    const mk = (o: { bv?: bigint; pbv?: bigint; bl?: bigint; te?: bigint; lim?: bigint; paused?: bigint | null; fee?: bigint } = {}) => runAdapter("evm-branch-balances", "usdn-smardex", {
      nowSec: NOW_SEC,
      network: {
        block: { timestamp: NOW_SEC },
        json: ethereumPrice(wstEth, 1973.451103),
        rpc: singleTokenRpc(wstEth, 375_514_725_000_000_000_000n, 18n, {
          [`${usdn}:totalSupply()`]: 500_669_545_852_000_000_000_000n,
          [`${proto}:0x5c222bad`]: BigInt(wstEth), [`${proto}:paused()`]: o.paused === undefined ? 0n : o.paused, [`${proto}:0x1bd9cc3b`]: o.fee ?? 4n,
          [`${proto}:0xc49afb1b`]: o.bv ?? 252_105_649_000_000_000_000n, [`${proto}:0xd0970c76`]: o.pbv ?? 0n,
          [`${proto}:0x6766735e`]: o.bl ?? 122_942_774_000_000_000_000n, [`${proto}:0x5d183d90`]: o.te ?? 369_688_276_000_000_000_000n,
          [`${proto}:0xeaa7bbce`]: o.lim ?? 600n,
        }),
      },
    });
    const ok = (await mk()).result;
    expect(ok.slices).toEqual([expectedSlice(`evm-branch-balances:ethereum:${wstEth}`, "wstETH-backed USDN vault", 100, "medium")]);
    expect(ok.metadata?.redemption).toMatchObject({ capacityKind: "live-direct-bounded", feeBps: 4, routeStatus: "open", routeStatusSource: "onchain", outputAssetKeys: ["asset:wsteth"] });
    expect((ok.metadata?.redemption as { capacityUsd: number }).capacityUsd).toBeCloseTo(38_140.64, 0);
    // A zero limit means no imbalance bound: the whole vault expo, still capped by the asset balance.
    for (const [bv, wsteth] of [[undefined, 252.105649], [400n * WAD, 375.514725]] as const) {
      expect(((await mk({ lim: 0n, bv })).result.metadata?.redemption as { capacityUsd: number }).capacityUsd).toBeCloseTo(wsteth * 1973.451103, 0);
    }
    // Exhausted imbalance headroom publishes measured zero, never missing.
    expect((await mk({ bv: 230n * WAD })).result.metadata?.redemption).toMatchObject({ capacityUsd: 0, capacityRatioOfSupply: 0, routeStatus: "open", feeBps: 4 });
    expect((await mk({ paused: 1n })).result.metadata?.redemption).toMatchObject({ capacityUsd: 0, routeStatus: "paused" });
    const unread = (await mk({ paused: null })).result;
    expect(unread.metadata).not.toHaveProperty("redemption");
    expectAdapterWarning(unread, "usdn-redemption-unavailable", "info");
    expect((await mk({ paused: null, bv: 0n })).result.redemptionHoldBlocked).toBe(true);
  });

  it("emits an undercollateralized warning when collateralizationRatio < 1.0", async () => {
    const { result } = await runWbtcWithDebt(80_000n * WAD);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(0.75, 2);
    expect(result.warnings?.find((w) => w.code === "undercollateralized")).toMatchObject({ severity: "warning" });
  });

  it("preserves wrapper depeg warnings when debt reconciliation also warns", async () => {
    const { result } = await runBranches(
      makeBranchConfig([usdcBranch()], { params: { debtSelector: "0x18160ddd", debtDecimals: 18, census: REVIEWED_CENSUS } }),
      { json: ethereumPrice(ADDR_B, 0.9), rpc: singleTokenRpc(ADDR_B, 100_000_000n, 6n, { [`${ADDR_A}:totalSupply()`]: 100n * WAD }) },
    );
    expect(result.warnings?.map((w) => w.code)).toEqual(["wrapper-depeg-detected", "undercollateralized"]);
  });

  it("skips debt reconciliation when debtSelector is omitted", async () => {
    const { result, network } = await runWstEthBook();
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.metadata?.totalDebtUsd).toBeUndefined();
    expect(network.rpcCalls.filter((c) => c.method === "eth_call").map((c) => c.selector)).toEqual([BALANCE_OF_SELECTOR, DECIMALS_SELECTOR]);
  });
});

const CENSUS_NOW_SEC = Date.parse("2026-10-02T12:00:00Z") / 1000;
const fundedBAsset = "0xff4299bca0313c20a61dc5ed597739743bef3f6d";
const REGISTRY = "0x43882c864a406d55411b8c166bca604709fdf624:0x43069d46";
const usd0Config = usual.liveReservesConfig as LiveReservesConfig;
const usd0Params = readBranchBalanceParams(usd0Config, "evm-branch-balances");

function addressArray(addresses: string[]): string {
  return abiWords(32n, BigInt(addresses.length), ...addresses.map(BigInt));
}

function usualOracleCall(token: string) {
  return `0xb97e163ce6a8296f36112b042891cfe1e23c35bf:0x41976e09${token.slice(2).toLowerCase().padStart(64, "0")}`;
}

function usualNetwork(options: { failedBalance?: string; failedPrice?: string; registry?: string[] } = {}): AdapterNetworkSpec {
  const rpc: Record<string, AdapterRpcValue> = {
    [REGISTRY]: addressArray(options.registry ?? usd0Params.branches.map((b) => b.token.address)),
    "0x73a15fed60bf67631dc6cd7bc5b6e8da8190acf5:totalSupply()": 100n * WAD,
  };
  for (const b of usd0Params.branches) {
    rpc[`${b.token.address}:balanceOf(address)`] = b.token.address === options.failedBalance
      ? null
      : b.coinId === "usdtb-ethena" ? 0n : (b.unclassifiedSelfReferential ? 20n : 10n) * 10n ** BigInt(b.token.decimals);
    rpc[`${b.token.address}:decimals()`] = BigInt(b.token.decimals);
    rpc[usualOracleCall(b.token.address)] =
      b.token.address === options.failedPrice ? null : WAD;
  }
  return { rpc };
}

function runUsual(network: AdapterNetworkSpec, config = usd0Config, nowSec = CENSUS_NOW_SEC) {
  return runAdapter("evm-branch-balances", "usd0-usual", { config, network, nowSec });
}

const singleBranchUsd0Census = (reviewedAt: string) => ({
  ...usd0Config,
  params: { ...usd0Config.params, branches: [usd0Params.branches[0]], census: { ...REVIEWED_CENSUS, reviewedAt } },
}) as LiveReservesConfig;

type BranchBook = Parameters<typeof adaptBranchBalanceReserves>[0];
const adaptUsd0Balances = (
  branch: BranchBook["balances"][number]["branch"], balances: BranchBook["balances"],
  overrides: Partial<Pick<BranchBook, "censusComplete" | "liabilityUsd">> = {},
) => adaptBranchBalanceReserves({ adapterKey: "evm-branch-balances", priceMap: new Map([[branch.name, 1]]), balances, ...overrides });

describe("branch reserve census and unavailable residual", () => {
  function docPrice(quote: { price: number; timestamp?: number; confidence?: number }) {
    const key = "rootstock:0xe700691da7b9851f2f35f8b8182c69c53ccad9db";
    return { [`${PRICES_BASE}/${key}`]: { coins: { [key]: quote } } };
  }

  it("replays XUSD's pinned ten-token basket separately from its historical, undated DOC quote", async () => {
    const rpc: Record<string, AdapterRpcValue> = {};
    for (const read of [...xusdWire.reads, ...xusdDecimals.reads]) {
      if (read.method !== "eth_call") continue;
      const call = read.params[0];
      if ("result" in read.response) rpc[`${call.to}:${call.data}`] = read.response.result;
    }
    const header = xusdWire.block.result;
    const { result, network } = await runAdapter("evm-branch-balances", "xusd-babelfish", {
      config: babelFish.liveReservesConfig as LiveReservesConfig,
      nowSec: Date.parse("2026-10-07T20:47:43Z") / 1000,
      network: { rpc, block: { number: Number(header.number), timestamp: Number(header.timestamp), hash: header.hash }, json: docPrice({ price: 0.9862258051288336 }) },
    });
    expect(network.rpcCalls.filter((c) => c.method === "eth_call").every((c) => c.block === "0x8dfda7")).toBe(true);
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.metadata).toMatchObject({ ratioUnavailableReason: "not-comparable", ratioWithheldReason: "halted-nominal-basket-leg" });
    expectAdapterWarning(result, "babelfish-nominal-ratio-withheld", "info");
    const details = result.metadata?.details as {
      valuationBasis: string; liabilityBasis: string;
      nominalReconciliation: { reserveAtParUsd: number; shortfallAtParUsd: number; ratio: number };
      branchObservations: Array<{ name: string; priceObservation: Record<string, unknown> }>;
    };
    expect(details).toMatchObject({ valuationBasis: "mixed-nominal-market", liabilityBasis: "totalSupply-at-par" });
    expect(details.nominalReconciliation.reserveAtParUsd).toBeCloseTo(1_960_802.102552265, 6);
    expect(details.nominalReconciliation.shortfallAtParUsd).toBeCloseTo(2.2792151, 6);
    expect(details.nominalReconciliation.ratio).toBeCloseTo(0.9999988376121969, 12);
    expect(details.branchObservations.filter((e) => e.priceObservation.sourceKind === "configured-nominal")).toHaveLength(9);
    expect(details.branchObservations.find((e) => e.priceObservation.sourceKind === "market-api")?.priceObservation)
      .toMatchObject({ sourceLookup: "rootstock:0xe700691da7b9851f2f35f8b8182c69c53ccad9db", quoteTimestamp: null, quoteConfidence: null });
    expectNoShortfall(result);
    expectAdapterWarning(result, "defillama-quote-quality", "degraded");
  });

  it("replays the pinned USD0 registry and positive circular claims without normalizing external legs", async () => {
    const rpc = usualNetwork().rpc!;
    for (const o of usualContext.branches) {
      rpc[`${o.token}:balanceOf(address)`] = BigInt(o.balanceRaw);
      rpc[`${o.token}:decimals()`] = BigInt(o.observedDecimals);
      if (o.priceUsd != null) {
        rpc[usualOracleCall(o.token)] = BigInt(Math.round(o.priceUsd * 1e18));
      }
    }
    for (const read of usualWire.result) {
      const call = read.params[0] as { to: string; data: string };
      rpc[`${call.to}:${call.data}`] = read.result;
    }
    rpc["0x73a15fed60bf67631dc6cd7bc5b6e8da8190acf5:totalSupply()"] = 545_000_000n * WAD;
    const { number, hash, timestamp } = usualWire.block;
    const block = { number: Number(number), hash, timestamp: Date.parse(timestamp) / 1000 };
    const { result } = await runUsual({ rpc, block }, usd0Config, Date.parse(usualWire.observedAt) / 1000);
    expect(result.metadata).toMatchObject({ censusComplete: true, valuationComplete: true, unknownExposurePct: 0, ratioWithheldReason: "self-referential-claims" });
    expect(result.slices).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "Self-referential claim (U0R)", pct: expect.closeTo(81.64068855601755, 8), risk: "very-high" }),
      expect.objectContaining({ name: "Self-referential claim (EVK Vault eUSD0-4)", pct: expect.closeTo(2.8507035858793603, 8), risk: "very-high" }),
    ]));
    expect(result.slices.filter((s) => s.name.startsWith("Self-referential")).every((s) => s.coinId == null && s.depType == null)).toBe(true);
    expectWarnings(result, ["self-referential-reserve"]);
    expect(result.warnings?.[0]).toMatchObject({ effect: "degraded" });
    const details = result.metadata?.details as { knownReserveValueUsd: number; selfReferentialValueUsd: number };
    expect(details.selfReferentialValueUsd).toBeCloseTo(460_559_717.41, 1);
    expect(details.knownReserveValueUsd).toBeCloseTo(84_536_896.26, 1);
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expectNoShortfall(result);
    expect(result.metadata?.details).toMatchObject({
      residualUsd: 0, contextualObservationsOnly: false,
      unclassifiedSelfReferentialBranches: ["EVK Vault eUSD0-4", "U0R"],
      branchObservations: expect.arrayContaining([
        expect.objectContaining({ name: "EVK Vault eUSD0-4", balanceRaw: "14867266666424154616700613", classification: "unclassified-self-referential" }),
        expect.objectContaining({ name: "U0R", balanceRaw: "444700000000000000000000000", classification: "unclassified-self-referential" }),
      ]),
    });
  });

  it("does not count independently observed zero circular balances as unknown exposure", async () => {
    const network = usualNetwork();
    for (const b of usd0Params.branches.filter((e) => e.unclassifiedSelfReferential)) {
      network.rpc![`${b.token.address}:balanceOf(address)`] = 0n;
    }
    const { result } = await runUsual(network);
    expect(result.metadata).toMatchObject({ censusComplete: true, valuationComplete: true, unknownExposurePct: 0 });
    expect(result.metadata?.details).toMatchObject({ unclassifiedSelfReferentialBranches: [] });
  });

  it("includes a newly funded verified BabelFish bAsset before normalizing the basket", async () => {
    const config = babelFish.liveReservesConfig as LiveReservesConfig;
    const params = readBranchBalanceParams(config, "evm-branch-balances");
    const rpc: Record<string, AdapterRpcValue> = { "0xb5999795be0ebb5bab23144aa5fd6a02d080299f:totalSupply()": 108n * WAD };
    for (const b of params.branches) {
      rpc[`${b.token.address}:balanceOf(address)`] = (b.token.address === fundedBAsset ? 99n : 1n) * WAD;
      rpc[`${b.token.address}:decimals()`] = 18n;
    }
    const { result } = await runAdapter("evm-branch-balances", "xusd-babelfish", {
      config, nowSec: CENSUS_NOW_SEC,
      network: { rpc, block: { timestamp: CENSUS_NOW_SEC }, json: docPrice({ price: 1, timestamp: CENSUS_NOW_SEC, confidence: 0.99 }) },
    });
    expect(result.slices.find((s) => s.sourceKey?.endsWith(fundedBAsset))?.pct).toBeCloseTo((99 / 108) * 100, 10);
    expect(result.metadata).toMatchObject({ unknownExposurePct: 0, ratioUnavailableReason: "not-comparable", ratioWithheldReason: "halted-nominal-basket-leg" });
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expectAdapterWarning(result, "babelfish-nominal-ratio-withheld", "info");
  });

  it("withholds reserve weights rather than deriving missing collateral from liabilities", async () => {
    const failedBalance = usd0Params.branches.find((b) => b.coinId === "usyc-hashnote")!.token.address;
    const { result } = await runUsual(usualNetwork({ failedBalance }));
    expect(result.slices).toEqual([UNKNOWN_SLICE]);
    expect(result.metadata).toMatchObject({ unknownExposurePct: 100, valuationComplete: false });
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expectPartialBook(result);
  });

  it("keeps an unpriced constituent unavailable instead of deleting it from the denominator", async () => {
    const failedPrice = usd0Params.branches.find((b) => b.coinId === "ustbl-spiko")!.token.address;
    const { result } = await runUsual(usualNetwork({ failedPrice }));
    expect(result.metadata?.unknownExposurePct).toBe(100);
    expect(result.slices.some((s) => s.coinId === "ustbl-spiko")).toBe(false);
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
  });

  it.each(["extra", "replacement", "removed", "duplicate", "unreadable"])("rejects a %s on-chain registry rather than certifying configured rows", async (change) => {
    const registry = usd0Params.branches.map((b) => b.token.address);
    const unknown = testAddress("1");
    if (change === "extra") registry.push(unknown);
    if (change === "replacement") registry[0] = unknown;
    if (change === "removed") registry.pop();
    if (change === "duplicate") registry[0] = registry[1];
    const network = usualNetwork({ registry });
    if (change === "unreadable") network.rpc![REGISTRY] = null;
    await expect(runUsual(network)).rejects.toThrow(/reserve registry/);
  });

  it("certifies a same-run holder registry without confusing vault identities with reserve tokens", async () => {
    const branch = usd0Params.branches[0];
    const config = { ...usd0Config, params: { ...usd0Config.params, branches: [branch], census: { ...usd0Params.census, identity: "holder" } } } as LiveReservesConfig;
    const accepted = await runUsual(usualNetwork({ registry: [branch.holder] }), config);
    expect(accepted.result.metadata).toMatchObject({ censusComplete: true, unknownExposurePct: 0, collateralizationRatio: 0.1 });
    await expect(runUsual(usualNetwork({ registry: [branch.token.address] }), config)).rejects.toThrow(/reserve registry drift/);
  });

  it("keeps observed zero USDtb distinct from USD0-denominated circular claims", async () => {
    const { result } = await runUsual(usualNetwork());
    expect(result.metadata).toMatchObject({ censusComplete: true, unknownExposurePct: 0 });
    expect(result.slices.some((s) => s.name === "U0R" || s.name === "EVK Vault eUSD0-4")).toBe(false);
    expect(result.slices.filter((s) => s.selfReferential).map((s) => s.name).sort()).toEqual(["Self-referential claim (EVK Vault eUSD0-4)", "Self-referential claim (U0R)"]);
    const details = result.metadata?.details as {
      branchObservations: Array<{ name: string; balanceRaw: string | null }>;
      unavailableBranches: Array<{ name: string; reason: string }>;
      unclassifiedSelfReferentialBranches: string[];
    };
    expect(details.branchObservations.find((e) => e.name.startsWith("USDtb"))?.balanceRaw).toBe("0");
    expect(details.unavailableBranches).toEqual([]);
    expect(details.unclassifiedSelfReferentialBranches.sort()).toEqual(["EVK Vault eUSD0-4", "U0R"]);
  });

  it("preserves a partial book without a denominator as unknown, not a normalized known-only mix", () => {
    const branch = usd0Params.branches[0];
    const result = adaptUsd0Balances(branch, [{ branch, balanceRaw: 10n ** BigInt(branch.token.decimals) }, { branch: usd0Params.branches[1], balanceRaw: null }]);
    expect(result.slices).toEqual([UNKNOWN_SLICE]);
    expect(result.metadata).toMatchObject({ unknownExposurePct: 100, unknownExposureUnavailableReason: "partial-book-without-residual-bound" });
  });

  it.each([undefined, 20, 100, 1000])("never uses liabilities %s to bound a partial collateral book", (liabilityUsd) => {
    const branch = usd0Params.branches[0];
    const result = adaptUsd0Balances(branch, [
        { branch, balanceRaw: 40n * 10n ** BigInt(branch.token.decimals), observedDecimals: BigInt(branch.token.decimals) },
        { branch: usd0Params.branches[1], balanceRaw: null },
      ], { censusComplete: true, liabilityUsd });
    expect(result.slices).toEqual([UNKNOWN_SLICE]);
    expect(result.metadata?.unknownExposurePct).toBe(100);
    expect(result.metadata?.details).toMatchObject({ knownReserveValueUsd: 40, residualUsd: null, contextualObservationsOnly: true });
  });

  const reviewExpiry = Date.parse("2025-10-02T00:00:00Z") / 1000 + V9_CANDIDATE_POLICY_V1.policy.semantic.evidence.evidenceExpiry.reviewedResearchMaxAgeSec;
  it.each([
    ["2099-01-01", CENSUS_NOW_SEC, false],
    ["2026-10-02", CENSUS_NOW_SEC, false],
    ["2026-10-01", CENSUS_NOW_SEC, true],
    ["2025-10-02", CENSUS_NOW_SEC, false],
    ["2025-10-02", reviewExpiry, true],
    ["2025-10-02", reviewExpiry + 1, false],
  ] as const)("gates reviewed census %s at %s", async (reviewedAt, nowSec, admitted) => {
    const config = singleBranchUsd0Census(reviewedAt);
    const { result } = await runUsual({ ...usualNetwork(), block: { timestamp: nowSec } }, config, nowSec);
    expect(result.metadata?.censusComplete).toBe(admitted);
    expect(result.metadata?.collateralizationRatio).toBe(admitted ? 0.1 : undefined);
    expect(result.metadata?.unknownExposurePct).toBe(admitted ? 0 : undefined);
  });

  it("does not let an elapsed current review certify an observation pinned before that review", async () => {
    const config = singleBranchUsd0Census("2026-10-01");
    const block = { timestamp: Date.parse("2026-10-01T12:00:00Z") / 1000 };
    const { result } = await runUsual({ ...usualNetwork(), block }, config);
    expect(result.metadata?.censusComplete).toBe(false);
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.metadata?.unknownExposurePct).toBeUndefined();
  });

  it("does not claim zero unknown exposure from an uncertified configured roster", () => {
    const branch = usd0Params.branches[0];
    const result = adaptUsd0Balances(branch, [{ branch, balanceRaw: 10n ** BigInt(branch.token.decimals) }]);
    expect(result.metadata?.censusComplete).toBe(false);
    expect(result.metadata?.unknownExposurePct).toBeUndefined();
    expect(result.metadata?.unknownExposureUnavailableReason).toBe("configured-branches-not-certified-census");
  });

  it("rejects an unsupported census mode instead of silently dropping its completeness contract", () => {
    expect(() => readBranchBalanceParams({...usd0Config, params: { ...usd0Config.params, census: { kind: "assumed-complete" } } }, "evm-branch-balances")).toThrow();
  });
});

const token = "0x1111111111111111111111111111111111111111";
const holder = "0x2222222222222222222222222222222222222222";
const underlying = "0x3333333333333333333333333333333333333333";
const usdcToken = "0x4444444444444444444444444444444444444444";

const optBranch = (name: string, chain = "optimism", tokenAddress = token) => ({
  name, chain, holder, token: { chain, address: tokenAddress, decimals: 6 }, risk: "low", priceUsd: 1,
});

function optimismUsdc() {
  return optBranch("USDC", "optimism", usdcToken);
}

async function runOpt(branches: unknown[], network: AdapterNetworkSpec = {}, options: { validate?: false } = {}) {
  return runAdapter("evm-branch-balances", "jpyt-dephaser", {
    network: { block: { number: 100, timestamp: 1_800_000_000 }, ...network },
    config: makeBranchConfig(branches, { chain: "optimism" }),
    nowSec: 1_800_000_000,
    ...(options.validate === false ? { validate: false as const } : {}),
  });
}

describe("branch multichain and receipt observations", () => {
  const aggregateCall = `${holder}:0xa5fdc5de${abiWord(BigInt(token)).slice(2)}`;
  const aggregateRead = () => ({ contract: holder, selector: "0xa5fdc5de", args: [abiWord(BigInt(token))] });

  function receiptBranch(name: string, decimals: number) {
    return {...optBranch(name), token: { chain: "optimism", address: token, decimals }, priceToken: { chain: "optimism", address: underlying } };
  }

  function firstObservation(result: BranchResult) {
    return (result.metadata?.details as { branchObservations: Array<Record<string, unknown>> }).branchObservations[0];
  }

  it("checks pUSD dust and bridge risk", async () => {
    const { debtContract, branches, redemptionCapacity } = readBranchBalanceParams(TRACKED_META_BY_ID.get("pusd-plume")!.liveReservesConfig!, "evm-branch-balances");
    const nest = redemptionCapacity as { nestVault: string; complianceProxy: string };
    const run = (supply: AdapterRpcValue, age = 600, extra: AdapterNetworkSpec["rpc"] = {}) => runAdapter("evm-branch-balances", "pusd-plume", {
      nowSec: 1797616243,
      network: { block: { number: 100, timestamp: 1797616243 - age }, rpc: {
        [`ethereum:${debtContract}:totalSupply()`]: 15195573933n, [`plume:${debtContract}:totalSupply()`]: supply,
        [`${debtContract}:decimals()`]: 6n,
        ...branchRpc({
          balances: Object.fromEntries(branches.map((b, i) => [b.token.address, [27633670259n, 654806337789n, 630726575930n][i]])),
          decimals: Object.fromEntries(branches.map((b) => [b.token.address, 6n])),
        }),
        [`ethereum:${nest.nestVault}:asset()`]: BigInt(branches[0].token.address), [`plume:${nest.nestVault}:asset()`]: BigInt(branches[1].token.address),
        [`${nest.nestVault}:share()`]: BigInt(debtContract!),
        [`${nest.nestVault}:0xca1435f3`]: `${abiWord(1_000_000_000n)}${abiWord(0n).slice(2)}`,
        [`${nest.complianceProxy}:paused()`]: 0n,
        ...extra,
      } },
    });
    const supply = 1297971011695n;
    const { result } = await run(supply);
    expect(result.metadata?.details?.nominalReconciliation).toMatchObject({ shortfallRaw: "1650", liabilityRaw: "1313166585628" });
    expect(result.slices.filter((s) => s.intermediary)).toMatchObject([{ risk: "medium", intermediary: { kind: "bridge", verified: true } }]);
    // Ethereum pays no more than the 15,195.57 pUSD issued there; USDC.e never pays.
    expect(result.metadata?.redemption).toMatchObject({ capacityUsd: 15195.573933 + 654806.337789, feeBps: 0, routeStatus: "open", outputAssetKeys: ["usdc-circle"] });
    const paused = (await run(supply, 600, { [`ethereum:${nest.complianceProxy}:paused()`]: 1n })).result;
    expect(paused.metadata?.redemption).toMatchObject({ capacityUsd: 654806.337789, routeStatus: "open" });
    for (const drift of [{ [`${nest.nestVault}:share()`]: 1n }, { [`plume:${nest.nestVault}:asset()`]: BigInt(branches[2].token.address) }]) {
      const unread = (await run(supply, 600, drift)).result;
      expect(unread.metadata).not.toHaveProperty("redemption");
      expect(unread.redemptionHoldBlocked).toBe(true);
      expectAdapterWarning(unread, "pusd-redemption-unread", "info");
    }
    for (const sign of [1n, -1n]) {
      const cap = supply - 1650n + sign * 10_000n;
      expect((await run(cap)).result.metadata?.details).toHaveProperty("nominalReconciliation.shortfallRaw", String(sign * 10_000n));
      await expect(run(cap + sign)).rejects.toThrow("nominal reconciliation");
    }
    await expect(run(null)).rejects.toThrow("plume liability");
    await expect(run(1n, 601)).rejects.toThrow("block clock");
    await expect(run(1n, 0, { "eth_getBlockByNumber:0x64": () => ({ hash: abiWord(1n) }) })).rejects.toThrow("observation block");
  });

  it("aggregates holdings using each chain's pinned block", async () => {
    const { result, network } = await runOpt([optBranch("USDT"), optBranch("USDC", "base")], {
      rpc: { [`optimism:${token}:${BALANCE_OF_SELECTOR}`]: 75_000_000n, [`base:${token}:${BALANCE_OF_SELECTOR}`]: 25_000_000n, [`${token}:decimals()`]: 6n },
    });
    expect(result.slices.map(({ name, pct }) => ({ name, pct }))).toEqual([{ name: "USDT", pct: 75 }, { name: "USDC", pct: 25 }]);
    expect(result.metadata?.details?.observedBlocks).toEqual([
      { chain: "optimism", number: 100, timestamp: 1_800_000_000 },
      { chain: "base", number: 100, timestamp: 1_800_000_000 },
    ]);
    expect(network.rpcCalls.filter((c) => c.chain === "base" && c.viaMulticall).length).toBeGreaterThan(0);
  });

  it("converts aggregate cToken claims before pricing and retains the receipt decimals gate", async () => {
    const receipt = { ...receiptBranch("meUSDC", 8), receipt: { kind: "compound-v2" }, balanceRead: aggregateRead() };
    const makeNetwork = (aggregateDecimals: bigint): AdapterNetworkSpec => ({
      rpc: {
        [aggregateCall]: 100n * 10n ** 8n,
        [`${token}:decimals()`]: aggregateDecimals, [`${usdcToken}:decimals()`]: 6n,
        [`${usdcToken}:${BALANCE_OF_SELECTOR}`]: 2_327_425n, [`${token}:0x182df0f5`]: 232_742_590_670_167n,
        [`${token}:0x6f307dc3`]: BigInt(underlying), [`${underlying}:decimals()`]: 6n,
      },
    });

    const accepted = await runOpt([receipt, optimismUsdc()], makeNetwork(8n), { validate: false });
    expect(accepted.result.slices.map(({ pct }) => pct)).toEqual([50, 50]);
    expect(hasFatalWarnings(accepted.result.warnings)).toBe(false);

    const rejected = await runOpt([receipt, optimismUsdc()], makeNetwork(18n), { validate: false });
    expect(hasFatalWarnings(rejected.result.warnings)).toBe(true);
    expectAdapterWarning(rejected.result, "branch-token-decimals-mismatch");
  });

  it("keeps aggregate decimals checks on individual fallback and rejects receipt identity drift", async () => {
    const makeNetwork = (withReceipt: boolean): AdapterNetworkSpec => ({
      multicall: false,
      rpc: {
        "0x82ad56cb": null, [aggregateCall]: 1_000_000n,
        [`${token}:decimals()`]: 18n, [`${token}:0x182df0f5`]: 1_000_000n, [`${token}:0x6f307dc3`]: 1_000_000n,
        ...(withReceipt ? { [`${underlying}:decimals()`]: 6n } : {}),
      },
    });
    const aggregate = { ...optBranch("USDC"), balanceRead: aggregateRead() };
    const drifted = await runOpt([aggregate], makeNetwork(false), { validate: false });
    expect(hasFatalWarnings(drifted.result.warnings)).toBe(true);

    const withReceipt = { ...aggregate, receipt: { kind: "compound-v2" }, priceToken: { chain: "optimism", address: underlying } };
    await expect(runOpt([withReceipt], makeNetwork(true))).rejects.toThrow("underlying identity");
  });

  it("scales 18-decimal underlying claims and rejects missing conversion rates", async () => {
    const receipt = {...receiptBranch("mewETH", 8), priceUsd: 2_000, receipt: { kind: "compound-v2", exchangeRateSelector: "0x12345678" } };
    let rate: bigint | null = 2n * 10n ** 26n;
    const network: AdapterNetworkSpec = {
      rpc: {
        [`${token}:decimals()`]: null,
        [aggregateCall]: 10n * 10n ** 8n,
        [`${token}:0x70a08231`]: 10n * 10n ** 8n, [`${usdcToken}:decimals()`]: 6n,
        [`${usdcToken}:${BALANCE_OF_SELECTOR}`]: 100_000_000n, [`${token}:0x12345678`]: () => rate,
        [`${token}:0x6f307dc3`]: BigInt(underlying), [`${underlying}:decimals()`]: 18n,
      },
    };
    const priced = await runOpt([receipt, optimismUsdc()], network);
    expect(priced.result.slices.map(({ pct }) => pct)).toEqual([80, 20]);
    rate = null;
    await expect(runOpt([receipt], network)).rejects.toThrow("exchange rate unavailable");
  });

  it("scales backing-ratio-vault receipts and withholds when pricing is unavailable", async () => {
    const vault = "0x087ebaf3f1b094b2046912a5e5f0bad78df3eaa7";
    const dBranch = {...receiptBranch("dUSDC", 18), receipt: { kind: "backing-ratio-vault" as const, vault } };
    let ratio: string | null = abiWords(8n * 10n ** 17n, 1n);
    const network: AdapterNetworkSpec = {
      rpc: {
        [`${token}:decimals()`]: 18n, [`${token}:${BALANCE_OF_SELECTOR}`]: 100n * WAD,
        [`${token}:0xfbfa77cf`]: BigInt(vault), [`${token}:0x6f307dc3`]: BigInt(underlying),
        [`${vault}:0x08a7e3e1`]: () => ratio,
        [`${usdcToken}:decimals()`]: 6n, [`${usdcToken}:${BALANCE_OF_SELECTOR}`]: 20_000_000n,
      },
    };
    const priced = await runOpt([dBranch, optimismUsdc()], network);
    expect(priced.result.slices.map(({ pct }) => pct)).toEqual([80, 20]);
    expect(firstObservation(priced.result)).toMatchObject({
      balanceRaw: (100n * WAD).toString(), backingRatioRaw: (8n * 10n ** 17n).toString(), valuationBalanceRaw: (80n * WAD).toString(),
    });
    for (const bad of [`0x${"0".repeat(128)}`, `${ratio}${"1".padStart(64, "0")}`]) {
      ratio = bad;
      const degraded = await runOpt([dBranch, optimismUsdc()], network);
      expect(degraded.result.warnings?.some((w) => w.code === "branch-reserve-book-partial")).toBe(true);
      expect(degraded.result.metadata?.details).toMatchObject({ unavailableBranches: [{ name: "dUSDC", reason: "backing-ratio-unavailable" }] });
    }
    ratio = abiWords(0n, 1n);
    const zeroValued = await runOpt([dBranch, optimismUsdc()], network);
    expect(zeroValued.result.slices).toEqual([expect.objectContaining({ name: "USDC", pct: 100 })]);
    expect(firstObservation(zeroValued.result)).toMatchObject({ balanceRaw: (100n * WAD).toString(), backingRatioRaw: "0", valuationBalanceRaw: "0" });
    await expect(runOpt([{ ...dBranch, receipt: { kind: "backing-ratio-vault" as const, vault: usdcToken } }], network)).rejects.toThrow("identity mismatch");
  });
});

const POOL = "0x1116898dda4015ed8ddefb84b6e8bc24528af2d8";
const TOKENS = [
  { name: "DAI", address: "0x6b175474e89094c44da98b954eedeac495271d0f", decimals: 18, price: 0.9995 },
  { name: "USDC", address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", decimals: 6, price: 1.0001 },
  { name: "USDT", address: "0xdac17f958d2ee523a2206206994597c13d831ec7", decimals: 6, price: 1.0002 },
];
const LP_BALANCE = toFunctionSelector("getTokenBalance(uint8)");

const SNAPSHOTS = [
  {
    label: "W3R31", block: 26_122_495, timestamp: 1_791_160_000,
    lp: [617389085826156595665681n, 566903163736n, 789980651321n],
    admin: [97384663098483469878n, 89102822n, 171511020n],
    raw: [617486470489255079135559n, 566992266558n, 790152162341n],
  },
  {
    label: "R19", block: 26_124_986, timestamp: 1_791_189_059,
    lp: [548198898201131974057105n, 558846038023n, 867241759398n],
    admin: [104303681860985932031n, 90039784n, 171511020n],
    raw: [548303201882992959989136n, 558936077807n, 867413270418n],
  },
];

type Snapshot = typeof SNAPSHOTS[number];
const NUSD_TOKEN = "0x1b84765de8b7566e4ceaf4d0fd3c5af52d3dde4f";
function networkFor(snapshot: Snapshot, options: {
  multicall?: boolean; missingBalance?: number; missingPrice?: number; wrongDecimals?: number;
  poolPaused?: bigint; quote?: (lp: bigint) => bigint | null;
} = {}): AdapterNetworkSpec {
  const rpc: Record<string, AdapterRpcValue> = {
    [`${POOL}:paused()`]: options.poolPaused ?? 0n,
    [`${POOL}:0x5fd65f0f`]: abiWords(0n, 0n, 0n, 0n, 1_000_000n, 0n, BigInt(NUSD_TOKEN)),
    [`${POOL}:0x82b86600`]: BigInt(TOKENS[1].address),
    [`${TOKENS[1].address}:paused()`]: 0n,
    [`${NUSD_TOKEN}:totalSupply()`]: 1_881_658n * WAD,
    [`${POOL}:0x342a87a1`]: (call: AdapterRpcCall) => {
      const amt = BigInt(`0x${call.data.slice(10, 74)}`);
      return options.quote ? options.quote(amt) : (amt <= 400_000n * WAD ? (amt * 99_845n) / (100_000n * 10n ** 12n) : null);
    },
  };
  const coins: Record<string, unknown> = {};
  for (const [i, t] of TOKENS.entries()) {
    rpc[`${POOL}:${LP_BALANCE}${BigInt(i).toString(16).padStart(64, "0")}`] = i === options.missingBalance ? null : snapshot.lp[i];
    rpc[`${t.address}:balanceOf(address)`] = snapshot.raw[i];
    rpc[`${t.address}:decimals()`] = i === options.wrongDecimals ? 18n : BigInt(t.decimals);
    if (i !== options.missingPrice) coins[`ethereum:${t.address}`] = { price: t.price, timestamp: snapshot.timestamp, confidence: 0.99 };
  }
  return {
    block: { number: snapshot.block, timestamp: snapshot.timestamp }, multicall: options.multicall,
    rpc: { "ethereum:0xca11bde05977b3631167028862be2a173976ca11:0x82ad56cb": null, ...rpc },
    json: { [`${PRICES_BASE}/${TOKENS.filter((_, i) => i !== options.missingBalance).map((t) => `ethereum:${t.address}`).sort().join(",")}`]: { coins } },
  };
}

const pricedValue = (amount: bigint, index: number) => Number(amount) / 10 ** TOKENS[index].decimals * TOKENS[index].price;

describe("nUSD LP-attributable reserve observation", () => {
  function runSnapshot(snapshot: Snapshot, options: Parameters<typeof networkFor>[1]) {
    return runAdapter("evm-branch-balances", "nusd-nexus", { network: networkFor(snapshot, options), nowSec: snapshot.timestamp });
  }

  for (const snapshot of SNAPSHOTS) {
    it.each([true, false])(`excludes ${snapshot.label} admin balances with multicall=%s at one pinned block`, async (multicall) => {
      const { result, network } = await runSnapshot(snapshot, { multicall });
      const total = (amounts: bigint[]) => amounts.reduce((sum, amt, i) => sum + pricedValue(amt, i), 0);
      const lpValue = total(snapshot.lp);
      const adminValue = total(snapshot.admin);
      const rawValue = total(snapshot.raw);
      expect(rawValue - lpValue).toBeCloseTo(adminValue, 7);
      const details = result.metadata!.details as { knownReserveValueUsd: number; branchObservations: Array<{ name: string; balanceRaw: string }> };
      expect(Math.abs(details.knownReserveValueUsd - lpValue)).toBeLessThanOrEqual(0.0000015);
      expect(details.branchObservations.map((r) => r.balanceRaw)).toEqual(snapshot.lp.map(String));
      expect(result.slices).toHaveLength(3);
      expect(result.slices).toEqual(expect.arrayContaining(TOKENS.map((t, i) => expect.objectContaining({
        name: t.name, pct: expect.closeTo(pricedValue(snapshot.lp[i], i) / lpValue * 100, 8),
      }))));
      expect(result.metadata).toMatchObject({
        observedBlock: { chain: "ethereum", number: snapshot.block, timestamp: snapshot.timestamp },
        valuationComplete: true, censusComplete: false, unknownExposureUnavailableReason: "configured-branches-not-certified-census",
      });
      expect(result.metadata!.collateralizationRatio).toBeUndefined();
      const reads = network.rpcCalls.filter((c) => c.method === "eth_call");
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.every((c) => c.block === `0x${snapshot.block.toString(16)}`)).toBe(true);
    });
  }

  for (const missingBalance of [0, 1, 2]) {
    it.each([true, false])(`withholds weights when LP branch ${missingBalance} is unavailable, multicall=%s`, async (multicall) => {
      const snapshot = SNAPSHOTS[1];
      const { result } = await runSnapshot(snapshot, { multicall, missingBalance });
      expect(result.slices).toEqual([UNKNOWN_SLICE]);
      expect(result.metadata).toMatchObject({ valuationComplete: false, censusComplete: false, unknownExposurePct: 100 });
      expect(result.metadata!.details).toMatchObject({
        contextualObservationsOnly: true, unavailableBranches: [{ name: TOKENS[missingBalance].name, reason: "balance-unavailable" }],
      });
      expect(result.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "branch-reserve-book-partial" })]));
    });
  }

  it("withholds weights when a positive LP constituent is unpriced", async () => {
    const snapshot = SNAPSHOTS[1];
    const { result } = await runSnapshot(snapshot, { missingPrice: 1 });
    expect(result.slices).toEqual([UNKNOWN_SLICE]);
    expect(result.metadata).toMatchObject({ valuationComplete: false, unknownExposurePct: 100 });
    expect(result.metadata!.details).toMatchObject({ unavailableBranches: [{ name: "USDC", reason: "price-unavailable" }] });
  });

  it("rejects a changed token-decimals identity instead of admitting LP amounts at the wrong scale", async () => {
    const snapshot = SNAPSHOTS[1];
    const { result } = await runSnapshot(snapshot, { wrongDecimals: 1 });
    expect(result.metadata).toMatchObject({ valuationComplete: false, unknownExposurePct: 100 });
    expect(result.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "branch-token-decimals-mismatch", effect: "fatal" })]));
  });

  it("binary-searches NexusPool USDC quote below revert/cost cliffs, publishes measured zero, and fails closed on RPC error", async () => {
    const ok = (await runSnapshot(SNAPSHOTS[0], { multicall: true })).result;
    const red = ok.metadata?.redemption as { capacityUsd: number; feeBps: number; routeStatus: string; outputAssetKeys: string[] };
    expect(red).toMatchObject({ routeStatus: "open", outputAssetKeys: ["usdc-circle"] });
    expect(red.capacityUsd).toBeGreaterThan(397_000);
    expect(red.capacityUsd).toBeLessThanOrEqual(400_000);
    expect(red.feeBps).toBeCloseTo(15.5, 1);
    const costCapped = (await runSnapshot(SNAPSHOTS[0], { multicall: true, quote: (lp) => (lp * (lp <= 200_000n * WAD ? 99_500n : 97_000n)) / (100_000n * 10n ** 12n) })).result;
    expect((costCapped.metadata?.redemption as { capacityUsd: number }).capacityUsd).toBeLessThanOrEqual(200_000);
    expect((await runSnapshot(SNAPSHOTS[0], { multicall: true, quote: (lp) => (lp * 97_000n) / (100_000n * 10n ** 12n) })).result.metadata?.redemption).toMatchObject({ capacityUsd: 0, capacityRatioOfSupply: 0, routeStatus: "open", feeBps: 300 });
    // An unexplained revert of the minimum quote is unavailable while the pool still holds USDC.
    const reverted = (await runSnapshot(SNAPSHOTS[0], { multicall: true, quote: () => null })).result;
    expect(reverted.redemptionHoldBlocked).toBe(true);
    expect((await runSnapshot(SNAPSHOTS[0], { multicall: true, quote: () => 0n })).result.redemptionHoldBlocked).toBe(true);
    expect(reverted.metadata).not.toHaveProperty("redemption");
    expectAdapterWarning(reverted, "nexus-pool-redemption-unavailable", "info");
    expect((await runSnapshot(SNAPSHOTS[0], { multicall: true, poolPaused: 1n })).result.metadata?.redemption).toMatchObject({ capacityUsd: 0, routeStatus: "paused" });
    const rpcErr = (await runSnapshot(SNAPSHOTS[0], { multicall: false })).result;
    expect(rpcErr.metadata).not.toHaveProperty("redemption");
    expectAdapterWarning(rpcErr, "nexus-pool-redemption-unavailable", "info");
  });
});
