import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import type { D1Database } from "@shared/types/cloudflare-runtime";
import { DEX_PRICE_OBSERVATION_MIN_TVL_USD } from "../../../lib/dex-cron-constants";
import { createLatestSchemaSqlite } from "@shared/test-utils/latest-schema-sqlite";
import type { PoolEntry } from "../types";
import { makePricePoolMap } from "./scoring-test-builders";
import type { ObservationMapEntry, PricePoolSpec } from "./scoring-test-builders";

export const DEFAULT_DEX_SCORING_NOW_SEC = 1_700_000_000;

export function makeUsdPricePools(count: number): Map<string, PoolEntry[]> {
  const usdCoins = ACTIVE_STABLECOINS.filter((coin) => coin.flags.pegCurrency === "USD").slice(0, count);
  if (usdCoins.length !== count) throw new Error(`Expected ${count} active USD stablecoins for the fixture`);
  return makePricePoolMap(usdCoins.map((coin, index) => ({
    stablecoinId: coin.id,
    poolId: `ethereum:atomicity-${index}`,
    project: "curve",
    chain: "Ethereum",
    tvlUsd: 100_000,
    symbol: `${coin.symbol}/USDC`,
    volumeUsd1d: 0,
    volumeUsd7d: null,
    poolType: "stable",
    source: "dl",
    price: 1,
  })));
}

export interface SeedGenerationOptions {
  nowSec?: number;
  generationId?: string;
}

export interface PublishedDexGenerationFixture {
  sqlite: import("node:sqlite").DatabaseSync;
  db: D1Database;
  generationId: string;
}

/** A generation whose liquidity rows are live (the challenger publication precondition). */
export function seedPublishedDexGeneration(options: SeedGenerationOptions = {}): PublishedDexGenerationFixture {
  return seedDexGeneration(options, true);
}

/** A complete staged candidate awaiting `computeDexPrices()`'s atomic liquidity and price cutover. */
export function seedStagedDexGeneration(options: SeedGenerationOptions = {}): PublishedDexGenerationFixture {
  return seedDexGeneration(options, false);
}

