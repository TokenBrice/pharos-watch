import { describe, expect, it } from "vitest";
import { CURATED_MULTICHAIN_SUPPLY_IDS } from "../curated-multichain-supply-ids";
import { isKinesisWrapperSupplyId } from "../kinesis-wrapper-supply";
import { selectCuratedAggregateOnchainSupplyProbeContracts } from "../onchain-supply-probe";
import { TRACKED_STABLECOINS } from "../stablecoins/registry";
import { isKinesisWrapperSupplyId as isPerimeterWrapper } from "../supply-perimeter-changes";

describe("supply attribution IDs", () => {
  it("matches every accepted multi-contract roster and contains no other IDs", () => {
    const expected = TRACKED_STABLECOINS
      .filter((meta) => (selectCuratedAggregateOnchainSupplyProbeContracts(meta)?.length ?? 0) > 1)
      .map(({ id }) => id);
    expect([...CURATED_MULTICHAIN_SUPPLY_IDS]).toStrictEqual(expected.sort());
  });

  it("keeps the same two Kinesis exceptions across the entire catalog", () => {
    const ids = TRACKED_STABLECOINS.map(({ id }) => id);
    const wrappers = ids.filter(isKinesisWrapperSupplyId).sort();
    expect(wrappers).toStrictEqual(ids.filter(isPerimeterWrapper).sort());
    expect(wrappers).toStrictEqual(["kag-kinesis", "kau-kinesis"]);
    expect(isKinesisWrapperSupplyId("unknown")).toBe(false);
  });
});
