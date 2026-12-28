import { LIVE_RESERVE_FRESHNESS_SEC } from "../../../lib/live-reserve-policy";
import { describe, expect, it } from "vitest";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { fxRatesCacheRows } from "../../../lib/__tests__/fx-rate-state.test-support";

import { adaptCollateralPositions } from "../collateral-positions-api";
import type { AdapterResult } from "../types";
import { validateAdapterOutput } from "../validate";
import { ReserveSliceSchema } from "@shared/types/reserves";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";
import { readRedemptionBackstopLiveMetadata } from "../../../lib/redemption-backstop/live-metadata";
import { liveSnapshot } from "../../../lib/__tests__/redemption-backstop-sources.test-support";
import { expectAdapterWarning, expectedSlice, runAdapter, type AdapterNetworkSpec, type AdapterRpcValue } from "./reserve-adapter.test-support";
import { COLLATERAL_POSITION_MIN_SLICE_PCT, COLLATERAL_POSITION_PRICES, COLLATERAL_POSITIONS_BY_ASSET } from "./reserve-adapter-payloads.test-support";

function positionAsset<P>(address: string, name: string, symbol: string, decimals: number, positions: P[]) {
  return { address, name, symbol, decimals, positions };
}

describe("adaptCollateralPositions", () => {
  it("uses the oldest active per-asset timestamp and refuses partial freshness coverage", () => {
    const prices = Object.fromEntries(Object.entries(COLLATERAL_POSITION_PRICES).map(([address, price], index) => [
      address, { ...price, timestamp: (1_780_000_000 + index) * 1000 },
    ]));
    const result = adaptCollateralPositions(COLLATERAL_POSITIONS_BY_ASSET, prices);
    expect(result.metadata).toMatchObject({ freshnessMode: "verified", sourceTimestamp: 1_780_000_000 });
    const firstAddress = Object.keys(prices)[0];
    const incomplete = { ...prices, [firstAddress]: { ...prices[firstAddress], timestamp: undefined } };
    expect(adaptCollateralPositions(COLLATERAL_POSITIONS_BY_ASSET, incomplete).metadata?.freshnessMode).toBe("unverified");
  });

  it("withholds source freshness when every material price timestamp is missing or invalid", () => {
    for (const timestamp of [undefined, 0, Number.NaN]) {
      const prices = Object.fromEntries(Object.entries(COLLATERAL_POSITION_PRICES).map(([address, price]) => [address, { ...price, timestamp }]));
      const result = adaptCollateralPositions(COLLATERAL_POSITIONS_BY_ASSET, prices);
      expect(result.metadata?.freshnessMode).toBe("unverified");
      expect(result.metadata?.sourceTimestamp).toBeUndefined();
      expect(result.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "price-timestamp-coverage", effect: "degraded" })]));
    }
  });

  it("aggregates open collateral positions into reserve slices and folds small tails into Other", () => {
    const result = adaptCollateralPositions(COLLATERAL_POSITIONS_BY_ASSET, COLLATERAL_POSITION_PRICES, COLLATERAL_POSITION_MIN_SLICE_PCT);

    expect(result.slices).toEqual([
      expectedSlice("collateral-positions-api:wbtc", "WBTC (Wrapped BTC)", expect.closeTo(55.5432126194179, 8), "medium"),
      expectedSlice("collateral-positions-api:weth", "WETH (Wrapped Ether)", expect.closeTo(44.434570095534326, 8), "very-low"),
      // The folded sub-threshold tail keeps its true positive share instead of rounding away.
      expect.objectContaining({ name: "Other collateral", pct: expect.closeTo(0.02221728504776716, 8) }),
    ]);
    expect(result.metadata).toMatchObject({ assetCount: 3, collateralAssetCount: 3, activePositionCount: 3, missingPriceCount: 0, freshnessMode: "unverified" });
  });

  it("surfaces unknown assets as an explicit slice instead of folding them into Other collateral", () => {
    const result = adaptCollateralPositions(
      {
        "0xbtc": { ...COLLATERAL_POSITIONS_BY_ASSET["0xbtc"], positions: [{ collateralBalance: "90000000" }] },
        "0xunk": positionAsset("0xunk", "Mystery", "MYST", 18, [{ collateralBalance: "500000000000000000" }]),
        "0xtiny": positionAsset("0xtiny", "Tiny Known", "WETH", 18, [{ collateralBalance: "10000000000000000" }]),
      },
      { "0xbtc": { price: { usd: 100_000 } }, "0xunk": { price: { usd: 1_000 } }, "0xtiny": { price: { usd: 2_000 } } }, 1,
    );
    expectAdapterWarning(result, "unknown-asset");
    const unknownSlice = result.slices.find((s) => s.name === "Unknown assets");
    const otherSlice = result.slices.find((s) => s.name === "Other collateral");
    expect(unknownSlice).toMatchObject({ risk: "high" });
    expect(unknownSlice!.pct).toBeGreaterThan(0);
    expect(otherSlice?.pct).toBeCloseTo((20 / 90_520) * 100, 8);
    expect(otherSlice?.name).not.toBe("Unknown assets");
    expect(result.metadata?.unknownExposurePct).toBeGreaterThan(0);
  });

  it("does not warn for protocol-specific known assets like FPS or tokenized stocks", () => {
    const result = adaptCollateralPositions(
      {
        "0xfps": positionAsset("0xfps", "Frankencoin Pool Shares", "FPS", 18, [{ collateralBalance: "1000000000000000000", minted: "0", zchfDecimals: 18 }]),
        "0xaapl": positionAsset("0xaapl", "Apple Tokenized", "AAPLx", 18, [{ collateralBalance: "1000000000000000000", minted: "0", zchfDecimals: 18 }]),
        "0xysybold": positionAsset("0xysybold", "Staked yBOLD", "ysyBOLD", 18, [{ collateralBalance: "1000000000000000000", minted: "0", zchfDecimals: 18 }]),
      },
      { "0xfps": { price: { usd: 500 } }, "0xaapl": { price: { usd: 200 } }, "0xysybold": { price: { usd: 1.05 } }, "0xchfau": { price: { usd: 1.25 } } }, 0,
    );
    expect(result.warnings?.map((w) => w.code) ?? []).not.toContain("unknown-asset");
    expect(result.slices).toContainEqual(expectedSlice("collateral-positions-api:ysybold", "ysyBOLD (Staked yBOLD)", expect.closeTo(0.14977533699450823, 8), "medium", "ybold-yearn", "collateral"));
  });

  // SGG: issuer-linked contract; wXAUH holds its whole supply in XAUH; SPCXx is Backed's verified xStocks proxy;
  // PGNGI+: Asseto's tokenized Partners Group infrastructure asset (DEC-20261228-26).
  it.each([
    ["SGG", "SWISSGRAMS GOLD", 6, "1000000", "sgg"],
    ["wXAUH", "Wrapped Herculis Gold Coin", 18, "100000000000000000000", "wxauh"],
    ["SPCXx", "SpaceX xStock", 18, "100000000000000000000", "spcxx"],
    ["PGNGI+", "PGNGIPlus", 18, "10000000000000000000", "pgngi-"],
  ] as const)("identifies %s (%s) at the high tier without a tracked dependency", (symbol, name, decimals, collateralBalance, slug) => {
    const address = `0x${symbol.toLowerCase()}`;
    const result = adaptCollateralPositions({
      [address]: positionAsset(address, name, symbol, decimals, [{ collateralBalance, minted: "0", zchfDecimals: 18 }]),
    }, { [address]: { price: { usd: 100 } } }, 0);
    expect(result.slices).toContainEqual(expectedSlice(`collateral-positions-api:${slug}`, `${symbol} (${name})`, 100, "high"));
    for (const slice of result.slices) expect(ReserveSliceSchema.safeParse(slice).success, slice.sourceKey).toBe(true);
    expect(validateAdapterOutput(result).valid).toBe(true);
    expect(result.warnings?.some((warning) => warning.code === "unknown-asset")).not.toBe(true);
  });

  it("maps tracked gold collateral to active dependency targets", () => {
    const result = adaptCollateralPositions(
      {
        "0xpaxg": positionAsset("0xPAXG", "Paxos Gold", "PAXG", 18, [{ collateralBalance: "60000000000000000000" }]),
        "0xxaut": positionAsset("0xXAUT", "Tether Gold", "XAUt", 18, [{ collateralBalance: "40000000000000000000" }]),
      },
      { "0xpaxg": { price: { usd: 1 } }, "0xxaut": { price: { usd: 1 } } }, 0,
    );

    expect(result.slices).toEqual([
      expectedSlice("collateral-positions-api:paxg", "PAXG (Paxos Gold)", 60, "medium", "paxg-paxos", "collateral"),
      expectedSlice("collateral-positions-api:xaut", "XAUt (Tether Gold)", 40, "medium", "xaut-tether", "collateral"),
    ]);
  });

  it("recognizes CHFAU as a low-risk protocol stablecoin when it appears in collateral positions", () => {
    const result = adaptCollateralPositions(
      { "0xchfau": positionAsset("0xCHFAU", "AllUnity CHF", "CHFAU", 6, [{ collateralBalance: "250000000000", minted: "0", zchfDecimals: 18 }]) },
      { "0xchfau": { price: { usd: 1.25 } } }, 0,
    );

    expect(result.warnings?.map((warning) => warning.code) ?? []).not.toContain("unknown-asset");
    expect(result.slices).toEqual([expectedSlice("collateral-positions-api:chfau", "CHFAU (AllUnity CHF)", 100, "low", "chfau-allunity", "collateral")]);
  });

  const zchfDebt = (minted: string, fx: { rateUsd: number; fresh: boolean } | null = { rateUsd: 1.25, fresh: true }) => adaptCollateralPositions(
    { "0xbtc": { ...COLLATERAL_POSITIONS_BY_ASSET["0xbtc"], positions: [{ collateralBalance: "100000000", minted, zchf: "0xZCHF", zchfDecimals: 18 }] } },
    { "0xbtc": { price: { usd: 100_000 }, timestamp: 1_780_000_000 }, "0xzchf": { price: { usd: 1.05 }, timestamp: 1_780_000_000 } },
    2, undefined, { expectedLiabilityToken: "0xZCHF", ...(fx ? { liabilityFxRates: { peggedCHF: fx } } : {}) }, 1_780_000_000,
  );

  it("values ZCHF minted debt at CHF FX reference rate instead of thin token market quote", () => {
    const result = zchfDebt("50000000000000000000000");
    expect(result.metadata).toMatchObject({
      totalReserveUsd: 100_000, totalLiabilitiesUsd: 62_500, collateralizationRatio: 1.6,
      details: expect.objectContaining({ liabilityValuation: "fx-reference-par", liabilityFxPegKey: "peggedCHF", liabilityFxRateUsd: 1.25, liabilityMarketPriceUsd: 1.05 }),
    });
    expect(result.warnings ?? []).not.toContainEqual(expect.objectContaining({ code: "unparseable-minted-balance" }));
    const noFx = zchfDebt("50000000000000000000000", null);
    expect(noFx.metadata?.collateralizationRatio).toBeUndefined();
    expectAdapterWarning(noFx, "liability-fx-unavailable", "degraded");
  });

  it("fails closed on a Frankencoin position whose minted debt cannot be parsed", () => {
    const result = zchfDebt("not-an-integer");
    expect(result.metadata).toMatchObject({ totalReserveUsd: 100_000, mintedCoverageComplete: false });
    expect(result.metadata?.totalLiabilitiesUsd).toBeUndefined();
    expectAdapterWarning(result, "unparseable-minted-balance", "degraded");
  });

  it.each([0, 395_346.145491])("keeps route status unknown for capacity %s", (capacityUsd) => {
    const sourceUrls = ["https://example.com/positions", "https://example.com/prices"];
    const result = adaptCollateralPositions(POSITIONS_PAYLOAD, BASE_PRICES, 2, capacityUsd, { sourceUrls });
    expect(result.metadata?.redemption).toMatchObject({
      capacityUsd, capacityKind: "live-direct-bounded", freshnessKind: "same-run-onchain",
      routeStatus: "unknown", routeStatusSource: "static-config", holderEligibility: "any-holder",
      settlementDelaySec: 0, sourceUrls,
    });
  });

  it("parses large raw collateral balances through bigint decimal conversion", () => {
    const result = adaptCollateralPositions(
      {
        "0xusdc": positionAsset("0xUSDC", "USD Coin", "USDC", 18, [{ collateralBalance: "100000000000000000000000123456" }]),
        "0xdai": positionAsset("0xDAI", "Dai Stablecoin", "DAI", 18, [{ collateralBalance: "100000000000000000000000123456" }]),
      },
      { "0xusdc": { price: { usd: 1 } }, "0xdai": { price: { usd: 1 } } }, 0,
    );
    expect(result.metadata).toMatchObject({ assetCount: 2, activePositionCount: 2 });
    expect(result.slices).toEqual([
      expectedSlice("collateral-positions-api:usdc", "USDC (USD Coin)", 50, "low", "usdc-circle", "collateral"),
      expectedSlice("collateral-positions-api:dai", "DAI (Dai Stablecoin)", 50, "low", "dai-makerdao", "collateral"),
    ]);
  });

  it("rejects provider positions with unsafe decimal scales", () => {
    expect(() => adaptCollateralPositions(
      {
        "0xusdc": positionAsset("0xUSDC", "USD Coin", "USDC", 6, [{ collateralBalance: "1000000" }]),
        "0xunsafe": positionAsset("0xUNSAFE", "Unsafe Scale", "DAI", 1_000_000_000, [{ collateralBalance: "1" }]),
      },
      { "0xusdc": { price: { usd: 1 } }, "0xunsafe": { price: { usd: 1 } } },
      0,
    )).toThrow(/unparseable-collateral-balance/);
  });
});


