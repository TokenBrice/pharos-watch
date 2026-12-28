import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { evaluateDexDriftOwner as evaluate, renderDexDriftOwner as render } from "../ci/check-dex-drift-owner";

const nowSec = Date.parse("2026-12-24T12:00:00Z") / 1000;
const flag = "chain-tvl-drop:pulsechain";
const clear = { qualityDriftFlags: [], qualityDriftMetrics: { previousPriceObservationCoins: 211 } };
const standing = { ...clear, qualityDriftFlags: ["measured-balance-drop", flag],
  qualityDriftCandidates: [{ flag, baselineValue: 9_808_083.4, observedValue: 6_477_423.3, consecutiveRuns: 4 }] };
// The first run of a new retained-TVL epoch: runs 764478 and 764590 were standing, then restart.
const restart = { ...clear, qualityDriftMetrics: { previousPriceObservationCoins: null } };
const row = (coverage: object, hour = 0) => ({ id: 9 - hour, started_at: nowSec - 600 - hour * 3_600, coverage: JSON.stringify(coverage) });
const verdict = (runs: object[], issue: string | null = "") => evaluate(runs.map(row), issue, nowSec);

describe("DEX drift owner", () => {
  const issue = render(verdict([standing]));

  it("lists a cohort drop until the same comparison shows a recovery", () => {
    expect(issue).toContain("| `chain-tvl-drop:pulsechain` | $9,808,083 | $6,477,423 | 4 | none |");
    expect(issue).not.toContain("measured-balance-drop");
    expect(verdict([clear, standing], issue).status).toBe("clear");
  });

  it("keeps a listed drop whose baseline was discarded until a person closes the issue", () => {
    const kept = verdict([restart, standing], issue);
    expect(kept).toMatchObject({ status: "standing", carried: [expect.stringContaining("| 4 | no longer compared, not reviewed |")] });
    for (const runs of [[clear, restart, standing], [clear]]) expect(verdict(runs, render(kept)).carried).toEqual(kept.carried);
    const closed = verdict([restart, standing]);
    expect(closed.status).toBe("clear");
    expect(render(closed)).toContain(`before that restart: \`${flag}\``);
  });

  it("honours a current review, reopens an expired one and respects an accepted level", () => {
    const review = (expiresAt: string) => ({ ...clear, qualityDriftAccepted: [{ flag, expiresAt }] });
    expect(verdict([review("2026-12-30")]).status).toBe("clear");
    expect(render(verdict([review("2026-12-24")]))).toContain("| expired 2026-12-24 |");
    expect(verdict([{ ...review("2026-12-24"), qualityDriftRebaselined: [{ flag }] }]).status).toBe("clear");
  });

  it.each([
    ["issue-read-failed", [row(clear)], null], ["d1-read-failed", null], ["measured-run-missing", []], ["measured-run-stale", [row(clear, 4)]],
    ["run-identity-invalid", [row(clear, -1)]], ["coverage-unreadable", [row(clear), row({ ...clear, qualityDriftAccepted: [null] })]],
  ])("never reads %s as clear", (reason, rows, body: string | null = "") => {
    expect(evaluate(rows, body, nowSec)).toMatchObject({ status: "unavailable", reason });
  });

  it("runs in its own dex-drift-monitor workflow, decoupled from worker-memory-monitor", () => {
    const memoryWorkflow = readFileSync(".github/workflows/worker-memory-monitor.yml", "utf8");
    expect(memoryWorkflow).not.toContain("check-dex-drift-owner");
    expect(memoryWorkflow).not.toContain("dex-liquidity-drift");

    const dexWorkflowRaw = readFileSync(".github/workflows/dex-drift-monitor.yml", "utf8");
    const dexWorkflow = parseYaml(dexWorkflowRaw) as {
      permissions?: Record<string, string>;
      concurrency?: { group?: string; "cancel-in-progress"?: boolean };
      jobs: Record<string, {
        if?: string;
        permissions?: Record<string, string>;
        steps?: Array<{ run?: string; env?: Record<string, string>; with?: Record<string, string> }>;
      }>;
    };
    expect(dexWorkflow.permissions).toEqual({ contents: "read" });
    expect(dexWorkflow.concurrency).toEqual({ group: "dex-drift-monitor", "cancel-in-progress": false });
    const job = dexWorkflow.jobs["dex-drift"];
    expect(job.if).toContain("github.ref == 'refs/heads/main'");
    expect(job.permissions).toEqual({ contents: "read", issues: "write" });
    expect(job.steps?.some((step) => step.run?.includes("scripts/ci/check-dex-drift-owner.ts"))).toBe(true);
    expect(job.steps?.some((step) => step.with?.key === "dex-liquidity-drift")).toBe(true);
    expect(dexWorkflowRaw).toContain('.user.login == "github-actions[bot]"');
  });
});
