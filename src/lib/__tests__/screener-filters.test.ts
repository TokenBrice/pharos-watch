import { describe, expect, it } from "vitest";
import {
  SCREENER_FILTER_DEFAULTS,
  SCREENER_URL_SCHEMA,
  applyFilters,
  resolveScreenerFilterDataState,
  hasActiveFilters,
  normalizeScreenerDeepLinkAliases,
  projectBlacklistable,
  sortScreenerRows,
  type ScreenerFilters,
  type ScreenerRow,
  type ScreenerFilterSources,
} from "@/lib/screener-filters";
import { decodeState, encodeState } from "@/lib/url-state";
import { parsePaletteInput } from "@/lib/command-palette-verbs";

function makeRow(overrides: Partial<ScreenerRow> = {}): ScreenerRow {
  return {
    id: "usdc-circle",
    name: "USD Coin",
    symbol: "USDC",
    lifecycle: "active",
    type: "centralized",
    mechanism: "fiat-cash",
    peg: "USD",
    supplyUsd: 50_000_000_000,
    supplyChange30d: null, worstDeviationBps: null, currentDeviationBps: null,
    pegScore: 95,
    dewsScore: 20,
    liquidityScore: 85,
    safetyGrade: "A",
    safetyScore: 90,
    ratingStatus: "rated",
    partialEvidence: null,
    safetyBackingScore: 92,
    safetyExitScore: 88,
    safetyControlScore: 84,
    safetyEvidence: "strong",
    safetyWeakestPillar: "control",
    safetyWeakestScore: 84,
    safetyBindingCapReason: null,
    custodyModel: "institutional-top",
    blacklistable: "yes",
    mintAuthority: "issuer-or-backend-mint",
    mintAuthorityScore: 70,
    mintAuthorityScoreBand: "governed",
    mintAuthorityScoreLabel: "70/100",
    mintAuthorityScoreBandLabel: "Governed",
    mintAuthorityScoreBadgeClassName: "border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-400",
    mintAuthorityScoreDetail: "Mint Authority Score: 70/100 (Governed).",
    ...overrides,
  };
}

const CORE_ROWS: ScreenerRow[] = [
  makeRow(),
  makeRow({
    id: "dai-makerdao",
    name: "Dai",
    symbol: "DAI",
    mechanism: "cdp",
    pegScore: 88,
    dewsScore: 35,
    liquidityScore: 70,
    safetyScore: 80,
    safetyGrade: "B+",
    supplyUsd: 5_000_000_000,
  }),
  makeRow({
    id: "eurs-stasis",
    name: "STASIS Euro",
    symbol: "EURS",
    mechanism: "fiat-cash",
    peg: "EUR",
    pegScore: 70,
    dewsScore: 50,
    liquidityScore: 40,
    supplyUsd: 100_000_000,
    safetyGrade: "C+",
    safetyScore: 65,
  }),
  makeRow({
    id: "newcoin",
    name: "Brand New",
    symbol: "NEW",
    mechanism: null,
    pegScore: null,
    dewsScore: null,
    liquidityScore: null,
    supplyUsd: 1_000_000,
    lifecycle: "pre-launch",
    safetyGrade: null,
    safetyScore: null,
    mintAuthorityScore: null,
    mintAuthorityScoreBand: "nr",
    mintAuthorityScoreLabel: "NR",
    mintAuthorityScoreBandLabel: "NR",
    mintAuthorityScoreBadgeClassName: "border-border/60 bg-muted/30 text-muted-foreground",
    mintAuthorityScoreDetail: "Mint Authority Score is not rated.",
  }),
];

const BLACKLISTABLE_ROWS: ScreenerRow[] = [
  makeRow({ id: "yes", blacklistable: "yes" }),
  makeRow({ id: "no", blacklistable: "no" }),
  makeRow({ id: "possible", blacklistable: "possible" }),
  makeRow({ id: "unknown", blacklistable: null }),
];

const MINT_AUTHORITY_ROWS: ScreenerRow[] = [
  makeRow({ id: "issuer", mintAuthority: "issuer-or-backend-mint" }),
  makeRow({ id: "multisig", mintAuthority: "multisig-mint" }),
  makeRow({ id: "no-priv", mintAuthority: "no-privileged-mint" }),
  makeRow({ id: "unknown", mintAuthority: "unknown" }),
];

