import { runFencedBestEffort } from "../../lib/db";
import { getCache, getCaches } from "../../lib/db-cache";
import { runWithOverloadRetry } from "../../lib/d1-overload-retry";
import {
  getMintBurnConservationRuntimeEntry,
  getMintBurnRangeProofEligibility,
  mintBurnConservationFingerprint,
} from "../../lib/mint-burn-conservation";
import type { MintBurnContractConfig } from "../../lib/mint-burn-contracts";
import { mintBurnConfigKey } from "../../lib/mint-burn-contract-identity";
import { commitMintBurnMaterializedCoverage, type MintBurnScanCoverage } from "../../lib/mint-burn-pipeline/scan-coverage";
import { mintBurnSupplyProofExplicitAcceptedSql } from "../../lib/mint-burn-supply-proofs";
import type { MintBurnCoverageGap } from "./repair-coverage";
import { MINT_BURN_EVENT_RETENTION_SEC } from "./retention";

interface RetainedCoverageRow {
  config_key: string;
  from_block: number;
  to_block: number;
  from_timestamp: number;
  retained_from_block: number | null;
}

interface UnresolvedBlockBoundsRow {
  stablecoin_id: string;
  chain_id: string;
  min_block: number;
  max_block: number;
}

interface SupplyProofRepairCursor {
  fingerprint: string;
  lastBlock: number | null;
  maxBlocks?: number;
}

export const COVERAGE_REPAIR_MAX_BLOCKS = 10_000;
/** Bounded chunk size when replaying ranges with unresolved burns requiring receipt context. */
const SUPPLY_PROOF_UNRESOLVED_REPAIR_MAX_BLOCKS = 1_500;

export function mintBurnSupplyProofRepairCursorKey(configKey: string): string {
  return `mint-burn-range-proof-repair:v1:${configKey}`;
}

/**
 * Repair cursor fingerprint: tracks both the range-law identity and receipt/complementary
 * proof capabilities without changing `mintBurnConservationFingerprint` (which owns
 * `mint_burn_supply_proof_configs` invalidation and historical scan-coverage withdrawal).
 */
function mintBurnSupplyProofRepairFingerprint(config: MintBurnContractConfig): string {
  const base = mintBurnConservationFingerprint(config);
  const proof = getMintBurnConservationRuntimeEntry(config)?.supplyBurnProof;
  if (!proof?.range) return base;
  const capability: unknown[] = [];
  if (proof.range.mintEvidence === "source-only") capability.push(["complementaryFalseZero", 1]);
  if (proof.receiptEvent) capability.push(["receiptEvent", proof.receiptEvent]);
  if (proof.directCalls?.length) capability.push(["directCalls", proof.directCalls]);
  return capability.length === 0 ? base : JSON.stringify([base, capability]);
}

function decodeCursor(value: string | undefined): SupplyProofRepairCursor | null {
  if (value === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null || !("fingerprint" in parsed) ||
        !("lastBlock" in parsed) || typeof parsed.fingerprint !== "string" ||
        (parsed.lastBlock !== null && (typeof parsed.lastBlock !== "number" ||
          !Number.isSafeInteger(parsed.lastBlock) || parsed.lastBlock < 0))) return null;
    const maxBlocks = "maxBlocks" in parsed && typeof parsed.maxBlocks === "number" &&
      Number.isSafeInteger(parsed.maxBlocks) && parsed.maxBlocks >= 1 && parsed.maxBlocks <= COVERAGE_REPAIR_MAX_BLOCKS
      ? parsed.maxBlocks : undefined;
    return { fingerprint: parsed.fingerprint, lastBlock: parsed.lastBlock, ...(maxBlocks != null ? { maxBlocks } : {}) };
  } catch {
    return null;
  }
}

export async function loadMintBurnSupplyProofRepairCursor(
  db: D1Database, config: MintBurnContractConfig,
): Promise<SupplyProofRepairCursor> {
  const fingerprint = mintBurnSupplyProofRepairFingerprint(config);
  const cursor = decodeCursor((await getCache(db, mintBurnSupplyProofRepairCursorKey(mintBurnConfigKey(config))))?.value);
  return cursor?.fingerprint === fingerprint ? cursor : { fingerprint, lastBlock: null };
}

