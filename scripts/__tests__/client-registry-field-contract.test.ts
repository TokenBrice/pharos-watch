import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, type TestContext } from "vitest";
import {
  buildClientRegistryOutput,
  buildComplianceRegistryOutput,
  buildTelegramMiniAppCatalogOutput,
  buildWorkerRuntimeRegistryOutput,
  projectCoin,
  projectWorkerRuntimeCoin,
  projectDetailCoin,
  projectListCoin,
  projectAlerts,
  projectBlacklistStatus,
  projectGeniusProfile,
  projectMintAuthorityStatus,
  validateClientList,
  validateGeniusComplianceProjection,
  validateListProjection,
} from "../build-data/build-client-registry.mjs";
import { decodeClientList } from "@shared/lib/stablecoins/client-list";
import { TRACKED_SOURCE_COINS } from "@shared/lib/stablecoins/registry";
import { resolveMintAuthorityStatusKind } from "@shared/lib/classification/mint-authority";
import { resolveMechanismArchetype } from "@shared/lib/classification/resolve-mechanism-archetype";
import { makeStablecoinMeta } from "@shared/test-utils/stablecoin";
import { GENERATED_ARTIFACT_REGISTRY } from "../lib/automation-registry.mjs";
import {
  GENIUS_COMPLIANCE_PROFILE_FIELDS,
  STABLECOIN_CLIENT_DETAIL_FIELDS,
  STABLECOIN_CLIENT_LIST_FIELDS,
} from "@shared/types/stablecoin-client-meta";
import type {
  StablecoinClientDetailMeta,
  StablecoinClientListMeta,
  MintAuthorityCoverageSummary,
} from "@shared/types/stablecoin-client-meta";
import {
  buildStablecoinClientProjections,
  PRE_LAUNCH_HUB_MIN_COINS,
} from "../build-data/generate-stablecoin-client-projections";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import {
  buildWorkerCatalogArtifacts,
  buildWorkerStablecoinCatalog,
  renderWorkerStablecoinCatalog,
} from "../build-data/generate-worker-stablecoin-catalog";
import type { PackedRecord } from "../build-data/generate-worker-stablecoin-catalog";

function canonicalOrder(onTestFinished: TestContext["onTestFinished"], prefix: string, ids: readonly string[]) {
  const fixtureDir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(fixtureDir, { recursive: true, force: true }));
  const file = join(fixtureDir, "canonical-order.json");
  writeFileSync(file, JSON.stringify(ids));
  return file;
}

const fiatFlags = { pegCurrency: "USD", backing: "fiat", governance: "centralized" } as const;

