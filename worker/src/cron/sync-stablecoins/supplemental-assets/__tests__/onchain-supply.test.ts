import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { isFixedDecimalDeployment } from "@shared/lib/deployment-amounts";
import * as supplyPerimeter from "@shared/lib/supply-perimeter-changes";
import * as onchainSupplyProbe from "@shared/lib/onchain-supply-probe";
import { CURATED_AGGREGATE_ESCROW_RESIDUALS } from "@shared/lib/onchain-supply-probe";
import { buildChainRpcs, type ChainRpcConfig } from "../../../../lib/chain-registry";
import { createDwellirNativeCapability } from "../../../../lib/dwellir-native";
import * as evmRpc from "../../../../lib/evm-rpc";
import * as nativeSupply from "../../../../lib/native-token-supply";
import { TOTAL_SUPPLY_SELECTOR } from "../../../../lib/evm-selectors";
import { CURATED_ONCHAIN_SUPPLY_EXCLUSIONS } from "../../../../lib/onchain-supply-exclusions";
import { publicKeyBytes } from "../../../../lib/solana-whirlpool/program-address";
import { SOLANA_TOKEN_2022_PROGRAM, SOLANA_TOKEN_PROGRAM, type SolanaAccount } from "../../../../lib/solana-observation";
import { restorePreferredNativeSupply } from "../../supply-restore";

const fetchEearnSuiSupplyMock = vi.hoisted(() => vi.fn());
vi.mock("../sui-vault-supply", () => ({ fetchEearnSuiSupply: fetchEearnSuiSupplyMock }));
const fetchErc20TotalSupplyMock = vi.fn();
const probeTrackedTokenSupplyMock = vi.fn();
const fetchOnchainUint256Mock = vi.fn();
const fetchSolanaTokenSupplyMock = vi.fn();
const fetchSolanaAccountsMock = vi.fn();
const fetchStarknetTotalSupplyMock = vi.fn();
const fetchIcrcLedgerTotalSupplyMock = vi.fn();
const fetchMoveFungibleAssetSupplyMock = vi.fn();
const fetchStellarSupplyMock = vi.hoisted(() => vi.fn());
const observeStellarSupplyMock = vi.hoisted(() => vi.fn());
vi.mock("../stellar-supply", () => ({ fetchStellarSupply: fetchStellarSupplyMock, observeStellarSupply: observeStellarSupplyMock }));

vi.mock("../../../reserve-adapters/helpers", () => ({
  fetchErc20TotalSupply: (...args: unknown[]) => fetchErc20TotalSupplyMock(...args),
  fetchOnchainUint256: (...args: unknown[]) => fetchOnchainUint256Mock(...args),
  fetchStarknetTotalSupply: (...args: unknown[]) => fetchStarknetTotalSupplyMock(...args),
  fetchIcrcLedgerTotalSupply: (...args: unknown[]) => fetchIcrcLedgerTotalSupplyMock(...args),
  probeTrackedTokenSupply: (...args: unknown[]) => probeTrackedTokenSupplyMock(...args),
}));

vi.mock("../../../../lib/chain-observation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../lib/chain-observation")>()),
  fetchSolanaTokenSupply: (...args: unknown[]) => fetchSolanaTokenSupplyMock(...args),
  fetchSolanaAccounts: (...args: unknown[]) => fetchSolanaAccountsMock(...args),
  fetchMoveFungibleAssetSupply: (...args: unknown[]) => fetchMoveFungibleAssetSupplyMock(...args),
}));

import { fetchCuratedAggregateOnChainMcap as fetchChainMcap, fetchOnChainMcap, fetchOnChainSupplyPartition, prefersOnChainSupplyMcap } from "../onchain-supply";
import { resolveCuratedAggregateSupplementalSupply } from "../shared";
import * as xrplSupply from "../xrpl-supply";
const BLOCK_HASH = `0x${"1".repeat(64)}` as const;
const solanaMintAccount = (supply: bigint, decimals = 6): SolanaAccount => {
  const data = new Uint8Array(82);
  new DataView(data.buffer).setBigUint64(36, supply, true);
  data[44] = decimals;
  data[45] = 1; // initialized
  return { owner: SOLANA_TOKEN_PROGRAM, data };
};
const solanaTokenAccount = (amount: bigint, mint: string): SolanaAccount => {
  const data = new Uint8Array(165);
  data.set(publicKeyBytes(mint), 0);
  new DataView(data.buffer).setBigUint64(64, amount, true);
  data[108] = 1; // initialized
  return { owner: SOLANA_TOKEN_PROGRAM, data };
};
const expectWithheld = (warn: { mock: { calls: unknown[][] } }, metadata: Record<string, unknown>) => expect(warn.mock.calls.map(([line]) => JSON.parse(String(line))))
  .toContainEqual(expect.objectContaining({ event: "onchain-supply-contract-withheld", metadata: expect.objectContaining(metadata) }));
beforeEach(() => {
  const nowMs = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(nowMs);
  vi.spyOn(evmRpc, "fetchEvmBlockNumber").mockResolvedValue(123);
  vi.spyOn(evmRpc, "fetchEvmBlockHeader").mockImplementation(async () => ({
    number: 123, hash: BLOCK_HASH, timestamp: clockSec() - 30,
  }));
  vi.spyOn(evmRpc, "fetchEvmRpcBatch").mockResolvedValue(null);
  vi.spyOn(evmRpc, "fetchEvmUint256AtBlock").mockImplementation(async (chain, contract, data) =>
    data === TOTAL_SUPPLY_SELECTOR
      ? probeTrackedTokenSupplyMock(undefined, { chain })
      : fetchOnchainUint256Mock({ chain, contract, data }),
  );
});
afterEach(() => vi.restoreAllMocks());

const tracked = (id: string) => TRACKED_META_BY_ID.get(id)!;
const clockSec = () => Math.floor(Date.now() / 1000);
const evmUint256 = () => vi.mocked(evmRpc.fetchEvmUint256AtBlock);
const evmHeader = () => vi.mocked(evmRpc.fetchEvmBlockHeader);
const expectNoMcap = (...args: Parameters<typeof fetchChainMcap>) => expect(fetchChainMcap(...args)).resolves.toBeNull();

describe("supply deployment failure reasons", () => {
  it.each([
    "jtrsy-anemoy", "susdai-usd-ai", "myrc-blox", "usyc-hashnote", "thbill-theo", "onyc-onre",
  ])("prefers %s's reviewed complete native stock and withholds an unreadable leg", async (id) => {
    const meta = tracked(id);
    expect(prefersOnChainSupplyMcap(meta)).toBe(true);
    probeTrackedTokenSupplyMock.mockResolvedValue(null);
    fetchErc20TotalSupplyMock.mockResolvedValue(null);
    await expectNoMcap(meta, 1.04, buildChainRpcs());
  });

  it.each(["ustb-superstate", "gtusdcp-gauntlet"])("keeps %s outside preferred on-chain replacement", (id) => {
    const meta = TRACKED_META_BY_ID.get(id);
    expect(meta).toBeDefined();
    expect(prefersOnChainSupplyMcap(meta!)).toBe(false);
  });

  it.each([false, true])("withholds sFRAX when the joined stock generation is unavailable (native-only roster: %s)", async (nativeOnly) => {
    const source = tracked("sfrax-frax");
    const meta = nativeOnly ? { ...source, contracts: source.contracts!.filter(({ chain }) => chain === "ethereum") } : source;
    const reads = [probeTrackedTokenSupplyMock, fetchErc20TotalSupplyMock, fetchSolanaTokenSupplyMock, fetchOnchainUint256Mock];
    for (const mock of reads) mock.mockClear();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await fetchChainMcap(meta, 1.14, buildChainRpcs())).toBeNull();
    expect(await fetchOnChainMcap(meta, 1.14, buildChainRpcs())).toBeNull();
    expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual(["aggregate", "contract"].map((kind) => expect.objectContaining({
      event: `onchain-supply-${kind}-withheld`, metadata: { stablecoinId: "sfrax-frax", reason: "economic-float-unreconciled", rule: "R4" },
    })));
    for (const mock of reads) expect(mock).not.toHaveBeenCalled();
  });

  it("keeps pre-resolved URLs incumbent-only while retaining the map-aware EVM path", async () => {
    const chainRpcs = buildChainRpcs("test-alchemy", undefined, { dwellirApiKey: "test-dwellir" });
    const sonic = chainRpcs.get("sonic")!;
    const incumbentUrls = sonic.endpoints.filter((endpoint) => endpoint.operator !== "dwellir" && endpoint.position === "registry")
      .map((endpoint) => endpoint.url);
    const meta: StablecoinMeta = {
      ...tracked("steakusdg-steakhouse"),
      contracts: [{ chain: "sonic", address: "0x0000000000000000000000000000000000000001", decimals: 18 }],
    };
    probeTrackedTokenSupplyMock.mockClear();
    probeTrackedTokenSupplyMock.mockResolvedValue(100n * 10n ** 18n);
    expect(await fetchOnChainMcap(meta, 1, chainRpcs)).toMatchObject({ mcap: 100 });
    // Base holds locked USD3 copies. Listed alone, they are not USD3's supply.
    const usd3 = tracked("usd3-3jane");
    expect(await fetchOnChainMcap({ ...usd3, contracts: usd3.contracts!.filter(({ chain }) => chain === "base") }, 1, chainRpcs)).toBeNull();
    expect(probeTrackedTokenSupplyMock.mock.calls[0]?.slice(4, 7))
      .toEqual([{ chainRpcs }, incumbentUrls[0], incumbentUrls[1]]);
  });

  it("names AA's unreadable totalSupply without admitting supply or replacing it with zero", async () => {
    const meta = tracked("aa-falconx-mev-capital");
    probeTrackedTokenSupplyMock.mockResolvedValue(null);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await fetchOnChainMcap(meta, 1.04)).toBeNull();
    expectWithheld(warn, { stablecoinId: meta.id, chain: "ethereum", contract: meta.contracts![0].address, reason: "total-supply-read-unavailable" });
  });

  it("preserves caller cancellation instead of classifying it as an unavailable supply read", async () => {
    const signal = AbortSignal.abort();
    probeTrackedTokenSupplyMock.mockResolvedValue(null);
    await expect(fetchOnChainMcap(tracked("aa-falconx-mev-capital"), 1.04, undefined, signal))
      .rejects.toThrow();
  });
});

