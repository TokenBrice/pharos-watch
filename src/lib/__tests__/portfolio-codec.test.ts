import { describe, expect, it } from "vitest";
import {
  buildPortfolioCoinsHref,
  encodePortfolioHoldings,
  mergeCoinsParam,
  migratePortfolioIds,
  parsePortfolioUrlParam,
} from "../portfolio-codec";
import type { PortfolioHolding } from "../portfolio-codec";
import {
  decodeStablecoinUrlToken,
  encodeStablecoinUrlToken,
} from "../stablecoin-url-codec";
import {
  DEPEG_TOLERANCE_VALUES,
  EXIT_SPEED_VALUES,
  HORIZON_VALUES,
  SELECTOR_ELIGIBLE_PEG_CURRENCIES,
  SELECTOR_PROFILES,
} from "@shared/lib/selector/types";
import { decodeSelectorState, encodeSelectorState } from "@/lib/selector-state";
import { DEPEG_OPTIONS, VENUE_OPTIONS_BY_PROFILE } from "@/lib/selector-options";
import { isHardReloadableRouteError } from "../route-error-recovery";
import { toTimestampMs } from "../time";
import { SCREENER_URL_SCHEMA } from "@/lib/screener-filters";
import { decodeState } from "@/lib/url-state";
import { buildScreenerUrl } from "@shared/lib/selector";
import { makeInput } from "@shared/lib/selector/__tests__/fixture";
import { buildScreenerHandoff } from "@/lib/selector-handoff";
import { mockSelectorOutput } from "@/app/screener/picker/picker.test-support";

describe("portfolio codec", () => {
  it("parses and re-encodes canonical holdings", () => {
    const holdings = parsePortfolioUrlParam("usdc-circle:25,usdt-tether:75");

    expect(holdings).toEqual([
      { coinId: "usdc-circle", amount: 25 },
      { coinId: "usdt-tether", amount: 75 },
    ]);
    expect(encodePortfolioHoldings(holdings)).toBe("usdc-circle:25,usdt-tether:75");
  });

  it("accepts canonical ids and rejects non-canonical ones", () => {
    expect(parsePortfolioUrlParam("usdc-circle:25")).toEqual([
      { coinId: "usdc-circle", amount: 25 },
    ]);
    expect(parsePortfolioUrlParam("usdc:25")).toEqual([]);
    expect(parsePortfolioUrlParam("1:25")).toEqual([]);
    expect(parsePortfolioUrlParam("usdf:25")).toEqual([]);
  });

  it("merges duplicate canonical ids only", () => {
    expect(migratePortfolioIds([
      { coinId: "usdt-tether", amount: 10 },
      { coinId: "usdt-tether", amount: 40 },
      { coinId: "usdc-circle", amount: 50 },
    ])).toEqual([
      { coinId: "usdt-tether", amount: 50 },
      { coinId: "usdc-circle", amount: 50 },
    ]);
  });

  it("drops a coin whose duplicate amounts would overflow instead of emitting Infinity", () => {
    const maxAmount = Number.MAX_VALUE;
    expect(
      migratePortfolioIds([
        { coinId: "usdt-tether", amount: maxAmount },
        { coinId: "usdt-tether", amount: maxAmount },
      ]),
    ).toEqual([]);
    expect(parsePortfolioUrlParam(`usdt-tether:${maxAmount},usdt-tether:${maxAmount}`)).toEqual([]);
    expect(
      encodePortfolioHoldings([
        { coinId: "usdt-tether", amount: maxAmount },
        { coinId: "usdt-tether", amount: maxAmount },
      ]),
    ).toBe("");
  });

  it("merges duplicates without mutating caller-supplied holdings", () => {
    const first: PortfolioHolding = { coinId: "usdt-tether", amount: 10 };
    const second: PortfolioHolding = { coinId: "usdt-tether", amount: 40 };
    Object.freeze(first);
    Object.freeze(second);

    expect(migratePortfolioIds([first, second])).toEqual([{ coinId: "usdt-tether", amount: 50 }]);
    expect([first, second]).toEqual([
      { coinId: "usdt-tether", amount: 10 },
      { coinId: "usdt-tether", amount: 40 },
    ]);
  });

  it("drops non-canonical zero-amount draft holdings", () => {
    expect(migratePortfolioIds([
      { coinId: "not-a-coin", amount: 0 },
      { coinId: "usdt-tether", amount: 10 },
    ])).toEqual([
      { coinId: "usdt-tether", amount: 10 },
    ]);

    expect(encodePortfolioHoldings([{ coinId: "usdt-tether", amount: 0 }])).toBe("usdt-tether:0");
  });
});

