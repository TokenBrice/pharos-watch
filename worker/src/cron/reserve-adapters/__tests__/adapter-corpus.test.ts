/**
 * Corpus replay gate.
 *
 * Every registered adapter either replays a captured or explicitly synthetic
 * payload through the shared harness — proving `validateAdapterOutput` passes
 * and the emitted `freshnessMode` is one the descriptor admits — or carries a
 * reviewed exemption reason. Numeric rows also pin independent composition and
 * telemetry expectations. Each replayed adapter proves that an upstream failure
 * surfaces as an error or a `degraded` warning, not a plausible wrong snapshot.
 */
import { describe, expect, it, vi } from "vitest";
import { LIVE_RESERVE_ADAPTER_DEFINITIONS } from "@shared/lib/live-reserve-adapters";
import { LIVE_RESERVE_ADAPTER_KEYS, type LiveReserveAdapterKey, type LiveReserveWarning } from "@shared/types/live-reserves";
import {
  ALCHEMIX_BASE_MORPHO_MARKET, ALCHEMIX_BASE_MORPHO_STRATEGY, ALCHEMIX_BASE_MYT_CAPTURE, alchemixBaseMytNetwork,
  ALCHEMIX_MYT_CAPTURE, alchemixMytNetwork,
  buildG6FaultRows, CORPUS_BACKLOG as CAPTURE_BACKLOG, CORPUS_CASES as CAPTURE_CASES, CORPUS_NOT_REPLAYABLE,
  createG6CleanBaselineLoader, runG6FaultTargets, THEO_ASSETS, THEO_BLOCK, theoSupportedAssetsRoute, THEO_MINTER, THEO_RPC, THEO_THUSD,
  type G6FaultVector,
} from "./adapter-corpus.test-support";
import { NUMERIC_CORPUS_FIXTURES, SATURN_SUSDAT_EXPECTED, SUPERSTATE_LIQUIDITY_URL, type NumericCorpusFixture } from "./fixtures/numeric-corpus-fixtures";
import {
  BALANCE_SHEET_ENDPOINT, KAVA_LCD_FIXTURES, MEGAUSD_URL, MONOLITH_LENDER_PIN, TOTAL_COLLATERAL_URL, TROVE_MANAGER,
} from "./fixtures/numeric-corpus-fixtures";
import type { AdapterResult } from "../types";
import * as indexProbe from "../../../../../scripts/lib/reserve-index-probe.mjs";
import { LIVE_RESERVE_ADAPTER_FETCHERS } from "..";
import { UNDATED_INDEX_REPORT_CANDIDATE_WARNING_CODE } from "../independent-assurance";
import { LIVE_RESERVE_FRESHNESS_SEC } from "../../../lib/live-reserve-policy";
import { NEWER_UNREVIEWED_REPORT_WARNING_CODE } from "../../../lib/live-reserves/store-shared";
import m0SolanaCapture from "./fixtures/m0-solana-local-2026-10-21.json";
// Keep numeric-contract source ownership explicit alongside registered replay.
import "../custody-inventory";
import "../liquity-v1";
import "../kava-cdp";
import "../frax";
import "../united-por";
import "../superstate-liquidity";
import "../zephyr-scanner";
import "../m0-solana-wrapper";
import "../alchemix-myt";
import "../theo-thusd-redemption";
import {
  adapterFixture,
  evaluateAdapterSnapshotAdmission,
  expectAdapterWarning,
  installAdapterNetwork,
  runAdapter,
  type AdapterNetworkRequest,
  type AdapterRpcValue,
} from "./reserve-adapter.test-support";

interface NumericAdapterCorpusCase extends NumericCorpusFixture {
  expected?: {
    slices: AdapterResult["slices"];
    metadata: Record<string, unknown>;
    warnings: Pick<LiveReserveWarning, "code" | "effect" | "severity">[];
    absentMetadata: readonly string[];
    warningsUndefined?: boolean;
    requestUrls?: readonly string[];
    requestIncludes?: readonly AdapterNetworkRequest[];
    displayUrl?: string;
  };
}

const mytRow = (key: string, name: string, pct: number, risk: "low" | "medium" | "high", coinId: string, digits = 6) =>
  ({ sourceKey: `alchemix-myt:${key}`, name, pct: expect.closeTo(pct, digits), risk, coinId, depType: "collateral" as const });
const kavaRow = (name: string, risk: string, pct: number, extra = {}) => expect.objectContaining({ name, risk, pct: expect.closeTo(pct, 8), ...extra });

