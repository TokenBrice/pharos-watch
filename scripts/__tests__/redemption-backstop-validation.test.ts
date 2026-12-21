import { describe, expect, it, afterEach, vi } from "vitest";
import {
  defineRecordEntries,
} from "@shared/lib/redemption-backstop-configs/factory";
import { MAX_REDEMPTION_OUTPUT_ASSETS, RedemptionBackstopConfigSchema } from "@shared/lib/redemption-backstop-configs/schema";
import {
  getAllowedRedemptionCapacityWarningReason,
  isRedemptionFreshnessAllowedByPolicy,
  REDEMPTION_BACKSTOP_POLICY_ENTRIES,
} from "@shared/lib/redemption-backstop-configs/policies";
import { validateRedemptionOutputIdentity, getRedemptionBackstopConfig } from "@shared/lib/redemption-backstops";
import { validateRedemptionBackstopRegistry } from "../lib/redemption-backstop-validation";
import type { RedemptionBackstopConfigManifestEntry } from "@shared/lib/redemption-backstop-configs";
import type { RedemptionBackstopConfig } from "@shared/lib/redemption-backstop-configs/shared";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { main } from "../ci/check-redemption-backstops";
import { createTempRepoTracker } from "./helpers/test-state";

const baseConfig: RedemptionBackstopConfig = {
  routeFamily: "offchain-issuer",
  accessModel: "issuer-api",
  settlementModel: "same-day",
  executionModel: "rules-based-nav",
  outputAssetType: "stable-single",
  capacityModel: { kind: "supply-full" },
  costModel: {
    kind: "dynamic-or-unclear",
    feeDescription: "Public docs reviewed do not publish a numeric redemption fee.",
  },
};

type ManifestFixture = Omit<RedemptionBackstopConfigManifestEntry, "entries"> & {
  configs: Record<string, RedemptionBackstopConfig>;
};

/** Fixtures declare configs only; entries carry no extra metadata unless a test adds it. */
function toManifest(modules: ManifestFixture[]): RedemptionBackstopConfigManifestEntry[] {
  return modules.map(({ configs, ...module }) => ({ ...module, entries: defineRecordEntries(configs) }));
}

function validateFixture(modules: ManifestFixture[]) {
  return validateRedemptionBackstopRegistry({ manifest: toManifest(modules) });
}

function singleOwner(config: RedemptionBackstopConfig = baseConfig): ManifestFixture {
  return {
    name: "issuer",
    filePath: "issuer.ts",
    configs: { "usdt-tether": config },
    allowedRouteFamilies: ["offchain-issuer"],
  };
}

const parseCfg = (overrides: Record<string, unknown>) =>
  RedemptionBackstopConfigSchema.safeParse({ ...baseConfig, ...overrides });

function expectParseErr(overrides: Record<string, unknown>, issue: Record<string, unknown>) {
  const parsed = parseCfg(overrides);
  expect(parsed.success).toBe(false);
  if (!parsed.success) expect(parsed.error.issues).toContainEqual(expect.objectContaining(issue));
}

const dynCost = (extra: Record<string, unknown>) => ({
  costModel: { kind: "dynamic-or-unclear", feeDescription: "Reviewed fees", ...extra },
});

const expectFinding = (result: ReturnType<typeof validateFixture>, match: Record<string, unknown>) =>
  expect(result.findings).toContainEqual(expect.objectContaining(match));

