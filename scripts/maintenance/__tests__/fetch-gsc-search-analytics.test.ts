import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultWindow, foldPages, postWithRetry, queryAll, toCsv, writeCapture } from "../fetch-gsc-search-analytics.mjs";

const directories: string[] = [];
afterEach(() => directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true })));

describe("GSC Search Analytics fetch helpers", () => {
  it("picks the default window, folds page variants and writes CSV", () => {
    expect(defaultWindow(new Date("2026-11-14T10:00:00Z"))).toEqual({ start: "2026-08-14", end: "2026-11-11" });
    const row = (page: string, clicks: number, impressions: number, position: number) => ({ keys: [page, "q,1"], clicks, impressions, position });
    const folded = foldPages([row("https://p.w/a/", 1, 100, 2), row("http://p.w/a?x=1#y", 0, 300, 6), row("https://other.p.w/a/", 9, 9, 9)], "https://p.w");
    expect(folded).toEqual([{ keys: ["https://p.w/a/", "q,1"], clicks: 1, impressions: 400, ctr: 0.0025, position: 5 }]);
    expect(toCsv(["Page", "Query"], folded)).toBe('Page,Query,Clicks,Impressions,CTR,Position\nhttps://p.w/a/,"q,1",1,400,0.002500,5.00\n');
  });

  it("pages until a short page and retries thrown and non-2xx failures", async () => {
    const calls: number[] = [];
    const full = Array.from({ length: 25_000 }, () => ({ keys: ["x"], clicks: 0, impressions: 1, position: 1 }));
    const rows = await queryAll(async (body: { startRow: number }) => { calls.push(body.startRow); return { rows: body.startRow ? [full[0]] : full }; }, {});
    expect([rows.length, calls]).toEqual([25_001, [0, 25_000]]);
    const answers = [() => { throw new TypeError("fetch failed"); }, () => ({ ok: false, status: 503 }), () => ({ ok: true, json: async () => ({ rows: [] }) })];
    const fake = async () => answers.shift()!();
    expect(await postWithRetry(fake as never, "u", "t", {}, { delayMs: 0 })).toEqual({ rows: [] });
  });

  it("writes capture files atomically and refuses directories with unrelated files", () => {
    const root = mkdtempSync(path.join(tmpdir(), "gsc-fetch-"));
    directories.push(root);
    const outDir = path.join(root, "capture");
    writeCapture(outDir, new Map([["pages.csv", "Page\n"], [path.join("series", "date.csv"), "Date\n"]]));
    expect(readFileSync(path.join(outDir, "pages.csv"), "utf8")).toBe("Page\n");
    expect(readFileSync(path.join(outDir, "series", "date.csv"), "utf8")).toBe("Date\n");
    writeFileSync(path.join(outDir, "unrelated.txt"), "keep");
    expect(() => writeCapture(outDir, new Map([["pages.csv", "Page\n"]]))).toThrow("outside the capture");
  });
});
