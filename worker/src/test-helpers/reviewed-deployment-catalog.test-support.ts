import { vi } from "vitest";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type * as StablecoinRegistry from "@shared/lib/stablecoins/registry";
import type * as WorkerRuntimeRegistry from "@shared/lib/stablecoins/worker-runtime-registry";
import { readGzipJsonFixture } from "@shared/lib/__tests__/gzip-fixture.test-support";

type ReviewedDeploymentCatalog = Record<string, Pick<StablecoinMeta, "contracts" | "bridgeRouteRisk">>;

// Accepted-path observations predate the October inventory expansion and the
// JTRSY Solana reclassification. Keep that reviewed input explicit: never invent
// identities or supply for newly discovered deployments to make fixtures pass.
export const REVIEWED_DEPLOYMENT_CATALOG = readGzipJsonFixture<ReviewedDeploymentCatalog>(
  new URL("./fixtures/reviewed-deployment-catalog-e11c86961.json.gz", import.meta.url),
);

// Mock factories are hoisted before static value imports initialize.
async function pinReviewed<T extends Record<string, unknown>>(actual: T): Promise<T> {
  const { readGzipJsonFixture } = await import("@shared/lib/__tests__/gzip-fixture.test-support");
  const reviewed = readGzipJsonFixture<ReviewedDeploymentCatalog>(
    new URL("./fixtures/reviewed-deployment-catalog-e11c86961.json.gz", import.meta.url),
  );
  const pin = (coin: StablecoinMeta) => reviewed[coin.id] ? { ...coin, ...structuredClone(reviewed[coin.id]) } : coin;
  const pinned: Record<string, unknown> = { ...actual };
  for (const [key, value] of Object.entries(actual)) {
    if (key.endsWith("_STABLECOINS")) pinned[key] = (value as StablecoinMeta[]).map(pin);
    if (key.endsWith("_META_BY_ID")) pinned[key] = new Map([...(value as Map<string, StablecoinMeta>)].map(([id, coin]) => [id, pin(coin)]));
  }
  return pinned as T;
}

vi.mock("@shared/lib/stablecoins/registry", async (importOriginal) => pinReviewed(await importOriginal<typeof StablecoinRegistry>()));
vi.mock("@shared/lib/stablecoins/worker-runtime-registry", async (importOriginal) => pinReviewed(await importOriginal<typeof WorkerRuntimeRegistry>()));
