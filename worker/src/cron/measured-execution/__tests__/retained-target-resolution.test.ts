import { describe, expect, it } from "vitest";

import type { DexMeasuredExecutionTarget } from "@shared/types/measured-execution";
import { buildPoolFingerprint } from "../../../lib/dex-market-primitives/pool-normalization";
import { buildMeasuredPoolDirectionKey as directionKey } from "../inventory";
import {
  buildDexMeasuredTargetFingerprintIndex,
  resolveDexMeasuredTargetForRetainedPool as resolveTarget,
} from "../retained-target-resolution";

const CADC = "0x043eb4b75d0805c43d7c834902e335621983cf03";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const POOL = "base:0x09da4832d34bebbb55783340d5bede7a70f5c48e";

function target(
  poolId = POOL,
  retainedTvlUsd = 156_900,
): DexMeasuredExecutionTarget {
  return {
    schemaVersion: "dex-measured-target-v1",
    targetId: `target:${poolId}`,
    stablecoinId: "cadc-cad-coin",
    adapterProfileId: "aerodrome-slipstream-quoter-v2",
    protocol: "aerodrome-slipstream",
    chain: "base",
    poolId,
    poolTokenAddresses: [CADC, USDC],
    tokenIn: {
      address: CADC,
      symbol: "CADC",
      decimals: 18,
      referencePriceUsd: 0.711,
      trackedAssetId: "cadc-cad-coin",
    },
    tokenOut: {
      address: USDC,
      symbol: "USDC",
      decimals: 6,
      referencePriceUsd: 1,
      trackedAssetId: "usdc-circle",
    },
    tickSpacing: 10,
    retainedTvlUsd,
    retainedPoolPriceUsd: 0.711,
    capturedAt: 1_785_084_000,
  };
}

describe("retained measured-target resolution", () => {
  it("prefers an exact physical-pool target regardless of fingerprint ambiguity", () => {
    const exact = target();
    const sibling = target("base:0x1111111111111111111111111111111111111111", 156_950);
    const exactTargets = new Map([
      [directionKey(exact.stablecoinId, exact.poolId), exact],
      [directionKey(sibling.stablecoinId, sibling.poolId), sibling],
    ]);

    expect(
      resolveTarget({
        stablecoinId: exact.stablecoinId,
        retainedPoolId: exact.poolId,
        retainedTvlUsd: 1,
        adapterProfileId: exact.adapterProfileId,
        exactTargets,
        fingerprintTargets: buildDexMeasuredTargetFingerprintIndex(exactTargets.values()),
      }),
    ).toBe(exact);
  });

  it("uses exactly one same-pair candidate inside the bounded TVL window", () => {
    const matching = target();
    const dustSibling = target("base:0x1111111111111111111111111111111111111111", 1.13);
    const targets = new Map([
      [directionKey(matching.stablecoinId, matching.poolId), matching],
      [directionKey(dustSibling.stablecoinId, dustSibling.poolId), dustSibling],
    ]);
    const fingerprint = buildPoolFingerprint("base", "aerodrome", [CADC, USDC])!;
    const common = {
      stablecoinId: "cadc-cad-coin",
      retainedPoolId: "base:defillama:provider-uuid",
      retainedPoolFingerprint: fingerprint,
      retainedTvlUsd: 157_000,
      adapterProfileId: matching.adapterProfileId,
      exactTargets: targets,
      fingerprintTargets: buildDexMeasuredTargetFingerprintIndex(targets.values()),
    };

    expect(resolveTarget(common)).toBe(matching);
    expect(resolveTarget({ ...common, retainedPoolFingerprint: undefined })).toBeNull();
    expect(resolveTarget({ ...common, retainedPoolId: "base:unmatched-physical-pool" })).toBeNull();
    expect(
      resolveTarget({
        ...common,
        retainedTvlUsd: 160_000,
      }),
    ).toBeNull();
  });

  it("fails closed when two physical targets fit the fingerprint and TVL window", () => {
    const first = target();
    const second = target("base:0x1111111111111111111111111111111111111111", 157_100);
    const targets = new Map([
      [directionKey(first.stablecoinId, first.poolId), first],
      [directionKey(second.stablecoinId, second.poolId), second],
    ]);

    expect(
      resolveTarget({
        stablecoinId: first.stablecoinId,
        retainedPoolId: "base:defillama:provider-uuid",
        retainedPoolFingerprint: buildPoolFingerprint("base", "aerodrome", [CADC, USDC])!,
        retainedTvlUsd: 157_000,
        adapterProfileId: first.adapterProfileId,
        exactTargets: targets,
        fingerprintTargets: buildDexMeasuredTargetFingerprintIndex(targets.values()),
      }),
    ).toBeNull();
  });

  it("does not replace an exact pool's wrong adapter with a fingerprint candidate", () => {
    const exact = target();
    const sibling = { ...target("base:other"), adapterProfileId: "uniswap-v3-quoter-v2" as const };
    expect(resolveTarget({
      stablecoinId: exact.stablecoinId,
      retainedPoolId: exact.poolId,
      retainedTvlUsd: exact.retainedTvlUsd,
      adapterProfileId: sibling.adapterProfileId,
      exactTargets: new Map([[directionKey(exact.stablecoinId, exact.poolId), exact]]),
      fingerprintTargets: buildDexMeasuredTargetFingerprintIndex([sibling]),
    })).toBeNull();
  });

  it("includes the exact drift threshold and excludes its next representable value", () => {
    const matching = target(POOL, 9);
    const input = {
      stablecoinId: matching.stablecoinId,
      retainedPoolId: "base:defillama:provider-uuid",
      retainedPoolFingerprint: buildPoolFingerprint("base", "aerodrome", [CADC, USDC])!,
      retainedTvlUsd: 8,
      adapterProfileId: matching.adapterProfileId,
      exactTargets: new Map(),
      fingerprintTargets: buildDexMeasuredTargetFingerprintIndex([matching]),
      maxTvlRelativeDrift: 0.125,
    };
    expect(resolveTarget(input)).toBe(matching);
    matching.retainedTvlUsd = 9 + Number.EPSILON * 8;
    expect(resolveTarget(input)).toBeNull();
  });

  it("rejects invalid retained TVL, candidate TVL, and drift independently", () => {
    const matching = target(POOL, 8);
    const input = {
      stablecoinId: matching.stablecoinId,
      retainedPoolId: "base:defillama:provider-uuid",
      retainedPoolFingerprint: buildPoolFingerprint("base", "aerodrome", [CADC, USDC])!,
      retainedTvlUsd: 8,
      adapterProfileId: matching.adapterProfileId,
      exactTargets: new Map(),
      fingerprintTargets: buildDexMeasuredTargetFingerprintIndex([matching]),
    };
    expect(resolveTarget(input)).toBe(matching);
    for (const invalid of [0, -1, NaN, Infinity]) {
      expect(resolveTarget({ ...input, retainedTvlUsd: invalid })).toBeNull();
      matching.retainedTvlUsd = invalid;
      expect(resolveTarget(input)).toBeNull();
      matching.retainedTvlUsd = 8;
    }
    for (const invalid of [-1, NaN, Infinity]) {
      expect(resolveTarget({ ...input, maxTvlRelativeDrift: invalid })).toBeNull();
    }
    expect(resolveTarget({ ...input, maxTvlRelativeDrift: 0 })).toBe(matching);
  });
});