// runAdapter drives the real nine-bridge roster of deuro-deuro. This mirror only
// carries the amounts the assertions read back.
const POSITIONS_URL = "https://api.deuro.com/ecosystem/collateral/positions/details";
const PRICES_URL = "https://api.deuro.com/prices/mapping";
const DEURO = "0xba3f535bbcccca2a154b573ca6c5a49baae0a3ea";
const WBTC_ADDRESS = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599";

const BRIDGE_INVENTORY: Array<{
  label: string;
  bridge: string;
  token: string;
  decimals: number;
  inventoryRaw: bigint;
}> = [
  { label: "EURT", bridge: "0x2353d16869f717bfcd22dabc0adbf4dca62c609f", token: "0xc581b735a1688071a1746c968e0798d642ede491", decimals: 6, inventoryRaw: 1_000_000n },
  { label: "EURS", bridge: "0x73f38ca06b27eaefb1612d062d885f58924f5897", token: "0xdb25f211ab05b1c97d595516f45794528a807ad8", decimals: 2, inventoryRaw: 51n },
  { label: "VEUR", bridge: "0x76d8f514554a4a8e5d6103875f2dd7a67543692b", token: "0x6ba75d640bebfe5da1197bb5a2aff3327789b5d3", decimals: 18, inventoryRaw: 2n * 10n ** 18n },
  { label: "EURC", bridge: "0xdcc4835b34b4c05eb28b8defac4d03d00842c2df", token: "0x1abaea1f7c830bd89acc67ec4af516284b1bc33c", decimals: 6, inventoryRaw: 100_250_000n },
  { label: "EURR", bridge: "0x20b0a153ff16c7b1e962fd3d3352a00cf019f1a7", token: "0x50753cfaf86c094925bf976f218d043f8791e408", decimals: 6, inventoryRaw: 500_000n },
  { label: "EUROP", bridge: "0x3ef3d03efcc1338d6210946f8cf5fb1a8b630341", token: "0x888883b5f5d21fb10dfeb70e8f9722b9fb0e5e51", decimals: 6, inventoryRaw: 10_000_000n },
  { label: "EURI", bridge: "0xb66a40934a996373fa7602de9820c6bf3e8c9afe", token: "0x9d1a7a3191102e9f900faa10540837ba84dcbae7", decimals: 18, inventoryRaw: 3n * 10n ** 18n },
  { label: "EURE", bridge: "0x4dfd460d54854087af195906a2f260aa483a13b1", token: "0x3231cb76718cdef2155fc47b5286d82e6eda273f", decimals: 18, inventoryRaw: 4n * 10n ** 18n },
  { label: "EURA", bridge: "0x05620f4bb92246b4e067ebc0b6f5c7ff6b771702", token: "0x1a7e4e63778b4f12a199c062f3efdd288afcbce8", decimals: 18, inventoryRaw: 5n * 10n ** 18n },
];

