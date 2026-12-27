import { URL } from "node:url";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { describe, it, expect, vi } from "vitest";
import { mockD1Strict } from "@shared/test-utils/mock-d1";
import { DASHBOARD_SOURCE_MAX_AGE_SEC } from "@shared/types/live-reserve-adapter-policy";
import {
  resolveBaseSymbol,
  bucketForAsset,
  adaptFirmMarkets,
  dolaGrossClaimsBasis,
  fetchDolaInverseReserves,
  listUnexpectedDolaAssets,
  type FirmMarket,
} from "../dola-inverse";
import { RedemptionHoldBlockedError } from "../types";
import {
  addressWord,
  expectAdapterWarning,
  expectedSlice,
  expectValidAdapterOutput,
  installAdapterNetwork,
  runAdapter,
  runAdapterWithFakeTimers,
} from "./reserve-adapter.test-support";

type FirmMarketsCapture = Parameters<typeof adaptFirmMarkets>[0];
type FirmLedgerCapture = Omit<FirmMarketsCapture, "markets"> & {
  _evidence: { grossClaimsDola: number; frontierBadDebtDola: number };
  markets: (FirmMarket & { dolaLiquidity: number })[];
};
const firmMarketsCapture = readGzipJsonFixture<FirmMarketsCapture>(new URL("./fixtures/dola-fixed-markets-2026-09-29.json.gz", import.meta.url));
const firmLedgerCapture = readGzipJsonFixture<FirmLedgerCapture>(new URL("./fixtures/dola-firm-ledger-2026-10-17.json.gz", import.meta.url));

function makeMarket(symbol: string, totalDebt = 1_000_000): FirmMarket {
  return { name: `${symbol} Market`, underlying: { symbol }, totalDebt, dolaLiquidity: 0, borrowPaused: false };
}

const expectValidDola = (result: Parameters<typeof expectValidAdapterOutput>[1]) => expectValidAdapterOutput("dola-inverse", result);
const firm = (...markets: FirmMarket[]) => ({ markets, timestamp: 1000 });
const bySource = <T extends { sourceKey?: string }>(result: { slices: T[] }, key: string) =>
  result.slices.find((row) => row.sourceKey === `dola-inverse:${key}`);

const PSM_ADDRESS = "0x1d02f2841afa3cc20435a8c804c24deac5f30dfa";
const FED_ADDRESS = "0x67fc21332d24fc5250a3b7fc988191ad7f38f9cc";
const SUSDS_ADDRESS = "0xa3931d71877c0e7a3148cb7eb4463524fec27fbd";
const USDS_ADDRESS = "0xdc035d45d973e3ec169d2276ddab16f1e407384f";
const DOLA_ADDRESS = "0x865377367054516e17014ccded1e7d814edc9ce4";
const VAULT_SELECTOR = "0xfbfa77cf";
const COLLATERAL_SELECTOR = "0xd8dfeb45";
const DOLA_SELECTOR = "0x92c592d0";
const FED_SELECTOR = "0x53d06f94";
const SUPPLY_SELECTOR = "0x047fc9aa";
const SELL_FEE_BPS_SELECTOR = "0x23cbe1f3";
const MAX_WITHDRAW_DATA = `0xce96cb77${PSM_ADDRESS.slice(2).padStart(64, "0")}`;
const DOLA_ENDPOINT = "https://www.inverse.finance/api/f2/fixed-markets";
const REPAYMENTS_ENDPOINT = "https://www.inverse.finance/api/transparency/repayments-v2?v=3";
const DOLA_LIVE_CONFIG = {
  adapter: "dola-inverse",
  version: 1,
  semantics: "collateral-mix",
  inputs: { primary: { kind: "http-json", url: DOLA_ENDPOINT } },
} as never;

