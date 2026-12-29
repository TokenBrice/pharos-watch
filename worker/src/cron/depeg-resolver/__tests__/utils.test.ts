import { makeStablecoinMeta } from "@shared/test-utils/stablecoin";
import { describe, expect, it, afterEach, vi } from "vitest";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { WORKER_FROZEN_IDS as FROZEN_IDS } from "@shared/lib/stablecoins/worker-runtime-registry";
import { DDR_PUBLIC_PREDICTION_BACKSTOP_DELAY_SEC } from "@shared/lib/methodology-versions/depeg-resolver-constants";
import { DDR_V2_EFFECTIVE_AT } from "@shared/lib/methodology-versions/windows.generated";
import {
  fallbackIncidentForEvent,
  fallbackStructural,
  buildDdrStructuralContext,
  toStructural,
} from "../utils";
import { makeEventRow } from "./depeg-resolver.test-support";
import { normalizeComputeOptions, DEFAULT_DDR_V2_STORE_CONTRACTS } from "../storage-adapters";

describe("peg taxonomy projection", () => {
  it("projects the canonical BRL currency for DefiLlama's peggedREAL type", () => {
    expect(fallbackStructural("brz-transfero", "BRZ", "peggedREAL").pegCurrency).toBe("BRL");
  });
});

function fixtureMeta(id: string, dependencyWeight: number): StablecoinMeta {
  const [upstreamAssetId] = [...FROZEN_IDS];
  if (!upstreamAssetId) throw new Error("The registry fixture requires a frozen upstream asset");
  return makeStablecoinMeta({
    id,
    symbol: "WRAP",
    name: "Wrapper fixture",
    dependencies: [{ id: upstreamAssetId, weight: dependencyWeight }],
  });
}

describe("V9 dependency impairment", () => {
  it("marks a wrapper impaired when its serial parent is frozen", () => {
    const [upstreamAssetId] = [...FROZEN_IDS];
    if (!upstreamAssetId) throw new Error("The registry fixture requires a frozen upstream asset");

    const projection = buildDdrStructuralContext([
      {
        id: "wrapper-fixture",
        dependencies: { serial: [{ upstreamAssetId }] },
      },
    ]);

    expect(toStructural(fixtureMeta("wrapper-fixture", 0.1), projection).dependencyImpaired).toBe(true);

  });

  it("keeps the legacy registry dependency check only when V9 is unavailable", () => {
    expect(toStructural(fixtureMeta("legacy-wrapper", 0.1), null).dependencyImpaired).toBe(false);
    expect(toStructural(fixtureMeta("legacy-wrapper", 0.3), null).dependencyImpaired).toBe(true);
  });

  it("does not propagate current depeg state through a healthy serial parent", () => {
    const projection = buildDdrStructuralContext([
      {
        id: "wrapper-fixture",
        dependencies: { serial: [{ upstreamAssetId: "usdc-circle" }] },
      },
    ]);

    expect(toStructural(fixtureMeta("wrapper-fixture", 1), projection).dependencyImpaired).toBe(false);

  });

  it("keeps interleaved runs independent, including unavailable publication fallback", () => {
    const [upstreamAssetId] = [...FROZEN_IDS];
    if (!upstreamAssetId) throw new Error("The registry fixture requires a frozen upstream asset");
    const meta = fixtureMeta("wrapper-fixture", 0.1);
    const context = (posture: string, key = "mint", impaired = false) => buildDdrStructuralContext([{
      id: meta.id, dependencies: { serial: impaired ? [{ upstreamAssetId }] : [] },
      breakdowns: { control: { components: [{ key, kind: "mint", posture }] } },
    }]);
    const impaired = context("unbounded-adverse", "mint", true);
    const adverse = { dependencyImpaired: true, authorityPosture: "unbounded-adverse" };
    expect(toStructural(meta, impaired)).toMatchObject(adverse);
    expect(toStructural(meta, context("bounded-admin"))).toMatchObject({ dependencyImpaired: false, authorityPosture: "bounded-admin" });
    expect(context("bounded-admin", "mint:bridge:x").get(meta.id)?.mintPosture).toBeNull();
    expect(toStructural(meta, null).dependencyImpaired).toBe(false);
    expect(toStructural(meta, impaired)).toMatchObject(adverse);
  });
});

