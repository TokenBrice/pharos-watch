import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CanonicalKeySchema } from "@shared/types/safety-schema-primitives";
import {
  INCIDENT_REVIEW_KEY_MIGRATION_PATH,
  INCIDENT_REVIEW_ORPHAN_ADJUDICATIONS,
  INCIDENT_REVIEWS_PATH,
  REVIEW_KEY_MIGRATION_RETIRED_AT,
  applyIncidentReviewMigration,
  assertMigrationPreservesLegacyKeys,
  buildIncidentReviewKeyMigration,
} from "../generate-safety-score-v9-incident-review-key-migration";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const readJson = (path: string): unknown => JSON.parse(readFileSync(resolve(ROOT, path), "utf8"));

type RawReview = {
  reviewId: string;
  scope: Record<string, unknown>;
  retired?: { reviewedAt: string; reviewer: string; reason: string };
};

const readRegistry = () => readJson(INCIDENT_REVIEWS_PATH) as { negativeReviews: RawReview[] };

describe("incident review key migration", () => {
  it("reproduces the committed mapping golden from the applied registry and metadata", () => {
    const generated = buildIncidentReviewKeyMigration(ROOT);
    expect(generated).toEqual(readJson(INCIDENT_REVIEW_KEY_MIGRATION_PATH));
    const registry = readRegistry();
    const subjects = registry.negativeReviews.filter((review) =>
      review.scope.kind !== "issuer-surface" && review.scope.kind !== "provider");
    expect(generated.counts.total).toBe(subjects.length);
    expect(generated.counts.skipped).toBe(registry.negativeReviews.length - subjects.length);
    expect(generated.counts.total + generated.counts.skipped).toBe(registry.negativeReviews.length);
    expect(generated.counts.orphans).toBe(23);
    expect(generated.counts.authoredRetired).toBe(73);
    expect(generated.counts.orphans + generated.counts.authoredRetired).toBe(generated.counts.retired);
    expect(generated.counts.mapped + generated.counts.retired).toBe(generated.counts.total);
  });

  it("keeps every applied authored identity outcome-equivalent to its digest key", () => {
    const generated = buildIncidentReviewKeyMigration(ROOT);
    expect(() => assertMigrationPreservesLegacyKeys(ROOT, generated)).not.toThrow();
    expect(generated.counts.authoredApplied).toBeGreaterThan(0);
    expect(generated.rows.filter((row) => row.applied === "authored")).toHaveLength(generated.counts.authoredApplied);
    expect(generated.rows
      .filter((row) => row.applied === "authored")
      .every((row) => row.authored !== null && typeof row.legacyControlKey === "string")).toBe(true);
  });

  it("retires exactly the adjudicated orphan digests instead of reattaching collisions", () => {
    const generated = buildIncidentReviewKeyMigration(ROOT);
    const retired = generated.rows.filter((row) => row.resolution === "retired");
    const adjudicated = retired.filter((row) => row.legacyControlKey !== null);
    expect(new Set(adjudicated.map((row) => row.legacyControlKey))).toEqual(
      new Set(Object.keys(INCIDENT_REVIEW_ORPHAN_ADJUDICATIONS)),
    );
    expect(adjudicated).toHaveLength(23);
    expect(retired).toHaveLength(96);
    expect(retired.filter((row) => row.collidesWithCurrentCandidate)).toHaveLength(11);
    expect(retired.every((row) => row.authored === null && row.reason.length > 0 && row.applied === "retired")).toBe(true);
    expect(retired.find((row) => row.reviewId === "i203-cngn-compliant-naira-3ed94b7a7d58976299ac-20261011"))
      .toMatchObject({ legacyControlKey: null, digestMatch: false, reason: expect.stringContaining("Lisk") });
    expect(retired.find((row) => row.reviewId === "j14susde-susde-ethena-4757f6af08b19cd8b007-20261011"))
      .toMatchObject({ legacyControlKey: null, digestMatch: false });
  });

  it.each([false, true])("applies every authored scope and retires the adjudicated orphans with provenance (already retired: %s)", (alreadyRetired) => {
    const neg = readRegistry().negativeReviews;
    const generated = buildIncidentReviewKeyMigration(ROOT);
    const authored = neg.filter((r) =>
      r.scope.kind === "control" && r.scope.controlKey === undefined && r.retired === undefined);
    const retired = neg.filter((r) =>
      r.retired !== undefined && r.scope.kind !== "issuer-surface" && r.scope.kind !== "provider");
    const adjudicatedRetirements = retired.filter((r) => typeof r.scope.controlKey === "string");
    const authoredRetirements = retired.filter((r) => typeof r.scope.controlKey !== "string");
    const legacyDigests = neg.filter((r) =>
      typeof r.scope.controlKey === "string");
    expect(authored).toHaveLength(generated.counts.authoredApplied + generated.counts.legacyBlocked);
    expect(authored.every((review) => typeof review.scope.routeId === "string" || review.scope.controlId !== undefined)).toBe(true);
    expect(retired).toHaveLength(generated.counts.retired);
    expect(adjudicatedRetirements).toHaveLength(generated.counts.orphans);
    expect(adjudicatedRetirements.every((review) =>
      review.retired?.reviewedAt === REVIEW_KEY_MIGRATION_RETIRED_AT && review.retired.reason.length > 0)).toBe(true);
    const beforeRotation = (id: string) => /-w(?:clp|mxn|pen)-ripio-[a-f0-9]{20}-20261011$/u.test(id);
    expect(neg.filter((r) => beforeRotation(r.reviewId)).every((r) => r.retired)).toBe(true);
    expect(authoredRetirements.map((r) => r.reviewId).filter((id) => !beforeRotation(id))).toEqual([
      "i39aidb-aid-gaib-196047f21e67c368c35a-20261011",
      "i39aidb-aid-gaib-6511d08e66a5fd775780-20261011",
      "i11frxusdb-frxusd-frax-14a9f63bc7c80d839862-20261011",
      "i11frxusdb-frxusd-frax-646968b4978124cb74c4-20261011",
      "i11frxusdb-frxusd-frax-2745f088572eefd930e4-20261011",
      "i11frxusdb-frxusd-frax-41058e52361a49e4ca16-20261011",
      "i03paxgb-audf-forte-f9babcd3fe6ff0bd1874-20261011",
      "i43apxusdb-usdsm-stable-mint-bbb3136e12def53ad156-20261011",
      "i04usatb-idrx-idrx-056d61b988eeac59fbc0-20261011",
      "i04usatb-idrx-idrx-9db79d621bc23df99fe5-20261011",
      "i04usatb-pyusd-paypal-60fb9286ab31a208f644-20261011",
      "j37cngn-cngn-compliant-naira-3f951830830ae9d95d3a-20261011",
      "j37cngn-cngn-compliant-naira-416147044d1f1f58f782-20261011",
      "j37cngn-cngn-compliant-naira-60b1b3744ac9e05cb3a0-20261011",
      "j34aid-aid-gaib-4dafe406ed92d8c5a0d8-20261011",
      "j14susde-susde-ethena-4757f6af08b19cd8b007-20261011",
      "j17iusd-nusd-nexus-423a9a3f09bcd2dda716-20261011",
      "j17iusd-nusd-nexus-bb1a2fbede2154ea6405-20261011",
      "j17iusd-nusd-nexus-e3970afca5c1713d7116-20261011",
      "j05frxusd-frxusd-frax-1ad5be8ca25ac822933b-20261011",
      "j05frxusd-frxusd-frax-2dacbacae343315c1de9-20261011",
      "j05frxusd-frxusd-frax-31b9a18b8658be462321-20261011",
      "j05frxusd-frxusd-frax-4323328cb8015b60481d-20261011",
      "j05frxusd-frxusd-frax-81784fe65a5b4244dd96-20261011",
      "j05frxusd-frxusd-frax-a6a54ebef2d038da7a68-20261011",
      "j05frxusd-frxusd-frax-ba8bd7b4c1e71652a84e-20261011",
      "j05frxusd-frxusd-frax-d16f1420086e4ea651c1-20261011",
      "j04usdg-idrx-idrx-909755b8ac65ffca9f7d-20261011",
      "h03frxusd-frxusd-frax-1a83230150564665ce6a-20261011",
      "h16nusd-nusd-nexus-4ac91a4c7821e4d82765-20261011",
      "h16nusd-nusd-nexus-80fbbb9e65af7c8166ca-20261011",
      "h16nusd-nusd-nexus-a0cb749c986df85f5929-20261011",
      "i202-nusd-nexus-6b3d7a176f1339434313-20261011",
      "i203-cngn-compliant-naira-3ed94b7a7d58976299ac-20261011",
      "ir-iss-m-fusd-finchain-solana-mint-authority-20261030",
      "inc3-jaaa-janus-henderson-anemoy-xlayer-20261124",
      "inc5-savusd-avant-stellar-20261124",
      "inc5-stcusd-cap-megaeth-20261124",
      "inc2-wclp-ripio-tempo-20261123",
      "inc6-wars-argentine-peso-tempo-20261124",
      "inc6-idrx-idrx-klaytn-20261124",
      "inc6-idrx-idrx-celo-20261124",
      "inc6-sfrax-frax-arbitrum-20261124",
      "inc6-sfrax-frax-optimism-20261124",
      "inc6-sfrax-frax-bsc-20261124",
      "inc6-sfrax-frax-avalanche-20261124",
      "inc7-xo-exodus-solana-20261124",
      "inc7-audf-forte-arc-20261124",
      "inc7-cngn-compliant-naira-bsc-20261124",
      "inc7-cngn-compliant-naira-base-20261124",
      "inc7-cngn-compliant-naira-solana-20261124",
      "w2b-ctrl-a-cngn-compliant-naira-assetchain-20261206",
      "w2b-r2-cngn-compliant-naira-ethereum-20261206",
      "w2b-r2-cngn-compliant-naira-bsc-20261206",
      "w2b-r2-cngn-compliant-naira-polygon-20261206",
      "w2b-r2-cngn-compliant-naira-celo-20261206",
      "usdt-tether-gnosis-bridge-20261212",
      "pyusd-paypal-sei-oft-20261212",
    ]);
    // Only the adjudicated orphan rows keep the digest scope they were retired under.
    expect(legacyDigests).toHaveLength(adjudicatedRetirements.length);
    const deploymentScopedMint = authored.find((review) =>
      review.scope.controlId === "USDSM Etherlink proxy owner");
    expect(deploymentScopedMint?.scope.routeId).toBe("etherlink:0x6bde51212203ae5d592cc5180da2abbd41c922de");
    const review = structuredClone(adjudicatedRetirements[0]!);
    const retirement = alreadyRetired
      ? { reviewedAt: "2026-10-28", reviewer: "Prior reviewer", reason: "Prior retirement" }
      : review.retired!;
    if (alreadyRetired) review.retired = retirement;
    else delete review.retired;
    const applied = applyIncidentReviewMigration({ negativeReviews: [review] }, generated);
    expect(applied.negativeReviews).toEqual([{ ...review, retired: retirement }]);
    expect(applyIncidentReviewMigration(applied, generated)).toEqual(applied);
  });

  it("skips issuer-surface and provider reviews, which are not key-migration subjects", () => {
    const registry = readRegistry();
    const lane = { assetId: "usdc-circle", routeId: "ethereum:0x2222222222222222222222222222222222222222" };
    const reviews = {
      ...registry,
      negativeReviews: [
        ...registry.negativeReviews,
        {
          reviewId: "fixture-provider",
          scope: {
            kind: "provider", providerKey: "layerzero", surface: "dvn-set",
            coveredRoutes: [lane],
          },
          reviewedAt: "2026-10-30",
          windowStartSec: 1,
          windowEndSec: 2,
        },
        {
          reviewId: "fixture-issuer",
          assetId: lane.assetId,
          scope: { kind: "issuer-surface", coveredRoutes: [lane.routeId] },
          reviewedAt: "2026-10-30",
          windowStartSec: 1,
          windowEndSec: 2,
        },
      ],
    };
    const generated = buildIncidentReviewKeyMigration(ROOT, reviews);
    const nonSubjects = registry.negativeReviews.filter((review) =>
      review.scope.kind === "issuer-surface" || review.scope.kind === "provider").length;
    expect(generated.counts.skipped).toBe(nonSubjects + 2);
    expect(generated.counts.total).toBe(registry.negativeReviews.length - nonSubjects);
    expect(generated.counts.total + generated.counts.skipped).toBe(reviews.negativeReviews.length);
    // No migration row claims a certificate/lane witness: a provider row has no
    // assetId, so a row for it would fail the checker's artifact schema.
    expect(generated.rows.some((row) => row.reviewId === "fixture-provider" || row.reviewId === "fixture-issuer")).toBe(false);
    expect(generated.rows.every((row) => typeof row.assetId === "string")).toBe(true);
    expect(applyIncidentReviewMigration(reviews, generated)).toEqual(reviews);
  });

  it.each(["control", "deployment"])("rejects a missing %s subject mapping", (kind) => {
    const reviews = readRegistry();
    const generated = buildIncidentReviewKeyMigration(ROOT, reviews);
    const review = reviews.negativeReviews.find((review) => review.scope.kind === kind)!;
    expect(() => applyIncidentReviewMigration({ negativeReviews: [review] }, { ...generated, rows: [] }))
      .toThrow(`Incident review ${review.reviewId} is missing from the key migration`);
  });

  it("emits only canonical colon-separated stable review ids", () => {
    const generated = buildIncidentReviewKeyMigration(ROOT);
    const ids = generated.rows.map((row) => row.stableReviewId);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(id).not.toContain("|");
      expect(CanonicalKeySchema.safeParse(id).success).toBe(true);
    }
    expect(ids.find((id) => id.startsWith("bridge:"))).toMatch(/^bridge:[a-z0-9._:-]+:[a-z0-9._:-]+:[a-z0-9._:-]+:\d+$/u);
  });

  it("fails closed when an unadjudicated legacy digest cannot be recomputed", () => {
    const reviews = readRegistry();
    const target = reviews.negativeReviews.find((review) => review.retired === undefined);
    if (target === undefined) throw new Error("fixture review missing");
    target.scope = { kind: "control", controlKey: `bridge-meta:unreviewed-asset:${"0".repeat(20)}` };
    expect(() => buildIncidentReviewKeyMigration(ROOT, reviews)).toThrow(/no authored candidate/u);
  });
});
