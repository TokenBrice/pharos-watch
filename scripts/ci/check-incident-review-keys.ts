#!/usr/bin/env tsx
/**
 * Validate live reviews against authored controls, deployments and provider lanes.
 * Retired rows preserve provenance without claiming any current coverage.
 */
import { readMintAuthoritySidecar } from "../lib/stablecoin-catalog-sources";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { z } from "zod";
import { domainDigest } from "@shared/lib/safety-score-v9/primitives";
import {
  CanonicalKeySchema,
  CanonicalTextSchema,
} from "@shared/types/safety-schema-primitives";
import {
  V9AuthoredControlReviewScopeSchema,
  V9IncidentReviewRetirementSchema,
  V9ReviewedIncidentSchema,
  V9IssuerSurfaceIncidentReviewScopeSchema,
  V9NegativeIncidentReviewScopeSchema,
  V9ProviderIncidentDisclosureSchema,
  V9ProviderIncidentReviewScopeSchema,
  v9ProviderExposureIntersectsWindow,
} from "@shared/types/safety-score-v9-incidents";
import { normalizeDeploymentId } from "@shared/types/deployment-id";
import { compileBridgeControlKeys } from "../../worker/scripts/lib/bridge-control-keys.mjs";
import { isDirectRun } from "../lib/smoke-runtime.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

export const INCIDENT_REVIEWS_DIR = "shared/data/safety-score-v9/incident-reviews";

/**
 * Authored shapes that were removed in v10.39. `laneScreeningRefs` bound a
 * certificate id (now joined at evaluation) and `coveredControls` narrowed the
 * issuer/provider witness (contributor parity is the descriptor's job). An
 * authored row carrying either is written against the old contract.
 */
const REMOVED_COVERAGE_KEYS = ["laneScreeningRefs", "coveredControls"] as const;

const COINS_DIR = "shared/data/stablecoins/coins";
const RISK_REVIEW_DIR = "shared/data/stablecoins/domains/risk-review";
const MINT_AUTHORITY_DIR = "shared/data/stablecoins/domains/mint-authority";

interface AssetInventory {
  readonly routeIds: Set<string>;
  readonly controlIdsByRoute: Map<string, Set<string>>;
  readonly controlIds: Set<string>;
  readonly mintLabels: Set<string>;
  /** Deployment-split mint controls: the label is exact identity on the referenced route. */
  readonly mintLabelRoutes: Map<string, Set<string>>;
  readonly deploymentIds: Set<string>;
}

interface CoinMetadata {
  id?: unknown;
  contracts?: readonly { chain?: unknown; address?: unknown }[];
  deployments?: readonly { chain?: unknown; address?: unknown }[];
}

interface RiskReviewSidecar {
  id?: unknown;
  bridgeRouteRisk?: {
    routes?: readonly { id?: unknown }[];
    controls?: readonly { id?: unknown; routeRefs?: readonly unknown[] }[];
  };
}

interface MintAuthoritySidecar {
  id?: unknown;
  mintAuthority?: { controls?: readonly { label?: unknown; deploymentRefs?: readonly unknown[] }[] };
}

const ReviewScopeSchema = z.union([
  V9NegativeIncidentReviewScopeSchema,
  V9AuthoredControlReviewScopeSchema,
  V9IssuerSurfaceIncidentReviewScopeSchema,
  V9ProviderIncidentReviewScopeSchema,
]);

const ReviewIdentityRowSchema = z
  .object({
    reviewId: CanonicalKeySchema,
    // Provider-wide reviews have no asset id by construction (C3 M-6).
    assetId: CanonicalKeySchema.optional(),
    scope: ReviewScopeSchema,
    reviewedAt: CanonicalTextSchema,
    windowStartSec: z.number().int().nonnegative().safe().optional(),
    windowEndSec: z.number().int().nonnegative().safe(),
    retired: V9IncidentReviewRetirementSchema.optional(),
    providerIncidents: z.array(V9ProviderIncidentDisclosureSchema).optional(),
  })
  .passthrough();
