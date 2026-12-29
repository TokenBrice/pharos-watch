import { describe, expect, it } from "vitest";
import {
  compareMethodologyVersions,
  createMethodologyVersion,
  formatMethodologyDisplayDate,
  methodologyChangelogEntryId,
  toMethodologyVersionLabel,
} from "../methodology-versions/base";
import type { MethodologyChangelogEntry } from "../../types/editorial-content";
import { LIQUIDITY_METHODOLOGY_VERSION } from "../methodology-versions/liquidity-score.generated";
import { SAFETY_SCORE_METHODOLOGY_VERSION } from "../methodology-versions/safety-score";
import LIQUIDITY_SCORE_V6 from "../../data/methodology-changelogs/liquidity-score/v6.json";
import { liquidityTvlBasisEpoch as basisEpoch } from "../dex-liquidity-evidence";
import {
  DDR_V2_EFFECTIVE_AT,
  getCurrentMethodologyVersionLabel,
  getMethodologyEffectiveAt,
  getMethodologyVersionAt,
  METHODOLOGY_ARCHIVE_PATHS,
  METHODOLOGY_CHANGELOG_SITEMAP_PATHS,
} from "../methodology-versions/windows.generated";
import { METHODOLOGY_HISTORY_ARCHIVES } from "../methodology-versions/archives";
import { METHODOLOGY_LANES } from "../methodology-versions/metadata.mts";
import { getMethodologyTapeDomains } from "../methodology-versions/tape";
import { METHODOLOGY_CHANGELOG_REGISTRY, METHODOLOGY_HISTORIES } from "../methodology-versions/registry.generated";
import {
  CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_DATE,
  CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC,
} from "../stablecoins/aggregate-universe";

function entry(version: string, effectiveAt: number): MethodologyChangelogEntry {
  return { version, title: "", date: "", effectiveAt, summary: "", impact: [], commits: [], reconstructed: false };
}

describe("compareMethodologyVersions", () => {
  it("orders decimal methodology versions with leading-zero hundredths before tenths", () => {
    expect(compareMethodologyVersions("6.09", "6.1")).toBeLessThan(0);
    expect(compareMethodologyVersions("6.1", "6.09")).toBeGreaterThan(0);
    expect(compareMethodologyVersions("6.10", "6.1")).toBe(0);
    expect(compareMethodologyVersions("6.16", "6.11")).toBeGreaterThan(0);
  });

  it("orders multi-digit major versions numerically", () => {
    expect(compareMethodologyVersions("10.0", "9.99")).toBeGreaterThan(0);
    expect(compareMethodologyVersions("9.99", "10.0")).toBeLessThan(0);
  });

  it("rejects non-standard methodology version shapes", () => {
    expect(() => compareMethodologyVersions("1.0.0", "1.0")).toThrow(/two-segment/i);
  });
});

