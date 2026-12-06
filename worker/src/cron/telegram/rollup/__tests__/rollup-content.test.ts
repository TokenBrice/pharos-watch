import { afterEach, describe, expect, it, vi } from "vitest";
import { TELEGRAM_ALERT_POLICY } from "@shared/lib/telegram-delivery-policy";
import type { StoredTelegramChange } from "../change-log";
import {
  computeNetRollupChanges,
  formatRollupMessage,
  isMaterialGlobalSafetyChange,
  rollupDueLocalDate,
  type RollupChatSchedule,
} from "../rollup-content";
import {
  isQuietHoursActive,
  isValidIanaTimezone,
  resetQuietHoursFallbackTelemetryForTests,
} from "../../../../telegram/common/quiet-hours";

const at = (iso: string) => Date.parse(iso) / 1000;
const schedule = (extra: Partial<RollupChatSchedule> = {}): RollupChatSchedule => ({
  timezone: null, quietHoursEnabled: false, quietHoursStart: null, quietHoursEnd: null, lastRollupLocalDate: null, ...extra,
});

let nextId = 1;
function safety(coin: string, from: string, to: string, observedAt = 100): StoredTelegramChange {
  return { id: nextId++, kind: "safety", stablecoinId: coin, sourceKey: `s${nextId}`, observedAt, payload: { symbol: coin.toUpperCase(), from, to, fromScore: null, toScore: null } };
}
function dews(coin: string, from: string, to: string, score = 40): StoredTelegramChange {
  return { id: nextId++, kind: "dews", stablecoinId: coin, sourceKey: `d${nextId}`, observedAt: 100, payload: { symbol: coin.toUpperCase(), from, to, score } };
}
function freeze(
  coin: string,
  amount: number | null,
  eventType: "blacklist" | "unblacklist" | "destroy" = "blacklist",
): StoredTelegramChange {
  return {
    id: nextId++, kind: "freeze", stablecoinId: coin, sourceKey: `f${nextId}`, observedAt: 100,
    payload: { symbol: coin.toUpperCase(), eventType, chainName: "Ethereum", amountUsdAtEvent: amount, tapeEventId: `t${nextId}` },
  };
}

