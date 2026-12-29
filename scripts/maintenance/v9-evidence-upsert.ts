import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { isCanonicalStablecoinId } from "@shared/lib/stablecoin-id";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import {
  V9AttributedNegativeIncidentReviewSchema, V9IncidentReviewRetirementSchema,
  V9ProviderIncidentReviewSchema, V9ReviewedIncidentSchema,
} from "@shared/types/safety-score-v9-incidents";
import { ReserveBoundedFactSchema } from "@shared/types/reserve-bounded-facts";
import { SafetyScoreV9ReviewedTransferFactSchema } from "@shared/types/safety-score-v9-transfer-overlays";
import { SafetyScoreV9MechanismReviewOverlaySchema } from "@shared/types/safety-score-v9-mechanism-overlays";
import { V9EvidenceGapClassificationSchema, V9EvidenceCauseScopeSchema, v9EvidenceCauseScopeKey } from "@shared/types/safety-score-v9-causes";
import { atomicWriteFileSync } from "../lib/atomic-artifact-write.mts";
import { assertCliUsage, parseStrictCliArgs, requireCliString, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import {
  compileRegistry, emptyShard, evidenceKey, loadShards, rowsOf, sortRowsByNaturalKey, TABLES, V9_ROOT,
  type Registry, type Row, type Shards,
} from "../build-data/build-safety-score-v9-sharded-registries";

const collections = {
  entries: "evidence-gap-classifications",
  incidents: "incident-reviews",
  negativeReviews: "incident-reviews",
  overlays: "mechanism-review-overlays",
  reviews: "transfer-review-overlays",
  facts: "reserve-bound-facts",
} as const satisfies Record<string, Registry>;
type Collection = keyof typeof collections;
const USAGE = `Usage: npm run v9:evidence -- --collection entries|incidents|negativeReviews|overlays|reviews|facts
  (--input <row.json> | --batch <rows.json>) [--dry-run | --apply [--rebuild]] [--json]
  Or: --retire <reviewId> --input <retirement.json> [--apply [--rebuild]] [--json]
  Or: show <coin> [--json] (agent:query coin <coin> --section v9)
Supply expanded rows with inline evidence. Batches are ordered, nonempty JSON arrays.
Use { assetId, fact } for reserve facts. Gap IDs are optional. Retirement needs reviewedAt, reviewer and reason.
Dry-run is the default. Rebuild refreshes only the evaluation build and its dependencies.`;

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
    case "facts":
      return z.string().min(1).parse(row.factKey);
    case "reviews":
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
    const occurrences = new Map<string, number>();
    const values = z.array(z.unknown()).parse(row[field]);
    row[ref] = values.map((value) => {
      const base = evidenceKey(field === "sources" ? "source" : "surface", value);
      const occurrence = (occurrences.get(base) ?? 0) + 1;
      occurrences.set(base, occurrence);
      const id = occurrence === 1 ? base : `${base}:${occurrence}`;
      const existing = known.get(id);
      if (!existing) {
        const assetRows = rowsOf(shards.get(asset)!, table);
        const item: Row = { id, value };
        assetRows.push(item);
        sortRowsByNaturalKey(table, assetRows);
        known.set(id, { owner: asset, item });
      } else if (stableJsonStringifyV1(existing.item.value) !== stableJsonStringifyV1(value)) {
        throw new Error(`Observation collision ${id}`);
      } else if (existing.owner !== asset && existing.owner !== "global") {
        const home = shards.get(existing.owner)!;
        home[table] = rowsOf(home, table).filter((item) => item !== existing.item);
        const shared = rowsOf(shards.get("global")!, table);
        shared.push(existing.item);
        sortRowsByNaturalKey(table, shared);
        known.set(id, { owner: "global", item: existing.item });
      }
      return id;
    });
    delete row[field];
  }
}

