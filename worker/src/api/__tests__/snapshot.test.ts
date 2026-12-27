import { makeExecutionContext, readJsonResponse } from "../../test-helpers/__shared/auth";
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
import { createWorkerEnv } from "../../test-helpers/__shared/worker-env";
import { buildRouteContext } from "../../handlers/http/context";
import { resolveRoute, route } from "../../router";
import { handleSnapshotCoin, handleSnapshotDay, handleSnapshotsIndex } from "../snapshot";
import { gzipSync } from "node:zlib";
import { makeReportCardsV9PipelineGapCard } from "@shared/test-utils/report-cards-v9";
import { countV9EvidenceObligations } from "@shared/types/safety-score-v9-public-evidence-facts";
import { HistoricalResolvedReportCardsV9ResponseSchema, HistoricalTypedReportCardsV9ResponseSchema } from "@shared/types/report-cards-v9";
import { ReportCardsV9ResponseSchema } from "@shared/types/report-cards-v9-current";
import { ReportCardsV9AcceptedResponseSchema } from "@shared/types/report-cards-v9-accepted";
import { SafetyScoreV9ResolvedCurrentCardSchema } from "@shared/types/safety-score-v9-public";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";
import type { WitnessHistoricalReportCardsV9ResponseSchema } from "@shared/types/report-cards-v9";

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

  it.each([
    ["rejects a malformed versioned envelope through the corrupt-payload path", { ...SAMPLE_ENVELOPE, version: 2, generatedAt: "not-a-timestamp" } as unknown as SnapshotEnvelope, "Snapshot payload corrupted"],
    ["rejects an identified snapshot whose completeness does not match its cards", {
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
    }, "Snapshot safety identity corrupted"],
  ] as const)("%s", async (_title, envelope, error) => {
    const row = await buildSnapshotRow(envelope);
    const db = snapshotRowDb(row);

    const response = await handleSnapshotDay(db, ISO_DATE);

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      error,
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
  it("reads a cold snapshot coin via MCP without an inline row", async () => {
    const { archive, gz, objectKey } = await archiveFixture();
    const uri = `urn:pharos:snapshot:${ISO_DATE}@usdc-circle`;
    const req = new Request("https://api.pharos.watch/api/mcp", {
      method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri } }),
    });
    const url = new URL(req.url), resolved = resolveRoute(url, req.method)!;
    const res = await route(buildRouteContext({
      request: req, url, trustedAdmin: true, execCtx: makeExecutionContext().ctx,
      env: createWorkerEnv({ DB: archiveDb(archive), PUBLIC_SNAPSHOT_ARCHIVE: archiveBucket(objectKey, gz) }),
      routeDependencies: resolved.routeMatch.dependencies,
    }), resolved);
    const { result } = await res.json() as { result: { contents: { text: string }[] } };
    expect(JSON.parse(result.contents[0].text)).toMatchObject({ snapshotDate: ISO_DATE, stablecoinId: "usdc-circle" });
  });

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

type WitnessReport = ReturnType<typeof WitnessHistoricalReportCardsV9ResponseSchema.parse>;
const historicalSnapshot = readGzipJsonFixture<{
  snapshotDate: string;
  generatedAt: number;
  methodologyVersions: { reportCard: string };
  safetyScoreIdentity: WitnessReport["safetyScoreIdentity"];
  reportCards: Omit<WitnessReport, "schemaVersion"> & { schemaVersion: number };
}>(new URL("./fixtures/snapshot-2026-10-07-v10.09.json.gz", import.meta.url));

type HistoricalSnapshotRow = {
  payload_gz: Uint8Array;
  methodology_versions: string;
  content_hash: string;
  byte_size: number;
  created_at: number;
};

// Two production cards (including their upstream closure) extracted read-only
// from 2026-10-07. Membership/counts/graph and foreign-gap indices are projected;
// identity, witnesses, summaries, route shapes and referenced gaps are retained.
function snapshotRow(envelope = structuredClone(historicalSnapshot)) {
  const payload = JSON.stringify(envelope);
  const hash = createHash("sha256").update(payload).digest("hex");
  return {
    payload,
    row: {
      snapshot_date: envelope.snapshotDate,
      payload_gz: gzipSync(payload),
      methodology_versions: JSON.stringify({
        ...envelope.methodologyVersions,
        safetyScoreIdentity: envelope.safetyScoreIdentity,
      }),
      content_hash: hash,
      byte_size: Buffer.byteLength(payload),
      created_at: envelope.generatedAt,
    },
  };
}

