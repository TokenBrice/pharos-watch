import { readJsonResponse } from "../../test-helpers/__shared/auth";
import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type { SafetyScorePublicationIdentity } from "@shared/types/safety-score-publication";
import { mockD1 } from "@shared/test-utils/mock-d1";
import {
  makeWorkerReportCardsV9Response,
  makeWorkerV9Card,
} from "../../test-helpers/report-cards-v9";
import {
  PUBLIC_SNAPSHOT_ARCHIVE_GET_TIMEOUT_MS,
  buildPublicSnapshotArchiveManifest,
  publicSnapshotArchiveObjectKey,
} from "@shared/lib/public-snapshot-archive";
import { scopeResponseEtag } from "../../lib/api-response";
import { handleSnapshotCoin, handleSnapshotDay, handleSnapshotsIndex } from "../snapshot";

const ISO_DATE = "2026-05-16";
const V8_SAFETY_SCORE_IDENTITY = ({
  model: "v8" as const,
  schemaVersion: 1 as const,
  evaluationBuildDigest: "38477f3ae65a8e0a553b4e9648dd3f8c808c18b1af63e9901bd324b995daafea",
  methodologyVersion: "7.25",
  baseInputGenerationId: `report-cards-input:v1:${"a".repeat(64)}`,
  publicationGenerationId: "report-cards:7.25:1779105600",
});

const SAMPLE_ENVELOPE = {
  snapshotDate: ISO_DATE,
  generatedAt: 1779105600,
  methodologyVersions: {
    pegScore: "7.25",
    dews: "6.0",
    liquidityScore: "1.0",
    psi: "3.3",
    reportCard: "7.25",
    chainHealth: "1.2",
    redemptionBackstop: "1.0",
    pricingPipeline: "1.0",
    yieldMethodology: "1.0",
  },
  safetyScoreIdentity: V8_SAFETY_SCORE_IDENTITY,
  stablecoins: [
    {
      id: "usdc-circle",
      symbol: "USDC",
      name: "USD Coin",
      price: 1.0,
      pegType: "peggedUSD",
      circulating: { peggedUSD: 50_000_000_000 },
    },
    {
      id: "usdt-tether",
      symbol: "USDT",
      name: "Tether",
      price: 1.0,
      pegType: "peggedUSD",
      circulating: { peggedUSD: 110_000_000_000 },
    },
  ],
  reportCards: {
    methodologyVersion: "7.25",
    scores: {
      "usdc-circle": { score: 92.4, grade: "A-" },
    },
    updatedAt: 1779105600,
    safetyScoreIdentity: V8_SAFETY_SCORE_IDENTITY,
    publicationGenerationId: V8_SAFETY_SCORE_IDENTITY.publicationGenerationId,
    completeness: {
      generationId: V8_SAFETY_SCORE_IDENTITY.publicationGenerationId,
      methodologyVersion: "7.25",
      expectedCount: 2,
      scoredCount: 1,
      notRatedCount: 1,
      notRatedIds: ["usdt-tether"],
    },
  },
  psi: {
    computedAt: 1779062400,
    score: 87.4,
    band: "STEADY",
    components: { severity: 5, breadth: 2, stressBreadth: 1, trend: 0.5 },
    methodologyVersion: "3.3",
  },
  dews: [
    {
      stablecoinId: "usdc-circle",
      computedAt: 1779105000,
      score: 18,
      band: "CALM",
      signals: { delta: 0.04 },
    },
  ],
  liquidity: [
    {
      stablecoinId: "usdc-circle",
      totalTvlUsd: 1_500_000_000,
      totalVolume24hUsd: 800_000_000,
      poolCount: 124,
      liquidityScore: 9.2,
      durabilityScore: 8.6,
      coverageClass: "deep",
      updatedAt: 1779105600,
    },
  ],
};

const V9_SAFETY_SCORE_IDENTITY = {
  model: "v9",
  schemaVersion: 1,
  methodologyVersion: "9.0",
  policyId: "v9-policy-2026-05",
  policyDigest: "b".repeat(64),
  evaluationBuildDigest: "c".repeat(64),
  baseInputGenerationId: `report-cards-input:v1:${"d".repeat(64)}`,
  publicationGenerationId: "safety-score-v9:9.0:1779105600",
} satisfies SafetyScorePublicationIdentity;