describe("rollupDueLocalDate", () => {
  it("is due from 09:00 UTC when no timezone is set, once per date", () => {
    expect(rollupDueLocalDate(schedule(), at("2026-10-21T08:59:00Z"))).toBeNull();
    expect(rollupDueLocalDate(schedule(), at("2026-10-21T09:00:00Z"))).toBe("2026-10-21");
    expect(rollupDueLocalDate(schedule(), at("2026-10-21T17:00:00Z"))).toBe("2026-10-21");
    expect(rollupDueLocalDate(schedule({ lastRollupLocalDate: "2026-10-21" }), at("2026-10-21T17:00:00Z"))).toBeNull();
    expect(rollupDueLocalDate(schedule({ lastRollupLocalDate: "2026-10-21" }), at("2026-10-22T09:00:00Z"))).toBe("2026-10-22");
  });

  it("follows the chat timezone across daylight-saving changes", () => {
    const ny = schedule({ timezone: "America/New_York" });
    // Summer (EDT, UTC-4): 09:00 local is 13:00 UTC.
    expect(rollupDueLocalDate(ny, at("2026-07-01T12:59:00Z"))).toBeNull();
    expect(rollupDueLocalDate(ny, at("2026-07-01T13:00:00Z"))).toBe("2026-07-01");
    // Winter (EST, UTC-5): 09:00 local is 14:00 UTC.
    expect(rollupDueLocalDate(ny, at("2026-12-01T13:30:00Z"))).toBeNull();
    expect(rollupDueLocalDate(ny, at("2026-12-01T14:00:00Z"))).toBe("2026-12-01");
    // Spring-forward day (2026-03-08): 09:00 EDT is 13:00 UTC.
    expect(rollupDueLocalDate(ny, at("2026-03-08T12:59:00Z"))).toBeNull();
    expect(rollupDueLocalDate(ny, at("2026-03-08T13:00:00Z"))).toBe("2026-03-08");
    // Fall-back day (2026-11-01): 09:00 EST is 14:00 UTC.
    expect(rollupDueLocalDate(ny, at("2026-11-01T13:59:00Z"))).toBeNull();
    expect(rollupDueLocalDate(ny, at("2026-11-01T14:00:00Z"))).toBe("2026-11-01");
    // Local date, not UTC date: 01:00 UTC on Oct 22 is still Oct 21 in New York.
    expect(rollupDueLocalDate(ny, at("2026-10-22T01:00:00Z"))).toBe("2026-10-21");
  });

  it("handles half-hour zones and falls back to UTC for an unknown zone", () => {
    expect(rollupDueLocalDate(schedule({ timezone: "Asia/Kolkata" }), at("2026-10-21T03:29:00Z"))).toBeNull();
    expect(rollupDueLocalDate(schedule({ timezone: "Asia/Kolkata" }), at("2026-10-21T03:30:00Z"))).toBe("2026-10-21");
    expect(rollupDueLocalDate(schedule({ timezone: "Mars/Olympus" }), at("2026-10-21T09:00:00Z"))).toBe("2026-10-21");
    // Quiet hours use the same validated (UTC) zone as the due hour.
    const quietUnknown = schedule({ timezone: "Mars/Olympus", quietHoursEnabled: true, quietHoursStart: 8, quietHoursEnd: 10 });
    expect(rollupDueLocalDate(quietUnknown, at("2026-10-21T09:30:00Z"))).toBeNull();
    expect(rollupDueLocalDate(quietUnknown, at("2026-10-21T10:00:00Z"))).toBe("2026-10-21");
  });

  it("defers to the end of quiet hours instead of sending inside them", () => {
    const quiet = schedule({ timezone: "Europe/Paris", quietHoursEnabled: true, quietHoursStart: 22, quietHoursEnd: 10 });
    // 09:00 Paris (CEST, UTC+2) is quiet; 10:00 is the first due instant.
    expect(rollupDueLocalDate(quiet, at("2026-07-01T07:00:00Z"))).toBeNull();
    expect(rollupDueLocalDate(quiet, at("2026-07-01T08:00:00Z"))).toBe("2026-07-01");
  });
});

describe("computeNetRollupChanges", () => {
  it("cancels flaps that end where they started", () => {
    expect(computeNetRollupChanges([
      safety("usdx", "B", "C"), safety("usdx", "C", "B"),
      dews("usdy", "WARNING", "WATCH"), dews("usdy", "WATCH", "WARNING"),
    ])).toEqual([]);
  });

  it("nets a chain of moves to its first and last state", () => {
    expect(computeNetRollupChanges([safety("usdx", "B", "B-"), safety("usdx", "B-", "C+"), safety("usdx", "C+", "C")]))
      .toEqual([{ kind: "safety", stablecoinId: "usdx", symbol: "USDX", from: "B", to: "C", fromScore: null, toScore: null }]);
  });

  it("counts freezes by eventType with known and unpriced amounts, and ignores overflow rows", () => {
    expect(computeNetRollupChanges([
      freeze("usdc", 1_000, "blacklist"),
      freeze("usdc", null, "unblacklist"),
      freeze("usdc", 2_500, "blacklist"),
      { id: 99, kind: "overflow", chatId: "1", sourceKey: "o", observedAt: 100, payload: { families: ["safety"], coinIds: [] } },
    ])).toEqual([{
      kind: "freeze", stablecoinId: "usdc", symbol: "USDC",
      count: 3, blacklistCount: 2, unblacklistCount: 1, destroyCount: 0,
      knownUsd: 3_500, knownCount: 2, unpriced: 1,
    }]);
  });
});

