import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { COLLATERAL_QUALITY_LABELS, CUSTODY_MODEL_LABELS, SAFETY_SCORE_GAP_CAUSE_LABELS } from "@shared/lib/classification";
import { isRecord } from "@shared/lib/type-guards";
import { deriveEffectiveDependencies } from "@shared/lib/dependency-derivation";
import { MethodologyContentSchema } from "@shared/types/editorial-content";
import { ReserveSliceSchema, type ReserveSlice } from "@shared/types/reserves";
import { StablecoinMetaStructuralSchema } from "@shared/types/stablecoin-meta-schemas";
import {
  CliUsageError, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested, writeFileResolved,
} from "../lib/cli-args.mjs";
import { PER_COIN_SOURCE_DIR, STABLECOIN_DATA_DIR, STABLECOIN_DOMAIN_SOURCE_DIR } from "../lib/stablecoin-catalog-sources";

const USAGE = `Usage: npm run curation:impact -- [options]

  --base <ref>          Compare from this commit (default origin/main or main)
  --head <ref>          Compare to this commit
  --working-tree        Include staged, unstaged and untracked sources (default)
  --before <path>       Baseline Safety Score replay JSON (requires --after)
  --after <path>        Candidate Safety Score replay JSON (requires --before)
  --strict              Require both replays and exact agreement with new or changed
                        Safety Score changelog movers (use absent for a missing card,
                        pipeline-gap for an unavailable grade)
  --preview-base <url>  Local preview root (default http://127.0.0.1:4173)
  --format <format>     markdown (default) or json
  --json                Shorthand for --format json
  --out <path>          Write the brief here instead of stdout
  -h, --help            Show this help`;

const SAFETY = "shared/data/safety-score-v9";
const CHANGELOG = "shared/data/methodology-changelogs/safety-score";
const ROOTS = [STABLECOIN_DATA_DIR, SAFETY, CHANGELOG];
const COIN_FILE = /^shared\/data\/stablecoins\/(?:coins|domains\/(?:reserves|mint-authority|mint-authority-proofs|compliance|risk-review))\/([^/]+)\.json$/;
const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" });
const paths = (...args: string[]) => git(...args, "-z", "--", ...ROOTS).split("\0").filter(Boolean);

