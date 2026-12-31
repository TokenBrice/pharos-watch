import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { summarizeIssueHygiene } from "../maintenance/report-ci-weekly";
import { describe, expect, it } from "vitest";
import { CHAIN_MATURITY_REVIEWS_V1 } from "@shared/data/safety-score-v9/chain-maturity-reviews-v1";
import { LIVE_RESERVE_ADAPTER_METADATA } from "@shared/lib/live-reserve-adapter-metadata";
import { REDEMPTION_BACKSTOP_CONFIGS } from "@shared/lib/redemption-backstop-configs";
import { VENUE_RISK_SCORE_MAX_AGE_DAYS, YIELD_RISK_CONFIG } from "@shared/lib/yield-source-risk-registry";
import { loadDigestModule, renderDigest } from "./weekly-curation-digest.test-support";

const DAY_MS = 24 * 60 * 60 * 1000;
const coin = (id: string, overrides: Record<string, unknown> = {}) => ({ id, ...overrides });
describe("weekly curation coverage", () => {

  it("recognizes a renamed tracker alongside legacy issues", () => {
    expect(summarizeIssueHygiene({ version: 1, openedInWindow: [], closedInWindow: [], openNow: [
      { number: 1, title: "New heading", labels: ["ops:tracker"] },
      { number: 2, title: "Agent maintenance candidates", labels: [] },
    ] }, "2026-01-01", "2026-01-08")).toMatchObject({ standingTrackers: 2, actionableOpen: 0 });
  });

  it("reports stale summaries at the 180-day boundary, unverified or stale degraded queues and the quarterly ledger", async () => {
    const report = renderDigest({
      queue: "## 2026-06-15\n- a | depeg | x\n",
      snapshot: { generatedAt: "2026-06-01T00:00:00Z", collection: { status: "degraded", unresolvedGaps: [{}] } },
      ledgers: { annotations: { schemaVersion: 1, domain: "annotations", lastQuarterlyReviewAt: "2026-03-01", entries: {} } },
      coins: ["fresh", "stale", "undated", "invalid", "missing"].map((id) => coin(id)).concat([
        coin("prelaunch", { status: "pre-launch" }),
      ]),
      summaries: {
        fresh: { text: "Current", updatedAt: "2026-01-02" },
        stale: { text: "Old", updatedAt: "2026-01-01" },
        undated: { text: "No date" },
        invalid: { text: "Invalid date", updatedAt: "invalid" },
      },
    });
    const summary = report.split("## AI summary staleness")[1].split("## Annotation queue health")[0];
    expect(summary).toMatch(/active summaries: 3\. Missing: 1\./);
    expect(summary).toContain("Missing entries: missing");
    expect(summary).toMatch(/- stale .*2026-01-01 \(181d\)/);
    expect(summary).toMatch(/- undated .*\(n\/a\)/);
    expect(summary).toMatch(/- invalid .*\(n\/a\)/);
    expect(summary).not.toMatch(/fresh|prelaunch/);
    expect(report).toContain("overdue by 32 days");
    expect(report).toContain("**STALE + DEGRADED** — generation 2026-06-01T00:00:00Z is 30d old");
    expect(report).toContain("Rows pending review: 1\nOldest dated row: 2026-06-15");
    expect(report).toContain("- yield: unavailable");
    const { analyzeAnnotationQueue, renderQueueHealth } = await loadDigestModule();
    expect(renderQueueHealth(analyzeAnnotationQueue("x", [], { generatedAt: null, reason: "r" }, 0))).toContain("**UNKNOWN** — generation unverifiable (r)");
  });


  it("renders empty cohorts with finite percentages and reports absent queue input", () => {
    const report = renderDigest();
    expect(report).toContain("0/0 active/pre-launch");
    expect(report).toContain("0/0 have an archetype (0.0%)");
    expect(report).toContain("attestorTier: 0/0 (0.0%)");
    expect(report).not.toMatch(/NaN|Infinity|WARN:/);
    expect(report).toContain("**UNAVAILABLE** — queue file");
  });

  it("rolls up active notice health on UTC days and prints it right after the header", async () => {
    type Health = Record<"expiredDeadlines" | "invalidDates" | "missingSources" | "stale", { title: string; field?: string }[]>;
    const { analyzeNoticeHealth, renderNoticeHealth } = (await loadDigestModule()) as unknown as {
      analyzeNoticeHealth: (coins: unknown[], nowMs?: number) => Health; renderNoticeHealth: (report: Health) => string;
    };
    const n = (title: string, extra: Record<string, unknown> = {}) =>
      ({ type: "warning", title, message: "M", asOf: "2026-07-01", sources: [{ label: "S", url: "https://x.test" }], ...extra });
    const notices = [
      n("due-today", { kind: "deadline", deadline: "2026-07-01" }), n("due-yesterday", { kind: "deadline", deadline: "2026-06-30" }),
      ...[["paused-14", "2026-06-17"], ["paused-15", "2026-06-16"]].map(([title, asOf]) => n(title, { type: "danger", kind: "paused", asOf })),
      n("info-180", { type: "info", asOf: "2026-01-02" }), n("info-181", { type: "info", asOf: "2026-01-01" }),
      n("history", { kind: "history", asOf: "2020-01-01" }), n("undated", { asOf: undefined, sources: [] }),
      n("bad-deadline", { kind: "deadline", deadline: "2026-02-30" }), n("bad-paused", { kind: "paused", deadline: "soon" }),
      n("paused-due-today", { type: "danger", kind: "paused", deadline: "2026-07-01" }), n("paused-expired", { type: "danger", kind: "paused", deadline: "2026-06-29" }),
    ];
    const report = analyzeNoticeHealth([coin("a", { notices }), coin("z", { status: "frozen", notices: [n("frozen", { asOf: "2020-01-01" })] })], Date.parse("2026-07-01T23:59:00Z"));
    const titles = (rows: { title: string; field?: string }[]) => rows.map((row) => [row.title, row.field].filter(Boolean).join(":"));
    expect([report.expiredDeadlines, report.invalidDates, report.missingSources, report.stale].map(titles)).toEqual([
      ["paused-expired", "due-yesterday"], ["bad-deadline:deadline", "bad-paused:deadline", "undated:asOf"], ["undated"], ["info-181", "paused-15"],
    ]);
    const rendered = renderNoticeHealth(report);
    for (const row of ['"due-yesterday" (deadline 2026-06-30, expired 1d ago)', '"paused-expired" (deadline 2026-06-29, expired 2d ago)', '"paused-15" (asOf 2026-06-16, 15d > 14d paused budget)', '"undated" (asOf missing)', '"undated" (no sources)', '"bad-paused" (deadline invalid: "soon")']) {
      expect(rendered).toContain(`- a — ${row}`);
    }
    expect(renderNoticeHealth(analyzeNoticeHealth([]))).toContain("Status: **OK** — 0 active notices");
    const old = coin("w", { notices: Array.from({ length: 12 }, (_, i) => n(`stale-${i}`, { type: "info", asOf: "2025-01-01" })) });
    const wave = analyzeNoticeHealth([old], Date.parse("2026-07-01T23:59:00Z"));
    const bullets = renderNoticeHealth(wave).split("\n").filter((line) => line.startsWith("- "));
    expect([bullets.length, bullets.at(-1)]).toEqual([11, "- ...and 2 more"]);
    const paused = (title: string, asOf: string) => n(title, { kind: "paused", asOf });
    const excerpt = renderDigest({ coins: [
      coin("a", { notices: [notices[1]] }), old,
      coin("buried", { notices: [paused("halt", "2026-06-16")] }),
      coin("other", { notices: [paused("mint", "2026-06-15"), paused("redeem", "2026-06-15")] }),
    ] }).split("\n").slice(0, 180).join("\n");
    const [header, rest] = excerpt.split("## Notice health");
    expect(header).toContain("# Curation digest — 2026-07-01");
    const health = rest.split("## oneLiner coverage")[0];
    expect(health).toContain('- a — "due-yesterday" (deadline 2026-06-30, expired 1d ago)');
    expect(health).toContain("Status: **DRIFT** — 16 active notices as of 2026-07-01: 1 expired deadline; 15 stale.");
    expect(health.trimEnd().split("\n").at(-1)).toBe("- ...and 5 more (paused: other, buried)");
  });

  it("groups dated review expiries within the 14-day lookahead and renders exact statuses", async () => {
    const { analyzeDatedReviewExpiries, EXPIRY_LOOKAHEAD_DAYS, renderDatedReviewExpiries } = await loadDigestModule();
    const nowMs = Date.parse("2026-07-01T00:00:00.000Z");
    const report = analyzeDatedReviewExpiries([
      {
        registry: "Date-only registry",
        entries: [
          { id: "overdue", expiresAt: "2026-06-29" },
          { id: "today", expiresAt: "2026-07-01" },
          { id: "boundary-in", expiresAt: "2026-07-15" },
          { id: "boundary-out", expiresAt: "2026-07-16" },
        ],
      },
      {
        registry: "Timestamp registry",
        entries: [
          { id: "unix-in", expiresAt: Date.parse("2026-07-10T12:00:00Z") / 1000 },
          { id: "iso-out", expiresAt: "2026-07-15T00:00:01Z" },
          { id: "bad-date", expiresAt: "not-a-date" },
          { id: "staged-adapter", expiresAt: null, missingDateLabel: "missing nextReview date" },
        ],
      },
      {
        registry: "Clean registry",
        entries: [{ id: "far-future", expiresAt: "2027-01-01" }],
      },
    ], nowMs, EXPIRY_LOOKAHEAD_DAYS);

    expect(report.totalRegistries).toBe(3);
    expect(report.totalEntries).toBe(6);
    expect(report.totalExpired).toBe(2);
    expect(report.totalInvalid).toBe(1);
    expect(report.totalMissingDate).toBe(1);
    expect(report.groups.map((group) => group.registry)).toEqual(["Date-only registry", "Timestamp registry"]);

    const rendered = renderDatedReviewExpiries(report);
    expect(rendered).toContain("## Dated-review expiry lookahead (14d)");
    expect(rendered).toContain("1 missing review date; 1 invalid date");
    expect(rendered).toContain("### Date-only registry");
    expect(rendered).toContain("- overdue — 2026-06-29 (expired 2d ago)");
    expect(rendered).toContain("- today — 2026-07-01 (expired today)");
    expect(rendered).toContain("- boundary-in — 2026-07-15 (in 14d)");
    expect(rendered).not.toContain("boundary-out");
    expect(rendered).toContain("- bad-date — (invalid) (invalid date)");
    expect(rendered).toContain("- staged-adapter — (missing) (missing nextReview date)");
    expect(rendered).not.toContain("staged-adapter — (invalid)");
    expect(rendered).toContain("- unix-in — 2026-07-10 (in 10d)");
    expect(rendered).not.toContain("iso-out");
    expect(rendered).not.toContain("Clean registry");
    expect(rendered).not.toContain("WARN:");

    const emptyRendered = renderDatedReviewExpiries(
      analyzeDatedReviewExpiries([{ registry: "Clean", entries: [{ id: "ok", expiresAt: "2027-01-01" }] }], nowMs),
    );
    expect(emptyRendered).toContain("Status: **OK** — 0 dated review entries expiring on or before 2026-07-15 across 1 registries.");
  });

  it("reads exported dated registries without re-declaring dates and surfaces expiring entries in the CLI digest", async () => {
    const { buildDatedReviewRegistries, collectDatedReviewExpiries, EXPIRY_LOOKAHEAD_DAYS } = await loadDigestModule();
    const sampleChain = CHAIN_MATURITY_REVIEWS_V1.find(({ chainSlug }) => chainSlug === "base")!;
    const chainExpiryMs = Date.parse(`${sampleChain.nextReviewAt}T00:00:00Z`);
    const chainItems = (now: number) => collectDatedReviewExpiries(now).groups
      .find(({ registry }) => registry.includes("CHAIN_MATURITY_REVIEWS_V1"))?.items ?? [];
    const boundary = chainExpiryMs - EXPIRY_LOOKAHEAD_DAYS * DAY_MS;
    expect(chainItems(boundary)).toContainEqual(expect.objectContaining({
      id: "base", expiryDate: sampleChain.nextReviewAt, expired: false,
    }));
    expect(chainItems(boundary - DAY_MS).some(({ id }) => id === "base")).toBe(false);
    const expired = chainItems(chainExpiryMs);
    expect(expired.find(({ id }) => id === "base")?.expired).toBe(true);
    expect(expired.some(({ id }) => id === "arbitrum" || id === "celo")).toBe(false);

    const [sampleVenueId, sampleVenue] = Object.entries(YIELD_RISK_CONFIG)[0]!;
    const venueExpiryMs = Date.parse(`${sampleVenue.reviewedAt}T00:00:00Z`) + (VENUE_RISK_SCORE_MAX_AGE_DAYS + 1) * DAY_MS;
    const venueAtBoundary = collectDatedReviewExpiries(venueExpiryMs - EXPIRY_LOOKAHEAD_DAYS * DAY_MS);
    const venueGroup = venueAtBoundary.groups.find((group) => group.registry.includes("YIELD_RISK_CONFIG"));
    expect(venueGroup?.items.some((item) => item.id === sampleVenueId)).toBe(true);

    const routeTerms = collectDatedReviewExpiries(Date.parse("2027-11-15T00:00:00Z")).groups
      .find((group) => group.registry.includes("v9RouteReviewTerms"));
    expect(routeTerms?.items).toContainEqual(expect.objectContaining({ id: "busd0-usual", expiryDate: "2027-11-23", expired: false }));

    const farFutureMs = Date.parse("2099-01-01T00:00:00Z");
    const wiredRegistries = buildDatedReviewRegistries(farFutureMs);
    for (const row of wiredRegistries) {
      expect(row).toHaveProperty("ownerSkill");
      expect(existsSync(`.agents/skills/${Reflect.get(row, "ownerSkill")}/SKILL.md`), row.registry).toBe(true);
    }
    // Inactive wrapper-allocation reviews remain wired for review-registry-wiring but emit zero renewal alerts.
    const wrapperReg = wiredRegistries.find((r) => r.registry === "Wrapper allocation reviews");
    expect(wrapperReg).toMatchObject({
      source: "shared/data/safety-score-v9/wrapper-allocation-reviews-v1.json",
      disposition: "inactive",
      entries: [],
    });
    const farFutureReport = collectDatedReviewExpiries(farFutureMs);
    const coveredRegistries = new Set(farFutureReport.groups.map((group) => group.registry));
    expect(coveredRegistries.has("Wrapper allocation reviews")).toBe(false);
    expect(coveredRegistries.has("Exit execution model reviews")).toBe(true);
    expect(coveredRegistries.has("Transfer scope reviews")).toBe(true);
    for (const marker of [
      "CHAIN_MATURITY_REVIEWS_V1",
      "STABLECOIN_PUBLICATION_WAIVERS",
      "STABLECOIN_PRICE_GAP_REVIEWS",
      "REVIEWED_SUPPLY_VALUE_REBASELINES",
      "DEPEG_NO_PARITY_QUOTE_REVIEWS",
      "DEPEG_BLIND_EVENT_REVIEWS",
      "physicalToUsd.reviewExpiresAt",
      "REGISTRY_DRIFT_ACCEPTED",
      "liveReservesConfig.suspended.reviewBy",
      "YIELD_RISK_CONFIG",
      "YIELD_DEPENDENCY_CONCENTRATION",
      "REVIEWED_CHAIN_TVL_DISPOSITIONS",
      "YIELD_OPPORTUNITY_EXCLUSIONS",
      "LIVE_RESERVE_ADAPTER_METADATA",
      "ONE_SHOT_BACKFILL_RETENTION",
      "MANUAL_OPERATOR_SCRIPTS",
      "DEBT_MODULES",
    ]) {
      const reg = wiredRegistries.find((r) => r.registry.includes(marker));
      expect(reg, marker).toBeDefined();
      if (reg?.entries.length) expect(coveredRegistries.has(reg.registry), marker).toBe(true);
    }

    const expectedMissingStaged = Object.entries(LIVE_RESERVE_ADAPTER_METADATA)
      .filter(([, descriptor]) => {
        const provenance = descriptor.provenance as { status?: string; nextReview?: string };
        return provenance.status === "staged" && !provenance.nextReview;
      })
      .map(([id]) => id)
      .sort();
    const stagedReport = collectDatedReviewExpiries(Date.parse("2026-12-28T00:00:00Z"));
    expect(stagedReport.totalInvalid).toBe(0);
    expect(stagedReport.totalMissingDate).toBe(expectedMissingStaged.length);
    const stagedGroup = stagedReport.groups.find((group) => group.registry.includes("LIVE_RESERVE_ADAPTER_METADATA"));
    if (expectedMissingStaged.length > 0) {
      expect(stagedGroup?.items.filter((item) => item.missingDateLabel).map((item) => [item.id, item.missingDateLabel])).toEqual(
        expectedMissingStaged.map((id) => [id, "missing nextReview date"]),
      );
    }

    const cliReport = renderDigest({
      nowIso: new Date(boundary).toISOString(),
      coins: [{ ...coin("paused"), liveReservesConfig: { suspended: { reviewBy: sampleChain.nextReviewAt } } }],
    });
    expect(cliReport).toContain("label:ops:tracker");
    expect(cliReport).toContain("— safety-score-curation");
    const expirySection = cliReport.split("## Dated-review expiry lookahead (14d)")[1];
    expect(expirySection).toContain(`- paused — ${sampleChain.nextReviewAt} (in 14d)`);
    expect(expirySection).toContain("CHAIN_MATURITY_REVIEWS_V1");
    expect(expirySection).toContain(`- ${sampleChain.chainSlug} — ${sampleChain.nextReviewAt} (in 14d)`);
    if (expectedMissingStaged.length > 0) {
      const sampleStaged = expectedMissingStaged[0]!;
      expect(expirySection).toContain(`- ${sampleStaged} — (missing) (missing nextReview date)`);
      expect(expirySection).not.toContain(`${sampleStaged} — (invalid)`);
    }

    const { measureTrackedDirectorySizes, renderTrackedDirectorySizes } = await loadDigestModule();
    const dirSizes = measureTrackedDirectorySizes(process.cwd(), 5);
    expect(dirSizes.available).toBe(true);
    expect(dirSizes.totalBytes).toBeGreaterThan(0);
    expect(dirSizes.directories).toHaveLength(5);
    const renderedSizes = renderTrackedDirectorySizes(dirSizes);
    expect(renderedSizes).toContain("## Tracked directory sizes (top 5)");
    expect(renderedSizes).toContain("| Directory | Size | Files | Share |");

    const nonGitDir = mkdtempSync(join(tmpdir(), "pharos-digest-nogit-"));
    try {
      const unavailableSizes = measureTrackedDirectorySizes(nonGitDir, 5);
      expect(unavailableSizes.available).toBe(false);
      expect(unavailableSizes.reason).toBeTruthy();
      expect(renderTrackedDirectorySizes(unavailableSizes)).toContain(unavailableSizes.reason);
    } finally {
      rmSync(nonGitDir, { recursive: true, force: true });
    }
  });

  type Entry = { id: string; expiresAt: string | number; note?: string };
  type Registry = { registry: string; entries: Entry[] };
  type Reviews = {
    scoreReviewEntries: (reviews: object[], isInactive: (id?: string) => boolean) => Entry[];
    buildRedemptionReviewRegistries: (configs: object, isInactive: (id?: string) => boolean) => Registry[];
    buildDatedReviewRegistries: (horizonMs: number, nowMs?: number, coins?: object[]) => Registry[];
  };
  const loadReviews = async () => (await loadDigestModule()) as unknown as Reviews;
  const FAR = Date.parse("2099-01-01T00:00:00Z");

  it("drops reviews of inactive coins by either id and keeps model-wide, unknown and active ones", async () => {
    const { scoreReviewEntries, buildDatedReviewRegistries } = await loadReviews();
    const expiresAt = "2027-01-01";
    const inactive = (id?: string) => id === "frozen-coin" || id === "delisted-coin";
    expect(scoreReviewEntries([
      { modelId: "erc4626", identity: { assetId: "frozen-coin" }, expiresAt },
      { assetId: "delisted-coin", deployments: [{ expiresAt }] },
      { assetId: "live-coin", identity: { assetId: "frozen-coin" }, expiresAt },
      { modelId: "erc4626", identity: { assetId: "live-coin" }, expiresAt },
      { modelId: "model-wide", identity: { deployment: "ethereum:0x1" }, expiresAt },
      { modelId: "model-only", expiresAt },
      { assetId: "unknown-coin", deployments: [{ expiresAt }] },
    ], inactive).map(({ id }) => id)).toEqual(["live-coin:erc4626", "model-wide", "model-only", "unknown-coin.deployments.0"]);

    // The same coin leaves and returns with its status in the real registries.
    const ids = (label: string, coins?: object[]) => buildDatedReviewRegistries(FAR, FAR, coins)
      .find(({ registry }) => registry.startsWith(label))!.entries.map(({ id }) => id);
    const sbold = "sbold-k3-capital:erc4626-instant";
    expect(ids("Exit execution model reviews")).toContain(sbold);
    expect(ids("Exit execution model reviews", [])).toContain(sbold);
    for (const status of ["frozen", "delisted", "quarantined", "pre-launch"]) {
      expect(ids("Exit execution model reviews", [coin("sbold-k3-capital", { status })])).not.toContain(sbold);
    }
    const reviewed = (status: string) => coin("x", { status, mintAuthority: { review: { expiresAt } }, listingStatusReview: { reviewBy: expiresAt } });
    expect([ids("Mint authority", [reviewed("active")]), ids("Mint authority", [reviewed("delisted")])]).toEqual([["x.review"], []]);
    expect(ids("Listing status", [reviewed("quarantined")])).toEqual(["x"]);
  });

  it("lists route and term reviews apart, through the last second V9 admits", async () => {
    const { buildRedemptionReviewRegistries } = await loadReviews();
    const { analyzeDatedReviewExpiries, renderDatedReviewExpiries } = await loadDigestModule();
    const registries = buildRedemptionReviewRegistries({
      both: { reviewedAt: "2026-03-23", v9RouteReviewTerms: { reviewedAt: "2026-03-25" } },
      "route-only": { reviewedAt: "2026-03-23", v9RouteReviewTerms: {} },
      undated: {}, gone: { reviewedAt: "2026-03-23", v9RouteReviewTerms: { reviewedAt: "2026-03-23" } },
    }, (id) => id === "gone");
    expect(registries.map(({ registry, entries }) => [registry.split(" (")[0], entries.map(({ id }) => id)]))
      .toEqual([["Redemption route reviews", ["both", "route-only"]], ["Redemption route terms", ["both"]]]);
    // clock - reviewedAt <= 365 days is still admitted.
    const lastAdmitted = Date.parse("2026-03-23T00:00:00Z") + 365 * DAY_MS;
    const at = (nowMs: number) => analyzeDatedReviewExpiries(registries, nowMs).groups.map(({ items }) => items.map(({ id, expired }) => [id, expired]));
    expect(at(lastAdmitted)).toEqual([[["both", false], ["route-only", false]], [["both", false]]]);
    expect(at(lastAdmitted + 1_000)).toEqual([[["both", true], ["route-only", true]], [["both", false]]]);
    // The lookahead includes its own last second too.
    expect(at(lastAdmitted + 1_000 - 14 * DAY_MS)).toEqual([[["both", false], ["route-only", false]]]);
    expect(at(lastAdmitted - 14 * DAY_MS)).toEqual([]);
    expect(renderDatedReviewExpiries(analyzeDatedReviewExpiries(registries, lastAdmitted))).toContain("- both — 2027-03-23 (in 1d)\n- route-only — 2027-03-23");
  });

  it("covers every dated active redemption config and keeps the bUSD0 maturity instruction", async () => {
    const { buildDatedReviewRegistries } = await loadReviews();
    const { collectDatedReviewExpiries, renderDatedReviewExpiries } = await loadDigestModule();
    const configs = Object.entries(REDEMPTION_BACKSTOP_CONFIGS);
    const [routes, terms] = ["Redemption route reviews", "Redemption route terms"].map((label) =>
      buildDatedReviewRegistries(FAR, FAR, []).find(({ registry }) => registry.startsWith(label))!.entries);
    expect(routes!.map(({ id }) => id)).toEqual(configs.filter(([, config]) => config.reviewedAt).map(([id]) => id));
    expect(terms!.map(({ id }) => id)).toEqual(configs.filter(([, config]) => config.v9RouteReviewTerms?.reviewedAt).map(([id]) => id));

    const { reviewedAt, settlementDelaySec } = REDEMPTION_BACKSTOP_CONFIGS["busd0-usual"]!.v9RouteReviewTerms!;
    const report = renderDatedReviewExpiries(collectDatedReviewExpiries(Date.parse(`${reviewedAt}T00:00:00Z`) + 360 * DAY_MS));
    const line = report.split("### Redemption route terms")[1]!.split("\n").find((row) => row.startsWith("- busd0-usual"))!;
    expect(line).toContain("recalculate settlementDelaySec as the time left from the new review to maturity");
    // The stated maturity is the one that the reviewed delay counts down to.
    const maturity = Number(/getEndTime\(\) (\d+)/.exec(line)![1]);
    expect(maturity - Date.parse(`${reviewedAt}T00:00:00Z`) / 1_000).toBe(settlementDelaySec);
    expect(new Date(maturity * 1_000).toISOString()).toContain("2028-06-11T11:30");
  });
});
