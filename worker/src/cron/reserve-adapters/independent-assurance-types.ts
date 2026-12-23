import type {
  IndependentAssuranceManifest,
  IndependentAssuranceProduct,
  IndependentAssuranceReconciliationOptions,
} from "@shared/lib/independent-assurance";
import type { ReserveSlice } from "@shared/types/reserves";
import type { AdapterContext } from "./types";

interface AssuranceSliceClassification {
  name: string;
  risk: ReserveSlice["risk"];
  coinId?: string;
  depType?: ReserveSlice["depType"];
  assetClass?: ReserveSlice["assetClass"];
  issuerOrObligor?: string;
  riskFactors?: ReserveSlice["riskFactors"];
  liquidityHorizon?: ReserveSlice["liquidityHorizon"];
}

export interface AssuranceProfileBase {
  adapterName: string;
  product: IndependentAssuranceProduct;
  profile: string;
  requiredAssetCodes: readonly string[];
  classifications: Readonly<Record<string, AssuranceSliceClassification>>;
  reconciliation?: IndependentAssuranceReconciliationOptions;
  /**
   * Header overrides for the official index fetch. Publisher WAFs disagree
   * about crawler user agents (Fidelity Digital Assets 403s the shared index
   * UA), so a profile whose index host rejects the default supplies its own.
   */
  indexHeaders?: Record<string, string>;
  /** Issuance chains the report leaves out of its liabilities. While set, no collateralization ratio is published. */
  omittedLiabilityChains?: readonly string[];
  /** Only AUDX has a reviewed bounded retry policy. */
  retryAfter429?: true;
}

export interface HtmlAssuranceProfile extends AssuranceProfileBase {
  /** HTML anchors are the default for existing composite adapters. */
  discovery?: "html-anchor";
  /** Repeated links in a summary and archive may represent the same PDF. */
  deduplicateByUrl?: (url: string) => boolean;
  /** RLUSD alone permits undated siblings, checking duplicates by month. */
  datePolicy?: "reviewed-month";
  isReportCandidate: (href: string, text: string) => boolean;
  reportDateFromCandidate: (href: string, text: string) => string | null;
  /** May also report a newer unreviewed entry it detected outside the returned HTML. */
  prepareIndexHtml?: (html: string, signal: AbortSignal, ctx?: AdapterContext, manifest?: IndependentAssuranceManifest) =>
    Promise<string | { html: string; newerUnreviewedReport: NewerUnreviewedReport | null }>;
}

/** JSON and custom indexes must prove unique reviewed identity and return
 * newer unreviewed entries. They never fall back to HTML anchor discovery. */
interface VerifiedIndexProfile extends AssuranceProfileBase {
  discovery: "json" | "custom";
  verifyIndex: (
    body: string, manifest: IndependentAssuranceManifest, signal: AbortSignal, ctx?: AdapterContext,
  ) => NewerUnreviewedReport | null | Promise<NewerUnreviewedReport | null>;
}

export type IndependentAssuranceProfile = HtmlAssuranceProfile | VerifiedIndexProfile;

/** Identity of a newer official-index entry that has not been reviewed. */
export interface NewerUnreviewedReport {
  reportDate?: string;
  reportUrl?: string;
}
