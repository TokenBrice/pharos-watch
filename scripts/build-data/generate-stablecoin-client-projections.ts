#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEAD_STABLECOINS } from "@shared/lib/dead-stablecoins";
import {
  filterCoreAggregateStablecoins,
  filterStablecoinsByListingClass,
  filterTokenizedFunds,
} from "@shared/lib/stablecoins/aggregate-universe";
import {
  CLIENT_ACTIVE_STABLECOINS as ACTIVE_STABLECOINS,
  CLIENT_TRACKED_STABLECOINS as TRACKED_STABLECOINS,
} from "@shared/lib/stablecoins/client-registry";
import { isPreLaunchStablecoinMeta } from "@shared/lib/stablecoins/status";
import {
  getPegRouteOrder,
  PRE_LAUNCH_HUB_MIN_COINS,
  selectPegHubCurrencies,
} from "../../src/lib/stablecoin-taxonomy-urls";
import { syncGeneratedArtifacts } from "../lib/generated-artifacts";
import { isDirectRun } from "../lib/smoke-runtime.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../..");
const STATIC_OUTPUT = resolve(REPO_ROOT, "src/generated/stablecoin-static-data.ts");
const PALETTE_OUTPUT = resolve(REPO_ROOT, "src/generated/command-palette-search-data.ts");
const MINT_BURN_CONTRACTS_DATA_PATH = resolve(REPO_ROOT, "worker/src/lib/mint-burn-contracts-data.ts");
const ENTITIES_DATA_PATH = resolve(REPO_ROOT, "shared/data/entities/entities.json");
const ENTITY_CLIENT_REGISTRY_PATH = resolve(REPO_ROOT, "shared/data/entities/entities.client.generated.json");

function readEntitiesForCommandPalette(): CommandPaletteEntitySource[] {
  const raw = JSON.parse(readFileSync(ENTITIES_DATA_PATH, "utf8")) as {
    entities?: CommandPaletteEntitySource[];
  };
  if (!Array.isArray(raw.entities)) {
    throw new Error(`Expected entities array in ${ENTITIES_DATA_PATH}`);
  }
  return raw.entities;
}

function readEntityDirectCoinIdsByEntityId(): Record<string, readonly string[]> {
  const raw = JSON.parse(readFileSync(ENTITY_CLIENT_REGISTRY_PATH, "utf8")) as {
    coinIdsByEntityId?: Record<string, readonly string[]>;
  };
  if (!raw.coinIdsByEntityId || typeof raw.coinIdsByEntityId !== "object") {
    throw new Error(`Expected coinIdsByEntityId map in ${ENTITY_CLIENT_REGISTRY_PATH}`);
  }
  return raw.coinIdsByEntityId;
}

function readMintBurnTrackedIds(trackedIds: ReadonlySet<string>): string[] {
  const source = readFileSync(MINT_BURN_CONTRACTS_DATA_PATH, "utf8");
  const ids = new Set<string>();
  const pattern = /(?:stablecoinId:\s*|(?:defaultFloorTransfer|ethereumTransfer|extendedTransfer)\(\s*)"([^"]+)"/g;
  for (const match of source.matchAll(pattern)) {
    const id = match[1];
    if (id && trackedIds.has(id)) ids.add(id);
  }
  return [...ids];
}

const PEG_ORDER = getPegRouteOrder();

// Preserve the established serialized key order independently from the route
// order above. New active peg currencies fall back to registry encounter order.
const PEG_COUNT_ORDER = [
  "USD",
  "RUB",
  "EUR",
  "BRL",
  "VAR",
  "CHF",
  "GBP",
  "SGD",
  "JPY",
  "AUD",
  "CNH",
  "IDR",
  "KGS",
  "TRY",
  "GOLD",
  "SILVER",
  "PHP",
  "CAD",
  "ZAR",
  "MXN",
  "NGN",
  "ARS",
  "MYR",
  "KRW",
  "XOF",
  "COP",
  "CLP",
  "GHS",
  "KES",
  "PEN",
  "CZK",
  "PLN",
  "AED",
  "NZD",
] as const;

export { PRE_LAUNCH_HUB_MIN_COINS };

export interface StablecoinClientProjectionCoin {
  id: string;
  name: string;
  symbol: string;
  status?: string;
  frozenAt?: string;
  flags: {
    pegCurrency: string;
  };
}

