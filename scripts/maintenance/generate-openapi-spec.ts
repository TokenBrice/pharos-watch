import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { compareCodeUnits } from "@shared/lib/compare";
import { isRecord } from "@shared/lib/type-guards";
import { API_PARTNER_ACCESS_URL, PUBLIC_API_CONTRACT_VERSION } from "@shared/lib/public-api-contract";
import { getEndpointDefinitionByKey } from "@shared/lib/api-endpoints/definitions";
import { StablecoinDataOutputSchema, StablecoinDataSchema } from "@shared/types/supply";
import { ReserveBoundedFactOutputSchema, ReserveBoundedFactSchema } from "@shared/types/reserve-bounded-facts";

import {
  OPENAPI_JSON_VALUE_ENDPOINT_KEYS,
  PUBLIC_API_ARTIFACT_ENDPOINTS,
  PUBLIC_API_ARTIFACT_TAGS,
  type PublicApiArtifactEndpoint,
  type PublicApiHeaderProfile,
} from "../lib/public-api-artifact-catalog";
import {
  applyOpenApiFieldDictionary,
  applyOpenApiFieldDictionaryWithAudit,
  OPENAPI_DESCRIPTION_MIN_LENGTH,
  type OpenApiFieldDictionaryAudit,
} from "../lib/openapi-field-dictionary";
import {
  PUBLIC_API_ERROR_EXAMPLES,
  PUBLIC_API_RESPONSE_EXAMPLES,
  type PublicApiResponseExample,
} from "../lib/public-api-response-examples";
import {
  PUBLIC_API_RESPONSE_COMPONENT_SCHEMAS,
  PUBLIC_API_RESPONSE_SCHEMAS,
  type PublicApiResponseSchemaName,
} from "../lib/public-api-response-schemas";
import { runGeneratorCli } from "../lib/generated-artifacts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUTPUT_PATH = join(__dirname, "../../public/openapi.json");

/**
 * A 200-body contract name: either a registered response schema or the
 * deliberate JsonValue debt entry. Derived from the catalog endpoint type so a
 * new `additionalResponseSchemas` variant cannot drift from `responseSchema`.
 */
type PublicApiResponseSchemaRefName =
  | NonNullable<PublicApiArtifactEndpoint["responseSchema"]>
  | "JsonValue";

function schemaRef(name: PublicApiResponseSchemaRefName) {
  return { $ref: `#/components/schemas/${name}` };
}

const TAG_DESCRIPTIONS = {
  Health: "No-key canary and health probes for API availability checks.",
  Stablecoins: "Current stablecoin registry, per-asset detail, reserves, summaries, and chart surfaces.",
  "Peg Monitoring": "Peg summaries, depeg incidents, and stress signals for stablecoin peg stability.",
  Liquidity: "DEX liquidity scores, history, pool quality, and exit-capacity analytics.",
  Risk: "Safety reports, redemption backstops, events, and cross-signal risk surfaces.",
  Compliance: "Structured EU MiCA and U.S. GENIUS Act regulatory assessments and regime status.",
  Blacklist: "Issuer freeze, blacklist, unblacklist, destroy, and exposure summary data.",
  Flows: "Mint and burn flow aggregates plus normalized issuance-chain event streams.",
  Yield: "Yield Intelligence rankings, adapter manifests, and per-stablecoin yield history.",
  Chains: "Per-chain stablecoin distribution, concentration, quality, and health surfaces.",
  "Market Structure": "Non-USD peg share, alternate peg composition, and public market-structure snapshots.",
  History: "Historical and archive endpoints intended for slower polling or point-in-time retrieval.",
  Digest: "Daily and weekly stablecoin market digest snapshots and archive indexes.",
  Status: "Public operational status timelines and lightweight product telemetry.",
  Reserves: "Reserve composition and redemption-support context for supported stablecoins.",
} as const satisfies Record<(typeof PUBLIC_API_ARTIFACT_TAGS)[number], string>;

