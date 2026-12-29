import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import Ajv from "ajv";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { PUBLIC_API_CONTRACT_VERSION } from "@shared/lib/public-api-contract";
import { getEndpointDefinitionByKey } from "@shared/lib/api-endpoints/definitions";
import { NonUsdShareResponseSchema, StablecoinDataOutputSchema, StablecoinDataSchema, StablecoinSummaryResponseSchema } from "@shared/types/supply";
import { SnapshotCoinResponseSchema, SnapshotsIndexResponseSchema } from "@shared/types/public-snapshot";
import { LISTING_CLASS_VALUES } from "@shared/types/stablecoin-taxonomy";
import { ReserveBoundedFactKindSchema, ReserveBoundedFactSchema } from "@shared/types/reserve-bounded-facts";
import { YIELD_ADAPTER_LIFECYCLE_VALUES, YieldHistoryResponseSchema } from "@shared/types/yield";
import { OPENAPI_JSON_VALUE_ENDPOINT_KEYS, PUBLIC_API_ARTIFACT_ENDPOINTS, type PublicApiArtifactEndpoint } from "../lib/public-api-artifact-catalog";
import { PUBLIC_API_RESPONSE_SCHEMAS } from "../lib/public-api-response-schemas";
import { buildOpenApiDocument, buildOpenApiResponseSchemas, buildOpenApiResponseSchemasWithAudit } from "../maintenance/generate-openapi-spec";
import {
  applyOpenApiFieldDictionary,
  AUTO_HASHED_OPENAPI_KEY_PATTERN,
  MAX_UNDESCRIBED_OPENAPI_PROPERTIES,
  SCHEMA_FIELD_DESCRIPTIONS,
  SCHEMA_PATH_DESCRIPTIONS,
  SHARED_DEF_FIELD_DESCRIPTIONS,
} from "../lib/openapi-field-dictionary";
import { PSI_CONDITION_BAND_VALUES } from "@shared/types/stability-constants";
import { TelegramPulseOutputSchema, TelegramPulseSchema } from "@shared/types/status/telegram";

type JsonSchemaObject = Record<string, unknown> & { $ref?: string };
const ENDPOINTS: readonly PublicApiArtifactEndpoint[] = PUBLIC_API_ARTIFACT_ENDPOINTS;
const doc = buildOpenApiDocument();
const docSchemas = doc.components.schemas as Record<string, unknown>;
const readJson = <T = unknown>(...parts: string[]): T => JSON.parse(readFileSync(join(process.cwd(), ...parts), "utf8")) as T;
const resolveRef = (s: unknown, c: Record<string, unknown>): JsonSchemaObject => {
  const o = s as JsonSchemaObject;
  return typeof o.$ref !== "string" ? o : o.$ref.replace("#/components/schemas/", "").split("/").reduce<unknown>((a, k) => (a as Record<string, unknown>)[k], c) as JsonSchemaObject;
};
const resolveTree = (s: unknown, c: Record<string, unknown>, seen = new Set<string>()): unknown => {
  if (Array.isArray(s)) return s.map((x) => resolveTree(x, c, seen));
  if (typeof s !== "object" || s === null) return s;
  const o = s as JsonSchemaObject;
  if (typeof o.$ref === "string" && !seen.has(o.$ref)) {
    const next = new Set(seen).add(o.$ref);
    const res = resolveTree(resolveRef(o, c), c, next) as JsonSchemaObject;
    return { ...res, ...Object.fromEntries(Object.entries(o).filter(([k]) => k !== "$ref").map(([k, v]) => [k, resolveTree(v, c, next)])) };
  }
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, resolveTree(v, c, seen)]));
};
const collectProp = (s: unknown, p: string): JsonSchemaObject[] => {
  if (Array.isArray(s)) return s.flatMap((x) => collectProp(x, p));
  if (typeof s !== "object" || s === null) return [];
  const o = s as JsonSchemaObject, props = o.properties as Record<string, unknown> | undefined;
  return [...(props?.[p] ? [props[p] as JsonSchemaObject] : []), ...Object.values(o).flatMap((v) => collectProp(v, p))];
};

