import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { isCanonicalStablecoinId } from "@shared/lib/stablecoin-id";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { expandReviewedRegistryReferences } from "@shared/lib/safety-score-v9/reviewed-registry";
import { V9AuthoredEvidenceGapClassificationsEnvelopeSchema, V9EvidenceGapClassificationsV1Schema } from "@shared/types/safety-score-v9-causes";
import {
  V9AttributedNegativeIncidentReviewSchema, V9AuthoredIncidentRegistryEnvelopeSchema,
  V9ProviderIncidentReviewSchema, V9ReviewedIncidentSchema,
} from "@shared/types/safety-score-v9-incidents";
import { SafetyScoreV9MechanismReviewOverlayFileSchema } from "@shared/types/safety-score-v9-mechanism-overlays";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { syncGeneratedArtifacts } from "../lib/generated-artifacts";

export const V9_ROOT = resolve(import.meta.dirname, "../../shared/data/safety-score-v9");
export const TABLES = { sources: "sourceObservations", searchedSurfaces: "searchedSurfaceObservations" } as const;
export const REGISTRIES = {
  "incident-reviews": ["incidents", "negativeReviews", ...Object.values(TABLES)],
  "evidence-gap-classifications": ["entries", ...Object.values(TABLES)],
  "mechanism-review-overlays": ["overlays"],
} as const;
export type Registry = keyof typeof REGISTRIES;
export const registryNames = Object.keys(REGISTRIES) as Registry[];
export type Row = Record<string, unknown>;
export type Shard = { note?: string; [field: string]: Row[] | string | undefined };
export type Shards = Map<string, Shard>;

export function evidenceKey(prefix: string, value: unknown): string {
  return prefix + ":" + createHash("sha256").update(stableJsonStringifyV1(value)).digest("hex").slice(0, 24);
}

export function rowsOf(shard: Shard, field: string): Row[] {
  const rows = shard[field];
  if (!Array.isArray(rows)) throw new Error(`Expected rows for ${field}`);
  return rows;
}

export function emptyShard(name: Registry): Shard {
  return Object.fromEntries(REGISTRIES[name].map((field) => [field, []]));
}

export function loadShards(name: Registry, root = V9_ROOT): Shards {
  const dir = join(root, name);
  const shards: Shards = new Map();
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith(".json") || !isCanonicalStablecoinId(file.slice(0, -5))) throw new Error(`Unexpected shard ${name}/${file}`);
    const shard = JSON.parse(readFileSync(join(dir, file), "utf8"));
    if (!shard || typeof shard !== "object" || Array.isArray(shard)) throw new Error(`Invalid ${name}/${file}`);
    shards.set(file.slice(0, -5), shard);
  }
  if (!shards.has("global")) throw new Error(`Missing ${name}/global.json`);
  return shards;
}

function unique(rows: Row[], field: string) {
  const seen = new Set<unknown>();
  for (const row of rows) {
    if (seen.has(row[field])) throw new Error(`Duplicate ${field} ${row[field]}`);
    seen.add(row[field]);
  }
}

function validate(name: Registry, aggregate: Row) {
  if (name === "mechanism-review-overlays") {
    SafetyScoreV9MechanismReviewOverlayFileSchema.parse(aggregate);
    return;
  }
  if (name === "evidence-gap-classifications") {
    V9AuthoredEvidenceGapClassificationsEnvelopeSchema.parse(aggregate);
    V9EvidenceGapClassificationsV1Schema.parse(expandReviewedRegistryReferences(aggregate, "entries", TABLES));
    return;
  }
  const authored = V9AuthoredIncidentRegistryEnvelopeSchema.parse(aggregate);
  unique(authored.incidents, "incidentId");
  unique(authored.negativeReviews, "reviewId");
  z.array(V9ReviewedIncidentSchema).parse(authored.incidents);
  // The reference expander expects attributed rows. Provider reviews have no
  // asset until fan-out, so strip the temporary attribution before admission.
  const rows = authored.negativeReviews.map((row) => ({ assetId: "global", ...row }));
  const expanded = expandReviewedRegistryReferences({ ...aggregate, negativeReviews: rows }, "negativeReviews", TABLES);
  for (const row of expanded.negativeReviews as Row[]) {
    if (row.assetId === "global") {
      const provider = { ...row };
      delete provider.assetId;
      V9ProviderIncidentReviewSchema.parse(provider);
    } else V9AttributedNegativeIncidentReviewSchema.parse(row);
  }
}

