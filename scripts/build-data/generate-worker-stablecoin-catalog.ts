#!/usr/bin/env node

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { gzipSync } from "fflate";
import { WorkerCatalogField, WorkerCatalogHeader, workerCatalogKey, type WorkerCatalogSpan } from "../../shared/types/worker-catalog";
import { parseStrictCliArgs, runDirectCli, writeFileResolved } from "../lib/cli-args.mjs";
import { syncGeneratedArtifacts } from "../lib/generated-artifacts";
import { createR2MeasurementsClient } from "../lib/r2-measurements-client";
import { R2ObjectExistsError, type R2ObjectClient } from "../lib/r2-object-client";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SOURCE_PATH = resolve(REPO_ROOT, "shared/data/stablecoins/coins.generated.json");
const OUTPUT_PATH = resolve(REPO_ROOT, "shared/data/stablecoins/coins.worker-full.generated.json");
const BLOB_PATH = resolve(REPO_ROOT, "worker/.generated/catalog.jsonl.gz");

type LazyField = (typeof WorkerCatalogField.options)[number];
type CatalogSource = { id: string } & Partial<Record<LazyField, unknown>>;
export type PackedRecord = [id: string, bytes: number, payload: string, reviews?: Partial<Record<LazyField, WorkerCatalogSpan>>];

function compress(bytes: Buffer) {
  return Buffer.from(gzipSync(bytes, { level: 9, mtime: 0 }));
}

export function buildWorkerCatalogArtifacts<T extends CatalogSource>(coins: readonly T[]) {
  if (coins.length === 0) {
    throw new Error("Cannot generate an empty Worker stablecoin catalog");
  }
  // Each JSON line is a complete gzip member. A getter can inflate its own
  // slice without parsing (or keeping) the rest of the review corpus.
  const members: Buffer[] = [];
  const rawHash = createHash("sha256");
  let rawBytes = 0;
  let gzipBytes = 0;
  let maxUncompressedBytes = 0;
  const rows = coins.map((coin): PackedRecord => {
    const record: CatalogSource = { ...coin };
    const reviews: Partial<Record<LazyField, WorkerCatalogSpan>> = {};
    for (const field of WorkerCatalogField.options) {
      if (coin[field] == null) continue;
      const raw = Buffer.from(`${JSON.stringify(coin[field])}\n`);
      const member = compress(raw);
      members.push(member);
      rawHash.update(raw);
      reviews[field] = [raw.length, gzipBytes, member.length];
      gzipBytes += member.length;
      rawBytes += raw.length;
      record[field] = null;
      maxUncompressedBytes = Math.max(maxUncompressedBytes, raw.length);
    }
    const raw = Buffer.from(JSON.stringify(record));
    maxUncompressedBytes = Math.max(maxUncompressedBytes, raw.length);
    const row: PackedRecord = [coin.id, raw.length, compress(raw).toString("base64")];
    if (Object.keys(reviews).length) row[3] = reviews;
    return row;
  });
  const blob = Buffer.concat(members);
  const gzipSha256 = createHash("sha256").update(blob).digest("hex");
  const key = workerCatalogKey(gzipSha256);
  const extensions = { key, gzipSha256, rawSha256: rawHash.digest("hex"), gzipBytes, rawBytes };
  const header = WorkerCatalogHeader.parse({ version: 3, maxUncompressedBytes, extensions });
  return { blob, catalog: { ...header, coins: rows } };
}

export function buildWorkerStablecoinCatalog<T extends CatalogSource>(coins: readonly T[]) {
  return buildWorkerCatalogArtifacts(coins).catalog;
}

export function renderWorkerStablecoinCatalog<T extends CatalogSource>(coins: readonly T[]): string {
  return `${JSON.stringify(buildWorkerStablecoinCatalog(coins))}\n`;
}

export async function uploadWorkerCatalogBlob(
  client: Pick<R2ObjectClient, "put" | "get">,
  key: string,
  blob: Buffer,
): Promise<void> {
  try {
    await client.put(key, blob, { contentType: "application/gzip", ifNoneMatch: "*" });
  } catch (error) {
    if (!(error instanceof R2ObjectExistsError)) throw error;
  }
  // A concurrent publisher or a retry may have created the same immutable key.
  const stored = await client.get(key);
  if (!stored || stored.length !== blob.length || !stored.equals(blob)) {
    throw new Error(`Catalog upload verification failed: ${key}`);
  }
}

export async function runCli(argv = process.argv.slice(2)): Promise<void> {
  const { values } = parseStrictCliArgs(argv, {
    options: { check: { type: "boolean" }, upload: { type: "boolean" } },
    conflicts: [["check", "upload"]],
  });
  if (values.help) {
    console.log("Usage: generate-worker-stablecoin-catalog.ts [--check | --upload]");
    return;
  }
  if (values.upload) {
    const { extensions } = WorkerCatalogHeader.parse(JSON.parse(readFileSync(OUTPUT_PATH, "utf8")));
    const blob = readFileSync(BLOB_PATH);
    const digest = createHash("sha256").update(blob).digest("hex");
    if (blob.length !== extensions.gzipBytes || digest !== extensions.gzipSha256 || extensions.key !== workerCatalogKey(digest)) {
      throw new Error("Worker catalog blob does not match the generated manifest");
    }
    await uploadWorkerCatalogBlob(createR2MeasurementsClient(), extensions.key, blob);
    console.log(`Verified ${extensions.key} (${blob.length} bytes)`);
    return;
  }
  const coins = JSON.parse(readFileSync(SOURCE_PATH, "utf8")) as CatalogSource[];
  const { catalog, blob } = buildWorkerCatalogArtifacts(coins);
  const check = values.check === true;
  if (check && !readFileSync(BLOB_PATH).equals(blob)) throw new Error("Stale Worker catalog blob. Regenerate the catalog.");
  syncGeneratedArtifacts({
    artifacts: [{ path: OUTPUT_PATH, contents: `${JSON.stringify(catalog)}\n` }],
    check,
    staleMessage: "Worker full catalog is stale. Run `node --import tsx scripts/build-data/generate-worker-stablecoin-catalog.ts`.",
    currentMessage: `Worker full catalog is current for ${coins.length} coins (${catalog.extensions.key})`,
    writtenMessage: `Generated lossless Worker catalog with lazy review evidence for ${coins.length} coins`,
  });
  if (!check) writeFileResolved(BLOB_PATH, blob);
}

runDirectCli(import.meta.url, () => runCli());
