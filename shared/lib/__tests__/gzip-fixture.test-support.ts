import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

export type GzipFixtureSource = string | { readonly href: string };

export function readGzipBufferFixture(source: GzipFixtureSource): Buffer {
  return gunzipSync(readFileSync(typeof source === "string" ? source : fileURLToPath(source.href)));
}

export function readGzipTextFixture(source: GzipFixtureSource): string {
  return readGzipBufferFixture(source).toString("utf8");
}

export function readGzipJsonFixture<T>(source: GzipFixtureSource): T {
  return JSON.parse(readGzipTextFixture(source)) as T;
}

/**
 * Restore a Solana RPC `[base64, "base64"]` tuple stored on disk as
 * `[gzipBase64, "base64+gzip"]` so test readers receive the exact original
 * base64 string and `"base64"` encoding tag without mutating shared fixtures.
 */
export function restoreSolanaAccountDataTuple(
  tuple: readonly [string, string],
): [string, string] {
  if (tuple[1] === "base64+gzip") {
    return [gunzipSync(Buffer.from(tuple[0], "base64")).toString("base64"), "base64"];
  }
  return [tuple[0], tuple[1]];
}