const fundRows = () => [
  makeRow({ id: "usdc-circle" }),
  makeRow({ id: "buidl-blackrock", name: "BUIDL", symbol: "BUIDL", isTokenizedFund: true }),
];

const variantRows = () => [
  makeRow({ id: "gold-variant", mechanism: "fiat-cash", mechanismIncluded: false }),
  makeRow({ id: "cash", mechanism: "fiat-cash" }),
];

const dewsRows = (...rows: [id: string, dewsScore: number | null][]) =>
  rows.map(([id, dewsScore]) => makeRow({ id, dewsScore }));
const supplyRows = (...rows: [id: string, supplyUsd: number | null][]) =>
  rows.map(([id, supplyUsd]) => makeRow({ id, supplyUsd }));

describe("applyFilters", () => {
  type FilterCase = [name: string, filters: Partial<ScreenerFilters>, expected: string[], rows?: ScreenerRow[]];
  const cases: FilterCase[] = [
    ["returns all rows when no filter is active", {}, ["usdc-circle", "dai-makerdao", "eurs-stasis", "newcoin"]],
    [
      "excludes tokenized fund rows by default and admits them with includeFunds or exact coins",
      {},
      ["usdc-circle"],
      fundRows(),
    ],
    [
      "includes tokenized fund rows when includeFunds is enabled",
      { includeFunds: true },
      ["usdc-circle", "buidl-blackrock"],
      fundRows(),
    ],
    [
      "admits explicit tokenized fund IDs in exact coins mode",
      { coins: ["buidl-blackrock"] },
      ["buidl-blackrock"],
      fundRows(),
    ],
    ["filters by DEWS max, excluding unrated rows", { dewsMax: 40 }, ["usdc-circle", "dai-makerdao"]],
    [
      "keeps zero scores when only a max DEWS threshold is active",
      { dewsMax: 40 },
      ["zero", "inside"],
      dewsRows(["zero", 0], ["inside", 20], ["above-max", 41]),
    ],
    [
      "includes rows exactly on active DEWS lower thresholds",
      { dewsMin: 40, dewsMax: 100 },
      ["at-min", "inside", "at-default-max"],
      dewsRows(["below-min", 39], ["at-min", 40], ["inside", 75], ["at-default-max", 100], ["unrated", null]),
    ],
    ["filters by safety grade", { safetyGrades: ["A"] }, ["usdc-circle"]],
    [
      "filters by V9 safety pillar minimum",
      { safetyControlMin: 90 },
      ["high-control"],
      [
        makeRow({ id: "low-control", safetyControlScore: 70 }),
        makeRow({ id: "high-control", safetyControlScore: 95 }),
        makeRow({ id: "unrated-control", safetyControlScore: null }),
      ],
    ],
    ["filters by supply min only when min > 0", { supplyMin: 1_000_000_000 }, ["usdc-circle", "dai-makerdao"]],
    ["filters by supply max only when max > 0", { supplyMax: 1_000_000_000 }, ["eurs-stasis", "newcoin"]],
    [
      "includes rows exactly on active supply lower thresholds",
      { supplyMin: 100, supplyMax: 200 },
      ["at-min", "inside", "at-max"],
      supplyRows(["below-min", 99], ["at-min", 100], ["inside", 150], ["at-max", 200], ["above-max", 201]),
    ],
    [
      "max-only supply filter excludes unknown supply and keeps an explicit zero",
      { supplyMax: 1_000 },
      ["explicit-zero", "inside"],
      [
        makeRow({ id: "unknown", supplyUsd: null }),
        makeRow({ id: "prelaunch-unknown", lifecycle: "pre-launch", supplyUsd: null }),
        makeRow({ id: "explicit-zero", supplyUsd: 0 }),
        makeRow({ id: "inside", supplyUsd: 500 }),
        makeRow({ id: "above-max", supplyUsd: 1_001 }),
      ],
    ],
    [
      "keeps unknown supply when no supply range is active",
      {},
      ["unknown", "known"],
      supplyRows(["unknown", null], ["known", 1]),
    ],
    [
      "applies the Picker-compatible score, custody, and evidence filters inclusively",
      {
        pegScoreMin: 80,
        liquidityScoreMin: 65,
        custodyModels: ["institutional-top"],
        safetyEvidence: ["strong"],
      },
      ["usdc-circle"],
      [
        makeRow({ id: "usdc-circle", pegScore: 80, liquidityScore: 65, custodyModel: "institutional-top", safetyEvidence: "strong" }),
        makeRow({ id: "dai-makerdao", pegScore: 79, liquidityScore: 65, custodyModel: "onchain", safetyEvidence: "adequate" }),
      ],
    ],
    [
      "keeps Insufficient evidence distinct from Limited",
      { safetyEvidence: ["insufficient"] },
      ["insufficient"],
      [
        makeRow({ id: "insufficient", safetyEvidence: "insufficient" }),
        makeRow({ id: "limited", safetyEvidence: "limited" }),
      ],
    ],
    [
      "treats coins as exact Picker inspection mode even when broad filters diverge",
      { coins: ["usdc-circle"], pegScoreMin: 80 },
      ["usdc-circle"],
      [
        makeRow({ id: "usdc-circle", pegScore: 10 }),
        makeRow({ id: "dai-makerdao", pegScore: 95 }),
      ],
    ],
    ["filters by mechanism (multi-select)", { mechanisms: ["cdp"] }, ["dai-makerdao"]],
    [
      "excludes rows with null mechanism when mechanism filter is active",
      { mechanisms: ["cdp", "fiat-cash"] },
      ["usdc-circle", "dai-makerdao", "eurs-stasis"],
    ],
    [
      "keeps an inherited-archetype commodity variant in the unfiltered universe",
      {},
      ["gold-variant", "cash"],
      variantRows(),
    ],
    [
      "excludes an inherited-archetype commodity variant from a mechanism filter",
      { mechanisms: ["fiat-cash"] },
      ["cash"],
      variantRows(),
    ],
    [
      "filters by type (multi-select)",
      { types: ["decentralized"] },
      ["defi"],
      [
        makeRow({ id: "cefi", type: "centralized" }),
        makeRow({ id: "cefi-dep", type: "centralized-dependent" }),
        makeRow({ id: "defi", type: "decentralized" }),
      ],
    ],
    ["filters by peg currency (multi-select)", { pegs: ["EUR"] }, ["eurs-stasis"]],
    ["retains unrated rows when only a non-score filter is active", { pegs: ["USD"] }, ["usdc-circle", "dai-makerdao", "newcoin"]],
    ["filters by lifecycle status", { lifecycle: ["pre-launch"] }, ["newcoin"]],
    [
      "filters by Mint Authority Score minimum",
      { mintAuthorityScoreMin: 80 },
      ["high-mint-score"],
      [
        makeRow({ id: "low-mint-score", mintAuthorityScore: 40, mintAuthorityScoreBand: "concentrated" }),
        makeRow({ id: "high-mint-score", mintAuthorityScore: 85, mintAuthorityScoreBand: "hardened" }),
        makeRow({ id: "unrated-mint-score", mintAuthorityScore: null, mintAuthorityScoreBand: "nr" }),
      ],
    ],
    [
      "filters by Mint Authority Score band",
      { mintAuthorityScores: ["exposed", "nr"] },
      ["exposed", "nr"],
      [
        makeRow({ id: "governed", mintAuthorityScoreBand: "governed" }),
        makeRow({ id: "exposed", mintAuthorityScore: 10, mintAuthorityScoreBand: "exposed" }),
        makeRow({ id: "nr", mintAuthorityScore: null, mintAuthorityScoreBand: "nr" }),
      ],
    ],
    ["returns every row when the blacklistable filter is empty", {}, ["yes", "no", "possible", "unknown"], BLACKLISTABLE_ROWS],
    [
      "keeps only rows whose blacklistable status matches the active filter",
      { blacklistable: ["yes", "possible"] },
      ["yes", "possible"],
      BLACKLISTABLE_ROWS,
    ],
    [
      "excludes rows with unknown blacklistable status when the filter is active",
      { blacklistable: ["yes"] },
      ["yes"],
      BLACKLISTABLE_ROWS,
    ],
    [
      "keeps only rows whose mint-authority bucket matches the active filter",
      { mintAuthority: ["issuer-or-backend-mint", "multisig-mint"] },
      ["issuer", "multisig"],
      MINT_AUTHORITY_ROWS,
    ],
    ["can filter for unknown mint-authority review gaps", { mintAuthority: ["unknown"] }, ["unknown"], MINT_AUTHORITY_ROWS],
  ];
  it.each(cases.map(([name, filters, expected, rows]) => ({ name, filters, expected, rows })))(
    "$name", ({ filters, expected, rows = CORE_ROWS }) => {
      const result = applyFilters(rows, { ...SCREENER_FILTER_DEFAULTS, ...filters });
      expect(result.map((row) => row.id)).toEqual(expected);
    },
  );

  it("applies the threshold the command palette's `screen safety>=N` deep link carries", () => {
    const parsed = parsePaletteInput("screen safety>=80");
    if (parsed.kind !== "screen") throw new Error("expected a screen verb");
    const filters = decodeState(parsed.href.split("?")[1] ?? "", SCREENER_URL_SCHEMA);
    const result = applyFilters(
      [
        makeRow({ id: "high", safetyScore: 90 }),
        makeRow({ id: "low", safetyScore: 42 }),
        makeRow({ id: "unrated", safetyScore: null }),
      ],
      filters,
    );
    expect(result.map((r) => r.id)).toEqual(["high"]);
  });
});