function buildParameters(endpoint: PublicApiArtifactEndpoint) {
  return endpoint.parameters?.map((parameter) => ({
    name: parameter.name,
    in: parameter.in,
    required: parameter.required ?? parameter.in === "path",
    description: parameter.description,
    schema: parameter.schema,
    ...(parameter.example !== undefined ? { example: parameter.example } : {}),
  })) ?? [];
}

const ERROR_RESPONSE_CONTENT = {
  "application/json": { schema: { $ref: "#/components/schemas/ApiError" } },
} as const;

function errorResponseContent(examples?: Record<string, PublicApiResponseExample>) {
  return {
    "application/json": {
      schema: { $ref: "#/components/schemas/ApiError" },
      ...(examples ? { examples } : {}),
    },
  };
}

const RETRY_AFTER_HEADER_DESCRIPTION = "Seconds to wait before retrying, sent with 429, rate-limited badge fallbacks, and sometimes with 503.";

function retryAfterHeader(required: boolean) {
  return {
    "Retry-After": {
      description: RETRY_AFTER_HEADER_DESCRIPTION,
      required,
      schema: { type: "integer", minimum: 1 },
    },
  };
}

interface HeaderDefinition {
  description: string;
  schema: { type: "string" } | { type: "integer"; minimum: number };
}

const HEADER_DEFINITIONS = {
  "Cache-Control": { description: "Caching policy and remaining reuse lifetime.", schema: { type: "string" } },
  ETag: { description: "Representation validator for If-None-Match when cacheable.", schema: { type: "string" } },
  "X-Data-Updated-At": { description: "Producer timestamp in Unix seconds or unknown.", schema: { type: "string" } },
  "X-Data-Age": { description: "Age of the served generation in seconds, or unavailable when unclocked.", schema: { type: "string" } },
  "X-Data-Freshness": { description: "Freshness verdict for this representation.", schema: { type: "string" } },
  "X-Data-Freshness-Budget": { description: "Freshness budget in seconds.", schema: { type: "string" } },
  "X-Data-Freshness-Reason": { description: "Machine-readable reason for a non-fresh verdict.", schema: { type: "string" } },
  Warning: { description: "Additional freshness or availability warning.", schema: { type: "string" } },
  "X-RateLimit-Limit": { description: "Configured per-minute request limit for the authenticated API key.", schema: { type: "integer", minimum: 1 } },
  "X-Safety-Score-Status": { description: "Safety Score publication state.", schema: { type: "string" } },
  "X-Safety-Score-Generation": { description: "Served Safety Score generation.", schema: { type: "string" } },
  "X-Safety-Score-Freshness-Budget": { description: "Safety Score consumer freshness budget in seconds.", schema: { type: "string" } },
  "X-Badge-Reason": { description: "Reason for a neutral badge.", schema: { type: "string" } },
  "X-Dependency-Scenario-Storage-Format": { description: "Storage encoding format supported by the dependency scenario reader.", schema: { type: "string" } },
  "X-Worker-Version": { description: "Deployed Worker version identifier when available.", schema: { type: "string" } },
  "X-Snapshot-Archive-Reason": { description: "Machine-readable reason when a daily snapshot archive is unavailable on 503.", schema: { type: "string" } },
} as const satisfies Record<string, HeaderDefinition>;

type OpenApiHeaderName = keyof typeof HEADER_DEFINITIONS;

const responseHeaders = (...names: OpenApiHeaderName[]) =>
  Object.fromEntries(names.map((name) => [name, { $ref: `#/components/headers/${name}` }]));

const FRESHNESS_HEADER_NAMES: readonly OpenApiHeaderName[] = [
  "Cache-Control",
  "X-Data-Updated-At",
  "X-Data-Age",
  "X-Data-Freshness",
  "X-Data-Freshness-Budget",
  "X-Data-Freshness-Reason",
  "Warning",
];

