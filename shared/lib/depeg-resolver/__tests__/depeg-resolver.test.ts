import { describe, expect, it } from "vitest";
import { classifyDepegClosure } from "../../depeg-closure";
import {
  buildDurationTrainingCorpus,
  computeDuration,
  candidateStrata,
  depthBucket,
  groupDurationLabelIncidents,
  groupIncidents,
  quarantinedCoins,
  resolveDepeg,
  structuralClass,
  type DdrActiveEventInput,
  type DdrCoinStructural,
  type DdrHistoricalEvent,
  type DdrIncident,
  type DdrLiveContext,
  type DdrStratumKey,
  type DdrSupplyContext,
  type DdrV9ExitContext,
  type DdrWindDownFingerprintContext,
} from "../index";
import { resolveOutlook } from "../resolution";

const belowPegStratum = (depths: string[], structural: string, currency: string) =>
  ({ direction: "below", depths, structural, currency });

const V9_ID = { status: "v9-identified" as const, reason: null, identity: null };
const baseSupply = (over: Partial<DdrSupplyContext> = {}): DdrSupplyContext =>
  ({ covered: true, change7dPct: 0, change30dPct: 0, mintSurge: false, ...over });
const baseLive = (over: Partial<DdrLiveContext & DdrWindDownFingerprintContext> = {}): DdrLiveContext & DdrWindDownFingerprintContext => ({ ...over });
const v9Exit = (over: Partial<DdrV9ExitContext> = {}): DdrV9ExitContext => ({
  pillarScore: 80, reasonCodes: [], stressRequest: { requestedNotionalUsd: 1_000_000 },
  primaryRoute: { key: "redemption:measured", score: 80, capacity: { executableUsd: 500_000, requestedNotionalUsd: 1_000_000, completionRatio: 0.5 } },
  ...over,
});
const event = (over: Partial<DdrActiveEventInput> = {}): DdrActiveEventInput => ({
  id: 1, stablecoinId: "x", symbol: "X", pegType: "peggedUSD", direction: "below",
  peakDeviationBps: -300, startedAt: 1_000_000, pegReference: 1, currentDeviationBps: -300, ...over,
});
const coin = (over: Partial<DdrCoinStructural> = {}): DdrCoinStructural =>
  ({ id: "x", symbol: "X", name: "X", pegCurrency: "USD", governance: "decentralized", ...over });
const outlook = (
  ev: Partial<DdrActiveEventInput> = {},
  c: Partial<DdrCoinStructural> = {},
  sup: Partial<DdrSupplyContext> = {},
  live: Partial<DdrLiveContext & DdrWindDownFingerprintContext> = {},
  nowSec?: number,
) => resolveOutlook(event(ev), coin(c), baseSupply(sup), baseLive(live), nowSec);
const findFactor = (r: ReturnType<typeof resolveOutlook>, code: string) =>
  r.factors.find((f) => f.code === code) ?? null;

function incident(stablecoinId: string, startedAt: number, durationSec: number | null, over: Partial<DdrIncident> = {}): DdrIncident {
  return {
    stablecoinId, direction: "below", peakDeviationBps: -500, depth: "moderate", currency: "USD", structural: "robust",
    startedAt, endedAt: durationSec == null ? null : startedAt + durationSec, durationSec, recovered: durationSec != null,
    fragments: [{ offsetSec: 0, peakDeviationBps: over.peakDeviationBps ?? -500 }],
    ...over,
  };
}

const hist = (stablecoinId: string, startedAt: number, endedAt: number | null, over: Partial<DdrHistoricalEvent> = {}): DdrHistoricalEvent => ({
  stablecoinId, direction: "below", peakDeviationBps: -300, startedAt, endedAt, recoveryPrice: null, ...over,
});

describe("depthBucket", () => {
  it("matches spike thresholds", () => {
    expect([-100, -250, -900, -2000, -9025].map(depthBucket)).toEqual(["minor", "minor", "moderate", "severe", "catastrophic"]);
  });
});

describe("structuralClass", () => {
  it("treats immutable CDP as robust and concentrated/algorithmic as fragile", () => {
    expect(structuralClass(coin({ mechanismArchetype: "cdp", authorityPosture: "none-resolved" }))).toBe("robust");
    expect(structuralClass(coin({ mechanismArchetype: "algorithmic" }))).toBe("fragile");
    expect(structuralClass(coin({ authorityPosture: "unbounded-adverse" }))).toBe("fragile");
    expect(structuralClass(coin({ collateralQuality: "exotic", mechanismArchetype: "cdp" }))).toBe("fragile");
  });

  it("keeps collateral-gated authority fragile", () => {
    expect(structuralClass(coin({ authorityPosture: "collateral-gated" }))).toBe("fragile");
  });

  it("reads none-resolved-mint as benign but not as structurally robust", () => {
    expect(structuralClass(coin({ mechanismArchetype: "fiat-cash", authorityPosture: "none-resolved-mint" }))).toBe("robust");
    expect(structuralClass(coin({ authorityPosture: "none-resolved-mint" }))).toBe("fragile");
    expect(structuralClass(coin({ authorityPosture: "none-resolved" }))).toBe("robust");
  });
});

describe("DDR curated-posture set membership — pinned", () => {
  const surging = { mintSurge: true, change7dPct: 40 };
  const deepBelow = { direction: "below" as const, peakDeviationBps: -2000 };
  const k1 = (posture: string) => findFactor(
    outlook(deepBelow, { authorityPosture: posture as DdrCoinStructural["authorityPosture"] }, surging),
    "K1_supply_weaponization",
  );

  it.each(["unbounded-reconciled"])("keeps %s fragile, risky, and severe-surge eligible", (posture) => {
    expect(structuralClass(coin({ mechanismArchetype: "fiat-cash", authorityPosture: posture }))).toBe("fragile");
    expect(k1(posture)).toMatchObject({ severity: "severe" });
  });

  it("keeps concentrated-admin fragile and risky but never severe on surge alone", () => {
    expect(structuralClass(coin({ authorityPosture: "concentrated-admin" }))).toBe("fragile");
    expect(k1("concentrated-admin")).toMatchObject({ severity: "elevated" });
  });

  it("keeps none-resolved-mint out of every adverse set", () => {
    expect(structuralClass(coin({ mechanismArchetype: "fiat-cash", authorityPosture: "none-resolved-mint" }))).toBe("robust");
    expect(k1("none-resolved-mint")).toBeNull();
    expect(k1("none-resolved")).toBeNull();
    expect(findFactor(
      outlook(deepBelow, { authorityPosture: "none-resolved-mint", mintAuthorityScoreBand: "concentrated" }, surging),
      "K1_supply_weaponization",
    )).toMatchObject({ severity: "elevated" });
  });

  it("grants the mint-scoped value the weak R1 rung, never the strong one", () => {
    const anchorFor = (posture: string) => findFactor(
      outlook({ direction: "below", peakDeviationBps: -300 }, { authorityPosture: posture as DdrCoinStructural["authorityPosture"] }),
      "R1_noninflatable_supply",
    );
    expect(anchorFor("none-resolved")).toMatchObject({ severity: "strong" });
    expect(anchorFor("none-resolved-mint")).toMatchObject({ kind: "anchor", severity: "weak" });
    expect(anchorFor("bounded-admin")).toBeNull();
  });

  it("keeps the immutable mint path strong and the governed mint path weak", () => {
    const anchorFor = (patch: Partial<DdrCoinStructural>) => findFactor(
      outlook({ direction: "below", peakDeviationBps: -300 }, { authorityPosture: "none-resolved-mint", ...patch }),
      "R1_noninflatable_supply",
    );
    expect(anchorFor({ mintPath: "immutable-user-collateralized" })).toMatchObject({ severity: "strong" });
    expect(anchorFor({ mintPath: "user-collateralized-governed" })).toMatchObject({ severity: "weak" });
  });

  it("gives adverse authority no new R1 anchor while retaining the governed path's weak anchor", () => {
    const anchorFor = (mintPath?: DdrCoinStructural["mintPath"]) => findFactor(
      outlook({}, { authorityPosture: "unbounded-adverse", mintPath }),
      "R1_noninflatable_supply",
    );
    expect(anchorFor()).toBeNull();
    expect(anchorFor("issuer-direct-mint")).toBeNull();
    expect(anchorFor("user-collateralized-governed")).toMatchObject({ kind: "anchor", severity: "weak" });
  });

  it("keeps adverse K1 gated by below-peg supply expansion or a recent mint incident", () => {
    const killFor = (direction: DdrActiveEventInput["direction"], sup: Partial<DdrSupplyContext>, mintIncidents?: DdrCoinStructural["mintIncidents"]) =>
      findFactor(outlook({ direction, peakDeviationBps: -2000 }, { authorityPosture: "unbounded-adverse", mintIncidents }, sup), "K1_supply_weaponization");
    expect(killFor("below", {})).toBeNull();
    expect(killFor("below", { mintSurge: null, change7dPct: null })).toBeNull();
    expect(killFor("above", surging)).toBeNull();
    expect(killFor("below", surging)).toMatchObject({ severity: "severe" });
    expect(killFor("below", { change7dPct: 21 })).toMatchObject({ severity: "elevated" });
    expect(killFor("below", {}, [{ date: "1970-01-12", status: "active", resolvedAt: null }])).toMatchObject({ severity: "severe" });
  });
});

