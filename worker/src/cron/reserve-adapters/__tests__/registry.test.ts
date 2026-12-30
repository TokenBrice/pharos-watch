// Nightly tier: PR coverage retained by shared/lib/__tests__/live-reserve-adapters-schemas.test.ts
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { describe, expect, it, vi } from "vitest";
import { LIVE_RESERVE_ADAPTER_KEYS, type LiveReserveWarning } from "@shared/types/live-reserves";
import {
  LIVE_RESERVE_ADAPTER_DEFINITIONS,
  LiveReservesConfigSchema,
  parseLiveReserveAdapterParams,
} from "@shared/lib/live-reserve-adapters";
import { ACTIVE_STABLECOINS, TRACKED_SOURCE_COINS } from "@shared/lib/stablecoins/registry";
import { getReserveAdapter, LIVE_RESERVE_ADAPTER_FETCHERS } from "../index";
import {
  decodeAbiWordAt,
  decodeNonZeroAddressWord,
  decodeStrictAddressArrayWord,
  decodeStrictAddressWord,
  decodeTruncatingAddressWord,
  strictAddressDecoder,
  strictBoolDecoder,
  strictUint256Decoder,
} from "../../../lib/evm-abi-codec";
import {
  CANONICAL_RESERVE_ASSET_RISK_BY_SYMBOL,
  getCanonicalReserveAssetRisk,
} from "@shared/lib/reserve-asset-risk";
import type { ReserveRisk, ReserveSlice } from "@shared/types/reserves";
import { adaptBtcfi } from "../btcfi";
import { adaptCollateralPositions } from "../collateral-positions-api";
import { adaptFraxBalanceSheet, type FraxBalanceSheetResponse } from "../frax";
import { adaptMentoReserveComposition } from "../mento";
import { adaptCustodyInventory } from "../custody-inventory";
import type { AdapterResult } from "../types";
import {
  BTCFI_HANDLER_ROWS,
  BTCFI_MARKET_ROWS,
  COLLATERAL_POSITION_MIN_SLICE_PCT,
  COLLATERAL_POSITION_PRICES,
  COLLATERAL_POSITIONS_BY_ASSET,
  MENTO_RESERVE_COMPOSITION_PAYLOAD,
  USDTB_BACKING_AND_SUPPLY_PAYLOAD,
} from "./reserve-adapter-payloads.test-support";
import { createAdapterIoLimiter, runAdapterIo } from "../../../lib/reserve-observation/concurrency";
import { getJsonPath } from "../json-path";
import { buildChainRpcs, DWELLIR_ONLY_REGISTRY_CHAINS } from "../../../lib/chain-registry";
import { aggregateMultichainErc20Supply, aggregateScopedLiabilitySupply, chainHasRpc, evaluateLiabilityCoverage } from "../multichain-supply";
import { adapterDefinition, installAdapterNetwork, loadAdapterCoinFixture, makePorCoin } from "./adapter-network.test-support";
import { buildBucketSlices, compositionPctFromRaw, calculateRawPercentageSumDeviation, slicesFromPercentages, normalizeSlicesWithDiagnostics, normalizeSlices, parsePositiveNumericLike, slicesFromValues, sourceKeySlug, valueUsdFromBigIntPrice, worseRisk } from "../slice-math";
import { accumulateBucketedExposure, classifyBucketedValues } from "../classification";
import { catchAndWarn } from "../warnings";

