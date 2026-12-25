import {
  encodeAbiParameters,
  decodeFunctionData,
  encodeFunctionData,
  parseAbi,
  parseAbiParameters,
  toFunctionSelector,
} from "viem/utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { adaptResupplyPairSnapshots } from "../resupply-pairs";
import {
  expectedSlice,
  expectAdapterWarning,
  installAdapterNetwork,
  runAdapter,
  type AdapterNetwork,
  type AdapterNetworkSpec,
  type AdapterRpcValue,
  expectWarnings,
  type AdapterRpcCall,
  expectValidAdapterOutput,
} from "./reserve-adapter.test-support";
import type { Abi } from "abitype";
import { primaryRpcUrl } from "../../../lib/chain-registry";
import {
  adaptYamatoStates,
  decodeYamatoGetStates,
} from "../yamato";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { encodeAddress, encodeUint256 } from "../../../lib/evm-selectors";
import { adaptGhoFacilitators, type GhoFacilitatorData } from "../gho";
import meusd from "@shared/data/stablecoins/coins/meusd-mezo.json";
import usdfc from "@shared/data/stablecoins/coins/usdfc-secured-finance.json";
import { parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { NOW_SEC, WAD, v1Network } from "./fixtures/numeric-corpus-fixtures";
import type { AdapterResult } from "../types";

function expectNoRedemptionFields(result: AdapterResult, ...fields: string[]) {
  for (const field of fields) expect(result.metadata?.redemption).not.toHaveProperty(field);
}

function expectRedemption(result: AdapterResult, expected: Record<string, unknown>) {
  expect(result.metadata?.redemption).toMatchObject(expected);
}

function expectWarningCodes(result: AdapterResult, ...codes: string[]) {
  expect(result.warnings).toEqual(codes.map((code) => expect.objectContaining({ code })));
}

function expectDegradedWarning(result: AdapterResult, code: string) {
  expect(result.warnings).toEqual([expect.objectContaining({ code, effect: "degraded" })]);
}

const CURVE_PAIR = "0xC5184cccf85b81EDdc661330acB3E41bd89F34A1";
const FRAX_PAIR = "0x3F2b20b8E8Ce30bb52239d3dFADf826eCFE6A5f7";
const EMPTY_PAIR = "0x212589B06EBBA4d89d9deFcc8DDc58D80E141EA0";
const CRVUSD = "0xf939e0a03fb07f59a73314e73794be0e57ac1b4e";
const FRXUSD = "0xcacd6fd266af91b8aed52accc382b4e165586e29";
const CURVE_COLLATERAL = "0x8e3009b59200668e1efda0a2f2ac42b24baa2982";
const FRAX_COLLATERAL = "0xab3cb84c310186b2fa4b4503624a5d90b5dcb22d";
const EMPTY_COLLATERAL = "0x1111111111111111111111111111111111111111";
const UNDERLYING_SELECTOR = "0x6f307dc3";
const COLLATERAL_SELECTOR = "0xd8dfeb45";
const GET_PAIR_ACCOUNTING_SELECTOR = "0xcdd72d52";
const CONVERT_TO_ASSETS_SELECTOR = "0x07a2d13a";
const GET_MAX_REDEEMABLE_DEBT_SELECTOR = "0x43bad45b";
const GUARD_ENABLED_SELECTOR = "0x901654fc";
const PERMISSIONLESS_PRICE_THRESHOLD_SELECTOR = "0x0e3d9f3c";
const REUSD_ORACLE_PRICE_SELECTOR = "0xc6af1dda";
const ASSET_SELECTOR = "0x38d52e0f";
const DECIMALS_SELECTOR = "0x313ce567";
const REDEMPTION_HANDLER = "0x5eeB063d0abefBBc78F576E28d762a16b637A025";
const RESUPPLY_NOW_SEC = 1_800_000_000;

const underlyings = [
  {
    address: CRVUSD,
    name: "Curve crvUSD lending markets",
    risk: "high" as const,
    coinId: "crvusd-curve",
    depType: "collateral" as const,
  },
  {
    address: FRXUSD,
    name: "Frax frxUSD lending markets",
    risk: "high" as const,
    coinId: "frxusd-frax",
    depType: "collateral" as const,
  },
];

function encodePairAccounting(totalBorrowAmount: bigint, totalCollateralShares: bigint): `0x${string}` {
  return encodeAbiParameters(
    [{ type: "uint256" }, { type: "uint128" }, { type: "uint128" }, { type: "uint256" }],
    [0n, totalBorrowAmount, totalBorrowAmount, totalCollateralShares],
  );
}

interface ResupplyPairAnswers {
  underlying: string;
  collateral: string;
  totalBorrowAmount: bigint;
  totalCollateralShares: bigint;
  maxRedeemableDebt: bigint;
  collateralAssets: bigint;
  vaultAsset: string;
}

function pairAnswers(
  overrides: Partial<ResupplyPairAnswers> & Pick<ResupplyPairAnswers, "underlying" | "collateral">,
): ResupplyPairAnswers {
  return {
    totalBorrowAmount: 0n,
    totalCollateralShares: 0n,
    maxRedeemableDebt: 0n,
    collateralAssets: 0n,
    vaultAsset: overrides.underlying,
    ...overrides,
  };
}

interface ResupplyGuardAnswers {
  guardEnabled: boolean;
  permissionlessPriceThreshold: bigint;
  reUsdOraclePrice: bigint;
}

function curvePairAnswers(totalBorrow: bigint, maxRedeemable: bigint) {
  return pairAnswers({
    underlying: CRVUSD, collateral: CURVE_COLLATERAL, totalBorrowAmount: totalBorrow * WAD,
    totalCollateralShares: 100n * WAD, maxRedeemableDebt: maxRedeemable * WAD, collateralAssets: 60n * WAD,
  });
}

const DEFAULT_GUARD: ResupplyGuardAnswers = {
  guardEnabled: true,
  permissionlessPriceThreshold: 985_000_000_000_000_000n,
  reUsdOraclePrice: 970_000_000_000_000_000n,
};

/**
 * Answer the reviewed RedemptionHandler reads, per-pair accounting, and the
 * second-stage collateral conversion. `getMaxRedeemableDebt` is keyed by the
 * encoded pair argument (the calldata's trailing 32-byte address word),
 * mirroring the on-chain call shape.
 */
function resupplyNetwork(
  pairs: Record<string, ResupplyPairAnswers>,
  options: { decimals?: Record<string, bigint | null>; guard?: ResupplyGuardAnswers } = {},
): AdapterNetworkSpec {
  const guard = options.guard ?? DEFAULT_GUARD;
  const rpc: Record<string, AdapterRpcValue> = {
    [`${REDEMPTION_HANDLER}:${GUARD_ENABLED_SELECTOR}`]: guard.guardEnabled,
    [`${REDEMPTION_HANDLER}:${PERMISSIONLESS_PRICE_THRESHOLD_SELECTOR}`]: guard.permissionlessPriceThreshold,
    [`${REDEMPTION_HANDLER}:${REUSD_ORACLE_PRICE_SELECTOR}`]: guard.reUsdOraclePrice,
    [`${REDEMPTION_HANDLER}:${GET_MAX_REDEEMABLE_DEBT_SELECTOR}`]: ({ data }) => {
      for (const [pair, answer] of Object.entries(pairs)) {
        if (data.endsWith(pair.toLowerCase().replace(/^0x/, "").padStart(64, "0"))) return answer.maxRedeemableDebt;
      }
      return null;
    },
  };
  for (const [contract, value] of Object.entries(options.decimals ?? { [CRVUSD]: 18n, [FRXUSD]: 18n })) {
    rpc[`${contract}:${DECIMALS_SELECTOR}`] = value;
  }
  for (const [pair, answer] of Object.entries(pairs)) {
    rpc[`${pair}:${UNDERLYING_SELECTOR}`] = answer.underlying;
    rpc[`${pair}:${COLLATERAL_SELECTOR}`] = answer.collateral;
    rpc[`${pair}:${GET_PAIR_ACCOUNTING_SELECTOR}`] = encodePairAccounting(
      answer.totalBorrowAmount,
      answer.totalCollateralShares,
    );
    rpc[`${answer.collateral}:${CONVERT_TO_ASSETS_SELECTOR}`] = answer.collateralAssets;
    rpc[`${answer.collateral}:${ASSET_SELECTOR}`] = answer.vaultAsset;
  }
  return { rpc };
}

const DEFAULT_PAIRS = [
  { key: "PAIR_CURVELEND_SFRXUSD_CRVUSD", address: CURVE_PAIR },
  { key: "PAIR_FRAXLEND_SFRXETH_FRXUSD", address: FRAX_PAIR },
];

function runResupply(options: {
  network: AdapterNetworkSpec | AdapterNetwork;
  pairs?: { key: string; address: string }[];
}) {
  return runAdapter("resupply-pairs", "reusd-resupply", {
    network: options.network,
    params: { pairs: options.pairs ?? DEFAULT_PAIRS },
    nowSec: RESUPPLY_NOW_SEC,
  });
}

function fraxPairAnswers(debt: bigint, scale = WAD, vaultAsset?: string) {
  return pairAnswers({
    underlying: FRXUSD,
    collateral: FRAX_COLLATERAL,
    totalBorrowAmount: debt * scale,
    totalCollateralShares: 100n * WAD,
    maxRedeemableDebt: debt * scale,
    collateralAssets: 40n * scale,
    ...(vaultAsset ? { vaultAsset } : {}),
  });
}

function fraxSlice(pct: number) {
  return {
    sourceKey: "resupply-pairs:ethereum:0xcacd6fd266af91b8aed52accc382b4e165586e29",
    name: "Frax frxUSD lending markets", pct, risk: "high", coinId: "frxusd-frax", depType: "collateral",
  };
}

function curveSlice(pct: number) {
  return {
    sourceKey: "resupply-pairs:ethereum:0xf939e0a03fb07f59a73314e73794be0e57ac1b4e",
    name: "Curve crvUSD lending markets", pct, risk: "high", coinId: "crvusd-curve", depType: "collateral",
  };
}

const pairCapacity = (capacityUsd: number, routeStatus: string, holderEligibility: string, reUsdOraclePrice: number) => ({
  capacityUsd,
  capacityKind: "live-direct-bounded",
  freshnessKind: "same-run-onchain",
  routeStatus,
  routeStatusSource: "onchain",
  holderEligibility,
  settlementDelaySec: 0,
  guardEnabled: true,
  reUsdOraclePrice,
  permissionlessPriceThreshold: 0.985,
});

describe("resupply-pairs adapter", () => {
  function runWithFraxDecimals(decimals: bigint | null, scale: bigint, vaultAsset?: string) {
    return runResupply({
      network: resupplyNetwork({
        [CURVE_PAIR]: curvePairAnswers(45n, 45n),
        [FRAX_PAIR]: fraxPairAnswers(30n, scale, vaultAsset),
      }, { decimals: { [CRVUSD]: 18n, [FRXUSD]: decimals } }),
    });
  }

  function accounting(borrow: bigint, shares: bigint, assets: bigint, redeemable: bigint) {
    return {
      underlyingDecimals: 18,
      totalBorrowAmount: borrow * WAD,
      totalBorrowShares: borrow * WAD,
      totalCollateralShares: shares * WAD,
      totalCollateralAssets: assets * WAD,
      maxRedeemableDebt: redeemable * WAD,
    };
  }

  afterEach(() => vi.unstubAllGlobals());

  it("aggregates converted collateral assets by reviewed underlying", () => {
    const result = adaptResupplyPairSnapshots(
      [
        {
          pairKey: "PAIR_CURVELEND_SFRXUSD_CRVUSD",
          pairAddress: CURVE_PAIR,
          underlyingAddress: CRVUSD,
          collateralAddress: CURVE_COLLATERAL,
          ...accounting(60n, 100n, 80n, 50n),
        },
        {
          pairKey: "PAIR_FRAXLEND_SFRXETH_FRXUSD",
          pairAddress: FRAX_PAIR,
          underlyingAddress: FRXUSD,
          collateralAddress: FRAX_COLLATERAL,
          ...accounting(40n, 80n, 120n, 30n),
        },
        {
          pairKey: "PAIR_FRAXLEND_SUSDE_FRXUSD",
          pairAddress: EMPTY_PAIR,
          underlyingAddress: FRXUSD,
          collateralAddress: EMPTY_COLLATERAL,
          ...accounting(0n, 0n, 0n, 0n),
        },
      ],
      underlyings,
      {
        redemptionHandlerAddress: REDEMPTION_HANDLER.toLowerCase() as `0x${string}`,
        guard: { ...DEFAULT_GUARD },
      },
    );

    expect(result.slices).toEqual([fraxSlice(60), curveSlice(40)]);
    expect(result.metadata).toMatchObject({
      freshnessMode: "not-applicable",
      totalBorrowUsd: 100,
      totalCollateralAssetsUsd: 200,
      redemption: pairCapacity(80, "open", "any-holder", 0.97),
      pairCount: 3,
      activePairCount: 2,
      details: {
        proofKind: "resupply-pair-accounting",
      },
    });
  });

  it("fails closed on unmapped positive-collateral underlyings", () => {
    expect(() =>
      adaptResupplyPairSnapshots(
        [
          {
            pairKey: "PAIR_UNKNOWN",
            pairAddress: CURVE_PAIR,
            underlyingAddress: "0x0000000000000000000000000000000000000001",
            collateralAddress: CURVE_COLLATERAL,
            ...accounting(1n, 2n, 2n, 1n),
          },
        ],
        underlyings,
      ),
    ).toThrow(/unmapped positive-collateral underlying/);
  });

  it("fetches independent pairs with bounded fan-out", async () => {
    let resolveCurveUnderlying!: (value: string) => void;
    let resolveFraxUnderlying!: (value: string) => void;
    const curveUnderlying = new Promise<string>((resolve) => {
      resolveCurveUnderlying = resolve;
    });
    const fraxUnderlying = new Promise<string>((resolve) => {
      resolveFraxUnderlying = resolve;
    });

    const spec = resupplyNetwork({
      [CURVE_PAIR]: curvePairAnswers(75n, 75n),
      [FRAX_PAIR]: fraxPairAnswers(25n),
    });
    // Both underlyings stay in flight while the first-stage batch is on the
    // wire: the run must not serialize one pair's pipeline behind the other.
    spec.rpc![`${CURVE_PAIR}:${UNDERLYING_SELECTOR}`] = () => curveUnderlying;
    spec.rpc![`${FRAX_PAIR}:${UNDERLYING_SELECTOR}`] = () => fraxUnderlying;
    const network = installAdapterNetwork(spec);

    const runPromise = runResupply({ network });
    await vi.waitFor(() => {
      expect(network.requests.length).toBeGreaterThan(0);
    });
    resolveCurveUnderlying(CRVUSD);
    resolveFraxUnderlying(FRXUSD);

    const { result } = await runPromise;
    expect(result.metadata).toMatchObject({
      pairCount: 2,
      activePairCount: 2,
      totalBorrowUsd: 100,
      totalCollateralAssetsUsd: 100,
    });
    const underlyingCalls = network.rpcCalls.filter((call) => call.selector === UNDERLYING_SELECTOR);
    expect(underlyingCalls.map((call) => call.contract)).toEqual([CURVE_PAIR.toLowerCase(), FRAX_PAIR.toLowerCase()]);
    expect(underlyingCalls.every((call) => call.viaMulticall)).toBe(true);
  });

  it("reads reviewed pairs and converts collateral shares to assets onchain", async () => {
    const { result, network } = await runResupply({
      pairs: [
        ...DEFAULT_PAIRS,
        { key: "PAIR_FRAXLEND_SUSDE_FRXUSD", address: EMPTY_PAIR },
      ],
      network: resupplyNetwork(
        {
          [CURVE_PAIR]: curvePairAnswers(75n, 50n),
          [FRAX_PAIR]: fraxPairAnswers(25n),
          [EMPTY_PAIR]: pairAnswers({
            underlying: FRXUSD,
            collateral: EMPTY_COLLATERAL,
            vaultAsset: FRXUSD,
          }),
        },
        { guard: { ...DEFAULT_GUARD, reUsdOraclePrice: 990_000_000_000_000_000n } },
      ),
    });

    expect(result.slices).toEqual([curveSlice(60), fraxSlice(40)]);
    expect(result.warnings).toBeUndefined();
    expect(result.metadata).toMatchObject({
      totalBorrowUsd: 100,
      totalCollateralAssetsUsd: 100,
      redemption: pairCapacity(75, "cohort-limited", "whitelisted-primary", 0.99),
      pairCount: 3,
      activePairCount: 2,
    });
    // Two batched multicalls (guard + pairs, then collateral conversion): 15
    // first-stage members plus 9 second-stage members, no stray direct reads.
    expect(network.rpcCalls).toHaveLength(24);
    expect(network.rpcCalls.every((call) => call.viaMulticall)).toBe(true);
  });

  it.each([
    [GUARD_ENABLED_SELECTOR, 2n],
    [PERMISSIONLESS_PRICE_THRESHOLD_SELECTOR, `0x${"01".repeat(64)}`],
    [REUSD_ORACLE_PRICE_SELECTOR, null],
    [GET_MAX_REDEEMABLE_DEBT_SELECTOR, `0x${"01".repeat(64)}`],
  ] as const)("withholds only redemption telemetry when handler read %s is unavailable or malformed", async (selector, value) => {
    const networkSpec = resupplyNetwork({
      [CURVE_PAIR]: pairAnswers({
        underlying: CRVUSD, collateral: CURVE_COLLATERAL,
        totalBorrowAmount: 60n * WAD, totalCollateralShares: 60n * WAD, collateralAssets: 60n * WAD,
      }),
      [FRAX_PAIR]: pairAnswers({
        underlying: FRXUSD, collateral: FRAX_COLLATERAL,
        totalBorrowAmount: 40n * WAD, totalCollateralShares: 40n * WAD, collateralAssets: 40n * WAD,
      }),
    });
    const { result, network } = await runResupply({
      network: { ...networkSpec, rpc: { ...networkSpec.rpc, [`${REDEMPTION_HANDLER}:${selector}`]: value } },
    });
    expect(result.slices.map(({ pct, coinId }) => ({ pct, coinId }))).toEqual([
      { pct: 60, coinId: "crvusd-curve" }, { pct: 40, coinId: "frxusd-frax" },
    ]);
    expect(result.metadata?.totalCollateralAssetsUsd).toBe(100);
    expect(result.metadata?.redemption).toBeUndefined();
    expectAdapterWarning(result, "resupply-redemption-telemetry-failed", "degraded");
    expect(network.rpcCalls).toHaveLength(17);
    expect(network.rpcCalls.every((call) => call.viaMulticall)).toBe(true);
  });

  it.each([
    { name: "the wrapper underlying reports 8 decimals", frxUsdDecimals: 8n, expectedFraxUsd: 40 },
    { name: "the wrapper underlying reports 18 decimals", frxUsdDecimals: 18n, expectedFraxUsd: 40 },
  ])("values each pair at its verified underlying decimals when $name", async ({ frxUsdDecimals, expectedFraxUsd }) => {
    const { result } = await runWithFraxDecimals(frxUsdDecimals, 10n ** frxUsdDecimals);

    expect(result.metadata).toMatchObject({
      totalBorrowUsd: 75,
      totalCollateralAssetsUsd: 60 + expectedFraxUsd,
    });
    expect(result.slices).toEqual([curveSlice(60), fraxSlice(40)]);
  });

  it.each([
    {
      name: "an underlying decimals() read fails",
      decimalsResult: null,
      vaultAsset: FRXUSD,
      expected: /decimals\(\) for .* call failed/,
    },
    {
      name: "the collateral vault reports a different asset",
      decimalsResult: 18n,
      vaultAsset: CRVUSD,
      expected: /asset\(\) mismatch/,
    },
  ])("fails closed when $name", async ({ decimalsResult, vaultAsset, expected }) => {
    await expect(runWithFraxDecimals(decimalsResult, WAD, vaultAsset)).rejects.toThrow(expected);
  });
});

const CONTROLLER = "0x1337F001E280420EcCe9E7B934Fa07D67fdb62CD";
const MONEY = "0x69420f9E38a4e60a62224C489be4BF7a94402496";
function marketAddress(suffix: string): `0x${string}` {
  return `0x${suffix.padStart(40, "0")}`;
}
const [WBTC, WETH, WSTETH] = ["1", "2", "3"].map(marketAddress);
const [OP1, OP2, OP3] = ["a1", "a2", "a3"].map(marketAddress);
const [AMM1, AMM2, AMM3] = ["b1", "b2", "b3"].map(marketAddress);
const [REGULATOR, IDLE_PEG_KEEPER, PEG_KEEPER, PEG_POOL] = ["c1", "c2", "c3", "c4"].map(marketAddress);
const OP_FRAX = "0x2e3d870790dc77a83dd1d18184acc7439a53f475";
const BANDS_Y_SELECTOR = toFunctionSelector("bands_y(int256)");
const BANDS_X_SELECTOR = toFunctionSelector("bands_x(int256)");

const CONTROLLER_ABI = parseAbi([
  "function get_market_count() view returns (uint256)",
  "function get_all_markets() view returns (address[])",
]);
const OPERATOR_ABI = parseAbi([
  "function COLLATERAL_TOKEN() view returns (address)",
  "function AMM() view returns (address)",
  "function total_debt() view returns (uint256)",
]);
const LLAMMA_ABI = parseAbi([
  "function min_band() view returns (int256)",
  "function max_band() view returns (int256)",
  "function active_band() view returns (int256)",
  "function bands_x(int256) view returns (uint256)",
  "function bands_y(int256) view returns (uint256)",
]);
const ERC20_ABI = parseAbi([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
]);

function word(value: bigint | number): `0x${string}` {
  return encodeAbiParameters(parseAbiParameters("uint256"), [BigInt(value)]);
}

function intWord(value: bigint): `0x${string}` {
  return encodeAbiParameters(parseAbiParameters("int256"), [value]);
}

function addressWord(address: `0x${string}`): `0x${string}` {
  return encodeAbiParameters(parseAbiParameters("address"), [address]);
}

function stringWord(value: string): `0x${string}` {
  return encodeAbiParameters(parseAbiParameters("string"), [value]);
}

function addressListWord(addresses: readonly `0x${string}`[]): `0x${string}` {
  return encodeAbiParameters(parseAbiParameters("address[]"), [addresses]);
}

function bandOf(call: AdapterRpcCall): number {
  return Number(decodeFunctionData({ abi: LLAMMA_ABI, data: call.data as `0x${string}` }).args?.[0]);
}

const MONEY_NOW_SEC = 1_757_003_600;
const PRICE_ENDPOINT = "https://coins.llama.fi/prices/current";

interface Scenario {
  moneyPrice?: number;
  arbitrumDebt: [bigint, bigint];
  baseDebt: bigint;
  baseSoftLiquidatedMoney: bigint;
  missingPriceFor?: string;
}

interface MoneyNetworkOptions {
  /**
   * Replace the arbitrum WBTC market's two fixed bands with a `0..maxBand`
   * span routed by selector, so a test can exercise many bands without one
   * hand-written route per band.
   */
  wbtc?: {
    maxBand: number;
    activeBand: number;
    bandY: (band: number) => bigint;
    bandX: (band: number) => bigint;
  };
  /** Relabel the arbitrum WBTC market's collateral symbol. */
  wbtcSymbol?: string;
  /** Pair an indebted optimism PegKeeper's pool with this coin. */
  pegKeeperCoin?: `0x${string}`;
}

const ARB_SUPPLY = 5_000_000n * WAD;
const BASE_SUPPLY = 5_000_000n * WAD;
const OP_SUPPLY = 100n * WAD;

function moneyNetwork(
  scenario: Partial<Scenario> = {},
  marketCountOverride = 2,
  options: MoneyNetworkOptions = {},
): AdapterNetworkSpec {
  const moneyPrice = scenario.moneyPrice ?? 1;
  const [arbDebt1, arbDebt2] = scenario.arbitrumDebt ?? [1_000n * WAD, 0n];
  const baseDebt = scenario.baseDebt ?? 500n * WAD;
  const rpc: NonNullable<AdapterNetworkSpec["rpc"]> = {};

  const put = (
    chain: string,
    contract: string,
    abi: Abi,
    fn: string,
    args: readonly unknown[],
    result: `0x${string}`,
  ) => {
    const data = encodeFunctionData({ abi, functionName: fn, args });
    rpc[`${chain}:${contract}:${data}`] = result;
  };

  function controller(chain: string, markets: `0x${string}`[], supply: bigint, count = markets.length) {
    put(chain, CONTROLLER, CONTROLLER_ABI, "get_market_count", [], word(count));
    put(chain, CONTROLLER, CONTROLLER_ABI, "get_all_markets", [], addressListWord(markets));
    put(chain, MONEY, ERC20_ABI, "totalSupply", [], word(supply));
    rpc[`${chain}:${CONTROLLER}:peg_keeper_regulator()`] = addressWord(REGULATOR);
    const keepers = chain === "optimism" && options.pegKeeperCoin ? [IDLE_PEG_KEEPER, PEG_KEEPER] : [];
    rpc[`${chain}:${REGULATOR}:get_peg_keepers_with_debt_ceilings()`] =
      encodeAbiParameters(parseAbiParameters("address[], uint256[]"), [keepers, keepers.map(() => WAD)]);
  }

  function market(
    chain: string, operator: string, amm: `0x${string}`, token: `0x${string}`,
    symbol: string, decimals: number, debt: bigint, [min, max, active]: [number, number, number],
  ) {
    put(chain, operator, OPERATOR_ABI, "COLLATERAL_TOKEN", [], addressWord(token));
    put(chain, operator, OPERATOR_ABI, "AMM", [], addressWord(amm));
    put(chain, operator, OPERATOR_ABI, "total_debt", [], word(debt));
    put(chain, token, ERC20_ABI, "symbol", [], stringWord(symbol));
    put(chain, token, ERC20_ABI, "decimals", [], word(decimals));
    put(chain, amm, LLAMMA_ABI, "min_band", [], intWord(BigInt(min)));
    put(chain, amm, LLAMMA_ABI, "max_band", [], intWord(BigInt(max)));
    put(chain, amm, LLAMMA_ABI, "active_band", [], intWord(BigInt(active)));
  }

  controller("arbitrum", [OP1, OP2], ARB_SUPPLY, marketCountOverride);
  const { wbtc } = options;
  market("arbitrum", OP1, AMM1, WBTC, options.wbtcSymbol ?? "WBTC", 8, arbDebt1,
    [0, wbtc?.maxBand ?? 1, wbtc?.activeBand ?? 0]);
  if (wbtc == null) {
    put("arbitrum", AMM1, LLAMMA_ABI, "bands_y", [0n], word(500_000n * 10n ** 12n));
    put("arbitrum", AMM1, LLAMMA_ABI, "bands_x", [0n], word(0n));
    put("arbitrum", AMM1, LLAMMA_ABI, "bands_y", [1n], word(1n * WAD));
  } else {
    rpc[`arbitrum:${AMM1}:bands_y(int256)`] = (call) => word(wbtc.bandY(bandOf(call)));
    rpc[`arbitrum:${AMM1}:bands_x(int256)`] = (call) => word(wbtc.bandX(bandOf(call)));
  }
  market("arbitrum", OP2, AMM2, WETH, "WETH", 18, arbDebt2, [-1, 0, -1]);
  put("arbitrum", AMM2, LLAMMA_ABI, "bands_y", [-1n], word(0n));
  put("arbitrum", AMM2, LLAMMA_ABI, "bands_x", [-1n], word(0n));
  put("arbitrum", AMM2, LLAMMA_ABI, "bands_y", [0n], word(10n * WAD));

  controller("base", [OP3], BASE_SUPPLY);
  market("base", OP3, AMM3, WSTETH, "WSTETH", 18, baseDebt, [5, 5, 5]);
  put("base", AMM3, LLAMMA_ABI, "bands_y", [5n], word(50n * WAD));
  put("base", AMM3, LLAMMA_ABI, "bands_x", [5n], word(scenario.baseSoftLiquidatedMoney ?? 2n * WAD));

  controller("optimism", [], OP_SUPPLY);
  if (options.pegKeeperCoin) Object.assign(rpc, {
    [`optimism:${IDLE_PEG_KEEPER}:POOL()`]: addressWord(marketAddress("d9")),
    [`optimism:${IDLE_PEG_KEEPER}:debt()`]: 0n,
    [`optimism:${PEG_KEEPER}:POOL()`]: addressWord(PEG_POOL),
    [`optimism:${PEG_KEEPER}:debt()`]: 1_000n * WAD,
    [`optimism:${PEG_POOL}:coins(uint256)`]: ({ data }: AdapterRpcCall) => addressWord(data.endsWith("1") ? MONEY : options.pegKeeperCoin!),
    [`optimism:${PEG_POOL}:get_balances()`]: encodeAbiParameters(parseAbiParameters("uint256[]"), [[600n * WAD, 400n * WAD]]),
    [`optimism:${PEG_POOL}:totalSupply()`]: 1_000n * WAD,
    [`optimism:${PEG_POOL}:balanceOf(address)`]: 500n * WAD,
  });

  const arbAssets = [`arbitrum:${WBTC.toLowerCase()}`, `arbitrum:${WETH.toLowerCase()}`];
  const baseAsset = `base:${WSTETH.toLowerCase()}`;
  const moneyKeys = ["arbitrum", "base", "optimism"].map((chain) => `${chain}:${MONEY.toLowerCase()}`);
  const priceMap = new Map<string, number>([
    [arbAssets[0], 100_000], [arbAssets[1], 3_000], [baseAsset, 4_000],
  ]);
  for (const key of moneyKeys) priceMap.set(key, moneyPrice);
  const missing = scenario.missingPriceFor?.toLowerCase();
  if (missing === "money:arbitrum") {
    priceMap.delete(moneyKeys[0]);
  } else if (missing) {
    for (const key of priceMap.keys()) {
      if (key.endsWith(`:${missing}`)) priceMap.delete(key);
    }
  }

  const json: NonNullable<AdapterNetworkSpec["json"]> = {};
  const addPriceRoute = (assets: readonly string[]) => {
    const sorted = [...assets].sort();
    const coins = Object.fromEntries(
      sorted
        .filter((asset) => priceMap.has(asset))
        .map((asset) => [asset, { price: priceMap.get(asset), timestamp: MONEY_NOW_SEC, confidence: 1 }]),
    );
    json[`${PRICE_ENDPOINT}/${sorted.join(",")}`] = { coins };
  };
  addPriceRoute(arbAssets);
  addPriceRoute([baseAsset]);
  addPriceRoute(moneyKeys);
  priceMap.set(`optimism:${OP_FRAX}`, 0.99);
  addPriceRoute([`optimism:${OP_FRAX}`]);

  return { rpc, json, block: { timestamp: 1_757_000_000 } };
}

const ARCHIVED_MONEY_COIN = {
  id: "money-defi-money", name: "defi.money", symbol: "MONEY",
  contracts: ["arbitrum", "optimism", "base"].map((chain) => ({ chain, address: "0x69420f9e38a4e60a62224c489be4bf7a94402496", decimals: 18 })),
  liveReservesConfig: {
    adapter: "money-llamma", version: 1, semantics: "collateral-mix", breakerScope: "money-defi-money",
    display: { url: "https://docs.defi.money/", label: "defi.money" },
    inputs: { primary: { kind: "onchain-evm", chain: "arbitrum", rpcMode: "public-rpc" } },
  },
} as unknown as Parameters<typeof runAdapter>[1];

function runMoney(network: AdapterNetworkSpec) {
  return runAdapter("money-llamma", ARCHIVED_MONEY_COIN, { network, nowSec: MONEY_NOW_SEC });
}

async function fetchMoneyFixture(scenario: Partial<Scenario> = {}, marketCountOverride = 2) {
  return (await runMoney(moneyNetwork(scenario, marketCountOverride))).result;
}

describe("money-llamma adapter", () => {
  it("census across all three chains into priced collateral slices against MONEY debt", async () => {
    const output = await fetchMoneyFixture();

    expect(output.slices).toHaveLength(3);
    const byKey = Object.fromEntries(output.slices.map((slice) => [slice.sourceKey, slice]));
    for (const [sourceKey, name, value, risk] of [
      ["money-llamma:wbtc", "Custodied BTC (WBTC)", 150_000, "medium"],
      ["money-llamma:weth", "ETH", 30_000, "very-low"],
      ["money-llamma:wsteth", "wstETH", 200_000, "low"],
    ] as const) {
      expect(byKey[sourceKey]).toEqual({ sourceKey, name, pct: expect.closeTo(value / 380_000 * 100, 1), risk });
    }
    expect(output.metadata).toMatchObject({
      freshnessMode: "not-applicable",
      totalReserveUsd: 380_000,
      totalLiabilitiesUsd: 1_500,
      supplyTokens: 10_000_100,
      supplyUsd: 10_000_100,
      moneyPriceUsd: 1,
      marketCount: 3,
      unknownExposurePct: 0,
      observedBlock: { chain: "arbitrum", number: expect.any(Number), timestamp: 1_757_000_000 },
    });
    expect(output.metadata?.collateralizationRatio).toBeUndefined();
    expect(output.metadata?.ratioUnavailableReason).toBe("not-comparable");
    expect(output.metadata?.details).toMatchObject({
      proofKind: "defi-money-llamma-onchain-census",
      liabilityValuation: "market",
      softLiquidatedMoneyTokens: 2,
    });
    expect(output.metadata?.allChainBlocks).toHaveLength(3);
    expectWarnings(output, []);
  });

  it("backs PegKeeper-minted MONEY with the PegKeeper's share of the paired stablecoin", async () => {
    const { result } = await runMoney(moneyNetwork({ baseSoftLiquidatedMoney: 0n }, 2, { pegKeeperCoin: OP_FRAX }));
    // Half of a 600 FRAX / 400 MONEY pool: 300 FRAX backs, 200 MONEY is still the protocol's.
    expect(result.slices.find((slice) => slice.sourceKey === "money-llamma:peg-keeper-frax")).toMatchObject({
      name: "FRAX in PegKeeper Curve pools", pct: expect.closeTo(297 / 380_297 * 100, 6), coinId: "frax-frax", depType: "collateral",
    });
    expect(result.metadata).toMatchObject({
      totalReserveUsd: 380_297,
      totalLiabilitiesTokens: 1_500 + 1_000 - 200,
      ratioUnavailableReason: "not-comparable",
    });
  });

  it("stops on a PegKeeper pool coin that was not reviewed", async () => {
    await expect(runMoney(moneyNetwork({}, 2, { pegKeeperCoin: WETH }))).rejects.toThrow("not a reviewed MONEY pair");
  });

  it("publishes an off-par MONEY price as info and market-values the debt", async () => {
    const output = await fetchMoneyFixture({ moneyPrice: 1.02, baseSoftLiquidatedMoney: 0n });

    expect(output.metadata?.moneyPriceUsd).toBe(1.02);
    expect(output.metadata?.totalLiabilitiesUsd).toBeCloseTo(1_500 * 1.02, 5);
    expect(output.metadata?.collateralizationRatio).toBeCloseTo(380_000 / (1_500 * 1.02), 5);
    expectWarnings(output, ["money-off-par"]);
  });

  it("values the MONEY debt liability at par when DefiLlama has no MONEY price", async () => {
    // The adapter reads its MONEY quote from the first chain leg; with no
    // usable quote the debt falls back to par while collateral stays
    // DefiLlama-priced.
    const output = await fetchMoneyFixture({ missingPriceFor: "money:arbitrum", baseSoftLiquidatedMoney: 0n });

    expect(output.metadata?.moneyPriceUsd).toBeUndefined();
    expect(output.metadata?.totalReserveUsd).toBe(380_000);
    expect(output.metadata?.totalLiabilitiesUsd).toBe(1_500);
    expect(output.metadata?.supplyUsd).toBe(10_000_100);
    expect(output.metadata?.collateralizationRatio).toBeCloseTo(380_000 / 1_500, 5);
    expect(output.metadata?.details).toMatchObject({ liabilityValuation: "par" });
    expectWarnings(output, ["defillama-quote-missing", "liability-valued-at-par"]);
  });

  it.each([0n, 2n])("checks the coverage shortfall only when %s MONEY was converted inside LLAMMA", async (convertedMoney) => {
    const output = await fetchMoneyFixture({
      baseDebt: 379_001n * WAD,
      baseSoftLiquidatedMoney: convertedMoney * WAD,
    });

    expect(output.metadata?.totalLiabilitiesUsd).toBe(380_001);
    expect(output.metadata?.totalReserveUsd).toBe(380_000);
    expect(output.metadata?.details?.softLiquidatedMoneyTokens).toBe(Number(convertedMoney));
    if (convertedMoney === 0n) {
      expect(output.metadata?.collateralizationRatio).toBeCloseTo(380_000 / 380_001, 8);
      expectWarnings(output, ["reserve-undercollateralized"]);
    } else {
      expect(output.metadata?.collateralizationRatio).toBeUndefined();
      expect(output.metadata?.ratioUnavailableReason).toBe("not-comparable");
      expect(output.metadata?.details?.coverageUnavailableReason).toBe("soft-liquidation-debt-unmatched");
      expectWarnings(output, []);
    }
  });

  it.each([["ARB", 0], ["LINK", 150_000 / 380_000 * 100]])("counts unreviewed other-bucket collateral %s as unknown exposure", async (symbol, unknown) => {
    const run = await runMoney(moneyNetwork({}, 2, { wbtcSymbol: symbol }));
    expect(run.result.slices.map((slice) => slice.sourceKey)).toContain(`money-llamma:other-${symbol.toLowerCase()}`);
    expect(run.result.metadata?.unknownExposurePct).toBeCloseTo(unknown, 9);
  });

  it("fails closed when a collateral token has no DefiLlama price", async () => {
    await expect(fetchMoneyFixture({ missingPriceFor: WSTETH })).rejects.toThrow("missing DefiLlama price");
  });

  it("fails closed when the controller market list disagrees with its count", async () => {
    await expect(fetchMoneyFixture({}, 3)).rejects.toThrow("get_all_markets returned 2 entries for count 3");
  });

  it("reads LLAMMA collateral at or above the active band and MONEY at or below it", async () => {
    const run = await runMoney(moneyNetwork({}, 2, {
      wbtc: {
        maxBand: 9,
        activeBand: 4,
        // Nonzero on every band, so reading an axis outside its side would inflate the totals.
        bandY: (band) => BigInt(band + 1) * 10n ** 16n,
        bandX: () => WAD,
      },
    }));

    // WBTC bands 4..9 hold (5 + 6 + 7 + 8 + 9 + 10) / 100 BTC at $100 000;
    // bands 0..4 hold one MONEY each, plus the base market's 2.
    expect(run.result.metadata).toMatchObject({ totalReserveUsd: 45_000 + 30_000 + 200_000 });
    expect(run.result.metadata?.details).toMatchObject({ softLiquidatedMoneyTokens: 5 + 2, bandReadCount: 10 + 2 + 1 });
    const wbtcBandCalls = run.network.rpcCalls.filter((call) => call.contract.toLowerCase() === AMM1.toLowerCase());
    expect(wbtcBandCalls.filter((call) => call.selector === BANDS_Y_SELECTOR).map(bandOf)).toEqual([4, 5, 6, 7, 8, 9]);
    expect(wbtcBandCalls.filter((call) => call.selector === BANDS_X_SELECTOR).map(bandOf)).toEqual([0, 1, 2, 3, 4]);
  });

  it("fits a wide band span into bounded Multicall3 pages", async () => {
    const run = await runMoney(moneyNetwork({}, 2, {
      wbtc: { maxBand: 2_047, activeBand: 0, bandY: () => 500_000n * 10n ** 12n, bandX: () => 0n },
    }));
    const arbitrumUrl = primaryRpcUrl(run.network.chainRpcs.get("arbitrum")) ?? "";
    expect(arbitrumUrl).not.toBe("");
    // 2 048 collateral reads plus the active band's MONEY read for WBTC and
    // 3 WETH reads = 2 052 band reads on top of one validated latest header and the
    // head/PegKeeper roster/operators/metadata rounds. They must fit two Multicall3 pages
    // (2 000 calls each); per-band or 500-call batching would make this
    // count larger.
    const arbitrumPosts = run.network.requests.filter((request) => request.url.startsWith(arbitrumUrl)).length;
    expect(arbitrumPosts).toBe(1 + 4 + 2);
    expect(run.network.rpcCalls.filter((call) =>
      !call.viaMulticall && (call.selector === BANDS_Y_SELECTOR || call.selector === BANDS_X_SELECTOR)
    )).toHaveLength(0);
    expect(run.network.unmatched).toHaveLength(0);
    expect(run.result.metadata?.details).toMatchObject({ bandReadCount: 2_048 + 2 + 1 });
  });
});

const ETHEREUM_RPC = "https://ethereum-rpc.publicnode.com";
const BLOCK = { number: 12_345, timestamp: 1_776_154_391 };
const YAMATO_NOW_SEC = BLOCK.timestamp + 30;
const WETH_ADDRESS = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const ETH_PRICE_KEY = `ethereum:${WETH_ADDRESS.toLowerCase()}`;
const ETH_PRICE_URL = `https://coins.llama.fi/prices/current/${ETH_PRICE_KEY}`;
const YAMATO_GET_STATES_SELECTOR = toFunctionSelector("getStates()");
const YAMATO_PRICE_FEED_SELECTOR = toFunctionSelector("priceFeed()");
const YAMATO_ADDRESS = "0x1111111111111111111111111111111111111111" as const;
const PRICE_FEED_ADDRESS = "0x2222222222222222222222222222222222222222" as const;
const PRIORITY_REGISTRY_ADDRESS = "0x3333333333333333333333333333333333333333" as const;

function encodeStates() {
  return encodeAbiParameters(parseAbiParameters("uint256, uint256, uint8, uint8, uint8, uint8"),
    [100n * WAD, 20_000_000n * WAD, 130, 80, 20, 1]);
}


type NetworkOptions = {
  responses?: Record<string, `0x${string}` | null>;
  ethPrice?: number | null;
};

function installYamatoNetwork(options: NetworkOptions = {}): AdapterNetwork {
  const rpc: Record<string, AdapterRpcValue> = {};
  function read(contract: string, selector: string, result: `0x${string}`) {
    const override = options.responses?.[selector];
    rpc[`ethereum:${contract}:${selector}`] = override === undefined ? result : override;
  }
  read(YAMATO_ADDRESS, YAMATO_GET_STATES_SELECTOR, encodeStates());
  read(YAMATO_ADDRESS, YAMATO_PRICE_FEED_SELECTOR, addressWord(PRICE_FEED_ADDRESS));
  read(PRICE_FEED_ADDRESS, toFunctionSelector("getPrice()"), word(400_000n * WAD));
  read(YAMATO_ADDRESS, toFunctionSelector("paused()"), word(0n));
  read(YAMATO_ADDRESS, toFunctionSelector("priorityRegistry()"), addressWord(PRIORITY_REGISTRY_ADDRESS));
  read(PRIORITY_REGISTRY_ADDRESS, toFunctionSelector("yamato()"), addressWord(YAMATO_ADDRESS));
  read(PRIORITY_REGISTRY_ADDRESS, toFunctionSelector("getRedeemablesCap()"), word(0n));
  const quote = options.ethPrice === null
    ? {}
    : {
        [ETH_PRICE_KEY]: {
          price: options.ethPrice ?? 3_000,
          timestamp: YAMATO_NOW_SEC,
          confidence: 1,
        },
      };
  return installAdapterNetwork({
    chains: { ethereum: ETHEREUM_RPC },
    block: BLOCK,
    rpc,
    json: { [ETH_PRICE_URL]: { coins: quote } },
  });
}

async function fetchYamatoFixture(
  network = installYamatoNetwork(),
  params: Record<string, unknown> = {},
) {
  const { result } = await runAdapter("yamato", "cjpy-yamato", {
    network,
    nowSec: YAMATO_NOW_SEC,
    params: { yamatoAddress: YAMATO_ADDRESS, ...params },
  });
  return result;
}


describe("decodeYamatoGetStates", () => {
  it("rejects malformed raw call data", () => {
    expect(() => decodeYamatoGetStates("0x1234")).toThrow();
  });
});

function yamatoState(collateral: bigint, debt: bigint) {
  return {
    totalCollateralRaw: collateral * WAD,
    totalDebtRaw: debt * WAD,
    mcrPct: 130, rrrPct: 80, srrPct: 20, grrPct: 1,
  };
}

describe("adaptYamatoStates", () => {
  function redemption(capJpy: bigint) {
    return { paused: false, priorityRegistryAddress: PRIORITY_REGISTRY_ADDRESS, redeemableCapJpyRaw: capJpy * WAD };
  }

  function withCap(capJpy: bigint) {
    return adaptYamatoStates(yamatoState(100n, 20_000_000n), {
      ethJpyPriceRaw: 400_000n * WAD, ethPriceUsd: 3_000, redemption: redemption(capJpy),
    });
  }

  it("models Yamato as one ETH reserve slice with JPY debt and CR metadata", () => {
    const result = adaptYamatoStates(
      yamatoState(100n, 20_000_000n),
      {
        yamatoAddress: YAMATO_ADDRESS,
        priceFeedAddress: PRICE_FEED_ADDRESS,
        ethJpyPriceRaw: 400_000n * WAD,
      },
    );

    expect(result.slices).toEqual([expectedSlice("yamato:eth", "ETH", 100, "very-low")]);
    expect(result.metadata).toMatchObject({
      freshnessMode: "not-applicable",
      details: {
        proofKind: "yamato-get-states",
        freshnessReason: "same-run-onchain-state",
      },
      yamatoAddress: YAMATO_ADDRESS,
      priceFeedAddress: PRICE_FEED_ADDRESS,
      totalCollateralRaw: "100000000000000000000",
      totalDebtRaw: "20000000000000000000000000",
      totalCollateralEth: 100,
      totalDebtJpy: 20_000_000,
      ethJpyPriceRaw: "400000000000000000000000",
      ethJpyPrice: 400_000,
      totalCollateralJpy: 40_000_000,
      collateralizationRatio: 2,
      collateralizationRatioPct: 200,
      collateralizationRatioPerTenThousand: 20_000,
      mcrRaw: 130,
      rrrRaw: 80,
      srrRaw: 20,
      grrRaw: 1,
      minimumCollateralRatio: 1.3,
      minimumCollateralRatioPct: 130,
      minimumCollateralRatioPerTenThousand: 13_000,
      redemptionReserveRatePct: 80,
      sweepReserveRatePct: 20,
      gasReserveRatePct: 1,
      redemption: {
        freshnessKind: "same-run-onchain",
        holderEligibility: "any-holder",
        settlementDelaySec: 0,
        sourceUrls: [
          "https://docs.yamato.fi/v/en",
          "https://github.com/DeFiGeek-Community/yamato",
        ],
      },
    });
    // No same-run paused() probe means the route status is withheld, not assumed open.
    expectNoRedemptionFields(result, "routeStatus", "routeStatusSource");
  });

  it("degrades redemption route metadata when system CR is below MCR", () => {
    const result = adaptYamatoStates(yamatoState(1n, 100_000n), {
      ethJpyPriceRaw: 100_000n * WAD, redemption: redemption(0n),
    });

    expectRedemption(result, {
      routeStatus: "degraded",
      routeStatusSource: "onchain",
      routeStatusReason: expect.stringContaining("below MCR"),
    });
  });

  // 60m JPY is 150 ETH at the oracle price, above the 100 ETH held, and a 3x share of
  // the 20m JPY debt that the unit-ratio field cannot carry.
  it.each([[60_000_000n, 300_000, undefined], [20_000_000n, 150_000, 1]])("bounds a %s JPY redeemable cap by measured collateral and debt", (capJpy, capacityUsd, ratio) => {
    const { metadata } = withCap(capJpy);
    expect(metadata?.redemption).toMatchObject({ capacityUsd, routeStatusSource: "onchain" });
    expect(metadata?.redemption?.capacityRatioOfSupply).toBe(ratio);
    if (ratio === undefined) expect(metadata?.redeemableCapEth).toBe(100);
  });

  it.each([[0n, 1n, "collateral"], [1n, 0n, "debt"]])("fails closed when getStates() reports %s collateral and %s debt", (collateral, debt, zero) => {
    expect(() => adaptYamatoStates(yamatoState(collateral, debt))).toThrow(`yamato getStates() returned zero ${zero}`);
  });
});

describe("fetchYamatoReserves", () => {
  function fetchWithCap(options: NetworkOptions = {}) {
    return fetchYamatoFixture(installYamatoNetwork({
      ...options,
      responses: { [toFunctionSelector("getRedeemablesCap()")]: word(6_500_000n * WAD), ...options.responses },
    }));
  }

  it("rejects a malformed slice instead of silently defaulting it", async () => {
    await expect(fetchYamatoFixture(installYamatoNetwork(), { slice: { name: "ETH" } }))
      .rejects.toThrow("yamato adapter params invalid");
  });

  it("reads getStates(), resolves the price feed, and adapts same-run on-chain state", async () => {
    const result = await fetchYamatoFixture();

    expect(result.metadata?.observedBlock).toEqual({ chain: "ethereum", number: BLOCK.number, timestamp: BLOCK.timestamp });
    expect(result.metadata).toMatchObject({ totalCollateralEth: 100, totalDebtJpy: 20_000_000, ethJpyPrice: 400_000, collateralizationRatio: 2 });
  });

  it("uses a configured price feed address without calling priceFeed()", async () => {
    const network = installYamatoNetwork();
    const result = await fetchYamatoFixture(network, { priceFeedAddress: PRICE_FEED_ADDRESS });

    expect(network.rpcCalls.some(
      (call) => call.contract === YAMATO_ADDRESS.toLowerCase() && call.selector === YAMATO_PRICE_FEED_SELECTOR,
    )).toBe(false);
    expect(result.metadata?.priceFeedAddress).toBe(PRICE_FEED_ADDRESS);
  });

  it("fails when getStates() is unreadable", async () => {
    const network = installYamatoNetwork({ responses: { [YAMATO_GET_STATES_SELECTOR]: null } });

    await expect(fetchYamatoFixture(network)).rejects.toThrow("yamato getStates() call failed");
  });

  it("publishes an open redemption route priced from the same-run redeemables cap", async () => {
    const result = await fetchWithCap();

    expect(result.warnings).toBeUndefined();
    expect(result.metadata).toMatchObject({
      priorityRegistryAddress: PRIORITY_REGISTRY_ADDRESS.toLowerCase(),
      redeemableCapJpy: 6_500_000,
      redeemableCapEth: 16.25,
      ethPriceUsd: 3_000,
      redemption: {
        capacityUsd: 48_750,
        capacityKind: "live-direct-bounded",
        capacityRatioOfSupply: 0.325,
        routeStatus: "open",
        routeStatusSource: "onchain",
      },
    });
  });

  it("publishes a zero capacity without pricing ETH when no pledge is redeemable", async () => {
    const network = installYamatoNetwork();
    const result = await fetchYamatoFixture(network);

    expect(network.requests.some(({ url }) => url.replace(/\/$/, "") === ETH_PRICE_URL)).toBe(false);
    expect(result.warnings).toBeUndefined();
    expectRedemption(result, {
      capacityUsd: 0,
      capacityKind: "live-direct-bounded",
      capacityRatioOfSupply: 0,
      routeStatus: "open",
    });
  });

  it("withholds capacity when the priority registry does not bind back to the Yamato proxy", async () => {
    const result = await fetchWithCap({
      responses: { [toFunctionSelector("yamato()")]: addressWord(PRICE_FEED_ADDRESS) },
    });

    expectNoRedemptionFields(result, "capacityUsd");
    expect(result.metadata).not.toHaveProperty("redeemableCapJpy");
    expectNoRedemptionFields(result, "routeStatus", "routeStatusSource");
    expectWarningCodes(result, "yamato-redeemables-cap-unreadable");
  });

  it("withholds capacity when ETH/USD is unavailable for a non-zero cap", async () => {
    const result = await fetchWithCap({ ethPrice: null });

    expectNoRedemptionFields(result, "capacityUsd");
    expectRedemption(result, { capacityRatioOfSupply: 0.325 });
    expectWarningCodes(result, "defillama-quote-missing", "yamato-eth-price-unavailable");
  });

  it("reports the route as paused when Yamato paused() is true", async () => {
    const network = installYamatoNetwork({ responses: { [toFunctionSelector("paused()")]: word(1n) } });
    const result = await fetchYamatoFixture(network);

    expectRedemption(result, {
      routeStatus: "paused",
      routeStatusSource: "onchain",
      routeStatusReason: expect.stringContaining("whenNotPaused"),
    });
  });
});

const CORE = "0x5513224daaeabca31af5280727878d52097afa05";
const GSM = "0xe9ac5231faecb633da0fe85fcb2785b8363427d2";
const MODULE = "0x3333333333333333333333333333333333333333";
const GHO_TOKEN = "0x40D16FC0246aD3160Ccc09B8D0D3A2cD28aE6C2f";
function sample(): GhoFacilitatorData {
  return {
    facilitators: [
      { address: CORE, label: "CoreGhoDirectMinter", bucketLevel: 100n * WAD, bucketCapacity: 200n * WAD },
      { address: GSM, label: "GhoDirectFacilitator GSMs Mainnet", bucketLevel: 100n * WAD, bucketCapacity: 200n * WAD },
    ],
    trackedModules: [{
      address: MODULE, facilitatorAddress: GSM, label: "USDC GSM", coinId: "usdc-circle", depType: "collateral",
      risk: "low", currentBackingGho: 100n * WAD, isFrozen: false, isSeized: false, buyFeeBps: 7,
    }],
    totalSupply: 200n * WAD,
  };
}

const CONFIG: LiveReservesConfig = {
  adapter: "gho", version: 2, semantics: "protocol-reserve",
  inputs: { primary: { kind: "onchain-evm", chain: "ethereum", rpcMode: "public-rpc" } },
  params: { gsmModules: [{ address: MODULE, facilitatorAddress: GSM, label: "USDC GSM", coinId: "usdc-circle", depType: "collateral" }] },
};
const COIN = { id: "gho-aave", liveReservesConfig: CONFIG } as StablecoinMeta;
function facilitatorResponse(label: string): string {
  const hex = Buffer.from(label).toString("hex");
  return `0x${[32n, 200n * WAD, 100n * WAD, 96n, BigInt(label.length)].map(encodeUint256).join("")}${hex.padEnd(Math.ceil(hex.length / 64) * 64, "0")}`;
}

function makeNetwork(options: {
  totalSupply?: bigint;
  frozen?: bigint | null;
  seized?: bigint | null;
  available?: bigint | null;
} = {}): AdapterNetworkSpec {
  function gsmReads(prefix: string) {
    const key = `ethereum:eth_call:${prefix}`;
    return {
      [key + "0x9abeb940"]: 0n,
      [key + "0x4101d9f4"]: 0n,
      [key + "0x236fc8ad"]: options.frozen === undefined ? 0n : options.frozen,
      [key + "0x476cce03"]: backing,
      [key + "0x80bc659a"]: options.seized === undefined ? 0n : options.seized,
    };
  }
  const backing =
    options.available === null
      ? null
      : `0x${encodeUint256(options.available ?? 100n * WAD)}${encodeUint256(0n)}`;
  return {
    block: { timestamp: 1_800_000_000 },
    rpc: {
      [`ethereum:eth_call:${GHO_TOKEN}:0x18160ddd`]: options.totalSupply ?? 200n * WAD,
      [`ethereum:eth_call:${GHO_TOKEN}:0x1ec90f2e`]: `0x${encodeUint256(32n)}${encodeUint256(2n)}${encodeAddress(CORE)}${encodeAddress(GSM)}`,
      [`ethereum:eth_call:${GHO_TOKEN}:0xd46ec0ed`]: (call: AdapterRpcCall) =>
        call.data.toLowerCase().includes(CORE.slice(2).toLowerCase())
          ? facilitatorResponse("CoreGhoDirectMinter")
          : facilitatorResponse("GhoDirectFacilitator GSMs Mainnet"),
      ...gsmReads(MODULE + ":"),
      ...gsmReads(""),
    },
  };
}

type GhoResult = ReturnType<typeof adaptGhoFacilitators>;

function usdcSlice(result: GhoResult) {
  return result.slices.find((slice) => slice.coinId === "usdc-circle");
}

function coreMinterPct(result: GhoResult) {
  return result.slices.find((slice) => slice.name === "CoreGhoDirectMinter")?.pct;
}

function expectNoGsmCapacity(result: GhoResult) {
  expectNoRedemptionFields(result, "capacityUsd", "capacityRatioOfSupply");
  expect(result.metadata).not.toHaveProperty("trackedGsmBackingUsd");
}

describe("GHO parent-local exposure", () => {
  it("keeps Core at 50% when GSM replaces its own 100 of 200 issuance", () => {
    const result = adaptGhoFacilitators(sample());
    expect(coreMinterPct(result)).toBe(50);
    expect(usdcSlice(result)?.pct).toBe(50);
    expect(result.slices.some((slice) => slice.name === "GhoDirectFacilitator GSMs Mainnet")).toBe(false);
  });

  it("retains uncovered GSM exposure and unobserved issuance as unknown without inflating Core", () => {
    const data = sample();
    data.trackedModules[0].currentBackingGho = 40n * WAD;
    data.totalSupply = 250n * WAD;
    const result = adaptGhoFacilitators(data);
    expect(coreMinterPct(result)).toBe(40);
    expect(usdcSlice(result)?.pct).toBe(16);
    expect(result.metadata?.unknownExposurePct).toBe(44);
  });

  it("keeps an unreviewed facilitator unknown even when its label claims Aave direct issuance", () => {
    const data = sample();
    data.facilitators[0] = {
      ...data.facilitators[0],
      address: "0x4444444444444444444444444444444444444444",
      label: "AaveCoreGhoDirectMinter",
    };

    const result = adaptGhoFacilitators(data);
    expect(result.slices.find((slice) => slice.name === "AaveCoreGhoDirectMinter")).toMatchObject({
      risk: "high",
    });
    expect(result.metadata?.unknownExposurePct).toBe(50);
  });

  it("does not attribute backing from a module whose parent is absent", () => {
    const data = sample();
    data.facilitators = data.facilitators.slice(0, 1);
    const result = adaptGhoFacilitators(data);
    expect(result.slices.some((slice) => slice.coinId === "usdc-circle")).toBe(false);
    expect(result.metadata?.unknownExposurePct).toBe(50);
  });

  it("caps combined GSM coverage locally without diluting another facilitator", () => {
    const data = sample();
    data.trackedModules.push({ ...data.trackedModules[0], address: CORE, label: "USDT GSM", coinId: "usdt-tether" });
    const result = adaptGhoFacilitators(data);
    expect(coreMinterPct(result)).toBe(50);
    expect(usdcSlice(result)?.pct).toBe(25);
    expect(result.slices.find((slice) => slice.coinId === "usdt-tether")?.pct).toBe(25);
  });

  it("preserves positive dust GSM claims without linking zero-balance modules", () => {
    const data = sample();
    data.facilitators[0].bucketLevel = 400_000_000n * WAD;
    data.facilitators[1].bucketLevel = 299_000_000n * WAD;
    data.totalSupply = 699_000_000n * WAD;
    data.trackedModules[0].currentBackingGho = 34_709n * 10n ** 12n;
    data.trackedModules.push({
      ...data.trackedModules[0], address: CORE, label: "USDT GSM", coinId: "usdt-tether", currentBackingGho: 0n,
    });
    const result = adaptGhoFacilitators(data);
    expect(usdcSlice(result)?.pct)
      .toBeCloseTo(0.034709 / 699_000_000 * 100, 12);
    expect(usdcSlice(result)?.pct).toBeGreaterThan(0);
    expect(result.slices.some((slice) => slice.coinId === "usdt-tether")).toBe(false);
    expect(result.slices.reduce((sum, slice) => sum + slice.pct, 0)).toBeCloseTo(100, 10);
  });

  it("omits an immediate-redeemable share above 1 while keeping capacityUsd; exact 1 publishes", () => {
    const over = sample();
    over.trackedModules[0].currentBackingGho = 300n * WAD;
    expect(adaptGhoFacilitators(over).metadata?.redemption).toMatchObject({ capacityUsd: 300, routeStatusSource: "onchain", feeBps: 7 });
    expect(adaptGhoFacilitators(over).metadata?.redemption).not.toHaveProperty("capacityRatioOfSupply");
    const exact = sample();
    exact.trackedModules[0].currentBackingGho = 200n * WAD;
    expect(adaptGhoFacilitators(exact).metadata?.redemption).toMatchObject({ capacityUsd: 200, capacityRatioOfSupply: 1 });
  });

  it("preserves measured issuance but degrades when it exceeds the supply observation", () => {
    const data = sample();
    data.totalSupply = 150n * WAD;
    const result = adaptGhoFacilitators(data);
    expect(result.metadata?.totalReserveUsd).toBe(200);
    expect(result.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "facilitator-issuance-exceeds-supply", effect: "degraded" })]));
  });
});

