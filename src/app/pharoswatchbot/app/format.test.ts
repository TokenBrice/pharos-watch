import { describe, it, expect } from "vitest";
import { PAUSE_SENTINEL_TS } from "@shared/lib/telegram-delivery-policy";
import {
  coinCoverage,
  displayCoinName,
  familyCoverage,
  formatAgo,
  formatClock,
  formatCoinLiveHeaderLine,
  formatOffPegRowValue,
  formatPresetSummaryLine,
  formatQuietHoursRange,
  formatSnoozeUntil,
  formatTimeZoneCity,
  hasAnyCoverage,
  isQuietHoursActiveNow,
} from "./format";
import { coinSummary, sortCoinsByRank } from "./components/HomeScreen";
import { largestBaseCoins, searchCatalog } from "./components/AddCoinsScreen";
import { coveringPreset } from "./components/GroupScreens";
import { makeMiniAppState, makeSubscribedCoin as makeCoin } from "@shared/test-utils/telegram-mini-app-state";
import type { CatalogCoin, FollowedPreset, TelegramMiniAppState } from "./types";
import { normalizeTelegramTheme, telegramThemeContrastRatio } from "./telegram-theme";

type GlobalAlerts = TelegramMiniAppState["subscriber"]["globalAlerts"];

const NO_GLOBAL: GlobalAlerts = { dews: false, depeg: false, safety: false, launch: false, reserve: false, freeze: false, depegStepBps: null };

function makePreset(alertTypes: Partial<FollowedPreset["alertTypes"]>, memberIds: string[] | null = ["usdc-circle"]): FollowedPreset {
  return {
    id: "usd-top25",
    label: "USD Top 25",
    alertTypes: { dews: false, depeg: false, safety: false, ...alertTypes },
    depegStepBps: null,
    memberIds,
  };
}

describe("familyCoverage", () => {
  it("reports this coin's own enabled family as on, winning over inherited sources", () => {
    expect(familyCoverage("usdc-circle", makeCoin({ dews: true }), "dews", { ...NO_GLOBAL, dews: true }, [makePreset({ dews: true })])).toEqual({ kind: "on" });
  });

  it("names the group a coin currently belongs to, preferring it over All stablecoins", () => {
    expect(familyCoverage("usdc-circle", null, "depeg", { ...NO_GLOBAL, depeg: true }, [makePreset({ depeg: true })]))
      .toEqual({ kind: "via", source: "USD Top 25" });
    expect(familyCoverage("usdt-tether", null, "depeg", { ...NO_GLOBAL, depeg: true }, [makePreset({ depeg: true })]))
      .toEqual({ kind: "via", source: "All stablecoins" });
  });

  it("does not claim group coverage for a non-member", () => {
    expect(familyCoverage("usdt-tether", null, "depeg", NO_GLOBAL, [makePreset({ depeg: true })])).toEqual({ kind: "off" });
  });

  it("distinguishes an explicit mute from an unmarked off flag", () => {
    const preset = [makePreset({ depeg: true })];
    expect(familyCoverage("usdc-circle", makeCoin({}, { depeg: true }), "depeg", NO_GLOBAL, preset)).toEqual({ kind: "muted", source: "USD Top 25" });
    expect(familyCoverage("usdc-circle", makeCoin({}, { depeg: true }), "depeg", { ...NO_GLOBAL, depeg: true }, [])).toEqual({ kind: "muted", source: "All stablecoins" });
    expect(familyCoverage("usdc-circle", makeCoin({}), "depeg", NO_GLOBAL, preset)).toEqual({ kind: "via", source: "USD Top 25" });
    // A mute with nothing to suppress is simply off.
    expect(familyCoverage("usdc-circle", makeCoin({}, { safety: true }), "safety", NO_GLOBAL, preset)).toEqual({ kind: "off" });
  });

  it("reports unknown, never off or on, when group membership could not be read", () => {
    expect(familyCoverage("usdc-circle", null, "dews", NO_GLOBAL, [makePreset({ dews: true }, null)])).toEqual({ kind: "unknown", source: "USD Top 25" });
    expect(familyCoverage("usdc-circle", null, "dews", { ...NO_GLOBAL, dews: true }, [makePreset({ dews: true }, null)]))
      .toEqual({ kind: "via", source: "All stablecoins" });
    // A per-coin mute over unreadable membership stays unknown: it can't claim to suppress anything.
    expect(familyCoverage("usdc-circle", makeCoin({}, { dews: true }), "dews", NO_GLOBAL, [makePreset({ dews: true }, null)]))
      .toEqual({ kind: "unknown", source: "USD Top 25" });
  });

  it("never inherits reserve or freeze from groups", () => {
    const preset = [makePreset({ dews: true })];
    expect(familyCoverage("usdc-circle", null, "reserve", NO_GLOBAL, preset)).toEqual({ kind: "off" });
    expect(familyCoverage("usdc-circle", null, "freeze", { ...NO_GLOBAL, freeze: true }, preset)).toEqual({ kind: "via", source: "All stablecoins" });
  });

  it("covers only live families in coinCoverage", () => {
    const coverage = coinCoverage("usdc-circle", makeCoin({ launch: true }), makeMiniAppState({ subscriber: { globalAlerts: NO_GLOBAL } }));
    expect(Object.keys(coverage)).not.toContain("launch");
  });
});

