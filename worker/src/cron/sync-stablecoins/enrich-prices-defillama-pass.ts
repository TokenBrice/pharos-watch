import { LEGACY_SOLOMON_USDV_ID } from "../../lib/solomon-usdv-identity";
import { isDefiLlamaContractQuoteExcluded } from "../../lib/defillama-contract-quote-exclusions";
import { logWorkerEventArgs } from "../../lib/structured-log";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { shareRateQuoteChain } from "@shared/lib/onchain-supply-probe";
import { detectDefiLlamaContractFillDefaultPrices } from "@shared/lib/pricing-source-policy";
import { getPricingSourceRegistryEntry } from "@shared/lib/pricing-source-registry";
import { CHAIN_META, resolveChainId } from "@shared/types/chain-identity";
import { CIRCUIT_SOURCE, DEFILLAMA_COINS } from "../../lib/constants";
import { fetchJsonWithRetry } from "../../lib/fetch-retry";
import { throwIfAborted } from "../../lib/abort";
import { recordOutcome, shouldAttemptFetch } from "../../lib/circuit-breaker";
import { resolveContractFillLineageGroup } from "../../lib/price-publish-policy";
import { DLPriceEntrySchema, DLPriceResponseSchema } from "../../lib/schemas";
import { endpointLabel, type PricingProviderAttemptDiagnostic } from "../../lib/pricing-provider-diagnostics";
import {
  applyResolvedPrice,
  hasMissingPrice,
  isUsableGeckoId,
  type PeggedAsset,
} from "./enrich-prices-shared";
import { clearPriceMetadata } from "./shared";
import { STAGING_TO_NEXT_PUBLICATION_SEC } from "./price-corroboration-observations";
import {
  type DlContractPassResult,
  type FallbackPriceQuote,
  isFreshFallbackObservedAt,
  isUsableFallbackPrice,
  quarantineInvalidFallbackRows,
} from "./enrich-prices-pass-common";
import { TRACKED_ASSET_ADDRESS_OVERRIDES } from "./tracked-asset-overrides";

const DL_CONTRACT_MAX_AGE_SEC = getPricingSourceRegistryEntry("defillama-contract")!.maxTrustedAgeSec!;
const DL_CONTRACT_HANDOFF_MAX_AGE_SEC = Math.max(1, DL_CONTRACT_MAX_AGE_SEC - STAGING_TO_NEXT_PUBLICATION_SEC);
const DL_CONTRACT_MIN_CONFIDENCE = 0.8;
const DL_CONTRACT_MAX_URL_LENGTH = 8_000;
const DL_CONTRACT_MAX_BATCHES = 8;

const DL_COINS_CHAIN_PREFIX_BY_CHAIN: Record<string, string> = {
  avalanche: "avax",
  gnosis: "xdai",
  zksync: "era",
};

function isEvmChain(chain: string): boolean {
  const canonicalChain = resolveChainId(chain);
  return canonicalChain != null && CHAIN_META[canonicalChain]?.type === "evm";
}

function normalizeAddressForDefiLlamaChain(chain: string, address: string): string {
  return isEvmChain(chain) && address.startsWith("0x") ? address.toLowerCase() : address;
}

function addressToCoinId(address: string): string {
  const separatorIndex = address.indexOf(":");
  if (separatorIndex >= 0) {
    const chain = address.slice(0, separatorIndex);
    const rawAddress = address.slice(separatorIndex + 1);
    return `${chain}:${normalizeAddressForDefiLlamaChain(chain, rawAddress)}`;
  }
  if (address.startsWith("0x")) {
    return `ethereum:${address.toLowerCase()}`;
  }
  return `solana:${address}`;
}

interface DefiLlamaContractQuote extends FallbackPriceQuote {
  observedAt: number;
  symbol: string;
  confidence: number;
}

interface DefiLlamaContractLookup {
  index: number;
  coinId: string;
}