type SnapshotEnvelope = Omit<typeof SAMPLE_ENVELOPE, "safetyScoreIdentity" | "reportCards"> & {
  safetyScoreIdentity?: SafetyScorePublicationIdentity;
  reportCards: unknown;
};

async function gzipText(value: string): Promise<Uint8Array> {
  const stream = new Response(new TextEncoder().encode(value)).body!.pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function buildSnapshotRow(
  envelope: SnapshotEnvelope = SAMPLE_ENVELOPE,
  options: { includeMetadataIdentity?: boolean } = {},
) {
  const jsonText = JSON.stringify(envelope);
  return {
    snapshot_date: envelope.snapshotDate,
    payload_gz: await gzipText(jsonText),
    methodology_versions: JSON.stringify({
      ...envelope.methodologyVersions,
      ...(options.includeMetadataIdentity === false
        ? {}
        : { safetyScoreIdentity: envelope.safetyScoreIdentity }),
    }),
    content_hash: "abc123def456abc123def456abc123def456abc123def456abc123def456abc1",
    byte_size: new TextEncoder().encode(jsonText).byteLength,
    created_at: 1779105600,
  };
}

const snapshotRowDb = (row: Record<string, unknown> | null | undefined) => mockD1([{ match: "FROM public_snapshots", rows: [], first: row }]);

describe("handleSnapshotsIndex", () => {
  it("returns parsed entries sorted by snapshot_date desc", async () => {
    const db = mockD1([
      {
        match: "FROM public_snapshots",
        rows: [
          {
            snapshot_date: "2026-05-16",
            methodology_versions: JSON.stringify({ pegScore: "7.25" }),
            content_hash: "hash1",
            byte_size: 12345,
            created_at: 1779105600,
          },
          {
            snapshot_date: "2026-05-15",
            methodology_versions: JSON.stringify({ pegScore: "7.25" }),
            content_hash: "hash2",
            byte_size: 12000,
            created_at: 1779019200,
          },
        ],
      },
    ]);
    const res = await handleSnapshotsIndex(db);
    const body = (await readJsonResponse(res, 200)) as {
      snapshots: {
        snapshotDate: string;
        contentHash: string;
        methodologyVersions: { pegScore: string };
        safetyScoreIdentity: { model: string } | null;
      }[];
    };
    expect(body.snapshots).toHaveLength(2);
    expect(body.snapshots[0]?.snapshotDate).toBe("2026-05-16");
    expect(body.snapshots[0]?.contentHash).toBe("hash1");
    expect(body.snapshots[0]?.methodologyVersions.pegScore).toBe("7.25");
    expect(body.snapshots[0]?.safetyScoreIdentity).toBeNull();
  });

  it("paginates the archive with a descending date cursor", async () => {
    const db = mockD1([{
      match: "FROM public_snapshots",
      rows: [
        {
          snapshot_date: "2026-05-15",
          methodology_versions: "{}",
          content_hash: "hash2",
          byte_size: 12000,
          created_at: 1779019200,
        },
        {
          snapshot_date: "2026-05-14",
          methodology_versions: "{}",
          content_hash: "hash3",
          byte_size: 11000,
          created_at: 1778932800,
        },
      ],
    }]);

    const response = await handleSnapshotsIndex(
      db,
      new URL("https://api.pharos.watch/api/snapshots/index?cursor=2026-05-16&limit=1"),
    );
    const body = await readJsonResponse(response, 200) as {
      snapshots: Array<{ snapshotDate: string }>;
      pagination: { limit: number; hasMore: boolean; nextCursor: string | null };
    };

    expect(body).toMatchObject({
      snapshots: [{ snapshotDate: "2026-05-15" }],
      pagination: { limit: 1, hasMore: true, nextCursor: "2026-05-15" },
    });
    expect(db.getHistory()[0]).toMatchObject({
      binds: ["2026-05-16", 2],
    });
  });

  it("preserves a valid V9 identity in snapshot index and coin responses", async () => {
    const cards = [
      makeWorkerV9Card({ id: "usdc-circle", score: 92, grade: "A+" }),
      makeWorkerV9Card({ id: "usdt-tether", score: 81, grade: "A-" }),
    ];
    const row = await buildSnapshotRow({
      ...SAMPLE_ENVELOPE,
      methodologyVersions: {
        ...SAMPLE_ENVELOPE.methodologyVersions,
        reportCard: V9_SAFETY_SCORE_IDENTITY.methodologyVersion,
      },
      safetyScoreIdentity: V9_SAFETY_SCORE_IDENTITY,
      reportCards: makeWorkerReportCardsV9Response({
        lifecycle: "active",
        safetyScoreIdentity: V9_SAFETY_SCORE_IDENTITY,
        asOfSec: 1779105500,
        updatedAt: 1779105600,
        cards,
      }),
    });
    const indexDb = mockD1([{ match: "FROM public_snapshots", rows: [row] }]);

    const indexResponse = await handleSnapshotsIndex(indexDb);
    const indexBody = (await indexResponse.json()) as {
      snapshots: Array<{ safetyScoreIdentity: unknown }>;
    };

    expect(indexBody.snapshots[0]?.safetyScoreIdentity).toEqual(V9_SAFETY_SCORE_IDENTITY);

    const coinDb = snapshotRowDb(row);
    const coinResponse = await handleSnapshotCoin(coinDb, ISO_DATE, "usdc-circle");
    const coinBody = (await coinResponse.json()) as { safetyScoreIdentity: unknown };

    expect(coinBody.safetyScoreIdentity).toEqual(V9_SAFETY_SCORE_IDENTITY);
  });

  it.each(["2026-07-13", "2026-07-14", "2026-07-15"])(
    "keeps the %s partial-identity transition readable without claiming a verified identity",
    async (transitionDate) => {
      const {
        safetyScoreIdentity: _omittedIdentity,
        ...transitionalEnvelope
      } = {
        ...SAMPLE_ENVELOPE,
        snapshotDate: transitionDate,
      };
      const row = await buildSnapshotRow(transitionalEnvelope, {
        includeMetadataIdentity: false,
      });
      const db = snapshotRowDb(row);

      const response = await handleSnapshotCoin(db, transitionDate, "usdc-circle");
      const body = (await readJsonResponse(response, 200)) as {
        safetyScoreIdentity: unknown;
        scores: { reportCard: { grade: string } | null };
      };
      expect(body.safetyScoreIdentity).toBeNull();
      expect(body.scores.reportCard?.grade).toBe("A-");
    },
  );
});

describe("handleSnapshotDay", () => {
  it.each([
    ["9.14", null, false, 200],
    ["9.14", "a".repeat(64), false, 200],
    ["9.14", "invalid", false, 500],
    ["9.14", null, true, 500],
    ["9.15", null, false, 500],
  ] as const)("validates historical digest at %s (%s, extra=%s)", async (version, digest, extra, status) => {
    const identity = { ...V9_SAFETY_SCORE_IDENTITY, methodologyVersion: version };
    const response = makeWorkerReportCardsV9Response({
      lifecycle: "active", safetyScoreIdentity: identity,
      asOfSec: 1779105500, updatedAt: 1779105600,
      cards: [makeWorkerV9Card({ id: "usdc-circle", score: 92, grade: "A+" })],
    });
    const envelope = {
      ...SAMPLE_ENVELOPE,
      methodologyVersions: { ...SAMPLE_ENVELOPE.methodologyVersions, reportCard: version },
      safetyScoreIdentity: identity,
      reportCards: { ...response, cards: response.cards.map((card) => ({
        ...card, stressStateDigest: digest, ...(extra ? { unexpectedField: true } : {}),
      })) },
    };
    const row = await buildSnapshotRow(envelope);
    const db = () => snapshotRowDb(row);
    const day = await handleSnapshotDay(db(), ISO_DATE);
    expect(day.status).toBe(status);
    const coin = await handleSnapshotCoin(db(), ISO_DATE, "usdc-circle");
    expect(coin.status).toBe(status);
    if (status === 200) {
      expect(await day.text()).toBe(JSON.stringify(envelope));
      expect(day.headers.get("etag")).toBe(`"${row.content_hash}"`);
      expect(JSON.stringify(await coin.json())).toContain('"stressStateDigest":' + JSON.stringify(digest));
    }
  });

  it("returns 400 for malformed date", async () => {
    const db = mockD1();
    const res = await handleSnapshotDay(db, "not-a-date");
    expect(res.status).toBe(400);
  });

  it("returns 404 when no row exists for the date", async () => {
    const db = mockD1([{ match: "FROM public_snapshots", rows: [], first: null }]);
    const res = await handleSnapshotDay(db, ISO_DATE);
    expect(res.status).toBe(404);
  });

  it.each([false, true])("revalidates scoped tags before inflation (coin=%s)", async (coin) => {
    const row = await buildSnapshotRow();
    const representationUrl = "https://x/api/snapshot/example";
    const read = (request: Request, payload_gz = row.payload_gz) => {
      const db = snapshotRowDb({ ...row, payload_gz }), ctx = { request, representationUrl };
      return coin ? handleSnapshotCoin(db, ISO_DATE, "usdc-circle", ctx) : handleSnapshotDay(db, ISO_DATE, ctx);
    };
    const first = scopeResponseEtag(await read(new Request(representationUrl)), representationUrl, true);
    const tag = first.headers.get("ETag")!;
    const request = new Request(representationUrl, { headers: { "If-None-Match": `"other", ${tag.slice(2)}` } });
    const response = await read(request, row.payload_gz.slice(0, 2));
    expect([response.status, response.headers.get("ETag"), response.body]).toEqual([304, tag, null]);
  });

  it("returns the decompressed JSON envelope with the immutable cache header", async () => {
    const row = await buildSnapshotRow();
    const db = snapshotRowDb(row);
    const res = await handleSnapshotDay(db, ISO_DATE);
    expect(res.headers.get("cache-control")).toBe(
      "public, s-maxage=31536000, max-age=31536000, immutable",
    );
    const body = (await readJsonResponse(res, 200)) as { snapshotDate: string; stablecoins: { id: string }[] };
    expect(body.snapshotDate).toBe(ISO_DATE);
    expect(body.stablecoins.map((c) => c.id).sort()).toEqual(["usdc-circle", "usdt-tether"]);
    expect(res.headers.get("etag")).toBe(`"${row.content_hash}"`);
  });

  it("serves a valid v2 envelope without rewriting its payload", async () => {
    const envelope = {
      ...SAMPLE_ENVELOPE,
      version: 2 as const,
      fxFallbackRates: null,
      stablecoins: SAMPLE_ENVELOPE.stablecoins.map((coin) => ({
        ...coin,
        pegMechanism: "fiat-backed",
        chains: ["Ethereum"],
      })),
    };
    const row = await buildSnapshotRow(envelope);
    const db = snapshotRowDb(row);

    const response = await handleSnapshotDay(db, ISO_DATE);

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe(JSON.stringify(envelope));
  });

  it("rejects a malformed versioned envelope through the corrupt-payload path", async () => {
    const row = await buildSnapshotRow({
      ...SAMPLE_ENVELOPE,
      version: 2,
      generatedAt: "not-a-timestamp",
    } as unknown as SnapshotEnvelope);
    const db = snapshotRowDb(row);

    const response = await handleSnapshotDay(db, ISO_DATE);

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      error: "Snapshot payload corrupted",
    });
  });

  it("rejects an identified snapshot whose completeness does not match its cards", async () => {
    const row = await buildSnapshotRow({
      ...SAMPLE_ENVELOPE,
      reportCards: {
        ...SAMPLE_ENVELOPE.reportCards,
        completeness: {
          ...SAMPLE_ENVELOPE.reportCards.completeness,
          scoredCount: 2,
          notRatedCount: 0,
          notRatedIds: [],
        },
      },
    });
    const db = snapshotRowDb(row);

    const response = await handleSnapshotDay(db, ISO_DATE);
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      error: "Snapshot safety identity corrupted",
    });
  });

  it("rejects an identified snapshot whose embedded card identity diverges", async () => {
    const row = await buildSnapshotRow({
      ...SAMPLE_ENVELOPE,
      reportCards: {
        ...SAMPLE_ENVELOPE.reportCards,
        safetyScoreIdentity: {
          ...V8_SAFETY_SCORE_IDENTITY,
          publicationGenerationId: "report-cards:7.25:other",
        },
      },
    });
    const db = snapshotRowDb(row);

    const response = await handleSnapshotDay(db, ISO_DATE);
    expect(response.status).toBe(500);
  });

  it("rejects an identity-less snapshot after the bounded transition window", async () => {
    const snapshotDate = "2026-07-16";
    const {
      safetyScoreIdentity: _outerIdentity,
      ...identityLessEnvelope
    } = {
      ...SAMPLE_ENVELOPE,
      snapshotDate,
      reportCards: {
        scores: SAMPLE_ENVELOPE.reportCards.scores,
        updatedAt: SAMPLE_ENVELOPE.reportCards.updatedAt,
      },
    };
    const row = await buildSnapshotRow(identityLessEnvelope, {
      includeMetadataIdentity: false,
    });
    const db = snapshotRowDb(row);

    const response = await handleSnapshotDay(db, snapshotDate);
    expect(response.status).toBe(500);
  });

  it("rejects a V9 snapshot whose completeness diverges from its native cards", async () => {
    const cards = [
      makeWorkerV9Card({ id: "usdc-circle" }),
      makeWorkerV9Card({ id: "usdt-tether" }),
    ];
    const validV9 = makeWorkerReportCardsV9Response({
      lifecycle: "active",
      safetyScoreIdentity: V9_SAFETY_SCORE_IDENTITY,
      asOfSec: 1779105500,
      updatedAt: 1779105600,
      cards,
    });
    const row = await buildSnapshotRow({
      ...SAMPLE_ENVELOPE,
      methodologyVersions: {
        ...SAMPLE_ENVELOPE.methodologyVersions,
        reportCard: V9_SAFETY_SCORE_IDENTITY.methodologyVersion,
      },
      safetyScoreIdentity: V9_SAFETY_SCORE_IDENTITY,
      reportCards: {
        ...validV9,
        completeness: {
          ...validV9.completeness,
          expectedCount: 3,
        },
      },
    });
    const db = snapshotRowDb(row);

    const response = await handleSnapshotDay(db, ISO_DATE);
    expect(response.status).toBe(500);
  });
});