describe("adapter registry completeness", () => {
  it("keeps direct test fixtures aligned with the assembled catalog and registered policies", () => {
    const { coin, config } = loadAdapterCoinFixture("tether-transparency", "usdt-tether");
    expect(coin).toEqual(TRACKED_SOURCE_COINS.find(row => row.id === coin.id));
    expect(() => loadAdapterCoinFixture("m0", coin.id)).toThrow("no catalog coin");
    const registered = getReserveAdapter(config.adapter)!;
    expect(adapterDefinition(config.adapter, registered.fetch)).toMatchObject(registered);
  });

  it("validates active catalog params through each adapter's registered schema", { tags: ["nightly"] }, () => {
    for (const coin of ACTIVE_STABLECOINS) {
      const config = coin.liveReservesConfig;
      if (config) expect(parseLiveReserveAdapterParams(config.adapter, config.params), coin.id).toEqual(expect.any(Object));
    }
  });

  it.each(LIVE_RESERVE_ADAPTER_KEYS)("%s rejects malformed params through its registered schema", (key) => {
    const parse = vi.fn(() => parseLiveReserveAdapterParams(key, [] as never));
    expect(parse).toThrow();
    expect((parse.mock.results[0].value as Error).message.match(/^([^.:]+)[.:]/)?.[1]).toBe(`${key} adapter params invalid`);
  });

  it("registers a callable fetcher for every adapter", () => {
    expect(new Set(LIVE_RESERVE_ADAPTER_KEYS).size).toBe(LIVE_RESERVE_ADAPTER_KEYS.length);
    for (const [key, fetcher] of Object.entries(LIVE_RESERVE_ADAPTER_FETCHERS)) {
      expect(typeof fetcher, `${key} has no callable fetcher`).toBe("function");
      expect(getReserveAdapter(key)?.fallbackInputRole).toBe(key === "hive-hbd-protocol" ? "corroboration" : undefined);
    }
  });

  it("requires an active binding or explicit staging for every executable adapter", { tags: ["nightly"] }, () => {
    const bound = new Set(ACTIVE_STABLECOINS.flatMap(({ liveReservesConfig: config }) =>
      config && !config.suspended ? [config.adapter] : []));
    for (const key of LIVE_RESERVE_ADAPTER_KEYS) {
      const { provenance } = LIVE_RESERVE_ADAPTER_DEFINITIONS[key];
      expect(provenance.status, key).toBe(bound.has(key) ? "active" : "staged");
      expect(provenance.rationale.trim(), key).not.toBe("");
    }
  });

  it("retires executable keys without removing archives or static research", () => {
    for (const key of ["solomon-protocol", "usdh-native-markets", "abracadabra", "stoneyield-router-pool", "openeden-usdo", "usdy-holdings-report", "blast-usdb-yield-manager", "anzen-usdz", "frnt-ledgerlens", "djed-cardano", "hliquity-hedera", "money-llamma", "sodax-sonic", "megausd-custody"]) {
      expect(Object.keys(LIVE_RESERVE_ADAPTER_FETCHERS)).not.toContain(key);
      expect([...LIVE_RESERVE_ADAPTER_KEYS]).not.toContain(key);
      expect(LiveReservesConfigSchema.safeParse({
        adapter: key, version: 1, semantics: "collateral-mix",
        inputs: { primary: { kind: "http-json", url: "https://example.com/reserves" } },
      }).success).toBe(false);
    }
    const coins = new Map(TRACKED_SOURCE_COINS.map((coin) => [coin.id, coin]));
    for (const id of ["usdv-solomon", "usdh-native-markets", "mim-abracadabra", "stusd-stoneyield", "usdo-openeden", "usdz-anzen", "frnt-wyoming", "djed-coti", "hchf-hedera-swiss-franc", "money-defi-money", "bnusd-balanced"]) {
      expect(coins.get(id)).toBeDefined();
      expect(coins.get(id)?.liveReservesConfig).toBeUndefined();
    }
  });

  it("LiveReservesConfigSchema rejects unsupported primary input kinds", () => {
    const parsed = LiveReservesConfigSchema.safeParse({
      adapter: "ethena",
      version: 1,
      semantics: "collateral-mix",
      inputs: {
        primary: { kind: "onchain-solana" },
      },
    });

    expect(parsed.success).toBe(false);
  });

  it("LiveReservesConfigSchema rejects unsupported fallback input kinds", () => {
    const parsed = LiveReservesConfigSchema.safeParse({
      adapter: "accountable",
      version: 1,
      semantics: "protocol-reserve",
      inputs: {
        primary: { kind: "http-json", url: "https://example.com/dashboard" },
        fallbacks: [{ kind: "http-html", url: "https://example.com/dashboard" }],
      },
    });

    expect(parsed.success).toBe(false);
  });

  it("rejects an address that is not a 20-byte EVM address", () => {
    expect(() =>
      parseLiveReserveAdapterParams("chainlink-nav", {
        navScope: "native-fund-share",
        oracleAddress: "0x123",
        tokenAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
        assetLabel: "USDC",
        assetRisk: "low",
      }),
    ).toThrow(/oracleAddress/);
  });

});

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const STRATEGY_A = "0x1111111111111111111111111111111111111111";
const STRATEGY_B = "0x2222222222222222222222222222222222222222";

function word(hex: string): string {
  return hex.padStart(64, "0");
}

function addressWord(address: string): string {
  return word(address.slice(2));
}

function payload(...words: string[]): string {
  return `0x${words.join("")}`;
}

function addressArrayPayload(...addresses: string[]): string {
  return payload(
    word("20"),
    word(addresses.length.toString(16)),
    ...addresses.map(addressWord),
  );
}

describe("decodeAbiWordAt", () => {
  it("reads words by index from a whole-word payload", () => {
    const raw = payload(word("01"), word("ff"));
    expect(decodeAbiWordAt(raw, 0)).toBe(`0x${word("01")}`);
    expect(decodeAbiWordAt(raw, 1)).toBe(`0x${word("ff")}`);
  });

  it("rejects payloads that are not a non-empty multiple of 32 bytes", () => {
    expect(decodeAbiWordAt("0x", 0)).toBeNull();
    expect(decodeAbiWordAt(`0x${"00".repeat(31)}`, 0)).toBeNull();
    expect(decodeAbiWordAt(`0x${word("01")}00`, 0)).toBeNull();
  });

  it("rejects non-hex payloads, missing prefixes, negative and out-of-range indexes", () => {
    expect(decodeAbiWordAt(`0x${"z".repeat(64)}`, 0)).toBeNull();
    expect(decodeAbiWordAt(word("01"), 0)).toBeNull();
    expect(decodeAbiWordAt(null, 0)).toBeNull();
    expect(decodeAbiWordAt(payload(word("01")), -1)).toBeNull();
    expect(decodeAbiWordAt(payload(word("01")), 1)).toBeNull();
  });
});

describe("address-word decoders", () => {
  it("keep each contract's zero-address, dirty-padding and case semantics", () => {
    const mixed = `0x${addressWord(`0x${"aB".repeat(20)}`)}`, lower = `0x${"ab".repeat(20)}`;
    const words = [`0x${addressWord(ZERO_ADDRESS)}`, `0x${"00".repeat(11)}de${STRATEGY_A.slice(2)}`, mixed];
    expect(words.map((raw) => decodeTruncatingAddressWord(raw))).toEqual([ZERO_ADDRESS, STRATEGY_A, lower]);
    expect(words.map((raw) => decodeNonZeroAddressWord(raw))).toEqual([null, STRATEGY_A, lower]);
    expect(words.map((raw) => decodeStrictAddressWord(raw))).toEqual([ZERO_ADDRESS, null, lower]);
  });

  it("rejects non-word input", () => {
    expect(decodeStrictAddressWord(`0x${"00".repeat(31)}`)).toBeNull();
    expect(decodeStrictAddressWord(null)).toBeNull();
  });
});