function commit(ref: string): string {
  const result = spawnSync("git", ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new CliUsageError(`Unknown Git revision: ${ref}`);
  return result.stdout.trim();
}

const GLOBAL_SHARD_FILE = /^shared\/data\/safety-score-v9\/(incident-reviews|evidence-gap-classifications|mechanism-review-overlays|transfer-review-overlays|reserve-bound-facts)\/global\.json$/;
const DUAL_FORMAT_V9_FILE = /^shared\/data\/safety-score-v9\/(transfer-review-overlays|reserve-bound-facts)(?:-v1\.json|\/[^/]+\.json)$/;
type DualFormatV9Family = "transfer-review-overlays" | "reserve-bound-facts";

// Read historical JSON as data. Batch the base coins and reserve sidecars so
// reverse dependency lookup includes unchanged coins without a Git process per file.
// When a V9 global.json shard changes, also include its sibling per-coin shards
// so shared observation edits reverse-index to every referencing coin.
// When a dual-format V9 family (transfer-review-overlays / reserve-bound-facts)
// changes, include both its sharded directory and legacy -v1.json monolith so
// cross-format migrations compare exact normalized per-owner records.
function snapshot(ref: string | null, changed: Set<string>) {
  const files = ref ? paths("ls-tree", "-r", "--name-only", ref)
    : paths("ls-files", "--cached", "--others", "--exclude-standard");
  const changedIds = new Set([...changed].flatMap((path) => COIN_FILE.exec(path)?.slice(1) ?? []));
  const changedGlobalFamilies = new Set(
    [...changed].flatMap((path) => GLOBAL_SHARD_FILE.exec(path)?.slice(1) ?? []),
  );
  const changedDualFamilies = new Set(
    [...changed].flatMap((path) => DUAL_FORMAT_V9_FILE.exec(path)?.slice(1) ?? []),
  );
  const selected = [...new Set(files)].filter((path) => {
    if (!path.endsWith(".json")) return false;
    if (changed.has(path) || changedIds.has(COIN_FILE.exec(path)?.[1] ?? "")) return true;
    if (path.startsWith(`${PER_COIN_SOURCE_DIR}/`) || path.startsWith(`${STABLECOIN_DOMAIN_SOURCE_DIR}/reserves/`)) return true;
    for (const family of changedGlobalFamilies) {
      if (path.startsWith(`${SAFETY}/${family}/`)) return true;
    }
    for (const family of changedDualFamilies) {
      if (path === `${SAFETY}/${family}-v1.json` || path.startsWith(`${SAFETY}/${family}/`)) return true;
    }
    return false;
  });
  const data = new Map<string, unknown>();
  if (!ref) {
    for (const path of selected) {
      try {
        data.set(path, JSON.parse(readFileSync(path, "utf8")));
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT" && changed.has(path))) throw error;
      }
    }
    return data;
  }
  const blobs = execFileSync("git", ["cat-file", "--batch", "-z"], {
    input: selected.map((path) => `${ref}:${path}\0`).join(""), maxBuffer: 128 * 1024 * 1024,
  });
  let offset = 0;
  for (const path of selected) {
    const end = blobs.indexOf(10, offset);
    const header = blobs.toString("utf8", offset, end).match(/^\w+ blob (\d+)$/);
    if (!header) throw new Error(`Cannot read ${ref}:${path}`);
    offset = end + 1 + Number(header[1]);
    data.set(path, JSON.parse(blobs.toString("utf8", end + 1, offset)));
    offset++;
  }
  return data;
}

type Snapshot = Map<string, unknown>;
const Coin = StablecoinMetaStructuralSchema.pick({ id: true, symbol: true, variantOf: true, dependencies: true })
  .extend({ reserves: z.array(ReserveSliceSchema).optional() }).loose();
type Coin = z.infer<typeof Coin>;

function catalog(snapshot: Snapshot) {
  const merged = new Map<string, Record<string, unknown>>();
  for (const [path, value] of snapshot) {
    const id = COIN_FILE.exec(path)?.[1];
    if (!id) continue;
    const part = z.object({ id: z.literal(id) }).loose().parse(value);
    const coin = merged.get(id) ?? {};
    const isMintDomain = path.startsWith(`${STABLECOIN_DOMAIN_SOURCE_DIR}/mint-authority/`)
      || path.startsWith(`${STABLECOIN_DOMAIN_SOURCE_DIR}/mint-authority-proofs/`);
    const next: Record<string, unknown> = { ...coin };
    for (const [field, fieldValue] of Object.entries(part)) {
      if (field === "id") {
        next.id = fieldValue;
        continue;
      }
      if (isMintDomain && field === "mintAuthorityProofs") continue;
      if (isMintDomain && field === "mintAuthority" && Object.hasOwn(next, "mintAuthority")) {
        if (!isRecord(next.mintAuthority) || !isRecord(fieldValue)) {
          throw new Error(`Invalid mintAuthority join in ${path}`);
        }
        for (const subKey of Object.keys(fieldValue)) {
          if (Object.hasOwn(next.mintAuthority, subKey)) {
            throw new Error(`Duplicate mintAuthority.${subKey} in ${path}`);
          }
        }
        next.mintAuthority = { ...next.mintAuthority, ...fieldValue };
        continue;
      }
      if (Object.hasOwn(next, field)) throw new Error(`Duplicate ${field} in ${path}`);
      next[field] = fieldValue;
    }
    merged.set(id, next);
  }
  const coins = new Map<string, Coin>();
  const dependents = new Map<string, string[]>();
  for (const [id, raw] of merged) {
    const coin = Coin.parse(raw);
    coins.set(id, coin);
    for (const upstream of deriveEffectiveDependencies(coin)) {
      const ids = dependents.get(upstream.id) ?? [];
      ids.push(id);
      dependents.set(upstream.id, ids);
    }
  }
  return { coins, dependents };
}

const labels: Record<string, string> = {
  backing: "Reserve Backing", peg: "Peg Stability", liquidity: "Exit & Liquidity", exit: "Exit & Liquidity",
  control: "Governance & Mint Control", resilience: "Protocol & Dependency Resilience",
  custodyModel: "Custody model", custodyProfile: "Custody", collateralQuality: "Collateral quality",
  attestorTier: "Attestor tier", proofOfReserves: "Proof of reserves", reserveReview: "Reserve review",
  params: "configuration", inputs: "data sources", depType: "dependency type",
  liveReservesConfig: "Live reserves", mintAuthority: "Mint authority", authorityPosture: "minting powers",
  blacklistabilityReview: "Blacklistability", reviewedStatus: "status", reviewedAt: "review date",
  bridgeRouteRisk: "Bridge risk", oracleRisk: "Oracle risk", genius: "GENIUS", mica: "MiCA",
  "unknown-credit-raises": "Higher scores on uncertain evidence", "cap-removal": "Score cap removed",
  "reserve-admission": "Reserve eligibility", "route-selection": "Exit route selection",
  "cause-classification": "Evidence classification", availability: "Rating availability", schema: "Evidence format",
};
function label(key: string) {
  return Object.hasOwn(labels, key) ? labels[key] : key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_]/g, " ").toLowerCase();
}
function display(value: unknown): string {
  if (value === undefined) return "not recorded";
  if (value === null) return "unavailable";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (Array.isArray(value)) {
    const items = value.map(display);
    return items.includes("updated") ? `${items.length} records` : items.join(", ") || "none";
  }
  if (isRecord(value)) return String(value.name ?? value.label ?? value.title ?? value.posture ?? value.tier ?? value.status ?? value.adapter ?? "updated");
  const text = String(value);
  return text.includes("-") && /^[a-z-]+$/.test(text) ? label(text) : text;
}
const signed = (n: number) => `${n > 0 ? "+" : ""}${n}`;
const union = <T>(a: Iterable<T>, b: Iterable<T>) => [...new Set([...a, ...b])].sort();
interface Change {
  domain: string;
  field: string;
  before?: unknown;
  after?: unknown;
  deltaPp?: number;
  summary: string;
}