type ReviewIdentityRow = z.output<typeof ReviewIdentityRowSchema>;

export interface IncidentReviewKeyFinding {
  readonly code: string;
  readonly reviewId: string | null;
  readonly detail: string;
}

export interface IncidentReviewKeyReport {
  readonly reviews: number;
  readonly live: number;
  readonly retired: number;
  readonly liveDigests: number;
  readonly findings: readonly IncidentReviewKeyFinding[];
}

type FindingEmitter = (code: string, reviewId: string | null, detail: string) => void;

function readJson(root: string, path: string): unknown {
  return JSON.parse(readFileSync(resolve(root, path), "utf8")) as unknown;
}

function sortedJsonFiles(root: string, dir: string): string[] {
  const absolute = resolve(root, dir);
  if (!existsSync(absolute)) return [];
  return readdirSync(absolute)
    .filter((name) => name.endsWith(".json"))
    .sort();
}

function addDeployment(inventory: AssetInventory, deploymentId: unknown): void {
  if (typeof deploymentId !== "string") return;
  const normalized = normalizeDeploymentId(deploymentId);
  if (normalized !== "") inventory.deploymentIds.add(normalized);
}

export function loadIncidentReviewInventory(root: string): Map<string, AssetInventory> {
  const assets = new Map<string, AssetInventory>();
  const inventoryOf = (assetId: string): AssetInventory => {
    const existing = assets.get(assetId);
    if (existing !== undefined) return existing;
    const created: AssetInventory = {
      routeIds: new Set(),
      controlIdsByRoute: new Map(),
      controlIds: new Set(),
      mintLabels: new Set(),
      mintLabelRoutes: new Map(),
      deploymentIds: new Set(),
    };
    assets.set(assetId, created);
    return created;
  };
  for (const file of sortedJsonFiles(root, COINS_DIR)) {
    const coin = readJson(root, `${COINS_DIR}/${file}`) as CoinMetadata;
    if (typeof coin.id !== "string") continue;
    const inventory = inventoryOf(coin.id);
    for (const contract of [...(coin.contracts ?? []), ...(coin.deployments ?? [])]) {
      addDeployment(inventory, `${String(contract.chain)}:${String(contract.address)}`);
    }
  }
  for (const file of sortedJsonFiles(root, RISK_REVIEW_DIR)) {
    const sidecar = readJson(root, `${RISK_REVIEW_DIR}/${file}`) as RiskReviewSidecar;
    if (typeof sidecar.id !== "string") continue;
    const inventory = inventoryOf(sidecar.id);
    for (const route of sidecar.bridgeRouteRisk?.routes ?? []) {
      if (typeof route.id !== "string") continue;
      const normalized = normalizeDeploymentId(route.id);
      if (normalized !== "") inventory.routeIds.add(normalized);
    }
    for (const control of sidecar.bridgeRouteRisk?.controls ?? []) {
      if (typeof control.id !== "string" || control.id === "") continue;
      inventory.controlIds.add(control.id);
      for (const routeRef of control.routeRefs ?? []) {
        if (typeof routeRef !== "string") continue;
        const normalized = normalizeDeploymentId(routeRef);
        if (normalized === "") continue;
        inventory.routeIds.add(normalized);
        const contributors = inventory.controlIdsByRoute.get(normalized) ?? new Set<string>();
        contributors.add(control.id);
        inventory.controlIdsByRoute.set(normalized, contributors);
      }
    }
  }
  for (const file of sortedJsonFiles(root, MINT_AUTHORITY_DIR)) {
    const sidecar = readMintAuthoritySidecar(resolve(root, MINT_AUTHORITY_DIR, file)) as MintAuthoritySidecar;
    if (typeof sidecar.id !== "string") continue;
    const inventory = inventoryOf(sidecar.id);
    for (const control of sidecar.mintAuthority?.controls ?? []) {
      if (typeof control.label !== "string" || control.label === "") continue;
      inventory.mintLabels.add(control.label);
      for (const deploymentRef of control.deploymentRefs ?? []) {
        addDeployment(inventory, deploymentRef);
        if (typeof deploymentRef !== "string") continue;
        const routeId = normalizeDeploymentId(deploymentRef);
        if (routeId === "") continue;
        const routes = inventory.mintLabelRoutes.get(control.label) ?? new Set<string>();
        routes.add(routeId);
        inventory.mintLabelRoutes.set(control.label, routes);
      }
    }
  }
  return assets;
}