function upsert(shards: Shards, collection: Collection, input: unknown) {
  const envelope = z.record(z.string(), z.unknown()).parse(input);
  // A fact's nested assetId can identify a holding, distinct from the reviewed coin.
  const row = collection === "facts"
    ? z.strictObject({ assetId: z.string(), fact: z.record(z.string(), z.unknown()) }).parse(input).fact
    : envelope;
  if ("_order" in row || "retired" in row) throw new Error("Order and retirement are not upsert fields");
  const asset = collection === "negativeReviews" && envelope.assetId === undefined
    ? "global" : z.string().refine(isCanonicalStablecoinId).parse(envelope.assetId);
  if (asset === "global" && envelope.assetId !== undefined) throw new Error("Reserved asset name global");
  const name = collections[collection];
  if (!shards.has(asset)) shards.set(asset, collection === "facts" ? { assetId: asset, facts: [] } : emptyShard(name));
  const rows = rowsOf(shards.get(asset)!, collection);
  const key = identity(collection, row);
  const index = rows.findIndex((item) => !item.retired && identity(collection, item) === key);
  const previous = rows[index];
  if (collection === "entries") row.id ??= previous?.id ?? evidenceKey("gap", key);
  // Check even an intermediate row superseded by a later operation.
  const schema = {
    entries: V9EvidenceGapClassificationSchema,
    incidents: V9ReviewedIncidentSchema,
    negativeReviews: asset === "global" ? V9ProviderIncidentReviewSchema : V9AttributedNegativeIncidentReviewSchema,
    overlays: SafetyScoreV9MechanismReviewOverlaySchema,
    reviews: SafetyScoreV9ReviewedTransferFactSchema,
    facts: ReserveBoundedFactSchema,
  }[collection];
  schema.parse(row);
  if (collection === "negativeReviews") {
    const disclosed = z.array(z.object({ incidentKey: z.string() }));
    const keys = new Set(disclosed.parse(row.providerIncidents ?? []).map((item) => item.incidentKey));
    if (previous && previous.reviewId !== row.reviewId) {
      throw new Error("Preserve the existing reviewId for a scope replacement");
    }
    const matchingPrior = rows.filter((item) => identity(collection, item) === key);
    for (const prior of matchingPrior) {
      if (disclosed.parse(prior.providerIncidents ?? []).some((item) => !keys.has(item.incidentKey))) {
        throw new Error("Provider renewal would drop a disclosed incident");
      }
    }
  }
  if (collection === "entries" || collection === "negativeReviews") bindObservations(shards, asset, row);
  const updated = { ...row };
  if (previous && stableJsonStringifyV1(previous) === stableJsonStringifyV1(updated)) {
    return { asset, key, action: "unchanged" };
  }
  if (previous) rows[index] = updated;
  else rows.push(updated);
  if (collection !== "facts") sortRowsByNaturalKey(collection, rows);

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
  return { asset, key, action: previous ? "replace" : "insert" };
}

function retire(shards: Shards, reviewId: string, input: unknown) {
  const retirement = V9IncidentReviewRetirementSchema.parse(input);
  for (const [asset, shard] of shards) {
    const review = rowsOf(shard, "negativeReviews").find((row) => row.reviewId === reviewId);
    if (!review) continue;
    if (review.retired) throw new Error(`Already retired: ${reviewId}`);
    review.retired = retirement;
    return { asset, key: reviewId, action: "retire" };
  }
  throw new Error(`Unknown reviewId: ${reviewId}`);
}

function snapshot(directory: string) {
  const digest = createHash("sha256");
  const files = new Map<string, string>();
  for (const file of readdirSync(directory).sort()) {
    const path = join(directory, file);
    const bytes = readFileSync(path, "utf8");
    files.set(path, bytes);
    digest.update(JSON.stringify([file, bytes]));
  }
  return { files, hash: digest.digest("hex") };
}

interface EvidenceBatchJournalEntry {
  path: string;
  existed: boolean;
  original: string | null;
  originalSha256: string | null;
  proposedSha256: string;
}

interface EvidenceBatchJournal {
  pid: number;
  startedAt: string;
  entries: EvidenceBatchJournalEntry[];
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Only ESRCH establishes process death; any other error (EPERM, ERR_INVALID_ARG_TYPE, etc.) fails closed.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function withEvidenceRegistryLock<T>(name: Registry, root: string, fn: () => T): T {
  const lockPath = join(root, "." + name + ".lock");
  const guardDir = join(root, "." + name + ".lock-guard");
  const payload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });

  const publishLockAtomically = (): boolean => {
    const tmpPath = join(root, `.${name}.lock.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`);
    writeFileSync(tmpPath, payload, { flag: "wx" });
    try {
      linkSync(tmpPath, lockPath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    } finally {
      rmSync(tmpPath, { force: true });
    }
  };

  // Serialize ALL lock acquisitions and stale-lock reclamations through one atomic guard directory
  // so no writer can link a fresh lock while a reclaimer inspects and removes an expired lock (no ABA race).
  try {
    mkdirSync(guardDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(
        `Evidence batch lock for ${name} is actively contended (${guardDir}). `
        + `If a previous writer crashed during lock acquisition, verify no v9:evidence process is running and remove ${guardDir} before retrying.`,
      );
    }
    throw error;
  }

  try {
    if (!publishLockAtomically()) {
      if (!existsSync(lockPath)) {
        throw new Error(`Evidence batch lock for ${name} is indeterminate; retry`);
      }
      let ownerPid: unknown;
      try {
        const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown };
        ownerPid = parsed.pid;
      } catch {
        throw new Error(`Evidence batch lock for ${name} has unreadable ownership metadata; refusing unsafe takeover`);
      }
      if (typeof ownerPid !== "number" || !Number.isInteger(ownerPid) || ownerPid <= 0 || ownerPid > 0x7fffffff) {
        throw new Error(`Evidence batch lock for ${name} has indeterminate PID ownership; refusing unsafe takeover`);
      }
      if (ownerPid === process.pid || isPidAlive(ownerPid)) {
        throw new Error(`Evidence batch lock for ${name} is actively held by PID ${ownerPid}`);
      }
      unlinkSync(lockPath);
      if (!publishLockAtomically()) {
        throw new Error(`Evidence batch lock for ${name} was acquired by another writer during takeover`);
      }
    }
  } finally {
    rmSync(guardDir, { recursive: true, force: true });
  }

  try {
    return fn();
  } finally {
    rmSync(lockPath, { force: true });
  }
}

