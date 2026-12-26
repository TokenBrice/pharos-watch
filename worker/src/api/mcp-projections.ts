import { formatPharosUrn } from "@shared/lib/citation/urn";
import { isExpiredCuratedReviewedComposition } from "@shared/lib/live-reserve-freshness";
import { getReserves } from "@shared/lib/reserve-templates";
import { API_ORIGIN, SITE_ORIGIN } from "@shared/lib/runtime-origins";
import {
  WORKER_READABLE_META_BY_ID,
  WORKER_TRACKED_META_BY_ID,
} from "@shared/lib/stablecoins/worker-runtime-registry";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { isRecord } from "@shared/lib/type-guards";
import type { StablecoinData } from "@shared/types/supply";
import { addFreshnessHeaders } from "../lib/api-freshness";

interface PageResult<T> {
  items: T[];
  total: number;
  nextOffset: number | null;
}

function paginateSlice<T>(items: readonly T[], limit: number, offset: number): PageResult<T> {
  const total = items.length;
  const sliced = items.slice(offset, offset + limit);
  const nextOffset = offset + sliced.length < total ? offset + sliced.length : null;
  return { items: sliced, total, nextOffset };
}

export function safeCoinUrn(id: string): string | null {
  try {
    return formatPharosUrn("coin", id);
  } catch {
    return null;
  }
}

function safeDigestUrn(date: string): string | null {
  try {
    return formatPharosUrn("digest", date);
  } catch {
    return null;
  }
}

function safeCemeteryUrn(id: string): string | null {
  try {
    return formatPharosUrn("cemetery", id);
  } catch {
    return null;
  }
}

function attachCoinUrn<T extends Record<string, unknown>>(row: T, idField: "id" | "stablecoinId" | "assetId" = "id"): T & { urn?: string } {
  const rawId = row[idField];
  if (typeof rawId !== "string") return row;
  const urn = safeCoinUrn(rawId);
  return urn ? { ...row, urn } : row;
}

export async function transformJsonResponse(
  restResponse: Response,
  transform: (parsed: Record<string, unknown>) => { status?: number; body: unknown },
): Promise<Response> {
  if (!restResponse.ok) return restResponse;
  const rawText = await restResponse.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return new Response(rawText, { status: restResponse.status, headers: restResponse.headers });
  }
  const headers = new Headers(restResponse.headers);
  headers.delete("content-length");
  headers.delete("etag");
  headers.set("Cache-Control", "no-store");
  if (!isRecord(parsed)) {
    return new Response(rawText, { status: restResponse.status, headers });
  }
  const result = transform(parsed);
  return new Response(JSON.stringify(result.body), {
    status: result.status ?? restResponse.status,
    headers,
  });
}

export function projectSafetyGradesResponse(
  restResponse: Response,
  filters: {
    stablecoin?: string;
    symbol?: string;
    name?: string;
    grade?: string;
    ratingStatus?: string;
    listingClass?: string;
    limit?: number;
    offset?: number;
  },
): Promise<Response> {
  return transformJsonResponse(restResponse, (record) => {
    if (!Array.isArray(record.grades)) return { body: record };
    let grades = record.grades.filter(isRecord);
    if (filters.stablecoin) {
      grades = grades.filter((entry) => entry.id === filters.stablecoin);
      if (grades.length === 0) {
        return {
          status: 404,
          body: {
            error: `Stablecoin not found in current Safety Score publication: ${filters.stablecoin}`,
            stablecoin: filters.stablecoin,
          },
        };
      }
    }
    if (filters.symbol) {
      const target = filters.symbol.toLowerCase();
      grades = grades.filter((entry) => {
        const meta = typeof entry.id === "string" ? WORKER_TRACKED_META_BY_ID.get(entry.id) : undefined;
        return meta?.symbol.toLowerCase() === target;
      });
    }
    if (filters.name) {
      const target = filters.name.toLowerCase();
      grades = grades.filter((entry) => {
        const meta = typeof entry.id === "string" ? WORKER_TRACKED_META_BY_ID.get(entry.id) : undefined;
        return meta?.name.toLowerCase().includes(target) ?? false;
      });
    }
    if (filters.grade) {
      const target = filters.grade.toUpperCase();
      grades = grades.filter((entry) => typeof entry.grade === "string" && entry.grade.toUpperCase() === target);
    }
    if (filters.ratingStatus) {
      grades = grades.filter((entry) => entry.ratingStatus === filters.ratingStatus);
    }
    if (filters.listingClass) {
      grades = grades.filter((entry) => entry.listingClass === filters.listingClass);
    }

    const enriched = grades.map((entry) => attachCoinUrn(entry, "id"));
    if (filters.limit !== undefined || filters.offset !== undefined) {
      const page = paginateSlice(enriched, filters.limit ?? 50, filters.offset ?? 0);
      return { body: { ...record, grades: page.items, total: page.total, nextOffset: page.nextOffset } };
    }
    // Default (no limit/offset) returns all matching grades for backward compatibility.
    return { body: { ...record, grades: enriched, total: enriched.length, nextOffset: null } };
  });
}