describe("hasAnyCoverage", () => {
  it("ignores retained subscriber rows with nothing enabled", () => {
    expect(hasAnyCoverage(makeMiniAppState({ subscriber: { globalAlerts: NO_GLOBAL }, subscriptions: [] }))).toBe(false);
    expect(hasAnyCoverage(makeMiniAppState({ subscriber: { exists: false } }))).toBe(false);
    expect(hasAnyCoverage(makeMiniAppState({ subscriber: { globalAlerts: NO_GLOBAL }, subscriptions: [], presets: [makePreset({ dews: true })] }))).toBe(true);
  });
});

describe("coinSummary", () => {
  const state = makeMiniAppState({ subscriber: { globalAlerts: NO_GLOBAL }, presets: [makePreset({ dews: true, depeg: true })] });

  it("summarizes active, inherited and off families", () => {
    expect(coinSummary(makeCoin({ dews: true, safety: true }), state)).toBe("DEWS · Depeg · Safety");
    expect(coinSummary(makeCoin({ launch: true }), state)).toBe("DEWS · Depeg via USD Top 25");
    expect(coinSummary(makeCoin({ dews: true }, { depeg: true }), state)).toBe("DEWS · Depeg off");
    expect(coinSummary({ ...makeCoin({}), stablecoinId: "usdt-tether" }, state)).toBe("No alerts");
  });

  it("names families whose preset membership can't be read instead of saying No alerts", () => {
    const unknownState = makeMiniAppState({ subscriber: { globalAlerts: NO_GLOBAL }, presets: [makePreset({ dews: true, depeg: true }, null)] });
    expect(coinSummary(makeCoin({}), unknownState)).toBe("DEWS · Depeg can't be checked");
    expect(coinSummary(makeCoin({ safety: true }, { dews: true }), unknownState)).toBe("Safety · DEWS · Depeg can't be checked");
  });
});