describe("OpenAPI runtime response contracts", () => {
  it("serializes identically across locales", () => {
    using spy = vi.spyOn(String.prototype, "localeCompare");
    for (const locale of ["en", "sv"]) {
      const { compare } = new Intl.Collator(locale);
      spy.mockImplementation(function (this: string, other) { return compare(this, other); });
      expect(JSON.stringify(buildOpenApiDocument())).toBe(JSON.stringify(doc));
    }
  });

  it("derives response components, security, error bodies, retry headers, and query/cursor contracts", () => {
    const hist = docSchemas.YieldHistoryResponse as { properties: { history: { items: Record<string, unknown> } } };
    const man = docSchemas.YieldAdapterManifestResponse as { properties: { entries: { items: { properties: { lifecycle: { enum: readonly string[] } } } } } };
    const fields = Object.keys(resolveRef(hist.properties.history.items, docSchemas).properties as Record<string, unknown>);
    expect(fields).toEqual(Object.keys(YieldHistoryResponseSchema.shape.history.element.shape));
    expect(fields).toEqual(expect.arrayContaining(["pysAtPublish", "safetyAtPublish", "varianceAtPublish", "pysInputsAtPublish", "pysReproducibility"]));
    expect(man.properties.entries.items.properties.lifecycle.enum).toEqual(YIELD_ADAPTER_LIFECYCLE_VALUES);

    const op = doc.paths["/api/stablecoin/{stablecoinId}"].get;
    expect(op.security ?? doc.security).toEqual([{ ApiKeyAuth: [] }]);
    expect(op.responses).toHaveProperty("401"); expect(op.responses).toHaveProperty("429");
    expect(op.parameters).toContainEqual(expect.objectContaining({ name: "stablecoinId", in: "path", required: true }));
    expect(op.responses["200"].content["application/json"].schema).toEqual({ $ref: "#/components/schemas/StablecoinDetailResponse" });
    const pub = doc.paths["/api/health"].get;
    expect(pub.security).toEqual([]); expect(pub.responses).not.toHaveProperty("401"); expect(pub.responses).not.toHaveProperty("429");

    for (const p of ["/api/safety-grades", "/api/dependency-graph/v1", "/api/dependency-scenarios/v1"]) {
      expect(doc.paths[p].get.responses, p).toHaveProperty("429");
      expect(doc.paths[p].get.responses, p).not.toHaveProperty("401");
    }
    const retry = (s: "429" | "503") => (op.responses[s] as { headers: Record<string, { required: boolean; schema: Record<string, unknown> }> }).headers["Retry-After"];
    expect(retry("429")).toMatchObject({ required: true, schema: { type: "integer", minimum: 1 } });
    expect(retry("503")).toMatchObject({ required: false, schema: { type: "integer", minimum: 1 } });

    const apiErr = resolveRef({ $ref: "#/components/schemas/ApiError" }, docSchemas) as { required: string[]; additionalProperties?: unknown; properties: Record<string, { type: string }> };
    expect([apiErr.required, apiErr.properties.error.type, apiErr.properties.reason.type, apiErr.additionalProperties !== false]).toEqual([["error"], "string", "string", true]);
    for (const { path } of ENDPOINTS) for (const [s, r] of Object.entries(doc.paths[path].get.responses))
      if (Number(s) >= 400) expect((r as { content: unknown }).content, `${path} ${s}`).toMatchObject({ "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } });
    const errBody = z.fromJSONSchema(apiErr as never);
    expect([errBody.safeParse({ error: "x" }).success, errBody.safeParse({ error: "m", message: "m", reason: "r", extra: 1 }).success, errBody.safeParse({ reason: "r" }).success, errBody.safeParse({ error: 1 }).success]).toEqual([true, true, false, false]);

    const bl = doc.paths["/api/blacklist"].get, blP = new Map(bl.parameters.map((p) => [p.name, p]));
    expect(blP.get("cursor")).toMatchObject({ in: "query", required: false, schema: { type: "string" } });
    expect([blP.has("offset"), blP.has("includeTotal")]).toEqual([true, true]);
    expect(bl.description).toContain("pass nextCursor URL-encoded as cursor with the same filters, sortBy, sortDirection and limit, and omit offset");
    expect(bl.description).toContain("The maximum offset is 25,000, and totalExact: false means total is a lower bound.");
    expect((resolveTree({ $ref: "#/components/schemas/BlacklistResponse" }, docSchemas) as { properties: Record<string, unknown> }).properties).toHaveProperty("nextCursor");

    const mbMedia = doc.paths["/api/mint-burn-events"].get.responses["200"].content["application/json"];
    const valMb = new Ajv().compile({ ...mbMedia.schema, components: doc.components }), legacy = { events: [], total: 0 };
    expect([valMb(legacy), valMb({ ...legacy, totalExact: "false" }), valMb({ ...legacy, nextCursor: 0 })]).toEqual([true, false, false]);
    expect(PUBLIC_API_RESPONSE_SCHEMAS.MintBurnEventsResponse.parse(legacy)).toEqual(legacy);
    expect(mbMedia.examples?.sample.value).toMatchObject({ totalExact: true, nextCursor: null });

    const days = doc.paths["/api/non-usd-share"].get.parameters.find((p) => p.name === "days");
    expect(days).toMatchObject({ required: false, schema: { type: "integer", minimum: 30, maximum: 5000 } });
    expect(days?.description).toBe("Historical lookback window in days. Omit days to use 5000; supplied values must be integers from 30 to 5000.");
    expect(days?.description).not.toContain("`0`");
  });

  it("resolves every emitted ref, binds named schemas, and rejects empty/erased response shapes", () => {
    const left = z.object({ value: z.string() }), right = z.object({ value: z.number() });
    const pair = z.object({ left, right });
    const schemas = buildOpenApiResponseSchemas({ CollisionResponse: z.object({ left, right, pair, again: pair }) });
    const walk = (v: unknown, root: unknown): void => {
      if (!v || typeof v !== "object") return;
      for (const [k, c] of Object.entries(v)) {
        if (k === "$ref") {
          expect(c).toMatch(/^#\//);
          expect((c as string).slice(2).split("/").reduce<unknown>((a, s) => (a as Record<string, unknown>)?.[s.replace(/~1/g, "/").replace(/~0/g, "~")], root), String(c)).toBeDefined();
        } else walk(c, root);
      }
    };
    walk(doc, doc); walk(schemas, { components: { schemas } });
    const col = resolveTree(schemas.CollisionResponse, schemas) as { properties: { left: { properties: { value: { type: string } } }; right: { properties: { value: { type: string } } } } };
    expect([col.properties.left.properties.value.type, col.properties.right.properties.value.type]).toEqual(["string", "number"]);

    const extra = z.object({ value: z.boolean() });
    const shifted = buildOpenApiResponseSchemas({
      AddedResponse: z.object({ extra, again: extra }),
      CollisionResponse: z.object({ right, left, pair, again: pair }),
    });
    expect(shifted.CollisionResponse.properties).toEqual(schemas.CollisionResponse.properties);

    const reg = new Set(Object.keys(PUBLIC_API_RESPONSE_SCHEMAS));
    const named = ENDPOINTS.map((e) => e.responseSchema).filter((n): n is NonNullable<typeof n> => n !== undefined);
    expect([named.length > 0, named.every((n) => reg.has(n))]).toEqual([true, true]);
    expect(ENDPOINTS.filter((e) => e.responseSchema === undefined).map((e) => e.key).sort()).toEqual([...OPENAPI_JSON_VALUE_ENDPOINT_KEYS].sort());
    expect(() => buildOpenApiResponseSchemas({ BrokenResponse: z.any() })).toThrow('Public API response schema "BrokenResponse" converted to an empty JSON Schema');
    for (const rows of [z.array(z.any()), z.array(z.object({ value: z.string() }).transform((v) => v))])
      expect(() => buildOpenApiResponseSchemas({ BrokenItemsResponse: z.object({ rows }) })).toThrow(/BrokenItemsResponse.*empty array items/);
  });

  it("preserves stablecoin fields, bounded facts, transforms, contract version, 403s, and valid examples", () => {
    const response = resolveTree(docSchemas.StablecoinListResponse, docSchemas) as { properties: { peggedAssets: { items: JsonSchemaObject } } };
    const items = response.properties.peggedAssets.items, props = items.properties as Record<string, unknown>;
    expect(Object.keys(props)).toEqual(Object.keys(StablecoinDataOutputSchema.shape));
    expect(props).not.toHaveProperty("gecko_id");
    expect(items.required).toEqual(expect.arrayContaining(["geckoId", "listingClass", "priceConfidence", "priceObservedAt", "circulatingPrevDay", "consensusSources"]));
    expect((docSchemas.ListingClass as { enum: unknown }).enum).toEqual(LISTING_CLASS_VALUES);
    for (const k of ["StablecoinList", "StablecoinSummary", "PegSummary", "YieldRankings", "YieldRankingsSummary", "DependencyGraph", "SafetyGrades"])
      expect(collectProp(resolveTree(docSchemas[`${k}Response`], docSchemas), "listingClass")[0]?.anyOf, k).toContainEqual({ type: "null" });
    const out = StablecoinDataSchema.parse({
      id: "usdc-circle", name: "USD Coin", symbol: "USDC", gecko_id: "usd-coin", pegType: "peggedUSD", pegMechanism: "fiat-backed",
      price: null, priceSource: null, priceUpdatedAt: 1700000000, circulating: { peggedUSD: 0 }, chains: ["Ethereum"],
      chainCirculating: { Ethereum: { current: null, circulatingPrevDay: 0 } }, supplySource: "defillama", supplyObservedAt: 1700000000, supplyRestored: true,
      supplyGapFill: { method: "coingecko-single-missing-chain", admission: "entered", missingChainId: "1", canonicalSource: "defillama", canonicalCurrentUsd: 100, supplementalSource: "coingecko", supplementalCurrentUsd: 110, ratio: 1.1, maxRatio: 1.2, observedAt: 1700000000 },
    });
    expect([out.geckoId, out.priceObservedAt]).toEqual(["usd-coin", 1700000000]);
    const vList = z.fromJSONSchema(response as Parameters<typeof z.fromJSONSchema>[0]);
    expect([vList.safeParse({ peggedAssets: [out] }).success, vList.safeParse({ peggedAssets: [42] }).success, vList.safeParse({ peggedAssets: [{ ...out, price: "x" }] }).success, vList.safeParse({ peggedAssets: [{ ...out, chainCirculating: { Ethereum: { current: -1 } } }] }).success]).toEqual([true, false, false, false]);

    const resSchema = resolveTree(docSchemas.StablecoinReservesResponse, docSchemas);
    expect(collectProp(resSchema, "selfReferential")).toEqual([]);
    const bFacts = collectProp(resSchema, "boundedFacts");
    expect(bFacts.length).toBeGreaterThan(0);
    const bf = ReserveBoundedFactSchema.parse({
      factKey: "cash-liquidity", kind: "currently-liquid-fraction", scope: { kind: "reserve-envelope" }, asOfSec: 1700000000,
      publisher: "issuer", sourceUrls: ["https://example.com/reserves"], assertion: "Cash", contentDigest: "a".repeat(64),
      provenance: { kind: "producer-observation", observer: "issuer-api", sourceId: "reserves", sourceGenerationId: "g1", observedAtSec: 1700000000, maxAgeSec: 3600, confidence: "high" },
      assetId: "cash", unit: "USD", chain: "offchain", currentlyWithdrawable: 50, totalHeld: 100, snapshotAtSec: 1700000000, availabilityMeaning: "currently-withdrawable-native-asset",
    });
    const { provenance: _p, ...noEv } = bf; void _p;
    for (const arr of bFacts) {
      const itms = arr.items as { oneOf?: JsonSchemaObject[]; anyOf?: JsonSchemaObject[] };
      expect((itms.oneOf ?? itms.anyOf ?? []).map((x) => (x.properties as Record<string, { const: string }>).kind.const).sort()).toEqual([...ReserveBoundedFactKindSchema.options].sort());
      const v = z.fromJSONSchema(arr as Parameters<typeof z.fromJSONSchema>[0]);
      expect([v.safeParse([bf]).success, v.safeParse([42]).success, v.safeParse([{ ...bf, kind: "unknown" }]).success, v.safeParse([noEv]).success]).toEqual([true, false, false, false]);
    }

    const sMap = docSchemas as Record<string, { properties?: Record<string, unknown> }>;
    for (const n of ["UsdsStatusResponse", "DailyDigestResponse", "TelegramPulseResponse"]) expect(Object.keys(sMap[n].properties ?? {}).length).toBeGreaterThan(0);

    expect([doc.info.version, doc.info.version !== "1.0.0"]).toEqual([PUBLIC_API_CONTRACT_VERSION, true]);
    let validated = 0;
    for (const ep of ENDPOINTS) {
      const op = doc.paths[ep.path].get, plans = getEndpointDefinitionByKey(ep.key)?.requiredKeyPlans;
      if (plans?.length) expect(op.responses, ep.path).toHaveProperty("403"); else expect(op.responses, ep.path).not.toHaveProperty("403");
      if (!ep.responseSchema) continue;
      const media = op.responses["200"].content["application/json"] as { schema: Record<string, unknown>; examples?: Record<string, { summary: string; value: unknown }> };
      const entries = Object.entries(media.examples ?? {});
      expect(entries.length, ep.path).toBeGreaterThan(0);
      const val = z.fromJSONSchema(resolveTree(media.schema, docSchemas) as Parameters<typeof z.fromJSONSchema>[0]);
      for (const [name, ex] of entries) { const r = val.safeParse(ex.value); expect(r.success, `${ep.path} "${name}": ${r.success ? "" : r.error.message}`).toBe(true); validated += 1; }
    }
    expect(validated).toBeGreaterThanOrEqual(Object.keys(PUBLIC_API_RESPONSE_SCHEMAS).length);
  });
});

const StablecoinDetailResponseSchema = PUBLIC_API_RESPONSE_SCHEMAS.StablecoinDetailResponse;
const resolveSharedRef = (s: JsonSchemaObject): JsonSchemaObject =>
  typeof s.$ref !== "string" ? s : s.$ref.replace("#/", "").split("/").reduce<unknown>((a, k) => (a as Record<string, unknown>)[k], doc) as JsonSchemaObject;

describe("public API response schemas & artifact catalog", () => {
  it("validates SafetyGrades, StablecoinDetail, summary, NonUsdShare, snapshots, PSI, and Telegram pulse schemas", () => {
    const sg = PUBLIC_API_RESPONSE_SCHEMAS.SafetyGradesResponse;
    const env = { schemaVersion: 1, model: "v9", methodologyVersion: "10.01", asOfSec: 1790972280, updatedAt: 1790972280, publicationStatus: "current" };
    const gap = { id: "technical", ratingStatus: "pipeline-gap", score: null, grade: null, partialEvidence: { reasonCode: "partial-evidence-pipeline-gap", excludedPillars: ["backing", "control"], causes: ["A"] } };
    const partial = { id: "partial", ratingStatus: "rated", score: 77, grade: "B+", partialEvidence: { reasonCode: "partial-evidence-pipeline-gap", excludedPillars: ["backing"], causes: ["B"] } };
    expect(sg.parse({ ...env, grades: [gap, partial] }).grades).toEqual([gap, partial]);
    for (const sub of [{ ...gap, grade: "NR" }, { ...gap, score: 0 }, { ...partial, grade: null }]) expect(sg.safeParse({ ...env, grades: [sub] }).success).toBe(false);

    const nullP = { price: null, priceSource: null, priceConfidence: null, priceUpdatedAt: 1_700_000_000, priceObservedAt: null, tokens: [{ date: 1_700_000_000, totalCirculatingUSD: { peggedUSD: 100 } }], providerExtra: "retained" };
    expect([StablecoinDetailResponseSchema.parse(nullP), StablecoinDetailResponseSchema.safeParse({ ...nullP, priceConfidence: "bogus" }).success]).toEqual([nullP, false]);

    const sumBase = { id: "usdt-tether", name: "Tether", symbol: "USDT", pegType: "peggedUSD", pegMechanism: "fiat-backed", listingClass: "core-stablecoin", priceUsd: 1.0001, priceSource: "coingecko+defillama-list", priceConfidence: "high", priceObservedAt: 1_700_000_000, priceSyncedAt: 1_700_000_060, priceUpdatedAt: 1_700_000_060, supplySource: "defillama", supplyObservedAt: 1_700_000_000, supplyRestored: true, supplyByPegUsd: { peggedUSD: 100 }, supplyUsd: { current: 100, currentUnavailableReason: null, prevDay: 90, prevWeek: 80, prevMonth: 70, change1d: 10, change7d: 20, change30d: 30 }, chainCount: 2, updatedAt: 1_779_105_600 };
    const detP = { price: 1.0001, tokens: [{ date: 1779105600, totalCirculatingUSD: { peggedUSD: 100 }, totalCirculating: { peggedUSD: 100 } }] };
    const nuP = [{ date: 1_779_105_600, commodityShare: 0, fiatNonUsdShare: 0.0456, commodity: 0, fiatNonUsd: 456, total: 10_000 }];
    const idxP = { snapshots: [{ snapshotDate: "2026-05-16", methodologyVersions: { pegScore: "7.25", psi: "3.3" }, safetyScoreIdentity: null, contentHash: "abc123", byteSize: 12345, createdAt: 1_779_105_600 }], pagination: { limit: 500, hasMore: false, nextCursor: null } };
    const scP = { snapshotDate: "2026-05-16", stablecoinId: "usdc-circle", generatedAt: 1_779_105_600, methodologyVersions: { pegScore: "7.25" }, safetyScoreIdentity: null, stablecoin: { id: "usdc-circle", symbol: "USDC" }, scores: { reportCard: { score: 92.4, grade: "A-" }, psi: { score: 87.4, band: "STEADY" }, dews: { stablecoinId: "usdc-circle", score: 18 }, liquidity: { stablecoinId: "usdc-circle", liquidityScore: 9.2 } } };
    for (const [schema, good, bad, path] of [
      [StablecoinDetailResponseSchema, detP, { ...detP, price: "x" }, ["price"]],
      [StablecoinSummaryResponseSchema, sumBase, { ...sumBase, priceUsd: "x" }, ["priceUsd"]],
      [NonUsdShareResponseSchema, nuP, [{ ...nuP[0], date: "x" }], [0, "date"]],
      [SnapshotsIndexResponseSchema, idxP, { ...idxP, snapshots: [{ ...idxP.snapshots[0], byteSize: "x" }] }, ["snapshots", 0, "byteSize"]],
      [SnapshotCoinResponseSchema, scP, { ...scP, stablecoinId: 123 }, ["stablecoinId"]],
    ] as const) {
      expect(schema.safeParse(good).success).toBe(true);
      const inv = schema.safeParse(bad);
      expect(inv.success).toBe(false);
      if (!inv.success) expect(inv.error.issues.map(({ code, path: p }) => ({ code, path: p }))).toEqual([{ code: "invalid_type", path }]);
    }

    const uBase = { ...sumBase, listingClass: null, priceUsd: 1, priceSource: null, priceConfidence: null, priceObservedAt: null, priceSyncedAt: null, priceUpdatedAt: null, supplySource: null, supplyObservedAt: null, supplyRestored: false, supplyByPegUsd: {}, chainCount: 0 };
    const unavail = { current: null, currentUnavailableReason: "supply-buckets-missing", prevDay: 90, prevWeek: null, prevMonth: null, change1d: null, change7d: null, change30d: null };
    const { currentUnavailableReason: _o, ...noReason } = unavail; void _o;
    expect([StablecoinSummaryResponseSchema.safeParse({ ...uBase, supplyUsd: unavail }).success, StablecoinSummaryResponseSchema.safeParse({ ...uBase, listingClass: "bogus", supplyUsd: unavail }).success, StablecoinSummaryResponseSchema.safeParse({ ...uBase, supplyUsd: noReason }).success]).toEqual([true, false, false]);

    const psi = docSchemas.StabilityIndexResponse as { required: readonly string[]; properties: { current: { anyOf: Array<{ properties: Record<string, Record<string, unknown>> }> }; malformedRows: Record<string, unknown> } };
    const cur = psi.properties.current.anyOf[0].properties;
    expect([resolveSharedRef(cur.band as JsonSchemaObject).enum, resolveSharedRef(cur.avg24hBand as JsonSchemaObject).enum, psi.properties.malformedRows, psi.required.includes("malformedRows")]).toEqual([[...PSI_CONDITION_BAND_VALUES], [...PSI_CONDITION_BAND_VALUES], expect.objectContaining({ type: "number" }), false]);

    const pulse = docSchemas.TelegramPulseResponse as { required: readonly string[]; properties: Record<string, unknown> };
    const served = TelegramPulseSchema.parse({ activeWatchers: 42, coinSubscriptions: 7, topCoins: ["USDT"], watcherHistory: [{ date: "2026-09-21", timestamp: 1_790_000_000, activeWatchers: 42 }], pendingDeliveries: null, updatedAt: 1_790_000_000, updatedEverySeconds: 900 });
    expect(TelegramPulseOutputSchema.parse(served)).toEqual(served);
    for (const f of ["currentSnapshotAt", "lifecycleHistoryUpdatedAt", "quality", "privacy"]) { expect(pulse.properties[f], f).toBeDefined(); expect(pulse.required, f).toContain(f); }
    expect(pulse.properties).toHaveProperty("watcherHistory");
  });

  it("verifies catalog exclusions, MCP/badge methods, and Postman variables", () => {
    expect(ENDPOINTS.find(({ path }) => path === "/api/report-cards/v9")?.description).toContain("API schema-9 Safety Score report cards from the accepted internal schema-8 publication.");
    const openApi = readJson<{ paths?: Record<string, Record<string, unknown>> }>("public/openapi.json");
    const col = readJson<{ variable: { key: string; value: string }[]; item?: Array<{ item?: Array<{ request?: { method?: string } }> }> }>("public/postman/pharos-api.postman_collection.json");
    const env = readJson<{ values: { key: string; value: string; enabled: boolean }[] }>("public/postman/pharos-api.postman_environment.json");
    const catalogPaths = ENDPOINTS.map((e) => e.path), postmanText = JSON.stringify(col);
    for (const p of ["/api/donor-key-claims", "/api/key-pickup/redeem", "/api/feedback", "/api/api-keys", "/api/stablecoin-detail-snapshot-inputs"]) {
      expect(catalogPaths, p).not.toContain(p); expect(Object.keys(openApi.paths ?? {}), p).not.toContain(p); expect(postmanText, p).not.toContain(p);
    }
    expect([Object.keys(openApi.paths!["/api/mcp"]), Object.keys(openApi.paths!["/api/badge/{id}.svg"])]).toEqual([["post"], ["get", "head"]]);
    expect(doc.paths["/api/depeg-events"].get.responses).toHaveProperty("409");
    expect(doc.paths["/api/stablecoin/{stablecoinId}"].get.responses).toMatchObject({ 200: { headers: { ETag: expect.anything() } }, 304: {}, 404: {} });
    expect(new Set(col.item?.flatMap((f) => f.item?.map((i) => i.request?.method) ?? []) ?? [])).toEqual(new Set(["GET"]));
    const fromCol = col.variable.find((e) => e.key === "snapshotDate"), fromEnv = env.values.find((e) => e.key === "snapshotDate");
    expect([fromCol?.value, fromEnv?.value, env.values.every((e) => e.enabled)]).toEqual([expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), fromCol?.value, true]);
    const declared = new Set([...col.variable.map((e) => e.key), ...env.values.map((e) => e.key)]);
    const referenced = new Set([...JSON.stringify({ ...col, variable: undefined }).matchAll(/\{\{([A-Za-z0-9_]+)\}\}/g)].map((m) => m[1]));
    expect([declared.has("apiKey"), referenced.has("snapshotDate")]).toEqual([true, true]);
    for (const n of referenced) expect(declared.has(n), n).toBe(true);
    for (const f of ["/api/snapshots/{{snapshotDate}}.json", "/api/snapshot/{{snapshotDate}}/stablecoin/{{stablecoinId}}", "/api/snapshots/index (API key required)"]) expect(postmanText).toContain(f);
  });
});

function walkSrc(dir: string, acc: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    if (e === "node_modules" || e === ".generated" || e === "__tests__") continue;
    const f = join(dir, e);
    if (statSync(f).isDirectory()) walkSrc(f, acc); else if (/\.(?:[cm]?[jt]sx?)$/.test(e)) acc.push(f);
  }
  return acc;
}

describe("OpenAPI field dictionary ratchet and header drift parity", () => {
  it("enforces coverage ratchet, orphan-key guard, description/null hygiene, precedence, and runtime isolation", () => {
    const { schemas, audit } = buildOpenApiResponseSchemasWithAudit();
    expect([audit.totalProperties > 5000, audit.undescribedProperties <= MAX_UNDESCRIBED_OPENAPI_PROPERTIES]).toEqual([true, true]);
    expect([audit.orphanPathKeys, audit.orphanSchemaFieldKeys, audit.orphanSharedDefFieldKeys, audit.orphanCommonFieldKeys, audit.hygieneViolations]).toEqual([[], [], [], [], []]);
    const isNull = (n: JsonSchemaObject): boolean => Boolean(n.nullable || n.type === "null" || (Array.isArray(n.type) && n.type.includes("null")) || (Array.isArray(n.anyOf) && (n.anyOf as JsonSchemaObject[]).some(isNull)) || (Array.isArray(n.oneOf) && (n.oneOf as JsonSchemaObject[]).some(isNull)));
    const badNulls: string[] = [];
    const scanNull = (n: unknown, p: string) => {
      if (!n || typeof n !== "object") return;
      const o = n as JsonSchemaObject;
      if (typeof o.description === "string" && /\bor\s+null\b/i.test(o.description) && !isNull(o) && !o.$ref && (o.type || o.anyOf || o.oneOf || o.enum)) badNulls.push(p);
      if (o.properties) for (const [k, v] of Object.entries(o.properties)) scanNull(v, `${p}.${k}`);
      if (o.items) scanNull(o.items, `${p}[]`);
      if (o.additionalProperties && typeof o.additionalProperties === "object") scanNull(o.additionalProperties, `${p}.*`);
      for (const kw of ["anyOf", "oneOf", "allOf"] as const) if (Array.isArray(o[kw])) (o[kw] as unknown[]).forEach((c, i) => scanNull(c, `${p}.${kw}[${i}]`));
    };
    for (const [k, s] of Object.entries(schemas)) scanNull(s, k);
    expect(badNulls).toEqual([]);
    const digestResolved = resolveTree(schemas.DailyDigestResponse, schemas) as {
      properties: { riskSignal: { anyOf: Array<{ properties?: Record<string, { description?: string; type?: unknown; anyOf?: unknown[] }> }> } };
    };
    const riskSignalProps = digestResolved.properties.riskSignal.anyOf.find((b) => b.properties)?.properties;
    expect(riskSignalProps).toBeDefined();
    for (const field of ["stablecoinId", "severityBasis", "peakBasis", "activeCount"] as const) {
      expect(riskSignalProps![field]?.description, `DailyDigestResponse.riskSignal.${field}`).toBeTruthy();
    }
    expect(isNull(riskSignalProps!.activeCount as JsonSchemaObject)).toBe(true);
    expect(PUBLIC_API_RESPONSE_SCHEMAS.DailyDigestResponse.safeParse({
      digest: "Active depeg",
      digestTitle: "Depeg alert",
      digestExtended: null,
      generatedAt: 1_779_105_600,
      editionNumber: 12,
      riskSignal: {
        kind: "depeg",
        stablecoinId: "usde-ethena",
        symbol: "USDE",
        bps: -140,
        mcapUsd: 5_000_000_000,
        severity: "critical",
        severityBasis: "peak-fallback",
        peakBasis: "peer-relative",
        activeCount: null,
        date: null,
      },
      changeSummary: null,
      nextTriggers: null,
      forwardLookOutcomes: null,
      riskTape: null,
      standingConditions: null,
    }).success).toBe(true);

    // Reject auto-hashed Shared_*_h<12hex> names across OpenAPI and field dictionary (DEC-20261229-2).
    const openApiRaw = readFileSync(join(process.cwd(), "public/openapi.json"), "utf8");
    expect(openApiRaw.match(/Shared_[A-Za-z0-9_]*_h[0-9a-f]{12}/g)).toBeNull();
    expect(JSON.stringify(doc).match(/Shared_[A-Za-z0-9_]*_h[0-9a-f]{12}/g)).toBeNull();
    expect(docSchemas).not.toHaveProperty("SharedComponents");
    expect(Object.keys(docSchemas).filter((k) => AUTO_HASHED_OPENAPI_KEY_PATTERN.test(k))).toEqual([]);
    expect(Object.keys(SCHEMA_PATH_DESCRIPTIONS).filter((k) => AUTO_HASHED_OPENAPI_KEY_PATTERN.test(k))).toEqual([]);
    expect(Object.keys(SCHEMA_FIELD_DESCRIPTIONS).filter((k) => AUTO_HASHED_OPENAPI_KEY_PATTERN.test(k))).toEqual([]);
    expect(Object.keys(SHARED_DEF_FIELD_DESCRIPTIONS)).toEqual([]);
    expect(() => buildOpenApiResponseSchemas({ Shared_foo_h0123456789ab: z.object({ a: z.string() }) })).toThrow(/stable human-readable identifier/);
    expect(() => buildOpenApiResponseSchemas({ DigestRiskSignal: z.object({ a: z.string() }) })).toThrow(/name collision/);
    expect(() => buildOpenApiResponseSchemas({ JsonValue: z.object({ a: z.string() }) })).toThrow(/reserved/i);

    const terseFallback = buildOpenApiResponseSchemas({
      TerseNoteResponse: z.object({
        aggregationDisposition: z.string().describe("Defaults to included"),
        explicitNote: z.string().describe("Explicit full-sentence Zod description."),
      }),
    }).TerseNoteResponse as { properties: Record<string, { description?: string }> };
    expect(terseFallback.properties.aggregationDisposition.description).toContain("Pillar aggregation disposition");
    expect(terseFallback.properties.explicitNote.description).toBe("Explicit full-sentence Zod description.");
    expect(openApiRaw).not.toMatch(/"description": "(?:Defaults to |Absent means |No interned |Documentation-classed )/);

    for (const schemaName of [
      "SafetyScoreV9BackingComponent",
      "SafetyScoreV9BackingGroup",
      "SafetyScoreV9BackingFactor",
      "SafetyScoreV9ExitRouteComponent",
      "SafetyScoreV9ControlComponent",
    ] as const) {
      const weightDesc = ((schemas[schemaName] as { properties: Record<string, { description?: string }> }).properties.effectiveScoringWeight.description) ?? "";
      expect(weightDesc, schemaName).toMatch(/defaults to 0 for excluded or not-applicable .*otherwise 1/i);
    }
    const wholeWeightDesc = ((schemas.SafetyScoreV9BackingComponent as { properties: Record<string, { description?: string }> }).properties.wholeAssetWeight.description) ?? "";
    expect(wholeWeightDesc).toMatch(/defaults to `effectiveScoringWeight` when omitted, while null means unavailable/i);
    const pillarCausesDesc = ((schemas.SafetyScoreV9Pillar as { properties: Record<string, { description?: string }> }).properties.limitedEvidenceCauses.description) ?? "";
    expect(pillarCausesDesc).toMatch(/defaults to empty when omitted/i);
    const summaryReasonsDesc = ((schemas.SafetyScoreV9EvidenceResponsibilitySummary as { properties: Record<string, { description?: string }> }).properties.reasonCodes.description) ?? "";
    expect(summaryReasonsDesc).toMatch(/defaults to empty when omitted/i);

    const mb = (schemas.HealthResponse as { properties: { mintBurn: { properties: Record<string, { description?: string }> } } }).properties.mintBurn.properties;
    expect(mb.latestEventTs.description).toContain("Deprecated (30-day notice started 2026-12-22");
    const props = (applyOpenApiFieldDictionary({ ApiError: { type: "object", properties: { error: { type: "string" }, reason: { type: "string", description: "Explicit wins." }, stablecoinId: { type: "string" } } } }).ApiError as { properties: Record<string, { description?: string }> }).properties;
    expect([props.reason.description, props.error.description?.includes("error summary"), props.stablecoinId.description?.includes("Canonical Pharos stablecoin ID")]).toEqual(["Explicit wins.", true, true]);
    expect([...walkSrc(join(process.cwd(), "worker/src")), ...walkSrc(join(process.cwd(), "src"))].filter((f) => readFileSync(f, "utf8").includes("openapi-field-dictionary"))).toEqual([]);
  });

  it("eliminates all declared-vs-sent OpenAPI header drift across all 49 operations", () => {
    type Op = { security?: unknown[]; responses: Record<string, { headers?: Record<string, unknown> }> };
    expect(doc.components.headers["X-RateLimit-Limit"]).toMatchObject({ schema: { type: "integer", minimum: 1 } });
    const hKeys = (op: Op, s: string) => Object.keys(op.responses[s]?.headers ?? {});
    const allOps = Object.entries(doc.paths).flatMap(([path, item]) => Object.entries(item as Record<string, Op>).map(([method, op]) => ({ path, method, op })));
    const keyless = allOps.filter(({ op }) => Array.isArray(op.security) && op.security.length === 0);
    const keyed = allOps.filter(({ op }) => !(Array.isArray(op.security) && op.security.length === 0));
    expect([allOps.length, keyless.length, keyed.length]).toEqual([49, 6, 43]);
    for (const { path, method, op } of keyed) for (const s of ["200", "304", "403", "429"]) if (op.responses[s]) expect(hKeys(op, s), `${method} ${path} ${s}`).toContain("X-RateLimit-Limit");
    for (const { path, method, op } of keyless) for (const s of Object.keys(op.responses)) expect(hKeys(op, s), `${method} ${path} ${s}`).not.toContain("X-RateLimit-Limit");
    const over = ["X-Data-Updated-At", "X-Data-Age", "X-Data-Freshness", "X-Data-Freshness-Budget", "X-Data-Freshness-Reason", "Warning"];
    for (const p of ["/api/health", "/api/resolve", "/api/public-status-history", "/api/digest-snapshot", "/api/snapshots/index", "/api/snapshots/{date}.json", "/api/snapshot/{date}/stablecoin/{stablecoinId}", "/api/dependency-scenarios/v1"])
      for (const h of over) expect(hKeys(doc.paths[p].get as Op, "200"), `${p} ${h}`).not.toContain(h);
    for (const p of ["/api/safety-grades", "/api/report-cards/v9", "/api/report-cards/v9-detail", "/api/dependency-graph/v1"])
      expect(hKeys(doc.paths[p].get as Op, "200"), p).toEqual(expect.arrayContaining(["X-Safety-Score-Status", "X-Safety-Score-Generation", "X-Safety-Score-Freshness-Budget"]));
    const rc200 = hKeys(doc.paths["/api/risk-check"].get as Op, "200");
    expect(rc200).toEqual(expect.arrayContaining(["X-Safety-Score-Status", "X-Safety-Score-Generation"]));
    expect(rc200).not.toContain("X-Safety-Score-Freshness-Budget");
    for (const m of ["get", "head"] as const) expect(hKeys(doc.paths["/api/badge/{id}.svg"][m] as Op, "200")).toEqual(expect.arrayContaining(["Cache-Control", "ETag", "X-Data-Updated-At", "X-Data-Freshness-Budget", "X-Safety-Score-Status", "X-Safety-Score-Generation", "X-Badge-Reason", "Retry-After"]));
    expect(hKeys(doc.paths["/api/dependency-scenarios/v1"].get as Op, "200")).toEqual(expect.arrayContaining(["X-Dependency-Scenario-Storage-Format", "X-Worker-Version"]));
    for (const p of ["/api/snapshots/{date}.json", "/api/snapshot/{date}/stablecoin/{stablecoinId}"]) expect(hKeys(doc.paths[p].get as Op, "503"), p).toContain("X-Snapshot-Archive-Reason");
  });
});
