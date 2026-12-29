/**
 * Pure URL <-> typed-state codec plus canonical browser history helpers.
 *
 * Decoding/encoding primitives stay platform-agnostic (no `window`, no DOM, no
 * storage access — strings in, strings + typed objects out). `replaceSearch()`
 * and `pushHash()` provide the single browser history write contract for
 * query-param and hash updates with explicit `history.state` semantics.
 */

export type SearchInput = string | URLSearchParams;

function toSearchParams(input: SearchInput): URLSearchParams {
  return typeof input === "string" ? new URLSearchParams(input) : input;
}

export function parseEnumSearchParam<const T extends string>(
  input: SearchInput,
  key: string,
  values: readonly T[],
  options?: {
    normalize?: (value: string) => string;
    fallback?: T | null;
  },
): T | null {
  const raw = toSearchParams(input).get(key);
  if (raw == null) return options?.fallback ?? null;
  const normalized = options?.normalize ? options.normalize(raw) : raw;
  return values.includes(normalized as T) ? (normalized as T) : options?.fallback ?? null;
}

export function parseBoundedNumberSearchParam(
  input: SearchInput,
  key: string,
  options?: {
    fallback?: number | null;
    min?: number;
    max?: number;
    integer?: boolean;
  },
): number | null {
  const raw = toSearchParams(input).get(key);
  if (raw == null || raw.trim() === "") return options?.fallback ?? null;

  const value = Number(raw);
  if (!Number.isFinite(value)) return options?.fallback ?? null;
  const normalized = options?.integer ? Math.trunc(value) : value;
  if (options?.min != null && normalized < options.min) return options?.fallback ?? null;
  if (options?.max != null && normalized > options.max) return options?.fallback ?? null;
  return normalized;
}

export function parseBooleanSearchParam(
  input: SearchInput,
  key: string,
  fallback: boolean | null = null,
): boolean | null {
  const raw = toSearchParams(input).get(key);
  if (raw == null) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  return fallback;
}

export function parseStringSearchParam(
  input: SearchInput,
  key: string,
  options?: {
    trim?: boolean;
    fallback?: string | null;
  },
): string | null {
  const raw = toSearchParams(input).get(key);
  if (raw == null) return options?.fallback ?? null;
  const value = options?.trim === false ? raw : raw.trim();
  return value === "" ? options?.fallback ?? null : value;
}

export interface ReplaceSearchOptions {
  /** History state value; omit to preserve `window.history.state`. */
  state?: unknown;
  /** Override the URL hash (`""` clears it); omit to preserve `window.location.hash`. */
  hash?: string;
  /** History update method: `"replace"` (default) or `"push"`. */
  mode?: "replace" | "push";
}

/**
 * Canonical browser history writer for query-string updates.
 * Preserves `window.history.state` and `window.location.hash` unless overridden.
 * Returns `true` when the URL changed and `false` on SSR or no-op updates.
 */
export function replaceSearch(
  nextSearch: string | URLSearchParams | ((params: URLSearchParams) => void),
  options?: ReplaceSearchOptions,
): boolean {
  if (typeof window === "undefined") return false;
  let searchString: string;
  if (typeof nextSearch === "function") {
    const params = new URLSearchParams(window.location.search);
    nextSearch(params);
    const qs = params.toString();
    searchString = qs ? `?${qs}` : "";
  } else if (nextSearch instanceof URLSearchParams) {
    const qs = nextSearch.toString();
    searchString = qs ? `?${qs}` : "";
  } else {
    searchString = nextSearch === "" || nextSearch.startsWith("?") ? nextSearch : `?${nextSearch}`;
  }
  const nextHash =
    options?.hash !== undefined
      ? options.hash === "" || options.hash.startsWith("#")
        ? options.hash
        : `#${options.hash}`
      : window.location.hash;
  if (window.location.search === searchString && window.location.hash === nextHash) return false;
  const nextUrl = `${window.location.pathname}${searchString}${nextHash}`;
  const state: unknown = options && "state" in options ? options.state : (window.history.state as unknown);
  if (options?.mode === "push") {
    window.history.pushState(state, "", nextUrl);
  } else {
    window.history.replaceState(state, "", nextUrl);
  }
  return true;
}

export interface PushHashOptions {
  /** History state value; omit to preserve `window.history.state`. */
  state?: unknown;
  /** History update method: `"push"` (default) or `"replace"`. */
  mode?: "push" | "replace";
}

/**
 * Canonical browser history writer for hash-fragment updates.
 * Preserves `window.location.pathname`, `window.location.search`, and
 * `window.history.state` unless overridden.
 */
export function pushHash(hash: string, options?: PushHashOptions): boolean {
  if (typeof window === "undefined") return false;
  const fragment = hash === "" ? "" : hash.startsWith("#") ? hash : `#${hash}`;
  if (window.location.hash === fragment) return false;
  const nextUrl = `${window.location.pathname}${window.location.search}${fragment}`;
  const state: unknown = options && "state" in options ? options.state : (window.history.state as unknown);
  if (options?.mode === "replace") {
    window.history.replaceState(state, "", nextUrl);
  } else {
    window.history.pushState(state, "", nextUrl);
  }
  return true;
}