describe("strict decoder factories", () => {
  it("decodes one-word uint, bool, and address results", () => {
    expect(strictUint256Decoder("fixture")(payload(word("2a")), "amount")).toBe(42n);
    expect(strictBoolDecoder("fixture")(payload(word("1")), "paused")).toBe(true);
    expect(strictAddressDecoder("fixture")(`0x${addressWord(STRATEGY_A)}`, "asset")).toBe(STRATEGY_A);
  });

  it("rejects malformed and non-canonical results with adapter context", () => {
    expect(() => strictUint256Decoder("fixture")("0x01", "amount")).toThrow(
      "fixture: amount returned malformed uint256 payload",
    );
    expect(() => strictBoolDecoder("fixture")(payload(word("2")), "paused")).toThrow(
      "fixture: paused returned malformed bool payload",
    );
    expect(() => strictAddressDecoder("fixture")(
      `0x${"00".repeat(11)}de${STRATEGY_A.slice(2)}`,
      "asset",
    )).toThrow("fixture: asset returned malformed address payload");
  });
});

describe("decodeStrictAddressArrayWord", () => {
  it("decodes an address array within the item cap", () => {
    expect(
      decodeStrictAddressArrayWord(addressArrayPayload(STRATEGY_A, STRATEGY_B), {
        maxItems: 10,
      }),
    ).toEqual([STRATEGY_A, STRATEGY_B]);
  });

  it("keeps zero-address entries", () => {
    expect(
      decodeStrictAddressArrayWord(addressArrayPayload(ZERO_ADDRESS), { maxItems: 10 }),
    ).toEqual([ZERO_ADDRESS]);
  });

  it("rejects an entry with dirty padding rather than truncating it to 20 bytes", () => {
    const raw = payload(
      word("20"),
      word("1"),
      `${"00".repeat(11)}de${STRATEGY_A.slice(2)}`,
    );
    expect(decodeStrictAddressArrayWord(raw, { maxItems: 10 })).toBeNull();
  });

  it("rejects a declared length above the item cap", () => {
    expect(
      decodeStrictAddressArrayWord(addressArrayPayload(STRATEGY_A, STRATEGY_B), {
        maxItems: 1,
      }),
    ).toBeNull();
  });

  it("rejects head offsets that are not a whole number of words past the head", () => {
    const misaligned = payload(word("21"), word("1"), addressWord(STRATEGY_A));
    const selfReferential = payload(word("0"), word("1"), addressWord(STRATEGY_A));
    expect(decodeStrictAddressArrayWord(misaligned, { maxItems: 10 })).toBeNull();
    expect(decodeStrictAddressArrayWord(selfReferential, { maxItems: 10 })).toBeNull();
  });

  it("rejects a payload truncated before every declared entry", () => {
    const truncated = payload(word("20"), word("2"), addressWord(STRATEGY_A));
    expect(decodeStrictAddressArrayWord(truncated, { maxItems: 10 })).toBeNull();
  });
});

/**
 * Direct-asset risk parity across reserve adapters.
 *
 * `shared/lib/reserve-asset-risk.ts` is the single registry for what a bare
 * reserve asset is worth risk-wise; every adapter below emits a slice for a
 * bare asset held in reserve. This suite runs the real adapters over their own
 * recorded payloads and checks each of those slices against the expectation
 * table, so an adapter that hardcodes a tier the registry no longer agrees
 * with (or silently stops emitting the asset) fails here.
 *
 * The table is literal on purpose: the registry-admission case below binds it
 * to the registry, so a registry retiering fails one obvious test instead of
 * quietly rewriting every adapter expectation.
 *
 * This file owns the adapter side of that parity, replacing the deleted
 * `shared/lib/__tests__/reserve-risk-consistency.test.ts`, which inferred
 * assets from curated slice prose through a keyword list and invoked no
 * adapter. The registry table itself stays owned by
 * `shared/lib/__tests__/reserve-asset-risk.test.ts`.
 */
const EXPECTED_DIRECT_ASSET_RISK = {
  ETH: "very-low",
  WETH: "very-low",
  AUSD: "low",
  BUIDL: "low",
  STETH: "low",
  USDC: "low",
  USDT: "low",
  USTB: "low",
  BTCB: "medium",
  CBBTC: "medium",
  WBTC: "medium",
  CELO: "high",
  // `Partial` keeps the table a subset of the registry's symbols while still
  // rejecting a symbol the registry does not carry.
} as const satisfies Partial<Record<keyof typeof CANONICAL_RESERVE_ASSET_RISK_BY_SYMBOL, ReserveRisk>>;

type CanonicalDirectAsset = keyof typeof EXPECTED_DIRECT_ASSET_RISK;

const FRAX_BALANCE_SHEET_FIXTURE = readGzipJsonFixture<FraxBalanceSheetResponse>(new URL("./fixtures/frax-balance-sheet.json.gz", import.meta.url));

/**
 * Slice label -> direct asset the label reports. Adapters label a reserve row
 * for a human, so the asset behind a row cannot be recovered from the label by
 * pattern matching (`ezETH (Renzo ETH LRT)` is not ETH); the mapping is stated
 * per adapter instead of guessed.
 */
function expectDirectAssetRiskParity(
  result: AdapterResult,
  sliceAssets: Readonly<Record<string, CanonicalDirectAsset>>,
): void {
  const riskBySliceName = new Map(result.slices.map((slice) => [slice.name, slice.risk]));
  const observed = Object.entries(sliceAssets).map(([sliceName, asset]) => ({
    asset,
    sliceName,
    // null instead of undefined: a dropped slice must fail as a missing risk,
    // never pass as an absent-key match.
    risk: riskBySliceName.get(sliceName) ?? null,
  }));

  expect(observed).toEqual(
    Object.entries(sliceAssets).map(([sliceName, asset]) => ({
      asset,
      sliceName,
      risk: EXPECTED_DIRECT_ASSET_RISK[asset],
    })),
  );
}