function seedDexGeneration(options: SeedGenerationOptions, published: boolean): PublishedDexGenerationFixture {
  const nowSec = options.nowSec ?? DEFAULT_DEX_SCORING_NOW_SEC;
  const generationId = options.generationId ?? `dex-liquidity-${nowSec}`;
  const expectedRowCount = ACTIVE_STABLECOINS.length + 1;
  const fixture = createLatestSchemaSqlite();
  const published_ = published ? [expectedRowCount, expectedRowCount, nowSec] : [0, null, null];
  fixture.sqlite
    .prepare(
      `INSERT INTO dex_liquidity_publication_generations
        (generation_id, started_at, state, expected_row_count, written_row_count,
         current_row_count, created_at, published_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(generationId, nowSec, published ? "published" : "staged", expectedRowCount,
      published_[0], published_[1], nowSec, published_[2]);

  const insertStaged = fixture.sqlite.prepare(
    `INSERT INTO dex_liquidity_run_rows
      (generation_id, stablecoin_id, symbol, depth_stability, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const insertPublic = fixture.sqlite.prepare(
    `INSERT INTO dex_liquidity
      (stablecoin_id, symbol, depth_stability, updated_at, publication_generation_id, publication_state)
     VALUES (?, ?, ?, ?, ?, 'published')`,
  );
  fixture.sqlite.exec("BEGIN IMMEDIATE");
  try {
    for (const coin of ACTIVE_STABLECOINS) {
      insertStaged.run(generationId, coin.id, coin.symbol, 0.25, nowSec);
      insertPublic.run(coin.id, coin.symbol, 0.25, nowSec, generationId);
    }
    insertStaged.run(generationId, "__global__", "__global__", null, nowSec);
    insertPublic.run("__global__", "__global__", null, nowSec, generationId);
    fixture.sqlite.exec("COMMIT");
  } catch (error) {
    fixture.sqlite.exec("ROLLBACK");
    throw error;
  }

  fixture.sqlite
    .prepare(
      `INSERT INTO dex_prices
        (stablecoin_id, symbol, dex_price_usd, source_pool_count, source_total_tvl, updated_at)
       VALUES ('legacy-a', 'OLDA', 0.91, 1, 100000, ?),
              ('legacy-b', 'OLDB', 1.09, 1, 100000, ?)`,
    )
    .run(nowSec - 1, nowSec - 1);
  return { ...fixture, generationId };
}

export interface PublicPriceRow {
  stablecoin_id: string;
  symbol: string;
  dex_price_usd: number;
  source_pool_count: number;
  source_total_tvl: number;
  deviation_from_primary_bps: number | null;
  primary_price_at_calc: number | null;
  price_sources_json: string | null;
  updated_at: number;
}

export type PublicPriceRowOverrides = Partial<PublicPriceRow> & Pick<
  PublicPriceRow,
  "stablecoin_id" | "symbol" | "dex_price_usd" | "source_pool_count" | "source_total_tvl" | "updated_at"
>;

export function makeExpectedPublicPriceRow(overrides: PublicPriceRowOverrides): PublicPriceRow {
  return {
    deviation_from_primary_bps: null,
    primary_price_at_calc: null,
    price_sources_json: null,
    ...overrides,
  };
}

export interface PublicPriceSeed {
  stablecoinId: string;
  symbol: string;
  price: number;
  updatedAt?: number;
}

export interface PricePublicationStep {
  nowSec?: number;
  retainedPools?: readonly PricePoolSpec[];
  exactPriceEvidence?: readonly ObservationMapEntry[];
  primaryPrices?: readonly (readonly [string, number])[];
  expectedRows: PublicPriceRow[];
  expectedDiagnostics?: unknown;
}

export interface PriceScenario {
  label: string;
  nowSec: number;
  cacheValue?: string;
  existingPrices?: readonly PublicPriceSeed[];
  steps: readonly PricePublicationStep[];
  expectedGeneration?: {
    state: string;
    expected_row_count: number;
    current_row_count: number;
  };
}

const DEPEG_USDT_POOLS: readonly PricePoolSpec[] = [
  { stablecoinId: "usdt-tether", poolId: "ethereum:curve-1", project: "curve", chain: "Ethereum", tvlUsd: 100_000, price: 0.3, source: "dl" },
  { stablecoinId: "usdt-tether", poolId: "base:uniswap-1", project: "uniswap-v3", chain: "Base", tvlUsd: 100_000, price: 0.31, source: "direct_api" },
  { stablecoinId: "usdt-tether", poolId: "solana:raydium-1", project: "raydium", chain: "Solana", tvlUsd: 1_000_000, price: 1, source: "gecko_terminal" },
];

function unprovenPriceEnvelope(sources: Array<Record<string, unknown>>): string {
  return JSON.stringify({
    aggregateObservedAt: sources[0]?.aggregateObservedAt ?? null,
    sources, aggregateContributors: [],
  });
}

const T0 = DEFAULT_DEX_SCORING_NOW_SEC;
const pool = (stablecoinId: string, poolId: string, project: string, chain: string, tvlUsd: number, price: number,
  source?: PricePoolSpec["source"]): PricePoolSpec =>
  ({ stablecoinId, poolId, project, chain, tvlUsd, price, ...(source === undefined ? {} : { source }) });
const src = (protocol: string, chain: string, price: number, tvl: number, sourceFamily: string) =>
  ({ protocol, chain, price, tvl, sourceFamily });
const priceRow = (stablecoin_id: string, symbol: string, dex_price_usd: number, source_pool_count: number,
  source_total_tvl: number, deviation_from_primary_bps: number, primary_price_at_calc: number,
  sources: Array<Record<string, unknown>>, updated_at: number) => makeExpectedPublicPriceRow({
  stablecoin_id, symbol, dex_price_usd, source_pool_count, source_total_tvl, deviation_from_primary_bps,
  primary_price_at_calc, price_sources_json: unprovenPriceEnvelope(sources), updated_at,
});
const emptyRetention = (nowSec: number) =>
  ({ cutoff: nowSec - 3 * 60 * 60, deletedRows: 0, oldestRemainingAt: null, durationMs: null, error: null });
const KRW_POOL = ["krwq-iq", "bsc:pancakeswap-krwq-usdt", "pancakeswap", "BSC", 82_806] as const;
const STALE_PRICES = [
  { stablecoinId: "usdt-tether", symbol: "USDT", price: 0.91 },
  { stablecoinId: "usdc-circle", symbol: "USDC", price: 1.09 },
];

export const DEX_PRICE_SCENARIOS: readonly PriceScenario[] = [
  {
    label: "atomically publishes a weighted-median DEX price generation",
    nowSec: T0 + 1,
    steps: [{
      retainedPools: [
        pool("usdt-tether", "ethereum:curve-1", "curve", "Ethereum", 400_000, 0.98, "dl"),
        pool("usdt-tether", "ethereum:curve-2", "curve", "Ethereum", 350_000, 1, "dl"),
        pool("usdt-tether", "base:uni-1", "uniswap-v3", "Base", 250_000, 1.02, "direct_api"),
        pool("usdc-circle", "base:alien-1", "alien-base", "Base", 100_000, 1.2),
      ],
      primaryPrices: [["usdt-tether", 1.01]],
      expectedRows: [priceRow("usdt-tether", "USDT", 1, 3, 1_000_000, -99, 1.01, [
        src("curve", "Ethereum", 0.98, 750_000, "dl"), src("uniswap-v3", "Base", 1.02, 250_000, "direct_api"),
      ], T0 + 1)],
    }],
    expectedGeneration: {
      state: "published",
      expected_row_count: ACTIVE_STABLECOINS.length + 1,
      current_row_count: ACTIVE_STABLECOINS.length + 1,
    },
  },
  {
    label: "clears stale dex price rows when the latest sync has no observations",
    nowSec: T0 + 4,
    existingPrices: STALE_PRICES,
    steps: [{ expectedRows: [] }],
  },
  {
    label: "rejects a peg-impossible KRW price before replacing dex_prices",
    nowSec: T0 + 1,
    existingPrices: [{ stablecoinId: "krwq-iq", symbol: "KRWQ", price: 0.0007 }],
    steps: [{
      retainedPools: [pool(...KRW_POOL, 1349.284, "direct_api")],
      expectedRows: [],
      expectedDiagnostics: {
        publicationOutcome: "published",
        rejectedObservationCount: 1,
        rejectedByStablecoin: [{
          stablecoinId: "krwq-iq",
          reason: "peg-impossible",
          observations: [{ chain: "BSC", protocol: "pancakeswap", poolKey: "bsc:pancakeswap-krwq-usdt",
            price: 1349.284, tvl: 82_806, sourceFamily: "direct_api" }],
          truncated: 0,
        }],
        truncatedStablecoins: 0,
        retention: emptyRetention(T0 + 1),
      },
    }],
  },
  {
    label: "persists a correctly oriented KRW price inside the KRW peg band",
    nowSec: T0 + 2,
    steps: [{
      retainedPools: [pool(...KRW_POOL, 0.00074113379, "direct_api")],
      primaryPrices: [["krwq-iq", 0.00074113379]],
      expectedRows: [priceRow("krwq-iq", "KRWQ", 0.00074113379, 1, 82_806, 0, 0.00074113379,
        [src("pancakeswap", "BSC", 0.00074113379, 82_806, "direct_api")], T0 + 2)],
    }],
  },
  {
    label: "does not publish retained priced pools below the DEX price observation floor",
    nowSec: T0 + 1,
    steps: [{
      retainedPools: [pool("usdt-tether", "ethereum:curve-1", "curve", "Ethereum", DEX_PRICE_OBSERVATION_MIN_TVL_USD - 1, 0.9999, "dl")],
      expectedRows: [],
    }],
  },
  {
    label: "weights DEX price medians by source family rather than claimed protocol",
    nowSec: T0 + 1,
    steps: [{
      retainedPools: [
        pool("usdt-tether", "ethereum:curve-1", "curve", "Ethereum", 100_000, 1, "dl"),
        pool("usdt-tether", "solana:raydium-fallback-1", "raydium", "Solana", 180_000, 1.18, "dexscreener"),
      ],
      primaryPrices: [["usdt-tether", 1]],
      expectedRows: [priceRow("usdt-tether", "USDT", 1, 2, 280_000, 0, 1, [
        src("raydium", "Solana", 1.18, 180_000, "dexscreener"), src("curve", "Ethereum", 1, 100_000, "dl"),
      ], T0 + 1)],
    }],
  },
  {
    label: "withholds the DEX price row when the preloaded map omits the primary as untrusted",
    nowSec: T0 + 1,
    steps: [{
      retainedPools: DEPEG_USDT_POOLS,
      primaryPrices: [["usdc-circle", 1]],
      expectedRows: [],
      expectedDiagnostics: {
        publicationOutcome: "published",
        rejectedObservationCount: 0,
        rejectedByStablecoin: [],
        truncatedStablecoins: 0,
        withheldByStablecoin: [{ stablecoinId: "usdt-tether", reason: "primary-missing", observationCount: 3, totalTvlUsd: 1_200_000 }],
        truncatedWithheldStablecoins: 0,
        retention: emptyRetention(T0 + 1),
      },
    }],
  },
  {
    label: "filters high-TVL contaminated DEX prices when most observations agree with the primary price",
    nowSec: T0 + 1,
    steps: [{
      retainedPools: DEPEG_USDT_POOLS,
      primaryPrices: [["usdt-tether", 0.3]],
      expectedRows: [priceRow("usdt-tether", "USDT", 0.3, 3, 1_200_000, 0, 0.3, [
        src("curve", "Ethereum", 0.3, 100_000, "dl"), src("uniswap-v3", "Base", 0.31, 100_000, "direct_api"),
      ], T0 + 1)],
    }],
  },
  {
    label: "ignores malformed cache JSON when computing DEX prices",
    nowSec: T0 + 2,
    cacheValue: "{bad-json",
    steps: [{
      retainedPools: [pool("usdt-tether", "ethereum:curve-1", "curve", "Ethereum", DEX_PRICE_OBSERVATION_MIN_TVL_USD, 0.99, "dl")],
      primaryPrices: [["usdt-tether", 1]],
      expectedRows: [priceRow("usdt-tether", "USDT", 0.99, 1, DEX_PRICE_OBSERVATION_MIN_TVL_USD, -100, 1,
        [src("curve", "Ethereum", 0.99, DEX_PRICE_OBSERVATION_MIN_TVL_USD, "dl")], T0 + 2)],
    }],
  },
  {
    label: "retires dex price rows that are missing from the latest observation set",
    nowSec: T0 + 3,
    existingPrices: STALE_PRICES,
    steps: [{
      retainedPools: [pool("usdt-tether", "ethereum:curve-1", "curve", "Ethereum", 100_000, 0.9999, "dl")],
      primaryPrices: [["usdt-tether", 1]],
      expectedRows: [priceRow("usdt-tether", "USDT", 0.9999, 1, 100_000, -1, 1,
        [src("curve", "Ethereum", 0.9999, 100_000, "dl")], T0 + 3)],
    }],
  },
  {
    label: "publishes dex prices from retained priced pools instead of pre-retention discovery observations",
    nowSec: T0 + 5,
    steps: [{
      retainedPools: [
        pool("usr-resolv", "ethereum:curve-1", "curve", "Ethereum", 64_711, 0.1152, "dl"),
        pool("usr-resolv", "ethereum:uniswap-1", "uniswap", "Ethereum", 627_528, 0.115, "gecko_terminal"),
      ],
      primaryPrices: [["usr-resolv", 0.1129]],
      expectedRows: [priceRow("usr-resolv", "USR", 0.115, 2, 692_239, 186, 0.1129, [
        src("uniswap", "Ethereum", 0.115, 627_528, "gecko_terminal"), src("curve", "Ethereum", 0.1152, 64_711, "dl"),
      ], T0 + 5)],
    }],
  },
  {
    label: "ignores blocked dead DEX protocols when publishing dex prices",
    nowSec: T0 + 6,
    steps: [{
      retainedPools: [
        pool("usr-resolv", "ethereum:bunni-1", "bunni-ethereum", "Ethereum", 1_451_774, 0.9993, "gecko_terminal"),
        pool("usr-resolv", "ethereum:curve-1", "curve", "Ethereum", 64_711, 0.1152, "dl"),
      ],
      primaryPrices: [["usr-resolv", 0.1129]],
      expectedRows: [priceRow("usr-resolv", "USR", 0.1152, 1, 64_711, 204, 0.1129,
        [src("curve", "Ethereum", 0.1152, 64_711, "dl")], T0 + 6)],
    }],
  },
];

export function readPublicPrices(sqlite: import("node:sqlite").DatabaseSync): unknown[] {
  return readPublicPriceRows(sqlite).map(({ stablecoin_id, symbol, dex_price_usd, updated_at }) => ({
    stablecoin_id,
    symbol,
    dex_price_usd,
    updated_at,
  }));
}

export function readPublicPriceRows(sqlite: import("node:sqlite").DatabaseSync): PublicPriceRow[] {
  return sqlite
    .prepare(
      `SELECT stablecoin_id, symbol, dex_price_usd, source_pool_count, source_total_tvl,
              deviation_from_primary_bps, primary_price_at_calc, price_sources_json, updated_at
       FROM dex_prices
       ORDER BY stablecoin_id`,
    )
    .all() as unknown as PublicPriceRow[];
}

export function insertPublicPrice(
  sqlite: import("node:sqlite").DatabaseSync,
  stablecoinId: string,
  symbol: string,
  price: number,
  updatedAt: number,
): void {
  sqlite
    .prepare(
      `INSERT INTO dex_prices
        (stablecoin_id, symbol, dex_price_usd, source_pool_count, source_total_tvl, updated_at)
       VALUES (?, ?, ?, 1, 100000, ?)`,
    )
    .run(stablecoinId, symbol, price, updatedAt);
}
