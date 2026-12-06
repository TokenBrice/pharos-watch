import { z } from "zod";
import { canonicalExitRouteScopedId } from "@shared/types/exit-route-identity";
import { USER_AGENT } from "../../lib/constants";
import { GT_API_BASE } from "../../lib/dex-cron-constants";
import { fetchJsonWithRetry } from "../../lib/fetch-retry";
import { fetchPagedTokenPools, type PagedTokenPoolsResult } from "../../lib/paged-token-pools";
import type { ParsedPool } from "./crawl-helpers";
import type { GtPool } from "./types";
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

// parseGtShapedPool dereferences `attributes` unconditionally and reads every
// other field through optional chaining and fail-closed numeric parsers, so the
// page schema only asserts each row is an object carrying an `attributes`
// object; the declared GtPool shape is what that parser enforces field by field.
const GtPoolRowSchema = z.custom<GtPool>((row) =>
  row != null && typeof row === "object" && "attributes" in row && row.attributes != null && typeof row.attributes === "object");
const GtTokenPoolsPageSchema = z.object({ data: z.array(GtPoolRowSchema) });

type GtPoolKind = "concentrated" | "stable-amm" | "amm";

export function fetchGtTokenPools(
  tokenAddress: string,
  gtChain: string,
  signal?: AbortSignal,
  maxRetries = 0,
  timeoutMs = 15_000,
): Promise<PagedTokenPoolsResult<GtPool>> {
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

// Shared projection for both GT-shaped providers; the 24h volume and the
// pool_created_at normalization are provider-specific and passed in.
export function parseGtShapedPool<TVolume extends number | null>(
  pool: GtShapedPool,
  chain: string,
  volume24hUsd: TVolume,
  createdAt: string | null,
): ParsedPool<TVolume> | null {
  const attrs = pool.attributes;
  const dexId = pool.relationships?.dex?.data?.id;
  const poolAddress = canonicalExitRouteScopedId(chain, attrs.address ?? "");
  const baseTokenId = pool.relationships?.base_token?.data?.id;
  const quoteTokenId = pool.relationships?.quote_token?.data?.id;
  const baseTokenAddress = canonicalExitRouteScopedId(chain, baseTokenId?.split("_").pop() ?? "");
  const quoteTokenAddress = canonicalExitRouteScopedId(chain, quoteTokenId?.split("_").pop() ?? "");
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

export function parseGtPool(pool: GtPool, chain: string): ParsedPool<number | null> | null {
  return parseGtShapedPool(
    pool,
    chain,
    parseGtVolume24hUsd(pool.attributes.volume_usd?.h24),
    pool.attributes.pool_created_at,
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
