import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildIncidentMarker,
  buildIncidentPlan,
  parseIssuePages,
  reconcileIncidentIssue,
  runIncidentCli,
  selectMatchingIncidentIssues,
  type GitHubIssueSummary,
} from "../ci/upsert-incident-issue.ts";

const tempDirs: string[] = [];

function makeTempFile(name: string, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "upsert-incident-test-"));
  tempDirs.push(dir);
  const filePath = join(dir, name);
  writeFileSync(filePath, content, "utf8");
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const baseEnv = {
  GH_REPO: "TokenBrice/pharos-watch",
  GITHUB_SERVER_URL: "https://github.com",
  GITHUB_RUN_ID: "987654321",
};

describe("selectMatchingIncidentIssues", () => {
  const marker = buildIncidentMarker("codeql-scan");

  it("adopts bot-owned issues by marker or untagged title and ignores PRs and non-bot look-alikes", () => {
    const issues: GitHubIssueSummary[] = [
      { number: 30, title: "Other title", body: `${marker}\nBody`, user: { login: "github-actions[bot]" } },
      { number: 12, title: "CodeQL scan did not run", body: "Legacy untagged body", user: { login: "github-actions[bot]" } },
      { number: 15, title: "CodeQL scan did not run", body: "<!-- pharos-incident:other-key -->\nOther", user: { login: "github-actions[bot]" } },
      { number: 18, title: "CodeQL scan did not run", body: `${marker}\nSpoofed`, user: { login: "attacker" } },
      { number: 20, title: "CodeQL scan did not run", body: "Look-alike", user: { login: "human-user" } },
      { number: 22, title: "CodeQL scan did not run", body: `${marker}\nPR`, pull_request: { url: "..." }, user: { login: "github-actions[bot]" } },
    ];

    expect(selectMatchingIncidentIssues(issues, marker, "CodeQL scan did not run")).toEqual([12, 30]);
  });

  it("gives marker precedence even when the issue title was renamed", () => {
    const issues: GitHubIssueSummary[] = [
      { number: 945, title: "Old Weekly CI Report Title", body: "<!-- pharos-incident:ci-weekly-report -->\nold body", user: { login: "github-actions[bot]" } },
    ];
    expect(selectMatchingIncidentIssues(issues, "<!-- pharos-incident:ci-weekly-report -->", "Weekly CI report")).toEqual([945]);
  });
});