describe("joined EVM supply observations", () => {
  it("dates PAXG by the oldest included block or slot and withholds it when a clock is missing", async () => {
    const meta = tracked("paxg-paxos");
    const at = clockSec() - 90;
    evmUint256().mockResolvedValue(100n * 10n ** 18n);
    const solana = meta.contracts!.find(({ chain }) => chain === "solana")!;
    if (!isFixedDecimalDeployment(solana)) throw new Error("PAXG requires fixed decimals");
    const read = vi.spyOn(nativeSupply, "observeSolanaTokenSupply").mockResolvedValue({
      rawSupply: 100n * 10n ** BigInt(solana.decimals), slot: 456, observedAt: at,
    });
    await expect(fetchChainMcap(meta, 3000)).resolves.toMatchObject({ mcap: 1200000, nativeSupply: 400, observedAt: at });
    expect(evmUint256().mock.calls.map(([chain]) => chain)).toEqual(["ethereum", "base", "robinhood"]);
    read.mockResolvedValue(null);
    await expectNoMcap(meta, 3000);
  });

  it("adds IDRX's two exchangeable Solana mints at one slot or withholds the total", async () => {
    const meta = tracked("idrx-idrx");
    const observedAt = clockSec() - 40;
    const [current, retired] = meta.contracts!.filter(({ chain }) => chain === "solana").map(({ address }) => address);
    evmUint256().mockImplementation(async (_chain, _contract, data) => data === TOTAL_SUPPLY_SELECTOR ? 10_000n : 0n);
    const census = (retiredMint: SolanaAccount | null) => fetchSolanaAccountsMock.mockReset().mockResolvedValue({
      observedBlock: { chain: "solana", number: 456, timestamp: observedAt },
      accounts: new Map([[current, solanaMintAccount(10_000_000_000n, 2)], [retired, retiredMint]]),
    });
    census(solanaMintAccount(7_700_000_000n, 2));
    // Two registers without decimals and seven with two hold 10,000 raw units each.
    await expect(fetchChainMcap(meta, 1)).resolves.toMatchObject({ nativeSupply: 177_020_700, observedAt });
    expect(fetchSolanaAccountsMock.mock.calls.map(([addresses]) => addresses)).toEqual([[current, retired]]);
    census(null);
    await expectNoMcap(meta, 1);
  });

  it("withholds wrapper stock until the reviewed perimeter cutover", async () => {
    const meta = tracked("kau-kinesis");
    await expectNoMcap(meta, 134.4771);
    expect(evmRpc.fetchEvmUint256AtBlock).not.toHaveBeenCalled();
  });

  it.each([["kau-kinesis", 1_640_000, 134.4771], ["kag-kinesis", 35_000, 57.994]] as const)(
    "values the reviewed %s Ethereum wrapper stock", async (id, nativeSupply, price) => {
      vi.spyOn(supplyPerimeter, "isKinesisWrapperSupplyCutoverActive").mockReturnValue(true);
      const meta = tracked(id);
      evmUint256().mockResolvedValue(BigInt(nativeSupply) * 10n ** 18n);
      await expect(fetchChainMcap(meta, price)).resolves.toMatchObject({
        mcap: nativeSupply * price, nativeSupply, observedAt: clockSec() - 30,
      });
      expect(evmRpc.fetchEvmUint256AtBlock).toHaveBeenCalledWith(
        "ethereum", meta.contracts![0].address, TOTAL_SUPPLY_SELECTOR, 123, expect.objectContaining({ stateBlockHash: BLOCK_HASH }),
      );
    },
  );

  it.each(["changed-hash", "stale", "future"] as const)("withholds joined circulation for a %s observation header", async (fault) => {
    const meta = tracked("usg-tangent");
    evmUint256().mockImplementation(async (_chain, _contract, data) => data === TOTAL_SUPPLY_SELECTOR ? 1000n * 10n ** 18n : 0n);
    evmHeader().mockImplementation(async () => ({
      number: 123, hash: fault === "changed-hash" && evmHeader().mock.calls.length > 1 ? `0x${"2".repeat(64)}` : BLOCK_HASH,
      timestamp: clockSec() + (fault === "stale" ? -301 : fault === "future" ? 1 : -30),
    }));
    await expect(fetchOnChainMcap(meta, 1)).resolves.toBeNull();
  });
});

function makeMeta(input: Pick<StablecoinMeta, "id" | "name" | "symbol" | "contracts">
  & { detailProvider?: StablecoinMeta["detailProvider"]; flags?: Partial<StablecoinMeta["flags"]> }): StablecoinMeta {
  return { detailProvider: "coingecko", ...input,
    flags: { pegCurrency: "USD", backing: "rwa-backed", governance: "centralized-dependent", ...input.flags } } as StablecoinMeta;
}

const YIELD_NAV_FLAGS = { backing: "crypto-backed", yieldBearing: true, navToken: true } as const;
const makeMovementMeta = () => makeMeta({ id: "usdcx-movement", name: "Movement USDCx", symbol: "USDCx",
  contracts: [{ chain: "movement", address: "0xba11833544a2f99eec743f41a228ca6ffa7f13c3b6b04681d5a79a8b75ff225e", decimals: 6 }] });

const publicRpc = (chainId: string, chainName: string, type: ChainRpcConfig["type"], url: string, explorerUrl: string): [string, ChainRpcConfig] => [chainId, {
  chainId, chainName, type, endpoints: [{ url, operator: "public", keyed: false, position: "registry", stateHistory: "archive", logsHistory: "full" }], explorerUrl }];
const movementChainRpcs = () => new Map<string, ChainRpcConfig>([
  publicRpc("movement", "Movement", "other", "https://mainnet.movementnetwork.xyz/v1", "https://explorer.movementnetwork.xyz"),
]);
/** The 2026-12-28 01:46Z readings; ages are seconds before the clock. */
const MOVEMENT_READINGS = { supply: 242_798_028_722n, ethereum: 242_709_080_804n as bigint | null, arc: 136_947_918n as bigint | null,
  ledgerAge: 3 as number | undefined, ethereumAge: 14, arcAge: 0, arcDomain: 26n, arcToken: BigInt("0xba11833544a2f99eec743f41a228ca6ffa7f13c3b6b04681d5a79a8b75ff225e"),
  arcDecimals: 6n, arcReorg: false };
function mockMovement(override: Partial<typeof MOVEMENT_READINGS> = {}) {
  const at = { ...MOVEMENT_READINGS, ...override };
  fetchMoveFungibleAssetSupplyMock.mockReset().mockResolvedValue({ rawSupply: at.supply, decimals: 6, ledgerVersion: "246754554",
    ledgerTimestampSec: at.ledgerAge === undefined ? undefined : clockSec() - at.ledgerAge });
  let arcHeaders = 0;
  evmHeader().mockImplementation(async (chain) => ({ number: 123, timestamp: clockSec() - (chain === "arc" ? at.arcAge : at.ethereumAge),
    hash: chain === "arc" && arcHeaders++ > 0 && at.arcReorg ? `0x${"2".repeat(64)}` : BLOCK_HASH }));
  const usdc = { ethereum: "a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", arc: "3600000000000000000000000000000000000000" };
  evmUint256().mockReset().mockImplementation(async (chain, contract, data) => {
    const arc = chain === "arc", token = usdc[chain as keyof typeof usdc].padStart(64, "0"), domain = "2715".padStart(64, "0");
    if (contract === `0x${token.slice(24)}` && data === "0x313ce567") return arc ? at.arcDecimals : 6n;
    if (contract !== "0x8888888199b2Df864bf678259607d6D5EBb4e3Ce") return null;
    if (data === "0xc2fb26a6") return arc ? at.arcDomain : 0n;
    if (data === `0xb3467549${domain}${token}`) return arc ? at.arcToken : MOVEMENT_READINGS.arcToken;
    return data === `0xc47cf5ef${token}${domain}` ? (arc ? at.arc : at.ethereum) : null;
  });
}

const makeSkyMeta = () => makeMeta({ id: "susds-sky", name: "Savings USDS", symbol: "sUSDS", flags: YIELD_NAV_FLAGS,
  contracts: ["ethereum", "base", "optimism", "arbitrum", "unichain"].map((chain, i) => ({ chain, address: `0x${String(i + 1).padStart(40, "0")}`, decimals: 18 })) });
const makeChfauMeta = () => tracked("chfau-allunity");

const SUSDE_OFT = "0x211cc4dd073734da055fbf44a2b4667d5e5fe5d2";
const SUSDE_REPRESENTATION_CHAINS = [
  "plasma", "linea", "fraxtal", "hyperevm", "berachain", "zircuit", "metis", "xlayer",
  "base", "bsc", "morph-l2", "scroll", "kava", "swellchain", "mode", "mantle",
  "arbitrum", "manta", "optimism", "zksync", "avalanche", "solana", "monad", "ink",
];
const makeSusdeMeta = () => makeMeta({ id: "susde-ethena", name: "Staked USDe", symbol: "sUSDe", flags: YIELD_NAV_FLAGS, contracts: [
  { chain: "ethereum", address: "0x9d39a5de30e57443bff2a8307a4256c8797a3497", decimals: 18 },
  ...SUSDE_REPRESENTATION_CHAINS.map((chain) => ({ chain, address: SUSDE_OFT, decimals: 18 })),
] });
const makeSingleContractMeta = () => makeMeta({ id: "susdc-spark", name: "Spark Savings USDC", symbol: "sUSDC", flags: YIELD_NAV_FLAGS,
  contracts: [{ chain: "ethereum", address: "0x0000000000000000000000000000000000000009", decimals: 18 }] });

async function expectOnChainFailure(meta: StablecoinMeta, reason: string, chainRpcs?: Map<string, ChainRpcConfig>) {
  const onFailure = vi.fn();
  await expect(fetchOnChainMcap(meta, 1, chainRpcs, undefined, undefined, onFailure)).resolves.toBeNull();
  expect(onFailure).toHaveBeenCalledWith(reason);
}