function fields(domain: string, field: string, before: unknown, after: unknown): Change[] {
  if (isDeepStrictEqual(before, after)) return [];
  if (field === "Live reserves · configuration" || field === "Live reserves · data sources") {
    return [{ domain, field, before, after, summary: `${field} updated` }];
  }
  if ((isRecord(before) || before === undefined) && (isRecord(after) || after === undefined)) {
    const a = before ?? {}, b = after ?? {};
    return union(Object.keys(a), Object.keys(b)).flatMap((key) =>
      fields(domain, `${field} · ${label(key)}`, a[key], b[key]));
  }
  const lookup: Readonly<Record<string, string>> | undefined = field === "Custody model" ? CUSTODY_MODEL_LABELS
    : field === "Collateral quality" ? COLLATERAL_QUALITY_LABELS : undefined;
  const format = (value: unknown) => lookup && typeof value === "string" && Object.hasOwn(lookup, value)
    ? lookup[value] : display(value);
  const a = format(before), b = format(after);
  const detail = a === b ? "updated" : a.length + b.length <= 240 ? `${a} → ${b}`
    : field === "Mint authority · summary" ? `now ${b.split(/(?<=\.)\s/)[0]}` : "updated";
  return [{ domain, field, before, after, summary: `${field}: ${detail}` }];
}

function slices(rows: ReserveSlice[] = []) {
  const byKey = new Map<string, ReserveSlice>();
  for (const row of rows) {
    const key = row.sourceKey ?? row.name;
    if (byKey.has(key)) throw new Error(`Ambiguous reserve slice: ${key}`);
    byKey.set(key, row);
  }
  return byKey;
}

export function diffCoin(before?: Coin, after?: Coin): Change[] {
  const changes: Change[] = [];
  const domain = "Reserve slices";
  const left = slices(before?.reserves), right = slices(after?.reserves);
  for (const key of union(left.keys(), right.keys())) {
    const a = left.get(key), b = right.get(key);
    const field = (b ?? a)!.name;
    if (!a || !b) {
      const slice = (b ?? a)!;
      changes.push({ domain, field, before: a, after: b,
        summary: `${field}: ${b ? "added" : "removed"} (${slice.pct}%, ${display(slice.risk)} risk)` });
      continue;
    }
    if (a.pct !== b.pct) {
      const deltaPp = Number((b.pct - a.pct).toFixed(10));
      changes.push({ domain, field, before: a.pct, after: b.pct, deltaPp,
        summary: `${field}: ${a.pct}% → ${b.pct}% (${signed(deltaPp)}pp)` });
    }
    for (const k of union(Object.keys(a), Object.keys(b))) {
      if (k === "pct") continue;
      changes.push(...fields(domain, `${field} · ${k === "risk" ? "risk tier" : label(k)}`, Reflect.get(a, k), Reflect.get(b, k)));
    }
  }
  for (const key of union(Object.keys(before ?? {}), Object.keys(after ?? {}))) {
    if (key === "id" || key === "reserves") continue;
    const group = /^(reserveReview|liveReservesConfig)$/.test(key) ? domain
      : /^(custody|collateral|attestor|proofOfReserves)/.test(key) ? "Custody & collateral"
      : /^(mintAuthority|blacklist|bridge|oracle|genius|mica|governance)/.test(key) ? "Control, bridges, oracles & compliance"
      : "Asset profile";
    changes.push(...fields(group, label(key), before?.[key], after?.[key]));
  }
  return changes;
}

export function declarations(before: Snapshot, after: Snapshot) {
  const entries = (source: Snapshot) => [...source].flatMap(([path, value]) =>
    path.startsWith(`${CHANGELOG}/`) ? MethodologyContentSchema.parse(value) : []);
  const old = new Map(entries(before).map((entry) => [entry.version, entry.movers]));
  const grade = (value: string) => value === "pipeline-gap" ? null : value;
  return entries(after).flatMap(({ version, movers }) => (movers ?? [])
    .filter((mover) => !old.get(version)?.some((previous) => isDeepStrictEqual(previous, mover)))
    .map(({ assetId, fromGrade, toGrade, reason }) => ({
      id: assetId, from: grade(fromGrade), to: grade(toGrade), reason, workstream: `Safety Score ${version}`,
    })));
}