export function projectDependencyGraphResponse(
  restResponse: Response,
  args: { stablecoin?: string; direction?: "both" | "upstream" | "downstream"; limit?: number; offset?: number },
): Promise<Response> {
  return transformJsonResponse(restResponse, (record) => {
    const rawNodes = Array.isArray(record.nodes) ? record.nodes.filter(isRecord) : [];
    const rawEdges = Array.isArray(record.edges) ? record.edges.filter(isRecord) : [];
    const limit = args.limit ?? 50;
    const offset = args.offset ?? 0;

    if (args.stablecoin) {
      const focal = rawNodes.find((node) => node.id === args.stablecoin);
      if (!focal) {
        return {
          status: 404,
          body: { error: `Stablecoin not found in dependency graph: ${args.stablecoin}`, stablecoin: args.stablecoin },
        };
      }
      const direction = args.direction ?? "both";
      const incidentEdges = rawEdges.filter((edge) => {
        if (direction === "upstream") return edge.to === args.stablecoin;
        if (direction === "downstream") return edge.from === args.stablecoin;
        return edge.from === args.stablecoin || edge.to === args.stablecoin;
      });
      const neighborIds = new Set<string>([args.stablecoin]);
      for (const edge of incidentEdges) {
        if (typeof edge.from === "string") neighborIds.add(edge.from);
        if (typeof edge.to === "string") neighborIds.add(edge.to);
      }
      const neighborhoodNodes = rawNodes
        .filter((node) => typeof node.id === "string" && neighborIds.has(node.id))
        .map((node) => attachCoinUrn(node, "id"));
      const page = paginateSlice(neighborhoodNodes, limit, offset);
      return {
        body: {
          ...record,
          focalStablecoin: args.stablecoin,
          direction,
          nodes: page.items,
          edges: incidentEdges,
          total: page.total,
          nextOffset: page.nextOffset,
        },
      };
    }

    const sortedNodes = [...rawNodes].sort((left, right) => {
      const leftSupply = typeof left.circulatingUsdAtEvaluation === "number" ? left.circulatingUsdAtEvaluation : -1;
      const rightSupply = typeof right.circulatingUsdAtEvaluation === "number" ? right.circulatingUsdAtEvaluation : -1;
      if (rightSupply !== leftSupply) return rightSupply - leftSupply;
      return String(left.id ?? "").localeCompare(String(right.id ?? ""));
    });
    const page = paginateSlice(sortedNodes.map((node) => attachCoinUrn(node, "id")), limit, offset);
    const returnedIds = new Set(page.items.map((node) => node.id));
    const inducedEdges = rawEdges.filter((edge) => returnedIds.has(edge.from) && returnedIds.has(edge.to));
    return {
      body: {
        ...record,
        nodes: page.items,
        edges: inducedEdges,
        totalEdgeCount: rawEdges.length,
        total: page.total,
        nextOffset: page.nextOffset,
      },
    };
  });
}

export function projectDependencyScenariosResponse(
  restResponse: Response,
  args: { scenarioId?: string; stablecoin?: string; onlyAffected?: boolean; limit?: number; offset?: number },
): Promise<Response> {
  return transformJsonResponse(restResponse, (record) => {
    const artifact = isRecord(record.artifact) ? record.artifact : null;
    if (!artifact || !Array.isArray(artifact.scenarios)) {
      return { body: { ...record, total: null, nextOffset: null } };
    }
    const onlyAffected = args.onlyAffected ?? true;
    let scenarios = artifact.scenarios.filter(isRecord);
    if (args.scenarioId) {
      scenarios = scenarios.filter((scenario) => scenario.id === args.scenarioId);
    }
    if (args.stablecoin) {
      scenarios = scenarios.filter((scenario) => {
        if (scenario.rootId === args.stablecoin) return true;
        const results = Array.isArray(scenario.results) ? scenario.results.filter(isRecord) : [];
        return results.some(
          (row) =>
            row.assetId === args.stablecoin
            && ((typeof row.deltaScore === "number" && row.deltaScore !== 0) || row.publishedGrade !== row.modeledGrade),
        );
      });
    }
    const projected = scenarios.map((scenario) => {
      const rawResults = Array.isArray(scenario.results) ? scenario.results.filter(isRecord) : [];
      const filteredResults = onlyAffected
        ? rawResults.filter((row) =>
            row.assetId === scenario.rootId
            || (args.stablecoin && row.assetId === args.stablecoin)
            || (typeof row.deltaScore === "number" && row.deltaScore !== 0)
            || row.publishedGrade !== row.modeledGrade)
        : rawResults;
      const rootUrn = typeof scenario.rootId === "string" ? safeCoinUrn(scenario.rootId) : null;
      return {
        ...scenario,
        ...(rootUrn ? { rootUrn } : {}),
        results: filteredResults.map((row) => attachCoinUrn(row, "assetId")),
      };
    });
    const page = paginateSlice(projected, args.limit ?? 25, args.offset ?? 0);
    return {
      body: {
        ...record,
        artifact: { ...artifact, scenarios: page.items },
        total: page.total,
        nextOffset: page.nextOffset,
      },
    };
  });
}