describe("handleSnapshotCoin", () => {
  it("returns 404 when the snapshot exists but the coin is absent", async () => {
    const row = await buildSnapshotRow();
    const db = snapshotRowDb(row);
    const res = await handleSnapshotCoin(db, ISO_DATE, "nonexistent-coin");
    expect(res.status).toBe(404);
  });

  it("projects a single coin out of the snapshot with attached scores", async () => {
    const row = await buildSnapshotRow();
    const db = snapshotRowDb(row);
    const res = await handleSnapshotCoin(db, ISO_DATE, "usdc-circle");
    expect(res.headers.get("cache-control")).toBe(
      "public, s-maxage=31536000, max-age=31536000, immutable",
    );
    const body = (await readJsonResponse(res, 200)) as {
      snapshotDate: string;
      stablecoinId: string;
      methodologyVersions: { pegScore: string };
      safetyScoreIdentity: { model: string } | null;
      stablecoin: { id: string; symbol: string };
      scores: {
        reportCard: { score: number; grade: string } | null;
        psi: { score: number; band: string } | null;
        dews: { stablecoinId: string; score: number } | null;
        liquidity: { stablecoinId: string; liquidityScore: number } | null;
      };
    };
    expect(body.snapshotDate).toBe(ISO_DATE);
    expect(body.stablecoinId).toBe("usdc-circle");
    expect(body.stablecoin.id).toBe("usdc-circle");
    expect(body.methodologyVersions.pegScore).toBe("7.25");
    expect(body.safetyScoreIdentity).toMatchObject({ model: "v8" });
    expect(body.scores.reportCard?.grade).toBe("A-");
    expect(body.scores.psi?.score).toBe(87.4);
    expect(body.scores.dews?.stablecoinId).toBe("usdc-circle");
    expect(body.scores.liquidity?.liquidityScore).toBe(9.2);
  });

  it("returns null score fields for a coin without per-coin score rows in the envelope", async () => {
    const row = await buildSnapshotRow();
    const db = snapshotRowDb(row);
    const res = await handleSnapshotCoin(db, ISO_DATE, "usdt-tether");
    const body = (await readJsonResponse(res, 200)) as {
      stablecoinId: string;
      scores: {
        reportCard: unknown;
        dews: unknown;
        liquidity: unknown;
      };
    };
    expect(body.stablecoinId).toBe("usdt-tether");
    expect(body.scores.reportCard).toBeNull();
    expect(body.scores.dews).toBeNull();
    expect(body.scores.liquidity).toBeNull();
  });
});

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