describe("ranking", () => {
  const coin = (stablecoinId: string, symbol: string, name: string, rank?: number): CatalogCoin => ({ stablecoinId, symbol, name, peg: "USD", ...(rank ? { rank } : {}) });
  const catalog = [coin("usd0-usual", "USD0", "Usual USD", 70), coin("usdc-circle", "USDC", "USD Coin", 6), coin("usdt-tether", "USDT", "Tether", 1), coin("ausd", "AUSD", "Agora USD", 90)];

  it("ranks exact symbol, then prefix, then name/substring matches, ties by market cap", () => {
    expect(searchCatalog(catalog, "usd").map((entry) => entry.symbol)).toEqual(["USDT", "USDC", "USD0", "AUSD"]);
    expect(searchCatalog(catalog, "USDC").map((entry) => entry.symbol)).toEqual(["USDC"]);
    expect(searchCatalog(catalog, " ")).toEqual([]);
  });

  it("leads the default list with base stablecoins while search still finds variants", () => {
    const withVariants = [
      { ...coin("usdt-tether", "USDT", "Tether", 1), variant: false },
      { ...coin("susdt-spark", "spUSDT", "Spark Savings USDT", 2), variant: true },
      { ...coin("usdy-ondo", "USDY", "Ondo USDY", 4), variant: false, yieldBearing: true },
      { ...coin("usdc-circle", "USDC", "USD Coin", 6), variant: false },
    ];
    expect(largestBaseCoins(withVariants, new Set(["usdc-circle"])).map((entry) => entry.symbol)).toEqual(["USDT", "USDY"]);
    expect(searchCatalog(withVariants, "spusdt").map((entry) => entry.symbol)).toEqual(["spUSDT"]);
  });

  it("sorts followed coins by rank with unranked coins last", () => {
    const rankById = new Map([["usdt-tether", 1], ["usdc-circle", 6]]);
    expect(sortCoinsByRank([
      { stablecoinId: "zzz", symbol: "ZZZ" },
      { stablecoinId: "usdc-circle", symbol: "USDC" },
      { stablecoinId: "usdt-tether", symbol: "USDT" },
    ], rankById).map((entry) => entry.symbol)).toEqual(["USDT", "USDC", "ZZZ"]);
  });
  it("matches peg codes, NAV peg labels, case-insensitive names, and market-cap supersets", () => {
    const eurAndNav: CatalogCoin[] = [
      { stablecoinId: "eurc-circle", symbol: "EURC", name: "EURC", peg: "EUR", rank: 20 },
      { stablecoinId: "susde-ethena", symbol: "sUSDe", name: "Ethena Staked USDe", peg: "USD", pegLabel: "USDe NAV", rank: 27, variant: true },
    ];
    expect(searchCatalog(eurAndNav, "eur").map((entry) => entry.symbol)).toEqual(["EURC"]);
    expect(searchCatalog(eurAndNav, "nav").map((entry) => entry.symbol)).toEqual(["sUSDe"]);
    expect(displayCoinName("DAI", "Dai")).toBeNull();
    expect(displayCoinName("USDC", "USD Coin")).toBe("USD Coin");
    expect(coveringPreset("mcap-ge-1b", [{ ...makePreset({ dews: true }), id: "mcap-ge-100m", label: "Over $100M" }])?.id).toBe("mcap-ge-100m");
  });
});

describe("time formatting", () => {
  const now = Date.UTC(2026, 9, 21, 10, 0) / 1000;

  it("formats clocks in the user's timezone and adds the weekday on other days", () => {
    expect(formatClock(now + 3600, "Europe/Paris", now)).toBe("13:00");
    expect(formatClock(now + 3600, "America/New_York", now)).toBe("07:00");
    expect(formatClock(now + 2 * 86_400, "UTC", now)).toBe("Fri 10:00");
  });

  it("labels snooze and pause, relative ages, ASCII quiet-hour ranges, active quiet window, and city names", () => {
    expect(formatSnoozeUntil(now + 3600, "UTC", now)).toBe("Snoozed until 11:00");
    expect(formatSnoozeUntil(PAUSE_SENTINEL_TS, "UTC", now)).toBe("Paused until you resume");
    expect(formatQuietHoursRange(22, 7)).toBe("22:00-07:00");
    expect(isQuietHoursActiveNow({ enabled: true, startHourUtc: 22, endHourUtc: 7, timezone: "UTC" }, now)).toBe(false);
    expect(isQuietHoursActiveNow({ enabled: true, startHourUtc: 22, endHourUtc: 7, timezone: "UTC" }, Date.UTC(2026, 9, 21, 23, 0) / 1000)).toBe(true);
    expect(formatAgo(null, now)).toBe("Not yet");
    expect(formatAgo(now - 3 * 3600, now)).toBe("3 h ago");
    expect(formatAgo(now - 86_400, now)).toBe("Yesterday");
    expect(formatTimeZoneCity("America/Los_Angeles")).toBe("Los Angeles");
    expect(formatTimeZoneCity(null)).toBe("UTC");
  });
});

