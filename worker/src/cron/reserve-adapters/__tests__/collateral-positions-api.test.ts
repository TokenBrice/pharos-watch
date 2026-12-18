import { LIVE_RESERVE_FRESHNESS_SEC } from "../../../lib/live-reserve-policy";
import { describe, expect, it } from "vitest";

import { adaptCollateralPositions } from "../collateral-positions-api";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";
import { readRedemptionBackstopLiveMetadata } from "../../../lib/redemption-backstop/live-metadata";
import { liveSnapshot } from "../../../lib/__tests__/redemption-backstop-sources.test-support";
import {
  runAdapter,
  type AdapterNetworkSpec,
  type AdapterRpcValue,
} from "./reserve-adapter.test-support";
import {
  COLLATERAL_POSITION_MIN_SLICE_PCT,
  COLLATERAL_POSITION_PRICES,
  COLLATERAL_POSITIONS_BY_ASSET,
} from "./reserve-adapter-payloads.test-support";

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
      const prices = Object.fromEntries(Object.entries(COLLATERAL_POSITION_PRICES).map(([address, price]) => [
        address, { ...price, timestamp },
      ]));
      const result = adaptCollateralPositions(COLLATERAL_POSITIONS_BY_ASSET, prices);
      expect(result.metadata?.freshnessMode).toBe("unverified");
      expect(result.metadata?.sourceTimestamp).toBeUndefined();
      expect(result.warnings).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "price-timestamp-coverage", effect: "degraded" }),
      ]));
    }
  });

  it("aggregates open collateral positions into reserve slices and folds small tails into Other", () => {
    const result = adaptCollateralPositions(
      COLLATERAL_POSITIONS_BY_ASSET,
      COLLATERAL_POSITION_PRICES,
      COLLATERAL_POSITION_MIN_SLICE_PCT,
    );

    expect(result.slices).toEqual([
      { sourceKey: "collateral-positions-api:wbtc", name: "WBTC (Wrapped BTC)", pct: expect.closeTo(55.5432126194179, 8), risk: "medium" },
      { sourceKey: "collateral-positions-api:weth", name: "WETH (Wrapped Ether)", pct: expect.closeTo(44.434570095534326, 8), risk: "very-low" },
      // The folded sub-threshold tail keeps its true positive share instead of rounding away.
      expect.objectContaining({ name: "Other collateral", pct: expect.closeTo(0.02221728504776716, 8) }),
    ]);
    expect(result.metadata).toMatchObject({
      assetCount: 3,
      collateralAssetCount: 3,
      activePositionCount: 3,
      missingPriceCount: 0,
      freshnessMode: "unverified",
    });
  });

  it("emits a warning for symbols not in canonical or protocol-specific risk maps", () => {
    const result = adaptCollateralPositions(
      {
        "0xabc": {
          address: "0xabc",
          name: "Unknown Token",
          symbol: "XYZZY",
          decimals: 18,
          positions: [{ collateralBalance: "1000000000000000000" }],
        },
      },
      {
        "0xabc": { price: { usd: 100 } },
      },
    );
    expect(result.warnings).toBeDefined();
    expect(result.warnings!.some(
      (w) => w.code === "unknown-asset",
    )).toBe(true);
  });

  it("surfaces unknown assets as an explicit slice instead of folding them into Other collateral", () => {
    const result = adaptCollateralPositions(
      {
        "0xbtc": {
          ...COLLATERAL_POSITIONS_BY_ASSET["0xbtc"],
          positions: [{ collateralBalance: "90000000" }],
        },
        "0xunk": {
          address: "0xunk",
          name: "Mystery",
          symbol: "MYST",
          decimals: 18,
          positions: [{ collateralBalance: "500000000000000000" }],
        },
        "0xtiny": {
          address: "0xtiny",
          name: "Tiny Known",
          symbol: "WETH",
          decimals: 18,
          positions: [{ collateralBalance: "10000000000000000" }],
        },
      },
      {
        "0xbtc": { price: { usd: 100_000 } },
        "0xunk": { price: { usd: 1_000 } },
        "0xtiny": { price: { usd: 2_000 } },
      },
      1,
    );

    const unknownSlice = result.slices.find((s) => s.name === "Unknown assets");
    const otherSlice = result.slices.find((s) => s.name === "Other collateral");
    expect(unknownSlice).toBeDefined();
    expect(unknownSlice!.risk).toBe("high");
    expect(unknownSlice!.pct).toBeGreaterThan(0);
    // Only the sub-threshold known asset folds into Other; its share is 20 / 90,520 USD.
    expect(otherSlice?.pct).toBeCloseTo((20 / 90_520) * 100, 8);
    expect(otherSlice?.name).not.toBe("Unknown assets");
    expect(result.metadata?.unknownExposurePct).toBeGreaterThan(0);
  });

  it("does not warn for protocol-specific known assets like FPS or tokenized stocks", () => {
    const result = adaptCollateralPositions(
      {
        "0xfps": {
          address: "0xfps",
          name: "Frankencoin Pool Shares",
          symbol: "FPS",
          decimals: 18,
          positions: [{ collateralBalance: "1000000000000000000", minted: "0", zchfDecimals: 18 }],
        },
        "0xaapl": {
          address: "0xaapl",
          name: "Apple Tokenized",
          symbol: "AAPLx",
          decimals: 18,
          positions: [{ collateralBalance: "1000000000000000000", minted: "0", zchfDecimals: 18 }],
        },
        "0xysybold": {
          address: "0xysybold",
          name: "Staked yBOLD",
          symbol: "ysyBOLD",
          decimals: 18,
          positions: [{ collateralBalance: "1000000000000000000", minted: "0", zchfDecimals: 18 }],
        },
      },
      {
        "0xfps": { price: { usd: 500 } },
        "0xaapl": { price: { usd: 200 } },
        "0xysybold": { price: { usd: 1.05 } },
        "0xchfau": { price: { usd: 1.25 } },
      },
      0,
    );
    expect(result.warnings?.map((warning) => warning.code) ?? []).not.toContain("unknown-asset");
    expect(result.slices).toContainEqual({
      sourceKey: "collateral-positions-api:ysybold",
      name: "ysyBOLD (Staked yBOLD)",
      pct: expect.closeTo(0.14977533699450823, 8),
      risk: "medium",
      coinId: "ybold-yearn",
      depType: "collateral",
    });
  });

  // SGG: issuer-linked contract; wXAUH holds its whole supply in XAUH; SPCXx is Backed's verified xStocks proxy.
  it.each([
    ["SGG", "SWISSGRAMS GOLD", 6, "1000000"],
    ["wXAUH", "Wrapped Herculis Gold Coin", 18, "100000000000000000000"],
    ["SPCXx", "SpaceX xStock", 18, "100000000000000000000"],
  ] as const)("identifies %s (%s) at the high tier without a tracked dependency", (symbol, name, decimals, collateralBalance) => {
    const address = `0x${symbol.toLowerCase()}`;
    const result = adaptCollateralPositions({
      [address]: { address, name, symbol, decimals, positions: [{ collateralBalance, minted: "0", zchfDecimals: 18 }] },
    }, { [address]: { price: { usd: 100 } } }, 0);
    expect(result.slices).toContainEqual({
      sourceKey: `collateral-positions-api:${symbol.toLowerCase()}`, name: `${symbol} (${name})`, pct: 100, risk: "high",
    });
    expect(result.warnings?.some((warning) => warning.code === "unknown-asset")).not.toBe(true);
  });

  it("maps tracked gold collateral to active dependency targets", () => {
    const result = adaptCollateralPositions(
      {
        "0xpaxg": {
          address: "0xPAXG",
          name: "Paxos Gold",
          symbol: "PAXG",
          decimals: 18,
          positions: [{ collateralBalance: "60000000000000000000" }],
        },
        "0xxaut": {
          address: "0xXAUT",
          name: "Tether Gold",
          symbol: "XAUt",
          decimals: 18,
          positions: [{ collateralBalance: "40000000000000000000" }],
        },
      },
      {
        "0xpaxg": { price: { usd: 1 } },
        "0xxaut": { price: { usd: 1 } },
      },
      0,
    );

    expect(result.slices).toEqual([
      { sourceKey: "collateral-positions-api:paxg", name: "PAXG (Paxos Gold)", pct: 60, risk: "medium", coinId: "paxg-paxos", depType: "collateral" },
      { sourceKey: "collateral-positions-api:xaut", name: "XAUt (Tether Gold)", pct: 40, risk: "medium", coinId: "xaut-tether", depType: "collateral" },
    ]);
  });

  it("recognizes CHFAU as a low-risk protocol stablecoin when it appears in collateral positions", () => {
    const result = adaptCollateralPositions(
      {
        "0xchfau": {
          address: "0xCHFAU",
          name: "AllUnity CHF",
          symbol: "CHFAU",
          decimals: 6,
          positions: [{ collateralBalance: "250000000000", minted: "0", zchfDecimals: 18 }],
        },
      },
      {
        "0xchfau": { price: { usd: 1.25 } },
      },
      0,
    );

    expect(result.warnings?.map((warning) => warning.code) ?? []).not.toContain("unknown-asset");
    expect(result.slices).toEqual([
      { sourceKey: "collateral-positions-api:chfau", name: "CHFAU (AllUnity CHF)", pct: 100, risk: "low", coinId: "chfau-allunity", depType: "collateral" },
    ]);
  });

  it("emits the assets-to-liability ratio from position minted debt", () => {
    const result = adaptCollateralPositions(
      {
        "0xbtc": {
          ...COLLATERAL_POSITIONS_BY_ASSET["0xbtc"],
          positions: [
            {
              collateralBalance: "100000000",
              minted: "50000000000000000000000",
              zchf: "0xZCHF",
              zchfDecimals: 18,
            },
          ],
        },
      },
      {
        "0xbtc": { price: { usd: 100_000 }, timestamp: 1_780_000_000 },
        "0xzchf": { price: { usd: 1.25 }, timestamp: 1_780_000_000 },
      },
      2,
      undefined,
      {},
      1_780_000_000,
    );

    expect(result.metadata).toMatchObject({
      totalReserveUsd: 100_000,
      totalLiabilitiesUsd: 62_500,
      collateralizationRatio: 1.6,
    });
    expect(result.warnings ?? []).not.toContainEqual(expect.objectContaining({ code: "unparseable-minted-balance" }));
  });

  it("fails closed on a Frankencoin position whose minted debt cannot be parsed", () => {
    const result = adaptCollateralPositions(
      {
        "0xbtc": {
          ...COLLATERAL_POSITIONS_BY_ASSET["0xbtc"],
          positions: [{ collateralBalance: "100000000", minted: "not-an-integer", zchf: "0xZCHF", zchfDecimals: 18 }],
        },
      },
      {
        "0xbtc": { price: { usd: 100_000 }, timestamp: 1_780_000_000 },
        "0xzchf": { price: { usd: 1.25 }, timestamp: 1_780_000_000 },
      },
      2,
      undefined,
      {},
      1_780_000_000,
    );

    expect(result.metadata).toMatchObject({ totalReserveUsd: 100_000, mintedCoverageComplete: false });
    expect(result.metadata?.totalLiabilitiesUsd).toBeUndefined();
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "unparseable-minted-balance", effect: "degraded" }));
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
        "0xusdc": {
          address: "0xUSDC",
          name: "USD Coin",
          symbol: "USDC",
          decimals: 18,
          positions: [
            { collateralBalance: "100000000000000000000000123456" },
          ],
        },
        "0xdai": {
          address: "0xDAI",
          name: "Dai Stablecoin",
          symbol: "DAI",
          decimals: 18,
          positions: [
            { collateralBalance: "100000000000000000000000123456" },
          ],
        },
      },
      {
        "0xusdc": { price: { usd: 1 } },
        "0xdai": { price: { usd: 1 } },
      },
      0,
    );

    expect(result.metadata).toMatchObject({
      assetCount: 2,
      activePositionCount: 2,
    });
    expect(result.slices).toEqual([
      { sourceKey: "collateral-positions-api:usdc", name: "USDC (USD Coin)", pct: 50, risk: "low", coinId: "usdc-circle", depType: "collateral" },
      { sourceKey: "collateral-positions-api:dai", name: "DAI (Dai Stablecoin)", pct: 50, risk: "low", coinId: "dai-makerdao", depType: "collateral" },
    ]);
  });

  it("rejects provider positions with unsafe decimal scales", () => {
    expect(() => adaptCollateralPositions(
      {
        "0xusdc": {
          address: "0xUSDC",
          name: "USD Coin",
          symbol: "USDC",
          decimals: 6,
          positions: [{ collateralBalance: "1000000" }],
        },
        "0xunsafe": {
          address: "0xUNSAFE",
          name: "Unsafe Scale",
          symbol: "DAI",
          decimals: 1_000_000_000,
          positions: [{ collateralBalance: "1" }],
        },
      },
      {
        "0xusdc": { price: { usd: 1 } },
        "0xunsafe": { price: { usd: 1 } },
      },
      0,
    )).toThrow(/unparseable-collateral-balance/);
  });
});