/** Revisit every retained range once per proof-capability revision, independently of live ingestion.
 * The floor is a complete retained hour; older surviving unresolved rows cannot
 * establish that their already-pruned siblings still exist.
 */
export async function loadMintBurnSupplyProofRepairRanges(
  db: D1Database, configs: readonly MintBurnContractConfig[], liveCursors: ReadonlyMap<string, number>, now: number,
): Promise<MintBurnCoverageGap[]> {
  const eligible = configs.filter((config) => getMintBurnRangeProofEligibility(config).supported);
  if (eligible.length === 0) return [];
  const cutoff = Math.ceil((now - MINT_BURN_EVENT_RETENTION_SEC) / 3600) * 3600;
  const pairsJson = JSON.stringify([...new Set(eligible.map((config) => `${config.stablecoinId}|${config.chain.chainId}`))]
    .map((pair) => pair.split("|")));
  const [coverage, progress, unresolvedRows] = await Promise.all([
    runWithOverloadRetry(() => db.prepare(`
      WITH retained AS (
        SELECT chain_id, MIN(block_number) AS from_block FROM block_timestamp_cache
        WHERE timestamp >= ? GROUP BY chain_id
      )
      SELECT /* pharos:mint-burn-supply-proof-repair */ c.config_key, c.from_block, c.to_block,
        c.from_timestamp, r.from_block AS retained_from_block
      FROM mint_burn_scan_coverage c
      JOIN json_each(?) i ON c.config_key = json_extract(i.value, '$[0]')
        AND c.chain_id = json_extract(i.value, '$[1]')
      LEFT JOIN retained r ON r.chain_id = c.chain_id
      WHERE c.to_timestamp >= ?
      ORDER BY c.config_key, c.from_block
    `).bind(cutoff, JSON.stringify(eligible.map((config) => [mintBurnConfigKey(config), config.chain.chainId])), cutoff)
      .all<RetainedCoverageRow>()),
    getCaches(db, eligible.map((config) => mintBurnSupplyProofRepairCursorKey(mintBurnConfigKey(config)))),
    runWithOverloadRetry(() => db.prepare(`
      SELECT /* pharos:mint-burn-supply-proof-unresolved */ stablecoin_id, chain_id,
        MIN(block_number) AS min_block, MAX(block_number) AS max_block
      FROM mint_burn_events
      WHERE (stablecoin_id, chain_id) IN (
          SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
        )
        AND timestamp >= ?
        AND flow_type = 'standard'
        AND burn_type = 'review_required'
        AND NOT (burn_review_reason = 'range-proven-false-zero-transfer'
          AND ${mintBurnSupplyProofExplicitAcceptedSql("mint_burn_events")})
      GROUP BY stablecoin_id, chain_id
    `).bind(pairsJson, cutoff).all<UnresolvedBlockBoundsRow>()),
  ]);
  const byKey = new Map<string, RetainedCoverageRow[]>();
  for (const row of coverage.results) {
    const rows = byKey.get(row.config_key) ?? [];
    rows.push(row);
    byKey.set(row.config_key, rows);
  }
  const unresolvedByPair = new Map<string, UnresolvedBlockBoundsRow>();
  for (const row of unresolvedRows.results ?? []) {
    unresolvedByPair.set(`${row.stablecoin_id}|${row.chain_id}`, row);
  }
  const ranges: MintBurnCoverageGap[] = [];
  for (const config of eligible) {
    const key = mintBurnConfigKey(config);
    const segments = byKey.get(key);
    const live = liveCursors.get(key);
    if (!segments?.length || live == null) continue;
    const first = segments[0]!;
    const retained = first.retained_from_block ?? (first.from_timestamp >= cutoff ? first.from_block : null);
    if (retained == null) continue;
    const repairFingerprint = mintBurnSupplyProofRepairFingerprint(config);
    const cursor = decodeCursor(progress.get(mintBurnSupplyProofRepairCursorKey(key))?.value);
    const unresolved = unresolvedByPair.get(`${config.stablecoinId}|${config.chain.chainId}`);
    const floor = Math.max(config.startBlock, first.from_block, retained);
    let fromBlock: number;
    if (cursor?.fingerprint === repairFingerprint && cursor.lastBlock != null) {
      fromBlock = Math.max(floor, cursor.lastBlock + 1);
    } else if (
      unresolved != null
      && cursor != null
      && (cursor.fingerprint === repairFingerprint
        ? cursor.lastBlock == null
        : cursor.lastBlock != null && cursor.lastBlock >= unresolved.min_block)
    ) {
      // Capability upgrade (or retry after pre-commit span shrink) on a config whose
      // previous cursor already covered older clean blocks: anchor at the earliest retained
      // unresolved block instead of rescanning clean days.
      fromBlock = Math.max(floor, unresolved.min_block);
    } else {
      fromBlock = floor;
    }
    // Stop at ledger gaps. Coverage repair must fill them before this independent
    // cursor can pass; otherwise a later filled hole would never be revisited.
    let coveredTo: number | null = null;
    for (const segment of segments) {
      if (segment.to_block < fromBlock) continue;
      if (segment.from_block > (coveredTo ?? fromBlock) + (coveredTo === null ? 0 : 1)) break;
      coveredTo = Math.max(coveredTo ?? fromBlock, segment.to_block);
    }
    if (coveredTo == null || fromBlock > live) continue;
    const maxSpan = unresolved != null && fromBlock <= unresolved.max_block
      ? SUPPLY_PROOF_UNRESOLVED_REPAIR_MAX_BLOCKS
      : COVERAGE_REPAIR_MAX_BLOCKS;
    ranges.push({ config, fromBlock, toBlock: Math.min(coveredTo, live, fromBlock + maxSpan - 1) });
  }
  return ranges;
}

