import { SAFETY_SCORE_METHODOLOGY_VERSION_LABEL } from "@shared/lib/methodology-versions/safety-score";
import { z } from "zod";
import { API_KEY_PLAN_VALUES, type ApiKeyPlan } from "@pharos/contracts/api-keys";
import { API_PATHS, getEndpointRequiredKeyPlans, getPublicApiAccess } from "@shared/lib/api-endpoints";
import { RESOLVE_MAX_CONTRACTS, RISK_CHECK_MAX_ASSETS } from "@shared/lib/api-endpoints/queries";
import { PUBLIC_API_CONTRACT_VERSION } from "@shared/lib/public-api-contract";
import { API_ORIGIN, SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { createEdgeCacheContext, readEdgeCache, writeEdgeCache } from "../handlers/http/edge-cache";
import { checkApiKeyEndpointEntitlement, formatRequiredKeyPlansLabel, isApiKeyEntitledToPlans, markMcpPlanDeniedResponse } from "../handlers/http/gates";
import type { AuthenticatedApiKey } from "../lib/api-key-core";
import { readRequestTextBounded } from "../lib/api-json-body";
import { finalizeProducerClockResponse, jsonResponse, scopeResponseEtag } from "../lib/api-response";
import { logWorkerEvent } from "../lib/structured-log";
import { safetyScoreResponsePolicy } from "../lib/safety-score-v9/http-response";

const MCP_MAX_BODY_BYTES = 16 * 1024;
const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  "2026-07-28",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
] as const;
const DEFAULT_NEGOTIATED_PROTOCOL_VERSION = "2025-11-25";
const DEFAULT_ASSUMED_HEADER_VERSION = "2025-03-26";
const SUPPORTED_VERSION_SET = new Set<string>(SUPPORTED_MCP_PROTOCOL_VERSIONS);

const NO_STORE_JSON_HEADERS = {
  "Cache-Control": "no-store",
};

const READ_ONLY_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const stablecoinIdArg = (description: string) => z.string().trim().min(1).describe(description);

const SafetyGradesToolArgsSchema = z.object({
  stablecoin: stablecoinIdArg("Optional canonical Pharos stablecoin ID (for example usdc-circle) to return a single coin's grade entry.").optional(),
}).strict();

const ResolveToolArgsSchema = z.object({
  chain: z.string().trim().min(1).describe("Canonical chain ID, alias, numeric EVM ID, or CAIP-2 eip155:<id>.").optional(),
  address: z.string().trim().min(1).describe("On-chain contract address.").optional(),
  id: stablecoinIdArg("Canonical Pharos stablecoin ID (for example usdc-circle).").optional(),
  geckoId: z.string().trim().min(1).describe("CoinGecko ID (for example usd-coin).").optional(),
  contracts: z.array(z.string().trim().min(1)).max(RESOLVE_MAX_CONTRACTS)
    .describe(`Batch of chain:address tuples (up to ${RESOLVE_MAX_CONTRACTS}).`).optional(),
}).strict();

const RiskCheckToolArgsSchema = z.object({
  ids: z.array(z.string().trim().min(1)).max(RISK_CHECK_MAX_ASSETS)
    .describe("Canonical Pharos stablecoin IDs (for example ['usdc-circle', 'usdt-tether']).").optional(),
  contracts: z.array(z.string().trim().min(1)).max(RISK_CHECK_MAX_ASSETS)
    .describe("Chain:address tuples (for example ['ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48']).").optional(),
}).strict();

const ComplianceToolArgsSchema = z.object({
  id: stablecoinIdArg("Optional canonical Pharos stablecoin ID for a single-coin dossier.").optional(),
  regime: z.enum(["mica", "genius", "all"]).optional(),
  micaStatus: z.string().trim().min(1).optional(),
  geniusStatus: z.string().trim().min(1).optional(),
  tokenType: z.enum(["EMT", "ART"]).optional(),
  peg: z.string().trim().min(1).describe("Peg currency code (for example USD or EUR).").optional(),
  includePreLaunch: z.boolean().optional(),
}).strict();

