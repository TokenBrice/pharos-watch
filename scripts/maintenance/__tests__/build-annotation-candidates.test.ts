import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  aggregateFreezeWaveCandidates, candidateId, collectLocalRegistryCandidates,
  fetchTapeEvents, fetchTapeJson, mergeSnapshots, runAnnotationCandidates, type AnnotationSnapshot,
} from "../build-annotation-candidates";
import { renderDigest } from "../../__tests__/weekly-curation-digest.test-support";
import { makeCoin } from "../../__tests__/stablecoin-catalog.test-support";

describe("bounded tape collection", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
  const ev = (id: string) => ({ id, type: "depeg.started", severity: "warning", ts: 1_783_000_000_000, coinId: "test-usd", title: "Depeg", summary: "Depeg", sourceUrl: null });

  it("collects every page in one fixed window", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ events: [ev("one")], nextCursor: "second" })).mockResolvedValueOnce(Response.json({ events: [ev("two")], nextCursor: null }));
    vi.stubGlobal("fetch", fetch);
    expect(await fetchTapeEvents("depeg", 1000, 2000, { apiKey: "fixture" })).toMatchObject({ complete: true, pages: 2, events: [{ id: "one" }, { id: "two" }] });
    const urls = fetch.mock.calls.map(([u]) => new URL(u));
    expect([urls.map((u) => u.searchParams.get("cursor")), urls.every((u) => u.searchParams.get("since") === "1000" && u.searchParams.get("until") === "2000")]).toEqual([[null, "second"], true]);
  });

  it.each(["loop", "http", "malformed", "page-limit"])("retains collected rows and reports %s incompleteness", async (f) => {
    const second = f === "http" ? new Response("failure", { status: 503 }) : f === "malformed" ? new Response("invalid-json") : Response.json({ events: [ev("two")], nextCursor: "again" });
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ events: [ev("one")], nextCursor: "again" })).mockResolvedValueOnce(second);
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
    const abortJson = (s: AbortSignal) => new Promise((_r, rej) => s.addEventListener("abort", () => rej(new Error("body aborted")), { once: true }));
    vi.stubGlobal("fetch", vi.fn(async (_u, i) => ({ ok: true, json: () => abortJson((signal = i.signal)!) })));
    const stalled = fetchTapeEvents("depeg", 1000, 2000, { apiKey: "fixture", timeoutMs: 30 });
    await vi.advanceTimersByTimeAsync(30);
    expect([await stalled, signal?.aborted, vi.getTimerCount()]).toEqual([expect.objectContaining({ complete: false, pages: 0, note: "body aborted" }), true, 0]);

    const paged = vi.fn()
      .mockImplementationOnce(async () => ({ ok: true, json: () => new Promise((res) => setTimeout(() => res({ events: [ev("one")], nextCursor: "second" }), 20)) }))
      .mockImplementationOnce(async (_u, i) => ({ ok: true, json: () => abortJson(i.signal) }));
    vi.stubGlobal("fetch", paged);
    const second = fetchTapeEvents("depeg", 1000, 2000, { apiKey: "fixture", timeoutMs: 30 });
    await vi.advanceTimersByTimeAsync(30);
    expect([await second, paged.mock.calls.length, vi.getTimerCount()]).toEqual([expect.objectContaining({ complete: false, pages: 1, events: [expect.objectContaining({ id: "one" })], note: "body aborted" }), 2, 0]);
  });
});

