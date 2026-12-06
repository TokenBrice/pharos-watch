// Nightly tier: PR coverage retained by scripts/__tests__/operator-cli-parsers.test.ts
import { describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";

import {
  auditRoute,
  blockAnalyticsCollection,
  capturePageSnapshots,
  captureRawSnapshot,
  collectAuditRows,
  createApiFailureReplayHandler,
  installFailureListeners,
} from "../maintenance/audit-seo-render-budget.mjs";
import {
  classifyRouteSurface,
  collectDirectoryHrefs,
  collectSnapshotFacts,
  diffInternalHrefs,
  evaluateSentinels,
  getRouteExpectations,
  selectReplayRoutes,
  UNENROLLED_SENTINEL_EXPECTATIONS,
} from "../lib/seo-render-facts.mjs";

const PROFILE_URL = "https://pharos.watch/stablecoin/usdt-tether/";

type SnapshotOptions = {
  url?: string;
  mode?: "raw" | "styled";
  viewport?: { width: number; height: number };
  scrollY?: number;
};

function makeSnapshot(html: string, options: SnapshotOptions = {}) {
  const url = options.url ?? PROFILE_URL;
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { url });
  return collectSnapshotFacts(dom.window.document as unknown as Document, {
    documentUrl: url,
    viewport: options.viewport ?? { width: 412, height: 915 },
    scrollY: options.scrollY ?? 0,
    visibleTextMode: options.mode ?? "styled",
  });
}

function makeCounters() {
  return {
    requests: 0,
    accountingErrors: 0,
    blockedAnalyticsRequests: 0,
    scriptRequests: 0,
    styleRequests: 0,
    fontRequests: 0,
    imageRequests: 0,
    siteDataRequests: 0,
    knownContentLengthBytes: 0,
    observedTransferBytes: 0,
    scriptKnownBytes: 0,
    scriptObservedBytes: 0,
    styleKnownBytes: 0,
    styleObservedBytes: 0,
    fontKnownBytes: 0,
    fontObservedBytes: 0,
  };
}

function makeFailures() {
  return { httpData: [] as unknown[], failedRequests: [] as unknown[], pageErrors: [] as unknown[], intentionalBlocks: [] as unknown[] };
}

function evaluate(snapshot: ReturnType<typeof makeSnapshot>, overrides: {
  surface?: string;
  raw?: ReturnType<typeof makeSnapshot> | null;
  tall?: ReturnType<typeof makeSnapshot> | null;
  hrefLoss?: { mobile: string[] | null; tall: string[] | null };
  replay?: boolean;
  baseline?: { mobile: ReturnType<typeof makeSnapshot> | null } | null;
  sourceGeneration?: string | null;
  expectations?: {
    panels?: { required?: string[]; notApplicable?: string[] };
    depegHistoryPreview?: boolean;
    deploymentFacts?: boolean;
  } | null;
} = {}) {
  return evaluateSentinels({
    surface: overrides.surface ?? "profile",
    snapshots: {
      raw: overrides.raw ?? null,
      mobile: snapshot,
      tall: overrides.tall === undefined ? snapshot : overrides.tall,
    },
    hrefLoss: overrides.hrefLoss ?? { mobile: [], tall: [] },
    captureStatus: "complete",
    replay: overrides.replay ?? false,
    baseline: overrides.baseline ?? null,
    sourceGeneration: overrides.sourceGeneration ?? null,
    expectations: overrides.expectations ?? null,
  });
}

function byId(sentinels: ReturnType<typeof evaluateSentinels>, id: string) {
  const match = sentinels.find((entry) => entry.id === id);
  if (!match) throw new Error(`missing sentinel ${id}`);
  return match;
}

const main = (heading: string, body = "") => `<main><h1>${heading}</h1>${body}</main>`;

function historyPanel(tab: string, text: string, hidden = true) {
  return `<div data-history-tab="${tab}"${hidden ? " hidden" : ""}>${text}</div>`;
}

function assuranceFixture(text: string, source = true) {
  const link = source ? ' <a href="https://example.test/report">Reserve source</a>' : "";
  return makeSnapshot(main("USDT", `<dl><div><dt>Proof of reserves</dt><dd>${text}${link}</dd></div></dl>`));
}

function poolSection({
  rows = 5,
  factual = true,
  chart = false,
  alert = false,
  wrapper = true,
  open = false,
}: { rows?: number; factual?: boolean; chart?: boolean; alert?: boolean; wrapper?: boolean; open?: boolean } = {}) {
  const rowHtml = Array.from({ length: rows }, (_, index) => (factual
    ? `<tr><td>POOL${index}</td><td>${index % 2 === 0 ? "ethereum" : "arbitrum"}</td><td>$${1000 - index}</td></tr>`
    : '<tr><td><div class="animate-pulse"></div></td><td></td><td></td></tr>')).join("");
  const body = [
    alert ? '<div role="alert">DEX liquidity data is temporarily unavailable.</div>' : "",
    wrapper
      ? `<details ${open ? "open" : ""}><summary>Full market breakdown</summary><div data-testid="dex-liquidity-top-pools-table"><table><tbody>${rowHtml}</tbody></table></div></details>`
      : "",
    chart ? '<div role="figure" aria-label="TVL trend chart"></div>' : "",
  ].join("");
  return `<main><h1>USDT (USDT) stablecoin analytics</h1><section id="dex-liquidity">${wrapper ? `<div data-lazy-section="">${body}</div>` : body}</section><a href="/stablecoin/usdc-circle/">USDC</a></main>`;
}