describe("buildIncidentPlan", () => {
  it("renders default failure body with marker, run URL, and runbook link when body-file is omitted", () => {
    const plan = buildIncidentPlan(
      {
        key: "codeql-scan",
        title: "CodeQL scan did not run",
        outcome: "failure",
        runbook: "docs/runbooks/workflow-incidents.md",
      },
      baseEnv,
    );

    expect(plan.action).toBe("upsert");
    expect(plan.marker).toBe("<!-- pharos-incident:codeql-scan -->");
    expect(plan.renderedBody).toBe(
      "<!-- pharos-incident:codeql-scan -->\n\n"
      + "[Monitor run](https://github.com/TokenBrice/pharos-watch/actions/runs/987654321) failed. "
      + "[Runbook](https://github.com/TokenBrice/pharos-watch/blob/main/docs/runbooks/workflow-incidents.md)\n",
    );
  });

  it("prepends the preserved pharos-incident marker for both incident and report body-files", () => {
    const bodyFile = makeTempFile("report.md", "## Weekly report\nAll good.\n");
    const plan = buildIncidentPlan(
      {
        key: "ci-weekly-report",
        title: "Weekly CI report",
        outcome: "success",
        policy: "report",
        bodyFile,
        label: "ci:weekly-report",
      },
      baseEnv,
    );

    expect(plan.action).toBe("upsert");
    expect(plan.marker).toBe("<!-- pharos-incident:ci-weekly-report -->");
    expect(plan.renderedBody).toBe("<!-- pharos-incident:ci-weekly-report -->\n## Weekly report\nAll good.\n");
    expect(plan.label).toBe("ci:weekly-report");
  });

  it("returns noop for cancelled and unavailable outcomes without reading body-file or requiring runbook", () => {
    for (const outcome of ["cancelled", "unavailable"] as const) {
      for (const policy of ["incident", "report"] as const) {
        const plan = buildIncidentPlan(
          {
            key: "cron-liveness",
            title: "Scheduled delivery incident",
            outcome,
            policy,
            bodyFile: "/nonexistent/path.md",
          },
          baseEnv,
        );
        expect(plan.action).toBe("noop");
        expect(plan.renderedBody).toBeNull();
        expect(plan.recoveryComment).toBeNull();
      }
    }
  });

  it("uses custom recovery comment file or default run URL on incident success and ignores body-file", () => {
    const defaultPlan = buildIncidentPlan(
      {
        key: "cron-liveness",
        title: "Scheduled delivery incident",
        outcome: "success",
        bodyFile: "/nonexistent/failure-only-body.md",
      },
      baseEnv,
    );
    expect(defaultPlan.action).toBe("close");
    expect(defaultPlan.recoveryComment).toBe(
      "Recovered in https://github.com/TokenBrice/pharos-watch/actions/runs/987654321",
    );

    const recoveryFile = makeTempFile("recovery.md", "Delivery restored on latest slot.\n");
    const customPlan = buildIncidentPlan(
      {
        key: "cron-liveness",
        title: "Scheduled delivery incident",
        outcome: "success",
        recoveryCommentFile: recoveryFile,
      },
      baseEnv,
    );
    expect(customPlan.recoveryComment).toBe("Delivery restored on latest slot.");
  });

  it("rejects invalid keys, missing/empty body-file, empty recovery-comment-file, or missing runbook", () => {
    expect(() =>
      buildIncidentPlan({ key: "Bad_Key", title: "T", outcome: "failure", runbook: "docs/x.md" }, baseEnv),
    ).toThrow(/--key/);

    expect(() =>
      buildIncidentPlan({ key: "ok-key", title: "T", outcome: "failure" }, baseEnv),
    ).toThrow(/--runbook/);

    expect(() =>
      buildIncidentPlan({ key: "ok-key", title: "T", outcome: "failure", runbook: "   " }, baseEnv),
    ).toThrow(/--runbook/);

    expect(() =>
      buildIncidentPlan({ key: "ok-key", title: "T", outcome: "failure", bodyFile: "/nonexistent/missing.md" }, baseEnv),
    ).toThrow(/does not exist/);

    const emptyBody = makeTempFile("empty.md", "   \n\t\n");
    expect(() =>
      buildIncidentPlan({ key: "ok-key", title: "T", outcome: "failure", bodyFile: emptyBody }, baseEnv),
    ).toThrow(/empty/);

    const emptyRecovery = makeTempFile("empty-recovery.md", "  \n");
    expect(() =>
      buildIncidentPlan({ key: "ok-key", title: "T", outcome: "success", recoveryCommentFile: emptyRecovery }, baseEnv),
    ).toThrow(/empty/);

    expect(() =>
      buildIncidentPlan({ key: "ok-key", title: "T", outcome: "success", policy: "report" }, baseEnv),
    ).toThrow(/--body-file/);
  });
});