// Mirrors the keyed /api/report-cards/v9-detail query contract and its opt-ins.
const SafetyReportCardToolArgsSchema = z.object({
  stablecoin: stablecoinIdArg("Canonical Pharos stablecoin ID (for example usdc-circle)."),
  freshness: z.enum(["operands"]).describe("Opt into the selected card's pillarFreshness operands.").optional(),
  payout: z.enum(["assets"]).describe("Opt into payoutAssets and costEvidence on the accepted primary Exit capacity.").optional(),
  reserveAdmission: z.enum(["diagnostics"]).describe("Opt into reserveCompositionAdmission diagnostics.").optional(),
}).strict();

const DepegEventsToolArgsSchema = z.object({
  stablecoin: stablecoinIdArg("Optional canonical Pharos stablecoin ID filter.").optional(),
  active: z.boolean().describe("When true, return only currently active depeg incidents.").optional(),
  limit: z.number().int().min(1).max(50).describe("Max rows to return (default 20, max 50).").optional(),
  cursor: z.string().trim().min(1).describe("Opaque pagination cursor from a previous call.").optional(),
  includePending: z.boolean().describe("Include pending unconfirmed incidents.").optional(),
}).strict();

const StressSignalsToolArgsSchema = z.object({
  stablecoin: stablecoinIdArg("Optional canonical Pharos stablecoin ID.").optional(),
  days: z.number().int().min(1).max(90).describe("History window in days when stablecoin is set (default 7, max 90).").optional(),
}).strict();

const StablecoinReservesToolArgsSchema = z.object({
  stablecoin: stablecoinIdArg("Canonical Pharos stablecoin ID."),
}).strict();

/**
 * Single tool authority: name, Zod argument contract (the published JSON
 * Schema is derived from it) and the REST path whose route policy gates it.
 */
const MCP_TOOL_DEFINITIONS = [
  {
    name: "get_safety_grades",
    description:
      "Fetch current Safety Score grades, scores, and rating status for all tracked stablecoins or one canonical Pharos stablecoin ID.",
    args: SafetyGradesToolArgsSchema,
    restPath: API_PATHS.safetyGrades(),
  },
  {
    name: "resolve_stablecoin",
    description:
      "Resolve a contract address (with or without chain), a batch of chain:address tuples, a canonical Pharos ID, or a CoinGecko ID to Pharos stablecoin identities and deployments.",
    args: ResolveToolArgsSchema,
    restPath: API_PATHS.resolve(),
  },
  {
    name: "get_risk_check",
    description:
      `Fetch a unified risk-gate snapshot for up to ${RISK_CHECK_MAX_ASSETS} stablecoins by canonical ID or chain:address contract: Safety Score and pillars, DEWS, peg/depeg state, DDR outlook, DEX liquidity, redemption backstop, freeze controls, and MiCA/GENIUS compliance.`,
    args: RiskCheckToolArgsSchema,
    restPath: API_PATHS.riskCheck(),
  },
  {
    name: "get_compliance",
    description:
      "Read structured EU MiCA and U.S. GENIUS Act compliance assessments for one canonical stablecoin ID or across the tracked stablecoin registry with optional filters.",
    args: ComplianceToolArgsSchema,
    restPath: API_PATHS.compliance(),
  },
  {
    name: "get_safety_report_card",
    description:
      `Fetch the compact Safety Score ${SAFETY_SCORE_METHODOLOGY_VERSION_LABEL} report card detail for one canonical stablecoin ID, including pillar scores, evidence, and publication freshness.`,
    args: SafetyReportCardToolArgsSchema,
    restPath: new URL(API_PATHS.reportCardsV9Detail("usdc-circle"), API_ORIGIN).pathname,
  },
  {
    name: "get_depeg_events",
    description:
      "Fetch active or historical depeg incidents with bounded pagination (default 20, max 50 rows per call).",
    args: DepegEventsToolArgsSchema,
    restPath: API_PATHS.depegEvents(),
  },
  {
    name: "get_stress_signals",
    description:
      "Fetch DEWS early-warning stress signals for the stablecoin universe or one stablecoin with bounded history.",
    args: StressSignalsToolArgsSchema,
    restPath: API_PATHS.stressSignals(),
  },
  {
    name: "get_stablecoin_reserves",
    description:
      "Fetch live or reviewed reserve composition and provenance for a live-reserve-enabled stablecoin.",
    args: StablecoinReservesToolArgsSchema,
    restPath: API_PATHS.stablecoinReserves("usdc-circle"),
  },
] as const satisfies readonly { name: string; description: string; args: z.ZodObject; restPath: string }[];