const POSITION = "0x0000000000000000000000000000000000000aaa";
const POSITIONS_PAYLOAD = {
  wbtc: positionAsset(WBTC_ADDRESS, "Wrapped BTC", "WBTC", 8, [{ position: POSITION, collateralBalance: "100000000", principal: "0", interest: "0", deuroDecimals: 18 }]),
};

const BRIDGE_NOW = 1_780_000_000;
const BASE_PRICES = { [WBTC_ADDRESS]: { price: { usd: 100_000 }, timestamp: BRIDGE_NOW }, [DEURO]: { price: { usd: 1.2, eur: 1 }, timestamp: BRIDGE_NOW } };

interface BridgeBasketOptions {
  blockTimestamp?: number;
  positionCollateralRaw?: bigint;
  inventories?: Record<string, bigint>;
  failedInventoryLabel?: string;
  mismatchedUnderlyingLabel?: string;
  prices?: Record<string, { price?: { usd?: number; eur?: number }; timestamp?: number }>;
}

function bridgeBasketNetwork(options: BridgeBasketOptions = {}): AdapterNetworkSpec {
  const rpc: Record<string, AdapterRpcValue> = { [`${WBTC_ADDRESS}:balanceOf(address)`]: options.positionCollateralRaw ?? 100_000_000n };
  for (const bridge of BRIDGE_INVENTORY) {
    rpc[`${bridge.bridge}:0x7439ae59`] = bridge.label === options.mismatchedUnderlyingLabel
      ? "0x0000000000000000000000000000000000000001"
      : bridge.token;
    rpc[`${bridge.bridge}:0xd395d24b`] = DEURO;
    rpc[`${bridge.token}:decimals()`] = BigInt(bridge.decimals);
    rpc[`${bridge.token}:balanceOf(address)`] = bridge.label === options.failedInventoryLabel
      ? null
      : (options.inventories?.[bridge.token] ?? bridge.inventoryRaw);
    rpc[`0xaa271e1a${bridge.bridge.slice(2).padStart(64, "0")}`] = true;
  }
  return { block: { timestamp: options.blockTimestamp ?? BRIDGE_NOW }, json: { [POSITIONS_URL]: POSITIONS_PAYLOAD, [PRICES_URL]: options.prices ?? BASE_PRICES }, rpc };
}