describe("retained annotation replay", () => {
  const roots: string[] = [];
  const mkRoot = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); roots.push(d); return d; };
  afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });

  it("dates replayed queues by collection time even when the merge is fresh", () => {
    const snapshot = { generatedAt: "2026-07-01T00:00:00Z", coverage: [{ source: "depeg", until: "2026-06-01T00:00:00Z" }],
      collection: { status: "degraded", unresolvedGaps: [{}] } };
    expect(renderDigest({ snapshot, queue: "## 2026-06-15\n- a | depeg | x\n" }))
      .toContain("**STALE + DEGRADED** — generation 2026-06-01T00:00:00.000Z is 30d old");
  });

  it("bounds local launch signals and coverage to the captured run clock even after slow collection", async () => {
    const root = mkRoot("pharos-ann-w-"), coinDir = join(root, "shared/data/stablecoins/coins");
    mkdirSync(coinDir, { recursive: true });
    for (const status of ["active", "pre-launch"] as const) {
      for (const date of ["2026-08-07", "2026-08-08", "2026-09-06", "2026-09-07", "2026-09-08", "2027-01-01"]) {
        const coin = makeCoin(`${status}-${date}`, status === "active" ? { status, launchDate: date } : { status, milestones: [{ date, type: "milestone", title: "Public launch", description: "Launch", sourceUrl: "https://example.com/launch" }] });
        writeFileSync(join(coinDir, `${coin.id}.json`), JSON.stringify(coin));
      }
    }
    vi.useFakeTimers(); vi.setSystemTime("2026-09-07T00:00:00.000Z"); vi.stubEnv("PHAROS_API_KEY", "fixture");
    vi.stubGlobal("fetch", vi.fn(async () => { vi.setSystemTime("2026-09-09T00:00:00.000Z"); return Response.json({ events: [], nextCursor: null }); }));
    await runAnnotationCandidates([], root);
    const snap = JSON.parse(readFileSync(join(root, "agents/annotation-candidates.json"), "utf8")) as AnnotationSnapshot;
    expect(snap.candidates.map(({ coinId }) => coinId).sort()).toEqual(["active-2026-08-08", "active-2026-09-06", "active-2026-09-07", "pre-launch-2026-08-08", "pre-launch-2026-09-06", "pre-launch-2026-09-07"]);
    expect(snap.generatedAt).toBe("2026-09-07T00:00:00.000Z");
    expect(snap.coverage).toEqual([
      { source: "depeg", since: "2026-08-24T00:00:00.000Z", until: snap.generatedAt, complete: true, pages: 1 },
      { source: "freeze", since: "2026-08-24T00:00:00.000Z", until: snap.generatedAt, complete: true, pages: 1 },
      { source: "registry", since: "2026-08-08T00:00:00.000Z", until: snap.generatedAt, complete: true, pages: 0 },
    ]);
    expect(JSON.parse(readFileSync(join(coinDir, "pre-launch-2027-01-01.json"), "utf8")).milestones[0].date).toBe("2027-01-01");
  });

  it.each(["", "<!-- last_swept_at: 2026-09-07 -->\n"])("preserves editorial state through actual generation and recovered sources (footer=%s)", async (footer) => {
    const root = mkRoot("pharos-gen-"); mkdirSync(join(root, "agents"));
    const queue = join(root, "agents/annotation-candidates.md"), snapPath = join(root, "agents/annotation-candidates.json");
    writeFileSync(queue, footer);
    vi.stubEnv("PHAROS_API_KEY", "fixture"); vi.useFakeTimers(); vi.setSystemTime("2026-09-07T16:00:00.000Z");
    let recovered = false;
    vi.stubGlobal("fetch", vi.fn(async (raw: string) => {
      const url = new URL(raw);
      expect(Number(url.searchParams.get("until")) - Number(url.searchParams.get("since"))).toBe(14 * 86_400_000);
      if (url.searchParams.get("class") === "freeze") return Response.json({ events: [], nextCursor: null });
      if (!recovered) return new Response("unavailable", { status: 503 });
      return Response.json({ events: ["morning", "afternoon"].map((id, i) => ({ id, type: "depeg.started", severity: "warning", ts: Date.parse(`2026-09-07T${i ? "15" : "08"}:00:00.000Z`), coinId: "example-usd", title: "same", summary: "same", sourceUrl: null })), nextCursor: null });
    }));
    await runAnnotationCandidates([], root);
    expect(readFileSync(queue, "utf8")).toContain("**Collection: DEGRADED**");
    recovered = true;
    await runAnnotationCandidates([], root);
    expect(readFileSync(queue, "utf8")).toMatch(/> Collection: complete[\s\S]*id: tape:afternoon[\s\S]*id: tape:morning/);
    await runAnnotationCandidates([], root);
    const body = readFileSync(queue, "utf8"), snap = JSON.parse(readFileSync(snapPath, "utf8")) as AnnotationSnapshot;
    expect([body.match(/id: tape:morning/g)?.length, body.match(/id: tape:afternoon/g)?.length, body.match(/<!-- last_swept_at:[^>]*-->/)?.[0] ?? "", snap.candidates.length, snap.coverage.filter((e) => e.source === "depeg").map((e) => e.complete)]).toEqual([1, 1, footer.trim(), 2, [false, true]]);
  });

  it("replays snapshots, preserves deferrals/same-day arrivals, and rejects invalid review or history evidence", async () => {
    const root = mkRoot("pharos-rep-"), history = join(root, "agents/history"), queue = join(root, "agents/annotation-candidates.md");
    const first: AnnotationSnapshot = { version: 1, generatedAt: "2026-09-07T08:00:00.000Z", coverage: [{ source: "depeg", since: "2026-08-24T08:00:00.000Z", until: "2026-09-07T08:00:00.000Z", complete: false, pages: 1, note: "HTTP 503" }], candidates: Array.from({ length: 180 }, (_, i) => ({ id: `tape:${i}`, coinId: "example-usd", date: "2026-09-07", kind: "depeg", description: `event ${i}`, source: "depeg tape" })) };
    const writeSnap = (run: string, s: AnnotationSnapshot) => { const p = join(history, run); mkdirSync(p, { recursive: true }); writeFileSync(join(p, "annotation-candidates.json"), JSON.stringify(s)); };
    writeSnap("1", first);
    const legacy = "## 2026-08-20\n- legacy-usd | depeg | old deferred event | source: issuer | deferred: await postmortem\n  Await source: https://issuer.example/postmortem\n\n<!-- last_swept_at: 2026-09-07 -->\n";
    writeFileSync(queue, legacy);
    const fetch = vi.fn(() => { throw new Error("offline"); }); vi.stubGlobal("fetch", fetch);
    const gh = vi.fn((args: string[]) => {
      if (args[0] === "api") {
        const endpoint = args[4] ?? "";
        if (endpoint.includes("agent-maintenance-candidates.yml/runs")) return "1";
        if (endpoint.includes("curation-weekly.yml/runs")) return "2\n3\n4";
        if (endpoint.includes("/runs/2/jobs")) return "success";
        // Monthly scenario-only run where maintenance-candidates was skipped -> must be ignored.
        if (endpoint.includes("/runs/3/jobs")) return "skipped";
        // Crashed/failed run with missing artifact -> must stay in scope and register a gap.
        if (endpoint.includes("/runs/4/jobs")) return "failure";
        return "";
      }
      if (args[0] === "run" && args[1] === "download") {
        if (args[2] === "2") { writeSnap("2", first); return ""; }
        throw new Error(`artifact expired for ${args[2]}`);
      }
      return "";
    });
    await expect(runAnnotationCandidates(["--fetch-history", "--replay", history], root, gh)).rejects.toThrow();
    await expect(runAnnotationCandidates(["--fetch-history"], root, () => { throw new Error("listing failed"); })).rejects.toThrow("listing failed");
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      process.exitCode = undefined;
      await runAnnotationCandidates(["--fetch-history", "--history-dir", history], root, gh);
      // Run 4 had conclusion=failure and missing artifact -> registers a real gap (exitCode=1); run 3 (skipped) was ignored.
      expect(process.exitCode).toBe(1);
      expect(stderrSpy.mock.calls.map(([chunk]) => String(chunk)).join("")).toContain("Annotation history gap for run 4");
    } finally {
      process.exitCode = undefined;
      stderrSpy.mockRestore();
    }
    const downloadedRunIds = gh.mock.calls.filter(([args]) => args[0] === "run" && args[1] === "download").map(([args]) => args[2]);
    expect(downloadedRunIds).toEqual(["2", "4"]);
    const afterFetch = readFileSync(queue, "utf8");
    expect([afterFetch.includes("event 179"), afterFetch.includes("deferred: await postmortem")]).toEqual([true, true]);
    // Deleted legacy workflow returns 404 by filename immediately, so recover runs via its numeric workflow ID
    // while still listed in /actions/workflows, and tolerate absence only once purged.
    const legacyIdFallbackGh = vi.fn((args: string[]) => {
      if (args[0] === "api") {
        const endpoint = args[4] ?? "";
        if (endpoint.includes("agent-maintenance-candidates.yml/runs")) throw new Error("gh: Not Found (HTTP 404)");
        if (endpoint === "repos/{owner}/{repo}/actions/workflows") return "555123";
        if (endpoint.includes("workflows/555123/runs")) return "1";
        if (endpoint.includes("curation-weekly.yml/runs")) return "2\n3";
        if (endpoint.includes("/runs/2/jobs")) return "success";
        if (endpoint.includes("/runs/3/jobs")) return "skipped";
      }
      return "";
    });
    process.exitCode = undefined;
    await runAnnotationCandidates(["--fetch-history", "--history-dir", history], root, legacyIdFallbackGh);
    expect(process.exitCode).toBeUndefined();
    expect(legacyIdFallbackGh.mock.calls.some(([args]) => args[4]?.includes("workflows/555123/runs"))).toBe(true);

    // Once purged from /actions/workflows too, legacy 404 returns empty cleanly when curation-weekly.yml returns runs.
    const postRetirementGh = vi.fn((args: string[]) => {
      if (args[0] === "api") {
        const endpoint = args[4] ?? "";
        if (endpoint.includes("agent-maintenance-candidates.yml/runs")) throw new Error("gh: Not Found (HTTP 404)");
        if (endpoint === "repos/{owner}/{repo}/actions/workflows") return "";
        if (endpoint.includes("curation-weekly.yml/runs")) return "2\n3";
        if (endpoint.includes("/runs/2/jobs")) return "success";
        if (endpoint.includes("/runs/3/jobs")) return "skipped";
      }
      return "";
    });
    process.exitCode = undefined;
    await runAnnotationCandidates(["--fetch-history", "--history-dir", history], root, postRetirementGh);
    expect(process.exitCode).toBeUndefined();
    const decide = (id: string, ...s: string[]) => runAnnotationCandidates(["--record-decision", id, "--reason", "R", "--status", ...s], root);
    await decide("tape:2", "deferred", "--trigger", "T"); await decide("tape:1", "dismissed"); await decide("tape:0", "promoted");
    const review = join(root, "shared/data/annotations/review-ledger.json"), decisions = readFileSync(review, "utf8");
    writeSnap("run-2", { ...first, generatedAt: "2026-09-07T16:00:00.000Z", coverage: [], candidates: [first.candidates[0], { ...first.candidates[0], id: "tape:afternoon" }] });
    let previous: string | undefined;
    for (let i = 0; i < 2; i++) {
      await runAnnotationCandidates(["--replay", history], root);
      const body = readFileSync(queue, "utf8");
      const json = readFileSync(join(root, "agents/annotation-candidates.json"), "utf8");
      expect(JSON.parse(json).generatedAt).toBe("2026-09-07T16:00:00.000Z");
      if (previous) expect(json + body).toBe(previous);
      previous = json + body;
      expect(body).not.toMatch(/ \| id: tape:[01](?:\n| \|)/);
      expect([body.includes("id: tape:2 | review: deferred — R; trigger: T"), body.match(/id: tape:afternoon/g)?.length, body.match(/id: tape:179/g)?.length, body.includes("> Missing source: freeze"), body.includes("last_swept_at: 2026-09-07"), body.match(/\[original queue\]\(annotation-candidates\.legacy\.md\)/g)?.length, readFileSync(join(root, "agents/annotation-candidates.legacy.md"), "utf8"), readFileSync(review, "utf8")]).toEqual([true, 1, 1, true, true, 1, legacy, decisions]);
    }
    expect([fetch.mock.calls.length, candidateId(first.candidates[0]) !== candidateId({ ...first.candidates[0], id: "tape:afternoon" })]).toEqual([0, true]);

    const inv = mkRoot("pharos-inv-"), invH = join(inv, "agents/history"), invQ = join(inv, "agents/annotation-candidates.md"), backup = join(inv, "agents/annotation-candidates.legacy.md");
    mkdirSync(invH, { recursive: true }); writeFileSync(invQ, "untouched");
    const run = (...a: string[]) => runAnnotationCandidates(a, inv);
    const tracked = (d: string) => ["--review-ledger", resolve(`shared/data/${d}/review-ledger.json`)];
    for (const [args, msg] of [[["--replay", invH, "--review-ledger", "missing.json"], "Review ledger not found"], [["--replay", invH, ...tracked("yield")], "expected annotations"], [["--record-decision", "tape:1", "--status", "watched", "--reason", "R"], "trigger"]] as const) await expect(run(...args)).rejects.toThrow(msg);
    await run("--record-quarterly-review", "--decided-at", "2026-10-01");
    await expect(run("--record-quarterly-review", "--decided-at", "2026-09-30")).rejects.toThrow("precedes");
    await expect(run("--replay", invH, ...tracked("annotations"))).rejects.toThrow("No annotation-candidates.json snapshots");
    writeFileSync(join(invH, "annotation-candidates.json"), "{}");
    await expect(run("--replay", invH)).rejects.toThrow();
    writeFileSync(join(invH, "annotation-candidates.json"), JSON.stringify({ version: 1, generatedAt: "2026-09-07T16:00:00.000Z", coverage: [], candidates: [] }));
    writeFileSync(backup, "different");
    await expect(run("--replay", invH)).rejects.toThrow("Legacy backup already contains different evidence");
    expect([readFileSync(backup, "utf8"), readFileSync(invQ, "utf8")]).toEqual(["different", "untouched"]);
  });

  it("aggregates freeze waves, merges replay facts accurately, reopens waves for new events, and collects local notices/compliance", async () => {
    const mk = (id: string, type: string, severity: string, amountUsdAtEvent: number | null, chainName: string) => ({ id, type, severity, ts: Date.parse("2026-09-07T01:00:00Z"), coinId: "usdt-tether", title: "", summary: "", sourceUrl: null, payload: { ...(amountUsdAtEvent == null ? {} : { amountUsdAtEvent }), chainName } });
    const w = aggregateFreezeWaveCandidates([mk("a", "freeze.blocked", "warning", 1_500_000, "Tron"), mk("b", "freeze.destroyed", "critical", 500_000, "Ethereum")], () => null);
    expect([w[0].id, w[0].severity, w[0].sourceIds, w[0].description]).toEqual(["freeze-wave:usdt-tether:2026-09-07", "high", ["tape:a", "tape:b"], "2 freeze events (1 destroyed) · $2M total · Ethereum, Tron"]);
    const r = mkRoot("pharos-loc-");
    mkdirSync(join(r, "shared/data/annotations/coins"), { recursive: true });
    mkdirSync(join(r, "agents/h1"), { recursive: true }); mkdirSync(join(r, "agents/h2"), { recursive: true });
    writeFileSync(join(r, "shared/data/annotations/coins/cov.json"), '[{"date":"2026-09-06","kind":"regulatory","label":"M"}]');
    const m = { status: "authorized" as const, reviewedAt: "2026-09-05", references: [{ label: "E", url: "https://e.test" }] };
    const rows = collectLocalRegistryCandidates([makeCoin("n", { notices: [{ type: "danger", title: "OFAC", message: "OFAC", asOf: "2026-09-06", sources: [{ label: "O", url: "https://o.test" }] }], mica: m }), makeCoin("cov", { mica: m })], Date.parse("2026-09-07T00:00:00Z"), r);
    expect(rows.map((x) => x.id)).toEqual([expect.stringMatching(/^notice:n:2026-09-06:/), "compliance:n:mica:authorized:2026-09-05"]);
    const w1 = aggregateFreezeWaveCandidates([mk("a", "freeze.blocked", "warning", 1_500_000, "Tron")], () => null);
    const w2 = aggregateFreezeWaveCandidates([mk("b", "freeze.destroyed", "critical", 500_000, "Ethereum")], () => null);
    const w3 = aggregateFreezeWaveCandidates([mk("c", "freeze.blocked", "warning", null, "Arbitrum")], () => null);
    writeFileSync(join(r, "agents/h1/annotation-candidates.json"), JSON.stringify({ version: 1, generatedAt: "2026-09-07T08:00:00.000Z", coverage: [], candidates: w1 }));
    await runAnnotationCandidates(["--replay", "agents/h1"], r);
    await runAnnotationCandidates(["--record-decision", w[0].id!, "--status", "dismissed", "--reason", "w"], r);
    expect(readFileSync(join(r, "shared/data/annotations/review-ledger.json"), "utf8")).toContain('"tape:a"');
    await runAnnotationCandidates(["--replay", "agents/h1"], r);
    expect(readFileSync(join(r, "agents/annotation-candidates.md"), "utf8")).not.toContain(w[0].id!);
    writeFileSync(join(r, "agents/h2/annotation-candidates.json"), JSON.stringify({ version: 1, generatedAt: "2026-09-07T16:00:00.000Z", coverage: [], candidates: w2 }));
    await runAnnotationCandidates(["--replay", "agents"], r);
    expect(readFileSync(join(r, "agents/annotation-candidates.md"), "utf8")).toContain("2 freeze events (1 destroyed) · $2M total · Ethereum, Tron");
    writeFileSync(join(r, "agents/h2/annotation-candidates.json"), JSON.stringify({ version: 1, generatedAt: "2026-09-07T20:00:00.000Z", coverage: [], candidates: w3 }));
    await runAnnotationCandidates(["--replay", "agents"], r);
    expect(readFileSync(join(r, "agents/annotation-candidates.md"), "utf8")).toContain("3 freeze events (1 destroyed) · amount unavailable");
    // Explicit ids never absorb the snapshot's unreviewed tape:c, so the wave stays open; closing with no ids at all fails.
    const close = (...a: string[]) => runAnnotationCandidates(["--record-decision", ...a, "--status", "dismissed", "--reason", "w"], r);
    await close(w[0].id!, "--source-ids", "tape:b");
    expect(JSON.parse(readFileSync(join(r, "shared/data/annotations/review-ledger.json"), "utf8")).entries[w[0].id!].sourceIds).toEqual(["tape:a", "tape:b"]);
    await expect(close("freeze-wave:none:2026-09-07")).rejects.toThrow("No source event ids found");
    await expect(close(w[0].id!, "--source-ids", ",")).rejects.toThrow("at least one event id");
    // One whole fact per event, from its newest observation, in any order and through an already merged snapshot.
    const snap = (hour: string, ...e: Parameters<typeof mk>[]): AnnotationSnapshot => ({ version: 1, generatedAt: `2026-09-07T${hour}:00:00.000Z`, coverage: [], candidates: aggregateFreezeWaveCandidates(e.map((x) => mk(...x)), () => null) });
    const old = snap("08", ["a", "freeze.destroyed", "critical", 9e6, "Tron"], ["b", "freeze.blocked", "warning", 5e5, "Tron"]);
    const fresh = snap("16", ["a", "freeze.blocked", "warning", null, "Base"]);
    const merged = (...s: AnnotationSnapshot[]) => mergeSnapshots(s, "");
    const window = { source: "freeze", since: old.generatedAt, until: old.generatedAt, complete: true, pages: 1 };
    const replay = { ...old, generatedAt: snap("20").generatedAt, coverage: [window, { ...window, source: "depeg", until: snap("20").generatedAt }] };
    for (const m of [merged(old, fresh), merged(fresh, old), merged(merged(replay), fresh)]) expect(m.candidates[0]).toMatchObject({ description: "2 freeze events · amount unavailable · Base, Tron", severity: "med", sourceEvents: [{ id: "tape:a", amountUsd: null, destroyed: false }, { id: "tape:b", amountUsd: 5e5, observedAt: old.generatedAt }] });
  });
});