describe("reserve adapter direct-asset risk parity", () => {
  it("sources every expected direct-asset risk from the canonical registry", () => {
    const admitted = Object.fromEntries(
      Object.keys(EXPECTED_DIRECT_ASSET_RISK).map((symbol) => [
        symbol,
        getCanonicalReserveAssetRisk(symbol),
      ]),
    );

    expect(admitted).toEqual(EXPECTED_DIRECT_ASSET_RISK);
  });

  it("classifies the recorded frxUSD balance-sheet reserve assets canonically", () => {
    const result = adaptFraxBalanceSheet(FRAX_BALANCE_SHEET_FIXTURE);

    expectDirectAssetRiskParity(result, {
      "USTB (Superstate tokenized T-bills)": "USTB",
      "BUIDL (BlackRock tokenized T-bills)": "BUIDL",
      "USDC (Circle)": "USDC",
    });
  });

  it("classifies the Mento reserve mix canonically across every tier it holds", () => {
    const result = adaptMentoReserveComposition(MENTO_RESERVE_COMPOSITION_PAYLOAD);

    expectDirectAssetRiskParity(result, {
      CELO: "CELO",
      USDT: "USDT",
      USDC: "USDC",
      "AUSD (Agora Dollar)": "AUSD",
      "stETH (Lido staked ETH)": "STETH",
      // The payload holds WETH; the adapter reports it as ETH, which the
      // registry prices identically.
      ETH: "ETH",
    });
  });

  it("classifies the recorded USDtb backing report canonically", () => {
    const result = adaptCustodyInventory("usdtb-transparency", USDTB_BACKING_AND_SUPPLY_PAYLOAD);

    expectDirectAssetRiskParity(result, {
      "BlackRock BUIDL (U.S. T-Bills, cash, repos)": "BUIDL",
    });
  });

  it("classifies each BTCFi wrapped-BTC handler canonically", () => {
    const result = adaptBtcfi(BTCFI_MARKET_ROWS, BTCFI_HANDLER_ROWS);

    expectDirectAssetRiskParity(result, {
      WBTC: "WBTC",
      BTCB: "BTCB",
      CBBTC: "CBBTC",
    });
  });

  it("infers canonical risk for collateral positions reported by symbol", () => {
    const result = adaptCollateralPositions(
      COLLATERAL_POSITIONS_BY_ASSET,
      COLLATERAL_POSITION_PRICES,
      COLLATERAL_POSITION_MIN_SLICE_PCT,
    );

    expectDirectAssetRiskParity(result, {
      "WBTC (Wrapped BTC)": "WBTC",
      "WETH (Wrapped Ether)": "WETH",
    });
  });
});

function taskGate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}


