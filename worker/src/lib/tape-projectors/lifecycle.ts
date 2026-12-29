/**
 * lifecycle.tracked.frozen projector.
 *
 * Source: `WORKER_FROZEN_STABLECOINS` from `shared/lib/stablecoins` (the canonical
 * accessor consumed by `cemetery-merged.ts`). Each frozen entry exposes a
 * `frozenAt` date ("YYYY-MM-DD"); we emit one event per id on first
 * observation.
 */
import { WORKER_FROZEN_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { WorkerStablecoinMetaView } from "@shared/lib/stablecoins/worker-runtime-registry";

import { parseDateStringToEpochSec, truncateSummary } from "../tape-event-helpers";
import { makeTapeEvent } from "../tape-event-store";
import type { TapeEventInsert } from "../tape-event-types";
import { projectStaticCatalogEntries, type ProjectorOptions, type ProjectorResult } from "./types";

interface DatedFrozenCoin {
  coin: WorkerStablecoinMetaView;
  tsSec: number;
}

function buildEvent({ coin, tsSec }: DatedFrozenCoin): TapeEventInsert {
  const epitaph = coin.obituary?.epitaph?.trim();
  const summary = epitaph && epitaph.length > 0
    ? truncateSummary(epitaph)
    : `${coin.symbol} entered the frozen archive lifecycle phase.`;

  return makeTapeEvent({
    type: "lifecycle.tracked.frozen",
    severity: "notice",
    ts: tsSec * 1000,
    coinId: coin.id,
    issuerId: null,
    pegCurrency: coin.flags.pegCurrency,
    title: `${coin.symbol} frozen`,
    summary,
    payload: {
      symbol: coin.symbol,
      name: coin.name,
      frozenAt: coin.frozenAt ?? null,
      causeOfDeath: coin.obituary?.causeOfDeath ?? null,
      sourceUrl: coin.obituary?.sourceUrl ?? null,
      sourceLabel: coin.obituary?.sourceLabel ?? null,
    },
    sourceTable: "stablecoins:frozen",
    sourceRowId: coin.id,
    transition: "opened",
    sourceUrl: `/stablecoin/${encodeURIComponent(coin.id)}/`,
  });
}

export async function projectLifecycleFrozen(
  db: D1Database,
  options?: ProjectorOptions,
): Promise<ProjectorResult> {
  const entries: DatedFrozenCoin[] = [];
  for (const coin of WORKER_FROZEN_STABLECOINS) {
    const tsSec = parseDateStringToEpochSec(coin.frozenAt);
    if (tsSec == null) {
      console.warn(`[tape-projector] Skipping frozen stablecoin ${coin.id}: invalid frozenAt ${JSON.stringify(coin.frozenAt)}`);
      continue;
    }
    entries.push({ coin, tsSec });
  }

  return projectStaticCatalogEntries(db, {
    entries,
    buildEvent,
  }, options);
}