function parseDefiLlamaPriceMap(json: unknown): {
  prices: Map<string, DefiLlamaContractQuote>;
  rowCount: number;
  invalidCount: number;
} {
  const prices = new Map<string, DefiLlamaContractQuote>();
  const { coins } = DLPriceResponseSchema.parse(json);
  const rows = Object.entries(coins);
  const { valid, invalidKeys } = quarantineInvalidFallbackRows("defillama-contract", rows, DLPriceEntrySchema);
  for (const [id, info] of valid) {
    if (
      info.price > 0 &&
      typeof info.timestamp === "number" &&
      Number.isFinite(info.timestamp) &&
      typeof info.confidence === "number" &&
      Number.isFinite(info.confidence) &&
      typeof info.symbol === "string" &&
      info.symbol.trim().length > 0
    ) {
      prices.set(id, {
        price: info.price,
        observedAt: Math.floor(info.timestamp),
        observedAtMode: "upstream",
        symbol: info.symbol,
        confidence: info.confidence,
      });
    }
  }
  return { prices, rowCount: rows.length, invalidCount: invalidKeys.length };
}

async function fetchPriceMapByIds(
  ids: string[],
  source: string,
  budget: { remaining: number },
  signal?: AbortSignal,
  db?: D1Database,
): Promise<{
  prices: Map<string, DefiLlamaContractQuote>;
  failed: boolean;
  diagnostics: PricingProviderAttemptDiagnostic[];
  completedCoinIds: Set<string>;
}> {
  const prices = new Map<string, DefiLlamaContractQuote>();
  const diagnostics: PricingProviderAttemptDiagnostic[] = [];
  const completedCoinIds = new Set<string>();
  if (ids.length === 0) return { prices, failed: false, diagnostics, completedCoinIds };

  if (db && !(await shouldAttemptFetch(db, CIRCUIT_SOURCE.DL_COINS))) {
    return { prices, failed: false, diagnostics, completedCoinIds };
  }

  // DefiLlama IDs are one URL path segment. Preserve the documented chain:id
  // separator while escaping embedded slashes such as Osmosis IBC denoms.
  const prefix = `${DEFILLAMA_COINS}/prices/current/`;
  const batches: Array<{ encoded: string; rawIds: string[] }> = [];
  let batch = "";
  let batchRawIds: string[] = [];
  let failed = false;
  let providerOutcome: boolean | null = null;
  for (const id of new Set(ids)) {
    const encoded = encodeURIComponent(id).replaceAll("%3A", ":");
    if (prefix.length + encoded.length > DL_CONTRACT_MAX_URL_LENGTH) {
      failed = true;
      continue;
    }
    if (batch && prefix.length + batch.length + 1 + encoded.length > DL_CONTRACT_MAX_URL_LENGTH) {
      batches.push({ encoded: batch, rawIds: batchRawIds });
      batch = "";
      batchRawIds = [];
    }
    batch += `${batch ? "," : ""}${encoded}`;
    batchRawIds.push(id);
  }
  if (batch) batches.push({ encoded: batch, rawIds: batchRawIds });

  for (const { encoded: encodedBatch, rawIds } of batches) {
    throwIfAborted(signal);
    if (budget.remaining <= 0) {
      failed = true;
      break;
    }
    budget.remaining -= 1;
    let result: Awaited<ReturnType<typeof fetchJsonWithRetry<unknown>>>;
    try {
      result = await fetchJsonWithRetry<unknown>(
        `${prefix}${encodedBatch}`,
        signal ? { signal } : undefined,
      );
    } catch {
      throwIfAborted(signal);
      providerOutcome = false;
      failed = true;
      break;
    }
    throwIfAborted(signal);
    if (!result?.response.ok) {
      providerOutcome = false;
      failed = true;
      break;
    }
    let parsed: ReturnType<typeof parseDefiLlamaPriceMap>;
    try {
      parsed = parseDefiLlamaPriceMap(result.body);
    } catch {
      logWorkerEventArgs("handler", "error", `[enrich-prices] Failed to parse JSON from ${source}: ${result.response.status}`);
      providerOutcome = false;
      failed = true;
      break;
    }
    for (const [id, quote] of parsed.prices) prices.set(id, quote);
    // Malformed rows are quarantined individually; only a nonempty batch with
    // no valid row counts as a provider failure, and later batches still run.
    const allInvalid = parsed.invalidCount > 0 && parsed.invalidCount === parsed.rowCount;
    if (parsed.invalidCount > 0) {
      diagnostics.push({
        source: "defillama-contract",
        stage: "fallback",
        endpoint: endpointLabel(prefix),
        status: result.response.status,
        ok: true,
        success: !allInvalid,
        responseRowCount: parsed.rowCount,
        rejectionReasonCounts: { "invalid-shape": parsed.invalidCount },
        ...(allInvalid ? { errorClass: "invalid-shape" } : {}),
      });
    }
    if (allInvalid) {
      failed = true;
      providerOutcome ??= false;
    } else {
      providerOutcome = true;
      for (const rawId of rawIds) completedCoinIds.add(rawId);
    }
  }
  if (db && providerOutcome != null) await recordOutcome(db, CIRCUIT_SOURCE.DL_COINS, providerOutcome);
  return { prices, failed, diagnostics, completedCoinIds };
}