describe("reconcileIncidentIssue", () => {
  it("never calls gh in dry-run mode or on noop outcomes", () => {
    const calls: string[][] = [];
    const gh = (...args: string[]) => {
      calls.push(args);
      return "";
    };

    const failPlan = buildIncidentPlan(
      { key: "codeql-scan", title: "CodeQL scan did not run", outcome: "failure", runbook: "docs/runbooks/workflow-incidents.md" },
      baseEnv,
    );
    const dryResult = reconcileIncidentIssue(failPlan, { dryRun: true, gh });
    expect(dryResult).toMatchObject({ action: "upsert", executed: false, result: "dry-run" });
    expect(calls).toHaveLength(0);

    const noopPlan = buildIncidentPlan(
      { key: "codeql-scan", title: "CodeQL scan did not run", outcome: "unavailable" },
      baseEnv,
    );
    const noopResult = reconcileIncidentIssue(noopPlan, { dryRun: false, gh });
    expect(noopResult).toMatchObject({ action: "noop", executed: false, result: "noop" });
    expect(calls).toHaveLength(0);
  });

  it("creates, re-looks up, updates primary, and closes concurrent duplicates keeping the oldest issue", () => {
    const calls: string[][] = [];
    let bodyWrittenDuringCreate = "";
    let lookupCount = 0;

    const gh = (...args: string[]) => {
      calls.push(args);
      if (args[0] === "api") {
        lookupCount += 1;
        if (lookupCount === 1) return JSON.stringify([[]]);
        // Simulate concurrent creation (#101 created slightly before #105) + API list lag
        return JSON.stringify([[
          { number: 101, title: "CodeQL scan did not run", body: "<!-- pharos-incident:codeql-scan -->\nrace", user: { login: "github-actions[bot]" } },
        ]]);
      }
      if (args[0] === "issue" && args[1] === "create") {
        const bodyIdx = args.indexOf("--body-file");
        bodyWrittenDuringCreate = readFileSync(args[bodyIdx + 1]!, "utf8");
        return "https://github.com/TokenBrice/pharos-watch/issues/105";
      }
      return "";
    };

    const plan = buildIncidentPlan(
      {
        key: "codeql-scan",
        title: "CodeQL scan did not run",
        outcome: "failure",
        label: "ops:incident",
        runbook: "docs/runbooks/workflow-incidents.md",
      },
      baseEnv,
    );
    const result = reconcileIncidentIssue(plan, { gh });

    expect(result).toEqual({
      action: "upsert",
      executed: true,
      result: "updated",
      matched: [101, 105],
      primary: 101,
      created: 105,
      closed: [105],
    });
    expect(bodyWrittenDuringCreate).toContain("<!-- pharos-incident:codeql-scan -->");
    expect(calls[1]).toEqual(expect.arrayContaining(["issue", "create", "--label", "ops:incident", "--title", "CodeQL scan did not run"]));
    expect(calls[3]).toEqual(expect.arrayContaining(["issue", "edit", "101", "--add-label", "ops:incident"]));
    expect(calls[4]).toEqual(["issue", "close", "105", "--comment", "Duplicate of #101"]);
  });

  it("updates existing issue in place and deduplicates extra open bot-owned matches", () => {
    const calls: string[][] = [];
    const gh = (...args: string[]) => {
      calls.push(args);
      if (args[0] === "api") {
        return JSON.stringify([
          [
            { number: 42, title: "Alert", body: "<!-- pharos-incident:zizmor-scan -->\nfirst", user: { login: "github-actions[bot]" } },
            { number: 99, title: "Alert", body: "<!-- pharos-incident:zizmor-scan -->\nsecond", user: { login: "github-actions[bot]" } },
          ],
          [
            { number: 7, title: "Alert", body: "<!-- pharos-incident:zizmor-scan -->\nspoof", user: { login: "someone-else" } },
          ],
        ]);
      }
      return "";
    };

    const plan = buildIncidentPlan(
      { key: "zizmor-scan", title: "Alert", outcome: "failure", runbook: "docs/runbooks/workflow-incidents.md" },
      baseEnv,
    );
    const result = reconcileIncidentIssue(plan, { gh });

    expect(result).toEqual({
      action: "upsert",
      executed: true,
      result: "updated",
      matched: [42, 99],
      primary: 42,
      created: null,
      closed: [99],
    });
    expect(calls).toHaveLength(3);
    expect(calls[1]?.slice(0, 3)).toEqual(["issue", "edit", "42"]);
    expect(calls[2]).toEqual(["issue", "close", "99", "--comment", "Duplicate of #42"]);
  });

  it("closes all matching open bot-owned issues on incident success with recovery comment", () => {
    const calls: string[][] = [];
    const gh = (...args: string[]) => {
      calls.push(args);
      if (args[0] === "api") {
        return JSON.stringify([[
          { number: 50, title: "Old", body: "<!-- pharos-incident:codeql-alerts -->\nopen", user: { login: "github-actions[bot]" } },
          { number: 55, title: "Old", body: "<!-- pharos-incident:codeql-alerts -->\ndup", user: { login: "github-actions[bot]" } },
        ]]);
      }
      return "";
    };

    const plan = buildIncidentPlan(
      { key: "codeql-alerts", title: "Open CodeQL security alerts", outcome: "success" },
      baseEnv,
    );
    const result = reconcileIncidentIssue(plan, { gh });

    expect(result).toEqual({
      action: "close",
      executed: true,
      result: "closed",
      matched: [50, 55],
      primary: null,
      created: null,
      closed: [50, 55],
    });
    expect(calls[1]).toEqual([
      "issue",
      "close",
      "50",
      "--reason",
      "completed",
      "--comment",
      "Recovered in https://github.com/TokenBrice/pharos-watch/actions/runs/987654321",
    ]);
    expect(calls[2]).toEqual([
      "issue",
      "close",
      "55",
      "--reason",
      "completed",
      "--comment",
      "Recovered in https://github.com/TokenBrice/pharos-watch/actions/runs/987654321",
    ]);
  });

  it("upserts without closing on policy=report with outcome=success", () => {
    const calls: string[][] = [];
    const gh = (...args: string[]) => {
      calls.push(args);
      if (args[0] === "api") {
        return JSON.stringify([[
          { number: 945, title: "Weekly CI report", body: "<!-- pharos-incident:ci-weekly-report -->\nprev", user: { login: "github-actions[bot]" } },
        ]]);
      }
      return "";
    };

    const bodyFile = makeTempFile("weekly.md", "# Weekly CI report\nAll green.\n");
    const plan = buildIncidentPlan(
      {
        key: "ci-weekly-report",
        title: "Weekly CI report",
        outcome: "success",
        policy: "report",
        bodyFile,
        label: "ci:weekly-report",
      },
      baseEnv,
    );
    const result = reconcileIncidentIssue(plan, { gh });

    expect(result).toEqual({
      action: "upsert",
      executed: true,
      result: "updated",
      matched: [945],
      primary: 945,
      created: null,
      closed: [],
    });
    expect(calls.some((call) => call[1] === "close")).toBe(false);
    expect(calls[1]).toEqual(expect.arrayContaining(["issue", "edit", "945", "--add-label", "ci:weekly-report"]));
  });

  it("accepts [[]] as empty pagination and rejects malformed page envelopes before any mutation", () => {
    expect(parseIssuePages("[[]]")).toEqual([]);
    for (const badPayload of ["", "   ", "[]", "[{}]", "[null]", "[[null]]", "[[{}]]", "[[\"bad\"]]", "{}"]) {
      expect(() => parseIssuePages(badPayload), `payload=${JSON.stringify(badPayload)}`).toThrow();
    }

    for (const badPayload of ["", "[]", "[{}]", "[null]"]) {
      const calls: string[][] = [];
      const gh = (...args: string[]) => {
        calls.push(args);
        return badPayload;
      };
      const failPlan = buildIncidentPlan(
        { key: "codeql-scan", title: "CodeQL scan did not run", outcome: "failure", runbook: "docs/runbooks/workflow-incidents.md" },
        baseEnv,
      );
      expect(() => reconcileIncidentIssue(failPlan, { gh })).toThrow();
      expect(calls).toHaveLength(1);

      const closePlan = buildIncidentPlan(
        { key: "codeql-scan", title: "CodeQL scan did not run", outcome: "success" },
        baseEnv,
      );
      expect(() => reconcileIncidentIssue(closePlan, { gh })).toThrow();
      expect(calls).toHaveLength(2);
    }
  });

  it("creates uncontested incident without a redundant edit", () => {
    const calls: string[][] = [];
    const gh = (...args: string[]) => {
      calls.push(args);
      if (args[0] === "api") return JSON.stringify([[]]);
      if (args[0] === "issue" && args[1] === "create") {
        return "https://github.com/TokenBrice/pharos-watch/issues/210";
      }
      return "";
    };

    const plan = buildIncidentPlan(
      { key: "codeql-scan", title: "CodeQL scan did not run", outcome: "failure", runbook: "docs/runbooks/workflow-incidents.md" },
      baseEnv,
    );
    const result = reconcileIncidentIssue(plan, { gh });

    expect(result).toEqual({
      action: "upsert",
      executed: true,
      result: "created",
      matched: [210],
      primary: 210,
      created: 210,
      closed: [],
    });
    expect(calls.map((c) => `${c[0]} ${c[1]}`)).toEqual(["api --paginate", "issue create", "api --paginate"]);
  });

  it("handles >1.5 MiB paginated gh api output without hitting Node default 1 MiB maxBuffer", () => {
    const shimDir = mkdtempSync(join(tmpdir(), "fake-gh-bin-"));
    tempDirs.push(shimDir);
    const fakeGhPath = join(shimDir, "gh");
    writeFileSync(
      fakeGhPath,
      `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "api") {
  const bigBody = "x".repeat(20_000);
  const page = Array.from({ length: 80 }, (_, idx) => ({
    number: idx + 1,
    title: "Other issue " + idx,
    body: bigBody,
    user: { login: "human" },
  }));
  const payload = Buffer.from(JSON.stringify([page]), "utf8");
  let offset = 0;
  while (offset < payload.length) {
    offset += fs.writeSync(1, payload, offset, payload.length - offset);
  }
} else {
  process.exit(1);
}
`,
      "utf8",
    );
    chmodSync(fakeGhPath, 0o755);

    const scriptPath = resolve(process.cwd(), "scripts/ci/upsert-incident-issue.ts");
    const stdout = execFileSync(
      process.execPath,
      [
        "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
        scriptPath,
        "--key",
        "codeql-scan",
        "--title",
        "CodeQL scan did not run",
        "--outcome",
        "success",
        "--execute",
        "--json",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, ...baseEnv, PATH: `${shimDir}${delimiter}${process.env.PATH ?? ""}` },
      },
    );
    const parsed = JSON.parse(stdout) as { reconciliation: { result: string; executed: boolean; closed: number[] } };
    expect(parsed.reconciliation).toMatchObject({ result: "closed", executed: true, closed: [] });
  });

  it("runs directly under bare Node 24 without tsx in dry-run JSON mode", () => {
    const scriptPath = resolve(process.cwd(), "scripts/ci/upsert-incident-issue.ts");
    const stdout = execFileSync(
      process.execPath,
      [
        "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
        scriptPath,
        "--key",
        "codeql-scan",
        "--title",
        "CodeQL scan did not run",
        "--outcome",
        "failure",
        "--runbook",
        "docs/runbooks/workflow-incidents.md",
        "--json",
      ],
      { encoding: "utf8", env: { ...process.env, ...baseEnv } },
    );
    const parsed = JSON.parse(stdout) as { plan: { marker: string; action: string }; reconciliation: { result: string; executed: boolean } };
    expect(parsed.plan.marker).toBe("<!-- pharos-incident:codeql-scan -->");
    expect(parsed.plan.action).toBe("upsert");
    expect(parsed.reconciliation).toMatchObject({ result: "dry-run", executed: false });
  });
});