const NUMERIC_CORPUS_CASES: Record<string, NumericAdapterCorpusCase> = {
  "saturn-pyusdx": {
    ...NUMERIC_CORPUS_FIXTURES["saturn-pyusdx"],
    expected: {
      slices: [
        expect.objectContaining({ coinId: "pyusd-paypal", depType: "collateral", pct: expect.closeTo(97.46857202855615, 10),
          intermediary: expect.objectContaining({ label: "MoonPay PYUSDx" }) }),
        expect.objectContaining({ coinId: "usdc-circle", depType: "collateral", pct: expect.closeTo(2.531427971443842, 10) }),
      ],
      metadata: { sourceTimestamp: 1797667967, collateralizationRatio: 1, details: { deficitRaw: "0" } },
      warnings: [], absentMetadata: ["redemption"],
    },
  },
  "saturn-susdat": { ...NUMERIC_CORPUS_FIXTURES["saturn-susdat"], expected: SATURN_SUSDAT_EXPECTED },
  "maple-syrup-pool": {
    ...NUMERIC_CORPUS_FIXTURES["maple-syrup-pool"],
    expected: {
      slices: [["loans", 46.41131055], ["rlusd", 26.19332956, "rlusd-ripple"], ["ustb", 14.81472375, "ustb-superstate"],
        ["aave", 11.16596668, "usdc-circle"], ["dex-liquidity", 1.40292818], ["usdc", 0.01174128, "usdc-circle"]].map(([key, pct, coinId]) =>
        expect.objectContaining({ sourceKey: `maple-syrup-pool:${key}`, pct: expect.closeTo(pct as number, 6), ...(coinId ? { coinId } : {}) })),
      metadata: { freshnessMode: "verified", sourceTimestamp: 1798121963, totalReserveUsd: 641515375.52752, unknownExposurePct: expect.closeTo(1.40292818, 6),
        redemption: { capacityUsd: 130.009191, capacityKind: "live-direct" } },
      warnings: [], absentMetadata: [],
    },
  },
  "monetrix-hypercore": {
    ...NUMERIC_CORPUS_FIXTURES["monetrix-hypercore"],
    expected: {
      slices: [
        expect.objectContaining({ sourceKey: "monetrix-hypercore:hedged-position", pct: expect.closeTo(72.85987323, 8), risk: "high" }),
        expect.objectContaining({ sourceKey: "monetrix-hypercore:lent-usdc", pct: expect.closeTo(22.87483098, 8), coinId: "usdc-circle", risk: "medium" }),
        expect.objectContaining({ sourceKey: "monetrix-hypercore:cash-usdc", pct: expect.closeTo(4.26529579, 8), coinId: "usdc-circle", risk: "low" }),
      ],
      metadata: { sourceTimestamp: 1798109483, freshnessMode: "verified", totalReserveUsd: 1841717.189766,
        collateralizationRatio: expect.closeTo(1.0052091, 6), details: { borrowedUsdcRaw: "764558874906" } },
      warnings: [], absentMetadata: ["redemption"],
    },
  },
  "monolith-lender": {
    ...NUMERIC_CORPUS_FIXTURES["monolith-lender"],
    expected: {
      slices: [
        expect.objectContaining({
          sourceKey: `monolith-lender:ethereum:${MONOLITH_LENDER_PIN.collateral}`,
          name: "wstETH collateral (Monolith Lender)",
          pct: expect.closeTo(90.30498446704837, 8),
          risk: "low",
        }),
        expect.objectContaining({
          sourceKey: `monolith-lender:ethereum:${MONOLITH_LENDER_PIN.psmVault}`,
          name: "sUSDS PSM reserve (Monolith Lender)",
          pct: expect.closeTo(9.695015532951636, 8),
          risk: "low",
          coinId: "susds-sky",
          depType: "collateral",
        }),
      ],
      metadata: {
        freshnessMode: "not-applicable",
        supplyTokens: expect.closeTo(420092.200246431, 5),
        totalDebtUsd: expect.closeTo(355887.0069934302, 6),
        collateralizationRatio: expect.closeTo(1.68043314, 8),
        unknownExposurePct: 0,
        redemption: {
          capacityUsd: expect.closeTo(64205.19325300078, 6),
          capacityKind: "live-direct",
          freshnessKind: "same-run-onchain",
          routeStatus: "open",
          routeStatusSource: "onchain",
          holderEligibility: "any-holder",
          feeBps: 0,
          blockNumber: MONOLITH_LENDER_PIN.blockNumber,
          outputAssetKeys: ["usds-sky"],
        },
      },
      warnings: [],
      absentMetadata: ["sourceTimestamp"],
    },
  },
  "m0-solana-wrapper": {
    ...NUMERIC_CORPUS_FIXTURES["m0-solana-wrapper"],
    expected: {
      slices: [{
        sourceKey: "m0-solana-wrapper:m-vault",
        name: expect.any(String),
        pct: 100,
        risk: "low",
        coinId: "m-m0",
        depType: "wrapper",
        assetClass: "stablecoin",
      }],
      metadata: {
        freshnessMode: "not-applicable",
        observedBlock: { chain: "solana", number: m0SolanaCapture.block.slot, timestamp: m0SolanaCapture.block.timestamp },
        totalSupplyRaw: "23939622844939",
        underlyingBalanceRaw: "22255150855475",
        indexedUnderlyingBalanceRaw: "24441457026511",
        underlyingMultiplier: 1.098238209448,
        collateralizationRatio: expect.closeTo(1.0209624932198167, 12),
        unknownExposurePct: 0,
      },
      warnings: [{ code: "m0-local-wrapper-scope", effect: "info", severity: "info" }],
      absentMetadata: ["redemption"],
    },
  },
  "megausd-custody": {
    ...NUMERIC_CORPUS_FIXTURES["megausd-custody"],
    expected: {
      slices: [
        { sourceKey: "megausd-custody:usdc", name: "USDC cash-equivalent reserves", pct: expect.closeTo(99.87667757992814, 8), risk: "low", coinId: "usdc-circle", depType: "collateral" },
        { sourceKey: "megausd-custody:usdtb", name: "USDtb cash-equivalent reserves", pct: expect.closeTo(0.12332242007185923, 8), risk: "low", coinId: "usdtb-ethena", depType: "collateral" },
      ],
      metadata: {
        sourceTimestamp: Math.floor(Date.parse("2026-09-09T15:55:59.000Z") / 1000),
        freshnessMode: "verified",
        totalReserveUsd: expect.closeTo(16_960_291.2657021, 3),
        details: { lastUpdatedAt: "2026-09-09T15:55:59.000Z" },
      },
      warnings: [],
      warningsUndefined: true,
      absentMetadata: ["collateralizationRatio", "supplyUsd"],
      requestUrls: [MEGAUSD_URL],
    },
  },
  // Synthetic same-run RPC and price values retained from liquity-v1.test.ts.
  "liquity-v1": {
    ...NUMERIC_CORPUS_FIXTURES["liquity-v1"],
    expected: {
      slices: [{ sourceKey: "liquity-v1:eth", name: "ETH", pct: 100, risk: "very-low" }],
      metadata: {
        freshnessMode: "not-applicable",
        chain: "ethereum",
        troveManagerAddress: TROVE_MANAGER,
        totalCollateralRaw: "200000000000000000000",
        totalDebtRaw: "150000000000000000000000",
        totalDebtUsd: 150_000,
        totalCollateralUsd: 400_000,
        ethPriceUsd: 2000,
        minimumCollateralRatio: 1.1,
        collateralizationRatio: expect.closeTo(2.667, 2),
        totalCollateralRatio: expect.closeTo(2.667, 2),
        redemption: {
          capacityUsd: 150_000,
          capacityKind: "live-direct-bounded",
          freshnessKind: "same-run-onchain",
          routeStatus: "open",
          routeStatusSource: "onchain",
          holderEligibility: "any-holder",
          settlementDelaySec: 0,
          feeBps: 50,
        },
        details: {
          proofKind: "liquity-v1-system-collateral",
          protocolPriceRaw: "2000000000000000000000",
          mcrRaw: "1100000000000000000",
        },
      },
      warnings: [],
      warningsUndefined: true,
      absentMetadata: ["redemption.routeStatusReason"],
    },
  },
  "kava-cdp": {
    ...NUMERIC_CORPUS_FIXTURES["kava-cdp"],
    expected: {
      // Detailed unit/pricing oracles also remain in the pure Kava suite.
      slices: expect.arrayContaining([
        kavaRow("HBTC", "medium", 80.21670453644832, { sourceKey: "kava-cdp:hbtc" }),
        kavaRow("BTCB", "medium", 7.721250969745951),
        kavaRow("XRPB", "medium", 3.8375869436432217),
        kavaRow("KAVA", "high", 3.807252905946823),
        kavaRow("BNB", "high", 2.9032914244728696),
        kavaRow("BUSD", "low", 1.3526381503986986),
        kavaRow("USDT", "low", 0.161275069344107),
      ]),
      metadata: { freshnessMode: "not-applicable", ratioUnavailableReason: "not-comparable" },
      warnings: [{ code: "collateral-proxy-priced", effect: "info", severity: "info" }],
      absentMetadata: ["totalReserveUsd", "collateralizationRatio"],
      requestUrls: Object.keys(KAVA_LCD_FIXTURES),
      displayUrl: TOTAL_COLLATERAL_URL,
    },
  },
  "frax-balance-sheet": {
    ...NUMERIC_CORPUS_FIXTURES["frax-balance-sheet"],
    expected: {
      slices: expect.arrayContaining([
        expect.objectContaining({ name: "USTB (Superstate tokenized T-bills)", coinId: "ustb-superstate" }),
      ]),
      metadata: {
        sourceTimestamp: 1_775_307_827,
        freshnessMode: "verified",
        totalCollateralUsd: 123_010_191,
        sourceTotalAssetsUsd: 123_010_191,
        assetCount: 5,
      },
      warnings: [],
      warningsUndefined: true,
      absentMetadata: [],
      requestUrls: [BALANCE_SHEET_ENDPOINT],
    },
  },
  "united-por": {
    ...NUMERIC_CORPUS_FIXTURES["united-por"],
    expected: {
      slices: [{
        sourceKey: "united-por:total-reserve",
        name: "Cash, U.S. Treasury bills, and fiat-referenced stablecoins (variable mix)",
        risk: "low",
        pct: 100,
      }],
      metadata: {
        sourceTimestamp: Math.floor(Date.parse("2026-07-09T16:10:01.559Z") / 1000),
        freshnessMode: "verified",
        totalReserveUsd: 1038136298.86,
        supplyUsd: 1030959209.0,
        collateralizationRatio: expect.closeTo(1038136298.86 / 1030959209.0, 9),
        details: { accountName: "United Stables", ripcord: false, freshnessSource: "same-run-render-clock" },
      },
      warnings: [],
      warningsUndefined: true,
      absentMetadata: ["details.ripcordDetails"],
    },
  },
  "superstate-liquidity": {
    ...NUMERIC_CORPUS_FIXTURES["superstate-liquidity"],
    expected: {
      slices: [{
        sourceKey: "chainlink-nav:token:0x43415eb6ff9db7e26a15b704e7a3edce97d31c4e",
        name: "Invesco Short Duration US Government Securities Fund (USTB) shares",
        pct: 100,
        risk: "very-low",
      }],
      metadata: {
        sourceTimestamp: 1_757_000_000,
        freshnessMode: "verified",
        redemption: {
          blockNumber: 23_000_000, sourceTimestamp: 1_757_000_000,
          capacityUsd: 9_310_000,
          capacityKind: "live-direct-bounded",
          freshnessKind: "same-run-onchain",
          routeStatus: "unknown",
          routeStatusSource: "static-config",
        },
      },
      warnings: [expect.objectContaining({ code: "por-supply-chain-omitted", effect: "info" })],
      absentMetadata: [],
      requestIncludes: [{ url: SUPERSTATE_LIQUIDITY_URL, method: "GET" }],
    },
  },
  // Each quantity has paired encodings: all supply encodings must be absent before drift is a dropped datum.
  "zephyr-scanner": {
    ...NUMERIC_CORPUS_FIXTURES["zephyr-scanner"],
    expected: {
      slices: [expect.objectContaining({
        name: "ZEPH protocol reserve",
        pct: 100,
        risk: "high",
        assetClass: "cryptoasset",
        liquidityHorizon: "unknown",
        riskFactors: ["smart-contract", "market", "liquidity", "concentration", "custody"],
      })],
      metadata: {
        sourceTimestamp: 1_710_000_000,
        freshnessMode: "verified",
        reserveHeight: 773_828,
        totalReserveUsd: 1_221_858.9661031931,
        supplyUsd: 385_036.81291444064,
        collateralizationRatio: 3.173356,
        reserveAssetAmount: 3_838_581.0555380915,
        reserveAssetPriceUsd: 0.31831006,
        reserveRatioMovingAverage: 3.218013,
        zsdYieldReserve: 315_747.159842202,
        hardForkVersion: 11,
      },
      warnings: [],
      warningsUndefined: true,
      absentMetadata: [],
    },
  },
  "alchemix-myt": {
    ...CAPTURE_CASES["alchemix-myt"]!,
    expected: {
      slices: [
        mytRow("ethereum:0x688af26bb164fda2c9c87fcb9066e38ef28fc3ef", "InfiniFi siUSD position (Ethereum MYT)", 37.86434309089224, "high", "siusd-infinifi"),
        mytRow("ethereum:0xdfdc17f784e16d7634ac270911d98755c68ae220", "Yearn yvUSD vault position (Ethereum MYT)", 36.223957133022054, "high", "yvusd-yearn"),
        mytRow("ethereum:0x320e38ca23fb11cc1f673b204e301210d3758653", "Fluid Lite USD vault position (Ethereum MYT)", 18.44896567106636, "high", "fliteusd-fluid"),
        mytRow("optimism:0xffb328c128f344badf75e9cd8c3e8420a6448482", "Aave V3 USDC supply (Optimism MYT)", 7.04942176529413, "medium", "usdc-circle"),
        mytRow("arbitrum:0xffb328c128f344badf75e9cd8c3e8420a6448482", "Aave V3 USDC supply (Arbitrum MYT)", 0.3834081366430283, "medium", "usdc-circle"),
        mytRow("arbitrum:0x4bd4faad509c4bc5ba6d68a15c8b1b54a10288b4", "Euler eUSDC-1 vault position (Arbitrum MYT)", 0.01754384098890619, "medium", "usdc-circle"),
        mytRow("arbitrum:0xaeea02683f652dd1fb4846be71fb8cf26f3393d4", "Fluid fUSDC lending position (Arbitrum MYT)", 0.007672796470625376, "medium", "usdc-circle"),
        mytRow("arbitrum:idle", "Idle USDC (Arbitrum MYT)", 0.00468167559424947, "low", "usdc-circle"),
        mytRow("ethereum:0xbe60e0bc077e5221a05d95ba8ef2bf233c799773", "Auto Finance autoUSD position (Ethereum MYT)", 0.000005890028421945488, "high", "autousd-auto-finance", 8),
      ],
      metadata: {
        freshnessMode: "not-applicable",
        details: { proofKind: "onchain-alchemix-myt", compositionScope: "whole-v3-myt-vaults", valuationBasis: "usdc-par-assumed" },
        observedBlocks: [
          { chain: "ethereum", number: 26544636, timestamp: 1796240999, blockHash: ALCHEMIX_MYT_CAPTURE.chains.ethereum.block.hash },
          { chain: "optimism", number: 160321100, timestamp: 1796240977, blockHash: ALCHEMIX_MYT_CAPTURE.chains.optimism.block.hash },
          { chain: "arbitrum", number: 529547854, timestamp: 1796241005, blockHash: ALCHEMIX_MYT_CAPTURE.chains.arbitrum.block.hash },
        ],
        totalReserveUsd: expect.closeTo(8_707_903.651008, 4),
        unknownExposurePct: 0,
        totalSyntheticsIssuedRaw: "5343786560587555091129362",
        alchemixMytDeployments: [
          expect.objectContaining({ chain: "ethereum", adapterCount: 4, undistributedAssetsRaw: "0" }),
          expect.objectContaining({ chain: "optimism", adapterCount: 1, undistributedAssetsRaw: "0" }),
          expect.objectContaining({ chain: "arbitrum", adapterCount: 3, undistributedAssetsRaw: "0" }),
        ],
      },
      warnings: [],
      warningsUndefined: true,
      absentMetadata: ["supplyUsd", "collateralizationRatio"],
    },
  },
};
const CORPUS_CASES: Record<string, NumericAdapterCorpusCase> = { ...CAPTURE_CASES, ...NUMERIC_CORPUS_CASES };
// The shared capture inventory is read-only; these replay owners now live here.
const CORPUS_BACKLOG = Object.fromEntries(
  Object.entries(CAPTURE_BACKLOG).filter(([key]) => NUMERIC_CORPUS_CASES[key] === undefined),
);
const caseEntries = Object.entries(CORPUS_CASES) as [LiveReserveAdapterKey, NumericAdapterCorpusCase][];