export function projectResolveResponse(restResponse: Response): Promise<Response> {
  return transformJsonResponse(restResponse, (record) => {
    const out: Record<string, unknown> = { ...record };
    if (isRecord(out.coin)) out.coin = attachCoinUrn(out.coin, "id");
    if (Array.isArray(out.matches)) {
      out.matches = (out.matches as unknown[]).map((entry): unknown =>
        isRecord(entry) && isRecord(entry.coin)
          ? { ...entry, coin: attachCoinUrn(entry.coin, "id") }
          : entry);
    }
    if (Array.isArray(out.results)) {
      out.results = (out.results as unknown[]).map((entry): unknown =>
        isRecord(entry) && isRecord(entry.coin)
          ? { ...entry, coin: attachCoinUrn(entry.coin, "id") }
          : entry);
    }
    return { body: out };
  });
}

export function projectRiskCheckResponse(restResponse: Response): Promise<Response> {
  return transformJsonResponse(restResponse, (record) => {
    if (!isRecord(record.assets)) return { body: record };
    const assets: Record<string, unknown> = {};
    for (const [coinId, asset] of Object.entries(record.assets)) {
      if (isRecord(asset)) {
        const urn = safeCoinUrn(coinId);
        assets[coinId] = urn ? { ...asset, urn } : asset;
      } else {
        assets[coinId] = asset;
      }
    }
    return { body: { ...record, assets } };
  });
}

export function projectComplianceResponse(
  restResponse: Response,
  args: { id?: string; limit?: number; offset?: number },
): Promise<Response> {
  return transformJsonResponse(restResponse, (record) => {
    if (args.id) {
      if (isRecord(record.coin)) {
        return { body: { ...record, coin: attachCoinUrn(record.coin, "id") } };
      }
      return { body: record };
    }
    if (!Array.isArray(record.coins)) return { body: record };
    const enriched = (record.coins as unknown[]).map((entry): unknown => (isRecord(entry) ? attachCoinUrn(entry, "id") : entry));
    if (args.limit !== undefined || args.offset !== undefined) {
      const offset = args.offset ?? 0;
      const page = args.limit !== undefined
        ? paginateSlice(enriched, args.limit, offset)
        : paginateSlice(enriched, Math.max(enriched.length - offset, 1), offset);
      return { body: { ...record, coins: page.items, total: page.total, nextOffset: page.nextOffset } };
    }
    return { body: { ...record, coins: enriched, total: enriched.length, nextOffset: null } };
  });
}

export function projectReportCardDetailResponse(restResponse: Response, stablecoinId: string): Promise<Response> {
  return transformJsonResponse(restResponse, (record) => {
    const urn = safeCoinUrn(stablecoinId);
    const out: Record<string, unknown> = { ...record, ...(urn ? { urn } : {}) };
    if (isRecord(out.card)) out.card = attachCoinUrn(out.card, "id");
    return { body: out };
  });
}

export function projectDepegEventsResponse(restResponse: Response): Promise<Response> {
  return transformJsonResponse(restResponse, (record) => {
    if (!Array.isArray(record.events)) return { body: record };
    return {
      body: {
        ...record,
        events: (record.events as unknown[]).map((event): unknown => (isRecord(event) ? attachCoinUrn(event, "stablecoinId") : event)),
      },
    };
  });
}

export function projectStressSignalsResponse(
  restResponse: Response,
  args: { stablecoin?: string; band?: string; limit?: number; offset?: number },
): Promise<Response> {
  return transformJsonResponse(restResponse, (record) => {
    if (args.stablecoin) {
      const urn = safeCoinUrn(args.stablecoin);
      return { body: { ...record, ...(urn ? { urn } : {}) } };
    }
    if (!isRecord(record.signals)) return { body: record };
    let entries = Object.entries(record.signals).filter(([, val]) => isRecord(val)) as Array<[string, Record<string, unknown>]>;
    if (args.band) {
      entries = entries.filter(([, val]) => val.band === args.band);
    }
    entries.sort((left, right) => {
      const leftScore = typeof left[1].score === "number" ? left[1].score : -1;
      const rightScore = typeof right[1].score === "number" ? right[1].score : -1;
      if (rightScore !== leftScore) return rightScore - leftScore;
      return left[0].localeCompare(right[0]);
    });
    const page = paginateSlice(entries, args.limit ?? 50, args.offset ?? 0);
    const signals: Record<string, unknown> = {};
    for (const [coinId, val] of page.items) {
      const urn = safeCoinUrn(coinId);
      signals[coinId] = urn ? { ...val, urn } : val;
    }
    return { body: { ...record, signals, total: page.total, nextOffset: page.nextOffset } };
  });
}