describe("fetchOnChainMcap", () => {
  beforeEach(() => {
    fetchErc20TotalSupplyMock.mockReset();
    probeTrackedTokenSupplyMock.mockReset();
    fetchMoveFungibleAssetSupplyMock.mockReset();
  });

  it("refuses a Movement deployment that is not the reviewed USDCx asset", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expectOnChainFailure({ ...makeMovementMeta(), id: "usdcx-unconfigured" }, "legs-unreadable", movementChainRpcs());
    expect(fetchMoveFungibleAssetSupplyMock).not.toHaveBeenCalled();
    expectWithheld(warn, { stablecoinId: "usdcx-unconfigured", reason: "supply-probe-failed" });
  });

  it("withholds Movement stock whose ledger decimals do not match the tracked deployment", async () => {
    fetchMoveFungibleAssetSupplyMock.mockResolvedValue({ rawSupply: 1_000_000n, decimals: 8, ledgerVersion: "199722477", ledgerTimestampSec: clockSec() });
    await expectOnChainFailure(makeMovementMeta(), "partition-invalid", movementChainRpcs());
  });

  it.each([
    ["a holder balance read returns null", null, "legs-unreadable"],
    ["holder balances consume the whole supply", 100n * 10n ** 18n, "partition-invalid"],
  ])("withholds curated exclusions when %s", async (_label, held, failure) => {
    evmUint256().mockImplementation(async (_chain, _contract, data) => data === TOTAL_SUPPLY_SELECTOR ? 100n * 10n ** 18n : held);
    await expectOnChainFailure(tracked("usg-tangent"), failure);
  });

  it("rejects a curated exclusion on a deployment outside the exclusion chain", async () => {
    const source = tracked("usg-tangent");
    probeTrackedTokenSupplyMock.mockResolvedValue(1_000n * 10n ** 18n);
    await expectOnChainFailure({ ...source, contracts: [{ ...source.contracts![0], chain: "base" }] }, "partition-invalid");
  });

  it("passes through the resolved chain and chain label for the single-contract fallback", async () => {
    probeTrackedTokenSupplyMock.mockResolvedValue(1_000n * 10n ** 18n);
    fetchOnchainUint256Mock.mockResolvedValue(10n ** 18n);
    await expect(fetchOnChainMcap(makeSingleContractMeta(), 1)).resolves.toMatchObject({ mcap: 1_000, chain: "ethereum", chainLabel: expect.any(String) });
  });

  it.each([
    { chain: "ethereum", decimals: null },
    { chain: "xrpl", decimals: null, amountEncoding: { kind: "xrpl-issued-currency" as const } },
    { chain: "xrpl", decimals: 6 },
    { chain: "ethereum", decimals: 6, amountEncoding: { kind: "xrpl-issued-currency" as const } },
  ])("skips deployments without fixed-decimal amounts: %j", async (deployment) => {
    const source = makeSingleContractMeta();
    await expect(fetchOnChainMcap({ ...source, contracts: [{ ...source.contracts![0], ...deployment }] }, 1)).resolves.toBeNull();
    expect(probeTrackedTokenSupplyMock).not.toHaveBeenCalled();
    expect(fetchErc20TotalSupplyMock).not.toHaveBeenCalled();
  });
});