describe("exceptional-state filter", () => {
  it("matches any state a row carries and never a row with none known", () => {
    const depeg = { kind: "depeg", deviationBps: -900, ddrTier: null, ddrMethodologyVersion: null } as const;
    const critical = { kind: "critical", notice: { type: "danger", title: "Chain halted" } } as const;
    const rows = [makeRow({ id: "a", states: [critical, depeg] }), makeRow({ id: "b", states: [] }), makeRow({ id: "c" })];
    const ids = (states: ScreenerFilters["states"]) => applyFilters(rows, { ...SCREENER_FILTER_DEFAULTS, states }).map((row) => row.id);
    expect([ids(["depeg"]), ids(["paused"]), ids([])]).toEqual([["a"], [], ["a", "b", "c"]]);
  });
});

describe("hasActiveFilters", () => {
  it.each<Partial<ScreenerFilters>>([
    { dewsMin: 50 },
    { safetyGrades: ["A", "B+"] },
    { types: ["decentralized"] },
    { mechanisms: ["cdp"] },
    { supplyMin: 1 },
    { mintAuthority: ["multisig-mint"] },
    { mintAuthorityScoreMin: 80 },
    { mintAuthorityScores: ["hardened"] },
    { coins: ["usdc-circle"] },
    { safetyEvidence: ["limited"] },
    { custodyModels: ["onchain"] },
    { blacklistable: ["yes"] },
    { states: ["depeg"] },
  ])("reports true when %o narrows the default set", (patch) => {
    expect(hasActiveFilters({ ...SCREENER_FILTER_DEFAULTS, ...patch })).toBe(true);
  });

});