function dolaNetwork(options: {
  vault?: string | null;
  collateral?: string | null;
  dola?: string | null;
  fed?: string | null;
  supply?: bigint | null;
  maxWithdraw?: bigint | null;
  sellFeeBps?: bigint | null;
  repayments?: unknown;
  markets?: FirmMarket[];
  firm?: unknown;
  marketRpc?: Record<string, bigint | null>;
} = {}) {
  // Destructuring defaults apply only to `undefined`, so an explicit `null` still models a failed read.
  const {
    vault = addressWord(SUSDS_ADDRESS), collateral = addressWord(USDS_ADDRESS), dola = addressWord(DOLA_ADDRESS), fed = addressWord(FED_ADDRESS),
    sellFeeBps = 20n, maxWithdraw = 0n, supply = 0n,
  } = options;
  return installAdapterNetwork({
    chains: { ethereum: "https://rpc.example" },
    json: {
      [DOLA_ENDPOINT]: options.firm ?? { markets: options.markets ?? [makeMarket("wstETH", 1_000_000)], timestamp: 1_776_330_494 },
      [REPAYMENTS_ENDPOINT]: options.repayments ?? {
        timestamp: 1_776_330_494,
        lastBlock: 23_000_000,
        badDebts: { DOLA: { frontierBadDebtBalance: 100_000 } },
      },
    },
    rpc: {
      [`${PSM_ADDRESS}:${VAULT_SELECTOR}`]: vault, [`${PSM_ADDRESS}:${COLLATERAL_SELECTOR}`]: collateral,
      [`${PSM_ADDRESS}:${DOLA_SELECTOR}`]: dola, [`${PSM_ADDRESS}:${FED_SELECTOR}`]: fed,
      [`${PSM_ADDRESS}:${SELL_FEE_BPS_SELECTOR}`]: sellFeeBps, [`${SUSDS_ADDRESS}:${MAX_WITHDRAW_DATA}`]: maxWithdraw,
      [`${PSM_ADDRESS}:${SUPPLY_SELECTOR}`]: supply, ...options.marketRpc,
    },
  });
}

async function runDola(options: Parameters<typeof dolaNetwork>[0] = {}, db?: D1Database, nowSec = 1_776_330_494) {
  const network = dolaNetwork(options);
  const result = await fetchDolaInverseReserves(
    { id: "dola-inverse-finance" } as never,
    DOLA_LIVE_CONFIG,
    new AbortController().signal,
    { chainRpcs: network.chainRpcs, nowSec, db },
  );
  return { result, network };
}

/** Stablecoins-cache D1 fixture keyed the way the registry publishes DOLA. */
function dolaCacheDb(circulating: number, price: number | null = 1, updatedAt = 1_776_330_494 - 600) {
  return mockD1Strict([{
    match: "SELECT value, updated_at FROM cache WHERE key = ?",
    matchBinds: ["stablecoins"],
    rows: [{
      key: "stablecoins",
      value: JSON.stringify({
        peggedAssets: [{ id: "dola-inverse-finance", symbol: "DOLA", price, circulating: { peggedUSD: circulating } }],
      }),
      updated_at: updatedAt,
    }],
  }]);
}

describe("resolveBaseSymbol", () => {
  it.each([
    ["yv-DOLA-sUSDe", "sUSDe"],
    ["yv-sDOLA-scrvUSD", "scrvUSD"],
    ["yv-reUSD-sDOLA", "reUSD"],
    ["yv-WETH", "WETH"],
    ["DOLA-sUSDe clp", "sUSDe"],
    ["DOLA-wstUSR lp", "wstUSR"],
    ["sDOLA-scrvUSD clp", "scrvUSD"],
    ["reUSD-sDOLA clp", "reUSD"],
    ["yv-DOLA-FraxPyUSD lp", "FraxPyUSD lp"],
    ["WBTC", "WBTC"],
    ["INV", "INV"],
  ])("resolves %s to %s", (symbol, expected) => {
    expect(resolveBaseSymbol(makeMarket(symbol))).toBe(expected);
  });
});

describe("bucketForAsset", () => {
  it("classifies stablecoin assets", () => {
    for (const asset of ["sUSDe", "sSwanUSD", "DAI", "USDC", "PYUSD", "USR", "DOLA-FRAXBP"]) {
      expect(bucketForAsset(asset)).toBe("stablecoin");
    }
  });

  it("buckets reviewed Ethena Pendle PT maturities as stablecoin collateral and no other PT", () => {
    for (const asset of ["PT-USDe-28FEB27", "PT-sUSDe-27MAR25"]) expect(bucketForAsset(asset)).toBe("stablecoin");
    for (const asset of ["PT-sDAI-27MAR25", "PT-USDe-28FEB2027", "PT-USDe-8FEB27", "PT-USDe2-28FEB27", "xPT-USDe-28FEB27", "PT-USDe-28feb27"]) {
      expect(bucketForAsset(asset)).toBe("other");
    }
  });

  it("classifies unknown assets as other", () => {
    expect(bucketForAsset("UNKNOWN_TOKEN")).toBe("other");
  });
});

