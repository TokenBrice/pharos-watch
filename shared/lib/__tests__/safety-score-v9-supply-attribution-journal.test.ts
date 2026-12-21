import { describe, expect, it } from "vitest";
import {
  SUPPLY_ATTRIBUTION_JOURNAL_FIXED_INPUT_MAX_ASSETS,
  SUPPLY_ATTRIBUTION_JOURNAL_FIXED_INPUT_MAX_BYTES,
  SUPPLY_ATTRIBUTION_JOURNAL_FIXED_INPUT_MAX_ENTRIES_PER_ASSET,
  SupplyAttributionJournalByIdV1Schema,
  SupplyAttributionJournalV1Schema,
  computeSupplyAttributionJournalIdV1,
  createSupplyAttributionJournalV1,
  admissionCodeForSupplyAttributionRejection,
  WM_SUPPLY_ATTRIBUTION_MAX_POST_CLOCK_SEC,
  type SupplyAttributionJournalV1Payload,
} from "../safety-score-v9-supply-attribution-journal";
import { stableJsonStringifyV1 } from "../stable-json";

const DIGEST = "a".repeat(64);

function payload(
  overrides: Partial<SupplyAttributionJournalV1Payload> = {},
): SupplyAttributionJournalV1Payload {
  return {
    schemaVersion: 1,
    lane: "supply-attribution",
    assetId: "wm-m0",
    attemptId: "supply-attribution:00000000-0000-4000-8000-000000000001",
    sourceId: "wm.reviewed-deployment-unit-partition.v1",
    sourceOriginClass: "onchain-observation",
    baseInputGenerationId: `report-cards-input:v1:${DIGEST}`,
    sourceGeneration: "report-cards:v8:fixture",
    registryFingerprint: DIGEST,
    routeInventoryDigest: DIGEST,
    attemptCode: "supply-attribution.collector.attempted",
    admissionCode: "supply-attribution.admission.accepted",
    fallbackCode: "supply-attribution.fallback.not-used",
    attemptedAtSec: 101,
    completedAtSec: 102,
    scoringClockSec: 100,
    sourceObservedAtSec: 99,
    failedRouteId: null,
    contentSha256: DIGEST,
    ...overrides,
  };
}

function xautPayload(overrides: Partial<SupplyAttributionJournalV1Payload> = {}): SupplyAttributionJournalV1Payload {
  return payload({
    assetId: "xaut-tether",
    sourceId: "xaut.canonical-lock-mint-group-partition.v2",
    sourceOriginClass: "issuer-disclosure-plus-onchain",
    ...overrides,
  });
}