describe("resolveOutlook — acceptance cases", () => {
  it.each([
    { mintSurge: null, change7dPct: null },
    { mintSurge: false, change7dPct: null },
    { mintSurge: null, change7dPct: 0 },
    { mintSurge: false, change7dPct: Number.NaN },
  ])("does not award R3 for unknown anomaly evidence %j", (supply) => {
    expect(findFactor(outlook({}, { authorityPosture: "bounded-admin" }, supply), "R3_no_supply_anomaly")).toBeNull();
  });

  it.each([[0, "strong"], [10, "weak"], [-19, "weak"], [20, null]] as const)(
    "awards R3 only from measured non-surge supply at %s percent",
    (change7dPct, severity) => {
      expect(findFactor(outlook({}, { authorityPosture: "bounded-admin" }, { mintSurge: false, change7dPct }), "R3_no_supply_anomaly")?.severity ?? null).toBe(severity);
    },
  );

  it("USR-like: concentrated/unbounded minter + supply spike + deep below → recovery_unlikely", () => {
    const r = outlook(
      { stablecoinId: "usr-resolv", direction: "below", peakDeviationBps: -9025 },
      { authorityPosture: "unbounded-adverse", mintPath: "offchain-attested-minter", governance: "centralized", custodyModel: "institutional-unregulated" },
      { mintSurge: true, change7dPct: 40 },
      { liquidityScore: 15, tvlChange7d: -60 },
    );
    expect(r.tier).toBe("recovery_unlikely");
    expect(findFactor(r, "K1_supply_weaponization")).toMatchObject({ severity: "severe" });
  });

  it("LUSD-like: immutable, native collateral, no anomaly, decentralized → recovery_likely", () => {
    const r = outlook(
      { stablecoinId: "lusd-liquity", direction: "below", peakDeviationBps: -300 },
      { mechanismArchetype: "cdp", authorityPosture: "none-resolved", mintPath: "immutable-user-collateralized", governance: "decentralized", custodyModel: "onchain", canBeBlacklisted: false, collateralQuality: "native" },
      { mintSurge: false, change7dPct: 1 },
      { safetyScore: 92, safetyContext: V9_ID, liquidityScore: 80, redemptionCapacityRatio: 0.2, redemptionRouteFamily: "collateral-redeem" },
    );
    expect(r.tier).toBe("recovery_likely");
  });

  it("USDC-SVB-like: severe below but strong fiat issuer, no supply anomaly → not recovery_unlikely", () => {
    const r = outlook(
      { stablecoinId: "usdc-circle", direction: "below", peakDeviationBps: -2141 },
      { mechanismArchetype: "fiat-cash", mintPath: "issuer-direct-mint", authorityPosture: "concentrated-admin", governance: "centralized", custodyModel: "institutional-regulated", canBeBlacklisted: true, collateralQuality: "rwa" },
      { mintSurge: false, change7dPct: -2 },
      { safetyScore: 80, safetyContext: V9_ID, liquidityScore: 70, blacklistSurge: false },
    );
    expect(r.tier).not.toBe("recovery_unlikely");
  });

  it("does not project numeric recovery anchors from an unidentified safety context", () => {
    for (const status of ["unsupported-model", "identity-mismatch"] as const) {
      const r = outlook({}, { mechanismArchetype: "fiat-cash", authorityPosture: "concentrated-admin" }, {}, {
        safetyScore: 99, safetyContext: { status, reason: "test", identity: null },
      });
      expect(findFactor(r, "R5_proven_meanreversion")).toBeNull();
    }
  });

  it("maps identified V9 safety grades to the fixed R5 anchor bands", () => {
    for (const [safetyGrade, severity] of [["A-", "strong"], ["B-", "weak"], ["C+", undefined]] as const) {
      const r = outlook({ direction: "above" }, {}, {}, { safetyGrade, safetyScore: 99, safetyContext: V9_ID });
      expect(findFactor(r, "R5_proven_meanreversion")?.severity).toBe(severity);
    }
  });

  it.each(["frozen", "dead"] as const)("keeps a %s issuer with an open event recovery_unlikely", (status) => {
    expect(outlook({ direction: "below", peakDeviationBps: -500 }, { status, mechanismArchetype: "cdp" }).tier).toBe("recovery_unlikely");
  });

  it("terminal coin in an overpeg break stays recovery_unlikely (no contradictory verdict)", () => {
    const r = outlook({ direction: "above", peakDeviationBps: 300 }, { status: "frozen", mechanismArchetype: "cdp", authorityPosture: "none-resolved" }, {}, { liquidityScore: 70 });
    expect(r.tier).toBe("recovery_unlikely");
    expect(findFactor(r, "K3_freeze_seizure")).toMatchObject({ severity: "severe" });
  });

  it("overpeg is quasi-certain to recover, unless premium is sticky", () => {
    const c = { mechanismArchetype: "cdp", authorityPosture: "none-resolved" } as const;
    expect(outlook({ direction: "above", peakDeviationBps: 300 }, c, {}, { liquidityScore: 70 }).tier).toBe("recovery_likely");
    expect(outlook({ direction: "above", peakDeviationBps: 300 }, c, {}, { liquidityScore: 15, tvlChange7d: -60 }).tier).toBe("at_risk");
  });

  it("no structural read and no supply coverage → insufficient_signal", () => {
    const r = outlook({}, { mechanismArchetype: undefined, authorityPosture: undefined }, { covered: false, change7dPct: null, change30dPct: null, mintSurge: null });
    expect(r.tier).toBe("insufficient_signal");
    expect(r.insufficientReasons && r.insufficientReasons.length).toBeGreaterThan(0);
  });

  it("each missing key input independently yields insufficient_signal", () => {
    const structural = { mechanismArchetype: "cdp", authorityPosture: "none-resolved" } as const;
    expect(outlook({}, { mechanismArchetype: "cdp", authorityPosture: undefined }).tier).toBe("insufficient_signal");
    expect(outlook({}, structural, { covered: false, change7dPct: null, change30dPct: null, mintSurge: null }).tier).toBe("insufficient_signal");
    expect(outlook({ currentDeviationBps: null }, structural).tier).toBe("insufficient_signal");
  });

  it("does not treat algorithmic mechanism alone as a reflexive death spiral", () => {
    expect(findFactor(outlook({ direction: "below", peakDeviationBps: -300 }, { mechanismArchetype: "algorithmic", authorityPosture: "none-resolved" }), "K4_reflexive_spiral")).toBeNull();
  });

  it("treats inherited blacklistability as freeze/seizure pressure during a surge", () => {
    const r = outlook({}, { mechanismArchetype: "fiat-cash", authorityPosture: "concentrated-admin", canBeBlacklisted: "inherited" }, {}, { blacklistSurge: true });
    expect(findFactor(r, "K3_freeze_seizure")).toMatchObject({ severity: "severe" });
  });
});

