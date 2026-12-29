import type { IndependentAssuranceManifest } from "@shared/lib/independent-assurance";
import { getLiveReserveAdapterMetadata } from "@shared/lib/live-reserve-adapter-metadata";

// Bound both HTML anchor parsing and JSON discovery below the transport limit.
export const MAX_REPORT_INDEX_BYTES = 1024 * 1024;
export const REPORT_INDEX_TIMEOUT_MS = 15_000;

export function isPdfHref(href: string): boolean {
  return /\.pdf(?:[?#]|$)/i.test(href);
}

// Evidence follows the reviewed conclusion, never the discovery transport.
// AUP has the same admission ceiling as issuer signatures but a distinct tier.
type EvidenceMode = "index-only" | "issuer-signed" | "agreed-upon-procedures" | "independent";

export function reportEvidenceMode(manifest: IndependentAssuranceManifest): Exclude<EvidenceMode, "index-only"> {
  switch (manifest.assuranceTier) {
    case "independent-assurance": return "independent";
    case "issuer-attested": return "issuer-signed";
    case "agreed-upon-procedures": return "agreed-upon-procedures";
  }
}

export function assertReportEvidence(adapter: string, mode: EvidenceMode): void {
  const descriptor = getLiveReserveAdapterMetadata(adapter);
  if (mode === "index-only") {
    if (descriptor?.evidenceClass !== "static-validated") {
      throw new Error("attestation-pdf-index: index-only evidence requires a static-validated adapter");
    }
  } else if (mode === "independent") {
    if (descriptor?.evidenceClass !== "independent" || descriptor.sourceOriginClass !== "independent-assurance") {
      throw new Error("independent-assurance: examination requires an independent/independent-assurance adapter");
    }
  } else if (descriptor?.evidenceClass !== "static-validated" || descriptor.sourceOriginClass !== "issuer-attested") {
    throw new Error(`independent-assurance: ${mode} reports require a static-validated/issuer-attested adapter`);
  }
}