describe("adaptFirmMarkets", () => {
  it("links Pendle PT debt to its Ethena underlying while keeping the PT identity and refusing unreviewed PTs", () => {
    const payload = firm(
      makeMarket("PT-USDe-28FEB27", 60), makeMarket("PT-sUSDe-31DEC26", 20), makeMarket("PT-sDAI-27MAR25", 20),
    );
    const result = adaptFirmMarkets(payload, 100);
    expect(result.slices).toEqual([
      expect.objectContaining(expectedSlice("dola-inverse:pt-usde-28feb27", "PT-USDe-28FEB27 collateral (Pendle principal token)", 60, "high", "usde-ethena", "collateral")),
      expect.objectContaining(expectedSlice("dola-inverse:pt-susde-31dec26", "PT-sUSDe-31DEC26 collateral (Pendle principal token)", 20, "high", "susde-ethena", "collateral")),
      expect.objectContaining(expectedSlice("dola-inverse:other", "Other collateral", 20, "high")),
    ]);
    expect(result.slices.find((row) => row.name === "Other stablecoin collateral")).toBeUndefined();
    expect(result.metadata?.unknownExposurePct).toBe(20);
    expect(listUnexpectedDolaAssets(payload)).toEqual(["PT-sDAI-27MAR25"]);
  });

  it("maps identified staking-vault collateral while preserving unknown collateral", () => {
    const payload = { markets: [makeMarket("ysyBOLD", 40), makeMarket("sSwanUSD", 40), makeMarket("UNKNOWN", 20)], timestamp: 1_776_330_494 };
    const result = adaptFirmMarkets(payload, 100);
    expect(result.slices).toContainEqual(expectedSlice("dola-inverse:ysybold", "ysyBOLD collateral", 40, "medium", "ybold-yearn", "collateral"));
    expect(result.slices).toContainEqual(expectedSlice("dola-inverse:sswanusd", "sSwanUSD collateral", 40, "high", "swanusd-swan", "collateral"));
    expect(result.metadata?.unknownExposurePct).toBe(20);
    expect(listUnexpectedDolaAssets(payload)).toEqual(["UNKNOWN"]);
  });

  it("recognizes sinvUSD without treating its governance backing as generic stable collateral", () => {
    const payload = { markets: [makeMarket("sinvUSD", 80), makeMarket("UNKNOWN", 20)], timestamp: 1_776_330_494 };
    const result = adaptFirmMarkets(payload, 100);
    expect(result.slices).toContainEqual(expectedSlice("dola-inverse:sinvusd", "sinvUSD collateral (sINV-backed stablecoin vault)", 80, "high"));
    expect(result.metadata?.unknownExposurePct).toBe(20);
    expect(listUnexpectedDolaAssets(payload)).toEqual(["UNKNOWN"]);
  });

  it("produces correct bucket slices from mixed collateral", () => {
    const result = adaptFirmMarkets(firm(makeMarket("wstETH", 5_000_000), makeMarket("sUSDe", 3_000_000), makeMarket("WBTC", 2_000_000)));

    expect(result.slices).toHaveLength(3);
    const ethSlice = result.slices.find((s) => s.name.includes("ETH"));
    const stableSlice = result.slices.find((s) => s.name === "sUSDe collateral");
    const btcSlice = result.slices.find((s) => s.name.includes("BTC"));
    expect(ethSlice?.pct).toBe(50);
    expect(stableSlice).toMatchObject({ pct: 30, coinId: "susde-ethena", depType: "collateral" });
    expect(btcSlice?.pct).toBe(20);
  });

  it("keeps issuer-captured LP debt unlinked and links only direct sUSDe and DAI debt", () => {
    const result = adaptFirmMarkets(firmMarketsCapture, 108_602_244.0893683);
    expect(result.slices.filter((slice) => slice.coinId)).toEqual([
      expect.objectContaining({ sourceKey: "dola-inverse:susde", pct: expect.closeTo(0.3892390098568767, 8), coinId: "susde-ethena", depType: "collateral" }),
      // Direct DAI debt is real but sub-display-precision; positive dust is no longer rounded away.
      expect.objectContaining({ sourceKey: "dola-inverse:dai", pct: expect.closeTo(0.000024153914629103883, 10), coinId: "dai-makerdao", depType: "collateral" }),
    ]);
    const lpSlices = result.slices.filter((slice) => slice.sourceKey?.startsWith("dola-inverse:lp:"));
    expect(lpSlices).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKey: "dola-inverse:lp:dola-susde", pct: expect.closeTo(51.5672367659998, 8) }),
      expect.objectContaining({ sourceKey: "dola-inverse:lp:dola-susds", pct: expect.closeTo(5.71517112483883, 8) }),
      expect.objectContaining({ sourceKey: "dola-inverse:lp:sdola-scrvusd", pct: expect.closeTo(4.207119603925258, 8) }),
      expect.objectContaining({ sourceKey: "dola-inverse:lp:reusd-sdola", pct: expect.closeTo(2.7439580080233763, 8) }),
    ]));
    // Positive sub-display-precision LP debt stays visible instead of rounding to zero.
    expect(lpSlices.filter((slice) => slice.pct < 1e-6)).toHaveLength(2);
    for (const slice of lpSlices) {
      expect(slice.coinId).toBeUndefined();
      expect(slice.depType).toBeUndefined();
    }
    expect(result.metadata?.unknownExposurePct).toBeGreaterThan(98);
  });

  it("nets the complete pinned FiRM idle inventory from both claims and the denominator without reserve credit", () => {
    const gross = firmLedgerCapture._evidence.grossClaimsDola;
    const frontier = firmLedgerCapture._evidence.frontierBadDebtDola;
    const result = adaptFirmMarkets(firmLedgerCapture, gross, frontier);
    const debt = firmLedgerCapture.markets.reduce((sum, market) => sum + market.totalDebt, 0);
    const idle = firmLedgerCapture.markets.reduce((sum, market) => sum + market.dolaLiquidity, 0);
    const net = gross - idle;
    const residual = net - debt - frontier;
    expect(idle).toBeCloseTo(38_462_480.39385918, 6);
    expect(result.metadata).toMatchObject({
      inventoryComplete: true, inventoryReconciled: true,
      totalDebtDola: debt, grossClaimsDola: gross, firmIdleDola: idle,
      nettedOwnDola: idle, netClaimsDola: net,
      unclassifiedResidualUsd: residual, frontierBadDebtUsd: frontier,
    });
    expect(debt + frontier + residual + idle).toBeCloseTo(gross, 6);
    expect(residual).toBeCloseTo(537_392.03701814, 6);
    expect(bySource(result, "unattributed")).toMatchObject({
      name: "Unresolved issuance and backing reconciliation residual", pct: expect.closeTo(0.720406785876396, 8),
      unclassifiedResidual: true, residualReason: "insufficient-evidence",
    });
    expect(bySource(result, "lp:dola-susde")?.pct).toBeCloseTo(71.39872033224877, 8);
    expect(result.slices.some(row => /idle|non-FiRM/i.test(row.name))).toBe(false);
    expect(result.slices.reduce((sum, row) => sum + row.pct, 0)).toBeCloseTo(100, 1);
    expect(result.metadata).not.toHaveProperty("totalReserveUsd");
  });

  it.each([undefined, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    "withholds inventory netting for an unreadable market balance (%s)", (dolaLiquidity) => {
      const result = adaptFirmMarkets(firm({ ...makeMarket("wstETH", 60), dolaLiquidity }), 100);
      expect(result.metadata?.firmIdleDola).toBeNull();
      expect(result.metadata?.nettedOwnDola).toBe(0);
      expect(result.metadata?.netClaimsDola).toBe(100);
      expect(result.metadata?.unclassifiedResidualUsd).toBe(40);
    },
  );

  it("does not clamp excessive inventory into a favorable net denominator", () => {
    const result = adaptFirmMarkets(firm({ ...makeMarket("wstETH", 60), dolaLiquidity: 41 }), 100);
    expect(result.metadata?.inventoryReconciled).toBe(false);
    expect(result.metadata?.nettedOwnDola).toBe(0);
    expect(result.metadata?.unclassifiedResidualUsd).toBe(40);
  });

  it.each([
    ["provider-gross-issuance", 100, false, 40],
    ["provider-net-of-firm-idle", 100, true, 40],
    ["provider-net-of-firm-idle", 50, false, 0],
  ] as const)("reconciles %s claims of %s against debt without double-netting FiRM idle", (basis, gross, reconciled, residual) => {
    const result = adaptFirmMarkets(firm({ ...makeMarket("wstETH", 60), dolaLiquidity: 79 }), gross, null, basis);
    expect(result.metadata).toMatchObject({
      grossClaimsBasis: basis, inventoryReconciled: reconciled, nettedOwnDola: 0,
      netClaimsDola: gross, unclassifiedResidualUsd: residual,
    });
  });

  it("switches to the provider-net basis only for supply observed at the reviewed perimeter cutover", () => {
    const cutover = Date.parse("2026-11-30T12:00:00Z") / 1000;
    expect(dolaGrossClaimsBasis(cutover - 1)).toBe("provider-gross-issuance");
    expect(dolaGrossClaimsBasis(cutover)).toBe("provider-net-of-firm-idle");
    expect(dolaGrossClaimsBasis(null)).toBe("provider-gross-issuance");
  });

  it("does not turn LP symbols or Yearn LP wrappers into direct stablecoin claims", () => {
    const result = adaptFirmMarkets(firm(
      makeMarket("reUSD-sDOLA clp", 150), makeMarket("yv-reUSD-sDOLA", 50), makeMarket("sDOLA-scrvUSD clp", 200), makeMarket("reUSD", 100),
      { ...makeMarket("sSwanUSD", 100), underlying: { symbol: "sSwanUSD", isLP: true } },
    ), 600);
    expect(result.slices.filter((slice) => slice.coinId)).toEqual([
      expect.objectContaining({ coinId: "reusd-resupply", pct: expect.closeTo(100 / 6, 8) }),
    ]);
    expect(result.metadata?.unknownExposurePct).toBeCloseTo(500 / 600 * 100);
  });

  it("keeps unresolved issuance in unknown exposure rather than normalizing it away", () => {
    const result = adaptFirmMarkets(firm(makeMarket("wstETH", 60)), 100);
    expect(result.metadata?.unknownExposurePct).toBe(40);
    expect(result.metadata?.frontierBadDebtUsd).toBeNull();
    expect(bySource(result, "unattributed")?.pct).toBe(40);
    expect(bySource(result, "frontier-bad-debt")).toBeUndefined();
  });

  it("splits only measured Frontier bad debt against the same supply denominator", () => {
    const result = adaptFirmMarkets(firm(makeMarket("wstETH", 60)), 100, 7);
    expect(bySource(result, "frontier-bad-debt")).toMatchObject({
      pct: expect.closeTo(7, 8), risk: "very-high", assetClass: "private-credit",
    });
    expect(bySource(result, "unattributed")).toMatchObject({ unclassifiedResidual: true, residualReason: "insufficient-evidence" });
    expect(bySource(result, "unattributed")?.pct).toBe(33);
    expect(result.metadata?.unknownExposurePct).toBe(33);
    expect(result.metadata?.unclassifiedResidualDisposition).toBe("insufficient-evidence");
  });

  it.each([null, -1, Number.NaN, Number.POSITIVE_INFINITY, 41])(
    "keeps the whole unresolved tail unknown for an invalid or unreconciled debt balance (%s)",
    (balance) => {
      const result = adaptFirmMarkets(firm(makeMarket("wstETH", 60)), 100, balance);
      expect(result.metadata?.frontierBadDebtUsd).toBeNull();
      expect(result.metadata?.unknownExposurePct).toBe(40);
      expect(bySource(result, "unattributed")?.pct).toBe(40);
      expect(bySource(result, "frontier-bad-debt")).toBeUndefined();
    },
  );

  it("filters out zero-debt markets", () => {
    const result = adaptFirmMarkets(firm(makeMarket("wstETH", 1_000_000), makeMarket("WBTC", 0)));

    expect(result.slices).toHaveLength(1);
    expect(result.slices[0].name).toContain("ETH");
    expect(result.slices[0].pct).toBe(100);
  });

  it("normalizes millisecond API timestamps before validation", () => {
    const result = adaptFirmMarkets({ markets: [makeMarket("wstETH", 1_000_000)], timestamp: 1_776_330_494_053 });

    expect(result.metadata?.timestamp).toBe(1_776_330_494);
    expect(result.metadata?.sourceTimestamp).toBe(1_776_330_494);
    expect(result.metadata?.freshnessMode).toBe("verified");
    expectValidDola(result);
  });

  it("assigns correct risk levels to each bucket", () => {
    const result = adaptFirmMarkets(firm(...["sUSDe", "wstETH", "WBTC", "INV"].map((symbol) => makeMarket(symbol, 1_000_000))));

    const riskByPrefix: Record<string, string> = {};
    for (const s of result.slices) {
      const prefix = s.name.split(" (")[0];
      riskByPrefix[prefix] = s.risk;
    }
    expect(riskByPrefix["sUSDe collateral"]).toBe("high");
    expect(riskByPrefix["ETH / Liquid staking"]).toBe("low");
    expect(riskByPrefix["BTC"]).toBe("medium");
    expect(riskByPrefix["Governance tokens"]).toBe("very-high");
  });

  it("treats prototype-key symbols as unknown collateral instead of tracked stablecoins", () => {
    const result = adaptFirmMarkets(firm(makeMarket("toString", 1_000_000), makeMarket("sUSDe", 1_000_000)));

    expect(result.slices).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKey: "dola-inverse:susde", name: "sUSDe collateral", pct: 50, risk: "high", coinId: "susde-ethena" }),
      expect.objectContaining(expectedSlice("dola-inverse:other", "Other collateral", 50, "high")),
    ]));
    expect(result.slices.find((slice) => slice.name === "toString collateral")).toBeUndefined();
    expectValidDola(result);
  });
});

