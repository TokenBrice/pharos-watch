import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { gunzipSync } from "fflate";
import packedAssetText from "@shared/data/stablecoins/coins.worker-full.generated.json";
import { isRecord } from "@shared/lib/type-guards";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { WorkerCatalogField, WorkerCatalogHeader, WorkerCatalogSpan } from "@shared/types/worker-catalog";
import { readResponseBytesWithinLimitWithSignal } from "./response-body";

// Workers' ambient Buffer declaration is untyped; retain the native byte decoder.
const nativeBuffer = Buffer as {
  from(value: string, encoding: "base64"): Uint8Array & { readUInt32LE(offset: number): number };
};

interface CatalogEnv {
  SAFETY_CAPTURE_ARCHIVE?: { get(key: string): Promise<Pick<R2ObjectBody, "size" | "body"> | null> };
}

function isValidBase64(value: string): boolean {
  if (value.length % 4 !== 0) return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code === 61) {
      if (index < value.length - 2
        || (index === value.length - 2 && value.charCodeAt(value.length - 1) !== 61)) return false;
      continue;
    }
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)
      || (code >= 48 && code <= 57) || code === 43 || code === 47) continue;
    return false;
  }
  return true;
}

function unpackBytes(bytes: unknown, payload: unknown, maximum: number, id: string): Uint8Array {
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes <= 0
    || bytes > maximum || typeof payload !== "string") {
    throw new Error(`Invalid packed stablecoin record: ${id}`);
  }
  if (!isValidBase64(payload)) throw new Error(`Invalid packed stablecoin base64: ${id}`);
  const compressed = nativeBuffer.from(payload, "base64");
  if (compressed.length < 18 || compressed.readUInt32LE(compressed.length - 4) !== bytes) {
    throw new Error(`Packed stablecoin length mismatch: ${id}`);
  }
  return compressed;
}

function extensionCache(manifest: WorkerCatalogHeader["extensions"], spans: WorkerCatalogSpan[], maximum: number) {
  // One content address per deployed module. Cache only verified bytes, never
  // a failed read or an in-flight R2 promise owned by a different invocation.
  let verified: Uint8Array | undefined;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  function getter([bytes, offset, size]: WorkerCatalogSpan) {
    return () => {
      if (!verified) throw new Error("worker-catalog-extensions-not-loaded");
      const member = verified.subarray(offset, offset + size);
      return JSON.parse(decoder.decode(gunzipSync(member, { out: new Uint8Array(bytes) }))) as unknown;
    };
  }
  async function load(env: CatalogEnv, signal?: AbortSignal) {
    if (verified) return;
    signal?.throwIfAborted();
    const object = await env.SAFETY_CAPTURE_ARCHIVE?.get(manifest.key);
    if (!object) throw new Error("worker-catalog-object-missing");
    if (object.size !== manifest.gzipBytes) {
      await object.body.cancel();
      throw new Error("worker-catalog-size-mismatch");
    }
    const blob = await readResponseBytesWithinLimitWithSignal(new Response(object.body), manifest.gzipBytes, signal);
    if (blob.length !== manifest.gzipBytes || createHash("sha256").update(blob).digest("hex") !== manifest.gzipSha256) {
      throw new Error("worker-catalog-gzip-hash-mismatch");
    }
    // fflate truncates to the supplied output. Reserve an extra byte so even
    // a forged ISIZE cannot hide overflow. No review JSON is parsed here.
    const output = new Uint8Array(maximum + 1);
    const hash = createHash("sha256");
    for (const [bytes, offset, size] of spans) {
      const member = blob.subarray(offset, offset + size);
      const raw = gunzipSync(member, { out: output.subarray(0, bytes + 1) });
      if (raw.length !== bytes || raw[bytes - 1] !== 10) throw new Error("worker-catalog-inflate-length-mismatch");
      hash.update(raw);
    }
    if (hash.digest("hex") !== manifest.rawSha256) throw new Error("worker-catalog-raw-hash-mismatch");
    verified = blob;
  }
  return { getter, load };
}