describe("client registry field contract", () => {
  it("round-trips the list and preserves yield taxonomy and reader suspensions across both projections", () => {
    const { output, listCoins, detailOutputs } = buildClientRegistryOutput();
    const list = decodeClientList(JSON.parse(output));
    expect(JSON.stringify(list)).toBe(JSON.stringify(listCoins));
    const byId = new Map(list.map((coin) => [coin.id, coin]));
    const details = new Map<string, StablecoinClientDetailMeta>(
      detailOutputs.map((entry: { id: string; output: string }) => [entry.id, JSON.parse(entry.output)]),
    );
    for (const source of TRACKED_SOURCE_COINS) {
      const compact = byId.get(source.id);
      const detail = details.get(source.id);
      expect(compact, source.id).toBeDefined();
      expect(detail, source.id).toBeDefined();
      expect(compact?.yieldType, source.id).toBe(source.yieldConfig?.yieldType);
      expect(compact?.yieldType, source.id).toBe(detail?.yieldConfig?.yieldType);
      if (source.liveReservesConfig?.suspended) {
        for (const projected of [compact, detail]) {
          expect(projected).not.toHaveProperty("liveReserveAdapter");
          expect(projected).not.toHaveProperty("liveReservesConfig");
        }
        expect(detail?.reserves).toEqual(source.reserves);
      }
    }
  });

  it("projects state-bearing notices as compact list alerts", () => {
    const notices = [
      { type: "info", title: "Caveat", message: "M" },
      { type: "danger", title: "Halted", message: "M", kind: "paused", asOf: "2026-10-30" },
      { type: "warning", title: "Exploit repaid", message: "M", kind: "history" },
      { type: "info", title: "Wind-down", message: "M", kind: "deadline", deadline: "2027-01-31" },
      {
        type: "warning", title: "Noble route closes", message: "M", kind: "deadline", deadline: "2027-01-12",
        chains: ["noble"], sources: [{ label: "Noble docs", url: "https://example.com/noble" }],
      },
      { type: "warning", title: "Noble bridge caveat", message: "M", chains: ["noble"] },
      { type: "info", title: "Abstract note", message: "M", chains: ["abstract"], asOf: "2026-11-20" },
      { type: "warning", title: "Old Noble exploit", message: "M", kind: "history", chains: ["noble"] },
    ];
    const projected = projectListCoin({ id: "alerts-test", notices }, STABLECOIN_CLIENT_LIST_FIELDS, "core-stablecoin");
    expect(projected).toHaveProperty("alerts", [
      { type: "danger", title: "Halted", kind: "paused", asOf: "2026-10-30" },
      { type: "info", title: "Wind-down", kind: "deadline", deadline: "2027-01-31" },
      // Chain scope travels with the alert; message and sources stay in the detail projection.
      { type: "warning", title: "Noble route closes", kind: "deadline", deadline: "2027-01-12", chains: ["noble"] },
      // A dateless chain-scoped notice projects for its chain page; history never does, scoped or not.
      { type: "warning", title: "Noble bridge caveat", chains: ["noble"] },
      { type: "info", title: "Abstract note", asOf: "2026-11-20", chains: ["abstract"] },
    ]);
    expect(projectAlerts({ notices: notices.slice(0, 1) })).toBeUndefined();
  });

  it("preserves an unclassified yield-bearing coin rather than inventing a yield type", () => {
    const coin = { id: "unknown-yield", flags: { yieldBearing: true } };
    expect(projectListCoin(coin, STABLECOIN_CLIENT_LIST_FIELDS, "core-stablecoin")).not.toHaveProperty("yieldType");
    expect(projectDetailCoin(coin, STABLECOIN_CLIENT_DETAIL_FIELDS)).not.toHaveProperty("yieldConfig");
  });

  it("retains typed native denomination rails in worker deployment projections", () => {
    const native = { kind: "native-denom", chain: "kava", address: "usdx", decimals: 6 };
    const receipt = { chain: "osmosis", address: "ibc/C78F65E1648A3DFE0BAEB6C4CDA69CC2A75437F1793C0E6386DFDA26393790AE", decimals: 6 };
    const projected = projectWorkerRuntimeCoin({
      id: "usdx-kava", symbol: "USDX", name: "USDX",
      flags: { pegCurrency: "USD", governance: "centralized-dependent" },
      contracts: [native, receipt], tradedContracts: [native],
    }, 0);
    expect(projected.contracts).toEqual([native, receipt]);
    expect(projected.tradedContracts).toEqual([native]);
  });

  it("retains full reserve inputs and feed configs only for configured, non-suspended feeds", () => {
    const coin = {
      id: "reserve-test", symbol: "RES", name: "Reserve Test",
      flags: { pegCurrency: "USD", governance: "centralized", backing: "rwa", navToken: true },
      reserves: [{ name: "Treasuries", pct: 100, risk: "low", coinId: "usdc-circle" }],
      reserveReview: { reviewedAt: "2026-10-06", notes: "Reviewed reserve inputs" },
      liveReservesConfig: { adapter: "curated-validated", version: 1 },
    };
    const projected = projectWorkerRuntimeCoin(coin, 0);
    for (const field of ["flags", "reserves", "reserveReview", "liveReservesConfig"] as const) {
      expect(projected[field]).toEqual(coin[field]);
    }
    for (const config of [undefined, { ...coin.liveReservesConfig, suspended: true }]) {
      const unconfigured = projectWorkerRuntimeCoin({ ...coin, liveReservesConfig: config }, 0);
      expect(unconfigured).not.toHaveProperty("liveReservesConfig");
      expect(unconfigured.reserveReview).toEqual(config && coin.reserveReview);
      expect([unconfigured.flags, unconfigured.reserves]).toEqual([coin.flags, coin.reserves]);
    }
  });

  it.each(["sodax-sonic", "single-asset", "evm-branch-balances"])(
    "omits suspended %s reader provenance from list and detail projections",
    (adapter) => {
      const liveReservesConfig = { adapter, version: 1 };
      const coin = {
        id: "bnusd-balanced",
        liveReservesConfig: {
          ...liveReservesConfig,
          suspended: {
            reason: "The reader measures a different liability from the tracked asset.",
            since: "2026-10-08",
          },
        },
        reserves: [{ name: "Reviewed collateral", pct: 100, risk: "high" }],
      };
      for (const projected of [
        projectListCoin(coin, STABLECOIN_CLIENT_LIST_FIELDS, "core-stablecoin"),
        projectDetailCoin(coin, STABLECOIN_CLIENT_DETAIL_FIELDS),
      ]) {
        expect(projected).not.toHaveProperty("liveReserveAdapter");
        expect(projected).not.toHaveProperty("liveReservesConfig");
      }
      expect(projectDetailCoin(coin, STABLECOIN_CLIENT_DETAIL_FIELDS).reserves).toEqual(coin.reserves);
      const enabledCoin = { ...coin, liveReservesConfig };
      for (const projected of [
        projectListCoin(enabledCoin, STABLECOIN_CLIENT_LIST_FIELDS, "core-stablecoin") as StablecoinClientListMeta,
        projectDetailCoin(enabledCoin, STABLECOIN_CLIENT_DETAIL_FIELDS) as StablecoinClientDetailMeta,
      ]) {
        expect(projected.liveReserveAdapter).toBe(adapter);
      }
      expect(coin.liveReservesConfig.suspended).toBeDefined();
    },
  );

  it("distinguishes absent fields from null and rejects malformed or reordered rows", () => {
    const fields = [["id"], ["id", "value"]];
    const rows = [[0, "a"], [1, "b", null]];
    const coins = [{ id: "a" }, { id: "b", value: null }];
    const check = (asset: object) => validateClientList({ fields, rows, ...asset }, coins, ["a", "b"]);
    expect(decodeClientList({ fields, rows })).toStrictEqual(coins);
    expect(() => check({ fields: [["id"], ["id", "id"]] })).toThrow(/duplicate/);
    for (const row of [[2, "a"], [0.5, "a"], [0, "a", null], [1, "a"]]) {
      expect(() => check({ rows: [row] })).toThrow(/index or value count/);
    }
    expect(() => check({ rows: rows.slice().reverse() })).toThrow(/canonical order/);
    expect(() => check({ rows: [rows[0], [1, "b", false]] })).toThrow(/projection/);
  });

  it("rejects a length-preserving duplicate canonical ID before projecting either ordered output", ({ onTestFinished }) => {
    let projectionReads = 0;
    const sourceCoins = ["kept", "replaced"].map((id) => ({
      id,
      get symbol() {
        projectionReads += 1;
        return id.toUpperCase();
      },
    }));
    const canonicalOrderJsonPath = canonicalOrder(onTestFinished, "pharos-client-registry-order-", ["kept", "kept"]);

    for (const build of [buildClientRegistryOutput, buildWorkerRuntimeRegistryOutput]) {
      expect(() => build({ sourceCoins, canonicalOrderJsonPath })).toThrow(
        "canonical-order.json contains duplicate stablecoin ID",
      );
    }
    expect(projectionReads).toBe(0);
  });

  it("ranks the Mini App catalog by canonical market-cap order and skips frozen coins", ({ onTestFinished }) => {
    const coin = (id: string, status?: string) => ({ id, symbol: id.toUpperCase(), name: id, status, flags: { pegCurrency: "USD" } });
    const canonicalOrderJsonPath = canonicalOrder(onTestFinished, "pharos-mini-app-catalog-order-", ["big", "gone", "small"]);

    const { searchableCoins } = buildTelegramMiniAppCatalogOutput({
      sourceCoins: [coin("small"), coin("gone", "frozen"), coin("big")],
      canonicalOrderJsonPath,
    });

    expect(searchableCoins.map((entry: { stablecoinId: string; rank: number }) => [entry.stablecoinId, entry.rank])).toEqual([["big", 1], ["small", 2]]);
  });

  it("projects variant, yieldBearing, liveReserves, and freezeTracked flags in the Mini App catalog", ({ onTestFinished }) => {
    const canonicalOrderJsonPath = canonicalOrder(onTestFinished, "pharos-mini-app-catalog-variant-", ["usdc-circle", "wrapper", "yield", "suspended"]);

    const { searchableCoins } = buildTelegramMiniAppCatalogOutput({
      sourceCoins: [
        { id: "usdc-circle", symbol: "USDC", name: "USD Coin", flags: { pegCurrency: "USD", yieldBearing: false }, liveReservesConfig: { adapter: "circle-transparency", version: 1 } },
        { id: "wrapper", symbol: "WRAP", name: "wrapper", variantOf: "usdc-circle", flags: { pegCurrency: "USD" } },
        { id: "yield", symbol: "YLD", name: "yield", flags: { pegCurrency: "USD", yieldBearing: true } },
        { id: "suspended", symbol: "SUS", name: "suspended", flags: { pegCurrency: "USD" }, liveReservesConfig: { adapter: "single-asset", version: 1, suspended: { reason: "r", since: "2026-10-08" } } },
      ],
      canonicalOrderJsonPath,
    });

    expect(searchableCoins.map((e: { stablecoinId: string; variant: boolean; yieldBearing: boolean; liveReserves: boolean; freezeTracked: boolean }) =>
      [e.stablecoinId, e.variant, e.yieldBearing, e.liveReserves, e.freezeTracked]))
      .toEqual([
        ["usdc-circle", false, false, true, true],
        ["wrapper", true, false, false, false],
        ["yield", false, true, false, false],
        ["suspended", false, false, false, false],
      ]);
  });

  it("labels NAV-token catalog entries with the site hero peg label", ({ onTestFinished }) => {
    const canonicalOrderJsonPath = canonicalOrder(onTestFinished, "pharos-mini-app-catalog-nav-", ["usde", "susde", "fpi", "usdc"]);

    const { searchableCoins } = buildTelegramMiniAppCatalogOutput({
      sourceCoins: [
        { id: "usde", symbol: "USDe", name: "Ethena USDe", flags: { pegCurrency: "USD", navToken: true } },
        { id: "susde", symbol: "sUSDe", name: "Staked USDe", pegReferenceId: "usde", flags: { pegCurrency: "USD", navToken: true } },
        { id: "fpi", symbol: "FPI", name: "Frax Price Index", flags: { pegCurrency: "VAR", navToken: true } },
        { id: "usdc", symbol: "USDC", name: "USD Coin", flags: { pegCurrency: "USD", navToken: false } },
      ],
      canonicalOrderJsonPath,
    });

    expect(searchableCoins.map((entry: { stablecoinId: string; pegLabel?: string }) => [entry.stablecoinId, entry.pegLabel]))
      .toEqual([["usde", "USD NAV"], ["susde", "USDe NAV"], ["fpi", "VAR NAV"], ["usdc", undefined]]);
    expect(searchableCoins[3]).not.toHaveProperty("pegLabel");
  });

  it("projects only the mint-authority coverage summary and excludes detail evidence", () => {
    const coin = {
      id: "minted-usd",
      name: "Minted USD",
      symbol: "MUSD",
      flags: { ...fiatFlags },
      mintAuthority: {
        mintPath: "issuer-direct-mint",
        authorityPosture: "concentrated-admin",
        confidence: "verified",
        summary: "Issuer minter can create supply through a documented role.",
        review: {
          sources: [{ label: "Docs", url: "https://example.com/docs" }],
          evidence: "Long reviewer evidence stays on the server-side metadata object.",
          reviewer: "pharos",
          reviewedAt: "2026-05-24",
          unresolvedQuestions: ["Should not ship"],
        },
        controls: [
          {
            chain: "ethereum",
            address: "0x0000000000000000000000000000000000000001",
            label: "Issuer minter",
            role: "direct-minter",
            authorityType: "safe",
            directMintAbility: "direct",
            threshold: 2,
            signerCount: 3,
            timelockDelaySec: 86_400,
            canRaiseCap: "unknown",
            capDescription: "Daily cap",
            modulesOrGuardsStatus: "none-detected",
            safe: {
              owners: ["0x0000000000000000000000000000000000000002", "0x0000000000000000000000000000000000000003"],
              source: "safe-api",
            },
            evidence: "Control-level evidence also stays server-side.",
            sources: [{ label: "Role", url: "https://example.com/role" }],
          },
        ],
      },
    };

    const projected = projectCoin(coin, STABLECOIN_CLIENT_LIST_FIELDS);

    expect(projected.mintAuthoritySummary).toEqual({
      mintPath: "issuer-direct-mint",
      authorityPosture: "concentrated-admin",
      confidence: "verified",
      controls: [
        {
          authorityType: "safe",
          directMintAbility: "direct",
          threshold: 2,
          signerCount: 3,
          timelockDelaySec: 86_400,
          canRaiseCap: "unknown",
          modulesOrGuardsStatus: "none-detected",
        },
      ],
    });
    expect(JSON.stringify(projected)).not.toContain("Issuer minter");
    expect(JSON.stringify(projected)).not.toContain("Long reviewer evidence");
    expect(JSON.stringify(projected)).not.toContain("Control-level evidence");
    expect(JSON.stringify(projected)).not.toContain("Should not ship");
    expect(JSON.stringify(projected)).not.toContain("Daily cap");
    expect(JSON.stringify(projected)).not.toContain("0x0000000000000000000000000000000000000001");
    expect(JSON.stringify(projected)).not.toContain("0x0000000000000000000000000000000000000002");
  });

  it.each(["unknown", "manual-review"] as const)("publishes Unknown for unresolved mint paths at %s confidence", (confidence) => {
    const mintAuthority = { mintPath: "unknown", authorityPosture: "unknown", confidence };
    const projected: Partial<StablecoinClientListMeta> = projectListCoin({ id: "unresolved", mintAuthority }, STABLECOIN_CLIENT_LIST_FIELDS, "core-stablecoin");
    expect(projected.mintAuthorityStatus).toBe("unknown");
    expect(projected.mintAuthoritySummary).toEqual(mintAuthority);
  });

  it("matches canonical mint status and effective archetype for every catalog row", () => {
    const { listCoins } = buildClientRegistryOutput();
    const sourceById = new Map(TRACKED_SOURCE_COINS.map((coin) => [coin.id, coin]));
    for (const source of TRACKED_SOURCE_COINS) {
      const projected = listCoins.find((coin: StablecoinClientListMeta) => coin.id === source.id);
      expect(projected.mintAuthorityStatus, source.id).toBe(source.mintAuthority
        ? resolveMintAuthorityStatusKind(source.mintAuthority) : undefined);
      expect(projected.mechanismArchetype, source.id).toBe(resolveMechanismArchetype(source, sourceById) ?? undefined);
    }
    const unresolvedIds = ["kag-kinesis", "kau-kinesis", "krw-kb-kookmin", "usdb-blast", "xdai-gnosis", "xo-exodus"];
    const unresolved = listCoins.filter((coin: StablecoinClientListMeta) => unresolvedIds.includes(coin.id));
    expect(unresolved).toHaveLength(6);
    expect(unresolved.every((coin: StablecoinClientListMeta) => coin.mintAuthorityStatus === "unknown")).toBe(true);
    expect(unresolved.filter((coin: StablecoinClientListMeta) => coin.status !== "pre-launch")).toHaveLength(5);
  });

  it.each([
    ["immutable-user-collateralized", "none-resolved-mint", [], "no-privileged-mint"],
    ["permissioned-minter", "bounded-admin", [], "governed-mint"],
    ["issuer-direct-mint", "bounded-admin", [], "issuer-or-backend-mint"],
    ["offchain-attested-minter", "bounded-admin", [], "issuer-or-backend-mint"],
    ["permissioned-minter", "bounded-admin", [{ authorityType: "eoa", directMintAbility: "direct" }], "issuer-or-backend-mint"],
  ] as const)("keeps the %s projection on the shared classifier branch", (mintPath, authorityPosture, controls, expected) => {
    const profile: MintAuthorityCoverageSummary = { mintPath, authorityPosture, confidence: "verified", controls: [...controls] };
    expect(projectMintAuthorityStatus({ mintAuthority: profile })).toBe(expected);
    expect(projectMintAuthorityStatus({ mintAuthority: profile })).toBe(resolveMintAuthorityStatusKind(profile));
  });

  it("omits missing-profile mint fields from the serialized browser contract", () => {
    const projected = JSON.parse(JSON.stringify(projectListCoin({ id: "unreviewed" }, STABLECOIN_CLIENT_LIST_FIELDS, "core-stablecoin")));
    expect(projected).not.toHaveProperty("mintAuthoritySummary");
    expect(projected).not.toHaveProperty("mintAuthorityStatus");
  });

  it("loads the real classifier closure using the registered write/check transport", () => {
    const artifact = GENERATED_ARTIFACT_REGISTRY.find((entry: { id: string }) => entry.id === "stablecoin-client-registry")!;
    expect(artifact.checkCommand.split(" ")).toEqual([...artifact.command.split(" "), "--check"]);
    const [runtime, ...args] = artifact.command.split(" ");
    expect(runtime).toBe("node");
    const script = pathToFileURL(resolve(args.pop()!)).href;
    const output = execFileSync(process.execPath, [...args, "--input-type=module", "--eval", `
      import { projectMintAuthorityStatus } from ${JSON.stringify(script)};
      console.log(projectMintAuthorityStatus({ mintAuthority: {
        mintPath: "unknown", authorityPosture: "unknown", confidence: "manual-review"
      } }));
    `], { encoding: "utf8" });
    expect(output.trim()).toBe("unknown");
  });

  it.each([
    { mintPath: "wrapped-or-variant-inherited", status: "inherited-authority", inheritedFrom: "parent" },
    { mintPath: "bridge-or-oft-synthetic", status: "bridge-mint", inheritedFrom: undefined },
    { mintPath: "issuer-direct-mint", status: "multisig-mint", inheritedFrom: undefined },
  ])("publishes compact $status ahead of competing mint controls", ({ mintPath, status, inheritedFrom }) => {
    const projected = projectListCoin({
      id: "compact-mint",
      mintAuthority: {
        mintPath, authorityPosture: "bounded-admin", confidence: "verified", inheritedFrom,
        review: { evidence: "Private evidence" },
        controls: [{ authorityType: "safe", directMintAbility: "direct", threshold: 2, signerCount: 3 }],
      },
    }, STABLECOIN_CLIENT_LIST_FIELDS, "stablecoin") as StablecoinClientListMeta;
    expect(projected.mintAuthorityStatus).toBe(status);
    expect(projected.mintAuthoritySummary).toEqual({
      mintPath, authorityPosture: "bounded-admin", confidence: "verified",
      ...(inheritedFrom ? { inheritedFrom } : {}),
    });
    expect(projected).not.toHaveProperty("mintAuthority");
  });

  it.each([
    { parent: "classified", archetypeOverride: false, expected: "fiat-cash" },
    { parent: "unclassified", archetypeOverride: false, expected: undefined },
    { parent: "missing", archetypeOverride: false, expected: "synthetic-delta-neutral" },
    { parent: "classified", archetypeOverride: true, expected: "synthetic-delta-neutral" },
    { parent: "unclassified", archetypeOverride: true, expected: "synthetic-delta-neutral" },
    { parent: "missing", archetypeOverride: true, expected: "synthetic-delta-neutral" },
  ])("publishes canonical archetype with $parent parent and override=$archetypeOverride", ({ parent, archetypeOverride, expected }) => {
    const parentCoin = makeStablecoinMeta({ id: "parent", mechanismArchetype: parent === "classified" ? "fiat-cash" : undefined });
    const child = makeStablecoinMeta({
      id: "child", variantOf: "parent", variantKind: "savings-passthrough",
      mechanismArchetype: "synthetic-delta-neutral", archetypeOverride,
    });
    const registry = new Map(parent === "missing" ? [] : [[parentCoin.id, parentCoin]]);
    const projected: Partial<StablecoinClientListMeta> = projectListCoin(child, STABLECOIN_CLIENT_LIST_FIELDS, "stablecoin-variant", registry);
    expect(projected.mechanismArchetype).toBe(expected);
    expect(projected.mechanismArchetype).toBe(resolveMechanismArchetype(child, registry) ?? undefined);
    if (expected === undefined) expect(JSON.parse(JSON.stringify(projected))).not.toHaveProperty("mechanismArchetype");
    expect(projected.variantOf).toBe("parent");
    expect(() => validateListProjection(projected, child, 0, STABLECOIN_CLIENT_LIST_FIELDS, "stablecoin-variant", registry)).not.toThrow();
  });

  it("projects only the reviewed blacklist status and excludes review evidence", () => {
    const coin = {
      id: "freezable-usd",
      name: "Freezable USD",
      symbol: "FUSD",
      flags: { ...fiatFlags },
      blacklistabilityReview: {
        reviewedStatus: "inherited",
        sources: [{ label: "Docs", url: "https://example.com/blacklist" }],
        evidence: "Long blacklist review evidence stays server-side.",
        reviewer: "pharos",
        reviewedAt: "2026-05-24",
      },
    };

    const projected = projectCoin(coin, STABLECOIN_CLIENT_LIST_FIELDS);

    expect(projectBlacklistStatus(coin)).toBe("inherited");
    expect(projected.blacklistStatus).toBe("inherited");
    expect(JSON.stringify(projected)).not.toContain("Long blacklist review evidence");
    expect(JSON.stringify(projected)).not.toContain("https://example.com/blacklist");
    expect(JSON.stringify(projected)).not.toContain("2026-05-24");
  });

  it("keeps full GENIUS evidence in per-coin detail and omits it from the compliance summary", () => {
    const expectedSummary = {
      applicability: "apparent-payment-stablecoin",
      authorizationStatus: "no-public-authorization-found",
      issuerPathway: "unknown",
      issuerEntity: "Fixture Issuer",
      issuerDomicile: "United States",
      licensingRegulator: "OCC",
      primaryFederalRegulator: "OCC",
      stateRegulator: "NYDFS",
      foreignExceptionStatus: "not-applicable",
      foreignExceptionEvidence: {
        summary: "Foreign exception posture is not applicable for a domestic issuer.",
        references: [{ label: "Foreign exception source", url: "https://example.com/foreign-exception", sourceKind: "federal-regulator" }],
      },
      enforcementStatus: "no-public-action-found",
      daspOfferSaleStatus: "not-yet-restricted",
      reserveDisclosurePresent: true,
      reserveDisclosureUrl: "https://example.com/reserves",
      redemptionPolicyPresent: true,
      monthlyAttestationPresent: true,
      reviewer: "pharos",
      reviewedAt: "2026-05-27",
    };
    const detailEvidence = {
      applicabilityBasis: {
        summary: "Long applicability basis loads with per-coin detail.",
      },
      notes: "Rendered compliance note.",
      references: [{ label: "Disclosure", url: "https://example.com/genius", sourceKind: "issuer-disclosure" }],
      negativeEvidenceReview: {
        sourcesChecked: ["OCC public releases"],
        summary: "Long negative evidence review loads with per-coin detail.",
        reviewer: "pharos",
        reviewedAt: "2026-05-27",
      },
    };
    const coin = {
      id: "genius-usd", name: "GENIUS USD", symbol: "GUSD", flags: { ...fiatFlags },
      genius: structuredClone({ ...expectedSummary, ...detailEvidence }),
    };

    const projected = projectDetailCoin(coin, STABLECOIN_CLIENT_DETAIL_FIELDS);
    const complianceProfile = projectGeniusProfile(coin.genius, GENIUS_COMPLIANCE_PROFILE_FIELDS);
    const { complianceEntries } = buildComplianceRegistryOutput({ sourceCoins: [coin] });
    const summary = complianceEntries[0].genius;

    expect(summary).toEqual(expectedSummary);
    for (const field of ["references", "negativeEvidenceReview", "applicabilityBasis", "notes"]) {
      expect(summary).not.toHaveProperty(field);
      expect(projected.genius).toHaveProperty(field);
    }
    expect(() => validateGeniusComplianceProjection(complianceEntries[0], coin, 0)).not.toThrow();
    expect(() => validateGeniusComplianceProjection(
      { ...complianceEntries[0], genius: { ...summary, notes: coin.genius.notes } }, coin, 0,
    )).toThrow("genius profile diverges from source");

    expect(projectGeniusProfile(null)).toBeNull();
    expect(projected.genius).toEqual(complianceProfile);
    expect(complianceProfile).toEqual({ ...expectedSummary, ...detailEvidence });
  });
});

