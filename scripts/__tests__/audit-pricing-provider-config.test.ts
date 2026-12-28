import { describe, expect, it, vi } from "vitest";
import { jsonResponse } from "@shared/test-utils/mock-fetch";
import {
  auditBinance,
  auditBitstamp,
  auditCoinbase,
  parsePricingProviderAuditArgs,
  runPricingProviderAudit,
} from "../maintenance/audit-pricing-provider-config";
import {
  buildDexPricingSourceGapAudit,
  renderDexPricingSourceGapMarkdown,
  type DexGapDexPriceRow,
  type DexGapStablecoinRow,
} from "../maintenance/audit-dex-pricing-source-gaps";

describe("audit-pricing-provider-config", () => {
  it("parses provider audit options before any live reads", () => {
    expect(parsePricingProviderAuditArgs([])["live-source-shapes"]).toBeUndefined();
    expect(parsePricingProviderAuditArgs(["--live-source-shapes"])["live-source-shapes"]).toBe(true);
    expect(parsePricingProviderAuditArgs(["-h"]).help).toBe(true);
  });

  it.each([["--unknown"], ["extra"], ["--live-source-shapes", "--live-source-shapes"]])(
    "rejects invalid provider audit usage %j", (...argv) => {
      expect(() => parsePricingProviderAuditArgs(argv)).toThrow(expect.objectContaining({ exitCode: 2 }));
    },
  );

  it("treats Binance regional blocking as a skipped successful live audit", async () => {
    const fetchImpl = vi.fn(async () => new Response("blocked", { status: 451 }));

    await expect(auditBinance(fetchImpl as typeof fetch)).resolves.toMatchObject({
      provider: "binance",
      ok: true,
      missing: [],
      notes: [expect.stringContaining("451")],
    });
  });

  it("treats Bitstamp runner network failures as a skipped successful live audit", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });

    await expect(auditBitstamp(fetchImpl as typeof fetch)).resolves.toMatchObject({
      provider: "bitstamp",
      ok: true,
      missing: [],
      notes: [expect.stringContaining("fetch failed")],
    });
  });

  it("throws on provider metadata parse or shape failures", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ products: [] }));

    await expect(auditCoinbase(fetchImpl as typeof fetch)).rejects.toThrow(
      "coinbase metadata shape drift",
    );
  });

  it("fails the aggregate audit when a configured provider is missing pairs", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href.includes("binance")) {
        return jsonResponse({ symbols: [{ symbol: "USDTUSD", status: "TRADING" }] });
      }
      if (href.includes("kraken")) {
        return jsonResponse({
          error: [],
          result: {
            DAIUSD: { altname: "DAIUSD", wsname: "DAI/USD" },
            EURCUSD: { altname: "EURCUSD", wsname: "EURC/USD" },
            EURRUSD: { altname: "EURRUSD", wsname: "EURR/USD" },
            PAXGUSD: { altname: "PAXGUSD", wsname: "PAXG/USD" },
            PYUSDUSD: { altname: "PYUSDUSD", wsname: "PYUSD/USD" },
            TGBPUSD: { altname: "TGBPUSD", wsname: "TGBP/USD" },
            USD1USD: { altname: "USD1USD", wsname: "USD1/USD" },
            USDCUSD: { altname: "USDCUSD", wsname: "USDC/USD" },
            USDSUSD: { altname: "USDSUSD", wsname: "USDS/USD" },
            USDTUSD: { altname: "USDTUSD", wsname: "USDT/USD" },
          },
        });
      }
      if (href.includes("bitstamp")) {
        return jsonResponse([
          { name: "PYUSD/USD", trading: "Enabled" },
          { name: "USDC/USD", trading: "Enabled" },
          { name: "USDT/USD", trading: "Enabled" },
        ]);
      }
      if (href.includes("coinbase")) {
        return jsonResponse([
          { id: "USDT-USD", status: "online" },
          { id: "PAXG-USD", status: "online" },
          { id: "USDS-USD", status: "online" },
          { id: "USD1-USD", status: "online" },
          { id: "HONEY-USD", status: "online" },
        ]);
      }
      return new Response("not found", { status: 404 });
    });

    await expect(runPricingProviderAudit({ fetchImpl: fetchImpl as typeof fetch })).rejects.toThrow(
      "provider config drift detected: binance",
    );
  });
});