function isDefiLlamaContractQuoteUsable(
  asset: PeggedAsset,
  quote: DefiLlamaContractQuote,
  fxRates: Record<string, number> | undefined,
): boolean {
  if (asset.id === LEGACY_SOLOMON_USDV_ID || isDefiLlamaContractQuoteExcluded(asset.id)) return false;
  if (quote.symbol.trim().toUpperCase() !== asset.symbol.trim().toUpperCase()) {
    return false;
  }
  if (quote.confidence < DL_CONTRACT_MIN_CONFIDENCE) {
    return false;
  }
  // Enforce handoff eligibility before mutating missing candidates so quotes that
  // would expire before the next publication do not block downstream fallback passes.
  if (!isFreshFallbackObservedAt(quote.observedAt, DL_CONTRACT_HANDOFF_MAX_AGE_SEC)) {
    return false;
  }
  return isUsableFallbackPrice(asset, quote.price, fxRates);
}

function buildDefiLlamaCoinIdForChainAddress(chain: string, address: string): string {
  const prefix = DL_COINS_CHAIN_PREFIX_BY_CHAIN[chain] ?? chain;
  const normalizedAddress = normalizeAddressForDefiLlamaChain(chain, address);
  return `${prefix}:${normalizedAddress}`;
}

function buildTrackedDeploymentCoinIds(asset: PeggedAsset): string[] {
  const meta = WORKER_ACTIVE_META_BY_ID.get(asset.id);
  if (!meta) return [];

  const ids = new Set<string>();
  const deployments = [...(meta.contracts ?? []), ...(meta.tradedContracts ?? [])];
  // Vaults with a share price per chain: only the one the asset price quotes may price it.
  const quoteChain = shareRateQuoteChain(asset.id);
  for (const deployment of deployments) {
    if (deployment.kind === "native-denom" || (quoteChain && deployment.chain !== quoteChain)) continue;
    const chain = resolveChainId(deployment.chain);
    const address = deployment.address?.trim();
    if (!chain || !address) continue;
    ids.add(buildDefiLlamaCoinIdForChainAddress(chain, address));
  }
  return [...ids];
}