const runBridgeBasket = (options: BridgeBasketOptions = {}) =>
  runAdapter("collateral-positions-api", "deuro-deuro", { network: bridgeBasketNetwork(options), nowSec: BRIDGE_NOW });

/** Every bridge output token priced in the same payload, as the adapter needs
 *  before it may publish an observed basket unit value. */
const memberPricesWith = (usd: Record<string, number> = {}) =>
  Object.fromEntries(BRIDGE_INVENTORY.map((bridge) => [
    bridge.token,
    { price: { usd: usd[bridge.token] ?? 1.2, eur: (usd[bridge.token] ?? 1.2) / 1.2 }, timestamp: BRIDGE_NOW },
  ]));

const EMPTY_INVENTORIES = Object.fromEntries(BRIDGE_INVENTORY.map((bridge) => [bridge.token, 0n]));
const EURA_TOKEN = BRIDGE_INVENTORY.find((bridge) => bridge.label === "EURA")!.token;

it.each([0, -LIVE_RESERVE_FRESHNESS_SEC - 1, MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC + 1])(
  "requires a fresh ZCHF bridge price (offset %s)", async (offset) => {
    const timestamp = BRIDGE_NOW + offset;
    const { result } = await runAdapter("collateral-positions-api", "zchf-frankencoin", {
      nowSec: BRIDGE_NOW, network: {
        json: {
          [POSITIONS_URL.replace("deuro", "frankencoin")]: POSITIONS_PAYLOAD,
          [PRICES_URL.replace("deuro", "frankencoin")]: {...BASE_PRICES, "0x79d4f0232a66c4c91b89c76362016a1707cfbf4f": { price: { usd: 1 }, timestamp } },
        },
        rpc: { "0x70a08231": 1_000_000n },
      },
    });
    expect(result.metadata?.redemption?.capacityUsd).toBe(offset ? undefined : 1);
  },
);