function recoverInterruptedEvidenceBatchUnlocked(name: Registry, root: string): boolean {
  const staging = join(root, "." + name + ".staging");
  const journalPath = join(root, "." + name + ".journal.json");
  if (!existsSync(staging) && !existsSync(journalPath)) return false;

  if (existsSync(journalPath)) {
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as EvidenceBatchJournal;
    if (!Array.isArray(journal.entries)) {
      throw new Error(`Corrupt evidence batch journal for ${name}; refusing unsafe recovery`);
    }
    // Preflight EVERY planned target before modifying any file so unrelated edits are never overwritten.
    const toRestore: EvidenceBatchJournalEntry[] = [];
    for (const entry of journal.entries) {
      if (typeof entry.proposedSha256 !== "string" || entry.proposedSha256.length === 0) {
        throw new Error(`Evidence batch journal for ${name} lacks proposedSha256 for ${entry.path}; refusing unsafe rollback`);
      }
      const present = existsSync(entry.path);
      if (!present) {
        if (!entry.existed) continue;
        throw new Error(`Refusing rollback for ${entry.path}: expected original or staged bytes, but file is missing`);
      }
      const currentHash = sha256Text(readFileSync(entry.path, "utf8"));
      if (entry.existed && entry.originalSha256 !== null && currentHash === entry.originalSha256) {
        continue;
      }
      if (currentHash === entry.proposedSha256) {
        toRestore.push(entry);
        continue;
      }
      throw new Error(`Refusing rollback for ${entry.path}: file bytes do not match journal original or proposed hash`);
    }

    for (const entry of [...toRestore].reverse()) {
      if (!entry.existed) {
        rmSync(entry.path, { force: true });
      } else if (entry.original !== null) {
        atomicWriteFileSync(entry.path, entry.original);
      }
    }
    rmSync(journalPath, { force: true });
  }
  rmSync(staging, { recursive: true, force: true });
  return true;
}

export function recoverInterruptedEvidenceBatch(collection: Collection, root = V9_ROOT): boolean {
  const name = collections[collection];
  return withEvidenceRegistryLock(name, root, () => recoverInterruptedEvidenceBatchUnlocked(name, root));
}