it("keeps the script probe's written declarations equal to the Worker exports", () => {
  // The annotation is the type half: a missing, extra or differently typed export fails typecheck:worker.
  const exported: typeof indexProbe = {
    LIVE_RESERVE_ADAPTER_FETCHERS, LIVE_RESERVE_FRESHNESS_SEC, NEWER_UNREVIEWED_REPORT_WARNING_CODE, UNDATED_INDEX_REPORT_CANDIDATE_WARNING_CODE,
  };
  expect({ ...indexProbe }).toEqual(exported);
});

describe("adapter corpus replay", () => {
  it("routes every adapter key to a corpus case or a reviewed exemption", () => {
    const uncovered = LIVE_RESERVE_ADAPTER_KEYS.filter(
      (key) =>
        CORPUS_CASES[key] === undefined &&
        CORPUS_NOT_REPLAYABLE[key] === undefined &&
        CORPUS_BACKLOG[key] === undefined,
    );
    expect(uncovered, "add a corpus case or a CORPUS_NOT_REPLAYABLE/CORPUS_BACKLOG reason for these adapter keys").toEqual([]);

    const doubleBooked = Object.keys(CORPUS_CASES).filter(
      (key) => CORPUS_NOT_REPLAYABLE[key] !== undefined || CORPUS_BACKLOG[key] !== undefined,
    );
    expect(doubleBooked, "an adapter with a corpus case must not also be exempt").toEqual([]);

    const crossListed = Object.keys(CORPUS_NOT_REPLAYABLE).filter((key) => CORPUS_BACKLOG[key] !== undefined);
    expect(crossListed, "a structural exemption must not also be backlog debt").toEqual([]);

    const knownKeys = new Set<string>(LIVE_RESERVE_ADAPTER_KEYS);
    const stale = [
      ...Object.keys(CORPUS_CASES),
      ...Object.keys(CORPUS_NOT_REPLAYABLE),
      ...Object.keys(CORPUS_BACKLOG),
    ].filter((key) => !knownKeys.has(key));
    expect(stale, "corpus entries name adapter keys that no longer exist").toEqual([]);

    const backlogKeys = Object.keys(CORPUS_BACKLOG).sort();
    // Vitest swallows console.* on green runs; process.stdout.write lands the
    // debt report in the test output either way.
    process.stdout.write(
      `corpus backlog: ${backlogKeys.length} adapter(s) still owe a committed wire capture\n` +
        backlogKeys.map((key) => `  - ${key}`).join("\n") +
        "\n",
    );
  });

  it.each(caseEntries)("%s replays its payload into an admissible snapshot", async (key, corpusCase) => {
    const { result, network, config } = await runAdapter(key, corpusCase.coin ?? corpusCase.coinId, {
      network: corpusCase.network,
      nowSec: corpusCase.nowSec,
    });

    expect(result.slices.length).toBeGreaterThan(0);
    if (corpusCase.expected) {
      const { expected } = corpusCase;
      expect(result.slices).toEqual(expected.slices);
      expect(result.metadata).toMatchObject(expected.metadata);
      expect((result.warnings ?? []).map(({ code, effect, severity }) => ({ code, effect, severity })))
        .toEqual(expected.warnings);
      for (const path of expected.absentMetadata) {
        expect(result.metadata).not.toHaveProperty(path);
      }
      if (expected.warningsUndefined) expect(result.warnings).toBeUndefined();
      if (expected.requestUrls) {
        expect(network.requests.map((request) => request.url)).toEqual(expected.requestUrls);
      }
      for (const request of expected.requestIncludes ?? []) {
        expect(network.requests).toContainEqual(request);
      }
      if (expected.displayUrl) expect(config.display?.url).toBe(expected.displayUrl);
    }
    const declaration = LIVE_RESERVE_ADAPTER_DEFINITIONS[key];
    const allowedFreshnessModes = "validation" in declaration
      ? declaration.validation.allowedFreshnessModes
      : undefined;
    if (allowedFreshnessModes && result.metadata?.freshnessMode) {
      expect(allowedFreshnessModes as readonly string[]).toContain(result.metadata.freshnessMode);
    }
  });

  it.each(caseEntries)("%s surfaces upstream failure or shape drift instead of publishing it", async (key, corpusCase) => {
    // Retryable 5xx drift rows exercise the production 1 s + 2 s backoff. Fake
    // only the timer primitives so the retry policy still runs, then advance it
    // instead of sleeping on the wall clock.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { drift } = corpusCase;
      const runPromise = runAdapter(key, corpusCase.coin ?? corpusCase.coinId, {
        network: drift.network,
        nowSec: drift.nowSec ?? corpusCase.nowSec,
        validate: false,
      }).then(
        (value) => ({ status: "ok" as const, value }),
        (error: unknown) => ({ status: "error" as const, error }),
      );
      // Let the first attempt settle before advancing, so its per-request
      // timeout is disposed instead of firing during the backoff.
      await vi.advanceTimersByTimeAsync(0);
      await vi.runAllTimersAsync();
      const run = await runPromise;

      if (drift.outcome === "error") {
        expect(run.status, `${key}: ${drift.label} published a snapshot instead of failing`).toBe("error");
        if (corpusCase.expected && run.status === "error") {
          expect(run.error).toBeInstanceOf(Error);
          if (drift.error) expect(run.error).toHaveProperty("message", expect.stringMatching(drift.error));
        }
        return;
      }

      if (drift.outcome === "info") {
        expect(run.status, `${key}: ${drift.label} threw; the corpus expects an informational publication`).toBe("ok");
        if (run.status !== "ok") return;
        const warnings = [...(run.value.result.warnings ?? []), ...run.value.report.warnings];
        expect(
          warnings.map((warning) => warning.code),
          `${key}: ${drift.label} published without naming the omitted optional feed`,
        ).toContain(drift.warningCode);
        expect(warnings.find((warning) => warning.code === drift.warningCode)?.effect).toBe("info");
        return;
      }

      expect(run.status, `${key}: ${drift.label} threw; the corpus expects a degraded publication`).toBe("ok");
      if (run.status !== "ok") return;
      const warnings = [...(run.value.result.warnings ?? []), ...run.value.report.warnings];
      const degrading = warnings.filter((warning) => warning.effect === "degraded" || warning.effect === "fatal");
      expect(
        degrading.map((warning) => warning.code),
        `${key}: ${drift.label} published silently — no degraded warning`,
      ).not.toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  // Optional context sidecars that intentionally publish authoritative on-chain slices with an info warning.
  const G6_FAULT_EXEMPT: Partial<Record<`${LiveReserveAdapterKey}:${G6FaultVector}`, string>> = {
    "superstate-liquidity:data-less-200": "superstate-liquidity-unavailable",
    "superstate-liquidity:numeric-leaf-na": "superstate-liquidity-unavailable",
  };
  const g6FaultRows = buildG6FaultRows(caseEntries);
  const loadG6Clean = createG6CleanBaselineLoader<NumericAdapterCorpusCase>();

  it("exercises non-vacuous G6 fault matrices across corpus HTTP vectors", () => {
    const counts = { "data-less-200": 0, "numeric-leaf-na": 0, "second-response-503": 0 };
    for (const [, fault] of g6FaultRows) counts[fault] += 1;
    expect(counts["data-less-200"]).toBeGreaterThanOrEqual(25);
    expect(counts["numeric-leaf-na"]).toBeGreaterThanOrEqual(25);
    expect(counts["second-response-503"]).toBeGreaterThanOrEqual(6);
  });

  it.each(g6FaultRows)("%s resists G6 fault %s", async (key, fault, corpusCase) => {
    const clean = await loadG6Clean(key, corpusCase);
    const executions = await runG6FaultTargets(key, fault, corpusCase, clean);
    const exemptCode = G6_FAULT_EXEMPT[`${key}:${fault}`];
    expect(executions.length).toBeGreaterThan(0);
    for (const exec of executions) {
      expect(exec.injectedHits, `${key} (${fault} @ ${exec.targetUrl}) fault not injected`).toBeGreaterThan(0);
      if (exemptCode) {
        expect(exec.ok, `${key} (${fault}) exempt adapter must succeed with ${exemptCode}`).toBe(true);
        const warnings = [...(exec.run!.result.warnings ?? []), ...exec.run!.report.warnings];
        expect(warnings.some((w) => w.code === exemptCode && w.effect === "info")).toBe(true);
        expect(exec.run!.result.slices).toEqual(clean.result.slices);
        continue;
      }
      if (!exec.ok) continue;
      const warnings = [...(exec.run!.result.warnings ?? []), ...exec.run!.report.warnings];
      const degraded = !exec.run!.report.valid || warnings.some(
        (w) => (w.effect === "degraded" || w.effect === "fatal") && !clean.degradedCodes.has(w.code),
      );
      expect(degraded, `${key} (${fault} @ ${exec.targetUrl}) published cleanly without degraded warning`).toBe(true);
    }
  });
});

describe("maple-syrup-pool invariants", () => {
  const { coinId, nowSec, network } = NUMERIC_CORPUS_FIXTURES["maple-syrup-pool"];
  const read = (rpc: Record<string, bigint> = {}) =>
    runAdapter("maple-syrup-pool", coinId, { nowSec, network: { ...network, rpc: { ...network.rpc, ...rpc } } });

  it("expires a stored split seven days after the fund price in it", async () => {
    const run = await read();
    expect([604_800, 604_801].map((age) => evaluateAdapterSnapshotAdmission(run, 1798121963 + age).reasons)).toEqual([[], ["stale"]]);
  });

  it("degrades when all shares do not convert to the booked assets", async () => {
    const { result } = await read({ "convertToAssets(uint256)": 513212300422016n });
    expectAdapterWarning(result, "erc4626-nav-divergence", "degraded");
    expect(result.metadata?.redemption?.capacityRatioOfSupply).toBeCloseTo(130009191 / 513212300422016, 12);
    const unproven = (await read({ "totalSupply()": 0n, "convertToAssets(uint256)": 0n })).result;
    expectAdapterWarning(unproven, "erc4626-nav-unavailable", "degraded");
    const short = (await read({ "convertToAssets(uint256)": 130009190n })).result;
    for (const { metadata } of [unproven, short]) expect(metadata?.redemption).not.toHaveProperty("capacityRatioOfSupply");
  });
});

describe("alchemix-myt invariants", () => {
  const nowSec = Math.floor(Date.parse(ALCHEMIX_MYT_CAPTURE.capturedAt) / 1000);
  const ethVault = "0x9b44efca3e2a707b63dc00ce79d646e5e5d24ba5";
  const opVault = "0xaf510a560744880410f0f65e3341a020fbc2ca41";
  const arbVault = "0xeba62b842081cef5a8184318dc5c4e4aaca9f651";
  const unreviewed = "0x000000000000000000000000000000000000d00d";

  const runAlusd = adapterFixture("alchemix-myt", "alusd-alchemix", nowSec);

  it("pins every eth_call to its chain blockHash and short-circuits serially on failure", async () => {
    const clean = await runAlusd(alchemixMytNetwork());
    const calls = clean.network.fetchSpy.getHistory().flatMap(({ url, body }) => {
      if (body == null) return [];
      const p = JSON.parse(body) as { method?: string; params?: unknown[] };
      return p.method === "eth_call" ? [{ url, selector: p.params?.[1] }] : [];
    });
    expect(calls.length).toBe(9);
    for (const { url, selector } of calls) {
      const chain = url.includes("optimism") ? "optimism" : url.includes("arbitrum") ? "arbitrum" : "ethereum";
      expect(selector).toEqual({ blockHash: ALCHEMIX_MYT_CAPTURE.chains[chain].block.hash, requireCanonical: true });
    }

    const failedNet = installAdapterNetwork(alchemixMytNetwork({
      [`ethereum:${ethVault}:asset()`]: "0x000000000000000000000000000000000000dead",
    }));
    try {
      await expect(runAlusd(failedNet, { validate: false }))
        .rejects.toThrow(/asset\(\) does not match/);
      expect(failedNet.rpcCalls.some((c) => c.chain !== "ethereum")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("handles unreviewed strategies, rate-cap buffers, empty deployments, and roster bounds", async () => {
    const slot1 = "0x4ef501ac0000000000000000000000000000000000000000000000000000000000000001";
    const opUnreviewed = alchemixMytNetwork({
      [`optimism:${opVault}:adaptersLength()`]: 2n,
      [`optimism:${opVault}:${slot1}`]: unreviewed,
      [`optimism:${unreviewed}:realAssets()`]: 100_000_000_000n,
      [`optimism:${unreviewed}:MYT()`]: null,
      [`optimism:${opVault}:totalAssets()`]: 0x8eecb844ebn + 100_000_000_000n,
      [`optimism:${opVault}:_totalAssets()`]: 0x8eecb844ebn + 100_000_000_000n,
    });
    const unrevRun = await runAlusd(opUnreviewed);
    expect(unrevRun.result.slices.find((s) => s.sourceKey === `alchemix-myt:optimism:${unreviewed}`)).toMatchObject({ risk: "high" });
    expect(unrevRun.result.warnings?.some((w) => w.code === "unknown-vault-asset" && w.effect === "degraded")).toBe(true);
    expect(unrevRun.result.metadata?.unknownExposurePct).toBeGreaterThan(1);
    const emptyMytRun = await runAlusd(alchemixMytNetwork({ ...opUnreviewed.rpc, [`optimism:${unreviewed}:MYT()`]: "0x" }));
    expect(emptyMytRun.result.warnings?.some((w) => w.code === "unknown-vault-asset")).toBe(true);
    await expect(runAlusd(alchemixMytNetwork({ ...opUnreviewed.rpc, [`optimism:${unreviewed}:MYT()`]: ethVault }), { validate: false })).rejects.toThrow(/MYT\(\) does not point at the reviewed vault/);

    const capTotal = 0x8ee7ec1b72n + (0x8ee7ec1b72n * BigInt(1796240977 - 0x6b0f0893) * 0xbd014d7en) / (10n ** 18n);
    const capRun = await runAlusd(alchemixMytNetwork({
        "optimism:0xffb328c128f344badf75e9cd8c3e8420a6448482:realAssets()": capTotal + capTotal / 20n,
        [`optimism:${opVault}:totalAssets()`]: capTotal,
      }));
    expect(capRun.result.warnings?.some((w) => w.code === "rate-cap-undistributed-buffer" && w.effect === "degraded")).toBe(true);
    const zeroCapRun = await runAlusd(alchemixMytNetwork({ [`optimism:${opVault}:totalAssets()`]: 0n, [`optimism:${opVault}:_totalAssets()`]: 0n }));
    expect(zeroCapRun.result.warnings?.find((w) => w.code === "rate-cap-undistributed-buffer")?.message)
      .toContain("raw undistributed real assets above zero rate-capped totalAssets()");
    await expect(runAlusd(alchemixMytNetwork({ [`optimism:${opVault}:totalAssets()`]: 0x8eecb844ebn + 1n }), { validate: false })).rejects.toThrow(/does not reconcile/);

    const arbEmptyBase = {
      [`arbitrum:${arbVault}:adaptersLength()`]: 0n,
      [`arbitrum:${arbVault}:totalAssets()`]: 0n,
      [`arbitrum:0xaf88d065e77c8cc2239327c5edb3a432268e5831:0x70a08231000000000000000000000000${arbVault.slice(2)}`]: 0n,
    };
    const drainedArb = await runAlusd(alchemixMytNetwork(arbEmptyBase));
    expect(drainedArb.result.warnings?.some((w) => w.code === "alchemix-myt-empty-deployment" && w.effect === "degraded")).toBe(true);
    const retiredArb = await runAlusd(alchemixMytNetwork({
        ...arbEmptyBase,
        [`arbitrum:${arbVault}:totalSupply()`]: 0n,
        "arbitrum:0x930750a3510e703535e943e826aba3c364ffc1de:totalSyntheticsIssued()": 0n,
      }));
    expect(retiredArb.result.slices.some((s) => s.sourceKey?.startsWith("alchemix-myt:arbitrum:"))).toBe(false);
    expect(retiredArb.result.warnings?.some((w) => w.code === "alchemix-myt-empty-deployment" && w.effect === "info")).toBe(true);

    for (const [override, msg] of [
      [{ [`optimism:${opVault}:adaptersLength()`]: 17n }, /above the 16 bound/],
      [{ [`optimism:${opVault}:adaptersLength()`]: 2n, [`optimism:${opVault}:${slot1}`]: "0xffb328c128f344badf75e9cd8c3e8420a6448482" }, /zero or duplicate/],
      [{ [`optimism:${opVault}:adaptersLength()`]: 2n, [`optimism:${opVault}:${slot1}`]: "0x0000000000000000000000000000000000000000" }, /zero or duplicate/],
    ] as const) {
      await expect(runAlusd(alchemixMytNetwork(override), { validate: false }))
        .rejects.toThrow(msg);
    }
  });

  it("binds the Base Morpho Blue market strategy to its reviewed morpho() contract and marketId()", async () => {
    const baseNowSec = Math.floor(Date.parse(ALCHEMIX_BASE_MYT_CAPTURE.capturedAt) / 1000);
    const run = await runAdapter("alchemix-myt", "alusdb-alchemix", { network: alchemixBaseMytNetwork(), nowSec: baseNowSec });
    const morpho = run.result.slices.find((s) => s.sourceKey === `alchemix-myt:base:${ALCHEMIX_BASE_MORPHO_STRATEGY}`);
    expect(morpho).toMatchObject({ name: "USDC-denominated Morpho Blue savUSD/USDC lending claim (Base MYT)", risk: "high" });
    expect(morpho?.coinId).toBeUndefined();
    expect(run.result.warnings?.some((w) => w.code === "unknown-vault-asset") ?? false).toBe(false);
    expect(run.result.metadata?.unknownExposurePct).toBe(0);
    expect(run.result.metadata).toMatchObject({
      alchemixMytDeployments: [expect.objectContaining({
        strategies: expect.arrayContaining([{
          address: ALCHEMIX_BASE_MORPHO_STRATEGY, realAssetsRaw: "225106966204", reviewed: true,
          targetAddress: "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb", marketId: ALCHEMIX_BASE_MORPHO_MARKET,
        }]),
      })],
    });
    // A drifted market or Morpho contract withholds the whole Base snapshot.
    for (const [override, msg] of [
      [{ [`base:${ALCHEMIX_BASE_MORPHO_STRATEGY}:marketId()`]: `0x${"00".repeat(31)}ff` }, /marketId\(\) does not match the reviewed Morpho Blue market/],
      [{ [`base:${ALCHEMIX_BASE_MORPHO_STRATEGY}:morpho()`]: "0x000000000000000000000000000000000000dead" }, /morpho\(\) does not match the reviewed target/],
    ] as const) {
      await expect(runAdapter("alchemix-myt", "alusdb-alchemix", { network: alchemixBaseMytNetwork(override), nowSec: baseNowSec, validate: false }))
        .rejects.toThrow(msg);
    }
  });
});

// Real Multicall3 encoding, observation plan and block pinning; call counts are read
// from `network.rpcCalls`.
describe("theo-thusd-redemption invariants", () => {
  const nowSec = THEO_BLOCK.timestamp + 60;
  const assetRead = (asset: keyof typeof THEO_ASSETS, method: string) => `${THEO_ASSETS[asset]}:${method}`;
  const run = (overrides: Record<string, AdapterRpcValue> = {}) =>
    runAdapter("theo-thusd-redemption", "thusd-theo", {
      network: { block: THEO_BLOCK, rpc: { ...THEO_RPC, ...overrides } },
      nowSec,
    });

  it("measures 220400 across blocks without replacing curated backing or supply", async () => {
    const { result, coin, network } = await run();
    expect(result.metadata?.redemption).toMatchObject({ capacityUsd: 220400, feeBps: 5, routeStatus: "open", routeStatusSource: "onchain", settlementDelaySec: 0, sourceTimestamp: 1790748096, blockNumber: 26088429 });
    expect(result.slices).toEqual(coin.reserves);
    expect(result.metadata?.details).toMatchObject({ reserveReview: coin.reserveReview, balanceOnlyCapacityUsd: 380760.446791, maxRedeemPerBlockThusd: 200000 });
    expect(result.metadata?.totalReserveUsd).toBeUndefined();
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expect(result.metadata?.sourceTimestamp).toBeUndefined();
    // The producing block comes from Ethereum's latest header, and every state
    // read is pinned to that Ethereum block through one Multicall3 batch.
    const ethereumEndpoints = (network.chainRpcs.get("ethereum")?.endpoints ?? []).map((endpoint) =>
      endpoint.url.replace(/\/$/, ""),
    );
    expect(ethereumEndpoints.length).toBeGreaterThan(0);
    const headerCalls = network.fetchSpy.getHistory().flatMap(({ url, body }) => {
      if (body == null) return [];
      const parsed = JSON.parse(body) as { method?: string; params?: unknown[] } | { method?: string; params?: unknown[] }[];
      return (Array.isArray(parsed) ? parsed : [parsed])
        .filter((row) => row.method === "eth_getBlockByNumber")
        .map((row) => ({ url: url.replace(/\/$/, ""), tag: row.params?.[0] }));
    });
    expect(headerCalls).toHaveLength(1);
    expect(headerCalls[0]?.tag).toBe("latest");
    expect(ethereumEndpoints).toContain(headerCalls[0]?.url);
    expect(network.rpcCalls.length).toBeGreaterThan(0);
    for (const call of network.rpcCalls) {
      expect(call.chain).toBe("ethereum");
      expect(call.method).toBe("eth_call");
      expect(call.block).toBe(`0x${THEO_BLOCK.number.toString(16)}`);
      expect(call.viaMulticall).toBe(true);
    }
  });
  it("takes minima per asset before summing, preserving six-decimal amounts", async () => {
    const { result } = await run({
      [assetRead("USDC", "balanceOf(address)")]: 1_000001n,
      [assetRead("USDC", "allowance(address,address)")]: (1n << 256n) - 1n,
      [assetRead("USDT", "balanceOf(address)")]: 9_000000n,
      [assetRead("USDT", "allowance(address,address)")]: 2_000002n,
    });
    expect(result.metadata?.redemption?.capacityUsd).toBe(3.000003);
  });
  it("excludes an unsupported output but retains the other allowance-bound asset", async () => {
    const { result } = await run({ [theoSupportedAssetsRoute("USDT")]: false });
    expect(result.metadata?.redemption?.capacityUsd).toBe(200400);
  });
  it("retains multi-block float when current-block headroom is exhausted", async () => {
    const { result } = await run({ [`${THEO_MINTER}:redeemedPerBlock(uint256)`]: 200_000_000000n });
    expect(result.metadata?.redemption).toMatchObject({ capacityUsd: 220400, routeStatus: "open" });
    expect(result.metadata?.details?.remainingThisBlockThusd).toBe(0);
  });
  it.each(["paused", "zero-cap", "unsupported"])("reports measured zero for %s", async (state) => {
    const overrides: Record<string, AdapterRpcValue> = state === "paused" ? { [`${THEO_MINTER}:paused()`]: true }
      : state === "zero-cap" ? { [`${THEO_MINTER}:maxRedeemPerBlock()`]: 0n }
      : { [theoSupportedAssetsRoute("USDC")]: false, [theoSupportedAssetsRoute("USDT")]: false };
    const { result } = await run(overrides);
    expect(result.metadata?.redemption).toMatchObject({ capacityUsd: 0, routeStatus: "paused", routeStatusSource: "onchain" });
    expectAdapterWarning(result, "theo-redemption-rail-closed", "degraded");
  });
  it("reports empty allowances as adverse measured zero rather than missing capacity", async () => {
    const { result } = await run({
      [assetRead("USDC", "allowance(address,address)")]: 0n,
      [assetRead("USDT", "allowance(address,address)")]: 0n,
    });
    expect(result.metadata?.redemption).toMatchObject({ capacityUsd: 0, routeStatus: "degraded" });
    expectAdapterWarning(result, "theo-redemption-buffer-empty", "degraded");
  });
  // Short hex is right-aligned by the harness, so the malformed-balance case
  // supplies a 33-byte payload to reach and fail the uint256 decoder directly.
  it.each([
    ["thusd", { [`${THEO_MINTER}:thusd()`]: "0x0000000000000000000000000000000000000001" }, "theo-thusd-redemption"],
    ["destination", { [`${THEO_MINTER}:redeemDestination()`]: "0x0000000000000000000000000000000000000001" }, "theo-thusd-redemption"],
    ["thusdDecimals", { [`${THEO_THUSD}:decimals()`]: 18n }, "theo-thusd-redemption"],
    ["USDT:decimals", { [assetRead("USDT", "decimals()")]: 18n }, "theo-thusd-redemption"],
    ["USDT:supported", { [theoSupportedAssetsRoute("USDT")]: 2n }, "theo-thusd-redemption"],
    ["USDT:balance", { [assetRead("USDT", "balanceOf(address)")]: `0x${"11".repeat(33)}` }, /theo-thusd-redemption observation decode failed for USDT:balance/],
    ["fee", { [`${THEO_MINTER}:redeemFeeBps()`]: 11n }, "theo-thusd-redemption"],
    ["maxFee", { [`${THEO_MINTER}:MAX_FEE_BPS()`]: 11n }, "theo-thusd-redemption"],
    ["redeemed", { [`${THEO_MINTER}:redeemedPerBlock(uint256)`]: 200_001_000000n }, "theo-thusd-redemption"],
    ["USDT:allowance", { [assetRead("USDT", "allowance(address,address)")]: null }, "theo-thusd-redemption"],
  ] as const)("fails closed on invalid required %s read", async (_label, overrides, expectedError) => {
    await expect(run(overrides)).rejects.toThrow(expectedError);
  });
  it("fails before capacity publication when the latest block header is unavailable", async () => {
    const network = installAdapterNetwork({ block: THEO_BLOCK, rpc: { ...THEO_RPC, "eth_getBlockByNumber:latest": null } });
    await expect(runAdapter("theo-thusd-redemption", "thusd-theo", { network, nowSec, validate: false }))
      .rejects.toThrow(/observation block header/);
    expect(network.rpcCalls).toEqual([]);
  });
});
