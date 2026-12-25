import { tokenUnitsOrThrow } from "./slice-math";
import type { ReserveSlice } from "@shared/types/reserves";
import type { LiveReserveWarning } from "@shared/types/live-reserves";
import {
  fetchDefiLlamaPrices,
  notApplicableFreshnessMetadata,
  parseDigitString,
  requireJsonInput,
  requireRecord,
  reserveDegradedWarning,
  reserveInfoWarning,
  slicesFromValues,
} from "./helpers";
import type { AdapterFn, AdapterResult } from "./types";
import {
  fetchTzktBigmapKeys,
  fetchTzktBigmapValue,
  fetchTzktContractStorage,
  fetchTzktHead,
} from "./tzkt";

const ADAPTER_KEY = "youves-tezos";

// Reviewed Youves mainnet identity set (2026-12-24): the uUSD token and the
// four collateral branches' engine generations. Every branch keeps its
// predecessors active because their vaults still mint and back uUSD. The nine
// engines' minted totals add up to the uUSD supply. The token contract also
// carries other tokens, such as uBTC, so each engine must mint token id 0.
const UUSD_TOKEN = "KT1XRPEPXbZK25r3Htzp2o1x7xdMMmfocKNW";
const USDT_TOKEN = "KT1XnTn74bUtxHfDtBmm2bGZAQfhPbvKWR8o";
const TZBTC_TOKEN = "KT1PWx2mnDueood7fEmfbBDKx1D9BAnnXitn";
const SIRS_TOKEN = "KT1AafHA1C1vk959wvHWBispY9Y2f3fxBUUo";
const SIRS_POOL = "KT1TxqZ8QtKvLu3V3JH7Gx58n7Co8pgtpQU5";
const UUSD_TOKEN_ID = "0";

const UUSD_DECIMALS = 12;

const YOUVES_PROOF_KIND = "youves-tezos-vault-census";

interface YouvesEngineConfig {
  /** Slice asset key: one of `xtz`, `tzbtc`, `sirs`, `usdt`. */
  assetKey: "xtz" | "tzbtc" | "sirs" | "usdt";
  address: string;
  /** Collateral base-unit decimals (XTZ balances are mutez). */
  decimals: number;
  generation: "current" | "legacy";
}

// XTZ: v3, v2 and v1 engines. tzBTC: v2 and v1 engines. SIRS: v3, v2 and v1
// LP engines. USDt: the single v3 engine. XTZ vault-context balances are held
// physically by the per-vault KT1 contracts the contexts reference, not by
// the engine itself; the context balance reconciles exactly with that
// contract's XTZ balance (verified 2026-09-09, v3 on 2026-12-24).
const UUSD_ENGINES: YouvesEngineConfig[] = [
  { assetKey: "xtz", address: "KT1TcCSR24TmDvwTfHkyWbwMB111gtNYxEcA", decimals: 6, generation: "current" },
  { assetKey: "xtz", address: "KT1DHndgk8ah1MLfciDnCV2zPJrVbnnAH9fd", decimals: 6, generation: "legacy" },
  { assetKey: "xtz", address: "KT1FFE2LC5JpVakVjHm5mM36QVp2p3ZzH4hH", decimals: 6, generation: "legacy" },
  { assetKey: "tzbtc", address: "KT1V9Rsc4ES3eeQTr4gEfJmNhVbeHrAZmMgC", decimals: 8, generation: "current" },
  { assetKey: "tzbtc", address: "KT1HxgqnVjGy7KsSUTEsQ6LgpD5iKSGu7QpA", decimals: 8, generation: "legacy" },
  { assetKey: "sirs", address: "KT1H2514Wb6G38fmgU3vpAwkWEpFC9sq7HPH", decimals: 0, generation: "current" },
  { assetKey: "sirs", address: "KT1F1JMgh6SfqBCK6T6o7ggRTdeTLw91KKks", decimals: 0, generation: "legacy" },
  { assetKey: "sirs", address: "KT1FzcHaNhmpdYPNTgfb8frYXx7B5pvVyowu", decimals: 0, generation: "legacy" },
  { assetKey: "usdt", address: "KT1JmfujyCYTw5krfu9bSn7YbLYuz2VbNaje", decimals: 6, generation: "current" },
];