type McpToolName = (typeof MCP_TOOL_DEFINITIONS)[number]["name"];
type McpToolAccess = { kind: "keyless" } | { kind: "any-key" } | { kind: "plans"; plans: readonly ApiKeyPlan[] };

const MCP_TOOL_REST_PATH: Record<string, string> = Object.fromEntries(
  MCP_TOOL_DEFINITIONS.map((tool) => [tool.name, tool.restPath]),
);

/** Route policy (publicApiAccess + requiredKeyPlans) is the only access authority. */
function getMcpToolAccess(restPath: string): McpToolAccess {
  const plans = getEndpointRequiredKeyPlans(restPath);
  if (plans && plans.length > 0) return { kind: "plans", plans };
  return getPublicApiAccess(restPath) === "exempt" ? { kind: "keyless" } : { kind: "any-key" };
}

function describeMcpToolAccess(access: McpToolAccess): string {
  if (access.kind === "keyless") return "Available without an X-API-Key.";
  if (access.kind === "any-key") return "Requires an X-API-Key.";
  return `Requires a ${formatRequiredKeyPlansLabel(access.plans)} X-API-Key.`;
}

function joinToolNames(names: readonly string[]): string {
  if (names.length <= 2) return names.join(" and ");
  return `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`;
}

function buildMcpInstructions(): string {
  const keyless: string[] = [];
  const anyKey: string[] = [];
  const planGated = new Map<string, string[]>();
  for (const tool of MCP_TOOL_DEFINITIONS) {
    const access = getMcpToolAccess(tool.restPath);
    if (access.kind === "keyless") keyless.push(tool.name);
    else if (access.kind === "any-key") anyKey.push(tool.name);
    else {
      const label = formatRequiredKeyPlansLabel(access.plans);
      planGated.set(label, [...(planGated.get(label) ?? []), tool.name]);
    }
  }
  const keyLabel = `supporter, ${formatRequiredKeyPlansLabel(API_KEY_PLAN_VALUES)}`;
  const parts = [
    "Pharos stablecoin risk, compliance, and contract-resolution server. All tools are read-only and preserve response freshness metadata (_meta and _transport headers).",
    `Without an X-API-Key, only ${joinToolNames(keyless)} ${keyless.length === 1 ? "is" : "are"} available.`,
    `Pass an X-API-Key header (${keyLabel} from ${SITE_ORIGIN}/api/) to unlock ${joinToolNames(anyKey)}.`,
    ...[...planGated].map(([label, names]) =>
      `${label.charAt(0).toUpperCase()}${label.slice(1)} keys also unlock ${joinToolNames(names)}.`),
  ];
  return parts.join(" ");
}

interface McpToolManifestEntry {
  name: McpToolName;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: typeof READ_ONLY_TOOL_ANNOTATIONS;
}

let mcpToolManifest: readonly McpToolManifestEntry[] | null = null;

/** Built lazily on first use; `inputSchema` is the JSON Schema of the parser that admits the call. */
function getMcpToolManifest(): readonly McpToolManifestEntry[] {
  mcpToolManifest ??= MCP_TOOL_DEFINITIONS.map((tool) => {
    const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(tool.args, { io: "input" });
    return {
      name: tool.name,
      description: `${tool.description} ${describeMcpToolAccess(getMcpToolAccess(tool.restPath))}`,
      inputSchema,
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    };
  });
  return mcpToolManifest;
}

const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().min(1),
  params: z.unknown().optional(),
});

function jsonRpcResult(id: string | number | null, result: unknown, status = 200): Response {
  return jsonResponse({ jsonrpc: "2.0", id, result }, { status, headers: NO_STORE_JSON_HEADERS });
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  status = 200,
): Response {
  return jsonResponse(
    { jsonrpc: "2.0", id, error: { code, message } },
    { status, headers: NO_STORE_JSON_HEADERS },
  );
}

function canUseEdgeCache(): boolean {
  return typeof caches !== "undefined" && typeof caches?.default?.match === "function";
}

function apiKeyRequiredToolResponse(): Response {
  return jsonResponse(
    {
      error: `This tool requires a valid X-API-Key header. Use get_safety_grades without a key, or get a supporter or partner key at ${SITE_ORIGIN}/api/.`,
      reason: "api_key_required",
      accessUrl: `${SITE_ORIGIN}/api/`,
    },
    { status: 401, noStore: true },
  );
}