// The catalog config for deuro-deuro owns the basket: runAdapter drives the
// real nine-bridge roster, so a renamed param or dropped bridge fails the run
// with the exact unanswered calldata. This mirror only carries the amounts the
// assertions read back.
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
  { label: "EURC", bridge: "0xb4ff7412f08c22d7381885e8bda9ee9825092fd1", token: "0x1abaea1f7c830bd89acc67ec4af516284b1bc33c", decimals: 6, inventoryRaw: 100_250_000n },
  { label: "EURR", bridge: "0x20b0a153ff16c7b1e962fd3d3352a00cf019f1a7", token: "0x50753cfaf86c094925bf976f218d043f8791e408", decimals: 6, inventoryRaw: 500_000n },
  { label: "EUROP", bridge: "0x3ef3d03efcc1338d6210946f8cf5fb1a8b630341", token: "0x888883b5f5d21fb10dfeb70e8f9722b9fb0e5e51", decimals: 6, inventoryRaw: 10_000_000n },
  { label: "EURI", bridge: "0xb66a40934a996373fa7602de9820c6bf3e8c9afe", token: "0x9d1a7a3191102e9f900faa10540837ba84dcbae7", decimals: 18, inventoryRaw: 3n * 10n ** 18n },
  { label: "EURE", bridge: "0x4dfd460d54854087af195906a2f260aa483a13b1", token: "0x3231cb76718cdef2155fc47b5286d82e6eda273f", decimals: 18, inventoryRaw: 4n * 10n ** 18n },
  { label: "EURA", bridge: "0x05620f4bb92246b4e067ebc0b6f5c7ff6b771702", token: "0x1a7e4e63778b4f12a199c062f3efdd288afcbce8", decimals: 18, inventoryRaw: 5n * 10n ** 18n },
];