describe("fetchDolaInverseReserves PSM redemption telemetry", () => {
  it("converts provider USD circulation to face units before netting idle DOLA", async () => {
    const { result } = await runDola({
      markets: [{ ...makeMarket("wstETH", 1_000_000), dolaLiquidity: 400_000 }],
    }, dolaCacheDb(1_600_000, 0.8));
    expect(result.metadata).toMatchObject({
      supplyUsd: 1_600_000, dolaPriceUsd: 0.8,
      grossClaimsDola: 2_000_000, nettedOwnDola: 400_000,
      netClaimsDola: 1_600_000, unclassifiedResidualUsd: 500_000,
    });
  });

  it("withholds face-unit reconciliation when the cached price is unavailable", async () => {
    const { result } = await runDola({}, dolaCacheDb(1_500_000, null));
    expect(result.metadata?.grossClaimsDola).toBeNull();
    expect(result.metadata?.nettedOwnDola).toBe(0);
    expectAdapterWarning(result, "dola-price-unavailable", "degraded");
  });

  const address = "0xc0086ff652c67f43f00f0f9c69ef6c33640c8ccf";
  const balanceData = `0x70a08231${address.slice(2).padStart(64, "0")}`;

  it("repairs the issuer's invalid-feed zero debt and omitted inventory using both contract reads", async () => {
    const { borrowPaused: _omittedBorrowPaused, ...maskedMarket } = makeMarket("yv-DOLA-USR", 0);
    const { result } = await runDola({
      markets: [{ ...maskedMarket, address, hasNowInvalidFeed: true, dolaLiquidity: undefined }],
      marketRpc: {
        [`${address}:0xfc7b9c18`]: 88_012207824144463745n,
        [`${DOLA_ADDRESS}:${balanceData}`]: 919_458840034266274740n,
      },
    }, dolaCacheDb(1_500_000));
    expect(result.metadata).toMatchObject({ maskedFeedMarkets: 1, repairedFeedMarkets: 1, inventoryComplete: true });
    expect(result.metadata?.totalDebtDola).toBeCloseTo(88.01220782414447);
    expect(result.metadata?.nettedOwnDola).toBeCloseTo(919.4588400342663);
  });

  it("does not treat an unreadable masked feed as zero inventory", async () => {
    const { result } = await runDola({
      markets: [{ ...makeMarket("yv-DOLA-USR", 0), address, hasNowInvalidFeed: true }],
      marketRpc: { [`${address}:0xfc7b9c18`]: null, [`${DOLA_ADDRESS}:${balanceData}`]: 0n },
    }, dolaCacheDb(1_500_000));
    expect(result.metadata).toMatchObject({ repairedFeedMarkets: 0, inventoryComplete: false, nettedOwnDola: 0 });
    expectAdapterWarning(result, "dola-inventory-unreconciled", "degraded");
  });

  it.each([
    [53_760_000, false],
    [49_000_000, true],
  ])("reconciles post-cutover provider-net claims of %s without netting FiRM idle (degraded: %s)", async (circulating, degraded) => {
    const nowSec = Date.parse("2026-12-05T12:13:00Z") / 1000;
    const { result } = await runDola({
      markets: [{ ...makeMarket("wstETH", 50_010_000), dolaLiquidity: 79_040_000 }],
    }, dolaCacheDb(circulating, 1, nowSec - 600), nowSec);
    expect(result.metadata).toMatchObject({
      grossClaimsBasis: "provider-net-of-firm-idle", inventoryReconciled: !degraded,
      nettedOwnDola: 0, netClaimsDola: circulating,
    });
    expect(result.warnings?.some((warning) => warning.code === "dola-inventory-unreconciled" && warning.effect === "degraded"))
      .toBe(degraded);
  });

  it("publishes the measured zero capacity without claiming the route is open", async () => {
    const { result } = await runDola({ supply: 0n, maxWithdraw: 0n });

    expect(result.metadata).toMatchObject({
      psmSupplyRaw: "0",
      psmVaultWithdrawableRaw: "0",
      redemption: {
        capacityUsd: 0, capacityKind: "live-direct", freshnessKind: "same-run-onchain", holderEligibility: "any-holder",
        settlementDelaySec: 0, feeBps: 20,
      },
    });
    expect(result.metadata?.redemption?.routeStatus).toBeUndefined();
    expect(result.metadata?.redemption?.routeStatusSource).toBeUndefined();
    expect(result.metadata?.redemption?.routeStatusReason).toBeUndefined();
    expectValidDola(result);
  });

  it("reports the route open and binds capacity to the lower of supply() and vault maxWithdraw()", async () => {
    const { result } = await runDola({ supply: 5_000n * 10n ** 18n, maxWithdraw: 8_000n * 10n ** 18n });

    expect(result.metadata?.redemption).toMatchObject({
      capacityUsd: 5_000, capacityKind: "live-direct", routeStatus: "open", routeStatusSource: "onchain", feeBps: 20,
    });
    expect(result.metadata?.redemption?.routeStatusReason).toContain("supply()");
    expect(result.metadata?.redemption?.sourceUrls).toContain(
      "https://docs.inverse.finance/inverse-finance/inverse-finance/products/peg-stability-module",
    );
    expectValidDola(result);
  });

  it("binds capacity to the vault leg when the sUSDS vault cannot pay out the full accounted supply", async () => {
    const { result } = await runDola({ supply: 9_000n * 10n ** 18n, maxWithdraw: 1_500n * 10n ** 18n });
    expect(result.metadata?.redemption?.capacityUsd).toBe(1_500);
  });

  it.each([
    ["the PSM vault identity no longer matches sUSDS", { vault: addressWord("0x1111111111111111111111111111111111111111") }],
    ["fed() names a retired PSM Fed generation", { fed: addressWord("0x400510611bcbf9171f0e548f1c3dca7159e60d28") }],
  ])("withholds the whole redemption block when %s", async (_reason, identity) => {
    const { result } = await runDola({ ...identity, supply: 5_000n * 10n ** 18n });

    expect(result.metadata?.redemption).toBeUndefined();
    expect(result.redemptionHoldBlocked).toBe(true);
    expect(result.metadata?.psmSupplyRaw).toBeUndefined();
    expect(result.warnings ?? []).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "dola-psm-unreadable", effect: "info" })]),
    );
    expectValidDola(result);
  });

  it("carries a PSM veto or measured limits through a FiRM outage and partial PSM reads", async () => {
    const firm = { status: 503, body: "" }, supply = 5n * 10n ** 18n;
    await expect(runDola({ firm, fed: addressWord(DOLA_ADDRESS) })).rejects.toBeInstanceOf(RedemptionHoldBlockedError);
    const limits = { capacityUsd: 5, feeBps: 20 };
    await expect(runDola({ firm, supply, maxWithdraw: supply })).rejects.toMatchObject({ limits });
    const { result } = await runDola({ supply, maxWithdraw: null });
    expect(result).toMatchObject({ redemptionHoldLimits: limits });
    expect(result.metadata?.redemption).toBeUndefined();
  });

  it("measures non-FiRM issuance from the fresh stablecoins cache instead of degrading", async () => {
    const { result } = await runDola({}, dolaCacheDb(1_500_000));

    expect(result.warnings ?? []).not.toContainEqual(expect.objectContaining({ code: "dola-supply-unavailable" }));
    expect(result.metadata).toMatchObject({ supplyUsd: 1_500_000 });
    expect(result.slices.find((slice) => slice.sourceKey === "dola-inverse:unattributed")?.pct).toBeCloseTo(26.7, 1);
    expect(result.slices.find((slice) => slice.sourceKey === "dola-inverse:frontier-bad-debt")?.pct).toBeCloseTo(6.7, 1);
    expectValidDola(result);
  });

  it.each([
    { status: 503, body: "" },
    { timestamp: 1_776_330_494, lastBlock: 23_000_000, badDebts: { DOLA: { frontierBadDebtBalance: 500_001 } } },
    { timestamp: 1_776_330_494 - DASHBOARD_SOURCE_MAX_AGE_SEC - 1, lastBlock: 23_000_000, badDebts: { DOLA: { frontierBadDebtBalance: 100_000 } } },
    { timestamp: 1_776_330_495, lastBlock: 23_000_000, badDebts: { DOLA: { frontierBadDebtBalance: 100_000 } } },
    { timestamp: 1_776_330_494, badDebts: { DOLA: { frontierBadDebtBalance: 100_000 } } },
  ])("fails closed to the whole unknown tail for an unusable repayments response %#", async (repayments) => {
    const { result } = await runDola({ repayments }, dolaCacheDb(1_500_000));
    expect(result.metadata?.frontierBadDebtUsd).toBeNull();
    expect(bySource(result, "frontier-bad-debt")).toBeUndefined();
    expect(result.metadata?.unknownExposurePct).toBeCloseTo(100 / 3);
    expect(bySource(result, "unattributed")?.pct).toBeCloseTo(33.3, 1);
    expectAdapterWarning(result, "dola-frontier-bad-debt-unavailable");
  });

  it("withholds the whole redemption block when supply() cannot be read", async () => {
    const { result } = await runDola({ supply: null });

    expect(result.metadata?.redemption).toBeUndefined();
    expect(result.warnings ?? []).toEqual(expect.arrayContaining([expect.objectContaining({ code: "dola-psm-unreadable" })]));
  });

  it("still publishes capacity when the sellFeeBps() read fails", async () => {
    const { result } = await runDola({ supply: 5_000n * 10n ** 18n, maxWithdraw: 5_000n * 10n ** 18n, sellFeeBps: null });

    expect(result.metadata?.redemption).toMatchObject({ capacityUsd: 5_000, routeStatus: "open" });
    expect(result.metadata?.redemption?.feeBps).toBeUndefined();
    expectValidDola(result);
  });

  it("rejects a sellFeeBps() reading outside the contract's own bps denominator", async () => {
    const { result } = await runDola({ supply: 5_000n * 10n ** 18n, maxWithdraw: 5_000n * 10n ** 18n, sellFeeBps: 10_001n });

    expect(result.metadata?.redemption?.feeBps).toBeUndefined();
  });

  it("fails closed when the FiRM payload drops its markets field", async () => {
    const network = installAdapterNetwork({
      chains: { ethereum: "https://rpc.example" },
      json: { [DOLA_ENDPOINT]: { timestamp: 1_776_330_494 } },
      rpc: {
        [`${PSM_ADDRESS}:${VAULT_SELECTOR}`]: addressWord(SUSDS_ADDRESS),
        [`${PSM_ADDRESS}:${COLLATERAL_SELECTOR}`]: addressWord(USDS_ADDRESS),
        [`${PSM_ADDRESS}:${DOLA_SELECTOR}`]: addressWord(DOLA_ADDRESS),
        [`${PSM_ADDRESS}:${FED_SELECTOR}`]: addressWord(FED_ADDRESS),
        [`${PSM_ADDRESS}:${SUPPLY_SELECTOR}`]: 0n,
        [`${PSM_ADDRESS}:${SELL_FEE_BPS_SELECTOR}`]: 20n,
        [`${SUSDS_ADDRESS}:${MAX_WITHDRAW_DATA}`]: 0n,
      },
    });

    await expect(fetchDolaInverseReserves(
      { id: "dola-inverse-finance" } as never,
      DOLA_LIVE_CONFIG,
      new AbortController().signal,
      { chainRpcs: network.chainRpcs, nowSec: 1_776_330_494 },
    )).rejects.toThrow(/markets|findIndex/i);
    const settledRequests = network.requests.length;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(network.requests.length).toBe(settledRequests);
    expect(network.unmatched).toEqual([]);
  });
});

describe("FiRM request budget", () => {
  it("labels a stalled request before the adapter wall and bounds retries", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error("timed out")), ms);
      return controller.signal;
    });
    const network = installAdapterNetwork({ json: {
      [DOLA_ENDPOINT]: (request: Request) => new Promise((_resolve, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason))),
    } });
    try {
      await expect(runAdapterWithFakeTimers(() => runAdapter("dola-inverse", "dola-inverse-finance", { network, signal: AbortSignal.timeout(20_000) }), 25_000))
        .rejects.toThrow(`dola-inverse firm-markets fetch timed out after 16000ms: ${DOLA_ENDPOINT}`);
      expect(network.requests.filter(r => r.url === DOLA_ENDPOINT)).toHaveLength(2);
    } finally { timeout.mockRestore(); }
  });
});
it.each([[makeMarket("wstETH"), makeMarket("USDC")], [makeMarket("MAGIC_TOKEN", 0)]])("ignores known and zero-debt assets %#", (...markets) => {
  expect(listUnexpectedDolaAssets({ markets, timestamp: 1000 })).toEqual([]);
});