// Nightly tier: audit-seo-render-budget is an operator tool with no CI caller and
// no PR-tier guard; only its untagged "SEO render audit CLI and report" cases
// (argument parsing, route eligibility, report counters) stay on the PR tier.
describe("SEO render audit fixture collection", () => {
  it("counts factual table rows separately from an identical empty skeleton", () => {
    const factual = makeSnapshot(poolSection({ rows: 2 }));
    const skeleton = makeSnapshot(poolSection({ rows: 2, factual: false }));

    expect(factual.tables).toContainEqual(expect.objectContaining({ rows: 2, factualRows: 2 }));
    expect(skeleton.tables).toContainEqual(expect.objectContaining({ rows: 2, factualRows: 0 }));
  });

  it("detects a grade card grid without requiring table rows", () => {
    const snapshot = makeSnapshot(
      '<main><h1>Safety Scores</h1><section id="data"><a href="/stablecoin/usdt-tether/">USDT A+ 92</a><a href="/stablecoin/usdc-circle/">USDC A 88</a></section></main>',
    );

    expect(snapshot.tables).toHaveLength(0);
    expect(snapshot.cards.dataRoot).toMatchObject({ present: true, profileLinks: 2, factualProfileLinks: 2 });
  });

  it("does not let script or Flight payload text inflate content counts", () => {
    const payload = "x".repeat(5_000);
    const snapshot = makeSnapshot(
      `<main><h1>Home</h1><p>Real facts</p><script>self.__next_f.push(${JSON.stringify(payload)})</script></main>`,
    );

    expect(snapshot.mainDomTextChars).toBe("HomeReal facts".length);
    expect(snapshot.mainDomTextChars).toBeLessThan(1_000);
  });

  it("retains a streamed raw anchor outside main in whole-document comparisons", () => {
    const snapshot = makeSnapshot('<main><h1>Home</h1></main><a href="/outside-stream/">Outside</a>');

    expect(snapshot.internalHrefs).toContain("/outside-stream/");
    expect(snapshot.mainInternalHrefs).not.toContain("/outside-stream/");
  });

  it("reports raw styled visibility as unavailable while hydrated collection provides it", () => {
    const html = '<main><h1>Home</h1><p>Visible words</p><p style="display: none">Hidden words</p></main>';
    const raw = makeSnapshot(html, { mode: "raw" });
    const styled = makeSnapshot(html, { mode: "styled" });

    expect(raw.mainVisibleTextChars).toBeNull();
    expect(raw.mainVisibleTextReason).toBe("unstyled-raw-parser");
    expect(styled.mainVisibleTextChars).toBeGreaterThan(0);
    expect(styled.mainVisibleTextChars).toBeLessThan(styled.mainDomTextChars ?? 0);
  });

  it("normalizes absolute and relative duplicates while keeping fragment targets distinct", () => {
    const snapshot = makeSnapshot(
      '<main><h1>Home</h1><a href="/a/">A</a><a href="/a/">A again</a><a href="https://pharos.watch/a/">Absolute</a><a href="/a/#frag">Fragment</a></main>',
    );

    expect(snapshot.internalHrefs).toEqual(["/a/", "/a/#frag"]);
  });

  it("records a closed disclosure with retained pool text and an empty inactive panel", () => {
    const snapshot = makeSnapshot(`${poolSection({ rows: 5 })}${historyPanel("peg", "")}${historyPanel("nav", "Nav facts", false)}`);

    expect(snapshot.disclosures).toContainEqual(expect.objectContaining({ label: "Full market breakdown", open: false }));
    expect(snapshot.disclosures[0]?.bodyTextChars).toBeGreaterThan(0);
    expect(snapshot.panels).toContainEqual(expect.objectContaining({ tab: "peg", hidden: true, textChars: 0 }));
  });

  it("records real time elements as observed dates without inventing a producer clock", () => {
    const snapshot = makeSnapshot('<main><h1>Home</h1><time datetime="2026-10-27T12:00:00Z">Oct 27, 2026</time></main>');

    expect(snapshot.observedDates).toEqual([{ datetime: "2026-10-27T12:00:00Z", text: "Oct 27, 2026" }]);
  });
});

