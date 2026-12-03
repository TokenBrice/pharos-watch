import { describe, expect, it } from "vitest";
import { z } from "zod";
import { PUBLIC_API_CONTRACT_VERSION } from "@shared/lib/public-api-contract";
import { getEndpointDefinitionByKey } from "@shared/lib/api-endpoints/definitions";
import { StablecoinDataSchema, StablecoinDataOutputSchema, NonUsdShareResponseSchema } from "@shared/types/supply";
import { LISTING_CLASS_VALUES } from "@shared/types/stablecoin-taxonomy";
import { ReserveBoundedFactKindSchema, ReserveBoundedFactSchema } from "@shared/types/reserve-bounded-facts";
import {
  YIELD_ADAPTER_LIFECYCLE_VALUES,
  YieldHistoryResponseSchema,
} from "@shared/types/yield";
import {
  OPENAPI_JSON_VALUE_ENDPOINT_KEYS,
  PUBLIC_API_ARTIFACT_ENDPOINTS,
  type PublicApiArtifactEndpoint,
} from "../lib/public-api-artifact-catalog";
import {
  PUBLIC_API_RESPONSE_SCHEMAS,
  SnapshotCoinResponseSchema,
  SnapshotsIndexResponseSchema,
  StablecoinSummaryResponseSchema,
} from "../lib/public-api-response-schemas";
import {
  buildOpenApiDocument,
  buildOpenApiResponseSchemas,
} from "../maintenance/generate-openapi-spec";
import { PSI_CONDITION_BAND_VALUES } from "@shared/types/stability-constants";
import { TelegramPulseOutputSchema, TelegramPulseSchema } from "@shared/types/status/telegram";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type JsonSchemaObject = Record<string, unknown> & { $ref?: string };

function resolveSchemaRef(schema: unknown, components: Record<string, unknown>): JsonSchemaObject {
  const candidate = schema as JsonSchemaObject;
  if (typeof candidate.$ref !== "string") {
    return candidate;
  }
  const path = candidate.$ref.replace("#/components/schemas/", "").split("/");
  let resolved: unknown = components;
  for (const segment of path) {
    resolved = (resolved as Record<string, unknown>)[segment];
  }
  return resolved as JsonSchemaObject;
}

function resolveSchemaTree(
  schema: unknown,
  components: Record<string, unknown>,
  seenRefs = new Set<string>(),
): unknown {
  if (Array.isArray(schema)) {
    return schema.map((child) => resolveSchemaTree(child, components, seenRefs));
  }
  if (typeof schema !== "object" || schema === null) {
    return schema;
  }
  const candidate = schema as JsonSchemaObject;
  if (typeof candidate.$ref === "string" && !seenRefs.has(candidate.$ref)) {
    const nextRefs = new Set(seenRefs);
    nextRefs.add(candidate.$ref);
    const resolved = resolveSchemaTree(
      resolveSchemaRef(candidate, components),
      components,
      nextRefs,
    ) as JsonSchemaObject;
    const siblings = Object.fromEntries(
      Object.entries(candidate)
        .filter(([key]) => key !== "$ref")
        .map(([key, child]) => [key, resolveSchemaTree(child, components, nextRefs)]),
    );
    return { ...resolved, ...siblings };
  }
  return Object.fromEntries(
    Object.entries(candidate).map(([key, child]) => [key, resolveSchemaTree(child, components, seenRefs)]),
  );
}

function collectPropertySchemas(schema: unknown, propertyName: string): JsonSchemaObject[] {
  if (Array.isArray(schema)) {
    return schema.flatMap((child) => collectPropertySchemas(child, propertyName));
  }
  if (typeof schema !== "object" || schema === null) {
    return [];
  }
  const candidate = schema as JsonSchemaObject;
  const properties = candidate.properties as Record<string, unknown> | undefined;
  return [
    ...(properties?.[propertyName] ? [properties[propertyName] as JsonSchemaObject] : []),
    ...Object.values(candidate).flatMap((child) => collectPropertySchemas(child, propertyName)),
  ];
}

