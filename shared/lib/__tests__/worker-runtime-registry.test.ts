import { describe, expect, it } from "vitest";
import {
  ACTIVE_IDS,
  ACTIVE_META_BY_ID,
  ACTIVE_STABLECOINS,
  FROZEN_IDS,
  PRE_LAUNCH_STABLECOINS,
  READABLE_IDS,
  TRACKED_STABLECOINS,
  TRACKED_SOURCE_COINS,
} from "../stablecoins/registry";
import {
  WORKER_ACTIVE_IDS,
  WORKER_ACTIVE_LIVE_RESERVE_CIRCUIT_SOURCES,
  WORKER_ACTIVE_META_BY_ID,
  WORKER_FROZEN_IDS,
  WORKER_PRE_LAUNCH_STABLECOINS,
  WORKER_READABLE_IDS,
  WORKER_TRACKED_META_BY_ID,
} from "../stablecoins/worker-runtime-registry";
import { deriveEffectiveDependencies } from "../dependency-derivation";
import { WORKER_RUNTIME_LINK_LABELS } from "../stablecoins/worker-runtime-projection";

import { CORE_AGGREGATE_ACTIVE_STABLECOINS } from "../stablecoins/aggregate-registry";
import { WORKER_CORE_AGGREGATE_ACTIVE_IDS } from "../stablecoins/worker-aggregate-registry";

describe("Worker runtime stablecoin registry", () => {
  it("preserves HTTP identity, peg, lifecycle and core-aggregate field contracts", () => {
    for (const coin of TRACKED_STABLECOINS) {
      const projected = WORKER_TRACKED_META_BY_ID.get(coin.id)!;
      for (const field of ["id", "name", "symbol", "geckoId", "status", "commodityOunces"] as const) {
        expect(projected[field], `${coin.id}.${field}`).toEqual(coin[field]);
      }
    }
    expect(WORKER_CORE_AGGREGATE_ACTIVE_IDS)
      .toEqual(new Set(CORE_AGGREGATE_ACTIVE_STABLECOINS.map((coin) => coin.id)));
  });

  it("preserves complete reserve, classification and public-Worker inputs", () => {
    for (const coin of TRACKED_STABLECOINS) {
      const projected = WORKER_TRACKED_META_BY_ID.get(coin.id);
      expect(projected, coin.id).toBeDefined();
      for (const field of ["liveReservesConfig", "flags", "reserves", "obituary", "variantKind", "yieldConfig", "llamaId", "cmcSlug"] as const) {
        expect(projected?.[field], `${coin.id}.${field}`).toEqual(coin[field]);
      }
      if (coin.liveReservesConfig) expect(projected?.reserveReview, coin.id).toEqual(coin.reserveReview);
    }
  });

  it("keeps XO active without the former vault reader or reserve link", () => {
    const xo = WORKER_ACTIVE_META_BY_ID.get("xo-exodus")!;
    expect(TRACKED_SOURCE_COINS.find((coin) => coin.id === xo.id)?.liveReservesConfig?.suspended?.reviewBy).toBeDefined();
    expect(xo.liveReservesConfig).toBeUndefined();
    expect(xo.reserveReview?.knownUnknownExposurePct).toBe(100);
    expect(deriveEffectiveDependencies(ACTIVE_META_BY_ID.get(xo.id)!)).toEqual([]);
    expect(WORKER_ACTIVE_META_BY_ID.get("usdk-kast")?.liveReservesConfig?.adapter).toBe("m0-solana-wrapper");
  });

  it("preserves replay-sidecar identity, dependency, peg-history, and documentation inputs", () => {
    expect([...WORKER_TRACKED_META_BY_ID.keys()]).toEqual(TRACKED_STABLECOINS.map((coin) => coin.id));
    for (const coin of TRACKED_STABLECOINS) {
      const projected = WORKER_TRACKED_META_BY_ID.get(coin.id)!;
      for (const field of ["id", "name", "symbol", "geckoId", "variantOf", "pegReferenceId", "protocolSlug", "launchDate"] as const) {
        expect(projected[field], `${coin.id}.${field}`).toEqual(coin[field]);
      }
      expect(projected.pegScoreCoverage?.startDate, coin.id).toEqual(coin.pegScoreCoverage?.startDate);
      expect(projected.proofOfReserves, coin.id).toEqual(coin.proofOfReserves ? {
        url: coin.proofOfReserves.url, provider: coin.proofOfReserves.provider,
      } : undefined);
      expect(projected.links, coin.id).toEqual(coin.links
        ?.filter(({ label }, index) => index === 0 || WORKER_RUNTIME_LINK_LABELS.has(label))
        .map(({ label, url }) => ({ label, url })));
      expect(projected.dependencies, coin.id).toEqual(
        coin.dependencies?.map(({ id, weight }) => ({ id, weight })),
      );
      expect(projected.contracts, coin.id).toEqual(coin.contracts?.map(({ kind, chain, address, decimals, amountEncoding }) => ({
        ...(kind != null ? { kind } : {}), chain, address, decimals,
        ...(amountEncoding != null ? { amountEncoding } : {}),
      })));
    }
  });

  it("preserves active, pre-launch, frozen, readable, and live-reserve circuit membership", () => {
    expect(WORKER_ACTIVE_IDS).toEqual(ACTIVE_IDS);
    expect([...WORKER_ACTIVE_META_BY_ID.keys()]).toEqual([...ACTIVE_META_BY_ID.keys()]);
    expect(WORKER_PRE_LAUNCH_STABLECOINS.map((coin) => coin.id)).toEqual(
      PRE_LAUNCH_STABLECOINS.map((coin) => coin.id),
    );
    expect(WORKER_FROZEN_IDS).toEqual(FROZEN_IDS);
    expect(WORKER_READABLE_IDS).toEqual(READABLE_IDS);
    expect(new Set(WORKER_ACTIVE_LIVE_RESERVE_CIRCUIT_SOURCES)).toEqual(
      new Set(
        ACTIVE_STABLECOINS
          .map((coin) => coin.liveReservesConfig)
          .filter((config): config is NonNullable<(typeof ACTIVE_STABLECOINS)[number]["liveReservesConfig"]> =>
            config != null,
          )
          .map((config) => `live-reserves:${config.breakerScope ?? config.adapter}`),
      ),
    );
  });
});
