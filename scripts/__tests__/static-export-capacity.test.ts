import { describe, expect, it } from "vitest";
import {
  classifyStaticRouteFile,
  countDocumentsReferencingChunks,
  projectStaticRouteCapacity,
  summarizeStaticRouteFamilies,
} from "../lib/static-export-capacity.mts";

describe("static-export-capacity", () => {
  it("classifies entity, chain, compare, stablecoin, depeg, and freezewatch families and drops retired stablecoin-yield", () => {
    expect(classifyStaticRouteFile("out/entities/circle-internet-financial/index.html")).toEqual({
      family: "entity-profile",
      routeKey: "circle-internet-financial",
    });
    expect(classifyStaticRouteFile("out/chains/ethereum/index.html")).toEqual({
      family: "chain-profile",
      routeKey: "ethereum",
    });
    expect(classifyStaticRouteFile("out/compare/usdt-tether-vs-usdc-circle/index.html")).toEqual({
      family: "compare-detail",
      routeKey: "usdt-tether-vs-usdc-circle",
    });
    expect(classifyStaticRouteFile("out/stablecoin/usdc-circle/index.html")).toEqual({
      family: "stablecoin-detail",
      routeKey: "usdc-circle",
    });
    expect(classifyStaticRouteFile("out/depeg/usdc-2023-03-11/index.html")).toEqual({
      family: "depeg-event",
      routeKey: "usdc-2023-03-11",
    });
    expect(classifyStaticRouteFile("out/freezewatch/usdt/index.html")).toEqual({
      family: "freezewatch-subhub",
      routeKey: "usdt",
    });

    // Hub pages, Next RSC __next.* helper directories, and /depeg/archive/ are not dynamic leaves.
    expect(classifyStaticRouteFile("out/entities/index.html")).toBeNull();
    expect(classifyStaticRouteFile("out/entities/__next.entities/__PAGE__.txt")).toBeNull();
    expect(classifyStaticRouteFile("out/chains/index.html")).toBeNull();
    expect(classifyStaticRouteFile("out/chains/__next.chains/__PAGE__.txt")).toBeNull();
    expect(classifyStaticRouteFile("out/compare/index.html")).toBeNull();
    expect(classifyStaticRouteFile("out/compare/__next.compare/__PAGE__.txt")).toBeNull();
    expect(classifyStaticRouteFile("out/depeg/archive/index.html")).toBeNull();

    // Retired stablecoin-yield family is no longer registered.
    const yieldRoute = classifyStaticRouteFile("out/stablecoin/usdc-circle/yield/index.html");
    expect(yieldRoute?.family).not.toBe("stablecoin-yield");
  });

  it("summarizes route families and projects headroom accurately", () => {
    const summary = summarizeStaticRouteFamilies([
      { rel: "out/entities/circle/index.html", size: 100 },
      { rel: "out/entities/circle/index.txt", size: 50 },
      { rel: "out/entities/tether/index.html", size: 120 },
      { rel: "out/chains/ethereum/index.html", size: 200 },
      { rel: "out/compare/usdt-tether-vs-usdc-circle/index.html", size: 300 },
    ]);
    expect(summary.find((row) => row.family === "entity-profile")).toEqual({
      family: "entity-profile",
      routeCount: 2,
      fileCount: 3,
      totalBytes: 270,
      averageFilesPerRoute: 1.5,
      averageBytesPerRoute: 135,
    });
    expect(summary.find((row) => row.family === "chain-profile")?.routeCount).toBe(1);
    expect(summary.find((row) => row.family === "compare-detail")?.routeCount).toBe(1);

    expect(projectStaticRouteCapacity({
      totalFiles: 10_000,
      fileLimit: 20_000,
      minimumHeadroomRatio: 0.25,
      averageFilesPerRoute: 4,
    })).toEqual({
      fileHeadroom: 10_000,
      headroomRatio: 0.5,
      targetMaximumFiles: 15_000,
      filesUntilHeadroomFloor: 5_000,
      routesUntilHardLimit: 2_500,
      routesUntilHeadroomFloor: 1_250,
    });

    expect(countDocumentsReferencingChunks(["<script src=a.js>", "<script src=b.js>"], ["a.js"])).toBe(1);
  });
});