/** True when an asset-local authored control id names a compiled bridge control or mint control. */
function isAssetLocalControl(inventory: AssetInventory, controlId: string): boolean {
  return inventory.controlIds.has(controlId) || inventory.mintLabels.has(controlId);
}

interface Resolution {
  readonly ok: boolean;
  readonly detail: string;
}

/**
 * Resolve one live review scope against the compiled inventory. Semantics
 * mirror IR-1a's `authoredControlScopeMatches`: `"*"` names the route (lane),
 * `controlIds` names contributors of that route, a bare `controlId` is exact,
 * and identity without a route is asset-local (mint inventory).
 */
function resolveReviewScope(
  scope: ReviewIdentityRow["scope"],
  assetId: string | undefined,
  inventoryByAsset: ReadonlyMap<string, AssetInventory>,
): Resolution {
  switch (scope.kind) {
    case "deployment": {
      const inventory = assetId === undefined ? undefined : inventoryByAsset.get(assetId);
      if (inventory === undefined) return { ok: false, detail: `deployment review names unknown asset ${String(assetId)}` };
      return inventory.deploymentIds.has(normalizeDeploymentId(scope.deploymentKey))
        ? { ok: true, detail: "" }
        : { ok: false, detail: `deploymentKey ${scope.deploymentKey} is not a reviewed deployment of ${String(assetId)}` };
    }
    case "issuer-surface": {
      if (assetId === undefined) return { ok: false, detail: "issuer-surface review requires an assetId" };
      const inventory = inventoryByAsset.get(assetId);
      if (inventory === undefined) return { ok: false, detail: `asset ${assetId} has no control metadata` };
      for (const routeId of scope.coveredRoutes) {
        if (!inventory.routeIds.has(normalizeDeploymentId(routeId))) {
          return { ok: false, detail: `covered route ${routeId} is not a reviewed route of ${assetId}` };
        }
      }
      return { ok: true, detail: "" };
    }
    case "provider": {
      for (const route of scope.coveredRoutes) {
        const inventory = inventoryByAsset.get(route.assetId);
        if (inventory === undefined) return { ok: false, detail: `covered asset ${route.assetId} has no control metadata` };
        if (!inventory.routeIds.has(normalizeDeploymentId(route.routeId))) {
          return { ok: false, detail: `covered route ${route.assetId}|${route.routeId} is not a reviewed route` };
        }
      }
      return { ok: true, detail: "" };
    }
    case "control": {
      if ("controlKey" in scope) return { ok: false, detail: "only retired reviews may retain a controlKey" };
      const inventory = assetId === undefined ? undefined : inventoryByAsset.get(assetId);
      if (inventory === undefined) return { ok: false, detail: `asset ${String(assetId)} has no control metadata` };
      if (scope.controlIds !== undefined) {
        if (scope.controlId !== undefined) return { ok: false, detail: "review mixes controlId and controlIds" };
        if (scope.routeId === undefined) return { ok: false, detail: "aggregate authored identity lacks a routeId" };
        const contributors = inventory.controlIdsByRoute.get(normalizeDeploymentId(scope.routeId));
        if (contributors === undefined) {
          return { ok: false, detail: `route ${scope.routeId} is not a reviewed route of ${String(assetId)}` };
        }
        for (const controlId of scope.controlIds) {
          if (!contributors.has(controlId)) {
            return { ok: false, detail: `control ${controlId} is not a compiled contributor of ${scope.routeId}` };
          }
        }
        return { ok: true, detail: "" };
      }
      const controlId = scope.controlId;
      if (controlId === undefined) return { ok: false, detail: "authored control identity lacks controlId and controlIds" };
      if (scope.routeId === undefined) {
        return isAssetLocalControl(inventory, controlId)
          ? { ok: true, detail: "" }
          : { ok: false, detail: `control ${controlId} is not a compiled control of ${String(assetId)}` };
      }
      const routeId = normalizeDeploymentId(scope.routeId);
      if (!inventory.routeIds.has(routeId)) {
        return { ok: false, detail: `route ${scope.routeId} is not a reviewed route of ${String(assetId)}` };
      }
      if (controlId === "*") return { ok: true, detail: "" };
      if (inventory.controlIdsByRoute.get(routeId)?.has(controlId) === true) return { ok: true, detail: "" };
      // A deployment-split mint control compiles with the route as its deployment
      // key and the mint label as its authored id (USDSM Etherlink proxy owner).
      return inventory.mintLabelRoutes.get(controlId)?.has(routeId) === true
        ? { ok: true, detail: "" }
        : { ok: false, detail: `control ${controlId} is not a compiled control or deployment-scoped mint control of ${scope.routeId}` };
    }
    default: {
      const unknownScope: { kind?: unknown } = scope;
      return { ok: false, detail: `unknown review scope ${String(unknownScope.kind)}` };
    }
  }
}

