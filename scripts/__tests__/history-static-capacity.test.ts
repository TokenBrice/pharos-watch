import { describe, expect, it, vi } from "vitest";
import { classifyStaticRouteFile, summarizeStaticRouteFamilies } from "../lib/static-export-capacity.mts";
import { METHODOLOGY_HISTORY_ARCHIVES } from "@shared/lib/methodology-versions/archives";
import { DIGEST_ENTRIES, INDEXABLE_DIGEST_ENTRIES } from "../../src/lib/digest-registry";
import { generateStaticParams } from "../../src/app/digest/[date]/page";
import { iterateDigestRoutes } from "../lib/markdown-renderers";
import { CHANGELOG_MONTH_ARCHIVES } from "../../src/lib/changelog-history";

vi.mock("next/font/local", () => ({ default: () => ({ className: "digest-font" }) }));

describe("static history capacity accounting", () => {
  it("counts complete archive identities, not one route per asset or methodology lane", () => {
    const files = [
      ...METHODOLOGY_HISTORY_ARCHIVES.flatMap((archive) => ["index.html", "index.txt", "index.md"].map((asset) => ({ rel: `out${archive.path}${asset}`, size: 10 }))),
      ...CHANGELOG_MONTH_ARCHIVES.flatMap((archive) => ["index.html", "index.txt", "index.md"].map((asset) => ({ rel: `out${archive.path}${asset}`, size: 10 }))),
    ];
    const groups = summarizeStaticRouteFamilies(files);
    expect(groups.find((group) => group.family === "methodology-archive")?.routeCount).toBe(METHODOLOGY_HISTORY_ARCHIVES.length);
    expect(groups.find((group) => group.family === "changelog-archive")?.routeCount).toBe(CHANGELOG_MONTH_ARCHIVES.length);
    expect(classifyStaticRouteFile("out/api/reference/index.html")).toEqual({ family: "api-reference", routeKey: "reference" });
    expect(classifyStaticRouteFile("out/yield/coin/index.html")).toEqual({ family: "yield-workbench", routeKey: "coin" });
    expect(classifyStaticRouteFile("out/learn/scenarios/usdt-tether/index.md")).toEqual({ family: "failure-scenario", routeKey: "usdt-tether" });
  });

  it("gives weeklies and the latest 30 dailies matching HTML and Markdown routes", () => {
    const dates = generateStaticParams().map(({ date }) => date);
    const expected = [...INDEXABLE_DIGEST_ENTRIES, ...DIGEST_ENTRIES.filter((entry) => entry.digestType !== "weekly").slice(0, 30)];
    expect([...dates].sort()).toEqual(expected.map(({ date }) => date).sort());
    expect([...iterateDigestRoutes()].map(({ path }) => path)).toEqual(dates.map((date) => `/digest/${date}/`));
    expect(classifyStaticRouteFile("out/digest/2026-03-01/index.md")).toEqual({ family: "digest-detail", routeKey: "2026-03-01" });
  });

  it("uses major-version shards rather than route-per-release growth", () => {
    for (const archive of METHODOLOGY_HISTORY_ARCHIVES) {
      expect(archive.entries.length).toBeGreaterThan(0);
      expect(new Set(archive.entries.map((entry) => entry.version.split(".")[0])).size).toBe(1);
    }
  });
});
