#!/usr/bin/env tsx

import { ReserveSliceSchema } from "@shared/types/reserves";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { LIVE_RESERVE_ADAPTER_DEFINITIONS } from "@shared/lib/live-reserve-adapter-descriptors";
import {
  BINANCE_MARKETS,
  BITSTAMP_MARKETS,
  COINBASE_PRODUCTS,
  KRAKEN_MARKETS,
  matchesCuratedCoinbaseAsset,
  matchesCuratedKrakenAsset,
} from "@shared/lib/pricing-provider-config";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import {
  parseStrictCliArgs,
  runCliEntrypoint,
  writeCliHelpIfRequested,
  writeFileResolved,
} from "../lib/cli-args.mjs";
import {
  REVIEWED_LIVE_RESERVE_SOURCE_NOTES,
  type LiveReserveSourceQualityNote,
} from "../lib/reserve-coverage-notes";

const USAGE = `Usage: npm run audit:source-independence -- [options]

Offline, read-only source-independence report for the active stablecoin catalog.

Options:
  --capture <path>   Optional V9 capture JSON to count score-grade live reserves
  --json             Emit machine-readable JSON instead of Markdown
  --out <path>       Write the rendered report to a local file
  -h, --help         Show this help`;

export interface SourceIndependenceOptions {
  activeCoins?: readonly StablecoinMeta[];
  notes?: Readonly<Record<string, LiveReserveSourceQualityNote>>;
  scoreGradeLiveIds?: ReadonlySet<string>;
}

export interface AdapterFamilyConcentration {
  adapter: string;
  activeCount: number;
  sharePct: number;
  evidenceClass: string;
  sourceOriginClass: string;
  sharedAdapter: boolean;
}

export interface UpstreamProviderConcentration {
  provider: string;
  activeCount: number;
  sharePct: number;
  adapterFamilies: string[];
  singlePointOfFailure: boolean;
}

export interface LiveReserveGapRow {
  coinId: string;
  symbol: string;
  name: string;
  sourceQuality: string | null;
  scoreGradePlausible: boolean | null;
  expectedAdapterFamily: string | null;
  sourceUrl: string | null;
}

export interface SourceIndependenceReport {
  summary: {
    activeStablecoins: number;
    activeWithLiveReserveConfig: number;
    activeWithoutLiveReserveConfig: number;
    activeWithoutLiveReserveConfigReviewed: number;
    activeWithoutLiveReserveConfigUnreviewed: number;
    independentConfiguredLiveCount: number;
    staticValidatedConfiguredLiveCount: number;
    weakProbeConfiguredLiveCount: number;
    scoreGradeLiveCount: number | null;
    activeWithoutScoreGradeLiveCount: number | null;
    adapterFamilyCount: number;
    upstreamProviderCount: number;
    sharedAdapterFamilyCount: number;
    singlePointOfFailureUpstreamProviderCount: number;
    singleProviderPricingExposureCount: number;
    multiProviderPricingExposureCount: number;
    zeroCuratedCexProviderCount: number;
  };
  adapterFamilies: AdapterFamilyConcentration[];
  upstreamProviders: UpstreamProviderConcentration[];
  liveReserveGaps: LiveReserveGapRow[];
  pricing: {
    configuredMarkets: {
      binance: number;
      bitstamp: number;
      coinbase: number;
      kraken: number;
    };
    matchedActiveByProvider: {
      binance: number;
      bitstamp: number;
      coinbase: number;
      kraken: number;
    };
    providerCountDistribution: Record<string, number>;
    singleProviderExposureIds: string[];
    multiProviderExposureIds: string[];
    detailProviderCounts: Record<string, number>;
  };
}

function roundPct(count: number, total: number): number {
  return total === 0 ? 0 : Math.round((count / total) * 1000) / 10;
}

