import { describe, expect, it } from "vitest";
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
});
