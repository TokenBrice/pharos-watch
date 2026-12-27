import type { DatabaseSync } from "node:sqlite";
import type { DexMeasuredExecutionProfile, DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { restoreSolanaAccountDataTuple } from "@shared/lib/__tests__/gzip-fixture.test-support";
import { SolanaDexNativeGenerationSchema, SolanaDexBankCaptureSchema, type SolanaDexNativeGeneration } from "@shared/types/solana-dex-bank";
import nativeFixture from "../../dex-liquidity/__tests__/fixtures/whirlpool-slot-449058549.json";
import { decodeWhirlpool } from "../../../lib/solana-whirlpool/whirlpool-quote";
import { packMeasuredCohortParts, utf8ByteLength, type PersistedMeasuredQuoteCohortRecord } from "../cohort-store";
import { loadLatestPublishedDexMeasuredQuoteEvidence } from "../evidence-reader";
import { DEX_MEASURED_COHORT_STORAGE_FORMAT } from "../generation-store";
import { buildNativeDexExecutionTarget } from "../inventory";
import { buildDexMeasuredExecutionProfile } from "../profiles";
import { makeV3Target } from "./measured-execution.test-support";

export const databases = createLatestSchemaFixtureTracker();

/** Exact scheduled-owner history used by candidate retention and attribution tests. */
export function seedMeasuredProducerAttempt(sqlite: DatabaseSync, input: {
  job: string;
  scheduleKey: string;
  invocationId: string;
  clockSec: number;
  terminal?: boolean;
}) {
  const terminal = input.terminal ?? true;
  sqlite.prepare(`INSERT INTO cron_slot_executions
    (slot_key, slot_started_at, state, execution_owner, started_at, updated_at, invocation_id, execution_generation)
    VALUES (?, ?, ?, 'slot-owner', ?, ?, ?, 1)`)
    .run(input.scheduleKey, input.clockSec, terminal ? "completed" : "running", input.clockSec, input.clockSec, input.invocationId);
  sqlite.prepare(`INSERT INTO scheduled_child_attempts
    (attempt_key, schedule_key, slot_started_at, job, producer_path, producer_kind, invocation_id, attempt_no,
     execution_schedule_key, execution_slot_started_at, execution_invocation_id, execution_generation, execution_owner,
     lease_owner, terminal_source, terminal_token, terminal_at)
    VALUES (?, ?, ?, ?, ?, 'scheduled-job', ?, 1, ?, ?, ?, 1, 'slot-owner', 'owner', ?, ?, ?)`)
    .run(`attempt:${input.invocationId}`, input.scheduleKey, input.clockSec, input.job, input.scheduleKey,
      input.invocationId, input.scheduleKey, input.clockSec, input.invocationId,
      terminal ? "synthetic" : null, terminal ? `terminal:${input.invocationId}` : null, terminal ? input.clockSec : null);
  if (terminal) {
    sqlite.prepare(`INSERT INTO cron_runs
      (job, started_at, duration_ms, status, schedule_key, producer_path, producer_kind, invocation_id)
      VALUES (?, ?, 0, 'error', ?, ?, 'scheduled-job', ?)`)
      .run(input.job, input.clockSec, input.scheduleKey, input.scheduleKey, input.invocationId);
  } else {
    sqlite.prepare(`INSERT INTO cron_leases (job, lease_owner, lease_until, heartbeat_at, updated_at)
      VALUES (?, 'owner', ?, ?, ?)`).run(input.job, input.clockSec + 900, input.clockSec, input.clockSec);
  }
}

export function seedGeneration(sqlite: DatabaseSync, input: {
  generationId: string;
  targetGenerationId: string;
  publishedAt: number;
  state?: "published" | "superseded" | "failed" | "rejected" | "candidate";
  rows: Array<{ target: DexMeasuredExecutionTarget; profile?: DexMeasuredExecutionProfile | null;
    status?: "measured" | "failed"; failureReason?: string | null; rawPayload?: unknown }>;
}) {
  const { generationId, targetGenerationId, publishedAt, rows } = input;
  const ledger = sqlite.prepare(`INSERT OR IGNORE INTO surface_publication_generations
    (surface, generation_id, started_at, published_at, state, expected_rows, published_rows,
     dependency_snapshot_json, validation_summary_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  ledger.run(
    "dex-measured-execution-targets",
    targetGenerationId,
    publishedAt - 10,
    publishedAt - 10,
    "superseded",
    rows.length,
    rows.length,
    null,
    JSON.stringify({ exactTargetCount: rows.length, storageFormat: DEX_MEASURED_COHORT_STORAGE_FORMAT }),
  );
  ledger.run(
    "dex-measured-execution-quotes",
    generationId,
    publishedAt,
    publishedAt,
    input.state ?? "superseded",
    rows.length,
    rows.length,
    JSON.stringify({ targetGenerationId, storageFormat: DEX_MEASURED_COHORT_STORAGE_FORMAT }),
    JSON.stringify({ targetGenerationId, storageFormat: DEX_MEASURED_COHORT_STORAGE_FORMAT }),
  );
  const existingTargets = sqlite.prepare(
    "SELECT COUNT(*) AS count FROM dex_measured_execution_target_cohorts WHERE generation_id = ?",
  ).get(targetGenerationId) as { count: number };
  if (existingTargets.count === 0 && rows.length > 0) {
    const targetParts = packMeasuredCohortParts(
      rows.map(({ target }) => target),
      {
        getStablecoinId: (target) => target.stablecoinId,
        getTargetId: (target) => target.targetId,
        label: "seed target",
      },
    );
    const insertTargetCohort = sqlite.prepare(`INSERT OR IGNORE INTO dex_measured_execution_target_cohorts
      (generation_id, stablecoin_id, part, payload_json, payload_bytes, record_count, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    for (const part of targetParts) {
      insertTargetCohort.run(
        targetGenerationId,
        part.stablecoinId,
        part.part,
        part.payloadJson,
        part.payloadBytes,
        part.recordCount,
        publishedAt - 10,
      );
    }
  }
  const quoteRecords: PersistedMeasuredQuoteCohortRecord[] = rows.map(
    ({ target, profile, status, failureReason, rawPayload }) => ({
      targetGenerationId,
      targetId: target.targetId,
      stablecoinId: target.stablecoinId,
      adapterProfileId: target.adapterProfileId,
      protocol: target.protocol,
      chain: target.chain,
      poolId: target.poolId,
      status: status ?? "measured",
      failureReason: failureReason ?? null,
      quotedAt: profile?.quotedAt ?? null,
      blockNumber: profile?.blockNumber ?? null,
      profile: profile ?? null,
      rawPayload: rawPayload ?? null,
    }),
  );
  const quoteParts = packMeasuredCohortParts(quoteRecords, {
    getStablecoinId: (record) => record.stablecoinId,
    getTargetId: (record) => record.targetId,
    label: "seed quote",
  });
  const insertQuoteCohort = sqlite.prepare(`INSERT INTO dex_measured_execution_quote_cohorts
    (generation_id, stablecoin_id, part, payload_json, payload_bytes, record_count, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const part of quoteParts) {
    insertQuoteCohort.run(
      generationId,
      part.stablecoinId,
      part.part,
      part.payloadJson,
      part.payloadBytes,
      part.recordCount,
      publishedAt,
    );
  }
}

export function evidenceDb(input: {
  target: DexMeasuredExecutionTarget;
  latest: { status: "measured" | "failed"; failureReason: string | null; profile: DexMeasuredExecutionProfile | null };
  historical?: Array<{ target: DexMeasuredExecutionTarget; profile?: DexMeasuredExecutionProfile | null;
    status?: "measured" | "failed"; failureReason?: string | null; generationId?: string;
    targetGenerationId?: string; publishedAt?: number }>;
}) {
  const fixture = databases.open();
  seedGeneration(fixture.sqlite, { generationId: "quote-generation-latest", targetGenerationId: "target-generation-latest",
    publishedAt: 2_010, state: "published", rows: [{ target: input.target, ...input.latest }] });
  for (const [index, entry] of (input.historical ?? []).entries()) {
    seedGeneration(fixture.sqlite, {
      generationId: entry.generationId ?? entry.profile?.quoteGenerationId ?? `quote-generation-failed-${index}`,
      targetGenerationId: entry.targetGenerationId ?? entry.profile?.targetGenerationId ?? `target-generation-failed-${index}`,
      publishedAt: entry.publishedAt ?? 1_900 - index, rows: [entry],
    });
  }
  return fixture;
}

export const fixtureTarget = (chain: string): DexMeasuredExecutionTarget => makeV3Target({ chain });

export function seedTargetCandidate(sqlite: DatabaseSync, generationId: string, startedAt: number, expectedRows: number) {
  sqlite.prepare(`INSERT INTO surface_publication_generations
    (surface, generation_id, started_at, state, expected_rows, producer_schedule_key, producer_job, producer_path, producer_kind, invocation_id)
    VALUES ('dex-measured-execution-targets', ?, ?, 'candidate', ?,
      'halfHourlyChartsOffset', 'sync-dex-liquidity', 'halfHourlyChartsOffset', 'scheduled-job', 'invocation')`)
    .run(generationId, startedAt, expectedRows);
}

export function fixtureProfile(
  target: DexMeasuredExecutionTarget,
  identity: { targetGenerationId?: string; quoteGenerationId?: string; quotedAt?: number } = {},
) {
  return buildDexMeasuredExecutionProfile({
    blockHash: `0x${"ab".repeat(32)}`, target,
    targetGenerationId: identity.targetGenerationId ?? "target-generation",
    quoteGenerationId: identity.quoteGenerationId ?? "quote-generation",
    quotedAt: identity.quotedAt ?? 1_060, blockNumber: 25_536_894,
    endpointAddress: `0x${"44".repeat(20)}`, endpointCodeHash: `0x${"55".repeat(32)}`,
    points: [{ amountInRaw: "1000000000", amountOutRaw: "970000000", callData: "0x01", returnData: "0x01",
      inputUsd: 1_000, outputUsd: 970, costBps: 300, passesCostBound: false }],
  });
}

export const quoteIdentity = (targetGenerationId: string, quoteGenerationId: string, quotedAt: number) =>
  ({ targetGenerationId, quoteGenerationId, quotedAt });
export const lkgProfile = (target: DexMeasuredExecutionTarget) =>
  fixtureProfile(target, quoteIdentity("target-generation-lkg", "quote-generation-lkg", 1_900));
export const failedQuote = (failureReason: string) => ({ status: "failed" as const, failureReason, profile: null });
export const loadEvidenceAt2010 = (db: D1Database) => loadLatestPublishedDexMeasuredQuoteEvidence(db, 2_010);

export function patchQuoteCohorts(
  sqlite: DatabaseSync,
  generationId: string,
  mapRecord: (record: PersistedMeasuredQuoteCohortRecord) => PersistedMeasuredQuoteCohortRecord,
): string[] {
  const rows = sqlite.prepare("SELECT stablecoin_id, part, payload_json FROM dex_measured_execution_quote_cohorts WHERE generation_id = ?")
    .all(generationId) as Array<{ stablecoin_id: string; part: number; payload_json: string }>;
  const updated: string[] = [];
  for (const row of rows) {
    const json = JSON.stringify((JSON.parse(row.payload_json) as PersistedMeasuredQuoteCohortRecord[]).map(mapRecord));
    sqlite.prepare("UPDATE dex_measured_execution_quote_cohorts SET payload_json = ?, payload_bytes = ? WHERE generation_id = ? AND stablecoin_id = ? AND part = ?")
      .run(json, utf8ByteLength(json), generationId, row.stablecoin_id, row.part);
    updated.push(json);
  }
  return updated;
}

export const NATIVE_TEST_PROFILE = "orca-whirlpool-exact-v1";
const nativeFixtureAccounts = Object.fromEntries(Object.entries(nativeFixture.accounts).map(([address, account]) => [address, {
  ...account, data: restoreSolanaAccountDataTuple([account.data[0], account.data[1]]),
}]));

export function makeNativeGenerationFixture(generationId = "native-current", startedAt = 1_000): SolanaDexNativeGeneration {
  const pool = decodeWhirlpool(Uint8Array.from(Buffer.from(nativeFixtureAccounts[nativeFixture.poolAddress].data[0], "base64")), nativeFixture.slot);
  const target = buildNativeDexExecutionTarget({ chain: "solana", profileId: NATIVE_TEST_PROFILE, poolAddress: nativeFixture.poolAddress,
    stablecoinId: "usx-solstice", tokenMintIn: nativeFixture.tokenMintIn,
    tokenMintOut: nativeFixture.tokenMintIn === pool.tokenMintA ? pool.tokenMintB : pool.tokenMintA });
  const mintBytes = new Uint8Array(82); mintBytes[44] = 6; mintBytes[45] = 1;
  const accounts = Object.entries(nativeFixtureAccounts).map(([address, account]) => ({ address,
    account: { owner: account.owner, dataBase64: account.data[0] } }));
  for (const address of [pool.tokenMintA, pool.tokenMintB]) accounts.push({ address,
    account: { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", dataBase64: Buffer.from(mintBytes).toString("base64") } });
  const bank = SolanaDexBankCaptureSchema.parse({ schemaVersion: "solana-dex-bank-v1", chain: "solana",
    profileId: NATIVE_TEST_PROFILE, poolAddress: nativeFixture.poolAddress, slot: nativeFixture.slot, scoreEligible: false,
    programClosureComplete: false, independentExecution: false, accounts });
  const bankRef = `${generationId}:${target.targetId}:bank:${nativeFixture.slot}`;
  return { schemaVersion: "solana-dex-generation-v1", generationId, profileId: NATIVE_TEST_PROFILE,
    sourceGenerationId: "original-retained-generation", startedAt, publishedAt: startedAt + 60, scoreEligible: false,
    quotes: [{ target, scoreEligible: false, bank, bankRef, proofRef: `${bankRef}:local-model`,
      programId: nativeFixtureAccounts[nativeFixture.poolAddress].owner,
      arrayAddresses: accounts.filter((account) => account.address !== nativeFixture.poolAddress && account.account.owner === nativeFixtureAccounts[nativeFixture.poolAddress].owner).map((account) => account.address),
      dependencyAddresses: [],
      inputPriceUsd: 1, inputDecimals: 6, points: [{ status: "full-fill", notionalUsd: 1_000, quotedAt: startedAt + 30,
        slot: nativeFixture.slot, amountInRaw: nativeFixture.amountIn, amountOutRaw: nativeFixture.amountOut, outputRef: `${bankRef}:quote:1000` }] }] };
}

export async function readNativePublication(db: D1Database, profileId: string) {
  const row = await db.prepare(`SELECT generation_id AS generationId, source_generation_id AS sourceGenerationId,
      started_at AS startedAt, published_at AS publishedAt, json_group_array(json(quote_json)) FILTER (WHERE quote_json IS NOT NULL) AS quotes
    FROM dex_native_publication_pointers JOIN dex_native_generations USING (profile_id, generation_id)
    LEFT JOIN dex_native_generation_quotes USING (generation_id)
    WHERE profile_id = ? GROUP BY generation_id`).bind(profileId).first<{ quotes: string }>();
  return row && SolanaDexNativeGenerationSchema.parse({
    ...row, profileId, schemaVersion: "solana-dex-generation-v1", scoreEligible: false, quotes: JSON.parse(row.quotes),
  });
}
