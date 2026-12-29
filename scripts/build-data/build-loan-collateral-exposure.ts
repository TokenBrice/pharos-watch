#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { CHAIN_META } from "../../shared/types/chain-identity";
import { CanonicalEntitiesFileSchema } from "../../shared/types/entities";
import {
  LOAN_COLLATERAL_CLASS_VALUES,
  LoanCollateralExposureIndexSchema,
  LoanCollateralExposureShardSchema,
  type LoanCollateralClass,
  type LoanCollateralExposureIndex,
  type LoanCollateralShardId,
  type LoanCollateralSummaryRecord,
} from "../../shared/types/loan-collateral-exposure";
import { atomicWriteFileSync } from "../lib/atomic-artifact-write.mts";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { DRIFT_PREFIX } from "../lib/generated-artifacts.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

export const LOAN_COLLATERAL_SHARD_FILES: readonly {
  readonly shardId: LoanCollateralShardId;
  readonly relPath: string;
}[] = [
  { shardId: "morpho-vaults", relPath: "shared/data/loan-collateral-exposure/morpho-vaults.json" },
  { shardId: "aave-euler-markets", relPath: "shared/data/loan-collateral-exposure/aave-euler-markets.json" },
  { shardId: "pendle-tranches", relPath: "shared/data/loan-collateral-exposure/pendle-tranches.json" },
];

export const LOAN_COLLATERAL_INDEX_OUTPUT_REL =
  "shared/data/loan-collateral-exposure/index.generated.json";

export const LOAN_COLLATERAL_NON_SCORING_DISCLAIMER =
  "Borrow-market collateral exposure (informational; excluded from Safety Score backing weights and Dependency Map edges).";