describe("validateRedemptionBackstopRegistry", () => {
  it("requires standalone observer identity, capability and output coherence without a reserve adapter", () => {
    const config: RedemptionBackstopConfig = {
      ...baseConfig, routeFamily: "queue-redeem", outputAssets: ["usdc-circle"],
      capacityModel: { kind: "executable-observer", observerId: "lido-earnusd-queue", capacityUse: "diagnostic-only", requiredOutputAssetKeys: ["usdc-circle"] },
    };
    const findingsFor = (id: string, row: RedemptionBackstopConfig) => validateFixture([{
      name: "queue", filePath: "queue.ts", configs: { [id]: row }, allowedRouteFamilies: ["queue-redeem"],
    }]).findings.filter((f) => f.stablecoinId === id).map((f) => f.code);
    expect(findingsFor("earnusd-lido", config)).not.toContain("reserve-sync-missing-live-reserves");
    expect(findingsFor("earnusd-lido", config).filter((c) => c.startsWith("observer-"))).toEqual([]);
    expect(findingsFor("usdt-tether", config)).toContain("observer-config-mismatch");
    expect(findingsFor("earnusd-lido", { ...config, capacityModel: { ...config.capacityModel, kind: "executable-observer", observerId: "lido-earnusd-queue", capacityUse: "measured", requiredOutputAssetKeys: ["usdc-circle"] } })).toContain("observer-capability-mismatch");
    expect(findingsFor("earnusd-lido", { ...config, capacityModel: { kind: "executable-observer", observerId: "lido-earnusd-queue", capacityUse: "diagnostic-only", requiredOutputAssetKeys: ["usdt-tether"] } })).toContain("observer-output-mismatch");
  });

  it("keeps redemption policy approvals in owned shared config", () => {
    expect(isRedemptionFreshnessAllowedByPolicy({ stablecoinId: "frxusd-frax", freshnessKind: "unverified", hasScoringEligibleFreshness: false })).toBe(false);
    expect(isRedemptionFreshnessAllowedByPolicy({ stablecoinId: "usdt-tether", freshnessKind: "unverified", hasScoringEligibleFreshness: false })).toBe(false);
    expect(getAllowedRedemptionCapacityWarningReason("gho-aave", { code: "aggregated-residual-issuance", effect: "degraded" })).not.toBeNull();
    expect(getAllowedRedemptionCapacityWarningReason("usdt-tether", { code: "aggregated-residual-issuance", effect: "degraded" })).toBeNull();
  });

  it("allows conservative V9 route reviews and requires cited evidence for a faster settlement", () => {
    expect(parseCfg({ v9RouteReviewTerms: { minRedeemUsd: 100_000, settlementModel: "days" } }).success).toBe(true);
    expectParseErr({ settlementModel: "days", v9RouteReviewTerms: { settlementModel: "same-day" } }, { path: ["v9RouteReviewTerms", "settlementModel"], code: "custom" });
    expect(parseCfg({
      settlementModel: "days",
      v9RouteReviewTerms: { settlementModel: "same-day", settlementDelaySec: 3600, reviewedAt: "2026-08-24", docs: [{ label: "Settlement terms", url: "https://example.com/terms", supports: ["settlement"] }] },
    }).success).toBe(true);
    expect(parseCfg({ v9RouteReviewTerms: { minRedeemUsd: -1 } }).success).toBe(false);
  });

  it("requires reviewed, field-specific rationale for bounded V9 route-terms gaps", () => {
    const docs = [{ label: "Terms", url: "https://example.com/terms", supports: ["route"] as const }];
    expect(parseCfg({ v9RouteReviewTerms: { scoringDisposition: "bounded-terms-gap", missingScoringFields: ["settlement"], rationale: "The reviewed documents establish the mechanism but not its settlement SLA.", reviewedAt: "2026-08-24", docs } }).success).toBe(true);
    for (const bad of [
      { scoringDisposition: "bounded-terms-gap", missingScoringFields: ["settlement"], reviewedAt: "2026-08-24", docs },
      { scoringDisposition: "bounded-terms-gap", missingScoringFields: ["capacity"], rationale: "The executable capacity bound is not established." },
      { missingScoringFields: ["cost"], rationale: "A cost term is absent." },
    ]) {
      expect(parseCfg({ v9RouteReviewTerms: bad }).success).toBe(false);
    }
  });

  it("reports duplicate IDs across manifest families", () => {
    const mod = (n: string): ManifestFixture => ({ name: n, filePath: `${n}.ts`, configs: { "usdt-tether": baseConfig }, allowedRouteFamilies: ["offchain-issuer"] });
    expectFinding(validateFixture([mod("issuer-a"), mod("issuer-b")]), { severity: "error", code: "duplicate-id", stablecoinId: "usdt-tether" });
  });

  it("reports route family mismatches with owner metadata", () => {
    expectFinding(validateFixture([singleOwner({ ...baseConfig, routeFamily: "psm-swap" })]), {
      severity: "error", code: "route-family-mismatch", stablecoinId: "usdt-tether", family: "issuer", filePath: "issuer.ts",
    });
  });

  it("reports static overwrite patterns when source text is provided", () => {
    const result = validateRedemptionBackstopRegistry({
      manifest: toManifest([singleOwner()]),
      mergedConfigs: { "usdt-tether": baseConfig },
      sourceTextByPath: new Map([["issuer.ts", 'export const ISSUER_BACKSTOP_CONFIGS = { ...expandIds(["usdt-tether"], baseConfig), "usdt-tether": baseConfig };']]),
    });
    expectFinding(result, { severity: "error", code: "unapproved-config-overwrite", stablecoinId: "usdt-tether" });
  });

  it.each([
    ["negative fixed fee", { costModel: { kind: "fee-bps", feeBps: -1 } }, ["costModel", "feeBps"], "too_small"],
    ["nonpositive supply ratio", { capacityModel: { kind: "supply-ratio", ratio: 0 } }, ["capacityModel", "ratio"], "too_small"],
    ["oversized supply ratio", { capacityModel: { kind: "supply-ratio", ratio: 1.1 } }, ["capacityModel", "ratio"], "too_big"],
    ["invalid reserve fallback ratio", { capacityModel: { kind: "reserve-sync-metadata", fallbackRatio: 1.1 } }, ["capacityModel", "fallbackRatio"], "too_big"],
    ["nonpositive score cap", { totalScoreCap: 0 }, ["totalScoreCap"], "too_small"],
    ["oversized score cap", { totalScoreCap: 101 }, ["totalScoreCap"], "too_big"],
    ["live-derived static capacity confidence", { capacityModel: { kind: "supply-ratio", ratio: 0.1, confidence: "live-direct" } }, ["capacityModel", "confidence"], "invalid_value"],
    ["mutually exclusive reserve fallbacks", { capacityModel: { kind: "reserve-sync-metadata", fallbackRatio: 0.1, fallbackUsd: 1_000_000 } }, ["capacityModel", "fallbackUsd"], "custom"],
    ["inverted fee bounds", dynCost({ feeBpsMin: 100, feeBpsMax: 50 }), ["costModel", "feeBpsMin"], "custom"],
    ["removed fee scenario", dynCost({ feeScenario: "stress" }), ["costModel"], "unrecognized_keys"],
    ["formula confidence with nonformula kind", dynCost({ confidence: "formula", feeModelKind: "documented-variable" }), ["costModel", "feeModelKind"], "custom"],
    ["formula kind without formula confidence", dynCost({ feeModelKind: "formula" }), ["costModel", "confidence"], "custom"],
    ["duplicate document support", { docs: [{ label: "Docs", url: "https://example.com/docs", supports: ["route", "route"] }] }, ["docs", 0, "supports", 1], "custom"],
    ["future review date", { reviewedAt: "2999-01-01" }, ["reviewedAt"], "custom"],
    ["nonpositive daily limit", { capacityModel: { kind: "supply-ratio", ratio: 0.1, dailyLimitUsd: 0 } }, ["capacityModel", "dailyLimitUsd"], "too_small"],
  ] as const)("rejects %s with a field-specific issue", (_name, overrides, path, code) => {
    expect(RedemptionBackstopConfigSchema.safeParse(baseConfig).success).toBe(true);
    const config = { ...baseConfig, ...overrides } as unknown as RedemptionBackstopConfig;
    const parsed = RedemptionBackstopConfigSchema.safeParse(config);
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(parsed.error.issues.map(({ code: c, path: p }) => ({ code: c, path: p }))).toEqual([{ code, path }]);
    const result = validateFixture([singleOwner(config)]);
    expect(result.findings.filter((f) => f.code === "schema-validation")).toEqual([expect.objectContaining({
      severity: "error", stablecoinId: "usdt-tether", message: expect.stringContaining(`schema validation failed at ${path.join(".")}:`),
    })]);
    expect(result.findings.some((f) => [
      "negative-fee-bps", "supply-ratio-out-of-range", "static-live-capacity-confidence",
      "reserve-sync-fallback-ratio-out-of-range", "total-score-cap-out-of-range",
    ].includes(f.code))).toBe(false);
  });

  it("enforces canonical identities for tracked, collateral, and unresolved outputs", () => {
    expectFinding(validateFixture([singleOwner({ ...baseConfig, outputAssetType: "stable-single", outputAssets: ["not-a-tracked-coin"] })]), {
      code: "unknown-tracked-output-id", stablecoinId: "usdt-tether",
    });
    expectFinding(validateFixture([{
      name: "collateral", filePath: "collateral.ts",
      configs: { "bold-liquity": { ...baseConfig, routeFamily: "collateral-redeem", outputAssetType: "mixed-collateral", outputAssets: ["asset:not-reviewed"] } },
      allowedRouteFamilies: ["collateral-redeem"],
    }]), { code: "unknown-collateral-output-key", stablecoinId: "bold-liquity" });

    for (const [id, input, errCode] of [
      ["dai-makerdao", { kind: "tracked-stablecoin", trackedAssetIds: ["not-a-tracked-coin"] }, "unknown-tracked-output-id"],
      ["dai-makerdao", { kind: "tracked-stablecoin", trackedAssetIds: ["usdc-circle"] }, null],
      ["bold-liquity", { kind: "collateral", assetKeys: ["asset:not-reviewed"] }, "unknown-collateral-output-key"],
      ["bold-liquity", { kind: "collateral", assetKeys: ["asset:weth", "asset:wsteth", "asset:reth"] }, null],
      ["witry-brix", { kind: "unresolved-asset", assetKeys: ["asset:itry"] }, "undeclared-unresolved-output-key"],
      ["witry-brix", { kind: "tracked-stablecoin", trackedAssetIds: ["itry-brix"] }, null],
      ["dllr-sovryn", { kind: "unresolved-asset", assetKeys: ["asset:zusd", "doc-money-on-chain"] }, null],
    ] as const) {
      const issues = validateRedemptionOutputIdentity(id, input as never);
      if (errCode) expect(issues).toContainEqual(expect.objectContaining({ code: errCode }));
      else expect(issues).toEqual([]);
    }
  });

  it("aligns configured output baskets to the shared exit-route asset-key bound", () => {
    const outputAssets = Array.from({ length: MAX_REDEMPTION_OUTPUT_ASSETS }, (_, i) => `tracked-stablecoin-${i}`);
    expect(parseCfg({ outputAssetType: "stable-basket", outputAssets }).success).toBe(true);
    expectParseErr({ outputAssetType: "stable-basket", outputAssets: [...outputAssets, `tracked-stablecoin-${MAX_REDEMPTION_OUTPUT_ASSETS}`] }, { code: "too_big", path: ["outputAssets"], maximum: MAX_REDEMPTION_OUTPUT_ASSETS });
    expectParseErr({ outputAssetType: "stable-basket", outputAssets: ["usdc-circle", "asset:vbusdc"] }, { code: "custom", path: ["outputAssets", 1] });
    expect(parseCfg({ outputAssetType: "stable-basket", unresolvedOutputAssetKeys: ["usdc-circle", "asset:vbusdc"], unresolvedOutputDisposition: "reviewed-external", reviewedAt: "2026-07-27" }).success).toBe(true);
    expectParseErr({ unresolvedOutputDisposition: "reviewed-external", reviewedAt: "2026-07-27" }, { path: ["unresolvedOutputDisposition"], code: "custom" });
    expectParseErr({ unresolvedOutputAssetKeys: ["asset:vbusdc"], unresolvedOutputDisposition: "reviewed-external" }, { path: ["unresolvedOutputDisposition"], code: "custom" });
    expectParseErr({ outputAssetType: "stable-basket", outputAssets: ["usdc-circle"], unresolvedOutputAssetKeys: ["asset:vbusdc"] }, { path: ["unresolvedOutputAssetKeys"], code: "custom" });
  });
});