// Each row keeps its original position independent of directory order. Gaps
// after pruning are intentional, so unrelated assets never need renumbering.
export function compileRegistry(name: Registry, shards: Shards, renumber = false): Row {
  const fields: readonly string[] = REGISTRIES[name];
  const result: Row = { schemaVersion: 1 };
  if (name === "mechanism-review-overlays") result.note = shards.get("global")?.note;
  for (const [asset, shard] of shards) {
    for (const key of Object.keys(shard)) {
      if (fields.includes(key) || (key === "note" && asset === "global" && name === "mechanism-review-overlays")) continue;
      throw new Error(`Unexpected ${name}/${asset} field ${key}`);
    }
  }
  // Stable sort preserves filename then local index for parallel additions.
  const files = [...shards.keys()].map((asset) => asset + ".json").sort();
  for (const field of fields) {
    const ordered: { order: number; source: Row; row: Row }[] = [];
    const observation = field === TABLES.sources || field === TABLES.searchedSurfaces;
    for (const file of files) {
      const asset = file.slice(0, -5);
      const seen = new Set<number>();
      for (const source of rowsOf(shards.get(asset)!, field)) {
        const { _order, ...row } = source;
        if (typeof _order !== "number" || !Number.isSafeInteger(_order) || _order < 0 || seen.has(_order)) {
          throw new Error(`Invalid or duplicate order ${name}/${asset}.${field} ${_order}`);
        }
        if (!observation && (row.assetId === "global" || (row.assetId ?? "global") !== asset)) throw new Error(`Wrong asset in ${name}/${asset}.${field}`);
        if (observation) {
          const prefix = field === TABLES.sources ? "source" : "surface";
          // Some authored identical observations carry a numeric disambiguator.
          if (typeof row.id !== "string" || row.id.replace(/:(?:[2-9]|[1-9]\d+)$/u, "") !== evidenceKey(prefix, row.value)) {
            throw new Error(`Stale observation key in ${name}/${asset}: ${row.id}`);
          }
        }
        seen.add(_order);
        ordered.push({ order: _order, source, row });
      }
    }
    result[field] = ordered.sort((a, b) => a.order - b.order).map(({ source, row }, index) => {
      if (renumber) source._order = index;
      return row;
    });
  }
  validate(name, result);
  if (name !== "mechanism-review-overlays") {
    const rows = result[name === "incident-reviews" ? "negativeReviews" : "entries"] as Row[];
    for (const [field, table] of Object.entries(TABLES)) {
      const owners = new Map([...shards].flatMap(([asset, shard]) =>
        rowsOf(shard, table).map((item) => [item.id, asset] as const)));
      const refs = new Set<string>();
      for (const row of rows) {
        for (const id of (row[field + "Refs"] as string[] | undefined) ?? []) {
          if (owners.get(id) !== "global" && owners.get(id) !== row.assetId) {
            throw new Error(`Shared ${name} observation ${id} belongs in global.json`);
          }
          refs.add(id);
        }
      }
      for (const item of result[table] as Row[]) {
        if (!refs.has(String(item.id))) throw new Error(`Unreferenced ${name} observation ${item.id}`);
      }
    }
  }
  return result;
}

export function buildRegistries(root = V9_ROOT, renumber = false) {
  return registryNames.flatMap((name) => {
    const shards = loadShards(name, root);
    const contents = JSON.stringify(compileRegistry(name, shards, renumber), null, 2) + "\n";
    const artifacts = [{ path: join(root, name + "-v1.json"), contents, shards: shards.size }];
    if (renumber) {
      for (const [asset, shard] of shards) {
        const path = join(root, name, asset + ".json");
        const normalized = JSON.stringify(shard, null, 2) + "\n";
        if (normalized !== readFileSync(path, "utf8")) artifacts.push({ path, contents: normalized, shards: 0 });
      }
    }
    return artifacts;
  });
}

const USAGE = "Usage: node --import tsx scripts/build-data/build-safety-score-v9-sharded-registries.ts [--check] [--renumber] [--json]";
runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { renumber: { type: "boolean" }, check: { type: "boolean" }, json: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const artifacts = buildRegistries(V9_ROOT, values.renumber === true);
  const shards = artifacts.reduce((count, item) => count + item.shards, 0);
  const message = (status: string) => values.json ? JSON.stringify({ status, shards }) : `Safety Score registries ${status} (${shards} shards)`;
  syncGeneratedArtifacts({
    artifacts, check: values.check === true, currentMessage: message("current"),
    writtenMessage: message("generated"), staleMessage: message("stale"),
  });
}, { label: "build-safety-score-v9-sharded-registries", usage: USAGE });