// The catalog builder validates the metadata. Bind the packed base record to its manifest row.
function hasPackedIdentity(value: unknown, id: string): value is StablecoinMeta {
  return isRecord(value) && value.id === id;
}

/** Decode base records while preserving lazy, non-caching evidence getters. */
export function decodeWorkerStablecoinCatalog(asset: unknown) {
  const header = WorkerCatalogHeader.safeParse(asset);
  if (!header.success || !asset || typeof asset !== "object" || !("coins" in asset)
    || !Array.isArray(asset.coins) || !asset.coins.length) {
    throw new Error("Invalid packed stablecoin catalog manifest");
  }
  const { maxUncompressedBytes, extensions } = header.data;
  const spans: WorkerCatalogSpan[] = [];
  const cache = extensionCache(extensions, spans, maxUncompressedBytes);
  let gzipBytes = 0;
  let rawBytes = 0;
  const output = new Uint8Array(maxUncompressedBytes);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  const ids = new Set<string>();
  // JSON.parse does not share repeated source text across independently inflated
  // records. Intern immutable strings only; never alias mutable evidence objects.
  // This table dies after initialization, leaving only strings the catalog uses.
  const strings = new Map<string, string>();
  function internStrings(value: unknown): void {
    if (value === null || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      const field = record[key];
      if (typeof field === "string") {
        const existing = strings.get(field);
        if (existing !== undefined) record[key] = existing;
        else strings.set(field, field);
      } else internStrings(field);
    }
  }
  const coins = asset.coins.map((coin) => {
    if (!Array.isArray(coin) || (coin.length !== 3 && coin.length !== 4)) throw new Error("Invalid packed stablecoin record");
    const [id, bytes, payload, packedEvidence] = coin as unknown[];
    if (typeof id !== "string" || !id || ids.has(id)) throw new Error(`Invalid packed stablecoin record: ${id}`);
    const compressed = unpackBytes(bytes, payload, output.length, id);
    const inflated = gunzipSync(compressed, { out: output.subarray(0, bytes as number) });
    const record: unknown = JSON.parse(decoder.decode(inflated));
    if (!hasPackedIdentity(record, id)) throw new Error(`Packed stablecoin identity mismatch: ${id}`);
    internStrings(record);
    if (packedEvidence !== undefined) {
      if (packedEvidence === null || typeof packedEvidence !== "object" || Array.isArray(packedEvidence)) {
        throw new Error(`Invalid packed stablecoin evidence: ${id}`);
      }
      for (const [field, packed] of Object.entries(packedEvidence)) {
        const name = WorkerCatalogField.safeParse(field);
        if (!name.success || record[name.data] !== null) throw new Error(`Invalid packed stablecoin evidence: ${id}`);
        const parsed = WorkerCatalogSpan.safeParse(packed);
        if (!parsed.success) throw new Error(`Invalid packed stablecoin span: ${id}`);
        const span = parsed.data;
        const [length, offset, size] = span;
        if (length > output.length || offset !== gzipBytes || size > extensions.gzipBytes - offset) {
          throw new Error(`Invalid packed stablecoin span: ${id}`);
        }
        spans.push(span);
        gzipBytes += size;
        rawBytes += length;
        Object.defineProperty(record, field, { enumerable: true, configurable: true, get: cache.getter(span) });
      }
    }
    ids.add(id);
    return record;
  });
  if (gzipBytes !== extensions.gzipBytes || rawBytes !== extensions.rawBytes) {
    throw new Error("worker-catalog-span-coverage-mismatch");
  }
  return { coins, load: cache.load };
}

const catalog = decodeWorkerStablecoinCatalog(JSON.parse(packedAssetText));
export const loadWorkerCatalogExtensions = catalog.load;
export default catalog.coins;
