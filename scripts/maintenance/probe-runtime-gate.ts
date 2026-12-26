import { z } from "zod";
import { CHAIN_META } from "@shared/types/chain-identity";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { getPegTaxonomyByType, getPegTaxonomyByCurrency } from "@shared/lib/peg-taxonomy";
import { detectTrackedFxListFills } from "@shared/lib/pricing-list-fills";
import { getPricingSourceRegistryEntry } from "@shared/lib/pricing-source-registry";
import { relativeBps } from "@shared/lib/depeg-signals";
import {
  COINGECKO_MICRO_VOLUME_MIN_USD,
  COINGECKO_MICRO_VOLUME_OUTLIER_MAX_DEVIATION_BPS,
  COINGECKO_MICRO_VOLUME_OUTLIER_REASON,
  detectDefiLlamaListFillDefaultPrices,
  isUncorroboratedDefiLlamaReferenceQuote,
} from "@shared/lib/pricing-source-policy";
import { assessFreshnessTimestamp } from "@shared/lib/api-freshness-age";
import {
  assertCliUsage,
  parseCliInteger,
  parseStrictCliArgs,
  requireCliString,
  runDirectCli,
} from "../lib/cli-args.mjs";
import { renderMarkdownRows } from "../lib/markdown-report";

const quoteSchema = z.object({
  usd: z.number().positive(),
  usd_market_cap: z.number().nullish(),
  usd_24h_vol: z.number().nonnegative().nullish(),
  last_updated_at: z.number().nullish(),
});
const identitySchema = z.object({
  id: z.string(),
  symbol: z.string(),
  name: z.string().min(1),
  platforms: z.record(z.string(), z.string().nullable()).optional(),
  tickers: z.array(z.object({ is_stale: z.boolean(), market: z.object({ identifier: z.string() }) })).optional(),
});
const listSchema = z.object({ peggedAssets: z.array(z.unknown()) });
const peerRowSchema = z.object({
  id: z.union([z.string(), z.number()]).transform(String),
  price: z.unknown(),
  symbol: z.string(),
  name: z.string(),
  circulating: z.unknown(),
});
const listRowSchema = peerRowSchema.extend({
  pegType: z.string(),
  gecko_id: z.string().nullish(),
});
const detailSchema = z.object({
  symbol: z.string(),
  name: z.string(),
  address: z.string().nullish(),
  chains: z.array(z.string()).optional(),
  chainBalances: z.record(z.string(), z.unknown()).optional(),
  gecko_id: z.string().nullish(),
});
type Candidate = { symbol: string; geckoId?: string; llamaId?: string; chain?: string; address?: string; peg: string; navToken?: boolean };
type Evidence = { identity?: unknown; quotes?: unknown; list?: unknown; detail?: unknown; platform?: string };
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function evaluateRuntimeGate(candidate: Candidate, evidence: Evidence, nowSec: number) {
  const { symbol, geckoId, llamaId, address, chain, peg } = candidate;
  const paths = [];
  const warnings = [];
  const matches = (value?: string | null) =>
    !address || Boolean(value && (address.startsWith("0x") ? same(value, address) : value === address));
  const identity = identitySchema.safeParse(evidence.identity).data;
  const quote = geckoId ? z.record(z.string(), z.unknown()).safeParse(evidence.quotes).data?.[geckoId] : null;
  const cg = quoteSchema.safeParse(quote).data;
  const cgMatch = Boolean(
    identity &&
    identity.id === geckoId &&
    same(identity.symbol, symbol) &&
    matches(identity.platforms?.[evidence.platform ?? chain ?? ""]),
  );
  const maxAgeSec = getPricingSourceRegistryEntry("coingecko")?.maxTrustedAgeSec;
  // Mirror the Worker-only pricing-source-freshness future skew until shared.
  const age = assessFreshnessTimestamp(nowSec, cg?.last_updated_at, 10 * 60);
  const stale = age.reason ?? (maxAgeSec == null || age.ageSeconds > maxAgeSec ? "stale_observed_at" : null);
  const bounds = getPegTaxonomyByCurrency(peg)?.hardcodedPriceBounds;
  const inBounds = (value: number) => !bounds || (value >= bounds[0] && value <= bounds[1]);
  const micro =
    cg &&
    peg === "USD" &&
    cg.usd_24h_vol != null &&
    cg.usd_24h_vol < COINGECKO_MICRO_VOLUME_MIN_USD &&
    (relativeBps(cg.usd, 1)?.absRawBps ?? Infinity) > COINGECKO_MICRO_VOLUME_OUTLIER_MAX_DEVIATION_BPS;
  const cgPrice = cgMatch && !stale && cg && !micro && inBounds(cg.usd) ? cg.usd : null;
  if (geckoId || (!llamaId && address)) {
    if (!identity?.tickers?.some((t) => !t.is_stale && t.market.identifier))
      warnings.push("Verify trading venues and market depth");
    if (cg?.usd_24h_vol == null) warnings.push("Trading volume unavailable");
    warnings.push("Review 14-day market continuity");
    paths.push({
      source: "CoinGecko",
      price: cgPrice,
      supplyUsd: cgPrice && cg?.usd_market_cap && cg.usd_market_cap > 0 ? cg.usd_market_cap : null,
      observedAtSec: cg?.last_updated_at ?? null,
      maxAgeSec,
      reason: !cgMatch
        ? "Identity mismatch or unavailable"
        : stale
          ? stale
          : micro
            ? COINGECKO_MICRO_VOLUME_OUTLIER_REASON
            : !cgPrice
              ? "Price outside peg bounds"
              : !cg?.usd_market_cap || cg.usd_market_cap < 0
                ? "Market cap unavailable"
                : "Current price and market cap",
    });
  }
  if (llamaId) {
    const rawList = listSchema.safeParse(evidence.list).data?.peggedAssets;
    const list = rawList?.filter((entry): entry is Record<string, unknown> =>
      entry != null && typeof entry === "object" && !Array.isArray(entry));
    const rawRow = list?.find((asset) => String(asset.id) === llamaId);
    const row = listRowSchema.safeParse(rawRow).data;
    const detail = detailSchema.safeParse(evidence.detail).data;
    const chains = detail?.chains ?? Object.keys(detail?.chainBalances ?? {});
    const linked = Boolean(geckoId && cgMatch && row?.gecko_id === geckoId);
    const deployment =
      chains.length > 0 &&
      (!chain ||
        (chains.some((label) => same(label, CHAIN_META[chain].name)) &&
          (linked || (matches(detail?.address) && chains.length === 1))));
    const match =
      row &&
      detail &&
      (!row.gecko_id || !detail.gecko_id || row.gecko_id === detail.gecko_id) &&
      same(row.symbol, symbol) &&
      same(detail.symbol, symbol) &&
      same(detail.name, row.name) &&
      (!geckoId || (row.gecko_id === geckoId && (!detail.gecko_id || detail.gecko_id === geckoId))) &&
      deployment &&
      getPegTaxonomyByType(row.pegType)?.currency === peg;
    const price = z.number().positive().safeParse(row?.price).data;
    const isAdmittedPeer = (candidateRow: { id?: unknown; price?: unknown }): boolean => {
      const parsed = peerRowSchema.safeParse(candidateRow).data;
      if (!parsed || !parsed.name.trim() || !parsed.symbol.trim()) return false;
      const peerCirculating = z.record(z.string(), z.number().nonnegative()).safeParse(parsed.circulating).data;
      const peerSupply = peerCirculating ? getCirculatingRawOrNull({ circulating: peerCirculating }) : null;
      return peerSupply !== null && peerSupply >= 0;
    };
    const fill =
      price &&
      (detectDefiLlamaListFillDefaultPrices(list ?? []).has(price) ||
        (rawRow &&
          detectTrackedFxListFills(list ?? [], {
            isAdmittedPeer,
            ...(match ? { prospectiveCandidate: { llamaId, pegCurrency: peg, navToken: candidate.navToken } } : {}),
          }).has(rawRow)) ||
        isUncorroboratedDefiLlamaReferenceQuote({
          price,
          referencePrice: peg === "USD" ? 1 : null,
          sources: "defillama",
        }));
    const accepted = match && price && inBounds(price) && (!fill || (linked && cgPrice === price));
    const circulating = z.record(z.string(), z.number().nonnegative()).safeParse(row?.circulating).data;
    const supply = getCirculatingRawOrNull({ circulating });
    paths.push({
      source: "DefiLlama",
      price: accepted ? price : null,
      observedAtSec: null,
      supplyUsd: match && supply && supply > 0 ? supply : null,
      circulating,
      reason: !match
        ? "List and detail identity unavailable or inconsistent"
        : !accepted
          ? "Price missing, outside bounds or uncorroborated default"
          : !supply
            ? "Supply unavailable"
            : "List price and circulating USD",
    });
  }
  const hasPrice = paths.some((path) => path.price !== null);
  const hasSupply = paths.some((path) => path.supplyUsd !== null);
  const verdict = !hasPrice ? "block" : hasSupply ? "admit" : "needs-supply-plan";
  return { verdict, paths, warnings, retrievedAtSec: nowSec };
}