// Slice identity matches the reviewed reserve sidecar rows (the sourceKey is
// the stable join the reviewed metadata uses); risks follow the shared
// canonical reserve-asset taxonomy.
const SLICE_META: Record<YouvesEngineConfig["assetKey"], {
  name: string;
  risk: ReserveSlice["risk"];
  defillama: { chain: string; address: string };
}> = {
  xtz: { name: "XTZ (Tezos)", risk: "high", defillama: { chain: "tezos", address: "Tezos" } },
  tzbtc: { name: "tzBTC (wrapped Bitcoin)", risk: "medium", defillama: { chain: "tezos", address: TZBTC_TOKEN } },
  sirs: { name: "SIRS (XTZ/tzBTC LP tokens)", risk: "high", defillama: { chain: "tezos", address: SIRS_TOKEN } },
  usdt: { name: "USDt (Tether on Tezos)", risk: "low", defillama: { chain: "tezos", address: USDT_TOKEN } },
};

function parseBigmapPointer(storage: Record<string, unknown>, field: string): number {
  const value = storage[field];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${ADAPTER_KEY}: engine storage field ${field} is not a non-negative bigmap pointer`);
  }
  return value;
}

function parseUnsignedIntegerString(value: unknown, label: string): bigint {
  return parseDigitString(
    value,
    `${ADAPTER_KEY}: ${label} is not a non-negative integer string: ${String(value).slice(0, 32)}`,
  );
}

export interface YouvesEngineCensusRow {
  address: string;
  generation: "current" | "legacy";
  vaultCount: number;
  collateralRaw: string;
  mintedRaw: string;
}

export interface YouvesTezosState {
  head: { level: number; timestamp: string };
  supplyTokens: number;
  /** Sum of all engines' storage total_supply (vault-originated uUSD). */
  engineMintedTokens: number;
  engineRows: YouvesEngineCensusRow[];
  collateralTokens: Record<YouvesEngineConfig["assetKey"], number>;
  /** The XTZ/tzBTC pool one SIRS is a share of, in whole XTZ and tzBTC. */
  sirsPool: { xtz: number; tzbtc: number; lpSupply: number };
  prices: Record<"xtz" | "tzbtc" | "usdt", number> & { uusd?: number };
}

/** Adapts a complete pinned census into the adapter result; exported for tests. */
export function adaptYouvesTezosState(state: YouvesTezosState): AdapterResult {
  const warnings: LiveReserveWarning[] = [];

  const values: Record<YouvesEngineConfig["assetKey"], number> = {
    xtz: state.collateralTokens.xtz * state.prices.xtz,
    tzbtc: state.collateralTokens.tzbtc * state.prices.tzbtc,
    usdt: state.collateralTokens.usdt * state.prices.usdt,
    // One SIRS claims a share of both sides of its pool.
    sirs: (state.collateralTokens.sirs / state.sirsPool.lpSupply) *
      (state.sirsPool.xtz * state.prices.xtz + state.sirsPool.tzbtc * state.prices.tzbtc),
  };
  for (const [key, value] of Object.entries(values)) {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`${ADAPTER_KEY}: ${key} collateral valuation is not finite and non-negative`);
    }
  }

  const totalReserveUsd = Object.values(values).reduce((sum, value) => sum + value, 0);
  if (!(totalReserveUsd > 0)) {
    throw new Error(`${ADAPTER_KEY}: no priced collateral value could be measured`);
  }

  // Value uUSD debt at $1 par face value so secondary-market discounts never
  // shrink liabilities or inflate CR; market price stays diagnostic metadata.
  const totalLiabilitiesUsd = state.supplyTokens;
  const collateralizationRatio = totalLiabilitiesUsd > 0 ? totalReserveUsd / totalLiabilitiesUsd : undefined;
  if (collateralizationRatio != null && collateralizationRatio < 1) {
    warnings.push(reserveDegradedWarning(
      "reserve-undercollateralized",
      `${ADAPTER_KEY}: engine collateral covers ${(collateralizationRatio * 100).toFixed(2)}% of par-valued uUSD supply`,
    ));
  }

  warnings.push(reserveInfoWarning(
    "xtz-vault-contract-custody",
    `${ADAPTER_KEY}: XTZ vault collateral is recorded in engine vault contexts and physically held by the per-vault KT1 contracts those contexts reference (engine contracts hold no XTZ); the context balance reconciles exactly with the vault contract's XTZ balance`,
  ));

  const slices = slicesFromValues(
    (Object.keys(SLICE_META) as YouvesEngineConfig["assetKey"][]).map((assetKey) => ({
      sourceKey: `${ADAPTER_KEY}:${assetKey}`,
      name: SLICE_META[assetKey].name,
      value: values[assetKey],
      risk: SLICE_META[assetKey].risk,
    })),
  );

  const details = {
    proofKind: YOUVES_PROOF_KIND,
    chainId: "tezos",
    level: state.head.level,
    levelTimestampIso: state.head.timestamp,
    engines: state.engineRows,
    uusdSupply: {
      supplyTokens: state.supplyTokens,
      engineMintedTokens: state.engineMintedTokens,
      nonVaultOriginatedSupplyTokens: Math.max(0, state.supplyTokens - state.engineMintedTokens),
    },
    sirsPool: state.sirsPool,
    prices: state.prices,
    liabilityValuation: "par" as const,
    uusdMarketPriceUsd: state.prices.uusd ?? null,
  };

  return {
    slices,
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      ...notApplicableFreshnessMetadata(details),
      observedBlock: {
        chain: "tezos",
        number: state.head.level,
        timestamp: Math.floor(Date.parse(state.head.timestamp) / 1_000),
      },
      totalReserveUsd,
      totalLiabilitiesUsd,
      supplyTokens: state.supplyTokens,
      supplyUsd: totalLiabilitiesUsd,
      // Closed set: all four engine collaterals are valued or the attempt fails.
      unknownExposurePct: 0,
      ...(collateralizationRatio !== undefined ? { collateralizationRatio } : {}),
    },
  };
}