describe("USDXL facilitators", () => {
  const { tokenAddress: token, stabilityModule, loans, otherFacilitators } =
    parseLiveReserveAdapterParams("usdxl-facilitators", TRACKED_META_BY_ID.get("usdxl-last")!.liveReservesConfig!.params);
  const run = ({ liquidity = 60_000_000n, lent = 40n, bridged = 0n, roster = [loans.facilitatorAddress, ...otherFacilitators, stabilityModule.address], underlying = stabilityModule.underlyingAddress } = {}) =>
    runAdapter("usdxl-facilitators", "usdxl-last", { network: { rpc: {
      [`${token}:totalSupply()`]: 100n * WAD,
      [`${token}:0x1ec90f2e`]: `0x${[32n, BigInt(roster.length)].map(encodeUint256).join("")}${roster.map(encodeAddress).join("")}`,
      [`${token}:0xaa02f94a`]: ({ data }: AdapterRpcCall) => `0x${encodeUint256(1_000n * WAD)}${encodeUint256(
        data.endsWith(encodeAddress(stabilityModule.address)) ? 60n * WAD : data.endsWith(encodeAddress(loans.facilitatorAddress)) ? lent * WAD : bridged)}`,
      [`${stabilityModule.address}:0xe6025393`]: underlying,
      [`${stabilityModule.address}:0x9b745aec`]: liquidity,
    } } });

  it.each([[60_000_000n, [60, 40]], [45_000_000n, [45, 40, 15]]])("splits supply between the module and pool loans (module holds %s)", async (liquidity, pcts) => {
    const { result } = await run({ liquidity });
    expect(result.slices.map(({ pct }) => pct)).toEqual(pcts);
    expect(result.slices.map(({ coinId }) => coinId).slice(0, 2)).toEqual(["usdt-tether", undefined]);
    // A module shortfall is unknown, never credited at the issued amount.
    expect(result.metadata).toMatchObject({ supplyUsd: 100, unknownExposurePct: pcts[2] ?? 0 });
  });

  it("flags a changed facilitator list and rejects a different module asset", async () => {
    const { result } = await run({ roster: [loans.facilitatorAddress, stabilityModule.address] });
    expectAdapterWarning(result, "facilitator-roster-changed", "degraded");
    await expect(run({ underlying: token })).rejects.toThrow("underlying mismatch");
  });

  it.each([{ lent: 90n }, { bridged: 1n }, { lent: 90n, liquidity: 10_000_000n }])("rejects buckets that add up to more than supply (%o)", async (excess) => {
    await expect(run(excess)).rejects.toThrow("exceed the token supply");
  });
});