/** Route ids/mint labels can carry uppercase, slashes or spaces; keys cannot. */
function canonicalKeySegment(value: string): string {
  const lowered = value.toLowerCase();
  const slug = lowered.replace(/[^a-z0-9._:-]+/gu, "-").replace(/^-+|-+$/gu, "");
  if (slug === lowered && slug !== "") return slug;
  const suffix = domainDigest("safety-score-v9.incident-review-key-segment.v1", value).slice(0, 8);
  return `${slug === "" ? "value" : slug}-${suffix}`;
}

function stableReviewIdFor(review: ReviewIdentityRow, inventory: AssetInventory | undefined): string {
  const { assetId, reviewId, scope, windowEndSec } = review;
  if (review.retired || scope.kind !== "control" || "controlKey" in scope || assetId === undefined) return reviewId;

  // Deployment-scoped mint reviews still identify the mint by its label.
  const asset = canonicalKeySegment(assetId);
  if (scope.controlId !== undefined && (scope.routeId === undefined || inventory?.mintLabels.has(scope.controlId))) {
    return `mint:${asset}:${canonicalKeySegment(scope.controlId)}:${windowEndSec}`;
  }
  if (scope.routeId === undefined) return reviewId; // Invalid scope reported by resolveReviewScope.
  return `bridge:${asset}:${canonicalKeySegment(scope.routeId)}:${canonicalKeySegment(scope.controlId ?? "lane")}:${windowEndSec}`;
}

