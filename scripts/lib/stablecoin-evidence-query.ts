import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@shared/lib/type-guards";
import { METHODOLOGY_LANES } from "../../shared/lib/methodology-versions/metadata.mts";
import { readDepegLedgerCaptureWithShards, type DepegLedgerCapture } from "./depeg-ledger-capture.ts";
import { resolveMintAuthorityProofs, STABLECOIN_DOMAIN_SOURCE_DIR } from "./stablecoin-catalog-sources";
import { parseMarkdownSections, type MarkdownSectionRange } from "./doc-markdown.mts";

export const COIN_SECTIONS = [
  "base",
  "reserves",
  "compliance",
  "mint",
  "risk",
  "v9",
  "supply",
  "shock",
  "entity",
  "ledger",
] as const;

export type CoinSection = (typeof COIN_SECTIONS)[number];

export const STABLECOIN_DOMAINS = [
  "reserves",
  "mint-authority",
  "compliance",
  "risk-review",
] as const;

export type StablecoinDomainName = (typeof STABLECOIN_DOMAINS)[number];

export type FileReadResult<T = unknown> =
  | { status: "ok"; path: string; data: T }
  | { status: "missing"; path: string; message: string }
  | { status: "error"; path: string; message: string };

export interface RawCoinSourceBundle {
  id: string;
  base: FileReadResult<Record<string, unknown>>;
  sidecars: Record<StablecoinDomainName, FileReadResult<Record<string, unknown>>>;
}

export interface V9ShardFamilySummary {
  family: "evidence-gap-classifications" | "incident-reviews" | "mechanism-review-overlays" | "transfer-review-overlays" | "reserve-bound-facts";
  shardPath: string;
  globalPath: string;
  shardStatus: "ok" | "missing" | "error";
  shardMessage?: string;
  globalStatus: "ok" | "missing" | "error";
  globalMessage?: string;
  entriesCount: number;
  incidentsCount: number;
  negativeReviewsCount: number;
  retiredNegativeReviewsCount: number;
  overlaysCount: number;
  reviewsCount: number;
  factsCount: number;
  sampleIds: string[];
  providerReviews: Array<{ reviewId: string; kind: string; providerKey?: string; surface?: string; matchedRoutes: number; retired?: boolean }>;
  resolvedGlobalObservations: {
    sourceObservations: number;
    searchedSurfaceObservations: number;
    unresolvedSourceIds: string[];
    unresolvedSurfaceIds: string[];
  };
}

export interface MonolithRecordSummary {
  name: string;
  path: string;
  status: "ok" | "missing" | "error";
  message?: string;
  count: number;
  sample: string[];
}

export interface CoinDossier {
  id: string;
  editablePaths: Record<string, string>;
  base: {
    status: "ok" | "missing" | "error";
    path: string;
    message?: string;
    summary?: Record<string, unknown>;
  };
  reserves: {
    status: "ok" | "missing" | "error";
    path: string;
    message?: string;
    sliceCount?: number;
    slices?: Array<{ name: string; pct: number; risk?: string; coinId?: string }>;
    liveAdapter?: string | null;
    liveSuspended?: boolean;
    custodyModel?: string;
    collateralQuality?: string;
    reserveReview?: unknown;
  };
  compliance: {
    status: "ok" | "missing" | "error";
    path: string;
    message?: string;
    data?: Record<string, unknown>;
  };
  mint: {
    status: "ok" | "missing" | "error";
    path: string;
    message?: string;
    summary?: Record<string, unknown>;
    expandedProofs?: Record<string, unknown>;
  };
  risk: {
    status: "ok" | "missing" | "error";
    path: string;
    message?: string;
    summary?: Record<string, unknown>;
  };
  v9: {
    shards: V9ShardFamilySummary[];
    monoliths: MonolithRecordSummary[];
  };
  supply: {
    path: string;
    status: "ok" | "missing" | "error";
    message?: string;
    plan?: Record<string, unknown>;
    perimeterChanges?: unknown[];
  };
  shock: {
    dirPath: string;
    status: "ok" | "missing" | "error";
    message?: string;
    fileCount: number;
    latestFile?: string;
    latestSummary?: Record<string, unknown>;
    targetStatus?: "ok" | "missing" | "error";
    targetMessage?: string;
    targetEntry?: Record<string, unknown> | null;
  };
  entity: {
    entitiesPath: string;
    entitiesStatus: "ok" | "missing" | "error";
    entitiesMessage?: string;
    annotationsPath: string;
    aiSummariesPath: string;
    listingDecisionsPath: string;
    matchedEntities: Array<{ id: string; displayName?: string; kind?: string; jurisdiction?: string }>;
    annotations: { status: "ok" | "missing" | "error"; path: string; message?: string; count: number; latestDates: string[] };
    aiSummary: { status: "ok" | "missing" | "error"; path: string; message?: string; title?: string; textChars?: number };
    listingDecision: { status: "ok" | "missing" | "error"; path: string; message?: string; entry?: unknown };
  };
  ledger: {
    dirPath: string;
    status: "ok" | "missing" | "error";
    message?: string;
    totalMatches: number;
    byDecision: Record<string, number>;
    entries: Array<{ claimGroupId: string; workType?: string; decision?: string; reviewedAt?: string; reason?: string }>;
  };
}

export interface SemanticDiffFinding {
  group: string;
  path: string;
  summary: string;
  details?: string[];
}

export interface CoinSemanticDiff {
  id: string;
  baseRef: string;
  headRef: string;
  findings: SemanticDiffFinding[];
  readErrors: string[];
}

export interface DocTocEntry {
  anchor: string;
  level: number;
  heading: string;
  breadcrumbs: string[];
  startLine: number;
  endLine: number;
  bytes: number;
}

export interface DocQueryResult {
  path: string;
  totalBytes: number;
  totalLines: number;
  toc: DocTocEntry[];
  section?: {
    anchor: string;
    breadcrumbs: string[];
    startLine: number;
    endLine: number;
    bytes: number;
    content: string;
  };
}

export interface MethodologyQueryResult {
  lane: {
    key: string;
    prefix: string;
    displayTitle: string;
    changelogDirectory: string;
    methodologyAnchor: string;
    docsPath: string;
    publicPath: string | null;
    documents: ReadonlyArray<{ key: string; doc: string }>;
    sources: readonly string[];
    syncCommand: string;
  };
  shards: string[];
  selectedShard: string | null;
  currentVersion: string | null;
  requestedVersion?: string;
  versionNotFound?: boolean;
  entries: Array<{
    version: string;
    date?: string;
    title?: string;
    summary?: string;
    impactCount: number;
    moverCount: number;
  }>;
  readError?: string;
}

export interface DepegQueryResult {
  dataDir: string;
  capture: {
    captureId: string;
    observedAtISO: string;
    methodologyVersionLabel: string;
    eventCount: number;
  };
  filters: {
    coin?: string;
    event?: string;
    from?: string;
    to?: string;
    limit: number;
  };
  shardsScanned: string[];
  totalMatched: number;
  rows: Array<Record<string, unknown>>;
}

export interface AdapterQueryResult {
  key: string;
  declarationPath: string;
  fetcherPath: string | null;
  fetcherExport: string | null;
  descriptor: {
    status: string;
    rationale?: string;
    sourceModel: string;
    evidenceClass: string;
    sourceOriginClass?: string;
    sharedSourceMode: string;
    primaryInputKinds: readonly string[];
    allowedSemantics: readonly string[];
    allowedVersions: readonly number[];
    redemptionTelemetry: Record<string, unknown>;
    validation?: Record<string, unknown>;
  };
  boundCoins: Array<{ id: string; file: string; suspended: boolean; profile?: string }>;
  testFiles: string[];
  assuranceProfiles: Array<{ path: string; product?: string; profile?: string; reportDate?: string; attestor?: string; conclusion?: string }>;
}

const VALID_COIN_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

export function readJsonFileSafe<T = unknown>(relativePath: string, rootDir = process.cwd()): FileReadResult<T> {
  const absolutePath = resolve(rootDir, relativePath);
  if (!existsSync(absolutePath)) {
    return { status: "missing", path: relativePath, message: `no record in ${relativePath}` };
  }
  try {
    const raw = readFileSync(absolutePath, "utf8");
    return { status: "ok", path: relativePath, data: JSON.parse(raw) as T };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { status: "error", path: relativePath, message: `read failed (${relativePath}): ${detail}` };
  }
}

function readDomainSource(domain: StablecoinDomainName, path: string, rootDir: string): FileReadResult<Record<string, unknown>> {
  const result = readJsonFileSafe<Record<string, unknown>>(path, rootDir);
  if (domain !== "mint-authority" || result.status !== "ok") return result;
  try {
    const data = resolveMintAuthorityProofs(result.data, resolve(rootDir, STABLECOIN_DOMAIN_SOURCE_DIR));
    if (!isRecord(data)) throw new Error("Invalid mint authority sidecar");
    return { ...result, data: { ...result.data, ...data } };
  } catch (error) {
    return { status: "error", path, message: `Mint proof read failed: ${String(error)}` };
  }
}

export function loadStablecoinSourceEntry(id: string, rootDir = process.cwd()): RawCoinSourceBundle {
  if (!VALID_COIN_ID_RE.test(id)) {
    throw new Error(`Invalid stablecoin ID: ${id}`);
  }
  const basePath = `shared/data/stablecoins/coins/${id}.json`;
  const base = readJsonFileSafe<Record<string, unknown>>(basePath, rootDir);
  const sidecars = {} as Record<StablecoinDomainName, FileReadResult<Record<string, unknown>>>;
  for (const domain of STABLECOIN_DOMAINS) {
    const sidecarPath = `shared/data/stablecoins/domains/${domain}/${id}.json`;
    sidecars[domain] = readDomainSource(domain, sidecarPath, rootDir);
  }
  return { id, base, sidecars };
}

export function* iterateRawCoinSources(options: {
  domains?: readonly StablecoinDomainName[];
  rootDir?: string;
} = {}): Generator<{ id: string; domain: "base" | StablecoinDomainName; path: string; result: FileReadResult<Record<string, unknown>> }> {
  const rootDir = options.rootDir ?? process.cwd();
  const domains = options.domains;
  if (!domains) {
    const coinsDir = resolve(rootDir, "shared/data/stablecoins/coins");
    if (existsSync(coinsDir)) {
      for (const name of readdirSync(coinsDir).filter((f) => f.endsWith(".json")).sort()) {
        const id = name.slice(0, -".json".length);
        const relPath = `shared/data/stablecoins/coins/${name}`;
        yield { id, domain: "base", path: relPath, result: readJsonFileSafe<Record<string, unknown>>(relPath, rootDir) };
      }
    }
  }
  const targetDomains = domains ?? STABLECOIN_DOMAINS;
  for (const domain of targetDomains) {
    const domainDir = resolve(rootDir, "shared/data/stablecoins/domains", domain);
    if (!existsSync(domainDir)) continue;
    for (const name of readdirSync(domainDir).filter((f) => f.endsWith(".json")).sort()) {
      const id = name.slice(0, -".json".length);
      const relPath = `shared/data/stablecoins/domains/${domain}/${name}`;
      yield { id, domain, path: relPath, result: readDomainSource(domain, relPath, rootDir) };
    }
  }
}

function collectReferencedObservationIds(value: unknown): { sourceIds: Set<string>; surfaceIds: Set<string> } {
  const sourceIds = new Set<string>();
  const surfaceIds = new Set<string>();
  const visit = (node: unknown) => {
    if (typeof node === "string") {
      if (node.startsWith("source:")) sourceIds.add(node);
      else if (node.startsWith("surface:")) surfaceIds.add(node);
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
  visit(value);
  return { sourceIds, surfaceIds };
}

function collectIdsFromObservationArray(list: unknown): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(list)) return ids;
  for (const item of list) {
    if (isRecord(item) && typeof item.id === "string") ids.add(item.id);
  }
  return ids;
}