describe("sortScreenerRows", () => {
  const rows = [
    makeRow({ id: "low", symbol: "LOW", safetyScore: 60, pegScore: null }),
    makeRow({ id: "high", symbol: "HIGH", safetyScore: 95, pegScore: 95 }),
    makeRow({ id: "mid", symbol: "MID", safetyScore: 80, pegScore: 70 }),
  ];

  it("sorts by Mint Authority Score with unrated rows last", () => {
    const mintRows = [
      makeRow({ id: "nr", symbol: "NR", mintAuthorityScore: null, mintAuthorityScoreBand: "nr" }),
      makeRow({ id: "hardened", symbol: "HARD", mintAuthorityScore: 85, mintAuthorityScoreBand: "hardened" }),
      makeRow({ id: "managed", symbol: "MAN", mintAuthorityScore: 55, mintAuthorityScoreBand: "managed" }),
    ];
    expect(sortScreenerRows(mintRows, "mintAuthorityScore", "desc").map((row) => row.id)).toEqual([
      "hardened",
      "managed",
      "nr",
    ]);
  });

  it("keeps unrated score values at the bottom in either direction", () => {
    expect(sortScreenerRows(rows, "pegScore", "asc").map((row) => row.id)).toEqual(["mid", "high", "low"]);
    expect(sortScreenerRows(rows, "pegScore", "desc").map((row) => row.id)).toEqual(["high", "mid", "low"]);
  });
});

