import { describe, expect, it } from "vitest";
import {
  buildLaunchPathModel,
  buildLaunchVerdict,
  computeLaunchClock,
  describeLaunchWindow,
  describeTargetHistory,
  formatPhaseLabel,
  parseFuzzyRange,
  sortMilestonesNewestFirst,
} from "@/lib/pre-launch-dossier";
import { fuzzyDateRange } from "@shared/lib/classification/resolve-implementation-launch-date";
import { DRIFT_STATUS_LABEL } from "@shared/lib/classification/pre-launch";
import { TRACKED_META_BY_ID, PRE_LAUNCH_STABLECOINS } from "@shared/lib/stablecoins/registry";
import {
  DRIFT_STATUS_BADGE,
  dateScore,
  getDriftStatus,
  isWithinPostLaunchRetentionWindow,
  parseFuzzyDate,
  parseFuzzyDeadline,
  resolveDriftDisplay,
  selectPreLaunchClockView,
} from "../pre-launch";
import { buildPreLaunchQuickAnswers, firstOneLinerClause } from "@/lib/pre-launch-quick-answers";
import {
  buildLatestLaunchNews,
  buildLaunchedUntrackedRows,
  buildUpcomingCurrencyGroups,
  LATEST_LAUNCH_NEWS_LIMIT,
} from "@/lib/upcoming-static-content";

const iso = (date: Date | undefined) => date?.toISOString().slice(0, 10);
const at = (day: string) => Date.parse(`${day}T12:00:00Z`);

it("uses the inclusive range end for registry launch targets", () => {
  for (const coin of TRACKED_META_BY_ID.values()) {
    for (const raw of [coin.launchDate, coin.expectedLaunchDate]) {
      if (raw) expect(parseFuzzyDate(raw)?.toISOString().slice(0, 10)).toBe(fuzzyDateRange(raw)?.end);
    }
  }
});

describe("parseFuzzyRange", () => {
  it.each([
    ["2026-03-22", "2026-03-22", "2026-03-23", "day"],
    ["2026-10", "2026-10-01", "2026-11-01", "month"],
    ["2026-Q4", "2026-10-01", "2027-01-01", "quarter"],
    ["2027-H1", "2027-01-01", "2027-07-01", "half"],
    ["2026", "2026-01-01", "2027-01-01", "year"],
  ])("reads %s as a whole UTC window", (raw, start, end, precision) => {
    const range = parseFuzzyRange(raw);
    expect(iso(range?.start)).toBe(start);
    expect(iso(range?.end)).toBe(end);
    expect(range?.precision).toBe(precision);
  });

  it("rejects malformed dates instead of inventing one", () => {
    expect(parseFuzzyRange("2026-02-30")).toBeNull();
    expect(parseFuzzyRange("soon")).toBeNull();
  });
});

describe("computeLaunchClock", () => {
  const coin = { announcedDate: "2026-09-23", expectedLaunchDate: "2026-Q4" };

  it("counts down to, through and past the target window", () => {
    const before = computeLaunchClock(coin, at("2026-09-25"));
    expect(before).toMatchObject({ windowState: "before", windowDays: 6, drift: "on-track", daysSinceAnnounced: 2 });
    expect(describeLaunchWindow(before, "quarter")).toBe("Window opens in 6 d");

    const open = computeLaunchClock(coin, at("2026-12-30"));
    expect(open.windowState).toBe("open");
    expect(describeLaunchWindow(open, "quarter")).toBe("Window open · closes in 2 d");

    const passed = computeLaunchClock(coin, at("2027-01-11"));
    expect(passed).toMatchObject({ windowState: "passed", windowDays: 10, drift: "overdue" });
  });

  it("never invents a target, drift or age the registry does not carry", () => {
    const clock = computeLaunchClock({}, at("2026-10-19"));
    expect(clock).toEqual({
      windowState: null,
      windowDays: null,
      drift: null,
      daysSinceAnnounced: null,
      announcedIsApproximate: false,
    });
    expect(describeLaunchWindow(clock, null)).toBeNull();
  });

  it("reads a retired-only history through the shared no-current-target vocabulary", () => {
    const history = [{ date: "2026-Q2", setOn: "2026-03-22" }];
    expect(computeLaunchClock({ dateHistory: history }, at("2026-10-19")).drift).toBe("no-current-target");
    expect(computeLaunchClock({ dateHistory: history, expectedLaunchDate: "2027" }, at("2026-10-19")).drift).toBe("pushed-once");
  });

  it("marks an age counted from a month-precision announcement as approximate", () => {
    const clock = computeLaunchClock({ announcedDate: "2026-01" }, at("2026-01-31"));
    expect(clock.daysSinceAnnounced).toBe(30);
    expect(clock.announcedIsApproximate).toBe(true);
  });
});