function database(row: HistoricalSnapshotRow) {
  return mockD1([{ match: "FROM public_snapshots", rows: [row] }]);
}

function setMethodology(envelope: typeof historicalSnapshot, version: string) {
  envelope.methodologyVersions.reportCard = version;
  envelope.safetyScoreIdentity.methodologyVersion = version;
  envelope.reportCards.safetyScoreIdentity.methodologyVersion = version;
  envelope.reportCards.methodology.version = version;
}

function recountEvidence(card: WitnessReport["cards"][number]) {
  const evidence = card.scoreTrace.evidenceResponsibility;
  for (const summary of evidence.summaries) {
    const facts = evidence.facts.filter(fact => fact[3] === summary.responsibility);
    Object.assign(summary, countV9EvidenceObligations(facts, fact => fact[2] as number | null,
      fact => fact[6] as number[], fact => fact[4] as boolean));
  }
}

/** Modeled 10.28 archive: retain recorded inline controls, add distinct fixture-only typed route IDs. */
function historicalTypedSnapshot() {
  const envelope = structuredClone(historicalSnapshot);
  setMethodology(envelope, "10.28");
  envelope.reportCards.schemaVersion = 8;
  for (const card of envelope.reportCards.cards) {
    recountEvidence(card);
    const exit = card.breakdowns!.exit;
    for (const [index, route] of [exit.primaryRoute, ...exit.alternatives].entries()) {
      if (route !== null) Object.assign(route, {
        routeId: `fixture:archive:${card.id}:route:${index}`, lane: route.routeFamily === "dex-amm" ? "dex" : "redemption",
      });
    }
  }
  return envelope;
}

/** Modeled 10.29–10.36 archive: report8 resolved cards with no open-evidence block. */
function historicalResolvedSnapshot(version = "10.30") {
  const envelope = structuredClone(historicalSnapshot);
  // Report8 archives predate both the block and the report9-only reason key.
  const { openEvidence: _liveBlock, openEvidenceUnavailableReason: _liveReason, ...report } =
    structuredClone(makeWorkerReportCardsV9Response());
  // The request handler reparses the modeled archive row.
  envelope.reportCards = {
    ...report,
    schemaVersion: 8,
    methodology: { ...report.methodology, version },
    safetyScoreIdentity: { ...report.safetyScoreIdentity, methodologyVersion: version },
  } as unknown as typeof envelope.reportCards;
  envelope.methodologyVersions.reportCard = version;
  envelope.safetyScoreIdentity = envelope.reportCards.safetyScoreIdentity;
  return envelope;
}