describe("resolveOutlook — directional verdict summary", () => {
  it("reads a severe non-wind-down kill above peg as No break signals", () => {
    const r = outlook(
      { direction: "above", peakDeviationBps: 300 },
      { mechanismArchetype: "fiat-cash", authorityPosture: "concentrated-admin", canBeBlacklisted: "inherited" },
      {},
      { blacklistSurge: true, liquidityScore: 70 },
    );
    expect(findFactor(r, "K3_freeze_seizure")).toMatchObject({ severity: "severe" });
    expect(r.tier).toBe("recovery_likely");
  });

  it("reads a severe issuer wind-down above peg as Terminal evidence", () => {
    const r = outlook(
      { stablecoinId: "usdr-stablr", direction: "above", peakDeviationBps: 300 },
      { authorityPosture: "none-resolved", mechanismArchetype: "fiat-cash", windDownAnnouncedAt: "2026-05-24" },
      {},
      { liquidityScore: 70 },
      Date.UTC(2026, 5, 22) / 1000,
    );
    expect(findFactor(r, "K6_wind_down")).toMatchObject({ severity: "severe" });
    expect(r.tier).toBe("recovery_unlikely");
  });
});

describe("resolveOutlook — factor-code emission (guards against silent code renames)", () => {
  const fiatNone = { authorityPosture: "none-resolved" as const, mechanismArchetype: "fiat-cash" as const };

  it("emits K6 severe after an issuer-announced token wind-down", () => {
    const r = outlook({ stablecoinId: "usdr-stablr" }, { ...fiatNone, windDownAnnouncedAt: "2026-05-24" }, {}, {}, Date.UTC(2026, 5, 22) / 1000);
    expect(r.factors).toContainEqual(expect.objectContaining({ code: "K6_wind_down", kind: "kill", severity: "severe" }));
    expect(r.tier).toBe("recovery_unlikely");
  });

  it("emits K6 elevated at the wind-down fingerprint boundaries", () => {
    const r = outlook({ stablecoinId: "wind-down-boundary" }, fiatNone, { change30dPct: -40 }, { tvlChange30d: -40 });
    expect(r.factors).toContainEqual(expect.objectContaining({ code: "K6_wind_down", kind: "kill", severity: "elevated" }));
  });

  it("abstains when the wind-down fingerprint is outside a boundary or null-degraded", () => {
    const fixtures: Array<{ name: string; supply: Partial<DdrSupplyContext>; live: Partial<DdrLiveContext & DdrWindDownFingerprintContext> }> = [
      { name: "supply contraction above boundary", supply: { change30dPct: -39.99 }, live: { tvlChange30d: -80 } },
      { name: "healthy exit trend", supply: { change30dPct: -50 }, live: { tvlChange7d: -39.99, tvlChange30d: 10, volumeChange30d: 20 } },
      { name: "missing supply trend", supply: { change30dPct: null }, live: { volumeChange30d: -90 } },
      { name: "missing exit trend", supply: { change30dPct: -50 }, live: {} },
      { name: "MIM lock-time supply", supply: { change30dPct: -1.1 }, live: { tvlChange30d: -90 } },
    ];
    for (const f of fixtures) {
      expect(findFactor(outlook({ stablecoinId: f.name }, fiatNone, f.supply, f.live), "K6_wind_down"), f.name).toBeNull();
    }
  });

  it("accepts a collapsing volume trend as the K6 elevated exit input", () => {
    const r = outlook({ stablecoinId: "volume-collapse" }, fiatNone, { change30dPct: -50 }, { tvlChange7d: 5, tvlChange30d: 10, volumeChange30d: -40 });
    expect(r.factors).toContainEqual(expect.objectContaining({ code: "K6_wind_down", severity: "elevated" }));
  });

  it("emits K6 elevated for GYEN's calm-catastrophic fingerprint", () => {
    const r = outlook(
      { stablecoinId: "gyen-gyen", peakDeviationBps: -5_465 },
      { authorityPosture: "reviewed-non-risky", mechanismArchetype: "fiat-cash", governance: "centralized" },
      { change30dPct: 0 },
      { totalVolume24hUsd: 89 },
    );
    expect(r.factors).toContainEqual(expect.objectContaining({ code: "K6_wind_down", kind: "kill", severity: "elevated" }));
    expect(r.tier).toBe("at_risk");
  });

  it("abstains for PHT, USDXL, panicked-flow, and null-degraded calm events", () => {
    const fixtures: [string, number, number | null, number | null][] = [
      ["PHT depth floor", -153, 0, 0],
      ["USDXL depth floor", -233, 0, 0],
      ["USDC-SVB panicked flow", -2_141, -2, 50_000_000],
      ["missing dead-volume input", -5_465, 0, null],
      ["supply epsilon is strict", -5_465, 5, 89],
    ];
    for (const [name, peakDeviationBps, change30dPct, totalVolume24hUsd] of fixtures) {
      const r = outlook(
        { stablecoinId: name, peakDeviationBps },
        { authorityPosture: "reviewed-non-risky", mechanismArchetype: "fiat-cash", governance: "centralized" },
        { change30dPct },
        { totalVolume24hUsd },
      );
      expect(findFactor(r, "K6_wind_down"), name).toBeNull();
    }
  });

  it("does not emit K6 for an announcement after the lock", () => {
    const r = outlook(
      { stablecoinId: "mim-abracadabra" },
      { authorityPosture: "none-resolved", mechanismArchetype: "cdp", windDownAnnouncedAt: "2026-06-24" },
      {}, {}, Date.UTC(2026, 5, 8) / 1000,
    );
    expect(findFactor(r, "K6_wind_down")).toBeNull();
  });

  it("does not emit K6 for a venue wind-down absent from the coin record", () => {
    const r = outlook({ stablecoinId: "usdxl-last" }, { authorityPosture: "none-resolved", mechanismArchetype: "cdp" }, {}, {}, Date.UTC(2026, 5, 18) / 1000);
    expect(findFactor(r, "K6_wind_down")).toBeNull();
  });

  it("emits K1 severe for a recent compromised mint incident observed by forecast lock", () => {
    const incidentAt = Date.UTC(2026, 4, 24) / 1000;
    const r = outlook(
      { peakDeviationBps: -5000, startedAt: incidentAt - 12 * 3600 },
      { authorityPosture: "concentrated-admin", mintPath: "issuer-direct-mint", mintIncidents: [{ date: "2026-05-24", status: "active" }] },
      { mintSurge: false, change7dPct: 1 }, {}, incidentAt + 86400,
    );
    expect(findFactor(r, "K1_supply_weaponization")).toMatchObject({ severity: "severe" });
    expect(r.tier).toBe("recovery_unlikely");
  });

  it("ignores stale mint incidents outside the recent-incident window", () => {
    const incidentAt = Date.UTC(2026, 4, 24) / 1000;
    const r = outlook(
      { peakDeviationBps: -5000, startedAt: incidentAt + 61 * 86400 },
      { authorityPosture: "concentrated-admin", mintPath: "issuer-direct-mint", mintIncidents: [{ date: "2026-05-24", status: "active" }] },
      { mintSurge: false, change7dPct: 1 }, {}, incidentAt + 62 * 86400,
    );
    expect(findFactor(r, "K1_supply_weaponization")).toBeNull();
    expect(r.tier).not.toBe("recovery_unlikely");
  });

  it("treats concentrated and exposed MAS bands as risky minters", () => {
    for (const mintAuthorityScoreBand of ["concentrated", "exposed"]) {
      const r = outlook({}, { authorityPosture: "reviewed-non-risky", mintAuthorityScoreBand }, { mintSurge: true });
      expect(r.factors).toContainEqual(expect.objectContaining({ code: "K1_supply_weaponization", severity: "elevated" }));
    }
  });

  it("counts only unresolved mint incidents in the asymmetric event window", () => {
    const startedAt = Date.UTC(2026, 5, 1) / 1000;
    const resolved = { date: "2026-05-31", status: "resolved" as const, resolvedAt: "2026-05-31" };
    const r = outlook(
      { startedAt },
      {
        authorityPosture: "concentrated-admin", mintPath: "issuer-direct-mint",
        mintIncidents: [{ date: "2026-04-02", status: "active" }, { date: "2026-06-08", status: "active" }, resolved],
      },
      { mintSurge: false, change7dPct: 0 }, {}, startedAt + 7 * 86400,
    );
    expect(r.factors).toContainEqual(expect.objectContaining({ code: "K1_supply_weaponization", severity: "elevated" }));
    const remediated = outlook(
      { startedAt },
      { authorityPosture: "concentrated-admin", mintPath: "issuer-direct-mint", mintIncidents: [resolved] },
      { mintSurge: false, change7dPct: 0 }, {}, startedAt + 7 * 86400,
    );
    expect(findFactor(remediated, "K1_supply_weaponization")).toBeNull();
  });

  it("keeps K2 severe for a genuinely impaired CDP", () => {
    const r = outlook(
      { peakDeviationBps: -3000 },
      { mechanismArchetype: "cdp", authorityPosture: "none-resolved", reserves: [{ risk: "very-high", pct: 100 }], dependencyImpaired: true },
    );
    expect(findFactor(r, "K2_backing_impairment")).toMatchObject({ severity: "severe" });
    expect(r.tier).toBe("recovery_unlikely");
  });

  it("does not emit static K2 for exotic CDP or synthetic collateral", () => {
    for (const mechanismArchetype of ["cdp", "synthetic-delta-neutral"]) {
      const r = outlook({}, { mechanismArchetype, authorityPosture: "none-resolved", collateralQuality: "exotic", reserves: [{ risk: "very-high", pct: 100 }], dependencyImpaired: false });
      expect(findFactor(r, "K2_backing_impairment")).toBeNull();
    }
  });

  it("keeps static very-high reserve concentration elevated for attested-reserve archetypes", () => {
    for (const mechanismArchetype of ["fiat-cash", "tbill", "rwa-credit-fund"]) {
      const r = outlook(
        { peakDeviationBps: -150 },
        { mechanismArchetype, authorityPosture: "concentrated-admin", mintPath: "user-collateralized-governed", custodyModel: "onchain", reserves: [{ risk: "very-high", pct: 60 }], dependencyImpaired: false },
        {}, { liquidityScore: 50 },
      );
      expect(findFactor(r, "K2_backing_impairment")).toMatchObject({ severity: "elevated" });
      expect(r.tier).toBe("at_risk");
    }
  });

  it("keeps very-high reserve concentration severe for attested-reserve archetypes on deep below-peg breaks", () => {
    for (const mechanismArchetype of ["fiat-cash", "tbill", "rwa-credit-fund"]) {
      const r = outlook(
        { peakDeviationBps: -3000 },
        { mechanismArchetype, authorityPosture: "none-resolved", reserves: [{ risk: "very-high", pct: 60 }], dependencyImpaired: false },
        {}, { liquidityScore: 50 },
      );
      expect(findFactor(r, "K2_backing_impairment")).toMatchObject({ severity: "severe" });
      expect(r.tier).toBe("recovery_unlikely");
    }
  });

  it("emits R2 strong for hard collateral with a live redemption route", () => {
    const r = outlook({}, { mechanismArchetype: "cdp", authorityPosture: "none-resolved", collateralQuality: "native" }, {}, { redemptionCapacityRatio: 0.2, redemptionRouteFamily: "collateral-redeem" });
    expect(findFactor(r, "R2_hard_collateral_redemption")).toMatchObject({ severity: "strong" });
  });

  it("emits R2 weak for an overcollateralized CDP without a live redemption route", () => {
    expect(findFactor(outlook({}, { mechanismArchetype: "cdp", authorityPosture: "none-resolved" }), "R2_hard_collateral_redemption")).toMatchObject({ severity: "weak" });
  });

  it("uses a functioning measured V9 exit route as the R2 strong alternative", () => {
    const r = outlook({}, { mechanismArchetype: "cdp", authorityPosture: "none-resolved", collateralQuality: "native" }, {}, { safetyContext: V9_ID, v9Exit: v9Exit() });
    expect(r.factors).toContainEqual(expect.objectContaining({ code: "R2_hard_collateral_redemption", severity: "strong" }));
  });

  it("caps static V9 exit evidence at elevated and re-scales capacity to the dislocation", () => {
    const thinRoute = (executableUsd: number) => v9Exit({
      primaryRoute: { key: "redemption:measured", score: 80, capacity: { executableUsd, requestedNotionalUsd: 1_000_000, completionRatio: executableUsd / 1_000_000 } },
    });
    const fixtures: Array<{ name: string; exit: DdrV9ExitContext; circulatingUsd?: number; severity: "elevated" | null }> = [
      { name: "no viable exit", exit: v9Exit({ reasonCodes: ["no-viable-exit-path"], primaryRoute: null }), severity: "elevated" },
      { name: "correlated routes", exit: v9Exit({ reasonCodes: ["correlated-exit-routes"] }), severity: "elevated" },
      { name: "small float, enough depth for the dislocation", exit: thinRoute(200_000), circulatingUsd: 4_600_000, severity: null },
      { name: "depth smaller than the dislocation", exit: thinRoute(25_700), circulatingUsd: 4_600_000, severity: "elevated" },
      { name: "unknown supply cannot size the dislocation", exit: thinRoute(5_000), severity: null },
    ];
    for (const f of fixtures) {
      const r = outlook({ stablecoinId: f.name }, { authorityPosture: "none-resolved" }, {}, { safetyContext: V9_ID, v9Exit: f.exit, circulatingUsd: f.circulatingUsd });
      expect(findFactor(r, "K5_exit_collapse")?.severity ?? null, f.name).toBe(f.severity);
    }
  });

  it("rates K5 severe only for an exit collapse measured from the onset baseline", () => {
    const k5 = (live: Partial<DdrLiveContext>) => findFactor(outlook({}, { authorityPosture: "none-resolved" }, {}, live), "K5_exit_collapse");
    expect(k5({ liquidityScore: 15, tvlChangeSinceOnsetPct: -55 })).toMatchObject({ severity: "severe" });
    expect(k5({ liquidityScore: 15, tvlChange7d: -55 })).toMatchObject({ severity: "elevated" });
    expect(k5({ liquidityScore: 15, tvlChangeSinceOnsetPct: -20 })).toMatchObject({ severity: "elevated" });
    expect(k5({ liquidityScore: 45, tvlChangeSinceOnsetPct: -55 })).toBeNull();
    expect(k5({ redemptionCapacityRatio: 0.001 })).toMatchObject({ severity: "elevated" });
  });

  it("maps evidence classes: shallow stress never condemns, deep compounded stress does", () => {
    const exotic = { authorityPosture: "reviewed-non-risky" as const, collateralQuality: "exotic" as const };
    const thin = { liquidityScore: 15 };
    const tier = (bps: number, c: Partial<DdrCoinStructural>, live: Partial<DdrLiveContext> = {}) =>
      outlook({ peakDeviationBps: bps, currentDeviationBps: bps }, c, {}, live).tier;
    expect(tier(-300, { authorityPosture: "none-resolved" })).toBe("recovery_likely");
    expect(tier(-300, exotic)).toBe("at_risk");
    expect(tier(-300, exotic, thin)).toBe("at_risk");
    expect(tier(-1_200, exotic, thin)).toBe("recovery_unlikely");
    expect(tier(-1_200, { authorityPosture: "none-resolved" })).toBe("at_risk");
    expect(outlook({ peakDeviationBps: -300, currentDeviationBps: -1_500 }, exotic, {}, thin).tier).toBe("recovery_unlikely");
  });

  it("keeps V9 exit evidence null-degraded when the V9 publication is unavailable", () => {
    const r = outlook(
      {},
      { mechanismArchetype: "cdp", authorityPosture: "none-resolved", collateralQuality: "native" },
      {},
      { safetyContext: { status: "cache-unavailable", reason: "v9-publication-held", identity: null }, v9Exit: v9Exit({ reasonCodes: ["no-viable-exit-path"] }) },
    );
    expect(findFactor(r, "K5_exit_collapse")).toBeNull();
    expect(r.factors).toContainEqual(expect.objectContaining({ code: "R2_hard_collateral_redemption", severity: "weak" }));
  });

  it("keeps GYEN recovery_unlikely at lock when K6 and a strong V9 exit route both fire", () => {
    const r = outlook(
      { stablecoinId: "gyen-gyen", peakDeviationBps: -5_465 },
      { authorityPosture: "reviewed-non-risky", mechanismArchetype: "fiat-cash", collateralQuality: "native", windDownAnnouncedAt: "2026-05-15" },
      { change7dPct: 0, mintSurge: false },
      { safetyContext: V9_ID, v9Exit: v9Exit() },
      1_782_084_906,
    );
    expect(r.factors).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "K6_wind_down", severity: "severe" }),
      expect.objectContaining({ code: "R2_hard_collateral_redemption", severity: "strong" }),
    ]));
    expect(r.tier).toBe("recovery_unlikely");
  });

  it("emits K4 severe when an algorithmic mechanism expands supply into a deep below-peg break", () => {
    const r = outlook({ peakDeviationBps: -2500 }, { mechanismArchetype: "algorithmic", authorityPosture: "none-resolved" }, { mintSurge: true, change7dPct: 40 });
    expect(findFactor(r, "K4_reflexive_spiral")).toMatchObject({ severity: "severe" });
  });

  it("lets a strong structural anchor block recovery_unlikely at two elevated kills", () => {
    const r = outlook(
      {},
      { mechanismArchetype: "cdp", authorityPosture: "none-resolved", collateralQuality: "native", custodyModel: "cex" },
      {},
      { liquidityScore: 25, redemptionCapacityRatio: 0.2, redemptionRouteFamily: "collateral-redeem" },
    );
    expect(r.factors.filter((f) => f.kind === "kill" && f.severity === "elevated")).toHaveLength(2);
    expect(r.factors.some((f) => f.kind === "kill" && f.severity === "severe")).toBe(false);
    expect(findFactor(r, "R2_hard_collateral_redemption")).toMatchObject({ severity: "strong" });
    expect(r.tier).toBe("at_risk");
  });
});