describe("verdict and history", () => {
  it("builds the verdict from structured fields", () => {
    expect(
      buildLaunchVerdict({
        launchPhase: "testnet",
        expectedLaunchDate: "2027",
        dateHistory: [{ date: "2026-Q4", setOn: "2026-06-01" }, { date: "2026-H2", setOn: "2026-02-01" }],
        milestones: [{ date: "2026-01-05", type: "announcement", title: "A" }],
        announcedDate: "2025-12",
      }),
    ).toBe("Testnet phase, targeting 2027 after 2 target moves; 1 milestone logged since Dec 2025.");
    expect(buildLaunchVerdict({ dateHistory: [{ date: "2026-Q2", setOn: "2026-03-22" }] })).toBe(
      "No published phase, earlier target retired, none set; no activity logged yet.",
    );
    expect(buildLaunchVerdict({})).toBe("No published phase, no target date; no activity logged yet.");
    // A launched row reads its launch, never a stale target.
    expect(buildLaunchVerdict({ launchPhase: "launched", launchDate: "2026-10-15", expectedLaunchDate: "2026-Q3" })).toBe(
      "Launched Oct 15, 2026, awaiting admissible data; no activity logged yet.",
    );
    expect(formatPhaseLabel({})).toBe("Unphased");
  });

  it("counts only milestones logged since the announcement period opened", () => {
    expect(
      buildLaunchVerdict({
        launchPhase: "announced",
        announcedDate: "2026-07-01",
        milestones: [
          { date: "2026-04-03", type: "regulatory", title: "A" },
          { date: "2026-07-15", type: "announcement", title: "B" },
        ],
      }),
    ).toBe("Announced phase, no target date; 1 milestone logged since Jul 1, 2026.");
    // A month- or quarter-precision milestone keeps its whole window, so one
    // that overlaps the announcement month is still in period.
    expect(
      buildLaunchVerdict({
        launchPhase: "announced",
        announcedDate: "2026-06-15",
        milestones: [
          { date: "2026-06", type: "regulatory", title: "A" },
          { date: "2026-Q2", type: "partnership", title: "B" },
          { date: "2026-Q1", type: "partnership", title: "C" },
        ],
      }),
    ).toBe("Announced phase, no target date; 2 milestones logged since Jun 15, 2026.");
    expect(
      buildLaunchVerdict({
        launchPhase: "announced",
        announcedDate: "2026-07-01",
        milestones: [{ date: "2026-Q2", type: "regulatory", title: "A" }],
      }),
    ).toBe("Announced phase, no target date; no milestones logged since Jul 1, 2026.");
  });

  it("lists retired targets oldest first and milestones newest first", () => {
    expect(
      describeTargetHistory([{ date: "2026-Q4", setOn: "2026-06-01" }, { date: "2026-H2", setOn: "2026-02-01" }]).map((row) => row.target),
    ).toEqual(["H2 2026", "Q4 2026"]);
    expect(
      sortMilestonesNewestFirst([
        { date: "2026-01", type: "milestone", title: "old" },
        { date: "2026-03-02", type: "delay", title: "new" },
      ]).map((m) => m.title),
    ).toEqual(["new", "old"]);
  });
});

