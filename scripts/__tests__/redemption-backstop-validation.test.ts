import { describe, expect, it, afterEach, vi } from "vitest";
import {
  defineRecordEntries,
} from "@shared/lib/redemption-backstop-configs/factory";
import { MAX_REDEMPTION_OUTPUT_ASSETS, RedemptionBackstopConfigSchema } from "@shared/lib/redemption-backstop-configs/schema";
import {
  getAllowedRedemptionCapacityWarningReason,
  isRedemptionFreshnessAllowedByPolicy,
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

describe("validateRedemptionBackstopRegistry", () => {
  it("requires standalone observer identity, capability and output coherence without a reserve adapter", () => {
    const config: RedemptionBackstopConfig = {
      ...baseConfig, routeFamily: "queue-redeem", outputAssets: ["usdc-circle"],
      capacityModel: { kind: "executable-observer", observerId: "lido-earnusd-queue",
        capacityUse: "diagnostic-only", requiredOutputAssetKeys: ["usdc-circle"] },
    };
    const findingsFor = (id: string, row: RedemptionBackstopConfig) => validateFixture([{
      name: "queue", filePath: "queue.ts", configs: { [id]: row }, allowedRouteFamilies: ["queue-redeem"],
    }]).findings.filter((finding) => finding.stablecoinId === id).map((finding) => finding.code);
    expect(findingsFor("earnusd-lido", config)).not.toContain("reserve-sync-missing-live-reserves");
    expect(findingsFor("earnusd-lido", config).filter((code) => code.startsWith("observer-"))).toEqual([]);
    expect(findingsFor("usdt-tether", config)).toContain("observer-config-mismatch");
    expect(findingsFor("earnusd-lido", { ...config, capacityModel: { ...config.capacityModel,
      kind: "executable-observer", observerId: "lido-earnusd-queue", capacityUse: "measured",
      requiredOutputAssetKeys: ["usdc-circle"],
    } })).toContain("observer-capability-mismatch");
    expect(findingsFor("earnusd-lido", { ...config, capacityModel: {
      kind: "executable-observer", observerId: "lido-earnusd-queue", capacityUse: "diagnostic-only",
      requiredOutputAssetKeys: ["usdt-tether"],
    } })).toContain("observer-output-mismatch");
  });

  it("keeps redemption policy approvals in owned shared config", () => {
    expect(
      isRedemptionFreshnessAllowedByPolicy({
        stablecoinId: "frxusd-frax",
        freshnessKind: "unverified",
        hasScoringEligibleFreshness: false,
      }),
    ).toBe(true);
    expect(
      isRedemptionFreshnessAllowedByPolicy({
        stablecoinId: "usdt-tether",
        freshnessKind: "unverified",
        hasScoringEligibleFreshness: false,
      }),
    ).toBe(false);
    expect(
      getAllowedRedemptionCapacityWarningReason("gho-aave", {
        code: "aggregated-residual-issuance",
        effect: "degraded",
      }),
    ).not.toBeNull();
    expect(getAllowedRedemptionCapacityWarningReason("usdt-tether", {
      code: "aggregated-residual-issuance", effect: "degraded",
    })).toBeNull();
  });

  it("allows conservative V9 route reviews and requires cited evidence for a faster settlement", () => {
    expect(
      RedemptionBackstopConfigSchema.safeParse({
        ...baseConfig,
        v9RouteReviewTerms: { minRedeemUsd: 100_000, settlementModel: "days" },
      }).success,
    ).toBe(true);

    const faster = RedemptionBackstopConfigSchema.safeParse({
      ...baseConfig,
      settlementModel: "days",
      v9RouteReviewTerms: { settlementModel: "same-day" },
    });
    expect(faster.success).toBe(false);
    if (!faster.success) {
      expect(faster.error.issues).toContainEqual(
        expect.objectContaining({
          path: ["v9RouteReviewTerms", "settlementModel"],
          code: "custom",
        }),
      );
    }
    expect(RedemptionBackstopConfigSchema.safeParse({
      ...baseConfig,
      settlementModel: "days",
      v9RouteReviewTerms: {
        settlementModel: "same-day",
        settlementDelaySec: 3600,
        reviewedAt: "2026-08-24",
        docs: [{ label: "Settlement terms", url: "https://example.com/terms", supports: ["settlement"] }],
      },
    }).success).toBe(true);

    expect(
      RedemptionBackstopConfigSchema.safeParse({
        ...baseConfig,
        v9RouteReviewTerms: { minRedeemUsd: -1 },
      }).success,
    ).toBe(false);
  });

  it("requires reviewed, field-specific rationale for bounded V9 route-terms gaps", () => {
    const reviewedGap = {
      scoringDisposition: "bounded-terms-gap" as const,
      missingScoringFields: ["settlement"] as const,
      rationale: "The reviewed documents establish the mechanism but not its settlement SLA.",
      reviewedAt: "2026-08-24",
      docs: [{ label: "Terms", url: "https://example.com/terms", supports: ["route"] }],
    };

    expect(
      RedemptionBackstopConfigSchema.safeParse({
        ...baseConfig,
        v9RouteReviewTerms: reviewedGap,
      }).success,
    ).toBe(true);
    expect(
      RedemptionBackstopConfigSchema.safeParse({
        ...baseConfig,
        v9RouteReviewTerms: {
          scoringDisposition: "bounded-terms-gap",
          missingScoringFields: ["settlement"],
          reviewedAt: "2026-08-24",
          docs: reviewedGap.docs,
        },
      }).success,
    ).toBe(false);
    expect(
      RedemptionBackstopConfigSchema.safeParse({
        ...baseConfig,
        v9RouteReviewTerms: {
          scoringDisposition: "bounded-terms-gap",
          missingScoringFields: ["capacity"],
          rationale: "The executable capacity bound is not established.",
        },
      }).success,
    ).toBe(false);
    expect(
      RedemptionBackstopConfigSchema.safeParse({
        ...baseConfig,
        v9RouteReviewTerms: {
          missingScoringFields: ["cost"],
          rationale: "A cost term is absent.",
        },
      }).success,
    ).toBe(false);
  });

  it("reports duplicate IDs across manifest families", () => {
    const result = validateFixture([
      {
        name: "issuer-a",
        filePath: "issuer-a.ts",
        configs: { "usdt-tether": baseConfig },
        allowedRouteFamilies: ["offchain-issuer"],
      },
      {
        name: "issuer-b",
        filePath: "issuer-b.ts",
        configs: { "usdt-tether": baseConfig },
        allowedRouteFamilies: ["offchain-issuer"],
      },
    ]);

    expect(result.findings).toContainEqual(
      expect.objectContaining({
        severity: "error",
        code: "duplicate-id",
        stablecoinId: "usdt-tether",
      }),
    );
  });

  it("reports route family mismatches with owner metadata", () => {
    const result = validateFixture([
      singleOwner({
            ...baseConfig,
            routeFamily: "psm-swap",
          }),
    ]);

    expect(result.findings).toContainEqual(
      expect.objectContaining({
        severity: "error",
        code: "route-family-mismatch",
        stablecoinId: "usdt-tether",
        family: "issuer",
        filePath: "issuer.ts",
      }),
    );
  });

  it("reports static overwrite patterns when source text is provided", () => {
    const sourceTextByPath = new Map([
      [
        "issuer.ts",
        `
          export const ISSUER_BACKSTOP_CONFIGS = {
            ...expandIds(["usdt-tether"], baseConfig),
            "usdt-tether": baseConfig,
          };
        `,
      ],
    ]);

    const result = validateRedemptionBackstopRegistry({
      manifest: toManifest([
        {
          name: "issuer",
          filePath: "issuer.ts",
          configs: { "usdt-tether": baseConfig },
          allowedRouteFamilies: ["offchain-issuer"],
        },
      ]),
      mergedConfigs: { "usdt-tether": baseConfig },
      sourceTextByPath,
    });

    expect(result.findings).toContainEqual(
      expect.objectContaining({
        severity: "error",
        code: "unapproved-config-overwrite",
        stablecoinId: "usdt-tether",
      }),
    );
  });

  it.each([
    {
      name: "negative fixed fee",
      overrides: { costModel: { kind: "fee-bps", feeBps: -1 } },
      path: ["costModel", "feeBps"], code: "too_small",
    },
    {
      name: "nonpositive supply ratio",
      overrides: { capacityModel: { kind: "supply-ratio", ratio: 0 } },
      path: ["capacityModel", "ratio"], code: "too_small",
    },
    {
      name: "oversized supply ratio",
      overrides: { capacityModel: { kind: "supply-ratio", ratio: 1.1 } },
      path: ["capacityModel", "ratio"], code: "too_big",
    },
    {
      name: "invalid reserve fallback ratio",
      overrides: { capacityModel: { kind: "reserve-sync-metadata", fallbackRatio: 1.1 } },
      path: ["capacityModel", "fallbackRatio"], code: "too_big",
    },
    {
      name: "nonpositive score cap",
      overrides: { totalScoreCap: 0 },
      path: ["totalScoreCap"], code: "too_small",
    },
    {
      name: "oversized score cap",
      overrides: { totalScoreCap: 101 },
      path: ["totalScoreCap"], code: "too_big",
    },
    {
      name: "live-derived static capacity confidence",
      overrides: { capacityModel: { kind: "supply-ratio", ratio: 0.1, confidence: "live-direct" } },
      path: ["capacityModel", "confidence"], code: "invalid_value",
    },
    {
      name: "mutually exclusive reserve fallbacks",
      overrides: { capacityModel: { kind: "reserve-sync-metadata", fallbackRatio: 0.1, fallbackUsd: 1_000_000 } },
      path: ["capacityModel", "fallbackUsd"], code: "custom",
    },
    {
      name: "inverted fee bounds",
      overrides: { costModel: { kind: "dynamic-or-unclear", feeDescription: "Reviewed fees", feeBpsMin: 100, feeBpsMax: 50 } },
      path: ["costModel", "feeBpsMin"], code: "custom",
    },
    {
      name: "removed fee scenario",
      overrides: { costModel: { kind: "dynamic-or-unclear", feeDescription: "Reviewed fees", feeScenario: "stress" } },
      path: ["costModel"], code: "unrecognized_keys",
    },
    {
      name: "formula confidence with nonformula kind",
      overrides: { costModel: { kind: "dynamic-or-unclear", feeDescription: "Reviewed fees", confidence: "formula", feeModelKind: "documented-variable" } },
      path: ["costModel", "feeModelKind"], code: "custom",
    },
    {
      name: "formula kind without formula confidence",
      overrides: { costModel: { kind: "dynamic-or-unclear", feeDescription: "Reviewed fees", feeModelKind: "formula" } },
      path: ["costModel", "confidence"], code: "custom",
    },
    {
      name: "duplicate document support",
      overrides: { docs: [{ label: "Docs", url: "https://example.com/docs", supports: ["route", "route"] }] },
      path: ["docs", 0, "supports", 1], code: "custom",
    },
    {
      name: "future review date",
      overrides: { reviewedAt: "2999-01-01" },
      path: ["reviewedAt"], code: "custom",
    },
    {
      name: "nonpositive daily limit",
      overrides: { capacityModel: { kind: "supply-ratio", ratio: 0.1, dailyLimitUsd: 0 } },
      path: ["capacityModel", "dailyLimitUsd"], code: "too_small",
    },
  ])("rejects $name with a field-specific issue", ({ overrides, path, code }) => {
    expect(RedemptionBackstopConfigSchema.safeParse(baseConfig).success).toBe(true);
    const config = { ...baseConfig, ...overrides } as unknown as RedemptionBackstopConfig;
    const parsed = RedemptionBackstopConfigSchema.safeParse(config);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.map(({ code, path }) => ({ code, path }))).toEqual([{ code, path }]);
    }
    const result = validateFixture([singleOwner(config)]);
    const schemaFindings = result.findings.filter((finding) => finding.code === "schema-validation");
    expect(schemaFindings).toEqual([expect.objectContaining({
      severity: "error", stablecoinId: "usdt-tether",
      message: expect.stringContaining(`schema validation failed at ${path.join(".")}:`),
    })]);
    expect(result.findings.some((finding) => [
      "negative-fee-bps", "supply-ratio-out-of-range", "static-live-capacity-confidence",
      "reserve-sync-fallback-ratio-out-of-range", "total-score-cap-out-of-range",
    ].includes(finding.code))).toBe(false);
  });

  it("enforces canonical identities for tracked, collateral, and unresolved outputs", () => {
    const unknownTracked = validateFixture([
      singleOwner({
        ...baseConfig,
        outputAssetType: "stable-single",
        outputAssets: ["not-a-tracked-coin"],
      }),
    ]);
    expect(unknownTracked.findings).toContainEqual(
      expect.objectContaining({ code: "unknown-tracked-output-id", stablecoinId: "usdt-tether" }),
    );

    const unknownCollateral = validateFixture([
      {
        name: "collateral",
        filePath: "collateral.ts",
        configs: {
          "bold-liquity": {
            ...baseConfig,
            routeFamily: "collateral-redeem",
            outputAssetType: "mixed-collateral",
            outputAssets: ["asset:not-reviewed"],
          },
        },
        allowedRouteFamilies: ["collateral-redeem"],
      },
    ]);
    expect(unknownCollateral.findings).toContainEqual(
      expect.objectContaining({ code: "unknown-collateral-output-key", stablecoinId: "bold-liquity" }),
    );

    expect(
      validateRedemptionOutputIdentity("dai-makerdao", {
        kind: "tracked-stablecoin",
        trackedAssetIds: ["not-a-tracked-coin"],
      }),
    ).toContainEqual(expect.objectContaining({ code: "unknown-tracked-output-id" }));
    expect(
      validateRedemptionOutputIdentity("dai-makerdao", {
        kind: "tracked-stablecoin",
        trackedAssetIds: ["usdc-circle"],
      }),
    ).toEqual([]);
    expect(
      validateRedemptionOutputIdentity("bold-liquity", {
        kind: "collateral",
        assetKeys: ["asset:not-reviewed"],
      }),
    ).toContainEqual(expect.objectContaining({ code: "unknown-collateral-output-key" }));
    expect(
      validateRedemptionOutputIdentity("bold-liquity", {
        kind: "collateral",
        assetKeys: ["asset:weth", "asset:wsteth", "asset:reth"],
      }),
    ).toEqual([]);
    expect(
      validateRedemptionOutputIdentity("witry-brix", {
        kind: "unresolved-asset",
        assetKeys: ["asset:not-declared"],
      }),
    ).toContainEqual(expect.objectContaining({ code: "undeclared-unresolved-output-key" }));
    expect(
      validateRedemptionOutputIdentity("witry-brix", {
        kind: "unresolved-asset",
        assetKeys: ["asset:itry"],
      }),
    ).toEqual([]);
  });

  it("aligns configured output baskets to the shared exit-route asset-key bound", () => {
    const outputAssets = Array.from(
      { length: MAX_REDEMPTION_OUTPUT_ASSETS },
      (_, index) => `tracked-stablecoin-${index}`,
    );
    expect(
      RedemptionBackstopConfigSchema.safeParse({
        ...baseConfig,
        outputAssetType: "stable-basket",
        outputAssets,
      }).success,
    ).toBe(true);

    const oversized = RedemptionBackstopConfigSchema.safeParse({
      ...baseConfig,
      outputAssetType: "stable-basket",
      outputAssets: [...outputAssets, `tracked-stablecoin-${MAX_REDEMPTION_OUTPUT_ASSETS}`],
    });
    expect(oversized.success).toBe(false);
    if (!oversized.success) {
      expect(oversized.error.issues).toContainEqual(
        expect.objectContaining({ code: "too_big", path: ["outputAssets"], maximum: MAX_REDEMPTION_OUTPUT_ASSETS }),
      );
    }

    const mixedTrackedAndUntracked = RedemptionBackstopConfigSchema.safeParse({
      ...baseConfig,
      outputAssetType: "stable-basket",
      outputAssets: ["usdc-circle", "asset:vbusdc"],
    });
    expect(mixedTrackedAndUntracked.success).toBe(false);
    if (!mixedTrackedAndUntracked.success) {
      expect(mixedTrackedAndUntracked.error.issues).toContainEqual(
        expect.objectContaining({ code: "custom", path: ["outputAssets", 1] }),
      );
    }

    const unresolved = RedemptionBackstopConfigSchema.safeParse({
      ...baseConfig,
      outputAssetType: "stable-basket",
      unresolvedOutputAssetKeys: ["usdc-circle", "asset:vbusdc"],
      unresolvedOutputDisposition: "reviewed-external",
      reviewedAt: "2026-07-27",
    });
    expect(unresolved.success).toBe(true);

    const externalWithoutIdentity = RedemptionBackstopConfigSchema.safeParse({
      ...baseConfig,
      unresolvedOutputDisposition: "reviewed-external",
      reviewedAt: "2026-07-27",
    });
    expect(externalWithoutIdentity.success).toBe(false);
    if (!externalWithoutIdentity.success) {
      expect(externalWithoutIdentity.error.issues).toContainEqual(
        expect.objectContaining({
          path: ["unresolvedOutputDisposition"],
          code: "custom",
        }),
      );
    }

    const dispositionWithoutReviewDate = RedemptionBackstopConfigSchema.safeParse({
      ...baseConfig,
      unresolvedOutputAssetKeys: ["asset:vbusdc"],
      unresolvedOutputDisposition: "reviewed-external",
    });
    expect(dispositionWithoutReviewDate.success).toBe(false);
    if (!dispositionWithoutReviewDate.success) {
      expect(dispositionWithoutReviewDate.error.issues).toContainEqual(
        expect.objectContaining({
          path: ["unresolvedOutputDisposition"],
          code: "custom",
        }),
      );
    }

    const conflicting = RedemptionBackstopConfigSchema.safeParse({
      ...baseConfig,
      outputAssetType: "stable-basket",
      outputAssets: ["usdc-circle"],
      unresolvedOutputAssetKeys: ["asset:vbusdc"],
    });
    expect(conflicting.success).toBe(false);
    if (!conflicting.success) {
      expect(conflicting.error.issues).toContainEqual(
        expect.objectContaining({
          path: ["unresolvedOutputAssetKeys"],
          code: "custom",
        }),
      );
    }
  });
});