/** Called only after whole-hour materialization; never writes the live cursor. */
export async function commitMintBurnSupplyProofRepair(
  db: D1Database, config: MintBurnContractConfig, proof: MintBurnScanCoverage,
): Promise<void> {
  const key = mintBurnConfigKey(config);
  if (proof.configKey !== key) throw new Error("Supply-proof repair config mismatch");
  const cursor: SupplyProofRepairCursor = { fingerprint: mintBurnSupplyProofRepairFingerprint(config), lastBlock: proof.toBlock };
  await runWithOverloadRetry(() => commitMintBurnMaterializedCoverage(db, proof, [], [
    db.prepare(`INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = CASE
        WHEN json_extract(CASE WHEN json_valid(cache.value) THEN cache.value ELSE '{}' END, '$.fingerprint') = json_extract(excluded.value, '$.fingerprint')
          THEN json_set(cache.value, '$.lastBlock', json_extract(excluded.value, '$.lastBlock'))
        ELSE excluded.value END, updated_at = excluded.updated_at`)
      .bind(mintBurnSupplyProofRepairCursorKey(key), JSON.stringify(cursor), proof.acceptedAt),
  ]));
}

/**
 * Keep an already caught-up repair cursor in lockstep with a clean live scan so
 * steady-state live ranges are not redundantly re-scanned 30 minutes later.
 * Never skips ahead when the repair cursor is behind or any unresolved row exists.
 */
export async function advanceMintBurnSupplyProofRepairCursorIfContiguous(
  db: D1Database, config: MintBurnContractConfig, proof: MintBurnScanCoverage,
): Promise<void> {
  if (!getMintBurnRangeProofEligibility(config).supported) return;
  const key = mintBurnConfigKey(config);
  if (proof.configKey !== key) return;
  await runWithOverloadRetry(() => runFencedBestEffort(db.prepare(`UPDATE cache
    SET value = json_set(value, '$.lastBlock', ?), updated_at = ?
    WHERE key = ? AND json_valid(value)
      AND json_extract(value, '$.fingerprint') = ?
      AND json_extract(value, '$.lastBlock') = ?
      AND NOT EXISTS (
        SELECT 1 FROM mint_burn_events
        WHERE stablecoin_id = ? AND chain_id = ?
          AND block_number BETWEEN ? AND ?
          AND flow_type = 'standard'
          AND burn_type = 'review_required'
          AND NOT (burn_review_reason = 'range-proven-false-zero-transfer'
            AND ${mintBurnSupplyProofExplicitAcceptedSql("mint_burn_events")})
      )`)
    .bind(
      proof.toBlock,
      proof.acceptedAt,
      mintBurnSupplyProofRepairCursorKey(key),
      mintBurnSupplyProofRepairFingerprint(config),
      proof.fromBlock - 1,
      config.stablecoinId,
      config.chain.chainId,
      proof.fromBlock,
      proof.toBlock,
    ), "loser-is-noop"));
}