describe("buildLaunchPathModel", () => {
  const coin = {
    announcedDate: "2025-06-23",
    expectedLaunchDate: "2026",
    dateHistory: [{ date: "2026-07", setOn: "2026-09-06" }],
    milestones: [
      { date: "2025-06-23", type: "announcement" as const, title: "Announced" },
      { date: "2025-06-23", type: "partnership" as const, title: "Partner" },
      { date: "2026-08-06", type: "delay" as const, title: "Window missed" },
    ],
  };

  it("places every element inside the plot and clusters same-day milestones", () => {
    const model = buildLaunchPathModel(coin, at("2026-10-19"));
    const pcts = [
      model.todayPct,
      model.announcedPct!,
      model.current!.startPct,
      model.current!.endPct,
      ...model.retired.flatMap((band) => [band.startPct, band.endPct]),
      ...model.markers.map((marker) => marker.pct),
      ...model.ticks.map((tick) => tick.pct),
    ];
    for (const pct of pcts) {
      expect(pct).toBeGreaterThanOrEqual(0);
      expect(pct).toBeLessThanOrEqual(100);
    }
    expect(model.markers).toHaveLength(2);
    expect(model.markers[0].items).toHaveLength(2);
    expect(model.markers[1].hasDelay).toBe(true);
    expect(model.retired[0]).toMatchObject({ label: "Jul 2026" });
    expect(model.current?.label).toBe("2026");
    expect(model.todayPct).toBeGreaterThan(model.current!.startPct);
    expect(model.ticks.some((tick) => tick.major && tick.label === "2026")).toBe(true);
    expect(model.ticks[0]).toMatchObject({ label: "Q3 2025", withYear: true, major: false });
  });

  it("dates a short axis on its first tick and clusters by the given gap", () => {
    const model = buildLaunchPathModel({ announcedDate: "2026-09-23", expectedLaunchDate: "2026-10" }, at("2026-10-19"));
    expect(model.ticks[0].label).toBe("Oct 2026");
    const near = { ...coin, milestones: [coin.milestones[0], { date: "2025-07-10", type: "milestone" as const, title: "Near" }] };
    expect(buildLaunchPathModel(near, at("2026-10-19"), 1).markers).toHaveLength(2);
    expect(buildLaunchPathModel(near, at("2026-10-19"), 5).markers).toHaveLength(1);
  });

  it("extends a target-less axis to today", () => {
    const model = buildLaunchPathModel({ announcedDate: "2026-01-06" }, at("2026-10-19"));
    expect(model.current).toBeNull();
    expect(model.todayPct).toBeGreaterThan(90);
  });
});

describe("pre-launch fuzzy dates", () => {
  it("parses supported fuzzy date formats to deterministic period ends", () => {
    expect(parseFuzzyDate("2026")?.toISOString()).toBe("2026-12-31T00:00:00.000Z");
    expect(parseFuzzyDate("2026-05")?.toISOString()).toBe("2026-05-31T00:00:00.000Z");
    expect(parseFuzzyDate("2026-05-27")?.toISOString()).toBe("2026-05-27T00:00:00.000Z");
    expect(parseFuzzyDate("2026-Q2")?.toISOString()).toBe("2026-06-30T00:00:00.000Z");
    expect(parseFuzzyDate("2026-H1")?.toISOString()).toBe("2026-06-30T00:00:00.000Z");
    expect(parseFuzzyDate("2026-H2")?.toISOString()).toBe("2026-12-31T00:00:00.000Z");
  });

  it("rejects unsupported or impossible fuzzy dates", () => {
    for (const value of ["2026-13", "2026-02-30", "2026-Q5", "2026-H3", "H1 2026"]) {
      expect(parseFuzzyDate(value)).toBeNull();
      expect(dateScore(value)).toBe(Number.POSITIVE_INFINITY);
    }
  });
});

describe("pre-launch drift deadlines", () => {
  it.each(["2026-06-30", "2026-06", "2026-Q2", "2026-H1", "2026"])(
    "keeps %s in-window through its final UTC calendar day",
    (expectedLaunchDate) => {
      const end = parseFuzzyDate(expectedLaunchDate)!;
      const history = [{ date: "2025", setOn: "2025-01-01" }];
      expect(parseFuzzyDeadline(expectedLaunchDate)?.getTime()).toBe(end.getTime() + 86_400_000);
      for (const offset of [0, 12 * 3_600_000, 86_399_999]) {
        const nowMs = end.getTime() + offset;
        expect(getDriftStatus(history, expectedLaunchDate, nowMs)).toBe("pushed-once");
        expect(getDriftStatus([...history, ...history], expectedLaunchDate, nowMs)).toBe("pushed-multiple");
        expect(getDriftStatus(undefined, expectedLaunchDate, nowMs)).toBe("on-track");
        expect(getDriftStatus([], expectedLaunchDate, nowMs)).toBe("on-track");
      }
      const nowMs = end.getTime() + 86_400_000;
      for (const revisions of [undefined, [], history, [...history, ...history]]) {
        expect(getDriftStatus(revisions, expectedLaunchDate, nowMs)).toBe("overdue");
      }
    },
  );
});

describe("fiscal-year launch targets", () => {
  it("keeps EJPY's FY2026 target out of the calendar-year deadline", () => {
    const ejpy = TRACKED_META_BY_ID.get("ejpy-jbfd")!;
    expect(ejpy.expectedLaunchDate).toBeUndefined();
    for (const now of ["2027-01-01T00:00:00Z", "2027-04-01T00:00:00Z"]) {
      expect(getDriftStatus(ejpy.dateHistory, ejpy.expectedLaunchDate, Date.parse(now))).toBe("on-track");
    }
  });
});

