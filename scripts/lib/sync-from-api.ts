/**
 * Shared helpers for `sync-*.ts` maintenance scripts that pull a snapshot
 * from a Pharos API endpoint and write a JSON mirror under `data/`.
 *
 * Extracts the URL-resolution and file-write boilerplate common to
 * sync-digests.ts and sync-depeg-events.ts.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

import { SITE_DATA_PATH_PREFIX, SITE_DATA_PROXY_SECRET_HEADER, toSiteDataPath } from "@shared/lib/site-data-lane";
import { siteDataSessionHeaders, siteSessionHeaders } from "./site-session";
import { API_ORIGIN, SITE_API_ORIGIN, SITE_ORIGIN } from "@shared/lib/runtime-origins";

/**
 * A deterministic snapshot-integrity failure (archive shrink, empty replacement,
 * schema mismatch). Falling back to the previous artifact would relabel a guard
 * failure as a recoverable fetch outage, so these errors never take that path.
 */
export class SnapshotIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotIntegrityError";
  }
}

interface ResolveApiUrlOptions {
  /** CLI flag label used in error messages, e.g. `--api-url`. */
  argName: string;
  /** Already-parsed CLI override. */
  explicitUrl?: string | null;
  /**
   * Ordered list of environment variables to consult after the CLI flag.
   * The first non-empty value wins.
   */
  envNames: readonly string[];
  /**
   * Path suffix to append to the resolved base, e.g. `/api/digest-archive`.
   * If the resolved URL already ends with this suffix, it is returned as-is.
   */
  apiPath: string;
  /** Script name used in the error message when nothing resolves. */
  scriptName: string;
}

/**
 * Resolve an API URL from `--api-url` or one of `envNames`, then append
 * `apiPath` unless it's already present. Throws when nothing is configured.
 */
export function resolveApiUrl(options: ResolveApiUrlOptions): string {
  const { argName, explicitUrl, envNames, apiPath, scriptName } = options;
  const explicit =
    explicitUrl?.trim() ||
    envNames.map((name) => process.env[name]).find((value) => value != null && value !== "") ||
    null;
  if (!explicit) {
    throw new Error(`Provide ${argName} or set ${envNames.join(" / ")} before running ${scriptName}.`);
  }
  return resolveApiPathUrl(explicit, apiPath);
}

interface FetchWithRetryOptions {
  /** Label used in retry logs, without surrounding brackets. */
  logLabel: string;
  attempts?: number;
  backoffMs?: readonly number[];
  /** Overall deadline across attempts, waits, and reading the returned body. */
  timeoutMs?: number;
  /** Additional response statuses that are known to be transient for this caller. */
  retryStatuses?: readonly number[];
  /** A recognized application response that the caller can handle immediately. */
  terminalResponse?: (response: Response) => Promise<boolean>;
}

/**
 * Build-time retry helper for the `sync-*.ts` maintenance scripts.
 *
 * Deliberately simpler than the worker's `worker/src/lib/fetch-retry.ts`: these
 * scripts run in Node (local/CI), not inside a Cloudflare cron, so they do not
 * need the Worker's trigger budget or Retry-After/529 exponential backoff.
 * Failed retry bodies are cancelled, and one deadline covers the entire pull.
 * The fixed backoff/status policy remains intentionally script-local.
 */
