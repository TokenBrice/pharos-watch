import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { isCanonicalStablecoinId } from "@shared/lib/stablecoin-id";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { V9EvidenceCauseScopeSchema, v9EvidenceCauseScopeKey } from "@shared/types/safety-score-v9-causes";
import { atomicWriteFileSync } from "../lib/atomic-artifact-write.mts";
import { parseStrictCliArgs, requireCliString, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import {
  compileRegistry, emptyShard, evidenceKey, loadShards, rowsOf, TABLES, V9_ROOT,
  type Registry, type Row, type Shards,
} from "../build-data/build-safety-score-v9-sharded-registries";

const collections = {
  entries: "evidence-gap-classifications",
  incidents: "incident-reviews",
  negativeReviews: "incident-reviews",
  overlays: "mechanism-review-overlays",
} as const satisfies Record<string, Registry>;
type Collection = keyof typeof collections;
const USAGE = `Usage: npm run v9:evidence -- --collection entries|incidents|negativeReviews|overlays
  --input <row.json> [--dry-run | --apply] [--json]
Supply one expanded row with inline evidence. Gap IDs are optional. Replace by
research scope, incident ID, active negative review scope, or overlay asset.
Dry-run is the default. After applying, rebuild generated inputs with npm run bootstrap:generated.`;

function nextOrder(shards: Shards, field: string) {
  let next = 0;
  for (const shard of shards.values()) {
    for (const row of rowsOf(shard, field)) next = Math.max(next, Number(row._order) + 1);
  }
  return next;
}

function identity(collection: Collection, row: Row): string {
  switch (collection) {
    case "entries":
      return v9EvidenceCauseScopeKey(String(row.assetId), V9EvidenceCauseScopeSchema.parse(row.scope), "research");
    case "negativeReviews": {
      const scope = z.record(z.string(), z.unknown()).parse(row.scope);
      if (scope.kind === "provider") return stableJsonStringifyV1([scope.providerKey, scope.surface]);
      return stableJsonStringifyV1([row.assetId, scope.kind === "issuer-surface" ? scope.kind : scope]);
    }
    case "incidents":
      return z.string().min(1).parse(row.incidentId);
    case "overlays":
      return String(row.assetId);
  }
}

function bindObservations(shards: Shards, asset: string, row: Row) {
  for (const [field, table] of Object.entries(TABLES)) {
    const ref = field + "Refs";
    if (ref in row) throw new Error(`Supply inline ${field}, not ${ref}`);
    if (!(field in row)) continue;
    const known = new Map([...shards].flatMap(([owner, shard]) =>
      rowsOf(shard, table).map((item) => [item.id, { owner, item }] as const)));
    let order = nextOrder(shards, table);
    const occurrences = new Map<string, number>();
    const values = z.array(z.unknown()).parse(row[field]);
    row[ref] = values.map((value) => {
      const base = evidenceKey(field === "sources" ? "source" : "surface", value);
      const occurrence = (occurrences.get(base) ?? 0) + 1;
      occurrences.set(base, occurrence);
      const id = occurrence === 1 ? base : `${base}:${occurrence}`;
      const existing = known.get(id);
      if (!existing) {
        rowsOf(shards.get(asset)!, table).push({ _order: order++, id, value });
      } else if (stableJsonStringifyV1(existing.item.value) !== stableJsonStringifyV1(value)) {
        throw new Error(`Observation collision ${id}`);
      } else if (existing.owner !== asset && existing.owner !== "global") {
        const home = shards.get(existing.owner)!;
        home[table] = rowsOf(home, table).filter((item) => item !== existing.item);
        const shared = rowsOf(shards.get("global")!, table);
        if (shared.some((item) => item._order === existing.item._order)) existing.item._order = order++;
        shared.push(existing.item);
      }
      return id;
    });
    delete row[field];
  }
}

export function planEvidenceUpsert(collection: Collection, input: unknown, root = V9_ROOT) {
  const row = z.record(z.string(), z.unknown()).parse(input);
  if ("_order" in row || "retired" in row) throw new Error("Order and retirement are not upsert fields");
  const asset = collection === "negativeReviews" && row.assetId === undefined
    ? "global" : z.string().refine(isCanonicalStablecoinId).parse(row.assetId);
  if (asset === "global" && row.assetId !== undefined) throw new Error("Reserved asset name global");
  const name = collections[collection];
  const shards = loadShards(name, root);
  compileRegistry(name, shards);
  const original = new Map([...shards].map(([key, shard]) => [key, JSON.stringify(shard)]));
  if (!shards.has(asset)) shards.set(asset, emptyShard(name));
  const rows = rowsOf(shards.get(asset)!, collection);
  const key = identity(collection, row);
  const index = rows.findIndex((item) => !item.retired && identity(collection, item) === key);
  const previous = rows[index];
  if (collection === "entries") row.id ??= previous?.id ?? evidenceKey("gap", key);
  if (collection === "negativeReviews" && previous) {
    if (previous.reviewId !== row.reviewId) throw new Error("Preserve the existing reviewId for a scope replacement");
    const disclosed = z.array(z.object({ incidentKey: z.string() }));
    const keys = new Set(disclosed.parse(row.providerIncidents ?? []).map((item) => item.incidentKey));
    if (disclosed.parse(previous.providerIncidents ?? []).some((item) => !keys.has(item.incidentKey))) {
      throw new Error("Provider renewal would drop a disclosed incident");
    }
  }
  if (collection === "entries" || collection === "negativeReviews") bindObservations(shards, asset, row);
  const updated = { _order: previous?._order ?? nextOrder(shards, collection), ...row };
  if (previous && stableJsonStringifyV1(previous) === stableJsonStringifyV1(updated)) {
    return { asset, key, action: "unchanged", writes: [] };
  }
  if (previous) rows[index] = updated;
  else rows.push(updated);

  // Retire only replaced references that no other row (including retired or
  // provider reviews) still uses. Never mutate an observation in place.
  if (previous && (collection === "entries" || collection === "negativeReviews")) {
    for (const [field, table] of Object.entries(TABLES)) {
      const ref = field + "Refs";
      const unused = new Set(z.array(z.string()).parse(previous[ref] ?? []));
      for (const shard of shards.values()) {
        for (const item of rowsOf(shard, collection)) {
          if (Array.isArray(item[ref])) for (const id of item[ref]) unused.delete(id);
        }
      }
      for (const shard of shards.values()) shard[table] = rowsOf(shard, table).filter((item) => !unused.has(String(item.id)));
    }
  }
  compileRegistry(name, shards);
  const writes = [...shards].filter(([id, shard]) => JSON.stringify(shard) !== original.get(id))
    .map(([id, shard]) => ({ path: join(root, name, id + ".json"), contents: JSON.stringify(shard, null, 2) + "\n" }));
  return { asset, key, action: !writes.length ? "unchanged" : previous ? "replace" : "insert", writes };
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: {
      collection: { type: "string" }, input: { type: "string" }, json: { type: "boolean" },
      "dry-run": { type: "boolean" }, apply: { type: "boolean" },
    },
    conflicts: [["dry-run", "apply"]],
  });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const collection = z.enum(["entries", "negativeReviews", "incidents", "overlays"]).parse(values.collection);
  const input = JSON.parse(readFileSync(requireCliString(values.input, "--input"), "utf8"));
  const { writes, ...plan } = planEvidenceUpsert(collection, input);
  if (values.apply) for (const file of writes) atomicWriteFileSync(file.path, file.contents);
  const report = { ...plan, applied: values.apply === true, files: writes.map((file) => file.path) };
  console.log(values.json ? JSON.stringify(report) :
    `${report.applied ? "Applied" : "Dry run"}: ${report.action} ${report.asset} (${writes.length} files)`);
}, { label: "v9:evidence", usage: USAGE });