export interface CommandPaletteEntitySource {
  id: string;
  displayName: string;
  legalName: string;
  roles: readonly string[];
  jurisdiction: string;
  activeDirectCoinCount?: number;
}

export interface StablecoinClientProjectionSources {
  tracked: readonly StablecoinClientProjectionCoin[];
  active: readonly StablecoinClientProjectionCoin[];
  coreAggregateActive: readonly StablecoinClientProjectionCoin[];
  activeVariants: readonly unknown[];
  activeTokenizedFunds: readonly { id: string }[];
  preLaunch: readonly StablecoinClientProjectionCoin[];
  dead: readonly unknown[];
  entities?: readonly CommandPaletteEntitySource[];
  entityDirectCoinIdsByEntityId?: Readonly<Record<string, readonly string[]>>;
  mintBurnTrackedIds?: readonly string[];
  pegOrder?: readonly string[];
  pegCountOrder?: readonly string[];
}

export function buildStablecoinClientProjections({
  tracked,
  active,
  coreAggregateActive,
  activeVariants,
  activeTokenizedFunds,
  preLaunch,
  dead,
  entities = [],
  entityDirectCoinIdsByEntityId = {},
  mintBurnTrackedIds = [],
  pegOrder = PEG_ORDER,
  pegCountOrder = PEG_COUNT_ORDER,
}: StablecoinClientProjectionSources) {
  const {
    rawActivePegCurrencyCounts,
    activePegCurrencies,
    preLaunchHubPegCurrencies,
  } = selectPegHubCurrencies({ active, preLaunch, pegOrder });

  // Peg chip counts match the peg hubs they link to: tokenized funds are listed
  // beside a hub, never counted as members of its stablecoin cohort.
  const fundIds = new Set(activeTokenizedFunds.map((fund) => fund.id));
  const stablecoinPegCounts: Record<string, number> = {};
  for (const coin of active) {
    if (fundIds.has(coin.id)) continue;
    stablecoinPegCounts[coin.flags.pegCurrency] = (stablecoinPegCounts[coin.flags.pegCurrency] ?? 0) + 1;
  }
  const activePegCurrencyCounts: Record<string, number> = {};
  for (const peg of [...pegCountOrder, ...Object.keys(rawActivePegCurrencyCounts)]) {
    if (rawActivePegCurrencyCounts[peg] != null && activePegCurrencyCounts[peg] == null) {
      activePegCurrencyCounts[peg] = stablecoinPegCounts[peg] ?? 0;
    }
  }
  const commandPaletteStablecoins = tracked.map((coin) => {
    const row: string[] = [coin.id, coin.name, coin.symbol];
    if (coin.status != null && coin.status !== "active") {
      row.push(coin.status);
    }
    if (coin.status === "frozen" && coin.frozenAt) {
      row.push(coin.frozenAt);
    }
    return row;
  });
  const activeCoinIdSet = new Set(active.map((coin) => coin.id));
  const commandPaletteEntities = [...entities]
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    .map((entity) => {
      const roles = entity.roles.length > 0 ? [...entity.roles] : ["infrastructure"];
      const activeDirectCoinCount =
        entity.activeDirectCoinCount
        ?? (entityDirectCoinIdsByEntityId[entity.id]?.filter((coinId) => activeCoinIdSet.has(coinId)).length ?? 0);
      return [
        entity.id,
        entity.displayName,
        entity.legalName,
        roles,
        entity.jurisdiction,
        activeDirectCoinCount,
      ] as const;
    });

  return {
    trackedStablecoinCount: tracked.length,
    activeStablecoinCount: active.length,
    coreAggregateStablecoinCount: coreAggregateActive.length,
    activeVariantStablecoinCount: activeVariants.length,
    activeTokenizedFundCount: activeTokenizedFunds.length,
    preLaunchStablecoinCount: preLaunch.length,
    deadStablecoinCount: dead.length + tracked.filter((coin) => coin.status === "frozen").length,
    activePegCurrencyCounts,
    activePegCurrencies,
    preLaunchHubPegCurrencies,
    activeStablecoinIds: active.map((coin) => coin.id),
    mintBurnTrackedIds: [...new Set(mintBurnTrackedIds)],
    homepageTopCoreStablecoins: coreAggregateActive.slice(0, 20).map(({ id, name, symbol }) => ({
      id,
      name,
      symbol,
    })),
    commandPaletteStablecoins,
    commandPaletteEntities,
  };
}