describe("resolveScreenerFilterDataState", () => {
  const loaded: ScreenerFilterSources = {
    dews: { loading: false, hasData: true },
    report: { loading: false, hasData: true },
    peg: { loading: false, hasData: true },
    liquidity: { loading: false, hasData: true },
    clock: { loading: false, hasData: true },
  };

  it.each<{ filters: Partial<ScreenerFilters>; source: keyof ScreenerFilterSources }>([
    { filters: { dewsMin: 80 }, source: "dews" },
    { filters: { dewsMax: 20 }, source: "dews" },
    { filters: { safetyGrades: ["A"] }, source: "report" },
    { filters: { safetyScoreMin: 80 }, source: "report" },
    { filters: { safetyBackingMin: 75 }, source: "report" },
    { filters: { safetyExitMin: 75 }, source: "report" },
    { filters: { safetyControlMin: 75 }, source: "report" },
    { filters: { safetyEvidence: ["nr"] }, source: "report" },
    { filters: { mintAuthorityScoreMin: 65 }, source: "report" },
    { filters: { mintAuthorityScores: ["hardened"] }, source: "report" },
    { filters: { mintAuthorityScores: ["nr"] }, source: "report" },
    { filters: { pegScoreMin: 80 }, source: "peg" },
    { filters: { liquidityScoreMin: 65 }, source: "liquidity" },
    { filters: { states: ["depeg"] }, source: "peg" },
    { filters: { states: ["dews"] }, source: "dews" },
  ])("qualifies active $source predicates by publication availability ($filters)", ({ filters, source }) => {
    const active = { ...SCREENER_FILTER_DEFAULTS, ...filters };
    // The active key requires its own publication, so an errored empty read is unavailable...
    expect(resolveScreenerFilterDataState(active, {
      ...loaded, [source]: { loading: false, hasData: false, error: new Error("offline") },
    })).toBe("unavailable");
    // ...while every other source failing cannot gate it.
    const othersUnavailable = Object.fromEntries(
      (Object.keys(loaded) as Array<keyof ScreenerFilterSources>).map((key) => [
        key, key === source ? loaded[key] : { loading: false, hasData: false, error: new Error("irrelevant") },
      ]),
    ) as ScreenerFilterSources;
    expect(resolveScreenerFilterDataState(active, othersUnavailable)).toBe("ready");
  });

  it.each([
    { filters: { dewsMin: 80 }, source: "dews" },
    { filters: { safetyGrades: ["A"] }, source: "report" },
    { filters: { pegScoreMin: 80 }, source: "peg" },
    { filters: { liquidityScoreMin: 65 }, source: "liquidity" },
    // A deadline filter waits for the day clock, never reading as zero matches.
    { filters: { states: ["deadline"] }, source: "clock" },
  ] as const)("resolves every publication state from the required $source", ({ filters, source }) => {
    const active = { ...SCREENER_FILTER_DEFAULTS, ...filters };
    const resolve = (state: ScreenerFilterSources[typeof source]) =>
      resolveScreenerFilterDataState(active, { ...loaded, [source]: state });
    expect(resolve({ loading: true, hasData: false })).toBe("loading");
    expect(resolve({ loading: false, hasData: false, error: new Error("offline") })).toBe("unavailable");
    expect(resolve({ loading: true, hasData: false, error: new Error("retrying") })).toBe("unavailable");
    expect(resolve({ loading: false, hasData: false })).toBe("unavailable");
    expect(resolve({ loading: true, hasData: true })).toBe("ready");
    expect(resolve({ loading: false, hasData: true, error: new Error("refresh failed") })).toBe("ready");
    // A valid empty publication is data, not pending or failed transport.
    expect(resolve({ loading: false, hasData: true })).toBe("ready");
    for (const other of Object.keys(loaded) as Array<keyof ScreenerFilterSources>) {
      if (other === source) continue;
      expect(resolveScreenerFilterDataState(active, {
        ...loaded, [other]: { loading: false, hasData: false, error: new Error("irrelevant") },
      })).toBe("ready");
    }
  });

  it("keeps curated mint routes and exact Picker inspection independent of score feeds", () => {
    const unavailable = Object.fromEntries(Object.keys(loaded).map((source) => [
      source, { loading: false, hasData: false, error: new Error("offline") },
    ])) as ScreenerFilterSources;
    expect(resolveScreenerFilterDataState({
      ...SCREENER_FILTER_DEFAULTS, mintAuthority: ["no-privileged-mint"],
    }, unavailable)).toBe("ready");
    // Curated notice states need no live feed.
    expect(resolveScreenerFilterDataState({
      ...SCREENER_FILTER_DEFAULTS, states: ["critical", "paused"],
    }, unavailable)).toBe("ready");
    expect(resolveScreenerFilterDataState({
      ...SCREENER_FILTER_DEFAULTS, coins: ["usdc-circle"], dewsMin: 80,
      safetyScoreMin: 90, pegScoreMin: 80, liquidityScoreMin: 80,
    }, unavailable)).toBe("ready");
  });
});