function findMalformedV9PayloadReason(
  family: V9ShardFamilySummary["family"],
  data: unknown,
  isGlobal: boolean,
): string | null {
  if (!isRecord(data)) return "expected JSON object";
  if (!isGlobal) {
    if (family === "transfer-review-overlays" && !Array.isArray(data.reviews)) {
      return "expected reviews array";
    }
    if (family === "reserve-bound-facts" && !Array.isArray(data.facts)) {
      return "expected facts array";
    }
  }
  for (const key of ["entries", "incidents", "negativeReviews", "overlays", "reviews", "facts", "sourceObservations", "searchedSurfaceObservations"]) {
    if (data[key] !== undefined && !Array.isArray(data[key])) {
      return `expected ${key} array`;
    }
  }
  return null;
}

function readV9ShardFamily(
  id: string,
  family: V9ShardFamilySummary["family"],
  rootDir: string,
): V9ShardFamilySummary {
  const shardPath = `shared/data/safety-score-v9/${family}/${id}.json`;
  const globalPath = `shared/data/safety-score-v9/${family}/global.json`;
  const rawShard = readJsonFileSafe<Record<string, unknown>>(shardPath, rootDir);
  const rawGlobalShard = readJsonFileSafe<Record<string, unknown>>(globalPath, rootDir);
  const shardMalformed = rawShard.status === "ok" ? findMalformedV9PayloadReason(family, rawShard.data, false) : null;
  const shard: FileReadResult<Record<string, unknown>> = shardMalformed
    ? { status: "error", path: shardPath, message: `read failed (${shardPath}): malformed ${family} shard (${shardMalformed})` }
    : rawShard;
  const globalMalformed = rawGlobalShard.status === "ok" ? findMalformedV9PayloadReason(family, rawGlobalShard.data, true) : null;
  const globalShard: FileReadResult<Record<string, unknown>> = globalMalformed
    ? { status: "error", path: globalPath, message: `read failed (${globalPath}): malformed ${family} global shard (${globalMalformed})` }
    : rawGlobalShard;

  const entries = shard.status === "ok" && Array.isArray(shard.data.entries) ? shard.data.entries : [];
  const incidents = shard.status === "ok" && Array.isArray(shard.data.incidents) ? shard.data.incidents : [];
  const allNegativeReviews = shard.status === "ok" && Array.isArray(shard.data.negativeReviews) ? shard.data.negativeReviews : [];
  const activeNegativeReviews = allNegativeReviews.filter((row) => !(isRecord(row) && Boolean(row.retired)));
  const retiredNegativeReviews = allNegativeReviews.filter((row) => isRecord(row) && Boolean(row.retired));
  const overlays = shard.status === "ok" && Array.isArray(shard.data.overlays) ? shard.data.overlays : [];

  const reviews = shard.status === "ok" && Array.isArray(shard.data.reviews) ? shard.data.reviews : [];
  const facts = shard.status === "ok" && Array.isArray(shard.data.facts) ? shard.data.facts : [];
  const sampleIds: string[] = [];
  for (const list of [entries, incidents, activeNegativeReviews, overlays, retiredNegativeReviews, reviews, facts]) {
    for (const row of list) {
      if (sampleIds.length >= 8) break;
      if (isRecord(row)) {
        const rid = row.id ?? row.reviewId ?? row.incidentId ?? row.overlayId ?? row.factKey ?? row.assetId;
        if (typeof rid === "string") {
          sampleIds.push(row.retired ? `${rid} [retired]` : rid);
        }
      }
    }
  }

  const providerReviews: V9ShardFamilySummary["providerReviews"] = [];
  if (globalShard.status === "ok") {
    for (const key of ["entries", "incidents", "negativeReviews", "overlays"]) {
      const list = globalShard.data[key];
      if (!Array.isArray(list)) continue;
      for (const row of list) {
        if (!isRecord(row)) continue;
        const scope = isRecord(row.scope) ? row.scope : null;
        let matchedRoutes = 0;
        let matched = false;
        if (row.assetId === id) matched = true;
        if (scope && scope.assetId === id) matched = true;
        if (scope && Array.isArray(scope.assetIds) && scope.assetIds.includes(id)) matched = true;
        if (scope && Array.isArray(scope.coveredRoutes)) {
          matchedRoutes = scope.coveredRoutes.filter((r) => isRecord(r) && r.assetId === id).length;
          if (matchedRoutes > 0) matched = true;
        }
        if (matched) {
          providerReviews.push({
            reviewId: String(row.reviewId ?? row.id ?? "unnamed"),
            kind: typeof scope?.kind === "string" ? scope.kind : key,
            ...(typeof scope?.providerKey === "string" ? { providerKey: scope.providerKey } : {}),
            ...(typeof scope?.surface === "string" ? { surface: scope.surface } : {}),
            matchedRoutes,
            ...(row.retired ? { retired: true } : {}),
          });
        }
      }
    }
  }

  const referenced = shard.status === "ok"
    ? collectReferencedObservationIds(shard.data)
    : { sourceIds: new Set<string>(), surfaceIds: new Set<string>() };
  const localSources = shard.status === "ok" ? collectIdsFromObservationArray(shard.data.sourceObservations) : new Set<string>();
  const localSurfaces = shard.status === "ok" ? collectIdsFromObservationArray(shard.data.searchedSurfaceObservations) : new Set<string>();
  const globalSources = globalShard.status === "ok" ? collectIdsFromObservationArray(globalShard.data.sourceObservations) : new Set<string>();
  const globalSurfaces = globalShard.status === "ok" ? collectIdsFromObservationArray(globalShard.data.searchedSurfaceObservations) : new Set<string>();

  let resolvedGlobalSourceCount = 0;
  const unresolvedSourceIds: string[] = [];
  for (const sid of referenced.sourceIds) {
    if (localSources.has(sid)) continue;
    if (globalSources.has(sid)) resolvedGlobalSourceCount += 1;
    else unresolvedSourceIds.push(sid);
  }

  let resolvedGlobalSurfaceCount = 0;
  const unresolvedSurfaceIds: string[] = [];
  for (const sid of referenced.surfaceIds) {
    if (localSurfaces.has(sid)) continue;
    if (globalSurfaces.has(sid)) resolvedGlobalSurfaceCount += 1;
    else unresolvedSurfaceIds.push(sid);
  }

  return {
    family,
    shardPath,
    globalPath,
    shardStatus: shard.status,
    ...(shard.status !== "ok" ? { shardMessage: shard.message } : {}),
    globalStatus: globalShard.status,
    ...(globalShard.status !== "ok" ? { globalMessage: globalShard.message } : {}),
    entriesCount: entries.length,
    incidentsCount: incidents.length,
    negativeReviewsCount: activeNegativeReviews.length,
    retiredNegativeReviewsCount: retiredNegativeReviews.length,
    overlaysCount: overlays.length,
    reviewsCount: reviews.length,
    factsCount: facts.length,
    sampleIds,
    providerReviews,
    resolvedGlobalObservations: {
      sourceObservations: resolvedGlobalSourceCount,
      searchedSurfaceObservations: resolvedGlobalSurfaceCount,
      unresolvedSourceIds,
      unresolvedSurfaceIds,
    },
  };
}

function summarizeMonolithForCoin(
  id: string,
  name: string,
  relPath: string,
  rootDir: string,
): MonolithRecordSummary {
  const res = readJsonFileSafe<Record<string, unknown>>(relPath, rootDir);
  if (res.status !== "ok") {
    return { name, path: relPath, status: res.status, message: res.message, count: 0, sample: [] };
  }
  const matches: string[] = [];
  const data = res.data;
  if (isRecord(data.assets) && Object.hasOwn(data.assets, id)) {
    const assetRows = data.assets[id];
    if (Array.isArray(assetRows)) {
      for (const row of assetRows) {
        if (isRecord(row)) matches.push(String(row.factKey ?? row.kind ?? row.id ?? "fact"));
      }
    } else {
      matches.push(id);
    }
  }
  for (const listKey of ["reviews", "localReviews", "providerChainPartitionReviews", "providerRowExclusionReviews", "nativeSingleRouteReviews"]) {
    const list = data[listKey];
    if (!Array.isArray(list)) continue;
    for (const row of list) {
      if (!isRecord(row)) continue;
      const identity = isRecord(row.identity) ? row.identity : row;
      const rowAsset = identity.assetId ?? row.assetId ?? row.coinId ?? row.stablecoinId;
      if (rowAsset === id) {
        const label = row.reviewId ?? row.id ?? row.kind ?? row.reviewedAt ?? listKey;
        const deployments = Array.isArray(row.deployments) ? ` (${row.deployments.length} deployments)` : "";
        matches.push(`${String(label)}${deployments}`);
      }
    }
  }
  if (Array.isArray(data.independentLiabilityAssetIds) && data.independentLiabilityAssetIds.includes(id)) {
    matches.push("independentLiabilityAssetIds");
  }
  return {
    name,
    path: relPath,
    status: "ok",
    count: matches.length,
    sample: matches.slice(0, 6),
  };
}

function summarizeMintAuthority(
  data: Record<string, unknown>,
  expandProofs: boolean,
): { summary: Record<string, unknown>; expandedProofs?: Record<string, unknown> } {
  const ma = isRecord(data.mintAuthority) ? data.mintAuthority : data;
  const controls = Array.isArray(ma.controls) ? ma.controls : [];
  const execCerts = isRecord(ma.executionCertificates) ? ma.executionCertificates : null;
  const graph = isRecord(ma.authorityGraph) ? ma.authorityGraph : null;
  const govIssuance = isRecord(ma.governedIssuance) ? ma.governedIssuance : null;
  const opIssuance = isRecord(ma.operationalIssuance) ? ma.operationalIssuance : null;
  const review = isRecord(ma.review) ? ma.review : null;

  const certCount = execCerts
    ? Object.values(execCerts).reduce<number>((acc, v) => acc + (Array.isArray(v) ? v.length : isRecord(v) ? Object.keys(v).length : 0), 0)
    : 0;
  const graphNodes = graph && Array.isArray(graph.nodes) ? graph.nodes.length : graph && isRecord(graph.nodes) ? Object.keys(graph.nodes).length : 0;
  const graphEdges = graph && Array.isArray(graph.edges) ? graph.edges.length : graph && isRecord(graph.edges) ? Object.keys(graph.edges).length : 0;

  const controlsByKind: Record<string, number> = {};
  for (const ctrl of controls) {
    if (!isRecord(ctrl)) continue;
    const k = String(ctrl.kind ?? ctrl.controlType ?? ctrl.role ?? "control");
    controlsByKind[k] = (controlsByKind[k] ?? 0) + 1;
  }

  const summary: Record<string, unknown> = {
    mintPath: ma.mintPath,
    authorityPosture: ma.authorityPosture,
    confidence: ma.confidence,
    headline: ma.headline,
    reconciliation: ma.reconciliation,
    supervision: ma.supervision,
    controlsCount: controls.length,
    controlsByKind,
    executionCertificatesCount: certCount,
    authorityGraph: graph ? { nodes: graphNodes, edges: graphEdges } : null,
    hasGovernedIssuance: Boolean(govIssuance),
    hasOperationalIssuance: Boolean(opIssuance),
    reviewedAt: review?.reviewedAt ?? null,
    upgradeability: isRecord(ma.upgradeability) ? ma.upgradeability.status ?? ma.upgradeability.kind ?? "present" : ma.upgradeability ?? null,
  };

  if (!expandProofs) return { summary };

  const expandedProofs: Record<string, unknown> = {
    controlsSample: controls.slice(0, 20).map((ctrl) =>
      isRecord(ctrl)
        ? {
            id: ctrl.id ?? ctrl.controlId,
            chain: ctrl.chain ?? ctrl.chainId,
            kind: ctrl.kind ?? ctrl.controlType,
            label: ctrl.label ?? ctrl.name,
            address: ctrl.address ?? ctrl.contractAddress,
          }
        : ctrl,
    ),
    executionCertificateKeys: execCerts ? Object.keys(execCerts) : [],
    authorityGraphKeys: graph ? Object.keys(graph) : [],
    governedIssuanceKeys: govIssuance ? Object.keys(govIssuance) : [],
    operationalIssuanceKeys: opIssuance ? Object.keys(opIssuance) : [],
  };
  return { summary, expandedProofs };
}