async function waitForStart(promise: Promise<void>) {
  // Real watchdog: a scheduling regression must unwind finally and drain blocked work.
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Queued adapter task did not start")), 1_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
describe("reserve adapter I/O limiter", () => {
  it("limits concurrent adapter I/O to the configured peak", async () => {
    const limiter = createAdapterIoLimiter(2);
    const controller = new AbortController();
    const started: number[] = [];
    const starts = Array.from({ length: 4 }, taskGate);
    const releases = Array.from({ length: 4 }, taskGate);
    let active = 0;
    let peak = 0;
    const tasks = releases.map((release, index) =>
      runAdapterIo({ ioLimiter: limiter, abortSignal: controller.signal }, `task:${index}`, async () => {
        started.push(index);
        active += 1;
        peak = Math.max(peak, active);
        starts[index].resolve();
        await release.promise;
        active -= 1;
        return index;
      }));
    const settled = Promise.allSettled(tasks);
    try {
      await waitForStart(starts[1].promise);
      expect(started).toEqual([0, 1]);
      expect(peak).toBe(2);
      releases[0].resolve();
      await waitForStart(starts[2].promise);
      expect(started).toEqual([0, 1, 2]);
      releases[1].resolve();
      releases[2].resolve();
      await waitForStart(starts[3].promise);
      expect(started).toEqual([0, 1, 2, 3]);
      releases[3].resolve();
      await expect(Promise.all(tasks)).resolves.toEqual([0, 1, 2, 3]);
      expect(peak).toBe(2);
    } finally {
      controller.abort();
      releases.forEach((release) => release.resolve());
      await settled;
    }
  });

  it("releases queued work after a rejected request", async () => {
    const limiter = createAdapterIoLimiter(1);
    const order: string[] = [];
    const first = runAdapterIo({ ioLimiter: limiter }, "first", async () => {
      order.push("first");
      throw new Error("boom");
    });
    const second = runAdapterIo({ ioLimiter: limiter }, "second", async () => {
      order.push("second");
      return "ok";
    });
    await expect(first).rejects.toThrow("boom");
    await expect(second).resolves.toBe("ok");
    expect(order).toEqual(["first", "second"]);
  });

  it("hands a released slot to the queued waiter before accepting later callers", async () => {
    const limiter = createAdapterIoLimiter(1);
    const controller = new AbortController();
    const order: number[] = [];
    const starts = Array.from({ length: 3 }, taskGate);
    const releases = Array.from({ length: 3 }, taskGate);
    const runTask = (index: number) => runAdapterIo(
      { ioLimiter: limiter, abortSignal: controller.signal }, `task:${index}`, async () => {
        order.push(index);
        starts[index].resolve();
        await releases[index].promise;
        return index;
      },
    );
    const tasks = [runTask(0), runTask(1)];
    const settled = tasks.map((task) => Promise.allSettled([task]));
    try {
      await waitForStart(starts[0].promise);
      expect(order).toEqual([0]);
      releases[0].resolve();
      await new Promise<void>((resolve) => queueMicrotask(() => {
        const third = runTask(2);
        tasks.push(third);
        settled.push(Promise.allSettled([third]));
        resolve();
      }));
      await waitForStart(starts[1].promise);
      expect(order).toEqual([0, 1]);
      releases[1].resolve();
      await waitForStart(starts[2].promise);
      expect(order).toEqual([0, 1, 2]);
      releases[2].resolve();
      await expect(Promise.all(tasks)).resolves.toEqual([0, 1, 2]);
    } finally {
      controller.abort();
      releases.forEach((release) => release.resolve());
      await Promise.all(settled);
    }
  });

  it("rejects queued work when the adapter attempt aborts", async () => {
    const limiter = createAdapterIoLimiter(1);
    const controller = new AbortController();
    const order: string[] = [];
    const start = taskGate();
    const release = taskGate();
    const first = runAdapterIo({ ioLimiter: limiter }, "first", async () => {
      order.push("first");
      start.resolve();
      await release.promise;
      return "first";
    });
    const second = runAdapterIo({ ioLimiter: limiter, abortSignal: controller.signal }, "second", async () => {
      order.push("second");
      return "second";
    });
    const settled = Promise.allSettled([first, second]);
    try {
      await waitForStart(start.promise);
      controller.abort(new Error("adapter-timeout"));
      await expect(second).rejects.toThrow("adapter-timeout");
      expect(order).toEqual(["first"]);
      release.resolve();
      await expect(first).resolves.toBe("first");
      expect(order).toEqual(["first"]);
    } finally {
      controller.abort();
      release.resolve();
      await settled;
    }
  });
});

describe("getJsonPath", () => {
  it("reads numeric array indices mid-path", () => {
    const payload = { chains: [{ lastSyncedAt: "2026-09-09T14:30:00.096Z" }] };
    expect(getJsonPath(payload, ["chains", "0", "lastSyncedAt"])).toBe("2026-09-09T14:30:00.096Z");
  });

  it("returns null for a non-numeric key on an array", () => {
    expect(getJsonPath({ chains: [{ lastSyncedAt: "x" }] }, ["chains", "lastSyncedAt"])).toBeNull();
  });

  it("returns undefined for an out-of-range array index", () => {
    expect(getJsonPath({ chains: [] }, ["chains", "0"])).toBeUndefined();
  });

  it("keeps object-key access when an object has a numeric string key", () => {
    expect(getJsonPath({ "0": "kept" }, ["0"])).toBe("kept");
  });

  it("returns null when traversing through a primitive", () => {
    expect(getJsonPath({ a: 1 }, ["a", "b"])).toBeNull();
  });
});

const chains = ["ethereum", ...DWELLIR_ONLY_REGISTRY_CHAINS];
const coin = makePorCoin({ contracts: chains.map(chain => ({
  chain, address: "0x0000000000000000000000000000000000000001", decimals: 6,
})) });
const signal = new AbortController().signal;

describe("chainHasRpc", () => {
  it("keeps reviewed membership with and without admission while excluded chains stay supplemental", () => {
    const withoutKey = buildChainRpcs();
    const withKey = buildChainRpcs(undefined, undefined, { dwellirApiKey: "dwellir-test" });
    for (const chain of chains) {
      expect(chainHasRpc(chain, { chainRpcs: withoutKey }), chain).toBe(true);
      expect(chainHasRpc(chain, { chainRpcs: withKey }), chain).toBe(true);
    }
    for (const chain of ["hyperevm", "xdc", "elysium"]) {
      expect(chainHasRpc(chain, { chainRpcs: withoutKey }), chain).toBe(false);
      expect(chainHasRpc(chain, { chainRpcs: withKey }), chain).toBe(false);
    }
  });

  it("reads every promoted chain when admitted", async () => {
    const readEvmSupply = vi.fn(async () => 1n);
    const supply = await aggregateMultichainErc20Supply({
      coin, adapterKey: "test", signal, readEvmSupply,
      ctx: { chainRpcs: buildChainRpcs(undefined, undefined, { dwellirApiKey: "dwellir-test" }) },
    });
    expect(readEvmSupply).toHaveBeenCalledTimes(chains.length);
    expect(supply.contributions.map(row => row.chain)).toEqual(chains);
    expect(evaluateLiabilityCoverage({ supply, reserveObservedAt: 100 })).toMatchObject({
      supplyReadComplete: true, supplyCoverageComplete: true,
    });
  });

  it.each([false, true])("records required read failures instead of omissions (disabled=%s)", async disabled => {
    // Census-only Alchemy cannot silently replace a required registry route.
    const ctx = { chainRpcs: buildChainRpcs("alchemy-test", undefined, disabled ? {
      dwellirApiKey: "dwellir-test", dwellirRoutingDisabledChains: DWELLIR_ONLY_REGISTRY_CHAINS,
    } : undefined) };
    const readEvmSupply = vi.fn(async () => 1n);
    const supply = await aggregateMultichainErc20Supply({ coin, adapterKey: "test", signal, ctx, readEvmSupply });
    expect(readEvmSupply).toHaveBeenCalledTimes(1);
    expect(supply.omittedNoRpcChains).toEqual([]);
    expect(supply.omittedReadFailureChains).toEqual([...DWELLIR_ONLY_REGISTRY_CHAINS]);
    expect(evaluateLiabilityCoverage({ supply, reserveObservedAt: 100 })).toMatchObject({
      supplyReadComplete: false, supplyCoverageComplete: false,
      ratioUnavailableReason: "included-supply-read-failed",
      warnings: [expect.objectContaining({ code: "partial-supply-read-failure" })],
    });

    const readEvmToken = vi.fn(async () => ({ raw: 1n, decimals: 6n, observedAt: 100 }));
    const scoped = await aggregateScopedLiabilitySupply({
      coin, adapterKey: "test", signal, ctx, nowSec: 100, readEvmToken,
      scope: {
        basis: "issuer-native-supply", reviewedAt: "2026-10-28", evidenceRef: "https://example.com/test-scope",
        included: chains.map(chain => ({ chain, reader: "evm-erc20" as const })), excluded: [],
      },
    });
    expect(readEvmToken).toHaveBeenCalledTimes(1);
    expect(scoped.failedChains).toEqual([...DWELLIR_ONLY_REGISTRY_CHAINS].map(chain => ({
      chain, reason: "registry-rpc-unavailable",
    })));
    expect(evaluateLiabilityCoverage({ supply: scoped, reserveObservedAt: 100 })).toMatchObject({
      supplyReadComplete: false, supplyCoverageComplete: false, ratioUnavailableReason: "included-supply-read-failed",
    });
  });
});

/**
 * Self-tests for the harness network boundary's block-method routing:
 * unrouted `eth_blockNumber` / `eth_getBlockBy*` calls are answered from the
 * `block` anchor without recording a table miss, while explicit rpc keys win.
 */

const ETHEREUM_RPC_URL = "https://ethereum-rpc.publicnode.com";

async function rpc(url: string, method: string, params: unknown[] = []): Promise<{ result?: unknown; error?: unknown }> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await response.json()) as { result?: unknown; error?: unknown };
}

