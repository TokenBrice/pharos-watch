import { describe, expect, it } from "vitest";
import { summarizeCronMetadata } from "../cron-metadata-summary";

describe("summarizeCronMetadata", () => {
  it("renders partition stage counts, raw ratios and omitted details from the shared schema", () => {
    const onchainPartition = { candidates: 8, entered: 1, retained: 1, carried: 1, divergent: 2,
      unreadable: 2, deadlineSkipped: 2, carryExpired: 1, divergences: [{ id: "coin-a", ratio: 1.23456789 }],
      divergencesTruncated: 1 };
    expect(summarizeCronMetadata("sync-stablecoins", { onchainPartition })).toEqual([
      "partition candidates 8: entered 1, retained 1, carried 1",
      "partition outcomes: divergent 2, unreadable 2, deadline-skipped 2, carry-expired 1",
      "divergent partitions: coin-a 1.23456789x (+1 omitted)",
    ]);
    for (const value of [null, undefined, {}, { ...onchainPartition, unreadable: null }]) {
      expect(summarizeCronMetadata("sync-stablecoins", { onchainPartition: value }))
        .toEqual(["partition evidence unavailable"]);
    }
    expect(summarizeCronMetadata("sync-stablecoins", { onchainPartition: {
      candidates: 0, entered: 0, retained: 0, carried: 0, divergent: 0, unreadable: 0,
      deadlineSkipped: 0, carryExpired: 0, divergences: [], divergencesTruncated: 0,
    } })).toEqual([
      "partition candidates 0: entered 0, retained 0, carried 0",
      "partition outcomes: divergent 0, unreadable 0, deadline-skipped 0, carry-expired 0",
    ]);
  });

  it("does not invent numeric streaks or empty-sample ok counts and respects published pass counts", () => {
    const s = summarizeCronMetadata("status-self-check", { discrepancyStreak: null, probeFailureStreak: null, reason: "status-self-check-persistence-failed" });
    expect([s.some((l) => l.includes("streak")), s]).toEqual([false, expect.arrayContaining(["reason status-self-check-persistence-failed"])]);
    const degraded = summarizeCronMetadata("status-self-check", { sampleCount: 5, passCount: 4, failCount: 0, probeStatus: "degraded" });
    expect([degraded, degraded.some((l) => l.includes("5/5 ok"))]).toEqual([expect.arrayContaining(["probes 4/5 ok, 0 failed (degraded)"]), false]);
    expect(summarizeCronMetadata("status-self-check", { sampleCount: 5, failCount: 1, probeStatus: "degraded" })).toContain("probes 4/5 ok, 1 failed (degraded)");
    const empty = summarizeCronMetadata("status-self-check", { sampleCount: 0, passCount: 0, failCount: 0, probeStatus: "stale", p95LatencyMs: 0 });
    expect([empty.some((l) => l.includes("/0 ok")), empty.some((l) => l.includes("p95"))]).toEqual([false, false]);
  });

  it("separates observed global excess from named source quarantine", () => {
    expect(summarizeCronMetadata("sync-dex-liquidity", {
      sourceCoverage: {
        globalProtocolOverCapUsd: 60,
        protocolTvlQuarantine: { reason: "fallback-protocol-tvl-exceeds-headroom", poolCount: 1, tvlUsd: 50 },
      },
    })).toEqual([
      "protocol TVL quarantine 1 pools, 50 TVL excluded (fallback-protocol-tvl-exceeds-headroom)",
      "global protocol TVL excess 60 observed (not reduced)",
    ]);
  });
  it("summarizes unknown-job resource evidence without inventing heap or platform outcomes", () => {
    const resourcePressure = {
      phase: "read", observedAt: 100, bodyCapBytes: 4, cacheCapBytes: null,
      cacheEntryCapBytes: null, maxConcurrentDecodes: null, inputCapBytes: null, catalogMaxAssets: null,
      intakeBytes: 0, cacheBytes: null, rejectedBodies: 0, inputBytes: null, catalogAssets: null,
      intakeBasis: "actual-stream", cacheBasis: "unavailable", guard: "within-policy",
      platformOutcome: null, platformOutcomeSource: null,
      heapUsedBytes: null, heapUnavailableReason: "workers-runtime-no-heap-api",
    };
    expect(summarizeCronMetadata("unknown", { resourcePressure })).toEqual([
      "resource read @100: within-policy",
      "intake 0 bytes (actual-stream); estimated cache unavailable (unavailable)",
      "rejected bodies 0; platform unavailable; heap unavailable",
    ]);
    expect(summarizeCronMetadata("unknown", { resourcePressure: { heapUsedBytes: 0 } }))
      .toEqual(["resource evidence unavailable"]);
  });

  it("uses column reasons for unknown and metadata-free jobs", () => {
    expect(summarizeCronMetadata("unknown", undefined, "column-only")).toEqual(["reason column-only"]);
    expect(summarizeCronMetadata("unknown", { reason: "legacy" }, "canonical")).toEqual(["reason canonical"]);
    expect(summarizeCronMetadata("unknown", { reason: "legacy" })).toEqual(["reason legacy"]);
    expect(summarizeCronMetadata("snapshot-supply", { reason: "legacy" }, "canonical"))
      .toEqual(["reason canonical"]);
    expect(summarizeCronMetadata("unknown", undefined)).toEqual([]);
  });

  it("appends canonical findings without replacing specialized summaries or duplicating reasons", () => {
    const quality = { reason: "partial-input", reasons: ["partial-input", "coverage-gap"], sources: { reserves: { reason: "stale" } } };
    expect(summarizeCronMetadata("unknown", { quality, reason: "execution-failed" })).toEqual([
      "finding partial-input", "finding coverage-gap", "finding reserves:stale", "reason execution-failed",
    ]);
    const known = summarizeCronMetadata("snapshot-supply", { reason: "partial_snapshot_blocked", quality });
    expect(known.filter((line) => line === "reason partial_snapshot_blocked")).toHaveLength(1);
    expect(known).toContain("finding reserves:stale");
  });
  it("surfaces ambiguous Telegram effects and their age", () => {
    const summary = summarizeCronMetadata("telegram-degradation-watchdog", {
      pendingBacklog: { triggered: true, executionUnknown: 15, oldestExecutionUnknownAgeSec: 65_203, detail: "executionUnknown=15, sustainedSec=61200" },
      safetySource: { triggered: false },
      zeroSend: { triggered: false },
    });
    expect(summary).toEqual(expect.arrayContaining(["pending-delivery incident triggered", "execution unknown 15", "oldest ambiguous effect 65203s"]));
  });

  it("summarizes redemption active denominator and mint-burn lagging counts", () => {
    expect(summarizeCronMetadata("sync-redemption-backstops", {
      configured: 100, activeConfigured: 80, resolved: 78, activeResolved: 78, cacheAbsentConfigured: 2, dynamic: 70, estimated: 8, failed: 0,
    })).toEqual(["resolved 78/80 of 100 configured", "source mix dynamic 70, estimated 8", "missing from cache 2"]);
    expect(summarizeCronMetadata("sync-mint-burn", {
      laggingConfigs: [{ symbol: "USDC", lagBlocks: 120 }, { symbol: "USDT", lagBlocks: 0 }],
    })).toEqual(["top-2 lag sample: 1 lagging"]);
  });

  describe("cron-sentinel breach evidence", () => {
    const summarize = (metadata: Record<string, unknown>) =>
      summarizeCronMetadata("cron-sentinel", { sources: { duration: { status: "ok", metadata } } });

    it.each([undefined, null, "invalid", {}, [null], [""], [" "], ["slow-job", 42]])(
      "does not call missing or malformed arrays empty: %j",
      (value) => {
        const lines = summarize({ runtimeBreaching: value, slotAbandonmentBreaching: value });
        expect(lines).toEqual(expect.arrayContaining(["runtime breaches unavailable", "slot abandonment unavailable"]));
        expect(lines.join(" ")).not.toContain("none");
      },
    );

    it("reserves none for validated empty arrays and keeps dimensions independent", () => {
      expect(summarize({ runtimeBreaching: [], slotAbandonmentBreaching: [] })).toEqual(expect.arrayContaining(["runtime breaches none", "slot abandonment none"]));
      expect(summarize({ runtimeBreaching: ["slow-job"] })).toEqual(expect.arrayContaining(["runtime breaches slow-job", "slot abandonment unavailable"]));
      expect(summarize({ slotAbandonmentBreaching: ["missed-slot"] })).toEqual(expect.arrayContaining(["runtime breaches unavailable", "slot abandonment missed-slot"]));
    });
  });

  it.each([
    { status: "error", metadata: { reason: "duration-query-failed" } },
    { status: "missing", reason: "source-state-missing", metadata: null },
    { status: "error", error: "Invalid persisted sentinel source state" },
  ])("preserves nested sentinel source status and reason: $status", (duration) => {
    const summary = summarizeCronMetadata("cron-sentinel", { sources: { duration } });
    expect(summary).toContain(`sources duration ${duration.status} (${duration.reason ?? duration.metadata?.reason ?? duration.error})`);
    expect(summary.join(" ")).not.toContain("none");
  });

});