describe("OpenAPI runtime response contracts", () => {
  const document = buildOpenApiDocument();

  it("derives documented response components from their canonical Zod schemas", () => {
    const schemas = document.components.schemas as Record<string, unknown>;
    const historySchema = schemas.YieldHistoryResponse as {
      properties: { history: { items: Record<string, unknown> } };
    };
    const manifestSchema = schemas.YieldAdapterManifestResponse as {
      properties: { entries: { items: { properties: { lifecycle: { enum: readonly string[] } } } } };
    };
    const runtimeHistoryFields = Object.keys(
      YieldHistoryResponseSchema.shape.history.element.shape,
    );
    const historyItems = resolveSchemaRef(historySchema.properties.history.items, schemas);
    const openApiHistoryFields = Object.keys(historyItems.properties as Record<string, unknown>);

    expect(openApiHistoryFields).toEqual(runtimeHistoryFields);
    expect(openApiHistoryFields).toEqual(expect.arrayContaining([
      "pysAtPublish",
      "safetyAtPublish",
      "varianceAtPublish",
      "pysInputsAtPublish",
      "pysReproducibility",
    ]));
    expect(
      manifestSchema.properties.entries.items.properties.lifecycle.enum,
    ).toEqual(YIELD_ADAPTER_LIFECYCLE_VALUES);
  });

  it("emits protected and public operation security, errors, and required path parameters", () => {
    const protectedOperation = document.paths["/api/stablecoin/{stablecoinId}"].get;
    expect(protectedOperation.security ?? document.security).toEqual([{ ApiKeyAuth: [] }]);
    expect(protectedOperation.responses).toHaveProperty("401");
    expect(protectedOperation.responses).toHaveProperty("429");
    expect(protectedOperation.parameters).toContainEqual(expect.objectContaining({
      name: "stablecoinId", in: "path", required: true,
    }));
    expect(protectedOperation.responses["200"].content["application/json"].schema)
      .toEqual({ $ref: "#/components/schemas/StablecoinDetailResponse" });
    const publicOperation = document.paths["/api/health"].get;
    expect(publicOperation.security).toEqual([]);
    expect(publicOperation.responses).not.toHaveProperty("401");
    expect(publicOperation.responses).not.toHaveProperty("429");
  });

  it("describes JSON error bodies, anonymous throttles and retry headers", () => {
    const schemas = document.components.schemas as Record<string, unknown>;
    const throttled = [
      "/api/safety-grades",
      "/api/dependency-graph/v1",
      "/api/dependency-scenarios/v1",
    ];
    for (const path of throttled) {
      const responses = document.paths[path].get.responses;
      expect(responses, path).toHaveProperty("429");
      expect(responses, path).not.toHaveProperty("401");
    }
    expect(document.paths["/api/health"].get.responses).not.toHaveProperty("429");
    const protectedResponses = document.paths["/api/stablecoin/{stablecoinId}"].get.responses;
    expect(protectedResponses).toHaveProperty("401");
    expect(protectedResponses).toHaveProperty("429");

    const retryAfter = (status: "429" | "503") => (
      document.paths["/api/stablecoin/{stablecoinId}"].get.responses[status] as {
        headers: Record<string, { required: boolean; schema: Record<string, unknown> }>;
      }
    ).headers["Retry-After"];
    expect(retryAfter("429")).toMatchObject({ required: true, schema: { type: "integer", minimum: 1 } });
    expect(retryAfter("503")).toMatchObject({ required: false, schema: { type: "integer", minimum: 1 } });

    const apiError = resolveSchemaRef({ $ref: "#/components/schemas/ApiError" }, schemas) as {
      required: string[];
      additionalProperties?: unknown;
      properties: Record<string, { type: string }>;
    };
    expect(apiError.required).toEqual(["error"]);
    expect(apiError.properties.error.type).toBe("string");
    expect(apiError.properties.reason.type).toBe("string");
    expect(apiError.additionalProperties).not.toBe(false);
    for (const [path, item] of Object.entries(document.paths)) {
      for (const [status, response] of Object.entries(item.get.responses)) {
        if (status === "200") continue;
        expect((response as { content: unknown }).content, `${path} ${status}`).toMatchObject({
          "application/json": { schema: { $ref: "#/components/schemas/ApiError" } },
        });
      }
    }

    const body = z.fromJSONSchema(apiError as never);
    expect(body.safeParse({ error: "x" }).success).toBe(true);
    expect(body.safeParse({ error: "maintenance", message: "m", reason: "r", extra: 1 }).success).toBe(true);
    expect(body.safeParse({ reason: "r" }).success).toBe(false);
    expect(body.safeParse({ error: 1 }).success).toBe(false);
  });

  it("documents blacklist cursor continuation without changing offset or totals", () => {
    const operation = document.paths["/api/blacklist"].get;
    const byName = new Map(operation.parameters.map((parameter) => [parameter.name, parameter]));
    expect(byName.get("cursor")).toMatchObject({ in: "query", required: false, schema: { type: "string" } });
    expect(byName.has("offset")).toBe(true);
    expect(byName.has("includeTotal")).toBe(true);
    expect(operation.description).toContain("pass nextCursor URL-encoded as cursor with the same filters, sortBy, sortDirection and limit, and omit offset");
    expect(operation.description).toContain("The maximum offset is 25,000, and totalExact: false means total is a lower bound.");
    const schemas = document.components.schemas as Record<string, unknown>;
    const response = resolveSchemaTree({ $ref: "#/components/schemas/BlacklistResponse" }, schemas) as {
      properties: Record<string, unknown>;
      required?: string[];
    };
    expect(response.properties).toHaveProperty("nextCursor");
  });

  it("states the strict non-USD days bounds and omission default", () => {
    const days = document.paths["/api/non-usd-share"].get.parameters.find((parameter) => parameter.name === "days");
    expect(days).toMatchObject({ required: false, schema: { type: "integer", minimum: 30, maximum: 5000 } });
    expect(days?.description).toBe("Historical lookback window in days. Omit days to use 5000; supplied values must be integers from 30 to 5000.");
    expect(days?.description).not.toContain("`0`");
  });

  it("resolves every emitted reference, including colliding shared shapes", () => {
    const left = z.object({ value: z.string() });
    const right = z.object({ value: z.number() });
    const schemas = buildOpenApiResponseSchemas({
      CollisionResponse: z.object({ left, leftAgain: left, right, rightAgain: right }),
    });
    const walk = (value: unknown, root: unknown): void => {
      if (!value || typeof value !== "object") return;
      for (const [key, child] of Object.entries(value)) {
        if (key === "$ref") {
          expect(child).toMatch(/^#\//);
          let resolved = root;
          for (const segment of (child as string).slice(2).split("/")) {
            resolved = (resolved as Record<string, unknown>)?.[segment.replace(/~1/g, "/").replace(/~0/g, "~")];
          }
          expect(resolved, String(child)).toBeDefined();
        } else {
          walk(child, root);
        }
      }
    };
    walk(document, document);
    walk(schemas, { components: { schemas } });
    const collision = resolveSchemaTree(schemas.CollisionResponse, schemas) as {
      properties: Record<string, { properties: { value: { type: string } } }>;
    };
    expect(collision.properties.left.properties.value.type).toBe("string");
    expect(collision.properties.right.properties.value.type).toBe("number");
  });

  it("keeps every named endpoint response tied to the typed runtime registry", () => {
    const registeredNames = new Set(Object.keys(PUBLIC_API_RESPONSE_SCHEMAS));
    const endpoints: readonly PublicApiArtifactEndpoint[] = PUBLIC_API_ARTIFACT_ENDPOINTS;
    const namedResponses = endpoints
      .map((endpoint) => endpoint.responseSchema)
      .filter((name): name is NonNullable<typeof name> => name !== undefined);

    expect(namedResponses.length).toBeGreaterThan(0);
    expect(namedResponses.every((name) => registeredNames.has(name))).toBe(true);
    expect(
      endpoints
        .filter((endpoint) => endpoint.responseSchema === undefined)
        .map((endpoint) => endpoint.key)
        .sort(),
    ).toEqual([...OPENAPI_JSON_VALUE_ENDPOINT_KEYS].sort());
  });

  it("rejects empty converted response schemas with their schema name", () => {
    expect(() => buildOpenApiResponseSchemas({ BrokenResponse: z.any() })).toThrow(
      'Public API response schema "BrokenResponse" converted to an empty JSON Schema',
    );
  });

  it.each([
    z.array(z.any()),
    z.array(z.object({ value: z.string() }).transform((value) => value)),
  ])("rejects nested erased array items instead of publishing an opaque item", (rows) => {
    expect(() => buildOpenApiResponseSchemas({ BrokenItemsResponse: z.object({ rows }) }))
      .toThrow(/BrokenItemsResponse.*empty array items/);
  });

  it("preserves normalized stablecoin item fields, provenance and nullability in generated JSON Schema", () => {
    const schemas = document.components.schemas as Record<string, unknown>;
    const response = resolveSchemaTree(schemas.StablecoinListResponse, schemas) as {
      properties: { peggedAssets: { items: JsonSchemaObject } };
    };
    const items = response.properties.peggedAssets.items;
    const properties = items.properties as Record<string, unknown>;
    expect(Object.keys(properties)).toEqual(Object.keys(StablecoinDataOutputSchema.shape));
    expect(properties).not.toHaveProperty("gecko_id");
    expect(items.required).toEqual(expect.arrayContaining([
      "geckoId", "listingClass", "priceConfidence", "priceObservedAt", "circulatingPrevDay", "consensusSources",
    ]));
    expect((schemas.ListingClass as { enum: unknown }).enum).toEqual(LISTING_CLASS_VALUES);
    for (const k of ["StablecoinList", "StablecoinSummary", "PegSummary", "YieldRankings", "YieldRankingsSummary", "DependencyGraph", "SafetyGrades"]) {
      expect(collectPropertySchemas(resolveSchemaTree(schemas[`${k}Response`], schemas), "listingClass")[0]?.anyOf, k).toContainEqual({ type: "null" });
    }
    const output = StablecoinDataSchema.parse({
      id: "usdc-circle", name: "USD Coin", symbol: "USDC", gecko_id: "usd-coin",
      pegType: "peggedUSD", pegMechanism: "fiat-backed", price: null, priceSource: null,
      priceUpdatedAt: 1700000000, circulating: { peggedUSD: 0 }, chains: ["Ethereum"],
      chainCirculating: { Ethereum: { current: null, circulatingPrevDay: 0 } },
      supplySource: "defillama", supplyObservedAt: 1700000000, supplyRestored: true,
      supplyGapFill: {
        method: "coingecko-single-missing-chain", admission: "entered", missingChainId: "1",
        canonicalSource: "defillama", canonicalCurrentUsd: 100,
        supplementalSource: "coingecko", supplementalCurrentUsd: 110,
        ratio: 1.1, maxRatio: 1.2, observedAt: 1700000000,
      },
    });
    expect(output.geckoId).toBe("usd-coin");
    expect(output.priceObservedAt).toBe(1700000000);
    const validator = z.fromJSONSchema(response as Parameters<typeof z.fromJSONSchema>[0]);
    expect(validator.safeParse({ peggedAssets: [output] }).success).toBe(true);
    expect(validator.safeParse({ peggedAssets: [42] }).success).toBe(false);
    expect(validator.safeParse({ peggedAssets: [{ ...output, price: "unavailable" }] }).success).toBe(false);
    expect(validator.safeParse({ peggedAssets: [{
      ...output, chainCirculating: { Ethereum: { current: -1 } },
    }] }).success).toBe(false);
  });

  it("preserves bounded-fact discriminants and evidence fields in generated JSON Schema", () => {
    const schemas = document.components.schemas as Record<string, unknown>;
    const reserves = resolveSchemaTree(schemas.StablecoinReservesResponse, schemas);
    expect(collectPropertySchemas(reserves, "selfReferential")).toEqual([]);
    const boundedFacts = collectPropertySchemas(reserves, "boundedFacts");
    expect(boundedFacts.length).toBeGreaterThan(0);
    for (const array of boundedFacts) {
      const items = array.items as { oneOf?: JsonSchemaObject[]; anyOf?: JsonSchemaObject[] };
      const variants = items.oneOf ?? items.anyOf ?? [];
      expect(variants.map((variant) => (variant.properties as Record<string, { const: string }>).kind.const).sort())
        .toEqual([...ReserveBoundedFactKindSchema.options].sort());
      const output = ReserveBoundedFactSchema.parse({
        factKey: "cash-liquidity", kind: "currently-liquid-fraction", scope: { kind: "reserve-envelope" },
        asOfSec: 1700000000, publisher: "issuer", sourceUrls: ["https://example.com/reserves"],
        assertion: "Available native cash", contentDigest: "a".repeat(64),
        provenance: {
          kind: "producer-observation", observer: "issuer-api", sourceId: "reserves",
          sourceGenerationId: "generation-1", observedAtSec: 1700000000, maxAgeSec: 3600, confidence: "high",
        },
        assetId: "cash", unit: "USD", chain: "offchain",
        currentlyWithdrawable: 50, totalHeld: 100, snapshotAtSec: 1700000000,
        availabilityMeaning: "currently-withdrawable-native-asset",
      });
      const validator = z.fromJSONSchema(array as Parameters<typeof z.fromJSONSchema>[0]);
      expect(validator.safeParse([output]).success).toBe(true);
      expect(validator.safeParse([42]).success).toBe(false);
      expect(validator.safeParse([{ ...output, kind: "unknown" }]).success).toBe(false);
      const { provenance: _provenance, ...withoutEvidence } = output;
      expect(validator.safeParse([withoutEvidence]).success).toBe(false);
    }
  });

  it("publishes properties for transform-bearing response output shapes", () => {
    const schemas = document.components.schemas as Record<string, {
      properties?: Record<string, unknown>;
    }>;

    for (const name of ["UsdsStatusResponse", "DailyDigestResponse", "TelegramPulseResponse"]) {
      expect(schemas[name].properties).toBeDefined();
      expect(Object.keys(schemas[name].properties ?? {})).not.toHaveLength(0);
    }
  });

  it("publishes contract version, 403 plan-gated responses, and schema-valid examples on every response", () => {
    expect(document.info.version).toBe(PUBLIC_API_CONTRACT_VERSION);
    expect(document.info.version).not.toBe("1.0.0");

    const schemas = document.components.schemas as Record<string, unknown>;
    let validatedExamples = 0;

    const endpoints: readonly PublicApiArtifactEndpoint[] = PUBLIC_API_ARTIFACT_ENDPOINTS;
    for (const endpoint of endpoints) {
      const operation = document.paths[endpoint.path].get;
      const requiredPlans = getEndpointDefinitionByKey(endpoint.key)?.requiredKeyPlans;
      if (requiredPlans && requiredPlans.length > 0) {
        expect(operation.responses, endpoint.path).toHaveProperty("403");
      } else {
        expect(operation.responses, endpoint.path).not.toHaveProperty("403");
      }

      if (!endpoint.responseSchema) continue;
      const media = operation.responses["200"].content["application/json"] as {
        schema: Record<string, unknown>;
        examples?: Record<string, { summary: string; value: unknown }>;
      };
      expect(media.examples, endpoint.path).toBeDefined();
      const entries = Object.entries(media.examples ?? {});
      expect(entries.length, endpoint.path).toBeGreaterThan(0);

      const resolvedSchema = resolveSchemaTree(media.schema, schemas);
      const validator = z.fromJSONSchema(resolvedSchema as Parameters<typeof z.fromJSONSchema>[0]);
      for (const [exampleName, example] of entries) {
        const parsed = validator.safeParse(example.value);
        expect(parsed.success, `${endpoint.path} example "${exampleName}": ${parsed.success ? "" : parsed.error.message}`).toBe(true);
        validatedExamples += 1;
      }
    }

    expect(validatedExamples).toBeGreaterThanOrEqual(Object.keys(PUBLIC_API_RESPONSE_SCHEMAS).length);
  });
});

const StablecoinDetailResponseSchema = PUBLIC_API_RESPONSE_SCHEMAS.StablecoinDetailResponse;

function documentSchemas(): Record<string, unknown> {
  return buildOpenApiDocument().components.schemas as Record<string, unknown>;
}

type SharedSchemaObject = Record<string, unknown> & { $ref?: string };

function resolveSharedRef(schema: SharedSchemaObject): SharedSchemaObject {
  const ref = schema.$ref;
  if (typeof ref !== "string") {
    return schema;
  }
  let resolved: unknown = buildOpenApiDocument();
  for (const segment of ref.replace("#/", "").split("/")) {
    resolved = (resolved as Record<string, unknown>)[segment];
  }
  return resolved as SharedSchemaObject;
}

describe("public API response schemas", () => {
  it("preserves pipeline-gap nulls separately from NR and partial rated grades in the free contract", () => {
    const schema = PUBLIC_API_RESPONSE_SCHEMAS.SafetyGradesResponse;
    const envelope = { schemaVersion: 1, model: "v9", methodologyVersion: "10.01", asOfSec: 1790972280, updatedAt: 1790972280, publicationStatus: "current" };
    const gap = { id: "technical", ratingStatus: "pipeline-gap", score: null, grade: null, partialEvidence: { reasonCode: "partial-evidence-pipeline-gap", excludedPillars: ["backing", "control"], causes: ["A"] } };
    const partial = { id: "partial", ratingStatus: "rated", score: 77, grade: "B+", partialEvidence: { reasonCode: "partial-evidence-pipeline-gap", excludedPillars: ["backing"], causes: ["B"] } };
    expect(schema.parse({ ...envelope, grades: [gap, partial] }).grades).toEqual([gap, partial]);
    for (const substitution of [{ ...gap, grade: "NR" }, { ...gap, score: 0 }, { ...partial, grade: null }]) {
      expect(schema.safeParse({ ...envelope, grades: [substitution] }).success).toBe(false);
    }
  });
  it("accepts the public null-price response and preserves its provenance", () => {
    const payload = {
      price: null,
      priceSource: null,
      priceConfidence: null,
      priceUpdatedAt: 1_700_000_000,
      priceObservedAt: null,
      tokens: [{ date: 1_700_000_000, totalCirculatingUSD: { peggedUSD: 100 } }],
      providerExtra: "retained",
    };
    expect(StablecoinDetailResponseSchema.parse(payload)).toEqual(payload);
    expect(StablecoinDetailResponseSchema.safeParse({ ...payload, priceConfidence: "bogus" }).success).toBe(false);
  });
  it.each([
    ["isolates invalid price in StablecoinDetailResponseSchema", StablecoinDetailResponseSchema, () => {
      const payload = {
        price: 1.0001,
        tokens: [{
          date: 1779105600,
          totalCirculatingUSD: { peggedUSD: 100 },
          totalCirculating: { peggedUSD: 100 },
        }],
      };
      return [payload, { ...payload, price: "invalid" }];
    }, ["price"]],
    ["isolates invalid priceUsd in StablecoinSummaryResponseSchema", StablecoinSummaryResponseSchema, () => {
      const payload = {
        id: "usdt-tether",
        name: "Tether",
        symbol: "USDT",
        pegType: "peggedUSD",
        pegMechanism: "fiat-backed",
        listingClass: "core-stablecoin",
        priceUsd: 1.0001,
        priceSource: "coingecko+defillama-list",
        priceConfidence: "high",
        priceObservedAt: 1_700_000_000,
        priceSyncedAt: 1_700_000_060,
        priceUpdatedAt: 1_700_000_060,
        supplySource: "defillama",
        supplyObservedAt: 1_700_000_000,
        supplyRestored: true,
        supplyByPegUsd: { peggedUSD: 100 },
        supplyUsd: {
          current: 100,
          currentUnavailableReason: null,
          prevDay: 90,
          prevWeek: 80,
          prevMonth: 70,
          change1d: 10,
          change7d: 20,
          change30d: 30,
        },
        chainCount: 2,
        updatedAt: 1_779_105_600,
      };
      return [payload, { ...payload, priceUsd: "invalid" }];
    }, ["priceUsd"]],
    ["isolates invalid date in NonUsdShareResponseSchema", NonUsdShareResponseSchema, () => {
      const payload = [{
        date: 1_779_105_600,
        commodityShare: 0,
        fiatNonUsdShare: 0.0456,
        commodity: 0,
        fiatNonUsd: 456,
        total: 10_000,
      }];
      return [payload, [{ ...payload[0], date: "invalid" }]];
    }, [0, "date"]],
    ["isolates invalid byteSize in SnapshotsIndexResponseSchema", SnapshotsIndexResponseSchema, () => {
      const payload = {
        snapshots: [{
          snapshotDate: "2026-05-16",
          methodologyVersions: { pegScore: "7.25", psi: "3.3" },
          safetyScoreIdentity: null,
          contentHash: "abc123",
          byteSize: 12345,
          createdAt: 1_779_105_600,
        }],
        pagination: { limit: 500, hasMore: false, nextCursor: null },
      };
      return [payload, { ...payload, snapshots: [{ ...payload.snapshots[0], byteSize: "invalid" }] }];
    }, ["snapshots", 0, "byteSize"]],
    ["isolates invalid stablecoinId in SnapshotCoinResponseSchema", SnapshotCoinResponseSchema, () => {
      const payload = {
        snapshotDate: "2026-05-16",
        stablecoinId: "usdc-circle",
        generatedAt: 1_779_105_600,
        methodologyVersions: { pegScore: "7.25" },
        safetyScoreIdentity: null,
        stablecoin: { id: "usdc-circle", symbol: "USDC" },
        scores: {
          reportCard: { score: 92.4, grade: "A-" },
          psi: { score: 87.4, band: "STEADY" },
          dews: { stablecoinId: "usdc-circle", score: 18 },
          liquidity: { stablecoinId: "usdc-circle", liquidityScore: 9.2 },
        },
      };
      return [payload, { ...payload, stablecoinId: 123 }];
    }, ["stablecoinId"]],
  ] as const)("%s", (_name, schema, samples, path) => {
    const [payload, invalidPayload] = samples();
    expect(schema.safeParse(payload).success).toBe(true);
    const invalid = schema.safeParse(invalidPayload);
    expect(invalid.success).toBe(false);
    if (!invalid.success) {
      expect(invalid.error.issues.map(({ code, path }) => ({ code, path }))).toEqual([
        { code: "invalid_type", path },
      ]);
    }
  });
  it("accepts unavailable current summary supply only with its reason field present", () => {
    const base = {
      id: "usdt-tether", name: "Tether", symbol: "USDT", pegType: "peggedUSD", pegMechanism: "fiat-backed", listingClass: null,
      priceUsd: 1, priceSource: null, priceConfidence: null,
      priceObservedAt: null, priceSyncedAt: null, priceUpdatedAt: null,
      supplySource: null, supplyObservedAt: null,
      supplyRestored: false, supplyByPegUsd: {}, chainCount: 0, updatedAt: 1_779_105_600,
    };
    const unavailable = {
      current: null, currentUnavailableReason: "supply-buckets-missing",
      prevDay: 90, prevWeek: null, prevMonth: null, change1d: null, change7d: null, change30d: null,
    };
    expect(StablecoinSummaryResponseSchema.safeParse({ ...base, supplyUsd: unavailable }).success).toBe(true);
    expect(StablecoinSummaryResponseSchema.safeParse({ ...base, listingClass: "bogus", supplyUsd: unavailable }).success).toBe(false);
    const { currentUnavailableReason: _omitted, ...withoutReason } = unavailable;
    expect(StablecoinSummaryResponseSchema.safeParse({ ...base, supplyUsd: withoutReason }).success).toBe(false);
  });
  it("publishes the closed PSI band vocabulary and the route's malformed-row count", () => {
    const psi = documentSchemas().StabilityIndexResponse as {
      required: readonly string[];
      properties: {
        current: { anyOf: Array<{ properties: Record<string, Record<string, unknown>> }> };
        malformedRows: Record<string, unknown>;
      };
    };
    const current = psi.properties.current.anyOf[0].properties;

    expect(resolveSharedRef(current.band as SharedSchemaObject).enum).toEqual([...PSI_CONDITION_BAND_VALUES]);
    expect(resolveSharedRef(current.avg24hBand as SharedSchemaObject).enum).toEqual([...PSI_CONDITION_BAND_VALUES]);
    expect(psi.properties.malformedRows).toMatchObject({ type: "number" });
    // The no-history response omits the count, so the contract must not require it.
    expect(psi.required).not.toContain("malformedRows");
  });
  it("publishes the Telegram pulse fields the runtime transform produces", () => {
    const pulse = (documentSchemas().TelegramPulseResponse as {
      required: readonly string[];
      properties: Record<string, unknown>;
    });
    const served = TelegramPulseSchema.parse({
      activeWatchers: 42,
      coinSubscriptions: 7,
      topCoins: ["USDT"],
      watcherHistory: [{ date: "2026-09-21", timestamp: 1_790_000_000, activeWatchers: 42 }],
      pendingDeliveries: null,
      updatedAt: 1_790_000_000,
      updatedEverySeconds: 900,
    });

    // The artifact documents the post-transform shape, so a runtime field add cannot be
    // served while absent from the published contract.
    expect(TelegramPulseOutputSchema.parse(served)).toEqual(served);
    for (const field of ["currentSnapshotAt", "lifecycleHistoryUpdatedAt", "quality", "privacy"]) {
      expect(pulse.properties[field], field).toBeDefined();
      expect(pulse.required, field).toContain(field);
    }
    expect(pulse.properties).toHaveProperty("watcherHistory");
    expect(pulse.properties).toHaveProperty("privacy");
  });
});

const FORBIDDEN_ARTIFACT_PATHS = [
  "/api/donor-key-claims",
  "/api/key-pickup/redeem",
  "/api/feedback",
  "/api/api-keys",
  "/api/stablecoin-detail-snapshot-inputs",
];

describe("public API artifact catalog", () => {
  it("advertises the current report cards schema versions", () => {
    const reportCards = PUBLIC_API_ARTIFACT_ENDPOINTS.find(({ path }) => path === "/api/report-cards/v9");
    expect(reportCards?.description).toContain("API schema-9 Safety Score report cards from the accepted internal schema-8 publication.");
  });

  it("excludes key-issuance, write-only and admin routes from public artifacts", () => {
    const catalogPaths = PUBLIC_API_ARTIFACT_ENDPOINTS.map((endpoint) => endpoint.path);
    const openApi = JSON.parse(readFileSync(join(process.cwd(), "public/openapi.json"), "utf8")) as {
      paths?: Record<string, unknown>;
    };
    const postman = JSON.parse(
      readFileSync(join(process.cwd(), "public/postman/pharos-api.postman_collection.json"), "utf8"),
    ) as unknown;
    const postmanText = JSON.stringify(postman);

    for (const path of FORBIDDEN_ARTIFACT_PATHS) {
      expect(catalogPaths, path).not.toContain(path);
      expect(Object.keys(openApi.paths ?? {}), path).not.toContain(path);
      expect(postmanText, path).not.toContain(path);
    }
  });

  it("keeps generated OpenAPI and Postman artifacts free of POST operations", () => {
    const openApi = JSON.parse(readFileSync(join(process.cwd(), "public/openapi.json"), "utf8")) as {
      paths?: Record<string, Record<string, unknown>>;
    };
    const postman = JSON.parse(
      readFileSync(join(process.cwd(), "public/postman/pharos-api.postman_collection.json"), "utf8"),
    ) as {
      item?: Array<{ item?: Array<{ request?: { method?: string } }> }>;
    };

    for (const operations of Object.values(openApi.paths ?? {})) {
      expect(Object.keys(operations)).toEqual(["get"]);
    }

    const postmanMethods =
      postman.item?.flatMap((folder) => folder.item?.map((item) => item.request?.method) ?? []) ?? [];
    expect(new Set(postmanMethods)).toEqual(new Set(["GET"]));
  });

  it("resolves every Postman variable from the collection plus environment, including snapshotDate", () => {
    const read = (file: string) => JSON.parse(
      readFileSync(join(process.cwd(), "public/postman", file), "utf8"),
    ) as Record<string, unknown>;
    const collection = read("pharos-api.postman_collection.json") as {
      variable: { key: string; value: string }[];
    };
    const environment = read("pharos-api.postman_environment.json") as {
      values: { key: string; value: string; enabled: boolean }[];
    };

    const fromCollection = collection.variable.find((entry) => entry.key === "snapshotDate");
    const fromEnvironment = environment.values.find((entry) => entry.key === "snapshotDate");
    expect(fromCollection?.value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(fromEnvironment?.value).toBe(fromCollection?.value);
    expect(environment.values.every((entry) => entry.enabled)).toBe(true);

    const declared = new Set([
      ...collection.variable.map((entry) => entry.key),
      ...environment.values.map((entry) => entry.key),
    ]);
    expect(declared.has("apiKey")).toBe(true);
    const referenced = new Set(
      [...JSON.stringify(collection.variable.length ? { ...collection, variable: undefined } : collection)
        .matchAll(/\{\{([A-Za-z0-9_]+)\}\}/g)].map((match) => match[1]),
    );
    expect(referenced.has("snapshotDate")).toBe(true);
    for (const name of referenced) expect(declared.has(name), name).toBe(true);

    const text = JSON.stringify(collection);
    expect(text).toContain("/api/snapshots/{{snapshotDate}}.json");
    expect(text).toContain("/api/snapshot/{{snapshotDate}}/stablecoin/{{stablecoinId}}");
    expect(text).toContain("/api/snapshots/index (API key required)");
  });

});
