import { canonicalExitRouteChain, canonicalExitRouteScopedId } from "@shared/types/exit-route-identity";
import { logWorkerEventArgs } from "../../lib/structured-log";
import {
  CIRCUIT_SOURCE,
  USER_AGENT,
} from "../../lib/constants";
import { fetchTextWithRetry } from "../../lib/fetch-retry";
import {
  applyJsonParseFailureDiagnostic,
  applyNonOkProviderDiagnostic,
  buildPricingProviderDiagnostic,
  isProviderCircuitAllowed,
  recoverProviderOnNoCandidates,
  recordProviderOutcomeSafe,
  responseFromBufferedBody,
} from "../../lib/pricing-provider-lifecycle";
import { getCache, setCache } from "../../lib/db-cache";
import { parseJson, tryParseJson } from "../../lib/json-parse";
import { logWorkerEvent } from "../../lib/structured-log";
import {
  CmcCategoryCoinSchema,
  CmcCategoryResponseSchema,
  CmcLatestQuoteEntrySchema,
  CmcLatestQuotesResponseSchema,
} from "../../lib/schemas";
import {
  createPricingAssetAttempt,
  endpointLabel,
  type PricingProviderAttemptDiagnostic,
} from "../../lib/pricing-provider-diagnostics";
import {
  applyResolvedPrice,
  type PeggedAsset,
} from "./enrich-prices-shared";
import {
  collectMissingPriceCandidates,
  type EnrichPassResult,
  type FallbackPriceQuote,
  isFreshFallbackObservedAt,
  isUsableFallbackPrice,
  parseUnixOrIsoTimestampSec,
  quarantineInvalidFallbackRows,
  UNIQUE_ACTIVE_SYMBOLS,
} from "./enrich-prices-pass-common";

const CMC_REQUEST_TIMEOUT_MS = 10_000;
const CMC_MAX_RETRIES = 0;
const CMC_CATEGORY_LIMIT = 300;
// CMC rolls its quote `last_updated` timestamps on an hourly cadence and the
// consumer fetch lands ~90s after each roll boundary, so a window equal to the
// cadence drops a quote that missed exactly one roll (age = cadence + fetch
// offset). The fetch window therefore admits one full missed roll, and the
// verified-cache bridge window additionally covers one rotation-skipped fetch
// hour (`CMC_TARGETED_MAX_SLUGS` rotates candidate slugs when more than 25
// remain), while anything older still goes missing instead of publishing stale.
const CMC_FETCH_COOLDOWN_SEC = 3600;
const CMC_STALENESS_GRACE_SEC = 300;
const CMC_QUOTE_MAX_AGE_SEC = CMC_FETCH_COOLDOWN_SEC + CMC_STALENESS_GRACE_SEC;
const CMC_VERIFIED_QUOTE_BRIDGE_SEC = 2 * CMC_FETCH_COOLDOWN_SEC + CMC_STALENESS_GRACE_SEC;
const CMC_PASSTHROUGH_STATUSES = [400, 401, 403, 404, 408, 409, 418, 425, 429, 451, 500, 502, 503, 504];
const CMC_CATEGORY_ENDPOINT = "pro-api.coinmarketcap.com/v1/cryptocurrency/category";
const CMC_QUOTES_ENDPOINT = "pro-api.coinmarketcap.com/v3/cryptocurrency/quotes/latest";
const CMC_STABLECOIN_CATEGORY_ID = "604f2753ebccdd50cd175fc1";
const CMC_LAST_FETCH_CACHE_KEY = "cmc_last_fetch";
// v1 inferred the provider chain from a local address match and folded native case.
const CMC_VERIFIED_QUOTES_CACHE_KEY = "cmc_verified_targeted_quotes:v2";
const CMC_BAD_SLUGS_CACHE_KEY = "cmc_bad_slugs:v1";
const CMC_BAD_SLUG_QUARANTINE_SEC = 24 * 60 * 60;
const CMC_TARGETED_MAX_SLUGS = 25;
const CMC_VERIFIED_QUOTES_MAX_ENTRIES = 100;
// Provider platform slugs are an explicit allowlist, never generic chain aliases.
const CMC_PLATFORM_CHAINS: Readonly<Record<string, string | undefined>> = {
  ethereum: "ethereum",
  solana: "solana",
  bnb: "bsc",
  "polygon-ecosystem-token": "polygon",
  avalanche: "avalanche",
  arbitrum: "arbitrum",
  base: "base",
  tron: "tron",
  aptos: "aptos",
  sui: "sui",
};

interface CmcFallbackQuote extends FallbackPriceQuote {
  observedAt: number;
  symbol: string;
  slug?: string;
}

export interface CmcTargetedCandidate {
  asset: PeggedAsset;
  index: number;
}

interface CmcVerifiedTargetedQuote {
  assetId: string;
  slug: string;
  symbol: string;
  price: number;
  volume24h: number;
  observedAt: number;
  providerAddress: string | null;
  chain: string | null;
  active: true;
}

