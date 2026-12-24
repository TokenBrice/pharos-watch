import { canonicalizeChainCirculating, type ChainCirculatingNormalizationDiagnostics } from "@shared/lib/chains/circulating";
import { reviewedMissingLegs } from "@shared/lib/onchain-supply-probe";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { SUPPLY_PERIMETER_CHANGES } from "@shared/lib/supply-perimeter-changes";
import { bucketUnixSecondsToUtcDay } from "@shared/lib/time-buckets";
import { CHAIN_META } from "@shared/types/chain-identity";
import { throwIfAborted } from "../../lib/abort";
import type { ChainRpcConfig } from "../../lib/chain-registry";
import type { PeggedAsset } from "../../lib/pegged-asset";
import { logWorkerEvent } from "../../lib/structured-log";
import { fetchOnChainSupplyForContract } from "./supplemental-assets/onchain-supply";

const LEG_READ_TIMEOUT_MS = 10_000;

function warn(event: string, message: string, metadata: Record<string, unknown>, error?: unknown): void {
  logWorkerEvent({ scope: "lib", job: "sync-stablecoins", level: "warn", event, message, metadata, ...(error ? { error } : {}) });
}

/** The provider files HyperEVM tokens as "Hyperliquid L1". Give the row our chain, or refuse when both rows exist. */
function adoptProviderChainRow(asset: PeggedAsset, chain: string, providerChain: string | undefined): boolean {
  const rows = asset.chainCirculating!;
  // The same identity rule as the canonical rows below: a row's own chain id wins over its label.
  const filedUnder = (chainId: string) => Object.keys(rows).filter((label) => canonicalizeChainCirculating({ [label]: rows[label] }).has(chainId));
  const label = CHAIN_META[chain]!.name;
  if (rows[label] !== undefined && !filedUnder(chain).includes(label)) return false;
  const [providerLabel, ...others] = providerChain ? filedUnder(providerChain) : [];
  if (providerLabel === undefined) return true;
  if (others.length > 0 || filedUnder(chain).length > 0) return false;
  const row = { ...rows[providerLabel], chainId: chain };
  delete rows[providerLabel];
  rows[label] = row;
  asset.chains = asset.chains?.map((entry) => entry === providerLabel ? label : entry);
  return true;
}

/**
 * Whether the coin's published amount already counts this leg. A held chain publishes as null, so its baseline in the
 * last publication stands in for an unreadable guard state.
 */
export function missingLegStarted(chain: string, hasBaseline: boolean, previous: PeggedAsset | undefined): boolean {
  return hasBaseline || (canonicalizeChainCirculating(previous?.chainCirculating).get(chain)?.current ?? 0) > 0 ||
    (previous?.supplyChainGuard?.chains.some(({ chainId, baselineUsd }) => chainId === chain && baselineUsd > 0) ?? false);
}

/**
 * ADR-8(e): adds each reviewed chain that the list provider has no row for to this run's list total. The provider's
 * amounts are never changed. A leg that cannot be added stays absent, and the dropout guard treats it as an omitted chain.
 * Returns the coins whose provider rows do not add up to their total: there the leg may already be counted.
 * Also returns each chain (`coin:chain`) whose start day passed before it started: it stays out until it gets a new clock.
 */
