import { describe, expect, it } from "vitest";
import {
  gunzipBytesBounded,
  gunzipTextBounded,
  gzipCanonicalJson,
} from "../canonical-json-gzip";

function limits(maximumCompressedBytes: number, maximumUncompressedBytes: number) {
  return { label: "fixture", maximumCompressedBytes, maximumUncompressedBytes };
}

describe("bounded canonical gzip", () => {
  it("preserves compressed bytes and UTF-8 identity across streamed surrogate boundaries", async () => {
    const chunks = ['{"value":"', "a".repeat(65_535), "\ud83d", "", "\ude00", "€", '"}'];
    const options = limits(4_096, 100_000);
    const whole = await gzipCanonicalJson(chunks.join(""), options);
    const streamed = await gzipCanonicalJson(chunks, options);
    expect(streamed).toEqual(whole);
    await expect(gunzipTextBounded(streamed.compressed, options)).resolves.toBe(chunks.join(""));
  });

  it.each([NaN, Infinity, -1, 0.5])("rejects invalid uncompressed byte limit %s in either direction", async (limit) => {
    const options = limits(1_024, limit);
    const message = "uncompressed byte limit must be a non-negative integer";
    await expect(gzipCanonicalJson("{}", options)).rejects.toThrow(message);
    await expect(gunzipBytesBounded(new Uint8Array(), options)).rejects.toThrow(message);
  });

  it("bounds streamed UTF-8 bytes and rejects empty streams", async () => {
    const options = limits(1_024, 3);
    await expect(gzipCanonicalJson(["é", "é"], options)).rejects.toThrow("uncompressed byte limit");
    await expect(gzipCanonicalJson(["", ""], options)).rejects.toThrow("cannot be empty");
  });
  it("round-trips text within explicit compressed and expanded limits", async () => {
    const text = JSON.stringify({ value: "ok" });
    const compressed = await gzipCanonicalJson(text, limits(1_024, 1_024));

    await expect(gunzipTextBounded(compressed.compressed, {
      ...limits(1_024, 1_024),
      expectedUncompressedBytes: compressed.uncompressedBytes,
    })).resolves.toBe(text);
  });

  it("round-trips bytes exactly through the preallocated declared-length path", async () => {
    const text = JSON.stringify({ value: "y".repeat(200 * 1_024) });
    const compressed = await gzipCanonicalJson(text, limits(16_384, 300_000));

    const output = await gunzipBytesBounded(compressed.compressed, {
      ...limits(16_384, 300_000),
      expectedUncompressedBytes: compressed.uncompressedBytes,
    });
    expect(output.byteLength).toBe(compressed.uncompressedBytes);
    expect(new TextDecoder().decode(output)).toBe(text);
  });

  it("rejects payloads over the uncompressed limit when no length is declared", async () => {
    const text = JSON.stringify({ value: "z".repeat(64 * 1_024) });
    const compressed = await gzipCanonicalJson(text, limits(4_096, 200_000));

    await expect(gunzipTextBounded(compressed.compressed, limits(4_096, 1_024))).rejects.toThrow("exceeds the uncompressed byte limit; maximum is 1024");
  });

  it.each([
    ["rejects a declared length the payload does not fill", {
      value: "short",
      compressedLimit: 1_024, encodeLimit: 1_024, decodeLimit: 1_024,
      declaredBytes: (actual: number) => actual + 1, error: "payload length mismatch" }],
    ["rejects a declared length above the uncompressed limit before decompressing", {
      value: "ok",
      compressedLimit: 1_024, encodeLimit: 1_024, decodeLimit: 64,
      declaredBytes: () => 65, error: "exceeds the uncompressed byte limit; maximum is 64" }],
    ["stops decompression at a corrupt declared length before allocating the full payload", {
      value: "x".repeat(256 * 1_024), compressedLimit: 4_096, encodeLimit: 300_000, decodeLimit: 300_000,
      declaredBytes: () => 32, error: "exceeds its declared uncompressed byte length" }],
  ] as const)("%s", async (_title, { value, compressedLimit, encodeLimit, decodeLimit, declaredBytes, error }) => {
    const compressed = await gzipCanonicalJson(JSON.stringify({ value }), limits(compressedLimit, encodeLimit));
    await expect(gunzipTextBounded(compressed.compressed, {
      ...limits(compressedLimit, decodeLimit),
      expectedUncompressedBytes: declaredBytes(compressed.uncompressedBytes),
    })).rejects.toThrow(error);
  });
});
