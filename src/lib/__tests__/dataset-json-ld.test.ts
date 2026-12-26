import { describe, expect, it } from "vitest";
import sitemapDates from "@/generated/sitemap-dates.json";
import { getMechanismExplainerPath } from "@shared/lib/classification";
import {
  buildDepegHistoryDescription,
  buildTopStablecoinsDescription,
  buildPublicDatasetCitation,
  buildPublicDatasetMirrorJsonLd,
  resolveDatasetTemporalCoverage,
  PHAROS_DATA_LICENSE_URL,
  PHAROS_PUBLIC_DATA_CATALOG_ID,
  PUBLIC_DATASET_JSON_LD_DESCRIPTORS,
  type PublicDatasetDescriptor,
} from "@/lib/analytics-dataset-json-ld";
import { buildCemeteryDatasetJsonLd } from "@/lib/cemetery-json-ld";
import { PUBLIC_DATASET_CURRENT_DATE, PUBLIC_DATASET_CURRENT_EXPORTS } from "@/lib/datasets/public-dataset-current";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { buildArchetypeArticleJsonLd, buildDefinedTermSetJsonLd } from "@/lib/page-metadata";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { MECHANISM_ARCHETYPE_VALUES } from "@shared/types/stablecoin-taxonomy";
import type { MechanismArchetype } from "@shared/types/stablecoin-taxonomy";
import { buildFaqJsonLd } from "@/lib/faq";
import { safeJsonLd } from "@/lib/json-ld";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_INTERVAL = /^\d{4}-\d{2}[-\d]{0,3}\/\d{4}-\d{2}[-\d]{0,3}$/;

const findDataset = (slug: string) => PUBLIC_DATASET_JSON_LD_DESCRIPTORS.find((candidate) => candidate.slug === slug);