function summarizeRiskReview(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (key === "id") continue;
    if (Array.isArray(value)) {
      out[key] = { count: value.length };
    } else if (isRecord(value)) {
      const compact: Record<string, unknown> = {};
      for (const [subKey, subVal] of Object.entries(value)) {
        if (["status", "reviewedStatus", "reviewedAt", "tier", "posture", "kind", "risk", "confidence", "summary"].includes(subKey)) {
          compact[subKey] = typeof subVal === "string" && subVal.length > 180 ? `${subVal.slice(0, 177)}...` : subVal;
        } else if (Array.isArray(subVal)) {
          compact[`${subKey}Count`] = subVal.length;
        }
      }
      out[key] = Object.keys(compact).length > 0 ? compact : { keys: Object.keys(value) };
    } else {
      out[key] = value;
    }
  }
  return out;
}

function summarizeLedgerForCoin(id: string, rootDir: string): CoinDossier["ledger"] {
  const dirPath = ".github/artifacts/safety-score-missing-data-reviewed-ledger";
  const absDir = resolve(rootDir, dirPath);
  if (!existsSync(absDir)) {
    return { dirPath, status: "missing", message: `no record in ${dirPath}`, totalMatches: 0, byDecision: {}, entries: [] };
  }
  const files = readdirSync(absDir).filter((f) => f.endsWith(".json")).sort();
  if (files.length === 0) {
    return { dirPath, status: "missing", message: `no record in ${dirPath}`, totalMatches: 0, byDecision: {}, entries: [] };
  }
  const byDecision: Record<string, number> = {};
  const entries: CoinDossier["ledger"]["entries"] = [];
  let totalMatches = 0;
  for (const file of files) {
    const res = readJsonFileSafe<Record<string, unknown>>(`${dirPath}/${file}`, rootDir);
    if (res.status !== "ok") {
      return { dirPath, status: "error", message: res.message, totalMatches, byDecision, entries };
    }
    const decisions = Array.isArray(res.data.decisions) ? res.data.decisions : [];
    for (const row of decisions) {
      if (!isRecord(row)) continue;
      const claimGroupId = typeof row.claimGroupId === "string" ? row.claimGroupId : "";
      const claimTokens = claimGroupId ? claimGroupId.split(/[:/+]/) : [];
      const matchesCoin =
        row.assetId === id
        || (Array.isArray(row.assetIds) && row.assetIds.includes(id))
        || claimTokens.includes(id);
      if (!matchesCoin) continue;
      totalMatches += 1;
      const decision = typeof row.decision === "string" ? row.decision : "unknown";
      byDecision[decision] = (byDecision[decision] ?? 0) + 1;
      if (entries.length < 8) {
        entries.push({
          claimGroupId,
          ...(typeof row.workType === "string" ? { workType: row.workType } : {}),
          decision,
          ...(typeof row.reviewedAt === "string" ? { reviewedAt: row.reviewedAt } : {}),
          ...(typeof row.reason === "string" ? { reason: row.reason.slice(0, 140) } : {}),
        });
      }
    }
  }
  return { dirPath, status: "ok", totalMatches, byDecision, entries };
}