describe("GHO fetch boundary", () => {
  const now = 1_800_000_000;

  function runGho(network = makeNetwork(), coin = COIN) {
    return runAdapter("gho", coin, { network, nowSec: now });
  }

  function expectDegradedGho(result: GhoResult, code: string) {
    expect(result.warnings).toContainEqual(expect.objectContaining({ code, effect: "degraded" }));
    expectValidAdapterOutput("gho", result, { now });
  }

  it("preserves dependency identity and local attribution through RPC decoding", async () => {
    const { result, network } = await runGho();
    expect(network.rpcCalls.length).toBeGreaterThan(0);
    expect(usdcSlice(result)).toMatchObject({
      sourceKey: "gho:0x3333333333333333333333333333333333333333",
      pct: 50,
      depType: "collateral",
    });
    expect(coreMinterPct(result)).toBe(50);
  });

  it("keeps an unfrozen, unseized route open with zero liquidity", async () => {
    const { result } = await runGho(makeNetwork({ available: 0n }));
    expectRedemption(result, { routeStatus: "open", capacityUsd: 0, capacityRatioOfSupply: 0 });
    expect(result.metadata?.trackedGsmBackingUsd).toBe(0);
    expectValidAdapterOutput("gho", result, { now });
  });

  it.each([{ frozen: null }, { seized: null }])("withholds aggregate telemetry for unavailable status %j", async (options) => {
    const { result } = await runGho(makeNetwork(options));
    expectRedemption(result, { routeStatus: "unknown" });
    expectNoGsmCapacity(result);
    expect(usdcSlice(result)?.pct).toBe(50);
    expectDegradedGho(result, "tracked-gsm-status-unavailable");
  });

  it.each([false, true])("withholds aggregate capacity when required backing reads fail (partial=%s)", async (partial) => {
    const config = { ...CONFIG, params: { gsmModules: [
      { address: MODULE, facilitatorAddress: GSM, label: "USDC GSM", coinId: "usdc-circle", depType: "collateral" },
      { address: CORE, facilitatorAddress: GSM, label: "Unreadable GSM" },
    ] } };
    const network = makeNetwork({ available: partial ? 100n * WAD : null, seized: 1n });
    network.rpc![`ethereum:eth_call:${CORE}:0x476cce03`] = null;
    const { result } = await runGho(network, { ...COIN, liveReservesConfig: config });
    expectRedemption(result, { routeStatus: "unknown" });
    expectNoGsmCapacity(result);
    expect(coreMinterPct(result)).toBe(50);
    expectDegradedGho(result, "tracked-gsm-read-failed");
  });

  it.each([
    ["0x9abeb940", null, "tracked-gsm-read-failed"],
    ["0x476cce03", "0x12", "tracked-gsm-read-unparseable"],
  ] as const)("withholds capacity on malformed required read %s", async (selector, response, warning) => {
    const network = makeNetwork();
    network.rpc![`ethereum:eth_call:${MODULE}:${selector}`] = response;
    const { result } = await runGho(network);
    expectNoGsmCapacity(result);
    expectDegradedGho(result, warning);
  });

  it.each([[70n, true], [60n, false]])("splits unissued GHO out and attributes a remote module only when it reconciles (used=%s)", async (used, reconciles) => {
    const [reserve, remoteGsm, remoteToken] = ["7", "8", "9"].map((digit) => `0x${digit.repeat(40)}`);
    const network = makeNetwork({ available: 60n * WAD });
    Object.assign(network.rpc!, {
      [`ethereum:${GHO_TOKEN}:balanceOf(address)`]: 40n * WAD,
      [`arbitrum:${remoteToken}:balanceOf(address)`]: 30n * WAD,
      [`arbitrum:${remoteGsm}:0x9abeb940`]: used * WAD,
      [`arbitrum:${remoteGsm}:0x476cce03`]: `0x${encodeUint256(0n)}${encodeUint256(0n)}`,
    });
    const config = { ...CONFIG, params: { ...CONFIG.params, ghoReserves: [
      { address: reserve, facilitatorAddress: GSM },
      { address: reserve, facilitatorAddress: CORE, remote: {
        chain: "arbitrum", ghoTokenAddress: remoteToken,
        gsm: { address: remoteGsm, label: "Remote GSM", coinId: "usdt-tether", depType: "collateral" },
      } },
    ] } };
    const { result } = await runGho(network, { ...COIN, liveReservesConfig: config });
    const issued = reconciles ? 130 : 160;
    expect(result.metadata).toMatchObject({ unissuedGho: 200 - issued, totalReserveUsd: issued });
    expect(usdcSlice(result)?.pct).toBeCloseTo(6_000 / issued, 10);
    // Another chain's module never adds mainnet redemption capacity.
    expectRedemption(result, { capacityUsd: 60 });
    const remote = result.slices.find((slice) => slice.sourceKey === `gho:arbitrum:${remoteGsm}`);
    if (reconciles) {
      expect(remote).toMatchObject({ coinId: "usdt-tether", pct: expect.closeTo(7_000 / issued, 10) });
      expect(coreMinterPct(result)).toBeUndefined();
    } else {
      expect(remote).toBeUndefined();
      expect(coreMinterPct(result)).toBeCloseTo(10_000 / issued, 10);
      expectDegradedGho(result, "gho-reserve-unreconciled");
    }
  });

  it("publishes explicit seizure as paused and degraded rather than throwing", async () => {
    const { result } = await runGho(makeNetwork({ seized: 1n }));
    expectRedemption(result, { routeStatus: "paused", capacityUsd: 0 });
    expect(result.metadata?.redemption).toHaveProperty("capacityRatioOfSupply", 0);
    expect(result.metadata?.trackedGsmBackingUsd).toBe(100);
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "tracked-gsm-seized", effect: "degraded" }),
    ]));
  });
});