describe("installAdapterNetwork block-method routing", () => {
  it("answers unrouted block methods from the block anchor without recording unmatched", async () => {
    const network = installAdapterNetwork({
      block: { number: 12_345, timestamp: 1_700_000_000 },
    });

    const blockNumber = await rpc(ETHEREUM_RPC_URL, "eth_blockNumber");
    expect(blockNumber.result).toBe(`0x${(12_345).toString(16)}`);

    const header = await rpc(ETHEREUM_RPC_URL, "eth_getBlockByNumber", [`0x${(12_345).toString(16)}`]);
    expect(header.result).toMatchObject({
      number: `0x${(12_345).toString(16)}`,
      timestamp: `0x${(1_700_000_000).toString(16)}`,
    });
    const latest = await rpc(ETHEREUM_RPC_URL, "eth_getBlockByNumber", ["latest", false]);
    expect(latest.result).toEqual(header.result);

    expect(network.unmatched).toEqual([]);
  });

  it("routes latest headers independently of numbered headers", async () => {
    const hash = `0x${"a".repeat(64)}`;
    const network = installAdapterNetwork({
      block: { number: 12_345, timestamp: 1_700_000_000 },
      rpc: { "eth_getBlockByNumber:latest": { number: 456, timestamp: 1_700_000_123, hash } },
    });
    const latest = await rpc(ETHEREUM_RPC_URL, "eth_getBlockByNumber", ["latest", false]);
    expect(latest.result).toMatchObject({ number: "0x1c8", timestamp: `0x${(1_700_000_123).toString(16)}`, hash });
    const numbered = await rpc(ETHEREUM_RPC_URL, "eth_getBlockByNumber", ["0x3039", false]);
    expect(numbered.result).toMatchObject({ number: "0x3039", timestamp: `0x${(1_700_000_000).toString(16)}` });
    expect(network.unmatched).toEqual([]);
  });

  it("never auto-answers an intentionally unavailable latest header", async () => {
    installAdapterNetwork({ rpc: { "eth_getBlockByNumber:latest": null } });
    const latest = await rpc(ETHEREUM_RPC_URL, "eth_getBlockByNumber", ["latest", false]);
    expect(latest.result).toBeUndefined();
    expect(latest.error).toBeDefined();
  });

  it("preserves EIP-1898 object block selectors on eth_call, eth_getBalance, and eth_getStorageAt", async () => {
    const hash = `0x${"b".repeat(64)}`;
    const contract = `0x${"1".repeat(40)}`;
    const slot = `0x${"0".repeat(63)}2`;
    const network = installAdapterNetwork({
      rpc: {
        [`${contract}:totalSupply()`]: 100n,
        [`eth_getBalance:${contract}`]: 200n,
        [`eth_getStorageAt:${contract}:${slot}`]: 300n,
      },
    });
    const hashPin = { blockHash: hash, requireCanonical: true };
    const numberPin = { blockNumber: "0x3039" };
    const mixedMalformed = { blockHash: hash, blockNumber: "0x3039" };
    const badCanonical = { blockHash: hash, requireCanonical: "yes" };
    const extraKey = { blockNumber: "0x3039", extra: true };

    expect((await rpc(ETHEREUM_RPC_URL, "eth_call", [{ to: contract, data: "0x18160ddd" }, hashPin])).result).toBeDefined();
    expect((await rpc(ETHEREUM_RPC_URL, "eth_getBalance", [contract, hashPin])).result).toBeDefined();
    expect((await rpc(ETHEREUM_RPC_URL, "eth_getStorageAt", [contract, slot, numberPin])).result).toBeDefined();
    expect((await rpc(ETHEREUM_RPC_URL, "eth_call", [{ to: contract, data: "0x18160ddd" }, "0x3039"])).result).toBeDefined();
    expect((await rpc(ETHEREUM_RPC_URL, "eth_call", [{ to: contract, data: "0x18160ddd" }, mixedMalformed])).result).toBeDefined();
    expect((await rpc(ETHEREUM_RPC_URL, "eth_call", [{ to: contract, data: "0x18160ddd" }, badCanonical])).result).toBeDefined();
    expect((await rpc(ETHEREUM_RPC_URL, "eth_call", [{ to: contract, data: "0x18160ddd" }, extraKey])).result).toBeDefined();

    expect(network.rpcCalls.map((call) => call.block)).toEqual([
      hashPin,
      hashPin,
      numberPin,
      "0x3039",
      JSON.stringify(mixedMalformed),
      JSON.stringify(badCanonical),
      JSON.stringify(extraKey),
    ]);
    expect(network.unmatched).toEqual([]);
  });
});

describe("parsePositiveNumericLike", () => {
  it("keeps decimal amount units without accepting radix text", () => {
    expect(parsePositiveNumericLike("0x10")).toBeNull();
    expect(parsePositiveNumericLike("0b10")).toBeNull();
    expect(parsePositiveNumericLike("0o10")).toBeNull();
    expect(parsePositiveNumericLike(".5")).toBe(0.5);
    expect(parsePositiveNumericLike("1.")).toBe(1);
    expect(parsePositiveNumericLike("+1.5e-2")).toBe(0.015);
    expect(parsePositiveNumericLike("1e309")).toBeNull();
  });

  it("retains the positive-only contract for observed zero, negative, and absent amounts", () => {
    for (const value of [0, "-0", "-0.5", null, undefined]) {
      expect(parsePositiveNumericLike(value)).toBeNull();
    }
  });
});