export function selectRotatedCmcCandidates(
  candidates: readonly CmcTargetedCandidate[],
  nowSec = Math.floor(Date.now() / 1_000),
  originalMissingPriceIds?: ReadonlySet<string>,
): CmcTargetedCandidate[] {
  const groups = originalMissingPriceIds?.size
    ? [
        candidates.filter(({ asset }) => originalMissingPriceIds.has(asset.id)),
        candidates.filter(({ asset }) => !originalMissingPriceIds.has(asset.id)),
      ]
    : [candidates];
  const selected: CmcTargetedCandidate[] = [];
  for (const group of groups) {
    const capacity = CMC_TARGETED_MAX_SLUGS - selected.length;
    if (capacity === 0) break;
    const start = group.length > capacity
      ? (Math.floor(nowSec / CMC_FETCH_COOLDOWN_SEC) * capacity) % group.length
      : 0;
    selected.push(...Array.from(
      { length: Math.min(capacity, group.length) },
      (_, offset) => group[(start + offset) % group.length]!,
    ));
  }
  return selected;
}

function buildSkippedCmcAttempts(
  candidates: readonly CmcTargetedCandidate[],
  skipReason: "circuit-open" | "provider-suppressed" | "request-cap",
  rejectionClass: string,
): NonNullable<PricingProviderAttemptDiagnostic["assetAttempts"]> {
  return candidates.slice(0, 100).map((candidate) => createPricingAssetAttempt({
    assetId: candidate.asset.id,
    adapter: "coinmarketcap",
    target: `slug:${candidate.asset.cmcSlug}`,
    state: "skipped",
    skipReason,
    rejectionClass,
    candidateAt: Math.floor(Date.now() / 1000),
  }));
}

function resolveVerifiedCmcDeployment(
  asset: PeggedAsset,
  chain: string | null | undefined,
  providerAddress: string | null | undefined,
): { chain: string; target: string } | null {
  if (!chain || !providerAddress?.trim()) return null;
  const canonicalChain = canonicalExitRouteChain(chain);
  const target = canonicalExitRouteScopedId(canonicalChain, providerAddress);
  return (asset.contracts ?? []).some((deployment) => (
    canonicalExitRouteChain(deployment.chain) === canonicalChain &&
    canonicalExitRouteScopedId(canonicalChain, deployment.address) === target
  )) ? { chain: canonicalChain, target } : null;
}

function parseVerifiedCmcQuote(value: unknown): CmcVerifiedTargetedQuote | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  if (
    typeof entry.assetId !== "string" || entry.assetId.length > 160 ||
    typeof entry.slug !== "string" || entry.slug.length > 160 ||
    typeof entry.symbol !== "string" || entry.symbol.length > 40 ||
    typeof entry.price !== "number" || !Number.isFinite(entry.price) || entry.price <= 0 ||
    typeof entry.volume24h !== "number" || !Number.isFinite(entry.volume24h) || entry.volume24h <= 0 ||
    typeof entry.observedAt !== "number" || !Number.isFinite(entry.observedAt) || entry.observedAt <= 0 ||
    entry.active !== true ||
    !(entry.providerAddress == null || typeof entry.providerAddress === "string") ||
    !(entry.chain == null || typeof entry.chain === "string")
  ) return null;
  return {
    assetId: entry.assetId,
    slug: entry.slug,
    symbol: entry.symbol,
    price: entry.price,
    volume24h: entry.volume24h,
    observedAt: Math.floor(entry.observedAt),
    providerAddress: typeof entry.providerAddress === "string" ? entry.providerAddress.trim() : null,
    chain: typeof entry.chain === "string" ? entry.chain.slice(0, 80) : null,
    active: true,
  };
}

async function loadVerifiedCmcQuotes(db: D1Database | undefined): Promise<CmcVerifiedTargetedQuote[]> {
  if (!db) return [];
  try {
    const row = await getCache(db, CMC_VERIFIED_QUOTES_CACHE_KEY);
    if (!row) return [];
    const parsed = tryParseJson(row.value, { onFailure: () => undefined });
    if (!Array.isArray(parsed)) return [];
    return parsed
      .slice(0, CMC_VERIFIED_QUOTES_MAX_ENTRIES)
      .map(parseVerifiedCmcQuote)
      .filter((entry): entry is CmcVerifiedTargetedQuote => entry != null);
  } catch (error) {
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "verified_quotes_load_failed",
      job: "sync-stablecoins",
      provider: "coinmarketcap",
      message: "Failed to load verified targeted quotes",
      error,
    });
    return [];
  }
}