export async function queryCoinDossier(
  id: string,
  options: {
    expandProofs?: boolean;
    rootDir?: string;
    section?: CoinSection;
  } = {},
): Promise<CoinDossier> {
  const rootDir = options.rootDir ?? process.cwd();
  const expandProofs = options.expandProofs === true;
  const bundle = loadStablecoinSourceEntry(id, rootDir);

  const baseData = bundle.base.status === "ok" ? bundle.base.data : null;
  const baseSummary = baseData
    ? {
        id: baseData.id,
        name: baseData.name,
        symbol: baseData.symbol,
        status: baseData.status ?? "active",
        flags: baseData.flags,
        geckoId: baseData.geckoId ?? null,
        llamaId: baseData.llamaId ?? null,
        variantOf: baseData.variantOf ?? null,
        contractsCount: Array.isArray(baseData.contracts) ? baseData.contracts.length : 0,
        chains: Array.isArray(baseData.contracts)
          ? [...new Set(baseData.contracts.map((c) => (isRecord(c) && typeof c.chain === "string" ? c.chain : "")).filter(Boolean))]
          : [],
        dependenciesCount: Array.isArray(baseData.dependencies) ? baseData.dependencies.length : 0,
        linksKeys: isRecord(baseData.links) ? Object.keys(baseData.links) : [],
      }
    : undefined;

  const resSidecar = bundle.sidecars.reserves;
  const liveReservesCfg = isRecord(baseData?.liveReservesConfig)
    ? baseData.liveReservesConfig
    : resSidecar.status === "ok" && isRecord(resSidecar.data.liveReservesConfig)
      ? resSidecar.data.liveReservesConfig
      : null;
  const custodyModelVal = resSidecar.status === "ok" && typeof resSidecar.data.custodyModel === "string"
    ? resSidecar.data.custodyModel
    : typeof baseData?.custodyModel === "string"
      ? baseData.custodyModel
      : undefined;
  const collateralQualityVal = resSidecar.status === "ok" && typeof resSidecar.data.collateralQuality === "string"
    ? resSidecar.data.collateralQuality
    : typeof baseData?.collateralQuality === "string"
      ? baseData.collateralQuality
      : undefined;
  const reservesSection: CoinDossier["reserves"] = resSidecar.status === "ok"
    ? {
        status: "ok",
        path: resSidecar.path,
        sliceCount: Array.isArray(resSidecar.data.reserves) ? resSidecar.data.reserves.length : 0,
        slices: Array.isArray(resSidecar.data.reserves)
          ? resSidecar.data.reserves.slice(0, 10).map((s) => ({
              name: isRecord(s) ? String(s.name ?? "unnamed") : String(s),
              pct: isRecord(s) && typeof s.pct === "number" ? s.pct : 0,
              ...(isRecord(s) && typeof s.risk === "string" ? { risk: s.risk } : {}),
              ...(isRecord(s) && typeof s.coinId === "string" ? { coinId: s.coinId } : {}),
            }))
          : [],
        liveAdapter: typeof liveReservesCfg?.adapter === "string" ? liveReservesCfg.adapter : null,
        liveSuspended: Boolean(liveReservesCfg?.suspended),
        ...(custodyModelVal ? { custodyModel: custodyModelVal } : {}),
        ...(collateralQualityVal ? { collateralQuality: collateralQualityVal } : {}),
        ...(resSidecar.data.reserveReview ? { reserveReview: resSidecar.data.reserveReview } : {}),
      }
    : { status: resSidecar.status, path: resSidecar.path, message: resSidecar.message };

  const compSidecar = bundle.sidecars.compliance;
  const complianceSection: CoinDossier["compliance"] = compSidecar.status === "ok"
    ? { status: "ok", path: compSidecar.path, data: compSidecar.data }
    : { status: compSidecar.status, path: compSidecar.path, message: compSidecar.message };

  const mintSidecar = bundle.sidecars["mint-authority"];
  const mintSummary = mintSidecar.status === "ok" ? summarizeMintAuthority(mintSidecar.data, expandProofs) : null;
  const mintSection: CoinDossier["mint"] = mintSidecar.status === "ok" && mintSummary
    ? {
        status: "ok",
        path: mintSidecar.path,
        summary: mintSummary.summary,
        ...(mintSummary.expandedProofs ? { expandedProofs: mintSummary.expandedProofs } : {}),
      }
    : { status: mintSidecar.status, path: mintSidecar.path, message: mintSidecar.status !== "ok" ? mintSidecar.message : undefined };

  const riskSidecar = bundle.sidecars["risk-review"];
  const riskSection: CoinDossier["risk"] = riskSidecar.status === "ok"
    ? { status: "ok", path: riskSidecar.path, summary: summarizeRiskReview(riskSidecar.data) }
    : { status: riskSidecar.status, path: riskSidecar.path, message: riskSidecar.message };

  const v9Section: CoinDossier["v9"] = {
    shards: [
      readV9ShardFamily(id, "evidence-gap-classifications", rootDir),
      readV9ShardFamily(id, "incident-reviews", rootDir),
      readV9ShardFamily(id, "mechanism-review-overlays", rootDir),
      readV9ShardFamily(id, "transfer-review-overlays", rootDir),
      readV9ShardFamily(id, "reserve-bound-facts", rootDir),
    ],
    monoliths: [
      summarizeMonolithForCoin(id, "supply-attribution-reviews", "shared/data/safety-score-v9/supply-attribution-reviews-v1.json", rootDir),
      summarizeMonolithForCoin(id, "access-lookthrough-reviews", "shared/data/safety-score-v9/access-lookthrough-reviews-v1.json", rootDir),
      summarizeMonolithForCoin(id, "exit-execution-model-reviews", "shared/data/safety-score-v9/exit-execution-model-reviews-v1.json", rootDir),
      summarizeMonolithForCoin(id, "wrapper-allocation-reviews", "shared/data/safety-score-v9/wrapper-allocation-reviews-v1.json", rootDir),
    ],
  };

  // Lazy load supply probe (never loads compiled catalog projections)
  let supplySection: CoinDossier["supply"] = {
    path: "shared/lib/onchain-supply-probe.ts",
    status: "missing",
    message: "no record in shared/lib/onchain-supply-probe.ts",
  };
  if (!options.section || options.section === "supply") {
    try {
      const probe = await import("../../shared/lib/onchain-supply-probe.ts");
      const perimeterMod = await import("../../shared/lib/supply-perimeter-changes.ts");
      const plan = Object.hasOwn(probe.REVIEWED_ONCHAIN_SUPPLY_PLANS, id)
        ? probe.REVIEWED_ONCHAIN_SUPPLY_PLANS[id]
        : undefined;
      const perimeterChanges = (perimeterMod.SUPPLY_PERIMETER_CHANGES as ReadonlyArray<Record<string, unknown>>)
        .filter((entry) => entry.assetId === id || entry.coinId === id || entry.stablecoinId === id);
      if (plan || perimeterChanges.length > 0) {
        supplySection = {
          path: "shared/lib/onchain-supply-probe.ts",
          status: "ok",
          ...(plan ? { plan: plan as unknown as Record<string, unknown> } : {}),
          ...(perimeterChanges.length > 0 ? { perimeterChanges } : {}),
        };
      }
    } catch (error) {
      supplySection = {
        path: "shared/lib/onchain-supply-probe.ts",
        status: "error",
        message: `read failed (shared/lib/onchain-supply-probe.ts): ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  // Shock measurements
  const shockDirRel = `shared/data/safety-score-v9/mechanism-measurements/${id}`;
  const shockDirAbs = resolve(rootDir, shockDirRel);
  const targetsPath = "shared/data/safety-score-v9/shock-coverage-targets.json";
  const targetsRes = readJsonFileSafe<Record<string, unknown>>(targetsPath, rootDir);
  let targetEntry: Record<string, unknown> | null = null;
  let targetStatus: "ok" | "missing" | "error" = targetsRes.status;
  let targetMessage: string | undefined = targetsRes.status !== "ok" ? targetsRes.message : undefined;
  if (targetsRes.status === "ok") {
    if (!Array.isArray(targetsRes.data.targets)) {
      targetStatus = "error";
      targetMessage = `read failed (${targetsPath}): missing targets array`;
    } else {
      const found = targetsRes.data.targets.find((item) => isRecord(item) && (item.assetId === id || item.id === id));
      if (isRecord(found)) targetEntry = found;
    }
  }
  let shockSection: CoinDossier["shock"];
  if (!existsSync(shockDirAbs)) {
    shockSection = {
      dirPath: shockDirRel,
      status: "missing",
      message: `no record in ${shockDirRel}`,
      fileCount: 0,
      targetStatus,
      ...(targetMessage ? { targetMessage } : {}),
      targetEntry,
    };
  } else {
    const summaryFiles = readdirSync(shockDirAbs).filter((f) => f.endsWith(".summary.json")).sort();
    const latestFile = summaryFiles.at(-1);
    if (!latestFile) {
      shockSection = {
        dirPath: shockDirRel,
        status: "missing",
        message: `no record in ${shockDirRel}`,
        fileCount: 0,
        targetStatus,
        ...(targetMessage ? { targetMessage } : {}),
        targetEntry,
      };
    } else {
      const latestRes = readJsonFileSafe<Record<string, unknown>>(`${shockDirRel}/${latestFile}`, rootDir);
      shockSection = {
        dirPath: shockDirRel,
        status: latestRes.status,
        ...(latestRes.status !== "ok" ? { message: latestRes.message } : {}),
        fileCount: summaryFiles.length,
        latestFile: `${shockDirRel}/${latestFile}`,
        ...(latestRes.status === "ok"
          ? {
              latestSummary: {
                asOf: latestRes.data.asOf ?? latestRes.data.capturedAt ?? latestRes.data.observedAt ?? null,
                blockNumber: latestRes.data.blockNumber ?? null,
                schemaVersion: latestRes.data.schemaVersion ?? null,
                keys: Object.keys(latestRes.data),
              },
            }
          : {}),
        targetStatus,
        ...(targetMessage ? { targetMessage } : {}),
        targetEntry,
      };
    }
  }

  // Entity, annotations, AI summaries, listing decisions
  const entitiesPath = "shared/data/entities/entities.json";
  const annotationsPath = `shared/data/annotations/coins/${id}.json`;
  const aiSummariesPath = "data/ai-summaries.json";
  const listingDecisionsPath = "shared/data/stablecoins/listing-decisions.json";

  const matchedEntities: CoinDossier["entity"]["matchedEntities"] = [];
  const entitiesRes = readJsonFileSafe<{ entities?: Array<Record<string, unknown>> }>(entitiesPath, rootDir);
  let entitiesStatus: "ok" | "missing" | "error" = entitiesRes.status;
  let entitiesMessage: string | undefined = entitiesRes.status !== "ok" ? entitiesRes.message : undefined;
  if (entitiesRes.status === "ok" && !Array.isArray(entitiesRes.data.entities)) {
    entitiesStatus = "error";
    entitiesMessage = `read failed (${entitiesPath}): missing entities array`;
  } else if (entitiesRes.status === "ok" && Array.isArray(entitiesRes.data.entities)) {
    const slugTokens = new Set<string>([id, ...id.split("-").filter((t) => t.length >= 3)]);
    if (baseData && typeof baseData.issuer === "string") slugTokens.add(baseData.issuer.toLowerCase());
    if (resSidecar.status === "ok" && isRecord(resSidecar.data.custodyProfile)) {
      const cp = resSidecar.data.custodyProfile;
      for (const v of Object.values(cp)) {
        if (typeof v === "string") slugTokens.add(v.toLowerCase());
      }
    }
    for (const ent of entitiesRes.data.entities) {
      const entId = typeof ent.id === "string" ? ent.id : "";
      const displayName = typeof ent.displayName === "string" ? ent.displayName.toLowerCase() : "";
      if (slugTokens.has(entId.toLowerCase()) || (displayName && slugTokens.has(displayName))) {
        matchedEntities.push({
          id: entId,
          ...(typeof ent.displayName === "string" ? { displayName: ent.displayName } : {}),
          ...(typeof ent.kind === "string" ? { kind: ent.kind } : {}),
          ...(typeof ent.jurisdiction === "string" ? { jurisdiction: ent.jurisdiction } : {}),
        });
      }
    }
  }

  const annotRes = readJsonFileSafe<unknown>(annotationsPath, rootDir);
  const annotList = annotRes.status === "ok"
    ? (Array.isArray(annotRes.data)
        ? annotRes.data
        : isRecord(annotRes.data) && Array.isArray(annotRes.data.annotations)
          ? annotRes.data.annotations
          : [])
    : [];
  const annotations: CoinDossier["entity"]["annotations"] = {
    status: annotRes.status,
    path: annotationsPath,
    ...(annotRes.status !== "ok" ? { message: annotRes.message } : {}),
    count: annotList.length,
    latestDates: annotList
      .map((a) => (isRecord(a) && typeof a.date === "string" ? a.date : ""))
      .filter(Boolean)
      .slice(-5),
  };

  const aiRes = readJsonFileSafe<Record<string, unknown>>(aiSummariesPath, rootDir);
  let aiSummary: CoinDossier["entity"]["aiSummary"];
  if (aiRes.status !== "ok") {
    aiSummary = { status: aiRes.status, path: aiSummariesPath, message: aiRes.message };
  } else if (!Object.hasOwn(aiRes.data, id)) {
    aiSummary = { status: "missing", path: aiSummariesPath, message: `no record in ${aiSummariesPath}` };
  } else {
    const entry = aiRes.data[id];
    aiSummary = {
      status: "ok",
      path: aiSummariesPath,
      ...(isRecord(entry) && typeof entry.title === "string" ? { title: entry.title } : {}),
      ...(isRecord(entry) && typeof entry.text === "string" ? { textChars: entry.text.length } : {}),
    };
  }

  const listingRes = readJsonFileSafe<unknown>(listingDecisionsPath, rootDir);
  let listingDecision: CoinDossier["entity"]["listingDecision"];
  if (listingRes.status !== "ok") {
    listingDecision = { status: listingRes.status, path: listingDecisionsPath, message: listingRes.message };
  } else if (isRecord(listingRes.data) && isRecord(listingRes.data.listingClassById)) {
    if (Object.hasOwn(listingRes.data.listingClassById, id)) {
      listingDecision = {
        status: "ok",
        path: listingDecisionsPath,
        entry: {
          id,
          listingClass: listingRes.data.listingClassById[id],
          ...(typeof listingRes.data.policyVersion === "string" ? { policyVersion: listingRes.data.policyVersion } : {}),
        },
      };
    } else {
      listingDecision = { status: "missing", path: listingDecisionsPath, message: `no record in ${listingDecisionsPath}` };
    }
  } else if (Array.isArray(listingRes.data) || (isRecord(listingRes.data) && Array.isArray(listingRes.data.decisions))) {
    const list: unknown[] = Array.isArray(listingRes.data) ? listingRes.data : (listingRes.data.decisions as unknown[]);
    const found = list.find((item) => isRecord(item) && (item.id === id || item.assetId === id || item.coinId === id));
    listingDecision = found
      ? { status: "ok", path: listingDecisionsPath, entry: found }
      : { status: "missing", path: listingDecisionsPath, message: `no record in ${listingDecisionsPath}` };
  } else {
    listingDecision = {
      status: "error",
      path: listingDecisionsPath,
      message: `read failed (${listingDecisionsPath}): unrecognized listing-decisions shape`,
    };
  }

  const ledgerSection = summarizeLedgerForCoin(id, rootDir);

  return {
    id,
    editablePaths: {
      base: bundle.base.path,
      reserves: bundle.sidecars.reserves.path,
      compliance: bundle.sidecars.compliance.path,
      mint: bundle.sidecars["mint-authority"].path,
      ...(mintSidecar.status === "ok" && mintSidecar.data.mintAuthorityProofs
        ? { mintProofs: `${STABLECOIN_DOMAIN_SOURCE_DIR}/mint-authority-proofs/${id}.json` } : {}),
      v9Transfers: `shared/data/safety-score-v9/transfer-review-overlays/${id}.json`,
      v9ReserveBounds: `shared/data/safety-score-v9/reserve-bound-facts/${id}.json`,
      risk: bundle.sidecars["risk-review"].path,
      v9Gaps: `shared/data/safety-score-v9/evidence-gap-classifications/${id}.json`,
      v9Incidents: `shared/data/safety-score-v9/incident-reviews/${id}.json`,
      v9Mechanism: `shared/data/safety-score-v9/mechanism-review-overlays/${id}.json`,
      supply: "shared/lib/onchain-supply-probe.ts",
      annotations: annotationsPath,
    },
    base: {
      status: bundle.base.status,
      path: bundle.base.path,
      ...(bundle.base.status !== "ok" ? { message: bundle.base.message } : { summary: baseSummary }),
    },
    reserves: reservesSection,
    compliance: complianceSection,
    mint: mintSection,
    risk: riskSection,
    v9: v9Section,
    supply: supplySection,
    shock: shockSection,
    entity: {
      entitiesPath,
      entitiesStatus,
      ...(entitiesMessage ? { entitiesMessage } : {}),
      annotationsPath,
      aiSummariesPath,
      listingDecisionsPath,
      matchedEntities,
      annotations,
      aiSummary,
      listingDecision,
    },
    ledger: ledgerSection,
  };
}

function resolveGitCommitRef(ref: string, rootDir: string): string {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith("-")) {
    throw new Error(`Invalid Git revision: ${ref}`);
  }
  try {
    return execFileSync("git", ["rev-parse", "--verify", "--end-of-options", `${trimmed}^{commit}`], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    const stderr = error instanceof Error && "stderr" in error ? String((error as { stderr?: unknown }).stderr ?? "").trim() : "";
    throw new Error(`Invalid Git revision "${ref}"${stderr ? `: ${stderr}` : ""}`);
  }
}

function readGitJsonAtRef(ref: string | null, relPath: string, rootDir: string): FileReadResult<unknown> {
  if (ref === null) {
    return readJsonFileSafe(relPath, rootDir);
  }
  try {
    const out = execFileSync("git", ["show", "--end-of-options", `${ref}:${relPath}`], {
      cwd: rootDir,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: "ok", path: relPath, data: JSON.parse(out) as unknown };
  } catch (error) {
    const stderr = error instanceof Error && "stderr" in error ? String((error as { stderr?: unknown }).stderr ?? "") : "";
    if (/exists on disk, but not in|does not exist in|path .* does not exist/i.test(stderr)) {
      return { status: "missing", path: relPath, message: `no record in ${ref}:${relPath}` };
    }
    const detail = error instanceof Error ? error.message : String(error);
    return { status: "error", path: relPath, message: `read failed (${ref}:${relPath}): ${detail}` };
  }
}

function diffKeyedItems(
  beforeList: unknown,
  afterList: unknown,
  getKey: (item: unknown, idx: number) => string,
): { added: string[]; removed: string[]; modified: string[] } {
  const toMap = (list: unknown) => {
    const map = new Map<string, unknown>();
    const counts = new Map<string, number>();
    if (Array.isArray(list)) {
      list.forEach((item, idx) => {
        const baseKey = getKey(item, idx);
        const seen = counts.get(baseKey) ?? 0;
        counts.set(baseKey, seen + 1);
        const uniqueKey = seen === 0 ? baseKey : `${baseKey}#${seen + 1}`;
        map.set(uniqueKey, item);
      });
    } else if (isRecord(list)) {
      for (const [k, v] of Object.entries(list)) map.set(k, v);
    }
    return map;
  };
  const left = toMap(beforeList);
  const right = toMap(afterList);
  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];
  for (const key of new Set([...left.keys(), ...right.keys()])) {
    if (!left.has(key)) added.push(key);
    else if (!right.has(key)) removed.push(key);
    else if (!isDeepStrictEqual(left.get(key), right.get(key))) modified.push(key);
  }
  return { added: added.sort(), removed: removed.sort(), modified: modified.sort() };
}

