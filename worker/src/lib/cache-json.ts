import { parseJson, type JsonParseResult } from "./json-parse";
import { logWorkerEventArgs } from "./structured-log";

export interface CachedJsonRow {
  value: string;
  updatedAt?: number;
}

export interface JsonDecodeParseFailure<R extends string = string> {
  reason: R;
  message: string;
}

interface JsonDecodeOk<T> {
  ok: true;
  reason: null;
  payload: T;
  updatedAt: number | null;
}

interface JsonDecodeError<T, R extends string> {
  ok: false;
  reason: R;
  payload: T | null;
  updatedAt: number | null;
}

export type JsonDecodeResult<T, R extends string> =
  | JsonDecodeOk<T>
  | JsonDecodeError<T, R>;

type JsonNormalizerResult<T, R extends string> =
  | { ok: true; payload: T }
  | { ok: false; reason: R; payload?: T | null };

interface DecodeJsonStringOptions<T, R extends string> {
  updatedAt?: number | null;
  missingReason?: R;
  parseErrorReason: R;
  normalize: (parsed: unknown) => JsonNormalizerResult<T, R>;
  onParseFailure?: (failure: JsonDecodeParseFailure<R>) => void;
}

function finalizeJsonDecode<T, R extends string>(
  updatedAt: number | null,
  result: JsonNormalizerResult<T, R>,
): JsonDecodeResult<T, R> {
  if (result.ok) {
    return {
      ok: true,
      reason: null,
      payload: result.payload,
      updatedAt,
    };
  }
  return {
    ok: false,
    reason: result.reason,
    payload: result.payload ?? null,
    updatedAt,
  };
}

export function decodeJsonString<T, R extends string>(
  value: string | null | undefined,
  options: DecodeJsonStringOptions<T, R>,
): JsonDecodeResult<T, R> {
  const updatedAt = options.updatedAt ?? null;
  if (value == null) {
    if (options.missingReason == null) {
      throw new Error("decodeJsonString requires missingReason when value may be absent");
    }
    return {
      ok: false,
      reason: options.missingReason,
      payload: null,
      updatedAt,
    };
  }

  const parsed = parseJson(value, {
    onFailure: ({ message }) => options.onParseFailure?.({
      reason: options.parseErrorReason,
      message,
    }),
  });
  if (!parsed.ok) {
    return {
      ok: false,
      reason: options.parseErrorReason,
      payload: null,
      updatedAt,
    };
  }

  return finalizeJsonDecode(updatedAt, options.normalize(parsed.value));
}

interface DecodeCachedJsonOptions<T, R extends string> {
  missingReason: R;
  parseErrorReason: R;
  normalize: (parsed: unknown) => JsonNormalizerResult<T, R>;
  onParseFailure?: (failure: JsonDecodeParseFailure<R>) => void;
}

const SHARED_JSON_PARSES = new WeakMap<CachedJsonRow, JsonParseResult | null>();

/**
 * Opts one request-local cache row into a single shared `JSON.parse`. Every
 * decoder of that row object reuses the parsed value but still runs its own
 * normalizer, so independent admission decisions stay independent; such
 * normalizers must not mutate their input.
 */
export function shareCachedJsonParse<T extends CachedJsonRow>(row: T): T {
  if (!SHARED_JSON_PARSES.has(row)) SHARED_JSON_PARSES.set(row, null);
  return row;
}

export function decodeCachedJson<T, R extends string>(
  cached: CachedJsonRow | null,
  options: DecodeCachedJsonOptions<T, R>,
): JsonDecodeResult<T, R> {
  if (cached && SHARED_JSON_PARSES.has(cached)) {
    const parsed = SHARED_JSON_PARSES.get(cached) ?? parseJson(cached.value);
    SHARED_JSON_PARSES.set(cached, parsed);
    const updatedAt = cached.updatedAt ?? null;
    if (parsed.ok) return finalizeJsonDecode(updatedAt, options.normalize(parsed.value));
    options.onParseFailure?.({ reason: options.parseErrorReason, message: parsed.message });
    return { ok: false, reason: options.parseErrorReason, payload: null, updatedAt };
  }
  return decodeJsonString(cached?.value, {
    updatedAt: cached?.updatedAt ?? null,
    missingReason: options.missingReason,
    parseErrorReason: options.parseErrorReason,
    normalize: options.normalize,
    onParseFailure: options.onParseFailure,
  });
}

export interface JsonDecodeLogOptions {
  scope: "api" | "cron" | "lib";
  owner: string;
  context: string;
  reason: string;
  source?: string;
  updatedAt?: number | null;
  extra?: Record<string, string | number | boolean | null | undefined>;
}

export function logMalformedJsonPath(options: JsonDecodeLogOptions, error?: unknown): void {
  const parts = [
    `[json-decode] scope=${options.scope}`,
    `owner=${options.owner}`,
    `context=${options.context}`,
    `reason=${options.reason}`,
  ];

  if (options.source) {
    parts.push(`source=${options.source}`);
  }
  if (options.updatedAt != null) {
    parts.push(`updatedAt=${options.updatedAt}`);
  }
  for (const [key, value] of Object.entries(options.extra ?? {})) {
    if (value != null) {
      parts.push(`${key}=${String(value)}`);
    }
  }

  logWorkerEventArgs("lib", "warn", parts.join(" "), error);
}

export function boundedJson(value: unknown, maxLength: number, fallback?: string): string | null {
  if (value == null) return null;
  try {
    const json = JSON.stringify(value);
    if (!json) return null;
    if (json.length <= maxLength) return json;
    return JSON.stringify({
      truncated: true,
      preview: json.slice(0, maxLength),
      originalLength: json.length,
    });
  } catch {
    return fallback ?? JSON.stringify({ unserializable: true });
  }
}

export function parseObjectMetadata(raw: string | null | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return { raw: raw.slice(0, 1_000) };
  }
}