describe("parsePortfolioUrlParam edge cases", () => {
  it("keeps zero amounts and filters invalid amounts", () => {
    const result = parsePortfolioUrlParam(
      "usdc-circle:0,usdt-tether:-5,dai-makerdao:Infinity,frax-frax:NaN,pyusd-paypal:1abc,lusd-liquity:1:2",
    );
    expect(result).toEqual([{ coinId: "usdc-circle", amount: 0 }]);
  });
});

describe("buildPortfolioCoinsHref", () => {
  it("builds a canonical deduplicated /portfolio/?coins= handoff URL via mergeCoinsParam", () => {
    expect(buildPortfolioCoinsHref(["usdc-circle", "usdt-tether", "usdc-circle", "not-a-coin"])).toBe(
      "/portfolio/?coins=usdc-circle,usdt-tether",
    );
    expect(buildPortfolioCoinsHref([])).toBe("/portfolio/");
    expect(buildPortfolioCoinsHref(["not-a-coin"])).toBe("/portfolio/");
  });

  it("merges new coins into an existing p parameter without overriding existing amounts", () => {
    expect(mergeCoinsParam("usdc-circle:500", "usdc-circle,usdt-tether")).toBe("usdc-circle:500,usdt-tether:0");
    expect(buildPortfolioCoinsHref(["usdc-circle", "usdt-tether"], "usdc-circle:500")).toBe(
      "/portfolio/?p=usdc-circle%3A500%2Cusdt-tether%3A0",
    );
  });
});

describe("stablecoin URL codec", () => {
  it("encodes canonical ids directly", () => {
    expect(encodeStablecoinUrlToken("usdc-circle")).toBe("usdc-circle");
  });

  it("decodes canonical ids only", () => {
    expect(decodeStablecoinUrlToken("usdc-circle")).toBe("usdc-circle");
  });

  it("rejects non-canonical tokens", () => {
    expect(decodeStablecoinUrlToken("usdc")).toBeNull();
    expect(decodeStablecoinUrlToken("1")).toBeNull();
    expect(decodeStablecoinUrlToken("usdf")).toBeNull();
    expect(decodeStablecoinUrlToken("cUSD")).toBeNull();
  });
});

describe("selector URL vocabulary parity", () => {
  it.each([
    ["p", "profile", SELECTOR_PROFILES],
    ["peg", "pegCurrency", SELECTOR_ELIGIBLE_PEG_CURRENCIES],
    ["h", "horizon", HORIZON_VALUES],
    ["d", "depegTolerance", DEPEG_TOLERANCE_VALUES],
    ["u", "exitSpeed", EXIT_SPEED_VALUES],
  ] as const)("round-trips every canonical %s value", (key, field, values) => {
    for (const value of values) {
      const state = decodeSelectorState(`${key}=${value}`);
      expect(state[field]).toBe(value);
      expect(encodeSelectorState(state).toString()).toBe(key === "peg" && value === "USD" ? "" : `${key}=${value}`);
    }
    expect(decodeSelectorState(`${key}=invalid`)[field]).toBe(key === "peg" ? "USD" : null);
  });

  it.each([
    ["treasury", ["custody", "some", "active"], "spot,active,custody,all", ["active"]],
    ["yield", ["lend", "dex", "wrap", "all"], "cex,wrap,dex,wrap,custody", ["wrap", "dex"]],
    ["trading", ["cex", "perps", "spot", "all"], "lend,spot,cex,spot,custody", ["spot", "cex"]],
  ] as const)("preserves %s option order and prunes foreign venues", (profile, options, raw, expected) => {
    expect(VENUE_OPTIONS_BY_PROFILE[profile].map((option) => option.value)).toEqual(options);
    const state = decodeSelectorState(`p=${profile}&v=${raw}`);
    expect(state.venue).toEqual(expected);
    expect(encodeSelectorState(state).toString()).toBe(`p=${profile}&v=${expected.join("%2C")}`);
    expect(decodeSelectorState(`p=${profile}&v=${options.join(",")}`).venue).toEqual(
      profile === "treasury" ? ["custody"] : ["all"],
    );
  });
});

