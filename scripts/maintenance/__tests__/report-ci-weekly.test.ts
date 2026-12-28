import { describe, expect, it } from "vitest";
import {
  SLOW_TEST_FILE_SECONDS,
  parseIssueHygiene,
  summarizeIssueHygiene,
  type IssueHygieneInput,
} from "../report-ci-weekly.ts";
import { classifyCancellation, computeMetrics, type Run } from "../ci-failure-census";

const sampleIssues: IssueHygieneInput = {
  version: 1,
  openedInWindow: [
    { number: 101, createdAt: "2026-10-27T12:00:00Z", labels: ["bug"] },
    { number: 101, createdAt: "2026-10-27T12:00:00Z", labels: ["bug"] },
    { number: 102, createdAt: "2026-10-25T23:59:59Z", labels: ["ops:followup"] },
    { number: 103, createdAt: "2026-11-02T00:00:00Z", labels: ["ops:decision"] },
  ],
  closedInWindow: [
    { number: 90, closedAt: "2026-10-28T00:00:00Z", labels: ["bug"] },
    { number: 90, closedAt: "2026-10-28T00:00:00Z", labels: ["bug"] },
    { number: 91, closedAt: "2026-10-29T00:00:00Z", labels: ["ops:followup"] },
    { number: 92, closedAt: "2026-11-02T00:00:01Z", labels: [] },
    { number: 93, closedAt: "2026-10-26T00:00:00Z", labels: [] },
  ],
  openNow: [
    { number: 1, title: "Weekly CI report", labels: ["ci:weekly-report"] },
    { number: 2, title: "Nightly validation is red", labels: ["ci:nightly-red", "ops:calendar"] },
    { number: 3, title: "Safety Score curation expiry sweep", labels: [] },
    { number: 4, title: "Agent maintenance candidates", labels: [] },
    { number: 5, title: "Worker capacity headroom", labels: [] },
    { number: 6, title: "Scheduled delivery incident", labels: [] },
    { number: 7, title: "Q1 calendar renewal", labels: ["ops:calendar", "ops:upstream-wait"], due: "2026-12-15" },
    { number: 7, title: "Q1 calendar renewal", labels: ["ops:calendar", "ops:upstream-wait"], due: "2026-12-15" },
    { number: 8, title: "Wait on upstream API", labels: ["ops:upstream-wait"] },
    { number: 9, title: "Fix parser bug", labels: ["bug", "ops:followup", "bug"] },
    { number: 10, title: "Owner policy call", labels: ["ops:decision"] },
    { number: 11, title: "Imminent calendar check", labels: ["ops:calendar"], due: "2026-11-05" },
    { number: 12, title: "Post-deploy first-execution failure", labels: ["ops:followup"], due: null },
    { number: 13, title: "Weekly validation is red", labels: ["ci:weekly-red"] },
  ],
};

describe("weekly CI helpers", () => {
  it("keeps the per-file slow test threshold at 10s", () => {
    expect(SLOW_TEST_FILE_SECONDS).toBe(10);
  });

  it("rejects malformed issue-hygiene snapshots instead of reporting zeros", () => {
    const empty = { version: 1, openedInWindow: [], closedInWindow: [], openNow: [] };
    for (const [bad, pattern] of [
      [[], /object/], [{ ...empty, version: 2 }, /version 1/], [{ ...empty, openedInWindow: "bad" }, /openedInWindow/],
      [{ ...empty, openedInWindow: [{ number: 0, createdAt: "2026-10-27T00:00:00Z", labels: [] }] }, /positive integer/],
      [{ ...empty, closedInWindow: [{ number: 1, closedAt: "nope", labels: [] }] }, /ISO timestamp/],
      [{ ...empty, openNow: [{ number: 1, title: 42, labels: [] }] }, /title/],
      [{ ...empty, openNow: [{ number: 1, title: "ok", labels: [1] }] }, /labels/],
      [{ ...empty, openNow: [{ number: 1, title: "ok", labels: [], due: "not-a-date" }] }, /due/],
    ] as const) expect(() => parseIssueHygiene(bad)).toThrow(pattern);
    expect(parseIssueHygiene({ ...empty, openNow: [{ number: 1, title: "bad date", labels: ["ops:calendar"], due: "2026-02-31" }] }).openNow[0]?.due).toBeNull();
    expect(parseIssueHygiene(sampleIssues)).toEqual(sampleIssues);
  });

  it("deduplicates and classifies 7-day issue hygiene without double-counting queues", () => {
    expect(summarizeIssueHygiene(sampleIssues, "2026-10-26T00:00:00Z", "2026-11-02T00:00:00Z")).toEqual({
      opened: 2, closed: 3, net: -1, openTotal: 13, standingTrackers: 8, calendarOpen: 1, upstreamWaitOpen: 1, actionableOpen: 3,
      byLabel: { "ops:followup": 2, "ops:calendar": 3, "ops:upstream-wait": 2, "ops:decision": 1, bug: 1 },
    });
  });
});

function run(id: number, branch: string, conclusion: string | null, attempt = 1): Run {
  return { id, head_branch: branch, head_sha: `sha-${id}`, created_at: `2026-10-01T${String(id).padStart(2, "0")}:00:00Z`, conclusion, run_attempt: attempt };
}

describe("CI failure census", () => {
  it("keeps unknown cancellations distinct and does not treat pending branches as green", () => {
    const runs = [run(1, "cancel", "cancelled"), run(2, "pending", null)];
    const metrics = computeMetrics(runs, runs);
    expect(metrics.unknownCancellations).toBe(1);
    expect(metrics.concurrencySuperseded).toBe(0);
    expect(metrics.pending).toBe(1);
    expect(metrics.censored).toHaveLength(2);
    expect(metrics.firstRunIdGreenObserved.fraction).toBeNull();
    expect(computeMetrics([], []).failedAll.fraction).toBeNull();
  });

  it("recognizes annotation evidence without guessing", () => {
    expect(classifyCancellation([{ message: "Canceling since a higher priority waiting request for this workflow exists" }])).toBe("superseded");
    expect(classifyCancellation([{ message: "The workflow was cancelled by maintainer" }])).toBe("other");
    expect(classifyCancellation([{ message: "The operation was canceled." }])).toBe("unknown");
  });
});
