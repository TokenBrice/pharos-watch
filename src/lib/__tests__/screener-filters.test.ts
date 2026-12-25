import { describe, expect, it } from "vitest";
import { SCREENER_FILTER_DEFAULTS, SCREENER_URL_SCHEMA, applyFilters, resolveScreenerFilterDataState, hasActiveFilters, normalizeScreenerDeepLinkAliases, projectBlacklistable, sortScreenerRows, type ScreenerFilters, type ScreenerRow, type ScreenerFilterSources } from "@/lib/screener-filters";
import { decodeState, encodeState } from "@/lib/url-state";
import { parsePaletteInput } from "@/lib/command-palette-verbs";
import { hydrateScreenerCrossDomainIndex as hydrateCd } from "@/lib/screener-cross-domain";
import { buildScreenerCrossDomainPayload as buildCd } from "@/lib/screener-cross-domain-server";

const r = (o: Partial<ScreenerRow> = {}): ScreenerRow => ({
  id: "usdc-circle", name: "USD Coin", symbol: "USDC", lifecycle: "active", type: "centralized", mechanism: "fiat-cash", peg: "USD",
  supplyUsd: 50e9, supplyChange30d: null, worstDeviationBps: null, currentDeviationBps: null, pegScore: 95, dewsScore: 20, liquidityScore: 85,
  safetyGrade: "A", safetyScore: 90, ratingStatus: "rated", partialEvidence: null, safetyBackingScore: 92, safetyExitScore: 88, safetyControlScore: 84,
  safetyEvidence: "strong", safetyWeakestPillar: "control", safetyWeakestScore: 84, safetyBindingCapReason: null, custodyModel: "institutional-top",
  blacklistable: "yes", mintAuthority: "issuer-or-backend-mint", mintAuthorityScore: 70, mintAuthorityScoreBand: "governed",
  mintAuthorityScoreLabel: "70/100", mintAuthorityScoreBandLabel: "Governed",
  mintAuthorityScoreBadgeClassName: "border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-400",
  mintAuthorityScoreDetail: "Mint Authority Score: 70/100 (Governed).", ...o,
});

const CORE: ScreenerRow[] = [
  r(),
  r({ id: "dai-makerdao", name: "Dai", symbol: "DAI", mechanism: "cdp", pegScore: 88, dewsScore: 35, liquidityScore: 70, safetyScore: 80, safetyGrade: "B+", supplyUsd: 5e9 }),
  r({ id: "eurs-stasis", name: "STASIS Euro", symbol: "EURS", mechanism: "fiat-cash", peg: "EUR", pegScore: 70, dewsScore: 50, liquidityScore: 40, supplyUsd: 1e8, safetyGrade: "C+", safetyScore: 65 }),
  r({ id: "newcoin", name: "Brand New", symbol: "NEW", mechanism: null, pegScore: null, dewsScore: null, liquidityScore: null, supplyUsd: 1e6, lifecycle: "pre-launch", safetyGrade: null, safetyScore: null, mintAuthorityScore: null, mintAuthorityScoreBand: "nr", mintAuthorityScoreLabel: "NR", mintAuthorityScoreBandLabel: "NR", mintAuthorityScoreBadgeClassName: "border-border/60 bg-muted/30 text-muted-foreground", mintAuthorityScoreDetail: "Mint Authority Score is not rated." }),
];
const BL = (["yes", "no", "possible", null] as const).map((b) => r({ id: b ?? "unknown", blacklistable: b }));
const MA = (["issuer-or-backend-mint", "multisig-mint", "no-privileged-mint", "unknown"] as const).map((m, i) => r({ id: ["issuer", "multisig", "no-priv", "unknown"][i]!, mintAuthority: m }));
const FUNDS = () => [r({ id: "usdc-circle" }), r({ id: "buidl-blackrock", name: "BUIDL", symbol: "BUIDL", isTokenizedFund: true })];
const VARS = () => [r({ id: "gold-variant", mechanism: "fiat-cash", mechanismIncluded: false }), r({ id: "cash", mechanism: "fiat-cash" })];
const dewsRows = (...xs: [string, number | null][]) => xs.map(([id, dewsScore]) => r({ id, dewsScore }));
const supRows = (...xs: [string, number | null][]) => xs.map(([id, supplyUsd]) => r({ id, supplyUsd }));