describe("calculateRawPercentageSumDeviation", () => {
  it.each([0, 0.5, 2, 2.01])("retains raw drift of %s percentage points in either direction", (deviation) => {
    expect(calculateRawPercentageSumDeviation([40, 60 - deviation])).toBeCloseTo(deviation, 12);
    expect(calculateRawPercentageSumDeviation([40, 60 + deviation])).toBeCloseTo(deviation, 12);
  });

  it("keeps zero and positive dust in the source census without normalization repair", () => {
    expect(calculateRawPercentageSumDeviation([0, 99, 0.000001])).toBeCloseTo(0.999999, 12);
    expect(calculateRawPercentageSumDeviation([])).toBe(100);
  });
});

describe("valueUsdFromBigIntPrice", () => {
  it("returns NaN for non-positive or non-finite prices", () => {
    expect(valueUsdFromBigIntPrice(1n, 18, 0)).toBeNaN();
    expect(valueUsdFromBigIntPrice(1n, 18, -1)).toBeNaN();
    expect(valueUsdFromBigIntPrice(1n, 18, Number.NaN)).toBeNaN();
    expect(valueUsdFromBigIntPrice(1n, 18, Number.POSITIVE_INFINITY)).toBeNaN();
  });

  it("computes USD for small balances using direct cast path", () => {
    // 1.5 ETH at $2000/ETH = $3000
    expect(valueUsdFromBigIntPrice(1_500_000_000_000_000_000n, 18, 2000)).toBe(3000);
  });

  it("preserves integer-dollar precision above Number.MAX_SAFE_INTEGER micros (~$9.007B)", () => {
    // 100B tokens at $1 = $100B in USD. That's 1e17 micros, well above MAX_SAFE_INTEGER (~9.007e15).
    // Raw value: 100_000_000_000 tokens with 18 decimals.
    const value = 100_000_000_000n * 10n ** 18n;
    const usd = valueUsdFromBigIntPrice(value, 18, 1);
    expect(usd).toBe(100_000_000_000);
  });

  it("returns 0 for zero balance regardless of decimals or price", () => {
    expect(valueUsdFromBigIntPrice(0n, 18, 1)).toBe(0);
    expect(valueUsdFromBigIntPrice(0n, 6, 100_000)).toBe(0);
    expect(valueUsdFromBigIntPrice(0n, 0, 1)).toBe(0);
  });

  it("handles decimals=0 (whole-unit token) without division-by-zero", () => {
    // 5 units at $1 = $5. Direct path.
    expect(valueUsdFromBigIntPrice(5n, 0, 1)).toBe(5);
  });

  it("returns NaN for invalid or out-of-bound decimals", () => {
    expect(valueUsdFromBigIntPrice(1n, -1, 1)).toBeNaN();
    expect(valueUsdFromBigIntPrice(1n, 1.5, 1)).toBeNaN();
    expect(valueUsdFromBigIntPrice(1n, 37, 1)).toBeNaN();
    expect(valueUsdFromBigIntPrice(1n, Number.MAX_SAFE_INTEGER + 1, 1)).toBeNaN();
  });

  it("returns price exactly when 1 whole token × price stays representable", () => {
    // 1_000_000n raw at 6 decimals = 1 token. At a Number.MAX_SAFE_INTEGER
    // price, USD = MAX_SAFE_INTEGER which is itself exactly representable.
    // This exercises the two-stage divide path at the upper representable edge
    // — both branches must converge on the same integer.
    const price = Number.MAX_SAFE_INTEGER;
    expect(valueUsdFromBigIntPrice(1_000_000n, 6, price)).toBe(price);
  });
});

describe("worseRisk", () => {
  it("retains the higher-risk exposure regardless of merge order", () => {
    expect(worseRisk("low", "high")).toBe("high");
    expect(worseRisk("high", "low")).toBe("high");
  });
});

