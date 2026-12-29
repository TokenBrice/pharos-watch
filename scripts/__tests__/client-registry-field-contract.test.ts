import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { describe, expect, it, type TestContext } from "vitest";
import {
  buildClientRegistryOutput, buildComplianceRegistryOutput, buildTelegramMiniAppCatalogOutput,
  buildWorkerRuntimeRegistryOutput, projectAlerts, projectBlacklistStatus, projectCoin,
  projectDetailCoin, projectGeniusProfile, projectListCoin, projectMintAuthorityStatus,
  projectWorkerRuntimeCoin, projectChainIds, projectLiveReserveAdapter, projectMintAuthoritySummary, syncClientRegistryFiles,
} from "../build-data/build-client-registry.ts";
import { decodeClientList } from "@shared/lib/stablecoins/client-list";
import { TRACKED_SOURCE_COINS } from "@shared/lib/stablecoins/registry";
import { resolveMintAuthorityStatusKind } from "@shared/lib/classification/mint-authority";
import { resolveMechanismArchetype } from "@shared/lib/classification/resolve-mechanism-archetype";
import { makeStablecoinMeta } from "@shared/test-utils/stablecoin";
import { GENERATED_ARTIFACT_REGISTRY } from "../lib/automation-registry.mjs";
import { GENIUS_COMPLIANCE_SUMMARY_FIELDS, GENIUS_COMPLIANCE_PROFILE_FIELDS, STABLECOIN_CLIENT_DETAIL_FIELDS, STABLECOIN_CLIENT_LIST_FIELDS } from "@shared/types/stablecoin-client-meta";
import type { MintAuthorityCoverageSummary, StablecoinClientDetailMeta, StablecoinClientListMeta } from "@shared/types/stablecoin-client-meta";
import { buildStablecoinClientProjections, PRE_LAUNCH_HUB_MIN_COINS } from "../build-data/generate-stablecoin-client-projections";
import { buildWorkerCatalogArtifacts, buildWorkerStablecoinCatalog, renderWorkerStablecoinCatalog } from "../build-data/generate-worker-stablecoin-catalog";
import type { PackedRecord } from "../build-data/generate-worker-stablecoin-catalog";

function canonicalOrder(onTestFinished: TestContext["onTestFinished"], prefix: string, ids: readonly string[]) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "canonical-order.json");
  writeFileSync(file, JSON.stringify(ids));
  return file;
}

// These projection fixtures deliberately omit unrelated catalog-required fields.
function fixtureCoin(fields: Record<string, unknown>): StablecoinMeta {
  return fields as StablecoinMeta;
}

const fiatFlags = { pegCurrency: "USD", backing: "fiat", governance: "centralized" } as const;
const LIST_F = STABLECOIN_CLIENT_LIST_FIELDS, DETAIL_F = STABLECOIN_CLIENT_DETAIL_FIELDS;

function validateClientList({ fields, rows }: Parameters<typeof decodeClientList>[0], listCoins: readonly { id: string }[], canonicalOrder: readonly string[]) {
  for (const keys of fields) {
    if (
      !Array.isArray(keys) || new Set(keys).size !== keys.length ||
      keys.some((key) => typeof key !== "string" || key === "__proto__")
    ) {
      throw new Error("[client-registry] duplicate or invalid list field");
    }
  }
  for (const [i, row] of rows.entries()) {
    const index = row?.[0];
    if (
      !Array.isArray(row) || typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= fields.length ||
      row.length !== fields[index].length + 1
    ) {
      throw new Error(`[client-registry] invalid field index or value count at list row ${i}`);
    }
  }
  const decoded = decodeClientList({ fields, rows });
  if (
    decoded.length !== canonicalOrder.length || decoded.length !== listCoins.length ||
    decoded.some((coin, i) => coin.id !== canonicalOrder[i])
  ) {
    throw new Error("[client-registry] decoded list diverges from canonical order");
  }
  for (const [i, coin] of decoded.entries()) {
    if (JSON.stringify(coin) !== JSON.stringify(listCoins[i])) {
      throw new Error(`[client-registry] decoded list row ${i} (${coin.id}) diverges from projection`);
    }
  }
}

function validateGeniusComplianceProjection(entry: { id: string; genius?: unknown }, source: { id: string; genius?: unknown }) {
  expect(entry.id).toBe(source.id);
  expect(entry.genius, "genius profile diverges from source").toEqual(projectGeniusProfile(source.genius, GENIUS_COMPLIANCE_SUMMARY_FIELDS));
}