describe("applyFilters", () => {
  const cases: [string, Partial<ScreenerFilters>, string[], ScreenerRow[]?][] = [
    ["all rows when unfiltered", {}, ["usdc-circle", "dai-makerdao", "eurs-stasis", "newcoin"]],
    ["excludes funds by default", {}, ["usdc-circle"], FUNDS()],
    ["includes funds when enabled", { includeFunds: true }, ["usdc-circle", "buidl-blackrock"], FUNDS()],
    ["admits fund IDs in exact coins mode", { coins: ["buidl-blackrock"] }, ["buidl-blackrock"], FUNDS()],
    ["filters by DEWS max", { dewsMax: 40 }, ["usdc-circle", "dai-makerdao"]],
    ["keeps zero DEWS under max-only", { dewsMax: 40 }, ["zero", "inside"], dewsRows(["zero", 0], ["inside", 20], ["above-max", 41])],
    ["includes rows on DEWS bounds", { dewsMin: 40, dewsMax: 100 }, ["at-min", "inside", "at-default-max"], dewsRows(["below-min", 39], ["at-min", 40], ["inside", 75], ["at-default-max", 100], ["unrated", null])],
    ["filters by safety grade", { safetyGrades: ["A"] }, ["usdc-circle"]],
    ["filters by V9 safety pillar min", { safetyControlMin: 90 }, ["high-control"], [r({ id: "low-control", safetyControlScore: 70 }), r({ id: "high-control", safetyControlScore: 95 }), r({ id: "unrated-control", safetyControlScore: null })]],
    ["filters by supply min", { supplyMin: 1e9 }, ["usdc-circle", "dai-makerdao"]],
    ["filters by supply max", { supplyMax: 1e9 }, ["eurs-stasis", "newcoin"]],
    ["includes rows on supply bounds", { supplyMin: 100, supplyMax: 200 }, ["at-min", "inside", "at-max"], supRows(["below-min", 99], ["at-min", 100], ["inside", 150], ["at-max", 200], ["above-max", 201])],
    ["max-only supply excludes unknown and keeps 0", { supplyMax: 1e3 }, ["explicit-zero", "inside"], [r({ id: "unknown", supplyUsd: null }), r({ id: "prelaunch-unknown", lifecycle: "pre-launch", supplyUsd: null }), r({ id: "explicit-zero", supplyUsd: 0 }), r({ id: "inside", supplyUsd: 500 }), r({ id: "above-max", supplyUsd: 1001 })]],
    ["keeps unknown supply when unfiltered", {}, ["unknown", "known"], supRows(["unknown", null], ["known", 1])],
    ["Picker score/custody/evidence filters", { pegScoreMin: 80, liquidityScoreMin: 65, custodyModels: ["institutional-top"], safetyEvidence: ["strong"] }, ["usdc-circle"], [r({ id: "usdc-circle", pegScore: 80, liquidityScore: 65, custodyModel: "institutional-top", safetyEvidence: "strong" }), r({ id: "dai-makerdao", pegScore: 79, liquidityScore: 65, custodyModel: "onchain", safetyEvidence: "adequate" })]],
    ["Insufficient distinct from Limited", { safetyEvidence: ["insufficient"] }, ["insufficient"], [r({ id: "insufficient", safetyEvidence: "insufficient" }), r({ id: "limited", safetyEvidence: "limited" })]],
    ["exact coins overrides broad filters", { coins: ["usdc-circle"], pegScoreMin: 80 }, ["usdc-circle"], [r({ id: "usdc-circle", pegScore: 10 }), r({ id: "dai-makerdao", pegScore: 95 })]],
    ["filters by mechanism", { mechanisms: ["cdp"] }, ["dai-makerdao"]],
    ["excludes null mechanism when active", { mechanisms: ["cdp", "fiat-cash"] }, ["usdc-circle", "dai-makerdao", "eurs-stasis"]],
    ["keeps inherited commodity variant unfiltered", {}, ["gold-variant", "cash"], VARS()],
    ["excludes inherited commodity variant from mechanism", { mechanisms: ["fiat-cash"] }, ["cash"], VARS()],
    ["filters by type", { types: ["decentralized"] }, ["defi"], [r({ id: "cefi", type: "centralized" }), r({ id: "cefi-dep", type: "centralized-dependent" }), r({ id: "defi", type: "decentralized" })]],
    ["filters by peg", { pegs: ["EUR"] }, ["eurs-stasis"]],
    ["retains unrated on non-score filter", { pegs: ["USD"] }, ["usdc-circle", "dai-makerdao", "newcoin"]],
    ["filters by lifecycle", { lifecycle: ["pre-launch"] }, ["newcoin"]],
    ["filters by Mint Authority Score min", { mintAuthorityScoreMin: 80 }, ["high-mint-score"], [r({ id: "low-mint-score", mintAuthorityScore: 40, mintAuthorityScoreBand: "concentrated" }), r({ id: "high-mint-score", mintAuthorityScore: 85, mintAuthorityScoreBand: "hardened" }), r({ id: "unrated-mint-score", mintAuthorityScore: null, mintAuthorityScoreBand: "nr" })]],
    ["filters by Mint Authority band", { mintAuthorityScores: ["exposed", "nr"] }, ["exposed", "nr"], [r({ id: "governed", mintAuthorityScoreBand: "governed" }), r({ id: "exposed", mintAuthorityScore: 10, mintAuthorityScoreBand: "exposed" }), r({ id: "nr", mintAuthorityScore: null, mintAuthorityScoreBand: "nr" })]],
    ["blacklistable unfiltered", {}, ["yes", "no", "possible", "unknown"], BL],
    ["blacklistable multi-select", { blacklistable: ["yes", "possible"] }, ["yes", "possible"], BL],
    ["blacklistable excludes unknown", { blacklistable: ["yes"] }, ["yes"], BL],
    ["mint-authority multi-select", { mintAuthority: ["issuer-or-backend-mint", "multisig-mint"] }, ["issuer", "multisig"], MA],
    ["mint-authority unknown", { mintAuthority: ["unknown"] }, ["unknown"], MA],
  ];
  it.each(cases)("%s", (_n, filters, expected, rows = CORE) => {
    expect(applyFilters(rows, { ...SCREENER_FILTER_DEFAULTS, ...filters }).map((x) => x.id)).toEqual(expected);
  });

  it("applies command palette `screen safety>=N` deep link", () => {
    const p = parsePaletteInput("screen safety>=80");
    if (p.kind !== "screen") throw new Error("expected screen");
    const f = decodeState(p.href.split("?")[1] ?? "", SCREENER_URL_SCHEMA);
    expect(applyFilters([r({ id: "high", safetyScore: 90 }), r({ id: "low", safetyScore: 42 }), r({ id: "unrated", safetyScore: null })], f).map((x) => x.id)).toEqual(["high"]);
  });
});