function buildPrimaryContractCoinIds(asset: PeggedAsset): string[] {
  const rawAddress = (asset.address?.trim() || TRACKED_ASSET_ADDRESS_OVERRIDES[asset.id])?.trim();
  // A provider address does not say which vault it means, so a per-chain share price uses reviewed contracts only.
  if (!rawAddress || shareRateQuoteChain(asset.id)) return buildTrackedDeploymentCoinIds(asset);
  const meta = WORKER_ACTIVE_META_BY_ID.get(asset.id);
  const deployments = [...(meta?.contracts ?? []), ...(meta?.tradedContracts ?? [])];
  const separatorIndex = rawAddress.indexOf(":");
  const explicitChain = separatorIndex >= 0 ? resolveChainId(rawAddress.slice(0, separatorIndex)) : null;
  const unscopedAddress = explicitChain !== null ? rawAddress.slice(separatorIndex + 1) : rawAddress;
  if (deployments.some(deployment => deployment.kind === "native-denom" &&
    deployment.address === unscopedAddress && (explicitChain === null || resolveChainId(deployment.chain) === explicitChain))) {
    // A bank-denom source identity cannot become a synthetic contract lookup.
    // Separately curated token/receipt deployments remain eligible.
    return buildTrackedDeploymentCoinIds(asset);
  }
  if (rawAddress.includes(":")) {
    return [addressToCoinId(rawAddress)];
  }

  const matchedDeploymentIds = new Set<string>();
  const normalizedAddress = rawAddress.toLowerCase();
  for (const deployment of deployments) {
    if (deployment.kind === "native-denom") continue;
    const chain = resolveChainId(deployment.chain);
    const address = deployment.address?.trim();
    if (!chain || !address) continue;
    if (address.toLowerCase() !== normalizedAddress) continue;
    matchedDeploymentIds.add(buildDefiLlamaCoinIdForChainAddress(chain, address));
  }
  if (matchedDeploymentIds.size > 0) {
    return [...matchedDeploymentIds];
  }

  const explicitChainIds = new Set<string>();
  for (const rawChain of asset.chains ?? []) {
    const chain = resolveChainId(rawChain);
    if (!chain) continue;
    explicitChainIds.add(buildDefiLlamaCoinIdForChainAddress(chain, rawAddress));
  }
  if (explicitChainIds.size > 0) {
    return [...explicitChainIds];
  }

  return [addressToCoinId(rawAddress)];
}

interface SelectedDefiLlamaContractQuote {
  coinId: string;
  quote: DefiLlamaContractQuote;
  /** True when the DefiLlama contract quote identically mirrors `coingecko:<id>` price & timestamp. */
  isCoingeckoReexport: boolean;
}

function resolveGeckoIdForAsset(asset: PeggedAsset): string | null {
  if (isUsableGeckoId(asset.geckoId)) return asset.geckoId;
  const metaGeckoId = WORKER_ACTIVE_META_BY_ID.get(asset.id)?.geckoId;
  return isUsableGeckoId(metaGeckoId) ? metaGeckoId : null;
}

function selectDefiLlamaContractQuotes(
  assets: PeggedAsset[],
  lookups: readonly DefiLlamaContractLookup[],
  prices: Map<string, DefiLlamaContractQuote>,
  fxRates: Record<string, number> | undefined,
): Map<number, SelectedDefiLlamaContractQuote> {
  const freshestByIndex = new Map<number, SelectedDefiLlamaContractQuote>();
  for (const lookup of lookups) {
    const quote = prices.get(lookup.coinId);
    const previous = freshestByIndex.get(lookup.index);
    const asset = assets[lookup.index];
    if (
      quote != null &&
      (!previous || quote.observedAt > previous.quote.observedAt) &&
      isDefiLlamaContractQuoteUsable(asset, quote, fxRates)
    ) {
      const geckoId = resolveGeckoIdForAsset(asset);
      const cgMirror = geckoId ? prices.get(`coingecko:${geckoId}`) : undefined;
      const isCoingeckoReexport =
        cgMirror != null &&
        cgMirror.observedAt === quote.observedAt &&
        cgMirror.price === quote.price;
      freshestByIndex.set(lookup.index, { coinId: lookup.coinId, quote, isCoingeckoReexport });
    }
  }
  return freshestByIndex;
}