type Declaration = ReturnType<typeof declarations>[number];
interface Transition {
  id: string;
  gradeBefore: string | null;
  gradeAfter: string | null;
  declared: Declaration | null;
}
interface Movement extends Transition {
  scoreBefore: number | null;
  scoreAfter: number | null;
  pillarDeltas: Record<string, number | null>;
  capBefore: string | null;
  capAfter: string | null;
  capLimitBefore: number | null;
  capLimitAfter: number | null;
  categories: object;
  changes: { path: string; baseline: unknown; candidate: unknown }[];
}
interface Reconciliation {
  movers: Movement[];
  absentDeclarations: Declaration[];
  wrongDirections: Transition[];
  undeclaredFlips: Transition[];
  sameGradeMaterialChanges: { id: string }[];
  censusChanges: (Transition & { kind: string; explained: boolean })[];
  emptyProjections: string[];
  unchangedScoreIds: string[];
  reconciled: boolean;
}

function describeCause(value: unknown): string {
  if (Array.isArray(value)) return value.map(describeCause).join(", ") || "none";
  if (isRecord(value)) return describeCause(value.cause ?? value.code ?? value.reason ?? value.label);
  if (typeof value !== "string") return display(value);
  if (value === "D") return "confirmed adverse evidence";
  return Object.hasOwn(SAFETY_SCORE_GAP_CAUSE_LABELS, value)
    ? SAFETY_SCORE_GAP_CAUSE_LABELS[value as keyof typeof SAFETY_SCORE_GAP_CAUSE_LABELS] : label(value);
}

function describeMovement(mover: Movement) {
  const { gradeBefore, gradeAfter, scoreBefore, scoreAfter, capBefore, capAfter, capLimitBefore, capLimitAfter } = mover;
  const changes = new Set(Object.keys(mover.categories).map(label));
  for (const [key, delta] of Object.entries(mover.pillarDeltas)) {
    changes.add(`${label(key)} ${delta === null ? "availability changed" : signed(delta)}`);
  }
  const cap = (kind: string | null, limit: number | null) => kind ? `${label(kind)} (${limit ?? "unknown limit"})` : "none";
  if (capBefore !== capAfter || capLimitBefore !== capLimitAfter) {
    changes.add(`Score cap: ${cap(capBefore, capLimitBefore)} → ${cap(capAfter, capLimitAfter)}`);
  }
  for (const { path, baseline, candidate } of mover.changes) {
    const key = path.split(".").at(-1)!;
    if (/cause|reason/i.test(key)) {
      const a = describeCause(baseline), b = describeCause(candidate);
      changes.add(a === b ? "Evidence updated" : `${label(key)}: ${a} → ${b}`);
    }
  }
  if (!changes.size && scoreBefore === scoreAfter && gradeBefore === gradeAfter) {
    for (const { path } of mover.changes) changes.add(`${label(path.split(".")[1])} updated`);
  }
  return { gradeBefore, gradeAfter, scoreBefore, scoreAfter, capBefore, capAfter, capLimitBefore, capLimitAfter,
    observations: [...changes], declaredReason: mover.declared?.reason };
}

// Registry rows may be keyed by asset, contain an identity, or live in a
// per-asset measurement directory. Compare groups so row reordering is inert.
function registryGroups(value: unknown, ids: Set<string>, fallback: string) {
  const groups = new Map<string, unknown[]>();
  function visit(row: unknown, key: string) {
    if (Array.isArray(row)) {
      for (const child of row) visit(child, key);
      return;
    }
    let id = fallback;
    if (isRecord(row)) {
      const identity = isRecord(row.identity) ? row.identity : row;
      const asset = identity.assetId ?? row.assetId ?? row.coinId;
      if (typeof asset === "string") id = asset;
      else if (ids.has(key)) id = key;
      else {
        for (const [name, child] of Object.entries(row)) visit(child, name);
        return;
      }
    }
    const group = groups.get(id) ?? [];
    group.push({ key, row });
    groups.set(id, group);
  }
  if (value !== undefined) visit(value, "");
  return groups;
}

function collectCoveredAssetIds(record: unknown, out: Set<string>): void {
  if (!isRecord(record)) return;
  if (typeof record.assetId === "string") out.add(record.assetId);
  const scopes = [record, isRecord(record.scope) ? record.scope : null];
  for (const scope of scopes) {
    if (!scope) continue;
    if (typeof scope.assetId === "string") out.add(scope.assetId);
    if (Array.isArray(scope.assetIds)) {
      for (const assetId of scope.assetIds) {
        if (typeof assetId === "string") out.add(assetId);
      }
    }
    if (Array.isArray(scope.coveredRoutes)) {
      for (const route of scope.coveredRoutes) {
        if (isRecord(route) && typeof route.assetId === "string") out.add(route.assetId);
      }
    }
  }
}