function checkMcpRestPathAccess(
  apiKey: AuthenticatedApiKey | null | undefined,
  restPath: string,
  trustedAdmin: boolean,
): { response: Response; planDenied: boolean } | null {
  if (trustedAdmin) return null;
  const entitlementFailure = checkApiKeyEndpointEntitlement(apiKey, restPath);
  if (entitlementFailure) {
    return { response: entitlementFailure, planDenied: true };
  }
  if (getPublicApiAccess(restPath) !== "exempt" && !apiKey) {
    return { response: apiKeyRequiredToolResponse(), planDenied: false };
  }
  return null;
}

async function runCachedRestTool(
  restPathWithQuery: string,
  execCtx: ExecutionContext | undefined,
  auth: { apiKey: AuthenticatedApiKey | null | undefined; trustedAdmin: boolean },
  invokeHandler: (url: URL) => Promise<Response>,
): Promise<{ response: Response; planDenied: boolean }> {
  const syntheticUrl = new URL(restPathWithQuery, API_ORIGIN);
  // Single-authority defense-in-depth: re-check the resolved REST pathname before any edge-cache read.
  const accessFailure = checkMcpRestPathAccess(auth.apiKey, syntheticUrl.pathname, auth.trustedAdmin);
  if (accessFailure) {
    return accessFailure;
  }
  const syntheticRequest = new Request(syntheticUrl.toString(), { method: "GET" });
  const useCache = canUseEdgeCache();
  const edgeCache = useCache ? createEdgeCacheContext(syntheticRequest, syntheticUrl) : null;

  if (edgeCache) {
    try {
      const cached = await readEdgeCache(edgeCache);
      if (cached) return { response: cached, planDenied: false };
    } catch {
      // Cache lookup failures never break tool execution.
    }
  }

  // Same producer-clock finalization as the REST dispatcher, on both return paths.
  const response = finalizeProducerClockResponse(await invokeHandler(syntheticUrl));
  if (!edgeCache) return { response, planDenied: false };

  // Same representation scoping as the REST dispatcher, so REST hits on an
  // MCP-written entry carry the identical scoped ETag.
  const cacheResponse = scopeResponseEtag(response, edgeCache.cacheKey.url, !edgeCache.skipCache, safetyScoreResponsePolicy(response));
  if (execCtx && cacheResponse.status === 200) {
    try {
      writeEdgeCache(edgeCache, cacheResponse, execCtx);
    } catch {
      // Best-effort cache write.
    }
  }

  return { response: cacheResponse, planDenied: false };
}

function summarizeToolResult(payload: Record<string, unknown>, transport: Record<string, unknown>): string {
  const parts = [`HTTP ${transport.httpStatus}`];
  const identifiers = new Set<string>();
  function collectId(value: unknown) {
    if (!value || typeof value !== "object") return;
    const row = value as Record<string, unknown>;
    const id = row.id ?? row.stablecoinId ?? row.symbol;
    if (typeof id === "string") identifiers.add(id);
  }
  collectId(payload);
  collectId(payload.coin);
  for (const key of ["dataFreshness", "dataFreshnessReason", "dataAge", "safetyScoreStatus"]) {
    if (transport[key] != null) parts.push(`${key}=${transport[key]}`);
  }
  for (const [key, value] of Object.entries(payload)) {
    if (Array.isArray(value)) {
      parts.push(`${key}=${value.length}`);
      value.slice(0, 3).forEach(collectId);
    } else if (key === "assets" && value && typeof value === "object") {
      const ids = Object.keys(value);
      parts.push(`assets=${ids.length}`);
      ids.slice(0, 3).forEach((id) => identifiers.add(id));
    } else if (["status", "reason", "error", "total"].includes(key) && (typeof value === "string" || typeof value === "number")) {
      parts.push(`${key}=${value}`);
    }
  }
  if (identifiers.size) parts.push(`IDs: ${[...identifiers].slice(0, 3).join(", ")}`);
  return `${parts.join(" | ").slice(0, 420)}. Summary only. Full JSON follows and is available in structuredContent.`;
}