describe("fallback incident projection", () => {
  it("projects a policy-universe incident with backstop eligibility from an open event", () => {
    const openRow = makeEventRow({
      id: 321,
      stablecoin_id: "usdc-circle",
      symbol: "USDC",
      started_at: DDR_V2_EFFECTIVE_AT + 60,
      ended_at: null,
    });

    expect(fallbackIncidentForEvent(openRow)).toEqual({
      incidentKey: "unresolved:321",
      eventId: 321,
      currentEventId: 321,
      stablecoinId: "usdc-circle",
      pegCurrency: "USD",
      direction: "below",
      startedAt: openRow.started_at,
      eligibleAt: openRow.started_at + DDR_PUBLIC_PREDICTION_BACKSTOP_DELAY_SEC,
      policyUniverseIncluded: true,
      rolloutActiveAtEnablement: false,
      confirmedAt: null,
      lockState: null,
    });
  });

  it("excludes a legacy event that closed before DDRv2 took effect", () => {
    const closedRow = makeEventRow({
      id: 322,
      started_at: DDR_V2_EFFECTIVE_AT - 1_000,
      ended_at: DDR_V2_EFFECTIVE_AT - 500,
    });

    expect(fallbackIncidentForEvent(closedRow)).toMatchObject({
      eligibleAt: closedRow.started_at + DDR_PUBLIC_PREDICTION_BACKSTOP_DELAY_SEC,
      policyUniverseIncluded: false,
      rolloutActiveAtEnablement: true,
    });
  });
});

describe("normalizeComputeOptions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("allocates distinct run identities and healthy defaults for the database shorthand", () => {
    vi.spyOn(Date, "now").mockReturnValue(1_780_358_400_999);
    const db = {} as D1Database;
    const signal = new AbortController().signal;
    const first = normalizeComputeOptions(db, signal);
    const second = normalizeComputeOptions(db);

    expect(first).toMatchObject({
      db, signal, runAt: 1_780_358_400, slot: "quarter-hour",
      stablecoinsCacheSafe: true, depegPipelineHealthy: true,
    });
    expect(first.storeContracts).toBe(DEFAULT_DDR_V2_STORE_CONTRACTS);
    expect(first.ddrRunId).toMatch(/^ddr:quarter-hour:1780358400:[0-9a-f]{12}$/);
    expect(second.ddrRunId).not.toBe(first.ddrRunId);
  });

  it("preserves explicit false health, zero run time and caller identity without dropping cancellation", () => {
    const db = {} as D1Database;
    const fallback = new AbortController().signal;
    const controller = new AbortController();
    controller.abort(new Error("cancel this run"));
    const contracts = { recordLockDeferral: vi.fn() };
    const normalized = normalizeComputeOptions({
      db, signal: controller.signal, runAt: 0, slot: "manual", ddrRunId: "operator-run",
      stablecoinsCacheSafe: false, depegPipelineHealthy: false,
      storeContracts: contracts,
    }, fallback);

    expect(normalized).toMatchObject({
      runAt: 0, slot: "manual", ddrRunId: "operator-run",
      stablecoinsCacheSafe: false, depegPipelineHealthy: false,
    });
    expect(normalized.signal).toBe(controller.signal);
    expect(normalized.signal?.aborted).toBe(true);
    expect(normalized.storeContracts.recordLockDeferral).toBe(contracts.recordLockDeferral);
    expect(normalized.storeContracts.sealPublicPrediction).toBe(DEFAULT_DDR_V2_STORE_CONTRACTS.sealPublicPrediction);
    expect(normalizeComputeOptions({ db }, fallback).signal).toBe(fallback);
    expect(normalizeComputeOptions({ db, slot: "manual", runAt: 12 }).ddrRunId)
      .toMatch(/^ddr:manual:12:[0-9a-f]{12}$/);
  });
});