export function planEvidenceBatch(collection: Collection, inputs: unknown[], root = V9_ROOT, retireId?: string) {
  if (!inputs.length) throw new Error("Empty evidence batch");
  if (retireId !== undefined && (collection !== "negativeReviews" || inputs.length !== 1)) {
    throw new Error("Retire one negative review at a time");
  }
  const name = collections[collection];
  const staging = join(root, "." + name + ".staging");
  const journalPath = join(root, "." + name + ".journal.json");
  // Keep planning strictly read-only: refuse to plan over an interrupted batch until explicit recovery.
  if (existsSync(staging) || existsSync(journalPath)) {
    throw new Error(`Interrupted evidence batch detected for ${name}; recover explicitly with --apply before replanning`);
  }
  const directory = join(root, name);
  const original = snapshot(directory);
  const shards = loadShards(name, root);
  compileRegistry(name, shards);
  const before = new Map([...shards].map(([id, shard]) => [id, JSON.stringify(shard)]));
  const changes = inputs.map((input, index) => {
    try {
      return retireId === undefined ? upsert(shards, collection, input) : retire(shards, retireId, input);
    } catch (cause) {
      if (inputs.length === 1) throw cause;
      throw new Error(`Batch row ${index + 1}: ${cause}`, { cause });
    }
  });
  compileRegistry(name, shards);
  const writes = [...shards].filter(([id, shard]) => JSON.stringify(shard) !== before.get(id))
    .map(([id, shard]) => ({ path: join(directory, id + ".json"), contents: JSON.stringify(shard, null, 2) + "\n" }));

  function apply() {
    if (!writes.length) return;
    withEvidenceRegistryLock(name, root, () => {
      if (existsSync(staging) || existsSync(journalPath)) {
        throw new Error(`Interrupted evidence batch detected for ${name}; recover before applying`);
      }
      mkdirSync(staging);
      const published: string[] = [];
      let journalWritten = false;
      try {
        const staged = writes.map(({ contents }, index) => {
          const path = join(staging, String(index));
          writeFileSync(path, contents, { flag: "wx" });
          return path;
        });
        if (snapshot(directory).hash !== original.hash) throw new Error(`Stale plan: ${name} changed. Replan before applying.`);
        const journal: EvidenceBatchJournal = {
          pid: process.pid,
          startedAt: new Date().toISOString(),
          entries: writes.map(({ path, contents }) => {
            const orig = original.files.get(path) ?? null;
            return {
              path,
              existed: orig !== null,
              original: orig,
              originalSha256: orig !== null ? sha256Text(orig) : null,
              proposedSha256: sha256Text(contents),
            };
          }),
        };
        atomicWriteFileSync(journalPath, JSON.stringify(journal));
        journalWritten = true;
        for (const [index, file] of writes.entries()) {
          renameSync(staged[index]!, file.path);
          published.push(file.path);
        }
        rmSync(journalPath, { force: true });
        journalWritten = false;
      } catch (error) {
        for (const path of published.reverse()) {
          const prior = original.files.get(path);
          if (prior === undefined) rmSync(path, { force: true });
          else atomicWriteFileSync(path, prior);
        }
        if (journalWritten) rmSync(journalPath, { force: true });
        throw error;
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
    });
  }
  return { changes, writes, apply };
}

export function planEvidenceUpsert(collection: Collection, input: unknown, root = V9_ROOT) {
  const { changes, writes } = planEvidenceBatch(collection, [input], root);
  return { ...changes[0]!, writes };
}

runDirectCli(import.meta.url, () => {
  const argv = process.argv.slice(2);
  if (argv[0] === "show") {
    const { values, positionals } = parseStrictCliArgs(argv.slice(1), {
      allowPositionals: true, options: { json: { type: "boolean" } },
    });
    if (writeCliHelpIfRequested(values, USAGE)) return;
    const coin = positionals[0];
    assertCliUsage(positionals.length === 1 && coin && isCanonicalStablecoinId(coin), "Expected show <coin>");
    const query = join(import.meta.dirname, "agent-query.ts");
    if (!existsSync(query)) throw new Error("Evidence lookup requires agent:query in this checkout");
    execFileSync(process.execPath, ["--import", "tsx", query,
      "coin", coin, "--section", "v9", ...(values.json ? ["--json"] : [])], { stdio: "inherit" });
    return;
  }
  const { values } = parseStrictCliArgs(argv, {
    options: {
      collection: { type: "string" }, input: { type: "string" }, batch: { type: "string" },
      retire: { type: "string" }, json: { type: "boolean" }, rebuild: { type: "boolean" },
      "dry-run": { type: "boolean" }, apply: { type: "boolean" },
    },
    conflicts: [["dry-run", "apply"], ["batch", "input"], ["batch", "retire"]],
  });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  assertCliUsage(!values.rebuild || values.apply, "--rebuild requires --apply");
  const retireId = typeof values.retire === "string" ? values.retire : undefined;
  const collection = values.collection ?? (retireId ? "negativeReviews" : undefined);
  assertCliUsage(typeof collection === "string" && Object.hasOwn(collections, collection), "Invalid --collection");
  assertCliUsage(!retireId || collection === "negativeReviews", "--retire requires negativeReviews");
  const file = requireCliString(values.input ?? values.batch, "--input or --batch");
  const input = JSON.parse(readFileSync(file, "utf8"));
  const rows = values.batch ? z.array(z.unknown()).min(1).parse(input) : [input];
  const recovered = values.apply === true ? recoverInterruptedEvidenceBatch(collection as Collection, V9_ROOT) : false;
  const { changes, writes, apply } = planEvidenceBatch(collection as Collection, rows, V9_ROOT, retireId);
  if (values.apply) apply();
  if (values.rebuild) {
    try {
      execFileSync("npm", ["run", "--silent", "generate:safety-score-v9-evaluation-build"], {
        stdio: ["ignore", 2, 2],
      });
    } catch (cause) {
      throw new Error("Shards applied. Rebuild failed. Retry npm run generate:safety-score-v9-evaluation-build", { cause });
    }
  }
  const report = { ...(values.batch ? { changes } : changes[0]), applied: values.apply === true,
    ...(recovered ? { recovered: true } : {}),
    rebuilt: values.rebuild === true, files: writes.map((file) => file.path) };
  console.log(values.json ? JSON.stringify(report) :
    `${report.applied ? "Applied" : "Dry run"}: ${changes.map(({ action, asset }) => action + " " + asset).join(", ")} (${writes.length} files)`);
}, { label: "v9:evidence", usage: USAGE });