async function formatToolResponse(id: string | number | null, restResponse: Response): Promise<Response> {
  const rawText = await restResponse.text();
  let parsed: unknown = rawText;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    // Non-JSON body stays as text.
  }

  const transportMeta: Record<string, unknown> = {
    httpStatus: restResponse.status,
  };
  const headerMap: readonly [string, string][] = [
    ["X-Safety-Score-Status", "safetyScoreStatus"],
    ["X-Safety-Score-Generation", "safetyScoreGeneration"],
    ["X-Data-Updated-At", "dataUpdatedAt"],
    ["X-Data-Age", "dataAge"],
    ["X-Data-Freshness", "dataFreshness"],
    ["X-Data-Freshness-Budget", "dataFreshnessBudget"],
    ["X-Data-Freshness-Reason", "dataFreshnessReason"],
    ["Warning", "warning"],
  ];
  for (const [headerName, fieldName] of headerMap) {
    const val = restResponse.headers.get(headerName);
    if (val !== null) transportMeta[fieldName] = val;
  }

  const structuredContent = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? { ...(parsed as Record<string, unknown>), _transport: transportMeta }
    : { data: parsed, _transport: transportMeta };

  return jsonRpcResult(id, {
    content: [
      { type: "text", text: summarizeToolResult(structuredContent, transportMeta) },
      // Legacy MCP clients only consume text blocks.
      { type: "text", text: JSON.stringify(structuredContent) },
    ],
    structuredContent,
    _meta: transportMeta,
    isError: !restResponse.ok,
  });
}

function invalidToolArgsResponse(id: string | number | null, detail: string): Response {
  return jsonRpcResult(id, {
    content: [{ type: "text", text: JSON.stringify({ error: detail }) }],
    isError: true,
  });
}

function resolveMcpToolRestPath(toolName: string): string | null {
  return Object.prototype.hasOwnProperty.call(MCP_TOOL_REST_PATH, toolName)
    ? MCP_TOOL_REST_PATH[toolName]!
    : null;
}

function isMcpToolEntitled(
  apiKey: AuthenticatedApiKey | null | undefined,
  toolName: string,
  trustedAdmin = false,
): boolean {
  if (trustedAdmin) return true;
  const restPath = resolveMcpToolRestPath(toolName);
  if (!restPath) return false;
  const access = getMcpToolAccess(restPath);
  if (access.kind === "plans") return isApiKeyEntitledToPlans(apiKey, access.plans);
  return access.kind === "keyless" || apiKey != null;
}

async function filterSafetyGradesResponse(restResponse: Response, stablecoinId: string): Promise<Response> {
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
  if (
    !parsed
    || typeof parsed !== "object"
    || Array.isArray(parsed)
    || !Array.isArray((parsed as { grades?: unknown }).grades)
  ) {
    return new Response(rawText, { status: restResponse.status, headers });
  }
  const record = parsed as Record<string, unknown> & { grades: Array<Record<string, unknown>> };
  const match = record.grades.find((entry) => entry && typeof entry === "object" && entry.id === stablecoinId);
  if (!match) {
    return new Response(
      JSON.stringify({
        error: `Stablecoin not found in current Safety Score publication: ${stablecoinId}`,
        stablecoin: stablecoinId,
      }),
      { status: 404, headers },
    );
  }
  return new Response(JSON.stringify({ ...record, grades: [match] }), { status: 200, headers });
}

