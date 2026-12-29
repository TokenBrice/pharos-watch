import { z } from "zod";
import { ReserveSliceSchema, StaticReserveSliceSchema } from "../../types/reserves";
import { StrictIsoDateSchema } from "../../types/safety-schema-primitives";
import { AbsoluteUrlSchema, optionalParams, requiredParams } from "./shared";

const assuranceHostSchema = z.string().regex(/^[A-Za-z0-9.-]+$/);
const assuranceParamsShape = {
  indexHost: assuranceHostSchema,
  reportHosts: z.array(assuranceHostSchema).min(1),
};

/** Strict `{ product, profile, indexHost, reportHosts }` report-locator params. */
function assuranceParams<const Product extends z.ZodTypeAny, const Profile extends string>(
  product: Product,
  profile: Profile,
) {
  return z.object({ product, profile: z.literal(profile), ...assuranceParamsShape }).strict();
}

const myrcAssuranceParamsSchema = z.object({
  product: z.literal("MYRC"),
  profile: z.literal("myrc-v1"),
  indexHost: z.literal("api.blox.my").default("api.blox.my"),
  reportHosts: z.array(z.literal("cdn.blox.my")).min(1).default(["cdn.blox.my"]),
}).strict();

const attestationPdfIndexParamsSchema = z
  .object({
    slices: z.array(StaticReserveSliceSchema).min(1),
    /** Bind a reviewed balance observation to its exact report, independently of
     *  the publication date in the filename. New reports require a new review. */
    reviewedReport: z.object({
      url: AbsoluteUrlSchema,
      balanceDate: StrictIsoDateSchema,
    }).strict().optional(),
    /** Optional regex source (validated to compile) that the newest-dated PDF link
     *  must match against its href + anchor text, so a shared index page cannot
     *  resolve one currency to a sibling currency's certificate. */
    linkMatch: z
      .string()
      .trim()
      .min(1)
      .refine((value) => {
        try {
          // eslint-disable-next-line security/detect-non-literal-regexp -- compiling a reviewed static currency token, not executing user input.
          new RegExp(value);
          return true;
        } catch {
          return false;
        }
      }, { message: "linkMatch must compile as a regular expression" })
      .optional(),
  })
  .strict()
  .superRefine((params, ctx) => {
    const total = params.slices.reduce((sum, slice) => sum + slice.pct, 0);
    if (Math.abs(total - 100) > 1.5) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["slices"],
        message: `configured reserve composition sum to ${total.toFixed(1)}% (expected 100% ± 1.5%)`,
      });
    }
  });

const paxosAssuranceParamsSchema = z.object({
  product: z.enum(["PAXG", "PYUSD", "USDP", "USDG", "GUSD"]).default("PAXG"),
}).strict();

const audxAssuranceParamsSchema = assuranceParams(z.literal("AUDX"), "audx-v1");
const europAssuranceParamsSchema = assuranceParams(z.literal("EUROP"), "europ-v1");
const rlusdAssuranceParamsSchema = assuranceParams(z.literal("RLUSD"), "rlusd-v1");
const straitsxAssuranceParamsSchema = assuranceParams(z.enum(["XSGD", "XUSD"]), "straitsx-v1");
const usdgoAssuranceParamsSchema = assuranceParams(z.literal("USDGO"), "usdgo-v1").extend({
  issuerCrossCheckUrl: z.literal("https://www.usdgo.com/api/lark-bitable"),
});

// AUDD's William Buck ASRS 4400 agreed-upon-procedures report: published
// through a static-validated / issuer-attested descriptor (the engagement is
// explicitly not an assurance engagement).
const auddAssuranceParamsSchema = assuranceParams(z.literal("AUDD"), "audd-v1");

// Anchorage-published Deloitte attestation reports; reviewed products only.
const anchorageAssuranceParamsSchema = z.discriminatedUnion("product", [
  assuranceParams(z.literal("USAT"), "usat-v1"),
  assuranceParams(z.literal("USDPT"), "usdpt-v1"),
]);

// Baker Tilly's monthly CADD CSAE 3000 report: the index links Google Drive
// share URLs, so reportHosts pins both the drive.google.com share host and the
// drive.usercontent.google.com host the direct download redirects to.
const caddAssuranceParamsSchema = assuranceParams(z.literal("CADD"), "cadd-v1");

// Hash-pinned issuer-signed reserve reports (Fact Finance BRLV PoR memo and
// Catena Digital AUDM issuer-CEO attestation): non-independent, so they share a
// static-validated / issuer-attested sibling descriptor.
const issuerAttestedReportParamsSchema = z.discriminatedUnion("product", [
  assuranceParams(z.literal("BRLV"), "brlv-v1"),
  assuranceParams(z.literal("AUDM"), "audm-v1"),
]);