function readJson(root: string, relPath: string): unknown {
  return JSON.parse(readFileSync(resolve(root, relPath), "utf8"));
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

export function buildLoanCollateralExposureIndex(
  root: string = REPO_ROOT,
): LoanCollateralExposureIndex {
  const entitiesFile = CanonicalEntitiesFileSchema.parse(readJson(root, "shared/data/entities/entities.json"));
  const entityIds = new Set(entitiesFile.entities.map((entity) => entity.id));
  const canonicalOrder = readJson(root, "shared/data/stablecoins/canonical-order.json");
  if (!Array.isArray(canonicalOrder) || canonicalOrder.some((id) => typeof id !== "string")) {
    throw new Error("[loan-collateral] expected a canonical order of coin IDs");
  }
  const coinIds = new Set<string>(canonicalOrder);

  const byCoin = new Map<string, LoanCollateralSummaryRecord[]>();
  const coinIdsByProtocol = new Map<string, Set<string>>();
  const coinIdsByClass = new Map<LoanCollateralClass, Set<string>>(
    LOAN_COLLATERAL_CLASS_VALUES.map((collateralClass) => [collateralClass, new Set<string>()]),
  );

  for (const { shardId, relPath } of LOAN_COLLATERAL_SHARD_FILES) {
    const shard = LoanCollateralExposureShardSchema.parse(readJson(root, relPath));
    if (shard.shardId !== shardId) {
      throw new Error(`[loan-collateral] ${relPath} declared shardId=${shard.shardId}, expected ${shardId}`);
    }

    for (const record of shard.records) {
      if (!coinIds.has(record.coinId)) {
        throw new Error(`[loan-collateral] ${relPath}: unknown coinId "${record.coinId}"`);
      }
      if (!entityIds.has(record.protocolEntityId)) {
        throw new Error(
          `[loan-collateral] ${relPath}: unknown protocolEntityId "${record.protocolEntityId}" on ${record.coinId}`,
        );
      }
      if (!Object.hasOwn(CHAIN_META, record.chain)) {
        throw new Error(
          `[loan-collateral] ${relPath}: unknown chain "${record.chain}" on ${record.coinId}`,
        );
      }

      const recordClasses = new Set<LoanCollateralClass>();
      for (const asset of record.collateralAssets) {
        if (asset.trackedAssetId != null && !coinIds.has(asset.trackedAssetId)) {
          throw new Error(
            `[loan-collateral] ${relPath}: unknown trackedAssetId "${asset.trackedAssetId}" on ${record.coinId}`,
          );
        }
        if (asset.tokenChain != null && !Object.hasOwn(CHAIN_META, asset.tokenChain)) {
          throw new Error(
            `[loan-collateral] ${relPath}: unknown tokenChain "${asset.tokenChain}" on ${record.coinId}`,
          );
        }
        recordClasses.add(asset.collateralClass);
        coinIdsByClass.get(asset.collateralClass)?.add(record.coinId);
      }

      const summary: LoanCollateralSummaryRecord = {
        coinId: record.coinId,
        protocolEntityId: record.protocolEntityId,
        exposureKind: record.exposureKind,
        chain: record.chain,
        ...(record.vaultOrMarketAddress ? { vaultOrMarketAddress: record.vaultOrMarketAddress } : {}),
        measurementBasis: record.measurementBasis,
        asOf: record.asOf,
        scoringRole: "non-scoring-informational",
        collateralClasses: uniqueSorted(recordClasses) as LoanCollateralClass[],
        collateralAssets: record.collateralAssets.map((asset) => ({ ...asset })),
      };

      const existing = byCoin.get(record.coinId) ?? [];
      existing.push(summary);
      byCoin.set(record.coinId, existing);

      const protoSet = coinIdsByProtocol.get(record.protocolEntityId) ?? new Set<string>();
      protoSet.add(record.coinId);
      coinIdsByProtocol.set(record.protocolEntityId, protoSet);
    }
  }

  const byCoinId: Record<string, LoanCollateralSummaryRecord[]> = {};
  for (const [coinId, summaries] of [...byCoin.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    byCoinId[coinId] = summaries.sort(
      (left, right) =>
        left.protocolEntityId.localeCompare(right.protocolEntityId) ||
        left.chain.localeCompare(right.chain) ||
        (left.vaultOrMarketAddress ?? "").localeCompare(right.vaultOrMarketAddress ?? ""),
    );
  }

  const index: LoanCollateralExposureIndex = {
    schemaVersion: 1,
    scoringRole: "non-scoring-informational",
    disclaimer: LOAN_COLLATERAL_NON_SCORING_DISCLAIMER,
    byCoinId,
    coinIdsByProtocolEntityId: Object.fromEntries(
      [...coinIdsByProtocol.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([protocolEntityId, ids]) => [protocolEntityId, uniqueSorted(ids)]),
    ),
    coinIdsByCollateralClass: Object.fromEntries(
      LOAN_COLLATERAL_CLASS_VALUES.map((collateralClass) => [
        collateralClass,
        uniqueSorted(coinIdsByClass.get(collateralClass) ?? []),
      ]),
    ) as Record<LoanCollateralClass, string[]>,
  };

  return LoanCollateralExposureIndexSchema.parse(index);
}

export function serializeLoanCollateralExposureIndex(root: string = REPO_ROOT): string {
  return JSON.stringify(buildLoanCollateralExposureIndex(root), null, 2) + "\n";
}

function runCli(): void {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: { check: { type: "boolean" } },
  });
  if (
    writeCliHelpIfRequested(
      values,
      "Usage: node --import tsx scripts/build-data/build-loan-collateral-exposure.ts [--check]",
    )
  ) {
    return;
  }

  const outputAbs = resolve(REPO_ROOT, LOAN_COLLATERAL_INDEX_OUTPUT_REL);
  const serialized = serializeLoanCollateralExposureIndex(REPO_ROOT);

  if (values.check) {
    if (!existsSync(outputAbs) || readFileSync(outputAbs, "utf8") !== serialized) {
      if (process.env.PHAROS_REPORT_ARTIFACT_DRIFT === "1") {
        console.error(DRIFT_PREFIX + JSON.stringify([LOAN_COLLATERAL_INDEX_OUTPUT_REL]));
      }
      console.error(
        `[loan-collateral] ${LOAN_COLLATERAL_INDEX_OUTPUT_REL} is stale. Run: node --import tsx scripts/build-data/build-loan-collateral-exposure.ts`,
      );
      process.exitCode = 1;
      return;
    }
    console.log(`[loan-collateral] ${LOAN_COLLATERAL_INDEX_OUTPUT_REL} is up to date.`);
    return;
  }

  mkdirSync(dirname(outputAbs), { recursive: true });
  atomicWriteFileSync(outputAbs, serialized);
  const parsed = JSON.parse(serialized) as LoanCollateralExposureIndex;
  console.log(
    `[loan-collateral] wrote ${LOAN_COLLATERAL_INDEX_OUTPUT_REL} (${Object.keys(parsed.byCoinId).length} coins across ${Object.keys(parsed.coinIdsByProtocolEntityId).length} protocols).`,
  );
}

runDirectCli(import.meta.url, runCli);
