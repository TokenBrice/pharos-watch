import { parseDexVolumeAvailabilityRecord, readStoredDexVolumeWindow } from "@shared/lib/dex-volume-availability";
import { isRecord } from "@shared/lib/type-guards";
import { WORKER_ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { buildDexLiquidityPublicationGenerationId } from "../../cron/dex-liquidity/persistence";
import {
  assertSequentialCohortParts, decodeQuoteCohortRow, decodeTargetCohortRow, type MeasuredCohortRow,
} from "../../cron/measured-execution/cohort-store";
import {
  DEX_MEASURED_QUOTE_SURFACE, DEX_MEASURED_TARGET_SURFACE, resolveMeasuredExecutionStorageFormat,
  type SurfaceGenerationRow,
} from "../../cron/measured-execution/generation-store";
import type { DexReplaySnapshot } from "./dex-without-dl-replay";

export interface PublishedCoin {
  score: number | null;
  tvl: number;
  poolCount: number;
  coverageClass: string;
  liquidityScoreUnavailableReason: string | null;
}

function amount(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(`Invalid published ${label}`);
  return value;
}

/** A missing older cohort must not silently shorten the observation history. */
function validateMeasuredGenerations({ tables, manifest }: DexReplaySnapshot) {
  const targets = new Map<string, Set<string>>();
  const quotes = new Map<string, string>();
  for (const row of tables.surface_publication_generations) {
    const generation = row as unknown as SurfaceGenerationRow;
    const id = generation.generation_id;
    if (!id || (row.state !== "published" && row.state !== "superseded") ||
        generation.published_at == null || generation.published_at > manifest.stageSourceSlotStartedAt) {
      throw new Error(`Invalid measured generation ${id}`);
    }
    resolveMeasuredExecutionStorageFormat(generation, id);
    const target = row.surface === DEX_MEASURED_TARGET_SURFACE;
    if (!target && row.surface !== DEX_MEASURED_QUOTE_SURFACE) throw new Error(`Unknown measured surface for ${id}`);
    const table = target ? tables.dex_measured_execution_target_cohorts : tables.dex_measured_execution_quote_cohorts;
    const parts = table.filter((part) => part.generation_id === id) as unknown as MeasuredCohortRow[];
    assertSequentialCohortParts(parts, id);
    const count = parts.reduce((total, part) => total + part.record_count, 0);
    if (count !== generation.expected_rows || count !== generation.published_rows) {
      throw new Error(`Incomplete measured generation ${id}`);
    }
    if (target) {
      const ids = new Set<string>();
      for (const part of parts) for (const item of decodeTargetCohortRow(part, id)) ids.add(item.targetId);
      if (ids.size !== count) throw new Error(`Duplicate measured targets in ${id}`);
      targets.set(id, ids);
    } else {
      const dependencyRaw: unknown = JSON.parse(generation.dependency_snapshot_json ?? "{}");
      const dependency = isRecord(dependencyRaw) ? dependencyRaw.targetGenerationId : undefined;
      if (typeof dependency !== "string" || !dependency) throw new Error(`Missing target dependency for ${id}`);
      quotes.set(id, dependency);
    }
  }
  for (const [id, dependency] of quotes) {
    const ids = targets.get(dependency);
    if (!ids) throw new Error(`Missing measured target generation ${dependency}`);
    for (const part of tables.dex_measured_execution_quote_cohorts) {
      if (part.generation_id !== id) continue;
      for (const quote of decodeQuoteCohortRow(part as unknown as MeasuredCohortRow, id)) {
        if (quote.targetGenerationId !== dependency || !ids.has(quote.targetId)) {
          throw new Error(`Unmatched measured quote in ${id}`);
        }
      }
    }
  }
  if (tables.dex_measured_execution_quote_cohorts.some((part) => !quotes.has(String(part.generation_id))) ||
      tables.dex_measured_execution_target_cohorts.some((part) => !targets.has(String(part.generation_id)))) {
    throw new Error("Orphaned measured cohorts");
  }
}

export function readPublishedBaseline(snapshot: DexReplaySnapshot) {
  const { manifest, tables } = snapshot;
  const generation = tables.dex_liquidity_publication_generations[0];
  const stage = tables.dex_liquidity_scoring_stages[0];
  const id = manifest.publishedGenerationId;
  const rows = tables.dex_liquidity;
  if (tables.dex_liquidity_publication_generations.length !== 1 || !generation || !id ||
      generation.generation_id !== id || generation.state !== "published" || generation.published_at == null ||
      typeof generation.started_at !== "number" || buildDexLiquidityPublicationGenerationId(generation.started_at) !== id ||
      !rows.length || generation.expected_row_count !== rows.length || generation.written_row_count !== rows.length ||
      (generation.current_row_count != null && generation.current_row_count !== rows.length)) {
    throw new Error("Missing, incomplete or mismatched published DEX liquidity generation");
  }
  if (tables.dex_liquidity_scoring_stages.length !== 1 || !stage || stage.state !== "consumed" ||
      stage.generation_id !== manifest.stageGenerationId || stage.sync_started_at !== generation.started_at ||
      stage.source_slot_started_at !== manifest.stageSourceSlotStartedAt ||
      stage.generation_id !== `dex-liquidity-scoring-stage:${manifest.stageSourceSlotStartedAt}` ||
      typeof stage.consumed_at !== "number" || stage.consumed_at < generation.started_at ||
      tables.dex_liquidity_scoring_stage_chunks.length !== stage.expected_chunk_count ||
      tables.dex_liquidity_scoring_stage_chunks.some((chunk) => chunk.generation_id !== stage.generation_id)) {
    throw new Error(`Mismatched or incomplete scoring stage for ${id}`);
  }
  const coins = new Map<string, PublishedCoin>();
  for (const row of rows) {
    const key = row.stablecoin_id;
    if (typeof key !== "string" || !key || coins.has(key) || row.publication_generation_id !== id ||
        row.publication_state !== "published" || row.updated_at !== generation.started_at ||
        typeof row.coverage_class !== "string") throw new Error(`Mismatched published DEX row for ${id}`);
    const detailsRaw: unknown = typeof row.score_components_json === "string" ? JSON.parse(row.score_components_json) : null;
    const unavailableReason = isRecord(detailsRaw) && typeof detailsRaw.liquidityScoreUnavailableReason === "string"
      ? detailsRaw.liquidityScoreUnavailableReason
      : null;
    coins.set(key, {
      score: row.liquidity_score === null ? null : amount(row.liquidity_score, "liquidity score"),
      tvl: amount(row.total_tvl_usd, "TVL"),
      poolCount: amount(row.pool_count, "pool count"),
      coverageClass: row.coverage_class,
      liquidityScoreUnavailableReason: unavailableReason,
    });
  }
  const global = rows.find((row) => row.stablecoin_id === "__global__");
  if (!global || coins.size !== WORKER_ACTIVE_STABLECOINS.length + 1 || WORKER_ACTIVE_STABLECOINS.some((coin) => !coins.has(coin.id))) {
    throw new Error(`Incomplete or incompatible published DEX population for ${id}`);
  }
  validateMeasuredGenerations(snapshot);
  const day = readStoredDexVolumeWindow(
    typeof global.total_volume_24h_usd === "number" ? global.total_volume_24h_usd : null,
    parseDexVolumeAvailabilityRecord(typeof global.volume_availability_json === "string" ? global.volume_availability_json : null),
    "24h",
  );
  return {
    coins,
    consumedAtSec: stage.consumed_at,
    global: {
      totalTvl: amount(global.total_tvl_usd, "global TVL"),
      poolCount: amount(global.pool_count, "global pool count"),
      chainCount: amount(global.chain_count, "global chain count"),
      totalVol24h: day.measuredUsd,
      partialGrossUsd: day.availability?.partialGrossUsd ?? null,
    },
  };
}
