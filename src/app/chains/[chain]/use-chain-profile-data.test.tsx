// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChainsResponse } from "@shared/types/chains";
import { RatioSchema } from "@shared/types/ratio";
import { makeChain, makeCoin } from "@/hooks/__tests__/chain-profile-fixtures";

const { useChainDetailMock } = vi.hoisted(() => ({
  useChainDetailMock: vi.fn(),
}));

vi.mock("@/hooks/api-hooks", () => ({
  useChainDetail: useChainDetailMock,
}));

import { useChainProfileData } from "./use-chain-profile-data";

const SNAPSHOT_SEC = 1_710_500_000;

function makeResponse(overrides: Partial<ChainsResponse> = {}): ChainsResponse {
  return {
    chains: [makeChain({ totalUsd: 500_000_000 })],
    globalTotalUsd: 500_000_000,
    chainAttributedTotalUsd: 500_000_000,
    unattributedTotalUsd: 0,
    globalChange24hPct: RatioSchema.parse(0),
    globalChange7dPct: RatioSchema.parse(0),
    globalChange30dPct: RatioSchema.parse(0),
    chainDetail: {
      chainId: "ethereum",
      totalUsd: 500_000_000,
      coins: [makeCoin()],
    },
    updatedAt: SNAPSHOT_SEC,
    healthMethodologyVersion: "1.5",
    _meta: {
      updatedAt: SNAPSHOT_SEC,
      ageSeconds: 60,
      status: "fresh",
      dependencies: {
        reportCards: {
          status: "fresh",
          updatedAt: SNAPSHOT_SEC,
          ageSeconds: 60,
        },
      },
      safetyScoreIdentity: null,
    },
    ...overrides,
  };
}

function makeQuery(data: ChainsResponse | undefined, overrides: Record<string, unknown> = {}) {
  return {
    data,
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
    dataUpdatedAt: data ? SNAPSHOT_SEC * 1_000 : 0,
    meta: data?._meta ?? null,
    ...overrides,
  };
}

describe("useChainProfileData", () => {
  beforeEach(() => {
    useChainDetailMock.mockReset();
  });

  it("uses the Worker detail rows and total as the page model authority", () => {
    const payload = makeResponse({
      chains: [makeChain({ totalUsd: 1_500_000_000 })],
      chainDetail: {
        chainId: "ethereum",
        totalUsd: 777_000_000,
        coins: [
          makeCoin({ id: "usdc-circle", supplyUsd: 375_000_000, chainShare: RatioSchema.parse(0.75) }),
          makeCoin({ id: "usdt-tether", supplyUsd: 125_000_000, chainShare: RatioSchema.parse(0.25) }),
        ],
      },
    });
    useChainDetailMock.mockReturnValue(makeQuery(payload));

    const { result } = renderHook(() => useChainProfileData("ethereum"));

    expect(result.current.chain).toBe(payload.chains[0]);
    expect(result.current.totalUsd).toBe(777_000_000);
    expect(result.current.coins).toBe(payload.chainDetail?.coins);
  });

  it("keeps absent detail unavailable and preserves an observed zero detail total", () => {
    useChainDetailMock.mockReturnValue(makeQuery(makeResponse({ chainDetail: undefined })));
    const { result, rerender } = renderHook(() => useChainProfileData("ethereum"));
    expect(result.current.totalUsd).toBeNull();
    useChainDetailMock.mockReturnValue(makeQuery(makeResponse({
      chainDetail: { chainId: "ethereum", totalUsd: 0, coins: [] },
    })));
    rerender();
    expect(result.current.totalUsd).toBe(0);
  });

  it("confirms a missing chain only after the Worker response is available", () => {
    useChainDetailMock.mockReturnValue(makeQuery(makeResponse({ chains: [], chainDetail: undefined })));

    const { result } = renderHook(() => useChainProfileData("ethereum"));

    expect(result.current.chain).toBeNull();
    expect(result.current.canConfirmMissingChain).toBe(true);
    expect(result.current.hasAnyData).toBe(true);
    expect(result.current.coins).toEqual([]);
  });

  it("distinguishes a coverage-listed wholly unavailable chain from a registry absence", () => {
    const supplyCoverage = {
      aggregateUnavailableAssetCount: 1,
      chainUnavailableObservationCount: 2,
      chainIdsWithUnavailableObservations: ["ethereum"],
    };
    useChainDetailMock.mockReturnValue(makeQuery(makeResponse({
      chains: [], chainDetail: undefined, supplyCoverage,
    })));
    const { result } = renderHook(() => useChainProfileData("ethereum"));
    expect(result.current.chain).toBeNull();
    expect(result.current.supplyUnavailable).toBe(true);
    expect(result.current.canConfirmMissingChain).toBe(false);
    expect(result.current.supplyCoverage).toBe(supplyCoverage);
  });

  it("reports initial loading before the chain response arrives", () => {
    useChainDetailMock.mockReturnValue(makeQuery(undefined, { isLoading: true }));

    const { result } = renderHook(() => useChainProfileData("ethereum"));

    expect(result.current.isInitialLoading).toBe(true);
    expect(result.current.hasAnyData).toBe(false);
    expect(result.current.routeError).toBeNull();
  });

  it("surfaces a chain response error without inventing detail data", () => {
    const responseError = new Error("chains unavailable");
    useChainDetailMock.mockReturnValue(makeQuery(undefined, {
      isError: true,
      error: responseError,
    }));

    const { result } = renderHook(() => useChainProfileData("ethereum"));

    expect(result.current.routeError).toBe(responseError);
    expect(result.current.canConfirmMissingChain).toBe(false);
    expect(result.current.coins).toEqual([]);
  });

});