const POSITIONS_PAYLOAD = {
  wbtc: {
    address: WBTC_ADDRESS,
    name: "Wrapped BTC",
    symbol: "WBTC",
    decimals: 8,
    positions: [{ collateralBalance: "100000000", principal: "0", interest: "0", deuroDecimals: 18 }],
  },
};

const BRIDGE_NOW = 1_780_000_000;
const BASE_PRICES = {
  [WBTC_ADDRESS]: { price: { usd: 100_000 }, timestamp: BRIDGE_NOW },
  [DEURO]: { price: { usd: 1.2, eur: 1 }, timestamp: BRIDGE_NOW },
};

interface BridgeBasketOptions {
  inventories?: Record<string, bigint>;
  failedInventoryLabel?: string;
  mismatchedUnderlyingLabel?: string;
  prices?: Record<string, { price?: { usd?: number; eur?: number }; timestamp?: number }>;
}

function bridgeBasketNetwork(options: BridgeBasketOptions = {}): AdapterNetworkSpec {
  const rpc: Record<string, AdapterRpcValue> = {};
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
  return {
    json: {
      [POSITIONS_URL]: POSITIONS_PAYLOAD,
      [PRICES_URL]: options.prices ?? BASE_PRICES,
    },
    rpc,
  };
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

const EURA_TOKEN = BRIDGE_INVENTORY.find((bridge) => bridge.label === "EURA")!.token;

it.each([0, -LIVE_RESERVE_FRESHNESS_SEC - 1, MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC + 1])(
  "requires a fresh ZCHF bridge price (offset %s)", async (offset) => {
    const timestamp = BRIDGE_NOW + offset;
    const { result } = await runAdapter("collateral-positions-api", "zchf-frankencoin", {
      nowSec: BRIDGE_NOW, network: {
        json: {
          [POSITIONS_URL.replace("deuro", "frankencoin")]: POSITIONS_PAYLOAD,
          [PRICES_URL.replace("deuro", "frankencoin")]: {
            ...BASE_PRICES, "0x79d4f0232a66c4c91b89c76362016a1707cfbf4f": { price: { usd: 1 }, timestamp },
          },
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

    const jsonUrls = network.requests
      .filter((request) => request.method === "GET")
      .map((request) => request.url)
      .sort();
    expect(jsonUrls).toEqual([POSITIONS_URL, PRICES_URL].sort());
    expect(network.rpcCalls).toHaveLength(BRIDGE_INVENTORY.length * 5);

    expect(result.slices).toEqual([
      { sourceKey: "collateral-positions-api:wbtc", name: "WBTC (Wrapped BTC)", pct: 100, risk: "medium" },
    ]);
    expect(result.metadata).toMatchObject({
      redemption: {
        capacityEur: expect.closeTo(126.26, 6),
        capacityValueBasis: "gross-input",
        executionChain: "ethereum",
        capacityUsd: expect.closeTo(151.512, 6),
        eurUsdReference: 1.2,
        eurUsdReferenceSource: DEURO,
        capacityKind: "live-direct-bounded",
        freshnessKind: "same-run-onchain",
        routeStatus: "unknown",
        routeStatusSource: "static-config",
        sourceUrls: expect.arrayContaining(["https://docs.deuro.com/smart-contracts"]),
        bridgeInventories: expect.arrayContaining([
          expect.objectContaining({ label: "EURS", inventoryRaw: "51", inventoryEur: 0.51 }),
          expect.objectContaining({ label: "EURC", inventoryRaw: "100250000", inventoryEur: 100.25 }),
        ]),
        // R1: this payload prices no bridge output token, so the observed
        // basket value is withheld instead of reusing the EUR/USD expectation
        // as both the observed and expected unit value.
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

  it("values the basket from member market prices when every output token is priced", async () => {
    const { result } = await runBridgeBasket({ prices: { ...BASE_PRICES, ...memberPricesWith() } });

    expect(result.metadata?.redemption).toMatchObject({
      capacityEur: expect.closeTo(126.26, 6),
      capacityUsd: expect.closeTo(151.512, 6),
      eurUsdReference: 1.2,
      outputValuation: {
        unitValueUsd: expect.closeTo(1.2, 10),
        expectedUnitValueUsd: 1.2,
        basketWeights: expect.arrayContaining([
          { assetId: "asset:eura", weight: expect.closeTo(5 / 126.26, 8) },
        ]),
      },
    });
    expect(result.metadata?.redemption).not.toHaveProperty("outputValuationUnavailableReason");
  });

  it("reduces the observed basket value when a member trades below its EUR expectation", async () => {
    const euraUsd = 0.96;
    const { result } = await runBridgeBasket({
      prices: { ...BASE_PRICES, ...memberPricesWith({ [EURA_TOKEN]: euraUsd }) },
    });

    const valuation = result.metadata?.redemption?.outputValuation;
    const euraWeight = 5 / 126.26;
    expect(valuation?.expectedUnitValueUsd).toBe(1.2);
    expect(valuation?.unitValueUsd).toBeCloseTo(euraWeight * euraUsd + (1 - euraWeight) * 1.2, 10);
    expect(valuation!.unitValueUsd).toBeLessThan(1.2);
    // Capacity follows the market value of the measured inventory rather than
    // its nominal EUR face amount.
    expect(result.metadata?.redemption?.capacityUsd).toBeCloseTo((126.26 - 5) * 1.2 + 5 * euraUsd, 6);
  });

  it.each([
    ["missing", undefined],
    ["stale", BRIDGE_NOW - LIVE_RESERVE_FRESHNESS_SEC - 1],
    ["future", BRIDGE_NOW + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC + 1],
  ] as const)("withholds output valuation for a %s weighted member clock", async (_name, timestamp) => {
    const prices: NonNullable<BridgeBasketOptions["prices"]> = { ...BASE_PRICES, ...memberPricesWith() };
    prices[EURA_TOKEN] = { ...prices[EURA_TOKEN], timestamp };
    const { result } = await runBridgeBasket({ prices });
    expect(result.metadata?.redemption).not.toHaveProperty("outputValuation");
    expect(result.metadata?.redemption?.outputValuationUnavailableReason).toBe("output-price-freshness");
    const admitted = readRedemptionBackstopLiveMetadata("deuro-deuro", liveSnapshot("deuro-deuro", result.metadata, {
      fetchedAt: BRIDGE_NOW,
      warnings: result.warnings ?? [],
      warningCount: result.warnings?.length ?? 0,
    }), BRIDGE_NOW);
    expect(admitted.v9OutputValuation).toBeNull();
  });

  it("normalizes milliseconds and dates the admitted valuation to its oldest contributor", async () => {
    const prices: NonNullable<BridgeBasketOptions["prices"]> = { ...BASE_PRICES, ...memberPricesWith() };
    prices[DEURO] = { ...prices[DEURO], timestamp: BRIDGE_NOW * 1000 };
    prices[EURA_TOKEN] = { ...prices[EURA_TOKEN], timestamp: (BRIDGE_NOW - 120) * 1000 };
    const { result } = await runBridgeBasket({ prices });
    expect(result.metadata?.redemption?.outputValuation?.observedAt).toBe(BRIDGE_NOW - 120);
    const admitted = readRedemptionBackstopLiveMetadata("deuro-deuro", liveSnapshot("deuro-deuro", result.metadata, {
      fetchedAt: BRIDGE_NOW,
      warnings: result.warnings ?? [],
      warningCount: result.warnings?.length ?? 0,
    }), BRIDGE_NOW);
    expect(admitted).toMatchObject({ executionChain: "ethereum", capacityValueBasis: "valued-output",
      v9OutputValuation: { observedAt: BRIDGE_NOW - 120, sourceId: expect.stringContaining(DEURO) } });
  });

  it.each([undefined, BRIDGE_NOW - LIVE_RESERVE_FRESHNESS_SEC - 1, BRIDGE_NOW + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC + 1])("requires a qualified FX reference clock (%s)", async (timestamp) => {
    const prices: NonNullable<BridgeBasketOptions["prices"]> = { ...BASE_PRICES, ...memberPricesWith() };
    prices[DEURO] = { ...prices[DEURO], timestamp };
    const { result } = await runBridgeBasket({ prices });
    expect(result.metadata?.redemption).not.toHaveProperty("outputValuation");
    expect(result.metadata?.redemption?.outputValuationUnavailableReason).toBe("output-price-freshness");
  });

  it("retains a zero-inventory bridge identity without requiring its unused quote", async () => {
    const prices: NonNullable<BridgeBasketOptions["prices"]> = { ...BASE_PRICES, ...memberPricesWith() };
    delete prices[EURA_TOKEN];
    const { result } = await runBridgeBasket({ inventories: { [EURA_TOKEN]: 0n }, prices });
    expect(result.metadata?.redemption?.outputValuation).toMatchObject({ observedAt: BRIDGE_NOW, unitValueUsd: expect.closeTo(1.2, 10) });
    const weights = result.metadata?.redemption?.outputValuation?.basketWeights;
    expect(weights).toHaveLength(BRIDGE_INVENTORY.length);
    expect(weights).toContainEqual({ assetId: "asset:eura", weight: 0 });
  });

  it("withholds the whole redemption block when one bridge inventory read fails", async () => {
    const { result } = await runBridgeBasket({ failedInventoryLabel: "EURS" });

    expect(result.metadata?.redemption).toBeUndefined();
  });

  it("withholds the whole redemption block on an underlying identity mismatch", async () => {
    const { result } = await runBridgeBasket({ mismatchedUnderlyingLabel: "EURS" });

    expect(result.metadata?.redemption).toBeUndefined();
  });

  it("publishes zero capacity without asserting the route open", async () => {
    const emptyInventories = Object.fromEntries(BRIDGE_INVENTORY.map((bridge) => [bridge.token, 0n]));
    const { result } = await runBridgeBasket({ inventories: emptyInventories });

    expect(result.metadata?.redemption).not.toHaveProperty("basketWeights");
    expect(result.metadata?.redemption).toMatchObject({
      capacityUsd: 0,
      capacityEur: 0,
      routeStatus: "unknown",
      routeStatusSource: "static-config",
    });
  });

  it("fails the attempt when an active collateral price row disappears instead of publishing a partial mix", async () => {
    await expect(runBridgeBasket({ prices: { [DEURO]: { price: { usd: 1.2, eur: 1 } } } }))
      .rejects.toThrow("missing USD price");
  });
});

describe("collateral positions liability admission through fetch and validation", () => {
  const now = 1_780_000_000;
  type Position = Parameters<typeof adaptCollateralPositions>[0][string]["positions"][number];
  const debtPosition: Position = {
    collateralBalance: "1000000",
    principal: "900000000000000000",
    interest: "100000000000000000",
    deuro: DEURO,
    deuroDecimals: 18,
  };

  async function runLiabilities(
    position: Position,
    debtTimestamp: number | undefined,
    collateralDecimals = 6,
  ) {
    const network = bridgeBasketNetwork();
    network.json = {
      [POSITIONS_URL]: {
        collateral: {
          address: WBTC_ADDRESS,
          name: "Wrapped BTC",
          symbol: "WBTC",
          decimals: collateralDecimals,
          positions: [
            { ...debtPosition, collateralBalance: (10n ** BigInt(collateralDecimals)).toString() },
            { ...position, collateralBalance: (10n ** BigInt(collateralDecimals)).toString() },
          ],
        },
      },
      [PRICES_URL]: {
        [WBTC_ADDRESS]: { price: { usd: 1.2 }, timestamp: now },
        [DEURO]: { price: { usd: 1.2, eur: 1 }, timestamp: debtTimestamp },
      },
    };
    return runAdapter("collateral-positions-api", "deuro-deuro", { network, nowSec: now });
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
  ] satisfies Array<[string, Partial<Position>, boolean]>)("withholds an incomplete denominator: %s", async (_name, patch, unparseable) => {
    const { result, report } = await runLiabilities({ ...debtPosition, ...patch }, now);
    expect(report.valid).toBe(true);
    expect(result.metadata).toMatchObject({ totalReserveUsd: 2.4, mintedCoverageComplete: false, sourceTimestamp: now });
    expect(result.metadata?.totalLiabilitiesUsd).toBeUndefined();
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.slices).toEqual([{ sourceKey: "collateral-positions-api:wbtc", name: "WBTC (Wrapped BTC)", pct: 100, risk: "medium" }]);
    expect(result.warnings).toContainEqual(expect.objectContaining({ code: "liability-coverage-incomplete", effect: "degraded" }));
    const unparseableWarning = expect.objectContaining({ code: "unparseable-minted-balance", effect: "degraded" });
    if (unparseable) {
      expect(result.warnings).toContainEqual(unparseableWarning);
    } else {
      expect(result.warnings).not.toContainEqual(unparseableWarning);
    }
  });

  it("values dEURO debt as principal plus accrued interest", async () => {
    const { result } = await runLiabilities(
      { ...debtPosition, principal: "2000000000000000000", interest: "500000000000000000" },
      now,
    );
    expect(result.metadata?.mintedCoverageComplete).toBe(true);
    expect(result.metadata?.totalLiabilitiesUsd).toBeCloseTo(4.2, 12);
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(2.4 / 4.2, 12);
    expect(result.warnings ?? []).not.toContainEqual(expect.objectContaining({ code: "unparseable-minted-balance" }));
  });

  it("never borrows 18-decimal collateral units for missing debt units", async () => {
    const { result } = await runLiabilities({ ...debtPosition, deuroDecimals: undefined }, now, 18);
    expect(result.metadata?.mintedCoverageComplete).toBe(false);
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
  });

  it.each([
    ["missing", undefined, false],
    ["stale", now - LIVE_RESERVE_FRESHNESS_SEC - 1, false],
    ["future", now + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC + 1, false],
    ["age boundary", now - LIVE_RESERVE_FRESHNESS_SEC, true],
    ["future skew boundary", now + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC, true],
    ["fresh milliseconds", now * 1000, true],
  ] as const)("qualifies the debt quote independently: %s", async (_name, timestamp, eligible) => {
    const { result, report } = await runLiabilities(debtPosition, timestamp);
    expect(report.valid).toBe(true);
    expect(result.metadata).toMatchObject({
      totalReserveUsd: 2.4,
      mintedCoverageComplete: true,
      debtPricesFresh: eligible,
      sourceTimestamp: now,
      freshnessMode: "verified",
    });
    expect(result.slices).toEqual([{ sourceKey: "collateral-positions-api:wbtc", name: "WBTC (Wrapped BTC)", pct: 100, risk: "medium" }]);
    if (eligible) {
      expect(result.metadata).toMatchObject({ totalLiabilitiesUsd: 2.4, collateralizationRatio: 1 });
      expect(result.warnings ?? []).not.toContainEqual(expect.objectContaining({ code: "liability-price-freshness" }));
    } else {
      expect(result.metadata?.totalLiabilitiesUsd).toBeUndefined();
      expect(result.metadata?.collateralizationRatio).toBeUndefined();
      expect(result.warnings).toContainEqual(expect.objectContaining({ code: "liability-price-freshness", effect: "degraded" }));
    }
  });

  it("retains a complete ratio for explicit zero debt without requiring an unused quote", async () => {
    const { result } = await runLiabilities({ ...debtPosition, principal: "0", interest: "0", deuro: undefined }, now);
    expect(result.metadata).toMatchObject({ totalLiabilitiesUsd: 1.2, collateralizationRatio: 2, mintedCoverageComplete: true });
  });

  it.each(["closed", "denied"] as const)("excludes %s positions from both sides", async (flag) => {
    const { result } = await runLiabilities({ collateralBalance: "1000000", [flag]: true }, now);
    expect(result.metadata).toMatchObject({ totalReserveUsd: 1.2, totalLiabilitiesUsd: 1.2, collateralizationRatio: 1 });
  });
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
        usdc: { address: "0xusdc", name: "USD Coin", symbol: "USDC", decimals: 6, positions: [{ collateralBalance: "100000000" }] },
      },
      [PRICES_URL]: { ...BASE_PRICES, [WBTC_ADDRESS]: { price: { usd }, timestamp: BRIDGE_NOW }, "0xusdc": { price: { usd: 1 }, timestamp: BRIDGE_NOW } },
    };
    await expect(runAdapter("collateral-positions-api", "deuro-deuro", { network, nowSec: BRIDGE_NOW })).rejects.toThrow();
  });

  it.each(["zero", "closed", "denied"] as const)("keeps an explicitly %s constituent out of the active book", (state) => {
    const details = {
      ...POSITIONS_PAYLOAD,
      ignored: {
        address: "0xignored", name: "Ignored", symbol: "DAI", decimals: 18,
        positions: [{ collateralBalance: state === "zero" ? "0" : "unreadable", ...(state !== "zero" ? { [state]: true } : {}) }],
      },
    };
    const result = adaptCollateralPositions(details, BASE_PRICES, 0, null, {}, BRIDGE_NOW);
    expect(result.metadata?.totalReserveUsd).toBe(100_000);
    expect(result.slices).toEqual([{ sourceKey: "collateral-positions-api:wbtc", name: "WBTC (Wrapped BTC)", pct: 100, risk: "medium" }]);
  });
});
