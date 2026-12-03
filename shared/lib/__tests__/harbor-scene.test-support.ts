import { URL as NodeURL } from "node:url";
import type { HarborSceneInput } from "../harbor-scene";
import { readGzipJsonFixture } from "./gzip-fixture.test-support";

// The Node URL alias keeps Vitest's jsdom asset transform from rewriting the file URL.
/** Live `/api/chains` payload of 2026-10-12, trimmed to the fields the harbor reads. */
export const HARBOR_LIVE = readGzipJsonFixture<HarborSceneInput>(
  new NodeURL("./fixtures/harbor-chains-2026-10-12.json.gz", import.meta.url),
);

/** The same world with every supply figure multiplied (growth fixtures). */
export function scaleHarborInput(input: HarborSceneInput, factor: number): HarborSceneInput {
  return {
    ...input,
    globalTotalUsd: input.globalTotalUsd == null ? null : input.globalTotalUsd * factor,
    chainAttributedTotalUsd: input.chainAttributedTotalUsd == null ? null : input.chainAttributedTotalUsd * factor,
    unattributedTotalUsd: input.unattributedTotalUsd == null ? null : input.unattributedTotalUsd * factor,
    chains: input.chains.map((c) => ({
      ...c,
      totalUsd: c.totalUsd * factor,
      topStablecoins: c.topStablecoins.map((row) => ({ ...row, supplyUsd: row.supplyUsd * factor })),
    })),
  };
}