const { makeRoot, cleanup } = createTempRepoTracker("redemption-backstops");

const GATE_LOAD_TIMEOUT_MS = 15_000;
const TSX_LOADER = import.meta.resolve("tsx");
const TSCONFIG = resolve("tsconfig.json");

function captureStdio() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { stdout.push(String(chunk)); return true; });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr.push(String(chunk)); return true; });
  return { stdout: () => stdout.join(""), stderr: () => stderr.join("") };
}

function prepareDocsMismatchFixture() {
  const root = makeRoot();
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, "docs/redemption-backstops.md"), "");
  writeFileSync(join(root, "docs/api-reference.md"), "");
  cpSync(join(process.cwd(), "shared/lib/redemption-backstop-configs"), join(root, "shared/lib/redemption-backstop-configs"), { recursive: true });
  return { root, reportPath: join(root, "nested", "report.json") };
}

function validateCliFixture(
  configs: Record<string, RedemptionBackstopConfig>,
  manifestOverrides: Partial<RedemptionBackstopConfigManifestEntry> = {},
) {
  return validateRedemptionBackstopRegistry({
    manifest: [{
      name: "fixture", filePath: "fixture.ts", entries: defineRecordEntries(configs),
      allowedRouteFamilies: ["offchain-issuer", "stablecoin-redeem", "psm-swap"],
      ...manifestOverrides,
    }],
    mergedConfigs: configs,
    sourceTextByPath: new Map(),
  });
}