describe("exceptional-state filter", () => {
  it("matches any state a row carries and never a row with none known", () => {
    const depeg = { kind: "depeg", deviationBps: -900, ddrTier: null, ddrMethodologyVersion: null } as const;
    const critical = { kind: "critical", notice: { type: "danger", title: "Chain halted" } } as const;
    const rows = [r({ id: "a", states: [critical, depeg] }), r({ id: "b", states: [] }), r({ id: "c" })];
    const ids = (states: ScreenerFilters["states"]) => applyFilters(rows, { ...SCREENER_FILTER_DEFAULTS, states }).map((x) => x.id);
    expect([ids(["depeg"]), ids(["paused"]), ids([])]).toEqual([["a"], [], ["a", "b", "c"]]);
  });
});

describe("hasActiveFilters", () => {
  it.each<Partial<ScreenerFilters>>([
    { dewsMin: 50 }, { safetyGrades: ["A", "B+"] }, { types: ["decentralized"] }, { mechanisms: ["cdp"] }, { supplyMin: 1 },
    { mintAuthority: ["multisig-mint"] }, { mintAuthorityScoreMin: 80 }, { mintAuthorityScores: ["hardened"] }, { coins: ["usdc-circle"] },
    { safetyEvidence: ["limited"] }, { custodyModels: ["onchain"] }, { blacklistable: ["yes"] }, { states: ["depeg"] },
  ])("true for %o", (patch) => { expect(hasActiveFilters({ ...SCREENER_FILTER_DEFAULTS, ...patch })).toBe(true); });
});