function primaryUpstreamProvider(coin: StablecoinMeta): string | null {
  const primary = coin.liveReservesConfig?.inputs?.primary;
  if (!primary) return null;
  if (primary.kind === "http-json" || primary.kind === "http-html" || primary.kind === "indexer") {
    try {
      return `http:${new URL(primary.url).hostname.toLowerCase()}`;
    } catch {
      return "http:invalid-url";
    }
  }
  if (primary.kind === "onchain-evm") {
    return `onchain-evm:${primary.chain}:${primary.rpcMode}`;
  }
  return primary.kind;
}

function pricingProvidersFor(coin: StablecoinMeta): string[] {
  const symbol = coin.symbol.trim().toUpperCase();
  const providers: string[] = [];
  if (BINANCE_MARKETS.some((market) => market.symbol === symbol)) providers.push("binance");
  if (BITSTAMP_MARKETS.some((market) => market.symbol === symbol)) providers.push("bitstamp");
  if (matchesCuratedKrakenAsset(symbol, coin.id)) providers.push("kraken");
  if (matchesCuratedCoinbaseAsset(symbol, coin.id)) providers.push("coinbase");
  return providers;
}

export function buildSourceIndependenceReport(
  {
    activeCoins = ACTIVE_STABLECOINS,
    notes = REVIEWED_LIVE_RESERVE_SOURCE_NOTES,
    scoreGradeLiveIds,
  }: SourceIndependenceOptions = {},
): SourceIndependenceReport {
  const total = activeCoins.length;
  const adapterCounts = new Map<string, number>();
  const providerCoins = new Map<string, { count: number; adapters: Set<string> }>();
  const liveReserveGaps: LiveReserveGapRow[] = [];
  const evidenceCounts = { independent: 0, "static-validated": 0, "weak-live-probe": 0 };
  const pricingCounts = { binance: 0, bitstamp: 0, coinbase: 0, kraken: 0 };
  const providerCountDistribution: Record<string, number> = {};
  const singleProviderExposureIds: string[] = [];
  const multiProviderExposureIds: string[] = [];
  const detailProviderCounts: Record<string, number> = {};

  for (const coin of activeCoins) {
    const config = coin.liveReservesConfig;
    detailProviderCounts[coin.detailProvider ?? "unspecified"] =
      (detailProviderCounts[coin.detailProvider ?? "unspecified"] ?? 0) + 1;
    if (config) {
      adapterCounts.set(config.adapter, (adapterCounts.get(config.adapter) ?? 0) + 1);
      const definition = LIVE_RESERVE_ADAPTER_DEFINITIONS[config.adapter];
      evidenceCounts[definition.evidenceClass] += 1;
      const provider = primaryUpstreamProvider(coin);
      if (provider) {
        const row = providerCoins.get(provider) ?? { count: 0, adapters: new Set<string>() };
        row.count += 1;
        row.adapters.add(config.adapter);
        providerCoins.set(provider, row);
      }
    } else {
      const note = notes[coin.id];
      liveReserveGaps.push({
        coinId: coin.id,
        symbol: coin.symbol,
        name: coin.name,
        sourceQuality: note?.sourceQuality ?? null,
        scoreGradePlausible: note?.scoreGradePlausible ?? null,
        expectedAdapterFamily: note?.expectedAdapterFamily ?? null,
        sourceUrl: note?.sourceUrl ?? null,
      });
    }
    const providers = pricingProvidersFor(coin);
    for (const provider of providers) {
      pricingCounts[provider as keyof typeof pricingCounts] += 1;
    }
    providerCountDistribution[String(providers.length)] =
      (providerCountDistribution[String(providers.length)] ?? 0) + 1;
    if (providers.length === 1) singleProviderExposureIds.push(coin.id);
    if (providers.length > 1) multiProviderExposureIds.push(coin.id);
  }

  const adapterFamilies: AdapterFamilyConcentration[] = [...adapterCounts.entries()]
    .map(([adapter, activeCount]) => {
      const definition = LIVE_RESERVE_ADAPTER_DEFINITIONS[adapter as keyof typeof LIVE_RESERVE_ADAPTER_DEFINITIONS];
      return {
        adapter,
        activeCount,
        sharePct: roundPct(activeCount, total),
        evidenceClass: definition.evidenceClass,
        sourceOriginClass: definition.sourceOriginClass,
        sharedAdapter: activeCount > 1,
      };
    })
    .sort((left, right) => right.activeCount - left.activeCount || left.adapter.localeCompare(right.adapter));

  const upstreamProviders: UpstreamProviderConcentration[] = [...providerCoins.entries()]
    .map(([provider, row]) => ({
      provider,
      activeCount: row.count,
      sharePct: roundPct(row.count, total),
      adapterFamilies: [...row.adapters].sort(),
      singlePointOfFailure: row.count > 1,
    }))
    .sort((left, right) => right.activeCount - left.activeCount || left.provider.localeCompare(right.provider));

  const activeWithLiveReserveConfig = total - liveReserveGaps.length;
  const scoreGradeLiveCount = scoreGradeLiveIds
    ? activeCoins.filter((coin) => scoreGradeLiveIds.has(coin.id)).length
    : null;
  return {
    summary: {
      activeStablecoins: total,
      activeWithLiveReserveConfig,
      activeWithoutLiveReserveConfig: liveReserveGaps.length,
      activeWithoutLiveReserveConfigReviewed: activeCoins.filter((coin) => !coin.liveReservesConfig && notes[coin.id]).length,
      activeWithoutLiveReserveConfigUnreviewed:
        liveReserveGaps.filter((row) => row.sourceQuality === null).length,
      independentConfiguredLiveCount: evidenceCounts.independent,
      staticValidatedConfiguredLiveCount: evidenceCounts["static-validated"],
      weakProbeConfiguredLiveCount: evidenceCounts["weak-live-probe"],
      scoreGradeLiveCount,
      activeWithoutScoreGradeLiveCount:
        scoreGradeLiveCount === null ? null : total - scoreGradeLiveCount,
      adapterFamilyCount: adapterFamilies.length,
      upstreamProviderCount: upstreamProviders.length,
      sharedAdapterFamilyCount: adapterFamilies.filter((row) => row.sharedAdapter).length,
      singlePointOfFailureUpstreamProviderCount: upstreamProviders.filter((row) => row.singlePointOfFailure).length,
      singleProviderPricingExposureCount: singleProviderExposureIds.length,
      multiProviderPricingExposureCount: multiProviderExposureIds.length,
      zeroCuratedCexProviderCount: providerCountDistribution["0"] ?? 0,
    },
    adapterFamilies,
    upstreamProviders,
    liveReserveGaps,
    pricing: {
      configuredMarkets: {
        binance: BINANCE_MARKETS.length,
        bitstamp: BITSTAMP_MARKETS.length,
        coinbase: COINBASE_PRODUCTS.length,
        kraken: KRAKEN_MARKETS.length,
      },
      matchedActiveByProvider: pricingCounts,
      providerCountDistribution,
      singleProviderExposureIds: singleProviderExposureIds.sort(),
      multiProviderExposureIds: multiProviderExposureIds.sort(),
      detailProviderCounts,
    },
  };
}