type UrlStateFieldVariants<V> =
  | {
      kind: "enum";
      defaultValue: V;
      allowedValues: readonly V[];
      normalize?: (value: string) => string;
      encode?: (value: V) => string;
    }
  | {
      kind: "boundedNumber";
      defaultValue: V;
      min?: number;
      max?: number;
      integer?: boolean;
    }
  | {
      kind: "string";
      defaultValue: V;
      trim?: boolean;
    }
  | {
      kind: "boolean";
      defaultValue: V;
    }
  | {
      kind: "enumList";
      defaultValue: V;
      allowedValues?: readonly (V extends readonly unknown[] ? V[number] : never)[];
      delimiter?: string;
      /** When true, reads/writes repeated `?key=a&key=b` params instead of a delimiter-joined string. */
      multiParam?: boolean;
      maxItems?: number;
      normalizeItem?: (value: string) => (V extends readonly unknown[] ? V[number] : never) | null;
    };

export type UrlStateField<V> = { defaultValue: V } & (
  [V] extends [string] ? Extract<UrlStateFieldVariants<V>, { kind: "string" | "enum" }>
    : [V] extends [number] ? Extract<UrlStateFieldVariants<V>, { kind: "boundedNumber" }>
    : [V] extends [boolean] ? Extract<UrlStateFieldVariants<V>, { kind: "boolean" }>
    : [V] extends [readonly unknown[]] ? Extract<UrlStateFieldVariants<V>, { kind: "enumList" }>
    : never
);

type DecodedField = UrlStateField<string> | UrlStateField<number>
  | UrlStateField<boolean> | UrlStateField<readonly unknown[]>;

export type UrlStateSchema<T> = { [K in keyof T]: UrlStateField<T[K]> };

function decodeField(
  params: URLSearchParams,
  key: string,
  field: DecodedField,
): string | number | boolean | readonly unknown[] {
  switch (field.kind) {
    case "enum": {
      const result = parseEnumSearchParam(
        params,
        key,
        field.allowedValues,
        { normalize: field.normalize },
      );
      return result ?? field.defaultValue;
    }
    case "boundedNumber": {
      const result = parseBoundedNumberSearchParam(params, key, {
        min: field.min,
        max: field.max,
        integer: field.integer,
      });
      return result ?? field.defaultValue;
    }
    case "string": {
      const result = parseStringSearchParam(params, key, {
        trim: field.trim,
      });
      return result ?? field.defaultValue;
    }
    case "boolean":
      return parseBooleanSearchParam(params, key) ?? field.defaultValue;
    case "enumList": {
      const rawEntries = field.multiParam
        ? params.getAll(key)
        : (() => {
            const raw = params.get(key);
            return raw == null || raw === "" ? [] : [raw];
          })();
      if (rawEntries.length === 0) return field.defaultValue;
      const pieces = field.multiParam
        ? (field.delimiter ? rawEntries.flatMap((entry) => entry.split(field.delimiter!)) : rawEntries)
        : rawEntries[0].split(field.delimiter ?? ",");
      const items: unknown[] = [];
      for (const piece of pieces) {
        const trimmed = piece.trim();
        if (trimmed === "") continue;
        const item = field.normalizeItem ? field.normalizeItem(trimmed) : trimmed;
        if (item === null) continue;
        if ((!field.allowedValues || field.allowedValues.includes(item)) && !items.includes(item)) {
          items.push(item);
        }
      }
      const limited = field.maxItems == null ? items : items.slice(0, field.maxItems);
      return limited;
    }
  }
}

function isEqualValue<V>(a: V, b: V, field: UrlStateFieldVariants<V>): boolean {
  if (field.kind === "enumList") {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
  return Object.is(a, b);
}

function encodeField<V>(value: V, field: UrlStateFieldVariants<V>): string | null {
  switch (field.kind) {
    case "enum":
      return field.encode ? field.encode(value) : String(value);
    case "boundedNumber":
      return String(value);
    case "string":
      return String(value);
    case "boolean":
      return value ? "true" : "false";
    case "enumList": {
      if (!Array.isArray(value) || value.length === 0) return null;
      const delimiter = field.delimiter ?? ",";
      return value.map((item) => String(item)).join(delimiter);
    }
  }
}

export function decodeState<T>(
  query: SearchInput,
  schema: UrlStateSchema<T>,
): T {
  const params = toSearchParams(query);
  const result: Record<string, unknown> = {};
  const fields = schema as Record<string, DecodedField>;
  for (const key in fields) {
    if (!Object.prototype.hasOwnProperty.call(fields, key)) continue;
    result[key] = decodeField(params, key, fields[key]);
  }
  return result as T;
}

export function encodeState<T>(
  state: T,
  schema: UrlStateSchema<T>,
): string {
  const params = new URLSearchParams();
  const keys = Object.keys(schema).sort() as (keyof T & string)[];
  for (const key of keys) {
    const field = schema[key];
    const value = state[key];
    if (isEqualValue(value, field.defaultValue, field)) continue;
    if (field.kind === "enumList" && field.multiParam) {
      if (!Array.isArray(value) || value.length === 0) continue;
      for (const item of value) {
        const serialized = String(item);
        if (serialized !== "") params.append(key, serialized);
      }
      continue;
    }
    const encoded = encodeField(value, field);
    if (encoded == null || encoded === "") continue;
    params.set(key, encoded);
  }
  return params.toString();
}