describe("SEO render audit sentinels", () => {
  const expectSentinel = (sentinels: ReturnType<typeof evaluateSentinels>, id: string, match: Record<string, unknown>) =>
    expect(byId(sentinels, id)).toMatchObject(match);

  it("accepts bounded pool facts inside a closed disclosure and a deferred chart", () => {
    const snapshot = makeSnapshot(poolSection({ rows: 5 }));
    const sentinels = evaluate(snapshot, { raw: snapshot });
    expectSentinel(sentinels, "profile.dex-pool-table", { status: "present", observedCount: 5 });
    expectSentinel(sentinels, "profile.dex-chart-deferral", { status: "present" });
    expectSentinel(sentinels, "href.retention", { status: "present" });
  });

  it.each([
    ["over-bound pool table", { rows: 6 }, "profile.dex-pool-table", { status: "missing", reason: "pool-table-row-bound-exceeded", observedCount: 6 }],
    ["empty skeleton pool table", { rows: 2, factual: false }, "profile.dex-pool-table", { status: "missing", reason: "pool-table-without-factual-rows" }],
    ["early-mounted TVL chart", { rows: 5, chart: true }, "profile.dex-chart-deferral", { status: "missing", reason: "tvl-chart-mounted-before-first-open" }],
    ["unreached lazy wrapper", { wrapper: false }, "profile.dex-pool-table", { status: "not-observed", reason: "outer-lazy-section-not-mounted" }],
    ["failed DEX read", { rows: 0, wrapper: false, alert: true }, "profile.dex-pool-table", { status: "not-observed", reason: "dex-data-unavailable" }],
  ] as const)("diagnoses %s distinctly", (_label, opts, id, expected) => {
    expectSentinel(evaluate(makeSnapshot(poolSection(opts))), id, expected);
  });

  it("diagnoses an empty inactive history panel and accepts populated panels", () => {
    const nav = historyPanel("nav", "Nav facts", false);
    expectSentinel(evaluate(makeSnapshot(main("USDT", historyPanel("peg", "") + nav))), "profile.history-panel-facts", {
      status: "missing", reason: "inactive-history-panel-without-facts", observedCount: 1,
    });
    expectSentinel(evaluate(makeSnapshot(main("USDT", historyPanel("peg", "Peg facts") + nav))), "profile.history-panel-facts", {
      status: "present", observedCount: 2,
    });
    expectSentinel(evaluate(makeSnapshot(main("USDT"))), "profile.history-panel-facts", {
      status: "not-observed", reason: "history-panels-not-mounted",
    });
  });

  it("enrolls the five-pilot inactive depeg preview, its links and the replay snapshot", () => {
    const previewPanel = ({ rows = 6, hrefs = 0, caption = true, scope = true } = {}) => {
      const links = Array.from({ length: hrefs }, (_, i) => `<a href="/depeg/usdt-2023-0${i + 1}-01/">Event record</a>`).join("");
      const rowsHtml = Array.from({ length: rows }, (_, i) =>
        `<tr><td>2023-01-0${i + 1}</td><td>+1${i} bps</td><td>1h</td><td>Recovered</td><td>Historical backfill</td></tr>`).join("");
      const captionHtml = caption
        ? `<caption>Latest ${rows} of 248 archived incidents · as of 2026-10-17 UTC. ${scope ? "Recorded history; coverage may be incomplete." : ""}</caption>`
        : "";
      return `<main><h1>USDT</h1><div id="grade-history" data-history-tab="grade"></div><div id="depeg-history" data-history-tab="depeg" hidden><div data-testid="depeg-history-preview"><table>${captionHtml}<tbody>${rowsHtml}</tbody></table>${links}</div></div></main>`;
    };
    const expectations = getRouteExpectations("/stablecoin/usdt-tether/");
    expect(expectations).toEqual({ panels: { required: ["depeg"] }, depegHistoryPreview: true, deploymentFacts: true });
    expect(getRouteExpectations("/stablecoin/tusd-trueusd/")).not.toBeNull();
    expect(getRouteExpectations("/stablecoin/usde-ethena/")).toBeNull();
    expect(getRouteExpectations("/stablecoin/usds-sky/")).toBeNull();

    const html = previewPanel({ hrefs: 1 });
    const raw = makeSnapshot(html);
    const mobile = makeSnapshot(html);
    const present = evaluate(mobile, { raw, expectations });
    expectSentinel(present, "profile.depeg-history-preview", { status: "present", observedCount: 6 });
    expectSentinel(present, "profile.depeg-preview-hrefs", { status: "present", observedCount: 1 });
    expectSentinel(present, "profile.history-initial-scroll", { status: "present" });
    expectSentinel(evaluate(mobile, { raw, replay: true, baseline: { mobile: raw }, expectations }), "profile.depeg-history-preview", { status: "present" });

    for (const [options, reason] of [
      [{ rows: 7 }, "depeg-preview-row-bound-exceeded"],
      [{ caption: false }, "depeg-preview-capture-date-missing"],
      [{ scope: false }, "depeg-preview-scope-missing"],
    ] as const) {
      expectSentinel(evaluate(makeSnapshot(previewPanel(options)), { expectations }), "profile.depeg-history-preview", { status: "missing", reason });
    }
    expectSentinel(evaluate(makeSnapshot(previewPanel({ hrefs: 0 })), { raw, expectations }), "profile.depeg-preview-hrefs", { status: "missing", reason: "depeg-preview-destination-lost" });
    expectSentinel(evaluate(mobile, { raw: makeSnapshot(html, { scrollY: 120 }), expectations }), "profile.history-initial-scroll", { status: "missing", reason: "initial-scroll-offset" });
    expect(evaluate(mobile).map((entry: { id: string }) => entry.id)).not.toContain("profile.depeg-history-preview");
  });

  it("keeps panel applicability from a route fixture instead of assuming every panel should exist", () => {
    const peg = historyPanel("peg", "Peg facts");
    const expectations = { panels: { required: ["peg"], notApplicable: ["depeg"] } };
    const sentinels = evaluate(makeSnapshot(main("USDT", peg)), { expectations });
    expectSentinel(sentinels, "profile.history-panel.peg", { status: "present" });
    expectSentinel(sentinels, "profile.history-panel.depeg", { status: "not-applicable", reason: "panel-not-applicable-for-route-fixture" });
    expectSentinel(evaluate(makeSnapshot(main("USDT", peg + historyPanel("depeg", "Depeg facts"))), { expectations }), "profile.history-panel.depeg", { status: "present" });
    expectSentinel(evaluate(makeSnapshot(main("USDT", historyPanel("nav", "Nav facts"))), { expectations: { panels: { required: ["peg"] } } }), "profile.history-panel.peg", {
      status: "missing", reason: "required-panel-without-facts",
    });
  });

  it("diagnoses a blanket audit claim while accepting method-specific static answers", () => {
    expectSentinel(evaluate(assuranceFixture("Independent Audit")), "profile.static-assurance-answer", { status: "missing", reason: "blanket-audit-claim" });
    for (const label of ["Examination", "Audit", "Independent Report"]) {
      expectSentinel(evaluate(assuranceFixture(label)), "profile.static-assurance-answer", { status: "present" });
    }
    expectSentinel(evaluate(makeSnapshot(main("USDT"))), "profile.static-assurance-answer", { status: "not-observed", reason: "static-assurance-answer-not-found" });
  });

  it("retains Alt-Pegs directory destinations and diagnoses a replay loss", () => {
    const altPegs = (links = "") => makeSnapshot(main("Alt pegs", links), { url: "https://pharos.watch/alt-pegs/" });
    const eur = '<a href="/stablecoins/eur/">EUR</a>';
    const directory = altPegs(eur + '<a href="/stablecoins/gbp/">GBP</a>');
    expect(collectDirectoryHrefs(directory)).toEqual(["/stablecoins/eur/", "/stablecoins/gbp/"]);
    expectSentinel(evaluate(directory, { surface: "alt-pegs" }), "alt-pegs.directory", { status: "present", observedCount: 2 });
    expectSentinel(evaluate(altPegs(), { surface: "alt-pegs" }), "alt-pegs.directory", { status: "missing", reason: "currency-hub-directory-empty" });
    expectSentinel(evaluate(altPegs(eur), { surface: "alt-pegs", replay: true, baseline: { mobile: directory } }), "alt-pegs.directory", {
      status: "missing", reason: "currency-hub-destination-lost", observedCount: 1,
    });
  });

  it.each([
    ["safety-scores", "https://pharos.watch/safety-scores/", "Safety Scores", "safety-scores.card-facts", [
      ['<section id="data"><a href="/stablecoin/usdt-tether/">USDT A+ 92</a></section>', { status: "present", observedCount: 1 }],
      ['<section id="data"><p role="alert">Ratings are temporarily unavailable.</p></section>', { status: "not-observed", reason: "report-cards-unavailable" }],
      ["", { status: "not-observed", reason: "safety-scores-data-section-not-found" }],
    ]],
    ["compliance", "https://pharos.watch/compliance/", "Compliance", "compliance.overview-rows", [
      ['<div data-table-id="compliance-overview"><table><tbody><tr><td>MiCA</td><td>Authorised</td></tr></tbody></table></div>', { status: "present", observedCount: 1 }],
      ['<div data-table-id="compliance-overview"><table><tbody></tbody></table></div>', { status: "missing", reason: "compliance-overview-without-factual-rows" }],
      ["", { status: "not-observed", reason: "compliance-overview-not-mounted" }],
    ]],
  ] as const)("reports %s surface states distinctly", (surface, url, heading, sentinelId, cases) => {
    for (const [body, expected] of cases) {
      expectSentinel(evaluate(makeSnapshot(main(heading, body), { url }), { surface }), sentinelId, expected);
    }
  });

  it("enrolls the B1 dated preview and keeps it under an API-failure replay", () => {
    const preview = ({ cards = 2, date = true, caption = true, badges = 2, rowsShown = null }: { cards?: number; date?: boolean; caption?: boolean; badges?: number; rowsShown?: number | null } = {}) => {
      const anchors = Array.from({ length: cards }, (_, i) => `<a href="/stablecoin/coin-${i}/">Coin ${i}${i < badges ? ' <span aria-label="Safety grade A">A</span>' : ""}</a>`).join("");
      const captionText = caption ? `<span>Top ${rowsShown ?? cards} of 394 rated active stablecoins by Safety Score</span>` : "";
      return '<main><h1>Safety Scores</h1><section id="data" aria-label="Safety score cards">'
        + (date ? '<a href="/datasets/scores-latest/2026-10-28.json"><time datetime="2026-10-28T07:18:26.000Z">Grades as of 2026-10-28</time></a>' : "")
        + captionText + anchors + "</section></main>";
    };
    const surface = "safety-scores";
    const snapshot = (options?: Parameters<typeof preview>[0], mode?: SnapshotOptions["mode"]) =>
      makeSnapshot(preview(options), { url: "https://pharos.watch/safety-scores/", mode });
    const healthy = snapshot();
    const healthyRaw = snapshot(undefined, "raw");
    const sentinel = "safety-scores.dated-preview";

    expectSentinel(evaluate(healthy, { surface, raw: healthyRaw }), sentinel, { status: "present", observedCount: 2 });
    expectSentinel(evaluate(healthy, { surface }), sentinel, { status: "not-observed", reason: "raw-snapshot-unavailable" });
    for (const [options, reason] of [
      [{ date: false }, "grade-date-time-missing"],
      [{ caption: false }, "preview-caption-missing"],
      [{ rowsShown: 21 }, "preview-row-bound-exceeded"],
      [{ badges: 0 }, "preview-grade-facts-missing"],
    ] as const) {
      expectSentinel(evaluate(healthy, { surface, raw: snapshot(options, "raw") }), sentinel, { status: "missing", reason });
    }

    const replayOpts = { surface, replay: true, raw: healthyRaw, baseline: { mobile: healthy } };
    const retained = evaluate(healthy, replayOpts);
    expectSentinel(retained, sentinel, { status: "present", observedCount: 2 });
    expectSentinel(retained, "safety-scores.card-facts", { status: "present" });

    const lost = evaluate(snapshot({ date: false }), replayOpts);
    expectSentinel(lost, sentinel, { status: "missing", reason: "dated-preview-lost-under-api-failure" });
    expectSentinel(lost, "safety-scores.card-facts", { status: "present" });
  });

  it("enrolls the C3 contract fold from its plain row text", () => {
    const profile = ({ rows = 3, duplicate = false, fold = true, label = "Contract addresses" }: { rows?: number; duplicate?: boolean; fold?: boolean; label?: string } = {}) => {
      const items = Array.from({ length: rows }, (_, i) => `<li>Ethereum 0xabc${i}</li>`);
      if (duplicate) items.push(items[0]);
      return `<main><h1>USDT (USDT)</h1>${fold ? `<details data-module-fold=""><summary>${label} (${rows})</summary><ul>${items.join("")}</ul></details>` : ""}</main>`;
    };
    const expectations = { deploymentFacts: true };
    const sentinel = "profile.deployment-facts";
    const current = makeSnapshot(profile());

    expect(current.deploymentFold).toMatchObject({ folds: 1, rows: 3 });
    for (const [options, expected] of [
      [{}, { status: "present", observedCount: 3 }],
      [{ duplicate: true }, { status: "present", observedCount: 4 }],
      [{ fold: false }, { status: "not-observed", reason: "contract-fold-absent" }],
      [{ rows: 0 }, { status: "missing", reason: "contract-fold-without-address-text" }],
    ] as const) {
      const html = profile(options);
      expectSentinel(evaluate(makeSnapshot(html), { raw: makeSnapshot(html), expectations }), sentinel, expected);
    }
    expectSentinel(evaluate(makeSnapshot(profile({ fold: false })), { raw: current, expectations }), sentinel, { status: "missing", reason: "deployment-fold-lost-after-hydration" });
    expectSentinel(evaluate(current, { expectations }), sentinel, { status: "not-observed", reason: "raw-snapshot-unavailable" });
    expect(makeSnapshot(profile({ label: "Review notes" })).deploymentFold.folds).toBe(0);
  });

  it("reports a swapped destination even when the total link count is unchanged", () => {
    const raw = makeSnapshot('<main><h1>Home</h1><a href="/a/">A</a><a href="/b/">B</a></main>');
    const mobile = makeSnapshot('<main><h1>Home</h1><a href="/a/">A</a><a href="/c/">C</a></main>');
    expect(raw.internalHrefs).toHaveLength(mobile.internalHrefs.length);
    const hrefLoss = { mobile: diffInternalHrefs(raw.internalHrefs, mobile.internalHrefs), tall: [] as string[] };
    expect(hrefLoss.mobile).toEqual(["/b/"]);
    expectSentinel(evaluate(mobile, { raw, hrefLoss }), "href.retention", { status: "missing", reason: "internal-destinations-lost", observedCount: 1 });
  });

  it("keeps unavailable main content unavailable rather than a successful zero", () => {
    const sentinels = evaluate(makeSnapshot("<h1>No main element</h1>"), { surface: "generic" });
    expectSentinel(sentinels, "main.dom-text", { status: "not-observed", reason: "main-element-missing", observedCount: null });
    expectSentinel(sentinels, "document.h1", { status: "present" });
  });

  it("keeps an unknown route generic without fabricating template expectations", () => {
    const sentinels = evaluate(makeSnapshot("<main><h1>Home</h1><p>Facts</p></main>", { url: "https://pharos.watch/" }), { surface: classifyRouteSurface("/") });
    expect(sentinels.map((entry) => entry.id)).toEqual(["document.h1", "main.dom-text", "href.retention"]);
  });

  it("lists only unenrolled later-wave expectations and evaluates the enrolled ones", () => {
    expect(UNENROLLED_SENTINEL_EXPECTATIONS.map((entry: { ownerItem: string }) => entry.ownerItem)).toEqual(["C4", "B2"]);
    const unenrolledIds = UNENROLLED_SENTINEL_EXPECTATIONS.map((entry: { id: string }) => entry.id);
    expect(unenrolledIds).not.toContain("safety-scores.dated-preview");
    expect(unenrolledIds).not.toContain("profile.deployment-facts");
    expect(evaluate(makeSnapshot(poolSection({ rows: 5 }))).map((entry: { id: string }) => entry.id)).not.toEqual(expect.arrayContaining(unenrolledIds));
  });

  it("records capture failures as not-observed and propagates observed generation", () => {
    expect(evaluateSentinels({
      surface: "profile", snapshots: { raw: null, mobile: null, tall: null },
      hrefLoss: { mobile: null, tall: null }, captureStatus: "failed", sourceGeneration: null,
    })).toEqual([{ id: "capture.snapshot", status: "not-observed", reason: "capture-failed", observedCount: null, sourceGeneration: null }]);
    expect(evaluate(makeSnapshot(poolSection({ rows: 5 })), { sourceGeneration: "gen-42" }).every((e) => e.sourceGeneration === "gen-42")).toBe(true);
  });
});