const ACTIVE_POOL = "0x3012C2fE1240e3754E5C200A0946bb0E07474876";
const PRICE_FEED = "0xc5aC5A8892230E0A3e1c473881A2de7353fFcA88";
const TROVE_MANAGER = "0x94AfB503dBca74aC3E4929BACEeDfCe19B93c193";
const BORROWER_OPERATIONS = "0x44b1bac67dDA612a41a58AAf779143B181dEe031";
const DEBT_SELECTOR = "0x14a6bf0f";
const ACTIVE_POOL_COLLATERAL_SELECTOR = "0x1529a639";
const PRICE_SELECTOR = "0x0fdb11cf";
const MCR_SELECTOR = "0x794e5724";
const TCR_SELECTOR = "0xb82f263d";
const REDEMPTION_SELECTOR = "0x540385a3";
const RATE_RAW = 75n * WAD / 10_000n;
const mezoParams = meusd.liveReservesConfig.params;

function networkFor(
  tcr: bigint | null = 167n * 10n ** 16n,
  invalid?: { selector: string; value: bigint | null },
  overrides: Record<string, bigint> = {},
): AdapterNetworkSpec {
  const rpc: NonNullable<AdapterNetworkSpec["rpc"]> = {};
  function read(address: string, selector: string, value: bigint | null) {
    rpc[`mezo:${address}:${selector}`] = invalid?.selector === selector ? invalid.value : value;
  }
  read(ACTIVE_POOL, DEBT_SELECTOR, 3_500_000n * WAD);
  read(ACTIVE_POOL, ACTIVE_POOL_COLLATERAL_SELECTOR, 90n * WAD);
  read(PRICE_FEED, PRICE_SELECTOR, 65_000n * WAD);
  read(TROVE_MANAGER, MCR_SELECTOR, 110n * 10n ** 16n);
  read(TROVE_MANAGER, TCR_SELECTOR, tcr);
  read(BORROWER_OPERATIONS, REDEMPTION_SELECTOR, RATE_RAW);
  const { issuance, redemption } = mezoParams;
  Object.assign(rpc, {
    [`mezo:${issuance.tokenAddress}:totalSupply()`]: 22_500_000n * WAD,
    [`mezo:${issuance.tokenAddress}:balanceOf(address)`]: 0n,
    [`mezo:${issuance.protocolLoanAddress}:debtToPay()`]: 15_000_000n * WAD,
    [`mezo:${issuance.stabilityPoolAddress}:getCompoundedMUSDDeposit(address)`]: 14_000_000n * WAD,
    [`mezo:${issuance.enclaveDebtManagerAddress}:totalPrincipal()`]: 4_000_000n * WAD,
    [`mezo:${issuance.enclaveDebtManagerAddress}:getTotalOutstandingDebt()`]: 4_000_000n * WAD,
    [`mezo:${issuance.enclaveDebtManagerAddress}:getPositionDebt(bytes32)`]:
      encodeAbiParameters(parseAbiParameters("uint256, uint256, uint256, uint256"), [4_000_000n * WAD, 0n, 0n, 4_000_000n * WAD]),
    [`mezo:${issuance.enclaveDebtManagerAddress}:getPositionCollateral(bytes32)`]: 100n * WAD,
    [`mezo:${TROVE_MANAGER}:getTroveOwnersCount()`]: 2n,
    [`mezo:${TROVE_MANAGER}:MUSD_GAS_COMPENSATION()`]: 200n * WAD,
    [`mezo:${TROVE_MANAGER}:getCurrentICR(address,uint256)`]: 120n * 10n ** 16n,
    [`mezo:${BORROWER_OPERATIONS}:minNetDebt()`]: 1_800n * WAD,
    [`mezo:${redemption.sortedTrovesAddress}:getLast()`]: 1n,
    ...overrides,
  });
  return {
    chains: { mezo: "https://mainnet.mezo.public.validationcloud.io" },
    block: { number: 23_000_123, timestamp: 1_800_000_000 },
    rpc,
  };
}