describe("client registry field contract", () => {
  it("preserves every projected list field and compliance summary in canonical order", () => {
    const { output, listCoins } = buildClientRegistryOutput({ sourceCoins: TRACKED_SOURCE_COINS });
    const ids: string[] = JSON.parse(readFileSync("shared/data/stablecoins/canonical-order.json", "utf8"));
    const decisions = JSON.parse(readFileSync("shared/data/stablecoins/listing-decisions.json", "utf8")).listingClassById;
    validateClientList(JSON.parse(output), listCoins, ids);
    const byId = new Map(TRACKED_SOURCE_COINS.map((coin) => [coin.id, coin]));
    for (const slim of listCoins) {
      const coin = byId.get(slim.id)!;
      expect(slim.id).toBeTruthy();
      expect(slim.name).toBeTruthy();
      expect(slim.symbol).toBeTruthy();
      expect(slim.flags).toMatchObject({ pegCurrency: expect.any(String), backing: expect.any(String), governance: expect.any(String) });
      for (const key of LIST_F) {
        if (key !== "mechanismArchetype") expect(slim[key], coin.id + "." + key).toEqual(coin[key] ?? undefined);
      }
      const summary = projectMintAuthoritySummary(coin);
      expect(slim.mintAuthoritySummary).toEqual(summary && {
        mintPath: summary.mintPath, authorityPosture: summary.authorityPosture, confidence: summary.confidence,
        ...(summary.inheritedFrom ? { inheritedFrom: summary.inheritedFrom } : {}),
      });
      expect(slim.listingClass).toBe(decisions[coin.id]);
      expect(slim.chainIds).toEqual(projectChainIds(coin));
      expect(slim.custodyModel).toBe(coin.custodyModel);
      expect(slim.blacklistStatus).toBe(projectBlacklistStatus(coin));
      expect(slim.liveReserveAdapter).toBe(projectLiveReserveAdapter(coin));
      expect(!!slim.hasCuratedReserves).toBe(!!coin.reserves?.length);
      expect(slim.alerts).toEqual(projectAlerts(coin));
    }
    const { complianceEntries } = buildComplianceRegistryOutput({ sourceCoins: TRACKED_SOURCE_COINS });
    for (const row of complianceEntries) {
      if (row.genius) validateGeniusComplianceProjection(row, byId.get(row.id)!);
    }
  });

  it("writes only changed files and prunes only orphaned generated details outside check mode", ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), "client-details-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "coin.generated.json");
    const files = new Map([[file, "expected"]]);
    expect(syncClientRegistryFiles(files, dir, false)).toBe(1);
    expect(syncClientRegistryFiles(files, dir, false)).toBe(0);
    writeFileSync(join(dir, "orphan.generated.json"), "orphan");
    writeFileSync(join(dir, "other.json"), "keep");
    expect(() => syncClientRegistryFiles(files, dir, true)).toThrow(/orphan/);
    writeFileSync(file, "tampered");
    expect(syncClientRegistryFiles(files, dir, false)).toBe(2);
    expect(syncClientRegistryFiles(files, dir, true)).toBe(0);
    expect(readFileSync(join(dir, "other.json"), "utf8")).toBe("keep");
  });

  it("round-trips the list and preserves yield taxonomy and reader suspensions across both projections", () => {
    const { output, listCoins, detailOutputs } = buildClientRegistryOutput();
    const list = decodeClientList(JSON.parse(output));
    expect(JSON.stringify(list)).toBe(JSON.stringify(listCoins));
    const byId = new Map(list.map((c) => [c.id, c]));
    const details = new Map<string, StablecoinClientDetailMeta>(detailOutputs.map((e: { id: string; output: string }) => [e.id, JSON.parse(e.output)]));
    for (const s of TRACKED_SOURCE_COINS) {
      const compact = byId.get(s.id), detail = details.get(s.id);
      expect(compact, s.id).toBeDefined(); expect(detail, s.id).toBeDefined();
      expect(compact?.yieldType, s.id).toBe(s.yieldConfig?.yieldType);
      expect(compact?.yieldType, s.id).toBe(detail?.yieldConfig?.yieldType);
      if (s.liveReservesConfig?.suspended) {
        for (const p of [compact, detail]) { expect(p).not.toHaveProperty("liveReserveAdapter"); expect(p).not.toHaveProperty("liveReservesConfig"); }
        expect(detail?.reserves).toEqual(s.reserves);
      }
    }
  });

  it("projects state-bearing notices as compact list alerts and preserves unclassified yield coins", () => {
    const notices = [
      { type: "info", title: "Caveat", message: "M" },
      { type: "danger", title: "Halted", message: "M", kind: "paused", asOf: "2026-10-30" },
      { type: "warning", title: "Exploit repaid", message: "M", kind: "history" },
      { type: "info", title: "Wind-down", message: "M", kind: "deadline", deadline: "2027-01-31" },
      { type: "warning", title: "Noble route closes", message: "M", kind: "deadline", deadline: "2027-01-12", chains: ["noble"], chainPagesOnly: true, sources: [{ label: "Noble docs", url: "https://example.com/noble" }] },
      { type: "warning", title: "Noble bridge caveat", message: "M", chains: ["noble"] },
      { type: "info", title: "Abstract note", message: "M", chains: ["abstract"], asOf: "2026-11-20" },
      { type: "warning", title: "Old Noble exploit", message: "M", kind: "history", chains: ["noble"] },
    ];
    expect(projectListCoin(fixtureCoin({ id: "alerts-test", notices }), LIST_F, "core-stablecoin")).toHaveProperty("alerts", [
      { type: "danger", title: "Halted", kind: "paused", asOf: "2026-10-30" },
      { type: "info", title: "Wind-down", kind: "deadline", deadline: "2027-01-31" },
      { type: "warning", title: "Noble route closes", kind: "deadline", deadline: "2027-01-12", chains: ["noble"], chainPagesOnly: true, message: "M", sources: [{ label: "Noble docs", url: "https://example.com/noble" }] },
      { type: "warning", title: "Noble bridge caveat", chains: ["noble"] },
      { type: "info", title: "Abstract note", asOf: "2026-11-20", chains: ["abstract"] },
    ]);
    expect(projectAlerts(fixtureCoin({ notices: notices.slice(0, 1) }))).toBeUndefined();
    const y = { id: "unknown-yield", flags: { yieldBearing: true } };
    expect(projectListCoin(fixtureCoin(y), LIST_F, "core-stablecoin")).not.toHaveProperty("yieldType");
    expect(projectDetailCoin(fixtureCoin(y), DETAIL_F)).not.toHaveProperty("yieldConfig");
  });

  it("retains native rails, live reserve inputs, and compact curated reserveReview in worker projections", () => {
    const native = { kind: "native-denom", chain: "kava", address: "usdx", decimals: 6 };
    const receipt = { chain: "osmosis", address: "ibc/C78F65E1648A3DFE0BAEB6C4CDA69CC2A75437F1793C0E6386DFDA26393790AE", decimals: 6 };
    const pNative = projectWorkerRuntimeCoin(fixtureCoin({ id: "usdx-kava", symbol: "USDX", name: "USDX", flags: { pegCurrency: "USD", governance: "centralized-dependent" }, contracts: [native, receipt], tradedContracts: [native] }), 0);
    expect([pNative.contracts, pNative.tradedContracts]).toEqual([[native, receipt], [native]]);

    const disps = [{ reserveIndex: 0, reserveName: "Treasuries", pct: 100, disposition: "non-stablecoin-asset", rationale: "T-bills" }];
    const c = {
      id: "reserve-test", symbol: "RES", name: "Reserve Test",
      flags: { pegCurrency: "USD", governance: "centralized", backing: "rwa", navToken: true },
      reserves: [{ name: "Treasuries", pct: 100, risk: "low", coinId: "usdc-circle" }],
      reserveReview: { reviewedAt: "2026-10-06", compositionAsOf: "2026-09-30", scope: "full-composition", nonLinkDispositions: disps, notes: "Reviewed" },
      liveReservesConfig: { adapter: "curated-validated", version: 1 },
    };
    const p = projectWorkerRuntimeCoin(fixtureCoin(c), 0);
    for (const f of ["flags", "reserves", "reserveReview", "liveReservesConfig"] as const) expect(p[f]).toEqual(c[f]);
    const susp = projectWorkerRuntimeCoin(fixtureCoin({ ...c, liveReservesConfig: { ...c.liveReservesConfig, suspended: true } }), 0);
    expect([susp.liveReservesConfig, susp.reserveReview]).toEqual([undefined, c.reserveReview]);
    expect(projectWorkerRuntimeCoin(fixtureCoin({ ...c, liveReservesConfig: undefined }), 0).reserveReview).toEqual({ reviewedAt: "2026-10-06", compositionAsOf: "2026-09-30", scope: "full-composition", nonLinkDispositions: disps });
    expect(projectWorkerRuntimeCoin(fixtureCoin({ ...c, status: "pre-launch", liveReservesConfig: undefined }), 0).reserveReview).toBeUndefined();
    expect(buildComplianceRegistryOutput({ sourceCoins: [fixtureCoin({ id: "m", mica: { reviewedAt: "2026-12-18", status: "out-of-scope" } })] }).complianceEntries[0]?.mica).toEqual({ reviewedAt: "2026-12-18", status: "out-of-scope" });
    const readJson = (rel: string) => JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8")) as Array<Record<string, unknown>>;
    expect((readJson("../../shared/data/stablecoins/coins.compliance.generated.json").find((e) => e.id === "eurw-newrails")?.mica as { reviewedAt?: string } | undefined)?.reviewedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const cActive = readJson("../../shared/data/stablecoins/coins.worker-runtime.generated.json").find((e) => e.id === "a7a5-old-vector");
    expect(cActive?.liveReservesConfig).toBeUndefined();
    expect(cActive?.reserveReview).toMatchObject({ reviewedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), compositionAsOf: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), scope: expect.any(String) });
    expect(cActive?.reserveReview).not.toHaveProperty("rationale");
  });

  it.each(["sodax-sonic", "single-asset", "evm-branch-balances"])("omits suspended %s reader provenance from list and detail projections", (adapter) => {
    const liveReservesConfig = { adapter, version: 1 };
    const c = { id: "bnusd-balanced", liveReservesConfig: { ...liveReservesConfig, suspended: { reason: "Mismatch.", since: "2026-10-08" } }, reserves: [{ name: "Reviewed collateral", pct: 100, risk: "high" }] };
    for (const p of [projectListCoin(fixtureCoin(c), LIST_F, "core-stablecoin"), projectDetailCoin(fixtureCoin(c), DETAIL_F)]) {
      expect(p).not.toHaveProperty("liveReserveAdapter"); expect(p).not.toHaveProperty("liveReservesConfig");
    }
    expect(projectDetailCoin(fixtureCoin(c), DETAIL_F).reserves).toEqual(c.reserves);
    const enabled = { ...c, liveReservesConfig };
    for (const p of [projectListCoin(fixtureCoin(enabled), LIST_F, "core-stablecoin") as StablecoinClientListMeta, projectDetailCoin(fixtureCoin(enabled), DETAIL_F) as StablecoinClientDetailMeta]) expect(p.liveReserveAdapter).toBe(adapter);
    expect(c.liveReservesConfig.suspended).toBeDefined();
  });

  it("validates list encoding, duplicate canonical IDs, and Mini App catalog ranking/flags/NAV labels", ({ onTestFinished }) => {
    const fields = [["id"], ["id", "value"]], rows = [[0, "a"], [1, "b", null]], coins = [{ id: "a" }, { id: "b", value: null }];
    const check = (asset: object) => validateClientList({ fields, rows, ...asset }, coins, ["a", "b"]);
    expect(decodeClientList({ fields, rows })).toStrictEqual(coins);
    expect(() => check({ fields: [["id"], ["id", "id"]] })).toThrow(/duplicate/);
    for (const r of [[2, "a"], [0.5, "a"], [0, "a", null], [1, "a"]]) expect(() => check({ rows: [r] })).toThrow(/index or value count/);
    expect(() => check({ rows: rows.slice().reverse() })).toThrow(/canonical order/);
    expect(() => check({ rows: [rows[0], [1, "b", false]] })).toThrow(/projection/);

    let reads = 0;
    const dupOrder = canonicalOrder(onTestFinished, "pharos-order-", ["kept", "kept"]);
    const sourceCoins = ["kept", "replaced"].map((id) => ({ id, get symbol() { reads += 1; return id.toUpperCase(); } }));
    for (const build of [buildClientRegistryOutput, buildWorkerRuntimeRegistryOutput]) expect(() => build({ sourceCoins: sourceCoins.map(fixtureCoin), canonicalOrderJsonPath: dupOrder })).toThrow("canonical-order.json contains duplicate stablecoin ID");
    expect(reads).toBe(0);

    const mk = (id: string, status?: string) => ({ id, symbol: id.toUpperCase(), name: id, status, flags: { pegCurrency: "USD" } });
    expect(buildTelegramMiniAppCatalogOutput({
      sourceCoins: [fixtureCoin(mk("small")), fixtureCoin(mk("gone", "frozen")), fixtureCoin(mk("big"))],
      canonicalOrderJsonPath: canonicalOrder(onTestFinished, "pharos-mini-", ["big", "gone", "small"]),
    }).searchableCoins.map((e: { stablecoinId: string; rank: number }) => [e.stablecoinId, e.rank])).toEqual([["big", 1], ["small", 2]]);

    expect(buildTelegramMiniAppCatalogOutput({
      sourceCoins: [
        fixtureCoin({ id: "usdc-circle", symbol: "USDC", name: "USD Coin", flags: { pegCurrency: "USD", yieldBearing: false }, liveReservesConfig: { adapter: "circle-transparency", version: 1 } }),
        fixtureCoin({ id: "wrapper", symbol: "WRAP", name: "wrapper", variantOf: "usdc-circle", flags: { pegCurrency: "USD" } }),
        fixtureCoin({ id: "yield", symbol: "YLD", name: "yield", flags: { pegCurrency: "USD", yieldBearing: true } }),
        fixtureCoin({ id: "suspended", symbol: "SUS", name: "suspended", flags: { pegCurrency: "USD" }, liveReservesConfig: { adapter: "single-asset", version: 1, suspended: { reason: "r", since: "2026-10-08" } } }),
      ],
      canonicalOrderJsonPath: canonicalOrder(onTestFinished, "pharos-mini-v-", ["usdc-circle", "wrapper", "yield", "suspended"]),
    }).searchableCoins.map((e: { stablecoinId: string; variant: boolean; yieldBearing: boolean; liveReserves: boolean; freezeTracked: boolean }) => [e.stablecoinId, e.variant, e.yieldBearing, e.liveReserves, e.freezeTracked]))
      .toEqual([["usdc-circle", false, false, true, true], ["wrapper", true, false, false, false], ["yield", false, true, false, false], ["suspended", false, false, false, false]]);

    const navCoins = buildTelegramMiniAppCatalogOutput({
      sourceCoins: [
        fixtureCoin({ id: "usde", symbol: "USDe", name: "Ethena USDe", flags: { pegCurrency: "USD", navToken: true } }),
        fixtureCoin({ id: "susde", symbol: "sUSDe", name: "Staked USDe", pegReferenceId: "usde", flags: { pegCurrency: "USD", navToken: true } }),
        fixtureCoin({ id: "fpi", symbol: "FPI", name: "Frax Price Index", flags: { pegCurrency: "VAR", navToken: true } }),
        fixtureCoin({ id: "usdc", symbol: "USDC", name: "USD Coin", flags: { pegCurrency: "USD", navToken: false } }),
      ],
      canonicalOrderJsonPath: canonicalOrder(onTestFinished, "pharos-mini-n-", ["usde", "susde", "fpi", "usdc"]),
    }).searchableCoins;
    expect(navCoins.map((e: { stablecoinId: string; pegLabel?: string }) => [e.stablecoinId, e.pegLabel])).toEqual([["usde", "USD NAV"], ["susde", "USDe NAV"], ["fpi", "VAR NAV"], ["usdc", undefined]]);
    expect(navCoins[3]).not.toHaveProperty("pegLabel");
  });

  it("projects mint-authority summary and blacklist status without detail evidence", () => {
    const mintCoin = {
      id: "minted-usd", name: "Minted USD", symbol: "MUSD", flags: { ...fiatFlags },
      mintAuthority: {
        mintPath: "issuer-direct-mint", authorityPosture: "concentrated-admin", confidence: "verified", summary: "Issuer minter.",
        review: { sources: [{ label: "Docs", url: "https://example.com/docs" }], evidence: "Long reviewer evidence.", reviewer: "pharos", reviewedAt: "2026-05-24", unresolvedQuestions: ["Should not ship"] },
        controls: [{ chain: "ethereum", address: "0x0000000000000000000000000000000000000001", label: "Issuer minter", role: "direct-minter", authorityType: "safe", directMintAbility: "direct", threshold: 2, signerCount: 3, timelockDelaySec: 86_400, canRaiseCap: "unknown", capDescription: "Daily cap", modulesOrGuardsStatus: "none-detected", safe: { owners: ["0x0000000000000000000000000000000000000002"], source: "safe-api" }, evidence: "Control-level evidence.", sources: [{ label: "Role", url: "https://example.com/role" }] }],
      },
    };
    const p = projectCoin(fixtureCoin(mintCoin), LIST_F);
    expect(p.mintAuthoritySummary).toEqual({ mintPath: "issuer-direct-mint", authorityPosture: "concentrated-admin", confidence: "verified", controls: [{ authorityType: "safe", directMintAbility: "direct", threshold: 2, signerCount: 3, timelockDelaySec: 86_400, canRaiseCap: "unknown", modulesOrGuardsStatus: "none-detected" }] });
    const raw = JSON.stringify(p);
    for (const s of ["Issuer minter", "Long reviewer evidence", "Control-level evidence", "Should not ship", "Daily cap", "0x0000000000000000000000000000000000000001", "0x0000000000000000000000000000000000000002"]) expect(raw).not.toContain(s);

    for (const confidence of ["unknown", "manual-review"] as const) {
      const ma = { mintPath: "unknown", authorityPosture: "unknown", confidence };
      const pr = projectListCoin(fixtureCoin({ id: "unresolved", mintAuthority: ma }), LIST_F, "core-stablecoin") as Partial<StablecoinClientListMeta>;
      expect([pr.mintAuthorityStatus, pr.mintAuthoritySummary]).toEqual(["unknown", ma]);
    }
    const unrev = JSON.parse(JSON.stringify(projectListCoin(fixtureCoin({ id: "unreviewed" }), LIST_F, "core-stablecoin")));
    expect(unrev).not.toHaveProperty("mintAuthoritySummary"); expect(unrev).not.toHaveProperty("mintAuthorityStatus");

    const blCoin = { id: "freezable-usd", name: "Freezable USD", symbol: "FUSD", flags: { ...fiatFlags }, blacklistabilityReview: { reviewedStatus: "inherited", sources: [{ label: "Docs", url: "https://example.com/blacklist" }], evidence: "Long blacklist review evidence.", reviewer: "pharos", reviewedAt: "2026-05-24" } };
    const pBl = projectCoin(fixtureCoin(blCoin), LIST_F);
    expect([projectBlacklistStatus(fixtureCoin(blCoin)), pBl.blacklistStatus]).toEqual(["inherited", "inherited"]);
    for (const s of ["Long blacklist review evidence", "https://example.com/blacklist", "2026-05-24"]) expect(JSON.stringify(pBl)).not.toContain(s);
  });

  it("matches canonical mint status, effective archetype, and CLI classifier transport across catalog rows", () => {
    const { listCoins } = buildClientRegistryOutput();
    const byId = new Map(TRACKED_SOURCE_COINS.map((c) => [c.id, c]));
    for (const s of TRACKED_SOURCE_COINS) {
      const pr = listCoins.find((c) => c.id === s.id)!;
      expect(pr.mintAuthorityStatus, s.id).toBe(s.mintAuthority ? resolveMintAuthorityStatusKind(s.mintAuthority) : undefined);
      expect(pr.mechanismArchetype, s.id).toBe(resolveMechanismArchetype(s, byId) ?? undefined);
    }
    const unres = listCoins.filter((c: StablecoinClientListMeta) => ["kag-kinesis", "kau-kinesis", "krw-kb-kookmin", "usdb-blast", "xdai-gnosis"].includes(c.id));
    expect([unres.length, unres.every((c: StablecoinClientListMeta) => c.mintAuthorityStatus === "unknown"), unres.filter((c: StablecoinClientListMeta) => c.status !== "pre-launch").length]).toEqual([5, true, 4]);

    for (const [mintPath, authorityPosture, controls, expected] of [
      ["immutable-user-collateralized", "none-resolved-mint", [], "no-privileged-mint"],
      ["permissioned-minter", "bounded-admin", [], "governed-mint"],
      ["issuer-direct-mint", "bounded-admin", [], "issuer-or-backend-mint"],
      ["offchain-attested-minter", "bounded-admin", [], "issuer-or-backend-mint"],
      ["permissioned-minter", "bounded-admin", [{ authorityType: "eoa", directMintAbility: "direct" }], "issuer-or-backend-mint"],
    ] as const) {
      const prof: MintAuthorityCoverageSummary = { mintPath, authorityPosture, confidence: "verified", controls: [...controls] };
      expect([projectMintAuthorityStatus({ mintAuthority: prof }), resolveMintAuthorityStatusKind(prof)]).toEqual([expected, expected]);
    }

    const art = GENERATED_ARTIFACT_REGISTRY.find((e: { id: string }) => e.id === "stablecoin-client-registry")!;
    expect(art.checkCommand.split(" ")).toEqual([...art.command.split(" "), "--check"]);
    const [runtime, ...args] = art.command.split(" ");
    expect(runtime).toBe("node");
    const script = pathToFileURL(resolve(args.pop()!)).href;
    expect(execFileSync(process.execPath, [...args, "--input-type=module", "--eval", `import { projectMintAuthorityStatus } from ${JSON.stringify(script)}; console.log(projectMintAuthorityStatus({ mintAuthority: { mintPath: "unknown", authorityPosture: "unknown", confidence: "manual-review" } }));`], { encoding: "utf8" }).trim()).toBe("unknown");

    for (const { mintPath, status, inheritedFrom } of [
      { mintPath: "wrapped-or-variant-inherited", status: "inherited-authority", inheritedFrom: "parent" },
      { mintPath: "bridge-or-oft-synthetic", status: "bridge-mint", inheritedFrom: undefined },
      { mintPath: "issuer-direct-mint", status: "multisig-mint", inheritedFrom: undefined },
    ]) {
      const pr = projectListCoin(fixtureCoin({ id: "compact-mint", mintAuthority: { mintPath, authorityPosture: "bounded-admin", confidence: "verified", inheritedFrom, review: { evidence: "Private" }, controls: [{ authorityType: "safe", directMintAbility: "direct", threshold: 2, signerCount: 3 }] } }), LIST_F, "core-stablecoin") as StablecoinClientListMeta;
      expect([pr.mintAuthorityStatus, pr.mintAuthoritySummary]).toEqual([status, { mintPath, authorityPosture: "bounded-admin", confidence: "verified", ...(inheritedFrom ? { inheritedFrom } : {}) }]);
      expect(pr).not.toHaveProperty("mintAuthority");
    }

    for (const { parent, archetypeOverride, expected } of [
      { parent: "classified", archetypeOverride: false, expected: "fiat-cash" },
      { parent: "unclassified", archetypeOverride: false, expected: undefined },
      { parent: "missing", archetypeOverride: false, expected: "synthetic-delta-neutral" },
      { parent: "classified", archetypeOverride: true, expected: "synthetic-delta-neutral" },
      { parent: "unclassified", archetypeOverride: true, expected: "synthetic-delta-neutral" },
      { parent: "missing", archetypeOverride: true, expected: "synthetic-delta-neutral" },
    ]) {
      const pCoin = makeStablecoinMeta({ id: "parent", mechanismArchetype: parent === "classified" ? "fiat-cash" : undefined });
      const child = makeStablecoinMeta({ id: "child", variantOf: "parent", variantKind: "savings-passthrough", mechanismArchetype: "synthetic-delta-neutral", archetypeOverride });
      const reg = new Map(parent === "missing" ? [] : [[pCoin.id, pCoin]]);
      const pr: Partial<StablecoinClientListMeta> = projectListCoin(child, LIST_F, "stablecoin-variant", reg);
      expect([pr.mechanismArchetype, resolveMechanismArchetype(child, reg) ?? undefined, pr.variantOf]).toEqual([expected, expected, "parent"]);
      if (expected === undefined) expect(JSON.parse(JSON.stringify(pr))).not.toHaveProperty("mechanismArchetype");
    }
  });

  it("keeps full GENIUS evidence in per-coin detail and omits it from compliance summary", () => {
    const expectedSummary = {
      applicability: "apparent-payment-stablecoin", authorizationStatus: "no-public-authorization-found", issuerPathway: "unknown",
      issuerEntity: "Fixture Issuer", issuerDomicile: "United States", licensingRegulator: "OCC", primaryFederalRegulator: "OCC", stateRegulator: "NYDFS",
      foreignExceptionStatus: "not-applicable", foreignExceptionEvidence: { summary: "Not applicable.", references: [{ label: "Src", url: "https://example.com/fe", sourceKind: "federal-regulator" }] },
      enforcementStatus: "no-public-action-found", daspOfferSaleStatus: "not-yet-restricted", reserveDisclosurePresent: true, reserveDisclosureUrl: "https://example.com/reserves",
      redemptionPolicyPresent: true, monthlyAttestationPresent: true, reviewer: "pharos", reviewedAt: "2026-05-27",
    };
    const detailEvidence = {
      applicabilityBasis: { summary: "Long applicability basis." }, notes: "Rendered note.",
      references: [{ label: "Disclosure", url: "https://example.com/genius", sourceKind: "issuer-disclosure" }],
      negativeEvidenceReview: { sourcesChecked: ["OCC"], summary: "Long negative review.", reviewer: "pharos", reviewedAt: "2026-05-27" },
    };
    const c = { id: "genius-usd", name: "GENIUS USD", symbol: "GUSD", flags: { ...fiatFlags }, genius: structuredClone({ ...expectedSummary, ...detailEvidence }) };
    const projected = projectDetailCoin(fixtureCoin(c), DETAIL_F), complianceProfile = projectGeniusProfile(c.genius, GENIUS_COMPLIANCE_PROFILE_FIELDS);
    const { complianceEntries } = buildComplianceRegistryOutput({ sourceCoins: [fixtureCoin(c)] });
    const summary = complianceEntries[0].genius;
    expect(summary).toEqual(expectedSummary);
    for (const f of ["references", "negativeEvidenceReview", "applicabilityBasis", "notes"]) { expect(summary).not.toHaveProperty(f); expect(projected.genius).toHaveProperty(f); }
    expect(() => validateGeniusComplianceProjection(complianceEntries[0], c)).not.toThrow();
    expect(() => validateGeniusComplianceProjection({ ...complianceEntries[0], genius: { ...summary, notes: c.genius.notes } }, c)).toThrow("genius profile diverges from source");
    expect([projectGeniusProfile(null), projected.genius, complianceProfile]).toEqual([null, complianceProfile, { ...expectedSummary, ...detailEvidence }]);
  });
});