describe("incident grouping + quarantine", () => {
  const usd = () => "USD";
  const incidentForQuarantine = (stablecoinId: string, durationSec: number, i: number) =>
    incident(stablecoinId, i * 10000, durationSec, { peakDeviationBps: -120, depth: "minor", structural: "fragile" });

  it.each(["live", "duration"] as const)("%s grouping preserves interval union and terminal-boundary closure", (pass) => {
    const cases = [
      { ends: [10000, 5000], closes: ["recovered-native", "superseded-direction"], end: 10000, recovered: true },
      { ends: [5000, 10000, 8000], closes: ["superseded-direction", "recovered-native", "superseded-direction"], end: 10000, recovered: true },
      { ends: [null, 5000], closes: [null, "recovered-native"], end: null, recovered: false },
      { ends: [5000, null], closes: ["recovered-native", null], end: null, recovered: false },
      { ends: [10000, 10000], closes: ["recovered-native", "superseded-direction"], end: 10000, recovered: false },
      { ends: [10000, 10000], closes: ["superseded-direction", "recovered-native"], end: 10000, recovered: false },
      { ends: [10000, 10000], closes: ["recovered-native", "recovered-native"], end: 10000, recovered: true },
    ];
    for (const f of cases) {
      const events = f.ends.map((endedAt, i) => hist("union", i * 1000, endedAt, {
        closeReason: f.closes[i], peakDeviationBps: -300 - i * 100, onsetDeviationBps: -300 - i * 100,
      }));
      const groups = pass === "live"
        ? groupIncidents([...events].reverse(), usd)
        : groupDurationLabelIncidents(events.map((e) => groupIncidents([e], usd)[0]).reverse());
      expect(groups).toEqual([expect.objectContaining({ endedAt: f.end, durationSec: f.end, recovered: f.recovered })]);
      expect(groups[0].fragments).toHaveLength(events.length);
    }
  });

  it.each([6, 24])("uses a strict %ih merge gap with shuffled, direction-separated fragments", (hours) => {
    const fragments = [
      hist("a", 0, 60, { closeReason: "recovered-native" }),
      hist("a", hours * 3600 + 59, hours * 3600 + 119, { peakDeviationBps: -500, closeReason: "recovered-native" }),
      hist("a", 2 * hours * 3600 + 119, 2 * hours * 3600 + 179, { closeReason: "recovered-native" }),
      hist("a", 30, 90, { direction: "above", peakDeviationBps: 300, closeReason: "recovered-native" }),
    ];
    const live = groupIncidents([fragments[2], fragments[1], fragments[3], fragments[0]], usd);
    const groups = hours === 6 ? live : groupDurationLabelIncidents(live);
    expect(groups.map(({ direction, startedAt, endedAt, recovered }) => ({ direction, startedAt, endedAt, recovered }))).toEqual([
      { direction: "below", startedAt: 0, endedAt: hours * 3600 + 119, recovered: true },
      { direction: "below", startedAt: 2 * hours * 3600 + 119, endedAt: 2 * hours * 3600 + 179, recovered: true },
      { direction: "above", startedAt: 30, endedAt: 90, recovered: true },
    ]);
  });

  it.each([null, "superseded-direction"] as const)("uses the final fragment's closure (%s) and rebases depth history", (closeReason) => {
    const raw = [
      hist("a", 100, 3700, { onsetDeviationBps: -300, closeReason: "recovered-native" }),
      hist("a", 43300, 46900, { peakDeviationBps: -500, onsetDeviationBps: -500, closeReason: "recovered-native" }),
      hist("a", 47000, closeReason == null ? null : 48000, { peakDeviationBps: -700, onsetDeviationBps: -700, closeReason }),
    ];
    const live = groupIncidents(raw, usd);
    expect(live.map(({ recovered }) => recovered)).toEqual([true, false]);
    expect(groupDurationLabelIncidents(live)).toEqual([expect.objectContaining({
      startedAt: 100, endedAt: closeReason == null ? null : 48000,
      durationSec: closeReason == null ? null : 47900, recovered: false,
      fragments: [{ offsetSec: 0, peakDeviationBps: -300 }, { offsetSec: 43200, peakDeviationBps: -500 }, { offsetSec: 46900, peakDeviationBps: -700 }],
    })]);
    expect(buildDurationTrainingCorpus(live, new Set())).toHaveLength(closeReason == null ? 0 : 1);
    expect(buildDurationTrainingCorpus(live, new Set(), 100_000)).toHaveLength(1);
  });

  it("keeps live grouping at 6h while duration labels use 24h stickiness", () => {
    const events = [
      hist("a", 0, 3600, { recoveryPrice: 1 }),
      hist("a", 3660, 7200, { peakDeviationBps: -500, recoveryPrice: 1 }),
      hist("a", 7200 + 12 * 3600, 7200 + 13 * 3600, { peakDeviationBps: -200, recoveryPrice: 1 }),
      hist("a", 7200 + 100 * 3600, 7200 + 101 * 3600, { peakDeviationBps: -200, recoveryPrice: 1 }),
    ];
    const incidents = groupIncidents(events, usd);
    expect(incidents).toHaveLength(3);
    const merged = incidents.find((i) => i.startedAt === 0)!;
    expect(Math.abs(merged.peakDeviationBps)).toBe(500);
    expect(merged.recovered).toBe(true);

    const durationLabels = groupDurationLabelIncidents(incidents);
    expect(durationLabels).toHaveLength(2);
    expect(durationLabels[0].durationSec).toBe(7200 + 13 * 3600);

    const closureLabels = groupIncidents([
      hist("native-recovery", 0, 3600, { closeReason: "recovered-native" }),
      hist("superseded", 0, 3600, { recoveryPrice: 1.02, closeReason: "superseded-direction" }),
      hist("legacy-recovery", 0, 3600, { recoveryPrice: 1, closeReason: null }),
    ], usd);
    expect(closureLabels.map((i) => [i.stablecoinId, i.recovered])).toEqual([
      ["native-recovery", true], ["superseded", false], ["legacy-recovery", true],
    ]);
    expect(["coverage-lost-supply", "orphan-tracking-removed", "future-explicit-reason"].map((closeReason) =>
      classifyDepegClosure({ endedAt: 3600, closeReason, recoveryPrice: 1 }),
    )).toEqual(["coverage_lost", "orphan", "unknown_closed"]);
  });

  it("quarantines the verified short-duration detector cohorts", () => {
    const q = quarantinedCoins([
      ...Array.from({ length: 764 }, (_, i) => incidentForQuarantine("usdb-blast", 7202, i)),
      ...Array.from({ length: 410 }, (_, i) => incidentForQuarantine("cusd-celo", 3708, i)),
      ...Array.from({ length: 151 }, (_, i) => incidentForQuarantine("lisusd-lista", 3744, i)),
      ...Array.from({ length: 200 }, (_, i) => incidentForQuarantine("at-count-boundary", 60, i)),
      ...Array.from({ length: 201 }, (_, i) => incidentForQuarantine("at-median-boundary", 2.01 * 3600, i)),
    ]);
    expect(["usdb-blast", "cusd-celo", "lisusd-lista", "at-count-boundary", "at-median-boundary"].map((id) => q.has(id)))
      .toEqual([true, true, false, false, false]);
  });
});