export async function addReviewedMissingLegs(input: {
  assets: readonly PeggedAsset[];
  /** Admitted list price per fresh row; `usd` is refreshed so the native count covers the added legs. */
  listObservations: ReadonlyMap<PeggedAsset, { usd: number | null; price: number | null | undefined }>;
  previousAssetsById: ReadonlyMap<string, PeggedAsset>;
  /** Whether the guard holds a positive baseline for the chain, which outlives a publication that lost the leg. */
  hasGuardBaseline: (assetId: string, chainId: string) => boolean;
  now: number;
  chainRpcs?: Map<string, ChainRpcConfig>;
  signal?: AbortSignal;
}): Promise<{ unreconciled: Set<PeggedAsset>; notStarted: string[] }> {
  const unreconciled = new Set<PeggedAsset>();
  const notStarted: string[] = [];
  for (const asset of input.assets) {
    const legs = reviewedMissingLegs(asset.id);
    const observation = input.listObservations.get(asset);
    const meta = WORKER_ACTIVE_META_BY_ID.get(asset.id);
    if (legs.length === 0 || !observation || !meta || asset.supplyRestored ||
      (asset.supplySource != null && asset.supplySource !== "defillama")) continue;
    // The provider's history never held the legs. Our own daily closes fill these (`fillMissingSupplyHistory`).
    asset.circulatingPrevDay = null;
    asset.circulatingPrevWeek = null;
    asset.circulatingPrevMonth = null;

    const rows = (asset.chainCirculating ??= {});
    const adopted = legs.every(({ chain, providerChain }) => adoptProviderChainRow(asset, chain, providerChain));
    const diagnostics: ChainCirculatingNormalizationDiagnostics = { droppedRows: 0, droppedChainIds: [] };
    const provider = canonicalizeChainCirculating(rows, diagnostics);
    const missing = legs.filter(({ chain }) => !provider.has(chain));

    // Every daily close after the perimeter clock must hold every leg, so a coin starts all of them on that clock's
    // UTC day or not at all. After that day only a leg that has started is read.
    const previous = input.previousAssetsById.get(asset.id);
    const started = missing.filter(({ chain }) => missingLegStarted(chain, input.hasGuardBaseline(asset.id, chain), previous));
    const changedAt = SUPPLY_PERIMETER_CHANGES.filter((change) => change.stablecoinId === asset.id &&
      legs.every(({ chain }) => change.chainIds.some((id) => id === chain))).at(-1)?.changedAt;
    const canStart = changedAt != null && input.now >= changedAt &&
      bucketUnixSecondsToUtcDay(input.now) === bucketUnixSecondsToUtcDay(changedAt);
    const due = canStart ? missing : started;
    if (due.length < missing.length) {
      warn("supply-missing-leg-not-started", "Reviewed missing chains can start only on their perimeter clock's UTC day",
        { assetId: asset.id, changedAt: changedAt ?? null });
      if (changedAt == null || input.now >= changedAt) {
        notStarted.push(...missing.filter((leg) => !due.includes(leg)).map(({ chain }) => `${asset.id}:${chain}`));
      }
    }

    const total = getCirculatingRawOrNull(asset);
    const [pegKey, ...otherPegs] = Object.keys(asset.circulating ?? {});
    const attributed = [...provider.values()].reduce((sum, row) => sum + (row.current ?? Number.NaN), 0);
    if (!adopted || !total || otherPegs.length > 0 || diagnostics.droppedRows > 0 ||
      !(Math.abs(attributed - total) <= Math.max(0.01, total * 1e-6))) {
      unreconciled.add(asset);
      continue;
    }
    if (missing.length === 0 || observation.price == null) continue;

    const added: Array<NonNullable<PeggedAsset["supplyMissingLegs"]>["legs"][number]> = [];
    for (const { chain, rpcUrl, fallbackRpcUrl, excludedHolders = [] } of due) {
      const deadline = AbortSignal.timeout(LEG_READ_TIMEOUT_MS);
      try {
        const read = await fetchOnChainSupplyForContract({
          meta, supplyContract: meta.contracts!.find((contract) => contract.chain === chain)!, priceUsd: observation.price,
          chainRpcs: input.chainRpcs, signal: input.signal ? AbortSignal.any([input.signal, deadline]) : deadline,
          // Naming holders, even none, is what makes the reader pin its block.
          curated: { rpcUrl, fallbackRpcUrl, excludedHolders },
        });
        if (read?.stateClocked) added.push({
          chainId: chain, currentUsd: read.mcap, observedAt: read.observedAt,
          source: excludedHolders.length > 0 ? "onchain-circulating-supply" : "onchain-total-supply",
        });
      } catch (error) {
        throwIfAborted(input.signal);
        warn("supply-missing-leg-read-failed", "Reviewed missing chain could not be read", { assetId: asset.id, chainId: chain }, error);
      }
    }
    if (added.length === 0 || (started.length < due.length && added.length < due.length)) continue;
    for (const { chainId, currentUsd } of added) {
      const label = CHAIN_META[chainId]!.name;
      rows[label] = { chainId, current: currentUsd };
      asset.circulating![pegKey!] += currentUsd;
      if (!asset.chains?.includes(label)) asset.chains = [...(asset.chains ?? []), label];
    }
    asset.supplyMissingLegs = { providerSource: "defillama", providerCurrentUsd: total, legs: added };
    observation.usd = getCirculatingRawOrNull(asset);
  }
  return { unreconciled, notStarted };
}

/**
 * The guard may have withheld or carried a leg after it was added; its own provenance then describes that chain.
 * A total that only lost such a leg stays the listed amount, so its native count still stands.
 */
export function settleMissingLegProvenance(
  assets: readonly PeggedAsset[],
  listObservations: ReadonlyMap<PeggedAsset, { usd: number | null }>,
): void {
  for (const asset of assets) {
    if (!asset.supplyMissingLegs) continue;
    const total = getCirculatingRawOrNull(asset);
    const published = total == null ? null : canonicalizeChainCirculating(asset.chainCirculating);
    const legs = asset.supplyMissingLegs.legs.filter(({ chainId, currentUsd }) => published?.get(chainId)?.current === currentUsd);
    const listed = legs.reduce((sum, leg) => sum + leg.currentUsd, asset.supplyMissingLegs.providerCurrentUsd);
    const observation = listObservations.get(asset);
    if (observation && total != null && Math.abs(total - listed) <= 0.01) observation.usd = total;
    if (legs.length > 0) asset.supplyMissingLegs = { ...asset.supplyMissingLegs, legs };
    else delete asset.supplyMissingLegs;
  }
}
