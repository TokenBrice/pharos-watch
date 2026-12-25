import { z } from "zod";
import { readRequestTextBounded } from "./api-json-body";

export const MCP_MAX_BODY_BYTES = 16 * 1024;

const MCP_HANDSHAKE_METHODS: ReadonlySet<string> = new Set([
  "initialize",
  "ping",
  "tools/list",
  "resources/list",
  "resources/templates/list",
  "notifications/initialized",
  "notifications/cancelled",
]);

export const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().min(1),
  params: z.unknown().optional(),
});

/**
 * Classifies whether a POST /api/mcp body is a single non-array JSON-RPC 2.0
 * handshake/discovery call eligible for monthly-quota and D1-usage exemption.
 * Never trusts request headers on their own; rejects batch arrays, oversize
 * bodies, malformed JSON, schema violations, and Mcp-Method header mismatches.
 */
export async function classifyMcpHandshakeRequest(request: Request): Promise<boolean> {
  const rawBody = await readRequestTextBounded(request.clone(), MCP_MAX_BODY_BYTES);
  if (rawBody instanceof Response) return false;

  let decoded: unknown;
  try {
    decoded = JSON.parse(rawBody);
  } catch {
    return false;
  }

  if (Array.isArray(decoded) || decoded === null || typeof decoded !== "object") {
    return false;
  }

  const parsed = JsonRpcRequestSchema.safeParse(decoded);
  if (!parsed.success) return false;

  const headerMethod = request.headers.get("Mcp-Method")?.trim();
  if (headerMethod && headerMethod !== parsed.data.method) {
    return false;
  }

  return MCP_HANDSHAKE_METHODS.has(parsed.data.method);
}