const usdaAssuranceParamsSchema = z.object({
  product: z.literal("USDA"),
  profile: z.literal("usda-v1"),
  indexHost: z.literal("www.anzens.com"),
  reportHosts: z.tuple([z.literal("anzens-usda-trust-reports.s3.eu-central-1.amazonaws.com")]),
}).strict();

// BRLA: Notion-hosted transparency index; runtime resolves the reviewed UHY
// report through pinned loadPageChunk/getSignedFileUrls block identity.
const brlaAssuranceParamsSchema = assuranceParams(z.literal("BRLA"), "brla-v1");

// AUSD: Fern-hosted Agora transparency index; runtime verifies the reviewed
// July report path hash on the index and fetches the stable Fern mirror.
const agoraAssuranceParamsSchema = assuranceParams(z.literal("AUSD"), "ausd-v1");

// FIDD: Fidelity Digital Assets transparency index; runtime selects the newest
// dated Widen viewer matching the reviewed config pattern, then follows its
// original PDF download anchor. The Widen PDF URL redirects to the CDN, so
// reportHosts pins both the viewer and redirect hosts.
const fiddAssuranceParamsSchema = z
  .object({
    product: z.literal("FIDD"),
    profile: z.literal("fidd-v1"),
    viewerUrlPattern: z.string().min(1),
    ...assuranceParamsShape,
  })
  .strict();

// SBC: Brale SBC transparency index with direct monthly PDF links.
const sbcAssuranceParamsSchema = assuranceParams(z.literal("SBC"), "sbc-v1");

// First Digital's AOGB ISAE 3000 reports: the issuer domain blocks Cloudflare
// Worker egress, so discovery pins the issuer's Webflow mirror index and the
// Webflow CDN host serving the PDFs.
const fdusdAssuranceParamsSchema = assuranceParams(z.literal("FDUSD"), "fdusd-v1");

const circleTransparencyParamsSchema = z
  .object({
    coinType: z.enum(["usdc", "eurc"]),
  })
  .strict();

const quantozTransparencyParamsSchema = z
  .object({
    token: z.enum(["EURQ", "USDQ"]),
  })
  .strict();

const sgForgeCoinvertibleParamsSchema = z
  .object({
    coinType: z.enum(["eur", "usd"]).optional(),
  })
  .strict();

// The Bridge transparency stablecoin key: the final path segment of the
// configured primary URL, e.g. "usd_sui" or "path_usd". The adapter refuses to
// fetch a URL whose slug does not match this identity pin. A coin may also
// declare the band on the non-itemized reserve remainder it publishes as an
// unclassified residual slice; without it the remainder stays warning-only.
const bridgeTransparencyParamsSchema = z
  .object({
    slug: z.string().min(1),
    maxUnattributedResidualShare: z.number().finite().positive().max(1).optional(),
  })
  .strict();

// This admission is bound to the reviewed signed report, not the live totals
// endpoint. A later report needs its own reviewed source/date/denominator binding.
const tetherUsdtRowKeys = [
  "tether:usdt:treasury-bills",
  "tether:usdt:overnight-reverse-repo",
  "tether:usdt:term-reverse-repo",
  "tether:usdt:non-us-treasury-bills",
  "tether:usdt:cash-bank-deposits",
  "tether:usdt:corporate-bonds",
  "tether:usdt:precious-metals",
  "tether:usdt:bitcoin",
  "tether:usdt:public-equities",
  "tether:usdt:other-investments",
  "tether:usdt:secured-loans",
] as const;

const tetherUsdtReviewedDollars: Record<typeof tetherUsdtRowKeys[number], number> = {
  "tether:usdt:treasury-bills": 122839738995,
  "tether:usdt:overnight-reverse-repo": 9518706336,
  "tether:usdt:term-reverse-repo": 7177537907,
  "tether:usdt:non-us-treasury-bills": 21981521,
  "tether:usdt:cash-bank-deposits": 20427407,
  "tether:usdt:corporate-bonds": 63881392,
  "tether:usdt:precious-metals": 19084651736,
  "tether:usdt:bitcoin": 8367170264,
  "tether:usdt:public-equities": 4177803686,
  "tether:usdt:other-investments": 6004074506,
  "tether:usdt:secured-loans": 14175117624,
};