function successHeadersForEndpoint(
  endpoint: PublicApiArtifactEndpoint,
  conditional: boolean,
): Record<string, { $ref: string }> {
  const profile: PublicApiHeaderProfile = endpoint.headerProfile ?? "freshness";
  const names: OpenApiHeaderName[] = [];
  switch (profile) {
    case "cache-only":
    case "immutable-snapshot":
      names.push("Cache-Control");
      break;
    case "dependency-scenarios":
      names.push("Cache-Control", "X-Dependency-Scenario-Storage-Format", "X-Worker-Version");
      break;
    case "safety-score-v9":
      names.push(...FRESHNESS_HEADER_NAMES, "X-Safety-Score-Status", "X-Safety-Score-Generation", "X-Safety-Score-Freshness-Budget");
      break;
    case "risk-check":
      names.push(...FRESHNESS_HEADER_NAMES, "X-Safety-Score-Status", "X-Safety-Score-Generation");
      break;
    case "freshness":
      names.push(...FRESHNESS_HEADER_NAMES);
      break;
  }
  if (conditional) names.push("ETag");
  if (endpoint.security !== "none") names.push("X-RateLimit-Limit");
  return responseHeaders(...names);
}

const NOT_FOUND_PATHS = new Set([
  "/api/events", "/api/peg-summary", "/api/stress-signals", "/api/digest-snapshot", "/api/mint-burn-flows",
  "/api/mint-burn-events", "/api/risk-check", "/api/resolve",
]);

function buildErrorResponses(endpoint: PublicApiArtifactEndpoint) {
  const protectedRoute = endpoint.security !== "none";
  const requiredPlans = getEndpointDefinitionByKey(endpoint.key)?.requiredKeyPlans;
  const planGated = Boolean(requiredPlans && requiredPlans.length > 0);
  const immutableSnapshot = endpoint.headerProfile === "immutable-snapshot";
  return {
    ...(endpoint.path.includes("{") || NOT_FOUND_PATHS.has(endpoint.path)
      ? { "404": { description: "Requested resource not found", content: ERROR_RESPONSE_CONTENT } } : {}),
    ...(["/api/digest-archive", "/api/depeg-events"].includes(endpoint.path)
      ? { "409": { description: "Traversal changed. Restart from the first page.", content: ERROR_RESPONSE_CONTENT } } : {}),
    "400": { description: "Bad request", content: ERROR_RESPONSE_CONTENT },
    ...(protectedRoute
      ? {
        "401": {
          description: "Missing or invalid API key",
          content: errorResponseContent(PUBLIC_API_ERROR_EXAMPLES["401"]),
        },
      }
      : {}),
    ...(planGated
      ? {
        "403": {
          description: `API key plan not entitled (requires ${requiredPlans!.join(" or ")})`,
          headers: responseHeaders("X-RateLimit-Limit"),
          content: errorResponseContent(PUBLIC_API_ERROR_EXAMPLES["403"]),
        },
      }
      : {}),
    ...(protectedRoute || endpoint.anonymousThrottle
      ? {
        "429": {
          description: "Rate limit or monthly request quota exceeded",
          headers: {
            ...retryAfterHeader(true),
            ...(protectedRoute ? responseHeaders("X-RateLimit-Limit") : {}),
          },
          content: errorResponseContent(PUBLIC_API_ERROR_EXAMPLES["429"]),
        },
      }
      : {}),
    "503": {
      description: "Service unavailable or cache not populated",
      headers: {
        ...retryAfterHeader(false),
        ...(immutableSnapshot ? responseHeaders("X-Snapshot-Archive-Reason") : {}),
      },
      content: ERROR_RESPONSE_CONTENT,
    },
  };
}