describe("fetchCollateralPositionsApiReserves bridge basket", () => {
  it("sums every verified bridge inventory and converts the EUR total to USD", async () => {
    const { result, network } = await runBridgeBasket();
    expect(network.requests.filter((r) => r.method === "GET").map((r) => r.url).sort()).toEqual([POSITIONS_URL, PRICES_URL].sort());
    expect(network.rpcCalls.filter((call) => call.data)).toHaveLength(BRIDGE_INVENTORY.length * 5 + 1);
    expect(result.slices).toEqual([
      expectedSlice("collateral-positions-api:wbtc", "WBTC (Wrapped BTC)", expect.closeTo(100_000 / 1_001.51512, 8), "medium"),
      expect.objectContaining({ name: "Other collateral" }),
    ]);
    expect(result.metadata).toMatchObject({
      redemption: {
        capacityEur: expect.closeTo(126.26, 6), capacityValueBasis: "gross-input", executionChain: "ethereum",
        capacityUsd: expect.closeTo(151.512, 6), eurUsdReference: 1.2, eurUsdReferenceSource: DEURO,
        capacityKind: "live-direct-bounded", freshnessKind: "same-run-onchain", routeStatus: "unknown", routeStatusSource: "static-config",
        sourceUrls: expect.arrayContaining(["https://docs.deuro.com/smart-contracts"]),
        bridgeInventories: expect.arrayContaining([
          expect.objectContaining({ label: "EURS", inventoryRaw: "51", inventoryEur: 0.51 }),
          expect.objectContaining({ label: "EURC", inventoryRaw: "100250000", inventoryEur: 100.25 }),
        ]),
        outputValuationUnavailableReason: "output-tokens-unpriced",
        basketWeights: expect.arrayContaining([{ assetId: "eurr-stablr", weight: expect.closeTo(0.5 / 126.26) }]),
      },
    });
    expect(result.metadata?.redemption).not.toHaveProperty("outputValuation");
  });

  it("keeps all bridge weights without an FX quote or USD valuation", async () => {
    const { result } = await runBridgeBasket({ prices: { [WBTC_ADDRESS]: BASE_PRICES[WBTC_ADDRESS] } });
    const telemetry = result.metadata?.redemption;
    expect(telemetry?.basketWeights).toHaveLength(BRIDGE_INVENTORY.length);
    expect(telemetry).not.toHaveProperty("capacityUsd");
    expect(telemetry).not.toHaveProperty("outputValuation");
  });

  const memberPrices = () => ({ ...BASE_PRICES, ...memberPricesWith() }) as NonNullable<BridgeBasketOptions["prices"]>;
  const admit = ({ metadata, warnings = [] }: AdapterResult) => readRedemptionBackstopLiveMetadata(
    "deuro-deuro", liveSnapshot("deuro-deuro", metadata, { fetchedAt: BRIDGE_NOW, warnings, warningCount: warnings.length }), BRIDGE_NOW,
  );

  it.each([1.2, 0.96])("values the basket and capacity from member market prices (EURA at %s USD)", async (euraUsd) => {
    const { result } = await runBridgeBasket({ prices: { ...BASE_PRICES, ...memberPricesWith({ [EURA_TOKEN]: euraUsd }) } });
    const euraWeight = 5 / 126.26;
    // Capacity follows market value, not the nominal EUR face amount.
    expect(result.metadata?.redemption).toMatchObject({
      capacityEur: expect.closeTo(126.26, 6),
      capacityUsd: expect.closeTo((126.26 - 5) * 1.2 + 5 * euraUsd, 6),
      eurUsdReference: 1.2,
      outputValuation: {
        unitValueUsd: expect.closeTo(euraWeight * euraUsd + (1 - euraWeight) * 1.2, 10),
        expectedUnitValueUsd: 1.2,
        basketWeights: expect.arrayContaining([{ assetId: "asset:eura", weight: expect.closeTo(euraWeight, 8) }]),
      },
    });
    expect(result.metadata?.redemption).not.toHaveProperty("outputValuationUnavailableReason");
  });

  it.each([["member", EURA_TOKEN], ["FX reference", DEURO]].flatMap(([name, token]) => [
    [name, "missing", token, undefined],
    [name, "stale", token, BRIDGE_NOW - LIVE_RESERVE_FRESHNESS_SEC - 1],
    [name, "future", token, BRIDGE_NOW + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC + 1],
  ] as const))("withholds output valuation when the %s clock is %s", async (_name, _state, token, timestamp) => {
    const prices = memberPrices();
    prices[token] = { ...prices[token], timestamp };
    const { result } = await runBridgeBasket({ prices });
    expect(result.metadata?.redemption).not.toHaveProperty("outputValuation");
    expect(result.metadata?.redemption?.outputValuationUnavailableReason).toBe("output-price-freshness");
    expect(admit(result).v9OutputValuation).toBeNull();
  });

  it("normalizes milliseconds and dates the admitted valuation to its oldest contributor", async () => {
    const prices = memberPrices();
    prices[DEURO] = { ...prices[DEURO], timestamp: BRIDGE_NOW * 1000 };
    prices[EURA_TOKEN] = { ...prices[EURA_TOKEN], timestamp: (BRIDGE_NOW - 120) * 1000 };
    const { result } = await runBridgeBasket({ prices });
    expect(result.metadata?.redemption?.outputValuation?.observedAt).toBe(BRIDGE_NOW - 120);
    expect(admit(result)).toMatchObject({ executionChain: "ethereum", capacityValueBasis: "valued-output",
      v9OutputValuation: { observedAt: BRIDGE_NOW - 120, sourceId: expect.stringContaining(DEURO) } });
  });

  it("retains a zero-inventory bridge identity without requiring its unused quote", async () => {
    const prices = memberPrices();
    delete prices[EURA_TOKEN];
    const { result } = await runBridgeBasket({ inventories: { [EURA_TOKEN]: 0n }, prices });
    expect(result.metadata?.redemption?.outputValuation).toMatchObject({ observedAt: BRIDGE_NOW, unitValueUsd: expect.closeTo(1.2, 10) });
    const weights = result.metadata?.redemption?.outputValuation?.basketWeights;
    expect(weights).toHaveLength(BRIDGE_INVENTORY.length);
    expect(weights).toContainEqual({ assetId: "asset:eura", weight: 0 });
  });

  it.each([{ failedInventoryLabel: "EURS" }, { mismatchedUnderlyingLabel: "EURS" }])("withholds the whole redemption block and reserve weights on %j", async (fault) => {
    const { result } = await runBridgeBasket({ ...fault, positionCollateralRaw: 60_000n });
    expect([result.metadata?.redemption, result.metadata?.totalReserveUsd]).toEqual([undefined, 100_000]);
    expectAdapterWarning(result, "bridge-holdings-unavailable", "degraded");
  });

  it.each([-LIVE_RESERVE_FRESHNESS_SEC - 1, MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC + 1, -600])("dates pinned balances by their block (offset %s)", async (offset) => {
    const { result } = await runBridgeBasket({ blockTimestamp: BRIDGE_NOW + offset, prices: memberPrices() });
    const admitted = offset === -600;
    expect(result.metadata?.redemption?.outputValuation?.observedAt).toBe(admitted ? BRIDGE_NOW - 600 : undefined);
    expect(result.metadata?.sourceTimestamp).toBe(admitted ? BRIDGE_NOW - 600 : BRIDGE_NOW);
    expect(Boolean(result.warnings?.some(({ code }) => code === "bridge-holdings-unavailable"))).toBe(!admitted);
  });

  it("weighs bridge tokens beside position collateral re-read at the same block", async () => {
    const eurc = BRIDGE_INVENTORY.find((bridge) => bridge.label === "EURC")!.token;
    const veur = BRIDGE_INVENTORY.find((bridge) => bridge.label === "VEUR")!.token;
    const { result } = await runBridgeBasket({
      positionCollateralRaw: 60_000n,
      inventories: { ...EMPTY_INVENTORIES, [eurc]: 25_000_000n, [veur]: 8n * 10n ** 18n + 4n * 10n ** 17n },
    });
    // 60 USD of WBTC (the API reported 100,000), 30 USD of EURC and 10.08 USD of untracked VEUR.
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(100.08, 8);
    expect(result.slices).toEqual([
      expectedSlice("collateral-positions-api:wbtc", "WBTC (Wrapped BTC)", expect.closeTo(6_000 / 100.08, 8), "medium"),
      expectedSlice("collateral-positions-api:bridge:eurc", "EURC held by the EURC bridge", expect.closeTo(3_000 / 100.08, 8), "low", "eurc-circle", "collateral"),
      expectedSlice("collateral-positions-api:bridge:veur", "VEUR held by the VEUR bridge", expect.closeTo(1_008 / 100.08, 8), "low"),
    ]);
  });

  // 60 USD of WBTC and 25 EURC at 1.2: the older clock alone would date this as a fresh 3x ratio.
  it.each([[DEURO, 60], [WBTC_ADDRESS, 90]] as const)("admits no ratio when the %s quote is dated ahead", async (token, reserveUsd) => {
    const { result } = await runBridgeBasket({
      positionCollateralRaw: 60_000n,
      inventories: { ...EMPTY_INVENTORIES, "0x1abaea1f7c830bd89acc67ec4af516284b1bc33c": 25_000_000n },
      prices: { ...BASE_PRICES, [token]: { ...BASE_PRICES[token], timestamp: BRIDGE_NOW + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC + 1 } },
    });
    expect(result.metadata?.totalReserveUsd).toBeCloseTo(reserveUsd, 8);
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expectAdapterWarning(result, token === DEURO ? "bridge-holdings-unavailable" : "collateral-price-clock-ahead", "degraded");
  });

  it("publishes zero capacity without asserting the route open", async () => {
    const { result } = await runBridgeBasket({ inventories: EMPTY_INVENTORIES });

    expect(result.metadata?.redemption).not.toHaveProperty("basketWeights");
    expect(result.metadata?.redemption).toMatchObject({ capacityUsd: 0, capacityEur: 0, routeStatus: "unknown", routeStatusSource: "static-config" });
  });

  it("fails the attempt when an active collateral price row disappears instead of publishing a partial mix", async () => {
    await expect(runBridgeBasket({ prices: { [DEURO]: { price: { usd: 1.2, eur: 1 } } } })).rejects.toThrow("missing USD price");
  });
});