function replayVerifiedCmcQuotes(params: {
  assets: PeggedAsset[];
  candidates: readonly CmcTargetedCandidate[];
  cachedQuotes: readonly CmcVerifiedTargetedQuote[];
  fxRates: Record<string, number> | undefined;
}): { resolved: number; diagnostic: PricingProviderAttemptDiagnostic | null } {
  if (params.candidates.length === 0 || params.cachedQuotes.length === 0) {
    return { resolved: 0, diagnostic: null };
  }
  const cachedByAssetId = new Map(params.cachedQuotes.map((quote) => [quote.assetId, quote] as const));
  const attempts: NonNullable<PricingProviderAttemptDiagnostic["assetAttempts"]> = [];
  let resolved = 0;
  for (const candidate of params.candidates) {
    const cached = cachedByAssetId.get(candidate.asset.id);
    if (!cached) continue;
    const hasConfiguredContracts = (candidate.asset.contracts?.length ?? 0) > 0;
    const providerIdentity = resolveVerifiedCmcDeployment(candidate.asset, cached.chain, cached.providerAddress);
    const accepted =
      cached.slug === candidate.asset.cmcSlug?.toLowerCase() &&
      cached.symbol === candidate.asset.symbol.toUpperCase() &&
      cached.active &&
      (!hasConfiguredContracts || providerIdentity != null) &&
      isFreshFallbackObservedAt(cached.observedAt, CMC_VERIFIED_QUOTE_BRIDGE_SEC) &&
      isUsableFallbackPrice(candidate.asset, cached.price, params.fxRates);
    attempts.push(createPricingAssetAttempt({
      assetId: candidate.asset.id,
      adapter: "coinmarketcap-verified-cache",
      source: "coinmarketcap",
      ...(accepted && providerIdentity
        ? providerIdentity
        : { target: `slug:${candidate.asset.cmcSlug}` }),
      state: "attempted",
      result: accepted ? "resolved" : "rejected",
      ...(!accepted ? { rejectionClass: "cached-quote-rejected" } : {}),
      candidateAt: Math.floor(Date.now() / 1_000),
      observedAt: cached.observedAt,
      replaySafe: true,
    }));
    if (!accepted) continue;
    applyResolvedPrice(
      params.assets[candidate.index],
      cached.price,
      "coinmarketcap",
      "fallback",
      cached.observedAt,
      "upstream",
    );
    resolved += 1;
  }
  return {
    resolved,
    diagnostic: buildPricingProviderDiagnostic({
      source: "coinmarketcap",
      stage: "fallback",
      endpoint: "coinmarketcap:verified-targeted-cache",
      candidateCount: attempts.length,
    }, {
      ok: true,
      success: true,
      responseRowCount: params.cachedQuotes.length,
      resolvedCount: resolved,
      assetAttempts: attempts,
    }),
  };
}

async function loadQuarantinedCmcSlugs(db: D1Database | undefined, nowSec: number): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (!db) return result;
  try {
    const row = await getCache(db, CMC_BAD_SLUGS_CACHE_KEY);
    if (!row) return result;
    const parsed = tryParseJson(row.value, { onFailure: () => undefined });
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return result;
    for (const [slug, expiresAt] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > nowSec) {
        result.set(slug.toLowerCase(), Math.floor(expiresAt));
      }
    }
  } catch (error) {
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "cmc_bad_slugs_load_failed",
      job: "sync-stablecoins",
      provider: "coinmarketcap",
      message: "Failed to load quarantined CMC slugs",
      error,
    });
  }
  return result;
}

async function persistQuarantinedCmcSlugs(
  db: D1Database | undefined,
  existing: ReadonlyMap<string, number>,
  newlyRejectedSlugs: readonly string[],
  nowSec: number,
): Promise<void> {
  if (!db || newlyRejectedSlugs.length === 0) return;
  const merged = new Map<string, number>();
  for (const [slug, expiresAt] of existing) {
    if (expiresAt > nowSec) merged.set(slug, expiresAt);
  }
  for (const slug of newlyRejectedSlugs) {
    merged.set(slug.toLowerCase(), nowSec + CMC_BAD_SLUG_QUARANTINE_SEC);
  }
  try {
    await setCache(db, CMC_BAD_SLUGS_CACHE_KEY, JSON.stringify(Object.fromEntries(merged)));
  } catch (error) {
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "cmc_bad_slugs_persist_failed",
      job: "sync-stablecoins",
      provider: "coinmarketcap",
      message: "Failed to persist quarantined CMC slugs",
      error,
    });
  }
}

async function persistVerifiedCmcQuotes(
  db: D1Database | undefined,
  previous: readonly CmcVerifiedTargetedQuote[],
  accepted: readonly CmcVerifiedTargetedQuote[],
): Promise<void> {
  if (!db || accepted.length === 0) return;
  const merged = new Map<string, CmcVerifiedTargetedQuote>();
  for (const quote of [...previous, ...accepted]) {
    if (isFreshFallbackObservedAt(quote.observedAt, CMC_VERIFIED_QUOTE_BRIDGE_SEC)) {
      merged.set(quote.assetId, quote);
    }
  }
  try {
    await setCache(
      db,
      CMC_VERIFIED_QUOTES_CACHE_KEY,
      JSON.stringify([...merged.values()].slice(-CMC_VERIFIED_QUOTES_MAX_ENTRIES)),
    );
  } catch (error) {
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "verified_quotes_persist_failed",
      job: "sync-stablecoins",
      provider: "coinmarketcap",
      message: "Failed to persist verified targeted quotes",
      error,
    });
  }
}

/** Reads an identity string from a raw provider row before its shape is admitted. */
function readRawCmcString(row: unknown, field: "slug" | "symbol"): string | null {
  if (row == null || typeof row !== "object" || Array.isArray(row)) return null;
  const value = (row as Record<string, unknown>)[field];
  return typeof value === "string" ? value : null;
}

function buildCmcQuotesUrl(slugs: readonly string[]): string {
  return `https://${CMC_QUOTES_ENDPOINT}?slug=${encodeURIComponent(slugs.join(","))}&convert=USD&skip_invalid=true`;
}

function fetchCmcText(url: string, cmcApiKey: string, signal: AbortSignal) {
  return fetchTextWithRetry(
    url,
    {
      headers: {
        "X-CMC_PRO_API_KEY": cmcApiKey,
        Accept: "application/json",
        "User-Agent": USER_AGENT,
      },
      signal,
    },
    CMC_MAX_RETRIES,
    {
      timeoutMs: CMC_REQUEST_TIMEOUT_MS,
      passthroughStatuses: CMC_PASSTHROUGH_STATUSES,
      returnFinalResponse: true,
    },
  );
}