describe("Safety Score V9 supply attribution journal runtime", () => {
  /** `createSupplyAttributionJournalV1` over `base(overrides)` must throw `re`. */
  const rejects = (re: RegExp, overrides: Partial<SupplyAttributionJournalV1Payload> = {}, base = payload) =>
    expect(() => createSupplyAttributionJournalV1(base(overrides))).toThrow(re);
  const AGGREGATE_ONLY = "supply-attribution.fallback.aggregate-only";

  it.each(["deployment-pin-lag-violation", "deployment-pin-header-mismatch"] as const)(
    "retains the exact Centrifuge pin rejection %s", rejectionCode => {
      const rejected = createSupplyAttributionJournalV1(payload({
        assetId: "jtrsy-anemoy", sourceId: "centrifuge.reviewed-deployment-unit-partition.v1",
        admissionCode: admissionCodeForSupplyAttributionRejection(rejectionCode), rejectionCode,
        fallbackCode: AGGREGATE_ONLY, contentSha256: null,
        sourceObservedAtSec: null, failedRouteId: "pharos:0xc18e6f730896971a79d748e8dea61067a9bc6040",
      }));
      expect(rejected.rejectionCode).toBe(rejectionCode);
      expect(rejected.admissionCode).toBe("supply-attribution.admission.rejected-invalid-payload");
    },
  );
  it("admits timestamped economic observation-stale without widening ordinary deployment vocabulary", () => {
    const stale = payload({
      assetId: "witry-brix", sourceId: "reviewed.economic-deployment-partition.v1",
      sourceOriginClass: "issuer-disclosure-plus-onchain",
      admissionCode: "supply-attribution.admission.rejected-stale", rejectionCode: "observation-stale",
      fallbackCode: AGGREGATE_ONLY, contentSha256: null,
      failedRouteId: "supply-attribution-input-stale-for-reference",
    });
    expect(createSupplyAttributionJournalV1(stale).rejectionCode).toBe("observation-stale");
    expect(() => createSupplyAttributionJournalV1({ ...stale, sourceObservedAtSec: null })).toThrow(/rejected source timestamp/);
    expect(() => createSupplyAttributionJournalV1({ ...stale,
      sourceId: "wm.reviewed-deployment-unit-partition.v1", sourceOriginClass: "onchain-observation",
    })).toThrow(/cannot emit observation-stale/);
  });

  it("content-addresses bounded accepted and rejected attempt records", () => {
    const accepted = createSupplyAttributionJournalV1(payload());
    const rejected = createSupplyAttributionJournalV1(payload({
      attemptId: "supply-attribution:00000000-0000-4000-8000-000000000002",
      admissionCode: "supply-attribution.admission.rejected-identity-drift",
      fallbackCode: AGGREGATE_ONLY,
      rejectionCode: "deployment-identity-mismatch",
      sourceObservedAtSec: null,
      failedRouteId: "base:0x437cc33344a0b27a429f795ff6b469c72698b291",
      contentSha256: null,
    }));

    expect(accepted.journalId).toBe(
      "supply-attribution-evidence:v1:9ae8937d6d507c1e7dd75a629d4f4e31803303181159dd4d154243a3a3f96836",
    );
    expect(rejected.journalId).not.toBe(accepted.journalId);
    expect(SupplyAttributionJournalByIdV1Schema.parse({ "wm-m0": [rejected, accepted] })["wm-m0"]).toEqual([accepted, rejected]);
    expect(JSON.stringify(SupplyAttributionJournalByIdV1Schema.parse({ "wm-m0": [accepted] }))).toBe(
      '{"wm-m0":[{"schemaVersion":1,"lane":"supply-attribution","assetId":"wm-m0","attemptId":"supply-attribution:00000000-0000-4000-8000-000000000001","sourceId":"wm.reviewed-deployment-unit-partition.v1","sourceOriginClass":"onchain-observation","baseInputGenerationId":"report-cards-input:v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","sourceGeneration":"report-cards:v8:fixture","registryFingerprint":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","routeInventoryDigest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","attemptCode":"supply-attribution.collector.attempted","admissionCode":"supply-attribution.admission.accepted","fallbackCode":"supply-attribution.fallback.not-used","attemptedAtSec":101,"completedAtSec":102,"scoringClockSec":100,"sourceObservedAtSec":99,"failedRouteId":null,"contentSha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","journalId":"supply-attribution-evidence:v1:9ae8937d6d507c1e7dd75a629d4f4e31803303181159dd4d154243a3a3f96836"}]}'
    );
  });

  it("parses immutable pre-diagnostic V1 rows without changing their IDs", () => {
    const { rejectionCode: _rejectionCode, ...legacyPayload } = payload({
      admissionCode: "supply-attribution.admission.rejected-stale", fallbackCode: AGGREGATE_ONLY,
      rejectionCode: "safe-block-unavailable", sourceObservedAtSec: null, contentSha256: null,
    });
    const legacyRecord = { ...legacyPayload, journalId: computeSupplyAttributionJournalIdV1(legacyPayload) };

    expect(SupplyAttributionJournalV1Schema.parse(legacyRecord)).toEqual(legacyRecord);
    expect(() => createSupplyAttributionJournalV1(legacyPayload as SupplyAttributionJournalV1Payload)).toThrow(/exact leaf code/);
  });

  it("retains exact bounded XAUT rejection diagnostics", () => {
    const staleXaut: Partial<SupplyAttributionJournalV1Payload> = {
      admissionCode: "supply-attribution.admission.rejected-stale", fallbackCode: AGGREGATE_ONLY,
      rejectionCode: "transparency-stale", contentSha256: null,
    };
    expect(createSupplyAttributionJournalV1(xautPayload({ ...staleXaut, sourceObservedAtSec: 90 })))
      .toMatchObject({ rejectionCode: "transparency-stale", sourceObservedAtSec: 90 });
    rejects(/requires its rejected source timestamp/, { ...staleXaut, sourceObservedAtSec: null }, xautPayload);
    rejects(/cannot emit transparency-stale/, { rejectionCode: "transparency-stale" });
  });

  it("binds each exact rejection leaf to its aggregate admission class", () => {
    rejects(/transparency-stale requires supply-attribution\.admission\.rejected-stale/, {
      admissionCode: "supply-attribution.admission.rejected-upstream", fallbackCode: AGGREGATE_ONLY,
      rejectionCode: "transparency-stale", sourceObservedAtSec: 90, contentSha256: null,
    }, xautPayload);
  });

  it("records XAUT issuer disclosure plus onchain evidence distinctly", () => {
    expect(createSupplyAttributionJournalV1(xautPayload())).toMatchObject({
      assetId: "xaut-tether", sourceOriginClass: "issuer-disclosure-plus-onchain", admissionCode: "supply-attribution.admission.accepted",
    });
  });

  it("records Centrifuge deployment packets as onchain evidence", () => {
    expect(createSupplyAttributionJournalV1(payload({
      assetId: "jtrsy-anemoy", sourceId: "centrifuge.reviewed-deployment-unit-partition.v1",
    }))).toMatchObject({
      assetId: "jtrsy-anemoy", sourceOriginClass: "onchain-observation", admissionCode: "supply-attribution.admission.accepted",
    });
  });

  it.each([
    [payload({ sourceOriginClass: "issuer-disclosure-plus-onchain" }), /requires onchain-observation origin/],
    [xautPayload({ sourceOriginClass: "onchain-observation" }), /requires issuer-disclosure-plus-onchain origin/],
  ])("rejects a mismatched provenance tuple %#", (record, error) => {
    expect(() => createSupplyAttributionJournalV1(record)).toThrow(error);
  });

  it("admits only the bounded wM finality exception after the scoring clock", () => {
    const atClock = 100 + WM_SUPPLY_ATTRIBUTION_MAX_POST_CLOCK_SEC;
    expect(() => createSupplyAttributionJournalV1(payload({ completedAtSec: atClock, sourceObservedAtSec: atClock }))).not.toThrow();
    rejects(/scoring clock/, { completedAtSec: atClock + 1, sourceObservedAtSec: atClock + 1 });
    rejects(/scoring clock/, { completedAtSec: 101, sourceObservedAtSec: 102 });
    rejects(/scoring clock/, { sourceObservedAtSec: 101 }, xautPayload);
  });

  it("rejects incoherent state, future source evidence, secrets, and unknown fields", () => {
    rejects(/aggregate-only fallback/, {
      admissionCode: "supply-attribution.admission.rejected-upstream", fallbackCode: "supply-attribution.fallback.not-used",
      rejectionCode: "chain-rpc-unavailable", sourceObservedAtSec: null, contentSha256: null,
    });
    expect(() => createSupplyAttributionJournalV1(payload({ failedRouteId: "https://rpc.example" }))).toThrow();
    expect(() => createSupplyAttributionJournalV1({ ...payload(), unexpected: true } as SupplyAttributionJournalV1Payload)).toThrow();
    expect(() => createSupplyAttributionJournalV1(payload({ contentSha256: "not-a-digest" }))).toThrow();
  });

  it("retains future XAUT timestamps only as rejected clock-skew diagnostics", () => {
    expect(createSupplyAttributionJournalV1(xautPayload({
      sourceObservedAtSec: 200, admissionCode: "supply-attribution.admission.rejected-skew",
      rejectionCode: "transparency-clock-skew", fallbackCode: AGGREGATE_ONLY, contentSha256: null,
    }))).toMatchObject({
      sourceObservedAtSec: 200, admissionCode: "supply-attribution.admission.rejected-skew",
      rejectionCode: "transparency-clock-skew", contentSha256: null,
    });
  });

  it("rejects completion before attempt independently of source chronology", () => {
    rejects(/predate/, { completedAtSec: 100 });
  });

  it("requires accepted content, source time, and a successful route independently", () => {
    for (const override of [
      { contentSha256: null },
      { sourceObservedAtSec: null },
      { failedRouteId: "base:0x437cc33344a0b27a429f795ff6b469c72698b291" },
    ]) rejects(/requires content and source time/, override);
  });

  it("rejects content retained by an otherwise coherent rejected record", () => {
    rejects(/rejected attribution cannot carry content/, {
      admissionCode: "supply-attribution.admission.rejected-upstream", rejectionCode: "chain-rpc-unavailable", fallbackCode: AGGREGATE_ONLY,
    });
  });

  it("rejects a source-allowed rejection code on accepted evidence", () => {
    rejects(/cannot carry a rejection code/, { rejectionCode: "chain-rpc-unavailable" });
  });

  it("enforces the canonical serialized entry-size bound", () => {
    rejects(/exceeds 1152 bytes/, {
      attemptId: `attempt:${"a".repeat(180)}`, baseInputGenerationId: `input:${"b".repeat(180)}`, sourceGeneration: `source:${"c".repeat(180)}`,
    });
  });

  it("retains both maximum-sized attempts for every asset in the expanded cohort", () => {
    const journal = Object.fromEntries(
      Array.from({ length: SUPPLY_ATTRIBUTION_JOURNAL_FIXED_INPUT_MAX_ASSETS }, (_, index) => {
        const assetId = `asset-${String(index).padStart(3, "0")}-`.padEnd(128, "a");
        const records = Array.from(
          { length: SUPPLY_ATTRIBUTION_JOURNAL_FIXED_INPUT_MAX_ENTRIES_PER_ASSET },
          (_, attempt) => {
            const value = payload({ assetId, attemptId: `attempt-${attempt}`, sourceGeneration: "s" });
            // The record-size check includes the content-addressed journal ID.
            // Fill it exactly; maximum map keys count additionally in the map.
            const recordBytes = stableJsonStringifyV1(createSupplyAttributionJournalV1(value)).length;
            value.sourceGeneration = "s".repeat(1_152 - recordBytes + 1);
            return createSupplyAttributionJournalV1(value);
          },
        );
        return [assetId, records];
      }),
    );
    expect(new TextEncoder().encode(stableJsonStringifyV1(journal)).byteLength)
      .toBeLessThanOrEqual(SUPPLY_ATTRIBUTION_JOURNAL_FIXED_INPUT_MAX_BYTES);
    const parsed = SupplyAttributionJournalByIdV1Schema.parse(journal);
    expect(Object.keys(parsed)).toHaveLength(SUPPLY_ATTRIBUTION_JOURNAL_FIXED_INPUT_MAX_ASSETS);
    expect(Object.values(parsed).every(records =>
      records.length === SUPPLY_ATTRIBUTION_JOURNAL_FIXED_INPUT_MAX_ENTRIES_PER_ASSET)).toBe(true);
  });

  it("rejects an over-cap cohort instead of truncating any asset", () => {
    const journal = Object.fromEntries(
      Array.from({ length: SUPPLY_ATTRIBUTION_JOURNAL_FIXED_INPUT_MAX_ASSETS + 1 }, (_, index) => {
        const assetId = `asset-${index}`;
        return [assetId, [createSupplyAttributionJournalV1(payload({ assetId }))]];
      }),
    );
    expect(() => SupplyAttributionJournalByIdV1Schema.parse(journal))
      .toThrow(`covers more than ${SUPPLY_ATTRIBUTION_JOURNAL_FIXED_INPUT_MAX_ASSETS} assets`);
  });

  it("rejects a third attempt without silently pruning evidence", () => {
    const records = Array.from(
      { length: SUPPLY_ATTRIBUTION_JOURNAL_FIXED_INPUT_MAX_ENTRIES_PER_ASSET + 1 },
      (_, index) => createSupplyAttributionJournalV1(payload({ attemptId: `attempt-${index}` })),
    );
    expect(() => SupplyAttributionJournalByIdV1Schema.parse({ "wm-m0": records }))
      .toThrow(`at most ${SUPPLY_ATTRIBUTION_JOURNAL_FIXED_INPUT_MAX_ENTRIES_PER_ASSET} entries`);
  });

  it("rejects duplicate attempts in the fixed-input projection", () => {
    const record = createSupplyAttributionJournalV1(payload());
    expect(() =>
      SupplyAttributionJournalByIdV1Schema.parse({
        "wm-m0": [record, record],
      }),
    ).toThrow(/duplicate attempt/);
  });
});