function shardReferencesAnyObservationId(shardValue: unknown, targetIds: ReadonlySet<string>): boolean {
  if (targetIds.size === 0) return false;
  let found = false;
  const visit = (node: unknown) => {
    if (found) return;
    if (typeof node === "string") {
      if (targetIds.has(node)) found = true;
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (isRecord(node)) {
      for (const [key, child] of Object.entries(node)) {
        if (key === "sourceObservations" || key === "searchedSurfaceObservations") continue;
        visit(child);
      }
    }
  };
  visit(shardValue);
  return found;
}

function indexByKey(list: unknown): Map<string, unknown> {
  const map = new Map<string, unknown>();
  if (!Array.isArray(list)) return map;
  for (const [idx, item] of list.entries()) {
    if (isRecord(item)) {
      const key = item.reviewId ?? item.id ?? item.incidentId ?? item.overlayId;
      map.set(typeof key === "string" ? key : `idx:${idx}`, item);
    } else {
      map.set(`val:${JSON.stringify(item)}`, item);
    }
  }
  return map;
}

function reverseIndexGlobalShard(
  family: string,
  before: Snapshot,
  after: Snapshot,
  beforeVal: unknown,
  afterVal: unknown,
): { providerAffected: Set<string>; observationAffected: Set<string> } {
  const providerAffected = new Set<string>();
  const changedObsIds = new Set<string>();
  const left = isRecord(beforeVal) ? beforeVal : {};
  const right = isRecord(afterVal) ? afterVal : {};

  for (const key of ["entries", "incidents", "negativeReviews", "overlays"]) {
    const leftMap = indexByKey(left[key]);
    const rightMap = indexByKey(right[key]);
    for (const id of union(leftMap.keys(), rightMap.keys())) {
      const prev = leftMap.get(id);
      const next = rightMap.get(id);
      if (isDeepStrictEqual(prev, next)) continue;
      collectCoveredAssetIds(prev, providerAffected);
      collectCoveredAssetIds(next, providerAffected);
    }
  }

  for (const obsKey of ["sourceObservations", "searchedSurfaceObservations"]) {
    const leftMap = indexByKey(left[obsKey]);
    const rightMap = indexByKey(right[obsKey]);
    for (const id of union(leftMap.keys(), rightMap.keys())) {
      const prev = leftMap.get(id);
      const next = rightMap.get(id);
      if (isDeepStrictEqual(prev, next)) continue;
      if (isRecord(prev) && typeof prev.id === "string") changedObsIds.add(prev.id);
      if (isRecord(next) && typeof next.id === "string") changedObsIds.add(next.id);
    }
  }

  const observationAffected = new Set<string>();
  if (changedObsIds.size > 0) {
    // Also scan unchanged provider reviews inside global.json that reference changed shared observations.
    for (const side of [left, right]) {
      for (const key of ["entries", "incidents", "negativeReviews", "overlays"]) {
        const list = side[key];
        if (!Array.isArray(list)) continue;
        for (const row of list) {
          if (shardReferencesAnyObservationId(row, changedObsIds)) {
            collectCoveredAssetIds(row, observationAffected);
          }
        }
      }
    }
    const prefix = `${SAFETY}/${family}/`;
    for (const snap of [before, after]) {
      for (const [shardPath, shardVal] of snap.entries()) {
        if (!shardPath.startsWith(prefix) || shardPath.endsWith("/global.json") || !shardPath.endsWith(".json")) continue;
        const coinId = shardPath.slice(prefix.length, -".json".length);
        if (observationAffected.has(coinId)) continue;
        if (shardReferencesAnyObservationId(shardVal, changedObsIds)) {
          observationAffected.add(coinId);
        }
      }
    }
  }

  return { providerAffected, observationAffected };
}

function extractDualFormatV9State(
  family: DualFormatV9Family,
  snap: Snapshot,
): { owners: Map<string, unknown>; note: unknown } {
  const owners = new Map<string, unknown>();
  const prefix = `${SAFETY}/${family}/`;
  const globalPath = `${prefix}global.json`;
  const monolithPath = `${SAFETY}/${family}-v1.json`;
  const shardPaths = [...snap.keys()].filter((p) => p.startsWith(prefix) && p.endsWith(".json")).sort();
  if (shardPaths.length > 0) {
    const globalData = snap.get(globalPath);
    const note = isRecord(globalData) ? globalData.note : undefined;
    for (const p of shardPaths) {
      if (p === globalPath) continue;
      const assetId = p.slice(prefix.length, -".json".length);
      const val = snap.get(p);
      if (family === "transfer-review-overlays") {
        owners.set(assetId, isRecord(val) && Array.isArray(val.reviews) ? { reviews: val.reviews } : val);
      } else {
        owners.set(assetId, isRecord(val) && Array.isArray(val.facts)
          ? {
            ...(Object.hasOwn(val, "assetId") ? { assetId: val.assetId } : {}),
            ...(val.maturityPresentation !== undefined ? { maturityPresentation: val.maturityPresentation } : {}),
            facts: val.facts,
          }
          : val);
      }
    }
    return { owners, note };
  }
  const monolith = snap.get(monolithPath);
  if (!isRecord(monolith)) return { owners, note: undefined };
  const note = monolith.note;
  if (family === "transfer-review-overlays") {
    if (Array.isArray(monolith.reviews)) {
      const grouped = new Map<string, unknown[]>();
      for (const row of monolith.reviews) {
        if (!isRecord(row) || typeof row.assetId !== "string") continue;
        const list = grouped.get(row.assetId) ?? [];
        list.push(row);
        grouped.set(row.assetId, list);
      }
      for (const [assetId, reviews] of grouped) owners.set(assetId, { reviews });
    }
    return { owners, note };
  }
  const assets = isRecord(monolith.assets) ? monolith.assets : {};
  const presentations = isRecord(monolith.maturityPresentations) ? monolith.maturityPresentations : {};
  for (const assetId of union(Object.keys(assets), Object.keys(presentations))) {
    const facts = assets[assetId];
    const maturityPresentation = presentations[assetId];
    owners.set(assetId, {
      assetId,
      ...(maturityPresentation !== undefined ? { maturityPresentation } : {}),
      ...(facts !== undefined ? { facts } : {}),
    });
  }
  return { owners, note };
}

export function buildImpact(
  before: Snapshot, after: Snapshot, changed: Set<string>, replay: Reconciliation | null,
  previewBase = "http://127.0.0.1:4173",
) {
  const base = catalog(before), head = catalog(after);
  const ids = new Set([...base.coins.keys(), ...head.coins.keys()]);
  const changes = new Map<string, Change[]>();
  const compared = new Set<string>();
  const comparedDualFamilies = new Set<DualFormatV9Family>();
  const registries = [];
  const sortedChanged = [...changed].sort();
  for (const path of sortedChanged) {
    const id = COIN_FILE.exec(path)?.[1];
    if (id) {
      if (compared.has(id)) continue;
      compared.add(id);
      const diff = diffCoin(base.coins.get(id), head.coins.get(id));
      if (diff.length) changes.set(id, [...diff, ...(changes.get(id) ?? [])]);
      continue;
    }
    const dualMatch = DUAL_FORMAT_V9_FILE.exec(path);
    if (dualMatch) {
      const family = dualMatch[1] as DualFormatV9Family;
      if (comparedDualFamilies.has(family)) continue;
      comparedDualFamilies.add(family);
      const leftState = extractDualFormatV9State(family, before);
      const rightState = extractDualFormatV9State(family, after);
      const affected = union(leftState.owners.keys(), rightState.owners.keys())
        .filter((assetId) => !isDeepStrictEqual(leftState.owners.get(assetId), rightState.owners.get(assetId)));
      const title = label(family);
      for (const assetId of affected) {
        const rows = changes.get(assetId) ?? [];
        const status = !leftState.owners.has(assetId) ? "added" : !rightState.owners.has(assetId) ? "removed" : "updated";
        rows.push({ domain: "Safety Score evidence", field: title, summary: `${title} ${status}` });
        changes.set(assetId, rows);
      }
      if (affected.length > 0 || !isDeepStrictEqual(leftState.note, rightState.note)) {
        const familyPaths = sortedChanged.filter((candidate) => DUAL_FORMAT_V9_FILE.exec(candidate)?.[1] === family);
        registries.push({
          path: familyPaths.length === 1 ? familyPaths[0]! : `${SAFETY}/${family}`,
          title,
          affected,
          sharedObservations: false,
        });
      }
      continue;
    }
    if (path.startsWith(`${CHANGELOG}/`) || (path.endsWith(".json") && isDeepStrictEqual(before.get(path), after.get(path)))) continue;
    const shard = /^shared\/data\/safety-score-v9\/(incident-reviews|evidence-gap-classifications|mechanism-review-overlays)\/([^/]+)\.json$/.exec(path);
    const title = label(shard?.[1] ?? path.split("/").at(-1)!.split(".")[0].replace(/-v\d+$/, ""));
    const owner = path.match(/\/mechanism-measurements\/([^/]+)\//)?.[1] ?? "";
    const a = before.get(path), b = after.get(path);
    if (shard && shard[2] === "global") {
      const { providerAffected, observationAffected } = reverseIndexGlobalShard(shard[1], before, after, a, b);
      const affected = union(providerAffected, observationAffected);
      for (const assetId of affected) {
        const rows = changes.get(assetId) ?? [];
        const hasProv = providerAffected.has(assetId);
        const hasObs = observationAffected.has(assetId);
        const qualifier = hasProv && hasObs
          ? "shared provider review & observations"
          : hasProv
            ? "shared provider review"
            : "shared observations";
        rows.push({ domain: "Safety Score evidence", field: title, summary: `${title} (${qualifier}) updated` });
        changes.set(assetId, rows);
      }
      registries.push({
        path,
        title,
        affected,
        sharedObservations: shard[1] !== "transfer-review-overlays" && shard[1] !== "reserve-bound-facts",
      });
      continue;
    }
    const groups = (snapshot: Snapshot) => {
      if (!shard) return registryGroups(snapshot.get(path), ids, owner);
      return !snapshot.has(path) ? new Map<string, unknown[]>() :
        new Map([[shard[2], [snapshot.get(path)]]]);
    };
    const left = groups(before), right = groups(after);
    const observationOnly = shard && ["entries", "incidents", "negativeReviews", "overlays", "reviews", "facts", "assetId", "maturityPresentation", "note"].every((key) =>
      isDeepStrictEqual(isRecord(a) ? a[key] ?? [] : [], isRecord(b) ? b[key] ?? [] : []));
    const shared = Boolean(observationOnly);
    const subject = shared ? `${title} (shared observations)` : title;
    const affected = union(left.keys(), right.keys()).filter((key) => key && !isDeepStrictEqual(left.get(key), right.get(key)));
    for (const assetId of affected) {
      const rows = changes.get(assetId) ?? [];
      const status = !left.has(assetId) ? "added" : !right.has(assetId) ? "removed" : "updated";
      rows.push({ domain: "Safety Score evidence", field: title, summary: `${subject} ${status}` });
      changes.set(assetId, rows);
    }
    registries.push({ path, title, affected, sharedObservations: shared });
  }
  const movements = new Map(replay?.movers.map((mover) => [mover.id, describeMovement(mover)]));
  const census = new Map(replay?.censusChanges.map((row) => [row.id, row]));
  const neutral = new Set(replay?.unchangedScoreIds);
  const coinLink = (id: string) => ({
    id, symbol: head.coins.get(id)?.symbol ?? base.coins.get(id)?.symbol ?? id,
    preview: `${previewBase}/stablecoin/${encodeURIComponent(id)}/`,
  });
  const assets = union(changes.keys(), [...movements.keys(), ...census.keys()]).map((id) => {
    const movement = movements.get(id);
    const comparable = census.has(id) || movement?.scoreBefore != null || movement?.scoreAfter != null;
    return {
      ...coinLink(id), changes: changes.get(id) ?? [], movement, census: census.get(id),
      scoreNeutral: neutral.has(id) ? true : comparable ? false : null,
      dependents: union(base.dependents.get(id) ?? [], head.dependents.get(id) ?? []).map(coinLink),
    };
  });
  const reconciliation = replay && {
    emptyProjections: replay.emptyProjections, reconciled: replay.reconciled, undeclaredFlips: replay.undeclaredFlips.map((m) => m.id),
    absentDeclarations: replay.absentDeclarations, wrongDirections: replay.wrongDirections,
    censusChanges: replay.censusChanges, sameGradeMaterialChanges: replay.sameGradeMaterialChanges,
  };
  return { assets, registries, reconciliation };
}

function rating(grade: string | null, score: number | null) {
  return grade === null ? "Rating unavailable" : grade === "NR" ? "Not rated" : `${grade} (${score})`;
}

export function renderMarkdown({ assets, registries, reconciliation }: ReturnType<typeof buildImpact>) {
  const lines = ["# Stablecoin curation impact", "", "## Score & grade movers", ""];
  const gradeName = (value?: string | null) => value === "NR" ? "Not rated" : value ?? "Rating unavailable";
  const link = (coin: { symbol: string; preview: string }) => `[${coin.symbol}](${coin.preview})`;
  if (!reconciliation) lines.push("No replays supplied. Score impact is unknown.");
  else {
    lines.push(reconciliation.reconciled ? "All grade and coverage changes match the declarations." : "**Reconciliation needs review.**");
    for (const side of reconciliation.emptyProjections) lines.push(`- 0 admitted cards in the ${side} projection`);
    for (const id of reconciliation.undeclaredFlips) lines.push(`- Undeclared grade change for ${id}`);
    for (const entry of reconciliation.absentDeclarations) lines.push(`- Expected change missing for ${entry.id} (${gradeName(entry.from)} → ${gradeName(entry.to)})`);
    for (const row of reconciliation.wrongDirections) lines.push(`- ${row.id} expected ${gradeName(row.declared?.from)} → ${gradeName(row.declared?.to)}, observed ${gradeName(row.gradeBefore)} → ${gradeName(row.gradeAfter)}`);
    for (const coin of assets) {
      const { movement: m, census } = coin;
      if (census && census.kind !== "nr-transition") {
        lines.push(`- ${link(coin)} ${census.kind} in replay${census.explained ? "" : " (unexplained)"}`);
      }
      if (!m || coin.scoreNeutral) continue;
      lines.push(`- ${link(coin)} ${rating(m.gradeBefore, m.scoreBefore)} → ${rating(m.gradeAfter, m.scoreAfter)}`);
      if (m.declaredReason) lines.push(`  - Declared reason: ${m.declaredReason}`);
      for (const detail of m.observations) lines.push(`  - ${detail}`);
    }
    lines.push("", "## Score-neutral changes", "");
    const unchanged = assets.filter((coin) => coin.scoreNeutral);
    if (!unchanged.length) lines.push("No changes with a confirmed unchanged score.");
    for (const coin of unchanged) {
      const details = [...new Set([...coin.changes.map((c) => c.domain), ...(coin.movement?.observations ?? [])])];
      lines.push(`- ${link(coin)} — ${details.join(", ")}`);
    }
  }
  lines.push("", "## Curation by asset", "");
  for (const coin of assets) {
    if (!coin.changes.length && !coin.dependents.length) continue;
    lines.push(`### ${link(coin)} (${coin.id})`, "");
    if (reconciliation && coin.scoreNeutral === null) lines.push("No comparable scores for this asset.");
    for (const domain of new Set(coin.changes.map((change) => change.domain))) {
      lines.push(`**${domain}**`);
      for (const change of coin.changes.filter((row) => row.domain === domain)) lines.push(`- ${change.summary.replace(/\s+/g, " ")}`);
      lines.push("");
    }
    if (coin.dependents.length) lines.push(`Direct dependents in either version: ${coin.dependents.map(link).join(", ")}`, "");
  }
  if (registries.length) {
    lines.push("## Other data and review records", "");
    for (const row of registries) lines.push(`- ${row.title}${row.sharedObservations ? " (shared observations)" : ""} changed${row.affected.length ? ` (${row.affected.length} assets)` : ""}`);
  }
  if (!assets.length && !registries.length) lines.push("No substantive curation changes found.");
  return `${lines.join("\n").trimEnd()}\n`;
}

async function main() {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    conflicts: [["head", "working-tree"], ["format", "json"]],
    options: {
      base: { type: "string" }, head: { type: "string" }, "working-tree": { type: "boolean" },
      before: { type: "string" }, after: { type: "string" }, "preview-base": { type: "string" },
      format: { type: "string" }, json: { type: "boolean" }, out: { type: "string" }, strict: { type: "boolean" },
    },
  });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const format = values.json ? "json" : values.format ?? "markdown";
  if (format !== "json" && format !== "markdown") throw new CliUsageError("--format must be markdown or json");
  if (!!values.before !== !!values.after || (values.strict && !values.before)) {
    throw new CliUsageError("Supply both --before and --after for replay comparison or --strict");
  }
  const preview = URL.parse(String(values["preview-base"] ?? "http://127.0.0.1:4173"));
  if (!preview || !["http:", "https:"].includes(preview.protocol) || preview.search || preview.hash || preview.username || preview.password) {
    throw new CliUsageError("--preview-base must be an HTTP(S) base URL");
  }
  const base = commit(String(values.base ?? (git("branch", "-r", "--list", "origin/main").trim() ? "origin/main" : "main")));
  const head = typeof values.head === "string" ? commit(values.head) : null;
  const changed = new Set(paths("diff", "--no-renames", "--name-only", base, ...(head ? [head] : [])));
  if (!head) for (const path of paths("ls-files", "--others", "--exclude-standard")) changed.add(path);
  const before = snapshot(base, changed), after = snapshot(head, changed);
  let replay: Reconciliation | null = null;
  if (typeof values.before === "string" && typeof values.after === "string") {
    // Full artifact validation depends on Worker-only types. Load the Worker
    // entrypoint only for replay runs, outside the root TypeScript program.
    const worker: {
      reconcileReplayArtifacts(a: unknown, b: unknown, manifest: { movers: Declaration[] }): Reconciliation;
    } = await import(new URL("../../worker/scripts/diff-safety-score-v9-movers.ts", import.meta.url).href);
    replay = worker.reconcileReplayArtifacts(
      JSON.parse(readFileSync(values.before, "utf8")), JSON.parse(readFileSync(values.after, "utf8")),
      { movers: declarations(before, after) },
    );
  }
  const report = { base, head: head ?? "working tree", ...buildImpact(before, after, changed, replay, preview.href.replace(/\/+$/, "")) };
  const output = format === "json" ? `${JSON.stringify(report, null, 2)}\n` : renderMarkdown(report);
  if (typeof values.out === "string") writeFileResolved(values.out, output);
  else process.stdout.write(output);
  if (values.strict && replay?.emptyProjections.length) throw new Error(`0 admitted cards in ${replay.emptyProjections.join(" and ")} projection`);
  if (values.strict && !report.reconciliation?.reconciled) throw new Error("Replay changes do not match Safety Score declarations");
}

runDirectCli(import.meta.url, main, { label: "curation:impact", usage: USAGE });