async function fetchTargetedCmcQuotes(params: {
  assets: PeggedAsset[];
  candidates: CmcTargetedCandidate[];
  originalMissingPriceIds?: ReadonlySet<string>;
  cmcApiKey: string;
  fxRates: Record<string, number> | undefined;
  signal?: AbortSignal;
}): Promise<{
  resolved: number;
  acceptedQuotes: CmcVerifiedTargetedQuote[];
  diagnostic: PricingProviderAttemptDiagnostic;
  rateLimited: boolean;
  rejectedSlugs: string[];
}> {
  const slugs = params.candidates.map((entry) => entry.asset.cmcSlug!.toLowerCase());
  const url = buildCmcQuotesUrl(slugs);
  const timeout = AbortSignal.timeout(CMC_REQUEST_TIMEOUT_MS);
  const requestSignal = params.signal ? AbortSignal.any([params.signal, timeout]) : timeout;
  const fetchQuotes = (requestSlugs: readonly string[]) =>
    fetchCmcText(buildCmcQuotesUrl(requestSlugs), params.cmcApiKey, requestSignal);
  let result = await fetchQuotes(slugs);
  let excludedSlug: string | undefined;
  const deferredSlugs = new Set<string>();
  if (result?.response.status === 400) {
    const errorBody = tryParseJson(result.body, { onFailure: () => undefined }) as
      { status?: { error_message?: unknown } } | null;
    // CMC v3 still rejects unknown slugs with skip_invalid=true. Isolate only
    // an exact requested slug named by its documented error, and retry once
    // within the original request deadline; unknown errors remain fail-closed.
    excludedSlug = slugs.find((slug) => errorBody?.status?.error_message === `Invalid value for 'slug': '${slug}'`);
    const remaining = slugs.filter((slug) => slug !== excludedSlug);
    if (excludedSlug && remaining.length > 0) {
      const missingSlugs = params.candidates
        .filter(({ asset }) => params.originalMissingPriceIds?.has(asset.id))
        .map(({ asset }) => asset.cmcSlug!.toLowerCase())
        .filter((slug) => slug !== excludedSlug);
      // Spend the single retry on actual price gaps before optional corroboration.
      const retrySlugs = missingSlugs.length > 0 ? missingSlugs : remaining;
      for (const slug of remaining) {
        if (!retrySlugs.includes(slug)) deferredSlugs.add(slug);
      }
      result = await fetchQuotes(retrySlugs);
    }
  }
  const diagnostic = buildPricingProviderDiagnostic({
    source: "coinmarketcap",
    stage: "fallback",
    endpoint: endpointLabel(url),
    candidateCount: params.candidates.length,
  }, {
    status: result?.response.status ?? null,
    ok: result?.response.ok === true,
    assetAttempts: params.candidates.slice(0, 100).map((candidate) => (
      createPricingAssetAttempt({
        assetId: candidate.asset.id,
        adapter: "coinmarketcap",
        target: `slug:${candidate.asset.cmcSlug}`,
        ...(deferredSlugs.has(candidate.asset.cmcSlug!.toLowerCase())
          ? { state: "skipped" as const, skipReason: "request-cap" as const, rejectionClass: "retry-priority-deferred" }
          : candidate.asset.cmcSlug!.toLowerCase() === excludedSlug
            ? { state: "attempted" as const, result: "rejected" as const, rejectionClass: "unsupported-quote" }
            : { state: "attempted" as const, result: "unresolved" as const }),
        candidateAt: Math.floor(Date.now() / 1000),
      })
    )),
  });
  const updateAttempt = (
    assetId: string,
    result: "resolved" | "rejected",
    rejectionClass?: string,
    observedAt?: number | null,
    identity?: { chain: string; target: string } | null,
  ): void => {
    diagnostic.assetAttempts = diagnostic.assetAttempts?.map((attempt) => (
      attempt.assetId === assetId
        ? {
            ...attempt,
            result,
            ...(rejectionClass ? { rejectionClass } : {}),
            ...(observedAt !== undefined ? { observedAt } : {}),
            ...(identity ?? {}),
          }
        : attempt
    ));
  };
  const failAllAttempts = (value: PricingProviderAttemptDiagnostic): PricingProviderAttemptDiagnostic => ({
    ...value,
    assetAttempts: value.assetAttempts?.map((attempt) => attempt.state === "skipped" || attempt.result === "rejected"
      ? attempt
      : {
          ...attempt,
          result: "failed",
          rejectionClass: value.errorClass ?? Object.keys(value.rejectionReasonCounts ?? {})[0] ?? "upstream-error",
        }),
  });
  if (!result?.response.ok) {
    const nonOkDiagnostic = await applyNonOkProviderDiagnostic(
      diagnostic,
      result ? responseFromBufferedBody(result) : null,
    );
    return {
      resolved: 0,
      acceptedQuotes: [],
      diagnostic: failAllAttempts(nonOkDiagnostic),
      rateLimited: result?.response.status === 429,
      rejectedSlugs: excludedSlug ? [excludedSlug] : [],
    };
  }

  const jsonResult = parseJson(result.body, { onFailure: () => undefined });
  if (!jsonResult.ok) {
    return {
      resolved: 0,
      acceptedQuotes: [],
      diagnostic: failAllAttempts(applyJsonParseFailureDiagnostic(diagnostic, jsonResult.message)),
      rateLimited: false,
      rejectedSlugs: excludedSlug ? [excludedSlug] : [],
    };
  }
  const json = jsonResult.value;
  const parsed = CmcLatestQuotesResponseSchema.safeParse(json);
  const rawRows = parsed.success ? parsed.data.data : null;
  const rows = rawRows
    ? quarantineInvalidFallbackRows("coinmarketcap", rawRows.entries(), CmcLatestQuoteEntrySchema)
    : null;
  if (!rawRows || !rows || (rows.invalidKeys.length > 0 && rows.valid.length === 0)) {
    return {
      resolved: 0,
      acceptedQuotes: [],
      diagnostic: failAllAttempts({
        ...diagnostic,
        errorClass: "invalid-shape",
        errorMessage: "Expected CoinMarketCap v3 latest-quotes payload",
        rejectionReasonCounts: { "invalid-shape": 1 },
      }),
      rateLimited: false,
      rejectedSlugs: excludedSlug ? [excludedSlug] : [],
    };
  }

  const quotesBySlug = new Map(rows.valid.map(([, entry]) => [entry.slug.toLowerCase(), entry]));
  // A malformed row naming a requested slug leaves that slug unverified, even
  // beside a well-formed duplicate.
  const invalidSlugs = new Set<string>();
  for (const index of rows.invalidKeys) {
    const slug = readRawCmcString(rawRows[index], "slug");
    if (slug !== null) invalidSlugs.add(slug.toLowerCase());
  }
  const rejections: NonNullable<PricingProviderAttemptDiagnostic["rejectionReasonCounts"]> = {};
  const reject = (reason: keyof typeof rejections): void => {
    rejections[reason] = (rejections[reason] ?? 0) + 1;
  };
  let resolved = 0;
  let matched = 0;
  const acceptedQuotes: CmcVerifiedTargetedQuote[] = [];
  for (const candidate of params.candidates) {
    const expectedSlug = candidate.asset.cmcSlug!.toLowerCase();
    if (deferredSlugs.has(expectedSlug)) continue;
    const quote = quotesBySlug.get(expectedSlug);
    if (expectedSlug === excludedSlug) {
      reject("unsupported-quote");
      updateAttempt(candidate.asset.id, "rejected", "unsupported-quote");
      continue;
    }
    if (invalidSlugs.has(expectedSlug)) {
      reject("invalid-shape");
      updateAttempt(candidate.asset.id, "rejected", "invalid-shape");
      continue;
    }
    if (!quote) {
      reject("missing-quote");
      updateAttempt(candidate.asset.id, "rejected", "missing-quote");
      continue;
    }
    const platformSlug = quote.platform?.slug?.toLowerCase() ?? "";
    const providerChain = Object.prototype.hasOwnProperty.call(CMC_PLATFORM_CHAINS, platformSlug)
      ? CMC_PLATFORM_CHAINS[platformSlug]
      : undefined;
    const providerIdentity = resolveVerifiedCmcDeployment(candidate.asset, providerChain, quote.platform?.token_address);
    const requiresContractIdentity = (candidate.asset.contracts?.length ?? 0) > 0;
    if (
      quote.slug.toLowerCase() !== expectedSlug ||
      quote.symbol.toUpperCase() !== candidate.asset.symbol.toUpperCase() ||
      quote.is_active !== 1 ||
      (requiresContractIdentity && providerIdentity == null)
    ) {
      reject("unsupported-quote");
      updateAttempt(candidate.asset.id, "rejected", "unsupported-quote");
      continue;
    }
    matched += 1;
    const usdQuote = Array.isArray(quote.quote)
      ? quote.quote.find((entry) => entry.symbol.toUpperCase() === "USD")
      : quote.quote.USD;
    const price = usdQuote?.price;
    const volume24h = usdQuote?.volume_24h;
    const observedAt = parseUnixOrIsoTimestampSec(usdQuote?.last_updated);
    if (!isFreshFallbackObservedAt(observedAt, CMC_QUOTE_MAX_AGE_SEC)) {
      reject("stale");
      updateAttempt(candidate.asset.id, "rejected", "stale", observedAt, providerIdentity);
      continue;
    }
    if (
      price == null || price <= 0 || volume24h == null || !Number.isFinite(volume24h) || volume24h <= 0 ||
      !isUsableFallbackPrice(candidate.asset, price, params.fxRates)
    ) {
      reject("price-rejected");
      updateAttempt(candidate.asset.id, "rejected", "price-rejected", observedAt, providerIdentity);
      continue;
    }
    applyResolvedPrice(
      params.assets[candidate.index],
      price,
      "coinmarketcap",
      "fallback",
      observedAt!,
      "upstream",
    );
    resolved += 1;
    acceptedQuotes.push({
      assetId: candidate.asset.id,
      slug: expectedSlug,
      symbol: candidate.asset.symbol.toUpperCase(),
      price,
      volume24h,
      observedAt: observedAt!,
      providerAddress: providerIdentity?.target ?? null,
      chain: providerIdentity?.chain ?? null,
      active: true,
    });
    updateAttempt(candidate.asset.id, "resolved", undefined, observedAt, providerIdentity);
  }

  return {
    resolved,
    acceptedQuotes,
    diagnostic: {
      ...diagnostic,
      success: true,
      responseRowCount: quotesBySlug.size,
      matchedCount: matched,
      resolvedCount: resolved,
      ...(Object.keys(rejections).length > 0 ? { rejectionReasonCounts: rejections } : {}),
    },
    rateLimited: false,
    rejectedSlugs: excludedSlug ? [excludedSlug] : [],
  };
}