function fetchPool(network = networkFor()) {
  return runAdapter("liquity-native-active-pool", "meusd-mezo", {
    network,
    nowSec: 1_800_000_000,
  });
}

describe("fetchLiquityNativeActivePoolReserves", () => {
  function openRedemption(feeBps: number) {
    return {
      freshnessKind: "same-run-onchain", routeStatus: "open", routeStatusSource: "onchain",
      holderEligibility: "any-holder", settlementDelaySec: 0, feeBps,
    };
  }

  it("backs the MUSD held outside the protocol and redeems only eligible Trove debt", async () => {
    const { result } = await fetchPool();

    // 22.5M supply less 14M in the protocol's own Stability Pool deposit.
    const share = (value: number) => expect.closeTo(value / 8_500_000 * 100, 9);
    expect(result.slices).toEqual([
      expectedSlice(
        "liquity-native-active-pool:0x3012c2fe1240e3754e5c200a0946bb0e07474876", "BTC collateral in Mezo ActivePool (Trove collateral only)",
        share(3_500_000), "medium",
      ),
      expectedSlice("liquity-native-active-pool:enclave-locked-btc", "BTC locked as veBTC behind Enclave loans", share(4_000_000), "high"),
      expectedSlice("liquity-native-active-pool:bootstrap-loan", "Bootstrap-loan MUSD with no collateral", share(1_000_000), "very-high"),
    ]);
    expect(result.warnings).toBeUndefined();
    expect(result.metadata).toMatchObject({
      totalLiabilitiesUsd: 8_500_000,
      totalReserveUsd: 12_350_000,
      // Surplus BTC behind one loan does not cover the bootstrap coins.
      collateralizationRatio: 7_500_000 / 8_500_000,
      collateralPriceUsd: 65_000,
      totalCollateralRatio: 1.67,
      minimumCollateralRatio: 1.1,
      // Two Troves keep 200 MUSD each and the last one keeps 1,800.
      redemption: { ...openRedemption(75), capacityUsd: 3_497_800, capacityKind: "live-direct-bounded" },
    });
  });

  it("keeps an Enclave collateral shortfall apart from the bootstrap loan", async () => {
    const { result } = await fetchPool(networkFor(undefined, undefined, {
      [`mezo:${mezoParams.issuance.enclaveDebtManagerAddress}:getPositionCollateral(bytes32)`]: 20n * WAD,
    }));
    expect(result.slices.slice(2)).toMatchObject([["bootstrap-loan", 1_000_000], ["loan-shortfall", 2_700_000]].map(([key, value]) => (
      { sourceKey: `liquity-native-active-pool:${key}`, pct: expect.closeTo(Number(value) / 8_500_000 * 100, 9), risk: "very-high" })));
    expect(result.metadata).toMatchObject({ collateralizationRatio: 4_800_000 / 8_500_000, details: { uncollateralizedTokens: 3_700_000 } });
  });

  it.each([
    [`${mezoParams.issuance.enclaveDebtManagerAddress}:totalPrincipal()`, 4_000_001n * WAD, "outside the reviewed list"],
    [`${mezoParams.issuance.protocolLoanAddress}:debtToPay()`, 10_000_000n * WAD, "does not reconcile"],
  ])("fails closed when %s does not match the reviewed loans", async (read, value, message) => {
    await expect(fetchPool(networkFor(undefined, undefined, { [`mezo:${read}`]: value }))).rejects.toThrow(message);
  });

  it("withholds capacity while a Trove sits below the minimum ratio", async () => {
    const { result } = await fetchPool(networkFor(undefined, undefined, {
      [`mezo:${TROVE_MANAGER}:getCurrentICR(address,uint256)`]: WAD,
    }));
    expectNoRedemptionFields(result, "capacityUsd", "capacityKind");
  });

  it("retains USDFC FIL backing and TroveManager fee telemetry without gross-debt capacity", async () => {
    const params = usdfc.liveReservesConfig.params;
    const { result } = await runAdapter("liquity-native-active-pool", "usdfc-secured-finance", {
      nowSec: 1_800_000_000,
      network: {
        chains: { filecoin: params.rpcUrl },
        block: { number: 6_458_485, timestamp: 1_800_000_000 },
        rpc: {
          [`filecoin:${params.activePoolAddress}:${params.debtSelector}`]: 1_000_000n * WAD,
          [`filecoin:${params.activePoolAddress}:${params.collateralBalanceSelector}`]: 2_000_000n * WAD,
          [`filecoin:${params.priceFeedAddress}:${params.priceSelector}`]: WAD,
          [`filecoin:${params.troveManagerAddress}:${params.mcrSelector}`]: 110n * 10n ** 16n,
          [`filecoin:${params.troveManagerAddress}:${params.tcrSelector}`]: 2n * WAD,
          [`filecoin:${params.borrowerOperationsAddress}:${params.redemptionRateSelector}`]: 50n * WAD / 10_000n,
        },
      },
    });
    expect(result.slices).toMatchObject([{
      sourceKey: `liquity-native-active-pool:${params.activePoolAddress}`,
      pct: 100, risk: "medium",
    }]);
    expect(result.metadata).toMatchObject({
      totalDebtUsd: 1_000_000,
      totalReserveUsd: 2_000_000,
      collateralizationRatio: 2,
      redemption: openRedemption(50),
    });
    expectNoRedemptionFields(result, "capacityUsd", "capacityKind");
    expect(result.metadata).not.toHaveProperty("immediateRedeemableUsd");
  });

  it.each([
    [110n * 10n ** 16n, "open"],
    [110n * 10n ** 16n - 1n, "degraded"],
  ] as const)("compares raw TCR %s against MCR without rounded-ratio loss", async (tcr, status) => {
    const { result } = await fetchPool(networkFor(tcr));
    expect(result.metadata?.redemption?.routeStatus).toBe(status);
    expect(result.warnings?.map(({ code }) => code) ?? []).toEqual(
      status === "open" ? [] : ["redemption-route-status-degraded"],
    );
  });

  it("distinguishes unreadable TCR from a degraded measured ratio", async () => {
    const { result } = await fetchPool(networkFor(null));
    expect(result.metadata?.redemption?.routeStatus).toBe("unknown");
    expect(result.metadata).not.toHaveProperty("totalCollateralRatio");
    expectDegradedWarning(result, "redemption-route-status-degraded");
  });

  it("rejects each required read when zero or unreadable", async () => {
    for (const [selector, message] of [
      [DEBT_SELECTOR, "active-pool debt"], [ACTIVE_POOL_COLLATERAL_SELECTOR, "native collateral balance"],
      [PRICE_SELECTOR, "collateral price"], [MCR_SELECTOR, "MCR"],
    ] as const) {
      for (const value of [0n, null] as const) {
        await expect(fetchPool(networkFor(undefined, { selector, value }))).rejects.toThrow(`${message} read is zero/unreadable`);
      }
    }
  });

  it("keeps valid reserves without inventing an unavailable optional fee", async () => {
    const { result } = await fetchPool(networkFor(undefined, { selector: REDEMPTION_SELECTOR, value: null }));
    expect(result.slices).toHaveLength(3);
    expect(result.metadata?.redemption?.routeStatus).toBe("open");
    expect(result.metadata).not.toHaveProperty("redemptionFeeBps");
    expectNoRedemptionFields(result, "feeBps");
  });
});