function mintControlIdentityKey(item: unknown, idx: number): string {
  if (!isRecord(item)) return String(idx);
  const chain = String(item.chain ?? item.chainId ?? "");
  const addr = String(item.address ?? item.contractAddress ?? "");
  const role = String(item.role ?? item.kind ?? item.controlType ?? "");
  const label = String(item.id ?? item.controlId ?? item.label ?? item.name ?? "");
  const parts = [chain, addr, role, label].filter(Boolean);
  return parts.length > 0 ? parts.join("|") : String(idx);
}

function extractCoinGlobalCoverage(
  globalData: unknown,
  coinId: string,
  coinShardData: unknown,
): { providerReviews: Map<string, unknown>; referencedObservations: Map<string, unknown> } {
  const providerReviews = new Map<string, unknown>();
  const referencedObservations = new Map<string, unknown>();
  if (!isRecord(globalData)) return { providerReviews, referencedObservations };

  const refIds = new Set<string>();
  if (isRecord(coinShardData)) {
    const refs = collectReferencedObservationIds(coinShardData);
    for (const sid of refs.sourceIds) refIds.add(sid);
    for (const sid of refs.surfaceIds) refIds.add(sid);
  }

  for (const key of ["entries", "incidents", "negativeReviews", "overlays"]) {
    const list = globalData[key];
    if (!Array.isArray(list)) continue;
    for (const [idx, row] of list.entries()) {
      if (!isRecord(row)) continue;
      const scope = isRecord(row.scope) ? row.scope : null;
      const matched =
        row.assetId === coinId
        || scope?.assetId === coinId
        || (Array.isArray(scope?.assetIds) && scope.assetIds.includes(coinId))
        || (Array.isArray(scope?.coveredRoutes) && scope.coveredRoutes.some((r) => isRecord(r) && r.assetId === coinId));
      if (!matched) continue;
      const rid = String(row.reviewId ?? row.id ?? row.incidentId ?? row.overlayId ?? `${key}:${idx}`);
      providerReviews.set(`${key}:${rid}`, row);
      const rowRefs = collectReferencedObservationIds(row);
      for (const sid of rowRefs.sourceIds) refIds.add(sid);
      for (const sid of rowRefs.surfaceIds) refIds.add(sid);
    }
  }

  for (const obsKey of ["sourceObservations", "searchedSurfaceObservations"]) {
    const list = globalData[obsKey];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (isRecord(item) && typeof item.id === "string" && refIds.has(item.id)) {
        referencedObservations.set(`${obsKey}:${item.id}`, item);
      }
    }
  }

  return { providerReviews, referencedObservations };
}

function formatKeyedDelta(label: string, delta: { added: string[]; removed: string[]; modified: string[] }): string | null {
  const parts: string[] = [];
  if (delta.added.length) parts.push(`+${delta.added.length} added`);
  if (delta.removed.length) parts.push(`-${delta.removed.length} removed`);
  if (delta.modified.length) parts.push(`~${delta.modified.length} modified`);
  if (parts.length === 0) return null;
  const sample = [...delta.added, ...delta.modified, ...delta.removed].slice(0, 5);
  return `${label}: ${parts.join(", ")} (sample: ${sample.join(", ")})`;
}

function readMintAuthorityAtRef(
  ref: string | null,
  id: string,
  rootDir: string,
): FileReadResult<unknown> {
  const mintPath = `${STABLECOIN_DOMAIN_SOURCE_DIR}/mint-authority/${id}.json`;
  const primary = readGitJsonAtRef(ref, mintPath, rootDir);
  if (primary.status !== "ok") return primary;
  if (!isRecord(primary.data)) {
    return {
      status: "error",
      path: mintPath,
      message: `read failed (${ref ?? "WORKTREE"}:${mintPath}): malformed mint authority sidecar`,
    };
  }
  if (primary.data.id !== id) {
    return {
      status: "error",
      path: mintPath,
      message: `read failed (${ref ?? "WORKTREE"}:${mintPath}): mint authority sidecar id mismatch (expected ${id}, got ${String(primary.data.id)})`,
    };
  }
  if (!Object.hasOwn(primary.data, "mintAuthorityProofs")) return primary;
  const pointer = primary.data.mintAuthorityProofs;
  const expectedPointer = `mint-authority-proofs/${id}.json`;
  if (pointer !== expectedPointer) {
    return {
      status: "error",
      path: mintPath,
      message: `read failed (${ref ?? "WORKTREE"}:${mintPath}): invalid mintAuthorityProofs pointer "${String(pointer)}"`,
    };
  }
  const proofPath = `${STABLECOIN_DOMAIN_SOURCE_DIR}/${expectedPointer}`;
  const proof = readGitJsonAtRef(ref, proofPath, rootDir);
  if (proof.status !== "ok") {
    return {
      status: "error",
      path: proofPath,
      message: proof.status === "error"
        ? proof.message
        : `read failed (${ref ?? "WORKTREE"}:${proofPath}): missing mint authority proof companion`,
    };
  }
  if (!isRecord(proof.data) || !isRecord(proof.data.mintAuthority) || !isRecord(primary.data.mintAuthority)) {
    return {
      status: "error",
      path: proofPath,
      message: `read failed (${ref ?? "WORKTREE"}:${proofPath}): malformed mint authority proof companion`,
    };
  }
  if (proof.data.id !== id) {
    return {
      status: "error",
      path: proofPath,
      message: `read failed (${ref ?? "WORKTREE"}:${proofPath}): mint authority proof id mismatch (expected ${id}, got ${String(proof.data.id)})`,
    };
  }
  for (const key of Object.keys(proof.data.mintAuthority)) {
    if (Object.hasOwn(primary.data.mintAuthority, key)) {
      return {
        status: "error",
        path: proofPath,
        message: `read failed (${ref ?? "WORKTREE"}:${proofPath}): duplicate mintAuthority.${key} across primary and proof companion`,
      };
    }
  }
  const { mintAuthorityProofs: _pointer, ...rest } = primary.data;
  return {
    status: "ok",
    path: mintPath,
    data: {
      ...rest,
      mintAuthority: { ...primary.data.mintAuthority, ...proof.data.mintAuthority },
    },
  };
}

function validateV9ShardAtRef(
  ref: string | null,
  id: string,
  family: V9ShardFamilySummary["family"],
  result: FileReadResult<unknown>,
): FileReadResult<unknown> {
  if (result.status !== "ok") return result;
  const malformed = findMalformedV9PayloadReason(family, result.data, false);
  if (malformed) {
    return {
      status: "error",
      path: result.path,
      message: `read failed (${ref ?? "WORKTREE"}:${result.path}): malformed ${family} shard (${malformed})`,
    };
  }
  if (family === "reserve-bound-facts" && isRecord(result.data) && result.data.assetId !== id) {
    return {
      status: "error",
      path: result.path,
      message: `read failed (${ref ?? "WORKTREE"}:${result.path}): reserve-bound-facts assetId mismatch (expected ${id}, got ${String(result.data.assetId)})`,
    };
  }
  return result;
}

function readV9ShardedOrMonolithAtRef(
  ref: string | null,
  id: string,
  family: "transfer-review-overlays" | "reserve-bound-facts",
  rootDir: string,
): FileReadResult<unknown> {
  const shardPath = `shared/data/safety-score-v9/${family}/${id}.json`;
  const shard = readGitJsonAtRef(ref, shardPath, rootDir);
  if (shard.status !== "missing") return validateV9ShardAtRef(ref, id, family, shard);

  const globalPath = `shared/data/safety-score-v9/${family}/global.json`;
  const globalShard = readGitJsonAtRef(ref, globalPath, rootDir);
  if (globalShard.status === "ok") return shard;
  if (globalShard.status === "error") return globalShard;

  const monolithPath = `shared/data/safety-score-v9/${family}-v1.json`;
  const monolith = readGitJsonAtRef(ref, monolithPath, rootDir);
  if (monolith.status !== "ok") return monolith;
  if (!isRecord(monolith.data)) {
    return {
      status: "error",
      path: monolithPath,
      message: `read failed (${ref ?? "WORKTREE"}:${monolithPath}): malformed ${family} monolith`,
    };
  }
  if (family === "transfer-review-overlays") {
    if (!Array.isArray(monolith.data.reviews)) {
      return {
        status: "error",
        path: monolithPath,
        message: `read failed (${ref ?? "WORKTREE"}:${monolithPath}): expected reviews array`,
      };
    }
    const reviews = monolith.data.reviews.filter((row) => isRecord(row) && row.assetId === id);
    return reviews.length > 0
      ? { status: "ok", path: shardPath, data: { reviews } }
      : { status: "missing", path: shardPath, message: `no record in ${ref ?? "WORKTREE"}:${monolithPath}` };
  }
  if (!isRecord(monolith.data.assets)) {
    return {
      status: "error",
      path: monolithPath,
      message: `read failed (${ref ?? "WORKTREE"}:${monolithPath}): expected assets map`,
    };
  }
  if (!Object.hasOwn(monolith.data.assets, id)) {
    return { status: "missing", path: shardPath, message: `no record in ${ref ?? "WORKTREE"}:${monolithPath}` };
  }
  const facts = monolith.data.assets[id];
  if (!Array.isArray(facts)) {
    return {
      status: "error",
      path: monolithPath,
      message: `read failed (${ref ?? "WORKTREE"}:${monolithPath}): expected facts array for ${id}`,
    };
  }
  const maturityPresentation = isRecord(monolith.data.maturityPresentations)
    ? monolith.data.maturityPresentations[id]
    : undefined;
  return {
    status: "ok",
    path: shardPath,
    data: {
      assetId: id,
      ...(maturityPresentation !== undefined ? { maturityPresentation } : {}),
      facts,
    },
  };
}