describe("live risk context formatting", () => {
  const ok = { status: "ok", source: "s", assessedAt: 1_800_000_000, observedAt: 1_800_000_000, generation: "g", budgetSec: 1200 } as const;
  const unavail = { status: "unavailable", source: "s", assessedAt: 1_800_000_000, observedAt: null, generation: null, budgetSec: 1200, reason: "missing" } as const;
  const stale = { status: "stale", source: "s", assessedAt: 1_800_000_000, observedAt: 1_799_000_000, generation: "g", budgetSec: 1200, reason: "v9-publication-held" } as const;

  it("formats off-peg values, coin live headers across healthy/degraded/held lanes, and preset summaries", () => {
    const depeg = {
      stablecoinId: "usdc-circle", direction: "below" as const, peakDeviationBps: -150, currentDeviationBps: -130,
      priceUsd: 0.9871, pegReference: 1, startedAt: 1_799_999_000,
    };
    expect(formatOffPegRowValue(depeg)).toBe("$0.9871 · 1.3% below");
    expect(formatOffPegRowValue({ ...depeg, currentDeviationBps: 45, currentDirection: "above", priceUsd: 1.0045 })).toBe("$1.0045 · 0.5% above");
    expect(formatOffPegRowValue({ ...depeg, currentDeviationBps: 45, priceUsd: 1.0045 })).toBe("$1.0045 · 0.5% above");
    expect(formatOffPegRowValue({ ...depeg, currentDeviationBps: 0, currentDirection: null, priceUsd: 1.0 })).toBe("$1.0000 · 0.0%");
    expect(formatOffPegRowValue({ ...depeg, currentDeviationBps: -129, currentDirection: "below", peerRelative: true })).toBe("$0.9871 · 1.3% below");
    expect(formatOffPegRowValue({ ...depeg, currentDeviationBps: -129, currentDirection: "below", currentPeerRelative: true })).toBe("$0.9871 · 1.3% below (vs peers)");
    expect(formatOffPegRowValue({ ...depeg, currentDeviationBps: null, peerRelative: true })).toBe("$0.9871 · 1.5% below (peak, vs peers)");

    const fullSignal = {
      price: { provenance: ok, priceUsd: 0.9998 },
      dews: { provenance: ok, band: "CALM" as const, score: 12 },
      safety: { provenance: ok, ratingStatus: "rated" as const, grade: "A-", score: 86, held: false, methodologyVersion: "9.0", publicationId: "p1" },
    };
    const emptySignal = {
      price: { provenance: unavail, priceUsd: null },
      dews: { provenance: unavail, band: null, score: null },
      safety: { provenance: unavail, ratingStatus: null, grade: null, score: null, held: false, methodologyVersion: null, publicationId: null },
    };
    expect(formatCoinLiveHeaderLine({ status: "idle", signal: null, depeg: null, depegProvenance: null })).toBeNull();
    expect(formatCoinLiveHeaderLine({ status: "ok", signal: fullSignal, depeg: null, depegProvenance: ok }))
      .toBe("$0.9998 · On peg · DEWS Calm 12 · Safety A-");
    expect(formatCoinLiveHeaderLine({ status: "ok", signal: { ...fullSignal, price: { provenance: ok, priceUsd: 0.9871 } }, depeg, depegProvenance: ok }))
      .toBe("$0.9871 · 1.3% below peg · DEWS Calm 12 · Safety A-");
    expect(formatCoinLiveHeaderLine({
      status: "ok",
      signal: { ...fullSignal, pegStatus: "off-peg", price: { provenance: ok, priceUsd: 1.0045 } },
      depeg: { ...depeg, currentDeviationBps: 45, currentDirection: "above", priceUsd: 1.0045 },
      depegProvenance: ok,
    })).toBe("$1.0045 · 0.5% above peg · DEWS Calm 12 · Safety A-");
    expect(formatCoinLiveHeaderLine({
      status: "ok",
      signal: { ...fullSignal, pegStatus: "not-monitored", price: { provenance: ok, priceUsd: 1.17 } },
      depeg: null,
      depegProvenance: ok,
    })).toBe("$1.1700 · DEWS Calm 12 · Safety A-");
    expect(formatCoinLiveHeaderLine(
      { status: "ok", signal: { ...fullSignal, price: { provenance: ok, priceUsd: 1.17 } }, depeg: null, depegProvenance: ok },
      { pegLabel: "USDe NAV" },
    )).toBe("$1.1700 · DEWS Calm 12 · Safety A-");
    expect(formatCoinLiveHeaderLine(
      { status: "ok", signal: emptySignal, depeg: null, depegProvenance: ok },
      { status: "pre-launch" },
    )).toBe("Live data unavailable.");
    expect(formatCoinLiveHeaderLine({
      status: "ok",
      signal: { ...emptySignal, dews: fullSignal.dews },
      depeg: null,
      depegProvenance: ok,
    })).toBe("Price — · Peg — · DEWS Calm 12 · Safety —");
    expect(formatCoinLiveHeaderLine({
      status: "ok",
      signal: { ...fullSignal, safety: { ...fullSignal.safety, partialEvidence: true } },
      depeg: null,
      depegProvenance: ok,
    })).toBe("$0.9998 · On peg · DEWS Calm 12 · Safety A- (partial)");
    expect(formatCoinLiveHeaderLine({
      status: "ok",
      signal: {
        ...fullSignal,
        dews: { provenance: unavail, band: null, score: null },
        safety: { provenance: stale, ratingStatus: "rated", grade: "A-", score: 86, held: true, methodologyVersion: "9.0", publicationId: "p1" },
      },
      depeg: null,
      depegProvenance: ok,
    })).toBe("$0.9998 · On peg · DEWS — · Safety Held");
    expect(formatCoinLiveHeaderLine({
      status: "ok",
      signal: { ...emptySignal, safety: { ...emptySignal.safety, held: true } },
      depeg: null,
      depegProvenance: unavail,
    })).toBe("Live data unavailable.");
    expect(formatCoinLiveHeaderLine({ status: "ok", signal: emptySignal, depeg: null, depegProvenance: unavail }))
      .toBe("Live data unavailable.");

    expect(formatPresetSummaryLine({ id: "usd-top25", memberCount: 25, topSymbols: ["USDT", "USDC", "USDS"] }))
      .toBe("25 coins: USDT, USDC, USDS and 22 more");
    expect(formatPresetSummaryLine({ id: "gold-top5", memberCount: 3, topSymbols: ["PAXG", "XAUT", "KAU"] }))
      .toBe("3 coins: PAXG, XAUT, KAU");
  });
});