export function renderSourceIndependenceMarkdown(report: SourceIndependenceReport): string {
  const { summary, pricing } = report;
  const lines = [
    "# Source Independence Audit",
    "",
    `- Active stablecoins: ${summary.activeStablecoins}`,
    `- Live-reserve configured: ${summary.activeWithLiveReserveConfig} (independent ${summary.independentConfiguredLiveCount}, static-validated ${summary.staticValidatedConfiguredLiveCount}, weak probe ${summary.weakProbeConfiguredLiveCount})`,
    `- Live-reserve gaps: ${summary.activeWithoutLiveReserveConfig} (${summary.activeWithoutLiveReserveConfigReviewed} with a reviewed source note, ${summary.activeWithoutLiveReserveConfigUnreviewed} unreviewed)`,
    `- Score-grade live reserves from capture: ${summary.scoreGradeLiveCount ?? "not supplied"}; active without score-grade live: ${summary.activeWithoutScoreGradeLiveCount ?? "not supplied"}`,
    `- Single-provider curated CEX pricing exposure: ${summary.singleProviderPricingExposureCount}; multi-provider: ${summary.multiProviderPricingExposureCount}; zero curated CEX coverage: ${summary.zeroCuratedCexProviderCount}`,
    "",
    "## Reserve Adapter Families",
    "",
    "| Adapter | Active | Share | Evidence class | Source origin | Shared adapter |",
    "| --- | ---: | ---: | --- | --- | --- |",
    ...report.adapterFamilies.map((row) =>
      `| ${row.adapter} | ${row.activeCount} | ${row.sharePct}% | ${row.evidenceClass} | ${row.sourceOriginClass} | ${row.sharedAdapter ? "yes" : "no"} |`),
    "",
    "## Upstream Provider Concentration",
    "",
    "| Provider | Active | Share | Adapter families | Single point of failure |",
    "| --- | ---: | ---: | --- | --- |",
    ...report.upstreamProviders.slice(0, 20).map((row) =>
      `| ${row.provider} | ${row.activeCount} | ${row.sharePct}% | ${row.adapterFamilies.join(", ")} | ${row.singlePointOfFailure ? "yes" : "no"} |`),
    "",
    "## Live Reserve Gaps",
    "",
    "| Coin | Symbol | Reviewed source quality | Score-grade plausible |",
    "| --- | --- | --- | --- |",
    ...report.liveReserveGaps.map((row) =>
      `| ${row.coinId} | ${row.symbol} | ${row.sourceQuality ?? "unreviewed"} | ${row.scoreGradePlausible === null ? "unknown" : row.scoreGradePlausible ? "yes" : "no"} |`),
    "",
    "## Pricing Provider Exposure",
    "",
    `Configured markets: Binance ${pricing.configuredMarkets.binance}, Bitstamp ${pricing.configuredMarkets.bitstamp}, Coinbase ${pricing.configuredMarkets.coinbase}, Kraken ${pricing.configuredMarkets.kraken}.`,
    `Matched active stablecoins: Binance ${pricing.matchedActiveByProvider.binance}, Bitstamp ${pricing.matchedActiveByProvider.bitstamp}, Coinbase ${pricing.matchedActiveByProvider.coinbase}, Kraken ${pricing.matchedActiveByProvider.kraken}.`,
    `Detail provider rows: ${Object.entries(pricing.detailProviderCounts).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key} ${value}`).join(", ")}.`,
    "",
  ];
  return lines.join("\n");
}

function loadScoreGradeLiveIds(capturePath: string): ReadonlySet<string> {
  const raw = JSON.parse(readFileSync(capturePath, "utf8")) as Record<string, unknown>;
  const fixedInput = (raw.fixedInput ?? raw) as Record<string, unknown>;
  const liveReserveMap = fixedInput.liveReserveMap;
  if (liveReserveMap === null || typeof liveReserveMap !== "object" || Array.isArray(liveReserveMap)) {
    throw new Error(`Capture ${capturePath} does not contain fixedInput.liveReserveMap`);
  }
  return new Set(
    Object.entries(liveReserveMap as Record<string, unknown>)
      .filter(([assetId, rows]) => {
        if (!Array.isArray(rows) || !rows.every((row) => ReserveSliceSchema.safeParse(row).success)) {
          throw new Error(`Invalid reserve slices for ${assetId} in ${capturePath}`);
        }
        return rows.length > 0;
      })
      .map(([assetId]) => assetId),
  );
}

async function main(): Promise<void> {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: {
      capture: { type: "string" },
      json: { type: "boolean" },
      out: { type: "string" },
    },
  });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const capturePath = typeof values.capture === "string" ? values.capture : null;
  const report = buildSourceIndependenceReport(
    capturePath ? { scoreGradeLiveIds: loadScoreGradeLiveIds(capturePath) } : {},
  );
  const output = values.json === true
    ? `${JSON.stringify(report, null, 2)}\n`
    : renderSourceIndependenceMarkdown(report);
  if (typeof values.out === "string") {
    const target = writeFileResolved(values.out, output);
    process.stdout.write(`${target}\n`);
    return;
  }
  process.stdout.write(output);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void runCliEntrypoint(main, { label: "audit:source-independence", usage: USAGE });
}
