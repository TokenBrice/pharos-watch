// Also loaded by node before npm ci during Safety Map planning. Builtins only.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export type D1QueryEnvelope = Record<string, unknown> & {
  results: unknown[];
};

/** Admit the full Wrangler response before exposing rows or statement receipts. */
export function decodeD1Envelopes(payload: unknown): D1QueryEnvelope[] {
  const envelopes: D1QueryEnvelope[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      if (value.length === 0) throw new Error("d1-envelope-unavailable");
      for (const entry of value) visit(entry);
      return;
    }
    if (value === null || typeof value !== "object") throw new Error("d1-envelope-invalid");
    const envelope = value as Record<string, unknown>;
    if ((envelope.success !== undefined && envelope.success !== true) ||
        (envelope.error !== undefined && envelope.error !== null) ||
        (envelope.errors !== undefined && (!Array.isArray(envelope.errors) || envelope.errors.length > 0))) {
      throw new Error(`d1-query-failed: ${JSON.stringify(envelope.errors ?? envelope.error ?? envelope.success)}`);
    }
    if ("results" in envelope) {
      if (!Array.isArray(envelope.results) || "result" in envelope) throw new Error("d1-result-invalid");
      envelopes.push(envelope as D1QueryEnvelope);
    } else if ("result" in envelope) {
      visit(envelope.result);
    } else {
      throw new Error("d1-result-unavailable");
    }
  };
  visit(payload);
  return envelopes;
}

export function resolveD1DatabaseId(
  env: NodeJS.ProcessEnv = process.env,
  wranglerTomlPath = resolve("worker/wrangler.toml"),
): string {
  const envId = env.CLOUDFLARE_D1_DATABASE_ID?.trim();
  if (envId) {
    if (!/^[0-9a-f-]{36}$/i.test(envId)) {
      throw new Error("Invalid CLOUDFLARE_D1_DATABASE_ID");
    }
    return envId;
  }
  const config = readFileSync(wranglerTomlPath, "utf8");
  const bindings = config.split(/^\[\[d1_databases\]\]\s*$/m).slice(1).map((section) => section.split(/^\[/m, 1)[0] ?? "");
  const db = bindings.find((section) => /^binding\s*=\s*"DB"\s*$/m.test(section));
  const id = db?.match(/^database_id\s*=\s*"([0-9a-f-]+)"\s*$/m)?.[1];
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error(`Could not resolve D1 DB database_id from ${wranglerTomlPath}`);
  return id;
}

const D1_TRANSIENT_ERROR_RE = /overloaded|currently processing a long-running import|database is locked|sqlite_busy|too many requests|temporarily unavailable|internal error|timed? ?out|reset because its code was updated|try again/i;

interface Access {
  token: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function successfulReceipt(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || !("success" in value) || value.success !== true) return false;
  return !("errors" in value) || value.errors == null || (Array.isArray(value.errors) && value.errors.length === 0);
}

export function validateId(id: string) {
  if (!/^[a-f0-9]{32}$/i.test(id)) throw new Error("Invalid Cloudflare account or namespace ID");
  return id;
}

// Paths are built exclusively by the endpoint-specific methods below. Never
// echo transport exceptions, which can include request headers.
async function request({ token, fetchImpl = fetch, timeoutMs = 30_000 }: Access, path: string,
  method = "GET", body?: string | Uint8Array<ArrayBuffer>): Promise<Response> {
  if (!token.trim()) throw new Error("Missing Cloudflare token");
  try {
    return await fetchImpl("https://api.cloudflare.com/client/v4" + path, {
      method, redirect: "error", signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: `Bearer ${token.trim()}`,
        ...(body && { "Content-Type": typeof body === "string" ? "application/json" : "application/octet-stream" }) },
      body,
    });
  } catch {
    throw new Error("Cloudflare request failed");
  }
}

export class CloudflareD1Error extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.retryable = retryable;
  }
}

type Database = Access & { accountId: string; databaseId: string };
type Statement = { results: Record<string, unknown>[]; success: true; meta?: Record<string, unknown> };

/** Only for the existing gated dependency scenario publisher. No implicit retries. */
export async function executeD1Statement(access: Database, sql: string, params: readonly unknown[] = []): Promise<Statement> {
  const account = validateId(access.accountId);
  if (!/^[0-9a-f-]{36}$/i.test(access.databaseId)) throw new Error("Invalid CLOUDFLARE_D1_DATABASE_ID");
  const path = `/accounts/${account}/d1/database/${access.databaseId}/query`;
  let response: Response;
  let text: string;
  try {
    response = await request(access, path, "POST", JSON.stringify(params.length ? { sql, params } : { sql }));
    text = await response.text();
  } catch {
    throw new CloudflareD1Error("D1 transport failed", true);
  }
  try {
    const payload = JSON.parse(text);
    if (response.ok && successfulReceipt(payload) && Array.isArray(payload.result) && payload.result.length === 1) {
      const [result] = decodeD1Envelopes(payload);
      if (result === payload.result[0] && result.success === true &&
          result.results.every(row => row && typeof row === "object" && !Array.isArray(row))) return result as Statement;
    }
  } catch {
    // Never surface provider diagnostics, SQL or parameter values.
  }
  throw new CloudflareD1Error(`D1 query failed (HTTP ${response.status})`,
    response.status === 429 || response.status >= 500 || D1_TRANSIENT_ERROR_RE.test(text));
}