function expectContrast(first: string, second: string, minimum: number): void {
  expect(telegramThemeContrastRatio(first, second)).toBeGreaterThanOrEqual(minimum);
}

function expectAccessibleTheme(theme: NonNullable<ReturnType<typeof normalizeTelegramTheme>>): void {
  const surfaces = [
    theme.background,
    theme.secondaryBackground,
    theme.sectionBackground,
    theme.controlBackground,
  ];
  for (const surface of surfaces) {
    expectContrast(theme.text, surface, 4.5);
    expectContrast(theme.hint, surface, 4.5);
    expectContrast(theme.subtitleText, surface, 4.5);
    expectContrast(theme.accentText, surface, 4.5);
    expectContrast(theme.link, surface, 4.5);
    expectContrast(theme.destructiveText, surface, 4.5);
    expectContrast(theme.button, surface, 3);
    expectContrast(theme.border, surface, 3);
    expectContrast(theme.focusRing, surface, 3);
  }
  expectContrast(theme.buttonText, theme.button, 3);
  expectContrast(theme.sectionHeaderText, theme.secondaryBackground, 4.5);
  expectContrast(theme.sectionHeaderText, theme.sectionBackground, 4.5);
  expectContrast(theme.background, theme.snackbarBackground, 4.5);
  expectContrast(theme.snackbarAction, theme.snackbarBackground, 4.5);
  expectContrast(theme.snackbarRing, theme.snackbarBackground, 3);
  expectContrast(theme.switchOffBackground, theme.sectionBackground, 3);
  expectContrast(theme.buttonMuted, theme.background, 3);
  expectContrast(theme.buttonMuted, theme.secondaryBackground, 3);
  expectContrast(theme.buttonMutedText, theme.buttonMuted, 4.5);
}