describe("pre-launch clock view", () => {
  const pushed = [{ date: "2026-03", setOn: "2026-01-01" }];
  const coins = [
    { id: "expired", expectedLaunchDate: "2026-Q2" },
    { id: "pushed", expectedLaunchDate: "2026-Q4", dateHistory: pushed },
    { id: "delayed", expectedLaunchDate: "2026-08", dateHistory: [...pushed, ...pushed] },
    { id: "untargeted", dateHistory: pushed },
    { id: "fresh", expectedLaunchDate: "2027" },
  ];

  it("counts slipped coins and never picks an overdue target as soonest", () => {
    const view = selectPreLaunchClockView(coins, Date.parse("2026-07-15T00:00:00Z"));
    expect(view.overdue).toBe(1);
    expect(view.pushed).toBe(2);
    expect(view.slipped).toBe(3);
    expect(view.soonest?.id).toBe("delayed");
    expect(view.driftById.get("expired")).toBe("overdue");
    expect(view.driftById.get("fresh")).toBe("on-track");
    expect(view.nextDeadlineMs).toBe(Date.parse("2026-09-01T00:00:00Z"));
  });

  it("has no soonest target once every target has expired", () => {
    const view = selectPreLaunchClockView(coins, Date.parse("2028-01-01T00:00:00Z"));
    expect(view.soonest).toBeNull();
    expect(view.nextDeadlineMs).toBeNull();
    expect(view.overdue).toBe(4);
    expect(view.slipped).toBe(4);
  });
});

describe("drift display", () => {
  it("shows a pushed coin with no current target as a neutral No current target", () => {
    expect(resolveDriftDisplay("pushed-once", undefined)).toBe("no-current-target");
    expect(resolveDriftDisplay("pushed-multiple", undefined)).toBe("no-current-target");
    expect(DRIFT_STATUS_LABEL["no-current-target"]).toBe("No current target");
    expect(DRIFT_STATUS_BADGE["no-current-target"]).not.toMatch(/amber|red|state-warn|state-danger/);
  });

  it("passes every other status through unchanged", () => {
    expect(resolveDriftDisplay("pushed-once", "2026-Q4")).toBe("pushed-once");
    expect(resolveDriftDisplay("pushed-multiple", "2026-Q4")).toBe("pushed-multiple");
    expect(resolveDriftDisplay("overdue", "2026-Q2")).toBe("overdue");
    expect(resolveDriftDisplay("on-track", undefined)).toBe("on-track");
  });

  it("never counts a coin without a current target as slipped", () => {
    const view = selectPreLaunchClockView([{ id: "n", dateHistory: [{ date: "2026-Q1", setOn: "2025-06-01" }] }], 0);
    expect(view.driftById.get("n")).toBe("no-current-target");
    expect(view.slipped).toBe(0);
    expect(view.pushed).toBe(0);
  });
});

describe("post-launch retention window", () => {
  it("retains an exact active launch day through day 60 only", () => {
    const keep = (launchDate: string, ref: string, status?: string) => isWithinPostLaunchRetentionWindow({ status, launchDate }, ref);
    expect([keep("2026-09-08", "2026-11-07"), keep("2026-09-08", "2026-11-08"), keep("2026-09-08", "2026-09-07")]).toEqual([true, false, false]);
    for (const fuzzy of ["2026-09", "2026-Q3", "2026-H2", "2026-02-30"]) expect(keep(fuzzy, "2026-10-01"), fuzzy).toBe(false);
    for (const status of ["pre-launch", "delisted", "frozen"]) expect(keep("2026-09-08", "2026-10-01", status), status).toBe(false);
  });
});

const base = {
  symbol: "QEUR",
  launchPhase: "announced" as const,
  expectedLaunchDate: "2026-Q4",
  announcedDate: "2025-09",
  oneLiner: "QEUR is a pre-launch euro stablecoin from Qivalis, a 37-bank consortium.",
};

