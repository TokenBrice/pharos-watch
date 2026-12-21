import { describe, expect, it } from "vitest";
import { buildDigestTriggerRecord, formatDigestTriggerRate } from "@/lib/digest";
import type { DigestArchiveEntry, DigestNextTrigger } from "@shared/types/digest";

type Outcome = NonNullable<DigestArchiveEntry["forwardLookOutcomes"]>[number];
const trigger = (id: string, metric: DigestNextTrigger["metric"]): DigestNextTrigger => ({
  id, label: id, metric, comparator: "gte", thresholdLabel: "t", rationale: "r", detail: "d",
});
const outcome = (triggerId: string, status: Outcome["status"], extra: Partial<Outcome> = {}): Outcome => ({
  id: `o:${triggerId}`, triggerId, label: triggerId, status, detail: "d", ...extra,
});

describe("buildDigestTriggerRecord", () => {
  it("deduplicates multi-day chains, counts pending only on latest daily, and reads outcome.metric", () => {
    const record = buildDigestTriggerRecord([
      { digestType: "weekly", generatedAt: 400, nextTriggers: [], forwardLookOutcomes: null },
      {
        digestType: "daily", generatedAt: 300, nextTriggers: [trigger("t:psi", "psi-score")],
        forwardLookOutcomes: [outcome("t:depeg", "hit", { metric: "depeg-bps", sourceDate: "2026-10-02" }), outcome("t:psi", "pending", { metric: "psi-score", sourceDate: "2026-10-02" })],
      },
      {
        digestType: "daily", generatedAt: 200, nextTriggers: [trigger("t:depeg", "depeg-bps"), trigger("t:psi", "psi-score")],
        forwardLookOutcomes: [
          outcome("t:depeg", "pending", { metric: "depeg-bps", sourceDate: "2026-10-01" }),
          outcome("t:psi", "pending", { metric: "psi-score", sourceDate: "2026-10-01" }),
          outcome("t:m", "missed", { metric: "psi-score", sourceDate: "2026-10-01" }),
          outcome("t:e", "expired", { metric: "depeg-bps", sourceDate: "2026-10-01" }),
        ],
      },
    ]);
    expect(record).toMatchObject({ total: 4, hit: 1, missed: 1, expired: 1, pending: 1, resolved: 3, hitRate: 1 / 3 });
    expect(record.buckets.map((b) => b.key)).toEqual(["depeg-bps", "psi-score"]);
    expect(record.buckets[0]).toMatchObject({ total: 2, hit: 1, expired: 1, resolved: 2, hitRate: 0.5 });
  });

  it("retains unavailable outcomes without diluting hit rate and deduplicates reruns", () => {
    const record = buildDigestTriggerRecord([
      {
        nextTriggers: [trigger("a", "depeg-bps"), trigger("b", "depeg-bps")],
        forwardLookOutcomes: [outcome("a", "hit", { sourceDate: "2026-10-01" }), outcome("b", "unavailable", { sourceDate: "2026-10-01" }), outcome("u", "unavailable")],
      },
      { nextTriggers: [], forwardLookOutcomes: [outcome("a", "hit", { sourceDate: "2026-10-01" })] },
    ]);
    expect(record).toMatchObject({ total: 3, unavailable: 2, resolved: 1, hitRate: 1, unclassifiedCount: 1 });
    expect(record.buckets).toEqual([
      expect.objectContaining({ key: "depeg-bps", total: 2, unavailable: 1, resolved: 1, hitRate: 1 }),
      expect.objectContaining({ key: "unknown", total: 1, unavailable: 1, resolved: 0, hitRate: null }),
    ]);
  });

  it("does not invent a rate when no outcome has resolved", () => {
    const record = buildDigestTriggerRecord([{ nextTriggers: [trigger("g", "bank-run-gauge")], forwardLookOutcomes: [outcome("g", "pending")] }]);
    expect(record.hitRate).toBeNull();
    expect(formatDigestTriggerRate(record.hitRate)).toBe("—");
    expect(formatDigestTriggerRate(Number.NaN)).toBe("—");
  });
});