describe("sortScreenerRows", () => {
  const rows = [r({ id: "low", symbol: "LOW", safetyScore: 60, pegScore: null }), r({ id: "high", symbol: "HIGH", safetyScore: 95, pegScore: 95 }), r({ id: "mid", symbol: "MID", safetyScore: 80, pegScore: 70 })];
  it("sorts Mint Authority Score and pegScore with unrated last", () => {
    const m = [r({ id: "nr", symbol: "NR", mintAuthorityScore: null, mintAuthorityScoreBand: "nr" }), r({ id: "hardened", symbol: "HARD", mintAuthorityScore: 85, mintAuthorityScoreBand: "hardened" }), r({ id: "managed", symbol: "MAN", mintAuthorityScore: 55, mintAuthorityScoreBand: "managed" })];
    expect(sortScreenerRows(m, "mintAuthorityScore", "desc").map((x) => x.id)).toEqual(["hardened", "managed", "nr"]);
    expect(sortScreenerRows(rows, "pegScore", "asc").map((x) => x.id)).toEqual(["mid", "high", "low"]);
    expect(sortScreenerRows(rows, "pegScore", "desc").map((x) => x.id)).toEqual(["high", "mid", "low"]);
  });
});

describe("resolveScreenerFilterDataState", () => {
  const ready = { loading: false, hasData: true }, offline = { loading: false, hasData: false, error: new Error("offline") };
  const loaded: ScreenerFilterSources = { dews: ready, report: ready, peg: ready, liquidity: ready, clock: ready };
  const unavail: ScreenerFilterSources = { dews: offline, report: offline, peg: offline, liquidity: offline, clock: offline };

  it.each<[Partial<ScreenerFilters>, keyof ScreenerFilterSources]>([
    [{ dewsMin: 80 }, "dews"], [{ dewsMax: 20 }, "dews"], [{ safetyGrades: ["A"] }, "report"], [{ safetyScoreMin: 80 }, "report"],
    [{ safetyBackingMin: 75 }, "report"], [{ safetyExitMin: 75 }, "report"], [{ safetyControlMin: 75 }, "report"], [{ safetyEvidence: ["nr"] }, "report"],
    [{ mintAuthorityScoreMin: 65 }, "report"], [{ mintAuthorityScores: ["hardened"] }, "report"], [{ mintAuthorityScores: ["nr"] }, "report"],
    [{ pegScoreMin: 80 }, "peg"], [{ liquidityScoreMin: 65 }, "liquidity"], [{ states: ["depeg"] }, "peg"], [{ states: ["dews"] }, "dews"], [{ states: ["deadline"] }, "clock"],
  ])("resolves %o via %s", (filters, source) => {
    const active = { ...SCREENER_FILTER_DEFAULTS, ...filters };
    const res = (s: ScreenerFilterSources[typeof source]) => resolveScreenerFilterDataState(active, { ...loaded, [source]: s });
    expect([res({ loading: true, hasData: false }), res(offline), res({ loading: true, hasData: false, error: new Error("r") }), res({ loading: false, hasData: false }), res({ loading: true, hasData: true }), res({ loading: false, hasData: true, error: new Error("r") }), res(ready)])
      .toEqual(["loading", "unavailable", "unavailable", "unavailable", "ready", "ready", "ready"]);
    expect(resolveScreenerFilterDataState(active, { ...unavail, [source]: ready })).toBe("ready");
    for (const o of Object.keys(loaded) as Array<keyof ScreenerFilterSources>) if (o !== source) expect(resolveScreenerFilterDataState(active, { ...loaded, [o]: offline })).toBe("ready");
  });

  it("keeps curated mint routes, notices, and exact Picker inspection independent of score feeds", () => {
    for (const patch of [{ mintAuthority: ["no-privileged-mint"] }, { states: ["critical", "paused"] }, { coins: ["usdc-circle"], dewsMin: 80, safetyScoreMin: 90, pegScoreMin: 80, liquidityScoreMin: 80 }] as Partial<ScreenerFilters>[]) {
      expect(resolveScreenerFilterDataState({ ...SCREENER_FILTER_DEFAULTS, ...patch }, unavail)).toBe("ready");
    }
  });
});