describe("fetchCuratedAggregateOnChainMcap", () => {
  it("carries Movement only with the original pinned supply clock", () => {
    const { id, name, symbol } = makeMovementMeta(), now = clockSec();
    const carry = (supplyObservedAt?: number, supplyObservedAtKind?: "pinned-state") =>
      restorePreferredNativeSupply({ id, name, symbol }, {
        id, name, symbol, supplyObservedAt, supplyObservedAtKind, supplySource: "onchain-total-supply",
        circulating: { peggedUSD: 10 }, chainCirculating: { Movement: { chainId: "movement", current: 10 } },
      }, now);
    expect(carry(now - 60).supplyRestored).toBeUndefined();
    expect(carry(undefined, "pinned-state").supplyRestored).toBeUndefined();
    expect(carry(now - 60, "pinned-state")).toMatchObject({ supplyObservedAt: now - 60, supplyRestored: true });
  });

  it.each([
    ["live Ethereum plus Arc collateral", {}, 14],
    ["an observed zero on Arc", { ethereum: 242_798_028_722n, arc: 0n }, 14],
    ["exactly 500 bps of excess", { supply: 10_000n, ethereum: 10_000n, arc: 500n }, 14],
    ["a ledger older than both reserve blocks", { ledgerAge: 300 }, 300],
  ])("admits Movement USDCx against %s, dated by its oldest clock", async (_label, readings, age) => {
    const dwellirNative = createDwellirNativeCapability("native-test-key-placeholder"), chainRpcs = movementChainRpcs();
    mockMovement(readings);
    const current = Number({ ...MOVEMENT_READINGS, ...readings }.supply) / 1e6;
    await expect(fetchChainMcap(makeMovementMeta(), 1, chainRpcs, undefined, dwellirNative)).resolves.toEqual(expect.objectContaining({
      mcap: current, supplySource: "onchain-total-supply", observedAt: clockSec() - age, observedAtKind: "pinned-state",
      chainCirculating: { Movement: { current, chainId: "movement" } },
    }));
    expect(fetchMoveFungibleAssetSupplyMock.mock.calls[0]?.[3]).toEqual({ dwellirNative });
    expect(evmUint256().mock.calls.map(([chain]) => chain)).toEqual([...Array(4).fill("ethereum"), ...Array(4).fill("arc")]);
    for (const [, , , , options] of evmUint256().mock.calls) expect(options).toMatchObject({
      chainRpcs, stateBlockHash: BLOCK_HASH, deadlineMs: Date.now() + 20_000, timeoutMs: 4_000, maxRetries: 0,
    });
    const affinities = evmUint256().mock.calls.map(call => call[4]?.rpcAffinity);
    expect(affinities[0]).toBeDefined();
    expect(new Set(affinities).size).toBe(2);
  });

  it.each([
    ["Ethereum collateral is unreadable", { ethereum: null, arc: 242_798_028_722n }, "legs-unreadable"],
    ["Arc collateral is unreadable", { ethereum: 242_798_028_722n, arc: null }, "legs-unreadable"],
    ["the ledger clock is missing", { ledgerAge: undefined }, "legs-unreadable"],
    ["the ledger clock is in the future", { ledgerAge: -1 }, "partition-invalid"],
    ["the ledger clock is stale", { ledgerAge: 301 }, "partition-invalid"],
    ["the Ethereum block is stale", { ethereumAge: 301 }, "partition-invalid"],
    ["the Arc block is in the future", { arcAge: -1 }, "partition-invalid"],
    ["the Arc block is replaced", { arcReorg: true }, "partition-invalid"],
    ["Arc reports another Circle domain", { arcDomain: 0n }, "partition-invalid"],
    ["Arc maps domain 10005 to no token", { arcToken: 0n }, "partition-invalid"],
    ["Arc USDC reports native 18 decimals", { arcDecimals: 18n }, "partition-invalid"],
    ["both chains are one unit short", { arc: 88_947_917n }, "partition-invalid"],
    ["excess passes 500 bps", { supply: 10_000n, ethereum: 10_000n, arc: 501n }, "partition-invalid"],
  ])("withholds Movement USDCx when %s", async (_label, readings, failure) => {
    mockMovement(readings);
    await expectOnChainFailure(makeMovementMeta(), failure, movementChainRpcs());
  });

  it("fails Movement USDCx closed when its ledger observation is unavailable", async () => {
    fetchMoveFungibleAssetSupplyMock.mockResolvedValue(null);
    await expectNoMcap(makeMovementMeta(), 1, movementChainRpcs());
    expect(evmUint256()).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    fetchErc20TotalSupplyMock.mockReset();
    probeTrackedTokenSupplyMock.mockReset();
    fetchOnchainUint256Mock.mockReset();
    fetchSolanaTokenSupplyMock.mockReset();
    fetchStarknetTotalSupplyMock.mockReset();
    fetchIcrcLedgerTotalSupplyMock.mockReset();
    fetchMoveFungibleAssetSupplyMock.mockReset();
  });

  it.each([
    { balances: [50, 50, 50, 50], canonical: 1_000, remaining: null, residual: null },
    { balances: [105, 55, 30, 10], canonical: 1_000, remaining: 800, residual: 15 },
    { balances: [100, 50, 25, 10], canonical: 185, remaining: 0, residual: 0 },
  ])("reconciles SkyLink lockboxes per route ($balances)", async ({ balances, canonical, remaining, residual }) => {
    probeTrackedTokenSupplyMock.mockImplementation(async (_meta, input) => {
      if (input?.chain === "ethereum") return BigInt(canonical) * 10n ** 18n;
      if (input?.chain === "base") return 100n * 10n ** 18n;
      if (input?.chain === "optimism") return 50n * 10n ** 18n;
      if (input?.chain === "arbitrum") return 25n * 10n ** 18n;
      if (input?.chain === "unichain") return 10n * 10n ** 18n;
      return 0n;
    });

    for (const balance of balances) fetchOnchainUint256Mock.mockResolvedValueOnce(BigInt(balance) * 10n ** 18n);
    const price = 0.17;
    const result = await fetchChainMcap(makeSkyMeta(), price);
    if (remaining == null || residual == null) {
      expect(result).toBeNull();
      return;
    }

    expect(result).toMatchObject({
      mcap: canonical * price,
      supplySource: "onchain-total-supply",
      chainCirculating: {
        Ethereum: { current: remaining * price, chainId: "ethereum" },
        "sUSDS unattributed SkyLink escrow": { current: residual * price },
        Base: { current: 100 * price, chainId: "base" },
        Optimism: { current: 50 * price, chainId: "optimism" },
        Arbitrum: { current: 25 * price, chainId: "arbitrum" },
        Unichain: { current: 10 * price, chainId: "unichain" },
      },
    });
    expect(result?.observedAt).toBe(clockSec() - 30);
    const escrowCalls = evmUint256().mock.calls.filter((call) => call[2] !== TOTAL_SUPPLY_SELECTOR);
    expect(escrowCalls).toHaveLength(4);
    expect(escrowCalls.every((call) => call[0] === "ethereum" && call[3] === 123 && call[4]?.stateBlockHash === BLOCK_HASH)).toBe(true);
  });

  it("fails closed when representation supply is not smaller than canonical supply", async () => {
    probeTrackedTokenSupplyMock.mockImplementation(async (_meta, input) =>
      input?.chain === "ethereum" ? 100n * 10n ** 18n : 50n * 10n ** 18n,
    );

    await expectNoMcap(makeSkyMeta(), 1);
  });

  /** CHFAU's Ethereum stock plus zero Polygon/Tempo legs; unlisted chains read as unavailable. */
  const mockChfauErc20 = (supplies: Record<string, bigint | null>) => fetchErc20TotalSupplyMock.mockImplementation(async (input) =>
    ({ ethereum: 49_680_021_921_656n, polygon: 0n, tempo: 0n, ...supplies } as Record<string, bigint | null>)[input?.chain ?? ""] ?? null);

  it("keeps CHFAU aggregate supply when reviewed native deployments have zero supply", async () => {
    mockChfauErc20({ base: 0n, arc: 0n });
    fetchSolanaTokenSupplyMock.mockResolvedValue(0n);

    const result = await fetchChainMcap(makeChfauMeta(), 1.12);

    expect(result?.supplySource).toBe("onchain-total-supply");
    expect(result?.mcap).toBeCloseTo(55_641_624.55225472, 6);
    expect(result?.chainCirculating?.Ethereum?.current).toBeCloseTo(55_641_624.55225472, 6);
    for (const chain of ["Polygon", "Base", "Tempo", "Solana", "Arc"]) expect(result?.chainCirculating?.[chain]?.current).toBe(0);
    expect(fetchErc20TotalSupplyMock).toHaveBeenCalledTimes(5);
  });

  it("fails CHFAU aggregate supply closed when a reviewed native deployment cannot be read", async () => {
    mockChfauErc20({ base: null });

    await expectNoMcap(makeChfauMeta(), 1.12);
  });

  function mockSusdeLegs(): void {
    // Every configured representation reads 10; the X Layer leg is the one
    // allowZeroSupply leg and therefore bypasses the probe.
    probeTrackedTokenSupplyMock.mockImplementation(async (_meta, input) =>
      input?.chain === "ethereum" ? 1_000n * 10n ** 18n : 10n * 10n ** 18n,
    );
    fetchErc20TotalSupplyMock.mockResolvedValue(10n * 10n ** 18n);
  }

  it("splits sUSDe's canonical row into free float and an unattributed escrow remainder", async () => {
    mockSusdeLegs();
    // 24 live representations consume 240 of 300. Stranded Blast stock stays in escrow.
    fetchOnchainUint256Mock.mockResolvedValue(300n * 10n ** 18n);

    const result = await fetchChainMcap(makeSusdeMeta(), 1);

    expect(result?.mcap).toBe(1_000);
    expect(result?.chainCirculating?.Ethereum?.current).toBe(700);
    expect(result?.chainCirculating?.Monad?.current).toBe(10);
    expect(result?.chainCirculating).not.toHaveProperty("Blast");
    expect(result?.chainCirculating?.["sUSDe unattributed OFT escrow"]?.current).toBe(60);
    const published = Object.values(result?.chainCirculating ?? {}).reduce((sum, value) => sum + value.current, 0);
    expect(published).toBeCloseTo(1_000, 6);
    const joinedCalls = evmUint256().mock.calls;
    expect(joinedCalls).toHaveLength(2);
    for (const call of joinedCalls) {
      expect(call[3]).toBe(123);
      expect(call[4]?.stateBlockHash).toBe(BLOCK_HASH);
    }
    expect(result?.observedAt).toBe(clockSec() - 30);
    // balanceOf(0x211cc4dd…) on the canonical Ethereum sUSDe contract.
    expect(fetchOnchainUint256Mock.mock.calls[0]?.[0]).toMatchObject({
      chain: "ethereum",
      contract: "0x9d39a5de30e57443bff2a8307a4256c8797a3497",
      data: `0x70a08231${SUSDE_OFT.slice(2).padStart(64, "0")}`,
    });
  });

  it("values USG's keeper-adjusted issuer-native stock, never the CoinGecko cap", async () => {
    const meta = tracked("usg-tangent");
    expect(prefersOnChainSupplyMcap(meta)).toBe(true);
    probeTrackedTokenSupplyMock.mockResolvedValue(4_000_000n * 10n ** 18n);
    fetchErc20TotalSupplyMock.mockResolvedValue(4_000_000n * 10n ** 18n);
    // Both PegKeeper balances leave totalSupply; CoinGecko's cap counts them.
    fetchOnchainUint256Mock.mockReset().mockResolvedValueOnce(300_000n * 10n ** 18n).mockResolvedValueOnce(100_000n * 10n ** 18n);
    expect(await fetchOnChainMcap(meta, 1.01)).toMatchObject({ supplySource: "onchain-circulating-supply", mcap: 3_636_000,
      chainCirculating: { Ethereum: { current: 3_636_000, chainId: "ethereum" } } });
    expect(fetchOnchainUint256Mock.mock.calls.map(([{ contract, data }]) => [contract, `0x${data.slice(-40)}`])).toEqual(
      CURATED_ONCHAIN_SUPPLY_EXCLUSIONS[meta.id].holderAddresses.map((holder) => [meta.contracts![0]!.address, holder.toLowerCase()]));
  });

  it("admits USYC's complete native four-chain stock instead of a stale CoinGecko cap", async () => {
    const meta = tracked("usyc-hashnote");
    expect(prefersOnChainSupplyMcap(meta)).toBe(true);
    probeTrackedTokenSupplyMock.mockImplementation(async (supplyMeta, input) =>
      ({ ethereum: 30_872_668_252_824n, bsc: 1_929_937_727_947_452n, solana: 122_481_545n })[(input?.chain ?? supplyMeta?.contracts?.[0]?.chain) as string] ?? null);
    fetchErc20TotalSupplyMock.mockResolvedValue(0n);

    const result = await fetchChainMcap(meta, 1.1421542786596874);

    expect(result?.mcap).toBeCloseTo(2_239_548_123.55, 2);
    for (const [chain, usd] of Object.entries({ Ethereum: 35_261_350.14, BSC: 2_204_286_633.52, Solana: 139.89, Arc: 0 })) {
      expect(result?.chainCirculating?.[chain]?.current).toBeCloseTo(usd, 2);
    }
    expect(Object.values(result!.chainCirculating!).reduce((sum, row) => sum + row.current, 0))
      .toBeCloseTo(result!.mcap, 6);
  });

  it("withholds an escrow partition when its canonical header changes after the escrow read", async () => {
    mockSusdeLegs();
    fetchOnchainUint256Mock.mockResolvedValue(300n * 10n ** 18n);
    evmHeader().mockImplementation(async () => ({
      number: 123, timestamp: clockSec() - 30,
      hash: evmHeader().mock.calls.length >= 3 ? `0x${"2".repeat(64)}` : BLOCK_HASH,
    }));
    await expectNoMcap(makeSusdeMeta(), 1);
  });

  it("conserves savUSD canonical supply with unprobed CCIP destinations and rejects insufficient escrow", async () => {
    const meta = tracked("savusd-avant");
    probeTrackedTokenSupplyMock.mockImplementation(async (_meta, input) =>
      input.chain === "avalanche" ? 1_000n * 10n ** 18n : 10n * 10n ** 18n,
    );
    fetchErc20TotalSupplyMock.mockResolvedValue(10n * 10n ** 18n);
    fetchStellarSupplyMock.mockResolvedValue(120n * 10n ** 7n);
    const escrow = (pool: bigint, stellar: bigint) => fetchOnchainUint256Mock.mockImplementation(async ({ data }) =>
      (data.endsWith("465eb8613fd6aab041ad92eef2abe72b2ae7e167") ? stellar : pool) * 10n ** 18n);
    escrow(300n, 120n);
    const result = await fetchChainMcap(meta, 1);
    expect(result?.mcap).toBe(1_000);
    expect(result?.chainCirculating?.Avalanche?.current).toBe(580);
    expect(result?.chainCirculating?.Stellar).toEqual({ current: 120, chainId: "stellar" });
    expect(result?.chainCirculating?.["savUSD unattributed bridge escrow"]?.current).toBe(190);
    expect(Object.values(result!.chainCirculating!).reduce((sum, row) => sum + row.current, 0)).toBe(1_000);
    // Surplus in Stellar's LayerZero escrow alone is no CCIP stock, so the row names no bridge.
    escrow(110n, 130n);
    expect((await fetchChainMcap(meta, 1))?.chainCirculating).toMatchObject({ "savUSD unattributed bridge escrow": { current: 10 } });
    // A shortfall in either escrow fails closed even while the two together still cover every leg.
    for (const [pool, stellar] of [[80n, 400n], [300n, 119n]] as const) {
      escrow(pool, stellar);
      await expectNoMcap(meta, 1);
    }
  });

  it("fails sUSDe closed when the escrow balance cannot be read or is inconsistent", async () => {
    mockSusdeLegs();
    fetchOnchainUint256Mock.mockResolvedValue(null);
    await expectNoMcap(makeSusdeMeta(), 1);

    // Escrow smaller than the configured representations means the lock/mint
    // model no longer holds, so the aggregate must not publish a negative row.
    fetchOnchainUint256Mock.mockResolvedValue(100n * 10n ** 18n);
    await expectNoMcap(makeSusdeMeta(), 1);
  });

  it("reallocates GLDT's ICP ledger supply across its bridge copies and adds the tokens burned on ICP", async () => {
    fetchIcrcLedgerTotalSupplyMock.mockResolvedValue(59_450_000_000_000n);
    probeTrackedTokenSupplyMock.mockImplementation(async (_meta, input) => {
      if (input?.chain === "ethereum") return 764_444_464n;
      if (input?.chain === "base") return 534_540_392_636n;
      return null;
    });
    fetchErc20TotalSupplyMock.mockImplementation(async ({ chain }) => chain === "ethereum" ? 30_000_000_000n : 0n);

    const meta = tracked("gldt-gold-dao");
    const quote = (timestamp: number) => resolveCuratedAggregateSupplementalSupply(meta, {
      coins: { "icp:6c7su-kiaaa-aaaar-qaira-cai": { price: 1.2, symbol: "GLDT", confidence: 0.9, timestamp } },
    }, {});
    const now = clockSec();
    expect(await quote(now - 86400)).toBeNull();
    const result = await quote(now - 60);
    expect(result).toMatchObject({ mcap: 594_800 * 1.2, circulatingNative: 594_800, valuationPriceUsd: 1.2, valuationObservedAtSec: now - 60 });
    const chains = result?.chainCirculating;
    expect(chains?.["Internet Computer"]?.current).toBeCloseTo(589_146.951629 * 1.2, 6);
    expect(chains?.Base?.current).toBeCloseTo(5_345.40392636 * 1.2, 6);
    expect(chains?.Ethereum?.current).toBeCloseTo(307.64444464 * 1.2, 6);
    expect(chains?.Arbitrum?.current).toBe(0);
    expect(fetchIcrcLedgerTotalSupplyMock.mock.calls[0]?.[0]).toMatchObject({ canisterId: "6c7su-kiaaa-aaaar-qaira-cai" });
    // A failed read keeps this count: CoinGecko's cap leaves out the tokens burned on ICP.
    const { id, name, symbol } = meta;
    expect(prefersOnChainSupplyMcap(meta)).toBe(true);
    expect(restorePreferredNativeSupply({ id, name, symbol }, { ...result!, id, name, symbol, circulating: { peggedGOLD: result!.mcap } }, now + 60))
      .toMatchObject({ supplySource: "onchain-total-supply", circulatingNative: 594_800, supplyRestored: true });
  });

  it("reads hbUSDT's HyperEVM-only supply through its reviewed pin when the Worker registry has no HyperEVM RPC", async () => {
    // Production-shaped registry: HyperEVM is pin-only, so its Dwellir endpoint is supplemental.
    const chainRpcs = buildChainRpcs(undefined, undefined, { dwellirApiKey: "dwellir-test" });
    // A supply read with no resolvable RPC URL yields null, as evm-rpc does. Only the reviewed
    // HyperEVM pin answers, so an unreviewed endpoint cannot satisfy this test.
    probeTrackedTokenSupplyMock.mockImplementation(
      async (_meta, _input, _signal, _adapter, _ctx, rpcUrl) =>
        rpcUrl === "https://rpc.hyperliquid.xyz/evm" ? 3_204_481n * 10n ** 18n : null,
    );

    const result = await fetchChainMcap(tracked("hbusdt-hyperbeat"), 1.13, chainRpcs);

    expect(result).toMatchObject({ supplySource: "onchain-total-supply", chainCirculating: { HyperEVM: { chainId: "hyperevm" } } });
    expect(result?.mcap).toBeCloseTo(3_621_063.53, 2);
  });

  it("values each vault's shares at its own pinned rate and withholds the coin when one rate is missing", async () => {
    const meta = tracked("susdt-spark");
    const units: Record<string, bigint> = { ethereum: 100n, arbitrum: 10n, xlayer: 20n };
    const rates: Record<string, bigint | null> = { ethereum: 1_040_000n, arbitrum: 1_010_000n, xlayer: 1_020_000n };
    probeTrackedTokenSupplyMock.mockImplementation(async (_meta, { chain }) => units[chain] * 1_000_000n);
    fetchOnchainUint256Mock.mockImplementation(async ({ chain }) => rates[chain]);
    const onFailure = vi.fn();
    const read = () => fetchChainMcap(meta, 1.04, buildChainRpcs(), undefined, undefined, onFailure);

    const result = await read();
    expect(result?.nativeSupply).toBe(130);
    expect(result?.mcap).toBeCloseTo(104 + 10.1 + 20.4, 9);
    expect(result!.nativeSupply! * result!.valuationPriceUsd!).toBeCloseTo(result!.mcap, 9);
    expect(Object.values(result!.chainCirculating!).map((row) => [row.chainId, Number(row.current.toFixed(9))]))
      .toEqual([["ethereum", 104], ["arbitrum", 10.1], ["xlayer", 20.4]]);
    // Shares and rate come from the same block.
    for (const call of evmUint256().mock.calls) {
      expect(call[4]?.stateBlockHash).toBe(BLOCK_HASH);
    }

    rates.xlayer = null;
    await expect(read()).resolves.toBeNull();
    expect(onFailure).toHaveBeenLastCalledWith("legs-unreadable");
    rates.xlayer = 0n;
    await expect(read()).resolves.toBeNull();
    expect(onFailure).toHaveBeenLastCalledWith("partition-invalid");
  });

  it.each([0, -1, 1.5])("rejects an invalid partition leg concurrency (%s)", async (legConcurrency) => {
    await expect(fetchChainMcap(
      tracked("eutbl-spiko"), 1, undefined, undefined, undefined, undefined, legConcurrency,
    )).rejects.toThrow("legConcurrency requires a positive integer");
  });

  it("withholds a summed aggregate whose leg valuations overflow the finite total", async () => {
    const meta = tracked("ftusd-flying-tulip");
    // 1e100 units (6-decimal reads) valued at $1e208 per unit: each admitted
    // leg is a finite 1e308, while their sum overflows the double range.
    const huge = BigInt(`1${"0".repeat(106)}`);
    probeTrackedTokenSupplyMock.mockResolvedValue(huge);
    fetchErc20TotalSupplyMock.mockResolvedValue(huge);
    const onFailure = vi.fn();

    await expect(fetchChainMcap(meta, 1e208, undefined, undefined, undefined, onFailure))
      .resolves.toBeNull();

    // Every leg was admitted and summed; only the overflowed total is rejected.
    expect(fetchErc20TotalSupplyMock).toHaveBeenCalledTimes(3);
    expect(onFailure).toHaveBeenCalledWith("partition-invalid");
    await expect(fetchOnChainSupplyPartition(meta, 1, 1e208, undefined, undefined, undefined, undefined))
      .resolves.toEqual({ reason: "partition-invalid", ratio: null });
  });
});

