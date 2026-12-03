import { SITE_ORIGIN as SITE_URL } from "@shared/lib/runtime-origins";
import { API_REFERENCE_URL, PUBLIC_API_HOST } from "@shared/lib/public-api-contract";
import {
  buildCoverageDatasetJsonLd,
  buildPharosDataCatalogReference,
  buildPublicDatasetMirrorJsonLd,
  PHAROS_PUBLIC_DATA_CATALOG_ID,
  PHAROS_PUBLIC_DATA_CATALOG_NAME,
  PUBLIC_DATASET_JSON_LD_DESCRIPTORS,
} from "@/lib/analytics-dataset-json-ld";
import { buildCemeteryDatasetJsonLd } from "@/lib/cemetery-json-ld";

export function buildApiArtifactCatalogJsonLd() {
  const catalogId = PHAROS_PUBLIC_DATA_CATALOG_ID;
  const catalogReference = buildPharosDataCatalogReference();
  const organization = { "@id": `${SITE_URL}#organization` };
  const coverageDataset = buildCoverageDatasetJsonLd();
  const cemeteryDataset = buildCemeteryDatasetJsonLd();
  const publicDatasets = PUBLIC_DATASET_JSON_LD_DESCRIPTORS.map((descriptor) =>
    buildPublicDatasetMirrorJsonLd(descriptor.slug),
  );

  return [
    {
      "@context": "https://schema.org",
      "@type": "DataCatalog",
      "@id": catalogId,
      name: PHAROS_PUBLIC_DATA_CATALOG_NAME,
      description:
        "Machine-readable Pharos integration artifacts and public stablecoin data surfaces for external API consumers.",
      url: API_REFERENCE_URL,
      inLanguage: "en",
      provider: organization,
      publisher: organization,
      isAccessibleForFree: true,
      // Dataset nodes only; the OpenAPI and Postman artifacts join via their own isPartOf.
      dataset: [
        { "@id": `${SITE_URL}/cemetery/#dataset` },
        { "@id": `${SITE_URL}/coverage/#dataset` },
        ...PUBLIC_DATASET_JSON_LD_DESCRIPTORS.map((descriptor) => ({
          "@id": `${SITE_URL}/datasets/${descriptor.slug}/#dataset`,
        })),
      ],
    },
    {
      "@context": "https://schema.org",
      "@type": "WebAPI",
      "@id": `${SITE_URL}/api/#webapi`,
      name: "Pharos API",
      description:
        "Read-only public integration API for stablecoin market, peg, liquidity, risk, blacklist, yield, chain, and flow data.",
      url: API_REFERENCE_URL,
      documentation: API_REFERENCE_URL,
      // Schema.org has no WebAPI endpointUrl; the host is the service channel's serviceUrl.
      availableChannel: { "@type": "ServiceChannel", serviceUrl: PUBLIC_API_HOST },
      termsOfService: `${SITE_URL}/api/terms/`,
      provider: organization,
      isPartOf: { "@id": catalogId },
    },
    {
      "@context": "https://schema.org",
      "@type": "CreativeWork",
      "@id": `${SITE_URL}/api/#openapi-spec`,
      additionalType: "https://schema.org/APIReference",
      name: "Pharos OpenAPI Specification",
      description: "OpenAPI 3.1 specification for the public Pharos API endpoint catalog.",
      url: `${SITE_URL}/openapi.json`,
      encodingFormat: "application/json",
      isAccessibleForFree: true,
      isPartOf: { "@id": catalogId },
      publisher: organization,
    },
    {
      "@context": "https://schema.org",
      "@type": "CreativeWork",
      "@id": `${SITE_URL}/api/#postman-collection`,
      name: "Pharos Postman Collection",
      description: "Postman collection for testing and importing public Pharos API requests.",
      url: `${SITE_URL}/postman/pharos-api.postman_collection.json`,
      encodingFormat: "application/json",
      isAccessibleForFree: true,
      isPartOf: { "@id": catalogId },
      publisher: organization,
    },
    {
      "@context": "https://schema.org",
      "@type": "CreativeWork",
      "@id": `${SITE_URL}/api/#postman-environment`,
      name: "Pharos Postman Environment",
      description: "Postman environment template for the production Pharos API host.",
      url: `${SITE_URL}/postman/pharos-api.postman_environment.json`,
      encodingFormat: "application/json",
      isAccessibleForFree: true,
      isPartOf: { "@id": catalogId },
      publisher: organization,
    },
    { ...cemeteryDataset, includedInDataCatalog: catalogReference },
    coverageDataset,
    ...publicDatasets,
  ];
}
