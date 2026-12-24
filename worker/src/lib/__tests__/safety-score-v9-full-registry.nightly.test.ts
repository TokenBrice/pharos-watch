// Nightly tier: PR coverage retained by shared/lib/__tests__/safety-score-v9-access-posture.test.ts
import { expect, it } from "vitest";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { resolveBlacklistStatus } from "@shared/lib/report-card-blacklist-matchers";
import { compileFullRegistryCards } from "./safety-score-v9-reserve-admission.test-support";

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