async function executeToolCall(
  db: D1Database,
  execCtx: ExecutionContext | undefined,
  apiKey: AuthenticatedApiKey | null | undefined,
  trustedAdmin: boolean,
  id: string | number | null,
  toolName: string,
  rawArgs: unknown,
): Promise<Response> {
  const argsInput = rawArgs ?? {};
  const restPath = resolveMcpToolRestPath(toolName);
  if (restPath) {
    const accessFailure = checkMcpRestPathAccess(apiKey, restPath, trustedAdmin);
    if (accessFailure) {
      const formatted = await formatToolResponse(id, accessFailure.response);
      return accessFailure.planDenied ? markMcpPlanDeniedResponse(formatted) : formatted;
    }
  }

  const auth = { apiKey, trustedAdmin };
  const formatRestToolResult = async (result: { response: Response; planDenied: boolean }) => {
    const formatted = await formatToolResponse(id, result.response);
    return result.planDenied ? markMcpPlanDeniedResponse(formatted) : formatted;
  };

  switch (toolName) {
    case "get_safety_grades": {
      const parsed = SafetyGradesToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const result = await runCachedRestTool(API_PATHS.safetyGrades(), execCtx, auth, async () => {
        const { handleSafetyGrades } = await import("./safety-grades");
        return handleSafetyGrades(db);
      });
      if (!parsed.data.stablecoin || result.planDenied) {
        return formatRestToolResult(result);
      }
      return formatToolResponse(id, await filterSafetyGradesResponse(result.response, parsed.data.stablecoin));
    }

    case "resolve_stablecoin": {
      const parsed = ResolveToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const query = API_PATHS.resolve({
        chain: parsed.data.chain,
        address: parsed.data.address,
        id: parsed.data.id,
        geckoId: parsed.data.geckoId,
        contracts: parsed.data.contracts?.length ? parsed.data.contracts.join(",") : undefined,
      });
      return formatRestToolResult(await runCachedRestTool(query, execCtx, auth, async (url) => {
        const { handleResolve } = await import("./resolve");
        return handleResolve(url);
      }));
    }

    case "get_risk_check": {
      const parsed = RiskCheckToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const query = API_PATHS.riskCheck({
        ids: parsed.data.ids,
        contracts: parsed.data.contracts,
      });
      return formatRestToolResult(await runCachedRestTool(query, execCtx, auth, async (url) => {
        const { handleRiskCheck } = await import("./risk-check");
        return handleRiskCheck(db, url);
      }));
    }

    case "get_compliance": {
      const parsed = ComplianceToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      if (parsed.data.id) {
        if (Object.keys(parsed.data).some((key) => key !== "id")) {
          return invalidToolArgsResponse(id, "get_compliance id cannot be combined with list filters");
        }
        const coinId = parsed.data.id;
        const path = API_PATHS.complianceCoin(coinId);
        return formatRestToolResult(await runCachedRestTool(path, execCtx, auth, async () => {
          const { handleComplianceCoin } = await import("./compliance");
          return handleComplianceCoin(coinId);
        }));
      }
      const query = API_PATHS.compliance({
        regime: parsed.data.regime,
        micaStatus: parsed.data.micaStatus,
        geniusStatus: parsed.data.geniusStatus,
        tokenType: parsed.data.tokenType,
        peg: parsed.data.peg,
        includePreLaunch: parsed.data.includePreLaunch,
      });
      return formatRestToolResult(await runCachedRestTool(query, execCtx, auth, async (url) => {
        const { handleCompliance } = await import("./compliance");
        return handleCompliance(url);
      }));
    }

    case "get_safety_report_card": {
      const parsed = SafetyReportCardToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const { stablecoin, ...optIns } = parsed.data;
      const query = `${API_PATHS.reportCardsV9Detail(stablecoin)}${
        Object.entries(optIns).filter(([, value]) => value !== undefined)
          .map(([name, value]) => `&${name}=${encodeURIComponent(value)}`).join("")}`;
      return formatRestToolResult(await runCachedRestTool(query, execCtx, auth, async (url) => {
        const { handleReportCardsV9Detail } = await import("./report-cards-v9-projections");
        return handleReportCardsV9Detail(db, url);
      }));
    }

    case "get_depeg_events": {
      const parsed = DepegEventsToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const query = API_PATHS.depegEvents({
        stablecoinId: parsed.data.stablecoin,
        active: parsed.data.active,
        limit: parsed.data.limit ?? 20,
        cursor: parsed.data.cursor,
        includePending: parsed.data.includePending,
      });
      return formatRestToolResult(await runCachedRestTool(query, execCtx, auth, async (url) => {
        const { handleDepegEvents } = await import("./depeg-events");
        return handleDepegEvents(db, url);
      }));
    }

    case "get_stress_signals": {
      const parsed = StressSignalsToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const query = API_PATHS.stressSignals(
        parsed.data.stablecoin,
        parsed.data.stablecoin ? (parsed.data.days ?? 7) : undefined,
      );
      return formatRestToolResult(await runCachedRestTool(query, execCtx, auth, async (url) => {
        const { handleStressSignals } = await import("./stress-signals");
        return handleStressSignals(db, url);
      }));
    }

    case "get_stablecoin_reserves": {
      const parsed = StablecoinReservesToolArgsSchema.safeParse(argsInput);
      if (!parsed.success) return invalidToolArgsResponse(id, parsed.error.issues[0]?.message ?? "Invalid arguments");
      const coinId = parsed.data.stablecoin;
      const path = API_PATHS.stablecoinReserves(coinId);
      return formatRestToolResult(await runCachedRestTool(path, execCtx, auth, async () => {
        const { handleStablecoinReserves } = await import("./stablecoin-reserves");
        return handleStablecoinReserves(db, coinId);
      }));
    }

    default:
      return jsonRpcError(id, -32602, `Unknown tool: ${toolName}`);
  }
}