describe("normalizeTelegramTheme", () => {
  it("repairs hostile low-contrast light theme parameters", () => {
    const theme = normalizeTelegramTheme(
      {
        bg_color: "#ffffff",
        text_color: "#fefefe",
        secondary_bg_color: "#fdfdfd",
        section_bg_color: "#fcfcfc",
        hint_color: "#fafafa",
        subtitle_text_color: "#fbfbfb",
        button_color: "#fefefe",
        button_text_color: "#ffffff",
        link_color: "#f8f8f8",
        accent_text_color: "#f7f7f7",
        section_header_text_color: "#f6f6f6",
        destructive_text_color: "#f5f5f5",
      },
      "light",
    );

    expect(theme).not.toBeNull();
    expectAccessibleTheme(theme!);
    expect(theme?.button).not.toBe("#fefefe");
    expect(theme?.buttonText).not.toBe("#ffffff");
    expectContrast(theme!.buttonText, theme!.button, 4.5);
  });

  it("keeps the host MainButton label colour on an unmodified native button", () => {
    const theme = normalizeTelegramTheme(
      { bg_color: "#ffffff", text_color: "#000000", button_color: "#007aff", button_text_color: "#ffffff" },
      "light",
    );

    expect(theme?.button).toBe("#007aff");
    expect(theme?.buttonText).toBe("#ffffff");
  });

  it("repairs hostile low-contrast dark theme parameters", () => {
    const theme = normalizeTelegramTheme(
      {
        bg_color: "#050505",
        text_color: "#080808",
        secondary_bg_color: "#090909",
        section_bg_color: "#0a0a0a",
        hint_color: "#101010",
        subtitle_text_color: "#111111",
        button_color: "#0b0b0b",
        button_text_color: "#000000",
        link_color: "#121212",
        accent_text_color: "#131313",
        destructive_text_color: "#141414",
      },
      "dark",
    );

    expect(theme).not.toBeNull();
    expectAccessibleTheme(theme!);
  });

  it("repairs snackbar action, ring and switch-off contrast on dark and monochrome themes", () => {
    for (const [scheme, params] of [
      ["dark", { bg_color: "#17212b", text_color: "#f5f5f5", secondary_bg_color: "#0e1621", section_bg_color: "#17212b", button_color: "#5288c1", button_text_color: "#ffffff", section_header_text_color: "#6ab3f3" }],
      ["light", { bg_color: "#ffffff", text_color: "#111111", secondary_bg_color: "#f4f4f5", section_bg_color: "#ffffff", button_color: "#111111", button_text_color: "#ffffff" }],
    ] as const) {
      const theme = normalizeTelegramTheme(params, scheme);
      expect(theme).not.toBeNull();
      expectAccessibleTheme(theme!);
    }
  });

  it("leaves the CSS fallback theme authoritative without a valid theme anchor", () => {
    expect(normalizeTelegramTheme(undefined, "dark")).toBeNull();
    expect(normalizeTelegramTheme({ button_color: "not-a-color" }, "light")).toBeNull();
  });

  it("calculates WCAG contrast ratios for validated hex colors", () => {
    expect(telegramThemeContrastRatio("#000000", "#ffffff")).toBe(21);
    expect(telegramThemeContrastRatio("invalid", "#ffffff")).toBeNull();
  });
});
