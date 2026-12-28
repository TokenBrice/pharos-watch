import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { runOpsFollowups, type RawGitHubIssue } from "../ci/run-ops-followups";

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ops-followups-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("runOpsFollowups", () => {
  const now = new Date("2026-12-28T07:30:00Z");

  it("posts overdue and missing-Due reminders, enforces 6-day cooldown, excludes monitor issues, and exports stale ops:decision body", () => {
    const dir = tempDir();
    const staleBodyPath = join(dir, "stale-decisions.md");
    const ghOutputPath = join(dir, "gh-output");
    const summaryPath = join(dir, "gh-summary");

    const openIssues: RawGitHubIssue[] = [
      // Overdue ops:followup without recent reminder -> should comment
      {
        number: 101,
        title: "Overdue check",
        body: "Due: 2026-12-27\nCheck: run query",
        state: "open",
        created_at: "2026-12-20T00:00:00Z",
        comments: 0,
        labels: [{ name: "ops:followup" }],
      },
      // Overdue ops:calendar WITH bot reminder within 6 days -> skipped by cooldown
      {
        number: 102,
        title: "Already reminded",
        body: "Due: 2026-12-25\nCheck: wait",
        state: "open",
        created_at: "2026-12-10T00:00:00Z",
        comments: 1,
        labels: [{ name: "ops:calendar" }],
      },
      // Missing Due on ops:upstream-wait -> warns and posts missing-due reminder
      {
        number: 103,
        title: "Missing due date",
        body: "Waiting on vendor",
        state: "open",
        created_at: "2026-12-20T00:00:00Z",
        comments: 0,
        labels: [{ name: "ops:upstream-wait" }],
      },
      // Stale ops:decision (>2d) -> exported to stale-decisions.md, NOT reminded as dated issue
      {
        number: 104,
        title: "Operator ruling needed",
        body: "Please decide",
        state: "open",
        created_at: "2026-12-24T00:00:00Z",
        comments: 0,
        labels: [{ name: "ops:decision" }],
      },
      // Monitor-owned issues must be excluded even with ops:followup or missing Due
      {
        number: 105,
        title: "Post-deploy first-execution failure",
        body: "<!-- pharos-incident:post-deploy-first-execution -->\nFailed",
        state: "open",
        created_at: "2026-12-20T00:00:00Z",
        comments: 0,
        labels: [{ name: "ops:followup" }],
      },
      {
        number: 106,
        title: "Scheduled delivery incident",
        body: "<!-- pharos-incident:cron-liveness -->\nStalled",
        state: "open",
        created_at: "2026-12-20T00:00:00Z",
        comments: 0,
        labels: [{ name: "ops:followup" }],
      },
      // PRs must be ignored
      {
        number: 107,
        title: "Some PR",
        body: "",
        state: "open",
        created_at: "2026-12-01T00:00:00Z",
        comments: 0,
        pull_request: {},
        labels: [{ name: "ops:decision" }, { name: "ops:followup" }],
      },
      // Fresh ops:followup due tomorrow (like DDR curation watch +1 day) -> not overdue
      {
        number: 108,
        title: "DDR curation: TEST catastrophic below-peg break",
        body: "Due: 2026-12-29\nOrigin: .github/workflows/ops-daily.yml (DDRv5)",
        state: "open",
        created_at: "2026-12-28T07:30:00Z",
        comments: 0,
        labels: [{ name: "ops:followup" }],
      },
    ];

    const calls: string[][] = [];
    const warnings: string[] = [];
    const result = runOpsFollowups({
      repo: "TokenBrice/pharos-watch",
      runId: "999",
      now,
      execute: true,
      staleDecisionsBodyPath: staleBodyPath,
      githubOutputPath: ghOutputPath,
      stepSummaryPath: summaryPath,
      warn: (msg) => warnings.push(msg),
      gh: (...args) => {
        calls.push(args);
        if (args[0] === "api" && args[3]?.includes("/issues?state=open")) {
          return JSON.stringify([openIssues]);
        }
        if (args[0] === "api" && args[3]?.includes("/issues/102/comments")) {
          return JSON.stringify([[{
            created_at: "2026-12-26T08:00:00Z",
            user: { login: "github-actions[bot]" },
            body: "<!-- ops-followup-reminder:due=2026-12-25 -->\nOverdue since 2026-12-25.",
          }]]);
        }
        return "";
      },
    });

    expect(result.reminders).toEqual([103, 101]);
    expect(result.invalid).toEqual([103]);
    expect(result.skippedCooldown).toEqual([102]);
    expect(result.staleDecisions).toEqual([
      { number: 104, title: "Operator ruling needed", createdAt: "2026-12-24T00:00:00Z" },
    ]);

    const commentCalls = calls.filter((args) => args[0] === "issue" && args[1] === "comment");
    expect(commentCalls.map((args) => args[2])).toEqual(["103", "101"]);
    expect(commentCalls[0]?.[4]).toContain("<!-- ops-followup-reminder:missing-due -->");
    expect(commentCalls[1]?.[4]).toContain("<!-- ops-followup-reminder:due=2026-12-27 -->");

    expect(warnings).toEqual(["::warning::Missing or invalid standalone Due: YYYY-MM-DD — 103"]);
    expect(readFileSync(ghOutputPath, "utf8")).toBe(
      "stale_decisions_outcome=failure\nstale_decisions_body_ready=true\n",
    );
    const staleBody = readFileSync(staleBodyPath, "utf8");
    expect(staleBody).toContain("[#104](https://github.com/TokenBrice/pharos-watch/issues/104) Operator ruling needed");
    expect(readFileSync(summaryPath, "utf8")).toContain("Open decisions older than 2 days");
  });

  it("emits success and skips body creation when there are no stale ops:decision issues", () => {
    const dir = tempDir();
    const staleBodyPath = join(dir, "stale-decisions.md");
    const ghOutputPath = join(dir, "gh-output");

    const result = runOpsFollowups({
      repo: "TokenBrice/pharos-watch",
      now,
      execute: false,
      staleDecisionsBodyPath: staleBodyPath,
      githubOutputPath: ghOutputPath,
      gh: () => JSON.stringify([[]]),
    });

    expect(result.staleDecisions).toEqual([]);
    expect(result.staleDecisionsOutcome).toBe("success");
    expect(readFileSync(ghOutputPath, "utf8")).toBe(
      "stale_decisions_outcome=success\nstale_decisions_body_ready=false\n",
    );
  });

  it("rejects empty pagination envelopes and emits unavailable when an ops:decision lacks created_at", () => {
    const dir = tempDir();
    const ghOutputPath = join(dir, "gh-output");
    const summaryPath = join(dir, "gh-summary");
    const warnings: string[] = [];

    expect(() =>
      runOpsFollowups({
        repo: "TokenBrice/pharos-watch",
        now,
        execute: false,
        gh: () => "[]",
      }),
    ).toThrow(/non-empty slurped/);

    const missingCreatedAt: RawGitHubIssue[] = [
      {
        number: 201,
        title: "Decision missing created_at",
        body: "Needs ruling",
        state: "open",
        comments: 0,
        labels: [{ name: "ops:decision" }],
      },
    ];
    const result = runOpsFollowups({
      repo: "TokenBrice/pharos-watch",
      now,
      execute: false,
      githubOutputPath: ghOutputPath,
      stepSummaryPath: summaryPath,
      warn: (msg) => warnings.push(msg),
      gh: () => JSON.stringify([missingCreatedAt]),
    });

    expect(result.staleDecisions).toEqual([]);
    expect(result.decisionAgeUnavailable).toEqual([201]);
    expect(result.staleDecisionsOutcome).toBe("unavailable");
    expect(readFileSync(ghOutputPath, "utf8")).toBe(
      "stale_decisions_outcome=unavailable\nstale_decisions_body_ready=false\n",
    );
    expect(readFileSync(summaryPath, "utf8")).toContain("Unavailable (missing created_at:");
    expect(warnings.some((w) => w.includes("Decision age unavailable"))).toBe(true);
  });
});