export async function fetchWithRetry(
  url: string,
  options: RequestInit,
  retryOptions: FetchWithRetryOptions,
): Promise<Response> {
  const attempts = retryOptions.attempts ?? 3;
  const backoff = retryOptions.backoffMs ?? [1000, 2000];
  const retryStatuses = new Set(retryOptions.retryStatuses ?? []);
  const timeout = AbortSignal.timeout(retryOptions.timeoutMs ?? 30_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  for (let i = 0; i < attempts; i++) {
    signal.throwIfAborted();
    let res: Response;
    try {
      res = await fetch(url, { ...options, signal, redirect: "error" });
    } catch (err) {
      signal.throwIfAborted();
      const reason = err instanceof Error ? err.message : String(err);
      if (i < attempts - 1) {
        const delay = backoff[i] ?? backoff[backoff.length - 1];
        console.log(
          `[${retryOptions.logLabel}] Attempt ${i + 1}/${attempts} failed (${reason}); retrying in ${delay}ms...`,
        );
        await sleep(delay, undefined, { signal });
        continue;
      }
      throw err;
    }
    if (res.ok || (res.status < 500 && !retryStatuses.has(res.status)) || await retryOptions.terminalResponse?.(res)) return res;
    if (i < attempts - 1) {
      await res.body?.cancel();
      const delay = backoff[i] ?? backoff[backoff.length - 1];
      console.log(
        `[${retryOptions.logLabel}] Attempt ${i + 1}/${attempts} failed (HTTP ${res.status}); retrying in ${delay}ms...`,
      );
      await sleep(delay, undefined, { signal });
    } else {
      return res;
    }
  }
  throw new Error("fetchWithRetry: exhausted attempts");
}

interface SyncJsonOptions<T> {
  /** Destination file URL. Parent directory is created if missing. */
  writeTo: URL;
  /** Fetches the upstream payload and projects it to the final entries. */
  parse: () => Promise<readonly T[]>;
  /** Set false for a fetch-and-validate dry run. */
  write?: boolean;
}

/**
 * Boilerplate writer: run `parse()`, mkdir the destination directory, write
 * pretty JSON with a trailing newline, return the entries plus the resolved
 * filesystem path so callers can log or inspect.
 */
export async function syncJson<T>(
  options: SyncJsonOptions<T>,
): Promise<{ entries: readonly T[]; outputFile: string; written: boolean }> {
  const { writeTo, parse, write = true } = options;
  const entries = await parse();
  const outputFile = fileURLToPath(writeTo);
  if (write) {
    mkdirSync(new URL(".", writeTo), { recursive: true });
    writeFileSync(outputFile, JSON.stringify(entries, null, 2) + "\n");
  }
  return { entries, outputFile, written: write };
}

/** API base priority for the public-dataset generator. */
export const GENERATOR_API_URL_ENV_NAMES = [
  "DIGEST_API_URL",
  "PUBLIC_DATASETS_API_URL",
  "SMOKE_API_BASE",
  "API_BASE_URL",
] as const;

export const GENERATOR_API_KEY_ENV_NAMES = [
  "DIGEST_API_KEY",
  "PUBLIC_DATASETS_API_KEY",
  "SMOKE_API_KEY",
  "PHAROS_API_KEY",
] as const;

export const RELEASE_DATA_FALLBACK_ENV_NAME = "PAGES_RELEASE_ALLOW_EXISTING_DATA_ON_FETCH_FAILURE";

/**
 * Resolve an API base from the first non-empty value among `envNames`, with the
 * trailing slash trimmed. Returns null when none are configured (callers decide
 * whether that is fatal). Unlike `resolveApiUrl`, this does not throw.
 */
export function resolveApiBaseFromEnv(envNames: readonly string[]): string | null {
  const raw = envNames.map((name) => process.env[name]?.trim()).find((value) => value);
  return raw ? raw.replace(/\/+$/, "") : null;
}

function pathWithoutTrailingSlashes(pathname: string): string {
  return pathname.replace(/\/+$/, "") || "/";
}

function isSiteDataBase(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    return pathWithoutTrailingSlashes(url.pathname) === SITE_DATA_PATH_PREFIX;
  } catch {
    return false;
  }
}

function parseFetchUrl(rawUrl: string | undefined): URL | null {
  if (!rawUrl) return null;
  try {
    return new URL(rawUrl);
  } catch {
    return null;
  }
}

function isSiteDataRequestUrl(url: URL | null): boolean {
  return url?.pathname.startsWith(`${SITE_DATA_PATH_PREFIX}/`) === true;
}

function configuredTrustedSiteApiSecretOrigins(): Set<string> {
  const configured = process.env.SITE_API_SHARED_SECRET_TRUSTED_ORIGINS?.split(",") ?? [];
  const origins = new Set([SITE_API_ORIGIN]);
  for (const rawOrigin of configured) {
    const origin = parseFetchUrl(rawOrigin.trim());
    if (origin?.protocol === "https:" && origin.hostname.endsWith(".workers.dev")) {
      origins.add(origin.origin);
    }
  }
  return origins;
}

