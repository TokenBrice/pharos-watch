import { describe, expect, it } from "vitest";
import { evaluateDexDriftOwner, renderDexDriftOwner } from "../ci/check-dex-drift-owner";

const nowSec = Date.parse("2026-12-24T12:00:00Z") / 1000;
const flag = "chain-tvl-drop:pulsechain";
const candidate = { flag, baselineValue: 9_808_083.4, observedValue: 6_477_423.3, consecutiveRuns: 4 };
const accepted = { flag, baselineValue: candidate.baselineValue, reviewedAt: "2026-12-20", expiresAt: "2026-12-30" };
const verdict = (coverage: object, patch = {}) =>
  evaluateDexDriftOwner([{ id: 7, started_at: nowSec - 600, coverage: JSON.stringify(coverage), ...patch }], nowSec);

describe("DEX drift owner", () => {
  it("lists standing cohort drops and leaves other drift series out", () => {
    const standing = verdict({ qualityDriftFlags: ["measured-balance-drop", flag], qualityDriftCandidates: [candidate] });
    expect(standing).toMatchObject({ status: "standing", drops: [{ flag, runs: 4, expiredReview: null }] });
    expect(renderDexDriftOwner(standing)).toContain("| `chain-tvl-drop:pulsechain` | $9,808,083 | $6,477,423 | 4 | none |");
    expect(verdict({ qualityDriftFlags: ["measured-balance-drop"] }).status).toBe("clear");
  });

  it("honours a current review, reopens an expired one and respects an accepted level", () => {
    const coverage = { qualityDriftFlags: [], qualityDriftCandidates: [candidate], qualityDriftAccepted: [accepted] };
    expect(verdict(coverage).status).toBe("clear");
    const expired = { ...coverage, qualityDriftAccepted: [{ ...accepted, expiresAt: "2026-12-24" }] };
    expect(renderDexDriftOwner(verdict(expired))).toContain("| expired 2026-12-24 |");
    expect(verdict({ ...expired, qualityDriftRebaselined: [{ flag }] }).status).toBe("clear");
  });

  it("never reads missing, stale or malformed evidence as clear", () => {
    const flags = { qualityDriftFlags: [] };
    expect([
      evaluateDexDriftOwner(null, nowSec), evaluateDexDriftOwner([], nowSec), verdict(flags, { started_at: nowSec - 4 * 3_600 }),
      verdict(flags, { started_at: nowSec + 1 }), verdict(flags, { coverage: "{" }), verdict({}), verdict({ ...flags, qualityDriftAccepted: [null] }),
    ].map(({ status, reason }) => [status, reason])).toEqual([
      "d1-read-failed", "measured-run-missing", "measured-run-stale", "run-identity-invalid",
      "coverage-unreadable", "coverage-unreadable", "coverage-unreadable",
    ].map((reason) => ["unavailable", reason]));
  });
});
