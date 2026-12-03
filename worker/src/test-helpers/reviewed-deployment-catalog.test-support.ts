import { vi } from "vitest";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type * as StablecoinRegistry from "@shared/lib/stablecoins/registry";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";

type ReviewedDeploymentCatalog = Record<string, Pick<StablecoinMeta, "contracts" | "bridgeRouteRisk">>;

// Accepted-path observations predate the October inventory expansion and the
// JTRSY Solana reclassification. Keep that reviewed input explicit: never invent
// identities or supply for newly discovered deployments to make fixtures pass.
export const REVIEWED_DEPLOYMENT_CATALOG = readGzipJsonFixture<ReviewedDeploymentCatalog>(
  new URL("./fixtures/reviewed-deployment-catalog-e11c86961.json.gz", import.meta.url),
);

vi.mock("@shared/lib/stablecoins/registry", async (importOriginal) => {
  const actual = await importOriginal<typeof StablecoinRegistry>();
  // Mock factories are hoisted before static value imports initialize.
  const { readGzipJsonFixture } = await import("@shared/lib/__tests__/gzip-fixture.test-support");
  const reviewed = readGzipJsonFixture<ReviewedDeploymentCatalog>(
    new URL("./fixtures/reviewed-deployment-catalog-e11c86961.json.gz", import.meta.url),
  );
  const pin = (coins: readonly StablecoinMeta[]) => coins.map((coin) =>
    reviewed[coin.id] ? { ...coin, ...structuredClone(reviewed[coin.id]) } : coin,
  );
  const active = pin(actual.ACTIVE_STABLECOINS);
  const tracked = pin(actual.TRACKED_STABLECOINS);
  const readable = pin(actual.READABLE_STABLECOINS);
  return {
    ...actual,
    ACTIVE_STABLECOINS: active,
    ACTIVE_META_BY_ID: new Map(active.map((coin) => [coin.id, coin])),
    TRACKED_STABLECOINS: tracked,
    TRACKED_META_BY_ID: new Map(tracked.map((coin) => [coin.id, coin])),
    READABLE_STABLECOINS: readable,
    READABLE_META_BY_ID: new Map(readable.map((coin) => [coin.id, coin])),
  };
});
