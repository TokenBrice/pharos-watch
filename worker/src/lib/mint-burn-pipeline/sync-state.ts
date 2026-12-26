import { mintBurnConfigKey } from "../mint-burn-contract-identity";
import { runWithOverloadRetry } from "../d1-overload-retry";
import { batchExecute, buildInClause } from "../db";
import type { MintBurnContractConfig } from "../mint-burn-contracts";
import type { MintBurnSyncStateMode } from "./types";
import { commitMintBurnMaterializedCoverage, type MintBurnScanCoverage } from "./scan-coverage";

// D1 allows at most 100 bound parameters per statement, so keep config-key
// reads below that ceiling with a small safety margin.
const READ_SYNC_STATE_BATCH_SIZE = 90;

export interface MintBurnSyncStateLoadOptions {
  signal?: AbortSignal;
  deadlineMs?: number;
}

export async function ensureMintBurnSyncStateRows(
  db: D1Database,
  configs: MintBurnContractConfig[],
  options?: MintBurnSyncStateLoadOptions,
): Promise<void> {
  if (configs.length === 0) return;
  const initStateStmts = configs.map((config) =>
    db
      .prepare("INSERT OR IGNORE INTO mint_burn_sync_state (config_key, last_block) VALUES (?, ?)")
      .bind(mintBurnConfigKey(config), config.startBlock - 1),
  );
  await batchExecute(db, initStateStmts, {
    signal: options?.signal,
    waitOutResourceWindow: true,
    ...(options?.deadlineMs != null ? { windowWaitLimitMs: options.deadlineMs } : {}),
  });
}

export async function readMintBurnSyncStateForConfig(
  db: D1Database,
  config: MintBurnContractConfig,
): Promise<number | null> {
  const results = await readMintBurnSyncStateBatch(db, [config]);
  return results.get(mintBurnConfigKey(config)) ?? null;
}

export async function readMintBurnSyncStateBatch(
  db: D1Database,
  configs: MintBurnContractConfig[],
  options?: MintBurnSyncStateLoadOptions,
): Promise<Map<string, number>> {
  const lastBlocks = new Map<string, number>();
  if (configs.length === 0) return lastBlocks;

  const configKeys = [...new Set(configs.map(mintBurnConfigKey))];
  const fetchedLastBlocks = new Map<string, number>();

  for (let i = 0; i < configKeys.length; i += READ_SYNC_STATE_BATCH_SIZE) {
    const keyChunk = configKeys.slice(i, i + READ_SYNC_STATE_BATCH_SIZE);
    const inClause = buildInClause(keyChunk);
    const rows = await runWithOverloadRetry(
      () => db
        .prepare(
          `SELECT config_key, last_block
           FROM mint_burn_sync_state
           WHERE config_key IN (${inClause.sql})`,
        )
        .bind(...inClause.binds)
        .all<{ config_key: string; last_block: number }>(),
      3,
      options?.signal,
      {
        allowDocumentedResetErrors: true,
        waitOutResourceWindow: true,
        ...(options?.deadlineMs != null
          ? { deadlineMs: options.deadlineMs, windowWaitLimitMs: options.deadlineMs }
          : {}),
      },
    );

    for (const row of rows.results ?? []) {
      fetchedLastBlocks.set(row.config_key, row.last_block);
    }
  }

  for (const config of configs) {
    const key = mintBurnConfigKey(config);
    lastBlocks.set(key, fetchedLastBlocks.get(key) ?? (config.startBlock - 1));
  }

  return lastBlocks;
}

export async function upsertMintBurnSyncState(
  db: D1Database,
  configKey: string,
  lastBlock: number,
  mode: MintBurnSyncStateMode,
  proof?: MintBurnScanCoverage,
): Promise<void> {
  if (proof && (mode !== "monotonic-max" || proof.configKey !== configKey || proof.toBlock !== lastBlock)) {
    throw new Error("Mint/burn scan proof does not match cursor commit");
  }
  if (mode === "monotonic-max") {
    const cursor = db
      .prepare(
        `INSERT INTO mint_burn_sync_state (config_key, last_block) VALUES (?, ?)
         ON CONFLICT(config_key) DO UPDATE SET
           last_block = CASE
             WHEN mint_burn_sync_state.last_block > excluded.last_block THEN mint_burn_sync_state.last_block
             ELSE excluded.last_block
           END`,
      )
      .bind(configKey, lastBlock);
    // The cursor is monotonic and the coverage merge/compact converge on the
    // same interval, so replaying a commit whose outcome was lost is safe.
    await runWithOverloadRetry(async () => {
      if (proof) await commitMintBurnMaterializedCoverage(db, proof, [cursor]);
      else await cursor.run();
    });
    return;
  }

  const set = db
    .prepare(
      `INSERT INTO mint_burn_sync_state (config_key, last_block) VALUES (?, ?)
       ON CONFLICT(config_key) DO UPDATE SET last_block = excluded.last_block`,
    )
    .bind(configKey, lastBlock);
  await runWithOverloadRetry(() => set.run());
}
