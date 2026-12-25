import { logWorkerEventArgs } from "./structured-log";
import { timingSafeCompare } from "./auth";
import { runFencedBestEffort } from "./db";
import {
  API_KEY_TOKEN_PATTERN,
  clearApiKeyCache,
  getCachedApiKeyByPrefix,
  getNowSec,
  hmacSha256Hex,
  lookupApiKeyByPrefix,
  mapRowToAuthenticatedKey,
  type ApiKeyAuthenticationResult,
  type ApiKeyRow,
  type ApiKeyDb,
  type ParsedApiKeyToken,
} from "./api-key-core";

export function parseApiKeyToken(token: string | null | undefined): ParsedApiKeyToken | null {
  const trimmed = token?.trim() ?? "";
  if (!trimmed) {
    return null;
  }

  const match = trimmed.match(API_KEY_TOKEN_PATTERN);
  if (!match) {
    return null;
  }

  return {
    token: trimmed,
    prefix: match[1] ?? "",
    secret: match[2] ?? "",
  };
}

async function authenticateLoadedApiKey(
  row: ApiKeyRow | null,
  parsed: ParsedApiKeyToken,
  db: ApiKeyDb | null,
  pepper: string,
  pepperPrevious: string | undefined,
  nowSec: number,
  allowPepperMigrationWrite: boolean,
): Promise<ApiKeyAuthenticationResult> {
  if (!row || row.is_active !== 1) {
    return { kind: "invalid" };
  }
  if (row.expires_at != null && row.expires_at <= nowSec) {
    return { kind: "invalid" };
  }

  const expectedHash = await hmacSha256Hex(pepper, parsed.secret);
  if (await timingSafeCompare(expectedHash, row.secret_hash)) {
    return {
      kind: "valid",
      key: mapRowToAuthenticatedKey(row),
    };
  }

  const effectivePreviousPepper = pepperPrevious?.trim();
  if (!effectivePreviousPepper) {
    return { kind: "invalid" };
  }

  const previousHash = await hmacSha256Hex(effectivePreviousPepper, parsed.secret);
  if (!(await timingSafeCompare(previousHash, row.secret_hash))) {
    return { kind: "invalid" };
  }

  if (allowPepperMigrationWrite && db) {
    try {
      // Fenced on the exact credential that was just authenticated: a concurrent
      // rotation must win, so zero changes is a benign no-op, not a failure.
      await runFencedBestEffort(db.prepare(
        "UPDATE api_keys SET secret_hash = ?, pepper_version = pepper_version + 1, updated_at = ? WHERE id = ? AND key_prefix = ? AND secret_hash = ?",
      ).bind(expectedHash, nowSec, row.id, row.key_prefix, row.secret_hash), "loser-is-noop");
      clearApiKeyCache(parsed.prefix);
    } catch (err) {
      logWorkerEventArgs("lib", "warn", "[api-keys] API key pepper migration write unavailable; keeping previous hash until D1 recovers:", err);
    }
  }

  return {
    kind: "valid",
    key: mapRowToAuthenticatedKey(row),
  };
}

export async function authenticateApiKeyFromFreshCache(
  apiKeyHeader: string | null,
  pepper: string | undefined,
  pepperPrevious?: string,
  nowSec = getNowSec(),
): Promise<ApiKeyAuthenticationResult> {
  const parsed = parseApiKeyToken(apiKeyHeader);
  if (!parsed) {
    return apiKeyHeader?.trim() ? { kind: "invalid" } : { kind: "missing" };
  }

  const effectivePepper = pepper?.trim();
  if (!effectivePepper) {
    return { kind: "unavailable" };
  }

  const row = getCachedApiKeyByPrefix(parsed.prefix);
  // Self-serve and donor keys skip the isolate cache so their small quotas stay
  // global (one D1 read per request) instead of per-isolate.
  if (!row || row.tier === "self-serve" || row.tier === "donor") {
    return { kind: "unavailable" };
  }

  return authenticateLoadedApiKey(
    row,
    parsed,
    null,
    effectivePepper,
    pepperPrevious,
    nowSec,
    false,
  );
}

async function hasSelfServeRevocation(db: ApiKeyDb, row: ApiKeyRow): Promise<boolean> {
  if (row.tier !== "self-serve") {
    return false;
  }
  const marker = await db.prepare(
    "SELECT 1 AS revoked FROM api_key_self_serve_revocations WHERE key_prefix = ? LIMIT 1",
  )
    .bind(row.key_prefix)
    .first<{ revoked: number }>();
  return Boolean(marker);
}

export async function authenticateApiKey(
  db: ApiKeyDb,
  apiKeyHeader: string | null,
  pepper: string | undefined,
  pepperPrevious?: string,
  nowSec = getNowSec(),
): Promise<ApiKeyAuthenticationResult> {
  const parsed = parseApiKeyToken(apiKeyHeader);
  if (!parsed) {
    return apiKeyHeader?.trim() ? { kind: "invalid" } : { kind: "missing" };
  }

  const effectivePepper = pepper?.trim();
  if (!effectivePepper) {
    return { kind: "unavailable" };
  }

  try {
    // Only reject secret mismatches from cache; eligibility still comes from D1.
    const cached = getCachedApiKeyByPrefix(parsed.prefix);
    if (cached && !(await timingSafeCompare(await hmacSha256Hex(effectivePepper, parsed.secret), cached.secret_hash))) {
      const previous = pepperPrevious?.trim();
      if (!previous || !(await timingSafeCompare(await hmacSha256Hex(previous, parsed.secret), cached.secret_hash))) {
        return { kind: "invalid" };
      }
    }
    const row = await lookupApiKeyByPrefix(db, parsed.prefix);
    if (row && await hasSelfServeRevocation(db, row)) {
      clearApiKeyCache(parsed.prefix);
      return { kind: "invalid" };
    }
    return authenticateLoadedApiKey(
      row,
      parsed,
      db,
      effectivePepper,
      pepperPrevious,
      nowSec,
      true,
    );
  } catch (err) {
    clearApiKeyCache(parsed.prefix);
    logWorkerEventArgs("lib", "warn", "[api-keys] API key authentication dependency unavailable:", err);
    return { kind: "unavailable" };
  }
}