describe("SCREENER_URL_SCHEMA codec", () => {
  it("round-trips non-default filters and clamps out-of-range numbers", () => {
    const f: ScreenerFilters = {
      ...SCREENER_FILTER_DEFAULTS, dewsMin: 20, dewsMax: 40, safetyGrades: ["A", "B+"], types: ["centralized", "decentralized"],
      mechanisms: ["cdp", "fiat-cash"], pegs: ["USD", "EUR"], mintAuthorityScoreMin: 65, mintAuthorityScores: ["hardened", "governed"],
      coins: ["usdc-circle"], safetyEvidence: ["strong", "insufficient", "nr"], custodyModels: ["onchain"], pegScoreMin: 80, liquidityScoreMin: 65,
    };
    const enc = encodeState(f, SCREENER_URL_SCHEMA), fields = enc.split("&");
    for (const k of ["dewsMin=20", "dewsMax=40", "safetyGrades=A%2CB%2B", "types=centralized%2Cdecentralized", "mechanisms=cdp%2Cfiat-cash", "mintAuthorityScoreMin=65", "mintAuthorityScores=hardened%2Cgoverned", "coins=usdc-circle", "safetyEvidence=strong%2Cinsufficient%2Cnr", "custodyModels=onchain", "pegScoreMin=80", "liquidityScoreMin=65"]) {
      expect(fields).toContain(k);
    }
    expect(decodeState(enc, SCREENER_URL_SCHEMA)).toEqual(f);
    const clamped = decodeState("dewsMax=999&dewsMin=-5&supplyMin=-1", SCREENER_URL_SCHEMA);
    expect([clamped.dewsMax, clamped.dewsMin, clamped.supplyMin]).toEqual([SCREENER_FILTER_DEFAULTS.dewsMax, SCREENER_FILTER_DEFAULTS.dewsMin, SCREENER_FILTER_DEFAULTS.supplyMin]);
  });

  it("round-trips multi-selects and drops unknown enum values", () => {
    for (const [k, v, frag] of [["blacklistable", ["yes", "possible"], "blacklistable=yes%2Cpossible"], ["mintAuthority", ["issuer-or-backend-mint", "multisig-mint"], "mintAuthority=issuer-or-backend-mint%2Cmultisig-mint"], ["mintAuthorityScores", ["hardened", "nr"], "mintAuthorityScores=hardened%2Cnr"]] as const) {
      const enc = encodeState({ ...SCREENER_FILTER_DEFAULTS, [k]: [...v] } as ScreenerFilters, SCREENER_URL_SCHEMA);
      expect(enc).toContain(frag);
      expect(decodeState(enc, SCREENER_URL_SCHEMA)[k]).toEqual([...v]);
    }
    for (const [k, q, exp] of [["mechanisms", "mechanisms=cdp,unknown-archetype,fiat-cash", ["cdp", "fiat-cash"]], ["blacklistable", "blacklistable=yes,bogus,dilutable", ["yes"]], ["mintAuthority", "mintAuthority=issuer-or-backend-mint,bogus", ["issuer-or-backend-mint"]]] as const) {
      expect(decodeState(q, SCREENER_URL_SCHEMA)[k]).toEqual([...exp]);
    }
  });
});