const SQL_STRING_OR_COMMENT_RE =
  /'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\//g;
const SQL_WRITE_KEYWORD_RE =
  /\b(?:INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|PRAGMA|ATTACH|DETACH|VACUUM|REINDEX|ANALYZE|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b|\bREPLACE\s+INTO\b/i;

export function assertD1Select(sql: string): void {
  // Single left-to-right alternation so apostrophes inside SQL comments and
  // comment markers inside quoted/bracketed identifiers cannot hide mutations.
  const tokens = sql.replace(SQL_STRING_OR_COMMENT_RE, (match) => {
    if (match.startsWith("'")) return " 0 ";
    if (match.startsWith('"') || match.startsWith("`") || match.startsWith("[")) return " id ";
    return " ";
  });
  if (
    tokens.includes("'") || tokens.includes('"') || tokens.includes("`") || tokens.includes("[") || tokens.includes("/*")
    || !/^\s*(SELECT|WITH)\b/i.test(tokens) || SQL_WRITE_KEYWORD_RE.test(tokens) || /;\s*\S/.test(tokens)
  ) {
    throw new Error("Expected one SELECT");
  }
}

export async function selectD1Statement(access: Database, sql: string, params?: readonly unknown[]) {
  assertD1Select(sql);
  return executeD1Statement(access, sql, params);
}

async function readJson(response: Response, label: string) {
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`${label}-http-${response.status}`);
  }
  try { return await response.json(); } catch { throw new Error(`${label}-invalid-json`); }
}

export async function lookupPharosZone(access: Access): Promise<string> {
  const response = await request(access, "/zones?name=pharos.watch&per_page=2").catch(() => { throw new Error("zone-lookup-request-failed"); });
  const data: unknown = await readJson(response, "zone-lookup");
  if (!successfulReceipt(data) || !Array.isArray(data.result)) throw new Error("zone-lookup-unavailable");
  const zone = data.result[0];
  if (data.result.length !== 1 ||
      zone?.name !== "pharos.watch" || typeof zone.id !== "string" || !/^[a-f0-9]{32}$/i.test(zone.id)) throw new Error("zone-lookup-unavailable");
  return zone.id;
}

// Callers own dataset-specific envelope validation, including partial GraphQL errors.
export async function cloudflareGraphql(access: Access, query: string, variables: Record<string, unknown>) {
  if ("a" in variables) validateId(String(variables.a));
  const response = await request(access, "/graphql", "POST", JSON.stringify({ query, variables }))
    .catch(() => { throw new Error("cloudflare-request-failed"); });
  return readJson(response, "cloudflare");
}

export async function cloudflareTelemetry(access: Access, accountId: string, body: unknown) {
  return readJson(await request(access, `/accounts/${validateId(accountId)}/workers/observability/telemetry/query`,
    "POST", JSON.stringify(body)), "cloudflare");
}

export function cloudflareKv(access: Access & { accountId: string; namespace: string; label?: string }) {
  const base = `/accounts/${validateId(access.accountId)}/storage/kv/namespaces/${validateId(access.namespace)}`;
  if (!access.token.trim()) throw new Error("Missing KV token");
  const label = access.label ?? "KV";
  function path(key: string) {
    if (!key || key === "." || key === "..") throw new Error("Invalid KV key");
    return base + "/values/" + encodeURIComponent(key);
  }
  function read(url: string): Promise<Buffer>;
  function read(url: string, optional: true): Promise<Buffer | null>;
  async function read(url: string, optional = false): Promise<Buffer | null> {
    const response = await request(access, url);
    if (response.ok) {
      try { return Buffer.from(await response.arrayBuffer()); }
      catch { throw new Error(`${label} body read failed`); }
    }
    await response.body?.cancel();
    if (optional && response.status === 404) return null;
    throw new Error(`${label} read failed (HTTP ${response.status}).`);
  }
  async function mutate(method: "PUT" | "DELETE", key: string, bytes?: Uint8Array) {
    const response = await request(access, path(key), method, bytes && new Uint8Array(bytes));
    const receipt: unknown = await readJson(response, "kv-write");
    if (!successfulReceipt(receipt)) throw new Error(`${label} write not acknowledged`);
  }
  return {
    async list(prefix: string): Promise<string[]> {
      const raw = await read(base + "/keys?prefix=" + encodeURIComponent(prefix));
      let page;
      try { page = JSON.parse(raw.toString()); }
      catch { throw new Error("Unreadable KV listing"); }
      const info = page?.result_info;
      if (!successfulReceipt(page) || !Array.isArray(page.result) || !info || typeof info !== "object" || Array.isArray(info) ||
          info.cursor || (info.count != null && info.count !== page.result.length)) throw new Error("Incomplete or unreadable KV listing");
      return page.result.map((item: { name?: unknown }) => {
        if (typeof item?.name !== "string" || !item.name.startsWith(prefix)) throw new Error("Unexpected KV key");
        return item.name;
      });
    },
    get: (key: string) => read(path(key)),
    getOptional: (key: string) => read(path(key), true),
    put: (key: string, bytes: Uint8Array) => mutate("PUT", key, bytes),
    delete: (key: string) => mutate("DELETE", key),
  };
}
