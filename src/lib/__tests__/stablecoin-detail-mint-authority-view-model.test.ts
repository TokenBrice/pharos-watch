import { describe, expect, it } from "vitest";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { makeStablecoinMeta } from "@shared/test-utils/stablecoin";
import type {
  MintAuthorityClientControlSummary,
  MintAuthorityClientSummary,
  MintAuthorityCoverageSummary,
} from "@shared/types/stablecoin-client-meta";
import {
  buildMintAuthorityDetailViewModel,
  type MintAuthorityDetailControlViewModel,
} from "../stablecoin-detail-mint-authority-view-model";
import { buildStablecoinDetailClientCoin, type StablecoinDetailCoinMeta } from "../stablecoin-detail-client-coin";
import {
  makePublishedIssuanceSummary,
  makePublishedProcessDiagnostic,
} from "@shared/lib/__tests__/safety-score-v9-fixtures.test-support";
import type { V1005ProcessDiagnostic } from "@shared/types/safety-score-v9-facts";
import { SafetyScoreV9IssuanceSummarySchema } from "@shared/types/safety-score-v9-public-breakdowns";
import { MAX_MINT_AUTHORITY_DETAIL_CONTROLS } from "../stablecoin-detail-mint-authority-client";
import type { MintAuthorityProcessDiagnosticViewModel } from "../stablecoin-detail-mint-authority-view-model";
import {
  groupMintIssuanceDiagnostics,
  humanizeDiagnosticField,
} from "../mint-issuance-diagnostics";
import {
  buildMintAuthorityVerdict,
  describeMintGateControls,
  formatMintTimelockDelay,
  type MintAuthorityVerdictControl,
  type MintAuthorityVerdictInput,
} from "../mint-authority-verdict";
import { resolveMintAuthorityStatus, resolveMintAuthorityScoreDisplay } from "../mint-authority-display";

function makeMintAuthorityCoin(
  summary: MintAuthorityClientSummary,
  overrides: Partial<StablecoinDetailCoinMeta> = {},
): StablecoinDetailCoinMeta {
  return {
    ...makeStablecoinMeta({ id: "mint-authority-fixture" }),
    mintAuthoritySummary: summary,
    ...overrides,
  };
}

function makeControlCoin(control: MintAuthorityClientControlSummary): StablecoinDetailCoinMeta {
  return makeMintAuthorityCoin({
    mintPath: "permissioned-minter",
    authorityPosture: "bounded-admin",
    confidence: "verified",
    summary: "Minting is controlled by published admin accounts.",
    controls: [control],
  });
}