export function diffCoinSemantic(
  id: string,
  rangeSpec: string,
  rootDir = process.cwd(),
): CoinSemanticDiff {
  if (!VALID_COIN_ID_RE.test(id) || id === "global") {
    throw new Error(`Invalid stablecoin ID: ${id}`);
  }
  const findings: SemanticDiffFinding[] = [];
  const readErrors: string[] = [];

  let displayBase: string;
  let displayHead: string;
  let baseCommit: string;
  let headCommit: string | null;

  try {
    const separatorMatches = rangeSpec.match(/\.{2,}/g) ?? [];
    if (separatorMatches.length > 1 || separatorMatches.some((sep) => sep.length > 3)) {
      throw new Error(`Invalid Git range "${rangeSpec}": repeated or malformed range separator`);
    }
    if (rangeSpec.includes("...")) {
      const [rawBase, rawHead] = rangeSpec.split("...", 2);
      displayBase = rawBase || "HEAD";
      displayHead = rawHead || "WORKTREE";
      const leftCommit = resolveGitCommitRef(displayBase, rootDir);
      headCommit = rawHead ? resolveGitCommitRef(rawHead, rootDir) : null;
      const rightTarget = headCommit ?? resolveGitCommitRef("HEAD", rootDir);
      baseCommit = execFileSync("git", ["merge-base", "--end-of-options", leftCommit, rightTarget], {
        cwd: rootDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    } else if (rangeSpec.includes("..")) {
      const [rawBase, rawHead] = rangeSpec.split("..", 2);
      displayBase = rawBase || "HEAD";
      displayHead = rawHead || "WORKTREE";
      baseCommit = resolveGitCommitRef(displayBase, rootDir);
      headCommit = rawHead ? resolveGitCommitRef(rawHead, rootDir) : null;
    } else {
      displayBase = rangeSpec;
      displayHead = "WORKTREE";
      baseCommit = resolveGitCommitRef(rangeSpec, rootDir);
      headCommit = null;
    }
  } catch (error) {
    return {
      id,
      baseRef: rangeSpec,
      headRef: "INVALID",
      findings: [],
      readErrors: [error instanceof Error ? error.message : String(error)],
    };
  }

  const fileTargets: Array<{
    group: string;
    path: string;
    kind: "base" | "reserves" | "mint" | "generic" | "v9-shard";
    globalPath?: string;
    readAtRef?: (ref: string | null) => FileReadResult<unknown>;
  }> = [
    { group: "Base coin", path: `shared/data/stablecoins/coins/${id}.json`, kind: "base" },
    { group: "Reserves", path: `shared/data/stablecoins/domains/reserves/${id}.json`, kind: "reserves" },
    { group: "Compliance", path: `shared/data/stablecoins/domains/compliance/${id}.json`, kind: "generic" },
    {
      group: "Mint authority",
      path: `shared/data/stablecoins/domains/mint-authority/${id}.json`,
      kind: "mint",
      readAtRef: (ref) => readMintAuthorityAtRef(ref, id, rootDir),
    },
    {
      group: "V9 transfer reviews",
      path: `shared/data/safety-score-v9/transfer-review-overlays/${id}.json`,
      kind: "v9-shard",
      readAtRef: (ref) => readV9ShardedOrMonolithAtRef(ref, id, "transfer-review-overlays", rootDir),
    },
    {
      group: "V9 reserve bounds",
      path: `shared/data/safety-score-v9/reserve-bound-facts/${id}.json`,
      kind: "v9-shard",
      readAtRef: (ref) => readV9ShardedOrMonolithAtRef(ref, id, "reserve-bound-facts", rootDir),
    },
    { group: "Risk review", path: `shared/data/stablecoins/domains/risk-review/${id}.json`, kind: "generic" },
    {
      group: "V9 evidence gaps",
      path: `shared/data/safety-score-v9/evidence-gap-classifications/${id}.json`,
      kind: "v9-shard",
      globalPath: "shared/data/safety-score-v9/evidence-gap-classifications/global.json",
      readAtRef: (ref) => validateV9ShardAtRef(
        ref,
        id,
        "evidence-gap-classifications",
        readGitJsonAtRef(ref, `shared/data/safety-score-v9/evidence-gap-classifications/${id}.json`, rootDir),
      ),
    },
    {
      group: "V9 incident reviews",
      path: `shared/data/safety-score-v9/incident-reviews/${id}.json`,
      kind: "v9-shard",
      globalPath: "shared/data/safety-score-v9/incident-reviews/global.json",
      readAtRef: (ref) => validateV9ShardAtRef(
        ref,
        id,
        "incident-reviews",
        readGitJsonAtRef(ref, `shared/data/safety-score-v9/incident-reviews/${id}.json`, rootDir),
      ),
    },
    {
      group: "V9 mechanism overlays",
      path: `shared/data/safety-score-v9/mechanism-review-overlays/${id}.json`,
      kind: "v9-shard",
      globalPath: "shared/data/safety-score-v9/mechanism-review-overlays/global.json",
      readAtRef: (ref) => validateV9ShardAtRef(
        ref,
        id,
        "mechanism-review-overlays",
        readGitJsonAtRef(ref, `shared/data/safety-score-v9/mechanism-review-overlays/${id}.json`, rootDir),
      ),
    },
  ];

  let anyTargetPresent = false;
  for (const target of fileTargets) {
    const before = target.readAtRef ? target.readAtRef(baseCommit) : readGitJsonAtRef(baseCommit, target.path, rootDir);
    const after = target.readAtRef ? target.readAtRef(headCommit) : readGitJsonAtRef(headCommit, target.path, rootDir);
    if (before.status === "ok" || after.status === "ok") anyTargetPresent = true;
    if (before.status === "error") readErrors.push(before.message);
    if (after.status === "error") readErrors.push(after.message);

    // For V9 shards, also compare global.json provider coverage & referenced shared observations at both revisions.
    if (target.globalPath) {
      const globalBefore = readGitJsonAtRef(baseCommit, target.globalPath, rootDir);
      const globalAfter = readGitJsonAtRef(headCommit, target.globalPath, rootDir);
      if (globalBefore.status === "error") readErrors.push(globalBefore.message);
      if (globalAfter.status === "error") readErrors.push(globalAfter.message);
      if (globalBefore.status !== "error" && globalAfter.status !== "error") {
        const leftCov = extractCoinGlobalCoverage(
          globalBefore.status === "ok" ? globalBefore.data : null,
          id,
          before.status === "ok" ? before.data : null,
        );
        const rightCov = extractCoinGlobalCoverage(
          globalAfter.status === "ok" ? globalAfter.data : null,
          id,
          after.status === "ok" ? after.data : null,
        );
        const providerDelta = diffKeyedItems(
          Object.fromEntries(leftCov.providerReviews),
          Object.fromEntries(rightCov.providerReviews),
          (_, idx) => String(idx),
        );
        const providerSummary = formatKeyedDelta("global provider coverage", providerDelta);
        if (providerSummary) {
          findings.push({ group: target.group, path: target.globalPath, summary: providerSummary });
        }
        if (before.status !== "error" && after.status !== "error") {
          const obsDelta = diffKeyedItems(
            Object.fromEntries(leftCov.referencedObservations),
            Object.fromEntries(rightCov.referencedObservations),
            (_, idx) => String(idx),
          );
          const obsSummary = formatKeyedDelta("global referenced observations", obsDelta);
          if (obsSummary) {
            findings.push({ group: target.group, path: target.globalPath, summary: obsSummary });
          }
        }
      }
    }

    if (before.status === "missing" && after.status === "missing") continue;
    if (before.status === "error" || after.status === "error") continue;
    if (before.status === "missing" && after.status === "ok") {
      findings.push({ group: target.group, path: target.path, summary: "file added" });
      continue;
    }
    if (before.status === "ok" && after.status === "missing") {
      findings.push({ group: target.group, path: target.path, summary: "file removed" });
      continue;
    }
    if (before.status !== "ok" || after.status !== "ok") continue;
    if (isDeepStrictEqual(before.data, after.data)) continue;

    const beforeFindingsCount = findings.length;

    if (target.kind === "mint" && isRecord(before.data) && isRecord(after.data)) {
      const maBefore = isRecord(before.data.mintAuthority) ? before.data.mintAuthority : before.data;
      const maAfter = isRecord(after.data.mintAuthority) ? after.data.mintAuthority : after.data;
      const keys = new Set([...Object.keys(maBefore), ...Object.keys(maAfter)]);
      for (const key of [...keys].sort()) {
        if (isDeepStrictEqual(maBefore[key], maAfter[key])) continue;
        if (key === "controls") {
          const delta = diffKeyedItems(maBefore.controls, maAfter.controls, mintControlIdentityKey);
          const summary = formatKeyedDelta("controls", delta);
          if (summary) findings.push({ group: target.group, path: target.path, summary });
        } else if (key === "executionCertificates") {
          const delta = diffKeyedItems(maBefore.executionCertificates, maAfter.executionCertificates, (_, idx) => String(idx));
          const summary = formatKeyedDelta("executionCertificates", delta) ?? "executionCertificates updated";
          findings.push({ group: target.group, path: target.path, summary });
        } else if (key === "authorityGraph") {
          const bNodes = isRecord(maBefore.authorityGraph) && Array.isArray(maBefore.authorityGraph.nodes) ? maBefore.authorityGraph.nodes.length : 0;
          const aNodes = isRecord(maAfter.authorityGraph) && Array.isArray(maAfter.authorityGraph.nodes) ? maAfter.authorityGraph.nodes.length : 0;
          const bEdges = isRecord(maBefore.authorityGraph) && Array.isArray(maBefore.authorityGraph.edges) ? maBefore.authorityGraph.edges.length : 0;
          const aEdges = isRecord(maAfter.authorityGraph) && Array.isArray(maAfter.authorityGraph.edges) ? maAfter.authorityGraph.edges.length : 0;
          findings.push({
            group: target.group,
            path: target.path,
            summary: `authorityGraph updated (nodes: ${bNodes} -> ${aNodes}, edges: ${bEdges} -> ${aEdges})`,
          });
        } else if (key === "governedIssuance" || key === "operationalIssuance") {
          const delta = diffKeyedItems(maBefore[key], maAfter[key], (_, idx) => String(idx));
          findings.push({
            group: target.group,
            path: target.path,
            summary: formatKeyedDelta(key, delta) ?? `${key} updated`,
          });
        } else {
          findings.push({
            group: target.group,
            path: target.path,
            summary: `${key}: ${summarizeScalar(maBefore[key])} -> ${summarizeScalar(maAfter[key])}`,
          });
        }
      }
    } else if (target.kind === "reserves" && isRecord(before.data) && isRecord(after.data)) {
      const sliceDelta = diffKeyedItems(before.data.reserves, after.data.reserves, (item, idx) =>
        isRecord(item) ? String(item.sourceKey ?? item.name ?? idx) : String(idx));
      const sliceSummary = formatKeyedDelta("reserves", sliceDelta);
      if (sliceSummary) findings.push({ group: target.group, path: target.path, summary: sliceSummary });
      for (const key of [...new Set([...Object.keys(before.data), ...Object.keys(after.data)])].sort()) {
        if (key === "id" || key === "reserves") continue;
        if (isDeepStrictEqual(before.data[key], after.data[key])) continue;
        findings.push({
          group: target.group,
          path: target.path,
          summary: `${key}: ${summarizeScalar(before.data[key])} -> ${summarizeScalar(after.data[key])}`,
        });
      }
    } else if (target.kind === "v9-shard" && isRecord(before.data) && isRecord(after.data)) {
      for (const listKey of ["entries", "incidents", "negativeReviews", "overlays", "reviews", "facts", "sourceObservations", "searchedSurfaceObservations"]) {
        if (isDeepStrictEqual(before.data[listKey], after.data[listKey])) continue;
        const delta = diffKeyedItems(before.data[listKey], after.data[listKey], (item, idx) =>
          isRecord(item) ? String(item.id ?? item.reviewId ?? item.incidentId ?? item.overlayId ?? item.factKey ?? item.assetId ?? idx) : String(idx));
        const summary = formatKeyedDelta(listKey, delta);
        if (summary) findings.push({ group: target.group, path: target.path, summary });
      }
      if (!isDeepStrictEqual(before.data.maturityPresentation, after.data.maturityPresentation)) {
        findings.push({
          group: target.group,
          path: target.path,
          summary: `maturityPresentation: ${summarizeScalar(before.data.maturityPresentation)} -> ${summarizeScalar(after.data.maturityPresentation)}`,
        });
      }
    } else if (isRecord(before.data) && isRecord(after.data)) {
      const leftData = before.data;
      const rightData = after.data;
      const changedKeys = [...new Set([...Object.keys(leftData), ...Object.keys(rightData)])]
        .filter((key) => key !== "id" && !isDeepStrictEqual(leftData[key], rightData[key]))
        .sort();
      for (const key of changedKeys) {
        findings.push({
          group: target.group,
          path: target.path,
          summary: `${key}: ${summarizeScalar(leftData[key])} -> ${summarizeScalar(rightData[key])}`,
        });
      }
    }

    if (findings.length === beforeFindingsCount) {
      findings.push({ group: target.group, path: target.path, summary: "updated" });
    }
  }

  if (!anyTargetPresent && findings.length === 0 && readErrors.length === 0) {
    readErrors.push(`no record for ${id} at ${displayBase} or ${displayHead}`);
  }

  return {
    id,
    baseRef: displayBase,
    headRef: displayHead,
    findings,
    readErrors,
  };
}

function summarizeScalar(value: unknown): string {
  if (value === undefined) return "absent";
  if (value === null) return "null";
  if (typeof value === "string") return value.length > 80 ? `${value.slice(0, 77)}...` : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `Array(${value.length})`;
  if (isRecord(value)) return `Object(${Object.keys(value).length} keys)`;
  return String(value);
}

export function queryDocSection(
  target: string,
  options: { rootDir?: string; tocOnly?: boolean } = {},
): DocQueryResult {
  const rootDir = options.rootDir ?? process.cwd();
  const hashIdx = target.indexOf("#");
  const rawPath = hashIdx >= 0 ? target.slice(0, hashIdx) : target;
  const anchor = hashIdx >= 0 ? target.slice(hashIdx + 1) : undefined;

  const absPath = resolve(rootDir, rawPath);
  const relPath = relative(resolve(rootDir), absPath).replace(/\\/g, "/");
  if (!relPath || relPath.startsWith("..") || relPath.startsWith("/")) {
    throw new Error(`Document path resolves outside repository: ${rawPath}`);
  }
  if (!/\.mdx?$/i.test(relPath)) {
    throw new Error(`Only Markdown documents (.md, .mdx) may be queried: ${relPath}`);
  }
  if (!existsSync(absPath)) {
    throw new Error(`Document not found: ${relPath}`);
  }
  const st = statSync(absPath);
  if (!st.isFile()) {
    throw new Error(`Document path is not a regular file: ${relPath}`);
  }
  const realRoot = realpathSync(resolve(rootDir));
  const realTarget = realpathSync(absPath);
  const realRel = relative(realRoot, realTarget).replace(/\\/g, "/");
  if (!realRel || realRel.startsWith("..") || realRel.startsWith("/") || !/\.mdx?$/i.test(realRel)) {
    throw new Error(`Document real path resolves outside allowed Markdown repository files: ${rawPath}`);
  }

  const content = readFileSync(absPath, "utf8");
  const parsed = parseMarkdownSections(content);
  const toc: DocTocEntry[] = [];
  const stack: Array<{ level: number; heading: string }> = [];

  for (const [slug, range] of parsed.sections.entries()) {
    const headingLine = parsed.lines[range.startLine] ?? "";
    const atx = /^ {0,3}(#{1,6})[ \t]+(.*)$/.exec(headingLine);
    let level = 2;
    let headingText = slug;
    if (atx) {
      level = atx[1].length;
      headingText = atx[2].replace(/[ \t]+#+[ \t]*$/, "").trim();
    } else {
      const nextLine = parsed.lines[range.startLine + 1] ?? "";
      level = /^ {0,3}=+/.test(nextLine) ? 1 : 2;
      headingText = headingLine.trim() || slug;
    }
    while (stack.length > 0 && stack[stack.length - 1]!.level >= level) {
      stack.pop();
    }
    const breadcrumbs = [...stack.map((item) => item.heading), headingText];
    stack.push({ level, heading: headingText });

    const slice = content.slice(range.start, range.end);
    toc.push({
      anchor: slug,
      level,
      heading: headingText,
      breadcrumbs,
      startLine: range.startLine + 1,
      endLine: range.endLine,
      bytes: Buffer.byteLength(slice, "utf8"),
    });
  }

  const result: DocQueryResult = {
    path: relPath,
    totalBytes: Buffer.byteLength(content, "utf8"),
    totalLines: parsed.lines.length,
    toc,
  };

  if (anchor !== undefined && !options.tocOnly) {
    const range: MarkdownSectionRange | undefined = parsed.sections.get(anchor);
    if (!range) {
      const suggestions = toc
        .filter((entry) => entry.anchor.includes(anchor) || anchor.includes(entry.anchor))
        .slice(0, 5)
        .map((entry) => `#${entry.anchor}`);
      const hint = suggestions.length > 0 ? ` Closest: ${suggestions.join(", ")}` : "";
      throw new Error(`Missing Markdown anchor #${anchor} in ${relPath}.${hint}`);
    }
    const tocEntry = toc.find((entry) => entry.anchor === anchor);
    const slice = content.slice(range.start, range.end).trimEnd();
    result.section = {
      anchor,
      breadcrumbs: tocEntry?.breadcrumbs ?? [anchor],
      startLine: range.startLine + 1,
      endLine: range.endLine,
      bytes: Buffer.byteLength(slice, "utf8"),
      content: slice,
    };
  }

  return result;
}

function parseDecimalVersion(version: string): number | null {
  const cleaned = version.replace(/^v/i, "").trim();
  const parts = cleaned.split(".");
  if (parts.length > 2 || parts.some((part) => !/^\d+$/.test(part))) return null;
  const parsed = Number.parseFloat(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
}

function compareDecimalVersions(a: string, b: string): number {
  const numA = parseDecimalVersion(a);
  const numB = parseDecimalVersion(b);
  if (numA !== null && numB !== null && numA !== numB) {
    return numA - numB;
  }
  return a.localeCompare(b);
}

function matchesMethodologyVersion(entryVersion: string, requestedVersion: string): boolean {
  if (entryVersion === requestedVersion) return true;
  if (!requestedVersion.includes(".")) {
    return entryVersion.startsWith(`${requestedVersion}.`);
  }
  const entryNum = parseDecimalVersion(entryVersion);
  const reqNum = parseDecimalVersion(requestedVersion);
  return entryNum !== null && reqNum !== null && entryNum === reqNum;
}

function compareMethodologyShardNames(a: string, b: string): number {
  const numPrefix = (name: string): number | null => {
    const stem = name.replace(/\.json$/i, "").replace(/^v/i, "");
    const match = /^\d+/.exec(stem);
    if (!match) return null;
    const major = Number.parseInt(match[0], 10);
    return Number.isFinite(major) ? major : null;
  };
  const na = numPrefix(a);
  const nb = numPrefix(b);
  if (na !== null && nb !== null && na !== nb) return na - nb;
  return a.localeCompare(b);
}

function parseMethodologyShardEntries(data: unknown): MethodologyQueryResult["entries"] {
  if (!Array.isArray(data)) return [];
  return data
    .filter(isRecord)
    .map((row) => ({
      version: String(row.version ?? "unknown"),
      ...(typeof row.date === "string" ? { date: row.date } : {}),
      ...(typeof row.title === "string" ? { title: row.title } : {}),
      ...(typeof row.summary === "string" ? { summary: row.summary } : {}),
      impactCount: Array.isArray(row.impact) ? row.impact.length : 0,
      moverCount: Array.isArray(row.movers) ? row.movers.length : 0,
    }))
    .sort((a, b) => compareDecimalVersions(b.version, a.version));
}

export function queryMethodologyLane(
  laneQuery: string,
  options: { rootDir?: string; version?: string } = {},
): MethodologyQueryResult {
  const rootDir = options.rootDir ?? process.cwd();
  const normalized = laneQuery.trim().toLowerCase();
  const lane = METHODOLOGY_LANES.find(
    (entry) =>
      entry.key === normalized
      || entry.markdownKey === normalized
      || entry.feedKey === normalized
      || ("citationId" in entry && entry.citationId === normalized),
  );
  if (!lane) {
    const available = METHODOLOGY_LANES.map((entry) => entry.key).join(", ");
    throw new Error(`Unknown methodology lane "${laneQuery}". Available lanes: ${available}`);
  }

  const changelogDirAbs = resolve(rootDir, lane.changelogDirectory);
  const shards = existsSync(changelogDirAbs)
    ? readdirSync(changelogDirAbs)
        .filter((name) => name.endsWith(".json"))
        .sort(compareMethodologyShardNames)
    : [];

  let currentVersion: string | null = null;
  let readError: string | undefined;
  const latestShard = shards.at(-1) ?? null;
  let latestParsed: MethodologyQueryResult["entries"] = [];
  if (latestShard) {
    const latestRes = readJsonFileSafe<unknown>(`${lane.changelogDirectory}/${latestShard}`, rootDir);
    if (latestRes.status !== "ok") {
      readError = latestRes.message;
    } else {
      latestParsed = parseMethodologyShardEntries(latestRes.data);
      currentVersion = latestParsed[0]?.version ?? null;
    }
  }

  const requestedVersion = options.version?.replace(/^v/i, "").trim();
  let selectedShard: string | null = latestShard;
  let entries: MethodologyQueryResult["entries"] = [];
  let versionNotFound = false;

  if (requestedVersion) {
    const major = requestedVersion.split(".")[0];
    selectedShard =
      shards.find((s) => s === `v${requestedVersion}.json` || s === `${requestedVersion}.json`)
      ?? shards.find((s) => s === `v${major}.json` || s.startsWith(`v${major}-`))
      ?? null;
    if (!selectedShard) {
      if (!readError) versionNotFound = true;
    } else {
      let shardReadFailed = false;
      const parsed = selectedShard === latestShard
        ? (readError ? ((shardReadFailed = true), []) : latestParsed)
        : (() => {
            const res = readJsonFileSafe<unknown>(`${lane.changelogDirectory}/${selectedShard}`, rootDir);
            if (res.status !== "ok") {
              readError = res.message;
              shardReadFailed = true;
              return [];
            }
            return parseMethodologyShardEntries(res.data);
          })();
      if (!shardReadFailed) {
        const exact = parsed.filter((entry) => matchesMethodologyVersion(entry.version, requestedVersion));
        if (exact.length > 0) {
          entries = exact;
        } else if (!readError) {
          versionNotFound = true;
        }
      }
    }
  } else {
    entries = latestParsed.slice(0, 6);
  }

  return {
    lane: {
      key: lane.key,
      prefix: lane.prefix,
      displayTitle: lane.displayTitle,
      changelogDirectory: lane.changelogDirectory,
      methodologyAnchor: lane.methodologyAnchor,
      docsPath: lane.docsPath,
      publicPath: lane.publicPath,
      documents: lane.documents,
      sources: lane.sources,
      syncCommand: "npm run methodology:sync",
    },
    shards: shards.map((s) => `${lane.changelogDirectory}/${s}`),
    selectedShard: selectedShard ? `${lane.changelogDirectory}/${selectedShard}` : null,
    currentVersion,
    ...(requestedVersion ? { requestedVersion } : {}),
    ...(versionNotFound ? { versionNotFound: true } : {}),
    entries,
    ...(readError ? { readError } : {}),
  };
}

export function queryDepegEvents(options: {
  coin?: string;
  event?: string;
  from?: string;
  to?: string;
  limit?: number;
  rootDir?: string;
} = {}): DepegQueryResult {
  const rootDir = options.rootDir ?? process.cwd();
  const dataDir = "data/depeg-events";
  const absDir = resolve(rootDir, dataDir);
  // Read and SHA-256 verify shards once; parse the exact verified bytes (no TOCTOU reopen).
  const { capture, shardBytes }: { capture: DepegLedgerCapture; shardBytes: Map<string, Buffer> } =
    readDepegLedgerCaptureWithShards(absDir);

  const fromSec = options.from ? Math.floor(Date.parse(options.from) / 1000) : null;
  const toSec = options.to ? Math.floor(Date.parse(options.to) / 1000) : null;
  if (options.from && Number.isNaN(fromSec)) {
    throw new Error(`Invalid --from ISO date: ${options.from}`);
  }
  if (options.to && Number.isNaN(toSec)) {
    throw new Error(`Invalid --to ISO date: ${options.to}`);
  }
  const fromYear = fromSec !== null ? new Date(fromSec * 1000).getUTCFullYear() : null;
  const toYear = toSec !== null ? new Date(toSec * 1000).getUTCFullYear() : null;
  const limit = Math.max(1, Math.min(options.limit ?? 25, 200));

  const shardNames = [...shardBytes.keys()]
    .sort()
    .reverse()
    .filter((name) => {
      const year = Number.parseInt(name.slice(0, 4), 10);
      if (fromYear !== null && year < fromYear) return false;
      if (toYear !== null && year > toYear) return false;
      return true;
    });

  const matched: Array<Record<string, unknown>> = [];
  for (const name of shardNames) {
    const raw = JSON.parse(shardBytes.get(name)!.toString("utf8")) as unknown;
    if (!Array.isArray(raw)) continue;
    for (const item of raw) {
      if (!isRecord(item)) continue;
      if (options.coin && item.stablecoinId !== options.coin && item.symbol !== options.coin) continue;
      if (options.event && String(item.id) !== options.event && item.slug !== options.event) continue;
      const startedAt = typeof item.startedAt === "number" ? item.startedAt : null;
      if (fromSec !== null && (startedAt === null || startedAt < fromSec)) continue;
      if (toSec !== null && (startedAt === null || startedAt > toSec)) continue;
      matched.push({
        id: item.id,
        stablecoinId: item.stablecoinId,
        symbol: item.symbol,
        direction: item.direction,
        peakDeviationBps: item.peakDeviationBps,
        startedAt: startedAt !== null ? new Date(startedAt * 1000).toISOString() : null,
        endedAt: typeof item.endedAt === "number" ? new Date(item.endedAt * 1000).toISOString() : null,
        peakPrice: item.peakPrice,
        source: item.source,
        closeReason: item.closeReason ?? null,
        slug: item.slug ?? null,
        _startedAtSec: startedAt ?? 0,
      });
    }
  }

  matched.sort((a, b) => Number(b._startedAtSec) - Number(a._startedAtSec));
  const rows = matched.slice(0, limit).map((row) => {
    const copy = { ...row };
    delete copy._startedAtSec;
    return copy;
  });

  return {
    dataDir,
    capture: {
      captureId: capture.captureId,
      observedAtISO: capture.observedAtISO,
      methodologyVersionLabel: capture.methodologyVersionLabel,
      eventCount: capture.eventCount,
    },
    filters: {
      ...(options.coin ? { coin: options.coin } : {}),
      ...(options.event ? { event: options.event } : {}),
      ...(options.from ? { from: options.from } : {}),
      ...(options.to ? { to: options.to } : {}),
      limit,
    },
    shardsScanned: shardNames.map((name) => `${dataDir}/${name}`),
    totalMatched: matched.length,
    rows,
  };
}

function parseAdapterFetcherMapping(rootDir: string): Map<string, { path: string; exportName: string }> {
  const indexRel = "worker/src/cron/reserve-adapters/index.ts";
  const indexAbs = resolve(rootDir, indexRel);
  const result = new Map<string, { path: string; exportName: string }>();
  if (!existsSync(indexAbs)) return result;
  const source = readFileSync(indexAbs, "utf8");
  const entryRe = /(?:"([^"]+)"|([a-zA-Z0-9_]+))\s*:\s*lazyAdapter\s*\(\s*\(\)\s*=>\s*import\(\s*"\.\/([^"]+)"\s*\)\.then\(\s*\(mod\)\s*=>\s*mod\.([a-zA-Z0-9_]+)\s*\)/g;
  for (let match; (match = entryRe.exec(source));) {
    const key = match[1] ?? match[2];
    const relModule = match[3];
    const exportName = match[4];
    if (key && relModule && exportName) {
      result.set(key, {
        path: `worker/src/cron/reserve-adapters/${relModule}.ts`,
        exportName,
      });
    }
  }
  return result;
}

export async function queryReserveAdapter(
  key: string,
  options: { rootDir?: string } = {},
): Promise<AdapterQueryResult> {
  const rootDir = options.rootDir ?? process.cwd();
  const declMod = await import("../../shared/lib/live-reserve-adapter-metadata.ts");
  const declarations = declMod.LIVE_RESERVE_ADAPTER_METADATA as unknown as Record<string, Record<string, unknown>>;
  if (!Object.hasOwn(declarations, key)) {
    const suggestions = Object.keys(declarations)
      .filter((k) => k.includes(key) || key.includes(k))
      .slice(0, 8);
    const hint = suggestions.length > 0 ? ` Closest: ${suggestions.join(", ")}` : "";
    throw new Error(`Unknown live reserve adapter "${key}".${hint}`);
  }
  const desc = declarations[key]!;
  const provenance = isRecord(desc.provenance) ? desc.provenance : null;
  const configValidation = isRecord(desc.configValidation) ? desc.configValidation : null;
  const validation = isRecord(desc.validation) ? desc.validation : undefined;

  const fetchers = parseAdapterFetcherMapping(rootDir);
  const fetcher = fetchers.get(key) ?? null;

  // Find bound coins by scanning raw base coin + reserves sidecar files directly
  const boundCoins: AdapterQueryResult["boundCoins"] = [];
  const seenBound = new Set<string>();
  const profileNames = new Set<string>();
  const coinsDir = resolve(rootDir, "shared/data/stablecoins/coins");
  const candidateFiles: Array<{ id: string; relPath: string }> = [];
  if (existsSync(coinsDir)) {
    for (const name of readdirSync(coinsDir).filter((f) => f.endsWith(".json")).sort()) {
      candidateFiles.push({ id: name.slice(0, -".json".length), relPath: `shared/data/stablecoins/coins/${name}` });
    }
  }
  const reservesDir = resolve(rootDir, "shared/data/stablecoins/domains/reserves");
  if (existsSync(reservesDir)) {
    for (const name of readdirSync(reservesDir).filter((f) => f.endsWith(".json")).sort()) {
      candidateFiles.push({ id: name.slice(0, -".json".length), relPath: `shared/data/stablecoins/domains/reserves/${name}` });
    }
  }
  for (const candidate of candidateFiles) {
    if (seenBound.has(candidate.id)) continue;
    const raw = readFileSync(resolve(rootDir, candidate.relPath), "utf8");
    if (!raw.includes(`"${key}"`)) continue;
    const parsed = readJsonFileSafe<Record<string, unknown>>(candidate.relPath, rootDir);
    if (parsed.status !== "ok") continue;
    const cfg = parsed.data.liveReservesConfig;
    if (!isRecord(cfg) || cfg.adapter !== key) continue;
    seenBound.add(candidate.id);
    const params = isRecord(cfg.params) ? cfg.params : null;
    const profile = typeof params?.profile === "string"
      ? params.profile
      : typeof params?.product === "string"
        ? params.product
        : undefined;
    if (profile) profileNames.add(profile.toLowerCase());
    boundCoins.push({
      id: candidate.id,
      file: candidate.relPath,
      suspended: Boolean(cfg.suspended),
      ...(profile ? { profile } : {}),
    });
  }

  // Find matching test files
  const testsDir = resolve(rootDir, "worker/src/cron/reserve-adapters/__tests__");
  const testFiles: string[] = [];
  if (existsSync(testsDir)) {
    const fetcherBase = fetcher ? basename(fetcher.path, ".ts") : "";
    for (const file of readdirSync(testsDir).filter((f) => f.endsWith(".test.ts")).sort()) {
      const stem = file.replace(/\.test\.ts$/, "");
      if (
        stem === key
        || (fetcherBase && (stem === fetcherBase || fetcherBase.startsWith(`${stem}-`)))
        || stem === "adapter-corpus"
      ) {
        testFiles.push(`worker/src/cron/reserve-adapters/__tests__/${file}`);
      }
    }
  }

  // Find matching independent-assurance profiles
  const assuranceDir = resolve(rootDir, "shared/data/live-reserves/independent-assurance");
  const assuranceProfiles: AdapterQueryResult["assuranceProfiles"] = [];
  if (existsSync(assuranceDir)) {
    const keyStem = key.replace(/-independent-assurance$/, "").toLowerCase();
    for (const file of readdirSync(assuranceDir).filter((f) => f.endsWith(".json")).sort()) {
      const stem = file.slice(0, -".json".length).toLowerCase();
      const relPath = `shared/data/live-reserves/independent-assurance/${file}`;
      const res = readJsonFileSafe<Record<string, unknown>>(relPath, rootDir);
      if (res.status !== "ok") continue;
      const profileVal = typeof res.data.profile === "string" ? res.data.profile.toLowerCase() : "";
      const productVal = typeof res.data.product === "string" ? res.data.product.toLowerCase() : "";
      const matches =
        stem === keyStem
        || profileNames.has(profileVal)
        || profileNames.has(productVal)
        || profileNames.has(stem);
      if (matches) {
        assuranceProfiles.push({
          path: relPath,
          ...(typeof res.data.product === "string" ? { product: res.data.product } : {}),
          ...(typeof res.data.profile === "string" ? { profile: res.data.profile } : {}),
          ...(typeof res.data.reportDate === "string" ? { reportDate: res.data.reportDate } : {}),
          ...(typeof res.data.attestor === "string" ? { attestor: res.data.attestor } : {}),
          ...(typeof res.data.conclusion === "string" ? { conclusion: res.data.conclusion } : {}),
        });
      }
    }
  }

  return {
    key,
    declarationPath: "shared/lib/live-reserve-adapter-metadata.ts",
    fetcherPath: fetcher?.path ?? null,
    fetcherExport: fetcher?.exportName ?? null,
    descriptor: {
      status: typeof provenance?.status === "string" ? provenance.status : "active",
      ...(typeof provenance?.rationale === "string" ? { rationale: provenance.rationale } : {}),
      sourceModel: String(desc.sourceModel ?? "unknown"),
      evidenceClass: String(desc.evidenceClass ?? "unknown"),
      ...(typeof desc.sourceOriginClass === "string" ? { sourceOriginClass: desc.sourceOriginClass } : {}),
      sharedSourceMode: String(desc.sharedSourceMode ?? "unknown"),
      primaryInputKinds: Array.isArray(desc.primaryInputKinds) ? desc.primaryInputKinds.map(String) : [],
      allowedSemantics: Array.isArray(configValidation?.allowedSemantics) ? configValidation.allowedSemantics.map(String) : [],
      allowedVersions: Array.isArray(configValidation?.allowedVersions) ? configValidation.allowedVersions.map(Number) : [],
      redemptionTelemetry: isRecord(desc.redemptionTelemetry) ? desc.redemptionTelemetry : {},
      ...(validation ? { validation } : {}),
    },
    boundCoins,
    testFiles,
    assuranceProfiles,
  };
}
