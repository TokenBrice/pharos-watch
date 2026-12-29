import { z } from "zod";
import { MECHANISM_ARCHETYPE_REVIEW_DISPOSITION_VALUES } from "./stablecoin-taxonomy";
import { HttpUrlSchema } from "./validators";
import { StrictIsoDateSchema } from "./safety-schema-primitives";

export { DeploymentIdSchema } from "./deployment-primitives";
export type { ContractDeployment } from "./deployment-primitives";

export const BlacklistabilityReviewStatusSchema = /* @__PURE__ */ (() => z.union([
  z.boolean(),
  z.literal("possible"),
  z.literal("inherited"),
]))();
export const PositiveIntegerSchema = /* @__PURE__ */ (() => z.number().finite().int().positive())();

export const ReviewDateSchema = StrictIsoDateSchema;

export const StablecoinLinkSchema = /* @__PURE__ */ (() => z
  .object({
    /**
     * editorial-selector identity for links whose url is not unique within the
     * coin; immutable after publication.
     */
    id: z
      .string()
      // eslint-disable-next-line security/detect-unsafe-regex -- anchored kebab-case id; finite groups, no backtracking ambiguity.
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Expected a kebab-case link id")
      .optional(),
    label: z.string(),
    url: HttpUrlSchema,
    /**
     * Marks the label as a verbatim external title (an article headline, filing
     * name, or document title) rather than Pharos-composed copy. Editorial style
     * rules never apply to quoted text, so the corpus gate reads this as
     * `ownership: "quoted"` and skips the record, and label punctuation
     * migrations must leave it untouched. See docs/editorial-style.md.
     */
    quoted: z.boolean().optional(),
  })
  .strict())();

export const MechanismArchetypeReviewSchema = /* @__PURE__ */ (() => z
  .object({
    disposition: z.enum(MECHANISM_ARCHETYPE_REVIEW_DISPOSITION_VALUES),
    reviewedAt: ReviewDateSchema,
    reviewer: z.string().min(1),
    rationale: z.string().min(12),
    sources: z.array(StablecoinLinkSchema).min(1),
  })
  .strict())();

export const ParentBackingInheritanceSchema = /* @__PURE__ */ (() => z
  .object({
    state: z.literal("withheld"),
    reason: z.literal("mixed-strategy-without-measured-parent-claim"),
    reviewedAt: ReviewDateSchema,
    reviewer: z.string().trim().min(1),
    rationale: z.string().trim().min(1),
    sources: z.array(StablecoinLinkSchema).min(1),
  })
  .strict())();

export type StablecoinLink = z.infer<typeof StablecoinLinkSchema>;

export const RESERVE_COMPOSITION_FILING_REGULATOR_VALUES = ["sec"] as const;
export const RESERVE_COMPOSITION_FILING_FORM_VALUES = ["10-Q", "10-K"] as const;
export const SEC_ACCESSION_PATTERN = /^\d{10}-\d{2}-\d{6}$/;
const SEC_EDGAR_DATA_URL_PREFIX = "https://www.sec.gov/Archives/edgar/data/";

export function isSecEdgarDataUrl(value: string): boolean {
  if (!value.startsWith(SEC_EDGAR_DATA_URL_PREFIX) || value.length <= SEC_EDGAR_DATA_URL_PREFIX.length) {
    return false;
  }
  try {
    const parsed = new URL(value);
    return (
      parsed.origin === "https://www.sec.gov" &&
      parsed.pathname.startsWith("/Archives/edgar/data/") &&
      parsed.pathname.length > "/Archives/edgar/data/".length
    );
  } catch {
    return false;
  }
}

export type {
  StablecoinFlags,
  ProofOfReservesLatestReport,
  DependencyWeight,
  ReserveReview,
  ReserveNonLinkReview,
  CustodyProfile,
  DependencyReview,
  CoinNotice,
  LaunchMilestone,
  DateHistoryEntry,
  FeaturedContent,
  FilterTag,
} from "./stablecoin-meta-sections";
