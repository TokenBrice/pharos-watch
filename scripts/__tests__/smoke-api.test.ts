import { describe, expect, it, vi } from "vitest";
import { RedemptionBackstopsResponseSchema } from "@shared/types/redemption";
import { spawnSync } from "node:child_process";
import { ENDPOINT_DEFINITIONS, STRICT_CONTRACT_PATHS_LIST } from "@shared/lib/api-endpoints/definitions";
import {
  assertPathCoverage,
  CANARY_CONTRACT_SMOKE_PATHS,
  ENDPOINT_ASSERTIONS,
  resolveContractSmokePaths,
  STRICT_CONTRACT_SMOKE_PATHS,
} from "../maintenance/smoke-api.mjs";
import { ACCESS_HEADERS, jsonResponse, textResponse } from "./smoke-ops.test-support";
import {
  fetchJsonWithRetry,
  fetchOpsUiProxyStatus,
  fetchOpsUiProxyStatusWithRetry,
} from "../maintenance/smoke-ops.mjs";

function makeRedemptionBody(overrides: Record<string, unknown> = {}) {
  return {
    coins: {
      "cusd-cap": {
        stablecoinId: "cusd-cap",
        score: 88,
        dexLiquidityScore: 29,
        accessScore: 100,
        settlementScore: 100,
        executionCertaintyScore: 80,
        capacityScore: 100,
        outputAssetQualityScore: 80,
        costScore: 40,
        routeFamily: "basket-redeem",
        accessModel: "permissionless-onchain",
        settlementModel: "atomic",
        executionModel: "deterministic-basket",
        outputAssetType: "stable-basket",
        provider: "supply-full-model",
        sourceMode: "estimated",
        resolutionState: "resolved",
        routeStatus: "open",
        routeStatusSource: "static-config",
        holderEligibility: "any-holder",
        capacityConfidence: "heuristic",
        capacityProfile: {
          immediateUsd: 10_000_000,
          dailyLimitUsd: 5_000_000,
          queuedUsd: 12_000_000,
          eventualUsd: null,
          scoringUsd: 5_000_000,
          scoringHorizon: "daily",
          capacityProfileConfidence: "heuristic",
          modeledExitSizeUsd: 1_000_000,
        },
        capacityKind: "live-proxy-validated",
        freshnessKind: "verified-source-timestamp",
        capacityBasis: "issuer-term-redemption",
        capacitySemantics: "eventual-only",
        confidenceDetails: {
          capacityEvidenceQuality: 40,
          feeEvidenceQuality: 50,
          routeStatusFreshness: 60,
          holderCohortBreadth: 70,
          sourceQuality: 80,
          reviewedDocAgeDays: 30,
          reasons: ["heuristic capacity"],
        },
        sourceTimestamp: 1_699_999_900,
        sourceUrls: ["https://example.com/redemption.json"],
        settlementDelaySec: 3600,
        queueDepthUsd: 12_000_000,
        dailyLimitUsd: 5_000_000,
        minRedeemUsd: 100_000,
        liveHolderEligibility: "whitelisted-primary",
        feeConfidence: "undisclosed-reviewed",
        feeModelKind: "undisclosed-reviewed",
        modelConfidence: "low",
        immediateCapacityUsd: 10_000_000,
        immediateCapacityRatio: 1,
        eventualRedeemabilityScore: 72,
        feeBps: null,
        costScenarioScores: {
          retail: 30,
          activeUser: 40,
          institutional: null,
        },
        routeExitCorrelation: "independent-issuer-rail",
        queueEnabled: false,
        methodologyVersion: "1.1",
        updatedAt: 1_700_000_000,
        docs: {
          sources: [
            {
              label: "Docs",
              url: "https://example.com/docs",
              supports: ["route", "capacity"],
            },
          ],
        },
        ...overrides,
      },
    },
    methodology: {
      version: "1.1",
      versionLabel: "v1.1",
      currentVersion: "1.1",
      currentVersionLabel: "v1.1",
      changelogPath: "/methodology/redemption-backstops",
      asOf: 1_700_000_000,
      isCurrent: true,
      componentWeights: {
        access: 0.15,
        settlement: 0.15,
        executionCertainty: 0.2,
        capacity: 0.25,
        outputAssetQuality: 0.15,
        cost: 0.1,
      },
      routeFamilyCaps: {
        queueRedeem: 80,
        offchainIssuer: 65,
      },
    },
    updatedAt: 1_700_000_000,
  };
}