describe("historical snapshot recorded safety contracts", () => {
  it("serves real-shaped 10.09/report7 bytes and ETag without upgrading counts or routes", async () => {
    const { row, payload } = snapshotRow();
    expect(ReportCardsV9ResponseSchema.safeParse(historicalSnapshot.reportCards).success).toBe(false);
    const response = await handleSnapshotDay(database(row), historicalSnapshot.snapshotDate);
    expect(response.status).toBe(200);
    expect(response.headers.get("ETag")).toBe(`"${row.content_hash}"`);
    expect(await response.text()).toBe(payload);
  });

  it("serves a report9 archived snapshot byte-for-byte", async () => {
    const envelope = structuredClone(historicalSnapshot);
    const reportCards = makeWorkerReportCardsV9Response();
    Object.assign(envelope, {
      reportCards,
      safetyScoreIdentity: reportCards.safetyScoreIdentity,
    });
    envelope.methodologyVersions.reportCard = reportCards.methodology.version;
    expect(ReportCardsV9AcceptedResponseSchema.safeParse(reportCards).success).toBe(true);
    const { row, payload } = snapshotRow(envelope as unknown as typeof historicalSnapshot);
    const response = await handleSnapshotDay(database(row), envelope.snapshotDate);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(payload);
  });

  it("preserves the recorded identity and original card in coin projections", async () => {
    const { row } = snapshotRow();
    const response = await handleSnapshotCoin(database(row), historicalSnapshot.snapshotDate, "armusdcs-wintermute");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      safetyScoreIdentity: historicalSnapshot.safetyScoreIdentity,
      scores: { reportCard: historicalSnapshot.reportCards.cards[0] },
    });
  });

  it("dispatches 10.10/report7 to distinct-obligation accounting with legacy routes", async () => {
    const envelope = structuredClone(historicalSnapshot);
    setMethodology(envelope, "10.10");
    envelope.reportCards.cards.forEach(recountEvidence);
    const { row } = snapshotRow(envelope);
    expect((await handleSnapshotDay(database(row), envelope.snapshotDate)).status).toBe(200);
  });

  it("serves a modeled 10.28/report8 archive with inline control details without rewriting bytes or identity", async () => {
    const envelope = historicalTypedSnapshot();
    expect(envelope.reportCards.cards.some(card =>
      card.breakdowns!.control.components.some(component => "controlDetails" in component && component.controlDetails && component.controlDetails.length > 0))).toBe(true);
    expect(HistoricalTypedReportCardsV9ResponseSchema.safeParse(envelope.reportCards).success).toBe(true);
    expect(ReportCardsV9ResponseSchema.safeParse(envelope.reportCards).success).toBe(false);
    const { row, payload } = snapshotRow(envelope);
    const day = await handleSnapshotDay(database(row), envelope.snapshotDate);
    expect(day.status).toBe(200);
    expect(day.headers.get("ETag")).toBe(`"${row.content_hash}"`);
    expect(await day.text()).toBe(payload);
    const coin = await handleSnapshotCoin(database(row), envelope.snapshotDate, "armusdcs-wintermute");
    expect(coin.status).toBe(200);
    expect(await coin.json()).toMatchObject({
      safetyScoreIdentity: envelope.safetyScoreIdentity,
      scores: { reportCard: envelope.reportCards.cards[0] },
    });
  });

  it.each(["10.11", "10.12"])("serves bounded pillar diagnostics in report8 %s pipeline gaps", async version => {
    const envelope = structuredClone(historicalSnapshot);
    const card = makeReportCardsV9PipelineGapCard("control", "A", { id: "xgld-unitas" });
    const witness = { code: "unresolved-oracle-branch-applicability" as const, cause: "U" as const,
      message: "The oracle review is unresolved.", path: "control:oracle:cause:2", causeGapRefs: [2] };
    card.localCauseGaps = [...card.localCauseGaps, "oracle"];
    Object.assign(card.pillars.control, { score: 45, reasons: [witness] });
    const control = card.breakdowns!.control;
    control.evaluatedScore = control.publishedScore = control.components[0]!.score = 45;
    card.scoreTrace.boundedUncertaintyAttribution.items = [{ ...witness, source: "reason", responsibility: "unresearched" }];
    const evidence = card.scoreTrace.evidenceResponsibility;
    evidence.totalFactCount = 1;
    evidence.facts = [[witness.code, witness.path, 2, "unresearched", false, "U", [2]]];
    Object.assign(evidence.summaries.find(summary => summary.responsibility === "unresearched")!, {
      factCount: 1, reasonCodes: [witness.code],
    });
    const usdc = makeWorkerV9Card();
    Object.assign(usdc.breakdowns!.exit.primaryRoute!, { eligibilityMultiplier: 1 });
    const { openEvidence: _block, openEvidenceUnavailableReason: _reason, ...report9 } =
      makeWorkerReportCardsV9Response({ cards: [usdc, card] });
    const report = { ...report9, schemaVersion: 8 };
    envelope.reportCards = report as unknown as typeof envelope.reportCards;
    envelope.safetyScoreIdentity = report.safetyScoreIdentity;
    setMethodology(envelope, version);
    const historical = HistoricalTypedReportCardsV9ResponseSchema.safeParse(report);
    expect(historical.success, JSON.stringify(historical.error?.issues)).toBe(true);
    expect(SafetyScoreV9ResolvedCurrentCardSchema.safeParse(card).error?.issues).toContainEqual(
      expect.objectContaining({ path: ["scoreTrace", "boundedUncertaintyAttribution", "items"] }),
    );
    const { row, payload } = snapshotRow(envelope);
    const day = await handleSnapshotDay(database(row), envelope.snapshotDate);
    expect(day.status).toBe(200);
    expect(day.headers.get("ETag")).toBe(`"${row.content_hash}"`);
    expect(await day.text()).toBe(payload);
    const coin = await handleSnapshotCoin(database(row), envelope.snapshotDate, "usdc-circle");
    expect(coin.status).toBe(200);
    const body = await coin.json() as { scores: { reportCard: unknown } };
    expect(body.scores.reportCard).toEqual(report.cards[0]);
    report.cards[1]!.scoreTrace.boundedUncertaintyAttribution.items[0]!.message = "Unmatched witness";
    expect((await handleSnapshotDay(database(snapshotRow(envelope).row), envelope.snapshotDate)).status).toBe(500);
  });

  it("does not admit legacy inline-control report8 under the current 10.29 contract", async () => {
    const envelope = historicalTypedSnapshot();
    setMethodology(envelope, "10.29");
    expect(HistoricalTypedReportCardsV9ResponseSchema.safeParse(envelope.reportCards).success).toBe(false);
    const { row } = snapshotRow(envelope);
    expect((await handleSnapshotDay(database(row), envelope.snapshotDate)).status).toBe(500);
  });

  it.each(["10.29", "10.30", "10.37"])(
    "serves every archived 10.29+ report8 snapshot through the resolved historical schema (%s)", async version => {
      const envelope = historicalResolvedSnapshot(version);
      expect(HistoricalResolvedReportCardsV9ResponseSchema.safeParse(envelope.reportCards).success).toBe(true);
      expect(ReportCardsV9ResponseSchema.safeParse(envelope.reportCards).success).toBe(false);
      const { row, payload } = snapshotRow(envelope);
      const day = await handleSnapshotDay(database(row), envelope.snapshotDate);
      expect(day.status).toBe(200);
      expect(day.headers.get("ETag")).toBe(`"${row.content_hash}"`);
      expect(await day.text()).toBe(payload);
      const coin = await handleSnapshotCoin(database(row), envelope.snapshotDate, envelope.reportCards.cards[0]!.id);
      expect(coin.status).toBe(200);
      expect(await coin.json()).toMatchObject({
        safetyScoreIdentity: envelope.safetyScoreIdentity,
        scores: { reportCard: envelope.reportCards.cards[0] },
      });
    });

  it("serves an archived report5 row under the contract it recorded", async () => {
    // Report wire 5 was live while methodology 9.49 was current; the archive
    // row predates report7 and must stay readable byte-for-byte.
    const identity = {
      model: "v9",
      schemaVersion: 1,
      methodologyVersion: "9.49",
      policyId: "safety-score-v9",
      policyDigest: "a".repeat(64),
      evaluationBuildDigest: "b".repeat(64),
      baseInputGenerationId: `report-cards-input:v1:${"c".repeat(64)}`,
      publicationGenerationId: "report-cards:v9:1",
    } as const;
    const card = { id: "usdc-circle", score: 80, grade: "A-" };
    // Production report4/5/6 rows store not-rated coins this way.
    const notRatedCard = { id: "cdxusd-cod3x", score: null, grade: "NR" };
    const envelope = {
      snapshotDate: "2026-09-15",
      generatedAt: 1789000000,
      methodologyVersions: { reportCard: "9.49" },
      safetyScoreIdentity: identity,
      stablecoins: [{
        id: "usdc-circle", name: "USD Coin", symbol: "USDC", pegType: "peggedUSD",
        pegMechanism: "fiat-backed", price: 1, circulating: { peggedUSD: 50_000_000_000 }, chains: ["Ethereum"],
      }],
      fxFallbackRates: null,
      reportCards: {
        model: "v9",
        lifecycle: "active",
        safetyScoreIdentity: identity,
        methodology: { version: "9.49", policy: { id: "safety-score-v9", semanticDigest: "a".repeat(64) } },
        asOfSec: 1788999000,
        updatedAt: 1789000000,
        completeness: { expectedCount: 2, ratedCount: 1, notRatedCount: 1, notRatedIds: [notRatedCard.id] },
        source: {
          candidateId: "candidate-v9.49", factSetDigest: "d".repeat(64), resultDigest: "e".repeat(64),
          sourceGenerations: { registry: "registry-1" },
        },
        dependencyGraph: { edges: [] },
        schemaVersion: 5,
        publicationHealth: {
          schemaVersion: 1, status: "current", acceptedPublicationGenerationId: "report-cards:v9:1",
          acceptedAtSec: 1789000000, attemptedAtSec: 1789000000, heldSinceSec: null, reasons: [],
        },
        cards: [notRatedCard, card],
      },
    };
    const { payload, row } = snapshotRow(envelope as never);
    const db = database(row);

    const index = await handleSnapshotsIndex(db);
    expect(index.status).toBe(200);
    expect((await index.json() as { snapshots: Array<{ snapshotDate: string }> }).snapshots)
      .toContainEqual(expect.objectContaining({ snapshotDate: envelope.snapshotDate }));

    const day = await handleSnapshotDay(db, envelope.snapshotDate);
    expect(day.status).toBe(200);
    expect(day.headers.get("ETag")).toBe(`"${row.content_hash}"`);
    expect(await day.text()).toBe(payload);

    const coin = await handleSnapshotCoin(db, envelope.snapshotDate, card.id);
    expect(coin.status).toBe(200);
    expect(await coin.json()).toMatchObject({
      snapshotDate: envelope.snapshotDate,
      stablecoinId: card.id,
      safetyScoreIdentity: identity,
      scores: { reportCard: card },
    });

    Object.assign(card, { score: null });
    expect((await handleSnapshotDay(database(snapshotRow(envelope as never).row), envelope.snapshotDate)).status).toBe(500);
  });


  it.each([
    ["does not accept witness summaries under the 10.10 accounting contract", "10.10"],
    ["does not accept historical report7 as a 10.11 publication", "10.11"],
  ] as const)("%s", async (_name, version) => {
    const envelope = structuredClone(historicalSnapshot);
    setMethodology(envelope, version);
    const { row } = snapshotRow(envelope);
    expect((await handleSnapshotDay(database(row), envelope.snapshotDate)).status).toBe(500);
  });


  it("still rejects an identity mismatch across metadata, envelope and report cards", async () => {
    const { row } = snapshotRow();
    const metadata = JSON.parse(row.methodology_versions);
    metadata.safetyScoreIdentity.evaluationBuildDigest = "0".repeat(64);
    row.methodology_versions = JSON.stringify(metadata);
    const response = await handleSnapshotDay(database(row), historicalSnapshot.snapshotDate);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Snapshot safety identity corrupted" });
  });

  it("still rejects corrupt historical witness counts and card scores", async () => {
    const envelope = structuredClone(historicalSnapshot);
    envelope.reportCards.cards[0].scoreTrace.evidenceResponsibility.totalFactCount += 1;
    const { row } = snapshotRow(envelope);
    expect((await handleSnapshotDay(database(row), envelope.snapshotDate)).status).toBe(500);

    const badScore = structuredClone(historicalSnapshot);
    badScore.reportCards.cards[0].score = badScore.reportCards.cards[0].score! + 10;
    const corrupt = snapshotRow(badScore);
    expect((await handleSnapshotDay(database(corrupt.row), badScore.snapshotDate)).status).toBe(500);
  });

  it.each(["wrapper-discount", "route-eligibility"] as const)("validates recorded %s arithmetic without applying the simplified live model", async mutation => {
    const envelope = structuredClone(historicalSnapshot);
    const card = envelope.reportCards.cards[0]!;
    if (mutation === "wrapper-discount") {
      if (card.scoreTrace.wrapperParentLimit === null) throw new Error("Historical wrapper fixture is required");
      card.scoreTrace.wrapperParentLimit.localRiskDiscount += 1;
    } else {
      if (card.breakdowns!.exit.primaryRoute === null) throw new Error("Historical route fixture is required");
      card.breakdowns!.exit.primaryRoute.eligibilityMultiplier = 0;
    }
    const { row } = snapshotRow(envelope);
    expect((await handleSnapshotDay(database(row), envelope.snapshotDate)).status).toBe(500);
  });
});
