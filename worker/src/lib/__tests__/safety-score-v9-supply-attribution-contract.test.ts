import "../../test-helpers/reviewed-deployment-catalog.test-support";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { WM_SUPPLY_ATTRIBUTION_MAX_POST_CLOCK_SEC } from "@shared/lib/safety-score-v9-supply-attribution-journal";
import { WORKER_ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import currentJtrsyRisk from "@shared/data/stablecoins/domains/risk-review/jtrsy-anemoy.json";
import currentJtrsyCoin from "@shared/data/stablecoins/coins/jtrsy-anemoy.json";
import {
  ReviewedDeploymentUnitPartitionSchema,
  XautRepresentationGroupSupplyAttributionV2Schema,
  type ReviewedDeploymentSupplyObservation,
  type XautLockMintObservation,
  type XautRepresentationGroupSupplyAttributionV2,
} from "@shared/types/safety-score-v9-supply-attribution";
import {
  corruptWmDeploymentObservation,
  corruptXautObservation,
  makeWmDeploymentObservations,
  makeXautObservation,
  patchXautObservation,
} from "../../test-helpers/v9-fixed-input";
import {
  buildReviewedDeploymentRouteInventory,
  deriveReviewedDeploymentUnitPartition,
  expectedCentrifugeDeploymentIdentity,
  reviewedDeploymentAttributionValidationError,
  reviewedDeploymentObservationTimingIssue,
  reviewedDeploymentIdentityValidationError,
} from "../safety-score-v9/supply-attribution-contract";
import {
  buildXautRepresentationGroupInventory,
  buildXautTransparencySource,
  deriveXautRepresentationGroupSupplyAttribution,
  XAUT_CANONICAL_ROUTE_ID,
  XAUT_SUPPLY_ATTRIBUTION_MAX_AGE_SEC,
  xautLockMintIdentityValidationError,
  xautRepresentationGroupAttributionValidationError,
} from "../safety-score-v9/xaut-supply-attribution-contract";

const AGGREGATE_SUPPLY_USD = 87_020_618.58982982;
const REGISTRY_FINGERPRINT = "a".repeat(64);
const CLOCK_SEC = 1_784_881_340;

const RAW_SUPPLY_BY_ROUTE: Record<string, string> = {
  "ethereum:0x437cc33344a0b27a429f795ff6b469c72698b291": "86712798085682",
  "arbitrum:0x437cc33344a0b27a429f795ff6b469c72698b291": "88459935972",
  "base:0x437cc33344a0b27a429f795ff6b469c72698b291": "70802728527",
  "plume:0x437cc33344a0b27a429f795ff6b469c72698b291": "0",
  "solana:mzeroXDoBpRVhnEXBra27qzAMdxgpWVY3DzQW7xMVJp": "247794997129",
};

const BLOCK_TIME_BY_CHAIN: Record<string, number> = {
  ethereum: 1_784_881_319,
  arbitrum: 1_784_881_326,
  base: 1_784_881_327,
  plume: 1_784_881_328,
  solana: 1_784_881_315,
};

function observations(): ReviewedDeploymentSupplyObservation[] {
  return makeWmDeploymentObservations({
    clockSec: CLOCK_SEC,
    rawSupplyByRoute: RAW_SUPPLY_BY_ROUTE,
    blockTimeByChain: BLOCK_TIME_BY_CHAIN,
  });
}

function derive(rows = observations(), clockSec = CLOCK_SEC) {
  return deriveReviewedDeploymentUnitPartition({
    assetId: "wm-m0",
    aggregateSupplyUsd: AGGREGATE_SUPPLY_USD,
    registryFingerprint: REGISTRY_FINGERPRINT,
    scoringClockSec: clockSec,
    observations: rows,
  });
}

describe("reviewed deployment supply attribution contract", () => {
  it("preserves canonical unit packets and strict observed-zero wire constraints", () => {
    const attribution = derive()!;
    expect(stableJsonStringifyV1(ReviewedDeploymentUnitPartitionSchema.parse(attribution)))
      .toBe(stableJsonStringifyV1(attribution));
    const zeroRow = attribution.deployments.find(row => row.rawSupply === "0")!;
    expect(zeroRow.currentSupplyUsd).toBe(0);
    expect(ReviewedDeploymentUnitPartitionSchema.safeParse({ ...attribution, deployments: [zeroRow] }).success).toBe(false);
    for (const patch of [{ currentSupplyUsd: -1 }, { decimals: 37 }, { rawSupply: "01" }, { runtimeCodeSha256: "invalid" }, { extra: true }]) {
      expect(ReviewedDeploymentUnitPartitionSchema.safeParse({
        ...attribution, deployments: [{ ...zeroRow, ...patch }, ...attribution.deployments],
      }).success).toBe(false);
    }
    const padded = { ...zeroRow, routeId: ` ${zeroRow.routeId} ` };
    expect(ReviewedDeploymentUnitPartitionSchema.parse({
      ...attribution, deployments: [padded, ...attribution.deployments],
    }).deployments[0]!.routeId).toBe(zeroRow.routeId);
  });

  it("checks only the pinned deployment identity when an expected deployment is supplied", () => {
    const row = observations()[0]!;
    expect(
      reviewedDeploymentIdentityValidationError(row, "wm-m0", {
        chainId: row.chainId,
        contractAddress: row.contractAddress.toUpperCase(),
      }),
    ).toBeNull();
    expect(
      reviewedDeploymentIdentityValidationError(row, "wm-m0", {
        chainId: row.chainId,
        contractAddress: "0x000000000000000000000000000000000000dead",
      }),
    ).toBe(`reviewed deployment identity mismatch for ${row.routeId}`);
    expect(
      reviewedDeploymentIdentityValidationError(row, "wm-m0", {
        chainId: "base",
        contractAddress: row.contractAddress,
      }),
    ).toBe(`reviewed deployment identity mismatch for ${row.routeId}`);
  });

  it("allocates the accepted aggregate by exact route units and retains explicit zero", () => {
    const attribution = derive();
    expect(attribution).not.toBeNull();
    expect(attribution!.deployments.map((row) => row.routeId)).toEqual(
      [...attribution!.deployments.map((row) => row.routeId)].sort(),
    );
    expect(attribution!.deployments.reduce((sum, row) => sum + row.currentSupplyUsd, 0)).toBe(
      AGGREGATE_SUPPLY_USD,
    );
    expect(
      attribution!.deployments.find((row) => row.chainId === "plume"),
    ).toMatchObject({ rawSupply: "0", currentSupplyUsd: 0 });

    const rawUnitTotal = attribution!.deployments.reduce(
      (sum, row) => sum + Number(row.rawSupply) / 10 ** row.decimals,
      0,
    );
    expect(rawUnitTotal).not.toBeCloseTo(AGGREGATE_SUPPLY_USD, 3);
  });

  it("is deterministic across observation order", () => {
    expect(stableJsonStringifyV1(derive(observations().reverse()))).toBe(
      stableJsonStringifyV1(derive()),
    );
  });

  it.each([
    ["omitted route", () => observations().slice(1)],
    ["duplicate route", () => [...observations().slice(0, -1), observations()[0]!]],
    [
      "unexpected route",
      () => corruptWmDeploymentObservation(observations(), (_row, index) => index === 0, "routeId", "arbitrum:unexpected"),
    ],
    [
      "wrong chain",
      () => corruptWmDeploymentObservation(observations(), (_row, index) => index === 0, "chainId", "base"),
    ],
    [
      "wrong address",
      () => corruptWmDeploymentObservation(observations(), (_row, index) => index === 0, "contractAddress", "0x0000000000000000000000000000000000000001"),
    ],
    [
      "wrong decimals",
      () => corruptWmDeploymentObservation(observations(), (_row, index) => index === 0, "decimals", 18),
    ],
    [
      "malformed raw supply",
      () => corruptWmDeploymentObservation(observations(), (_row, index) => index === 0, "rawSupply", "-1"),
    ],
    ["all-zero raw supply", () => observations().map((row) => ({ ...row, rawSupply: "0" }))],
    [
      "wrong EVM code identity",
      () => corruptWmDeploymentObservation(observations(), (_row, index) => index === 0, "runtimeCodeSha256", "0".repeat(64)),
    ],
    [
      "wrong EVM implementation code identity",
      () => corruptWmDeploymentObservation(observations(), (_row, index) => index === 0, "implementationCodeSha256", "0".repeat(64)),
    ],
    [
      "missing block hash",
      () => corruptWmDeploymentObservation(observations(), (_row, index) => index === 0, "blockHash", ""),
    ],
    [
      "malformed Solana block hash",
      () => corruptWmDeploymentObservation(observations(), (row) => row.chainId === "solana", "blockHash", "0".repeat(44)),
    ],
    [
      "wrong Solana controller",
      () => corruptWmDeploymentObservation(observations(), (row) => row.chainId === "solana", "controllerAddress", "11111111111111111111111111111111"),
    ],
  ])("fails closed for %s", (_label, mutate) => {
    expect(derive(mutate())).toBeNull();
  });

  it("admits only bounded post-clock Solana finality", () => {
    const boundedSolana = observations().map((row) =>
      row.chainId === "solana" ? { ...row, blockTimeSec: CLOCK_SEC + 5 } : row,
    );
    expect(derive(boundedSolana)).not.toBeNull();

    const futureEvm = observations().map((row) =>
      row.chainId === "base" ? { ...row, blockTimeSec: CLOCK_SEC + 1 } : row,
    );
    expect(derive(futureEvm)).toBeNull();
    expect(
      reviewedDeploymentObservationTimingIssue({
        clockSec: CLOCK_SEC,
        captureStartedAtSec: Math.min(...futureEvm.map((row) => row.blockTimeSec)),
        captureEndedAtSec: Math.max(...futureEvm.map((row) => row.blockTimeSec)),
        observedAtSec: Math.max(...futureEvm.map((row) => row.blockTimeSec)),
        deployments: futureEvm,
      }),
    ).toEqual({
      code: "future-clock",
      failedRouteId: "base:0x437cc33344a0b27a429f795ff6b469c72698b291",
    });
    expect(reviewedDeploymentObservationTimingIssue({
      clockSec: CLOCK_SEC, captureStartedAtSec: CLOCK_SEC, captureEndedAtSec: CLOCK_SEC, observedAtSec: CLOCK_SEC, deployments: [],
    })).toEqual({ code: "invalid-envelope", failedRouteId: null });

    const allFuture = observations().map((row, index) => ({
      ...row,
      blockTimeSec: CLOCK_SEC + index + 1,
    }));
    expect(derive(allFuture)).toBeNull();

    const beyondJournalBound = observations().map((row) =>
      row.chainId === "solana"
        ? {
            ...row,
            blockTimeSec:
              CLOCK_SEC + WM_SUPPLY_ATTRIBUTION_MAX_POST_CLOCK_SEC + 1,
          }
        : row,
    );
    expect(
      reviewedDeploymentObservationTimingIssue({
        clockSec: CLOCK_SEC,
        captureStartedAtSec: Math.min(
          ...beyondJournalBound.map((row) => row.blockTimeSec),
        ),
        captureEndedAtSec: Math.max(
          ...beyondJournalBound.map((row) => row.blockTimeSec),
        ),
        observedAtSec: Math.max(
          ...beyondJournalBound.map((row) => row.blockTimeSec),
        ),
        deployments: beyondJournalBound,
      }),
    ).toEqual({
      code: "future-clock",
      failedRouteId:
        "solana:mzeroXDoBpRVhnEXBra27qzAMdxgpWVY3DzQW7xMVJp",
    });
  });

  it("rejects stale and cross-chain-skewed observations", () => {
    expect(derive(observations(), 1_784_883_129)).toBeNull();
    expect(
      derive(
        observations().map((row, index) =>
          index === 0 ? { ...row, blockTimeSec: 1_784_881_000 } : row,
        ),
      ),
    ).toBeNull();
  });

  it("admits a carried-forward packet for one further 30-minute cycle only (10.26)", () => {
    const oldest = Math.min(...observations().map((row) => row.blockTimeSec));
    const carry = (clockSec: number) => deriveReviewedDeploymentUnitPartition({
      assetId: "wm-m0", aggregateSupplyUsd: AGGREGATE_SUPPLY_USD, registryFingerprint: REGISTRY_FINGERPRINT,
      scoringClockSec: clockSec, observations: observations(), carriedForwardFromGenerationId: "gen-prior",
    });
    expect(derive(observations(), oldest + 1801)).toBeNull();
    expect(carry(oldest + 1801)).toMatchObject({ carriedForwardFromGenerationId: "gen-prior" });
    expect(carry(oldest + 3600)).not.toBeNull();
    expect(carry(oldest + 3601)).toBeNull();
  });

  it("ages every deployment independently and retains the oldest route on re-admission", () => {
    const rowsAtAge = (ageSec: number) => observations().map((row, index) => ({
      ...row, blockTimeSec: CLOCK_SEC - ageSec + (index === 0 ? 0 : 120),
    }));
    const accepted = derive(rowsAtAge(1800))!;
    expect(accepted).not.toBeNull();
    const expiredRows = rowsAtAge(1801);
    expect(derive(expiredRows)).toBeNull();
    expect(reviewedDeploymentObservationTimingIssue({
      clockSec: CLOCK_SEC, captureStartedAtSec: CLOCK_SEC - 1801,
      captureEndedAtSec: CLOCK_SEC - 1681, observedAtSec: CLOCK_SEC - 1681,
      deployments: expiredRows,
    })).toEqual({ code: "stale", failedRouteId: expiredRows[0]!.routeId });
    expect(reviewedDeploymentAttributionValidationError({
      assetId: "wm-m0", attribution: accepted, aggregateSupplyUsd: AGGREGATE_SUPPLY_USD,
      registryFingerprint: REGISTRY_FINGERPRINT, clockSec: CLOCK_SEC,
    })).toBeNull();
    expect(reviewedDeploymentAttributionValidationError({
      assetId: "wm-m0", attribution: accepted, aggregateSupplyUsd: AGGREGATE_SUPPLY_USD,
      registryFingerprint: REGISTRY_FINGERPRINT, clockSec: CLOCK_SEC + 1,
    })).toContain("stale");
  });

  it.each([
    ["route inventory", "route inventory mismatch"],
    ["registry fingerprint", "registry fingerprint mismatch"],
  ] as const)("invalidates a packet when %s identity drifts", (identity, expected) => {
    const attribution = derive()!;
    expect(
      reviewedDeploymentAttributionValidationError({
        assetId: "wm-m0",
        attribution: identity === "route inventory"
          ? { ...attribution, routeInventoryDigest: "0".repeat(64) }
          : attribution,
        aggregateSupplyUsd: AGGREGATE_SUPPLY_USD,
        registryFingerprint: identity === "registry fingerprint" ? "b".repeat(64) : REGISTRY_FINGERPRINT,
        clockSec: CLOCK_SEC,
      }),
    ).toContain(expected);
  });
});

const CENTRIFUGE_AGGREGATE_SUPPLY_USD = 51_033_069.79770032;

function centrifugeObservations(
  assetId = "jtrsy-anemoy",
): ReviewedDeploymentSupplyObservation[] {
  const inventory = buildReviewedDeploymentRouteInventory(assetId);
  if (!inventory) throw new Error(`Missing ${assetId} route inventory`);
  return inventory.routes.map((route, index) => {
    const identity = expectedCentrifugeDeploymentIdentity(
      assetId,
      route.routeId,
    );
    if (!identity) throw new Error(`Missing identity for ${route.routeId}`);
    const common = {
      routeId: route.routeId,
      chainId: route.chainId,
      contractAddress: route.contractAddress,
      decimals: route.decimals,
      rawSupply:
        route.chainId === "base" || route.chainId === "solana"
          ? "0"
          : (10n ** BigInt(route.decimals) * BigInt(index + 1)).toString(),
      blockNumberOrSlot: (43_000_000 + index).toString(),
      blockTimeSec: CLOCK_SEC - 30 + index,
    };
    return identity.runtime === "evm"
      ? {
          ...common,
          blockHash: `0x${(index + 1).toString(16).repeat(64)}`,
          runtimeCodeSha256: identity.runtimeCodeSha256,
          controllerAddress: identity.controllerAddress,
        }
      : {
          ...common,
          blockHash: "C".repeat(44),
          programOwner: identity.programOwner,
          mintAuthority: identity.mintAuthority,
          controllerAddress: identity.controllerAddress,
          controllerProgramOwner: identity.controllerProgramOwner,
        };
  });
}

function deriveCentrifuge(
  rows = centrifugeObservations(),
): ReturnType<typeof deriveReviewedDeploymentUnitPartition> {
  return deriveReviewedDeploymentUnitPartition({
    assetId: "jtrsy-anemoy",
    aggregateSupplyUsd: CENTRIFUGE_AGGREGATE_SUPPLY_USD,
    registryFingerprint: REGISTRY_FINGERPRINT,
    scoringClockSec: CLOCK_SEC,
    observations: rows,
  });
}

describe("Centrifuge burn/mint deployment supply attribution contract", () => {
  const metaById = WORKER_ACTIVE_META_BY_ID as unknown as Map<string, StablecoinMeta>;
  const historical = metaById.get("jtrsy-anemoy")!;
  beforeEach(() => metaById.set("jtrsy-anemoy", {
    ...historical, contracts: currentJtrsyCoin.contracts, bridgeRouteRisk: structuredClone(currentJtrsyRisk.bridgeRouteRisk),
  } as unknown as StablecoinMeta));
  afterEach(() => metaById.set("jtrsy-anemoy", historical));

  it("binds each supported asset to its complete official inventory", () => {
    expect(
      buildReviewedDeploymentRouteInventory("jtrsy-anemoy")!.routes,
    ).toHaveLength(currentJtrsyCoin.contracts.length);

    const attribution = deriveCentrifuge();
    expect(attribution).not.toBeNull();
    expect(
      attribution!.deployments.reduce(
        (sum, row) => sum + row.currentSupplyUsd,
        0,
      ),
    ).toBe(CENTRIFUGE_AGGREGATE_SUPPLY_USD);
    expect(
      attribution!.deployments.filter((row) => row.rawSupply === "0"),
    ).toEqual([
      expect.objectContaining({ chainId: "base", currentSupplyUsd: 0 }),
      expect.objectContaining({ chainId: "solana", currentSupplyUsd: 0 }),
    ]);
    expect(
      stableJsonStringifyV1(
        deriveCentrifuge(centrifugeObservations().reverse()),
      ),
    ).toBe(stableJsonStringifyV1(attribution));
  });

  it.each([
    [
      "an omitted Solana route",
      () =>
        centrifugeObservations().filter((row) => row.chainId !== "solana"),
    ],
    [
      "EVM runtime-code drift",
      () =>
        centrifugeObservations().map((row) =>
          row.chainId === "ethereum"
            ? { ...row, runtimeCodeSha256: "0".repeat(64) }
            : row,
        ),
    ],
    [
      "an unexpected proxy identity",
      () =>
        centrifugeObservations().map((row) =>
          row.chainId === "base"
            ? {
                ...row,
                implementationAddress:
                  "0x0000000000000000000000000000000000000001",
              }
            : row,
        ),
    ],
    [
      "Solana authority drift",
      () =>
        centrifugeObservations().map((row) =>
          row.chainId === "solana"
            ? {
                ...row,
                mintAuthority:
                  "11111111111111111111111111111111",
              }
            : row,
        ),
    ],
    [
      "a post-clock Solana observation",
      () =>
        centrifugeObservations().map((row) =>
          row.chainId === "solana"
            ? { ...row, blockTimeSec: CLOCK_SEC + 1 }
            : row,
        ),
    ],
  ])("fails closed for %s", (_label, mutate) => {
    expect(deriveCentrifuge(mutate())).toBeNull();
  });

  describe("unreviewed zero-supply deployment", () => {
    const assetId = "jtrsy-anemoy";
    let route = WORKER_ACTIVE_META_BY_ID.get(assetId)!.bridgeRouteRisk!.routes!.find(
      (candidate) => candidate.destinationChain === "solana",
    )!;
    let originalRoute = structuredClone(route);

    beforeEach(() => {
      route = WORKER_ACTIVE_META_BY_ID.get(assetId)!.bridgeRouteRisk!.routes!.find(
        candidate => candidate.destinationChain === "solana",
      )!;
      originalRoute = structuredClone(route);
      Object.assign(route, {
        reviewDisposition: "unresolved",
        semantics: "unknown",
        issuanceModel: "unknown",
      });
    });
    afterEach(() => Object.assign(route, originalRoute));

    function deriveJtrsy(rows = centrifugeObservations(assetId)) {
      return deriveReviewedDeploymentUnitPartition({
        assetId,
        aggregateSupplyUsd: CENTRIFUGE_AGGREGATE_SUPPLY_USD,
        registryFingerprint: REGISTRY_FINGERPRINT,
        scoringClockSec: CLOCK_SEC,
        observations: rows,
      });
    }

    it("preserves other deployment allocations with same-generation observed zero", () => {
      const attribution = deriveJtrsy()!;
      expect(attribution).not.toBeNull();
      expect(attribution.deployments.find((row) => row.chainId === "solana"))
        .toMatchObject({ rawSupply: "0", currentSupplyUsd: 0 });
      expect(attribution.deployments.reduce((sum, row) => sum + row.currentSupplyUsd, 0))
        .toBe(CENTRIFUGE_AGGREGATE_SUPPLY_USD);
      expect(reviewedDeploymentAttributionValidationError({
        assetId,
        attribution,
        aggregateSupplyUsd: CENTRIFUGE_AGGREGATE_SUPPLY_USD,
        registryFingerprint: REGISTRY_FINGERPRINT,
        clockSec: CLOCK_SEC,
      })).toBeNull();
      expect(route.reviewDisposition).toBe("unresolved");
    });

    it.each([
      ["an unreviewed deployment with even one raw unit", () => centrifugeObservations(assetId).map((row) =>
        row.chainId === "solana" ? { ...row, rawSupply: "1" } : row,
      )],
      ["an unobserved unreviewed deployment rather than assuming zero", () => centrifugeObservations(assetId).filter((row) =>
        row.chainId !== "solana",
      )],
    ] as const)("rejects %s", (_label, rows) => {
      expect(deriveJtrsy(rows())).toBeNull();
    });

    it("does not waive identity or freshness gates for an observed zero", () => {
      const rows = centrifugeObservations(assetId);
      expect(deriveJtrsy(rows.map((row) => row.chainId === "solana"
        ? { ...row, mintAuthority: "11111111111111111111111111111111" } : row,
      ))).toBeNull();
      expect(deriveJtrsy(rows.map((row) => row.chainId === "solana"
        ? { ...row, blockTimeSec: CLOCK_SEC - 10_000 } : row,
      ))).toBeNull();
    });
  });
});

const XAUT_AGGREGATE_SUPPLY_USD = 2_480_000_000;

function xautObservation(): XautLockMintObservation {
  return makeXautObservation({ clockSec: CLOCK_SEC });
}

describe("XAUT representation-group supply attribution contract", () => {
  it("preserves canonical XAUT packets and positive group wire constraints", () => {
    const attribution = deriveXautRepresentationGroupSupplyAttribution({
      aggregateSupplyUsd: XAUT_AGGREGATE_SUPPLY_USD,
      registryFingerprint: REGISTRY_FINGERPRINT,
      scoringClockSec: CLOCK_SEC,
      observation: xautObservation(),
    })!;
    expect(stableJsonStringifyV1(XautRepresentationGroupSupplyAttributionV2Schema.parse(attribution)))
      .toBe(stableJsonStringifyV1(attribution));
    for (const patch of [{ currentSupplyUsd: 0 }, { routeIds: [] }, { failureDomainKeys: [] }, { extra: true }]) {
      expect(XautRepresentationGroupSupplyAttributionV2Schema.safeParse({
        ...attribution, representationGroup: { ...attribution.representationGroup, ...patch },
      }).success).toBe(false);
    }
    expect(XautRepresentationGroupSupplyAttributionV2Schema.safeParse({
      ...attribution, canonical: { ...attribution.canonical, currentSupplyUsd: 0 },
    }).success).toBe(false);
    expect(XautRepresentationGroupSupplyAttributionV2Schema.safeParse({
      ...attribution, observation: { ...attribution.observation, canonicalTotalSupplyRaw: "01" },
    }).success).toBe(false);
  });

  it("binds all reviewed XAUt0 routes to one conserved group", () => {
    const inventory = buildXautRepresentationGroupInventory();
    expect(inventory).toMatchObject({
      assetId: "xaut-tether",
      representationId: "xaut0-omnichain",
      riskTier: "external-lock-mint",
      commonFailureDomainKeys: ["protocol:xaut0-omnichain"],
    });
    expect(inventory!.routes).toHaveLength(14);

    const attribution =
      deriveXautRepresentationGroupSupplyAttribution({
        aggregateSupplyUsd: XAUT_AGGREGATE_SUPPLY_USD,
        registryFingerprint: REGISTRY_FINGERPRINT,
        scoringClockSec: CLOCK_SEC,
        observation: xautObservation(),
      });
    expect(attribution).not.toBeNull();
    expect(
      attribution!.canonical.currentSupplyUsd +
        attribution!.representationGroup.currentSupplyUsd,
    ).toBe(XAUT_AGGREGATE_SUPPLY_USD);
    expect(
      attribution!.representationGroup.currentSupplyUsd /
        XAUT_AGGREGATE_SUPPLY_USD,
    ).toBeCloseTo(0.04849813227, 10);
    expect(attribution!.observedAtSec).toBe(CLOCK_SEC - 100);
    expect(attribution!.representationGroup.routeIds).toEqual(
      inventory!.routes.map((route) => route.routeId),
    );
    expect(
      attribution!.representationGroup.failureDomainKeys,
    ).toEqual([
      "contract:ethereum:0xb9c2321bb7d0db468f570d10a424d1cc8efd696c",
      "protocol:xaut0-omnichain",
    ]);
  });

  it.each<[
    string,
    (attribution: XautRepresentationGroupSupplyAttributionV2) => Partial<Parameters<typeof xautRepresentationGroupAttributionValidationError>[0]>,
    string,
  ]>([
    ["inventory", attribution => ({
      attribution: { ...attribution, routeInventoryDigest: "0".repeat(64) },
    }), "route inventory mismatch"],
    ["registry identity", () => ({
      registryFingerprint: "b".repeat(64),
    }), "registry identity mismatch"],
    ["observation freshness", attribution => ({
      clockSec: attribution.observedAtSec + XAUT_SUPPLY_ATTRIBUTION_MAX_AGE_SEC + 1,
    }), "observation time"],
    ["disclosure freshness", attribution => ({
      attribution: {
        ...attribution,
        observation: {
          ...attribution.observation,
          disclosure: {
            ...attribution.observation.disclosure,
            sourceTimestampSec: CLOCK_SEC - 172_801,
          },
        },
      },
    }), "disclosure time"],
    ["conservation", attribution => ({
      attribution: {
        ...attribution,
        representationGroup: {
          ...attribution.representationGroup,
          currentSupplyUsd: attribution.representationGroup.currentSupplyUsd + 1,
        },
      },
    }), "does not conserve"],
  ])("rejects %s drift", (_label, overrides, expected) => {
    const attribution =
      deriveXautRepresentationGroupSupplyAttribution({
        aggregateSupplyUsd: XAUT_AGGREGATE_SUPPLY_USD,
        registryFingerprint: REGISTRY_FINGERPRINT,
        scoringClockSec: CLOCK_SEC,
        observation: xautObservation(),
      })!;
    expect(
      xautRepresentationGroupAttributionValidationError({
        attribution,
        aggregateSupplyUsd: XAUT_AGGREGATE_SUPPLY_USD,
        registryFingerprint: REGISTRY_FINGERPRINT,
        clockSec: CLOCK_SEC,
        ...overrides(attribution),
      }),
    ).toContain(expected);
  });

  it.each([
    ["adapter endpoint", "adapterEndpointAddress", "0x0000000000000000000000000000000000000001"],
    ["treasury balance", "treasuryBalanceRaw", "94923429467"],
    ["quarantined disclosure supply", "disclosure.quarantinedRaw", "1"],
  ] as const)("rejects invalid %s", (_label, field, value) => {
    expect(deriveXautRepresentationGroupSupplyAttribution({
      aggregateSupplyUsd: XAUT_AGGREGATE_SUPPLY_USD,
      registryFingerprint: REGISTRY_FINGERPRINT,
      scoringClockSec: CLOCK_SEC,
      observation: corruptXautObservation(xautObservation(), field, value),
    })).toBeNull();
  });

  it("reconciles the disclosed circulating liability instead of the unissued treasury inventory", () => {
    const derive = (observation: XautLockMintObservation) =>
      deriveXautRepresentationGroupSupplyAttribution({
        aggregateSupplyUsd: XAUT_AGGREGATE_SUPPLY_USD,
        registryFingerprint: REGISTRY_FINGERPRINT,
        scoringClockSec: CLOCK_SEC,
        observation,
      });
    const validationError = (
      attribution: XautRepresentationGroupSupplyAttributionV2,
    ) =>
      xautRepresentationGroupAttributionValidationError({
        attribution,
        aggregateSupplyUsd: XAUT_AGGREGATE_SUPPLY_USD,
        registryFingerprint: REGISTRY_FINGERPRINT,
        clockSec: CLOCK_SEC,
      });
    const baseline = derive(xautObservation())!;
    // Tether's 2026-09-28 treasury mint after its daily disclosure snapshot.
    const treasuryMintRaw = 119_670_541_000n;
    const minted = derive(
      patchXautObservation(xautObservation(), {
        canonicalTotalSupplyRaw: (707_747_089_000n + treasuryMintRaw).toString(),
        treasuryBalanceRaw: (94_923_429_468n + treasuryMintRaw).toString(),
      }),
    );
    expect(minted).not.toBeNull();
    expect(validationError(minted!)).toBeNull();
    expect(minted!.canonical.currentSupplyUsd).toBe(
      baseline.canonical.currentSupplyUsd,
    );
    expect(minted!.representationGroup.currentSupplyUsd).toBe(
      baseline.representationGroup.currentSupplyUsd,
    );

    const circulatingDrift = patchXautObservation(xautObservation(), {
      canonicalTotalSupplyRaw: (707_747_089_000n + treasuryMintRaw).toString(),
    });
    expect(derive(circulatingDrift)).toBeNull();
    expect(
      validationError({ ...baseline, observation: circulatingDrift }),
    ).toContain("does not reconcile");
  });
});

describe("XAUT transparency source and route inventory fail closed", () => {
  const meta = WORKER_ACTIVE_META_BY_ID.get("xaut-tether")!;
  const config = meta.liveReservesConfig!;
  const originalConfig = structuredClone(config);
  const routes = meta.bridgeRouteRisk!.routes!;
  const originalRoutes = structuredClone(routes);
  const IDENTITY_MISMATCH =
    "XAUT disclosure, canonical token, treasury, or XAUt0 adapter identity mismatch";

  afterEach(() => {
    Object.assign(config, structuredClone(originalConfig));
    routes.splice(0, routes.length, ...structuredClone(originalRoutes));
  });

  it("fails closed when the transparency adapter config is not the pinned XAUT source", () => {
    const observation = xautObservation();
    Object.assign(config.params!, { currencyIso: "usd" });
    expect(buildXautTransparencySource()).toBeNull();
    expect(xautLockMintIdentityValidationError(observation)).toBe(IDENTITY_MISMATCH);
  });

  it("fails closed when the transparency source URL is unparseable or not the exact pinned endpoint", () => {
    const observation = xautObservation();
    const primary = config.inputs.primary;
    if (primary.kind !== "http-json") {
      throw new Error("Expected the pinned http-json transparency source");
    }
    primary.url = "not-a-url";
    expect(buildXautTransparencySource()).toBeNull();
    expect(xautLockMintIdentityValidationError(observation)).toBe(IDENTITY_MISMATCH);

    primary.url = "https://app.tether.to/transparency.json?network=mainnet";
    expect(buildXautTransparencySource()).toBeNull();
    expect(xautLockMintIdentityValidationError(observation)).toBe(IDENTITY_MISMATCH);
  });

  it("fails the representation-group inventory closed when its route shape drifts", () => {
    const observation = xautObservation();
    const canonicalRoute = routes.find((route) => route.id === XAUT_CANONICAL_ROUTE_ID)!;
    Object.assign(canonicalRoute, { routeClass: "third-party" });
    expect(buildXautRepresentationGroupInventory()).toBeNull();
    expect(deriveXautRepresentationGroupSupplyAttribution({
      aggregateSupplyUsd: XAUT_AGGREGATE_SUPPLY_USD,
      registryFingerprint: REGISTRY_FINGERPRINT,
      scoringClockSec: CLOCK_SEC,
      observation,
    })).toBeNull();

    Object.assign(canonicalRoute, { routeClass: "native" });
    const groupedRoute = routes.find((route) => route.representationId === "xaut0-omnichain")!;
    Object.assign(groupedRoute, { routeClass: "native" });
    expect(buildXautRepresentationGroupInventory()).toBeNull();
  });

  it("preserves the representation-group inventory and packet validation when a member route is retired", () => {
    const observation = xautObservation();
    const beforeInventory = buildXautRepresentationGroupInventory()!;
    const beforePacket = deriveXautRepresentationGroupSupplyAttribution({
      aggregateSupplyUsd: XAUT_AGGREGATE_SUPPLY_USD,
      registryFingerprint: REGISTRY_FINGERPRINT,
      scoringClockSec: CLOCK_SEC,
      observation,
    })!;
    const member = routes.find((route) => route.representationId === "xaut0-omnichain")!;
    Object.assign(member, {
      reviewDisposition: "retired",
      retiredReason: "Retired member route to verify pooled inventory preservation",
      scope: "unknown", routeClass: "unknown", issuanceModel: "unknown", semantics: "unknown", riskTier: "opaque-or-unknown",
    });
    const afterInventory = buildXautRepresentationGroupInventory();
    expect(afterInventory?.digest).toBe(beforeInventory.digest);
    expect(xautRepresentationGroupAttributionValidationError({
      attribution: beforePacket,
      aggregateSupplyUsd: XAUT_AGGREGATE_SUPPLY_USD,
      registryFingerprint: REGISTRY_FINGERPRINT,
      clockSec: CLOCK_SEC,
    })).toBeNull();
    expect(deriveXautRepresentationGroupSupplyAttribution({
      aggregateSupplyUsd: XAUT_AGGREGATE_SUPPLY_USD,
      registryFingerprint: REGISTRY_FINGERPRINT,
      scoringClockSec: CLOCK_SEC,
      observation,
    })?.routeInventoryDigest).toBe(beforeInventory.digest);
  });

  it("names a non-safe observation field as malformed rather than admitting it", () => {
    expect(xautLockMintIdentityValidationError(corruptXautObservation(
      xautObservation(), "blockNumber", Number.MAX_SAFE_INTEGER + 1,
    ))).toBe("Malformed XAUT lock/mint observation");
  });

  it("refuses to allocate a representation group from a non-positive aggregate", () => {
    expect(deriveXautRepresentationGroupSupplyAttribution({
      aggregateSupplyUsd: 0,
      registryFingerprint: REGISTRY_FINGERPRINT,
      scoringClockSec: CLOCK_SEC,
      observation: xautObservation(),
    })).toBeNull();
  });
});
