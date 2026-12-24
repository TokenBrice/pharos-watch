// Nightly tier: PR coverage retained by shared/lib/__tests__/safety-score-v9-access-posture.test.ts
import { expect, it } from "vitest";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { resolveBlacklistStatus } from "@shared/lib/report-card-blacklist-matchers";
import { v9TestClockSec } from "../../test-helpers/v9-fixed-input";
import { compileCeilingCard as compile, compileFullRegistryCards, mechanismLapseTimes, reviewDatedOn } from "./safety-score-v9-reserve-admission.test-support";

// The FreezeWatch chip and the Access freeze line must state the same verdict for every active asset. The rule itself, a
// current freeze review outranks control capabilities, stays in shared/lib/__tests__/safety-score-v9-access-posture.test.ts.
it("publishes the FreezeWatch verdict of every active asset as its freeze line", () => {
  const cards = compileFullRegistryCards();
  const accepted = { true: ["direct"], false: ["none-known"], possible: ["possible"], inherited: ["upstream", "possible"] };
  const differing = cards.flatMap((card) => {
    const verdict = String(resolveBlacklistStatus(ACTIVE_META_BY_ID.get(card.id)!)) as keyof typeof accepted;
    const { freezeExposure, freezeLookthrough } = card.accessPosture;
    // Only a reviewed reserve graph may add an upstream freeze the coin's own review does not name.
    return accepted[verdict].includes(freezeExposure) || (freezeLookthrough && freezeExposure === "upstream")
      ? [] : [[card.id, verdict, freezeExposure]];
  });
  expect(cards).toHaveLength(ACTIVE_META_BY_ID.size);
  expect(differing).toEqual([]);
}, 180_000);

// Every real age-only expired review, compiled expired and with its review dated inside the age budget at the same clock.
// The PR-tier cases for this and the next sweep are in safety-score-v9-fact-set-backing.test.ts.
it("caps every real age-only expired review at its own admission (v10.48)", () => {
  const sec = v9TestClockSec();
  const day = new Date((sec - 2 * 86_400) * 1_000).toISOString().slice(0, 10);
  let capped = 0;
  for (const meta of ACTIVE_META_BY_ID.values()) {
    const review = meta.reserveReview;
    if (review?.scope !== "full-composition" || review.confidence !== "verified" || !review.compositionAsOf) continue;
    const expired = compile(meta, sec);
    if (expired.card.reserveCompositionAdmission?.reasons.join() !== "beyond-age-budget") continue;
    const ceiling = expired.facts.expiredReviewedAdmittedReserveScore;
    if (ceiling === undefined) { // v10.48 does not apply: tracked-asset row, observation-dated composition or report coverage
      expect([expired.facts.gaps.some((gap) => gap.reasonCode === "missing-reserve-composition"),
        meta.reserves!.some((row) => row.coinId) || Boolean(review.observations?.length) ||
        meta.proofOfReserves?.latestReport?.coverage != null], meta.id).toEqual([true, true]);
      continue;
    }
    const admitted = compile(reviewDatedOn(meta, day), sec);
    expect(ceiling, meta.id).toBeCloseTo(admitted.reserves, 6);
    expect(expired.reserves, meta.id).toBeLessThanOrEqual(admitted.reserves + 1e-6);
    capped++;
  }
  expect(capped).toBeGreaterThanOrEqual(20);
}, 60_000);

it("never raises Backing when a separately dated mechanism review lapses (#2785)", () => {
  let lapses = 0;
  const rises: unknown[] = [];
  for (const meta of ACTIVE_META_BY_ID.values()) {
    const lapseTimes = mechanismLapseTimes(meta.id);
    if (lapseTimes.size < 2) continue;
    for (const sec of lapseTimes) {
      const [before, at, after] = [sec - 1, sec, sec + 1].map((clock) => compile(meta, clock).backing);
      if ((after ?? 0) > (before ?? 0) || (at === null) !== (after === null)) rises.push([meta.id, sec, before, at, after]);
      if (before !== null && after !== null) lapses++;
    }
  }
  expect(rises).toEqual([]);
  expect(lapses).toBeGreaterThanOrEqual(80);
}, 180_000);