function validateAndCollectExamples(
  schemaNames: readonly PublicApiResponseSchemaRefName[],
): Record<string, PublicApiResponseExample> | undefined {
  const merged: Record<string, PublicApiResponseExample> = {};
  for (const name of schemaNames) {
    if (name === "JsonValue") continue;
    const schema = PUBLIC_API_RESPONSE_SCHEMAS[name as PublicApiResponseSchemaName];
    const entries = PUBLIC_API_RESPONSE_EXAMPLES[name as PublicApiResponseSchemaName];
    for (const [exampleKey, entry] of Object.entries(entries)) {
      const parsed = schema.parse(entry.value);
      const uniqueKey = schemaNames.length > 1 ? `${name}_${exampleKey}` : exampleKey;
      merged[uniqueKey] = { summary: entry.summary, value: parsed };
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function buildOperation(endpoint: PublicApiArtifactEndpoint) {
  // Without the annotation the spread widens the element type to `string`.
  const responseSchemas: PublicApiResponseSchemaRefName[] = [
    endpoint.responseSchema ?? "JsonValue",
    ...(endpoint.additionalResponseSchemas ?? []),
  ];
  const examples = validateAndCollectExamples(responseSchemas);
  const conditional = !getEndpointDefinitionByKey(endpoint.key)?.cacheBypass;
  const headers = successHeadersForEndpoint(endpoint, conditional);
  return {
    tags: endpoint.tags,
    summary: endpoint.summary,
    description: endpoint.description,
    operationId: endpoint.operationId,
    ...(endpoint.deprecated ? { deprecated: true } : {}),
    ...(endpoint.security === "none" ? { security: [] } : {}),
    parameters: [
      ...buildParameters(endpoint),
      ...(conditional ? [{ name: "If-None-Match", in: "header", description: "Previously returned ETag", required: false, schema: { type: "string" } }] : []),
    ],
    responses: {
      "200": {
        headers,
        description: "Successful response. See the public API reference for endpoint-specific payload fields.",
        content: {
          "application/json": {
            schema: responseSchemas.length === 1
              ? schemaRef(responseSchemas[0])
              : { oneOf: responseSchemas.map((name) => schemaRef(name)) },
            ...(examples ? { examples } : {}),
          },
        },
      },
      ...(conditional ? { "304": { description: "Representation unchanged", headers } } : {}),
      ...buildErrorResponses(endpoint),
    },
  };
}

const OPENAPI_SCHEMA_PREFIX = "#/components/schemas/";
const OPENAPI_SCHEMA_SHAPE_KEYS = ["type", "properties", "oneOf", "anyOf", "$ref"] as const;
const OPENAPI_INTENTIONALLY_GENERIC_SCHEMA_NAMES: Record<string, true> = Object.fromEntries(
  [...OPENAPI_JSON_VALUE_ENDPOINT_KEYS].map((name) => [name, true]),
);

function assertResponseSchemaIsDocumented(
  name: string,
  schema: Record<string, unknown>,
) {
  if (OPENAPI_INTENTIONALLY_GENERIC_SCHEMA_NAMES[name]) {
    return;
  }
  if (!OPENAPI_SCHEMA_SHAPE_KEYS.some((key) => key in schema)) {
    throw new Error(`Public API response schema "${name}" converted to an empty JSON Schema`);
  }
}

function assertArrayItemsAreDocumented(name: string, value: unknown, path = name): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((child, index) => assertArrayItemsAreDocumented(name, child, `${path}[${index}]`));
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === "items" && child && typeof child === "object" && !Array.isArray(child)
      && !["type", "properties", "oneOf", "anyOf", "allOf", "$ref", "const", "enum", "not"]
        .some((shapeKey) => shapeKey in child)) {
      throw new Error(`Public API response schema "${name}" has empty array items at ${path}.items`);
    }
    assertArrayItemsAreDocumented(name, child, `${path}.${key}`);
  }
}

