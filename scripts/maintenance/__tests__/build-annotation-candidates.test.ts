import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  aggregateFreezeWaveCandidates,
  candidateId,
  collectLocalRegistryCandidates,
  fetchTapeEvents,
  fetchTapeJson,
  runAnnotationCandidates,
  type AnnotationSnapshot,
} from "../build-annotation-candidates";
import { makeCoin } from "../../__tests__/stablecoin-catalog.test-support";


describe("bounded tape collection", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
  const event = (id: string) => ({
    id, type: "depeg.started", severity: "warning", ts: 1_783_000_000_000,
    coinId: "test-usd", title: "Depeg", summary: "Depeg", sourceUrl: null,
  });

  it("collects every page in one fixed window", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ events: [event("one")], nextCursor: "second" })).mockResolvedValueOnce(Response.json({ events: [event("two")], nextCursor: null }));
    vi.stubGlobal("fetch", fetch);
    expect(await fetchTapeEvents("depeg", 1000, 2000, { apiKey: "fixture" })).toMatchObject({ complete: true, pages: 2, events: [{ id: "one" }, { id: "two" }] });
    const urls = fetch.mock.calls.map(([u]) => new URL(u));
    expect([urls.map((u) => u.searchParams.get("cursor")), urls.every((u) => u.searchParams.get("since") === "1000" && u.searchParams.get("until") === "2000")]).toEqual([[null, "second"], true]);
  });

  it.each(["loop", "http", "malformed", "page-limit"])("retains collected rows and reports %s incompleteness", async (f) => {
    const second = f === "http" ? new Response("failure", { status: 503 }) : f === "malformed" ? new Response("invalid-json") : Response.json({ events: [event("two")], nextCursor: "again" });
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ events: [event("one")], nextCursor: "again" })).mockResolvedValueOnce(second);
    vi.stubGlobal("fetch", fetch);
    const r = await fetchTapeEvents("depeg", 1000, 2000, { apiKey: "fixture", maxPages: f === "page-limit" ? 1 : 25 });
    expect([r.complete, r.events[0].id, Boolean(r.note), fetch.mock.calls.length]).toEqual([false, "one", true, f === "page-limit" ? 1 : 2]);
  });

  it("cancels HTTP error bodies, rejects invalid JSON, and enforces body deadlines across pages", async () => {
    const cancel = vi.fn(async () => {});
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce({ ok: false, status: 503, body: { cancel } }).mockResolvedValueOnce(new Response("invalid")));
    await expect(fetchTapeJson("https://example.test", {})).rejects.toThrow("HTTP 503");
    expect(cancel).toHaveBeenCalledOnce();
    await expect(fetchTapeJson("https://example.test", {})).rejects.toThrow();

    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_u, init) => {
      signal = init.signal;
      return { ok: true, json: () => new Promise((_r, rej) => signal!.addEventListener("abort", () => rej(new Error("body aborted")), { once: true })) };
    }));
    const stalled = fetchTapeEvents("depeg", 1000, 2000, { apiKey: "fixture", timeoutMs: 30 });
    await vi.advanceTimersByTimeAsync(30);
    expect([await stalled, signal?.aborted, vi.getTimerCount()]).toEqual([expect.objectContaining({ complete: false, pages: 0, note: "body aborted" }), true, 0]);

    const paged = vi.fn()
      .mockImplementationOnce(async () => ({ ok: true, json: () => new Promise((res) => setTimeout(() => res({ events: [event("one")], nextCursor: "second" }), 20)) }))
      .mockImplementationOnce(async (_u, init) => ({ ok: true, json: () => new Promise((_r, rej) => init.signal.addEventListener("abort", () => rej(new Error("body aborted")), { once: true })) }));
    vi.stubGlobal("fetch", paged);
    const second = fetchTapeEvents("depeg", 1000, 2000, { apiKey: "fixture", timeoutMs: 30 });
    await vi.advanceTimersByTimeAsync(30);
    expect([await second, paged.mock.calls.length, vi.getTimerCount()]).toEqual([expect.objectContaining({ complete: false, pages: 1, events: [expect.objectContaining({ id: "one" })], note: "body aborted" }), 2, 0]);
  });
});