describe("SEO render audit failure buckets", () => {
  function makeEventPage() {
    const handlers = new Map<string, Array<(arg: unknown) => unknown>>();
    return {
      on(event: string, handler: (arg: unknown) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      emit(event: string, arg: unknown) {
        for (const handler of handlers.get(event) ?? []) handler(arg);
      },
    };
  }

  const response = (url: string, status: number, { headers = {}, resourceType = "fetch" } = {}) => ({
    url: () => url,
    status: () => status,
    headers: () => headers,
    request: () => ({ resourceType: () => resourceType }),
  });

  it("separates data HTTP failures, failed scripts, page errors and intentional blocks", () => {
    const page = makeEventPage();
    const failures = makeFailures();
    const counters = makeCounters();
    const provenance = { sourceGeneration: null as string | null, source: null as string | null };
    const intentional = { analyticsUrls: new Set<string>(), replayUrls: new Set<string>() };
    installFailureListeners(page, { counters, failures, intentional, provenance, origin: "https://pharos.watch" });

    page.emit("response", response("https://pharos.watch/_site-data/stablecoins", 503, {
      headers: { "x-data-updated-at": "2026-10-27T00:00:00Z", "cache-control": "no-store" },
    }));
    page.emit("response", response("https://pharos.watch/_next/static/chunks/app.js", 404, { resourceType: "script" }));
    page.emit("response", response("https://pharos.watch/_site-data/stablecoins", 503, {
      headers: { "x-pharos-seo-audit-injection": "api-failure-replay" },
    }));
    page.emit("pageerror", new Error("boom"));
    page.emit("requestfailed", {
      url: () => "https://pharos.watch/health",
      resourceType: () => "fetch",
      failure: () => ({ errorText: "net::ERR_FAILED" }),
    });
    intentional.analyticsUrls.add("https://www.google-analytics.com/g/collect?v=2");
    page.emit("requestfailed", {
      url: () => "https://www.google-analytics.com/g/collect?v=2",
      resourceType: () => "fetch",
      failure: () => ({ errorText: "net::ERR_ABORTED" }),
    });

    expect(failures.httpData).toEqual([
      expect.objectContaining({
        url: "https://pharos.watch/_site-data/stablecoins",
        status: 503,
        headers: expect.objectContaining({ "x-data-updated-at": "2026-10-27T00:00:00Z" }),
      }),
    ]);
    expect(failures.failedRequests).toEqual([
      expect.objectContaining({ url: "https://pharos.watch/_next/static/chunks/app.js", failure: "http-404" }),
      expect.objectContaining({ url: "https://pharos.watch/health", failure: "net::ERR_FAILED" }),
    ]);
    expect(failures.pageErrors).toEqual([{ message: "boom" }]);
    expect(provenance).toEqual({ sourceGeneration: "2026-10-27T00:00:00Z", source: "response-header:x-data-updated-at" });
  });

  it("suppresses analytics collection before navigation and records it as intentional", async () => {
    const routes: Array<{ predicate: (url: URL) => boolean; handler: (route: unknown) => Promise<void> }> = [];
    const page = {
      route: async (predicate: (url: URL) => boolean, handler: (route: unknown) => Promise<void>) => {
        routes.push({ predicate, handler });
      },
    };
    const counters = makeCounters();
    const intentional = { analyticsUrls: new Set<string>() };

    await blockAnalyticsCollection(page, counters, intentional);

    expect(routes).toHaveLength(1);
    expect(routes[0]!.predicate(new URL("https://www.google-analytics.com/g/collect?v=2"))).toBe(true);
    expect(routes[0]!.predicate(new URL("https://pharos.watch/stablecoin/usdt-tether/"))).toBe(false);

    const abort = vi.fn(async () => undefined);
    await routes[0]!.handler({
      request: () => ({ url: () => "https://www.google-analytics.com/g/collect?v=2" }),
      abort,
    });
    expect(counters.blockedAnalyticsRequests).toBe(1);
    expect(intentional.analyticsUrls.has("https://www.google-analytics.com/g/collect?v=2")).toBe(true);
    expect(abort).toHaveBeenCalledTimes(1);
  });

});

describe("SEO render audit API-failure replay", () => {
  function makeFakeRoute(url: string) {
    const fulfill = vi.fn(async () => undefined);
    const fallback = vi.fn(async () => undefined);
    return { route: { request: () => ({ url: () => url }), fulfill, fallback }, fulfill, fallback };
  }

  function makeMockBrowser(evalResult: (arg: unknown) => unknown) {
    const calls: string[] = [];
    const routeCalls: Array<{ pattern: unknown; handler: (route: unknown) => Promise<void> }> = [];
    const page = {
      route: vi.fn(async (pattern: unknown, handler: (route: unknown) => Promise<void>) => { routeCalls.push({ pattern, handler }); calls.push("route"); }),
      on: vi.fn(),
      setContent: vi.fn(async () => { calls.push("setContent"); }),
      goto: vi.fn(async () => { calls.push("goto"); }),
      waitForTimeout: vi.fn(async () => { calls.push("wait"); }),
      evaluate: vi.fn(async (arg: unknown) => { calls.push("evaluate"); return evalResult(arg); }),
      setViewportSize: vi.fn(async (size: { width: number; height: number }) => { calls.push(`viewport:${size.width}x${size.height}`); }),
      title: vi.fn(async () => "Title"),
    };
    const context = { newPage: async () => page, close: async () => { calls.push("close"); } };
    const browser = { newContext: vi.fn(async (options: unknown) => { calls.push(`newContext:${JSON.stringify(options)}`); return context; }) };
    return { browser, page, calls, routeCalls };
  }

  function replayCheck(origin: string) {
    const failures = makeFailures();
    const intentional = { replayUrls: new Set<string>() };
    const handler = createApiFailureReplayHandler({ origin, failures, intentional });
    return {
      failures, intentional,
      run: async (url: string) => { const fake = makeFakeRoute(url); await handler(fake.route); return fake; },
    };
  }

  it("injects 503 data reads with no-store while letting HTML and assets through", async () => {
    const { failures, intentional, run } = replayCheck("https://pharos.watch");
    for (const url of ["https://pharos.watch/_site-data/stablecoins", "https://pharos.watch/api/reference/coins"]) {
      expect((await run(url)).fulfill).toHaveBeenCalledWith(expect.objectContaining({
        status: 503,
        headers: expect.objectContaining({ "cache-control": "no-store", "x-pharos-seo-audit-injection": "api-failure-replay" }),
      }));
    }
    expect(failures.intentionalBlocks).toHaveLength(2);
    expect(intentional.replayUrls.size).toBe(2);

    for (const url of ["https://pharos.watch/stablecoin/usdt-tether/", "https://pharos.watch/_next/static/app.js", "https://cdn.example/app.css"]) {
      const fake = await run(url);
      expect(fake.fallback).toHaveBeenCalledTimes(1);
      expect(fake.fulfill).not.toHaveBeenCalled();
    }
  });

  it("blocks both B1 score-seed reads and follows an API-base override", async () => {
    const { intentional, run } = replayCheck("https://staging.example.test");
    for (const url of [
      "https://staging.example.test/_site-data/report-cards/v9-table",
      "https://staging.example.test/_site-data/stablecoins",
      "https://staging.example.test/api/report-cards/v9-table",
    ]) {
      expect((await run(url)).fulfill, url).toHaveBeenCalledWith(expect.objectContaining({ status: 503 }));
    }
    expect(intentional.replayUrls.size).toBe(3);

    const foreign = await run("https://api.example.test/_site-data/stablecoins");
    expect(foreign.fallback).toHaveBeenCalledTimes(1);
    expect(foreign.fulfill).not.toHaveBeenCalled();
  });

  it("parses already-fetched bytes in a JS-disabled page with every request blocked before content", async () => {
    const { browser, calls, routeCalls } = makeMockBrowser(() => ({ internalHrefs: ["/a/"] }));
    const result = await captureRawSnapshot(browser, PROFILE_URL, "<main></main>");
    expect(result).toEqual({ snapshot: { internalHrefs: ["/a/"] }, blockedRequests: 0 });
    expect(calls.slice(0, 3)).toEqual([
      `newContext:${JSON.stringify({ viewport: { width: 412, height: 915 }, javaScriptEnabled: false })}`,
      "route",
      "setContent",
    ]);
    expect(calls).toContain("close");

    const abort = vi.fn(async () => undefined);
    await routeCalls[0]!.handler({ abort });
    expect(abort).toHaveBeenCalledTimes(1);
  });

  it("retains static assurance answers and reviewed reference destinations under injected failures", () => {
    const baseline = assuranceFixture("Examination by Deloitte");
    const retained = evaluate(assuranceFixture("Examination by Deloitte"), { replay: true, baseline: { mobile: baseline } });
    expect(byId(retained, "profile.static-assurance-answer")).toMatchObject({ status: "present", observedCount: 1 });

    for (const replay of [assuranceFixture("Independent Audit"), assuranceFixture("Examination by Deloitte", false), makeSnapshot(main("USDT"))]) {
      expect(byId(evaluate(replay, { replay: true, baseline: { mobile: baseline } }), "profile.static-assurance-answer").status).toBe("missing");
    }
  });

  it("does not require pool rows or chart data when the API-failed DEX card stays unavailable", () => {
    const baseline = makeSnapshot(poolSection({ rows: 5 }));
    const replay = makeSnapshot('<main><h1>USDT</h1><section id="dex-liquidity"><div data-lazy-section=""><div role="alert">DEX liquidity data is temporarily unavailable.</div></div></section></main>');
    const sentinels = evaluate(replay, { replay: true, baseline: { mobile: baseline } });
    expect(byId(sentinels, "profile.dex-pool-table")).toMatchObject({ status: "not-observed", reason: "api-failure-replay-pool-data-unavailable" });
    expect(byId(sentinels, "profile.dex-chart-deferral")).toMatchObject({ status: "not-observed", reason: "api-failure-replay-no-live-dex-read" });
  });

  it("installs replay interception in a fresh context before navigation", async () => {
    const snapshot = { internalHrefs: [], h1: { count: 1, text: "x" }, mainDomTextChars: 1, panels: [], surfaces: {}, assuranceAnswers: [], observedDates: [], mainInternalHrefs: [] };
    const { browser, page, calls, routeCalls } = makeMockBrowser((arg) => (typeof arg === "string" ? snapshot : []));
    const result = await capturePageSnapshots(browser, PROFILE_URL, {
      waitMs: 0, counters: makeCounters(), failures: makeFailures(),
      provenance: { sourceGeneration: null, source: null }, replay: true, origin: "https://pharos.watch",
    });

    expect(calls.indexOf("route")).toBeLessThan(calls.indexOf("goto"));
    expect(calls).toContain("viewport:412x12000");
    expect(routeCalls).toHaveLength(2);
    expect(page.on).toHaveBeenCalled();
    expect(result.mobile).toBe(snapshot);
    expect(result.tall).toBe(snapshot);
    expect(calls).toContain("close");
  });
});

describe("SEO render audit route orchestration", () => {
  const rawSnapshot = () => makeSnapshot(poolSection({ rows: 5 }), { mode: "raw" });
  const mobileSnapshot = () => makeSnapshot(poolSection({ rows: 5 }));
  const htmlResponse = { html: "<main></main>", status: 200, htmlBytes: 13, cdnCacheControl: "", contentType: "text/html" };
  const capture = (mobile: ReturnType<typeof makeSnapshot>, title: string, timing: unknown = null) => ({
    mobile, tall: mobile, timing, title, intentional: { analyticsUrls: new Set(), replayUrls: new Set() },
  });
  const auditDeps = (overrides: Record<string, unknown> = {}) => ({
    waitMs: 0,
    fetchHtmlImpl: async () => ({ ...htmlResponse, cacheControl: "", cfCacheStatus: "" }),
    captureRawSnapshotImpl: async () => ({ snapshot: rawSnapshot(), blockedRequests: 0 }),
    capturePageSnapshotsImpl: async () => ({ ...capture(mobileSnapshot(), "T"), tall: mobileSnapshot() }),
    ...overrides,
  });

  it("collects raw, mobile and tall observations and reports partial evidence", async () => {
    const row = await auditRoute({}, "https://pharos.watch/", "/stablecoin/usdt-tether/", auditDeps({
      fetchHtmlImpl: async () => ({ ...htmlResponse, cacheControl: "public", cfCacheStatus: "HIT" }),
      captureRawSnapshotImpl: async () => ({ snapshot: rawSnapshot(), blockedRequests: 3 }),
      capturePageSnapshotsImpl: async () => capture(mobileSnapshot(), "USDT", { domContentLoadedMs: 1, loadMs: 2, responseStartMs: 0 }),
    }));
    expect(row).toMatchObject({ route: "/stablecoin/usdt-tether/", captureStatus: "complete", captureReason: null, status: 200, cfCacheStatus: "HIT", title: "USDT" });
    expect(row.hrefLoss).toEqual({ mobile: [], tall: [] });
    expect(row.failures.intentionalBlocks).toContainEqual({ kind: "offline-raw-parser", count: 3 });
    expect(row.apiFailureReplay).toBeNull();
    expect(byId(row.sentinels, "profile.dex-pool-table")).toMatchObject({ status: "present" });
  });

  it("fails one route without losing later evidence", async () => {
    let calls = 0;
    const result = await collectAuditRows({}, "https://pharos.watch/", ["/stablecoin/a/", "/stablecoin/b/"], {}, {
      auditRouteImpl: (async () => {
        if (++calls === 1) throw new Error("navigation timeout");
        return { route: "/stablecoin/b/", captureStatus: "complete" };
      }) as never,
    });
    expect(result.unrecoverable).toBe(true);
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]).toMatchObject({ route: "/stablecoin/a/", captureStatus: "failed" });
    expect(result.rows[1]).toEqual({ route: "/stablecoin/b/", captureStatus: "complete" });
    expect(calls).toBe(2);
  });

  it("raises the runtime failure signal only for unrecoverable captures, not diagnostics", async () => {
    let call = 0;
    const result = await collectAuditRows({}, "https://pharos.watch/", ["/a/", "/b/"], {}, {
      auditRouteImpl: (async () => (++call === 1
        ? { route: "/a/", captureStatus: "failed", apiFailureReplay: null, sentinels: [{ id: "capture.snapshot", status: "not-observed" }] }
        : { route: "/b/", captureStatus: "complete", apiFailureReplay: null, sentinels: [{ id: "profile.dex-pool-table", status: "missing" }] })) as never,
    });
    expect(result.unrecoverable).toBe(true);
    expect(result.rows).toHaveLength(2);

    const advisory = await collectAuditRows({}, "https://pharos.watch/", ["/b/"], {}, {
      auditRouteImpl: (async () => ({
        route: "/b/", captureStatus: "complete", apiFailureReplay: { status: "complete", reason: null },
        sentinels: [{ id: "profile.dex-pool-table", status: "missing" }],
      })) as never,
    });
    expect(advisory.unrecoverable).toBe(false);
  });

  it("returns partial evidence instead of throwing when both acquires fail", async () => {
    const row = await auditRoute({}, "https://pharos.watch/", "/stablecoin/usdt-tether/", {
      waitMs: 0,
      fetchHtmlImpl: async () => { throw new Error("fetch timeout"); },
      capturePageSnapshotsImpl: async () => { throw new Error("navigation timeout"); },
    });
    expect(row.captureStatus).toBe("failed");
    expect(row.captureReason).toContain("raw-fetch-failed");
    expect(row.captureReason).toContain("browser-capture-failed");
    expect(row.failures.httpData).toEqual([]);
    expect(row.sentinels).toEqual([{ id: "capture.snapshot", status: "not-observed", reason: "capture-failed", observedCount: null, sourceGeneration: null }]);
  });

  it("appends at most one replay only for eligible selected routes", async () => {
    const replayResult = { status: "complete", reason: null, sentinels: [] };
    const replayImpl = vi.fn(async () => replayResult);
    const deps = auditDeps({ apiFailureReplay: true, runApiFailureReplayImpl: replayImpl });

    const profileRow = await auditRoute({}, "https://pharos.watch/", "/stablecoin/usdt-tether/", deps);
    const homeRow = await auditRoute({}, "https://pharos.watch/", "/", deps);
    const yieldRow = await auditRoute({}, "https://pharos.watch/", "/stablecoin/usdt-tether/yield/", deps);

    expect(replayImpl).toHaveBeenCalledTimes(1);
    expect(replayImpl).toHaveBeenCalledWith({}, "https://pharos.watch/stablecoin/usdt-tether/", expect.objectContaining({ surface: "profile" }));
    expect(profileRow.apiFailureReplay).toBe(replayResult);
    expect(homeRow.apiFailureReplay).toMatchObject({ status: "not-applicable", reason: "route-not-replay-eligible" });
    expect(yieldRow.apiFailureReplay).toMatchObject({ status: "not-applicable", reason: "route-not-replay-eligible" });
    expect(selectReplayRoutes(["/", "/stablecoin/usdt-tether/", "/stablecoin/usdt-tether/yield/", "/alt-pegs/", "/safety-scores/", "/compliance/", "/api/"]))
      .toEqual(["/stablecoin/usdt-tether/", "/alt-pegs/", "/safety-scores/", "/compliance/"]);
  });
});