describe("check-redemption-backstops CLI", () => {
  afterEach(() => { vi.restoreAllMocks(); cleanup(); });

  it("serializes a valid production registry to stdout and a nested report file", async () => {
    const reportPath = join(makeRoot(), "nested", "reports", "report.json");
    const output = captureStdio();
    expect(await main(["--json", "--report", reportPath])).toBe(0);
    expect(output.stderr()).toBe("");
    const stdout = output.stdout();
    expect(readFileSync(reportPath, "utf8")).toBe(stdout);
    const report = JSON.parse(stdout) as { summary: { configuredCount: number }; findings: Array<{ severity: string }>; auditRows: Array<{ stablecoinId: string }> };
    expect(report.summary.configuredCount).toBeGreaterThan(0);
    expect(report.auditRows).toHaveLength(report.summary.configuredCount);
    expect(new Set(report.auditRows.map((row) => row.stablecoinId)).size).toBe(report.auditRows.length);
    expect(report.findings.filter((f) => f.severity === "error")).toEqual([]);
    const siusd = getRedemptionBackstopConfig("siusd-infinifi");
    expect(siusd?.capacityModel).toEqual({ kind: "reserve-sync-metadata", requiredOutputAssetKeys: ["iusd-infinifi"] });
    expect(siusd?.v9RouteReviewTerms?.scoringDisposition).toBeUndefined();
    expect(REDEMPTION_BACKSTOP_POLICY_ENTRIES.map((policy) => policy.stablecoinId)).not.toContain("siusd-infinifi");
  }, GATE_LOAD_TIMEOUT_MS);

  it.each([false, true])("retains failed status and report output (json=%s)", async (json) => {
    const { root, reportPath } = prepareDocsMismatchFixture();
    vi.spyOn(process, "cwd").mockReturnValue(root);
    const output = captureStdio();
    expect(await main([...(json ? ["--json"] : []), "--report", reportPath])).toBe(1);
    const reportText = readFileSync(reportPath, "utf8");
    const report = JSON.parse(reportText) as { findings: Array<{ severity: string; code: string; message: string }> };
    expect(report.findings).toContainEqual(expect.objectContaining({ severity: "error", code: "docs-configured-owner-missing" }));
    const errors = report.findings.filter((f) => f.severity === "error");
    expect(output.stdout()).toBe(json ? reportText : "");
    expect(output.stderr()).toBe(json ? "" : `Redemption backstop registry checks failed:\n${errors.map((e) => `  ${e.message}\n`).join("")}`);
  }, GATE_LOAD_TIMEOUT_MS);

  it("returns the validator failure through the spawned entrypoint", () => {
    const { root, reportPath } = prepareDocsMismatchFixture();
    const result = spawnSync(process.execPath, [
      "--import", TSX_LOADER, resolve(process.cwd(), "scripts/ci/check-redemption-backstops.ts"), "--json", "--report", reportPath,
    ], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TSX_TSCONFIG_PATH: TSCONFIG } });
    expect(result.status, result.stderr || result.stdout).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(readFileSync(reportPath, "utf8"));
  }, GATE_LOAD_TIMEOUT_MS);

  it.each(["krusdc-keyrock", "steakusdg-steakhouse", "steakeurcv-steakhouse", "frxusd-frax"])(
    "requires %s to retain its execution-only baseline rather than unconditionally consume reserve telemetry",
    (id) => {
      const config = getRedemptionBackstopConfig(id)!;
      expect(validateCliFixture({ [id]: config }).findings.filter((f) => f.stablecoinId === id && f.severity === "error")).toEqual([]);
      expectFinding(validateCliFixture({ [id]: { ...config, capacityModel: { kind: "reserve-sync-metadata" } } }), {
        severity: "error", code: "unused-live-telemetry-policy-stale", stablecoinId: id,
      });
    },
  );

  it.each([false, true])("retains unused native-M policy only with exact payout admission (bound=%s)", (bound) => {
    const config = getRedemptionBackstopConfig("usdr-rise")!;
    const report = validateCliFixture({
      "usdr-rise": { ...config, capacityModel: { kind: "reserve-sync-metadata", ...(bound ? { requiredOutputAssetKeys: ["wm-m0"] } : {}) } },
    });
    expect(report.findings.some((f) => f.code === "unused-live-telemetry-policy-stale" && f.stablecoinId === "usdr-rise")).toBe(!bound);
  });

  it("requires dailyLimitUsd when config text cites a numeric daily limit", () => {
    const result = validateCliFixture({
      "lisusd-lista": {
        ...baseConfig, routeFamily: "psm-swap", accessModel: "permissionless-onchain", settlementModel: "atomic", executionModel: "deterministic-onchain",
        capacityModel: { kind: "supply-ratio", ratio: 0.15 },
        costModel: { kind: "fee-bps", feeBps: 200, feeDescription: "Fixture docs publish a 500,000 token daily redemption limit." },
      },
    }, { allowedRouteFamilies: ["psm-swap"] });
    expectFinding(result, { code: "daily-limit-mentioned-without-capacity-limit", stablecoinId: "lisusd-lista" });
  });

  it("ratchets active stablecoin redemption config coverage", () => {
    expectFinding(validateRedemptionBackstopRegistry({ manifest: [], mergedConfigs: {} }), {
      severity: "error", code: "unconfigured-active-ratchet-regressed",
    });
  });

  it("requires a policy when active live redemption telemetry is not consumed", () => {
    expectFinding(validateCliFixture({
      "usdai-usd-ai": { ...baseConfig, routeFamily: "stablecoin-redeem", accessModel: "permissionless-onchain", settlementModel: "atomic" },
    }), { severity: "error", code: "unused-live-redemption-telemetry", stablecoinId: "usdai-usd-ai" });
    expectFinding(validateRedemptionBackstopRegistry({
      manifest: toManifest([singleOwner()]), mergedConfigs: { "usdt-tether": baseConfig }, sourceTextByPath: new Map(),
      apiDocsText: "### `GET /api/redemption-backstops`\n### Other\n```json\n{}\n```\n",
    }), { code: "api-docs-missing-redemption-backstops-example" });
  });
});
