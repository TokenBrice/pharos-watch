import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { brotliCompressSync } from "node:zlib";
import { z } from "zod";
import { isCanonicalStablecoinId } from "@shared/lib/stablecoin-id";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { compareText } from "@shared/lib/safety-score-v9/primitives";
import {
  canonicalizeReviewedRegistryDigest,
  expandReviewedRegistryReferences,
  reviewedRegistryEnvelopeDigest,
} from "@shared/lib/safety-score-v9/reviewed-registry";
import { V9AuthoredEvidenceGapClassificationsEnvelopeSchema, V9EvidenceGapClassificationsV1Schema } from "@shared/types/safety-score-v9-causes";
import {
  V9AttributedNegativeIncidentReviewSchema, V9AuthoredIncidentRegistryEnvelopeSchema,
  V9ProviderIncidentReviewSchema, V9ReviewedIncidentSchema,
} from "@shared/types/safety-score-v9-incidents";
import { ReserveBoundedFactSchema } from "@shared/types/reserve-bounded-facts";
import { SafetyScoreV9ReviewedTransferFileSchema } from "@shared/types/safety-score-v9-transfer-overlays";
import { SafetyScoreV9MechanismReviewOverlayFileSchema } from "@shared/types/safety-score-v9-mechanism-overlays";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { syncGeneratedArtifacts } from "../lib/generated-artifacts";

export const V9_ROOT = resolve(import.meta.dirname, "../../shared/data/safety-score-v9");
export const TABLES = { sources: "sourceObservations", searchedSurfaces: "searchedSurfaceObservations" } as const;
export const REGISTRIES = {
  "incident-reviews": ["incidents", "negativeReviews", ...Object.values(TABLES)],
  "evidence-gap-classifications": ["entries", ...Object.values(TABLES)],
  "mechanism-review-overlays": ["overlays"],
  "transfer-review-overlays": ["reviews"],
  "reserve-bound-facts": ["facts"],
} as const;
export const NATURAL_KEY_FIELDS = {
  incidents: "incidentId",
  negativeReviews: "reviewId",
  entries: "id",
  overlays: "assetId",
  reviews: "assetId",
  facts: "factKey",
  sourceObservations: "id",
  searchedSurfaceObservations: "id",
} as const;
export type RegistryField = keyof typeof NATURAL_KEY_FIELDS;
/** Registries materialized as `-v1.json`; `incident-reviews` compiles directly into `incident-runtime-v1.generated.json`. */
const COMPILED_REGISTRIES = ["evidence-gap-classifications", "mechanism-review-overlays", "transfer-review-overlays", "reserve-bound-facts"] as const;
export type Registry = keyof typeof REGISTRIES;
export type Row = Record<string, unknown>;
export type Shard = Record<string, unknown>;
export type Shards = Map<string, Shard>;