function toContractFillDefaultRows(
  assets: readonly PeggedAsset[],
  entries: Iterable<readonly [number, SelectedDefiLlamaContractQuote]>,
) {
  const rows: { id: string; price: number; lineageGroup: string; tokenKey: string }[] = [];
  for (const [index, entry] of entries) {
    const asset = assets[index];
    rows.push({
      id: asset.id,
      price: entry.quote.price,
      lineageGroup: resolveContractFillLineageGroup(asset.id),
      tokenKey: entry.coinId,
    });
  }
  return rows;
}

export async function runDlContractPasses(
  assets: PeggedAsset[],
  fxRates: Record<string, number> | undefined,
  signal?: AbortSignal,
  db?: D1Database,
): Promise<DlContractPassResult> {
  let pass1Count = 0;
  let pass1bCount = 0;
  let fillDefaultRejectedCount = 0;
  const failures: string[] = [];
  const diagnostics: PricingProviderAttemptDiagnostic[] = [];
  const completedCoinIds = new Set<string>();
  const completedIds = new Set<string>();
  const budget = { remaining: DL_CONTRACT_MAX_BATCHES };

  try {
    const withAddress: DefiLlamaContractLookup[] = [];
    for (let index = 0; index < assets.length; index += 1) {
      const asset = assets[index];
      if (!hasMissingPrice(asset) || asset.id === LEGACY_SOLOMON_USDV_ID || isDefiLlamaContractQuoteExcluded(asset.id)) continue;
      for (const coinId of buildPrimaryContractCoinIds(asset)) {
        withAddress.push({ index, coinId });
      }
    }

    const pass1Selected = new Map<number, SelectedDefiLlamaContractQuote>();
    const pass1Applied = new Map<number, SelectedDefiLlamaContractQuote>();
    if (withAddress.length > 0) {
      throwIfAborted(signal);
      const cgMirrorIds = [...new Set(
        withAddress
          .map((lookup) => resolveGeckoIdForAsset(assets[lookup.index]))
          .filter((id): id is string => id != null)
          .map((id) => `coingecko:${id}`),
      )];
      const pass1Prices = await fetchPriceMapByIds(
        [...withAddress.map((lookup) => lookup.coinId), ...cgMirrorIds],
        "DefiLlama coins API (pass 1)",
        budget,
        signal,
        db,
      );
      const selected = selectDefiLlamaContractQuotes(assets, withAddress, pass1Prices.prices, fxRates);
      const pass1FillDefaults = detectDefiLlamaContractFillDefaultPrices(
        toContractFillDefaultRows(assets, selected),
      );
      for (const [index, entry] of selected) {
        pass1Selected.set(index, entry);
        if (pass1FillDefaults.has(entry.quote.price)) {
          fillDefaultRejectedCount += 1;
          continue;
        }
        applyResolvedPrice(
          assets[index],
          entry.quote.price,
          entry.isCoingeckoReexport ? "coingecko-mirror" : "defillama-contract",
          "single-source",
          entry.quote.observedAt,
          entry.quote.observedAtMode,
        );
        pass1Applied.set(index, entry);
        pass1Count += 1;
      }
      diagnostics.push(...pass1Prices.diagnostics);
      for (const coinId of pass1Prices.completedCoinIds) completedCoinIds.add(coinId);
      if (pass1Prices.failed) {
        failures.push("dl-contracts");
      }
    }

    const stillMissingAddr = withAddress.filter((lookup) => hasMissingPrice(assets[lookup.index]));
    if (stillMissingAddr.length > 0) {
      const altLookups: DefiLlamaContractLookup[] = [];
      for (const lookup of stillMissingAddr) {
        const asset = assets[lookup.index];
        const primaryCoinIds = new Set(buildPrimaryContractCoinIds(asset));
        for (const coinId of buildTrackedDeploymentCoinIds(asset)) {
          if (primaryCoinIds.has(coinId)) continue;
          altLookups.push({ index: lookup.index, coinId });
        }
      }

      if (altLookups.length > 0) {
        throwIfAborted(signal);
        const altCgMirrorIds = [...new Set(
          altLookups
            .map((lookup) => resolveGeckoIdForAsset(assets[lookup.index]))
            .filter((id): id is string => id != null)
            .map((id) => `coingecko:${id}`),
        )];
        const pass1bPrices = await fetchPriceMapByIds(
          [...altLookups.map((lookup) => lookup.coinId), ...altCgMirrorIds],
          "DefiLlama coins API (pass 1b)",
          budget,
          signal,
          db,
        );
        const selected = selectDefiLlamaContractQuotes(assets, altLookups, pass1bPrices.prices, fxRates);
        const combinedFillDefaults = detectDefiLlamaContractFillDefaultPrices([
          ...toContractFillDefaultRows(assets, pass1Selected),
          ...toContractFillDefaultRows(assets, selected),
        ]);
        // If pass 1b reveals a placeholder price already applied to one asset in pass 1,
        // withhold that pass 1 row too so later fallback passes can seek a real market quote.
        for (const [index, entry] of pass1Applied) {
          if (!combinedFillDefaults.has(entry.quote.price)) continue;
          clearPriceMetadata(assets[index]);
          pass1Applied.delete(index);
          pass1Count -= 1;
          fillDefaultRejectedCount += 1;
        }
        for (const [index, entry] of selected) {
          if (combinedFillDefaults.has(entry.quote.price)) {
            fillDefaultRejectedCount += 1;
            continue;
          }
          applyResolvedPrice(
            assets[index],
            entry.quote.price,
            entry.isCoingeckoReexport ? "coingecko-mirror" : "defillama-contract",
            "single-source",
            entry.quote.observedAt,
            entry.quote.observedAtMode,
          );
          pass1bCount += 1;
        }
        diagnostics.push(...pass1bPrices.diagnostics);
        for (const coinId of pass1bPrices.completedCoinIds) completedCoinIds.add(coinId);
        if (pass1bPrices.failed && !failures.includes("dl-contracts")) {
          failures.push("dl-contracts");
        }
      }
    }

    const lookupsByAssetIndex = new Map<number, string[]>();
    for (const lookup of withAddress) {
      const list = lookupsByAssetIndex.get(lookup.index) ?? [];
      list.push(lookup.coinId);
      lookupsByAssetIndex.set(lookup.index, list);
    }
    for (const [index, primaryIds] of lookupsByAssetIndex) {
      const asset = assets[index];
      if (!hasMissingPrice(asset)) {
        completedIds.add(asset.id);
        continue;
      }
      const allTrackedIds = [...new Set([...primaryIds, ...buildTrackedDeploymentCoinIds(asset)])];
      if (allTrackedIds.length > 0 && allTrackedIds.every((coinId) => completedCoinIds.has(coinId))) {
        completedIds.add(asset.id);
      }
    }

    if (fillDefaultRejectedCount > 0) {
      diagnostics.push({
        source: "defillama-contract",
        stage: "fallback",
        endpoint: endpointLabel(`${DEFILLAMA_COINS}/prices/current/`),
        status: 200,
        ok: true,
        success: true,
        rejectionReasonCounts: { "contract-fill-default": fillDefaultRejectedCount },
      });
    }
  } catch (error) {
    if (signal?.aborted) throw error instanceof Error ? error : new Error(String(error));
    logWorkerEventArgs("handler", "warn", "[enrich-prices] Pass 1/1b (DefiLlama contracts) failed — continuing with CMC/DexScreener:", error);
    if (!failures.includes("dl-contracts")) failures.push("dl-contracts");
  }

  return {
    resolved: pass1Count + pass1bCount,
    failures,
    pass1: pass1Count,
    pass1b: pass1bCount,
    completedIds: [...completedIds],
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
  };
}
