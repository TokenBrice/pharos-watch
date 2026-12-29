import { runWithOverloadRetry } from "../../lib/d1-overload-retry";
import { mintBurnConfigKey } from "../../lib/mint-burn-contract-identity";
import type { MintBurnContractConfig } from "../../lib/mint-burn-contracts";
import { MINT_BURN_EVENT_RETENTION_SEC } from "./retention";

export interface MintBurnRetainedCoverageRow {
  config_key: string;
  config_fingerprint: string;
  from_block: number;
  to_block: number;
  from_timestamp: number;
  to_timestamp: number;
  retained_from_block: number | null;
}

export function mintBurnRetainedHourlyFloor(now: number): number {
  return Math.ceil((now - MINT_BURN_EVENT_RETENTION_SEC) / 3600) * 3600;
}

/**
 * Single D1 query joining retained `block_timestamp_cache` chain floors onto
 * `mint_burn_scan_coverage`, shared by coverage-gap discovery and supply-proof
 * repair discovery so each cron run executes the CTE once instead of twice.
 */
export async function loadMintBurnRetainedCoverageByKey(
  db: D1Database,
  configs: readonly MintBurnContractConfig[],
  now: number,
): Promise<Map<string, MintBurnRetainedCoverageRow[]>> {
  const byKey = new Map<string, MintBurnRetainedCoverageRow[]>();
  if (configs.length === 0) return byKey;
  const cutoff = mintBurnRetainedHourlyFloor(now);
  const rows = await runWithOverloadRetry(() => db.prepare(`
    WITH retained AS (
      SELECT chain_id, MIN(block_number) AS from_block FROM block_timestamp_cache
      WHERE timestamp >= ? GROUP BY chain_id
    )
    SELECT /* pharos:mint-burn-coverage-gaps */ c.config_key, c.config_fingerprint,
      c.from_block, c.to_block, c.from_timestamp, c.to_timestamp,
      r.from_block AS retained_from_block
    FROM mint_burn_scan_coverage c
    JOIN json_each(?) i ON c.config_key = json_extract(i.value, '$[0]')
      AND c.chain_id = json_extract(i.value, '$[1]')
    LEFT JOIN retained r ON r.chain_id = c.chain_id
    WHERE c.to_timestamp >= ?
    ORDER BY c.config_key, c.from_block
  `).bind(cutoff, JSON.stringify(configs.map((config) => [mintBurnConfigKey(config), config.chain.chainId])), cutoff)
    .all<MintBurnRetainedCoverageRow>());
  for (const row of rows.results ?? []) {
    const list = byKey.get(row.config_key) ?? [];
    list.push(row);
    byKey.set(row.config_key, list);
  }
  return byKey;
}
