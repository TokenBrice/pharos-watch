import { parseDeclaredLength } from "./bounded-stream";

export interface JsonHttpResponseOptions {
  status?: number;
  headers?: HeadersInit;
}

export interface CloneResponseOptions {
  method?: string;
  body?: BodyInit | null;
  headers?: HeadersInit;
  mutateHeaders?: (headers: Headers) => void;
}

/** Runtime-neutral response cloning with explicit body and header policy. */
export function cloneResponse(response: Response, options: CloneResponseOptions = {}): Response {
  const headers = new Headers(options.headers ?? response.headers);
  options.mutateHeaders?.(headers);
  const body = options.method === "HEAD"
    ? null
    : options.body !== undefined
      ? options.body
      : response.body;
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Runtime-neutral JSON response factory; cache/logging policy stays with callers. */
export function createJsonResponse(body: unknown, options: JsonHttpResponseOptions = {}): Response {
  const headers = new Headers(options.headers);
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  return new Response(JSON.stringify(body), {
    status: options.status,
    headers,
  });
}

export function createJsonErrorResponse(
  status: number,
  message: string,
  options: Omit<JsonHttpResponseOptions, "status"> = {},
): Response {
  return createJsonResponse({ error: message }, { ...options, status });
}

export function etagMatches(header: string | null, etag: string): boolean {
  if (header === null) return false;
  const value = header.trim();
  if (value === "*") return true;
  // GET/HEAD use weak comparison; a comma inside an opaque tag is not a separator.
  const tags = /[ \t]*(?:W\/)?"([\x21\x23-\x7e\x80-\xff]*)"[ \t]*(?:,|$)/gy;
  let offset = 0;
  let matched = false;
  while (offset < value.length) {
    // HTTP list recipients ignore empty members.
    if (value[offset] === "," || value[offset] === " " || value[offset] === "\t") {
      offset++;
      continue;
    }
    tags.lastIndex = offset;
    const tag = tags.exec(value);
    if (!tag) return false;
    matched ||= `"${tag[1]}"` === etag.replace(/^W\//, "");
    offset = tags.lastIndex;
  }
  return matched;
}

export function declaredLengthExceeds(headers: Headers, maxBytes: number): boolean {
  const length = parseDeclaredLength(headers.get("Content-Length"));
  return length.status === "valid" ? length.value > maxBytes : length.status === "invalid" && length.reason === "unsafe";
}