function coin(id: string, pegCurrency: string, status?: string) {
  return { id, name: id, symbol: id.toUpperCase(), ...(status ? { status } : {}), flags: { pegCurrency } };
}

describe("pre-launch hub pegs", () => {
  it("admits a peg with no active coin once it has enough pre-launch coins, never OTHER", () => {
    const active = [coin("usd-a", "USD"), coin("krw-a", "KRW"), coin("usd-fund", "USD")];
    const preLaunch = [
      coin("hkd-a", "HKD", "pre-launch"),
      coin("hkd-b", "HKD", "pre-launch"),
      coin("krw-b", "KRW", "pre-launch"),
      coin("krw-c", "KRW", "pre-launch"),
      coin("inr-a", "INR", "pre-launch"),
      coin("other-a", "OTHER", "pre-launch"),
      coin("other-b", "OTHER", "pre-launch"),
    ];
    const projection = buildStablecoinClientProjections({
      tracked: [...active, ...preLaunch],
      active,
      coreAggregateActive: active,
      activeVariants: [],
      activeTokenizedFunds: [active[2]!],
      preLaunch,
      dead: [],
    });

    expect(PRE_LAUNCH_HUB_MIN_COINS).toBe(2);
    // KRW already has an active hub; INR has one coin; OTHER is not a currency.
    expect(projection.preLaunchHubPegCurrencies).toEqual(["HKD"]);
    expect(projection.activePegCurrencies).toEqual(["USD", "KRW"]);
    // Peg chips count the hub's stablecoin cohort, never the funds listed beside it.
    expect(projection.activePegCurrencyCounts).toEqual({ USD: 1, KRW: 1 });
  });
});

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const decode = (row: PackedRecord) => gunzipSync(Buffer.from(row[2], "base64"), {
  maxOutputLength: row[1],
}).toString("utf8");
const restore = (row: PackedRecord, blob: Buffer) => {
  const record = JSON.parse(decode(row));
  for (const [field, packed] of Object.entries(row[3] ?? {})) {
    record[field] = JSON.parse(gunzipSync(blob.subarray(packed[1], packed[1] + packed[2]), {
      maxOutputLength: packed[0],
    }).toString("utf8"));
  }
  return record;
};