const ONCHAIN_PRICE_ENDPOINT =
  "https://coins.llama.fi/prices/current/ethereum:0x2260fac5e5542a773aa44fbcfedf7c193bc2c599,ethereum:0xae7ab96520de3a18e5e111b5eaab095312d7fe84";
const WSTETH_POOL = "0x6Ecfa38FeE8a5277B91eFdA204c235814F0122E8";
const WBTC_POOL = "0xAB709e26Fa6B0A30c119D8c55B887DeD24952473";
const WSTETH_POOL_LOWER = WSTETH_POOL.toLowerCase();
const WBTC_POOL_LOWER = WBTC_POOL.toLowerCase();
const FX_COLLATERAL_SELECTOR = "0xee65a03c";
const FX_DEBT_SELECTOR = "0xf9d45fd2";
const fxCoin = TRACKED_META_BY_ID.get("fxusd-f-x-protocol")!;

function onchainPrices(nowSec: number, stEthPrice = 2485.83, wbtcPrice = 78966.15) {
  return {
    coins: {
      "ethereum:0xae7ab96520de3a18e5e111b5eaab095312d7fe84": {
        price: stEthPrice,
        timestamp: nowSec,
        confidence: 1,
      },
      "ethereum:0x2260fac5e5542a773aa44fbcfedf7c193bc2c599": {
        price: wbtcPrice,
        timestamp: nowSec,
        confidence: 1,
      },
    },
  };
}