describe("computeDuration", () => {
  const makeStratum = (n: number, durationSec: number, coinPrefix: string): DdrIncident[] =>
    Array.from({ length: n }, (_, i) => incident(`${coinPrefix}-${i % 12}`, i * 100000, durationSec));
  const key: DdrStratumKey = { direction: "below", depth: "moderate", structural: "robust", currency: "USD" };

  it.each(["exact", "episodes", "coins", "closures", "nonclosures"] as const)(
    "publishes benchmarked support only when all floors hold: %s",
    (boundary) => {
      const episodes = Array.from({ length: 30 }, (_, i) => {
        const coinIndex = i % 10;
        const duration = (boundary === "closures" && i === 0) ? 12 * 3600
          : (boundary === "nonclosures" && i === 5) ? 6 * 3600
          : (coinIndex < 5 ? 6 : 12) * 3600;
        return incident(`benchmark-${boundary === "coins" && coinIndex === 9 ? 8 : coinIndex}`, i * 72 * 3600, duration);
      });
      if (boundary === "episodes") episodes.pop();
      const d = computeDuration(key, 0, episodes, new Set());
      const h6 = d.horizons.find((h) => h.horizon === "6h")!;
      expect(d.suppressed).toBe(false);
      expect(h6.state).toBe(boundary === "exact" ? "benchmarked" : "thin_support");
      expect(h6.probabilityInterval).not.toBeNull();
      if (boundary === "exact") {
        expect(h6).toMatchObject({ probability: 0.5, rawAtRisk: 30, uniqueCoins: 10, intervalClosures: 15, intervalNonClosures: 15 });
        expect(h6.probabilityInterval).toMatchObject({ lower: expect.closeTo(0.2698, 4), upper: expect.closeTo(0.7302, 4) });
      }
    },
  );

  it("emits candidate strata in most-dependable-first order", () => {
    expect(candidateStrata({ ...key, depth: "severe" })).toEqual([
      belowPegStratum(["severe"], "robust", "USD"),
      belowPegStratum(["severe"], "robust", "__any__"),
      belowPegStratum(["severe", "catastrophic"], "robust", "__any__"),
      belowPegStratum(["moderate", "severe", "catastrophic"], "robust", "__any__"),
      belowPegStratum(["severe"], "__any__", "__any__"),
      belowPegStratum(["severe", "catastrophic"], "__any__", "__any__"),
      belowPegStratum(["moderate", "severe", "catastrophic"], "__any__", "__any__"),
    ]);
  });

  it("keeps non-USD history before pooling currencies", () => {
    expect(candidateStrata({ ...key, depth: "severe", currency: "non-USD" })).toEqual([
      belowPegStratum(["severe"], "robust", "non-USD"),
      belowPegStratum(["severe"], "__any__", "non-USD"),
      belowPegStratum(["severe", "catastrophic"], "__any__", "non-USD"),
      belowPegStratum(["moderate", "severe", "catastrophic"], "__any__", "non-USD"),
      belowPegStratum(["severe"], "__any__", "__any__"),
      belowPegStratum(["severe", "catastrophic"], "__any__", "__any__"),
      belowPegStratum(["moderate", "severe", "catastrophic"], "__any__", "__any__"),
    ]);
  });

  it("publishes a 24h median while hiding the zero-closure 6h probability", () => {
    const d = computeDuration(key, 0, makeStratum(40, 24 * 3600, "c"), new Set());
    expect(d).toMatchObject({ suppressed: false, medianSec: 24 * 3600, iqrSec: [24 * 3600, 24 * 3600] });
    expect(d.horizons.find((h) => h.horizon === "6h")).toMatchObject({ state: "no_comparable_closures", intervalClosures: 0, probability: null, probabilityInterval: null });
    expect(d.horizons.find((h) => h.horizon === "7d")).toMatchObject({ state: "thin_support", intervalClosures: 40, probability: 1 });
  });

  it("suppresses the band when support is too thin", () => {
    expect(computeDuration(key, 0, makeStratum(4, 24 * 3600, "c"), new Set()))
      .toMatchObject({ suppressed: true, suppressedReason: "insufficient_support", medianSec: null });
  });

  it("uses remaining duration at the landmark age", () => {
    expect(computeDuration(key, 6 * 3600, makeStratum(40, 24 * 3600, "c"), new Set()))
      .toMatchObject({ suppressed: false, medianSec: 18 * 3600 });
  });

  it("publishes the p15/p85 typical range from the recovery incidence curve", () => {
    const incidents = Array.from({ length: 20 }, (_, i) => incident(`quantile-${i}`, i * 3 * 86400, (i + 1) * 3600));
    expect(computeDuration(key, 0, incidents, new Set()))
      .toMatchObject({ iqrSec: [3 * 3600, 17 * 3600], estimand: "cumulative_incidence", unresolvedShare30d: 0 });
  });

  it("leaves unreached quantiles empty and publishes the unresolved share when incidents do not recover", () => {
    const recovered = Array.from({ length: 6 }, (_, i) => incident(`rec-${i}`, i * 3 * 86400, (i + 1) * 3600));
    const terminal = Array.from({ length: 4 }, (_, i) => incident(`dead-${i}`, i * 3 * 86400, null, { recovered: false, terminalAt: i * 3 * 86400 + 40 * 86400 }));
    const d = computeDuration(key, 0, [...recovered, ...terminal], new Set(), 400 * 86400);
    expect(d.medianSec).toBe(5 * 3600);
    expect(d.iqrSec).toBeNull();
    expect(d.unresolvedShare30d).toBeCloseTo(0.4, 9);
    expect(d.horizons.find((h) => h.horizon === "30d")?.intervalNonClosures).toBe(4);
  });

  it("right-censors still-open incidents instead of dropping them", () => {
    const recovered = Array.from({ length: 10 }, (_, i) => incident(`rec-${i}`, i * 86400, 2 * 3600));
    const open = Array.from({ length: 10 }, (_, i) => incident(`open-${i}`, 1_000_000 + i, null, { recovered: false }));
    const withOpen = computeDuration(key, 0, [...recovered, ...open], new Set(), 1_000_000 + 3 * 3600);
    expect(withOpen.horizons.find((h) => h.horizon === "24h")).toMatchObject({ rawAtRisk: 20, intervalClosures: 10, intervalNonClosures: 0 });
    expect(withOpen.medianSec).toBe(2 * 3600);
  });

  it("coin-weights the incident-level median and typical range", () => {
    const flapper = Array.from({ length: 20 }, (_, i) => incident("flapper", i * 48 * 3600, 3600));
    const otherCoins = [20, 30, 40, 50].map((hours, i) => incident(`other-${i}`, (i + 20) * 48 * 3600, hours * 3600));
    expect(computeDuration(key, 0, [...flapper, ...otherCoins], new Set()))
      .toMatchObject({ suppressed: false, medianSec: 30 * 3600, iqrSec: [3600, 50 * 3600] });
  });

  it("does not borrow minor-depth clocks for a severe active event", () => {
    const minor = Array.from({ length: 40 }, (_, i) => incident(`m-${i % 12}`, i * 100000, 3600, { peakDeviationBps: -120, depth: "minor" }));
    const d = computeDuration({ ...key, depth: "severe" }, 0, minor, new Set());
    expect(d.suppressed).toBe(true);
    expect(d.stratum).toContain("severe");
  });

  it("carries late catastrophic observations through production grouping without landmark leakage", () => {
    const events = Array.from({ length: 12 }, (_, i) => hist(`coin-${i}`, i * 100000, i * 100000 + 72 * 3600, {
      peakDeviationBps: -9000, onsetDeviationBps: -500, recoveryPrice: 1,
      severityObservations: [{ observedAt: i * 100000 + 48 * 3600, deviationBps: -9000 }],
    }));
    const incidents = groupIncidents(events, () => "USD").map((g) => ({ ...g, structural: "robust" as const }));
    expect(incidents[0].fragments).toEqual([{ offsetSec: 0, peakDeviationBps: -500 }, { offsetSec: 48 * 3600, peakDeviationBps: -9000 }]);
    expect(computeDuration({ ...key, depth: "catastrophic" }, 3600, incidents, new Set()).stratum).toContain("moderate+severe+catastrophic");
    expect(computeDuration({ ...key, depth: "catastrophic" }, 49 * 3600, incidents, new Set()).stratum).toBe("below · catastrophic · robust · USD");
  });

  it("never promotes an untimed legacy final peak into landmark depth", () => {
    const events = Array.from({ length: 12 }, (_, i) => hist(`legacy-${i}`, 0, 72 * 3600, { peakDeviationBps: -9000, recoveryPrice: 1 }));
    const grouped = groupIncidents(events, () => "USD");
    expect(groupDurationLabelIncidents(grouped).every((g) => g.fragments?.length === 0)).toBe(true);
    const duration = computeDuration({ ...key, depth: "catastrophic" }, 3600, grouped, new Set());
    expect(duration.suppressed).toBe(true);
    expect(duration.horizons.every((c) => c.rawAtRisk === 0)).toBe(true);
  });

  it("selects the structural-preserving broad stratum before dropping structure", () => {
    const incidents = Array.from({ length: 12 }, (_, i) => incident(`broad-${i}`, i * 100000, 14 * 3600, { currency: i % 2 === 0 ? "USD" : "non-USD" }));
    expect(computeDuration({ ...key, depth: "severe" }, 0, incidents, new Set()))
      .toMatchObject({ suppressed: false, stratum: "below · moderate+severe+catastrophic · robust · any" });
  });

  it("caps each coin's contribution at 1.0 so a dominant coin cannot inflate the probability", () => {
    const dominant = Array.from({ length: 10 }, (_, i) => incident("dominant", i * 48 * 3600, 6 * 3600));
    const other = Array.from({ length: 4 }, (_, i) => incident(`other-${i}`, 1_000_000 + i * 1000, 30 * 86400));
    const h6 = computeDuration(key, 0, [...dominant, ...other], new Set()).horizons.find((h) => h.horizon === "6h")!;
    expect(h6.state).toBe("thin_support");
    expect(h6.probability).toBeCloseTo(0.2, 1);
  });

  it("marks a horizon as not displayable when effectiveN is below the thin-support floor", () => {
    const incidents = Array.from({ length: 16 }, (_, i) => incident(`coin-${i % 4}`, Math.floor(i / 4) * 48 * 3600, 6 * 3600));
    const h6 = computeDuration(key, 0, incidents, new Set()).horizons.find((h) => h.horizon === "6h")!;
    expect(h6.probability).toBeNull();
    expect(h6.state).not.toBe("thin_support");
    expect(h6.state).not.toBe("benchmarked");
  });

  it("uses fractional coin weights for Wilson intervals", () => {
    const incidents = Array.from({ length: 5 }, (_, i) => [
      incident(`coin-${i}`, i * 100 * 86400, 6 * 3600),
      incident(`coin-${i}`, i * 100 * 86400 + 48 * 3600, 30 * 86400),
    ]).flat();
    const h6 = computeDuration(key, 0, incidents, new Set()).horizons.find((h) => h.horizon === "6h")!;
    expect(h6).toMatchObject({ state: "thin_support", probability: 0.5, probabilityInterval: { lower: expect.closeTo(0.2043, 4), upper: expect.closeTo(0.7957, 4) } });
  });

  it("interpolates p99 for chronic-tail detection", () => {
    const durations = [1, 2, 3, 100].map((hours, i) => incident(`tail-${i}`, i * 200 * 3600, hours * 3600));
    expect(computeDuration(key, 98 * 3600, durations, new Set()).ageStatus).toBe("chronic_tail");
  });
});