describe("formatRollupMessage", () => {
  it("is null when there is nothing to report", () => {
    expect(formatRollupMessage({ changes: [], overflowCount: 0 })).toBeNull();
  });

  it("leads with the worst change, renders inline coin links, score deltas, DEWS glyphs, split freeze types, overflow details and tailored footers", () => {
    const message = formatRollupMessage({
      changes: computeNetRollupChanges([
        safety("up", "C", "B"),
        {
          id: 900, kind: "safety", stablecoinId: "x<y", sourceKey: "s900", observedAt: 100,
          payload: { symbol: "X<Y", from: "B", to: "B-", fromScore: 74, toScore: 71 },
        },
        dews("calm", "WARNING", "ALERT", 61),
        freeze("usdc", 7_000, "blacklist"),
        freeze("usdc", 5_000, "unblacklist"),
        freeze("usdt", 4_000, "unblacklist"),
      ]),
      overflowCount: 3,
      overflowCoinSymbols: ["USDT", "USDe"],
      overflowFamilies: ["dews", "freeze"],
      timezone: "America/New_York",
      privateChat: true,
    })!;
    expect(message.split("\n")[0]).toBe("<b>Daily changes</b>: 5 changes on your coins, led by X&lt;Y Safety grade downgraded B → B-, 74 → 71");
    expect(message).toContain('<b>Safety grades</b>\n<a href="https://pharos.watch/stablecoin/x%3Cy"><b>X&lt;Y</b></a> Safety grade downgraded B → B-, 74 → 71\n<a href="https://pharos.watch/stablecoin/up"><b>UP</b></a> Safety grade raised C → B');
    expect(message).toContain('\u{1F7E1} <a href="https://pharos.watch/stablecoin/calm"><b>CALM</b></a> stress eased to ALERT (61/100, was WARNING)');
    expect(message).toContain('<a href="https://pharos.watch/stablecoin/usdc"><b>USDC</b></a> 1 freeze, 1 unfreeze · $12,000 known');
    expect(message).toContain('<a href="https://pharos.watch/stablecoin/usdt"><b>USDT</b></a> 1 unfreeze · $4,000 known');
    expect(message).not.toContain("freeze event");
    expect(message).toContain(`+ 3 alerts held back by the ${TELEGRAM_ALERT_POLICY.chatCap.maxRealtimeMessages}/day live limit (USDT, USDe · DEWS, freezes)`);
    expect(message).toContain("<i>Daily summary at 09:00 America/New_York for non-live and cap-held moves</i>");

    const groupMsg = formatRollupMessage({ changes: [], overflowCount: 1, privateChat: false })!;
    expect(groupMsg).toContain("<i>Daily summary at 09:00 UTC for non-live and cap-held moves · /settings@PharosWatchBot</i>");
  });

  it("reports cap overflow alone, and folds lines past the list limit into N more changes", () => {
    expect(formatRollupMessage({ changes: [], overflowCount: 1 })!.split("\n")[0]).toBe("<b>Daily changes</b>: 1 alert held back");
    const many = Array.from({ length: TELEGRAM_ALERT_POLICY.rollup.maxListedChanges + 3 }, (_, index) => safety(`c${index}`, "B", "C"));
    expect(formatRollupMessage({ changes: computeNetRollupChanges(many), overflowCount: 0 })).toContain("+ 3 more changes on pharos.watch");
  });
});

describe("isMaterialGlobalSafetyChange", () => {
  const scored = (fromScore: number | null, toScore: number | null) =>
    ({ kind: "safety" as const, stablecoinId: "x", symbol: "X", from: "B", to: "B-", fromScore, toScore });
  it("needs the policy score change when both scores are known", () => {
    const drop = TELEGRAM_ALERT_POLICY.safety.globalMinScoreDrop;
    expect(isMaterialGlobalSafetyChange(scored(70, 70 - drop + 1))).toBe(false);
    expect(isMaterialGlobalSafetyChange(scored(70, 70 - drop))).toBe(true);
    expect(isMaterialGlobalSafetyChange(scored(60, 60 + drop))).toBe(true);
    expect(isMaterialGlobalSafetyChange(scored(null, 50))).toBe(true);
  });
});

const hour = (hourUtc: number) => hourUtc * 3600;