describe("smoke-api redemption backstop assertion", () => {
  it("accepts a valid redemption-backstops response", () => {
    expect(
      ENDPOINT_ASSERTIONS["/api/redemption-backstops"]({
        status: 200,
        body: makeRedemptionBody(),
      }),
    ).toBe("1 redemption entries");
  });

  it("rejects invalid enum values", () => {
    expect(() =>
      ENDPOINT_ASSERTIONS["/api/redemption-backstops"]({
        status: 200,
        body: makeRedemptionBody({ routeFamily: "bad-family" }),
      }),
    ).toThrow("routeFamily");
  });

  it("rejects malformed docs URLs", () => {
    expect(() =>
      ENDPOINT_ASSERTIONS["/api/redemption-backstops"]({
        status: 200,
        body: makeRedemptionBody({
          docs: {
            sources: [
              {
                label: "Docs",
                url: "not-a-url",
                supports: ["route"],
              },
            ],
          },
        }),
      }),
    ).toThrow();
  });

  it("rejects non-http source URLs", () => {
    expect(() =>
      ENDPOINT_ASSERTIONS["/api/redemption-backstops"]({
        status: 200,
        body: makeRedemptionBody({
          sourceUrls: ["ftp://example.com/redemption.json"],
        }),
      }),
    ).toThrow("http(s)");
  });

  it("rejects a failed route carrying an aggregate score through both smoke and the canonical schema", () => {
    const body = makeRedemptionBody({ resolutionState: "failed", score: 80 });
    expect(RedemptionBackstopsResponseSchema.safeParse(body).success).toBe(false);
    expect(() => ENDPOINT_ASSERTIONS["/api/redemption-backstops"]({ status: 200, body }))
      .toThrow("/api/redemption-backstops.coins.cusd-cap.score");
  });

  it("accepts a failed route with a null aggregate score", () => {
    expect(ENDPOINT_ASSERTIONS["/api/redemption-backstops"]({
      status: 200, body: makeRedemptionBody({ resolutionState: "failed", score: null }),
    })).toBe("1 redemption entries");
  });

  it.each(["routeStatus", "routeStatusSource", "holderEligibility"])(
    "requires %s on the wire even when the canonical schema supplies a default",
    (field) => {
      const body = makeRedemptionBody({ [field]: undefined });
      expect(RedemptionBackstopsResponseSchema.safeParse(body).success).toBe(true);
      expect(() => ENDPOINT_ASSERTIONS["/api/redemption-backstops"]({ status: 200, body })).toThrow(field);
    },
  );

  it.each(["provider", "methodologyVersion"])("rejects an empty %s", (field) => {
    expect(() => ENDPOINT_ASSERTIONS["/api/redemption-backstops"]({
      status: 200, body: makeRedemptionBody({ [field]: "" }),
    })).toThrow(field);
  });

  it("rejects an empty docs source label", () => {
    expect(() => ENDPOINT_ASSERTIONS["/api/redemption-backstops"]({
      status: 200,
      body: makeRedemptionBody({ docs: { sources: [{ label: "", url: "https://example.com/docs" }] } }),
    })).toThrow("docs.sources[0].label");
  });

  it("checks map-key identity beyond the former ten-entry sample", () => {
    const entry = makeRedemptionBody().coins["cusd-cap"];
    const body = {
      ...makeRedemptionBody(),
      coins: Object.fromEntries(Array.from({ length: 11 }, (_, index) => {
        const id = `coin-${index}`;
        return [id, { ...entry, stablecoinId: index === 10 ? "mismatched-id" : id }];
      })),
    };
    expect(() => ENDPOINT_ASSERTIONS["/api/redemption-backstops"]({ status: 200, body }))
      .toThrow("coins.coin-10.stablecoinId does not match map key");
  });

  it("rejects an empty coins map and methodology version", () => {
    const body = makeRedemptionBody();
    expect(() => ENDPOINT_ASSERTIONS["/api/redemption-backstops"]({
      status: 200, body: { ...body, coins: {} },
    })).toThrow("empty coins map");
    expect(() => ENDPOINT_ASSERTIONS["/api/redemption-backstops"]({
      status: 200, body: { ...body, methodology: { ...body.methodology, version: "" } },
    })).toThrow("methodology.version");
  });

  it.each([
    { label: "valid", overrides: {}, status: 0 },
    { label: "failed positive score", overrides: { resolutionState: "failed", score: 80 }, status: 1 },
  ])("validates a $label response with the smoke command's actual tsx loader", ({ overrides, status }) => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { readFileSync } from "node:fs";
      import { ENDPOINT_ASSERTIONS } from "./scripts/maintenance/smoke-api.mjs";
      console.log(ENDPOINT_ASSERTIONS["/api/redemption-backstops"]({
        status: 200, body: JSON.parse(readFileSync(0, "utf8")),
      }));
    `], { cwd: process.cwd(), input: JSON.stringify(makeRedemptionBody(overrides)), encoding: "utf8" });
    expect(result.status, result.stderr).toBe(status);
    if (status === 0) expect(result.stdout).toContain("1 redemption entries");
    else expect(result.stderr).toContain("Only resolved redemption routes can carry an aggregate score");
  });
});

describe("smoke-api depeg resolver review assertion", () => {
  const validReviewBody = {
    summary: {
      headline: {
        recoveryLikelihoodScoredCount: 2,
        durationScoredCount: 1,
      },
    },
    rows: [],
    methodology: {
      version: "2.0",
    },
  };

  it("accepts the v2 nested headline metrics", () => {
    expect(
      ENDPOINT_ASSERTIONS["/api/depeg-resolver-review"]({
        status: 200,
        body: validReviewBody,
      }),
    ).toBe("0 reviewed");
  });

  it("rejects legacy top-level summary metrics", () => {
    expect(() =>
      ENDPOINT_ASSERTIONS["/api/depeg-resolver-review"]({
        status: 200,
        body: {
          ...validReviewBody,
          summary: {
            recoveryLikelihoodScoredCount: 2,
            durationScoredCount: 1,
          },
        },
      }),
    ).toThrow("summary.headline");
  });
});

describe("smoke-api path scopes", () => {
  it("derives full public coverage from strict metadata without requesting site-only transports", () => {
    const publicPaths = resolveContractSmokePaths("full");
    expect(publicPaths).toEqual(ENDPOINT_DEFINITIONS
      .filter((endpoint) => endpoint.strictContract && endpoint.publicApiAccess !== "site-only")
      .map((endpoint) => endpoint.path));
    const siteOnlyPaths = ENDPOINT_DEFINITIONS
      .filter((endpoint) => endpoint.strictContract && endpoint.publicApiAccess === "site-only")
      .map((endpoint) => endpoint.path);
    expect(siteOnlyPaths.length).toBeGreaterThan(0);
    for (const path of siteOnlyPaths) {
      expect(STRICT_CONTRACT_PATHS_LIST).toContain(path);
      expect(publicPaths).not.toContain(path);
      expect(ENDPOINT_ASSERTIONS).not.toHaveProperty(path);
    }
  });

  it("resolves both full and canary scopes with assertion coverage", () => {
    const full = resolveContractSmokePaths("full");
    const canary = resolveContractSmokePaths("canary");

    expect(full).toEqual(STRICT_CONTRACT_SMOKE_PATHS);
    expect(canary).toEqual(CANARY_CONTRACT_SMOKE_PATHS);

    expect(() => assertPathCoverage(full, ENDPOINT_ASSERTIONS)).not.toThrow();
    expect(() => assertPathCoverage(canary, ENDPOINT_ASSERTIONS)).toThrow("Smoke assertion drift detected");
    expect(() => assertPathCoverage(canary, ENDPOINT_ASSERTIONS, { allowExtraAssertions: true })).not.toThrow();
  });
});

describe("fetchOpsUiProxyStatus", () => {
  it("retries the proxied status request with a bootstrapped Access cookie after a 401", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ error: "Unauthorized" }, 401, { "set-cookie": "CF_Authorization=ui-session; Expires=Sun, 05 Apr 2026 12:51:17 GMT; Path=/; Secure; SameSite=none" }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ overallStatus: "degraded" }, 200),
      );

    const result = await fetchOpsUiProxyStatus(
      "https://ops.pharos.watch/api/admin/status",
      ACCESS_HEADERS,
      { fetchImpl: fetchMock },
    );

    expect(result.retriedWithCookie).toBe(true);
    expect(result.cookieHeader).toBe("CF_Authorization=ui-session");
    expect(result.proxiedStatus.response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      headers: {
        "CF-Access-Client-Id": "id",
        "CF-Access-Client-Secret": "secret",
      },
    });
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      headers: {
        Accept: "application/json",
        Cookie: "CF_Authorization=ui-session",
      },
    });
  });

  it("does not retry a 401 when only non-Access cookies are present", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({ error: "Unauthorized" }, 401, { "set-cookie": "cf_clearance=bot-cookie; Path=/; Secure" }),
    );

    const result = await fetchOpsUiProxyStatus(
      "https://ops.pharos.watch/api/admin/status",
      ACCESS_HEADERS,
      { fetchImpl: fetchMock },
    );

    expect(result.retriedWithCookie).toBe(false);
    expect(result.cookieHeader).toBe("cf_clearance=bot-cookie");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("fetchOpsUiProxyStatusWithRetry", () => {
  it.each<{ body: string; status: number }>([
    { status: 502, body: "bad gateway" },
    { status: 504, body: "gateway timeout" },
  ])("retries a transient proxied $status once before failing the smoke", async ({ status, body }) => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        textResponse(body, status),
      )
      .mockResolvedValueOnce(
        jsonResponse({ overallStatus: "degraded" }, 200),
      );
    const sleepMock = vi.fn().mockResolvedValue(undefined);
    const onRetry = vi.fn();

    const result = await fetchOpsUiProxyStatusWithRetry(
      "https://ops.pharos.watch/api/admin/status",
      ACCESS_HEADERS,
      {
        fetchImpl: fetchMock,
        retryCount: 1,
        retryDelayMs: 2_000,
        sleepImpl: sleepMock,
        onRetry,
      },
    );

    expect(result.proxiedStatus.response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleepMock).toHaveBeenCalledWith(2_000);
    expect(onRetry).toHaveBeenCalledWith({
      attemptNumber: 1,
      retryCount: 1,
      retryDelayMs: 2_000,
      status,
    });
  });

  it("uses the default retry budget when proxied 504s persist", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        textResponse("gateway timeout", 504),
      )
      .mockResolvedValueOnce(
        textResponse("gateway timeout", 504),
      )
      .mockResolvedValueOnce(
        jsonResponse({ overallStatus: "healthy" }, 200),
      );
    const sleepMock = vi.fn().mockResolvedValue(undefined);

    const result = await fetchOpsUiProxyStatusWithRetry(
      "https://ops.pharos.watch/api/admin/status",
      ACCESS_HEADERS,
      {
        fetchImpl: fetchMock,
        sleepImpl: sleepMock,
      },
    );

    expect(result.proxiedStatus.response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleepMock).toHaveBeenCalledTimes(2);
    expect(sleepMock).toHaveBeenNthCalledWith(1, 2_000);
    expect(sleepMock).toHaveBeenNthCalledWith(2, 2_000);
  });

  it("still returns the last failure when the proxied 504 persists after the retry budget", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        textResponse("gateway timeout", 504),
      )
      .mockResolvedValueOnce(
        textResponse("gateway timeout", 504),
      )
      .mockResolvedValueOnce(
        textResponse("gateway timeout", 504),
      );
    const sleepMock = vi.fn().mockResolvedValue(undefined);

    const result = await fetchOpsUiProxyStatusWithRetry(
      "https://ops.pharos.watch/api/admin/status",
      ACCESS_HEADERS,
      {
        fetchImpl: fetchMock,
        retryDelayMs: 2_000,
        sleepImpl: sleepMock,
      },
    );

    expect(result.proxiedStatus.response.status).toBe(504);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleepMock).toHaveBeenCalledTimes(2);
  });
});

describe("fetchJsonWithRetry", () => {
  it("retries transient direct ops 500 responses before returning success", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ error: "warming" }, 500),
      )
      .mockResolvedValueOnce(
        jsonResponse({ dryRun: true }, 200),
      );
    const sleepMock = vi.fn().mockResolvedValue(undefined);
    const onRetry = vi.fn();

    const result = await fetchJsonWithRetry(
      "https://ops-api.pharos.watch/api/remediate-blacklist-amount-gaps?dryRun=true&stablecoin=USDT&chainId=optimism&limit=1",
      { "CF-Access-Client-Id": "id" },
      {
        fetchImpl: fetchMock,
        requestInit: { method: "POST", body: "{}" },
        retryCount: 1,
        retryDelayMs: 2_000,
        sleepImpl: sleepMock,
        onRetry,
      },
    );

    expect(result.response.status).toBe(200);
    expect(result.body).toEqual({ dryRun: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      body: "{}",
      headers: { "CF-Access-Client-Id": "id" },
      redirect: "manual",
    });
    expect(sleepMock).toHaveBeenCalledWith(2_000);
    expect(onRetry).toHaveBeenCalledWith({
      attemptNumber: 1,
      retryCount: 1,
      retryDelayMs: 2_000,
      status: 500,
    });
  });

  it("does not retry direct ops authorization failures", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({ error: "Unauthorized" }, 401),
    );
    const sleepMock = vi.fn().mockResolvedValue(undefined);

    const result = await fetchJsonWithRetry(
      "https://ops-api.pharos.watch/api/status",
      { "CF-Access-Client-Id": "id" },
      { fetchImpl: fetchMock, sleepImpl: sleepMock },
    );

    expect(result.response.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleepMock).not.toHaveBeenCalled();
  });
});