function isTrustedSiteApiSecretUrl(url: URL | null): boolean {
  if (!url || url.protocol !== "https:" || url.username || url.password) return false;
  return configuredTrustedSiteApiSecretOrigins().has(url.origin);
}

/**
 * Resolve either a direct `/api/*` URL or the equivalent same-origin
 * `/_site-data/*` URL. The latter is used by production Pages release syncs so
 * hosted runners can fetch through the same Pages Function lane browsers use.
 */
export function resolveApiPathUrl(apiBaseOrEndpoint: string, apiPath: string): string {
  const trimmed = apiBaseOrEndpoint.trim();
  const base = trimmed.replace(/\/+$/, "");
  const siteDataPath = toSiteDataPath(apiPath);

  if (base.endsWith(apiPath) || base.endsWith(siteDataPath)) {
    return base;
  }
  if (isSiteDataBase(base)) {
    return `${base}${siteDataPath.slice(SITE_DATA_PATH_PREFIX.length)}`;
  }
  return `${base}${apiPath}`;
}

/**
 * Build request headers (`Accept` + optional `X-API-Key`) from the first
 * non-empty API key among `envNames`.
 */
export async function apiFetchHeaders(
  envNames: readonly string[],
  options: { url?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<Record<string, string>> {
  const sourceEnv = options.env ?? process.env;
  const apiKey = envNames.map((name) => sourceEnv[name]?.trim()).find((value) => value);
  const siteApiSharedSecret = sourceEnv.SITE_API_SHARED_SECRET?.trim();
  const fetchUrl = parseFetchUrl(options.url);
  const isSiteDataRequest = isSiteDataRequestUrl(fetchUrl);
  const shouldSendSiteApiSecret = !isSiteDataRequest && isTrustedSiteApiSecretUrl(fetchUrl);
  return {
    Accept: "application/json",
    ...(isSiteDataRequest ? { Origin: SITE_ORIGIN, ...await siteDataSessionHeaders(options.url!) } : {}),
    ...(siteApiSharedSecret && shouldSendSiteApiSecret ? await siteSessionHeaders(options.url!) : {}),
    ...(apiKey && fetchUrl?.origin === API_ORIGIN && !isSiteDataRequest && !shouldSendSiteApiSecret ? { "X-API-Key": apiKey } : {}),
    ...(siteApiSharedSecret && shouldSendSiteApiSecret ? { [SITE_DATA_PROXY_SECRET_HEADER]: siteApiSharedSecret } : {}),
  };
}

/** Resolve the public-dataset generator base from GENERATOR_API_URL_ENV_NAMES. */
export function resolveGeneratorApiBase(): string | null {
  return resolveApiBaseFromEnv(GENERATOR_API_URL_ENV_NAMES);
}

export function generatorFetchHeaders(url?: string, env?: NodeJS.ProcessEnv): Promise<Record<string, string>> {
  return apiFetchHeaders(GENERATOR_API_KEY_ENV_NAMES, { url, env });
}

export function shouldAllowExistingDataOnFetchFailure(envNames: readonly string[] = []): boolean {
  return [RELEASE_DATA_FALLBACK_ENV_NAME, ...envNames].some((name) => {
    const value = process.env[name]?.trim().toLowerCase();
    return value === "1" || value === "true";
  });
}

export function preserveExistingJsonArrayOnFetchFailure(options: {
  allow: boolean;
  error: unknown;
  label: string;
  minEntries?: number;
  outputPath: URL;
}): boolean {
  const { allow, error, label, minEntries = 1, outputPath } = options;
  if (!allow) return false;
  if (error instanceof SnapshotIntegrityError) return false;

  const outputFile = fileURLToPath(outputPath);
  let parsed: unknown;
  try {
    if (!existsSync(outputFile)) return false;
    parsed = JSON.parse(readFileSync(outputFile, "utf8"));
  } catch {
    return false;
  }

  if (!Array.isArray(parsed) || parsed.length < minEntries) {
    return false;
  }

  const reason = error instanceof Error ? error.message : String(error);
  console.warn(
    `[${label}] Live fetch failed (${reason}); preserving existing ${outputFile} (${parsed.length} entries).`,
  );
  return true;
}