const mkPeg = (id: string, pegCurrency: string, status?: string) => ({ id, name: id, symbol: id.toUpperCase(), ...(status ? { status } : {}), flags: { pegCurrency } });

describe("pre-launch hub pegs", () => {
  it("admits a peg with no active coin once it has enough pre-launch coins, never OTHER", () => {
    const active = [mkPeg("usd-a", "USD"), mkPeg("krw-a", "KRW"), mkPeg("usd-fund", "USD")];
    const preLaunch = [["hkd-a", "HKD"], ["hkd-b", "HKD"], ["krw-b", "KRW"], ["krw-c", "KRW"], ["inr-a", "INR"], ["other-a", "OTHER"], ["other-b", "OTHER"]].map(([id, p]) => mkPeg(id, p, "pre-launch"));
    const proj = buildStablecoinClientProjections({ tracked: [...active, ...preLaunch], active, coreAggregateActive: active, activeVariants: [], activeTokenizedFunds: [active[2]!], preLaunch, dead: [] });
    expect([PRE_LAUNCH_HUB_MIN_COINS, proj.preLaunchHubPegCurrencies, proj.activePegCurrencies, proj.activePegCurrencyCounts]).toEqual([2, ["HKD"], ["USD", "KRW"], { USD: 1, KRW: 1 }]);
  });
});