export function naturalKeyOf(field: RegistryField, row: Row): string {
  const keyField = NATURAL_KEY_FIELDS[field];
  const value = row[keyField];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Missing or invalid natural key ${field}.${keyField}`);
  }
  return value;
}

export function sortRowsByNaturalKey(field: RegistryField, rows: Row[]): Row[] {
  return rows.sort((left, right) => compareText(naturalKeyOf(field, left), naturalKeyOf(field, right)));
}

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

// V1 pins transfer array order and reserve fact positions. Freeze the original
// asset prefix only. New assets sort by ID without editing the shared envelope.
function orderedAssets(shards: Shards, legacyAssetOrder: string[]) {
  const legacy = new Set(legacyAssetOrder);
  if (legacy.size !== legacyAssetOrder.length || legacy.has("global")) throw new Error("Invalid legacy asset order");
  for (const id of legacy) if (!shards.has(id)) throw new Error(`Missing legacy shard ${id}`);
  return [...legacy, ...[...shards.keys()].filter(id => id !== "global" && !legacy.has(id)).sort(compareText)];
}

const legacyAssetOrder = z.array(z.string());
function compileTransfers(shards: Shards): Row {
  const global = z.strictObject({ note: z.string(), legacyAssetOrder }).parse(shards.get("global"));
  const reviews = orderedAssets(shards, global.legacyAssetOrder).map(id => {
    const shard = shards.get(id)!;
    const rows = rowsOf(shard, "reviews");
    if (Object.keys(shard).length !== 1 || rows.length !== 1 || rows[0]?.assetId !== id) {
      throw new Error(`Expected one matching transfer review in ${id}.json`);
    }
    return rows[0];
  });
  const result = { schemaVersion: 1, note: global.note, reviews };
  SafetyScoreV9ReviewedTransferFileSchema.parse(result);
  return result;
}

const reserveShardSchema = z.strictObject({
  assetId: z.string(),
  facts: z.array(ReserveBoundedFactSchema),
  maturityPresentation: z.strictObject({
    aggregate: z.string().min(1),
    previousAggregate: z.string().min(1).optional(),
    positions: z.array(z.string().min(1)).min(2),
  }).optional(),
});

function compileReserveBounds(shards: Shards): Row {
  const global = z.strictObject({ legacyAssetOrder }).parse(shards.get("global"));
  const assets: Record<string, Row[]> = {};
  const maturityPresentations: Row = {};
  for (const id of orderedAssets(shards, global.legacyAssetOrder)) {
    const shard = shards.get(id)!;
    const parsed = reserveShardSchema.parse(shard);
    if (parsed.assetId !== id) throw new Error(`Wrong reserve asset in ${id}.json`);
    unique(parsed.facts, "factKey");
    if (parsed.maturityPresentation) {
      const { aggregate, previousAggregate, positions } = parsed.maturityPresentation;
      const keys = [aggregate, ...positions];
      if (new Set(keys).size !== keys.length) {
        throw new Error(`Invalid reserve maturity presentation for ${id}: duplicate fact key`);
      }
      const group = parsed.facts.filter((fact) => keys.includes(fact.factKey));
      const total = group.find((fact) => fact.factKey === aggregate);
      if (!total || total.scope.kind !== "exposure" || group.length !== keys.length
        || group.some((fact) => fact.kind !== "maturity-applicability" || fact.conclusion !== "open-ended"
          || !fact.allInScope || fact.scope.kind !== "exposure" || fact.contentDigest !== total.contentDigest
          || fact.asOfSec !== total.asOfSec)) {
        throw new Error(`Invalid reserve maturity presentation for ${id}`);
      }
      if (previousAggregate) {
        const previous = parsed.facts.find((fact) => fact.factKey === previousAggregate);
        if (!previous || previous.scope.kind !== "exposure" || previous.kind !== "maturity-applicability"
          || previous.conclusion !== "open-ended" || !previous.allInScope
          || previous.asOfSec >= total.asOfSec || previous.provenance.kind !== "reviewed-research") {
          throw new Error(`Invalid prior aggregate maturity evidence for ${id}`);
        }
      }
      maturityPresentations[id] = shard.maturityPresentation;
    }
    // Parsing normalizes URLs and instruments. Preserve authored bytes here.
    assets[id] = rowsOf(shard, "facts");
  }
  return { schemaVersion: 1, maturityPresentations, assets };
}

// Deterministic natural-key ordering makes shard compilation independent of
// edit history and eliminates synthetic `_order` counter collisions.
export function compileRegistry(name: Registry, shards: Shards): Row {
  if (name === "transfer-review-overlays") return compileTransfers(shards);
  if (name === "reserve-bound-facts") return compileReserveBounds(shards);
  const fields: readonly RegistryField[] = REGISTRIES[name];
  const result: Row = { schemaVersion: 1 };
  if (name === "mechanism-review-overlays") result.note = shards.get("global")?.note;
  for (const [asset, shard] of shards) {
    for (const key of Object.keys(shard)) {
      if ((fields as readonly string[]).includes(key) || (key === "note" && asset === "global" && name === "mechanism-review-overlays")) continue;
      throw new Error(`Unexpected ${name}/${asset} field ${key}`);
    }
  }
  const files = [...shards.keys()].map((asset) => asset + ".json").sort();
  for (const field of fields) {
    const keyed: { key: string; row: Row }[] = [];
    const seenKeys = new Set<string>();
    const observation = field === TABLES.sources || field === TABLES.searchedSurfaces;
    for (const file of files) {
      const asset = file.slice(0, -5);
      for (const row of rowsOf(shards.get(asset)!, field)) {
        if ("_order" in row) {
          throw new Error(`Synthetic _order is retired in ${name}/${asset}.${field}`);
        }
        if (!observation && (row.assetId === "global" || (row.assetId ?? "global") !== asset)) {
          throw new Error(`Wrong asset in ${name}/${asset}.${field}`);
        }
        if (observation) {
          const prefix = field === TABLES.sources ? "source" : "surface";
          // Some authored identical observations carry a numeric disambiguator.
          if (typeof row.id !== "string" || row.id.replace(/:(?:[2-9]|[1-9]\d+)$/u, "") !== evidenceKey(prefix, row.value)) {
            throw new Error(`Stale observation key in ${name}/${asset}: ${row.id}`);
          }
        }
        const key = naturalKeyOf(field, row);
        if (seenKeys.has(key)) {
          throw new Error(`Duplicate ${name}.${field} ${NATURAL_KEY_FIELDS[field]}: ${key}`);
        }
        seenKeys.add(key);
        keyed.push({ key, row });
      }
    }
    result[field] = keyed.sort((left, right) => compareText(left.key, right.key)).map(({ row }) => row);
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

function renderBrotliRuntime(name: (typeof COMPILED_REGISTRIES)[number], compiled: Row): string {
  // Compress canonical key-sorted JSON so key-order-only edits inside shards
  // keep byte-identical Brotli outputs and never rotate the V9 manifest.
  const brotli = brotliCompressSync(stableJsonStringifyV1(compiled)).toString("base64");
  if (name === "mechanism-review-overlays") {
    const digest = reviewedRegistryEnvelopeDigest(
      "safety-score-v9.mechanism-review-overlays.v1",
      "overlays",
      canonicalizeReviewedRegistryDigest(compiled, {}, {
        "overlays.*.venueShares.*.failureDomains": [],
      }, [
        "overlays.*.collateralizationMeasurement.measurementId",
        "overlays.*.collateralizationMeasurement.rationale",
      ]),
    );
    return JSON.stringify({ digest, brotli }) + "\n";
  }
  return JSON.stringify({ brotli }) + "\n";
}

export function buildRegistries(root = V9_ROOT) {
  return COMPILED_REGISTRIES.flatMap((name) => {
    const shards = loadShards(name, root);
    const compiled = compileRegistry(name, shards);
    const contents = JSON.stringify(compiled, null, 2) + "\n";
    const aggregate = { path: join(root, name + "-v1.json"), contents, shards: shards.size };
    if (name === "transfer-review-overlays" || name === "reserve-bound-facts") return [aggregate];
    return [
      aggregate,
      { path: join(root, name + "-runtime.generated.json"), contents: renderBrotliRuntime(name, compiled), shards: 0 },
    ];
  });
}

const USAGE = "Usage: node --import tsx scripts/build-data/build-safety-score-v9-sharded-registries.ts [--check] [--json]";
runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { check: { type: "boolean" }, json: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const artifacts = buildRegistries(V9_ROOT);
  const shards = artifacts.reduce((count, item) => count + item.shards, 0);
  const message = (status: string) => values.json ? JSON.stringify({ status, shards }) : `Safety Score registries ${status} (${shards} shards)`;
  syncGeneratedArtifacts({
    artifacts, check: values.check === true, currentMessage: message("current"),
    writtenMessage: message("generated"), staleMessage: message("stale"),
  });
}, { label: "build-safety-score-v9-sharded-registries", usage: USAGE });