describe("createMethodologyVersion", () => {
  const create = (currentVersion: string, changelogPath: string, changelog: ReturnType<typeof entry>[]) =>
    createMethodologyVersion({ currentVersion, changelogPath, changelog });

  it("rejects a third decimal digit on versions activated from 2026-09-07 on", () => {
    expect(() => create("9.461", "/methodology/x", [entry("9.461", 1_788_739_200)])).toThrow(/at most two decimal digits/i);
    expect(create("9.47", "/methodology/x", [entry("9.47", 1_788_739_200), entry("9.461", 1_788_509_806)]).currentVersion).toBe("9.47");
  });

  it("resolves to the higher version when two entries share effectiveAt", () => {
    // Regression guard: v3.9 and v3.8 shared effectiveAt=1776211200 and the
    // loop was silently resolving to 3.8. The sort tiebreak must prefer the
    // higher version so the forward loop assigns it last.
    const methodology = create("3.9", "/foo", [entry("3.9", 1000), entry("3.8", 1000), entry("3.7", 900)]);
    expect(methodology.getVersionAt(1000)).toBe("3.9");
    expect(methodology.getVersionAt(999)).toBe("3.7");
  });

  it("selects a two-digit major version as the latest changelog entry", () => {
    const methodology = create("10.0", "/methodology/two-digit-major-test/", [entry("9.99", 2000), entry("10.0", 3000)]);
    expect(methodology.versionLabels).toEqual(["v10.0", "v9.99"]);
  });

  it("keeps runtime window resolution independent of declaration validation", () => {
    const methodology = create("1.0", "/methodology/runtime-test/", [entry("2.0", 1000), entry("1.9", 2000)]);
    expect(methodology.currentVersion).toBe("1.0");
    expect(methodology.getVersionAt(2000)).toBe("1.9");
  });

  it("rejects malformed currentVersion even when the changelog is empty", () => {
    expect(() => create("1.0.0", "/methodology/malformed-test/", [])).toThrow(/two-segment/i);
  });

  it("resolves ordinary activation boundaries and the outer timeline", () => {
    const methodology = createMethodologyVersion({
      currentVersion: "2.0",
      changelogPath: "/methodology/window-test/",
      changelog: [entry("2.0", 2000), entry("1.0", 1000)],
    });
    expect(methodology.getVersionAt(999)).toBe("1.0");
    expect(methodology.getVersionAt(1999)).toBe("1.0");
    expect(methodology.getVersionAt(2000)).toBe("2.0");
    expect(methodology.getVersionAt(3000)).toBe("2.0");
    for (const timestamp of [NaN, Infinity, -Infinity]) {
      expect(methodology.getVersionAt(timestamp)).toBe("2.0");
    }
  });

  it("uses the current version when no activation windows exist", () => {
    const methodology = createMethodologyVersion({
      currentVersion: "2.0",
      changelogPath: "/methodology/empty-test/",
      changelog: [],
    });
    expect(methodology.getVersionAt(0)).toBe("2.0");
  });
});

describe("Safety Score methodology head entry", () => {
  // Version-agnostic replacement for the per-release guard that had to be
  // hand-rewritten every time the version moved. The invariant it protected --
  // the entry, the current version, and the score migration land together --
  // is what generation validation enforces and what 9.13 set as precedent.
  it("is the newest changelog entry and matches the current version", () => {
    const head = METHODOLOGY_HISTORIES["safety-score"].changelog[0];
    expect(head).toBeDefined();
    expect(head!.version).toBe(SAFETY_SCORE_METHODOLOGY_VERSION);
  });

  it("orders every changelog entry strictly newest-first", () => {
    for (let index = 1; index < METHODOLOGY_HISTORIES["safety-score"].changelog.length; index += 1) {
      const newer = METHODOLOGY_HISTORIES["safety-score"].changelog[index - 1]!;
      const older = METHODOLOGY_HISTORIES["safety-score"].changelog[index]!;
      expect(compareMethodologyVersions(newer.version, older.version), `${newer.version} must sort after ${older.version}`).toBeGreaterThan(0);
    }
  });
});