export function projectListStablecoinsResponse(
  restResponse: Response,
  args: {
    pegCurrency?: string;
    backing?: string;
    governance?: string;
    listingClass?: string;
    minMcapUsd?: number;
    q?: string;
    sortBy?: "mcap" | "deviation" | "name";
    limit?: number;
    offset?: number;
  },
): Promise<Response> {
  return transformJsonResponse(restResponse, (record) => {
    const assets = Array.isArray(record.peggedAssets) ? record.peggedAssets.filter(isRecord) : [];
    const query = args.q?.toLowerCase();
    const targetPeg = args.pegCurrency?.toUpperCase();
    const projected = assets.map((asset) => {
      const id = typeof asset.id === "string" ? asset.id : "";
      const meta = WORKER_TRACKED_META_BY_ID.get(id);
      const circulatingUsd = getCirculatingRawOrNull(asset as unknown as StablecoinData);
      const currentPeg = isRecord(asset.currentPeg) ? asset.currentPeg : null;
      const deviationBps = typeof currentPeg?.currentDeviationBps === "number" ? currentPeg.currentDeviationBps : null;
      const urn = id ? safeCoinUrn(id) : null;
      return {
        id,
        ...(urn ? { urn } : {}),
        name: asset.name ?? meta?.name ?? null,
        symbol: asset.symbol ?? meta?.symbol ?? null,
        pegType: asset.pegType ?? null,
        pegCurrency: meta?.pegCurrency ?? null,
        backing: meta?.flags.backing ?? null,
        governance: meta?.flags.governance ?? null,
        listingClass: asset.listingClass ?? null,
        price: asset.price ?? null,
        priceConfidence: asset.priceConfidence ?? null,
        currentPeg: currentPeg ?? null,
        circulatingUsd,
        chainCount: Array.isArray(asset.chains) ? asset.chains.length : 0,
        _deviationAbs: deviationBps != null ? Math.abs(deviationBps) : -1,
      };
    });

    const filtered = projected.filter((row) => {
      if (targetPeg && String(row.pegCurrency ?? "").toUpperCase() !== targetPeg) return false;
      if (args.backing && row.backing !== args.backing) return false;
      if (args.governance && row.governance !== args.governance) return false;
      if (args.listingClass && row.listingClass !== args.listingClass) return false;
      if (args.minMcapUsd !== undefined && (row.circulatingUsd === null || row.circulatingUsd < args.minMcapUsd)) return false;
      if (query) {
        const hay = `${row.id} ${String(row.symbol ?? "")} ${String(row.name ?? "")}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    const sortBy = args.sortBy ?? "mcap";
    filtered.sort((left, right) => {
      if (sortBy === "name") return String(left.name ?? left.id).localeCompare(String(right.name ?? right.id));
      if (sortBy === "deviation") {
        if (right._deviationAbs !== left._deviationAbs) return right._deviationAbs - left._deviationAbs;
      }
      const leftMcap = left.circulatingUsd ?? -1;
      const rightMcap = right.circulatingUsd ?? -1;
      if (rightMcap !== leftMcap) return rightMcap - leftMcap;
      return left.id.localeCompare(right.id);
    });

    const page = paginateSlice(
      filtered.map(({ _deviationAbs: _ignored, ...row }) => row),
      args.limit ?? 25,
      args.offset ?? 0,
    );
    const { peggedAssets: _droppedAssets, ...rest } = record;
    return { body: { ...rest, coins: page.items, total: page.total, nextOffset: page.nextOffset } };
  });
}

export function projectPegSummaryResponse(
  restResponse: Response,
  args: {
    stablecoin?: string;
    activeDepegOnly?: boolean;
    pegCurrency?: string;
    minAbsDeviationBps?: number;
    limit?: number;
    offset?: number;
  },
): Promise<Response> {
  return transformJsonResponse(restResponse, (record) => {
    if (!Array.isArray(record.coins)) return { body: record };
    const targetPeg = args.pegCurrency?.toUpperCase();
    const filtered = record.coins.filter(isRecord).filter((coin) => {
      if (args.stablecoin && coin.id !== args.stablecoin) return false;
      if (args.activeDepegOnly && coin.activeDepeg !== true) return false;
      if (targetPeg && String(coin.pegCurrency ?? "").toUpperCase() !== targetPeg) return false;
      if (args.minAbsDeviationBps !== undefined) {
        const bps = typeof coin.currentDeviationBps === "number" ? Math.abs(coin.currentDeviationBps) : null;
        if (bps === null || bps < args.minAbsDeviationBps) return false;
      }
      return true;
    });
    const page = paginateSlice(filtered.map((coin) => attachCoinUrn(coin, "id")), args.limit ?? 25, args.offset ?? 0);
    return { body: { ...record, coins: page.items, total: page.total, nextOffset: page.nextOffset } };
  });
}

export function projectDepegResolverResponse(
  restResponse: Response,
  args: { stablecoin?: string; limit?: number; offset?: number },
): Promise<Response> {
  return transformJsonResponse(restResponse, (record) => {
    if (!Array.isArray(record.rows)) return { body: record };
    const filtered = record.rows.filter(isRecord).filter((row) =>
      !args.stablecoin || row.stablecoinId === args.stablecoin);
    const page = paginateSlice(filtered.map((row) => attachCoinUrn(row, "stablecoinId")), args.limit ?? 25, args.offset ?? 0);
    return { body: { ...record, rows: page.items, total: page.total, nextOffset: page.nextOffset } };
  });
}

function stripDexExitRoutes(entry: Record<string, unknown>, includeExitRoutes: boolean): Record<string, unknown> {
  if (includeExitRoutes) return entry;
  const {
    exitRouteObservations: _obs,
    weeklyExitRouteBaselines: _baselines,
    ...rest
  } = entry;
  return rest;
}

export function projectDexLiquidityResponse(
  restResponse: Response,
  args: {
    stablecoin?: string;
    minTvlUsd?: number;
    coverageClass?: string;
    includeExitRoutes?: boolean;
    limit?: number;
    offset?: number;
  },
): Promise<Response> {
  const includeExitRoutes = args.includeExitRoutes === true;
  return transformJsonResponse(restResponse, (record) => {
    if (args.stablecoin) {
      const rawCoins = isRecord(record.coins) ? record.coins : {};
      const coins: Record<string, unknown> = {};
      for (const [coinId, val] of Object.entries(rawCoins)) {
        if (isRecord(val)) {
          const cleaned = stripDexExitRoutes(val, includeExitRoutes);
          const urn = safeCoinUrn(coinId);
          coins[coinId] = urn ? { ...cleaned, urn } : cleaned;
        }
      }
      return { body: { ...record, coins } };
    }

    const globalEntry = isRecord(record.__global__) ? record.__global__ : null;
    const entries = Object.entries(record)
      .filter(([key, val]) => key !== "__global__" && isRecord(val)) as Array<[string, Record<string, unknown>]>;

    const filtered = entries.filter(([, val]) => {
      if (args.minTvlUsd !== undefined) {
        const tvl = typeof val.totalTvlUsd === "number" ? val.totalTvlUsd : null;
        if (tvl === null || tvl < args.minTvlUsd) return false;
      }
      if (args.coverageClass && val.coverageClass !== args.coverageClass) return false;
      return true;
    });

    filtered.sort((left, right) => {
      const leftTvl = typeof left[1].totalTvlUsd === "number" ? left[1].totalTvlUsd : -1;
      const rightTvl = typeof right[1].totalTvlUsd === "number" ? right[1].totalTvlUsd : -1;
      if (rightTvl !== leftTvl) return rightTvl - leftTvl;
      return left[0].localeCompare(right[0]);
    });

    const page = paginateSlice(filtered, args.limit ?? 25, args.offset ?? 0);
    const coins: Record<string, unknown> = {};
    for (const [coinId, val] of page.items) {
      const cleaned = stripDexExitRoutes(val, includeExitRoutes);
      const urn = safeCoinUrn(coinId);
      coins[coinId] = urn ? { ...cleaned, urn } : cleaned;
    }
    return {
      body: {
        ...(globalEntry ? { global: globalEntry } : {}),
        coins,
        total: page.total,
        nextOffset: page.nextOffset,
      },
    };
  });
}

export function projectRedemptionBackstopsResponse(
  restResponse: Response,
  args: {
    stablecoin?: string;
    routeFamily?: string;
    accessModel?: string;
    limit?: number;
    offset?: number;
  },
): Promise<Response> {
  return transformJsonResponse(restResponse, (record) => {
    if (!isRecord(record.coins)) return { body: record };
    if (args.stablecoin) {
      const coins: Record<string, unknown> = {};
      for (const [coinId, val] of Object.entries(record.coins)) {
        if (isRecord(val)) {
          const urn = safeCoinUrn(coinId);
          coins[coinId] = urn ? { ...val, urn } : val;
        }
      }
      return { body: { ...record, coins } };
    }

    const entries = Object.entries(record.coins).filter(([, val]) => isRecord(val)) as Array<[string, Record<string, unknown>]>;
    const filtered = entries.filter(([, val]) => {
      if (args.routeFamily && val.routeFamily !== args.routeFamily) return false;
      if (args.accessModel && val.accessModel !== args.accessModel) return false;
      return true;
    });

    filtered.sort((left, right) => {
      const leftScore = typeof left[1].score === "number" ? left[1].score : -1;
      const rightScore = typeof right[1].score === "number" ? right[1].score : -1;
      if (rightScore !== leftScore) return rightScore - leftScore;
      return left[0].localeCompare(right[0]);
    });

    const page = paginateSlice(filtered, args.limit ?? 25, args.offset ?? 0);
    const coins: Record<string, unknown> = {};
    for (const [coinId, val] of page.items) {
      const urn = safeCoinUrn(coinId);
      coins[coinId] = urn ? { ...val, urn } : val;
    }
    return { body: { ...record, coins, total: page.total, nextOffset: page.nextOffset } };
  });
}

export function projectYieldRankingsResponse(
  restResponse: Response,
  args: { stablecoin?: string; yieldType?: string; minTvlUsd?: number; limit?: number; offset?: number },
): Promise<Response> {
  return transformJsonResponse(restResponse, (record) => {
    if (!Array.isArray(record.rankings)) return { body: record };
    const filtered = record.rankings.filter(isRecord).filter((row) => {
      if (args.stablecoin && row.id !== args.stablecoin) return false;
      if (args.yieldType && row.yieldType !== args.yieldType) return false;
      if (args.minTvlUsd !== undefined) {
        const tvl = typeof row.sourceTvlUsd === "number" ? row.sourceTvlUsd : null;
        if (tvl === null || tvl < args.minTvlUsd) return false;
      }
      return true;
    });
    const page = paginateSlice(filtered.map((row) => attachCoinUrn(row, "id")), args.limit ?? 25, args.offset ?? 0);
    return { body: { ...record, rankings: page.items, total: page.total, nextOffset: page.nextOffset } };
  });
}

export function projectMintBurnFlowsResponse(
  restResponse: Response,
  args: { stablecoin?: string; includeHourly?: boolean; limit?: number; offset?: number },
): Promise<Response> {
  return transformJsonResponse(restResponse, (record) => {
    const base = args.includeHourly === true ? { ...record } : (() => {
      const { hourly: _droppedHourly, ...rest } = record;
      return rest;
    })();
    if (args.stablecoin) {
      const urn = safeCoinUrn(args.stablecoin);
      return { body: { ...base, ...(urn ? { urn } : {}) } };
    }
    if (!Array.isArray(base.coins)) return { body: base };
    const enriched = (base.coins as unknown[]).map((coin): unknown => (isRecord(coin) ? attachCoinUrn(coin, "stablecoinId") : coin));
    const page = paginateSlice(enriched, args.limit ?? 25, args.offset ?? 0);
    return { body: { ...base, coins: page.items, total: page.total, nextOffset: page.nextOffset } };
  });
}

export function projectTapeEventsResponse(restResponse: Response): Promise<Response> {
  return transformJsonResponse(restResponse, (record) => {
    if (!Array.isArray(record.events)) return { body: record };
    return {
      body: {
        ...record,
        events: (record.events as unknown[]).map((event): unknown => {
          if (!isRecord(event)) return event;
          if (typeof event.stablecoinId === "string") return attachCoinUrn(event, "stablecoinId");
          if (typeof event.coinId === "string") {
            const urn = safeCoinUrn(event.coinId);
            return urn ? { ...event, urn } : event;
          }
          return event;
        }),
      },
    };
  });
}

export function projectChainsResponse(
  restResponse: Response,
  args: { chain?: string; limit?: number; offset?: number },
): Promise<Response> {
  return transformJsonResponse(restResponse, (record) => {
    const limit = args.limit ?? 25;
    const offset = args.offset ?? 0;
    if (args.chain && isRecord(record.chainDetail) && Array.isArray(record.chainDetail.coins)) {
      const enriched = (record.chainDetail.coins as unknown[]).map((coin): unknown => (isRecord(coin) ? attachCoinUrn(coin, "id") : coin));
      const page = paginateSlice(enriched, limit, offset);
      return {
        body: {
          ...record,
          chainDetail: { ...record.chainDetail, coins: page.items },
          total: page.total,
          nextOffset: page.nextOffset,
        },
      };
    }
    if (!Array.isArray(record.chains)) return { body: record };
    const page = paginateSlice(record.chains, limit, offset);
    return { body: { ...record, chains: page.items, total: page.total, nextOffset: page.nextOffset } };
  });
}

export function projectDigestsResponse(
  restResponse: Response,
  args: { mode: "latest" | "archive" | "snapshot"; date?: string; limit?: number; offset?: number },
): Promise<Response> {
  return transformJsonResponse(restResponse, (record) => {
    if (args.mode === "archive" && Array.isArray(record.digests)) {
      const enriched = (record.digests as unknown[]).map((digest): unknown => {
        if (!isRecord(digest)) return digest;
        const ts = typeof digest.generatedAt === "number" && Number.isFinite(digest.generatedAt)
          ? new Date(digest.generatedAt * 1000).toISOString().slice(0, 10)
          : null;
        const slug = ts
          ? (digest.digestType === "weekly" ? `${ts}-weekly` : ts)
          : null;
        const urn = slug ? safeDigestUrn(slug) : null;
        return urn ? { ...digest, urn } : digest;
      });
      const page = paginateSlice(enriched, args.limit ?? 10, args.offset ?? 0);
      const archivePagination = isRecord(record.pagination) ? record.pagination : null;
      return {
        body: {
          ...record,
          digests: page.items,
          pageTotal: page.total,
          pageNextOffset: page.nextOffset,
          total: page.total,
          nextOffset: page.nextOffset,
          archiveCursor: archivePagination && typeof archivePagination.nextCursor === "string"
            ? archivePagination.nextCursor
            : null,
        },
      };
    }
    const baseDate = args.date
      ?? (typeof record.generatedAt === "number" && Number.isFinite(record.generatedAt)
        ? new Date(record.generatedAt * 1000).toISOString().slice(0, 10)
        : null);
    const editionSlug = baseDate
      ? (record.digestType === "weekly" && !baseDate.endsWith("-weekly") ? `${baseDate}-weekly` : baseDate)
      : null;
    const urn = editionSlug ? safeDigestUrn(editionSlug) : null;
    return { body: { ...record, ...(urn ? { urn } : {}) } };
  });
}

function parseIsoDateSec(isoDate: string | null | undefined): number | null {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return null;
  const parsed = Date.parse(`${isoDate}T00:00:00Z`);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
}

const CURATED_RESERVE_FRESHNESS_BUDGET_SEC = 90 * DAY_SECONDS;

/**
 * Curated-only fallback for MCP get_stablecoin_reserves.
 * Admitted strictly when liveReservesConfig is absent (never on suspended live
 * feeds) and curated reserves exist (never category templates). Never cached at
 * the edge; emits X-Data-Freshness: unknown when undated (ADR-28/30).
 */
export function buildCuratedReserveFallbackResponse(stablecoinId: string): Response | null {
  const meta = WORKER_READABLE_META_BY_ID.get(stablecoinId);
  if (!meta) return null;
  if ((meta.status ?? "active") === "pre-launch") return null;
  // Fall back ONLY when liveReservesConfig is absent (never suspended live feeds).
  if (meta.liveReservesConfig != null) return null;

  const curated = getReserves(meta);
  if (!curated || curated.mode !== "curated-fallback" || curated.estimated) {
    return null;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const review = meta.reserveReview;
  const reviewedAt = review?.reviewedAt ?? null;
  const compositionAsOf = review?.compositionAsOf ?? null;

  if (isExpiredCuratedReviewedComposition(meta, compositionAsOf, nowSec)) {
    return new Response(
      JSON.stringify({
        stablecoinId,
        urn: safeCoinUrn(stablecoinId),
        mode: "unavailable",
        source: "curated",
        reserves: [],
        displayUrl: meta.proofOfReserves?.url ?? null,
        reviewedAt,
        compositionAsOf,
        unavailableReason: "curated-composition-expired",
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "X-Data-Updated-At": "unknown",
          "X-Data-Age": "unavailable",
          "X-Data-Freshness": "unknown",
          "X-Data-Freshness-Reason": "curated-composition-expired",
        },
      },
    );
  }

  const dateSec = parseIsoDateSec(compositionAsOf) ?? parseIsoDateSec(reviewedAt);
  const headers: Record<string, string> = dateSec != null && dateSec <= nowSec
    ? addFreshnessHeaders(
        { "Content-Type": "application/json", "Cache-Control": "no-store" },
        dateSec,
        CURATED_RESERVE_FRESHNESS_BUDGET_SEC,
        { assessedAt: nowSec },
      )
    : {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "X-Data-Updated-At": "unknown",
        "X-Data-Age": "unavailable",
        "X-Data-Freshness": "unknown",
        "X-Data-Freshness-Reason": "curated-reserve-undated",
      };

  const reserves = curated.reserves.map(({ selfReferential: _selfReferential, ...slice }) => slice);
  return new Response(
    JSON.stringify({
      stablecoinId,
      urn: safeCoinUrn(stablecoinId),
      mode: "curated-fallback",
      source: "curated",
      estimated: false,
      reserves,
      displayUrl: meta.proofOfReserves?.url ?? null,
      reviewedAt,
      compositionAsOf,
    }),
    { status: 200, headers },
  );
}

/**
 * Maintainer-approved hypothetical failure scenario dossiers only.
 * Draft and withdrawn records are intentionally excluded; verified against
 * data/failure-scenarios.json by unit tests.
 */
const APPROVED_FAILURE_SCENARIO_CATALOG = [
  { coinId: "usds-sky", title: "How does USDS break?", reviewedAt: "2026-11-29T17:51:36.467Z" },
  { coinId: "crvusd-curve", title: "How does crvUSD break?", reviewedAt: "2026-12-24T14:47:08.648Z" },
  { coinId: "usdc-circle", title: "How does USDC break?", reviewedAt: "2026-11-29T17:52:08.218Z" },
  { coinId: "gho-aave", title: "How does GHO break?", reviewedAt: "2026-11-29T17:52:22.749Z" },
  { coinId: "usde-ethena", title: "How does USDe break?", reviewedAt: "2026-11-29T17:52:35.536Z" },
  { coinId: "usdt-tether", title: "How does USDT break?", reviewedAt: "2026-11-29T17:52:47.059Z" },
  { coinId: "usd1-world-liberty-financial", title: "How does USD1 break?", reviewedAt: "2026-11-29T17:53:08.232Z" },
  { coinId: "lusd-liquity", title: "How does LUSD break?", reviewedAt: "2026-11-29T17:53:24.703Z" },
  { coinId: "pyusd-paypal", title: "How does PYUSD break?", reviewedAt: "2026-11-29T17:53:49.336Z" },
  { coinId: "pusd-polymarket", title: "How does pUSD break?", reviewedAt: "2026-11-29T17:54:02.283Z" },
  { coinId: "dai-makerdao", title: "How does DAI break?", reviewedAt: "2026-12-25T17:05:01.654Z" },
  { coinId: "usdg-paxos", title: "How does USDG break?", reviewedAt: "2026-12-25T17:05:00.979Z" },
  { coinId: "rlusd-ripple", title: "How does RLUSD break?", reviewedAt: "2026-12-25T17:05:00.756Z" },
  { coinId: "xaut-tether", title: "How does XAUT break?", reviewedAt: "2026-12-25T17:05:03.001Z" },
  { coinId: "paxg-paxos", title: "How does PAXG break?", reviewedAt: "2026-12-25T17:05:02.770Z" },
  { coinId: "usdf-falcon", title: "How does USDf break?", reviewedAt: "2026-12-25T17:05:03.223Z" },
  { coinId: "eurc-circle", title: "How does EURC break?", reviewedAt: "2026-12-25T17:05:00.518Z" },
  { coinId: "usdtb-ethena", title: "How does USDtb break?", reviewedAt: "2026-12-25T17:05:02.554Z" },
  { coinId: "fdusd-first-digital", title: "How does FDUSD break?", reviewedAt: "2026-12-25T09:37:05.245Z" },
  { coinId: "bold-liquity", title: "How does BOLD break?", reviewedAt: "2026-12-25T17:05:01.427Z" },
  { coinId: "susds-sky", title: "How does sUSDS break?", reviewedAt: "2026-12-25T17:05:01.875Z" },
  { coinId: "susde-ethena", title: "How does sUSDe break?", reviewedAt: "2026-12-25T17:05:02.331Z" },
  { coinId: "usd0-usual", title: "How does USD0 break?", reviewedAt: "2026-12-25T17:05:01.204Z" },
  { coinId: "frxusd-frax", title: "How does frxUSD break?", reviewedAt: "2026-12-25T17:05:02.103Z" },
] as const;

export function buildApprovedFailureScenariosResourceResponse(): Response {
  const scenarios = APPROVED_FAILURE_SCENARIO_CATALOG.map((entry) => ({
    coinId: entry.coinId,
    urn: safeCoinUrn(entry.coinId),
    title: entry.title,
    reviewedAt: entry.reviewedAt,
    dossierUrl: `${SITE_ORIGIN}/learn/scenarios/${entry.coinId}/`,
    markdownUrl: `${SITE_ORIGIN}/learn/scenarios/${entry.coinId}/index.md`,
  }));
  return new Response(
    JSON.stringify({
      urn: "urn:pharos:dataset:failure-scenarios",
      name: "Pharos Approved Failure Scenarios Catalog",
      description: "Maintainer-approved hypothetical failure scenario dossiers published by Pharos. Draft and withdrawn records are excluded.",
      approvalPolicy: "approved-only",
      hubUrl: `${SITE_ORIGIN}/learn/scenarios/`,
      hubMarkdownUrl: `${SITE_ORIGIN}/learn/scenarios/index.md`,
      contagionScenariosApiUrl: `${API_ORIGIN}/api/dependency-scenarios/v1`,
      total: scenarios.length,
      scenarios,
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    },
  );
}

export async function buildStablecoinCemeteryResourceResponse(): Promise<Response> {
  const { CEMETERY_ENTRIES } = await import("@shared/lib/cemetery-merged");
  const entries = CEMETERY_ENTRIES.map((entry) => ({
    id: entry.id,
    urn: safeCemeteryUrn(entry.id),
    name: entry.name,
    symbol: entry.symbol,
    pegCurrency: entry.pegCurrency,
    causeOfDeath: entry.causeOfDeath,
    deathDate: entry.deathDate,
    peakMcapUsd: entry.peakMcap ?? null,
    epitaph: entry.epitaph,
    mechanismArchetype: entry.mechanismArchetype ?? null,
    recordedAt: entry.recordedAt ?? null,
    archivedDataAvailable: entry.archivedDataAvailable === true,
    pharosUrl: entry.archivedDataAvailable
      ? `${SITE_ORIGIN}/stablecoin/${entry.id}/`
      : `${SITE_ORIGIN}/cemetery/#${entry.id}`,
  }));
  return new Response(
    JSON.stringify({
      urn: "urn:pharos:dataset:stablecoin-cemetery",
      name: "Pharos Stablecoin Cemetery Dataset",
      description: "Curated dataset of defunct, depegged, discontinued, and abandoned stablecoins documented by Pharos.",
      canonicalUrl: `${SITE_ORIGIN}/cemetery/`,
      jsonUrl: `${SITE_ORIGIN}/datasets/stablecoin-cemetery.json`,
      csvUrl: `${SITE_ORIGIN}/datasets/stablecoin-cemetery.csv`,
      total: entries.length,
      entries,
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    },
  );
}
