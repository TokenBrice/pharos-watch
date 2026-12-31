import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  HTML_FIXTURE_MAX_AGE_DAYS,
  evaluateHtmlFixtureAges,
  readNonHtmlFixtureCaptures,
  runHtmlFixtureAgeCheck,
} from "../ci/check-html-fixture-age.ts";
import { HTML_FIXTURE_REFRESH_TARGETS, readHtmlFixtureCaptures, writeFixture, type HtmlFixtureCapture } from "../maintenance/refresh-reserve-html-fixtures.ts";

const NOW = new Date("2026-04-01T12:00:00Z");

function makeCapture(fixture: string, overrides: Partial<HtmlFixtureCapture> = {}): HtmlFixtureCapture {
  return {
    fixture,
    path: `/fixtures/${fixture}`,
    capturedAt: "2026-03-22T12:00:00Z",
    archivedReason: null,
    trimmedReason: null,
    refreshed: true,
    ...overrides,
  };
}

function inspectOne(capture: HtmlFixtureCapture, now: Date = NOW) {
  return evaluateHtmlFixtureAges({ captures: [capture], now, targets: [] }).findings[0];
}

describe("check-html-fixture-age", () => {
  it("reports every violating fixture and keeps a passing corpus quiet", () => {
    const stderr: string[] = [];
    const stdout: string[] = [];
    const writers = {
      stdout: { write: (chunk: string) => stdout.push(chunk) },
      stderr: { write: (chunk: string) => stderr.push(chunk) },
    };

    const failing = runHtmlFixtureAgeCheck({
      captures: [
        makeCapture("stale.html", { capturedAt: "2025-01-01T00:00:00Z" }),
        makeCapture("future.html", { capturedAt: "2027-01-01T00:00:00Z" }),
        makeCapture("ok.html"),
      ],
      now: NOW,
      targets: [],
      ...writers,
    });

    expect(failing).toBe(1);
    expect(stderr.join("")).toContain("stale.html");
    expect(stderr.join("")).toContain("future.html");
    expect(stderr.join("")).not.toContain("ok.html");
    expect(stderr.join("")).toContain("npm run refresh:html-fixtures");

    stdout.length = 0;
    stderr.length = 0;
    const passing = runHtmlFixtureAgeCheck({
      captures: [makeCapture("ok.html")],
      now: NOW,
      targets: [],
      ...writers,
    });

    expect(passing).toBe(0);
    expect(stderr).toEqual([]);
    expect(stdout.join("")).toContain("1 file");
  });

  it.each([
    ["2026-03-22T12:00:00Z", "fresh", 10],
    // 2026-01-01 is exactly the bound: the gate expires captures older than it.
    ["2026-01-01T12:00:00Z", "fresh", HTML_FIXTURE_MAX_AGE_DAYS],
    ["2025-12-31T12:00:00Z", "stale", HTML_FIXTURE_MAX_AGE_DAYS + 1],
  ])("treats a %s capture as %s at %i days", (capturedAt, verdict, ageDays) => {
    const finding = inspectOne(makeCapture("live.html", { capturedAt }));

    expect(finding.verdict).toBe(verdict);
    expect(finding.ageDays).toBe(ageDays);
    expect(finding.violation === null).toBe(verdict === "fresh");
  });

  it("rejects a capture that postdates the run, even by one second", () => {
    const finding = inspectOne(makeCapture("live.html", { capturedAt: "2026-04-01T12:00:01Z" }));

    expect(finding.verdict).toBe("future");
    expect(finding.violation).toContain("captured-at 2026-04-01T12:00:01Z is after now");
  });

  // `Date.parse` accepts these, so a bare date would otherwise be aged from a
  // guessed midnight and a locale string from the runner's timezone.
  it("validates capture metadata without a calendar-dependent verdict", () => {
    const captures = [
      makeCapture("old.json", { capturedAt: "2020-01-01T00:00:00Z" }),
      makeCapture("later.html", { capturedAt: "2030-01-01T00:00:00Z" }),
    ];
    const evaluate = (now: Date) => evaluateHtmlFixtureAges({ captures, now, targets: [], metadataOnly: true });
    expect(evaluate(NOW).violations).toEqual([]);
    expect(evaluate(new Date("2040-01-01T00:00:00Z"))).toEqual(evaluate(NOW));
    expect(evaluate(NOW).findings.every((finding) => finding.verdict === "valid-metadata")).toBe(true);
  });

  it.each(["2026-02-30T00:00:00Z", "2026-03-22T12:00:00.123Z", null])(
    "rejects invalid capture metadata %s in the stable mode",
    (capturedAt) => {
      expect(evaluateHtmlFixtureAges({
        captures: [makeCapture("invalid.json", { capturedAt })],
        now: NOW,
        targets: [],
        metadataOnly: true,
      }).failed).toBe(true);
    },
  );

  it("fails a refresh target that no longer ages: deleted, archived, or hand-trimmed", () => {
    const target = { name: "Live source", url: "https://issuer.example/reserves", fixture: "live.html", path: "/x/live.html" };
    const evaluate = (captures: Parameters<typeof evaluateHtmlFixtureAges>[0]["captures"]) =>
      evaluateHtmlFixtureAges({ captures, now: NOW, targets: [target] }).violations;

    // A directory scan alone reports one fewer file and passes.
    expect(evaluate([])).toEqual(["live.html: listed for refresh but missing from the fixtures directory"]);
    expect(evaluate([makeCapture("live.html", { archivedReason: "frozen upstream" })])).toEqual([
      "live.html: archived but still listed for refresh, which would overwrite the frozen capture",
    ]);
    expect(evaluate([makeCapture("live.html", { trimmedReason: "hand-trimmed accordion" })])).toEqual([
      "live.html: manually trimmed but still listed for refresh, which would overwrite the trim",
    ]);
    expect(evaluate([makeCapture("live.html")])).toEqual([]);
  });
});