describe("collateral positions liability admission through fetch and validation", () => {
  const now = 1_780_000_000;
  type Position = Parameters<typeof adaptCollateralPositions>[0][string]["positions"][number];
  const debtPosition: Position = {
    position: POSITION,
    collateralBalance: "1000000",
    principal: "900000000000000000",
    interest: "100000000000000000",
    deuro: DEURO,
    deuroDecimals: 18,
  };

  async function runLiabilities(
    position: Position,
    fxUpdatedAt: number | null,
    collateralDecimals = 6,
    eurRate = 1.2,
  ) {
    const network = bridgeBasketNetwork({ inventories: EMPTY_INVENTORIES, positionCollateralRaw: 10n ** BigInt(collateralDecimals) });
    network.json = {
      [POSITIONS_URL]: {
        collateral: positionAsset(WBTC_ADDRESS, "Wrapped BTC", "WBTC", collateralDecimals, [
            { ...debtPosition, collateralBalance: (10n ** BigInt(collateralDecimals)).toString() },
            { ...position, collateralBalance: (10n ** BigInt(collateralDecimals)).toString() },
          ]),
      },
      [PRICES_URL]: { [WBTC_ADDRESS]: { price: { usd: 1.2 }, timestamp: now }, [DEURO]: { price: { usd: 1.15, eur: 1.07 }, timestamp: now } },
    };
    const db = fxUpdatedAt == null
      ? undefined
      : mockD1([{ match: "cache", rows: fxRatesCacheRows(fxUpdatedAt, { peggedEUR: eurRate }) }]);
    return runAdapter("collateral-positions-api", "deuro-deuro", { network, nowSec: now, ctx: db ? { db } : undefined });
  }

  it.each([
    ["missing principal", { principal: undefined }, true],
    ["malformed principal", { principal: "not-an-integer" }, true],
    ["negative principal", { principal: "-1" }, true],
    ["missing interest", { interest: undefined }, true],
    ["malformed interest", { interest: "1.5" }, true],
    ["missing debt decimals", { deuroDecimals: undefined }, true],
    ["invalid debt decimals", { deuroDecimals: -1 }, true],
    ["mixed Frankencoin and dEURO debt fields", { minted: "1000000000000000000", zchfDecimals: 18 }, true],
    ["missing debt identity", { deuro: undefined }, false],
    ["unknown debt identity", { deuro: "0xunknown" }, false],
    ["unread interest before a reported start", { start: now + 1, interest: undefined }, true],
  ] satisfies Array<[string, Partial<Position>, boolean]>)("withholds an incomplete denominator: %s", async (_name, patch, unparseable) => {
    const { result, report } = await runLiabilities({ ...debtPosition, ...patch }, now);
    expect(report.valid).toBe(true);
    expect(result.metadata).toMatchObject({ totalReserveUsd: 2.4, mintedCoverageComplete: false, sourceTimestamp: now });
    expect(result.metadata?.totalLiabilitiesUsd).toBeUndefined();
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.slices).toEqual([expectedSlice("collateral-positions-api:wbtc", "WBTC (Wrapped BTC)", 100, "medium")]);
    expectAdapterWarning(result, "liability-coverage-incomplete", "degraded");
    const unparseableWarning = expect.objectContaining({ code: "unparseable-minted-balance", effect: "degraded" });
    if (unparseable) {
      expect(result.warnings).toContainEqual(unparseableWarning);
    } else {
      expect(result.warnings).not.toContainEqual(unparseableWarning);
    }
  });

  it("values dEURO debt as principal plus accrued interest at live EUR FX par instead of thin $1.15 quote", async () => {
    const { result } = await runLiabilities({ ...debtPosition, start: now + 1, principal: "2000000000000000000", interest: "500000000000000000" }, now, 6, 1.07);
    expect(result.metadata?.mintedCoverageComplete).toBe(true);
    expect(result.metadata?.totalLiabilitiesUsd).toBeCloseTo(3.5 * 1.07, 12);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(2.4 / (3.5 * 1.07), 12);
    expect(result.metadata?.details).toMatchObject({ liabilityFxPegKey: "peggedEUR", liabilityFxRateUsd: 1.07, liabilityMarketPriceUsd: 1.15 });
    expect(result.warnings ?? []).not.toContainEqual(expect.objectContaining({ code: "unparseable-minted-balance" }));
  });

  it("never borrows 18-decimal collateral units for missing debt units", async () => {
    const { result } = await runLiabilities({ ...debtPosition, deuroDecimals: undefined }, now, 18);
    expect(result.metadata?.mintedCoverageComplete).toBe(false);
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
  });

  it.each([
    ["missing", null, false, "liability-fx-unavailable"],
    ["stale", now - LIVE_RESERVE_FRESHNESS_SEC - 1, false, "liability-price-freshness"],
    ["future", now + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC + 1, false, "liability-price-freshness"],
    ["fresh", now, true, null],
  ] as const)("qualifies the live EUR FX reference rate independently: %s", async (_name, fxAt, eligible, warningCode) => {
    const { result, report } = await runLiabilities(debtPosition, fxAt);
    expect(report.valid).toBe(true);
    expect(result.metadata).toMatchObject({ totalReserveUsd: 2.4, mintedCoverageComplete: true, sourceTimestamp: now, freshnessMode: "verified" });
    if (eligible) {
      expect(result.metadata).toMatchObject({ totalLiabilitiesUsd: 2.4, collateralizationRatio: 1, debtPricesFresh: true });
      expect(result.warnings ?? []).not.toContainEqual(expect.objectContaining({ code: "liability-price-freshness" }));
    } else {
      expect(result.metadata?.totalLiabilitiesUsd).toBeUndefined();
      expect(result.metadata?.collateralizationRatio).toBeUndefined();
      expectAdapterWarning(result, warningCode!, "degraded");
    }
  });

  it("retains a complete ratio for explicit zero debt without requiring an unused quote", async () => {
    const { result } = await runLiabilities({ ...debtPosition, principal: "0", interest: "0", deuro: undefined }, now);
    expect(result.metadata).toMatchObject({ totalLiabilitiesUsd: 1.2, collateralizationRatio: 2, mintedCoverageComplete: true });
  });

  it.each(["closed", "denied", "proposed"] as const)("excludes %s positions from both sides and the pinned read", async (flag) => {
    const { result } = await runLiabilities({ collateralBalance: "1000000", [flag]: true, start: now + Number(flag === "proposed") }, now);
    expect(result.warnings).toBeUndefined();
    expect(result.metadata).toMatchObject({ totalReserveUsd: 1.2, totalLiabilitiesUsd: 1.2, collateralizationRatio: 1 });
  });
});