describe("buildPreLaunchQuickAnswers", () => {
  it("answers launch timing, issuer and live status from registry fields", () => {
    const items = buildPreLaunchQuickAnswers(base);
    expect(items.map((item) => item.question)).toEqual([
      "When will QEUR launch?",
      "Who issues QEUR?",
      "Is QEUR live yet?",
    ]);
    expect(items[0].answer).toBe(
      "Pharos records QEUR in the announced phase. It was announced in Sep 2025. The current launch target is Q4 2026. Targets come from issuer statements; Pharos does not estimate launch dates.",
    );
    expect(items[1].answer).toBe("QEUR is a pre-launch euro stablecoin from Qivalis, a 37-bank consortium.");
    expect(items[2].answer).toContain("Pharos lists QEUR as pre-launch (the announced phase)");
    expect(items[2].answer).not.toMatch(/\bbuy\b|exchange/i);
  });

  it("never infers a date: a missing or retired target is the answer", () => {
    expect(buildPreLaunchQuickAnswers({ ...base, expectedLaunchDate: undefined })[0].answer).toContain(
      "No target date is set.",
    );
    const retired = buildPreLaunchQuickAnswers({
      ...base,
      expectedLaunchDate: undefined,
      dateHistory: [{ date: "2026-Q2", setOn: "2026-03-22" }],
    });
    expect(retired[0].answer).toContain("An earlier target was retired and no target date is set.");
    expect(retired[0].answer).not.toContain("Q2 2026");
    expect(
      buildPreLaunchQuickAnswers({ ...base, launchPhase: undefined, announcedDate: undefined })[0].answer,
    ).toMatch(/^Pharos has not recorded a launch phase for QEUR\. The current launch target/);
  });

  it("states no calendar target for EJPY's fiscal-year plan", () => {
    const ejpy = TRACKED_META_BY_ID.get("ejpy-jbfd")!;
    const answer = buildPreLaunchQuickAnswers(ejpy)[0].answer;
    expect(answer).toContain("No target date is set.");
    expect(answer).not.toContain("The current launch target is 2026");
  });

  it("asks the chain question only when deployments are recorded, and the issuer one only with a oneLiner", () => {
    expect(buildPreLaunchQuickAnswers({ ...base, oneLiner: undefined }).map((item) => item.question)).not.toContain(
      "Who issues QEUR?",
    );
    const withChains = buildPreLaunchQuickAnswers({
      ...base,
      contracts: [
        { chain: "ethereum", address: "0x0000000000000000000000000000000000000001", decimals: 18 },
        { chain: "ethereum", address: "0x0000000000000000000000000000000000000002", decimals: 18 },
      ],
    });
    expect(withChains.at(-1)).toEqual({
      question: "Which chains will QEUR use?",
      answer: "The registry records QEUR deployments on Ethereum.",
    });
  });
});

