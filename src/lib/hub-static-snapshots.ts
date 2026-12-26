import "server-only";

import { PUBLIC_DATASET_CURRENT_EXPORTS } from "@/lib/datasets/public-dataset-current";
import { readDatedSupplyRankObservation } from "@/lib/peg-hub-content";
import { getActiveChainIds } from "@shared/lib/chains";
import { THREAT_BAND_LABELS } from "@shared/lib/classification";
import { selectorDewsBand } from "@shared/lib/selector/selector-labels";
import { formatIsoDate } from "@shared/lib/format";
import {
  PUBLIC_DATASET_CRON_TIMEOUT_MS,
  PUBLIC_DATASET_STABLECOINS_CACHE_RETRY_BUDGET_MS,
} from "@shared/lib/public-dataset-snapshot-budget";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { parseSupplyObservationProvenance } from "@shared/lib/supply-provenance";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { CHAIN_META, resolveChainId } from "@shared/types/chain-identity";
import { z } from "zod";

// The mirror stamps _meta.asOfISO before retrying the stablecoins cache.
// Same-day observations can therefore postdate the start of the run.
const snapshotMeta = z.object({ asOfISO: z.iso.datetime(), rowCount: z.number().int().positive() });
const supplySchema = z.object({
  _meta: snapshotMeta.extend({ endpoint: z.literal("top-stablecoins") }),
  rows: z.array(z.object({
    id: z.string().min(1),
    circulatingUsd: z.unknown(),
    supplyProvenance: z.unknown(),
    supplyUnavailableReason: z.unknown(),
    chains: z.unknown(),
    chainCount: z.unknown(),
  })),
});

export function readHubSupply(dataset: unknown = PUBLIC_DATASET_CURRENT_EXPORTS["top-stablecoins"]) {
  const parsed = supplySchema.safeParse(dataset);
  if (!parsed.success) return null;
  const { _meta, rows } = parsed.data;
  const capturedAt = Date.parse(_meta.asOfISO);
  if (_meta.rowCount !== rows.length || new Set(rows.map((row) => row.id)).size !== rows.length
    || !Number.isFinite(capturedAt) || capturedAt > Date.now()) return null;
  const snapshotDate = _meta.asOfISO.slice(0, 10);
  const latestObservation = Math.min(Date.now(), capturedAt + PUBLIC_DATASET_STABLECOINS_CACHE_RETRY_BUDGET_MS);

  const ranked = rows.flatMap((row) => {
    const coin = ACTIVE_META_BY_ID.get(row.id);
    if (!coin || isTokenizedFundId(row.id)) return [];
    const { amount } = readDatedSupplyRankObservation(row);
    if (amount === null) return [];
    const { provenance } = parseSupplyObservationProvenance(row.supplyProvenance);
    if (provenance?.supplyObservedAt != null) {
      const observedSec = provenance.supplyObservedAt;
      if (!Number.isSafeInteger(observedSec) || observedSec <= 0
        || observedSec * 1000 > latestObservation || formatIsoDate(observedSec) !== snapshotDate) {
        return [];
      }
    }
    const chains = typeof row.chains === "string" ? row.chains.split(";").filter(Boolean) : [];
    return [{
      coin, id: coin.id, href: buildStablecoinUrl(coin.id), supplyUsd: amount,
      chains: chains.length === row.chainCount ? chains : null,
    }];
  }).sort((a, b) => b.supplyUsd - a.supplyUsd || a.id.localeCompare(b.id));
  return ranked.length ? { date: snapshotDate, ranked } : null;
}

export function getHubSupplyPreview(limit: number, include: (coin: StablecoinMeta) => boolean = () => true) {
  const snapshot = readHubSupply();
  if (!snapshot) return null;
  const eligible = snapshot.ranked.filter(({ coin }) => include(coin));
  return eligible.length ? { date: snapshot.date, count: eligible.length, rows: eligible.slice(0, limit) } : null;
}

// The public mirror lists deployments, but only reports dollars globally per coin.
// Deduplicate aliases per asset and never attribute its full supply to each network.
export function getChainPreview() {
  const snapshot = readHubSupply();
  if (!snapshot) return null;
  const activeChains = new Set(getActiveChainIds());
  const byChain = new Map<string, string[]>();
  for (const { coin, chains } of snapshot.ranked) {
    if (!chains) continue;
    for (const id of new Set(chains.map(resolveChainId))) {
      if (!id || !activeChains.has(id) || !CHAIN_META[id]) continue;
      const symbols = byChain.get(id) ?? [];
      symbols.push(coin.symbol);
      byChain.set(id, symbols);
    }
  }
  const rows = [...byChain].map(([id, symbols]) => ({
    id, name: CHAIN_META[id].name, count: symbols.length, examples: symbols.slice(0, 3),
  })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return rows.length ? { date: snapshot.date, count: rows.length, rows: rows.slice(0, 15) } : null;
}

const scoresSchema = z.object({
  _meta: snapshotMeta.extend({ endpoint: z.literal("scores-latest") }),
  rows: z.array(z.object({
    stablecoinId: z.string().min(1),
    dewsScore: z.unknown().optional(),
    dewsBand: z.unknown(),
    dewsComputedAt: z.unknown(),
    liquidityScore: z.unknown(),
    liquidityUpdatedAt: z.unknown(),
    liquidityUnavailableReason: z.unknown(),
  })),
});

function readHubScores(dataset: unknown = PUBLIC_DATASET_CURRENT_EXPORTS["scores-latest"]) {
  const scores = scoresSchema.safeParse(dataset);
  if (!scores.success) return null;
  const { _meta, rows } = scores.data;
  const capturedAt = Date.parse(_meta.asOfISO);
  const byId = new Map(rows.map((row) => [row.stablecoinId, row]));
  if (_meta.rowCount !== rows.length || capturedAt > Date.now() || byId.size !== rows.length) return null;
  return { byId, capturedAt };
}

function observationDate(at: unknown, capturedAt?: number) {
  return capturedAt && typeof at === "number" && Number.isSafeInteger(at) && at > 0
    && at * 1000 <= Math.min(Date.now(), capturedAt + PUBLIC_DATASET_CRON_TIMEOUT_MS)
    ? formatIsoDate(at) : null;
}

export function getLiquidityPreview() {
  const supply = getHubSupplyPreview(20);
  if (!supply) return null;
  const scores = readHubScores();
  const rows = supply.rows.map((row) => {
    const source = scores?.byId.get(row.id);
    const date = observationDate(source?.liquidityUpdatedAt, scores?.capturedAt);
    const score = source?.liquidityScore;
    const liquidity = date && source?.liquidityUnavailableReason === null
      && typeof score === "number" && score >= 0 && score <= 100 ? { score, date } : null;
    return { ...row, liquidity };
  });
  return { ...supply, rows };
}

export function getPegHealthPreview(dataset?: unknown) {
  const supply = getHubSupplyPreview(6, (coin) => !coin.flags.navToken);
  if (!supply) return null;
  const scores = readHubScores(dataset);
  const rows = supply.rows.map((row) => {
    const source = scores?.byId.get(row.id);
    const date = observationDate(source?.dewsComputedAt, scores?.capturedAt);
    const score = source?.dewsScore;
    const band = typeof score === "number" && Number.isFinite(score) && score >= 0 && score <= 100
      ? selectorDewsBand(score) : null;
    const dews = date && band && band === source?.dewsBand
      ? { date, label: THREAT_BAND_LABELS[band] } : null;
    return { ...row, dews };
  });
  return { ...supply, rows };
}