describe("reserve identity and input integrity", () => {
  it("preserves positive sub-six-decimal shares and merges identical rows without repairing source drift", () => {
    const dust: ReserveSlice = { sourceKey: "dust", name: "Dust", risk: "low", coinId: "usdc-circle", depType: "collateral", pct: 1e-12 };
    const slices = normalizeSlices([
      { name: "Main", risk: "low", pct: 99 },
      dust,
      dust,
      { name: "Zero", risk: "low", pct: 0 },
    ], null);
    expect(slices.find((slice) => slice.sourceKey === "dust")?.pct).toBe(2e-12);
    expect(slices.find((slice) => slice.name === "Main")?.pct).toBe(99);
    expect(slices.find((slice) => slice.name === "Zero")).toBeUndefined();
    expect(() => normalizeSlices([{ ...dust, pct: -1 }], null)).toThrow(/invalid value/);
    expect(() => normalizeSlices([{ ...dust, pct: 80 }], null)).toThrow(/sum/);
  });

  it("preserves tiny positive values through bucket aggregation", () => {
    const values = [{ name: "Main", value: 1e9 }, { name: "Dust", value: 1e-6 }, { name: "Zero", value: 0 }];
    const slices = slicesFromValues(values.map((value) => ({ ...value, risk: "low" as const })), null);
    expect(slices.find((slice) => slice.name === "Dust")?.pct).toBe(1e-6 / (1e9 + 1e-6) * 100);
    expect(slices.find((slice) => slice.name === "Zero")).toBeUndefined();
    const classified = classifyBucketedValues({
      items: values,
      rules: [
        { key: "main", name: "Main", risk: "low", match: (item: typeof values[number]) => item.name === "Main" },
        { key: "dust", name: "Dust", risk: "low", match: (item: typeof values[number]) => item.name === "Dust" },
      ],
      getValue: (item) => item.value,
      getUnknownLabel: (item) => item.name,
      decimals: null,
    });
    expect(classified.slices.find((slice) => slice.name === "Dust")?.pct).toBe(1e-6 / (1e9 + 1e-6) * 100);
  });

  it("keeps every distinct scoring identity separate", () => {
    const base: ReserveSlice = { name: "Bond", risk: "low", pct: 50 };
    const identities: Partial<ReserveSlice>[] = [
      { sourceKey: "second" }, { assetClass: "public-credit" },
      { issuerOrObligor: "second issuer" }, { coinId: "usdc-circle" }, { depType: "wrapper" },
    ];
    for (const identity of identities) {
      expect(normalizeSlices([base, { ...base, ...identity }])).toEqual([base, { ...base, ...identity }]);
    }
  });

  it("retains source drift without repairing it by default", () => {
    const result = normalizeSlicesWithDiagnostics([{ name: "Cash", risk: "low", pct: 99 }]);
    expect(result.rawSumDeviation).toBe(1);
    expect(result.slices[0].pct).toBe(99);
    expect(normalizeSlicesWithDiagnostics([{ name: "Cash", risk: "low", pct: 99 }], 1).slices[0].pct).toBe(100);
  });

  it("preserves 99.96 / 0.04 distinct-risk shares through every default entrypoint", () => {
    const rows = [
      { name: "parent", risk: "low" as const, coinId: "usdc-circle", value: 99_960 },
      { name: "other", risk: "high" as const, value: 40 },
    ];
    const expected = [
      expect.objectContaining({ name: "parent", pct: expect.closeTo(99.96, 10) }),
      expect.objectContaining({ name: "other", risk: "high", pct: expect.closeTo(0.04, 10) }),
    ];
    expect(slicesFromValues(rows)).toEqual(expected);
    expect(slicesFromPercentages(rows.map(({ value, ...row }) => ({ ...row, pct: value / 1_000 })))).toEqual(expected);
    expect(buildBucketSlices(new Map(), rows, "cash" as never).slices).toEqual(expected);
    expect(classifyBucketedValues({
      items: rows, getValue: (row) => row.value, getUnknownLabel: (row) => row.name,
      rules: [{ key: "parent", name: "parent", risk: "low", match: (row) => row.name === "parent" },
        { key: "other", name: "other", risk: "high", match: (row) => row.name === "other" }],
    }).slices).toEqual(expected);
  });

  it("rejects malformed exposure before either classifier can hide it", () => {
    for (const badValue of [NaN, Infinity, -100]) {
      const items = [100, badValue];
      expect(() => accumulateBucketedExposure({
        items, getValue: (value) => value, getBucket: () => "cash",
      })).toThrow(/invalid value/);
      expect(() => classifyBucketedValues({
        items, getValue: (value) => value, getUnknownLabel: String,
        rules: [{ key: "cash", name: "Cash", risk: "low", match: () => true }],
      })).toThrow(/invalid value/);
    }
  });
});

describe("compositionPctFromRaw", () => {
  it("keeps a raw 1 / 10^18 numerator as a positive share and parses exact shares exactly", () => {
    expect(compositionPctFromRaw(1n, 10n ** 18n, "test")).toBeCloseTo(1e-16, 28);
    expect(compositionPctFromRaw(1n, 10n ** 18n, "test")).toBeGreaterThan(0);
    expect(compositionPctFromRaw(944n, 1_000n, "test")).toBe(94.4);
    expect(compositionPctFromRaw(5n, 5n, "test")).toBe(100);
  });

  it("returns an observed zero as 0 and rejects invalid or unrepresentable inputs", () => {
    expect(compositionPctFromRaw(0n, 10n ** 18n, "test")).toBe(0);
    expect(() => compositionPctFromRaw(1n, 0n, "test")).toThrow(/denominator must be positive/);
    expect(() => compositionPctFromRaw(-1n, 10n, "test")).toThrow(/must not be negative/);
    expect(() => compositionPctFromRaw(1n, 10n ** 400n, "test")).toThrow(/not representable/);
  });
});

describe("sourceKeySlug", () => {
  it("folds provider labels into schema-valid sourceKey suffixes", () => {
    const schemaPattern = /^[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._:/-]*$/;
    const cases: Array<[string, string]> = [
      ["Fraxswap V2 FRAX/FPIS", "fraxswap-v2-frax-fpis"],
      ["cowswap-fxSave", "cowswap-fxsave"],
      ["morpho-steakUSDCinfinifi", "morpho-steakusdcinfinifi"],
      ["a  b//c", "a-b-c"],
    ];
    for (const [raw, expected] of cases) {
      expect(sourceKeySlug(raw)).toBe(expected);
      expect(schemaPattern.test(`adapter:${sourceKeySlug(raw)}`)).toBe(true);
    }
  });
});

describe("catchAndWarn", () => {
  it("redacts URL secrets in the assembled warning message", async () => {
    const warnings: LiveReserveWarning[] = [];
    const failing = Promise.reject(
      new Error("HTTP 401 for https://api.example.com/v1?apikey=secret123 and https://eth-mainnet.g.alchemy.com/v2/path-secret"),
    );

    const result = await catchAndWarn(failing, "test/code", "primary https://issuer.example.com/reserves", warnings);

    expect(result).toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toBe(
      "primary https://issuer.example.com/reserves: HTTP 401 for https://api.example.com/v1?apikey=[redacted] and https://eth-mainnet.g.alchemy.com/[redacted]",
    );
    expect(warnings[0]?.code).toBe("test/code");
    expect(warnings[0]?.severity).toBe("info");
    expect(warnings[0]?.effect).toBe("info");
  });
});