export async function runGate(argv: string[]) {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      "gecko-id": { type: "string" },
      "llama-id": { type: "string" },
      symbol: { type: "string" },
      address: { type: "string" },
      "timeout-ms": { type: "string" },
      peg: { type: "string" },
      "nav-token": { type: "boolean" },
      "dry-run": { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  if (values.help)
    return console.log(
      "gate:runtime --symbol <sym> [--gecko-id <id>] [--llama-id <id>] [--address <chain:addr>] [--peg USD] [--nav-token] [--timeout-ms <n>] [--dry-run] [--json]\nChecks standard provider paths. Review issuer, market and custom supply evidence separately.",
    );
  const symbol = requireCliString(values.symbol, "--symbol");
  let geckoId = typeof values["gecko-id"] === "string" ? values["gecko-id"] : undefined;
  const llamaId = typeof values["llama-id"] === "string" ? values["llama-id"] : undefined;
  assertCliUsage(
    (geckoId || llamaId || values.address) &&
      (!geckoId || /^[a-z0-9_-]+$/.test(geckoId)) &&
      (!llamaId || /^[1-9]\d*$/.test(llamaId)),
    "Supply a valid --gecko-id, --llama-id or --address",
  );
  const peg = String(values.peg ?? "USD").toUpperCase();
  assertCliUsage(getPegTaxonomyByCurrency(peg), "Unknown --peg");
  const parts = /^([a-z0-9-]+):(\S+)$/.exec(String(values.address));
  const chain = parts?.[1],
    address = parts?.[2];
  assertCliUsage(
    !values.address ||
      (chain &&
        Object.hasOwn(CHAIN_META, chain) &&
        address &&
        (CHAIN_META[chain].type !== "evm" || /^0x[a-f0-9]{40}$/i.test(address))),
    "Expected --address chain:addr",
  );
  const timeout = parseCliInteger(values["timeout-ms"] ?? "15000", { name: "--timeout-ms", min: 1, max: 120000 });
  const cg = "https://api.coingecko.com/api/v3";
  const discover = !geckoId && !llamaId;
  const quoteUrl = (id: string) =>
    cg +
    "/simple/price?ids=" +
    encodeURIComponent(id) +
    "&vs_currencies=usd&include_market_cap=true&include_last_updated_at=true&include_24hr_vol=true";
  const urls = {
    ...(chain && (discover || geckoId) && CHAIN_META[chain].evmChainId ? { platforms: cg + "/asset_platforms" } : {}),
    ...(geckoId ? { identity: cg + "/coins/" + geckoId, quotes: quoteUrl(geckoId) } : {}),
    ...(llamaId
      ? {
          list: "https://stablecoins.llama.fi/stablecoins?includePrices=true",
          detail: "https://stablecoins.llama.fi/stablecoin/" + llamaId,
        }
      : {}),
  };
  const candidate = { geckoId, llamaId, chain, address, symbol, peg, ...(values["nav-token"] ? { navToken: true } : {}) };
  if (values["dry-run"]) {
    const plan = discover
      ? [...Object.values(urls), cg + "/coins/{platform}/contract/" + address, quoteUrl("{resolved-id}")]
      : Object.values(urls);
    return console.log(values.json ? JSON.stringify({ candidate, plan }) : plan.join("\n"));
  }
  const errors: Record<string, string> = {};
  async function read(key: string, url: string): Promise<unknown> {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
      const body = await response.text();
      if (!response.ok) throw new Error("HTTP " + response.status);
      return JSON.parse(body);
    } catch (error) {
      errors[key] = String(error);
      return null;
    }
  }
  const data = Object.fromEntries(
    await Promise.all(Object.entries(urls).map(async ([key, url]) => [key, await read(key, url)] as const)),
  );
  const platform =
    chain && urls.platforms
      ? (z
          .array(z.object({ id: z.string(), chain_identifier: z.number().nullable() }))
          .safeParse(data.platforms)
          .data?.find((p) => p.chain_identifier === CHAIN_META[chain].evmChainId)?.id ?? "")
      : chain;
  if (discover && platform && address) {
    urls.identity = cg + "/coins/" + encodeURIComponent(platform) + "/contract/" + encodeURIComponent(address);
    data.identity = await read("identity", urls.identity);
    geckoId = identitySchema.safeParse(data.identity).data?.id;
    if (geckoId) {
      candidate.geckoId = geckoId;
      urls.quotes = quoteUrl(geckoId);
      data.quotes = await read("quotes", urls.quotes);
    }
  }
  const report = evaluateRuntimeGate(candidate, { ...data, platform }, Math.floor(Date.now() / 1000));
  if (values.json) console.log(JSON.stringify({ candidate, urls, errors, ...report }));
  else
    console.log(
      [
        report.verdict,
        ...renderMarkdownRows({
          headings: ["Provider", "Price", "Supply or market cap (USD)", "Finding"],
          rows: report.paths,
          cells: (row) => [row.source, row.price ?? "Unavailable", row.supplyUsd ?? "Unavailable", row.reason],
        }),
        ...report.warnings,
        ...Object.values(errors),
      ].join("\n"),
    );
  if (report.verdict !== "admit") process.exitCode = 1;
}

runDirectCli(import.meta.url, () => runGate(process.argv.slice(2)));