describe("retained annotation replay", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers();
  });

  it("bounds local launch signals and coverage to the captured run clock even after slow collection", async () => {
    const root = mkdtempSync(join(tmpdir(), "pharos-annotation-window-"));
    roots.push(root);
    const coinDir = join(root, "shared/data/stablecoins/coins");
    mkdirSync(coinDir, { recursive: true });
    const dates = ["2026-08-07", "2026-08-08", "2026-09-06", "2026-09-07", "2026-09-08", "2027-01-01"];
    for (const status of ["active", "pre-launch"]) {
      for (const date of dates) {
        const coin = makeCoin(`${status}-${date}`, status === "active" ? { status, launchDate: date } : {
          status, milestones: [{ date, type: "milestone", title: "Public launch",
            description: "Registry launch milestone", sourceUrl: "https://example.com/launch" }],
        });
        writeFileSync(join(coinDir, `${coin.id}.json`), JSON.stringify(coin));
      }
    }
    vi.useFakeTimers();
    vi.setSystemTime("2026-09-07T00:00:00.000Z");
    vi.stubEnv("PHAROS_API_KEY", "fixture");
    const fetch = vi.fn(async () => {
      vi.setSystemTime("2026-09-09T00:00:00.000Z");
      return Response.json({ events: [], nextCursor: null });
    });
    vi.stubGlobal("fetch", fetch);
    await runAnnotationCandidates([], root);
    const snapshot = JSON.parse(readFileSync(join(root, "agents/annotation-candidates.json"), "utf8")) as AnnotationSnapshot;
    expect(snapshot.candidates.map(({ coinId }) => coinId).sort()).toEqual([
      "active-2026-08-08", "active-2026-09-06", "active-2026-09-07",
      "pre-launch-2026-08-08", "pre-launch-2026-09-06", "pre-launch-2026-09-07",
    ]);
    expect(snapshot.generatedAt).toBe("2026-09-07T00:00:00.000Z");
    expect(snapshot.coverage).toEqual([
      { source: "depeg", since: "2026-08-24T00:00:00.000Z", until: snapshot.generatedAt, complete: true, pages: 1 },
      { source: "freeze", since: "2026-08-24T00:00:00.000Z", until: snapshot.generatedAt, complete: true, pages: 1 },
      { source: "registry", since: "2026-08-08T00:00:00.000Z", until: snapshot.generatedAt, complete: true, pages: 0 },
    ]);
    expect(JSON.parse(readFileSync(join(coinDir, "pre-launch-2027-01-01.json"), "utf8")).milestones[0].date).toBe("2027-01-01");
  });

  it.each(["", "<!-- last_swept_at: 2026-09-07 -->\n"])("preserves editorial state through actual generation and recovered sources (footer=%s)", async (footer) => {
    const root = mkdtempSync(join(tmpdir(), "pharos-gen-")); roots.push(root);
    mkdirSync(join(root, "agents"));
    const queue = join(root, "agents/annotation-candidates.md"), snapshotPath = join(root, "agents/annotation-candidates.json");
    writeFileSync(queue, footer);
    vi.stubEnv("PHAROS_API_KEY", "fixture"); vi.useFakeTimers(); vi.setSystemTime("2026-09-07T16:00:00.000Z");
    let recovered = false;
    vi.stubGlobal("fetch", vi.fn(async (raw: string) => {
      const url = new URL(raw);
      expect(Number(url.searchParams.get("until")) - Number(url.searchParams.get("since"))).toBe(14 * 86_400_000);
      if (url.searchParams.get("class") === "freeze") return Response.json({ events: [], nextCursor: null });
      if (!recovered) return new Response("unavailable", { status: 503 });
      return Response.json({ events: ["morning", "afternoon"].map((id, i) => ({ id, type: "depeg.started", severity: "warning", ts: Date.parse(`2026-09-07T${i ? "15" : "08"}:00:00.000Z`), coinId: "example-usd", title: "same title", summary: "same summary", sourceUrl: null })), nextCursor: null });
    }));
    await runAnnotationCandidates([], root);
    expect(readFileSync(queue, "utf8")).toContain("**Collection: DEGRADED**");
    recovered = true;
    await runAnnotationCandidates([], root);
    expect(readFileSync(queue, "utf8")).toMatch(/> Collection: complete[\s\S]*id: tape:afternoon[\s\S]*id: tape:morning/);
    await runAnnotationCandidates([], root);
    const body = readFileSync(queue, "utf8");
    expect([body.match(/id: tape:morning/g)?.length, body.match(/id: tape:afternoon/g)?.length, body.match(/<!-- last_swept_at:[^>]*-->/)?.[0] ?? ""]).toEqual([1, 1, footer.trim()]);
    const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8")) as AnnotationSnapshot;
    expect([snapshot.candidates.length, snapshot.coverage.filter((e) => e.source === "depeg").map((e) => e.complete)]).toEqual([2, [false, true]]);
  });

  it("replays full consecutive snapshots, preserving deferrals and same-day arrivals without requeueing decisions", async () => {
    const root = mkdtempSync(join(tmpdir(), "pharos-annotation-replay-"));
    roots.push(root);
    const history = join(root, "agents/history");
    const first: AnnotationSnapshot = {
      version: 1, generatedAt: "2026-09-07T08:00:00.000Z",
      coverage: [{ source: "depeg", since: "2026-08-24T08:00:00.000Z", until: "2026-09-07T08:00:00.000Z", complete: false, pages: 1, note: "HTTP 503" }],
      candidates: Array.from({ length: 180 }, (_, i) => ({
        id: `tape:${i}`, coinId: "example-usd", date: "2026-09-07", kind: "depeg", description: `event ${i}`, source: "depeg tape",
      })),
    };
    const writeSnapshot = (run: string, snapshot: AnnotationSnapshot) => {
      const path = join(history, run); mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "annotation-candidates.json"), JSON.stringify(snapshot));
    };
    writeSnapshot("1", first);
    const queue = join(root, "agents/annotation-candidates.md");
    const legacy = "## 2026-08-20\n- legacy-usd | depeg | old deferred event | source: issuer | deferred: await postmortem\n  Await source: https://issuer.example/postmortem — revisit when final.\n\n<!-- freeze tape unavailable for 2026-08-20; coverage gap unresolved -->\n<!-- last_swept_at: 2026-09-07 -->\n";
    writeFileSync(queue, legacy);
    const fetch = vi.fn(() => { throw new Error("replay must remain offline"); });
    vi.stubGlobal("fetch", fetch);
    const gh = vi.fn((args: string[]) => { if (args[0] === "api") return "1\n2"; writeSnapshot("2", first); return ""; });
    await expect(runAnnotationCandidates(["--fetch-history", "--replay", history], root, gh)).rejects.toThrow();
    await expect(runAnnotationCandidates(["--fetch-history"], root, () => { throw new Error("listing failed"); })).rejects.toThrow("listing failed");
    await runAnnotationCandidates(["--fetch-history", "--history-dir", history], root, gh);
    const afterFetch = readFileSync(queue, "utf8");
    expect([gh.mock.calls[1][0].includes("download"), afterFetch.includes("event 179"), afterFetch.includes("deferred: await postmortem")]).toEqual([true, true, true]);
    const decide = (id: string, ...s: string[]) => runAnnotationCandidates(["--record-decision", id, "--reason", "R", "--status", ...s], root);
    await decide("tape:2", "deferred", "--trigger", "T"); await decide("tape:1", "dismissed"); await decide("tape:0", "promoted");
    const review = join(root, "shared/data/annotations/review-ledger.json");
    const decisions = readFileSync(review, "utf8");
    writeSnapshot("run-2", { ...first, generatedAt: "2026-09-07T16:00:00.000Z", coverage: [], candidates: [
      first.candidates[0], { ...first.candidates[0], id: "tape:afternoon" },
    ] });
    for (let repeat = 0; repeat < 2; repeat++) {
      await runAnnotationCandidates(["--replay", history], root);
      const body = readFileSync(queue, "utf8");
      expect(body).not.toMatch(/ \| id: tape:[01](?:\n| \|)/);
      expect([
        body.includes("id: tape:2 | review: deferred — R; trigger: T"),
        body.match(/id: tape:afternoon/g)?.length,
        body.match(/id: tape:179/g)?.length,
        body.includes("> Missing source: freeze"),
        body.includes("last_swept_at: 2026-09-07"),
        body.match(/\[original queue\]\(annotation-candidates\.legacy\.md\)/g)?.length,
        readFileSync(join(root, "agents/annotation-candidates.legacy.md"), "utf8"),
        readFileSync(review, "utf8"),
      ]).toEqual([true, 1, 1, true, true, 1, legacy, decisions]);
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(candidateId(first.candidates[0])).not.toBe(candidateId({ ...first.candidates[0], id: "tape:afternoon" }));
  });

  it("fails before replacing queue bytes when review or history evidence is invalid", async () => {
    const root = mkdtempSync(join(tmpdir(), "pharos-inv-")); roots.push(root);
    const history = join(root, "agents/history"); mkdirSync(history, { recursive: true });
    const queue = join(root, "agents/annotation-candidates.md"), backup = join(root, "agents/annotation-candidates.legacy.md");
    writeFileSync(queue, "untouched editorial notes");
    const run = (...argv: string[]) => runAnnotationCandidates(argv, root);
    const tracked = (d: string) => ["--review-ledger", resolve(`shared/data/${d}/review-ledger.json`)];
    for (const [args, msg] of [
      [["--replay", history, "--review-ledger", "missing.json"], "Review ledger not found"],
      [["--replay", history, ...tracked("yield")], "expected annotations"],
      [["--record-decision", "tape:1", "--status", "watched", "--reason", "R"], "trigger"],
    ] as const) await expect(run(...args)).rejects.toThrow(msg);
    await run("--record-quarterly-review", "--decided-at", "2026-10-01");
    await expect(run("--record-quarterly-review", "--decided-at", "2026-09-30")).rejects.toThrow("precedes");
    await expect(run("--replay", history, ...tracked("annotations"))).rejects.toThrow("No annotation-candidates.json snapshots");
    writeFileSync(join(history, "annotation-candidates.json"), "{}");
    await expect(run("--replay", history)).rejects.toThrow();
    writeFileSync(join(history, "annotation-candidates.json"), JSON.stringify({ version: 1, generatedAt: "2026-09-07T16:00:00.000Z", coverage: [], candidates: [] }));
    writeFileSync(backup, "different preserved legacy evidence");
    await expect(run("--replay", history)).rejects.toThrow("Legacy backup already contains different evidence");
    expect([readFileSync(backup, "utf8"), readFileSync(queue, "utf8")]).toEqual(["different preserved legacy evidence", "untouched editorial notes"]);
  });

  it("aggregates freeze waves and collects local notices/compliance", async () => {
    const mk = (id: string, type: string, severity: string, amountUsdAtEvent: number, chainName: string) => ({ id, type, severity, ts: Date.parse("2026-09-07T01:00:00Z"), coinId: "usdt-tether", title: "", summary: "", sourceUrl: null, payload: { amountUsdAtEvent, chainName } });
    const w = aggregateFreezeWaveCandidates([mk("a", "freeze.blocked", "warning", 1_500_000, "Tron"), mk("b", "freeze.destroyed", "critical", 500_000, "Ethereum")], () => null);
    expect([w[0].id, w[0].severity, w[0].sourceIds, w[0].description]).toEqual(["freeze-wave:usdt-tether:2026-09-07", "high", ["tape:a", "tape:b"], "2 freeze events (1 destroyed) · $2M total · Ethereum, Tron"]);
    const r = mkdtempSync(join(tmpdir(), "pharos-loc-")); roots.push(r);
    mkdirSync(join(r, "shared/data/annotations/coins"), { recursive: true });
    writeFileSync(join(r, "shared/data/annotations/coins/cov.json"), '[{"date":"2026-09-06","kind":"regulatory","label":"M"}]');
    const m = { status: "authorized" as const, reviewedAt: "2026-09-05", references: [{ label: "E", url: "https://e.test" }] };
    const rows = collectLocalRegistryCandidates([makeCoin("n", { notices: [{ type: "danger", title: "OFAC", message: "OFAC", asOf: "2026-09-06", sources: [{ label: "O", url: "https://o.test" }] }], mica: m }), makeCoin("cov", { mica: m })], Date.parse("2026-09-07T00:00:00Z"), r);
    expect(rows.map((x) => x.id)).toEqual([expect.stringMatching(/^notice:n:2026-09-06:/), "compliance:n:mica:authorized:2026-09-05"]);
    await runAnnotationCandidates(["--record-decision", w[0].id!, "--status", "dismissed", "--reason", "w"], r);
    expect(readFileSync(join(r, "shared/data/annotations/review-ledger.json"), "utf8")).toContain(w[0].id!);
  });
});