const { makeRoot, cleanup } = createTempRepoTracker("redemption-backstops");

const GATE_LOAD_TIMEOUT_MS = 15_000;
const TSX_LOADER = import.meta.resolve("tsx");
const TSCONFIG = resolve("tsconfig.json");

function captureStdio() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  return { stdout: () => stdout.join(""), stderr: () => stderr.join("") };
}

function prepareDocsMismatchFixture() {
  const root = makeRoot();
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, "docs/redemption-backstops.md"), "");
  writeFileSync(join(root, "docs/api-reference.md"), "");
  cpSync(
    join(process.cwd(), "shared/lib/redemption-backstop-configs"),
    join(root, "shared/lib/redemption-backstop-configs"),
    { recursive: true },
  );
  return { root, reportPath: join(root, "nested", "report.json") };
}

const cliBaseConfig: RedemptionBackstopConfig = {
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

function validateCliFixture(
  configs: Record<string, RedemptionBackstopConfig>,
  manifestOverrides: Partial<RedemptionBackstopConfigManifestEntry> = {},
) {
  const manifest: RedemptionBackstopConfigManifestEntry[] = [
    {
      name: "fixture",
      filePath: "fixture.ts",
      entries: defineRecordEntries(configs),
      allowedRouteFamilies: ["offchain-issuer", "stablecoin-redeem", "psm-swap"],
      ...manifestOverrides,
    },
  ];
  return validateRedemptionBackstopRegistry({
    manifest,
    mergedConfigs: configs,
    sourceTextByPath: new Map(),
  });
}

describe("check-redemption-backstops CLI", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  it("serializes a valid production registry to stdout and a nested report file", async () => {
    const reportPath = join(makeRoot(), "nested", "reports", "report.json");
    const output = captureStdio();
    const status = await main(["--json", "--report", reportPath]);
    expect(status).toBe(0);
    expect(output.stderr()).toBe("");
    const stdout = output.stdout();

    expect(readFileSync(reportPath, "utf8")).toBe(stdout);
    const report = JSON.parse(stdout) as {
      summary: { configuredCount: number };
      findings: Array<{ severity: string }>;
      auditRows: Array<{ stablecoinId: string }>;
    };
    expect(report.summary.configuredCount).toBeGreaterThan(0);
    expect(report.auditRows).toHaveLength(report.summary.configuredCount);
    expect(new Set(report.auditRows.map((row) => row.stablecoinId)).size).toBe(report.auditRows.length);
    expect(report.findings.filter((finding) => finding.severity === "error")).toEqual([]);
  }, GATE_LOAD_TIMEOUT_MS);

  it.each([false, true])("retains failed status and report output (json=%s)", async (json) => {
    const { root, reportPath } = prepareDocsMismatchFixture();
    vi.spyOn(process, "cwd").mockReturnValue(root);
    const output = captureStdio();
    const status = await main([...(json ? ["--json"] : []), "--report", reportPath]);
    expect(status).toBe(1);
    const reportText = readFileSync(reportPath, "utf8");
    const report = JSON.parse(reportText) as {
      findings: Array<{ severity: string; code: string; message: string }>;
    };
    expect(report.findings).toContainEqual(expect.objectContaining({
      severity: "error", code: "docs-configured-owner-missing",
    }));
    const errors = report.findings.filter((finding) => finding.severity === "error");
    expect(output.stdout()).toBe(json ? reportText : "");
    expect(output.stderr()).toBe(json ? "" :
      `Redemption backstop registry checks failed:\n${errors.map((error) => `  ${error.message}\n`).join("")}`);
  }, GATE_LOAD_TIMEOUT_MS);

  it("returns the validator failure through the spawned entrypoint", () => {
    // One real process keeps the exit-code/stream contract; every other case
    // runs the same main() in-process.
    const { root, reportPath } = prepareDocsMismatchFixture();
    const result = spawnSync(process.execPath, [
      "--import", TSX_LOADER,
      resolve(process.cwd(), "scripts/ci/check-redemption-backstops.ts"),
      "--json", "--report", reportPath,
    ], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, TSX_TSCONFIG_PATH: TSCONFIG },
    });
    expect(result.status, result.stderr || result.stdout).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(readFileSync(reportPath, "utf8"));
  }, GATE_LOAD_TIMEOUT_MS);

  it.each(["krusdc-keyrock", "steakusdg-steakhouse", "steakeurcv-steakhouse"])(
    "requires %s to retain its execution-only baseline rather than unconditionally consume reserve telemetry",
    (id) => {
      const config = getRedemptionBackstopConfig(id)!;
      const executionOnly = validateCliFixture({ [id]: config });
      expect(executionOnly.findings.filter((finding) => finding.stablecoinId === id && finding.severity === "error")).toEqual([]);

      const reserveConsuming = validateCliFixture({
        [id]: { ...config, capacityModel: { kind: "reserve-sync-metadata" } },
      });
      expect(reserveConsuming.findings).toContainEqual(expect.objectContaining({
        severity: "error", code: "unused-live-telemetry-policy-stale", stablecoinId: id,
      }));
    },
  );

  it.each([false, true])("retains unused native-M policy only with exact payout admission (bound=%s)", (bound) => {
    const config = getRedemptionBackstopConfig("usdr-rise")!;
    const report = validateCliFixture({
      "usdr-rise": {
        ...config,
        capacityModel: {
          kind: "reserve-sync-metadata",
          ...(bound ? { requiredOutputAssetKeys: ["wm-m0"] } : {}),
        },
      },
    });
    const stale = report.findings.some((finding) =>
      finding.code === "unused-live-telemetry-policy-stale" && finding.stablecoinId === "usdr-rise",
    );
    expect(stale).toBe(!bound);
  });


  it("requires dailyLimitUsd when config text cites a numeric daily limit", () => {
    const result = validateCliFixture(
      {
        "lisusd-lista": {
          ...cliBaseConfig,
          routeFamily: "psm-swap",
          accessModel: "permissionless-onchain",
          settlementModel: "atomic",
          executionModel: "deterministic-onchain",
          capacityModel: { kind: "supply-ratio", ratio: 0.15 },
          costModel: {
            kind: "fee-bps",
            feeBps: 200,
            feeDescription: "Fixture docs publish a 500,000 token daily redemption limit.",
          },
        },
      },
      { allowedRouteFamilies: ["psm-swap"] },
    );

    expect(result.findings).toContainEqual(
      expect.objectContaining({
        code: "daily-limit-mentioned-without-capacity-limit",
        stablecoinId: "lisusd-lista",
      }),
    );
  });

  it("ratchets active stablecoin redemption config coverage", () => {
    const result = validateRedemptionBackstopRegistry({
      manifest: [],
      mergedConfigs: {},
    });

    expect(result.findings).toContainEqual(
      expect.objectContaining({
        severity: "error",
        code: "unconfigured-active-ratchet-regressed",
      }),
    );
  });

  it("requires a policy when active live redemption telemetry is not consumed", () => {
    const result = validateCliFixture({
      "frxusd-frax": {
        ...cliBaseConfig,
        routeFamily: "stablecoin-redeem",
        accessModel: "permissionless-onchain",
        settlementModel: "atomic",
      },
    });

    expect(result.findings).toContainEqual(
      expect.objectContaining({
        severity: "error",
        code: "unused-live-redemption-telemetry",
        stablecoinId: "frxusd-frax",
      }),
    );
  });
});