export function renderStablecoinStaticData(
  projection: ReturnType<typeof buildStablecoinClientProjections>,
): string {
  return `/** Auto-generated by scripts/build-data/generate-stablecoin-client-projections.ts. */
export const TRACKED_STABLECOIN_COUNT = ${projection.trackedStablecoinCount};
export const ACTIVE_STABLECOIN_COUNT = ${projection.activeStablecoinCount};
export const CORE_AGGREGATE_STABLECOIN_COUNT = ${projection.coreAggregateStablecoinCount};
export const ACTIVE_VARIANT_STABLECOIN_COUNT = ${projection.activeVariantStablecoinCount};
export const ACTIVE_TOKENIZED_FUND_COUNT = ${projection.activeTokenizedFundCount};
export const PRE_LAUNCH_STABLECOIN_COUNT = ${projection.preLaunchStablecoinCount};
export const DEAD_STABLECOIN_COUNT = ${projection.deadStablecoinCount};

export const ACTIVE_PEG_CURRENCY_COUNTS = ${JSON.stringify(projection.activePegCurrencyCounts, null, 2)} as const;

export const ACTIVE_PEG_CURRENCIES = ${JSON.stringify(projection.activePegCurrencies)} as const;

export const ACTIVE_PEG_CURRENCY_COUNT = ACTIVE_PEG_CURRENCIES.length;

/** Pegs with no active coin but enough pre-launch coins for a hub page. */
export const PRE_LAUNCH_HUB_PEG_CURRENCIES = ${JSON.stringify(projection.preLaunchHubPegCurrencies)} as const;

export const ACTIVE_STABLECOIN_ID_SET: ReadonlySet<string> = new Set(${JSON.stringify(projection.activeStablecoinIds, null, 2)});

export const MINT_BURN_TRACKED_STABLECOIN_ID_SET: ReadonlySet<string> = new Set(${JSON.stringify(projection.mintBurnTrackedIds, null, 2)});

export const HOMEPAGE_TOP_CORE_STABLECOINS = ${JSON.stringify(projection.homepageTopCoreStablecoins, null, 2)} as const;
`;
}

export function renderCommandPaletteSearchData(
  projection: ReturnType<typeof buildStablecoinClientProjections>,
): string {
  return `/** Auto-generated by scripts/build-data/generate-stablecoin-client-projections.ts. */
export const COMMAND_PALETTE_STABLECOINS = ${JSON.stringify(projection.commandPaletteStablecoins, null, 2)} as const;

export const COMMAND_PALETTE_ENTITIES = ${JSON.stringify(projection.commandPaletteEntities, null, 2)} as const;
`;
}

export function runCli({ check = process.argv.includes("--check") } = {}): void {
  const projection = buildStablecoinClientProjections({
    tracked: TRACKED_STABLECOINS,
    active: ACTIVE_STABLECOINS,
    coreAggregateActive: filterCoreAggregateStablecoins(ACTIVE_STABLECOINS),
    activeVariants: filterStablecoinsByListingClass(ACTIVE_STABLECOINS, "stablecoin-variant"),
    activeTokenizedFunds: filterTokenizedFunds(ACTIVE_STABLECOINS),
    preLaunch: TRACKED_STABLECOINS.filter(isPreLaunchStablecoinMeta),
    dead: DEAD_STABLECOINS,
    entities: readEntitiesForCommandPalette(),
    entityDirectCoinIdsByEntityId: readEntityDirectCoinIdsByEntityId(),
    mintBurnTrackedIds: readMintBurnTrackedIds(new Set(TRACKED_STABLECOINS.map((coin) => coin.id))),
  });

  syncGeneratedArtifacts({
    artifacts: [
      { path: STATIC_OUTPUT, contents: renderStablecoinStaticData(projection) },
      { path: PALETTE_OUTPUT, contents: renderCommandPaletteSearchData(projection) },
    ],
    check,
    staleMessage:
      "Stablecoin client projections are stale. Run `node --import tsx scripts/build-data/generate-stablecoin-client-projections.ts`.",
    currentMessage: `Stablecoin client projections are current for ${projection.trackedStablecoinCount} tracked coins`,
    writtenMessage: `Generated client projections for ${projection.trackedStablecoinCount} tracked coins`,
  });
}

if (isDirectRun(import.meta.url, process.argv[1])) {
  runCli();
}
