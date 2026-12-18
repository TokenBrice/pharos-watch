import { readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv from "ajv";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { PUBLIC_API_CONTRACT_VERSION } from "@shared/lib/public-api-contract";
import { getEndpointDefinitionByKey } from "@shared/lib/api-endpoints/definitions";
import { StablecoinDataSchema, StablecoinDataOutputSchema, NonUsdShareResponseSchema } from "@shared/types/supply";
import { LISTING_CLASS_VALUES } from "@shared/types/stablecoin-taxonomy";
import { ReserveBoundedFactKindSchema, ReserveBoundedFactSchema } from "@shared/types/reserve-bounded-facts";
import { YIELD_ADAPTER_LIFECYCLE_VALUES, YieldHistoryResponseSchema } from "@shared/types/yield";
import { OPENAPI_JSON_VALUE_ENDPOINT_KEYS, PUBLIC_API_ARTIFACT_ENDPOINTS, type PublicApiArtifactEndpoint } from "../lib/public-api-artifact-catalog";
import { PUBLIC_API_RESPONSE_SCHEMAS, SnapshotCoinResponseSchema, SnapshotsIndexResponseSchema, StablecoinSummaryResponseSchema } from "../lib/public-api-response-schemas";
import { buildOpenApiDocument, buildOpenApiResponseSchemas } from "../maintenance/generate-openapi-spec";
import { PSI_CONDITION_BAND_VALUES } from "@shared/types/stability-constants";
import { TelegramPulseOutputSchema, TelegramPulseSchema } from "@shared/types/status/telegram";

type JsonSchemaObject = Record<string, unknown> & { $ref?: string };
const ENDPOINTS: readonly PublicApiArtifactEndpoint[] = PUBLIC_API_ARTIFACT_ENDPOINTS;
const doc = buildOpenApiDocument();
const docSchemas = doc.components.schemas as Record<string, unknown>;
const readJson = <T = unknown>(...parts: string[]): T => JSON.parse(readFileSync(join(process.cwd(), ...parts), "utf8")) as T;

function resolveSchemaRef(schema: unknown, components: Record<string, unknown>): JsonSchemaObject {
  const c = schema as JsonSchemaObject;
  if (typeof c.$ref !== "string") return c;
  return c.$ref.replace("#/components/schemas/", "").split("/").reduce<unknown>((acc, seg) => (acc as Record<string, unknown>)[seg], components) as JsonSchemaObject;
}

function resolveSchemaTree(schema: unknown, components: Record<string, unknown>, seen = new Set<string>()): unknown {
  if (Array.isArray(schema)) return schema.map((child) => resolveSchemaTree(child, components, seen));
  if (typeof schema !== "object" || schema === null) return schema;
  const c = schema as JsonSchemaObject;
  if (typeof c.$ref === "string" && !seen.has(c.$ref)) {
    const next = new Set(seen).add(c.$ref);
    const resolved = resolveSchemaTree(resolveSchemaRef(c, components), components, next) as JsonSchemaObject;
    const siblings = Object.fromEntries(Object.entries(c).filter(([k]) => k !== "$ref").map(([k, v]) => [k, resolveSchemaTree(v, components, next)]));
    return { ...resolved, ...siblings };
  }
  return Object.fromEntries(Object.entries(c).map(([k, v]) => [k, resolveSchemaTree(v, components, seen)]));
}

function collectPropSchemas(schema: unknown, prop: string): JsonSchemaObject[] {
  if (Array.isArray(schema)) return schema.flatMap((c) => collectPropSchemas(c, prop));
  if (typeof schema !== "object" || schema === null) return [];
  const c = schema as JsonSchemaObject, props = c.properties as Record<string, unknown> | undefined;
  return [...(props?.[prop] ? [props[prop] as JsonSchemaObject] : []), ...Object.values(c).flatMap((v) => collectPropSchemas(v, prop))];
}

describe("OpenAPI runtime response contracts", () => {
  it("derives documented response components from their canonical Zod schemas", () => {
    const historySchema = docSchemas.YieldHistoryResponse as { properties: { history: { items: Record<string, unknown> } } };
    const manifestSchema = docSchemas.YieldAdapterManifestResponse as { properties: { entries: { items: { properties: { lifecycle: { enum: readonly string[] } } } } } };
    const openApiFields = Object.keys(resolveSchemaRef(historySchema.properties.history.items, docSchemas).properties as Record<string, unknown>);
    expect(openApiFields).toEqual(Object.keys(YieldHistoryResponseSchema.shape.history.element.shape));
    expect(openApiFields).toEqual(expect.arrayContaining(["pysAtPublish", "safetyAtPublish", "varianceAtPublish", "pysInputsAtPublish", "pysReproducibility"]));
    expect(manifestSchema.properties.entries.items.properties.lifecycle.enum).toEqual(YIELD_ADAPTER_LIFECYCLE_VALUES);
  });

  it("emits protected and public operation security, errors, and required path parameters", () => {
    const op = doc.paths["/api/stablecoin/{stablecoinId}"].get;
    expect(op.security ?? doc.security).toEqual([{ ApiKeyAuth: [] }]);
    expect(op.responses).toHaveProperty("401");
    expect(op.responses).toHaveProperty("429");
    expect(op.parameters).toContainEqual(expect.objectContaining({ name: "stablecoinId", in: "path", required: true }));
    expect(op.responses["200"].content["application/json"].schema).toEqual({ $ref: "#/components/schemas/StablecoinDetailResponse" });
    const pub = doc.paths["/api/health"].get;
    expect(pub.security).toEqual([]);
    expect(pub.responses).not.toHaveProperty("401");
    expect(pub.responses).not.toHaveProperty("429");
  });

  it("describes JSON error bodies, anonymous throttles and retry headers", () => {
    for (const path of ["/api/safety-grades", "/api/dependency-graph/v1", "/api/dependency-scenarios/v1"]) {
      const r = doc.paths[path].get.responses;
      expect(r, path).toHaveProperty("429");
      expect(r, path).not.toHaveProperty("401");
    }
    expect(doc.paths["/api/health"].get.responses).not.toHaveProperty("429");
    const prot = doc.paths["/api/stablecoin/{stablecoinId}"].get.responses;
    expect(prot).toHaveProperty("401");
    expect(prot).toHaveProperty("429");
    const retryAfter = (status: "429" | "503") => (prot[status] as { headers: Record<string, { required: boolean; schema: Record<string, unknown> }> }).headers["Retry-After"];
    expect(retryAfter("429")).toMatchObject({ required: true, schema: { type: "integer", minimum: 1 } });
    expect(retryAfter("503")).toMatchObject({ required: false, schema: { type: "integer", minimum: 1 } });

    const apiError = resolveSchemaRef({ $ref: "#/components/schemas/ApiError" }, docSchemas) as { required: string[]; additionalProperties?: unknown; properties: Record<string, { type: string }> };
    expect([apiError.required, apiError.properties.error.type, apiError.properties.reason.type]).toEqual([["error"], "string", "string"]);
    expect(apiError.additionalProperties).not.toBe(false);
    for (const { path } of ENDPOINTS) {
      const item = doc.paths[path];
      for (const [status, res] of Object.entries(item.get.responses)) {
        if (Number(status) >= 400) expect((res as { content: unknown }).content, `${path} ${status}`).toMatchObject({ "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } });
      }
    }
    const body = z.fromJSONSchema(apiError as never);
    expect([
      body.safeParse({ error: "x" }).success, body.safeParse({ error: "maintenance", message: "m", reason: "r", extra: 1 }).success,
      body.safeParse({ reason: "r" }).success, body.safeParse({ error: 1 }).success,
    ]).toEqual([true, true, false, false]);
  });

  it("documents blacklist cursor continuation without changing offset or totals", () => {
    const op = doc.paths["/api/blacklist"].get;
    const byName = new Map(op.parameters.map((p) => [p.name, p]));
    expect(byName.get("cursor")).toMatchObject({ in: "query", required: false, schema: { type: "string" } });
    expect([byName.has("offset"), byName.has("includeTotal")]).toEqual([true, true]);
    expect(op.description).toContain("pass nextCursor URL-encoded as cursor with the same filters, sortBy, sortDirection and limit, and omit offset");
    expect(op.description).toContain("The maximum offset is 25,000, and totalExact: false means total is a lower bound.");
    expect((resolveSchemaTree({ $ref: "#/components/schemas/BlacklistResponse" }, docSchemas) as { properties: Record<string, unknown> }).properties).toHaveProperty("nextCursor");
  });

  it("documents terminal mint/burn pages and accepts legacy responses without cursor metadata", () => {
    const media = doc.paths["/api/mint-burn-events"].get.responses["200"].content["application/json"];
    const validate = new Ajv().compile({ ...media.schema, components: doc.components });
    const legacy = { events: [], total: 0 };
    expect(validate(legacy)).toBe(true);
    expect(PUBLIC_API_RESPONSE_SCHEMAS.MintBurnEventsResponse.parse(legacy)).toEqual(legacy);
    expect(media.examples?.sample.value).toMatchObject({ totalExact: true, nextCursor: null });
    expect(validate({ ...legacy, totalExact: "false" })).toBe(false);
    expect(validate({ ...legacy, nextCursor: 0 })).toBe(false);
  });

  it("states the strict non-USD days bounds and omission default", () => {
    const days = doc.paths["/api/non-usd-share"].get.parameters.find((p) => p.name === "days");
    expect(days).toMatchObject({ required: false, schema: { type: "integer", minimum: 30, maximum: 5000 } });
    expect(days?.description).toBe("Historical lookback window in days. Omit days to use 5000; supplied values must be integers from 30 to 5000.");
    expect(days?.description).not.toContain("`0`");
  });

  it("resolves every emitted reference, including colliding shared shapes", () => {
    const left = z.object({ value: z.string() }), right = z.object({ value: z.number() });
    const schemas = buildOpenApiResponseSchemas({ CollisionResponse: z.object({ left, leftAgain: left, right, rightAgain: right }) });
    const walk = (val: unknown, root: unknown): void => {
      if (!val || typeof val !== "object") return;
      for (const [k, child] of Object.entries(val)) {
        if (k === "$ref") {
          expect(child).toMatch(/^#\//);
          const resolved = (child as string).slice(2).split("/").reduce<unknown>((acc, seg) => (acc as Record<string, unknown>)?.[seg.replace(/~1/g, "/").replace(/~0/g, "~")], root);
          expect(resolved, String(child)).toBeDefined();
        } else walk(child, root);
      }
    };
    walk(doc, doc);
    walk(schemas, { components: { schemas } });
    const collision = resolveSchemaTree(schemas.CollisionResponse, schemas) as { properties: Record<string, { properties: { value: { type: string } } }> };
    expect([collision.properties.left.properties.value.type, collision.properties.right.properties.value.type]).toEqual(["string", "number"]);
  });

  it("keeps every named endpoint response tied to the typed runtime registry", () => {
    const registered = new Set(Object.keys(PUBLIC_API_RESPONSE_SCHEMAS));
    const named = ENDPOINTS.map((e) => e.responseSchema).filter((n): n is NonNullable<typeof n> => n !== undefined);
    expect(named.length).toBeGreaterThan(0);
    expect(named.every((n) => registered.has(n))).toBe(true);
    expect(ENDPOINTS.filter((e) => e.responseSchema === undefined).map((e) => e.key).sort()).toEqual([...OPENAPI_JSON_VALUE_ENDPOINT_KEYS].sort());
  });

  it("rejects empty converted response schemas with their schema name", () => {
    expect(() => buildOpenApiResponseSchemas({ BrokenResponse: z.any() })).toThrow('Public API response schema "BrokenResponse" converted to an empty JSON Schema');
  });

  it.each([z.array(z.any()), z.array(z.object({ value: z.string() }).transform((v) => v))])(
    "rejects nested erased array items instead of publishing an opaque item",
    (rows) => { expect(() => buildOpenApiResponseSchemas({ BrokenItemsResponse: z.object({ rows }) })).toThrow(/BrokenItemsResponse.*empty array items/); },
  );

  it("preserves normalized stablecoin item fields, provenance and nullability in generated JSON Schema", () => {
    const response = resolveSchemaTree(docSchemas.StablecoinListResponse, docSchemas) as { properties: { peggedAssets: { items: JsonSchemaObject } } };
    const items = response.properties.peggedAssets.items, props = items.properties as Record<string, unknown>;
    expect(Object.keys(props)).toEqual(Object.keys(StablecoinDataOutputSchema.shape));
    expect(props).not.toHaveProperty("gecko_id");
    expect(items.required).toEqual(expect.arrayContaining(["geckoId", "listingClass", "priceConfidence", "priceObservedAt", "circulatingPrevDay", "consensusSources"]));
    expect((docSchemas.ListingClass as { enum: unknown }).enum).toEqual(LISTING_CLASS_VALUES);
    for (const k of ["StablecoinList", "StablecoinSummary", "PegSummary", "YieldRankings", "YieldRankingsSummary", "DependencyGraph", "SafetyGrades"]) {
      expect(collectPropSchemas(resolveSchemaTree(docSchemas[`${k}Response`], docSchemas), "listingClass")[0]?.anyOf, k).toContainEqual({ type: "null" });
    }
    const output = StablecoinDataSchema.parse({
      id: "usdc-circle", name: "USD Coin", symbol: "USDC", gecko_id: "usd-coin", pegType: "peggedUSD", pegMechanism: "fiat-backed",
      price: null, priceSource: null, priceUpdatedAt: 1700000000, circulating: { peggedUSD: 0 }, chains: ["Ethereum"],
      chainCirculating: { Ethereum: { current: null, circulatingPrevDay: 0 } }, supplySource: "defillama", supplyObservedAt: 1700000000, supplyRestored: true,
      supplyGapFill: { method: "coingecko-single-missing-chain", admission: "entered", missingChainId: "1", canonicalSource: "defillama", canonicalCurrentUsd: 100, supplementalSource: "coingecko", supplementalCurrentUsd: 110, ratio: 1.1, maxRatio: 1.2, observedAt: 1700000000 },
    });
    expect([output.geckoId, output.priceObservedAt]).toEqual(["usd-coin", 1700000000]);
    const validator = z.fromJSONSchema(response as Parameters<typeof z.fromJSONSchema>[0]);
    expect([
      validator.safeParse({ peggedAssets: [output] }).success, validator.safeParse({ peggedAssets: [42] }).success,
      validator.safeParse({ peggedAssets: [{ ...output, price: "unavailable" }] }).success,
      validator.safeParse({ peggedAssets: [{ ...output, chainCirculating: { Ethereum: { current: -1 } } }] }).success,
    ]).toEqual([true, false, false, false]);
  });

  it("preserves bounded-fact discriminants and evidence fields in generated JSON Schema", () => {
    const reserves = resolveSchemaTree(docSchemas.StablecoinReservesResponse, docSchemas);
    expect(collectPropSchemas(reserves, "selfReferential")).toEqual([]);
    const boundedFacts = collectPropSchemas(reserves, "boundedFacts");
    expect(boundedFacts.length).toBeGreaterThan(0);
    const output = ReserveBoundedFactSchema.parse({
      factKey: "cash-liquidity", kind: "currently-liquid-fraction", scope: { kind: "reserve-envelope" }, asOfSec: 1700000000,
      publisher: "issuer", sourceUrls: ["https://example.com/reserves"], assertion: "Available native cash", contentDigest: "a".repeat(64),
      provenance: { kind: "producer-observation", observer: "issuer-api", sourceId: "reserves", sourceGenerationId: "generation-1", observedAtSec: 1700000000, maxAgeSec: 3600, confidence: "high" },
      assetId: "cash", unit: "USD", chain: "offchain", currentlyWithdrawable: 50, totalHeld: 100, snapshotAtSec: 1700000000, availabilityMeaning: "currently-withdrawable-native-asset",
    });
    const { provenance: _p, ...withoutEvidence } = output;
    void _p;
    for (const array of boundedFacts) {
      const items = array.items as { oneOf?: JsonSchemaObject[]; anyOf?: JsonSchemaObject[] };
      expect((items.oneOf ?? items.anyOf ?? []).map((v) => (v.properties as Record<string, { const: string }>).kind.const).sort()).toEqual([...ReserveBoundedFactKindSchema.options].sort());
      const v = z.fromJSONSchema(array as Parameters<typeof z.fromJSONSchema>[0]);
      expect([v.safeParse([output]).success, v.safeParse([42]).success, v.safeParse([{ ...output, kind: "unknown" }]).success, v.safeParse([withoutEvidence]).success]).toEqual([true, false, false, false]);
    }
  });

  it("publishes properties for transform-bearing response output shapes", () => {
    const schemas = docSchemas as Record<string, { properties?: Record<string, unknown> }>;
    for (const name of ["UsdsStatusResponse", "DailyDigestResponse", "TelegramPulseResponse"]) {
      expect(schemas[name].properties).toBeDefined();
      expect(Object.keys(schemas[name].properties ?? {})).not.toHaveLength(0);
    }
  });

  it("publishes contract version, 403 plan-gated responses, and schema-valid examples on every response", () => {
    expect(doc.info.version).toBe(PUBLIC_API_CONTRACT_VERSION);
    expect(doc.info.version).not.toBe("1.0.0");
    let validated = 0;
    for (const ep of ENDPOINTS) {
      const op = doc.paths[ep.path].get, plans = getEndpointDefinitionByKey(ep.key)?.requiredKeyPlans;
      if (plans?.length) expect(op.responses, ep.path).toHaveProperty("403");
      else expect(op.responses, ep.path).not.toHaveProperty("403");
      if (!ep.responseSchema) continue;
      const media = op.responses["200"].content["application/json"] as { schema: Record<string, unknown>; examples?: Record<string, { summary: string; value: unknown }> };
      expect(media.examples, ep.path).toBeDefined();
      const entries = Object.entries(media.examples ?? {});
      expect(entries.length, ep.path).toBeGreaterThan(0);
      const validator = z.fromJSONSchema(resolveSchemaTree(media.schema, docSchemas) as Parameters<typeof z.fromJSONSchema>[0]);
      for (const [name, ex] of entries) {
        const parsed = validator.safeParse(ex.value);
        expect(parsed.success, `${ep.path} example "${name}": ${parsed.success ? "" : parsed.error.message}`).toBe(true);
        validated += 1;
      }
    }
    expect(validated).toBeGreaterThanOrEqual(Object.keys(PUBLIC_API_RESPONSE_SCHEMAS).length);
  });
});

const StablecoinDetailResponseSchema = PUBLIC_API_RESPONSE_SCHEMAS.StablecoinDetailResponse;
const resolveSharedRef = (schema: JsonSchemaObject): JsonSchemaObject =>
  typeof schema.$ref !== "string" ? schema : schema.$ref.replace("#/", "").split("/").reduce<unknown>((acc, seg) => (acc as Record<string, unknown>)[seg], doc) as JsonSchemaObject;

describe("public API response schemas", () => {
  it("preserves pipeline-gap nulls separately from NR and partial rated grades in the free contract", () => {
    const schema = PUBLIC_API_RESPONSE_SCHEMAS.SafetyGradesResponse;
    const env = { schemaVersion: 1, model: "v9", methodologyVersion: "10.01", asOfSec: 1790972280, updatedAt: 1790972280, publicationStatus: "current" };
    const gap = { id: "technical", ratingStatus: "pipeline-gap", score: null, grade: null, partialEvidence: { reasonCode: "partial-evidence-pipeline-gap", excludedPillars: ["backing", "control"], causes: ["A"] } };
    const partial = { id: "partial", ratingStatus: "rated", score: 77, grade: "B+", partialEvidence: { reasonCode: "partial-evidence-pipeline-gap", excludedPillars: ["backing"], causes: ["B"] } };
    expect(schema.parse({ ...env, grades: [gap, partial] }).grades).toEqual([gap, partial]);
    for (const sub of [{ ...gap, grade: "NR" }, { ...gap, score: 0 }, { ...partial, grade: null }]) expect(schema.safeParse({ ...env, grades: [sub] }).success).toBe(false);
  });

  it("accepts the public null-price response and preserves its provenance", () => {
    const payload = { price: null, priceSource: null, priceConfidence: null, priceUpdatedAt: 1_700_000_000, priceObservedAt: null, tokens: [{ date: 1_700_000_000, totalCirculatingUSD: { peggedUSD: 100 } }], providerExtra: "retained" };
    expect(StablecoinDetailResponseSchema.parse(payload)).toEqual(payload);
    expect(StablecoinDetailResponseSchema.safeParse({ ...payload, priceConfidence: "bogus" }).success).toBe(false);
  });

  it.each([
    ["isolates invalid price in StablecoinDetailResponseSchema", StablecoinDetailResponseSchema, () => {
      const p = { price: 1.0001, tokens: [{ date: 1779105600, totalCirculatingUSD: { peggedUSD: 100 }, totalCirculating: { peggedUSD: 100 } }] };
      return [p, { ...p, price: "invalid" }];
    }, ["price"]],
    ["isolates invalid priceUsd in StablecoinSummaryResponseSchema", StablecoinSummaryResponseSchema, () => {
      const p = {
        id: "usdt-tether", name: "Tether", symbol: "USDT", pegType: "peggedUSD", pegMechanism: "fiat-backed", listingClass: "core-stablecoin",
        priceUsd: 1.0001, priceSource: "coingecko+defillama-list", priceConfidence: "high", priceObservedAt: 1_700_000_000, priceSyncedAt: 1_700_000_060, priceUpdatedAt: 1_700_000_060,
        supplySource: "defillama", supplyObservedAt: 1_700_000_000, supplyRestored: true, supplyByPegUsd: { peggedUSD: 100 },
        supplyUsd: { current: 100, currentUnavailableReason: null, prevDay: 90, prevWeek: 80, prevMonth: 70, change1d: 10, change7d: 20, change30d: 30 }, chainCount: 2, updatedAt: 1_779_105_600,
      };
      return [p, { ...p, priceUsd: "invalid" }];
    }, ["priceUsd"]],
    ["isolates invalid date in NonUsdShareResponseSchema", NonUsdShareResponseSchema, () => {
      const p = [{ date: 1_779_105_600, commodityShare: 0, fiatNonUsdShare: 0.0456, commodity: 0, fiatNonUsd: 456, total: 10_000 }];
      return [p, [{ ...p[0], date: "invalid" }]];
    }, [0, "date"]],
    ["isolates invalid byteSize in SnapshotsIndexResponseSchema", SnapshotsIndexResponseSchema, () => {
      const p = { snapshots: [{ snapshotDate: "2026-05-16", methodologyVersions: { pegScore: "7.25", psi: "3.3" }, safetyScoreIdentity: null, contentHash: "abc123", byteSize: 12345, createdAt: 1_779_105_600 }], pagination: { limit: 500, hasMore: false, nextCursor: null } };
      return [p, { ...p, snapshots: [{ ...p.snapshots[0], byteSize: "invalid" }] }];
    }, ["snapshots", 0, "byteSize"]],
    ["isolates invalid stablecoinId in SnapshotCoinResponseSchema", SnapshotCoinResponseSchema, () => {
      const p = {
        snapshotDate: "2026-05-16", stablecoinId: "usdc-circle", generatedAt: 1_779_105_600, methodologyVersions: { pegScore: "7.25" }, safetyScoreIdentity: null,
        stablecoin: { id: "usdc-circle", symbol: "USDC" }, scores: { reportCard: { score: 92.4, grade: "A-" }, psi: { score: 87.4, band: "STEADY" }, dews: { stablecoinId: "usdc-circle", score: 18 }, liquidity: { stablecoinId: "usdc-circle", liquidityScore: 9.2 } },
      };
      return [p, { ...p, stablecoinId: 123 }];
    }, ["stablecoinId"]],
  ] as const)("%s", (_name, schema, samples, path) => {
    const [payload, invalidPayload] = samples();
    expect(schema.safeParse(payload).success).toBe(true);
    const invalid = schema.safeParse(invalidPayload);
    expect(invalid.success).toBe(false);
    if (!invalid.success) expect(invalid.error.issues.map(({ code, path }) => ({ code, path }))).toEqual([{ code: "invalid_type", path }]);
  });

  it("accepts unavailable current summary supply only with its reason field present", () => {
    const base = { id: "usdt-tether", name: "Tether", symbol: "USDT", pegType: "peggedUSD", pegMechanism: "fiat-backed", listingClass: null, priceUsd: 1, priceSource: null, priceConfidence: null, priceObservedAt: null, priceSyncedAt: null, priceUpdatedAt: null, supplySource: null, supplyObservedAt: null, supplyRestored: false, supplyByPegUsd: {}, chainCount: 0, updatedAt: 1_779_105_600 };
    const unavailable = { current: null, currentUnavailableReason: "supply-buckets-missing", prevDay: 90, prevWeek: null, prevMonth: null, change1d: null, change7d: null, change30d: null };
    const { currentUnavailableReason: _o, ...withoutReason } = unavailable;
    void _o;
    expect([
      StablecoinSummaryResponseSchema.safeParse({ ...base, supplyUsd: unavailable }).success,
      StablecoinSummaryResponseSchema.safeParse({ ...base, listingClass: "bogus", supplyUsd: unavailable }).success,
      StablecoinSummaryResponseSchema.safeParse({ ...base, supplyUsd: withoutReason }).success,
    ]).toEqual([true, false, false]);
  });

  it("publishes the closed PSI band vocabulary and the route's malformed-row count", () => {
    const psi = docSchemas.StabilityIndexResponse as { required: readonly string[]; properties: { current: { anyOf: Array<{ properties: Record<string, Record<string, unknown>> }> }; malformedRows: Record<string, unknown> } };
    const cur = psi.properties.current.anyOf[0].properties;
    expect([resolveSharedRef(cur.band as JsonSchemaObject).enum, resolveSharedRef(cur.avg24hBand as JsonSchemaObject).enum]).toEqual([[...PSI_CONDITION_BAND_VALUES], [...PSI_CONDITION_BAND_VALUES]]);
    expect(psi.properties.malformedRows).toMatchObject({ type: "number" });
    expect(psi.required).not.toContain("malformedRows");
  });

  it("publishes the Telegram pulse fields the runtime transform produces", () => {
    const pulse = docSchemas.TelegramPulseResponse as { required: readonly string[]; properties: Record<string, unknown> };
    const served = TelegramPulseSchema.parse({ activeWatchers: 42, coinSubscriptions: 7, topCoins: ["USDT"], watcherHistory: [{ date: "2026-09-21", timestamp: 1_790_000_000, activeWatchers: 42 }], pendingDeliveries: null, updatedAt: 1_790_000_000, updatedEverySeconds: 900 });
    expect(TelegramPulseOutputSchema.parse(served)).toEqual(served);
    for (const f of ["currentSnapshotAt", "lifecycleHistoryUpdatedAt", "quality", "privacy"]) { expect(pulse.properties[f], f).toBeDefined(); expect(pulse.required, f).toContain(f); }
    expect(pulse.properties).toHaveProperty("watcherHistory");
    expect(pulse.properties).toHaveProperty("privacy");
  });
});

describe("public API artifact catalog", () => {
  it("advertises the current report cards schema versions", () => {
    expect(PUBLIC_API_ARTIFACT_ENDPOINTS.find(({ path }) => path === "/api/report-cards/v9")?.description).toContain("API schema-9 Safety Score report cards from the accepted internal schema-8 publication.");
  });

  it("excludes key-issuance, write-only and admin routes from public artifacts", () => {
    const catalogPaths = PUBLIC_API_ARTIFACT_ENDPOINTS.map((e) => e.path);
    const openApi = readJson<{ paths?: Record<string, unknown> }>("public/openapi.json");
    const postmanText = JSON.stringify(readJson("public/postman/pharos-api.postman_collection.json"));
    for (const path of ["/api/donor-key-claims", "/api/key-pickup/redeem", "/api/feedback", "/api/api-keys", "/api/stablecoin-detail-snapshot-inputs"]) {
      expect(catalogPaths, path).not.toContain(path);
      expect(Object.keys(openApi.paths ?? {}), path).not.toContain(path);
      expect(postmanText, path).not.toContain(path);
    }
  });

  it("documents MCP and badge methods while keeping Postman GET-only", () => {
    const openApi = readJson<{ paths?: Record<string, Record<string, unknown>> }>("public/openapi.json");
    const postman = readJson<{ item?: Array<{ item?: Array<{ request?: { method?: string } }> }> }>("public/postman/pharos-api.postman_collection.json");
    expect(Object.keys(openApi.paths!["/api/mcp"])).toEqual(["post"]);
    expect(Object.keys(openApi.paths!["/api/badge/{id}.svg"])).toEqual(["get", "head"]);
    expect(doc.paths["/api/depeg-events"].get.responses).toHaveProperty("409");
    expect(doc.paths["/api/stablecoin/{stablecoinId}"].get.responses).toMatchObject({ 200: { headers: { ETag: expect.anything() } }, 304: {}, 404: {} });
    expect(new Set(postman.item?.flatMap((f) => f.item?.map((i) => i.request?.method) ?? []) ?? [])).toEqual(new Set(["GET"]));
  });

  it("resolves every Postman variable from the collection plus environment, including snapshotDate", () => {
    const col = readJson<{ variable: { key: string; value: string }[] }>("public/postman/pharos-api.postman_collection.json");
    const env = readJson<{ values: { key: string; value: string; enabled: boolean }[] }>("public/postman/pharos-api.postman_environment.json");
    const fromCol = col.variable.find((e) => e.key === "snapshotDate"), fromEnv = env.values.find((e) => e.key === "snapshotDate");
    expect(fromCol?.value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect([fromEnv?.value, env.values.every((e) => e.enabled)]).toEqual([fromCol?.value, true]);
    const declared = new Set([...col.variable.map((e) => e.key), ...env.values.map((e) => e.key)]);
    expect(declared.has("apiKey")).toBe(true);
    const referenced = new Set([...JSON.stringify(col.variable.length ? { ...col, variable: undefined } : col).matchAll(/\{\{([A-Za-z0-9_]+)\}\}/g)].map((m) => m[1]));
    expect(referenced.has("snapshotDate")).toBe(true);
    for (const name of referenced) expect(declared.has(name), name).toBe(true);
    const text = JSON.stringify(col);
    for (const frag of ["/api/snapshots/{{snapshotDate}}.json", "/api/snapshot/{{snapshotDate}}/stablecoin/{{stablecoinId}}", "/api/snapshots/index (API key required)"]) expect(text).toContain(frag);
  });
});