describe("generated methodology projections", () => {
  it.each([["yield", "8.76", "9.0"], ["liquidity-score", "7.75", "7.76"]] as const)(
    "keeps %s events on the previous methodology until the native cutover", (lane, previous, next) => {
      const cutover = Date.parse("2026-12-29T18:00:00Z") / 1000;
      expect(getMethodologyVersionAt(lane, cutover - 1)).toBe(previous);
      expect(getMethodologyVersionAt(lane, cutover)).toBe(next);
    },
  );

  it("keeps labels, paths and activation windows aligned with every history", () => {
    expect(METHODOLOGY_ARCHIVE_PATHS).toEqual(METHODOLOGY_HISTORY_ARCHIVES.map(({ path }) => path));
    expect(METHODOLOGY_CHANGELOG_SITEMAP_PATHS).toEqual(METHODOLOGY_CHANGELOG_REGISTRY.map(({ publicPath }) => publicPath));
    for (const { key, publicPath } of METHODOLOGY_LANES) {
      const history = METHODOLOGY_HISTORIES[key];
      expect(getCurrentMethodologyVersionLabel(key)).toBe(history.versionLabel);
      if (publicPath) expect(history.changelogPath).toBe(publicPath);
      for (const { version, effectiveAt } of history.changelog) {
        expect(getMethodologyEffectiveAt(key, version)).toBe(effectiveAt);
      }
      expect(getMethodologyEffectiveAt(key, "999.0")).toBeUndefined();
      for (const time of [0, NaN, Infinity, -Infinity]) {
        expect(getMethodologyVersionAt(key, time)).toBe(history.getVersionAt(time));
      }
    }
  });

  it("retains the tape domains and losslessly projects the event fields", () => {
    const domains = getMethodologyTapeDomains();
    const projected = METHODOLOGY_CHANGELOG_REGISTRY.filter(({ key }) => key !== "depeg-resolver");
    expect(domains.map(({ domain }) => domain)).toEqual(projected.map(({ key }) => key).sort());
    for (const lane of projected) {
      const domain = domains.find(({ domain }) => domain === lane.key)!;
      expect(domain.label).toBe(lane.key === "depeg-dews" ? "Depeg & DEWS" : lane.feedLabel);
      expect(domain.href).toBe(lane.key === "redemption-backstop" ? "/methodology/#redemption-backstop-methodology" : lane.publicPath);
      expect(domain.changelog).toEqual(lane.entries.map(({ version, effectiveAt, title, date, summary, impact }) =>
        ({ version, effectiveAt, title, date, summary, impact })));
    }
  });
});

describe("methodology registry", () => {
  it("aligns every listing-policy v2 cutover changelog entry with the shared cutover constant", () => {
    for (const [key, version, priorVersion] of [
      ["safety-score", "10.55", "10.54"],
      ["stability-index", "3.71", "3.70"],
      ["chain-health", "1.91", "1.9"],
      ["pricing-pipeline", "6.95", "6.94"],
    ] as const) {
      const release = METHODOLOGY_CHANGELOG_REGISTRY.find((entry) => entry.key === key)
        ?.entries.find((entry) => entry.version === version);
      expect(release, `${key} v${version}`).toBeDefined();
      expect(release!.date, `${key} v${version} date`).toBe(CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_DATE);
      expect(release!.effectiveAt, `${key} v${version} effectiveAt`).toBe(CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC);
      expect(getMethodologyVersionAt(key, CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC - 1)).toBe(priorVersion);
      expect(getMethodologyVersionAt(key, CORE_STABLECOIN_AGGREGATE_V2_CUTOVER_SEC)).toBe(version);
    }
  });

  it("resolves every registered current version through the keyed API", () => {
    for (const methodology of METHODOLOGY_CHANGELOG_REGISTRY) {
      expect(getMethodologyVersionAt(methodology.key, Number.POSITIVE_INFINITY)).toBe(
        methodology.currentLabel.slice(1),
      );
    }
  });

  it("resolves every released version at its own activation boundary", () => {
    for (const methodology of METHODOLOGY_CHANGELOG_REGISTRY) {
      const versionsByCut = new Map<number, string[]>();
      for (const changelogEntry of methodology.entries) {
        expect(Number.isInteger(changelogEntry.effectiveAt), `${methodology.key}/${changelogEntry.version}`).toBe(true);
        versionsByCut.set(changelogEntry.effectiveAt, [
          ...(versionsByCut.get(changelogEntry.effectiveAt) ?? []),
          changelogEntry.version,
        ]);
      }
      // `date` and `effectiveAt` are authored as independent columns, and their
      // offsets legitimately vary (next cadence boundary, reconstructed cuts), so
      // the derivable invariant is their order: newest-first must hold for both.
      for (let index = 1; index < methodology.entries.length; index += 1) {
        const newer = methodology.entries[index - 1]!;
        const older = methodology.entries[index]!;
        expect(newer.date >= older.date, `${methodology.key}: ${newer.version} (${newer.date}) must not precede ${older.version} (${older.date})`).toBe(true);
        expect(newer.effectiveAt >= older.effectiveAt, `${methodology.key}: ${newer.version} must not activate before ${older.version}`).toBe(true);
      }
      const highestAt = (cut: number) => (versionsByCut.get(cut) ?? []).reduce((highest, version) =>
        compareMethodologyVersions(version, highest) > 0 ? version : highest);
      let previous: string | undefined;
      for (const cut of [...versionsByCut.keys()].sort((a, b) => a - b)) {
        const version = highestAt(cut);
        // The cut is inclusive, and stacked releases at one instant resolve to
        // the highest version declared there.
        expect(getMethodologyVersionAt(methodology.key, cut), `${methodology.key}@${cut}`).toBe(version);
        if (previous !== undefined) {
          expect(getMethodologyVersionAt(methodology.key, cut - 1), `${methodology.key}@${cut - 1}`).toBe(previous);
        }
        previous = version;
      }
    }
  });
});

