import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import {
  buildSourceIndependenceReport,
  renderSourceIndependenceMarkdown,
} from "../../maintenance/audit-source-independence";
import {
  computeStressBacktest,
  renderStressAnchorTable,
  STRESS_ANCHORS,
  STRESS_NEGATIVE_CONTROLS,
} from "../../maintenance/backtest-stress-signals";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export async function verifyOfflineValidationClis(): Promise<void> {
  const root = resolve(import.meta.dirname, "../../..");
  for (const script of ["audit-source-independence", "backtest-stress-signals"]) {
    const file = `scripts/maintenance/${script}.ts`;
    const help = spawnSync(process.execPath, ["--import", "tsx", file, "--help"], { cwd: root, encoding: "utf8" });
    assert(help.status === 0 && help.stdout.includes("Usage:"), `${script} --help failed: ${help.status} ${help.stderr}`);
    const bad = spawnSync(process.execPath, ["--import", "tsx", file, "--bogus"], { cwd: root, encoding: "utf8" });
    assert(bad.status === 2, `${script} usage exit was ${bad.status}`);
  }

  const liveCoin = {
    id: "audd-novatti",
    name: "AUDD",
    symbol: "AUDD",
    flags: { backing: "rwa-backed", pegCurrency: "AUD", governance: "centralized" },
    detailProvider: "coingecko",
    liveReservesConfig: {
      adapter: "erc4626-single-asset",
      version: 1,
      semantics: "single-asset",
      inputs: { primary: { kind: "onchain-evm", chain: "ethereum", rpcMode: "public-rpc" } },
      params: {},
    },
  } as unknown as StablecoinMeta;
  const gapCoin = {
    id: "gap-coin",
    name: "Gap",
    symbol: "GAP",
    flags: { backing: "rwa-backed", pegCurrency: "USD", governance: "centralized" },
    detailProvider: "defillama",
  } as unknown as StablecoinMeta;
  const report = buildSourceIndependenceReport({
    activeCoins: [liveCoin, gapCoin],
    notes: {},
    scoreGradeLiveIds: new Set(["audd-novatti"]),
  });
  assert(report.summary.activeWithoutLiveReserveConfig === 1, "gap count");
  assert(report.summary.independentConfiguredLiveCount === 1, "configured independent count");
  assert(report.summary.singleProviderPricingExposureCount === 1, "single provider pricing count");
  assert(report.summary.scoreGradeLiveCount === 1, "capture score-grade count");
  assert(report.upstreamProviders[0]?.provider === "onchain-evm:ethereum:public-rpc", "upstream provider key");
  assert(renderSourceIndependenceMarkdown(report).includes("erc4626-single-asset"), "source markdown");

  assert(STRESS_ANCHORS.length > 0 && STRESS_NEGATIVE_CONTROLS.length > 0, "locked anchor cohort");
  const table = renderStressAnchorTable();
  assert(table.includes(STRESS_ANCHORS[0]!.sourcePath) && table.includes("Negative-Control Calm Anchors"), "anchor table");
  const anchor = STRESS_ANCHORS[0]!;
  const dews = Array.from({ length: 14 }, (_, index) => ({
    stablecoinId: anchor.stablecoinId,
    observedAt: anchor.onsetAt - (index + 1) * 86_400,
    score: index === 2 ? 40 : 0,
    band: index === 2 ? "ALERT" : "CALM",
  }));
  const result = computeStressBacktest({
    depegEvents: [{ stablecoinId: anchor.stablecoinId, startedAt: anchor.onsetAt, endedAt: anchor.resolvedAt, peakDeviationBps: anchor.peakDeviationBps }],
    dews,
  });
  assert(result.anchors[0]?.eventMatched === true, "depeg event match");
  assert(result.anchors[0]?.dews.detected === true && result.anchors[0]?.dews.leadTimeDays === 3, "DEWS detection lead time");
  assert(result.summary.dewsDetectionRate === 1 && result.summary.leadTimeDaysP50 === 3, "detection summary");
  assert(result.summary.negativeControlFalsePositiveDays === null, "uncovered control must remain unavailable");
}
