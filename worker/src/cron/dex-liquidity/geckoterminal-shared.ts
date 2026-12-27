import { z } from "zod";
import { CHAIN_META } from "@shared/types/chain-identity";
import { canonicalExitRouteScopedId } from "@shared/types/exit-route-identity";
import { USER_AGENT } from "../../lib/constants";
import { GT_API_BASE } from "../../lib/dex-cron-constants";
import { fetchJsonWithRetry } from "../../lib/fetch-retry";
import { fetchPagedTokenPools, type PagedTokenPoolsResult } from "../../lib/paged-token-pools";
import { GT_TOKEN_POOLS_MAX_PAGES, GT_TOKEN_POOLS_PAGE_SIZE } from "./constants";
import { parseStrictFiniteDecimal } from "./direct-api-json";

/**
 * Hard per-response byte cap for GeckoTerminal token-pool pages. A 20-row page
 * is tens of kilobytes — the provider serves at most `GT_TOKEN_POOLS_PAGE_SIZE`
 * rows per page and the scan stops at `GT_TOKEN_POOLS_MAX_PAGES` — so this keeps
 * a mis-served body from being buffered and parsed inside the isolate while
 * leaving an order of magnitude of headroom for legitimate pages.
 */
const GT_TOKEN_POOLS_MAX_RESPONSE_BYTES = 1024 * 1024;

const GtTokenPoolsPageSchema = z.object({ data: z.array(z.unknown()) });

const GtPoolSchema = z.object({
  id: z.string().nullable().optional(),
  type: z.string().nullable().optional(),
  attributes: z.object({
    address: z.string(),
    name: z.string().nullable().optional(),
    pool_created_at: z.string().nullable().optional(),
    base_token_price_usd: z.string().nullable().optional(),
    quote_token_price_usd: z.string().nullable().optional(),
    base_token_price_quote_token: z.string().nullable().optional(),
    quote_token_price_base_token: z.string().nullable().optional(),
    base_token_price_native_currency: z.string().nullable().optional(),
    quote_token_price_native_currency: z.string().nullable().optional(),
    reserve_in_usd: z.string().nullable().optional(),
    volume_usd: z.object({ h24: z.string().nullable().optional() }).nullable().optional(),
  }),
  relationships: z.object({
    base_token: z.object({ data: z.object({ id: z.string(), type: z.string().optional() }).nullable().optional() }).nullable().optional(),
    quote_token: z.object({ data: z.object({ id: z.string(), type: z.string().optional() }).nullable().optional() }).nullable().optional(),
    dex: z.object({ data: z.object({ id: z.string(), type: z.string().optional() }).nullable().optional() }).nullable().optional(),
  }).nullable().optional(),
});

type GtPoolKind = "concentrated" | "stable-amm" | "amm";

export function fetchGtTokenPools(
  tokenAddress: string,
  gtChain: string,
  signal?: AbortSignal,
  maxRetries = 0,
  timeoutMs = 15_000,
): Promise<PagedTokenPoolsResult<unknown>> {
  return fetchPagedTokenPools({
    maxPages: GT_TOKEN_POOLS_MAX_PAGES,
    pageSize: GT_TOKEN_POOLS_PAGE_SIZE,
    fetchPage: async (page) => {
      try {
        const encodedTokenAddress = encodeURIComponent(tokenAddress);
        const url = `${GT_API_BASE}/networks/${gtChain}/tokens/${encodedTokenAddress}/pools?page=${page}`;
        const result = await fetchJsonWithRetry<unknown>(
          url,
          {
            headers: {
              "User-Agent": USER_AGENT,
              Accept: "application/json",
            },
            signal,
          },
          maxRetries,
          { timeoutMs, passthrough404: true, maxResponseBytes: GT_TOKEN_POOLS_MAX_RESPONSE_BYTES },
        );
        if (!result) throw new Error(`GeckoTerminal ${gtChain} token-pools request failed`);
        if (result.response.status === 404) return [];
        if (!result.response.ok) {
          throw new Error(`GeckoTerminal ${gtChain} token-pools returned ${result.response.status}`);
        }
        const parsedPage = GtTokenPoolsPageSchema.safeParse(result.body);
        if (!parsedPage.success) {
          const issue = parsedPage.error.issues[0];
          throw new Error(
            `GeckoTerminal ${gtChain} token-pools malformed-page: ${issue?.path.join(".") || "root"}: ${issue?.message}`,
          );
        }
        return parsedPage.data.data;
      } catch (error) {
        // A later-page 429/timeout must not discard a completed page-1 200, and
        // must not read as "no more pages": the rows already read are kept and
        // the scan is reported incomplete.
        if (page > 1) return { pageFailed: true };
        throw error;
      }
    },
  });
}

