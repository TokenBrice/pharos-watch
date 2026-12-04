import { parseJson, type JsonParseResult } from "./json-parse";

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