function onchainNetwork(options: {
  wstEthRaw?: bigint;
  wstEthDebt?: bigint;
  wbtcRaw?: bigint;
  wbtcDebt?: bigint;
  stEthPrice?: number;
  wbtcPrice?: number;
  missing?: { pool: string; selector: string };
  redeemAllowed?: boolean | null;
  managerPaused?: boolean;
  wbtcPaused?: boolean;
} = {}): AdapterNetworkSpec {
  const flag = (value: boolean | null) => value == null ? null : BigInt(value);
  const rpc: Record<string, bigint | null> = {
    "ethereum:eth_call:0x16b334f2644cc00b85db1a1eff0c2c395e00c28d:0xc00c2ceb": flag(options.redeemAllowed === undefined ? true : options.redeemAllowed),
    "ethereum:eth_call:0x250893ca4ba5d05626c785e8da758026928fcd24:0x5c975abb": flag(options.managerPaused ?? false),
    [`ethereum:eth_call:${WSTETH_POOL_LOWER}:0x3cd9b53c`]: 0n,
    [`ethereum:eth_call:${WBTC_POOL_LOWER}:0x3cd9b53c`]: flag(options.wbtcPaused ?? false),
    [`ethereum:eth_call:${WSTETH_POOL_LOWER}:${FX_COLLATERAL_SELECTOR}`]: options.wstEthRaw ?? 2n * WAD,
    [`ethereum:eth_call:${WSTETH_POOL_LOWER}:${FX_DEBT_SELECTOR}`]: options.wstEthDebt ?? 1n * WAD,
    [`ethereum:eth_call:${WBTC_POOL_LOWER}:${FX_COLLATERAL_SELECTOR}`]: options.wbtcRaw ?? 1n * WAD,
    [`ethereum:eth_call:${WBTC_POOL_LOWER}:${FX_DEBT_SELECTOR}`]: options.wbtcDebt ?? 1n * WAD,
  };
  if (options.missing) {
    rpc[`ethereum:eth_call:${options.missing.pool.toLowerCase()}:${options.missing.selector}`] = null;
  }
  return {
    rpc,
    json: {
      [ONCHAIN_PRICE_ENDPOINT]: onchainPrices(1_757_000_000, options.stEthPrice, options.wbtcPrice),
    },
  };
}