describe("duration training corpus", () => {
  it("regroups separate shallow fragments before deciding trainability", () => {
    const fragments = [
      incident("sticky", 0, 60, { peakDeviationBps: -100, depth: "minor" }),
      incident("sticky", 12 * 3600, 60, { peakDeviationBps: -150, depth: "minor" }),
      incident("short", 0, 60, { peakDeviationBps: -100, depth: "minor" }),
      incident("deep", 0, 60, { peakDeviationBps: -300 }),
      incident("quarantined", 0, 3600),
    ];
    expect(buildDurationTrainingCorpus(fragments, new Set(["quarantined"]))).toEqual([
      expect.objectContaining({
        stablecoinId: "sticky", startedAt: 0, endedAt: 43260, durationSec: 43260, recovered: true,
        fragments: [{ offsetSec: 0, peakDeviationBps: -100 }, { offsetSec: 43200, peakDeviationBps: -150 }],
      }),
      expect.objectContaining({ stablecoinId: "deep", durationSec: 60, recovered: true }),
    ]);
  });
});

describe("resolveDepeg orchestration", () => {
  const input = () => ({
    active: event(), coin: coin({ authorityPosture: "reviewed-non-risky" }), supply: baseSupply(), live: baseLive(),
    nowSec: 1_000_000 + 3600,
    incidents: Array.from({ length: 20 }, (_, i) => incident(`c-${i}`, i * 100000, 24 * 3600, { structural: "fragile" })),
    quarantined: new Set<string>(),
  });

  it.each([
    ["terminal", "recovery_unlikely", "verdict_terminal"],
    ["missing-supply", "insufficient_signal", "insufficient_signal"],
  ] as const)("clears every public duration field for %s", (mode, tier, reason) => {
    const controlInput = input();
    const control = resolveDepeg(controlInput);
    expect(control.resolution.tier).not.toBe("insufficient_signal");
    expect(control.duration).toMatchObject({
      suppressed: false, stratum: "below · moderate · fragile · USD",
      medianSec: 23 * 3600, iqrSec: [23 * 3600, 23 * 3600], ageStatus: "ordinary",
    });
    expect(control.duration.horizons).toHaveLength(4);
    const row = resolveDepeg({
      ...controlInput,
      ...(mode === "terminal"
        ? { coin: coin({ authorityPosture: "reviewed-non-risky", status: "dead" }) }
        : { supply: baseSupply({ covered: false }) }),
    });
    expect(row.resolution.tier).toBe(tier);
    expect(row.duration).toEqual({
      suppressed: true, suppressedReason: reason, stratum: null, medianSec: null,
      iqrSec: null, ageStatus: null, horizons: [], estimand: "cumulative_incidence", unresolvedShare30d: null,
    });
    expect(row.ageSec).toBe(3600);
  });

  it("clamps future-start age to zero and retains the supported duration", () => {
    const row = resolveDepeg({ ...input(), nowSec: 999999 });
    expect(row.ageSec).toBe(0);
    expect(row.duration).toMatchObject({ suppressed: false, medianSec: 24 * 3600 });
  });
});

