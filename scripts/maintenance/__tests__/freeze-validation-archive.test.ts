import { gunzipSync, gzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { R2ObjectExistsError } from "../../lib/r2-object-client";
import * as archive from "../freeze-validation-archive";
import {
  cexFetch, createEnv, createRollEnv, DAY, EMPTY_SPECS, emptyFetch, EXPECTED_MATRIX_LISTED,
  jsonFetch, malformedCatalogFetch, marketFetch, MATRIX_SPECS, NOW, PREFIX, readJson, validFetch as baseFetch,
} from "./fixtures/freeze-validation-archive-fixtures";

function validFetch(options?: Parameters<typeof baseFetch>[0], status = "current"): typeof fetch {
  const load = baseFetch(options);
  return async (url, init) => {
    if (String(url).includes("esma.europa")) return new Response("", { status: 503 });
    const res = await load(url, init);
    if (String(url).endsWith("/v9")) {
      const set = res.headers.set.bind(res.headers);
      set("X-Safety-Score-Status", status);
      set("X-Safety-Score-Generation", "v9-pub-1");
      set("X-Safety-Score-Freshness-Budget", "60");
      set("X-Data-Freshness-Budget", "60");
      set("X-Data-Freshness", "fresh");
      set("X-Data-Updated-At", String(+NOW / 1000));
      set("X-Data-Age", "0");
    }
    return res;
  };
}

it("extracts EEA restrictions from notice text while skipping raw-text elements and comments", () => {
  const extract = archive.extractKrakenEeaRestrictedSymbols;
  const distractor = "delisted in the EEA (FAKE) cannot be traded";
  expect(extract([
    `<SCRIPT data-example=">"><script>${distractor}</SCRIPT >`,
    `<style>${distractor}</style >`,
    `&lt;scr<!-- <script>${distractor}</script> -->ipt&gt;`,
    '<p>delisted <b title="> (FAKE)">in the EEA</b> (USDT) (DAI) cannot be traded</p>',
  ].join("\n"))).toEqual(["DAI", "USDT"]);
  expect(extract(`<script>${distractor}`)).toBeNull();
});

it("preserves unassessed cohorts and tracked-source invariants", () => {
  expect(archive.classifyPreCliffCohorts([{ id: "a", mica: { status: "authorized" } }], ["b", "a"])).toEqual([
    { id: "a", mica: "authorized", genius: "unassessed" }, { id: "b", mica: "unassessed", genius: "unassessed" },
  ]);
  const { compliance, cohorts } = archive.loadActiveComplianceInputs();
  const { mica, genius } = archive.countPreCliffCohorts(cohorts);
  const n = compliance.length, sum = (r: Record<string, number>) => Object.values(r).reduce((a, b) => a + b);
  expect([n > 0, new Set(cohorts.map((r) => r.id)).size, sum(mica), sum(genius)]).toEqual([true, n, n, n]);
  expect(cohorts.every((r, i) => (r.mica === "unassessed") === !compliance[i]!.mica && (r.genius === "unassessed") === !compliance[i]!.genius)).toBe(true);
});

it("enforces orderbook validity and strict R2 tri-state listed", async () => {
  const asks = [["1", "10"], ["1.02", "5"]], band = archive.measureOrderbookBand;
  expect(band([["1", "10"]], asks)).toMatchObject({ schemaOk: true, bidDepthTruncated: true, askDepthTruncated: false });
  expect(band([["1", "10"], ["bad", "5"]], asks)).toMatchObject({ schemaOk: false, bidDepthQuote1pct: null, reason: "malformed-bid-level" });
  for (const bad of [true, "0x1"]) expect(band([[bad, "10"]], asks)).toMatchObject({ schemaOk: false, reason: "malformed-top-of-book" });
  expect(band([["1.05", "10"]], asks)).toMatchObject({ schemaOk: false, reason: "crossed-orderbook" });
  const top = [1, 1];
  for (const [b, a] of [[[], [[]]], [[top, top], asks], [[top, [0.9, 1], [0.95, 1]], asks], [[top], [...asks, top]]]) {
    expect(band(b, a).schemaOk).toBe(false);
  }

  const listed = (rows: archive.MarketDepthRow[]) => rows.map((r) => [r.listed, r.unavailableReason]);
  expect(listed(await archive.collectGlobalOrderbooks(emptyFetch(), NOW, EMPTY_SPECS))).toEqual([
    [null, "coinbase-catalog-empty"], [null, "kraken-catalog-empty"],
  ]);
  expect(listed(await archive.collectGlobalOrderbooks(malformedCatalogFetch(), NOW, EMPTY_SPECS))).toEqual([
    [null, "coinbase-catalog-partially-malformed"], [null, "kraken-catalog-entry-malformed"],
  ]);
  const rows = await archive.collectGlobalOrderbooks(cexFetch(), NOW, MATRIX_SPECS);
  expect(rows[0]).toMatchObject({ bidDepthQuote1pct: 10, bidDepthUsd1pct: 11, fxRate: 1.1 });
  expect(listed(rows)).toEqual(EXPECTED_MATRIX_LISTED);
});

it("binds Kraken books and both FX tickers to a single admitted pair", async () => {
  const specs = archive.GLOBAL_MARKET_SPECS;
  const claims = { USDCUSD: { status: "online" }, OTHER: { altname: "USDCUSD" } };
  for (const result of [claims, Object.fromEntries(Object.entries(claims).reverse())]) {
    expect(await archive.collectGlobalOrderbooks(jsonFetch(() => ({ result })), NOW, specs.slice(0, 1)))
      .toMatchObject([{ listed: null, unavailableReason: "kraken-catalog-pair-mismatch" }]);
  }
  const tiny = [1e-8];
  const fx = jsonFetch(u => u.includes("Ticker") ? { result: { EURUSD: { a: tiny, b: tiny } } } : { bids: [[1, 1]], asks: [[1, 1]] });
  expect(await archive.collectGlobalOrderbooks(fx, NOW, EMPTY_SPECS.slice(0, 1)))
    .toMatchObject([{ fxRate: null, listed: true, unavailableReason: "fx-rate-unavailable:EUR" }]);
  for (const mode of ["canonical", "altname", "wsname"]) {
    const rows = await archive.collectGlobalOrderbooks(marketFetch(mode), NOW);
    expect(rows.map(r => [r.pair, r.listed, r.bidDepthUsd1pct])).toEqual(
      specs.map(s => [s.pair, true, { USD: 10, EUR: 11, USDC: 9.9 }[s.quoteCurrency]]),
    );
  }
  for (const mode of ["wrong", "swapped", "ambiguous"]) {
    const rows = await archive.collectGlobalOrderbooks(marketFetch(mode), NOW);
    for (const row of rows) {
      if (row.venueId === "kraken-global") expect([row.listed, row.bidDepthQuote1pct]).toEqual([null, null]);
      if (row.quoteCurrency !== "USD") expect([row.fxRate, row.bidDepthUsd1pct]).toEqual([null, null]);
    }
  }
});

it("enforces conditional PUTs, origin-locked key, and baseline guards", async () => {
  const { r2, puts } = createEnv(), sealObj = archive.sealArchiveObject, key = `${PREFIX}a.gz`, body = Buffer.from("a"), reuse = { allowIdenticalReuse: true };
  await expect(sealObj(r2, "captures/x", body)).rejects.toThrow();
  expect([(await sealObj(r2, key, body, reuse)).reused, (await sealObj(r2, key, body, reuse)).reused, puts[0]]).toEqual([false, true, "*"]);
  await expect(sealObj(r2, key, Buffer.from("b"), reuse)).rejects.toThrow(/mismatch/);
  await expect(sealObj(r2, key, body)).rejects.toThrow(R2ObjectExistsError);

  const hdr = (u: string) => archive.buildPharosApiHeaders(u, { PHAROS_API_KEY: "k" })["X-API-Key"];
  expect([hdr("https://api.pharos.watch/api/peg-summary"), hdr("https://evil.example/api/peg-summary")]).toEqual(["k", undefined]);

  const missingStudy = createEnv({ fetch: validFetch({ omitStudyFields: true }) });
  const stale = createEnv({ fetch: validFetch({}, "stale") });
  expect([await stale.seal(), stale.puts, stale.rawOut()]).toEqual([1, [], expect.stringContaining("safety-score-stale")]);
  expect([await missingStudy.seal(), missingStudy.puts.length]).toEqual([1, 0]);
  await expect(missingStudy.seal(DAY, "--api-base", "https://evil.example")).rejects.toThrow(/non-production/);
  await expect(missingStudy.seal(DAY, "--allow-partial")).rejects.toThrow(/canonical prefix/);
  await expect(createEnv({ now: () => new Date("2026-11-30T10:00Z") }).seal("2026-11-30", "--allow-partial", "--prefix", `${PREFIX}pre-cliff-2026-12/`)).rejects.toThrow(/canonical prefix/);
  await expect(missingStudy.run("baseline", "--date", DAY, "--dry-run", "--out", "agents/x.json")).rejects.toThrow();
  await expect(createEnv({ now: () => new Date("2027-01-09T10:00Z") }).seal("2027-01-09")).rejects.toThrow(/deadline/);
  await expect(createEnv({ checkDirtySealPaths: () => ["M coin.json"] }).seal()).rejects.toThrow(/uncommitted/);
});

function verifier<T>(env: ReturnType<typeof createEnv>, original: T, defaultKey: string) {
  return async (change: Partial<T>, error?: string, key = defaultKey, detail?: string) => {
    env.store.set(key, Buffer.from(JSON.stringify({ ...original, ...change })));
    expect(await env.verify(key), env.rawOut()).toBe(error ? 1 : 0);
    if (error) expect(env.rawOut()).toContain(error);
    if (detail) expect(env.rawOut()).toContain(detail);
  };
}

it("verifies baseline completeness, provenance, and cohort binding", async () => {
  const redirects: unknown[] = [];
  const keyOf = (p: string) => `${PREFIX}${p}/manifest.json`, env = createEnv({ fetch: validFetch({ onInit: (i) => redirects.push(i?.redirect) }) }), mKey = keyOf("pre-cliff-2026-12");
  expect([await env.seal(), env.jsonOut().apiBase, await env.verify(mKey), redirects.includes("error")]).toEqual([0, "https://api.pharos.watch", 0, true]);
  const sealed = readJson<archive.PreCliffBaselineManifest>(env.store, mKey);
  expect(sealed.regionalEligibility.map((o) => o.sourceId)).toContain("stablr-holder-notices");

  const noGit = createEnv({ r2: env.r2, readDesignDocAtGitRef: () => null });
  expect([await noGit.verify(mKey), noGit.rawOut().includes("design-doc-unverifiable-at-git-sha")]).toEqual([1, true]);

  const verify = verifier(env, sealed, keyOf("scratch"));
  const malformed = "malformed-manifest", mismatch = "manifest-binding-mismatch";
  await verify({ objects: sealed.objects.filter(o => !o.role.startsWith("regional-eligibility:")) }, "missing regionalEligibility object");
  await verify({ capturedAt: "2026-02-31T10:00:00Z" }, malformed);
  await verify({}, mismatch, keyOf("pre-cliff-2026-11"), `manifest key month 2026-11 does not match baselineDate ${DAY}`);
  await verify({ capturedDate: "2026-12-30", capturedAt: "2026-12-30T10:00:00.000Z" }, mismatch, undefined, `capturedDate 2026-12-30 does not match baselineDate ${DAY}`);
  await verify({ apiBase: "https://evil.example" }, mismatch, undefined, "apiBase https://evil.example is not the canonical https://api.pharos.watch");
  await verify({ compliance: [], cohorts: [] }, malformed, undefined, "compliance: Too small: expected array to have >=1 items; cohorts: Too small");
  await verify({ cohorts: sealed.cohorts.slice(1) }, malformed, undefined, "cohorts must bind the same unique ids as compliance");
  await verify({ capturedAt: "2026-12-30T23:00:00Z" }, malformed, undefined, "capturedAt must fall on capturedDate");
  await verify({}, mismatch, `${PREFIX}rolling/manifests/2027-01-07.json`, "baseline manifest key");
  expect(await env.verify(mKey)).toBe(0);
  await expect(env.run("verify", "--prefix", `${PREFIX}../captures/`)).rejects.toThrow();

  const pKey = keyOf("p"), pEnv = createEnv({ fetch: jsonFetch(() => ({})) });
  expect([await pEnv.seal(DAY, "--allow-partial", "--prefix", `${PREFIX}p/`), await pEnv.verify(pKey), pEnv.rawOut().includes("partial-archive-not-complete"), await pEnv.verify(pKey, "--allow-partial")]).toEqual([0, 1, true, 0]);
});

it("requires canonical seal months and allows scratch prefixes", async () => {
  const monthEnv = createEnv({ fetch: validFetch() });
  await expect(monthEnv.seal(DAY, "--prefix", `${PREFIX}pre-cliff-2026-11/`)).rejects.toThrow(/must seal under pinned\/validation\/pre-cliff-2026-12\//);
  expect(monthEnv.puts).toEqual([]);
  expect(await monthEnv.seal(DAY, "--prefix", `${PREFIX}scratch-2026-11/`)).toBe(0);
  expect(monthEnv.jsonOut()).toMatchObject({
    unavailableMarkets: expect.arrayContaining([expect.objectContaining({ unavailableReason: expect.any(String) })]),
    unavailableNotices: [{ sourceId: "esma-emtwp-register", unavailableReason: "http-503" }],
  });
  expect([monthEnv.puts.length > 0, monthEnv.puts.every((flag) => flag === "*"), monthEnv.store.has(`${PREFIX}scratch-2026-11/manifest.json`)]).toEqual([true, true, true]);
});

it("guards retention and partial rolls, recovers interrupted uploads and verifies decoded counts", async () => {
  const gEnv = createEnv({ now: () => new Date("2026-12-10T23:00Z"), d1: { queryRaw: () => '[{"success":true,"results":[]}]' } });
  await expect(gEnv.roll("2026-12-10")).rejects.toThrow(/ended/);
  await expect(gEnv.roll("2026-11-01")).rejects.toThrow(/30-day/);
  await expect(gEnv.roll("2026-12-09", "--allow-partial")).rejects.toThrow(/canonical prefix/);
  await expect(gEnv.roll("2026-12-09", "--allow-partial", "--prefix", `${PREFIX}rolling/partial/`)).rejects.toThrow(/canonical prefix/);
  expect([await gEnv.roll("2026-12-09", "--local", "--allow-partial"), gEnv.jsonOut().forcedDryRunReason]).toEqual([0, "local-d1-target"]);

  const day = "2027-01-07", obs = "2027-01-08", now = `${obs}T23:55Z`, time = Date.parse(day) / 1000;
  const attempt = {
    attempt_row_id: 1, stablecoin_id: "usdc-circle", attempted_at: time, adapter_key: "a", breaker_key: "b",
    attempt_id: "a", attempt_status: "error", attempt_warning_count: 0, attempt_warnings: null,
    attempt_last_error: "timeout", attempt_metadata: "{}", composition_row_id: null, fetched_at: null,
    payload_sha256: null, slices: null, metadata: null, warnings: null, warning_count: null,
    adapter_source_model: null, adapter_evidence_class: null,
  };
  const composition = { ...attempt, attempt_row_id: 2, attempt_id: "b", attempt_status: "ok", attempt_last_error: null,
    composition_row_id: 1, fetched_at: time, payload_sha256: "a".repeat(64), slices: '[{"name":"Cash","pct":100,"risk":"low"}]', metadata: "{}", warning_count: 0 };
  for (const rows of [[], [attempt]]) {
    const { env } = createRollEnv(day, now, rows);
    expect([await env.roll(day), env.puts, env.rawOut()]).toEqual([1, [], expect.stringContaining("no-reserve-compositions")]);
  }
  const omitted = { ...composition, slices: "", metadata: '{"payloadOmitted":"size-limit","bytes":5000}' };
  const { env, setNow } = createRollEnv(day, now, [attempt, composition, omitted, { ...omitted, metadata: "{}" }]);
  await expect(env.roll(day)).rejects.toThrow(/manifest-put-interrupted/);
  const first = [...env.store.keys()].filter((k) => k.startsWith(`${PREFIX}rolling/markets/${obs}.`));
  expect(first).toHaveLength(1);

  // Retry after UTC midnight recovers the prior-day live markets + eligibility blobs cleanly.
  setNow("2027-01-09T00:20Z");
  const mKey = `${PREFIX}rolling/manifests/${day}.json`;
  expect([await env.roll(day), await env.verify(mKey)]).toEqual([0, 0]);
  const doc = readJson<archive.RollingDayManifest>(env.store, mKey);
  expect(doc).toMatchObject({ day, observedDate: obs, partial: false });
  expect(doc.objects.find((o) => o.role === "markets")?.r2Key).toBe(first[0]);
  expect(await env.run("roll", "--from", day, "--to", day)).toBe(0);
  expect((env.jsonOut().days as Array<{ alreadySealed?: boolean }>)[0]?.alreadySealed).toBe(true);

  const counts = doc.rowCounts, reserve = "reserve-composition-history";
  expect(counts).toMatchObject({ [reserve]: 4, "reserve-compositions": 3, "reserve-compositions-usable": 1,
    "reserve-compositions-omitted": 2, "report-card-evidence-journal": 0 });
  const verify = verifier(env, doc, mKey);
  const object = (role: string) => doc.objects.find(o => o.role === role)!;
  const replace = (entry: archive.ArchiveObjectEntry) => doc.objects.map(o => o.role === entry.role ? entry : o);
  const relocate = (role: string, key: string) => {
    const obj = object(role);
    env.store.set(key, env.store.get(obj.r2Key)!);
    return { objects: replace({ ...obj, r2Key: key }) };
  };
  const root = `${PREFIX}rolling/`, prior = "2027-01-06";
  await verify({}, `manifest key day ${prior} does not match manifest day ${day}`, `${root}manifests/${prior}.json`);
  await verify({}, "must end with /manifests/<day>.json", `${root}manifests/misplaced.json`);
  await verify({ objects: replace({ ...object(reserve), date: prior }) }, `object ${reserve} date ${prior} does not match manifest day ${day}`);
  const v9 = `${root}v9-accepted/${prior}.json.gz`, wrong = `${root}markets/${obs}.wrong-name`;
  await verify(relocate("v9-accepted", v9), `object v9-accepted r2Key ${v9} does not match expected ${object("v9-accepted").r2Key}`);
  const markets = object("markets");
  await verify(relocate("markets", wrong), `object markets r2Key ${wrong} does not match expected ${markets.r2Key}`);
  const payload = JSON.parse(gunzipSync(env.store.get(markets.r2Key)!).toString());
  const body = gzipSync(JSON.stringify({ ...payload, exportDay: prior })), sha256 = archive.sha256Hex(body);
  const tampered = { ...markets, sha256, bytes: body.length, r2Key: `${root}markets/${obs}.${sha256.slice(0, 8)}.json.gz` };
  env.store.set(tampered.r2Key, body);
  await verify({ objects: [...doc.objects, tampered] }, "duplicate object role markets in rolling manifest");
  await verify({ objects: replace(tampered) }, `markets payload exportDay ${prior} does not match manifest day ${day}`);

  const historical = {
    observedDate: null, rowCounts: { ...counts, markets: 0, "regional-eligibility": 0 },
    objects: doc.objects.filter(o => o.date), skippedFamilies: [{ role: "markets", reason: "historical-day-no-live-orderbook" }],
  };
  await verify(historical);
  await verify({ ...historical, rowCounts: counts }, "counts without markets payload");
  const elig = doc.objects.find(o => o.role.startsWith("regional-eligibility:"))!;
  await verify({ ...historical, objects: [...historical.objects, elig] }, `object ${elig.role} requires non-null manifest observedDate`);

  for (const role of Object.keys(counts)) {
    await verify({ rowCounts: { ...counts, [role]: 9999 } }, `rowCounts.${role} declared 9999`);
  }
  const legacy = { ...counts, "reserve-compositions": undefined, "reserve-compositions-usable": undefined, "reserve-compositions-omitted": undefined };
  await verify({ rowCounts: legacy });
  const entry = object(reserve);
  for (const [text, declared, error] of [
    ["", 0, "no reserve compositions"], ["", 9999, "declared 9999, decoded 0"],
    [JSON.stringify(attempt), 1, "no reserve compositions"], ["{}", 1, "malformed rolling"],
    [JSON.stringify({ ...composition, slices: "[" }), 1, "malformed rolling"],
  ] as const) {
    const bytes = gzipSync(text);
    env.store.set(entry.r2Key, bytes);
    await verify({ rowCounts: { ...legacy, [reserve]: declared },
      objects: replace({ ...entry, bytes: bytes.length, sha256: archive.sha256Hex(bytes) }) }, error);
  }
});
