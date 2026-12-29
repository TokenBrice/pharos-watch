import { describe, expect, it } from "vitest";
import type { CgPool } from "../../../lib/coingecko-onchain";
import { makeNoopD1 } from "../../../test-helpers/noop-d1";
import { parseCgPool } from "../../../lib/dex-market-primitives/coingecko-onchain-shared";
import { cgPoolComposition, createCgPoolValuer, isBelowFloorReading } from "../coingecko-pool-value";
import { coinGeckoPool } from "./discovery.test-support";

const BRIDGE = "factory.bridge.near";
const USDT_E = `dac17f958d2ee523a2206206994597c13d831ec7.${BRIDGE}`;
const USDC_E = `a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.${BRIDGE}`;
const DAI = `6b175474e89094c44da98b954eedeac495271d0f.${BRIDGE}`;
const USDC = "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";

/** CoinGecko Onchain `/networks/near/pools/multi?include_composition=true`, 2026-12-28. */
function nearPool(address: string, baseToken: string, quoteToken: string, reserve: string, balances: readonly [unknown, unknown]): CgPool {
  const pool = coinGeckoPool({ address, network: "near", baseToken, quoteToken, reserve, volume: "3618.605095985", dex: "rhea-finance" });
  Object.assign(pool.attributes, { base_token_balance: balances[0], quote_token_balance: balances[1] });
  return pool as CgPool;
}

// v2.ref-finance.near get_pool(1910) at block 231113209 held 1,293,161 USDT.e, 452,230 USDC.e and
// 447,820 DAI. Every view repeats the first two amounts, the second under its own quote's decimals.
const VIEWS = [
  nearPool("refv1-1910:0", USDT_E, USDC_E, "1753468.1292", ["1293138.679735", "452103.300498"]),
  nearPool("refv1-1910:1", USDT_E, DAI, "1297674.1891", ["1293097.715656", "0.00000045217793919"]),
  nearPool("refv1-1910:2", USDC_E, DAI, "1295852.7728", ["1293161.185433", "0.000000452178234661"]),
];

const valueNear = (pools: readonly CgPool[]) => createCgPoolValuer(
  makeNoopD1(), async () => new Map([["dai-makerdao", 1], ["usdc-circle", 1], ["usdt-tether", 1]]),
  new Map([[`near:${DAI}`, "dai-makerdao"], [`near:${USDC_E}`, "usdc-circle"], [`near:${USDC}`, "usdc-circle"], [`near:${USDT_E}`, "usdt-tether"]]),
)("near", pools);

describe("cgPoolComposition", () => {
  it("proves only concrete reserves and excludes null balances and multi-asset pass-throughs", async () => {
    const values = await valueNear([...VIEWS, nearPool("refv1-22", USDC_E, USDC, "25000000", [null, null]),
      nearPool("refv1-23", USDC_E, USDC, "25000000", ["12500000", "12500000"])]);
    expect(values.reserveVerified).toEqual(new Set(["refv1-23"]));
  });

  it("does not read a Ref Finance pair view's balances as a two-token pool", async () => {
    expect(VIEWS.map((view) => cgPoolComposition(view, "near"))).toEqual(["multi", "multi", "multi"]);
    expect(Object.fromEntries(await valueNear(VIEWS))).toEqual({
      "refv1-1910:0": 1_753_468.1292, "refv1-1910:1": 1_297_674.1891, "refv1-1910:2": 1_295_852.7728,
    });
  });

  it("still requires a composition answer for a pair view", () => {
    for (const balance of [undefined, "-1", "n/a"]) {
      expect(cgPoolComposition(nearPool("refv1-1910:1", USDT_E, DAI, "1297674.1891", ["1293097.715656", balance]), "near")).toBeNull();
    }
  });

  // refv2 ids end in a fee tier, so a trailing `:digits` alone never marks a multi-token pool.
  it.each(["refv1-6416", `refv2-${USDC_E}:${USDC}:100`, `refv2-${USDC}:wrap.near:2000`, "0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7:1"])(
    "keeps drain detection on the two-token pool %s", async (address) => {
      const drained = nearPool(address, USDC_E, USDC, "598308.5848", ["0.00000045217793919", "120"]);
      expect(cgPoolComposition(drained, "near")).toEqual([4.5217793919e-7, 120]);
      expect([...(await valueNear([drained])).values()][0]).toBeCloseTo(120, 5);
    });

  it("reads a Ref-shaped id on another chain as an ordinary drained pool", async () => {
    const [base, quote] = ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", "0x6b175474e89094c44da98b954eedeac495271d0f"] as const;
    const view = (network: string, reserve: string) => {
      const pool = coinGeckoPool({ address: "refv1-1910:1", network, baseToken: base, quoteToken: quote, reserve, volume: "0", dex: "rhea-finance" });
      Object.assign(pool.attributes, { base_token_balance: "0", quote_token_balance: "0" });
      return pool as CgPool;
    };
    const belowFloor = (chain: string, network: string) => {
      const pool = view(network, "0");
      return isBelowFloorReading(pool, parseCgPool(pool, chain)!, base, chain);
    };
    expect([cgPoolComposition(view("eth", "0"), "ethereum"), cgPoolComposition(view("near", "0"), "near")]).toEqual([[0, 0], "multi"]);
    expect([belowFloor("ethereum", "eth"), belowFloor("near", "near")]).toEqual([true, false]);
    const valuer = createCgPoolValuer(makeNoopD1(), async () => new Map(), new Map());
    expect([...await valuer("ethereum", [view("eth", "1297674.1891")])]).toEqual([["refv1-1910:1", 0]]);
  });
});