describe("resolveOutlook — supply-proxy admission", () => {
  it("does not use Δ7d as a surge proxy when mint-surge coverage is unavailable", () => {
    const supply = { covered: true, change7dPct: 30, change30dPct: -4, mintSurge: null, mintSurgeCoverage: "unavailable" as const };
    const res = outlook({}, { authorityPosture: "unbounded-adverse", mintPath: "issuer-direct-mint" }, supply);
    expect(findFactor(res, "K1_supply_weaponization")).toBeNull();
    expect(res.tier).toBe("recovery_likely");
    const algorithmic = outlook({ peakDeviationBps: -2500 }, { mechanismArchetype: "algorithmic", authorityPosture: "reviewed-non-risky" }, supply);
    expect(findFactor(algorithmic, "K4_reflexive_spiral")).toBeNull();
  });

  it("still applies the Δ7d proxy when coverage is explicitly supply-history-proxy", () => {
    const res = outlook(
      {},
      { authorityPosture: "unbounded-adverse", mintPath: "issuer-direct-mint" },
      { change7dPct: 30, mintSurge: null, mintSurgeCoverage: "supply-history-proxy" },
    );
    expect(findFactor(res, "K1_supply_weaponization")).toMatchObject({ severity: "elevated" });
  });
});

describe("resolveOutlook — contradictory live direction", () => {
  it("reads a deep below-peg live deviation on an above event as Stress signals", () => {
    const active = event({ direction: "above", peakDeviationBps: 300, currentDeviationBps: -9_000 });
    const structural = coin({ authorityPosture: "none-resolved", mechanismArchetype: "cdp" });
    const res = resolveOutlook(active, structural, baseSupply(), baseLive());
    expect(res.factors.filter((f) => f.kind === "kill")).toEqual([]);
    expect(res.tier).toBe("at_risk");
    const row = resolveDepeg({
      active, coin: structural, supply: baseSupply(), live: baseLive(),
      nowSec: 1_000_000 + 6 * 3600, incidents: [], quarantined: new Set<string>(),
    });
    expect(row).toMatchObject({ currentDeviationBps: -9_000, inputs: { breakDepthBps: 9_000 }, resolution: { tier: "at_risk" } });
  });
});