// GT-shaped pool input shared by the GeckoTerminal API and CoinGecko's
// GT-compat onchain format; gated fields are optional because neither
// transport validates rows.
type GtShapedPool = {
  attributes: {
    address?: string;
    name: string;
    base_token_price_usd?: string | null;
    quote_token_price_usd?: string | null;
    reserve_in_usd?: string | null;
    base_token_price_native_currency?: string | null;
    quote_token_price_native_currency?: string | null;
    base_token_price_quote_token?: string | null;
    quote_token_price_base_token?: string | null;
  };
  relationships?: {
    base_token?: { data?: { id?: string } };
    quote_token?: { data?: { id?: string } };
    dex?: { data?: { id?: string } };
  };
};

// Pair-ratio projection for the pool-price coherence policy: `undefined`
// keeps "field absent from the payload" (guard stays inert) distinct from
// `null` "present but unusable" (the provider broken-price signature).
function parseOptionalPairRatio(value: string | null | undefined): number | null | undefined {
  if (value === undefined) return undefined;
  const parsed = parseStrictFiniteDecimal(value) ?? Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function extractGtRelationshipTokenAddress(chain: string, tokenId: string | null): string {
  if (!tokenId) return "";
  const providers = CHAIN_META[chain]?.providers;
  for (const prefix of [providers?.coingecko, providers?.geckoTerminal, chain]) {
    if (prefix && tokenId.startsWith(`${prefix}_`)) {
      return tokenId.slice(prefix.length + 1);
    }
  }
  // Non-EVM addresses (e.g. TON base64url jettons or Sui Move types) can contain
  // underscores, whereas non-EVM network slugs never do; strip only the leading
  // `<network>_` prefix. EVM networks such as `polygon_pos` keep trailing split.
  if (CHAIN_META[chain]?.type === "other") {
    const firstSep = tokenId.indexOf("_");
    return firstSep >= 0 ? tokenId.slice(firstSep + 1) : tokenId;
  }
  return tokenId.split("_").pop() ?? "";
}

/**
 * One GT-shaped provider pool. `TVolume` is the provider's 24h volume reading:
 * GeckoTerminal leaves an absent or unparseable reading `null` (DEC-19, never a
 * fresh 0); CoinGecko onchain resolves its own reading during admission.
 */
export type ParsedPool<TVolume extends number | null = number> = {
  dexId: string;
  poolAddress: string;
  tvlUsd: number;
  volume24hUsd: TVolume;
  baseTokenAddress: string;
  quoteTokenAddress: string;
  baseTokenPriceUsd: number;
  quoteTokenPriceUsd: number;
  /** Pair-ratio inputs for the pool-price coherence policy; `undefined` = field absent from the payload, `null` = present but unusable. */
  baseTokenPriceQuoteToken?: number | null;
  quoteTokenPriceBaseToken?: number | null;
  baseTokenPriceNativeCurrency?: number | null;
  quoteTokenPriceNativeCurrency?: number | null;
  createdAt: string | null;
  poolName: string;
};

// Shared projection for both GT-shaped providers; the 24h volume and the
// pool_created_at normalization are provider-specific and passed in.
export function parseGtShapedPool<TVolume extends number | null>(
  pool: GtShapedPool,
  chain: string,
  volume24hUsd: TVolume,
  createdAt: string | null,
): ParsedPool<TVolume> | null {
  const attrs = pool.attributes;
  const dexId = typeof pool.relationships?.dex?.data?.id === "string" ? pool.relationships.dex.data.id : null;
  const poolAddress = typeof attrs.address === "string" ? canonicalExitRouteScopedId(chain, attrs.address) : "";
  const baseTokenId = typeof pool.relationships?.base_token?.data?.id === "string"
    ? pool.relationships.base_token.data.id
    : null;
  const quoteTokenId = typeof pool.relationships?.quote_token?.data?.id === "string"
    ? pool.relationships.quote_token.data.id
    : null;
  const baseTokenAddress = canonicalExitRouteScopedId(chain, extractGtRelationshipTokenAddress(chain, baseTokenId));
  const quoteTokenAddress = canonicalExitRouteScopedId(chain, extractGtRelationshipTokenAddress(chain, quoteTokenId));
  if (!dexId || !poolAddress || !baseTokenAddress || !quoteTokenAddress) return null;

  return {
    dexId,
    poolAddress,
    tvlUsd: parseStrictFiniteDecimal(attrs.reserve_in_usd) ?? Number.NaN,
    volume24hUsd,
    baseTokenAddress,
    quoteTokenAddress,
    baseTokenPriceUsd: parseStrictFiniteDecimal(attrs.base_token_price_usd) ?? Number.NaN,
    quoteTokenPriceUsd: parseStrictFiniteDecimal(attrs.quote_token_price_usd) ?? Number.NaN,
    baseTokenPriceQuoteToken: parseOptionalPairRatio(attrs.base_token_price_quote_token),
    quoteTokenPriceBaseToken: parseOptionalPairRatio(attrs.quote_token_price_base_token),
    baseTokenPriceNativeCurrency: parseOptionalPairRatio(attrs.base_token_price_native_currency),
    quoteTokenPriceNativeCurrency: parseOptionalPairRatio(attrs.quote_token_price_native_currency),
    createdAt,
    poolName: attrs.name,
  };
}

/**
 * GeckoTerminal 24h volume reading: an explicit finite non-negative value
 * (including "0") is a measurement; an absent, null, unparseable or negative
 * field is no reading (`null`, DEC-19), never a fresh 0.
 */
function parseGtVolume24hUsd(h24: string | null | undefined): number | null {
  const parsed = parseStrictFiniteDecimal(h24) ?? Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function parseGtPool(rawPool: unknown, chain: string): ParsedPool<number | null> | null {
  const parsed = GtPoolSchema.safeParse(rawPool);
  if (!parsed.success) return null;
  const attrs = parsed.data.attributes;
  const rels = parsed.data.relationships;
  return parseGtShapedPool(
    {
      attributes: {
        address: attrs.address,
        name: attrs.name ?? "",
        base_token_price_usd: attrs.base_token_price_usd,
        quote_token_price_usd: attrs.quote_token_price_usd,
        reserve_in_usd: attrs.reserve_in_usd,
        base_token_price_native_currency: attrs.base_token_price_native_currency,
        quote_token_price_native_currency: attrs.quote_token_price_native_currency,
        base_token_price_quote_token: attrs.base_token_price_quote_token,
        quote_token_price_base_token: attrs.quote_token_price_base_token,
      },
      relationships: rels
        ? {
            base_token: rels.base_token ? { data: rels.base_token.data ?? undefined } : undefined,
            quote_token: rels.quote_token ? { data: rels.quote_token.data ?? undefined } : undefined,
            dex: rels.dex ? { data: rels.dex.data ?? undefined } : undefined,
          }
        : undefined,
    },
    chain,
    parseGtVolume24hUsd(attrs.volume_usd?.h24),
    attrs.pool_created_at ?? null,
  );
}

// Concentrated-liquidity DEX IDs (GeckoTerminal `relationships.dex.data.id`).
// Prefix allowlist rather than a bare `v3`/`v4` substring match so DEXes whose
// names merely contain those substrings (e.g. "traderv3-stable") aren't
// misclassified. Add new concentrated-liquidity venues here as they appear.
const CONCENTRATED_DEX_PREFIXES = ["uniswap-v3", "uniswap-v4", "pancakeswap-v3", "sushiswap-v3", "quickswap-v3"];

function getGtPoolKind(dexId: string): GtPoolKind {
  if (CONCENTRATED_DEX_PREFIXES.some((prefix) => dexId.startsWith(prefix))) {
    return "concentrated";
  }
  if (dexId.includes("stable")) {
    return "stable-amm";
  }
  return "amm";
}

export function getGtPoolType(dexId: string): string {
  return `gt-${getGtPoolKind(dexId)}`;
}