async function archiveFixture() {
  const inline = await buildSnapshotRow();
  const contentHash = sha256(JSON.stringify(SAMPLE_ENVELOPE));
  inline.content_hash = contentHash;
  const gz = Buffer.from(inline.payload_gz);
  const compressedSha256 = sha256(gz);
  const base = {
    snapshot_date: ISO_DATE,
    methodology_versions: inline.methodology_versions,
    content_hash: contentHash,
    byte_size: inline.byte_size,
    created_at: inline.created_at,
    compressed_sha256: compressedSha256,
    compressed_byte_size: gz.length,
    object_key: publicSnapshotArchiveObjectKey(compressedSha256),
  };
  const { manifestJson } = buildPublicSnapshotArchiveManifest(base);
  return {
    inline,
    gz,
    objectKey: base.object_key,
    archive: {
      source: "archive",
      ...base,
      manifest_sha256: sha256(manifestJson),
    },
  };
}

const archiveDb = (archive: Record<string, unknown>, inline?: Record<string, unknown>) => mockD1([
  { match: "pharos:snapshot:read-row", rows: [archive], first: archive },
  {
    match: "pharos:snapshot:read-inline-fallback",
    rows: inline ? [inline] : [],
    first: inline,
  },
]);

function archiveBucket(objectKey: string, bytes: Buffer) {
  return {
    get: async (key: string) => key === objectKey
      ? { size: bytes.length, body: new Response(bytes).body }
      : null,
  } as unknown as R2Bucket;
}