const AUTO_HASHED_COMPONENT_PATTERN = /(?:^Shared_.*_h[0-9a-f]{12}$|_h[0-9a-f]{12}$)/;
const RESERVED_OPENAPI_SCHEMA_NAMES = new Set(["JsonValue", "__shared", "SharedComponents"]);

function isCompleteOpenApiDescription(description: string): boolean {
  const trimmed = description.trim();
  return trimmed.length >= OPENAPI_DESCRIPTION_MIN_LENGTH && trimmed.endsWith(".");
}

function assertReadableComponentName(name: string): void {
  if (AUTO_HASHED_COMPONENT_PATTERN.test(name) || name.startsWith("Shared_")) {
    throw new Error(`OpenAPI component name "${name}" must be a stable human-readable identifier without auto-hash suffixes`);
  }
}

function assertNoAutoHashedRefs(name: string, value: unknown, path = name): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((child, index) => assertNoAutoHashedRefs(name, child, `${path}[${index}]`));
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === "$ref" && typeof child === "string" && /Shared_.*_h[0-9a-f]{12}|_h[0-9a-f]{12}\b/.test(child)) {
      throw new Error(`OpenAPI schema "${name}" emitted auto-hashed $ref "${child}" at ${path}.$ref`);
    }
    if (key === "$defs" && isRecord(child)) {
      for (const defName of Object.keys(child)) {
        assertReadableComponentName(defName);
      }
    }
    assertNoAutoHashedRefs(name, child, `${path}.${key}`);
  }
}

function registerResponseSchemas(
  responseSchemas: Record<string, z.ZodType>,
) {
  const registry = z.registry<{ id?: string }>();
  const componentNames = new Set(Object.keys(PUBLIC_API_RESPONSE_COMPONENT_SCHEMAS));
  for (const name of Object.keys(responseSchemas)) {
    if (componentNames.has(name)) {
      throw new Error(`OpenAPI schema name collision between response and component registries: "${name}"`);
    }
  }
  const allSchemas = { ...PUBLIC_API_RESPONSE_COMPONENT_SCHEMAS, ...responseSchemas };
  const sortedEntries = Object.entries(allSchemas).sort(([left], [right]) => compareCodeUnits(left, right));
  const seenSchemas = new Map<z.ZodType, string>();
  for (const [name, schema] of sortedEntries) {
    if (RESERVED_OPENAPI_SCHEMA_NAMES.has(name)) {
      throw new Error(`OpenAPI schema name "${name}" is reserved for a hand-authored or internal component schema`);
    }
    assertReadableComponentName(name);
    const existingName = seenSchemas.get(schema);
    if (existingName !== undefined) {
      throw new Error(`Duplicate OpenAPI component registration for the same Zod schema: "${existingName}" and "${name}"`);
    }
    seenSchemas.set(schema, name);
    registry.add(schema, { id: name });
  }
  return registry;
}