it("admits a ZCHF book holding PGNGI+ through the registered fetch and persisted slice schema", async () => {
  const PGNGI = "0x00000000000000000000000000000000000000b1";
  const { result, report } = await runAdapter("collateral-positions-api", "zchf-frankencoin", {
    nowSec: BRIDGE_NOW, validate: false, network: {
      json: {
        [POSITIONS_URL.replace("deuro", "frankencoin")]: {
          ...POSITIONS_PAYLOAD,
          pgngi: positionAsset(PGNGI, "PGNGIPlus", "PGNGI+", 18, [{ collateralBalance: "10000000000000000000", minted: "0", zchfDecimals: 18 }]),
        },
        [PRICES_URL.replace("deuro", "frankencoin")]: { ...BASE_PRICES, [PGNGI]: { price: { usd: 100 }, timestamp: BRIDGE_NOW },
          "0x79d4f0232a66c4c91b89c76362016a1707cfbf4f": { price: { usd: 1 }, timestamp: BRIDGE_NOW } },
      },
      rpc: { "0x70a08231": 1_000_000n },
    },
  });
  expect(result.slices.map((slice) => slice.sourceKey)).toEqual(["collateral-positions-api:wbtc", "collateral-positions-api:pgngi-"]);
  for (const slice of result.slices) expect(ReserveSliceSchema.safeParse(slice).success, slice.sourceKey).toBe(true);
  expect(report.valid).toBe(true);
});