describe("on-disk reserve fixture captures", () => {
  let dir: string;
  const stamp = "<!-- captured-at: 2026-01-01T12:00:00Z -->";
  const readCaptures = () => [...readHtmlFixtureCaptures(dir), ...readNonHtmlFixtureCaptures(dir)];
  const report = (now = NOW) => evaluateHtmlFixtureAges({ captures: readCaptures(), now, targets: [] });

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "pharos-reserve-fixture-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("reads compressed metadata and keeps hand-trimmed captures on the live clock", () => {
    writeFileSync(join(dir, "trimmed.html.gz"), gzipSync(`${stamp}\n<!-- source-trimmed: static markup -->`));
    writeFileSync(join(dir, "capture.json.gz"), gzipSync(JSON.stringify({ _capture: stamp })));
    writeFileSync(join(dir, "capture.txt.gz"), gzipSync(stamp));
    writeFileSync(join(dir, "ignored.txt.gz.gz"), "ignored");
    expect(readCaptures()[0]).toMatchObject({ trimmedReason: "static markup", refreshed: false });
    expect(report().findings.map(({ verdict, ageDays }) => [verdict, ageDays])).toEqual(Array(3).fill(["fresh", 90]));
    expect(report(new Date("2026-04-02T12:00:00Z")).findings.map(({ verdict, ageDays }) => [verdict, ageDays]))
      .toEqual(Array(3).fill(["stale", 91]));
  });

  it("archives a stamped JSON capture by name while still requiring and validating its stamp", () => {
    const write = (name: string, capturedAt: string) =>
      writeFileSync(join(dir, name), gzipSync(JSON.stringify({ _capture: `<!-- captured-at: ${capturedAt} -->` })));
    const frozen = "reservoir-2026-09-30.json.gz";
    const verdicts = (metadataOnly = false) =>
      evaluateHtmlFixtureAges({ captures: readCaptures(), now: NOW, targets: [], metadataOnly })
        .findings.map(({ fixture, verdict, capturedAt }) => [fixture, verdict, capturedAt]);

    write(frozen, "2025-01-01T00:00:00Z");
    write("unlisted.json.gz", "2025-01-01T00:00:00Z");
    expect(verdicts()).toEqual([
      [frozen, "archived", "2025-01-01T00:00:00Z"],
      ["unlisted.json.gz", "stale", "2025-01-01T00:00:00Z"],
    ]);

    write(frozen, "2026-04-01T12:00:01Z");
    expect(verdicts()[0]).toEqual([frozen, "future", "2026-04-01T12:00:01Z"]);
    write(frozen, "2025-01-01");
    expect(verdicts()[0]).toEqual([frozen, "unparsable-captured-at", "2025-01-01"]);

    // Removing _capture or breaking its delimiter must fail both age and metadata-only checks.
    for (const payload of [JSON.stringify({}), JSON.stringify({ _capture: "<!-- captured-at: 2025-01-01T00:00:00Z" })]) {
      writeFileSync(join(dir, frozen), gzipSync(payload));
      expect(verdicts(false)[0]).toEqual([frozen, "missing-captured-at", null]);
      expect(verdicts(true)[0]).toEqual([frozen, "missing-captured-at", null]);
    }
  });

  it.each(["html", "json", "txt"])("rejects duplicate plain and compressed %s captures", (extension) => {
    const fixture = `duplicate.${extension}`;
    writeFileSync(join(dir, fixture), stamp);
    writeFileSync(join(dir, `${fixture}.gz`), gzipSync(stamp));
    expect(report().violations).toEqual([`${fixture}: duplicate logical fixture name`]);
  });

  it("fails if the gzip trailer is corrupt even when the capture has a stamp", () => {
    writeFileSync(join(dir, "broken.html.gz"), gzipSync(stamp).subarray(0, -1));
    expect(() => report()).toThrow("broken.html.gz");
  });

  it("writes a normalized, stamped gzip capture at its refresh target", () => {
    const target = HTML_FIXTURE_REFRESH_TARGETS[0];
    const path = join(dir, target.fixture);
    writeFixture({ ...target, path }, "\t<html>  \n</html>");
    const [capture] = readCaptures();
    expect(capture).toMatchObject({ fixture: target.fixture, refreshed: true });
    expect(gunzipSync(readFileSync(path)).toString("utf8")).toBe(
      `<!-- captured-at: ${capture.capturedAt} -->\n<!-- source: ${target.url} -->\n  <html>\n</html>`,
    );
    expect(evaluateHtmlFixtureAges({ captures: [capture], now: NOW, targets: [target], metadataOnly: true }).failed)
      .toBe(false);
  });
});