describe("DDR methodology version constants", () => {
  it("derives the v2 effective timestamp from the changelog entry", () => {
    const v2 = METHODOLOGY_HISTORIES["depeg-resolver"].changelog.find((entry) => entry.version === "2.0");

    expect(DDR_V2_EFFECTIVE_AT).toBe(1_779_897_600);
    expect(DDR_V2_EFFECTIVE_AT).toBe(v2?.effectiveAt);
  });
});

describe("methodology display helpers", () => {
  it("formats version labels and display dates consistently", () => {
    expect(toMethodologyVersionLabel("3.4")).toBe("v3.4");
    expect(formatMethodologyDisplayDate("2026-06-06")).toBe("Jun 6, 2026");
  });

  it("derives changelog entry ids from version labels", () => {
    expect(methodologyChangelogEntryId("3.01")).toBe("changelog-v-3-01");
  });
});

describe("liquidity TVL-basis break list", () => {
  it("breaks only at released liquidity versions at or below the current one", () => {
    const released = LIQUIDITY_SCORE_V6.map((changelogEntry) => changelogEntry.version)
      .sort((a, b) => Number(a) - Number(b));
    // No break above the current version: the current epoch is the last one.
    expect(basisEpoch(LIQUIDITY_METHODOLOGY_VERSION)).toBe(basisEpoch("999"));
    expect(basisEpoch(null)).toBe(0);
    // Between consecutive released versions the epoch never moves: every break is a released version.
    for (let index = 1; index < released.length; index++) {
      const justBelow = String(Number(released[index]) - 1e-6);
      expect(basisEpoch(justBelow)).toBe(basisEpoch(released[index - 1]));
    }
    expect(basisEpoch("6.9")).toBeLessThan(basisEpoch("6.91"));
    expect(basisEpoch("6.91")).toBeLessThan(basisEpoch("6.92"));
    expect(basisEpoch("6.92")).toBeLessThan(basisEpoch("6.93"));
    expect(basisEpoch("6.94")).toBe(basisEpoch("6.93"));
    expect(basisEpoch("6.95")).toBe(basisEpoch("6.94"));
    expect(basisEpoch("6.95")).toBeLessThan(basisEpoch("6.96"));
    expect(basisEpoch("7.51")).toBe(basisEpoch("7.5") + 1);
    expect(basisEpoch("7.56")).toBe(basisEpoch("7.55") + 1);
    expect(basisEpoch("7.57")).toBe(basisEpoch("7.56") + 1);
    expect(basisEpoch("7.62")).toBe(basisEpoch("7.61") + 1);
    expect(basisEpoch("7.63")).toBe(basisEpoch("7.62"));
    expect(basisEpoch("7.64")).toBe(basisEpoch("7.63") + 1);
    expect(basisEpoch("7.65")).toBe(basisEpoch("7.64") + 1);
    expect(basisEpoch("7.66")).toBe(basisEpoch("7.65") + 1);
    expect(basisEpoch("7.67")).toBe(basisEpoch("7.66") + 1);
    expect(basisEpoch("7.68")).toBe(basisEpoch("7.67") + 1);
    expect(basisEpoch("7.70")).toBe(basisEpoch("7.69") + 1);
  });
});