const hash = (t: string) => createHash("sha256").update(t).digest("hex");
const decode = (r: PackedRecord) => gunzipSync(Buffer.from(r[2], "base64"), { maxOutputLength: r[1] }).toString("utf8");
const restore = (r: PackedRecord, blob: Buffer) => {
  const rec = JSON.parse(decode(r));
  for (const [f, p] of Object.entries(r[3] ?? {})) rec[f] = JSON.parse(gunzipSync(blob.subarray(p[1], p[1] + p[2]), { maxOutputLength: p[0] }).toString("utf8"));
  return rec;
};

describe("lossless Worker full catalog generator", () => {
  it("preserves complete records, lazy review separation, empty guard, and canonical catalog parity", () => {
    const recs = [{ id: "z", status: "frozen", evidence: { note: "€ 🪙", empty: null, list: [false, 0, ""] } }, { id: "a", liveReservesConfig: { suspended: true }, extra: { anyFutureField: "retained" } }];
    const art = buildWorkerStablecoinCatalog(recs);
    expect([art.coins.map((r) => r[0]), art.coins.map((r) => JSON.parse(decode(r))), art.maxUncompressedBytes]).toEqual([["z", "a"], recs, Math.max(...art.coins.map((r) => r[1]))]);
    expect(renderWorkerStablecoinCatalog(recs)).toBe(renderWorkerStablecoinCatalog(recs));
    for (const r of art.coins) expect([Buffer.from(decode(r), "utf8").length, Buffer.from(r[2], "base64").subarray(4, 8)]).toEqual([r[1], Buffer.alloc(4)]);

    const review = { reviewedStatus: "possible", sources: [{ label: "Pinned", url: "https://example.com/block/123" }], evidence: "Long evidence \u20ac ".repeat(100), reviewedAt: "2026-10-01", reviewer: "reviewer" };
    const rec = { id: "fixture", blacklistabilityReview: review, mintAuthority: { evidence: review.evidence, paths: [review] }, bridgeRouteRisk: { routes: [review] }, oracleRisk: { paths: [review] }, genius: { issuerEntity: "Fixture", sources: review.sources } };
    const { catalog: cArt, blob } = buildWorkerCatalogArtifacts([rec]);
    expect([cArt.version, JSON.parse(decode(cArt.coins[0])), restore(cArt.coins[0], blob), rec.blacklistabilityReview.evidence])
      .toEqual([3, { ...rec, blacklistabilityReview: null, mintAuthority: null, bridgeRouteRisk: null, oracleRisk: null, genius: null }, rec, review.evidence]);
    expect(cArt.maxUncompressedBytes).toBeGreaterThanOrEqual(Buffer.byteLength(review.evidence));
    expect(renderWorkerStablecoinCatalog([rec])).toBe(renderWorkerStablecoinCatalog([rec]));

    expect(() => buildWorkerStablecoinCatalog([])).toThrow("Cannot generate an empty Worker stablecoin catalog");
    expect(() => renderWorkerStablecoinCatalog([])).toThrow("Cannot generate an empty Worker stablecoin catalog");

    const canonical = JSON.parse(readFileSync(new URL("../../shared/data/stablecoins/coins.generated.json", import.meta.url), "utf8"));
    const { catalog: fullArt, blob: fullBlob } = buildWorkerCatalogArtifacts(canonical);
    expect(fullArt.coins).toHaveLength(canonical.length);
    fullArt.coins.forEach((row, i) => {
      expect(row[0]).toBe(canonical[i].id);
      expect(hash(JSON.stringify(restore(row, fullBlob)))).toBe(hash(JSON.stringify(canonical[i])));
      expect(restore(row, fullBlob)).toEqual(canonical[i]);
    });
  });
});
