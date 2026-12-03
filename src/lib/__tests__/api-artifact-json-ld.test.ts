import { describe, expect, it } from "vitest";
import { buildApiArtifactCatalogJsonLd } from "@/lib/api-artifact-json-ld";

describe("buildApiArtifactCatalogJsonLd", () => {
  it("describes public integration artifacts without site-data proxy URLs", () => {
    const jsonLd = buildApiArtifactCatalogJsonLd();
    const serialized = JSON.stringify(jsonLd);

    expect(serialized).not.toContain("/_site-data/");
    expect(jsonLd).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          "@type": "DataCatalog",
          "@id": "https://pharos.watch/api/#data-catalog",
          url: "https://pharos.watch/api/reference/",
          dataset: expect.arrayContaining([
            { "@id": "https://pharos.watch/coverage/#dataset" },
            { "@id": "https://pharos.watch/cemetery/#dataset" },
            { "@id": "https://pharos.watch/datasets/top-stablecoins/#dataset" },
            { "@id": "https://pharos.watch/datasets/scores-latest/#dataset" },
            { "@id": "https://pharos.watch/datasets/depeg-history/#dataset" },
            { "@id": "https://pharos.watch/datasets/peg-mechanism-distribution/#dataset" },
          ]),
        }),
        expect.objectContaining({
          "@type": "WebAPI",
          availableChannel: { "@type": "ServiceChannel", serviceUrl: "https://api.pharos.watch" },
          documentation: "https://pharos.watch/api/reference/",
        }),
        expect.objectContaining({
          "@type": "CreativeWork",
          additionalType: "https://schema.org/APIReference",
          url: "https://pharos.watch/openapi.json",
        }),
        expect.objectContaining({
          "@type": "Dataset",
          "@id": "https://pharos.watch/cemetery/#dataset",
          includedInDataCatalog: {
            "@type": "DataCatalog",
            "@id": "https://pharos.watch/api/#data-catalog",
            name: "Pharos Public API Data Catalog",
            url: "https://pharos.watch/api/reference/",
          },
          distribution: expect.arrayContaining([
            expect.objectContaining({
              "@type": "DataDownload",
              contentUrl: "https://pharos.watch/datasets/stablecoin-cemetery.json",
              encodingFormat: "application/json",
            }),
            expect.objectContaining({
              "@type": "DataDownload",
              contentUrl: "https://pharos.watch/datasets/stablecoin-cemetery.csv",
              encodingFormat: "text/csv",
            }),
          ]),
        }),
      ]),
    );
    const cemetery = jsonLd.find((node) => node["@id"] === "https://pharos.watch/cemetery/#dataset");
    expect(cemetery).not.toHaveProperty("isPartOf");
    const sets = jsonLd.filter((n) => n["@type"] === "Dataset") as unknown as Record<string, string>[];
    expect((jsonLd[0] as { dataset: unknown[] }).dataset).toEqual(sets.map((n) => ({ "@id": n["@id"] })));
    for (const n of sets) expect(n.license).toBe("https://spdx.org/licenses/MIT.html");

    expect(jsonLd).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          "@type": "Dataset",
          "@id": "https://pharos.watch/coverage/#dataset",
          isBasedOn: [
            {
              "@type": "CreativeWork",
              name: "Pharos API Documentation",
              url: "https://pharos.watch/api/reference/",
            },
          ],
          includedInDataCatalog: {
            "@type": "DataCatalog",
            "@id": "https://pharos.watch/api/#data-catalog",
            name: "Pharos Public API Data Catalog",
            url: "https://pharos.watch/api/reference/",
          },
        }),
        expect.objectContaining({
          "@type": "Dataset",
          "@id": "https://pharos.watch/datasets/top-stablecoins/#dataset",
          url: "https://pharos.watch/api/reference/#dataset-top-stablecoins",
          includedInDataCatalog: {
            "@type": "DataCatalog",
            "@id": "https://pharos.watch/api/#data-catalog",
            name: "Pharos Public API Data Catalog",
            url: "https://pharos.watch/api/reference/",
          },
          distribution: expect.arrayContaining([
            expect.objectContaining({
              contentUrl: "https://pharos.watch/datasets/top-stablecoins/latest.json",
              encodingFormat: "application/json",
            }),
            expect.objectContaining({
              contentUrl: "https://pharos.watch/datasets/top-stablecoins/latest.csv",
              encodingFormat: "text/csv",
            }),
            expect.objectContaining({
              contentUrl: "https://pharos.watch/datasets/top-stablecoins/latest.ndjson",
              encodingFormat: "application/x-ndjson",
            }),
            expect.objectContaining({
              contentUrl: "https://pharos.watch/sheets/top-stablecoins.csv",
              encodingFormat: "text/csv",
            }),
          ]),
        }),
      ]),
    );
  });
});