describe("DEPEG_OPTIONS", () => {
  it("keeps the owner-approved labels and states the one admitted band", () => {
    expect(DEPEG_OPTIONS.map((option) => option.label)).toEqual([
      "Zero tolerance",
      "Within 1%",
      "Moderate",
    ]);
  });
});

describe("isHardReloadableRouteError", () => {
  it("detects stale chunk and dynamic import failures", () => {
    expect(isHardReloadableRouteError(new Error("Loading chunk 123 failed"))).toBe(true);
    expect(isHardReloadableRouteError(new Error("Failed to fetch dynamically imported module"))).toBe(true);
    expect(isHardReloadableRouteError(new Error("Importing a module script failed"))).toBe(true);
  });

  it("ignores ordinary runtime errors", () => {
    expect(isHardReloadableRouteError(new Error("Cannot read properties of undefined"))).toBe(false);
    expect(isHardReloadableRouteError(new Error("Something else broke"))).toBe(false);
    expect(isHardReloadableRouteError("Loading chunk 123 failed")).toBe(false);
  });
});

describe("toTimestampMs", () => {
  it("keeps the 10^10 unit boundary and accepts signed/decimal numeric text", () => {
    expect(toTimestampMs(9_999_999_999)).toBe(9_999_999_999_000);
    expect(toTimestampMs(10_000_000_000)).toBe(10_000_000_000);
    expect(toTimestampMs("-1.5")).toBe(-1_500);
    expect(toTimestampMs("+1700000000")).toBe(1_700_000_000_000);
  });

  it("parses ISO date strings", () => {
    expect(toTimestampMs("2023-11-14T22:13:20.000Z")).toBe(1_700_000_000_000);
  });

  it("returns NaN for unparseable values", () => {
    expect(toTimestampMs("not-a-date")).toBeNaN();
    expect(toTimestampMs(null)).toBeNaN();
    expect(toTimestampMs(undefined)).toBeNaN();
    expect(toTimestampMs("")).toBeNaN();
  });
});

describe("Picker → Screener URL contract", () => {
  it("decodes every emitted field through the real schema and preserves the exact shortlist", () => {
    const coinIds = ["usdc-circle", "dai-makerdao"];
    const { url } = buildScreenerUrl(
      makeInput({
        profile: "trading",
        depegTolerance: "zero",
        exitSpeed: "1h",
        custodyOk: "onchain-only",
      }),
      "/screener/",
      coinIds,
    );
    const params = new URL(url, "https://pharos.watch").searchParams;

    for (const key of params.keys()) {
      expect(SCREENER_URL_SCHEMA).toHaveProperty(key);
    }

    const decoded = decodeState(params, SCREENER_URL_SCHEMA);
    expect(decoded.coins).toEqual(coinIds);
    expect(decoded.pegScoreMin).toBe(85);
    expect(decoded.liquidityScoreMin).toBe(65);
    expect(decoded.custodyModels).toEqual(["onchain"]);
    expect(decoded.supplyMin).toBe(5_000_000);
  });

  it.each(["treasury", "yield", "trading"] as const)("labels every %s Picker-only gate instead of printing its key", (profile) => {
    const chips = buildScreenerHandoff(mockSelectorOutput({ profile })).filterChips.filter((chip) => chip.label === "Picker-only");
    expect(chips.map((chip) => chip.value)).toContain("Critical or paused notice gate");
    // A raw reason key has no space.
    expect(chips.filter((chip) => !chip.value.includes(" "))).toEqual([]);
  });

});