export async function handleMcp(
  db: D1Database,
  request: Request,
  execCtx?: ExecutionContext,
  apiKey?: AuthenticatedApiKey | null,
  trustedAdmin = false,
): Promise<Response> {
  const rawBody = await readRequestTextBounded(request, MCP_MAX_BODY_BYTES, {
    bodyTooLargeMessage: "MCP request body exceeds 16 KiB limit",
    responseOptions: { noStore: true },
  });
  if (rawBody instanceof Response) return rawBody;

  let decoded: unknown;
  try {
    decoded = JSON.parse(rawBody);
  } catch {
    return jsonRpcError(null, -32700, "Parse error: request body must be valid JSON", 400);
  }

  if (Array.isArray(decoded)) {
    return jsonRpcError(null, -32600, "Invalid Request: JSON-RPC batch arrays are not supported", 400);
  }

  const parsedRpc = JsonRpcRequestSchema.safeParse(decoded);
  if (!parsedRpc.success) {
    return jsonRpcError(null, -32600, "Invalid Request: expected JSON-RPC 2.0 object", 400);
  }

  const rpc = parsedRpc.data;
  const hasId = Object.prototype.hasOwnProperty.call(decoded as Record<string, unknown>, "id");

  // Validate MCP-Protocol-Version header on every request after initialize.
  if (rpc.method !== "initialize") {
    const headerVersion = request.headers.get("MCP-Protocol-Version")?.trim() || DEFAULT_ASSUMED_HEADER_VERSION;
    if (!SUPPORTED_VERSION_SET.has(headerVersion)) {
      return jsonRpcError(
        hasId ? (rpc.id ?? null) : null,
        -32600,
        `Unsupported MCP-Protocol-Version: ${headerVersion}. Supported versions: ${SUPPORTED_MCP_PROTOCOL_VERSIONS.join(", ")}`,
        400,
      );
    }
  }

  // Notifications have no id and receive 202 Accepted with an empty body.
  if (!hasId) {
    return new Response(null, { status: 202, headers: NO_STORE_JSON_HEADERS });
  }

  const requestId = rpc.id ?? null;

  switch (rpc.method) {
    case "initialize": {
      const requestedVersion =
        rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
          ? (rpc.params as { protocolVersion?: unknown }).protocolVersion
          : undefined;
      const protocolVersion =
        typeof requestedVersion === "string" && SUPPORTED_VERSION_SET.has(requestedVersion)
          ? requestedVersion
          : DEFAULT_NEGOTIATED_PROTOCOL_VERSION;
      return jsonRpcResult(requestId, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: {
          name: "pharos",
          version: PUBLIC_API_CONTRACT_VERSION,
        },
        instructions: buildMcpInstructions(),
      });
    }

    case "ping":
      return jsonRpcResult(requestId, {});

    case "tools/list":
      return jsonRpcResult(requestId, {
        tools: getMcpToolManifest().filter((tool) => isMcpToolEntitled(apiKey, tool.name, trustedAdmin)),
      });

    case "tools/call": {
      const callParams = z.object({
        name: z.string().min(1),
        arguments: z.unknown().optional(),
      }).safeParse(rpc.params);
      if (!callParams.success) {
        return jsonRpcError(requestId, -32602, "Invalid params: expected { name, arguments? }");
      }
      try {
        return await executeToolCall(db, execCtx, apiKey, trustedAdmin, requestId, callParams.data.name, callParams.data.arguments);
      } catch (error) {
        logWorkerEvent({
          scope: "api", level: "error", event: "mcp_tool_error", route: API_PATHS.mcp(),
          message: "MCP tool execution failed", error,
        });
        return jsonRpcError(requestId, -32603, "Internal tool error");
      }
    }

    default:
      return jsonRpcError(requestId, -32601, `Method not found: ${rpc.method}`);
  }
}