/**
 * Reads the Youves uUSD (uusd-youves) collateral census directly off TzKT at
 * one pinned Tezos level: the uUSD token's total supply, the nine engines'
 * vault-context collateral sums (XTZ, tzBTC, SIRS, USDt), and both reserves
 * of the pool behind SIRS. Collateral assets are valued with DefiLlama quotes
 * (failing closed when any of the four collateral assets lacks a qualified
 * quote), while the uUSD liability is valued at $1 par and its market quote is
 * retained strictly as diagnostic metadata.
 */
export const fetchYouvesTezosReserves: AdapterFn = async (_coin, config, signal, ctx) => {
  const input = requireJsonInput(config.inputs.primary, ADAPTER_KEY);
  const baseUrl = new URL(input.url).origin;

  // Pin the level once; every storage/bigmap read below is at that level.
  const head = await fetchTzktHead(baseUrl, signal, ctx);

  // uUSD supply: the token contract keeps a per-token-id total_supply bigmap.
  const tokenStorage = requireRecord(
    await fetchTzktContractStorage(baseUrl, UUSD_TOKEN, head.level, signal, ctx),
    `${ADAPTER_KEY}: uUSD token storage is not an object`,
  );
  const supplyBigmapId = parseBigmapPointer(tokenStorage, "total_supply");
  const supplyRaw = await fetchTzktBigmapValue(baseUrl, supplyBigmapId, "0", head.level, signal, ctx);
  const supplyTokens = tokenUnitsOrThrow(parseUnsignedIntegerString(supplyRaw, "uUSD total supply"), UUSD_DECIMALS, `${ADAPTER_KEY}: token amount overflows the number range`);
  if (!(supplyTokens > 0)) {
    throw new Error(`${ADAPTER_KEY}: uUSD total supply must be positive`);
  }

  // Engine census: storage identity + vault-context collateral per engine.
  const collateralRaw = new Map<YouvesEngineConfig["assetKey"], bigint>();
  const engineRows: YouvesEngineCensusRow[] = [];
  let engineMintedRaw = 0n;
  for (const engine of UUSD_ENGINES) {
    const storage = requireRecord(
      await fetchTzktContractStorage(baseUrl, engine.address, head.level, signal, ctx),
      `${ADAPTER_KEY}: engine storage (${engine.address}) is not an object`,
    );
    if (storage.token_contract !== UUSD_TOKEN) {
      throw new Error(
        `${ADAPTER_KEY}: engine ${engine.address} token_contract is ${String(storage.token_contract)}, expected the uUSD token ${UUSD_TOKEN}`,
      );
    }
    if (String(storage.token_id) !== UUSD_TOKEN_ID) {
      throw new Error(`${ADAPTER_KEY}: engine ${engine.address} mints token ${String(storage.token_id)}, not uUSD`);
    }
    const mintedRaw = parseUnsignedIntegerString(storage.total_supply, `engine total_supply (${engine.address})`);
    const bigmapId = parseBigmapPointer(storage, "vault_contexts");
    const keys = await fetchTzktBigmapKeys(baseUrl, bigmapId, head.level, signal, ctx);
    let balanceRaw = 0n;
    for (const entry of keys) {
      balanceRaw += parseUnsignedIntegerString(entry.value.balance, `vault balance (${engine.address}, ${entry.key})`);
    }
    collateralRaw.set(engine.assetKey, (collateralRaw.get(engine.assetKey) ?? 0n) + balanceRaw);
    engineMintedRaw += mintedRaw;
    engineRows.push({
      address: engine.address,
      generation: engine.generation,
      vaultCount: keys.length,
      collateralRaw: balanceRaw.toString(),
      mintedRaw: mintedRaw.toString(),
    });
  }

  const engineMintedTokens = tokenUnitsOrThrow(engineMintedRaw, UUSD_DECIMALS, `${ADAPTER_KEY}: token amount overflows the number range`);
  if (supplyTokens < engineMintedTokens) {
    throw new Error(
      `${ADAPTER_KEY}: uUSD token supply (${supplyTokens}) is below the sum of engine total_supply (${engineMintedTokens})`,
    );
  }

  // SIRS valuation path: both reserves of the pool at the pinned level.
  const pool = requireRecord(
    await fetchTzktContractStorage(baseUrl, SIRS_POOL, head.level, signal, ctx),
    `${ADAPTER_KEY}: SIRS pool storage is not an object`,
  );
  if (pool.lqtAddress !== SIRS_TOKEN || pool.tokenAddress !== TZBTC_TOKEN) {
    throw new Error(`${ADAPTER_KEY}: SIRS pool token addresses do not match the reviewed SIRS/tzBTC pair`);
  }
  const poolAmount = (field: string, decimals: number): number => {
    const amount = tokenUnitsOrThrow(parseUnsignedIntegerString(pool[field], `SIRS pool ${field}`), decimals, `${ADAPTER_KEY}: token amount overflows the number range`);
    if (!(amount > 0)) throw new Error(`${ADAPTER_KEY}: SIRS pool ${field} is zero`);
    return amount;
  };
  const sirsPool = { xtz: poolAmount("xtzPool", 6), tzbtc: poolAmount("tokenPool", 8), lpSupply: poolAmount("lqtTotal", 0) };

  // DefiLlama valuation for every material collateral asset; uUSD market quote
  // is fetched in the same batch strictly as diagnostic metadata.
  const uusdPriceAssetKey = `tezos:${UUSD_TOKEN.toLowerCase()}`;
  const { prices: priceMap, warnings: rawPriceWarnings } = await fetchDefiLlamaPrices(
    [
      { key: "xtz", ...SLICE_META.xtz.defillama },
      { key: "tzbtc", ...SLICE_META.tzbtc.defillama },
      { key: "usdt", ...SLICE_META.usdt.defillama },
      { key: "uusd", chain: "tezos", address: UUSD_TOKEN },
    ],
    signal,
    ctx,
  );
  const priceWarnings = rawPriceWarnings.filter((warning) => !warning.message.includes(uusdPriceAssetKey));
  const requirePrice = (key: string): number => {
    const price = priceMap.get(key);
    if (price == null || !Number.isFinite(price) || price <= 0) {
      throw new Error(`${ADAPTER_KEY}: no qualified DefiLlama price for ${key}; cannot value every material collateral`);
    }
    return price;
  };
  const diagnosticUusdPrice = priceMap.get("uusd");

  const collateralTokens = {
    xtz: tokenUnitsOrThrow(collateralRaw.get("xtz") ?? 0n, 6, `${ADAPTER_KEY}: token amount overflows the number range`),
    tzbtc: tokenUnitsOrThrow(collateralRaw.get("tzbtc") ?? 0n, 8, `${ADAPTER_KEY}: token amount overflows the number range`),
    sirs: tokenUnitsOrThrow(collateralRaw.get("sirs") ?? 0n, 0, `${ADAPTER_KEY}: token amount overflows the number range`),
    usdt: tokenUnitsOrThrow(collateralRaw.get("usdt") ?? 0n, 6, `${ADAPTER_KEY}: token amount overflows the number range`),
  };

  const result = adaptYouvesTezosState({
    head,
    supplyTokens,
    engineMintedTokens,
    engineRows,
    collateralTokens,
    sirsPool,
    prices: {
      xtz: requirePrice("xtz"),
      tzbtc: requirePrice("tzbtc"),
      usdt: requirePrice("usdt"),
      ...(diagnosticUusdPrice != null && Number.isFinite(diagnosticUusdPrice) && diagnosticUusdPrice > 0
        ? { uusd: diagnosticUusdPrice }
        : {}),
    },
  });
  return {
    ...result,
    ...(priceWarnings.length > 0 ? { warnings: [...(result.warnings ?? []), ...priceWarnings] } : {}),
  };
};