describe("lossless Worker full catalog generator", () => {
  it("preserves complete records, explicit nulls, source order, and deterministic bytes", () => {
    const records = [
      { id: "z", status: "frozen", evidence: { note: "€ 🪙", empty: null, list: [false, 0, ""] } },
      { id: "a", liveReservesConfig: { suspended: true }, extra: { anyFutureField: "retained" } },
    ];
    const artifact = buildWorkerStablecoinCatalog(records);
    expect(artifact.coins.map((row) => row[0])).toEqual(["z", "a"]);
    expect(artifact.coins.map((row) => JSON.parse(decode(row)))).toEqual(records);
    expect(artifact.maxUncompressedBytes).toBe(Math.max(...artifact.coins.map((row) => row[1])));
    expect(renderWorkerStablecoinCatalog(records)).toBe(renderWorkerStablecoinCatalog(records));
    for (const row of artifact.coins) {
      expect(Buffer.from(decode(row), "utf8").length).toBe(row[1]);
      expect(Buffer.from(row[2], "base64").subarray(4, 8)).toEqual(Buffer.alloc(4));
    }
  });

  it("separates complete reviews while retaining metadata and all source links losslessly", () => {
    const review = {
      reviewedStatus: "possible", sources: [{ label: "Pinned source", url: "https://example.com/block/123" }],
      evidence: "Long evidence \u20ac ".repeat(100), reviewedAt: "2026-10-01", reviewer: "reviewer",
    };
    const record = {
      id: "fixture", blacklistabilityReview: review, mintAuthority: { evidence: review.evidence, paths: [review] },
      bridgeRouteRisk: { routes: [review] }, oracleRisk: { paths: [review] }, genius: { issuerEntity: "Fixture", sources: review.sources },
    };
    const { catalog: artifact, blob } = buildWorkerCatalogArtifacts([record]);
    expect(artifact.version).toBe(3);
    expect(JSON.parse(decode(artifact.coins[0]))).toEqual({
      ...record, blacklistabilityReview: null, mintAuthority: null, bridgeRouteRisk: null, oracleRisk: null, genius: null,
    });
    expect(restore(artifact.coins[0], blob)).toEqual(record);
    expect(record.blacklistabilityReview.evidence).toBe(review.evidence);
    expect(artifact.maxUncompressedBytes).toBeGreaterThanOrEqual(Buffer.byteLength(review.evidence));
    expect(renderWorkerStablecoinCatalog([record])).toBe(renderWorkerStablecoinCatalog([record]));
  });

  it("rejects an empty source catalog before building or rendering an artifact", () => {
    expect(() => buildWorkerStablecoinCatalog([])).toThrow("Cannot generate an empty Worker stablecoin catalog");
    expect(() => renderWorkerStablecoinCatalog([])).toThrow("Cannot generate an empty Worker stablecoin catalog");
  });

  it("matches every canonical source record and serialized hash without lifecycle normalization", () => {
    const records = JSON.parse(readFileSync(new URL("../../shared/data/stablecoins/coins.generated.json", import.meta.url), "utf8"));
    const { catalog: artifact, blob } = buildWorkerCatalogArtifacts(records);
    expect(artifact.coins).toHaveLength(records.length);
    artifact.coins.forEach((row, index) => {
      expect(row[0]).toBe(records[index].id);
      expect(hash(JSON.stringify(restore(row, blob)))).toBe(hash(JSON.stringify(records[index])));
      expect(restore(row, blob)).toEqual(records[index]);
    });
  });

});