async function markCmcFetchCooldown(db: D1Database | undefined, reason: "success" | "targeted 429" | "429"): Promise<void> {
  if (!db) return;
  try {
    await setCache(db, CMC_LAST_FETCH_CACHE_KEY, JSON.stringify({
      version: 1,
      kind: reason === "success" ? "success" : "rate-limited",
    }));
  } catch (error) {
    logWorkerEventArgs("handler", "warn", `[enrich-prices] Failed to update CMC rate-limit timestamp after ${reason}:`, error);
  }
}

export async function runCmcPass(
  assets: PeggedAsset[],
  cmcApiKey: string | undefined,
  fxRates: Record<string, number> | undefined,
  db: D1Database | undefined,
  signal?: AbortSignal,
  originalMissingPriceIds?: ReadonlySet<string>,
): Promise<EnrichPassResult> {
  let resolved = 0;
  const diagnostics: PricingProviderAttemptDiagnostic[] = [];
  const cachedVerifiedQuotes = await loadVerifiedCmcQuotes(db);
  const finishWithVerifiedContinuity = (): EnrichPassResult => {
    // Replay only after the producer opportunity. An admissible cache bridge
    // must not remove a missing asset from fresh hourly collection.
    const replay = replayVerifiedCmcQuotes({
      assets,
      candidates: collectMissingPriceCandidates(assets).filter((entry) => entry.asset.cmcSlug != null),
      cachedQuotes: cachedVerifiedQuotes,
      fxRates,
    });
    resolved += replay.resolved;
    if (replay.diagnostic) diagnostics.push(replay.diagnostic);
    return { resolved, failures: [], diagnostics };
  };

  const missingAfterPass1b = collectMissingPriceCandidates(assets);
  if (missingAfterPass1b.length === 0) {
    await recoverProviderOnNoCandidates({
      db,
      circuitSource: CIRCUIT_SOURCE.CMC_PRICES,
      diagnostic: {
        source: "coinmarketcap",
        stage: "no-candidates",
        endpoint: CMC_CATEGORY_ENDPOINT,
      },
      diagnostics,
    });
    return diagnostics.length > 0 ? { resolved, failures: [], diagnostics } : { resolved, failures: [] };
  }

  const cmcAllowed = cmcApiKey
    ? await isProviderCircuitAllowed({
        db,
        circuitSource: CIRCUIT_SOURCE.CMC_PRICES,
        diagnostic: {
          source: "coinmarketcap",
          stage: "fallback",
          endpoint: CMC_CATEGORY_ENDPOINT,
          candidateCount: missingAfterPass1b.length,
        },
        diagnostics,
        errorMessage: "CoinMarketCap circuit open",
      })
    : true;
  if (cmcApiKey && cmcAllowed) {
    let shouldCall = true;
    if (db) {
      try {
        const row = await getCache(db, CMC_LAST_FETCH_CACHE_KEY);
        if (row) {
          const nowSec = Math.floor(Date.now() / 1000);
          const marker = tryParseJson(row.value, { onFailure: () => undefined });
          const successful = marker != null && typeof marker === "object" && !Array.isArray(marker)
            && (marker as Record<string, unknown>).version === 1
            && (marker as Record<string, unknown>).kind === "success";
          // Success consumes the current UTC-hour quota, not an hour after
          // completion; rolling completion time skips jittered hourly slots.
          // Legacy/unknown markers and 429s retain the full rolling backoff.
          shouldCall = nowSec >= row.updatedAt && (successful
            ? Math.floor(nowSec / CMC_FETCH_COOLDOWN_SEC) > Math.floor(row.updatedAt / CMC_FETCH_COOLDOWN_SEC)
            : nowSec - row.updatedAt >= CMC_FETCH_COOLDOWN_SEC);
        }
      } catch (error) {
        logWorkerEventArgs("handler", "warn", "[enrich-prices] CMC rate-limit check failed, proceeding with call:", error);
      }
    }

    if (shouldCall) {
      const url = `https://${CMC_CATEGORY_ENDPOINT}?id=${CMC_STABLECOIN_CATEGORY_ID}&limit=${CMC_CATEGORY_LIMIT}&convert=USD`;
      const cmcTimeout = AbortSignal.timeout(CMC_REQUEST_TIMEOUT_MS);
      const cmcSignal = signal ? AbortSignal.any([signal, cmcTimeout]) : cmcTimeout;
      const cmcResult = await fetchCmcText(url, cmcApiKey, cmcSignal);
      const diagnostic: PricingProviderAttemptDiagnostic = buildPricingProviderDiagnostic({
        source: "coinmarketcap",
        stage: "fallback",
        endpoint: endpointLabel(url),
        candidateCount: missingAfterPass1b.length,
      }, {
        status: cmcResult?.response.status ?? null,
        ok: cmcResult?.response.ok === true,
      });

      let providerAttempts = 1;
      let providerSuccesses = 0;
      let categoryRateLimited = false;

      if (cmcResult?.response.ok) {
        const cmcJsonResult = parseJson(cmcResult.body, { onFailure: () => undefined });
        if (!cmcJsonResult.ok) {
          diagnostics.push(applyJsonParseFailureDiagnostic(diagnostic, cmcJsonResult.message));
        } else {
          const cmcJson = cmcJsonResult.value;
          const parsed = CmcCategoryResponseSchema.safeParse(cmcJson);
          const categoryRows = parsed.success
            ? quarantineInvalidFallbackRows("coinmarketcap", parsed.data.data.coins.entries(), CmcCategoryCoinSchema)
            : null;
          if (!parsed.success || !categoryRows || (categoryRows.invalidKeys.length > 0 && categoryRows.valid.length === 0)) {
            diagnostics.push({
              ...diagnostic,
              errorClass: "invalid-shape",
              errorMessage: "Expected CoinMarketCap category payload with data.num_tokens and quote timestamps",
              rejectionReasonCounts: { "invalid-shape": 1 },
            });
          } else {
            const cmcData = parsed.data;
            // Truncation and identity census use the raw received rows, so a
            // quarantined malformed row still counts and still contests its symbol.
            const rawCoins = cmcData.data.coins;
            const categoryTruncated =
              cmcData.data.num_tokens > CMC_CATEGORY_LIMIT ||
              rawCoins.length < cmcData.data.num_tokens;
            diagnostic.responseRowCount = rawCoins.length;
            if (categoryRows.invalidKeys.length > 0) {
              diagnostic.rejectionReasonCounts = { "invalid-shape": categoryRows.invalidKeys.length };
            }
            const cmcBySymbol = new Map<string, CmcFallbackQuote>();
            const cmcBySlug = new Map<string, CmcFallbackQuote>();
            const rawSymbolCounts = new Map<string, number>();
            const rawSlugCounts = new Map<string, number>();
            // A row without a usable symbol means provider-wide uniqueness is unproven.
            let symbolCensusComplete = !categoryTruncated;
            for (const raw of rawCoins) {
              const rawSlug = readRawCmcString(raw, "slug");
              if (rawSlug !== null) {
                const normalizedSlug = rawSlug.toLowerCase();
                rawSlugCounts.set(normalizedSlug, (rawSlugCounts.get(normalizedSlug) ?? 0) + 1);
              }
              if (categoryTruncated) continue;
              const rawSymbol = readRawCmcString(raw, "symbol");
              if (rawSymbol === null) {
                symbolCensusComplete = false;
                continue;
              }
              const symbol = rawSymbol.toUpperCase();
              const count = (rawSymbolCounts.get(symbol) ?? 0) + 1;
              if (count > 1) {
                logWorkerEventArgs("handler", "warn", `[enrich] CMC symbol collision: ${symbol}`);
              }
              rawSymbolCounts.set(symbol, count);
            }
            // A malformed row naming a slug leaves that slug unverified.
            const invalidSlugs = new Set<string>();
            for (const index of categoryRows.invalidKeys) {
              const slug = readRawCmcString(rawCoins[index], "slug");
              if (slug !== null) invalidSlugs.add(slug.toLowerCase());
            }
            // Keep cmcBySlug usable even when categoryTruncated is true; symbol-only
            // matching stays gated on a complete category census.
            for (const [, entry] of categoryRows.valid) {
              const symbol = entry.symbol.toUpperCase();
              const price = entry.quote?.USD?.price;
              const observedAt = parseUnixOrIsoTimestampSec(entry.quote?.USD?.last_updated);
              if (
                price != null &&
                price > 0 &&
                isFreshFallbackObservedAt(observedAt, CMC_QUOTE_MAX_AGE_SEC)
              ) {
                const quote: CmcFallbackQuote = {
                  price,
                  observedAt: observedAt!,
                  observedAtMode: "upstream",
                  symbol,
                };
                if (entry.slug) quote.slug = entry.slug;
                // Even a stale, unpriced or malformed sibling makes symbol-only identity ambiguous.
                if (!categoryTruncated && rawSymbolCounts.get(symbol) === 1) cmcBySymbol.set(symbol, quote);
                const normalizedSlug = entry.slug?.toLowerCase();
                if (normalizedSlug && !invalidSlugs.has(normalizedSlug) && rawSlugCounts.get(normalizedSlug) === 1) {
                  cmcBySlug.set(normalizedSlug, quote);
                }
              }
            }

            let categoryResolved = 0;
            for (const entry of missingAfterPass1b) {
              const symbolKey = entry.asset.symbol.toUpperCase();
              const allowSymbolFallback = symbolCensusComplete && UNIQUE_ACTIVE_SYMBOLS.has(symbolKey);
              const slug = entry.asset.cmcSlug;
              const cmcQuote = slug
                ? cmcBySlug.get(slug.toLowerCase())
                : allowSymbolFallback
                  ? cmcBySymbol.get(symbolKey)
                  : undefined;
              if (cmcQuote != null && isUsableFallbackPrice(entry.asset, cmcQuote.price, fxRates)) {
                applyResolvedPrice(
                  assets[entry.index],
                  cmcQuote.price,
                  "coinmarketcap",
                  "fallback",
                  cmcQuote.observedAt,
                  cmcQuote.observedAtMode,
                );
                resolved += 1;
                categoryResolved += 1;
              }
            }
            providerSuccesses += 1;
            diagnostic.resolvedCount = categoryResolved;
            diagnostic.success = true;
            if (categoryTruncated) {
              diagnostic.errorClass = "truncated-response";
              diagnostic.errorMessage =
                `CoinMarketCap category response has an unseen tail (${cmcData.data.coins.length}/${cmcData.data.num_tokens}); symbol-only matches were ignored while curated slugs remained eligible`;
            }
            diagnostics.push(diagnostic);
          }
        }
      } else {
        diagnostics.push(await applyNonOkProviderDiagnostic(
          diagnostic,
          cmcResult ? responseFromBufferedBody(cmcResult) : null,
        ));
        logWorkerEventArgs("handler", "warn", `[enrich] CMC API returned ${cmcResult?.response.status ?? "no response"}`);
        if (cmcResult?.response.status === 429) {
          categoryRateLimited = true;
          await markCmcFetchCooldown(db, "429");
        }
      }

      // Run targeted lookup independently of category failure (except on 429 rate-limit).
      const nowSec = Math.floor(Date.now() / 1_000);
      const quarantinedSlugs = await loadQuarantinedCmcSlugs(db, nowSec);
      const allSlugCandidates = collectMissingPriceCandidates(assets)
        .filter((entry) => entry.asset.cmcSlug != null);
      const quarantinedCandidates = allSlugCandidates.filter((entry) =>
        quarantinedSlugs.has(entry.asset.cmcSlug!.toLowerCase()),
      );
      const allTargetedCandidates = allSlugCandidates.filter((entry) =>
        !quarantinedSlugs.has(entry.asset.cmcSlug!.toLowerCase()),
      );
      if (quarantinedCandidates.length > 0) {
        diagnostics.push(buildPricingProviderDiagnostic({
          source: "coinmarketcap",
          stage: "fallback",
          endpoint: `${CMC_QUOTES_ENDPOINT}:bad-slug-quarantine`,
          candidateCount: quarantinedCandidates.length,
        }, {
          ok: true,
          success: true,
          assetAttempts: buildSkippedCmcAttempts(quarantinedCandidates, "provider-suppressed", "unsupported-quote"),
        }));
      }
      const targetedCandidates = categoryRateLimited
        ? []
        : selectRotatedCmcCandidates(allTargetedCandidates, nowSec, originalMissingPriceIds);
      let targetedRateLimited = false;
      if (targetedCandidates.length > 0) {
        providerAttempts += 1;
        const targeted = await fetchTargetedCmcQuotes({
          assets,
          candidates: targetedCandidates,
          originalMissingPriceIds,
          cmcApiKey,
          fxRates,
          signal,
        });
        resolved += targeted.resolved;
        await persistVerifiedCmcQuotes(db, cachedVerifiedQuotes, targeted.acceptedQuotes);
        if (targeted.rejectedSlugs.length > 0) {
          await persistQuarantinedCmcSlugs(db, quarantinedSlugs, targeted.rejectedSlugs, nowSec);
        }
        diagnostics.push(targeted.diagnostic);
        if (targeted.diagnostic.success) providerSuccesses += 1;
        targetedRateLimited = targeted.rateLimited;
        if (targetedRateLimited) await markCmcFetchCooldown(db, "targeted 429");
      }
      const targetedIds = new Set(targetedCandidates.map((candidate) => candidate.asset.id));
      const cappedTargetedCandidates = categoryRateLimited
        ? []
        : allTargetedCandidates.filter((candidate) => !targetedIds.has(candidate.asset.id));
      if (cappedTargetedCandidates.length > 0) {
        diagnostics.push(buildPricingProviderDiagnostic({
          source: "coinmarketcap",
          stage: "fallback",
          endpoint: `${CMC_QUOTES_ENDPOINT}:request-cap`,
          candidateCount: cappedTargetedCandidates.length,
        }, {
          ok: true,
          success: true,
          errorClass: "cap",
          errorMessage: `Skipped ${cappedTargetedCandidates.length} targeted CMC slugs after request cap`,
          assetAttempts: buildSkippedCmcAttempts(cappedTargetedCandidates, "request-cap", "cap"),
        }));
      }

      if (providerSuccesses > 0 && !categoryRateLimited && !targetedRateLimited) {
        await markCmcFetchCooldown(db, "success");
      }
      await recordProviderOutcomeSafe({
        db,
        circuitSource: CIRCUIT_SOURCE.CMC_PRICES,
        attempted: providerAttempts,
        successful: providerSuccesses,
      });
    } else {
      const cooldownCandidates = missingAfterPass1b.filter((entry) => entry.asset.cmcSlug != null);
      if (cooldownCandidates.length > 0) {
        diagnostics.push(buildPricingProviderDiagnostic({
          source: "coinmarketcap",
          stage: "fallback",
          endpoint: `${CMC_QUOTES_ENDPOINT}:cooldown`,
          candidateCount: cooldownCandidates.length,
        }, {
          ok: true,
          success: true,
          errorClass: "cooldown",
          errorMessage: "CoinMarketCap fetch cooldown active",
          assetAttempts: buildSkippedCmcAttempts(cooldownCandidates, "provider-suppressed", "cooldown"),
        }));
      }
    }
  } else if (cmcApiKey && !cmcAllowed) {
    const blockedDiagnostic = diagnostics[diagnostics.length - 1];
    const blockedCandidates = missingAfterPass1b.filter((entry) => entry.asset.cmcSlug != null);
    if (blockedDiagnostic && blockedCandidates.length > 0) {
      blockedDiagnostic.assetAttempts = buildSkippedCmcAttempts(blockedCandidates, "circuit-open", "blocked");
    }
    logWorkerEventArgs("handler", "warn", "[enrich] CoinMarketCap circuit open — skipping pass 2");
  }

  return finishWithVerifiedContinuity();
}