describe("collateral book completeness", () => {
  it.each([
    ["malformed balance", "unreadable", 8, 100_000],
    ["unsafe decimals", "100000000", 1_000_000_000, 100_000],
    ["overflowing value", "1" + "0".repeat(400), 8, 100_000],
    ["nonfinite price", "100000000", 8, Infinity],
  ] as const)("rejects a partial book with %s through registered fetch", async (_name, balance, decimals, usd) => {
    const network = bridgeBasketNetwork();
    network.json = {
      [POSITIONS_URL]: {
        ...POSITIONS_PAYLOAD,
        wbtc: { ...POSITIONS_PAYLOAD.wbtc, decimals, positions: [{ collateralBalance: balance }] },
        usdc: positionAsset("0xusdc", "USD Coin", "USDC", 6, [{ collateralBalance: "100000000" }]),
      },
      [PRICES_URL]: { ...BASE_PRICES, [WBTC_ADDRESS]: { price: { usd }, timestamp: BRIDGE_NOW }, "0xusdc": { price: { usd: 1 }, timestamp: BRIDGE_NOW } },
    };
    await expect(runAdapter("collateral-positions-api", "deuro-deuro", { network, nowSec: BRIDGE_NOW })).rejects.toThrow();
  });

  it.each(["zero", "dust", "closed", "denied", "proposed"] as const)("keeps an explicitly %s constituent out of the active book", (state) => {
    const details = {
      ...POSITIONS_PAYLOAD,
      ignored: positionAsset("0xignored", "Ignored", "DAI", 18, [{ collateralBalance: { zero: "0", dust: "1" }[state as string] ?? "unreadable", [state]: true, start: BRIDGE_NOW + Number(state === "proposed") }]),
    };
    const result = adaptCollateralPositions(details, { ...BASE_PRICES, "0xignored": { price: { usd: 1 }, timestamp: 1 } }, 0, null, {}, BRIDGE_NOW);
    expect(result.metadata).toMatchObject({ totalReserveUsd: 100_000, sourceTimestamp: state === "dust" ? 1 : BRIDGE_NOW });
    expect(result.slices).toEqual([expectedSlice("collateral-positions-api:wbtc", "WBTC (Wrapped BTC)", 100, "medium")]);
  });
});