describe("SCREENER_URL_SCHEMA codec", () => {
  it("round-trips a non-default filter set", () => {
    const filters: ScreenerFilters = {
      ...SCREENER_FILTER_DEFAULTS,
      dewsMin: 20,
      dewsMax: 40,
      safetyGrades: ["A", "B+"],
      types: ["centralized", "decentralized"],
      mechanisms: ["cdp", "fiat-cash"],
      pegs: ["USD", "EUR"],
      mintAuthorityScoreMin: 65,
      mintAuthorityScores: ["hardened", "governed"],
      coins: ["usdc-circle"],
      safetyEvidence: ["strong", "insufficient", "nr"],
      custodyModels: ["onchain"],
      pegScoreMin: 80,
      liquidityScoreMin: 65,
    };
    const encoded = encodeState(filters, SCREENER_URL_SCHEMA);
    expect(encoded).toContain("dewsMin=20");
    expect(encoded).toContain("dewsMax=40");
    expect(encoded).toContain("safetyGrades=A%2CB%2B");
    expect(encoded).toContain("types=centralized%2Cdecentralized");
    expect(encoded).toContain("mechanisms=cdp%2Cfiat-cash");
    expect(encoded).toContain("mintAuthorityScoreMin=65");
    expect(encoded).toContain("mintAuthorityScores=hardened%2Cgoverned");
    expect(encoded).toContain("coins=usdc-circle");
    expect(encoded).toContain("safetyEvidence=strong%2Cinsufficient%2Cnr");
    expect(encoded).toContain("custodyModels=onchain");
    expect(encoded).toContain("pegScoreMin=80");
    expect(encoded).toContain("liquidityScoreMin=65");
    const decoded = decodeState(encoded, SCREENER_URL_SCHEMA);
    expect(decoded.dewsMin).toBe(20);
    expect(decoded.dewsMax).toBe(40);
    expect(decoded.safetyGrades).toEqual(["A", "B+"]);
    expect(decoded.types).toEqual(["centralized", "decentralized"]);
    expect(decoded.mechanisms).toEqual(["cdp", "fiat-cash"]);
    expect(decoded.pegs).toEqual(["USD", "EUR"]);
    expect(decoded.mintAuthorityScoreMin).toBe(65);
    expect(decoded.mintAuthorityScores).toEqual(["hardened", "governed"]);
    expect(decoded.coins).toEqual(["usdc-circle"]);
    expect(decoded.safetyEvidence).toEqual(["strong", "insufficient", "nr"]);
    expect(decoded.custodyModels).toEqual(["onchain"]);
    expect(decoded.pegScoreMin).toBe(80);
    expect(decoded.liquidityScoreMin).toBe(65);
  });

  it("clamps out-of-range numbers to defaults", () => {
    const decoded = decodeState("dewsMax=999&dewsMin=-5&supplyMin=-1", SCREENER_URL_SCHEMA);
    expect(decoded.dewsMax).toBe(SCREENER_FILTER_DEFAULTS.dewsMax);
    expect(decoded.dewsMin).toBe(SCREENER_FILTER_DEFAULTS.dewsMin);
    expect(decoded.supplyMin).toBe(SCREENER_FILTER_DEFAULTS.supplyMin);
  });

  it.each<{ key: "blacklistable" | "mintAuthority" | "mintAuthorityScores"; values: string[]; encoded: string }>([
    { key: "blacklistable", values: ["yes", "possible"], encoded: "blacklistable=yes%2Cpossible" },
    {
      key: "mintAuthority",
      values: ["issuer-or-backend-mint", "multisig-mint"],
      encoded: "mintAuthority=issuer-or-backend-mint%2Cmultisig-mint",
    },
    { key: "mintAuthorityScores", values: ["hardened", "nr"], encoded: "mintAuthorityScores=hardened%2Cnr" },
  ])("round-trips the $key multi-select", ({ key, values, encoded: expectedFragment }) => {
    const encoded = encodeState(
      { ...SCREENER_FILTER_DEFAULTS, [key]: values } as ScreenerFilters,
      SCREENER_URL_SCHEMA,
    );
    expect(encoded).toContain(expectedFragment);
    expect(decodeState(encoded, SCREENER_URL_SCHEMA)[key]).toEqual(values);
  });

  it.each<{ key: "mechanisms" | "blacklistable" | "mintAuthority"; query: string; expected: string[] }>([
    { key: "mechanisms", query: "mechanisms=cdp,unknown-archetype,fiat-cash", expected: ["cdp", "fiat-cash"] },
    { key: "blacklistable", query: "blacklistable=yes,bogus,dilutable", expected: ["yes"] },
    {
      key: "mintAuthority",
      query: "mintAuthority=issuer-or-backend-mint,bogus",
      expected: ["issuer-or-backend-mint"],
    },
  ])("drops unknown enum values from the $key multi-select", ({ key, query, expected }) => {
    expect(decodeState(query, SCREENER_URL_SCHEMA)[key]).toEqual(expected);
  });
});