describe("isQuietHoursActive", () => {
  afterEach(() => {
    resetQuietHoursFallbackTelemetryForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("returns false when disabled or invalid", () => {
    expect(isQuietHoursActive(hour(12), false, 9, 17)).toBe(false);
    expect(isQuietHoursActive(hour(12), true, null, 17)).toBe(false);
    expect(isQuietHoursActive(hour(12), true, 9, null)).toBe(false);
    expect(isQuietHoursActive(hour(12), true, -1, 17)).toBe(false);
    expect(isQuietHoursActive(hour(12), true, 9, 24)).toBe(false);
    expect(isQuietHoursActive(hour(12), true, 9, 9)).toBe(false);
  });

  it("handles same-day quiet windows", () => {
    expect(isQuietHoursActive(hour(10), true, 9, 17)).toBe(true);
    expect(isQuietHoursActive(hour(9), true, 9, 17)).toBe(true);
    expect(isQuietHoursActive(hour(17), true, 9, 17)).toBe(false);
    expect(isQuietHoursActive(hour(8), true, 9, 17)).toBe(false);
  });

  it("handles quiet windows that wrap midnight", () => {
    expect(isQuietHoursActive(hour(23), true, 22, 6)).toBe(true);
    expect(isQuietHoursActive(hour(2), true, 22, 6)).toBe(true);
    expect(isQuietHoursActive(hour(6), true, 22, 6)).toBe(false);
    expect(isQuietHoursActive(hour(12), true, 22, 6)).toBe(false);
  });

  it("resolves the local hour in the provided IANA timezone", () => {
    // 2026-01-15 12:00:00 UTC. In Europe/Paris (UTC+1 in winter) the local
    // hour is 13; in America/Los_Angeles (UTC-8) it is 04.
    const noonUtcWinter = Date.UTC(2026, 0, 15, 12, 0, 0) / 1000;
    expect(isQuietHoursActive(noonUtcWinter, true, 13, 14, "Europe/Paris")).toBe(true);
    expect(isQuietHoursActive(noonUtcWinter, true, 4, 5, "America/Los_Angeles")).toBe(true);
    // Same instant, UTC interpretation only matches 12.
    expect(isQuietHoursActive(noonUtcWinter, true, 13, 14, null)).toBe(false);
    expect(isQuietHoursActive(noonUtcWinter, true, 12, 13, null)).toBe(true);
  });

  it("follows the spring-forward offset and both occurrences of the fall-back hour", () => {
    const active = (iso: string, start: number, end: number) =>
      isQuietHoursActive(Date.parse(iso) / 1000, true, start, end, "America/New_York");
    expect(active("2026-03-08T06:59:59Z", 3, 4)).toBe(false);
    expect(active("2026-03-08T07:00:00Z", 3, 4)).toBe(true);
    expect(active("2026-11-01T05:00:00Z", 1, 2)).toBe(true);
    expect(active("2026-11-01T06:00:00Z", 1, 2)).toBe(true);
    expect(active("2026-11-01T07:00:00Z", 1, 2)).toBe(false);
  });

  it("falls back to UTC when the timezone is rejected by ICU", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // 2026-01-15 12:00:00 UTC. Bogus zone -> falls back to UTC, so hour=12.
    const noonUtcWinter = Date.UTC(2026, 0, 15, 12, 0, 0) / 1000;
    expect(isQuietHoursActive(noonUtcWinter, true, 12, 13, "Mars/Olympus_Mons")).toBe(true);
    expect(isQuietHoursActive(noonUtcWinter, true, 13, 14, "Mars/Olympus_Mons")).toBe(false);
  });
});

describe("isValidIanaTimezone", () => {
  it("rejects empty, too-long, or unrecognized inputs", () => {
    expect(isValidIanaTimezone("")).toBe(false);
    expect(isValidIanaTimezone("not a zone")).toBe(false);
    expect(isValidIanaTimezone("Mars/Olympus_Mons")).toBe(false);
    expect(isValidIanaTimezone("a".repeat(65))).toBe(false);
  });
});