describe("buildPreLaunchQuickAnswers for a launched row", () => {
  const launched = {
    ...base,
    launchPhase: "launched" as const,
    launchDate: "2026-10-15",
    listingStatusReview: { changedAt: "2026-10-20", reason: "No admitted price lane yet", reviewBy: "2026-12-19" },
    contracts: [{ chain: "ethereum", address: "0x0000000000000000000000000000000000000001", decimals: 18 }],
  };

  it("says live since the launch date, names the missing lane, and calls figures unavailable rather than zero", () => {
    const items = buildPreLaunchQuickAnswers(launched);
    expect(items.map((item) => item.question)).toEqual([
      "When did QEUR launch?",
      "Who issues QEUR?",
      "Is QEUR live yet?",
      "Which chains does QEUR use?",
    ]);
    expect(items[0].answer).toBe("QEUR launched publicly on-chain on Oct 15, 2026, per its sourced launch milestone.");
    expect(items[2].answer).toBe(
      "Yes, QEUR has been live since Oct 15, 2026. Pharos does not track it yet. No admitted price lane yet. Its price, supply, liquidity and Safety Score are unavailable on Pharos, not zero, until it passes the active-admission checks.",
    );
    const text = items.map((item) => item.answer).join(" ");
    expect(text).not.toMatch(/pre-launch \(|target|will use/i);
  });
});

describe("firstOneLinerClause", () => {
  it("keeps the registry line whole as one sentence", () => {
    expect(firstOneLinerClause("HKDAP is Anchorpoint's HKMA-licensed HKD stablecoin, backed 1:1.")).toBe(
      "HKDAP is Anchorpoint's HKMA-licensed HKD stablecoin, backed 1:1.",
    );
    expect(firstOneLinerClause("A pre-launch yen stablecoin planned by MUFG, Mizuho, and SMBC under a trust structure.")).toBe(
      "A pre-launch yen stablecoin planned by MUFG, Mizuho, and SMBC under a trust structure.",
    );
    expect(firstOneLinerClause("A short line.")).toBe("A short line.");
    expect(firstOneLinerClause(undefined)).toBeNull();
  });

  it("answers the issuer question with each registry one-liner, launched rows included", () => {
    const withOneLiner = [...TRACKED_META_BY_ID.values()].filter((coin) => coin.oneLiner?.trim());
    expect(withOneLiner.length).toBeGreaterThan(0);
    for (const coin of withOneLiner) {
      const item = buildPreLaunchQuickAnswers(coin).find((entry) => entry.question === `Who issues ${coin.symbol}?`);
      expect(item?.answer, coin.id).toBe(firstOneLinerClause(coin.oneLiner));
    }
  });
});

const flags = { governance: "centralized", backing: "rwa-backed", yieldBearing: false, rwa: true, navToken: false } as const;

describe("buildLatestLaunchNews", () => {
  it("returns the newest milestones across coins, newest first, linked to the profile", () => {
    const news = buildLatestLaunchNews([
      {
        id: "a-coin",
        name: "A",
        symbol: "AAA",
        flags: { ...flags, pegCurrency: "HKD" },
        milestones: [
          { date: "2026-03-02", type: "milestone", title: "Licence granted" },
          { date: "2026-09-10", type: "partnership", title: "Bank partner" },
        ],
      },
      {
        id: "b-coin",
        name: "B",
        symbol: "BBB",
        flags: { ...flags, pegCurrency: "JPY" },
        milestones: [{ date: "2026-06-15", type: "announcement", title: "Announced" }],
      },
    ], 2);
    expect(news.map((item) => `${item.dateLabel} · ${item.symbol}: ${item.title}`)).toEqual([
      "Sep 10, 2026 · AAA: Bank partner",
      "Jun 15, 2026 · BBB: Announced",
    ]);
    expect(news[0].href).toBe("/stablecoin/a-coin/");
  });

  it("caps the registry list at the authored limit", () => {
    const total = PRE_LAUNCH_STABLECOINS.reduce((sum, coin) => sum + (coin.milestones?.length ?? 0), 0);
    expect(buildLatestLaunchNews(PRE_LAUNCH_STABLECOINS)).toHaveLength(Math.min(total, LATEST_LAUNCH_NEWS_LIMIT));
  });
});

describe("buildUpcomingCurrencyGroups", () => {
  it("groups every pre-launch coin once, with ISO-coded headings and hub links where hubs exist", () => {
    const groups = buildUpcomingCurrencyGroups(PRE_LAUNCH_STABLECOINS);
    const ids = groups.flatMap((group) => group.coins.map((coin) => coin.id));
    expect(ids.sort()).toEqual(PRE_LAUNCH_STABLECOINS.map((coin) => coin.id).sort());

    const hkd = groups.find((group) => group.peg === "HKD");
    expect(hkd?.heading).toBe("Upcoming Hong Kong Dollar (HKD) stablecoins");
    expect(hkd?.hubHref).toBe("/stablecoins/hkd/");
    expect(groups.find((group) => group.peg === "GOLD")?.heading).toBe("Upcoming Gold stablecoins");
    const ranked = groups.filter((group) => group.peg !== "OTHER").map((group) => group.coins.length);
    expect(ranked).toEqual([...ranked].sort((a, b) => b - a));
    if (groups.some((group) => group.peg === "OTHER")) expect(groups.at(-1)?.peg).toBe("OTHER");
  });
});

describe("buildLaunchedUntrackedRows", () => {
  it("lists launched rows newest launch first with the review's missing lane, undated last", () => {
    const rows = buildLaunchedUntrackedRows([
      { id: "old-coin", name: "Old", symbol: "OLD", launchDate: "2026-05-20" },
      { id: "undated-coin", name: "Undated", symbol: "UND" },
      {
        id: "new-coin",
        name: "New",
        symbol: "NEW",
        launchDate: "2026-10-15",
        listingStatusReview: { changedAt: "2026-10-20", reason: "No admitted price lane yet.", reviewBy: "2026-12-19" },
      },
    ]);
    expect(rows.map((row) => row.id)).toEqual(["new-coin", "old-coin", "undated-coin"]);
    expect(rows[0]).toMatchObject({
      href: "/stablecoin/new-coin/",
      launchLabel: "Oct 15, 2026",
      reason: "No admitted price lane yet.",
      reviewByLabel: "Dec 19, 2026",
    });
    expect(rows[2]).toMatchObject({ launchDate: null, launchLabel: null, reason: null, reviewByLabel: null });
  });
});
