import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildWorkerCatalogArtifacts as pack } from "../../../../scripts/build-data/generate-worker-stablecoin-catalog";
import { createHash } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as canonicalRegistry from "@shared/lib/stablecoins/registry";
import { WorkerCatalogField } from "@shared/types/worker-catalog";
import { ReviewEvidenceBuilder } from "@shared/lib/safety-score-v9/review-evidence";
import decodedAsset, { decodeWorkerStablecoinCatalog as decode, loadWorkerCatalogExtensions } from "../full-stablecoin-catalog";

const sourceAsset = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../../../../shared/data/stablecoins/coins.generated.json"), "utf8"),
) as Array<{ id: string }>;

function archive(blob: Uint8Array) {
  const get = vi.fn(async () => ({ size: blob.length, body: new Response(Uint8Array.from(blob)).body! }));
  return { SAFETY_CAPTURE_ARCHIVE: { get } };
}

const base = pack([{ id: "fixture" }]).catalog;

beforeAll(() => loadWorkerCatalogExtensions(archive(readFileSync("worker/.generated/catalog.jsonl.gz"))));

afterEach(() => {
  vi.doUnmock("#pharos-full-catalog");
  vi.doUnmock("../full-stablecoin-catalog");
  vi.resetModules();
});

describe("Worker full stablecoin catalog", () => {
  it("keeps the private fetch path independent of the catalog", async () => {
    vi.resetModules();
    const fail = () => { throw new Error("unexpected catalog import"); };
    vi.doMock("#pharos-full-catalog", fail);
    vi.doMock("../full-stablecoin-catalog", fail);
    const { default: worker } = await import("../../index.heavy");
    const response = await worker.fetch(new Request("https://local/"), {} as Parameters<typeof worker.fetch>[1]);
    expect(response.status).toBe(401);
  });

  it("preserves every complete source record, its order, and its evidence hash", () => {
    expect(decodedAsset.map((coin) => coin.id)).toEqual(sourceAsset.map((coin) => coin.id));
    // Per-record digests include key order, so they subsume the deep equality.
    const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
    expect(decodedAsset.map(digest)).toEqual(sourceAsset.map(digest));
  });

  it("keeps all packed reviewed domains non-caching across the full cohort", () => {
    for (const coin of decodedAsset) {
      for (const field of WorkerCatalogField.options) {
        const first = coin[field];
        if (first == null) continue;
        expect(Object.getOwnPropertyDescriptor(coin, field)?.get).toBeTypeOf("function");
        expect(coin[field]).toEqual(first);
        expect(coin[field]).not.toBe(first);
      }
    }
  });

  it("keeps repeated evidence strings lossless without aliasing mutable records", () => {
    const text = "Repeated evidence ".repeat(100);
    const { coins: decoded } = decode(pack(["one", "two"].map((id) => ({ id, evidence: { text } }))).catalog);
    expect(decoded).toEqual([{ id: "one", evidence: { text } }, { id: "two", evidence: { text } }]);
    expect(decoded[0]).not.toBe(decoded[1]);
  });

  it("keeps reviews lazy and lossless through repeated reads, serialization and evidence hashing", async () => {
    const records = [{ id: "fixture", blacklistabilityReview: {
      reviewedStatus: false, sources: [
        { label: "Source", url: "https://example.com" },
        { label: "Pinned contract", url: "https://example.com/block/123" },
      ],
      evidence: "Pinned Unicode evidence \u20ac ".repeat(100), reviewedAt: "2026-10-01", reviewer: "reviewer",
    } }];
    const { catalog: packed, blob } = pack(records);
    const { coins: decoded, load } = decode(packed);
    await load(archive(blob));
    // Review getters own compressed bytes independently of the transport.
    packed.coins.length = 0;
    const review = decoded[0].blacklistabilityReview!;
    const getter = Object.getOwnPropertyDescriptor(decoded[0], "blacklistabilityReview")?.get;
    expect(getter).toBeTypeOf("function");
    expect(review.evidence).toBe(records[0].blacklistabilityReview.evidence);
    expect(decoded[0].blacklistabilityReview).toEqual(review);
    expect(decoded[0].blacklistabilityReview).not.toBe(review);
    expect(Object.getOwnPropertyDescriptor(decoded[0], "blacklistabilityReview")?.get).toBe(getter);
    expect(JSON.stringify(decoded)).toBe(JSON.stringify(records));
    expect(decoded).toEqual(records);
    const buildEvidence = (payload: typeof review) => {
      const builder = new ReviewEvidenceBuilder("fixture", Date.parse("2026-10-19") / 1_000);
      builder.add({
        componentKeys: ["access:freeze"], sourceId: "stablecoin-meta.blacklistability-review",
        reviewedAt: payload.reviewedAt, sources: payload.sources, payload,
      });
      return builder.finish();
    };
    expect(buildEvidence(review)).toEqual(buildEvidence(records[0].blacklistabilityReview));
  });

  it("preserves lazy evidence getters when stripping a suspended feed", async () => {
    const record = {
      id: "fixture", blacklistabilityReview: { evidence: "complete reviewed evidence" },
      liveReservesConfig: { suspended: true },
    };
    const { catalog: packed, blob } = pack([record]);
    const { coins: [source], load } = decode(packed);
    await load(archive(blob));
    const readReview = vi.fn(Object.getOwnPropertyDescriptor(source, "blacklistabilityReview")!.get!);
    Object.defineProperty(source, "blacklistabilityReview", { enumerable: true, configurable: true, get: readReview });
    const normalized = canonicalRegistry.withoutSuspendedLiveReserves(source);
    expect(normalized === source).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(normalized, "liveReservesConfig")).toBe(false);
    expect(source.liveReservesConfig?.suspended).toBe(true);
    expect(readReview).not.toHaveBeenCalled();
    expect(Object.getOwnPropertyDescriptor(normalized, "blacklistabilityReview")?.get).toBe(readReview);
    expect(normalized.blacklistabilityReview).toEqual(source.blacklistabilityReview);
  });

  it("rejects malformed or unbounded lazy evidence before publishing records", () => {
    const { catalog: packed } = pack([{ id: "fixture", blacklistabilityReview: { evidence: "review" } }]);
    const row = packed.coins[0];
    for (const span of [[1, 1, 20], [packed.maxUncompressedBytes + 1, 0, 20], [1, 0, 1]]) {
      expect(() => decode({ ...packed, coins: [[...row.slice(0, 3), { blacklistabilityReview: span }]] })).toThrow("span");
    }
    expect(() => decode({ ...packed, coins: [[...row.slice(0, 3), []]] })).toThrow("evidence");
  });

  it("admits only the pinned generation, retries failures and caches verified bytes", async () => {
    const record = { id: "fixture", blacklistabilityReview: { evidence: "review" } };
    const { catalog: packed, blob } = pack([record]);
    const { coins, load } = decode(packed);
    const read = () => coins[0].blacklistabilityReview;
    expect(read).toThrow("not-loaded");
    await expect(load({ SAFETY_CAPTURE_ARCHIVE: { get: async () => null } })).rejects.toThrow("object-missing");
    await expect(load(archive(new Uint8Array(blob.length + 1)))).rejects.toThrow("size-mismatch");
    await expect(load(archive(new Uint8Array(blob.length)))).rejects.toThrow("gzip-hash-mismatch");
    expect(read).toThrow("not-loaded");
    const env = archive(blob);
    await load(env);
    await load(env);
    expect(env.SAFETY_CAPTURE_ARCHIVE.get).toHaveBeenCalledExactlyOnceWith(packed.extensions.key);
    expect(read()).toEqual(record.blacklistabilityReview);
    packed.extensions.rawSha256 = "0".repeat(64);
    await expect(decode(packed).load(env)).rejects.toThrow("raw-hash-mismatch");
    packed.extensions.rawBytes--;
    packed.coins[0][3]!.blacklistabilityReview![0]--;
    const overflow = decode(packed);
    await expect(overflow.load(env)).rejects.toThrow("inflate-length-mismatch");
    expect(() => overflow.coins[0].blacklistabilityReview).toThrow("not-loaded");
  });

  it("preserves every registry array, map and set including suspended-feed normalization", async () => {
    // Materialize once for repeated equality checks across all registry views.
    vi.doMock("#pharos-full-catalog", () => ({ default: decodedAsset.map((coin) => ({ ...coin })) }));
    vi.resetModules();
    const workerRegistry = await import("@shared/lib/stablecoins/registry");
    for (const [key, expected] of Object.entries(canonicalRegistry)) {
      if (typeof expected === "function") continue;
      expect(workerRegistry[key as keyof typeof workerRegistry], key).toEqual(expected);
    }
  });

  it("rejects empty catalogs and zero-size manifests before decoding", () => {
    for (const asset of [{ coins: [] }, { maxUncompressedBytes: 0 }, { coins: [], maxUncompressedBytes: 0 }]) {
      expect(() => decode({ ...base, ...asset })).toThrow("manifest");
    }
  });

  it("rejects identity and inflate-length mismatches before publishing a catalog", () => {
    const [[id, size, payload]] = base.coins;
    expect(() => decode({ ...base, coins: [["wrong", size, payload]] })).toThrow("identity mismatch");
    expect(() => decode({ ...base, coins: [[id, size - 1, payload]] })).toThrow("length mismatch");
    expect(() => decode({ ...base, maxUncompressedBytes: size - 1 })).toThrow("Invalid packed stablecoin record");
  });

  it("rejects invalid base64 alphabets, lengths and padding before decoding", () => {
    for (const payload of ["AAA!", "AAA_", "AAA ", "AAA\n", "AAA", "=AAA", "A===", "AA=A", "AAAA===="]) {
      expect(() => decode({
        ...base,
        maxUncompressedBytes: 1,
        coins: [["fixture", 1, payload]],
      }), payload).toThrow("Invalid packed stablecoin base64");
    }
    // Syntactically valid encodings reach the separate gzip-length check.
    for (const payload of ["", "AAAA", "AA==", "AAA="]) {
      expect(() => decode({
        ...base,
        maxUncompressedBytes: 1,
        coins: [["fixture", 1, payload]],
      }), payload).toThrow("length mismatch");
    }
  });

  it("rejects duplicate ids and unsupported manifests", () => {
    const duplicate = { ...base, coins: [...base.coins, ...base.coins] };
    expect(() => decode(duplicate)).toThrow("Invalid packed stablecoin record");
    expect(() => decode({ ...duplicate, version: 1 })).toThrow("manifest");
  });
});