describe("flagship Dataset JSON-LD", () => {
  it("dates the depeg history window from its earliest row start to the ledger capture", () => {
    const jsonLd = buildPublicDatasetMirrorJsonLd("depeg-history");
    const rows = PUBLIC_DATASET_CURRENT_EXPORTS["depeg-history"].rows as { startedAtISO: string }[];
    const earliest = rows.map((row) => row.startedAtISO).sort()[0].slice(0, 10);
    const capture = PUBLIC_DATASET_CURRENT_EXPORTS["depeg-history"]._meta.asOfISO?.slice(0, 10);

    expect(jsonLd.temporalCoverage).toBe(`${earliest}/${capture}`);
    expect(jsonLd.temporalCoverage).toMatch(ISO_INTERVAL);
  });

  it("dates point-in-time score snapshots to the observation date", () => {
    const jsonLd = buildPublicDatasetMirrorJsonLd("scores-latest");
    expect(jsonLd.temporalCoverage).toMatch(ISO_DATE);
    expect(jsonLd.temporalCoverage).toBe(
      PUBLIC_DATASET_CURRENT_EXPORTS["scores-latest"]._meta.asOfISO?.slice(0, 10),
    );
  });

  it.each(["depeg-history", "scores-latest"] as const)("keeps %s downloads, license and creator @id", (topic) => {
    const jsonLd = buildPublicDatasetMirrorJsonLd(topic);
    expect(jsonLd.distribution.map((download) => download.encodingFormat)).toEqual(
      expect.arrayContaining(["application/json", "text/csv"]),
    );
    expect(jsonLd.license).toMatch(/^https:\/\//);
    expect(Object.keys(jsonLd.creator).sort()).toEqual(["@id", "@type", "name", "url"]);
    expect(jsonLd.creator["@id"]).toBe("https://pharos.watch#organization");
  });

  it("gives the cemetery a death-date coverage interval and its data catalog", () => {
    const jsonLd = buildCemeteryDatasetJsonLd();
    expect(jsonLd.temporalCoverage).toMatch(ISO_INTERVAL);
    expect(jsonLd.includedInDataCatalog["@id"]).toBe(PHAROS_PUBLIC_DATA_CATALOG_ID);
    expect(jsonLd.creator["@id"]).toBe("https://pharos.watch#organization");
    expect(jsonLd.distribution.map((download) => download.encodingFormat)).toEqual(["application/json", "text/csv"]);
  });

  it("never promises an audit-verdict column the depeg export does not carry", () => {
    const descriptor = findDataset("depeg-history")!;
    const fields = Object.keys(descriptor.export.rows[0] ?? {});
    expect(descriptor.description.includes("audit verdict")).toBe(fields.includes("auditVerdict"));
    expect(buildDepegHistoryDescription(["id", "source", "auditVerdict"])).toContain("audit verdict");
    expect(buildDepegHistoryDescription(["id", "source"])).not.toContain("audit verdict");
  });

  it("describes the peg-mechanism dimension as the variant-parent field the export carries", () => {
    const descriptor = findDataset("peg-mechanism-distribution")!;
    expect(Object.keys(descriptor.export.rows[0] ?? {})).toContain("pegReferenceId");
    expect(descriptor.description).toContain("variant parent (pegReferenceId)");
    expect(descriptor.description).not.toContain("peg reference");
  });

  it("names the top-stablecoins population the export actually carries", () => {
    const descriptor = findDataset("top-stablecoins")!;
    const outsideRegistry = descriptor.export.rows.filter((row) => !TRACKED_META_BY_ID.has(String(row.id)));
    expect(outsideRegistry.length).toBeGreaterThan(0);
    expect(descriptor.description).not.toContain("of tracked stablecoins");
    expect(descriptor.description).toContain("outside the tracked catalog");
  });

  it("advertises only score metrics the scores-latest export populates", () => {
    const descriptor = findDataset("scores-latest")!;
    const populated = new Set(
      Object.keys(descriptor.export.rows[0] ?? {}).filter((field) =>
        descriptor.export.rows.some((row) => row[field] != null),
      ),
    );
    expect(populated).not.toContain("pegScore");
    expect(descriptor.description.toLowerCase()).not.toContain("pegscore");
    expect(descriptor.keywords).not.toContain("PegScore");
  });

  it("names the top-stablecoins export's actual final CSV column", () => {
    const descriptor = findDataset("top-stablecoins")!;
    const last = Object.keys(descriptor.export.rows[0] ?? {}).at(-1);
    expect(last).toBeDefined();
    expect(descriptor.description).toContain(`and ${last} is the final CSV column`);
    expect(descriptor.description).not.toMatch(/final CSV column, supplyUnavailableReason/);
    expect(buildTopStablecoinsDescription(["id", "listingClass"])).toMatch(/and listingClass is the final CSV column\..*Listing Policy 2\.0/);
  });
});

describe("public dataset citations", () => {
  it.each([...PUBLIC_DATASET_JSON_LD_DESCRIPTORS])("cites $slug from its descriptor metadata", (descriptor) => {
    const citation = buildPublicDatasetCitation(descriptor);
    const meta = descriptor.export._meta;

    expect(citation).toContain(`Pharos, "${descriptor.name}," snapshot edition ${PUBLIC_DATASET_CURRENT_DATE}`);
    expect(citation).toContain(`as of ${meta.asOfISO}`);
    expect(citation).toContain(`methodology ${meta.methodologyLabel}`);
    expect(citation).toContain(`https://pharos.watch/api/reference/#dataset-${descriptor.slug}`);
    expect(citation).toContain(
      `Data: https://pharos.watch/datasets/${descriptor.slug}/${PUBLIC_DATASET_CURRENT_DATE}.json. MIT.`,
    );
  });

  it("keeps the depeg capture clock out of the dated download path", () => {
    const committed = findDataset("depeg-history");
    if (!committed) throw new Error("Missing depeg-history descriptor");
    // The committed capture and mirror can share a day; pin a capture clock on
    // another day so the path assertion cannot pass or fail by coincidence.
    const captureDate = "2020-01-02";
    const descriptor: PublicDatasetDescriptor = {
      ...committed,
      export: { ...committed.export, _meta: { ...committed.export._meta, asOfISO: `${captureDate}T03:04:05.000Z` } },
    };
    const meta = descriptor.export._meta;
    expect(captureDate).not.toBe(PUBLIC_DATASET_CURRENT_DATE);

    const citation = buildPublicDatasetCitation(descriptor);
    expect(citation).toContain(`as of ${meta.asOfISO}`);
    expect(citation).toContain(`/datasets/depeg-history/${PUBLIC_DATASET_CURRENT_DATE}.json`);
    expect(citation).not.toContain(`/datasets/depeg-history/${captureDate}.json`);
    expect(citation).toContain(`source generation ${meta.sourceGeneration}`);
    expect(citation).toContain(meta.freshnessContract!);
  });

  it("uses explicit unavailable values instead of inventing metadata", () => {
    const descriptor: PublicDatasetDescriptor = {
      slug: "top-stablecoins",
      name: "Fixture Dataset",
      description: "Fixture descriptor without export metadata.",
      keywords: [],
      export: { _meta: { endpoint: "top-stablecoins" }, rows: [] },
    };

    const citation = buildPublicDatasetCitation(descriptor);
    expect(citation).toContain("as of Snapshot time unavailable");
    expect(citation).toContain("methodology Methodology version unavailable");
    expect(citation).not.toContain("undefined");
    expect(citation).toContain(`/datasets/top-stablecoins/${PUBLIC_DATASET_CURRENT_DATE}.json`);
  });

  it.each([...PUBLIC_DATASET_JSON_LD_DESCRIPTORS])("shares the MIT license and dated metadata with $slug JSON-LD", (descriptor) => {
    const jsonLd = buildPublicDatasetMirrorJsonLd(descriptor.slug);
    const meta = descriptor.export._meta;
    expect(jsonLd.license).toBe(PHAROS_DATA_LICENSE_URL);
    // dateModified is the published dated edition, never the observation clock;
    // no first-publication receipt exists, so datePublished stays omitted.
    expect(jsonLd.dateModified).toBe(PUBLIC_DATASET_CURRENT_DATE);
    expect(jsonLd).not.toHaveProperty("datePublished");
    expect(jsonLd).not.toHaveProperty("additionalProperty");
    expect(buildPublicDatasetCitation(descriptor)).toContain(`as of ${meta.asOfISO}`);
  });

  it("preserves actual asOfISO in temporalCoverage without clamping to edition date", () => {
    const depeg = findDataset("depeg-history")!;
    const laterCapture: PublicDatasetDescriptor = {
      ...depeg,
      export: { ...depeg.export, _meta: { ...depeg.export._meta, asOfISO: "2026-11-12T10:00:00Z" } },
    };
    expect(resolveDatasetTemporalCoverage(laterCapture)?.endsWith("/2026-11-12")).toBe(true);
  });
});

// First date each archetype page could have been published, from the commit
// that added its explainer content. Archetypes predating the cluster share its
// 2026-05-16 launch.
const CLUSTER_FIRST_PUBLISHED = "2026-05-16T00:00:00Z";
const ARCHETYPE_FIRST_PUBLISHED_FLOOR: Partial<Record<MechanismArchetype, string>> = {
  "rwa-credit-fund": "2026-05-20T00:00:00Z",
  "commodity-claim": "2026-08-08T00:00:00Z",
  "ucits-trs-fund": "2026-10-02T00:00:00Z",
  "shared-reserve": "2026-10-02T00:00:00Z",
  "protocol-position": "2026-10-02T00:00:00Z",
};

describe("buildArchetypeArticleJsonLd", () => {
  it("references the root organization node instead of an inline Organization", () => {
    const article = buildArchetypeArticleJsonLd("cdp");
    expect(article).toMatchObject({
      "@type": "Article",
      "@id": `${SITE_ORIGIN}/learn/mechanisms/cdp/#article`,
      author: { "@id": `${SITE_ORIGIN}#organization` },
      publisher: { "@id": `${SITE_ORIGIN}#organization` },
      isPartOf: `${SITE_ORIGIN}/learn/mechanisms/`,
      about: { "@type": "DefinedTerm", termCode: "cdp" },
    });
    const t = JSON.stringify(buildDefinedTermSetJsonLd());
    const dates = sitemapDates as Record<string, string>;
    for (const a of MECHANISM_ARCHETYPE_VALUES) {
      const n = buildArchetypeArticleJsonLd(a) as { image: string; about: { "@id": string }; datePublished: string; dateModified: string };
      expect([t.includes(n.about["@id"]), n.image]).toEqual([true, expect.stringMatching(/og\/v2/)]);
      const expectedModified = dates[getMechanismExplainerPath(a)] ?? n.datePublished;
      expect(n.dateModified).toBe(Date.parse(expectedModified) >= Date.parse(n.datePublished) ? expectedModified : n.datePublished);
    }
    expect(JSON.stringify(article)).not.toContain('"@type":"Organization"');
  });

  it.each(MECHANISM_ARCHETYPE_VALUES)(
    "claims no publication date before the %s page existed",
    (archetype) => {
      const published = Date.parse(String(buildArchetypeArticleJsonLd(archetype).datePublished));
      expect(Number.isNaN(published)).toBe(false);
      expect(published).toBeGreaterThanOrEqual(
        Date.parse(ARCHETYPE_FIRST_PUBLISHED_FLOOR[archetype] ?? CLUSTER_FIRST_PUBLISHED),
      );
    },
  );
});

describe("buildFaqJsonLd", () => {
  it.each([
    { answer: "Send an API key in the header.", text: "Send an API key in the header." },
    { answer: "See [Public API Auth](/api/reference/#public-api-auth).", text: "See Public API Auth." },
    { answer: "Use [Access](/api/) or [Reference](https://pharos.watch/api/reference/).", text: "Use Access or Reference." },
    { answer: "Keep [bracketed] labels and https://pharos.watch/api/.", text: "Keep [bracketed] labels and https://pharos.watch/api/." },
  ])("projects inline links to readable answer text: $answer", ({ answer, text }) => {
    const schema = buildFaqJsonLd([{ question: "How do I use the API?", answer }]);

    expect(schema.mainEntity).toEqual([{
      "@type": "Question",
      name: "How do I use the API?",
      acceptedAnswer: { "@type": "Answer", text },
    }]);
  });
});

describe("safeJsonLd", () => {
  const nested = { item: { text: '</script><script>alert("x")</script>\\path café \u2028\u2029' } };

  it.each([{ data: nested }, { data: [nested] }])("escapes HTML script delimiters without corrupting nested data: %j", ({ data }) => {
    const serialized = safeJsonLd(data);
    expect(serialized).not.toMatch(/<\/script/i);
    expect(JSON.parse(serialized)).toEqual(data);
  });
});
