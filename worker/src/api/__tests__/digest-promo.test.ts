import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { mockD1 } from "@shared/test-utils/mock-d1";
import { DigestPromoResponseSchema } from "@shared/types/digest";
import { getEndpointDefinitionByKey, getProbePaths } from "@shared/lib/api-endpoints";
import { handleDailyDigest } from "../daily-digest";
import { handleDigestArchive } from "../digest-archive";
import { handleDigestPromo } from "../digest-promo";

const databases: DatabaseSync[] = [];
const DAY = 86_400;

function createDigestDatabase() {
  const sqlite = new DatabaseSync(":memory:");
  databases.push(sqlite);
  sqlite.exec(`CREATE TABLE daily_digest (
    digest_text TEXT NOT NULL, digest_title TEXT, generated_at INTEGER NOT NULL,
    digest_extended TEXT, input_data TEXT, digest_meta TEXT
  )`);
  const insert = sqlite.prepare("INSERT INTO daily_digest VALUES (?, ?, ?, ?, '{}', ?)");
  return { sqlite, db: createSqliteD1(sqlite), insert };
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  vi.restoreAllMocks();
});

describe("handleDigestPromo", () => {
  it("registers a dedicated strict site-only GET without public or operator probes", () => {
    expect(getEndpointDefinitionByKey("digest-promo")).toMatchObject({
      path: "/api/digest-promo", methods: ["GET"], publicApiAccess: "site-only", siteDataAccess: "allowed", strictContract: true,
    });
    for (const group of ["public", "admin", "manual"] as const) {
      expect(getProbePaths(group)).not.toContain("/api/digest-promo");
    }
  });

  it("unifies ROW_NUMBER edition numbering across promo, daily, and archive", async () => {
    const { db, insert } = createDigestDatabase();
    const start = Date.parse("2025-01-01T08:05:00Z") / 1000;
    for (let index = 1; index <= 400; index += 1) {
      insert.run(`Text ${index}`, `Title ${index}`, start + index * DAY, "Unused extended body", null);
    }
    insert.run("Hidden", "Hidden", start + 400 * DAY + 1, null, JSON.stringify({ internal: true }));
    insert.run("Blocked", "Blocked", start + 400 * DAY + 2, null, JSON.stringify({ qualityGate: "blocked" }));
    insert.run("Weekly", "Weekly", start + 400 * DAY + 3, null, JSON.stringify({ type: "weekly" }));

    const response = await handleDigestPromo(db);
    expect(response.status).toBe(200);
    const promo = DigestPromoResponseSchema.parse(await response.json());
    const daily = await (await handleDailyDigest(db)).json() as { editionNumber: number; generatedAt: number; digestTitle: string };
    const archive = await (await handleDigestArchive(db)).json() as {
      digests: { digestTitle: string; editionNumber: number; generatedAt: number; digestType: string }[];
    };
    const previous = archive.digests
      .filter((entry) => entry.digestType !== "weekly" && entry.editionNumber !== daily.editionNumber && entry.generatedAt !== daily.generatedAt)
      .slice(0, 2);

    expect(promo.latest).toMatchObject({ digestTitle: daily.digestTitle, editionNumber: 400, generatedAt: daily.generatedAt, excerpt: "Text 400" });
    expect(daily.editionNumber).toBe(400);
    expect(promo.previousEditions.map(({ digestTitle, editionNumber, generatedAt }) => ({ digestTitle, editionNumber, generatedAt })))
      .toEqual(previous.map(({ digestTitle, editionNumber, generatedAt }) => ({ digestTitle, editionNumber, generatedAt })));
    expect(promo.previousEditions.map((entry) => entry.editionNumber)).toEqual([399, 398]);
    expect(promo.latest?.slug).toBe(new Date(daily.generatedAt * 1000).toISOString().slice(0, 10));
    expect(Object.keys(promo.previousEditions[0]).sort()).toEqual(["digestTitle", "editionNumber", "generatedAt", "slug"]);
    expect(response.headers.get("X-Data-Age")).not.toBeNull();
  });

  it("keeps rowid tie-breaking and deduplicates same-day reruns from previousEditions", async () => {
    const { db, insert } = createDigestDatabase();
    const start = Date.parse("2025-01-01T08:00:00Z") / 1000;
    for (let edition = 1; edition <= 400; edition += 1) {
      insert.run(`Daily ${edition}`, `Title ${edition}`, start + Math.floor((edition - 1) / 2) * DAY, null, null);
    }

    const promo = DigestPromoResponseSchema.parse(await (await handleDigestPromo(db)).json());
    const archive = await (await handleDigestArchive(db)).json() as {
      digests: { digestTitle: string; editionNumber: number }[];
    };

    expect(promo.latest).toMatchObject({ digestTitle: "Title 400", excerpt: "Daily 400", editionNumber: 400 });
    expect(archive.digests[0]).toMatchObject({ digestTitle: "Title 400", editionNumber: 400 });
    expect(promo.previousEditions.map((entry) => [entry.digestTitle, entry.editionNumber])).toEqual([
      ["Title 398", 398],
      ["Title 396", 396],
    ]);
  });

  it("retains internal numbering gaps without exposing internal or blocked titles", async () => {
    const { db, insert } = createDigestDatabase();
    insert.run("First", "First", 1 * DAY, null, null);
    insert.run("Internal", "Internal", 2 * DAY, null, JSON.stringify({ internal: "true" }));
    insert.run("Blocked", "Blocked", 3 * DAY, null, JSON.stringify({ qualityGate: "blocked" }));
    insert.run("Second", "Second", 4 * DAY, null, null);
    insert.run("Third", "Third", 5 * DAY, null, null);
    const promo = DigestPromoResponseSchema.parse(await (await handleDigestPromo(db)).json());
    expect(promo.latest).toMatchObject({ digestTitle: "Third", editionNumber: 4 });
    expect(promo.previousEditions.map((entry) => [entry.digestTitle, entry.editionNumber])).toEqual([["Second", 3], ["First", 1]]);
  });

  it("uses only the first nonempty extended paragraph when the short text is blank", async () => {
    const { db, insert } = createDigestDatabase();
    insert.run(" \n ", null, DAY, "\n\n First   paragraph.\n\nSecond paragraph.", null);
    const promo = DigestPromoResponseSchema.parse(await (await handleDigestPromo(db)).json());
    expect(promo.latest).toMatchObject({ digestTitle: null, excerpt: "First paragraph." });
    expect(promo.previousEditions).toEqual([]);
  });

  it("reads titles and bodies only for the visible page, outside the numbering window", async () => {
    const { sqlite, insert } = createDigestDatabase();
    for (let index = 1; index <= 4; index++) insert.run(`Copy ${index}`, `Title ${index}`, index * DAY, "Large prior body".repeat(10_000), null);
    let selectedSql = "";
    const db = createSqliteD1(sqlite, { onAll: (sql) => { selectedSql = sql; } });
    const response = await handleDigestPromo(db);
    expect(response.status).toBe(200);
    const selected = sqlite.prepare(selectedSql).all();
    expect(selected.map(({ digest_title, digest_text }) => [digest_title, digest_text])).toEqual([
      ["Title 4", "Copy 4"], ["Title 3", "Copy 3"], ["Title 2", "Copy 2"],
    ]);
    expect(selectedSql.slice(0, selectedSql.indexOf("), visible_by_day AS"))).not.toMatch(/digest_text|digest_extended|digest_title/);
  });

  it("serves an empty projection uncached with an unavailable clock", async () => {
    const { db } = createDigestDatabase();
    const response = await handleDigestPromo(db);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ latest: null, previousEditions: [] });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Data-Age")).toBe("unavailable");
    expect(response.headers.get("X-Data-Updated-At")).toBe("unknown");
  });

  it("returns a reasoned uncached failure instead of an empty success on failed reads", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const db = mockD1([{ match: "FROM daily_digest", rows: [], throwError: new Error("read failed") }]);
    const response = await handleDigestPromo(db);
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "Digest promo unavailable", reason: "digest-promo-unavailable" });
  });

  it("does not admit invalid edition metadata as a successful projection", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const db = mockD1([{ match: "FROM daily_digest", rows: [{
      digest_title: "Invalid", digest_text: "Copy", digest_extended: null, generated_at: 1, edition_number: 0,
    }] }]);
    const response = await handleDigestPromo(db);
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ reason: "digest-promo-unavailable" });
  });

  it("rejects projection responses exceeding the prior-edition bound before cache admission", () => {
    const edition = { digestTitle: "Title", editionNumber: 1, generatedAt: 1, slug: "1970-01-01" };
    expect(DigestPromoResponseSchema.safeParse({ latest: null, previousEditions: [edition, edition, edition] }).success).toBe(false);
  });
});
