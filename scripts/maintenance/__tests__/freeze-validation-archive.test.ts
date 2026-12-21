import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { R2ObjectExistsError } from "../../lib/r2-object-client";
import * as archive from "../freeze-validation-archive";
import {
  cexFetch, createEnv, createRollEnv, DAY, EMPTY_SPECS, emptyFetch, EXPECTED_MATRIX_LISTED,
  jsonFetch, malformedCatalogFetch, MATRIX_SPECS, NOW, PREFIX, readJson, validFetch,
} from "./fixtures/freeze-validation-archive-fixtures";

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
  expect(band([[true, "10"]], asks)).toMatchObject({ schemaOk: false, reason: "malformed-top-of-book" });
  expect(band([["0x1", "10"]], asks)).toMatchObject({ schemaOk: false, reason: "malformed-top-of-book" });
  expect(band([["1.05", "10"]], asks)).toMatchObject({ schemaOk: false, reason: "crossed-orderbook" });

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

it("enforces conditional PUTs, origin-locked key, and baseline guards", async () => {
  const { r2, puts } = createEnv(), sealObj = archive.sealArchiveObject, key = `${PREFIX}a.gz`, body = Buffer.from("a"), reuse = { allowIdenticalReuse: true };
  await expect(sealObj(r2, "captures/x", body)).rejects.toThrow();
  expect([(await sealObj(r2, key, body, reuse)).reused, (await sealObj(r2, key, body, reuse)).reused, puts[0]]).toEqual([false, true, "*"]);
  await expect(sealObj(r2, key, Buffer.from("b"), reuse)).rejects.toThrow(/mismatch/);
  await expect(sealObj(r2, key, body)).rejects.toThrow(R2ObjectExistsError);

  const hdr = (u: string) => archive.buildPharosApiHeaders(u, { PHAROS_API_KEY: "k" })["X-API-Key"];
  expect([hdr("https://api.pharos.watch/api/peg-summary"), hdr("https://evil.example/api/peg-summary")]).toEqual(["k", undefined]);

  const missingStudy = createEnv({ fetch: validFetch({ omitStudyFields: true }) });
  expect([await missingStudy.seal(), missingStudy.puts.length]).toEqual([1, 0]);
  await expect(missingStudy.seal(DAY, "--api-base", "https://evil.example")).rejects.toThrow(/non-production/);
  await expect(missingStudy.seal(DAY, "--allow-partial")).rejects.toThrow(/canonical prefix/);
  await expect(createEnv({ now: () => new Date("2026-11-30T10:00Z") }).seal("2026-11-30", "--allow-partial", "--prefix", `${PREFIX}pre-cliff-2026-12/`)).rejects.toThrow(/canonical prefix/);
  await expect(missingStudy.run("baseline", "--date", DAY, "--dry-run", "--out", "agents/x.json")).rejects.toThrow();
  await expect(createEnv({ now: () => new Date("2027-01-09T10:00Z") }).seal("2027-01-09")).rejects.toThrow(/deadline/);
  await expect(createEnv({ checkDirtySealPaths: () => ["M coin.json"] }).seal()).rejects.toThrow(/uncommitted/);
});

it("verifies baselines and rejects bad gitSha, date, missing notice, or partial", async () => {
  const redirects: unknown[] = [];
  const keyOf = (p: string) => `${PREFIX}${p}/manifest.json`, env = createEnv({ fetch: validFetch({ onInit: (i) => redirects.push(i?.redirect) }) }), mKey = keyOf("pre-cliff-2026-12");
  expect([await env.seal(), env.jsonOut().apiBase, await env.verify(mKey), redirects.includes("error")]).toEqual([0, "https://api.pharos.watch", 0, true]);
  const sealed = readJson<archive.PreCliffBaselineManifest>(env.store, mKey);
  expect(sealed.regionalEligibility.map((o) => o.sourceId)).toContain("stablr-holder-notices");

  const noGit = createEnv({ r2: env.r2, readDesignDocAtGitRef: () => null });
  expect([await noGit.verify(mKey), noGit.rawOut().includes("design-doc-unverifiable-at-git-sha")]).toEqual([1, true]);

  env.store.set(keyOf("n"), Buffer.from(JSON.stringify({ ...sealed, objects: sealed.objects.filter((o) => !o.role.startsWith("regional-eligibility:")) })));
  expect([await env.verify(keyOf("n")), env.rawOut().includes("missing regionalEligibility object")]).toEqual([1, true]);

  const pKey = keyOf("p"), pEnv = createEnv({ fetch: jsonFetch(() => ({})) });
  expect([await pEnv.seal(DAY, "--allow-partial", "--prefix", `${PREFIX}p/`), await pEnv.verify(pKey), pEnv.rawOut().includes("partial-archive-not-complete"), await pEnv.verify(pKey, "--allow-partial")]).toEqual([0, 1, true, 0]);

  env.store.set(keyOf("b"), Buffer.from(JSON.stringify({ ...sealed, capturedAt: "2026-02-31T10:00:00Z" })));
  expect([await env.verify(keyOf("b")), env.rawOut().includes("malformed-manifest")]).toEqual([1, true]);
  await expect(env.run("verify", "--prefix", `${PREFIX}../captures/`)).rejects.toThrow();
});