it("projects freeze status and normalizes deep-link aliases", () => {
  expect(([true, "inherited", "possible", false, undefined] as const).map(projectBlacklistable)).toEqual(["yes", "upstream", "possible", "no", null]);
  const p = new URLSearchParams("blacklistable=no,inherited");
  expect(normalizeScreenerDeepLinkAliases(p)).toBe(true);
  expect(decodeState(p.toString(), SCREENER_URL_SCHEMA).blacklistable).toEqual(["no", "upstream"]);

  for (const [q, ch, m, lc] of [
    ["mechanism=cdp", true, "cdp", "active"], ["mechanism=rwa-credit-fund", true, "rwa-credit-fund", "active"],
    ["mechanism=cdp&lifecycle=pre-launch", true, "cdp", "pre-launch"], ["mechanism=algorithmic&lifecycle=frozen", true, "algorithmic", "frozen"],
    ["mechanism=bogus", true, null, "active"], ["mechanisms=cdp,fiat-cash", false, "cdp,fiat-cash", null], ["mechanism=cdp&mechanisms=tbill", true, "tbill", "active"],
  ] as const) {
    const params = new URLSearchParams(q);
    expect([normalizeScreenerDeepLinkAliases(params), params.get("mechanism"), params.get("mechanisms"), params.get("lifecycle")]).toEqual([ch, null, m, lc]);
  }
});

describe("screener cross-domain", () => {
  it("round-trips params, filters rows, and indexes entities", () => {
    const dec = decodeState("chains=eth&custodians=c1&entities=e1&genius=ppsi-approved&hasBorrowExposure=true&infra=m&mica=authorized&pysMin=60&redemptionFamily=offchain-issuer&yieldMin=4.5", SCREENER_URL_SCHEMA);
    expect(decodeState(encodeState(dec, SCREENER_URL_SCHEMA), SCREENER_URL_SCHEMA)).toEqual(dec);
    const rows = [
      r({ id: "a", directEntityIds: ["e1"], directCustodianIds: ["c1"], infraEntityIds: ["m"], hasBorrowExposure: true, micaStatus: "authorized", geniusStatus: "ppsi-approved", yieldApy30d: 6, pysScore: 70, redemptionRouteFamily: "offchain-issuer", chains: ["eth"] }),
      r({ id: "b", infraEntityIds: ["x"], hasBorrowExposure: false, chains: ["sol"] }),
    ];
    expect(applyFilters(rows, { ...SCREENER_FILTER_DEFAULTS, custodians: ["c1"], infra: ["m"], hasBorrowExposure: true, mica: ["authorized"], yieldMin: 5, pysMin: 60, redemptionFamily: ["offchain-issuer"], chains: ["eth"] }).map((x) => x.id)).toEqual(["a"]);
    expect(applyFilters(rows, { ...SCREENER_FILTER_DEFAULTS, chains: ["sol"] }).map((x) => x.id)).toEqual(["b"]);
    const idx = hydrateCd(buildCd());
    expect(idx.custodianOptions.some((o) => o.value === "the-bank-of-new-york-mellon") && idx.byCoinId.get("steakusdg-steakhouse")?.hasBorrowExposure).toBe(true);
  });
});