describe("curation-expanded complete supply rosters", () => {
  const cases: { id: string; canonical?: string; supplies: Record<string, number> }[] = [
    { id: "syrupusdc-maple", canonical: "ethereum", supplies: { ethereum: 100, base: 10, arbitrum: 10, solana: 10, ink: 10, monad: 10, robinhood: 10, tempo: 10, arc: 10, xlayer: 10 } },
    { id: "syzusd-yuzu", canonical: "plasma", supplies: { plasma: 100, ethereum: 10, monad: 10, hyperevm: 10, sei: 10, pharos: 10, berachain: 10, aptos: 0.25, base: 10 } },
    { id: "susdc-spark-v1", supplies: { ethereum: 100, arbitrum: 10, base: 20, optimism: 30, unichain: 40 } },
    { id: "susn-noon", canonical: "ethereum", supplies: { ethereum: 100, zksync: 5, starknet: 5, hyperevm: 5, base: 5, citrea: 5, berachain: 5, tac: 5, solana: 5, bsc: 0 } },
    { id: "apyusd-apyx", canonical: "ethereum", supplies: { ethereum: 100, base: 10, bsc: 10, monad: 10, solana: 10 } },
    { id: "uty-xsy", canonical: "base", supplies: { base: 100, avalanche: 10, katana: 20 } },
    { id: "mxne-real-mxn", supplies: { base: 100, celo: 20, polygon: 5, solana: 10, stellar: 0 } },
    { id: "strusd-tori", canonical: "ethereum", supplies: { ethereum: 100, monad: 10, pharos: 5, arbitrum: 0, solana: 0 } },
    { id: "yusd-yieldfi", canonical: "ethereum", supplies: { ethereum: 100, arbitrum: 5, base: 5, optimism: 5, sonic: 5, plume: 5, katana: 5, bsc: 5, avalanche: 5, plasma: 5 } },
    { id: "susd1plus-lorenzo", supplies: { bsc: 100, ethereum: 10, plume: 5 } },
  ];

  beforeEach(() => {
    fetchErc20TotalSupplyMock.mockReset();
    probeTrackedTokenSupplyMock.mockReset();
    fetchSolanaTokenSupplyMock.mockReset();
    fetchMoveFungibleAssetSupplyMock.mockReset();
    fetchOnchainUint256Mock.mockReset();
    fetchStarknetTotalSupplyMock.mockReset();
    fetchStellarSupplyMock.mockReset();
  });

  function installSupplyReads(meta: StablecoinMeta, supplies: Record<string, number>, unreadable?: string) {
    const raw = vi.fn((chain: string) => {
      if (chain === unreadable) return null;
      const contract = meta.contracts?.find((contract) => contract.chain === chain);
      if (!contract || !isFixedDecimalDeployment(contract)) {
        throw new Error(`Supply fixture requires fixed decimals for ${chain}`);
      }
      return BigInt(supplies[chain] * 10 ** contract.decimals);
    });
    probeTrackedTokenSupplyMock.mockImplementation(async (_meta, input) =>
      raw(input.kind === "onchain-solana" ? "solana" : input.chain),
    );
    fetchErc20TotalSupplyMock.mockImplementation(async (input) => raw(input.chain));
    fetchSolanaTokenSupplyMock.mockImplementation(async () => raw("solana"));
    vi.spyOn(nativeSupply, "observeSolanaTokenSupply").mockImplementation(async () => {
      const rawSupply = raw("solana");
      return rawSupply == null ? null : { rawSupply, slot: 456, observedAt: clockSec() };
    });
    fetchStarknetTotalSupplyMock.mockImplementation(async () => raw("starknet"));
    fetchStellarSupplyMock.mockImplementation(async () => raw("stellar"));
    if (CURATED_AGGREGATE_ESCROW_RESIDUALS[meta.id]) {
      fetchOnchainUint256Mock.mockResolvedValue(60n * 10n ** 18n);
    }
    fetchMoveFungibleAssetSupplyMock.mockImplementation(async () => {
      const rawSupply = raw("aptos");
      return rawSupply == null ? null : { rawSupply, decimals: 6, ledgerVersion: "7439737313" };
    });
    return raw;
  }

  it.each([undefined, "0x20c000000000000000000000e09a4cfec804f102", "0x20c000000000000000000000383a23bacb546ab9"])(
    "reads reUSD's two Tempo identities exactly once and fails closed for unreadable %s",
    async (unreadable) => {
      const meta = tracked("reusd-re-protocol");
      const read = (contract: NonNullable<StablecoinMeta["contracts"]>[number]) => {
        if (contract.address === unreadable) return null;
        if (!isFixedDecimalDeployment(contract)) throw new Error("fixed-decimal fixture required");
        const units = contract.chain !== "tempo" ? 10
          : contract.address === "0x20c000000000000000000000e09a4cfec804f102" ? 2 : 3;
        return BigInt(units) * 10n ** BigInt(contract.decimals);
      };
      // Match the production helper's first-contract-on-chain lookup.
      probeTrackedTokenSupplyMock.mockImplementation(async (coin, input) => {
        const chain = input.kind === "onchain-solana" ? "solana" : input.chain;
        return read(coin.contracts.find((contract: { chain: string }) => contract.chain === chain));
      });
      fetchErc20TotalSupplyMock.mockImplementation(async (input, address) =>
        read(meta.contracts!.find((contract) => contract.chain === input.chain && contract.address === address)!));
      fetchSolanaTokenSupplyMock.mockImplementation(async () => read(meta.contracts!.find(({ chain }) => chain === "solana")!));
      const observation = await fetchChainMcap(meta, 1.25, buildChainRpcs());
      const result = await fetchOnChainSupplyPartition(meta, 168.75, 1.25, undefined, buildChainRpcs());
      if (unreadable) {
        expect(observation).toBeNull();
        expect(result).toEqual({ reason: "legs-unreadable", ratio: null });
      } else {
        expect(observation?.mcap).toBe(168.75);
        if (!("chainPartition" in result)) throw new Error("complete reUSD partition required");
        expect(result.chainPartition).toMatchObject({ admission: "entered", ratio: 1, onchainUsd: 168.75 });
        expect(Object.values(result.chainCirculating!).find(({ chainId }) => chainId === "tempo")?.current).toBe(6.25);
        expect(Object.values(result.chainCirculating!).reduce((sum, row) => sum + Number(row.current), 0)).toBe(168.75);
        expect(probeTrackedTokenSupplyMock.mock.calls.filter(([, input]) => input.chain === "tempo")
          .map(([coin]) => coin.contracts[0].address))
          .toEqual(["0x20c000000000000000000000e09a4cfec804f102", "0x20c000000000000000000000383a23bacb546ab9"]);
      }
    },
  );

  it.each(cases)("publishes $id's complete partition without double-counting representations", async ({ id, canonical, supplies }) => {
    const meta = tracked(id);
    const read = installSupplyReads(meta, supplies);
    const price = 1.25;
    const result = await fetchChainMcap(meta, price, buildChainRpcs());
    const total = canonical ? supplies[canonical] : Object.values(supplies).reduce((sum, value) => sum + value, 0);
    const representations = Object.entries(supplies).reduce((sum, [chain, units]) => chain === canonical ? sum : sum + units, 0);
    const residual = CURATED_AGGREGATE_ESCROW_RESIDUALS[id];
    expect(result?.mcap).toBe(total * price);
    expect(Object.fromEntries(Object.values(result!.chainCirculating!).map((row) => [row.chainId, row.current]))).toEqual(
      Object.fromEntries([
        ...Object.entries(supplies).map(([chain, units]) => [
          chain, (chain === canonical ? total - (residual ? 60 : representations) : units) * price,
        ]),
        ...(residual ? [[undefined, (60 - representations) * price]] : []),
      ]),
    );
    expect(Object.values(result!.chainCirculating!).reduce((sum, row) => sum + row.current, 0)).toBe(total * price);
    // Aptos must not be sent through Movement's asset-restricted xReserve gate.
    if (residual?.escrowAddress) {
      expect(result?.chainCirculating?.[residual.unattributedChainLabel]?.chainId).toBeUndefined();
      expect(fetchOnchainUint256Mock.mock.calls[0]?.[0]).toMatchObject({
        chain: canonical, data: `0x70a08231${residual.escrowAddress.slice(2).padStart(64, "0")}`,
      });
    } else expect(fetchOnchainUint256Mock).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalledWith("sophon");
  });

  it.each(cases.flatMap(({ id, supplies }) => Object.keys(supplies).map((unreadable) => ({ id, supplies, unreadable }))))(
    "fails $id closed when $unreadable cannot be read",
    async ({ id, supplies, unreadable }) => {
      const meta = tracked(id);
      installSupplyReads(meta, supplies, unreadable);
      await expectNoMcap(meta, 1.25, buildChainRpcs());
    },
  );

  it.each(cases.slice(2).flatMap(({ id, supplies }) => Object.keys(supplies).map((missing) => ({ id, supplies, missing }))))(
    "withholds $id rather than publishing a subtotal when $missing is absent from the contract roster",
    async ({ id, supplies, missing }) => {
      const meta = tracked(id);
      installSupplyReads(meta, supplies);
      await expectNoMcap({
        ...meta,
        contracts: meta.contracts!.filter((contract) => contract.chain !== missing),
      }, 1.25, buildChainRpcs());
    },
  );

  it.each(["apyusd-apyx", "susn-noon", "uty-xsy", "strusd-tori"].flatMap((id) => [null, 14n, 100n].map((escrow) => ({ id, escrow }))))(
    "withholds $id when canonical escrow is unavailable, below represented stock or at the total supply ($escrow)",
    async ({ id, escrow }) => {
      const meta = tracked(id);
      installSupplyReads(meta, cases.find((entry) => entry.id === id)!.supplies);
      fetchOnchainUint256Mock.mockResolvedValue(escrow == null ? null : escrow * 10n ** 18n);
      await expectNoMcap(meta, 1.25, buildChainRpcs());
    },
  );

  // At $1, 0.1 + 0.2 priced separately exceeds 0.3 in IEEE-754; raw stock is exactly conserved.
  it.each(["uty-xsy", "strusd-tori"])("admits %s when escrow exactly equals the represented remote stock", async (id) => {
    const meta = tracked(id);
    const supplies = cases.find((entry) => entry.id === id)!.supplies;
    const [canonical, first, second] = Object.keys(supplies);
    installSupplyReads(meta, { ...supplies, [canonical]: 100, [first]: 0.1, [second]: 0.2 });
    fetchOnchainUint256Mock.mockResolvedValue(3n * 10n ** 17n);
    const result = await fetchChainMcap(meta, 1, buildChainRpcs());
    expect(result?.mcap).toBe(100);
    expect(Object.values(result!.chainCirculating!).find((row) => row.chainId === canonical)?.current).toBe(99.7);
    expect(result?.chainCirculating?.[CURATED_AGGREGATE_ESCROW_RESIDUALS[id]!.unattributedChainLabel]).toBeUndefined();
  });

  it("withholds held aggregates and over-escrowed SkyLink partitions", async () => {
    const held = tracked("sbold-k3-capital");
    await expectNoMcap(held, 1, buildChainRpcs());
    expect(probeTrackedTokenSupplyMock).not.toHaveBeenCalled();

    probeTrackedTokenSupplyMock.mockImplementation(async (_meta, input) => {
      if (input?.chain === "ethereum") return 1_000n * 10n ** 18n;
      return 10n * 10n ** 18n;
    });
    for (const balance of [400, 400, 400, 400]) fetchOnchainUint256Mock.mockResolvedValueOnce(BigInt(balance) * 10n ** 18n);
    const onFailure = vi.fn();
    await expectNoMcap(makeSkyMeta(), 1, undefined, undefined, undefined, onFailure);
    expect(onFailure).toHaveBeenCalledWith("partition-invalid");
  });

  it.each(["ethereum", "arbitrum", "base", "optimism", "unichain"])(
    "retains an observed zero for Legacy sUSDC on %s",
    async (chain) => {
      const meta = tracked("susdc-spark-v1");
      const supplies = { ...cases[2].supplies, [chain]: 0 };
      installSupplyReads(meta, supplies);
      const result = await fetchChainMcap(meta, 1.25, buildChainRpcs());
      expect(result?.mcap).toBe(Object.values(supplies).reduce((sum, units) => sum + units, 0) * 1.25);
      expect(Object.values(result?.chainCirculating ?? {}).find((row) => row.chainId === chain)?.current).toBe(0);
    },
  );

  it.each([["bsc", false], ["ethereum", true], ["plume", true]] as const)(
    "reads an empty sUSD1+ register on %s (admitted: %s)",
    async (chain, admitted) => {
      const meta = tracked("susd1plus-lorenzo");
      installSupplyReads(meta, { bsc: 100, ethereum: 10, plume: 5, [chain]: 0 });
      const result = await fetchChainMcap(meta, 1.25, buildChainRpcs());
      if (!admitted) return expect(result).toBeNull();
      expect(result).toMatchObject({ mcap: (chain === "ethereum" ? 105 : 110) * 1.25, observedAtKind: "pinned-state" });
      expect(Object.values(result!.chainCirculating!).find((row) => row.chainId === chain)?.current).toBe(0);
    },
  );

  it.each(["decimals", "exception"])("fails syzUSD closed on Aptos %s failure", async (failure) => {
    const meta = tracked("syzusd-yuzu");
    installSupplyReads(meta, cases[1].supplies);
    if (failure === "decimals") {
      fetchMoveFungibleAssetSupplyMock.mockResolvedValue({ rawSupply: 250_000n, decimals: 8, ledgerVersion: "7439737313" });
    } else {
      fetchMoveFungibleAssetSupplyMock.mockRejectedValue(new Error("Aptos REST unavailable"));
    }
    await expectNoMcap(meta, 1.25, buildChainRpcs());
  });
});