export function checkIncidentReviewKeys(root: string): IncidentReviewKeyReport {
  const findings: IncidentReviewKeyFinding[] = [];
  const emit: FindingEmitter = (code, reviewId, detail) => {
    findings.push({ code, reviewId, detail });
  };

  const shardFiles = sortedJsonFiles(root, INCIDENT_REVIEWS_DIR);
  if (shardFiles.length === 0) {
    throw new Error(`${INCIDENT_REVIEWS_DIR} has no incident-review shards`);
  }
  const rawIncidents: unknown[] = [];
  const rawNegativeReviews: unknown[] = [];
  for (const file of shardFiles) {
    const shardPath = `${INCIDENT_REVIEWS_DIR}/${file}`;
    const shard = readJson(root, shardPath) as { negativeReviews?: unknown; incidents?: unknown };
    if (!Array.isArray(shard.negativeReviews)) {
      throw new Error(`${shardPath} has no negativeReviews array`);
    }
    if (!Array.isArray(shard.incidents)) {
      throw new Error(`${shardPath} has no incidents array`);
    }
    rawIncidents.push(...shard.incidents);
    rawNegativeReviews.push(...shard.negativeReviews);
  }
  const incidents = z.array(V9ReviewedIncidentSchema).parse(rawIncidents);
  const clock = Math.floor(Date.now() / 1_000);
  for (const [assetId, rows] of Map.groupBy(incidents.filter(row => row.scope.kind === "control"), row => row.assetId)) {
    const path = `${RISK_REVIEW_DIR}/${assetId}.json`;
    const meta = existsSync(resolve(root, path)) ? readJson(root, path) as { id: string } : null;
    const keys = meta?.id === assetId ? compileBridgeControlKeys(meta, rows, clock) : new Set<string>();
    for (const { incidentId, scope } of rows) {
      if (scope.kind !== "control" || keys.has(scope.controlKey)) continue;
      // Pending Operator replay of the Orbit Bridge rebind. Never exempt a second change to either key.
      if (assetId === "cusd-celo" && incidentId === "cusd-celo-orbit-bridge-2023-12-31"
        && scope.controlKey === "bridge-meta:cusd-celo:b080f6ebfc8a5d0bfbfd"
        && keys.has("bridge-meta:cusd-celo:b67171035dcf654b5821")) continue;
      emit("orphan-key", incidentId, `incident control ${scope.controlKey} is not compiled for ${assetId}`);
    }
  }
  const reviews: ReviewIdentityRow[] = [];
  for (const [index, raw] of rawNegativeReviews.entries()) {
    if (raw !== null && typeof raw === "object") {
      const row = raw as Record<string, unknown>;
      const reviewId = typeof row.reviewId === "string" ? row.reviewId : null;
      for (const key of REMOVED_COVERAGE_KEYS) {
        if (key in row) {
          emit("coverage-field-removed", reviewId,
            `${key} was removed in v10.39: certificates are joined at evaluation and contributor parity is the descriptor's`);
        }
      }
      const scope = row.scope;
      if (scope !== null && typeof scope === "object" && "coveredControls" in scope) {
        emit("coverage-field-removed", reviewId,
          "scope.coveredControls was removed in v10.39: contributor parity is the descriptor's, not a narrowing list");
      }
    }
    const parsed = ReviewIdentityRowSchema.safeParse(raw);
    if (!parsed.success) {
      emit("review-schema", null, `negativeReviews[${index}]: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
      continue;
    }
    reviews.push(parsed.data);
  }

  const inventoryByAsset = loadIncidentReviewInventory(root);
  const seenReviewIds = new Set<string>();
  const seenStableIds = new Map<string, string>();
  let live = 0;
  let retired = 0;
  let liveDigests = 0;

  for (const review of reviews) {
    const { reviewId, assetId, scope } = review;
    if (seenReviewIds.has(reviewId)) emit("review-id-duplicate", reviewId, "reviewId is not unique");
    seenReviewIds.add(reviewId);

    const inventory = assetId === undefined ? undefined : inventoryByAsset.get(assetId);
    const stableId = stableReviewIdFor(review, inventory);
    const previous = seenStableIds.get(stableId);
    if (!CanonicalKeySchema.safeParse(stableId).success) {
      emit("stable-id", reviewId, `non-canonical stable id ${stableId}`);
    }
    if (previous !== undefined) {
      emit("stable-id-duplicate", reviewId, `shares stable id ${stableId} with ${previous}`);
    } else {
      seenStableIds.set(stableId, reviewId);
    }

    if (review.retired !== undefined) {
      retired += 1;
      continue;
    }
    live += 1;
    if (scope.kind === "control" && "controlKey" in scope) {
      liveDigests += 1;
      emit("digest-key", reviewId, `only retired reviews may retain controlKey ${scope.controlKey}`);
      continue;
    }
    if (scope.kind !== "provider" && inventory === undefined) {
      emit("unknown-asset", reviewId, assetId === undefined ? "live review has no assetId" : `asset ${assetId} has no compiled control metadata`);
    }
    if (assetId !== undefined || scope.kind === "provider") {
      const resolution = resolveReviewScope(scope, assetId, inventoryByAsset);
      if (!resolution.ok) emit("orphan-key", reviewId, resolution.detail);
    }

    if (scope.kind === "provider" && review.providerIncidents === undefined) {
      emit("provider-incidents-missing", reviewId,
        "provider review carries no providerIncidents array (an empty array means searched and none found)");
    }

    if (scope.kind === "provider") {
      for (const incident of review.providerIncidents ?? []) {
        for (const exemption of incident.exemptions) {
          if (exemption.kind === "deployed-after-exposure" &&
              review.windowStartSec !== undefined && review.windowStartSec > exemption.creationTimestampSec) {
            emit("review-window-after-creation", reviewId,
              `${exemption.routeId}: review window starts after its proved deployment creation`);
          }
        }
        if (incident.class !== "verifier-compromise") continue;
        for (const lane of scope.coveredRoutes) {
          const issuerWindows = reviews.filter((candidate) => candidate.retired === undefined &&
            candidate.assetId === lane.assetId && candidate.scope.kind === "issuer-surface" &&
            candidate.scope.coveredRoutes.includes(lane.routeId));
          const starts = [review, ...issuerWindows].flatMap((row) =>
            row.windowStartSec === undefined ? [] : [row.windowStartSec]);
          const start = starts.length === 0 ? 0 : Math.min(...starts);
          const end = Math.max(review.windowEndSec, ...issuerWindows.map((row) => row.windowEndSec));
          if (v9ProviderExposureIntersectsWindow(incident, start, end) &&
              !incident.exemptions.some((row) => row.assetId === lane.assetId && row.routeId === lane.routeId)) {
            emit("provider-exposure-unexempted", reviewId,
              `${lane.assetId}|${lane.routeId}: ${incident.incidentKey} overlaps its witness window without a valid exemption`);
          }
        }
      }
    }
  }

  // A renewal must not silently drop a provider event another current review of
  // the same provider discloses (OP-IR ruling 2).
  const disclosuresByProvider = new Map<string, Map<string, string>>();
  for (const review of reviews) {
    if (review.retired !== undefined || review.scope.kind !== "provider") continue;
    const disclosed = disclosuresByProvider.get(review.scope.providerKey) ?? new Map<string, string>();
    for (const incident of review.providerIncidents ?? []) disclosed.set(incident.incidentKey, review.reviewId);
    disclosuresByProvider.set(review.scope.providerKey, disclosed);
  }
  for (const review of reviews) {
    if (review.retired !== undefined || review.scope.kind !== "provider") continue;
    const own = new Set((review.providerIncidents ?? []).map((incident) => incident.incidentKey));
    for (const [incidentKey, owner] of disclosuresByProvider.get(review.scope.providerKey) ?? []) {
      if (owner === review.reviewId || own.has(incidentKey)) continue;
      emit("provider-incident-omitted", review.reviewId,
        `${incidentKey} is disclosed by ${owner} for ${review.scope.providerKey} but missing here`);
    }
  }

  return { reviews: reviews.length, live, retired, liveDigests, findings };
}

export interface IncidentReviewKeyWriter {
  write(value: string): unknown;
}

export function runIncidentReviewKeyCheck(
  argv: readonly string[] = process.argv.slice(2),
  root: string = ROOT,
  stdout: IncidentReviewKeyWriter = process.stdout,
  stderr: IncidentReviewKeyWriter = process.stderr,
): number {
  if (argv.length > 0) {
    stderr.write(`Unknown argument: ${argv[0]}\n`);
    return 2;
  }
  let report: IncidentReviewKeyReport;
  try {
    report = checkIncidentReviewKeys(root);
  } catch (error) {
    stderr.write(`incident-review keys: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  stdout.write(
    `incident-review keys: ${report.reviews} reviews (${report.live} live, ${report.retired} retired, ` +
      `${report.liveDigests} live digests) — ${report.findings.length} finding(s)\n`,
  );
  for (const finding of report.findings) {
    stdout.write(`  - [${finding.code}] ${finding.reviewId ?? "<registry>"}: ${finding.detail}\n`);
  }
  return report.findings.length > 0 ? 1 : 0;
}

if (isDirectRun(import.meta.url, process.argv[1])) {
  process.exitCode = runIncidentReviewKeyCheck();
}