describe("projectBlacklistable", () => {
  it.each<[boolean | "possible" | undefined, string | null]>([
    [true, "yes"],
    [false, "no"],
    ["possible", "possible"],
    [undefined, null],
  ])("maps %s to %s", (value, expected) => {
    expect(projectBlacklistable(value)).toBe(expected);
  });
});

describe("normalizeScreenerDeepLinkAliases", () => {
  const cases: [name: string, query: string, changed: boolean, mechanisms: string | null, lifecycle: string | null][] = [
    ["rewrites `?mechanism=<slug>` to `mechanisms=<slug>` and pins lifecycle=active", "mechanism=cdp", true, "cdp", "active"],
    ["supports the rwa-credit-fund archetype alias", "mechanism=rwa-credit-fund", true, "rwa-credit-fund", "active"],
    ["respects an explicit lifecycle override", "mechanism=cdp&lifecycle=pre-launch", true, "cdp", "pre-launch"],
    ["supports lifecycle=frozen deep-links", "mechanism=algorithmic&lifecycle=frozen", true, "algorithmic", "frozen"],
    // No mechanism was matched, so lifecycle is still pinned because the
    // deep-link alias was present (even if unknown).
    ["strips an unknown mechanism alias without rewriting the plural param", "mechanism=bogus", true, null, "active"],
    ["leaves the canonical plural key alone when no alias is present", "mechanisms=cdp,fiat-cash", false, "cdp,fiat-cash", null],
    ["does not override an existing plural mechanisms param", "mechanism=cdp&mechanisms=tbill", true, "tbill", "active"],
  ];
  it.each(cases.map(([name, query, changed, mechanisms, lifecycle]) => ({ name, query, changed, mechanisms, lifecycle })))(
    "$name", ({ query, changed, mechanisms, lifecycle }) => {
      const params = new URLSearchParams(query);
      expect(normalizeScreenerDeepLinkAliases(params)).toBe(changed);
      expect(params.get("mechanism")).toBeNull();
      expect(params.get("mechanisms")).toBe(mechanisms);
      expect(params.get("lifecycle")).toBe(lifecycle);
    },
  );
});