describe("registered incident CLI modes", () => {
  const bot = { login: "github-actions[bot]" };

  it("shares one paginated snapshot and continues after a failed write", () => {
    using _log = vi.spyOn(console, "log").mockImplementation(() => {});
    const batch = makeTempFile("batch.json", JSON.stringify([
      { key: "worker-heavy-oom", outcome: "failure" },
      { key: "worker-capacity-headroom", outcome: "success" },
      { key: "worker-dlq-unavailable", outcome: "failure" },
      { key: "dead-letter-queue-depth", outcome: "unavailable" },
    ]));
    const gh = vi.fn((...args: string[]) => {
      if (args[0] === "api") return JSON.stringify([[{ number: 31, user: bot, body: buildIncidentMarker("worker-capacity-headroom") }]]);
      if (args.includes("Worker heavy OOM kill observed")) throw new Error("failed write");
      return "https://github.com/example/repo/issues/90";
    });
    runIncidentCli(["--batch", batch], baseEnv, gh);
    expect(gh).not.toHaveBeenCalled();
    expect(() => runIncidentCli(["--batch", batch, "--execute"], baseEnv, gh)).toThrow("worker-heavy-oom");
    expect(gh.mock.calls.map(args => args.slice(0, 2).join(" "))).toEqual([
      "api --paginate", "issue create", "issue close", "issue create",
    ]);
    expect(gh.mock.calls[2][2]).toBe("31");
  });

  it("rejects duplicate keys and conflicting flags before looking up issues", () => {
    const row = { key: "cron-liveness", outcome: "success" };
    const batch = makeTempFile("batch.json", JSON.stringify([row, row]));
    const gh = vi.fn(() => "");
    expect(() => runIncidentCli(["--batch", batch, "--execute"], baseEnv, gh)).toThrow("Duplicate");
    expect(() => runIncidentCli(["--read-open", "--key", row.key, "--execute"], baseEnv, gh)).toThrow("--read-open");
    expect(gh).not.toHaveBeenCalled();
  });

  it("reads only the oldest exact bot marker and propagates scan failures", () => {
    const body = buildIncidentMarker("registry-drift") + "\nreview me";
    using output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const args = ["--read-open", "--key", "registry-drift"];
    runIncidentCli(args, baseEnv, () => JSON.stringify([[
      { number: 1, user: bot, body: "wrong", title: "Registry differs from outside sources" },
      { number: 2, user: bot, body, pull_request: {} },
      { number: 3, user: { login: "human" }, body },
      { number: 5, user: bot, body: body + " duplicate" },
      { number: 4, user: bot, body },
    ]]));
    expect(output).toHaveBeenCalledWith(body);
    expect(() => runIncidentCli(args, baseEnv, () => "")).toThrow("empty output");
  });
});