describe("eEARN complete native aggregate", () => {
  it.each([true, false])("requires both native legs (Sui available=%s)", async (available) => {
    const meta = tracked("eearn-ember");
    probeTrackedTokenSupplyMock.mockResolvedValue(3_000_000_000_000n);
    if (available) fetchEearnSuiSupplyMock.mockResolvedValue(7_000_000_000_000n);
    else fetchEearnSuiSupplyMock.mockRejectedValue(new Error("unavailable"));
    const result = await fetchChainMcap(meta, 1.04);
    if (available) {
      expect(result?.mcap).toBe(10_400_000);
      expect(result?.chainCirculating?.Sui.current).toBe(7_280_000);
    } else expect(result).toBeNull();
  });
});

describe("discovery native supply aggregates", () => {
  const cases = [
    {
      id: "pyusdx-moonpay",
      contracts: ["ethereum", "arbitrum", "monad", "base", "0g"].map((chain) => ({
        chain, address: "0xebdb0942ce16386ab90718c7bd10c91cdb66b14d", decimals: 6,
      })),
      supplies: [96_535_071_818_024n, 443_589_530_573n, 1_000_000n, 100_000n, 7_000_000n],
      units: 96_978_669.448597,
    },
  ];

  beforeEach(() => {
    probeTrackedTokenSupplyMock.mockReset();
    fetchErc20TotalSupplyMock.mockReset();
    fetchSolanaTokenSupplyMock.mockReset();
  });

  function installReads(contracts: NonNullable<StablecoinMeta["contracts"]>, supplies: (bigint | null)[]): void {
    const read = (chain: string) => supplies[contracts.findIndex((contract) => contract.chain === chain)] ?? null;
    probeTrackedTokenSupplyMock.mockImplementation(async (_meta, input) => read(input.chain));
    fetchErc20TotalSupplyMock.mockImplementation(async (input) => read(input.chain));
    fetchSolanaTokenSupplyMock.mockImplementation(async () => read("solana"));
  }

  it.each(cases)("values the complete $id native stock without canonical reallocation", async ({ id, contracts, supplies, units }) => {
    installReads(contracts, supplies);
    const result = await fetchChainMcap(makeMeta({ id, name: id, symbol: id, contracts }), 1.25);
    expect(result?.mcap).toBeCloseTo(units * 1.25, 6);
    for (const [index, contract] of contracts.entries()) {
      const chain = Object.values(result?.chainCirculating ?? {}).find((row) => row.chainId === contract.chain);
      expect(chain?.current).toBeCloseTo(Number(supplies[index]) / 10 ** contract.decimals! * 1.25, 6);
    }
  });

  it.each(cases)("rejects $id if any native leg is unreadable", async ({ id, contracts, supplies }) => {
    for (const missingIndex of supplies.keys()) {
      installReads(contracts, supplies.map((supply, index) => index === missingIndex ? null : supply));
      await expectNoMcap(makeMeta({ id, name: id, symbol: id, contracts }), 1.25);
      if (id === "pyusdx-moonpay") {
        // The first failed leg must be named, never silently published as a partial aggregate.
        const failedChain = contracts[missingIndex].chain;
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        await expectNoMcap(makeMeta({ id, name: id, symbol: id, contracts }), 1.25);
        expectWithheld(warn, { stablecoinId: id, chain: failedChain, reason: "total-supply-read-unavailable" });
        warn.mockRestore();
      }
    }
  });

  it.each([0n, 1n, 7_000_000n])("includes observed 0G stock, including a real zero (%s)", async (raw) => {
    const { id, contracts, supplies, units } = cases[0];
    const observed = [...supplies];
    observed[4] = raw;
    installReads(contracts, observed);
    const meta = makeMeta({ id, name: id, symbol: id, contracts });
    const result = await fetchChainMcap(meta, 1.25, buildChainRpcs());
    const expected = (units - Number(supplies[4]) / 1e6 + Number(raw) / 1e6) * 1.25;
    expect(result?.mcap).toBeCloseTo(expected, 6);
    expect(Object.values(result?.chainCirculating ?? {}).find((row) => row.chainId === "0g")?.current)
      .toBe(Number(raw) / 1e6 * 1.25);
    expect(Object.values(result?.chainCirculating ?? {}).reduce((sum, row) => sum + row.current, 0))
      .toBeCloseTo(expected, 6);
  });

  it("withholds PYUSDx when a native deployment is missing from the contract roster", async () => {
    const { id, contracts, supplies } = cases[0];
    installReads(contracts, supplies);
    for (const missing of contracts) {
      await expectNoMcap(makeMeta({
        id, name: id, symbol: id,
        contracts: contracts.filter((contract) => contract.chain !== missing.chain),
      }), 1.25, buildChainRpcs());
    }
  });

  it.each([NaN, Infinity])("withholds PYUSDx rather than publishing a non-finite valuation (%s)", async (price) => {
    const { id, contracts, supplies } = cases[0];
    installReads(contracts, supplies);
    await expectNoMcap(
      makeMeta({ id, name: id, symbol: id, contracts }), price, buildChainRpcs(),
    );
  });

  it("withholds the complete PYUSDx aggregate on a 0G RPC exception", async () => {
    const { id, contracts, supplies } = cases[0];
    installReads(contracts, supplies);
    const nativeRead = fetchErc20TotalSupplyMock.getMockImplementation()!;
    fetchErc20TotalSupplyMock.mockImplementation(async (input, ...args) => {
      if (input.chain === "0g") throw new Error("0G RPC unavailable");
      return nativeRead(input, ...args);
    });
    await expectNoMcap(
      makeMeta({ id, name: id, symbol: id, contracts }), 1.25, buildChainRpcs(),
    );
  });

  it("enforces on-chain clocks across EURCV's 4-chain aggregate and prefixes its bare Stellar issuer", async () => {
    const meta = tracked("eurcv-societe-generale-forge");
    const nowSec = clockSec();
    const evmObs = nowSec - 30;
    const xrplObs = nowSec - 20;
    const stellarObs = nowSec - 45;
    const solanaObs = nowSec - 15;
    probeTrackedTokenSupplyMock.mockResolvedValue(140_000_000n * 10n ** 18n);
    observeStellarSupplyMock.mockReset().mockResolvedValue({ rawSupply: 15_000_000n * 10n ** 7n, observedAt: stellarObs });
    vi.spyOn(xrplSupply, "fetchXrplSupply").mockResolvedValue({ supply: 10_000_000, observedAt: xrplObs });
    const solanaRead = vi.spyOn(nativeSupply, "observeSolanaTokenSupply").mockResolvedValue({
      rawSupply: 2_000_000n * 100n, slot: 472_979_542, observedAt: solanaObs,
    });

    const result = await fetchChainMcap(meta, 1.1, buildChainRpcs());
    expect(observeStellarSupplyMock).toHaveBeenCalledWith(
      "EURCV-GCEYGIVOLAVBF2TG2RUSGTUJCIN75KEX3NGLMY4VPL4GFE5L355AXW3G",
      7,
      expect.any(AbortSignal),
    );
    expect(evmUint256()).toHaveBeenCalledWith(
      "ethereum", meta.contracts![0].address, TOTAL_SUPPLY_SELECTOR, 123, expect.objectContaining({ stateBlockHash: BLOCK_HASH }),
    );
    expect(result?.supplySource).toBe("onchain-total-supply");
    expect(result?.nativeSupply).toBeCloseTo(167_000_000, 6);
    expect(result?.mcap).toBeCloseTo(167_000_000 * 1.1, 4);
    expect(result?.observedAt).toBe(Math.min(evmObs, xrplObs, stellarObs, solanaObs));

    solanaRead.mockResolvedValueOnce(null);
    await expectNoMcap(meta, 1.1, buildChainRpcs());
  });

  it("reads EURC's 10 native chains with atomic Solana pre-mint exclusion, R6 clocks, and restore continuity", async () => {
    const meta = tracked("eurc-circle");
    const nowSec = clockSec();
    const mintAddr = "HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr";
    const premints = ["89LjSs8wP3EZNCKcs8aCxngQaEuyhUyGE4STkFwNgRT3", "HQHDva1bR4vqxvz6Y8yaLvqkD4AeWCDso8aJ9v5rfLHY", "A6sLLUWebvoUUnQoCiB45ktetd34iamfD8kwTsBSReAb"];
    const makeTokenAccount = (amount: bigint, mint = mintAddr) => solanaTokenAccount(amount, mint);
    // The mint account, then the listed pre-mint token accounts in order.
    const solanaAccounts = (supply: bigint, ...held: (SolanaAccount | null)[]) =>
      new Map<string, SolanaAccount | null>([[mintAddr, solanaMintAccount(supply)], ...held.map((account, i) => [premints[i], account] as const)]);
    const empty = makeTokenAccount(0n);
    const evmSupplies: Record<string, bigint> = {
      ethereum: 320_000_000_000_000n, base: 48_000_000_000_000n, avalanche: 3_600_000_000_000n,
      worldchain: 400_000_000_000n, cronos: 270_000_000_000n, plasma: 230_000_000_000n, arc: 10_500_000_000_000n,
      ink: 20_000_000_000_000n,
    };
    evmUint256().mockImplementation(async (chain) => (chain ? evmSupplies[chain] ?? null : null));
    observeStellarSupplyMock.mockReset().mockResolvedValue({ rawSupply: 4_500_000n * 10n ** 7n, observedAt: nowSec - 40 });
    fetchSolanaAccountsMock.mockReset().mockResolvedValue({
      accounts: solanaAccounts(115_000_000_000_000n, makeTokenAccount(25_000_000_000_000n), makeTokenAccount(20_000_000_000n), makeTokenAccount(19_980_000_000_000n)),
      // Solana finalized cluster clock may drift +2s ahead of UTC; aggregate observedAt stays <= nowSec.
      observedBlock: { chain: "solana", number: 472_979_263, timestamp: nowSec + 2 },
    });

    const result = await fetchChainMcap(meta, 1.1, buildChainRpcs());
    expect(result?.supplySource).toBe("onchain-circulating-supply");
    expect(result?.observedAt).toBe(nowSec - 40);
    // 320 + 48 + 3.6 + 0.4 + 0.27 + 0.23 + 10.5 + 20 (EVM = 403) + 4.5 (Stellar) + 70 (Solana net) = 477.5M EURC
    expect(result?.nativeSupply).toBeCloseTo(477_500_000, 6);
    expect(result?.mcap).toBeCloseTo(477_500_000 * 1.1, 4);
    expect(Object.keys(result?.chainCirculating ?? {}).sort()).toEqual([
      "Arc", "Avalanche", "Base", "Cronos", "Ethereum", "Ink", "Plasma", "Solana", "Stellar", "World Chain",
    ]);
    expect(result?.chainCirculating?.Solana?.current).toBeCloseTo(70_000_000 * 1.1, 4);

    // Preferred-native carry/restore must accept EURC's onchain-circulating-supply aggregate packet.
    const { id, name, symbol } = meta;
    expect(restorePreferredNativeSupply({ id, name, symbol, circulating: {} }, { id, name, symbol, circulating: { peggedEUR: result!.mcap },
      chainCirculating: Object.fromEntries(Object.entries(result!.chainCirculating!).map(([k, v]) => [k, { chainId: v.chainId, current: v.current }])),
      supplySource: result!.supplySource, supplyObservedAt: result!.observedAt }, nowSec + 60))
      .toMatchObject({ supplySource: "onchain-circulating-supply", supplyObservedAt: result!.observedAt, supplyRestored: true });

    // Fail closed when a pre-mint account is missing, bound to another mint, or exceeds total supply.
    for (const badAccounts of [
      solanaAccounts(115_000_000_000_000n, null, empty, empty),
      solanaAccounts(115_000_000_000_000n, makeTokenAccount(1n, "So11111111111111111111111111111111111111112"), empty, empty),
      solanaAccounts(10_000_000_000_000n, makeTokenAccount(10_000_000_000_000n), empty, empty),
    ]) {
      fetchSolanaAccountsMock.mockResolvedValueOnce({
        accounts: badAccounts, observedBlock: { chain: "solana", number: 472_979_264, timestamp: nowSec - 10 },
      });
      await expectNoMcap(meta, 1.1, buildChainRpcs());
    }

    // Slot freshness is enforced for Solana excluded-account reads even without requireStateClock.
    const validAccounts = solanaAccounts(115_000_000_000_000n, makeTokenAccount(25_000_000_000_000n));
    const syntheticMeta = makeMeta({ id: "synthetic-solana-excluded", name: "Synthetic", symbol: "SYN", contracts: [{ chain: "solana", address: mintAddr, decimals: 6 }] });
    vi.spyOn(onchainSupplyProbe, "selectCuratedAggregateOnchainSupplyProbeContracts").mockReturnValue([
      { config: { chain: "solana", excludedTokenAccounts: [premints[0]] }, contract: syntheticMeta.contracts![0] },
    ]);
    for (const staleOrFutureTs of [nowSec - 301, nowSec + 61]) {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      fetchSolanaAccountsMock.mockResolvedValueOnce({
        accounts: validAccounts, observedBlock: { chain: "solana", number: 472_979_265, timestamp: staleOrFutureTs },
      });
      await expectNoMcap(syntheticMeta, 1, buildChainRpcs());
      expectWithheld(warn, { stablecoinId: "synthetic-solana-excluded", chain: "solana", reason: "supply-state-stale-or-future" });
      warn.mockRestore();
    }
    fetchSolanaAccountsMock.mockResolvedValueOnce({
      accounts: validAccounts, observedBlock: { chain: "solana", number: 472_979_266, timestamp: nowSec - 10 },
    });
    await expect(fetchChainMcap(syntheticMeta, 1, buildChainRpcs()))
      .resolves.toMatchObject({ supplySource: "onchain-circulating-supply", nativeSupply: 90_000_000, observedAt: nowSec - 10 });

    // A Token-2022 mint may carry another scaled-UI multiplier than 1 only on a leg reviewed for it (M).
    for (const [multiplier, nativeSupply, scaledUi] of [[1, 90_000_000], [2, undefined], [2, 180_000_000, true]] as const) {
      vi.mocked(onchainSupplyProbe.selectCuratedAggregateOnchainSupplyProbeContracts).mockReturnValue([
        { config: { chain: "solana", excludedTokenAccounts: [premints[0]], scaledUi }, contract: syntheticMeta.contracts![0] },
      ]);
      const data = new Uint8Array(226);
      data.set(solanaMintAccount(115_000_000_000_000n).data);
      const view = new DataView(data.buffer);
      data[165] = 1;
      view.setUint16(166, 25, true);
      view.setUint16(168, 56, true);
      for (const offset of [202, 218]) view.setFloat64(offset, multiplier, true);
      fetchSolanaAccountsMock.mockResolvedValueOnce({
        accounts: new Map([[mintAddr, { owner: SOLANA_TOKEN_2022_PROGRAM, data }],
          [premints[0], { ...makeTokenAccount(25_000_000_000_000n), owner: SOLANA_TOKEN_2022_PROGRAM }]]),
        observedBlock: { chain: "solana", number: 472_979_267, timestamp: nowSec - 10 },
      });
      expect((await fetchChainMcap(syntheticMeta, 1, buildChainRpcs()))?.nativeSupply).toBe(nativeSupply);
    }
  });

  it.each([
    { label: "nets every holder on every chain", heldOnBase: 10n, failure: null },
    { label: "withholds on a failed balance read", heldOnBase: null, failure: "legs-unreadable" },
    { label: "withholds balances equal to supply", heldOnBase: 25n, failure: "partition-invalid" },
    { label: "withholds balances above supply", heldOnBase: 26n, failure: "partition-invalid" },
  ])("subtracts each chain's own reviewed holders: $label", async ({ heldOnBase, failure }) => {
    const meta = tracked("money-defi-money");
    const unit = 10n ** 18n;
    const perHolder: Record<string, bigint | null> = { arbitrum: 2n, optimism: 4n, base: heldOnBase };
    const pin = (chain: string | null | undefined) => `0x${chain === "arbitrum" ? "a" : chain === "base" ? "b" : "c"}${"1".repeat(63)}` as const;
    evmHeader().mockImplementation(async (chain) =>
      ({ number: 123, hash: pin(chain), timestamp: clockSec() - 30 }) as never);
    evmUint256().mockImplementation(async (chain, _contract, data) => {
      const held = perHolder[chain!];
      return data === TOTAL_SUPPLY_SELECTOR ? 100n * unit : held && held * unit;
    });
    const onFailure = vi.fn();
    const result = await fetchChainMcap(meta, 1, buildChainRpcs(), undefined, undefined, onFailure);
    if (failure) {
      expect(result).toBeNull();
      expect(onFailure).toHaveBeenCalledWith(failure);
      // The single-contract retry must not publish a one-chain coin's gross supply instead.
      await expect(fetchOnChainMcap(tracked("lisusd-lista"), 1, buildChainRpcs())).resolves.toBeNull();
      return;
    }
    expect(result).toMatchObject({ nativeSupply: 230, supplySource: "onchain-circulating-supply", observedAtKind: "pinned-state" });
    expect(Object.values(result!.chainCirculating!).map(({ current }) => current)).toEqual([90, 80, 60]);
    const { calls } = evmUint256().mock;
    for (const [chain, , , , options] of calls) expect(options?.stateBlockHash).toBe(pin(chain));
    expect(calls.filter(([, , data]) => data !== TOTAL_SUPPLY_SELECTOR).map(([chain, , data]) => `${chain} 0x${data.slice(-40)}`).sort())
      .toEqual(onchainSupplyProbe.REVIEWED_ONCHAIN_SUPPLY_PLANS[meta.id].aggregateContracts!
        .flatMap(({ chain, excludedHolders }) => excludedHolders!.map((holder) => `${chain} ${holder}`)).sort());
  });

  it("batches MAI's named wallets and withholds a late or stale plan", async () => {
    const meta = tracked("mai-qidao"), unit = 10n ** 18n, timestamp = clockSec() - 30;
    let lastLegAt = clockSec();
    evmHeader().mockResolvedValue({ number: 123, hash: BLOCK_HASH, timestamp });
    evmUint256().mockImplementation(async (chain) => {
      if (chain !== "fraxtal") return 1_000n * unit;
      vi.mocked(Date.now).mockReturnValue(lastLegAt * 1_000);
      return 0n;
    });
    const batch = vi.spyOn(evmRpc, "fetchEvmMulticall3Aggregate3AtBlock").mockImplementation(async (_chain, calls, _block, options) => {
      expect(options?.stateBlockHash).toBe(BLOCK_HASH);
      expect(new Set(calls.map(({ callData }) => callData)).size).toBe(calls.length);
      return calls.map(({ label }) => ({ label, success: true, returnData: `0x${unit.toString(16).padStart(64, "0")}` }));
    });
    const onFailure = vi.fn(), read = () => fetchChainMcap(meta, 1, buildChainRpcs(), undefined, undefined, onFailure);
    expect(await read()).toMatchObject({ nativeSupply: 12 * (1_000 - 299), observedAtKind: "pinned-state" });
    expect(batch).toHaveBeenCalledTimes(12);
    expect(evmUint256()).toHaveBeenCalledTimes(13);
    batch.mockResolvedValueOnce(null);
    expect(await read()).toBeNull();
    lastLegAt += 271;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await read()).toBeNull();
    expect(String(warn.mock.calls)).toContain('"reason":"oldest-leg-stale"');
    vi.useFakeTimers();
    try {
      evmHeader().mockImplementation((_chain, _block, options) => new Promise((_resolve, reject) =>
        options!.signal!.addEventListener("abort", () => reject(options!.signal!.reason))));
      const late = read();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(await late).toBeNull();
      expect(onFailure).toHaveBeenLastCalledWith("legs-unreadable");
    } finally { vi.useRealTimers(); }
  });

  it.each([[700n, 297], [null, undefined], [997n, undefined]])("subtracts a protocol's own wallets and its pool deposit of %s", async (deposit, total) => {
    const unit = 10n ** 18n;
    const arg = "391ecc7ffefc48cff41d0f2bb36e38b82180b993".padStart(64, "0");
    const held: Record<string, bigint | null> = {
      [`0xdd468a1ddc392dcdbef6db6e34e89aa338f9f186 0x70a08231${arg}`]: 1n,
      [`0xdd468a1ddc392dcdbef6db6e34e89aa338f9f186 0x70a08231${"03d9eb3be969ec3c2d5b1a3beee918619fba2499".padStart(64, "0")}`]: 2n,
      [`0x73245eff485ab3aac1158b3c4d8f4b23797b0e32 0x8c4726eb${arg}`]: deposit,
    };
    evmUint256().mockImplementation(async (chain, contract, data, _block, options) => {
      expect(options?.stateBlockHash).toBe(BLOCK_HASH);
      const value = data === TOTAL_SUPPLY_SELECTOR ? chain === "mezo" ? 1000n : 100n : held[`${contract} ${data}`]!;
      return value && value * unit;
    });
    const result = await fetchChainMcap(tracked("meusd-mezo"), 1, buildChainRpcs());
    expect(result?.chainCirculating?.Mezo?.current).toBe(total && total - 200);
    expect(result?.supplySource).toBe(total && "onchain-circulating-supply");
  });

  it("takes stock held on a bridged chain out of that chain and out of the canonical total", async () => {
    const meta = tracked("apxusd-apyx");
    const legs = onchainSupplyProbe.selectCuratedAggregateOnchainSupplyProbeContracts(meta)!
      .filter(({ config }) => ["ethereum", "base", "solana"].includes(config.chain));
    vi.spyOn(onchainSupplyProbe, "selectCuratedAggregateOnchainSupplyProbeContracts").mockReturnValue(legs);
    evmUint256().mockImplementation(async (chain, _contract, data) =>
      (chain === "ethereum" ? data === TOTAL_SUPPLY_SELECTOR ? 1000n : 200n : data === TOTAL_SUPPLY_SELECTOR ? 100n : 40n) * 10n ** 18n);
    const { config, contract } = legs.at(-1)!;
    fetchSolanaAccountsMock.mockReset().mockResolvedValue({
      accounts: new Map([[contract.address, solanaMintAccount(50_000_000n)],
        [config.excludedTokenAccounts![0], solanaTokenAccount(10_000_000n, contract.address)]]),
      observedBlock: { chain: "solana", number: 1, timestamp: clockSec() - 30 },
    });
    await expect(fetchChainMcap(meta, 1, buildChainRpcs())).resolves.toMatchObject({
      mcap: 750, nativeSupply: 750,
      chainCirculating: { Ethereum: { current: 650 }, Base: { current: 60 }, Solana: { current: 40 } },
    });
  });

  it("enforces EIP-1898 clocks across BRLA's live EVM chains and steps back on 1s Polygon validator skew", async () => {
    const meta = tracked("brla-brla-digital");
    const nowSec = clockSec();
    const parentHash = `0x${"3".repeat(64)}` as const;
    evmHeader().mockImplementation(async (chain, block) => {
      if (chain === "polygon" && block === 123) return { number: 123, hash: BLOCK_HASH, timestamp: nowSec + 1 };
      if (chain === "polygon" && block === 122) return { number: 122, hash: parentHash, timestamp: nowSec - 1 };
      return { number: 123, hash: BLOCK_HASH, timestamp: nowSec - 25 };
    });
    evmUint256().mockImplementation(async (chain) => (
      chain === "polygon" ? 19_000_000n * 10n ** 18n
        : chain === "gnosis" ? 3_000_000n * 10n ** 18n
          : chain === "celo" ? 295_000_000n * 10n ** 18n : 1n
    ));

    const result = await fetchChainMcap(meta, 0.19, buildChainRpcs());
    expect(result?.supplySource).toBe("onchain-total-supply");
    expect(result?.nativeSupply).toBeCloseTo(317_000_000, 5);
    expect(result?.observedAt).toBe(nowSec - 25);
    expect(Object.keys(result?.chainCirculating ?? {})).toHaveLength(9);
    expect(evmUint256()).toHaveBeenCalledWith(
      "polygon", meta.contracts![0].address, TOTAL_SUPPLY_SELECTOR, 122, expect.objectContaining({ stateBlockHash: parentHash }),
    );
  });

  it.each(["euri-banking-circle", "zchf-frankencoin"])("stamps and marks %s at its EIP-1898 block clock and withholds a stale header", async (id) => {
    const meta = tracked(id);
    const now = clockSec();
    evmUint256().mockResolvedValue(10n ** 24n);
    for (const [age, observedAt] of [[25, now - 25], [301, undefined]] as const) {
      evmHeader().mockResolvedValue({ number: 123, hash: BLOCK_HASH, timestamp: now - age });
      const result = await fetchChainMcap(meta, 1.1, buildChainRpcs());
      expect([result?.observedAt, result?.observedAtKind]).toEqual([observedAt, observedAt && "pinned-state"]);
    }
  });

  it("reads wm-m0 with EIP-1898 + Solana clocks, zero spokes, and fail-closed withholding", async () => {
    const meta = tracked("wm-m0");
    const now = clockSec();
    const evmObs = now - 35;
    evmHeader().mockResolvedValue({ number: 123, hash: BLOCK_HASH, timestamp: evmObs });
    const zero = new Set(["linea", "hyperevm", "fluent"]);
    evmUint256().mockImplementation(async (c) => c === "ethereum" ? 67_000_000_000_000n : zero.has(c!) ? 0n : 1_000_000n);
    const sol = vi.spyOn(nativeSupply, "observeSolanaTokenSupply").mockResolvedValue({ rawSupply: 2_500_000_000_000n, slot: 473_722_202, observedAt: now - 20 });
    const res = await fetchChainMcap(meta, 1, buildChainRpcs());
    const evmN = meta.contracts!.length - 1;
    expect(res).toMatchObject({ supplySource: "onchain-total-supply", observedAt: evmObs });
    expect(res?.nativeSupply).toBeCloseTo(69_500_000 + evmN - 1 - zero.size, 6);
    expect([res?.chainCirculating?.Linea?.current, res?.chainCirculating?.Fluent?.current]).toEqual([0, 0]);
    const held = { id: meta.id, name: meta.name, symbol: meta.symbol, circulating: {}, supplySource: "onchain-supply-withheld" };
    expect(restorePreferredNativeSupply(held, { ...held, circulating: { peggedUSD: 7e7 }, supplySource: "coingecko-fallback", supplyObservedAt: now - 60 }, now))
      .toMatchObject({ circulating: {}, supplySource: "onchain-supply-withheld" });
    sol.mockResolvedValueOnce(null);
    await expectNoMcap(meta, 1, buildChainRpcs());
    evmUint256().mockImplementationOnce(async () => null);
    await expectNoMcap(meta, 1, buildChainRpcs());
  });
});