describe("mint-authority detail view-model builder", () => {
  it("keeps unavailable publication distinct from a settled unrated component", () => {
    const coin = makeControlCoin({
      label: "Minter", role: "direct-minter", authorityType: "contract", directMintAbility: "direct",
    });
    const unavailable = buildMintAuthorityDetailViewModel(coin);
    expect(unavailable.score).toMatchObject({
      publicationAvailable: false, score: null, compactLabel: "Mint score unavailable", bandLabel: "Unavailable",
    });
    expect(unavailable.verdict).not.toContain("Not rated");
    expect(unavailable.verdict).toContain("mint");
    const unrated = buildMintAuthorityDetailViewModel(coin, { mint: null, caps: [] });
    expect(unrated.score).toMatchObject({
      publicationAvailable: true, score: null, compactLabel: "NR", bandLabel: "NR",
    });
    expect(unrated.verdict).toMatch(/^Not rated —/);
    const rated = buildMintAuthorityDetailViewModel(coin, {
      mint: { score: 35, posture: "unbounded-adverse" }, caps: [],
    });
    expect(rated.score).toMatchObject({
      publicationAvailable: true, score: 35, compactLabel: "35 · Exposed", bandLabel: "Exposed",
    });
    // The pill and the ladder name the band; the verdict states the mechanism only.
    expect(rated.verdict).not.toContain("Exposed");
    expect(rated.verdict).toMatch(/^[A-Z]/);
    // A first read in flight (the prerender included) is pending, not unavailable.
    const pending = buildMintAuthorityDetailViewModel(coin, null, { publicationPending: true });
    expect(pending.score).toMatchObject({
      publicationAvailable: false, score: null, compactLabel: "Mint score loading", bandLabel: "Loading",
    });
    expect(pending.score?.detail).not.toContain("unavailable");
    expect(buildMintAuthorityDetailViewModel(coin, { mint: null, caps: [] }, { publicationPending: true }).score)
      .toMatchObject({ publicationAvailable: true, compactLabel: "NR" });
  });

  it("reads a reviewed no-privileged-mint asset without a native component as Hardened", () => {
    // An immutable, user-collateralized CDP (BOLD) publishes no native mint
    // component; its only mint rows are bridged-token mints on other chains,
    // which never stand in for the asset's own authority.
    const coin = makeMintAuthorityCoin({
      mintPath: "immutable-user-collateralized",
      authorityPosture: "none-resolved",
      confidence: "verified",
      summary: "Users mint against collateral in immutable contracts.",
      controls: [{ label: "Borrower operations", role: "direct-minter", authorityType: "contract", directMintAbility: "none" }],
    });
    const view = buildMintAuthorityDetailViewModel(coin, { mint: null, caps: [] });
    expect(view.score).toMatchObject({
      publicationAvailable: true,
      score: null,
      bandKey: "hardened",
      bandLabel: "Hardened",
      compactLabel: "Hardened · no privileged mint",
    });
    // "Hardened" lives in the pill and on the ladder, "no privileged minter" on the rail.
    expect(view.verdict).toBe("Users mint TEST against collateral in immutable contracts; no privileged mint authority was found.");
    expect(view.authorityPostureLabel).toBe("No privileged minter");
    // A reviewed authority path without a published component stays NR.
    const unrated = buildMintAuthorityDetailViewModel(makeControlCoin({
      label: "Minter", role: "direct-minter", authorityType: "contract", directMintAbility: "direct",
    }), { mint: null, caps: [] });
    expect(unrated.score).toMatchObject({ bandLabel: "NR", compactLabel: "NR" });
  });

  it("uses only compact mint-authority summaries for client detail presentation", () => {
    const fullCoin = TRACKED_META_BY_ID.get("usdc-circle");
    expect(fullCoin?.mintAuthority).toBeDefined();
    const coinWithServerOnlyResearch = {
      ...fullCoin!,
      blacklistabilityReview: { sentinel: true } as never,
      bridgeRouteRisk: { sentinel: true } as never,
      custodyProfile: { sentinel: true } as never,
      dependencyReview: { sentinel: true } as never,
      implementationLaunchDate: "2026-01-01",
      mechanismArchetypeReview: { sentinel: true } as never,
      oracleRisk: { sentinel: true } as never,
      reserveReview: { sentinel: true } as never,
    };
    const clientCoin = buildStablecoinDetailClientCoin(coinWithServerOnlyResearch);

    expect(buildMintAuthorityDetailViewModel(fullCoin!).status).toBe("not-reviewed");
    for (const serverOnlyField of [
      "blacklistabilityReview",
      "bridgeRouteRisk",
      "custodyProfile",
      "dependencyReview",
      "implementationLaunchDate",
      "mechanismArchetypeReview",
      "mintAuthority",
      "oracleRisk",
      "reserveReview",
    ]) {
      expect(serverOnlyField in coinWithServerOnlyResearch).toBe(true);
      expect(serverOnlyField in clientCoin).toBe(false);
    }
    expect(clientCoin.mintAuthoritySummary).toBeDefined();
    expect(buildMintAuthorityDetailViewModel(clientCoin).status).toBe("reviewed");
  });

  it.each(["dai-makerdao", "usds-sky"])("bounds %s before the client boundary without shipping execution evidence", (id) => {
    const fullCoin = TRACKED_META_BY_ID.get(id)!;
    const clientCoin = buildStablecoinDetailClientCoin(fullCoin);
    const summary = clientCoin.mintAuthoritySummary!;
    const view = buildMintAuthorityDetailViewModel(clientCoin);

    expect(summary.controls).toHaveLength(MAX_MINT_AUTHORITY_DETAIL_CONTROLS);
    expect(summary.totalControlCount).toBe(fullCoin.mintAuthority!.controls!.length);
    expect(summary.controlCensusUrl).toContain(`/mint-authority/${id}.json`);
    expect(view.controls).toHaveLength(MAX_MINT_AUTHORITY_DETAIL_CONTROLS);
    expect(view.totalControlCount).toBe(summary.totalControlCount);
    expect(view.controlCensusUrl).toBe(summary.controlCensusUrl);
    for (const serverOnlyField of ["executionCertificates", "authorityGraph", "executionClassRef", "evidenceRefIds"]) {
      expect(JSON.stringify(clientCoin)).not.toContain(`"${serverOnlyField}"`);
    }
  });

  it("preserves ordinary control order and omits overflow metadata", () => {
    const fullCoin = TRACKED_META_BY_ID.get("usdc-circle")!;
    const clientCoin = buildStablecoinDetailClientCoin(fullCoin);
    const view = buildMintAuthorityDetailViewModel(clientCoin);
    expect(clientCoin.mintAuthoritySummary!.controls!.map((control) => control.label))
      .toEqual(fullCoin.mintAuthority!.controls!.map((control) => control.label));
    expect(view.controls.map((control) => control.label)).toEqual(fullCoin.mintAuthority!.controls!.map((control) => control.label));
    expect(clientCoin.mintAuthoritySummary).not.toHaveProperty("totalControlCount");
    expect(view).not.toHaveProperty("totalControlCount");
  });

  it("prioritizes direct minting in overflowing view models and retains omitted-control diagnostics", () => {
    const controls: MintAuthorityClientControlSummary[] = Array.from({ length: MAX_MINT_AUTHORITY_DETAIL_CONTROLS }, (_, index) => ({
      label: `Non-minting control ${index}`, role: "other", authorityType: "contract", directMintAbility: "none",
      chain: "ethereum", address: `0x${index.toString(16).padStart(40, "0")}`,
    }));
    const omittedRef = `ethereum:${controls.at(-1)!.address}`;
    controls.push({ label: "Direct minter", role: "direct-minter", authorityType: "contract", directMintAbility: "direct",
      chain: "ethereum", address: `0x${"a".repeat(40)}` });
    const diagnostic = makePublishedProcessDiagnostic({ code: "runtime-unmatched", gate: "H0", controlRef: omittedRef,
      pathId: null, classId: "omitted-class", memberRef: omittedRef, field: "runtimeHash", evidenceRefIds: [] });
    const view = buildMintAuthorityDetailViewModel(makeMintAuthorityCoin({
      mintPath: "permissioned-minter", authorityPosture: "unknown", confidence: "manual-review",
      summary: "Large reviewed control census.", controls,
    }), { mint: null, caps: [], issuanceSummary: makePublishedIssuanceSummary({}, [diagnostic]) });
    expect(view.controls).toHaveLength(MAX_MINT_AUTHORITY_DETAIL_CONTROLS);
    expect(view.controls[0]!.label).toBe("Direct minter");
    expect(view.totalControlCount).toBe(controls.length);
    expect(view.processDiagnostics).toContainEqual(expect.objectContaining({ classId: "omitted-class" }));
    expect(controls[0]!.label).toBe("Non-minting control 0");
  });

  it("renders the published V9 mint component instead of a curated recomputation", () => {
    const coin = TRACKED_META_BY_ID.get("steakusdt-steakhouse");
    expect(coin).toBeDefined();

    // 9.1: curated parent metadata no longer changes the mint score — the
    // inheritance blend lived in the retired standalone engine.
    const published = { mint: { score: 70, posture: "partially-bounded-admin" }, caps: [] };
    const withoutRichParent = buildMintAuthorityDetailViewModel(
      buildStablecoinDetailClientCoin(coin!),
      published,
    );
    const withRichParent = buildMintAuthorityDetailViewModel(
      buildStablecoinDetailClientCoin(coin!, { parentById: TRACKED_META_BY_ID }),
      published,
    );

    expect(withoutRichParent.score).toMatchObject({ score: 70, bandLabel: "Governed" });
    expect(withRichParent.score).toEqual(withoutRichParent.score);
  });

  it("projects mint-authority review gaps into the detail view model", () => {
    const viewModel = buildMintAuthorityDetailViewModel(makeMintAuthorityCoin({
      mintPath: "issuer-direct-mint",
      authorityPosture: "concentrated-admin",
      confidence: "manual-review",
      summary: "Issuer backend can mint after off-chain approval.",
      sourceFreeRationale: "Issuer API roles were described in docs but no contract source is published.",
      unresolvedQuestions: ["Confirm whether the backend signer can be rotated without governance."],
    }));

    expect(viewModel).toMatchObject({
      status: "reviewed",
      sourceFreeRationale: "Issuer API roles were described in docs but no contract source is published.",
      unresolvedQuestions: ["Confirm whether the backend signer can be rotated without governance."],
    });
  });

  it("keeps adverse authority Exposed at both qualities while preserving its separate reconciliation question", () => {
    const coin = makeMintAuthorityCoin({
      mintPath: "issuer-direct-mint",
      authorityPosture: "unbounded-adverse",
      confidence: "verified",
      summary: "Reviewed economically unbounded issuer mint authority.",
      unresolvedQuestions: ["Whole-supply reconciliation remains unverified."],
    });
    for (const score of [25, 35]) {
      expect(buildMintAuthorityDetailViewModel(coin, {
        mint: { score, posture: "unbounded-adverse" }, caps: [],
      })).toMatchObject({
        authorityPostureLabel: "Unbounded, adverse authority",
        authorityPostureTone: "elevated",
        score: { score, bandLabel: "Exposed" },
        unresolvedQuestions: ["Whole-supply reconciliation remains unverified."],
        mintIncidents: [],
      });
    }
  });

  it("keeps prudential-alone and recurring reconciliation in the same Managed band without claiming both", () => {
    const coin = makeMintAuthorityCoin({
      mintPath: "issuer-direct-mint",
      authorityPosture: "unbounded-reconciled",
      confidence: "verified",
      summary: "Prudential supervision is established; reconciliation remains unresolved.",
      unresolvedQuestions: ["Confirm recurring whole-supply reconciliation."],
    });
    for (const score of [55, 70, 80]) {
      expect(buildMintAuthorityDetailViewModel(coin, {
        mint: { score, posture: "unbounded-reconciled" }, caps: [],
      })).toMatchObject({
        authorityPostureLabel: "Unbounded, reconciled or prudentially supervised",
        authorityPostureTone: "elevated",
        score: { score, bandLabel: "Managed" },
        unresolvedQuestions: ["Confirm recurring whole-supply reconciliation."],
      });
    }
  });

  it.each([
    {
      label: "a Safe with a published threshold",
      control: {
        chain: "ethereum",
        address: "0x123400000000000000000000000000000000abcd",
        label: "Issuer Safe",
        role: "minter-admin",
        authorityType: "safe",
        directMintAbility: "can-authorize",
        threshold: 2,
        signerCount: 3,
        modulesOrGuardsStatus: "none-detected",
      },
      expected: {
        locationLabel: "ethereum / 0x123400...00abcd",
        fullLocationLabel: "ethereum / 0x123400000000000000000000000000000000abcd",
        addressUrl: "https://etherscan.io/address/0x123400000000000000000000000000000000abcd",
        securitySetupLabel: "Safe, 2/3 threshold",
        thresholdLabel: "2/3 threshold",
        modulesOrGuardsLabel: "No modules or guards detected",
        custodyLabel: null,
      },
    },
    {
      label: "a single operator key",
      control: {
        chain: "ethereum",
        address: "0x123400000000000000000000000000000000abcd",
        label: "Operator key",
        role: "direct-minter",
        authorityType: "eoa",
        directMintAbility: "direct",
      },
      expected: {
        securitySetupLabel: "Externally owned account",
        custodyLabel: "Single-key address - custody unverifiable",
        modulesOrGuardsLabel: null,
      },
    },
    {
      label: "a role-gated minter contract",
      control: {
        chain: "ethereum",
        address: "0x567800000000000000000000000000000000abcd",
        label: "Minter contract",
        role: "direct-minter",
        authorityType: "contract",
        directMintAbility: "direct",
        modulesOrGuardsStatus: "not-applicable",
      },
      expected: { securitySetupLabel: "Contract", modulesOrGuardsLabel: null, custodyLabel: null },
    },
    {
      label: "an unresolved admin",
      control: {
        chain: "ethereum",
        address: "0x9abc00000000000000000000000000000000abcd",
        label: "Unresolved admin",
        role: "minter-admin",
        authorityType: "unknown",
        directMintAbility: "can-authorize",
        modulesOrGuardsStatus: "unknown",
      },
      expected: { modulesOrGuardsLabel: "Modules or guards unknown", custodyLabel: null },
    },
  ] as ReadonlyArray<{
    label: string;
    control: MintAuthorityClientControlSummary;
    expected: Partial<MintAuthorityDetailControlViewModel>;
  }>)("labels $label", ({ control, expected }) => {
    const viewModel = buildMintAuthorityDetailViewModel(makeControlCoin(control));

    expect(viewModel.controls[0]).toMatchObject(expected);
    // Control rows are curated descriptions; the score and band come from the
    // publication, which these fixtures do not carry.
    expect(viewModel.score).toMatchObject({ publicationAvailable: false, score: null, bandLabel: "Unavailable" });
  });

  it("keeps the mint-incident callout on the detail card", () => {
    const coin = TRACKED_META_BY_ID.get("usr-resolv");
    expect(coin).toBeDefined();

    const viewModel = buildMintAuthorityDetailViewModel(buildStablecoinDetailClientCoin(coin!));

    // `reviewedAt` is curated data that moves with every mint-authority research
    // wave (it changed in #869), so pin the pass-through contract, not the value.
    expect(viewModel.reviewedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(viewModel.mintIncidents).toHaveLength(1);
    expect(viewModel.mintIncidents[0]).toMatchObject({
      date: "2026-03-22",
      summary: expect.stringContaining("80M unbacked USR"),
      sources: expect.arrayContaining([
        expect.objectContaining({
          label: expect.any(String),
          url: expect.stringContaining("https://"),
        }),
      ]),
    });
  });

  it("resolves the inheritance parent to its symbol and Mint Authority anchor", () => {
    const view = buildMintAuthorityDetailViewModel(buildStablecoinDetailClientCoin(TRACKED_META_BY_ID.get("susde-ethena")!));
    expect(view.inheritedFrom).toEqual({ symbol: "USDe", href: "/stablecoin/usde-ethena/#mint-authority" });
    expect(view.verdict).toContain("sUSDe wraps USDe and inherits its mint risk");
  });
});

describe("published operational-governance detail", () => {
  it("renders an explicitly unbounded neutral H label with the published Governed55 score", () => {
    const coin = makeMintAuthorityCoin({ mintPath: "user-collateralized-governed",
      authorityPosture: "unbounded-operationally-governed", confidence: "verified", summary: "Reviewed operational envelopes." });
    const view = buildMintAuthorityDetailViewModel(coin, {
      mint: { score: 55, posture: "unbounded-operationally-governed" }, caps: [],
    });
    expect(view).toMatchObject({ authorityPostureLabel: "Unbounded, operationally governed",
      authorityPostureTone: "neutral", score: { score: 55, bandLabel: "Governed" }, processMetrics: [] });
  });

  it("matches normalized control identity rather than labels/index and keeps null/unmatched failures visible at NR", () => {
    const address = `0x${"a".repeat(40)}`;
    const ref = `ethereum:${address}`;
    const missing: V1005ProcessDiagnostic = { code: "runtime-unmatched", gate: "H0", controlRef: ref,
      pathId: "redo", classId: "keeper-class", memberRef: ref, field: "runtimeHash", evidenceRefIds: ["code-read"] };
    const failed: V1005ProcessDiagnostic = { ...missing, code: "operational-screen-failed", gate: "H3",
      controlRef: null, pathId: null, classId: null, memberRef: null, field: "operationalExposurePpm" };
    const orphanRef = `ethereum:0x${"b".repeat(40)}`;
    const unsampledRef = `ethereum:0x${"d".repeat(40)}`;
    const missingGroup = makePublishedProcessDiagnostic(missing, { count: 4, controlRefs: [ref, orphanRef, unsampledRef] });
    const failedGroup = makePublishedProcessDiagnostic(failed);
    const coin = makeMintAuthorityCoin({ mintPath: "user-collateralized-governed", authorityPosture: "unknown",
      confidence: "manual-review", summary: "Incomplete process evidence.", controls: [
        { label: "Same label", role: "direct-minter", authorityType: "contract", directMintAbility: "direct",
          chain: "ethereum", address: `0x${"c".repeat(40)}` },
        { label: "Same label", role: "direct-minter", authorityType: "contract", directMintAbility: "direct",
          chain: "ethereum", address: address.toUpperCase().replace("0X", "0x") },
        { label: "Same label", role: "direct-minter", authorityType: "contract", directMintAbility: "direct",
          chain: "ethereum", address: `0x${"d".repeat(40)}` },
      ] });
    const view = buildMintAuthorityDetailViewModel(coin, { mint: null, caps: [],
      issuanceSummary: makePublishedIssuanceSummary({}, [missingGroup, failedGroup]) });
    expect(view.score?.score).toBeNull();
    expect(view.controls[0]!.processDiagnostics).toEqual([]);
    expect(view.controls[1]!.processDiagnostics).toEqual([expect.objectContaining({ ...missingGroup, statusLabel: "Missing evidence" })]);
    expect(view.controls[2]!.processDiagnostics).toEqual([expect.objectContaining({ ...missingGroup, statusLabel: "Missing evidence" })]);
    expect(view.processMetrics).toContainEqual({ label: "Actual operational exercise delay", value: "0 s" });
    expect(view.processDiagnostics).toEqual([
      expect.objectContaining({ ...missingGroup, statusLabel: "Missing evidence" }),
      expect.objectContaining({ ...failedGroup, statusLabel: "Failed screen" }),
    ]);
    expect(view.processMetrics).toContainEqual({ label: "Discretionary public delay", value: "172800 s" });
    expect(view.processMetrics).toContainEqual({ label: "Max annual interest growth", value: "500000 ppm / year" });
  });

  it("distinguishes proved absence of envelope transitions from a missing public-delay measurement", () => {
    const coin = makeMintAuthorityCoin({ mintPath: "user-collateralized-governed", authorityPosture: "unknown",
      confidence: "manual-review", summary: "Reviewed path inventory." });
    const absent = buildMintAuthorityDetailViewModel(coin, { mint: null, caps: [],
      issuanceSummary: makePublishedIssuanceSummary({ envelopeTransitionPathCount: 0, minEnvelopeRaisePublicDelaySec: null }) });
    expect(absent.processMetrics).toContainEqual({ label: "Envelope-raise public delay", value: "Not applicable (no envelope-transition paths)" });
    const unknown = buildMintAuthorityDetailViewModel(coin, { mint: null, caps: [],
      issuanceSummary: makePublishedIssuanceSummary({ envelopeTransitionPathCount: 1, minEnvelopeRaisePublicDelaySec: null }) });
    expect(unknown.processMetrics).toContainEqual({ label: "Envelope-raise public delay", value: "Unproved" });
    expect(unknown.score?.score).toBeNull();
  });

  it("shows the measured interval as inapplicable only when no recurring path is funded", () => {
    const coin = makeMintAuthorityCoin({ mintPath: "user-collateralized-governed", authorityPosture: "unknown",
      confidence: "manual-review", summary: "Reviewed recurring funding." });
    const summary = makePublishedIssuanceSummary({ fundedKeeperRecurringPathCount: 0,
      minKeeperRecurringIntervalSec: null, maxKeeperRepeatRewardSupplyPpmPer86400Sec: 0,
      keeperSupplyScreenBasis: { nativeSupplyRaw: "1000000", maxFixedRewardRaw: "10",
        maxRepeatRewardRawPer86400Sec: "0", nativeUnits: "native" } });
    const unfunded = buildMintAuthorityDetailViewModel(coin, { mint: null, caps: [], issuanceSummary: summary });
    expect(unfunded.processMetrics).toContainEqual({ label: "Funded recurring keeper paths", value: "0 / 1" });
    expect(unfunded.processMetrics).toContainEqual({ label: "Minimum recurring keeper interval", value: "Not applicable (no funded recurring paths)" });
    const funded = buildMintAuthorityDetailViewModel(coin, { mint: null, caps: [],
      issuanceSummary: makePublishedIssuanceSummary({ minKeeperRecurringIntervalSec: null }) });
    expect(funded.processMetrics).toContainEqual({ label: "Minimum recurring keeper interval", value: "Unproved" });
    expect(funded.score?.score).toBeNull();
  });

  it("keeps the grouped diagnostics as the only reason ledger beside the governance measurements", () => {
    // GHO's live shape: governance reason counts tally distinct reason strings
    // (economic reach 24, voting control 6) on a different basis from the
    // diagnostic findings (28 and 13), so they must not print beside them.
    const governance = {
      coverage: "incomplete", governorAuthorityKey: `ethereum:0x${"5".repeat(40)}`, decisionRule: "affirmative-vote",
      minUnavoidableDelaySec: null, votingPower: "past-block-checkpoint", vetoQuorumBps: null, vetoOverride: null,
      enumerable: true,
      votingControl: {
        observationState: "unknown", qualified: false, largestSingleControllerShareBps: null,
        affiliatedAggregateShareBps: null, affiliatedUnilateralRouteCount: 0,
        unknownAboveThresholdVoteOwnershipControllerCount: 0, otherHolderVoteOperatorControllerCount: 0,
        privilegedVoteCreation: "unknown", forcedDelegation: "unknown", censusReconciliationCount: 5,
        unreconciledCensusCount: 5,
      },
      incompleteReasonCount: 40, nonGovernorUnboundedPathCount: 0, diagnosticCount: 41,
      incompleteReasonCounts: [
        { code: "economic-reach-unclosed", count: 24 },
        { code: "execution-inventory-incomplete", count: 10 },
        { code: "voting-control-unproved", count: 6 },
      ],
    };
    const reach: V1005ProcessDiagnostic = { code: "economic-reach-unclosed", gate: "shared", controlRef: null,
      pathId: null, classId: null, memberRef: null, field: "executionScope", evidenceRefIds: [] };
    const summary = SafetyScoreV9IssuanceSummarySchema.parse({
      governance,
      diagnostics: [makePublishedProcessDiagnostic(reach, { count: 28 })],
    });
    const coin = makeMintAuthorityCoin({ mintPath: "facilitator-bucket-mint", authorityPosture: "unbounded-adverse",
      confidence: "verified", summary: "Facilitators mint within bucket caps." });
    const view = buildMintAuthorityDetailViewModel(coin, { mint: null, caps: [], issuanceSummary: summary });

    expect(view.processDiagnostics.reduce((sum, row) => sum + row.count, 0)).toBe(28);
    expect(view.processMetrics.some((metric) => /finding/i.test(metric.value))).toBe(false);
    expect(view.processMetrics.some((metric) => /\b(24|6|10)\b/.test(metric.value))).toBe(false);
    // The governance measurements themselves stay, unproved rather than zero.
    expect(view.processMetrics).toContainEqual({ label: "Actual governed-path delay", value: "Unproved" });
  });
});

const GOVERNOR_REF = `ethereum:0x${"a".repeat(40)}`;
const MINTER_REF = `ethereum:0x${"b".repeat(40)}`;

function diagnostic(
  row: Pick<V1005ProcessDiagnostic, "code" | "gate" | "field"> & Partial<V1005ProcessDiagnostic>,
  statusLabel: MintAuthorityProcessDiagnosticViewModel["statusLabel"],
  overrides: Parameters<typeof makePublishedProcessDiagnostic>[1] = {},
): MintAuthorityProcessDiagnosticViewModel {
  const published = makePublishedProcessDiagnostic({
    controlRef: GOVERNOR_REF, pathId: null, classId: null, memberRef: null, evidenceRefIds: [], ...row,
  }, overrides);
  return {
    ...published,
    key: JSON.stringify([published.gate, published.code, published.classId, published.field]),
    statusLabel,
  };
}

/** GHO-shaped input: one reason split across per-route field paths. */
const PER_ROUTE_CENSUS = [1, 2, 3, 4, 5].map((route) => diagnostic({
  code: "voting-census-unreconciled", gate: "D32", field: `routes.aave-l1-unopposed-${route}.controllerPowers`,
}, "Missing evidence"));

describe("groupMintIssuanceDiagnostics", () => {
  it("collapses groups that share a status and reason into one counted row", () => {
    const view = groupMintIssuanceDiagnostics(PER_ROUTE_CENSUS);

    expect(view.groups).toHaveLength(1);
    expect(view.groups[0]).toMatchObject({ count: 5, controlCount: 1, processLevel: false });
    // The per-route paths differ only by evaluator id, so they merge into one field row.
    expect(view.groups[0]!.fields).toEqual([{ label: expect.any(String), count: 5 }]);
  });

  it("conserves the published finding total and orders failures before missing proof", () => {
    const failed = diagnostic({ code: "governor-not-governance", gate: "shared", field: "authorityGraph.governorNodeId",
      controlRef: null }, "Failed gate");
    const reach = diagnostic({ code: "economic-reach-unclosed", gate: "shared", field: "executionScope" },
      "Missing evidence", { count: 10 });
    const input = [...PER_ROUTE_CENSUS, reach, failed];
    const view = groupMintIssuanceDiagnostics(input);

    expect(view.total).toBe(input.reduce((sum, row) => sum + row.count, 0));
    expect(view.groups.map((group) => group.status)).toEqual(["Failed gate", "Missing evidence", "Missing evidence"]);
    expect(view.groups[0]!.processLevel).toBe(true);
    expect(view.statusCounts).toEqual([
      { status: "Failed gate", count: 1 },
      { status: "Missing evidence", count: 15 },
    ]);
  });

  it("keeps one reason split by status apart", () => {
    const missing = diagnostic({ code: "runtime-unmatched", gate: "shared", field: "runtimeHash" }, "Missing evidence");
    const note = { ...missing, key: "note", statusLabel: "Analytical note" as const };
    expect(groupMintIssuanceDiagnostics([missing, note]).groups).toHaveLength(2);
  });

  it("counts duplicate published groups once", () => {
    const row = PER_ROUTE_CENSUS[0]!;
    expect(groupMintIssuanceDiagnostics([row, row]).total).toBe(row.count);
  });

  it("names the rendered controls a finding touches and counts the rest", () => {
    const shared = diagnostic({ code: "authority-state-mismatch", gate: "shared", field: "authorityBinding" },
      "Missing evidence", { count: 3, controlRefs: [GOVERNOR_REF, MINTER_REF, `ethereum:0x${"c".repeat(40)}`] });
    const view = groupMintIssuanceDiagnostics([shared], [
      { label: "Governor", processDiagnostics: [shared] },
      { label: "Unrelated", processDiagnostics: [] },
    ]);

    expect(view.groups[0]).toMatchObject({ controlCount: 3, controlLabels: ["Governor"] });
  });

  it("keeps evidence and class facts as counts, never as ids", () => {
    const certificate = diagnostic({ code: "process-certificate-unavailable", gate: "H0", field: "issuanceProcess.coverage",
      classId: "keeper-class", evidenceRefIds: ["e1", "e10", "e100", "e2"] }, "Missing evidence");
    const [group] = groupMintIssuanceDiagnostics([certificate]).groups;

    expect(group).toMatchObject({ classCount: 1, evidenceRefCount: 4 });
    expect(JSON.stringify(group)).not.toMatch(/\be\d+\b|keeper-class|\bH0\b/);
  });
});

describe("diagnostic reader labels", () => {
  it.each([
    "routes.aave-l1-unopposed-3.controllerPowers",
    "authorityGraph.nodes.gho-control-0cb7c2a2.proofRef",
    "censuses.gho-token-local-facilitators.members",
    "authorityGraph.edges.g121",
    "routes.public-minority-delegated-0x51bf5e119031578474f0bdcf4309054c3fed1733.minorityProtection",
    "controllers.convex-pooled-votes.otherHoldersPowerRaw",
  ])("drops evaluator ids from %s", (field) => {
    const label = humanizeDiagnosticField(field);
    expect(label).not.toBeNull();
    expect(label).not.toMatch(/[.\-]|0x|\d/);
  });

});

function control(overrides: Partial<MintAuthorityVerdictControl>): MintAuthorityVerdictControl {
  return { authorityType: "contract", directMintAbility: "direct", ...overrides };
}

const BASE: MintAuthorityVerdictInput = {
  symbol: "XUSD",
  bandLabel: "Managed",
  mintPath: "issuer-direct-mint",
  authorityPosture: "unbounded-reconciled",
  controls: [],
  controlsTruncated: false,
  parentSymbol: null,
};

describe("formatMintTimelockDelay", () => {
  it.each<{ seconds: number | null; expected: string | null }>([
    { seconds: 86400, expected: "1d" },
    { seconds: 172800, expected: "2d" },
    { seconds: 3600 * 49, expected: "49h" },
    { seconds: 1800, expected: "30m" },
    { seconds: 0, expected: null },
    { seconds: null, expected: null },
  ])("formats $seconds seconds as $expected", ({ seconds, expected }) => {
    expect(formatMintTimelockDelay(seconds)).toBe(expected);
  });
});

describe("describeMintGateControls", () => {
  it("names the two strongest mint-gate groups and skips upgrade or parameter-only powers", () => {
    expect(describeMintGateControls([
      control({ authorityType: "contract", directMintAbility: "cap-limited" }),
      control({ authorityType: "issuer-backend", directMintAbility: "cap-limited" }),
      control({ authorityType: "safe", directMintAbility: "can-authorize", threshold: 5, signerCount: 10 }),
      control({ authorityType: "timelock", directMintAbility: "can-authorize", timelockDelaySec: 86400 }),
      control({ authorityType: "eoa", directMintAbility: "upgrade-only" }),
    ], false)).toBe("a 5/10 Safe and a 1d timelock");
  });

  it("counts groups, keeps a shared threshold, and picks the right article", () => {
    expect(describeMintGateControls([
      control({ authorityType: "multisig", threshold: 3, signerCount: 6 }),
      control({ authorityType: "multisig", threshold: 2, signerCount: 3 }),
    ], false)).toBe("two multisigs");
    expect(describeMintGateControls([
      control({ authorityType: "multisig", threshold: 3, signerCount: 6 }),
      control({ authorityType: "multisig", threshold: 3, signerCount: 6 }),
    ], false)).toBe("two 3/6 multisigs");
    expect(describeMintGateControls([
      control({ authorityType: "multisig", threshold: 8, signerCount: 12 }),
      control({ authorityType: "eoa", directMintAbility: "can-authorize" }),
    ], false)).toBe("an 8/12 multisig and an EOA");
  });

  it("does not name a count the bounded census cannot prove", () => {
    expect(describeMintGateControls([control({}), control({})], true)).toBe("multiple contracts");
  });

  it("returns null when no control gates minting", () => {
    expect(describeMintGateControls([control({ directMintAbility: "parameter-only" })], false)).toBeNull();
  });
});

describe("buildMintAuthorityVerdict", () => {
  it("retains reviewed path and posture without an unrated verdict when publication is unavailable", () => {
    expect(buildMintAuthorityVerdict({
      ...BASE, bandLabel: null, scoreUnavailable: true,
    })).toBe("The issuer mints XUSD directly; supply is unbounded but reconciled or supervised.");
  });


  it("states inheritance for wrappers and omits the control clause where it does not describe minting", () => {
    expect(buildMintAuthorityVerdict({
      ...BASE,
      symbol: "sXUSD",
      bandLabel: "Hardened",
      mintPath: "wrapped-or-variant-inherited",
      authorityPosture: "none-resolved-mint",
      controls: [control({})],
      parentSymbol: "XUSD",
    })).toBe("Hardened — sXUSD wraps XUSD and inherits its mint risk; no local privileged mint path was found.");
    expect(buildMintAuthorityVerdict({
      ...BASE,
      bandLabel: null,
      mintPath: "immutable-user-collateralized",
      authorityPosture: "none-resolved",
      controls: [control({})],
    })).toBe("Not rated — users mint XUSD against collateral in immutable contracts; no privileged mint authority was found.");
  });

});

function summary(overrides: Partial<MintAuthorityCoverageSummary> = {}): MintAuthorityCoverageSummary {
  return {
    mintPath: "permissioned-minter",
    authorityPosture: "bounded-admin",
    confidence: "verified",
    ...overrides,
  };
}

describe("resolveMintAuthorityStatus", () => {
  it.each(["manual-review", "unknown"] as const)("keeps unresolved native issuance Unknown at %s confidence", (confidence) => {
    const unresolved = summary({ mintPath: "unknown", authorityPosture: "unknown", confidence, controls: [] });
    expect(resolveMintAuthorityStatus(unresolved)).toMatchObject({ label: "Unknown", available: false });
    expect(resolveMintAuthorityStatus(unresolved).detail).not.toContain("Minting is user or protocol based");
  });

});

describe("operationally governed mint display", () => {
  it("shows the published55/59 Governed rung without describing immediate operation as delayed", () => {
    for (const score of [55, 59]) {
      const display = resolveMintAuthorityScoreDisplay({ score, posture: "unbounded-operationally-governed" });
      expect(display).toMatchObject({ score, bandKey: "governed", bandLabel: "Governed" });
      expect(display.detail).toContain("formula interest and activity-bound compensation can execute immediately");
      expect(display.detail).toContain("Economically unbounded.");
    }
    expect(resolveMintAuthorityScoreDisplay({ score: null, posture: "unbounded-operationally-governed" }).scoreLabel).toBe("NR");
  });
});