function dexPriceRow(overrides: Partial<DexGapDexPriceRow>): DexGapDexPriceRow {
  return {
    stablecoin_id: "test-usd",
    dex_price_usd: 1,
    source_pool_count: 1,
    source_total_tvl: 1_000_000,
    price_sources_json: JSON.stringify([
      { protocol: "curve", chain: "ethereum", price: 1, tvl: 1_000_000, updatedAt: 1_700_000_000 },
    ]),
    updated_at: 1_700_000_000,
    ...overrides,
  };
}

function stablecoinRow(overrides: Partial<DexGapStablecoinRow>): DexGapStablecoinRow {
  return {
    id: "test-usd",
    symbol: "TUSD",
    price: 1,
    priceSource: "coingecko",
    consensusSources: ["coingecko"],
    agreeSources: ["coingecko"],
    circulating: { peggedUSD: 10_000_000 },
    contracts: [{ chain: "ethereum", address: "0x0000000000000000000000000000000000000001" }],
    ...overrides,
  };
}

const providerSupplyCases: Array<{
  circulating: Record<string, number> | undefined;
  marketCapUsd: number | null;
  rendered: string;
}> = [
  { circulating: undefined, marketCapUsd: null, rendered: "N/A (supply unavailable)" },
  { circulating: {}, marketCapUsd: null, rendered: "N/A (supply unavailable)" },
  { circulating: { peggedUSD: 0 }, marketCapUsd: 0, rendered: "$0" },
];

describe("audit-dex-pricing-source-gaps", () => {
  it("accepts an empty aggregate envelope without a shape warning", () => {
    const audit = buildDexPricingSourceGapAudit({
      stablecoins: [stablecoinRow({})],
      dexPrices: [dexPriceRow({ price_sources_json: JSON.stringify({ aggregateObservedAt: 1_700_000_000, sources: [] }) })],
    });
    expect(audit.warnings).toEqual([]);
    expect(audit.registryGaps).toEqual([]);
  });
  it.each(providerSupplyCases.flatMap((row) => [false, true].map((envelope) => ({ ...row, envelope }))))(
    "renders provider targeting supply without coercing absence (%j)", ({ circulating, marketCapUsd, rendered, envelope }) => {
      const price = dexPriceRow({ source_total_tvl: 6_000_000 });
      if (envelope) price.price_sources_json = JSON.stringify({ aggregateObservedAt: price.updated_at, sources: JSON.parse(price.price_sources_json!) });
      const audit = buildDexPricingSourceGapAudit({
        stablecoins: [stablecoinRow({ circulating })],
        dexPrices: [price],
      });
      expect(audit.providerTargetingGaps).toMatchObject([{ marketCapUsd }]);
      expect(renderDexPricingSourceGapMarkdown(audit)).toContain(`| ${rendered} |`);
      expect(audit.warnings).toEqual([]);
    },
  );

  it("preserves missing consensusSources as unavailable depth", () => {
    const p = dexPriceRow({ source_total_tvl: 6e6 }), noSrc = { consensusSources: undefined, agreeSources: undefined };
    expect(buildDexPricingSourceGapAudit({ stablecoins: [stablecoinRow(noSrc)], dexPrices: [p] }).providerTargetingGaps).toEqual([]);
    const u = buildDexPricingSourceGapAudit({ stablecoins: [stablecoinRow({ price: null, ...noSrc })], dexPrices: [p] });
    expect(u.providerTargetingGaps).toMatchObject([{ sourceDepth: null }]);
    expect(renderDexPricingSourceGapMarkdown(u)).toContain("N/A (depth unavailable)");
  });
});