const tetherUsdtReviewedCompositionSchema = z.object({
  sourceUrl: z.literal("https://assets.ctfassets.net/vyse88cgwfbl/7nQYtcoP9GxIUFSyro2dGK/8d0521470b9e99c8c0831019cabea4ee/ISAE_3000R_-_Opinion_Tether_International_Financial_Figure_30-09-2026.pdf"),
  asOf: z.literal("2026-09-30"),
  totalAssetsUsd: z.literal(191451091374),
  rows: z.array(z.object({
    sourceKey: z.enum(tetherUsdtRowKeys),
    // Bounded integers and eleven rows keep the sum exactly representable.
    dollars: z.number().int().nonnegative().max(191451091374),
    name: ReserveSliceSchema.shape.name,
    risk: ReserveSliceSchema.shape.risk,
    assetClass: ReserveSliceSchema.shape.assetClass,
    issuerOrObligor: ReserveSliceSchema.shape.issuerOrObligor,
    riskFactors: ReserveSliceSchema.shape.riskFactors,
    liquidityHorizon: ReserveSliceSchema.shape.liquidityHorizon,
    maturityDaysMax: ReserveSliceSchema.shape.maturityDaysMax,
  }).strict()).length(tetherUsdtRowKeys.length),
}).strict().superRefine((packet, ctx) => {
  if (new Set(packet.rows.map((row) => row.sourceKey)).size !== tetherUsdtRowKeys.length) {
    ctx.addIssue({ code: "custom", path: ["rows"], message: "tether-reviewed-composition-row-identity-mismatch" });
  }
  for (const [index, row] of packet.rows.entries()) {
    if (row.dollars !== tetherUsdtReviewedDollars[row.sourceKey]) {
      ctx.addIssue({ code: "custom", path: ["rows", index, "dollars"], message: "tether-reviewed-composition-category-dollar-mismatch" });
    }
  }
  if (packet.rows.reduce((sum, row) => sum + row.dollars, 0) !== packet.totalAssetsUsd) {
    ctx.addIssue({ code: "custom", path: ["rows"], message: "tether-reviewed-composition-dollar-conservation-mismatch" });
  }
});

const tetherTransparencyParamsSchema = z.discriminatedUnion("currencyIso", [
  z.object({
    currencyIso: z.literal("usdt"),
    reviewedComposition: tetherUsdtReviewedCompositionSchema,
  }).strict(),
  z.object({
    currencyIso: z.enum(["xaut", "mxnt"]),
    slices: z.array(StaticReserveSliceSchema).min(1),
    compositionAsOf: StrictIsoDateSchema.optional(),
  }).strict(),
]);

const tetherMxntTransparencyParamsSchema = z
  .object({
    currencyIso: z.literal("mxnt"),
    slices: z.array(StaticReserveSliceSchema).min(1),
    compositionAsOf: StrictIsoDateSchema.optional(),
  })
  .strict();

export const ASSURANCE_AND_DISCLOSURE_PARAMS = {
  "anchorage-independent-assurance": requiredParams(anchorageAssuranceParamsSchema),
  "agora-independent-assurance": requiredParams(agoraAssuranceParamsSchema),
  "attestation-pdf-index": requiredParams(attestationPdfIndexParamsSchema),
  "myrc-independent-assurance": requiredParams(myrcAssuranceParamsSchema),
  "audd-independent-assurance": requiredParams(auddAssuranceParamsSchema),
  "audx-independent-assurance": requiredParams(audxAssuranceParamsSchema),
  "brla-independent-assurance": requiredParams(brlaAssuranceParamsSchema),
  "cadd-independent-assurance": requiredParams(caddAssuranceParamsSchema),
  "bridge-transparency": requiredParams(bridgeTransparencyParamsSchema),
  "circle-transparency": requiredParams(circleTransparencyParamsSchema),
  "europ-independent-assurance": requiredParams(europAssuranceParamsSchema),
  "fdusd-independent-assurance": requiredParams(fdusdAssuranceParamsSchema),
  "fidd-independent-assurance": requiredParams(fiddAssuranceParamsSchema),
  "issuer-attested-report": requiredParams(issuerAttestedReportParamsSchema),
  "quantoz-transparency": requiredParams(quantozTransparencyParamsSchema),
  "rlusd-independent-assurance": requiredParams(rlusdAssuranceParamsSchema),
  "sgforge-coinvertible": optionalParams(sgForgeCoinvertibleParamsSchema),
  "sbc-independent-assurance": requiredParams(sbcAssuranceParamsSchema),
  "usda-independent-assurance": requiredParams(usdaAssuranceParamsSchema),
  "paxos-independent-assurance": optionalParams(paxosAssuranceParamsSchema),
  "straitsx-independent-assurance": requiredParams(straitsxAssuranceParamsSchema),
  "tether-transparency": requiredParams(tetherTransparencyParamsSchema),
  "tether-transparency-mxnt": requiredParams(tetherMxntTransparencyParamsSchema),
  "usdgo-transparency": requiredParams(usdgoAssuranceParamsSchema),
} as const;