function buildRawOpenApiResponseSchemas(
  responseSchemas: Record<string, z.ZodType> = PUBLIC_API_RESPONSE_SCHEMAS,
) {
  const registry = registerResponseSchemas(responseSchemas);
  const normalizedOutputSchemas = new Map<unknown, z.ZodType>([
    [StablecoinDataSchema, StablecoinDataOutputSchema],
    [ReserveBoundedFactSchema, ReserveBoundedFactOutputSchema],
  ]);
  const outputJsonSchemas = new Map([...normalizedOutputSchemas].map(([runtime, output]) => {
    const { $schema: _dialect, ...schema } = z.toJSONSchema(output, { target: "draft-2020-12", io: "output" });
    return [runtime, schema] as const;
  }));

  const { schemas } = z.toJSONSchema(registry, {
    target: "draft-2020-12",
    io: "output",
    unrepresentable: "any",
    reused: "inline",
    metadata: registry,
    uri: (id) => `${OPENAPI_SCHEMA_PREFIX}${id}`,
    override: ({ zodSchema, jsonSchema }) => {
      const outputSchema = outputJsonSchemas.get(zodSchema);
      if (outputSchema) Object.assign(jsonSchema, outputSchema);
      const description = z.globalRegistry.get(zodSchema)?.description;
      if (description !== undefined && isCompleteOpenApiDescription(description)) {
        jsonSchema.description = description;
      }
    },
  });

  if ("__shared" in schemas) {
    throw new Error("Unregistered recursive or shared OpenAPI definition (__shared). Register an explicit readable component name in PUBLIC_API_RESPONSE_COMPONENT_SCHEMAS.");
  }

  return Object.fromEntries(
    Object.entries(schemas)
      .sort(([left], [right]) => compareCodeUnits(left, right))
      .map(([name, schema]) => {
        assertReadableComponentName(name);
        if (name === "HealthResponse") {
          const mintBurn = schema.properties?.mintBurn;
          const properties = typeof mintBurn === "object" ? mintBurn.properties : undefined;
          for (const field of ["latestEventTs", "latestHourlyTs", "freshnessAgeSec", "majorStaleCount", "staleMajorSymbols"]) {
            const property = properties?.[field];
            if (typeof property !== "object") throw new Error(`Missing schema for HealthResponse.mintBurn.${field}`);
            property.deprecated = true;
            property.description = "Deprecated (30-day notice started 2026-12-22; scheduled for removal 2027-01-22). Always empty/default; use mintBurn.sync and mintBurn.totalEvents instead.";
          }
        }
        const { $schema: _dialect, $id: _id, ...openApiSchema } = schema;
        assertResponseSchemaIsDocumented(name, openApiSchema);
        assertArrayItemsAreDocumented(name, openApiSchema);
        assertNoAutoHashedRefs(name, openApiSchema);
        return [name, openApiSchema];
      }),
  ) as Record<string, Record<string, unknown>>;
}

export function buildOpenApiResponseSchemasWithAudit(
  responseSchemas: Record<string, z.ZodType> = PUBLIC_API_RESPONSE_SCHEMAS,
): { schemas: Record<string, Record<string, unknown>>; audit: OpenApiFieldDictionaryAudit } {
  return applyOpenApiFieldDictionaryWithAudit(buildRawOpenApiResponseSchemas(responseSchemas));
}

export function buildOpenApiResponseSchemas(
  responseSchemas: Record<string, z.ZodType> = PUBLIC_API_RESPONSE_SCHEMAS,
) {
  return applyOpenApiFieldDictionary(buildRawOpenApiResponseSchemas(responseSchemas));
}

function badgeOperation(head: boolean) {
  return {
    operationId: head ? "headSafetyBadge" : "getSafetyBadge",
    summary: "Embeddable Safety Score badge",
    description: head ? "Fetch badge headers without the SVG body." : "Render a public Safety Score badge for an active stablecoin.",
    security: [],
    parameters: [
      { name: "id", in: "path", required: true, schema: { type: "string" } },
      { name: "theme", in: "query", schema: { type: "string", enum: ["dark", "light"], default: "dark" } },
      { name: "style", in: "query", schema: { type: "string", enum: ["flat", "card"], default: "flat" } },
    ],
    responses: {
      "200": {
        description: "Safety Score or neutral fallback badge",
        headers: {
          ...responseHeaders(
            "Cache-Control",
            "ETag",
            "X-Data-Updated-At",
            "X-Data-Freshness-Budget",
            "X-Safety-Score-Status",
            "X-Safety-Score-Generation",
            "X-Badge-Reason",
          ),
          ...retryAfterHeader(false),
        },
        ...(head ? {} : { content: { "image/svg+xml": { schema: { type: "string" } } } }),
      },
      "404": { description: "Unknown or inactive stablecoin", ...(head ? {} : { content: ERROR_RESPONSE_CONTENT }) },
    },
  };
}