describe("fx", () => {
  it.each([
    ["0xee65a03c", "collateral"], ["0xf9d45fd2", "debt"],
  ])("rejects an independently unreadable on-chain %s read", async (selector, kind) => {
    await expect(runAdapter("fx", fxCoin, {
      network: onchainNetwork({ missing: { pool: WSTETH_POOL, selector } }),
      nowSec: 1_757_000_000,
      validate: false,
    })).rejects.toThrow(`fx on-chain ${kind} read failed for wstETH`);
  });

  it("values on-chain pool raw collateral in each pool's raw unit (stETH for the wstETH pool)", async () => {
    const wstEthPoolRaw = 6498117380312973051552n;
    const wstEthPoolDebt = 8408069477417882708446823n;
    const wbtcPoolRaw = 1256573802172773285735n;
    const wbtcPoolDebt = 71492785220689011149058249n;
    const stEthPrice = 2485.83;
    const wbtcPrice = 78966.15;
    const { result, network } = await runAdapter("fx", "fxusd-f-x-protocol", {
      network: onchainNetwork({
        wstEthRaw: wstEthPoolRaw,
        wstEthDebt: wstEthPoolDebt,
        wbtcRaw: wbtcPoolRaw,
        wbtcDebt: wbtcPoolDebt,
        stEthPrice,
        wbtcPrice,
      }),
      nowSec: 1_757_000_000,
    });

    expect(network.requests.map((request) => request.url)).toContain(ONCHAIN_PRICE_ENDPOINT);
    expect(result.slices).toEqual([
      expectedSlice("fx:wbtc", "WBTC", expect.closeTo(85.9999881601067, 8), "medium"),
      expectedSlice("fx:wsteth", "wstETH (Lido)", expect.closeTo(14.000011839893311, 8), "low"),
    ]);

    const totalDebtUsd = (Number(wstEthPoolDebt) + Number(wbtcPoolDebt)) / 1e18;
    const totalReserveUsd = (Number(wstEthPoolRaw) / 1e18) * stEthPrice
      + (Number(wbtcPoolRaw) / 1e18) * wbtcPrice;
    expect(totalReserveUsd).toBeCloseTo(115_380_000, -3);
    expect(totalReserveUsd / totalDebtUsd).toBeCloseTo(1.444, 2);

    expect(result.metadata).toMatchObject({
      freshnessMode: "not-applicable",
      details: {
        proofKind: "fx-pool-direct-onchain",
        poolCount: 2,
      },
      redemption: {
        capacityKind: "live-proxy-validated",
        freshnessKind: "same-run-onchain",
        routeStatus: "open",
        routeStatusSource: "onchain",
      },
    });
    expect(result.metadata?.redemption?.capacityUsd).toBeCloseTo(totalDebtUsd, 6);
  });

  it.each([
    ["price gate closed", { redeemAllowed: false }, "paused", 0],
    ["manager paused", { managerPaused: true }, "paused", 0],
    ["one pool paused", { wbtcPaused: true }, "open", 1],
    ["gate unreadable", { redeemAllowed: null }, "unknown", undefined],
  ] as const)("binds fxUSD capacity to the redemption gate: %s", async (_case, options, routeStatus, capacityUsd) => {
    const { result } = await runAdapter("fx", fxCoin, { network: onchainNetwork(options), nowSec: 1_757_000_000 });
    expect(result.metadata?.redemption).toMatchObject({ routeStatus });
    expect(result.metadata?.redemption?.capacityUsd).toBe(capacityUsd);
  });
});

function runV1(network: AdapterNetworkSpec = v1Network()) {
  return runAdapter("liquity-v1", "lusd-liquity", { network, nowSec: NOW_SEC });
}

describe("fetchLiquityV1Reserves", () => {
  it("emits degraded warning when collateralization ratio falls below 1.2", async () => {
    const { result } = await runV1(v1Network({ collateral: 100n * WAD, debt: 100n * WAD, price: WAD }, 1));
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: "liquity-v1-low-collateralization-ratio", severity: "warning" }),
    );
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(1.0, 3);
  });

  it("keeps the protocol redemption gate readable when the ETH price is unavailable", async () => {
    const { result } = await runV1(
      v1Network({ collateral: 100n * WAD, debt: 100n * WAD }, null, null),
    );
    expectWarningCodes(result, "defillama-quote-missing", "liquity-v1-eth-price-unavailable");
    expect(result.metadata?.collateralizationRatio).toBeUndefined();
    expectRedemption(result, { routeStatus: "open" });
  });

  it("pauses the route when the protocol-priced TCR is below MCR", async () => {
    const { result } = await runV1(
      v1Network({ collateral: 100n * WAD, debt: 200_000n * WAD, price: 1_000n * WAD }, 3_000),
    );
    expect(result.metadata?.collateralizationRatio).toBeCloseTo(1.5, 3);
    expect(result.metadata?.totalCollateralRatio).toBeCloseTo(0.5, 3);
    expectRedemption(result, {
      routeStatus: "paused",
      routeStatusSource: "onchain",
      routeStatusReason: expect.stringContaining("below MCR"),
    });
    expectDegradedWarning(result, "redemption-route-status-degraded");
  });

  it("publishes an unknown route when the redemption gate is unreadable", async () => {
    const { result } = await runV1(v1Network({ tcrReadable: false }));
    expect(result.slices).toHaveLength(1);
    expect(result.metadata?.totalCollateralRatio).toBeUndefined();
    expectRedemption(result, {
      routeStatus: "unknown",
      routeStatusReason: expect.stringContaining("Could not read the Liquity V1 redemption gate"),
    });
    expectDegradedWarning(result, "redemption-route-status-unreadable");
  });

  it("publishes an unknown route when the protocol price feed is unreadable", async () => {
    const { result } = await runV1(v1Network({ price: null }));
    expect(result.metadata?.details).toMatchObject({ protocolPriceRaw: null, tcrRaw: null });
    expectRedemption(result, { routeStatus: "unknown" });
    expectWarningCodes(result, "redemption-route-status-unreadable");
  });

  it.each([
    ["collateral", "unreadable", { collateral: null }, "getEntireSystemColl"],
    ["debt", "zero", { debt: 0n }, "getEntireSystemDebt"],
  ] as const)("fails closed when system %s is %s", async (field, _reason, patch, method) => {
    await expect(runV1(v1Network(patch))).rejects.toThrow(`liquity-v1 ${method}() returned zero/unreadable ${field}`);
  });
});