describe("public snapshot archive reader", () => {
  it("serves verified archive bytes and falls back to verified inline copy", async () => {
    const { inline, archive, gz, objectKey } = await archiveFixture();
    const day = await handleSnapshotDay(archiveDb(archive), ISO_DATE, undefined, archiveBucket(objectKey, gz));
    expect([day.status, day.headers.get("etag"), await day.text()])
      .toEqual([200, `"${inline.content_hash}"`, JSON.stringify(SAMPLE_ENVELOPE)]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fallback = await handleSnapshotDay(
      archiveDb(archive, inline),
      ISO_DATE,
      undefined,
      { get: async () => null } as unknown as R2Bucket,
    );
    expect([fallback.status, fallback.headers.get("etag")]).toEqual([200, `"${inline.content_hash}"`]);
    expect(warn.mock.calls.map((call) => JSON.parse(String(call[0])))
      .find((entry) => entry.event === "public_snapshot_archive_fallback"))
      .toMatchObject({ metadata: { reason: "snapshot-archive-missing", fallback: "inline" } });
    warn.mockRestore();
  });

  it("fails closed no-store for missing, corrupt and transient archive errors", async () => {
    const { archive, gz, objectKey } = await archiveFixture();
    const missing = await handleSnapshotDay(archiveDb(archive), ISO_DATE);
    expect([missing.status, missing.headers.get("cache-control"), await missing.json()])
      .toEqual([503, "no-store", { error: "Snapshot archive unavailable", reason: "snapshot-archive-missing" }]);
    const corrupt = await handleSnapshotDay(
      archiveDb(archive),
      ISO_DATE,
      undefined,
      archiveBucket(objectKey, Buffer.alloc(gz.length)),
    );
    expect([
      corrupt.status,
      corrupt.headers.get("cache-control"),
      ((await corrupt.json()) as { reason: string }).reason,
    ]).toEqual([503, "no-store", "snapshot-archive-integrity"]);
    const transient = await handleSnapshotDay(
      archiveDb(archive),
      ISO_DATE,
      undefined,
      { get: async () => { throw new Error("R2 unavailable"); } } as unknown as R2Bucket,
    );
    expect([transient.status, ((await transient.json()) as { reason: string }).reason])
      .toEqual([503, "snapshot-archive-missing"]);
  });

  it("returns 503 snapshot-archive-timeout and cancels a hanging reader", async () => {
    const { archive, gz, objectKey } = await archiveFixture();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise(() => {});
      },
      cancel() {
        cancelled = true;
      },
    });
    const hanging = {
      get: async (key: string) => key === objectKey ? { size: gz.length, body } : null,
    } as unknown as R2Bucket;
    vi.useFakeTimers();
    try {
      const pending = handleSnapshotDay(archiveDb(archive), ISO_DATE, undefined, hanging);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(PUBLIC_SNAPSHOT_ARCHIVE_GET_TIMEOUT_MS);
      const response = await pending;
      expect([response.status, response.headers.get("cache-control")]).toEqual([503, "no-store"]);
      await expect(response.json()).resolves.toMatchObject({ reason: "snapshot-archive-timeout" });
      expect(cancelled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("unions archive metadata into the snapshot index query", async () => {
    const db = mockD1([{ match: "FROM public_snapshots", rows: [] }]);
    await handleSnapshotsIndex(db);
    const sql = db.getHistory()[0]?.sql ?? "";
    expect(sql).toContain("public_snapshot_archive");
    expect(sql).toContain("UNION");
  });
});