const mcpOperation = {
  operationId: "callMcp",
  summary: "Stateless MCP JSON-RPC 2.0",
  description: "Send a single request or notification. API keys unlock additional tools. Read structuredContent for complete tool results.",
  security: [{}, { ApiKeyAuth: [] }],
  parameters: [{ name: "MCP-Protocol-Version", in: "header", schema: { type: "string" } }],
  requestBody: { required: true, content: { "application/json": { schema: {
    type: "object", required: ["jsonrpc", "method"],
    properties: { jsonrpc: { const: "2.0" }, method: { type: "string" }, id: { type: ["string", "number", "null"] }, params: {} },
  } } } },
  responses: {
    "200": { description: "JSON-RPC result or error", headers: responseHeaders("Cache-Control", "X-RateLimit-Limit"),
      content: { "application/json": { schema: { type: "object", required: ["jsonrpc", "id"] } } } },
    "202": { description: "Notification accepted", headers: responseHeaders("Cache-Control", "X-RateLimit-Limit") },
    "400": { description: "Malformed JSON-RPC request or unsupported MCP version" },
    "401": { description: "Invalid API key" },
    "413": { description: "Request exceeds 16 KiB" },
    "429": { description: "Request quota exceeded", headers: { ...retryAfterHeader(true), ...responseHeaders("X-RateLimit-Limit") } },
  },
};

export function buildOpenApiDocument() {
  const paths = Object.fromEntries(
    PUBLIC_API_ARTIFACT_ENDPOINTS.map((endpoint) => [
      endpoint.path,
      { get: buildOperation(endpoint) },
    ]),
  );

  return {
    openapi: "3.1.0",
    info: {
      title: "Pharos API",
      version: PUBLIC_API_CONTRACT_VERSION,
      description:
        "Stablecoin analytics API for peg monitoring, liquidity, risk, blacklist events, mint/burn flows, yield, chains, and market-structure data. Protected public routes require X-API-Key. Get a supporter key or request a partner key at https://pharos.watch/api/.",
      contact: {
        name: "Pharos",
        url: API_PARTNER_ACCESS_URL,
      },
      license: {
        name: "MIT",
        url: "https://github.com/TokenBrice/pharos-watch/blob/main/LICENSE",
      },
    },
    externalDocs: {
      description: "Full Pharos API reference",
      url: "https://pharos.watch/api/reference/",
    },
    servers: [{ url: "https://api.pharos.watch", description: "Public integration API" }],
    security: [{ ApiKeyAuth: [] }],
    tags: PUBLIC_API_ARTIFACT_TAGS.map((name) => ({ name, description: TAG_DESCRIPTIONS[name] })),
    paths: Object.assign(paths, {
      "/api/mcp": { post: mcpOperation },
      "/api/badge/{id}.svg": { get: badgeOperation(false), head: badgeOperation(true) },
    }),
    components: {
      headers: Object.fromEntries(Object.entries(HEADER_DEFINITIONS).map(([name, def]) =>
        [name, { description: def.description, schema: def.schema }])),
      securitySchemes: {
        ApiKeyAuth: {
          type: "apiKey",
          in: "header",
          name: "X-API-Key",
          description: "Required for protected public routes on https://api.pharos.watch.",
        },
      },
      schemas: {
        JsonValue: {
          description: "Endpoint-specific JSON response. See https://pharos.watch/api/reference/ for detailed contracts.",
        },
        ...buildOpenApiResponseSchemas(),
      },
    },
  };
}

function render() {
  return `${JSON.stringify(buildOpenApiDocument(), null, 2)}\n`;
}

runGeneratorCli(import.meta.url, () => {
  return {
    artifacts: [{ path: OUTPUT_PATH, contents: render() }],
    staleMessage: "OpenAPI spec is out of date. Run `tsx scripts/maintenance/generate-openapi-spec.ts`.",
    currentMessage: "OpenAPI spec is current",
    writtenMessage: "Generated OpenAPI spec",
  };
});