it("binds manifest keys, canonical prefixes, capture provenance and non-empty cohorts on seal and verify", async () => {
  // Seal: a full seal on a canonical pre-cliff prefix must name --date's month; scratch prefixes stay allowed.
  const monthEnv = createEnv({ fetch: validFetch() });
  await expect(monthEnv.seal(DAY, "--prefix", `${PREFIX}pre-cliff-2026-11/`)).rejects.toThrow(/must seal under pinned\/validation\/pre-cliff-2026-12\//);
  expect(monthEnv.puts).toEqual([]);
  expect(await monthEnv.seal(DAY, "--prefix", `${PREFIX}scratch-2026-11/`)).toBe(0);
  expect([monthEnv.puts.length > 0, monthEnv.puts.every((flag) => flag === "*"), monthEnv.store.has(`${PREFIX}scratch-2026-11/manifest.json`)]).toEqual([true, true, true]);

  // Verify: a baseline copied under another canonical month, or with drifted provenance/cohorts, fails closed.
  const env = createEnv({ fetch: validFetch() }), mKey = `${PREFIX}pre-cliff-2026-12/manifest.json`;
  expect(await env.seal()).toBe(0);
  const sealed = readJson<archive.PreCliffBaselineManifest>(env.store, mKey);
  const verifyMutation = async (name: string, mutation: Record<string, unknown>, reason: string, detail: string) => {
    env.store.set(`${PREFIX}${name}/manifest.json`, Buffer.from(JSON.stringify({ ...sealed, ...mutation })));
    expect([await env.verify(`${PREFIX}${name}/manifest.json`), env.rawOut()]).toEqual([1, expect.stringContaining(reason)]);
    expect(env.rawOut()).toContain(detail);
  };
  await verifyMutation("pre-cliff-2026-11", {}, "manifest-binding-mismatch", "manifest key month 2026-11 does not match baselineDate 2026-12-31");
  await verifyMutation("drifted-capture", { capturedDate: "2026-12-30", capturedAt: "2026-12-30T10:00:00.000Z" }, "manifest-binding-mismatch", "capturedDate 2026-12-30 does not match baselineDate 2026-12-31");
  await verifyMutation("drifted-origin", { apiBase: "https://evil.example" }, "manifest-binding-mismatch", "apiBase https://evil.example is not the canonical https://api.pharos.watch");
  await verifyMutation("empty", { compliance: [], cohorts: [] }, "malformed-manifest", "compliance: Too small: expected array to have >=1 items; cohorts: Too small");
  await verifyMutation("unbound", { cohorts: sealed.cohorts.slice(1) }, "malformed-manifest", "cohorts must bind the same unique ids as compliance");
  await verifyMutation("clock", { capturedAt: "2026-12-30T23:00:00Z" }, "malformed-manifest", "capturedAt must fall on capturedDate");
  const rollingKey = `${PREFIX}rolling/manifests/2027-01-07.json`;
  env.store.set(rollingKey, Buffer.from(JSON.stringify(sealed)));
  expect([await env.verify(rollingKey), env.rawOut()]).toEqual([1, expect.stringContaining("manifest-binding-mismatch")]);
  expect(env.rawOut()).toContain("baseline manifest key");
  expect(await env.verify(mKey)).toBe(0);
});

it("enforces 30d retention, canonical partial guards, post-midnight recovery, and range resume", async () => {
  const gEnv = createEnv({ now: () => new Date("2026-12-10T23:00Z"), d1: { queryRaw: () => '[{"success":true,"results":[]}]' } });
  await expect(gEnv.roll("2026-12-10")).rejects.toThrow(/ended/);
  await expect(gEnv.roll("2026-11-01")).rejects.toThrow(/30-day/);
  await expect(gEnv.roll("2026-12-09", "--allow-partial")).rejects.toThrow(/canonical prefix/);
  await expect(gEnv.roll("2026-12-09", "--allow-partial", "--prefix", `${PREFIX}rolling/partial/`)).rejects.toThrow(/canonical prefix/);
  expect([await gEnv.roll("2026-12-09", "--local", "--allow-partial"), gEnv.jsonOut().forcedDryRunReason]).toEqual([0, "local-d1-target"]);

  const day = "2027-01-07", obs = "2027-01-08", { env, setNow } = createRollEnv(day, `${obs}T23:55Z`);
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

  // Verify binds the rolling manifest key and every dated object to the manifest's own day.
  env.store.set(`${PREFIX}rolling/manifests/2027-01-06.json`, env.store.get(mKey)!);
  expect([await env.verify(`${PREFIX}rolling/manifests/2027-01-06.json`), env.rawOut()])
    .toEqual([1, expect.stringContaining("manifest key day 2027-01-06 does not match manifest day 2027-01-07")]);
  env.store.set(`${PREFIX}rolling/manifests/misplaced.json`, env.store.get(mKey)!);
  expect([await env.verify(`${PREFIX}rolling/manifests/misplaced.json`), env.rawOut()])
    .toEqual([1, expect.stringContaining("must end with /manifests/<day>.json")]);
  env.store.set(mKey, Buffer.from(JSON.stringify({
    ...doc, objects: doc.objects.map((obj, index) => (index === 0 ? { ...obj, date: "2027-01-06" } : obj)),
  })));
  expect([await env.verify(mKey), env.rawOut()])
    .toEqual([1, expect.stringContaining(`object ${doc.objects[0]!.role} date 2027-01-06 does not match manifest day 2027-01-07`)]);
  // Cross-day R2 object key reference (Jan 7 manifest pointing to Jan 6 v9-accepted blob) must fail closed.
  const v9Obj = doc.objects.find((obj) => obj.role === "v9-accepted")!;
  const priorV9Key = `${PREFIX}rolling/v9-accepted/2027-01-06.json.gz`;
  env.store.set(priorV9Key, env.store.get(v9Obj.r2Key)!);
  env.store.set(mKey, Buffer.from(JSON.stringify({
    ...doc, objects: doc.objects.map((obj) => (obj.role === "v9-accepted" ? { ...obj, r2Key: priorV9Key } : obj)),
  })));
  expect([await env.verify(mKey), env.rawOut()])
    .toEqual([1, expect.stringContaining(`object v9-accepted r2Key ${priorV9Key} does not match expected ${v9Obj.r2Key}`)]);
  // Markets payload exportDay/observedDate mismatch must fail closed.
  const marketsObj = doc.objects.find((obj) => obj.role === "markets")!;
  const origMarketsGz = env.store.get(marketsObj.r2Key)!;
  const wrongNameKey = `${PREFIX}rolling/markets/${obs}.wrong-name`;
  env.store.set(wrongNameKey, origMarketsGz);
  env.store.set(mKey, Buffer.from(JSON.stringify({
    ...doc,
    objects: doc.objects.map((obj) => (obj.role === "markets" ? { ...obj, r2Key: wrongNameKey } : obj)),
  })));
  expect([await env.verify(mKey), env.rawOut()])
    .toEqual([1, expect.stringContaining(`object markets r2Key ${wrongNameKey} does not match expected ${marketsObj.r2Key}`)]);
  // Duplicate markets role entries must fail closed even when both blobs are validly content-addressed.
  const tamperedMarketsGz = gzipSync(Buffer.from(JSON.stringify({
    ...JSON.parse(gunzipSync(origMarketsGz).toString("utf8")), exportDay: "2027-01-06",
  })));
  const tamperedSha = createHash("sha256").update(tamperedMarketsGz).digest("hex");
  const tamperedKey = `${PREFIX}rolling/markets/${obs}.${tamperedSha.slice(0, 8)}.json.gz`;
  env.store.set(tamperedKey, tamperedMarketsGz);
  env.store.set(mKey, Buffer.from(JSON.stringify({
    ...doc,
    objects: [...doc.objects, { ...marketsObj, r2Key: tamperedKey, sha256: tamperedSha, bytes: tamperedMarketsGz.byteLength }],
  })));
  expect([await env.verify(mKey), env.rawOut()])
    .toEqual([1, expect.stringContaining("duplicate object role markets in rolling manifest")]);
  // Single content-addressed markets payload with wrong exportDay must fail closed.
  env.store.set(mKey, Buffer.from(JSON.stringify({
    ...doc,
    objects: doc.objects.map((obj) => (obj.role === "markets" ? { ...obj, r2Key: tamperedKey, sha256: tamperedSha, bytes: tamperedMarketsGz.byteLength } : obj)),
  })));
  expect([await env.verify(mKey), env.rawOut()])
    .toEqual([1, expect.stringContaining("markets payload exportDay 2027-01-06 does not match manifest day 2027-01-07")]);
  // Historical manifest (observedDate: null) passes without live objects, but fails if an eligibility object is attached.
  const eligObj = doc.objects.find((obj) => obj.role.startsWith("regional-eligibility:"))!;
  const histBase = {
    ...doc,
    observedDate: null,
    objects: doc.objects.filter((obj) => obj.role !== "markets" && !obj.role.startsWith("regional-eligibility:")),
    skippedFamilies: [{ role: "markets", reason: "historical-day-no-live-orderbook" }],
  };
  env.store.set(mKey, Buffer.from(JSON.stringify(histBase)));
  expect(await env.verify(mKey)).toBe(0);
  const unboundEligKey = `${PREFIX}rolling/eligibility/unbound.gz`;
  env.store.set(unboundEligKey, env.store.get(eligObj.r2Key)!);
  env.store.set(mKey, Buffer.from(JSON.stringify({
    ...histBase,
    objects: [...histBase.objects, { role: eligObj.role, sha256: eligObj.sha256, bytes: eligObj.bytes, r2Key: unboundEligKey }],
  })));
  expect([await env.verify(mKey), env.rawOut()])
    .toEqual([1, expect.stringContaining(`object ${eligObj.role} requires non-null manifest observedDate`)]);
});
