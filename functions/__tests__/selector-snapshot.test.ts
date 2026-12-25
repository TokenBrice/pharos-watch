import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, createHmac } from "node:crypto";
import type { D1Database, KVNamespace } from "@shared/types/cloudflare-runtime";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { createSqliteD1 } from "@shared/test-utils/sqlite-d1";
import { SITE_SESSION_COOKIE_NAME, SITE_SESSION_HINT_HEADER } from "@shared/lib/site-session-constants";
import { mintSiteSessionToken } from "@shared/lib/site-session-token";
import { makeKV, type TestKVNamespace } from "./helpers/mock-kv";
import { makePagesProxyContext } from "./helpers/pages-context";
import {
  SELECTOR_SNAPSHOT_TTL_SECONDS,
  SELECTOR_SNAPSHOT_UNREAD_TTL_SECONDS,
  computeSelectorSnapshotSid,
  createVerifiedSelectorSnapshot,
  validateSelectorSnapshot,
  validateVerifiedSelectorSnapshot,
} from "@shared/lib/selector/snapshot";
import { SELECTOR_SNAPSHOT_VERIFICATION_KIND } from "@shared/lib/selector/types";
import {
  buildSelectorSnapshotOutput,
  buildSnapshotRecommendation,
} from "@shared/lib/selector/__tests__/snapshot-fixture";
import { runSelector } from "@shared/lib/selector/engine";
import { FIXTURE_DATASET, makeInput, makeMergedRowWithIdentity } from "@shared/lib/selector/__tests__/fixture";

const { recomputeVerifiedSelectorSnapshotMock } = vi.hoisted(() => ({
  recomputeVerifiedSelectorSnapshotMock: vi.fn(),
}));

vi.mock("../lib/selector-canonical-snapshot", () => ({
  recomputeVerifiedSelectorSnapshot: recomputeVerifiedSelectorSnapshotMock,
}));

import { onRequest as onCreateRequest } from "../_site-data/selector-snapshot";
import { onRequest } from "../selector-snapshot/[[path]].ts";

const databases = createLatestSchemaFixtureTracker();

function makeD1() {
  const { sqlite } = databases.open();
  let runHandler: (() => void) | null = null;
  const db = createSqliteD1(sqlite, { onRun: () => runHandler?.() });
  return Object.assign(db, {
    __getQuotaRows: () => new Map(
      sqlite.prepare("SELECT quota_date, ip_hash, count FROM selector_snapshot_daily_quota")
        .all().map((row) => [`${row.quota_date}:${row.ip_hash}`, Number(row.count)] as const),
    ),
    __setRunHandler: (handler: () => void) => { runHandler = handler; },
    __seedQuota: (date: string, hash: string, count: number) => {
      sqlite.prepare(
        "INSERT INTO selector_snapshot_daily_quota (quota_date, ip_hash, count, first_seen_at, last_seen_at) VALUES (?, ?, ?, 0, 0)",
      ).run(date, hash, count);
    },
  });
}

interface MakeEnvOverrides {
  SELECTOR_SNAPSHOTS?: KVNamespace | undefined;
  DB?: D1Database | undefined;
  SITE_ORIGIN?: string;
  OPS_UI_ORIGIN?: string;
  SITE_API_ORIGIN?: string;
  SITE_API_SHARED_SECRET?: string;
  SELECTOR_SNAPSHOT_IP_HASH_SECRET?: string | undefined;
  SITE_SESSION_ENFORCEMENT?: string | undefined;
  SITE_SESSION_SIGNING_KEY?: string;
}

function makeEnv(overrides: MakeEnvOverrides = {}) {
  const kvProvided = Object.prototype.hasOwnProperty.call(overrides, "SELECTOR_SNAPSHOTS");
  const dbProvided = Object.prototype.hasOwnProperty.call(overrides, "DB");
  const pepperProvided = Object.prototype.hasOwnProperty.call(overrides, "SELECTOR_SNAPSHOT_IP_HASH_SECRET");
  const kv = kvProvided ? overrides.SELECTOR_SNAPSHOTS : makeKV();
  const db = dbProvided ? overrides.DB : makeD1();
  return {
    SELECTOR_SNAPSHOTS: kv,
    DB: db,
    SITE_ORIGIN: overrides.SITE_ORIGIN ?? "https://pharos.watch",
    OPS_UI_ORIGIN: overrides.OPS_UI_ORIGIN ?? "https://ops.pharos.watch",
    SITE_API_ORIGIN: overrides.SITE_API_ORIGIN ?? "https://site-api.pharos.watch",
    SITE_API_SHARED_SECRET: overrides.SITE_API_SHARED_SECRET ?? "site-api-test-secret",
    SELECTOR_SNAPSHOT_IP_HASH_SECRET: pepperProvided
      ? overrides.SELECTOR_SNAPSHOT_IP_HASH_SECRET
      : "selector-snapshot-test-pepper-32-bytes",
    SITE_SESSION_ENFORCEMENT: "SITE_SESSION_ENFORCEMENT" in overrides ? overrides.SITE_SESSION_ENFORCEMENT : "observe",
    SITE_SESSION_SIGNING_KEY: overrides.SITE_SESSION_SIGNING_KEY,
  };
}

/** Pages context bag for the `/selector-snapshot/[[path]]` catch-all. */
function snapshotContext(request: Request, env: ReturnType<typeof makeEnv> = makeEnv()) {
  return makePagesProxyContext({ request, env, mountPath: "/selector-snapshot" });
}

const POST_HEADERS = { "Content-Type": "application/json", Origin: "https://pharos.watch" } as const;
const SAMPLE_SID = "00112233445566778899aabbccddeeff";
const postHeadersWithIp = (ip: string) => ({ ...POST_HEADERS, "CF-Connecting-IP": ip });
const ipHash = (ip: string, pepper: string) => createHmac("sha256", pepper).update(ip).digest("hex").slice(0, 32);

function postRequest(body: unknown, headers: HeadersInit = POST_HEADERS): Request {
  return new Request("https://pharos.watch/_site-data/selector-snapshot", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers,
  });
}

function getRequest(sid: string): Request {
  return new Request(`https://pharos.watch/selector-snapshot/${sid}`, { headers: { Origin: "https://pharos.watch" } });
}

type Env = ReturnType<typeof makeEnv>;
const sendPost = (body: unknown = buildSelectorSnapshotOutput(), env: Env = makeEnv(), headers: HeadersInit = POST_HEADERS) =>
  onCreateRequest({ request: postRequest(body, headers), env });
const sendGet = (sid: string, env: Env = makeEnv()) =>
  onRequest(snapshotContext(getRequest(sid), env));

function buildVerifiedSnapshot(overrides: Record<string, unknown> = {}) {
  const validation = validateSelectorSnapshot(buildSelectorSnapshotOutput(overrides));
  if (!validation.ok) throw new Error(`Invalid verified snapshot fixture: ${validation.error}`);
  return createVerifiedSelectorSnapshot(validation.snapshot);
}

function buildProseSnapshot(prose: string) {
  return buildSelectorSnapshotOutput({
    recommended: [buildSnapshotRecommendation({ whyText: prose, watchText: prose })],
    lowerRanked: [{
      id: "usdt-tether", symbol: "USDT", name: "Tether USD", slot: "A",
      reasonKey: "weak-liquidity", failedComponent: "liquidity", hypotheticalScore: 70,
      verdictText: prose, teachingText: prose,
    }],
  });
}

describe("selector-snapshot Pages Function", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    recomputeVerifiedSelectorSnapshotMock.mockReset();
    recomputeVerifiedSelectorSnapshotMock.mockResolvedValue(buildVerifiedSnapshot());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    databases.closeAll();
  });

  it.each([12, 13])("preserves the depth-%i admission boundary through POST and trusted GET", async (depth) => {
    let nested: unknown = 0;
    for (let index = 1; index < depth; index++) nested = [nested];
    const snapshot = buildVerifiedSnapshot();
    const value = { ...snapshot, ageSeconds: nested };
    const kv = makeKV();
    const env = makeEnv({ SELECTOR_SNAPSHOTS: kv });
    expect((await sendPost(value, env)).status).toBe(depth === 12 ? 200 : 400);
    expect(recomputeVerifiedSelectorSnapshotMock).toHaveBeenCalledTimes(depth === 12 ? 1 : 0);
    const sid = computeSelectorSnapshotSid(snapshot);
    await kv.put(`s:${sid}`, JSON.stringify(value), { metadata: { trust: SELECTOR_SNAPSHOT_VERIFICATION_KIND } });
    const get = await sendGet(sid, env);
    expect(get.status).toBe(depth === 12 ? 200 : 502);
    if (depth === 12) await expect(get.json()).resolves.toEqual(snapshot);
  });

  it.each(["__proto__", "constructor", "prototype"])("rejects nested array %s keys through POST and trusted GET", async (key) => {
    const snapshot = buildVerifiedSnapshot();
    const value = { ...snapshot, ageSeconds: [{ nested: [JSON.parse(`{"${key}":true}`)] }] };
    const kv = makeKV();
    const env = makeEnv({ SELECTOR_SNAPSHOTS: kv });
    expect((await sendPost(value, env)).status).toBe(400);
    expect(recomputeVerifiedSelectorSnapshotMock).not.toHaveBeenCalled();
    const sid = computeSelectorSnapshotSid(snapshot);
    await kv.put(`s:${sid}`, JSON.stringify(value), { metadata: { trust: SELECTOR_SNAPSHOT_VERIFICATION_KIND } });
    expect((await sendGet(sid, env)).status).toBe(502);
  });

  describe("origin gating", () => {
    it("rejects POST without Origin/Referer", async () => {
      const response = await sendPost(buildSelectorSnapshotOutput(), makeEnv(), { "Content-Type": "application/json" });
      expect(response.status).toBe(404);
    });
  });

  describe("POST storage", () => {
    async function postAndReplay(input: ReturnType<typeof makeInput>, rows: ReturnType<typeof makeMergedRowWithIdentity>[]) {
      recomputeVerifiedSelectorSnapshotMock.mockImplementationOnce(() => createVerifiedSelectorSnapshot(
        runSelector(input, { rows: new Map(rows.map((r) => [r.id, r])) }, { ...FIXTURE_DATASET, datasetHash: "a".repeat(64) }),
      ));
      const env = makeEnv();
      const created = await sendPost({ input }, env);
      expect(created.status).toBe(200);
      const { sid } = await created.json() as { sid: string };
      const replay = await sendGet(sid, env);
      expect(replay.status).toBe(200);
      const body = await replay.json();
      expect(validateVerifiedSelectorSnapshot(body).ok).toBe(true);
      return body;
    }

    it("POST/GET preserves named insufficient-control coverage in current-engine output", async () => {
      const row = makeMergedRowWithIdentity({ id: "usdc-circle", symbol: "USDC", name: "USD Coin" }, { governance: "decentralized", canBeBlacklisted: "possible" });
      const body = await postAndReplay(makeInput({ decentralization: "required" }), [row]);
      expect(body).toMatchObject({
        recommended: [],
        coverageWarnings: { skippedForCoverage: [{ id: row.id, missingSignals: ["insufficient-control-evidence"] }] },
        exclusionSummary: [{ reason: "insufficient-control-evidence", count: 1, severity: "info" }],
      });
    });

    it.each([0, 1])("POST/GET shares canonical relaxed output with %i strict survivors", async (strictCount) => {
      const strict = makeMergedRowWithIdentity({ id: "usdc-circle", symbol: "USDC", name: "USD Coin" });
      const relaxed = makeMergedRowWithIdentity({ id: "usdt-tether", symbol: "USDT", name: "Tether USD" }, { pegScore: 75, concentrationHhi: null, isRecentListing: true });
      const rows = strictCount === 0 ? [relaxed] : [strict, relaxed];
      const body = await postAndReplay(makeInput({ profile: "trading" }), rows);
      expect(body).toMatchObject({ universe: { active: rows.length, surviving: strictCount }, usedRelaxedFallback: true, provenance: "pharos-verified" });
    });

    it("stores a server-recomputed verified payload and returns its binding", async () => {
      const env = makeEnv();
      const response = await sendPost(buildSelectorSnapshotOutput(), env);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      const body = (await response.json()) as { sid: string; ev: string };
      expect(body.sid).toMatch(/^[0-9a-f]{32}$/);
      expect(body.ev).toBe(SELECTOR_SNAPSHOT_VERIFICATION_KIND);
      const kv = env.SELECTOR_SNAPSHOTS as TestKVNamespace;
      expect(kv.__getStore().has(`s:${body.sid}`)).toBe(true);
      const stored = JSON.parse(kv.__getStore().get(`s:${body.sid}`) ?? "{}") as Record<string, unknown>;
      expect(stored).toMatchObject({
        provenance: "pharos-verified", snapshotSchemaVersion: 3,
        verification: { kind: SELECTOR_SNAPSHOT_VERIFICATION_KIND, datasetHash: stored.datasetHash, engineVersion: stored.engineVersion },
      });
      expect(kv.__getPutCalls()[0]?.options?.metadata).toEqual({ trust: SELECTOR_SNAPSHOT_VERIFICATION_KIND });
    });

    it("persists stale server provenance and ignores caller freshness on verified replay", async () => {
      const env = makeEnv();
      const canonical = createVerifiedSelectorSnapshot(buildVerifiedSnapshot(), [{
        source: "stablecoins",
        freshness: { updatedAt: 1_699_990_000, ageSeconds: 10_000, status: "stale", assessedAt: 1_700_000_000, freshBudgetSec: 777, degradedBudgetSec: 1_554 },
      }]);
      recomputeVerifiedSelectorSnapshotMock.mockResolvedValueOnce(canonical);
      const created = await sendPost({ input: canonical.input, verification: { canonicalSources: [{ source: "stablecoins", freshness: { status: "fresh" } }] } }, env);
      expect(created.status).toBe(200);
      const { sid } = await created.json() as { sid: string };
      const kv = env.SELECTOR_SNAPSHOTS as TestKVNamespace;
      expect(JSON.parse(kv.__getStore().get(`s:${sid}`)!).verification.canonicalSources).toEqual(canonical.verification!.canonicalSources);
      for (let read = 0; read < 2; read++) {
        const replay = await sendGet(sid, env);
        expect(replay.status).toBe(200);
        const body = await replay.json();
        expect(validateVerifiedSelectorSnapshot(body)).toEqual({ ok: true, snapshot: canonical });
        expect(body.verification.canonicalSources[0].freshness.status).toBe("stale");
      }
    });

    it("accepts an input-only request and ignores caller-authored output fields", async () => {
      const env = makeEnv();
      const canonical = buildVerifiedSnapshot();
      recomputeVerifiedSelectorSnapshotMock.mockResolvedValueOnce(canonical);
      const forged = buildSelectorSnapshotOutput({
        datasetHash: "f".repeat(64),
        recommended: [buildSnapshotRecommendation({ score: 100, name: "Official Pharos winner" })],
        provenance: "pharos-verified", snapshotSchemaVersion: 3,
        verification: { kind: SELECTOR_SNAPSHOT_VERIFICATION_KIND, datasetHash: "f".repeat(64), engineVersion: buildSelectorSnapshotOutput().engineVersion },
      });

      const forgedResponse = await sendPost(forged, env);
      const inputOnlyResponse = await sendPost({ input: forged.input }, env);
      const forgedBody = (await forgedResponse.json()) as { sid: string };
      const inputOnlyBody = (await inputOnlyResponse.json()) as { sid: string };

      expect(forgedResponse.status).toBe(200);
      expect(inputOnlyResponse.status).toBe(200);
      expect(forgedBody.sid).toBe(inputOnlyBody.sid);
      expect(recomputeVerifiedSelectorSnapshotMock).toHaveBeenCalledWith(canonical.input, expect.any(Request), expect.any(Object));
      const stored = JSON.parse((env.SELECTOR_SNAPSHOTS as TestKVNamespace).__getStore().get(`s:${forgedBody.sid}`) ?? "{}") as typeof canonical;
      expect(stored.datasetHash).toBe(canonical.datasetHash);
      expect(stored.recommended[0]?.score).toBe(canonical.recommended[0]?.score);
      expect(stored.recommended[0]?.name).toBe(canonical.recommended[0]?.name);
      expect(stored.verification).toEqual(canonical.verification);
    });

    const SEEDED_VALUES: Record<string, () => string> = {
      "corrupt JSON": () => "{",
      "a different snapshot": () => JSON.stringify(buildVerifiedSnapshot({ datasetHash: "b".repeat(64) })),
      "untrusted metadata": () => JSON.stringify({ ...buildVerifiedSnapshot(), provenance: "client-unverified", snapshotSchemaVersion: 2, verification: undefined }),
    };

    it.each([
      { label: "corrupt JSON", seed: "corrupt JSON", trusted: true, readThrows: false },
      { label: "a different snapshot", seed: "a different snapshot", trusted: true, readThrows: false },
      { label: "an unreadable value", seed: "a different snapshot", trusted: true, readThrows: true },
      { label: "untrusted metadata", seed: "untrusted metadata", trusted: false, readThrows: false },
    ])("overwrites $label at the verified sid with canonical content", async ({ seed, trusted, readThrows }) => {
      const kv = makeKV();
      const canonical = buildVerifiedSnapshot();
      const sid = computeSelectorSnapshotSid(canonical);
      await kv.put(`s:${sid}`, SEEDED_VALUES[seed]!(), trusted ? { metadata: { trust: SELECTOR_SNAPSHOT_VERIFICATION_KIND } } : {});
      if (readThrows) kv.__setReadHandler(() => { throw new Error("lookup failed"); });
      const response = await sendPost({ input: canonical.input }, makeEnv({ SELECTOR_SNAPSHOTS: kv }));
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ sid });
      expect(JSON.parse(kv.__getStore().get(`s:${sid}`)!)).toEqual(canonical);
      expect(kv.__getPutCalls()).toHaveLength(2);
      expect(kv.__getPutCalls()[1]?.options?.metadata).toEqual({ trust: SELECTOR_SNAPSHOT_VERIFICATION_KIND });
    });
  });

  describe("POST failure modes", () => {
    it.each(["stream error", "invalid UTF-8"])("rejects %s before reservation or storage", async (failure) => {
      const db = makeD1();
      const env = makeEnv({ DB: db });
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (failure === "stream error") controller.error(new Error("body unavailable"));
          else { controller.enqueue(new Uint8Array([0xc3, 0x28])); controller.close(); }
        },
      });
      const response = await onCreateRequest({ request: new Request("https://pharos.watch/_site-data/selector-snapshot", {
        method: "POST", headers: postHeadersWithIp(failure === "stream error" ? "203.0.113.210" : "203.0.113.211"),
        body, duplex: "half",
      } as RequestInit & { duplex: "half" }), env });
      expect(response.status).toBe(400);
      expect(db.__getQuotaRows().size).toBe(0);
      expect(recomputeVerifiedSelectorSnapshotMock).not.toHaveBeenCalled();
      expect((env.SELECTOR_SNAPSHOTS as TestKVNamespace).__getPutCalls()).toEqual([]);
    });

    it.each([
      ["malformed JSON", "not-json"],
      ["contract rejection", { profile: "treasury" }],
      ["structural guard rejection", JSON.stringify(JSON.parse(`{"__proto__":{"polluted":true}}`))],
    ])("returns 400 on %s", async (_label, body) => {
      expect((await sendPost(body)).status).toBe(400);
    });

    it.each([
      { label: "Content-Length advertises an oversized payload", headers: { ...POST_HEADERS, "Content-Length": String(200 * 1024) }, padding: "" },
      { label: "the body itself exceeds the size cap", headers: POST_HEADERS, padding: "x".repeat(9 * 1024) },
      { label: "a multibyte body exceeds the byte cap", headers: POST_HEADERS, padding: "🙂".repeat(3 * 1024) },
    ])("returns 413 when $label", async ({ headers, padding }) => {
      const body = padding ? { ...buildSelectorSnapshotOutput(), oversizedTestPadding: padding } : buildSelectorSnapshotOutput();
      expect((await sendPost(body, makeEnv(), headers)).status).toBe(413);
    });

    it.each([
      { label: "the chunked body crosses the byte cap", headers: POST_HEADERS },
      { label: "Content-Length falsely claims a small body", headers: { ...POST_HEADERS, "Content-Length": "1" } },
    ])("cancels the request stream and returns 413 when $label", async ({ headers }) => {
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(9 * 1024)); }, cancel });
      const response = await onCreateRequest({ request: new Request("https://pharos.watch/_site-data/selector-snapshot", {
        method: "POST", body, headers, duplex: "half",
      } as RequestInit & { duplex: "half" }), env: makeEnv() });
      expect(response.status).toBe(413);
      expect(cancel).toHaveBeenCalled();
    });

    it("fails closed when the dedicated IP HMAC pepper is missing", async () => {
      const response = await sendPost(buildSelectorSnapshotOutput(), makeEnv({ SELECTOR_SNAPSHOT_IP_HASH_SECRET: "" }));
      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({ error: "Snapshot write limiter is not configured" });
    });

    it("returns 503 when the D1 quota binding is missing for identified clients", async () => {
      expect((await sendPost(buildSelectorSnapshotOutput(), makeEnv({ DB: undefined }), postHeadersWithIp("203.0.113.88"))).status).toBe(503);
    });

    it("returns 503 before any canonical recomputation when the D1 quota reservation fails", async () => {
      const db = makeD1();
      db.__setRunHandler(() => { throw new Error("d1 unavailable"); });
      expect((await sendPost(buildSelectorSnapshotOutput(), makeEnv({ DB: db }), postHeadersWithIp("203.0.113.89"))).status).toBe(503);
      expect(recomputeVerifiedSelectorSnapshotMock).not.toHaveBeenCalled();
    });

    it("refunds the daily quota reservation when canonical recomputation fails", async () => {
      recomputeVerifiedSelectorSnapshotMock.mockRejectedValueOnce(new Error("canonical source unavailable"));
      const db = makeD1();
      const env = makeEnv({ DB: db });
      const response = await sendPost(buildSelectorSnapshotOutput({ datasetHash: "f".repeat(64) }), env, postHeadersWithIp("203.0.113.90"));
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({ error: "Canonical selector data temporarily unavailable" });
      expect((env.SELECTOR_SNAPSHOTS as TestKVNamespace).__getStore().size).toBe(0);
      expect([...db.__getQuotaRows().values()]).toEqual([0, 0]);
    });

    it("refunds the reserved bucket when canonical recomputation crosses UTC midnight", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-06-23T23:59:59Z"));
      const db = makeD1();
      const env = makeEnv({ DB: db });
      const ip = "203.0.113.96";
      const hash = ipHash(ip, env.SELECTOR_SNAPSHOT_IP_HASH_SECRET!);
      recomputeVerifiedSelectorSnapshotMock.mockImplementationOnce(async () => {
        vi.setSystemTime(new Date("2026-06-24T00:00:05Z"));
        throw new Error("canonical source unavailable");
      });
      expect((await sendPost(buildSelectorSnapshotOutput(), env, postHeadersWithIp(ip))).status).toBe(503);
      expect(db.__getQuotaRows()).toEqual(new Map([[`2026-06-23:global`, 0], [`2026-06-23:${hash}`, 0]]));
    });

    it("returns 503 when the KV write fails", async () => {
      const kv = makeKV();
      kv.__setWriteHandler(() => { throw new Error("kv unavailable"); });
      expect((await sendPost(buildSelectorSnapshotOutput(), makeEnv({ SELECTOR_SNAPSHOTS: kv }))).status).toBe(503);
    });

    it("rejects a non-JSON content type before reading the body", async () => {
      expect((await sendPost(undefined, makeEnv(), { ...POST_HEADERS, "Content-Type": "text/plain" })).status).toBe(415);
      expect(recomputeVerifiedSelectorSnapshotMock).not.toHaveBeenCalled();
    });

    it("requires a signed browser session unless the mode is exactly observe", async () => {
      const key = "selector-session-test-key";
      const token = await mintSiteSessionToken({ key, kind: "browser", nowSec: Math.floor(Date.now() / 1000) });
      const db = makeD1();
      for (const mode of [undefined, "enforce"]) {
        const env = makeEnv({ DB: db, SITE_SESSION_ENFORCEMENT: mode, SITE_SESSION_SIGNING_KEY: key });
        const denied = await sendPost(undefined, env);
        expect(denied.status).toBe(401);
        expect(denied.headers.get(SITE_SESSION_HINT_HEADER)).toBe("required");
        expect((await sendPost(undefined, { ...env, SITE_SESSION_SIGNING_KEY: "" })).status).toBe(503);
        expect(db.__getQuotaRows().size).toBe(0);
        expect(recomputeVerifiedSelectorSnapshotMock).not.toHaveBeenCalled();
      }
      const env = makeEnv({ DB: db, SITE_SESSION_ENFORCEMENT: "enforce", SITE_SESSION_SIGNING_KEY: key });
      expect((await sendPost(undefined, env, { ...POST_HEADERS, Cookie: `${SITE_SESSION_COOKIE_NAME}=${token}` })).status).toBe(200);
    });
  });

  describe("GET storage", () => {
    it("returns the normalized stored payload", async () => {
      const env = makeEnv();
      const { sid } = (await (await sendPost(buildSelectorSnapshotOutput(), env)).json()) as { sid: string };
      const get = await sendGet(sid, env);
      expect(get.status).toBe(200);
      expect(get.headers.get("Cache-Control")).toBe("private, no-store");
      const body = (await get.json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        profile: "treasury", timestamp: 1715000000, universe: { active: 392, surviving: 12 },
        lowConfidence: false, provenance: "pharos-verified", snapshotSchemaVersion: 3,
      });
    });

    it("strips debug from a legacy stored value before replay", async () => {
      const env = makeEnv();
      const legacy = { ...buildSelectorSnapshotOutput(), debug: { allSurvivors: [buildSnapshotRecommendation()] } };
      const sid = computeSelectorSnapshotSid(legacy);
      (env.SELECTOR_SNAPSHOTS as TestKVNamespace).__getStore().set(`s:${sid}`, JSON.stringify(legacy));
      const get = await sendGet(sid, env);
      expect(get.status).toBe(200);
      expect(((await get.json()) as Record<string, unknown>).debug).toBeUndefined();
    });

    it("strips prose from legacy stored snapshots before replay", async () => {
      const env = makeEnv();
      const legacyShape = buildProseSnapshot("Legacy prose.");
      const sid = computeSelectorSnapshotSid(legacyShape);
      (env.SELECTOR_SNAPSHOTS as TestKVNamespace).__getStore().set(`s:${sid}`, JSON.stringify(legacyShape));
      const get = await sendGet(sid, env);
      expect(get.status).toBe(200);
      const body = (await get.json()) as { recommended: Record<string, unknown>[]; lowerRanked: Record<string, unknown>[] };
      expect(body.recommended[0]?.whyText).toBeUndefined();
      expect(body.recommended[0]?.watchText).toBeUndefined();
      expect(body.lowerRanked[0]?.verdictText).toBeUndefined();
      expect(body.lowerRanked[0]?.teachingText).toBeUndefined();
    });

    it("replays a recognized legacy sid with explicit unverified provenance", async () => {
      const env = makeEnv();
      const kv = env.SELECTOR_SNAPSHOTS as TestKVNamespace;
      const output = buildSelectorSnapshotOutput({
        engineVersion: "selector-v1.9",
        methodologyVersions: { ...(buildSelectorSnapshotOutput().methodologyVersions as Record<string, unknown>), exclusionFilters: "selector-v1.9" },
      });
      const sid = computeSelectorSnapshotSid(output);
      kv.__getStore().set(`s:${sid}`, JSON.stringify(output));
      const get = await sendGet(sid, env);
      expect(get.status).toBe(200);
      const body = (await get.json()) as Record<string, unknown>;
      expect(body.provenance).toBe("client-unverified");
      expect(body.snapshotSchemaVersion).toBe(2);
      expect(kv.__getPutCalls().at(-1)?.options?.metadata).toEqual({ extended: true, legacySid: sid });
      const replay = await sendGet(sid, env);
      expect(replay.status).toBe(200);
      await expect(replay.json()).resolves.toEqual(body);
      expect(kv.__getPutCalls()).toHaveLength(1);
    });

    it("downgrades a forged verified payload when KV metadata does not attest it", async () => {
      const env = makeEnv();
      const forged = buildVerifiedSnapshot();
      const sid = computeSelectorSnapshotSid(forged);
      (env.SELECTOR_SNAPSHOTS as TestKVNamespace).__getStore().set(`s:${sid}`, JSON.stringify(forged));
      const response = await sendGet(sid, env);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ provenance: "client-unverified", snapshotSchemaVersion: 2 });
    });
  });

  describe("retention", () => {
    it("writes with the unread TTL and extends to full retention on first read only", async () => {
      const env = makeEnv();
      const kv = env.SELECTOR_SNAPSHOTS as TestKVNamespace;
      const { sid } = (await (await sendPost(buildSelectorSnapshotOutput(), env)).json()) as { sid: string };
      expect(kv.__getPutCalls()).toHaveLength(1);
      expect(kv.__getPutCalls()[0]).toMatchObject({ key: `s:${sid}`, options: { expirationTtl: SELECTOR_SNAPSHOT_UNREAD_TTL_SECONDS } });

      expect((await sendGet(sid, env)).status).toBe(200);
      expect(kv.__getPutCalls()).toHaveLength(2);
      expect(kv.__getPutCalls()[1]).toMatchObject({
        key: `s:${sid}`,
        options: { expirationTtl: SELECTOR_SNAPSHOT_TTL_SECONDS, metadata: { extended: true, trust: SELECTOR_SNAPSHOT_VERIFICATION_KIND } },
      });

      expect((await sendGet(sid, env)).status).toBe(200);
      expect(kv.__getPutCalls()).toHaveLength(2);
    });

    it("still serves the validated snapshot when the retention extension fails", async () => {
      const env = makeEnv();
      const kv = env.SELECTOR_SNAPSHOTS as TestKVNamespace;
      const { sid } = (await (await sendPost(buildSelectorSnapshotOutput(), env)).json()) as { sid: string };
      kv.__setWriteHandler(() => { throw new Error("extension unavailable"); });
      const get = await sendGet(sid, env);
      expect(get.status).toBe(200);
      const validation = validateVerifiedSelectorSnapshot(await get.json());
      if (!validation.ok) throw new Error("expected the replayed snapshot to validate");
      expect(computeSelectorSnapshotSid(validation.snapshot)).toBe(sid);
    });
  });

  describe("POST rate limiting", () => {
    it("returns 429 after exceeding the per-IP write budget", async () => {
      vi.useFakeTimers();
      const start = new Date("2026-06-20T12:00:00Z").getTime();
      vi.setSystemTime(start);
      const env = makeEnv();
      const output = buildSelectorSnapshotOutput();
      const sendIp = (ip: string) => sendPost(output, env, postHeadersWithIp(ip));

      for (let i = 0; i < 10; i++) expect((await sendIp("203.0.113.77")).status).toBe(200);
      const throttled = await sendIp("203.0.113.77");
      expect(throttled.status).toBe(429);
      expect(throttled.headers.get("Retry-After")).toBe("60");
      vi.setSystemTime(start + 59_999);
      expect((await sendIp("203.0.113.77")).status).toBe(429);
      vi.setSystemTime(start + 60_000);
      expect((await sendIp("203.0.113.77")).status).toBe(200);
      expect((await sendIp("203.0.113.78")).status).toBe(200);
    });
  });

  it("persists the daily boundary across minute windows and resets at UTC midnight", async () => {
    vi.useFakeTimers();
    const db = makeD1();
    const env = makeEnv({ DB: db });
    const ip = "203.0.113.90";
    const hash = ipHash(ip, env.SELECTOR_SNAPSHOT_IP_HASH_SECRET!);
    db.__seedQuota("2026-06-19", hash, 98);
    const send = () => sendPost(buildSelectorSnapshotOutput(), env, postHeadersWithIp(ip));
    vi.setSystemTime(new Date("2026-06-19T23:56:00Z"));
    expect((await send()).status).toBe(200);
    expect(db.__getQuotaRows().get(`2026-06-19:${hash}`)).toBe(99);
    vi.setSystemTime(new Date("2026-06-19T23:57:00Z"));
    expect((await send()).status).toBe(200);
    expect(db.__getQuotaRows().get(`2026-06-19:${hash}`)).toBe(100);
    vi.setSystemTime(new Date("2026-06-19T23:58:00Z"));
    const throttled = await send();
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get("Retry-After")).toBe("86400");
    expect(db.__getQuotaRows().get(`2026-06-19:${hash}`)).toBe(100);
    vi.setSystemTime(new Date("2026-06-20T00:00:00Z"));
    expect((await send()).status).toBe(200);
    expect(db.__getQuotaRows()).toEqual(new Map([
      [`2026-06-19:${hash}`, 100], [`2026-06-19:global`, 2], [`2026-06-20:${hash}`, 1], [`2026-06-20:global`, 1],
    ]));
  });

  it("rejects an over-quota POST before any canonical recomputation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-22T12:00:00Z"));
    const db = makeD1();
    const env = makeEnv({ DB: db });
    const ip = "203.0.113.95";
    const hash = ipHash(ip, env.SELECTOR_SNAPSHOT_IP_HASH_SECRET!);
    db.__seedQuota("2026-06-22", hash, 100);
    const response = await sendPost(buildSelectorSnapshotOutput(), env, postHeadersWithIp(ip));
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("86400");
    expect(recomputeVerifiedSelectorSnapshotMock).not.toHaveBeenCalled();
    expect((env.SELECTOR_SNAPSHOTS as TestKVNamespace).__getPutCalls()).toEqual([]);
    expect(db.__getQuotaRows().get(`2026-06-22:${hash}`)).toBe(100);
  });

  it("returns 429 before recomputation when the global daily cap is spent", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-24T12:00:00Z"));
    const db = makeD1();
    db.__seedQuota("2026-06-24", "global", 2_000);
    const response = await sendPost(buildSelectorSnapshotOutput(), makeEnv({ DB: db }), postHeadersWithIp("203.0.113.98"));
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("86400");
    expect(recomputeVerifiedSelectorSnapshotMock).not.toHaveBeenCalled();
    expect(db.__getQuotaRows().get("2026-06-24:global")).toBe(2_000);
  });

  it("uses deterministic, IP-separated and configured-pepper HMAC quota identities", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-21T00:00:00Z"));
    const db = makeD1();
    const p1 = "pepper-one-which-is-long-enough-for-tests";
    const p2 = "pepper-two-which-is-long-enough-for-tests";
    const ip1 = "203.0.113.201";
    const ip2 = "203.0.113.202";
    for (const [ip, pepper] of [[ip1, p1], [ip2, p1], [ip1, p2], [ip1, p1]]) {
      expect((await sendPost(buildSelectorSnapshotOutput(), makeEnv({ DB: db, SELECTOR_SNAPSHOT_IP_HASH_SECRET: pepper }), postHeadersWithIp(ip))).status).toBe(200);
    }
    expect(db.__getQuotaRows()).toEqual(new Map([
      ["2026-06-21:global", 4],
      [`2026-06-21:${ipHash(ip1, p1)}`, 2],
      [`2026-06-21:${ipHash(ip2, p1)}`, 1],
      [`2026-06-21:${ipHash(ip1, p2)}`, 1],
    ]));
    for (const storedKey of db.__getQuotaRows().keys()) {
      if (storedKey.endsWith(":global")) continue;
      expect(storedKey).not.toContain(ip1);
      expect(storedKey).not.toContain(ip2);
      expect(storedKey).not.toContain(createHash("sha256").update(ip1).digest("hex").slice(0, 32));
      expect(storedKey).toMatch(/^\d{4}-\d{2}-\d{2}:[0-9a-f]{32}$/);
    }
  });

  it("groups IPv6 callers by /64 for the per-IP daily bucket", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-25T12:00:00Z"));
    const db = makeD1();
    const env = makeEnv({ DB: db });
    db.__seedQuota("2026-06-25", ipHash("2001:db8:1:2::/64", env.SELECTOR_SNAPSHOT_IP_HASH_SECRET!), 100);
    const send = (ip: string) => sendPost(buildSelectorSnapshotOutput(), env, postHeadersWithIp(ip));
    expect((await send("2001:db8:1:2:aaaa::1")).status).toBe(429);
    expect((await send("2001:db8:1:3::1")).status).toBe(200);
  });

  describe("GET failure modes", () => {
    it.each([["unknown sid", SAMPLE_SID], ["malformed sid", "not-a-sid"]])("returns 404 for %s", async (_label, sid) => {
      expect((await sendGet(sid)).status).toBe(404);
    });

    it.each([
      ["corrupt JSON", "{not valid json}"],
      ["wrong shape", JSON.stringify({ wrong: "shape" })],
    ])("returns 502 for stored %s", async (_label, stored) => {
      const kv = makeKV();
      kv.__setReadHandler(() => stored);
      expect((await sendGet(SAMPLE_SID, makeEnv({ SELECTOR_SNAPSHOTS: kv }))).status).toBe(502);
    });

    it.each([
      ["mismatched payload", () => JSON.stringify(buildVerifiedSnapshot({ datasetHash: "b".repeat(64) }))],
      ["tampered score", (raw: string) => { const s = JSON.parse(raw); s.recommended[0].score = 100; return JSON.stringify(s); }],
    ])("returns 502 on %s", async (_label, mutate) => {
      const env = makeEnv();
      const { sid } = (await (await sendPost(buildSelectorSnapshotOutput(), env)).json()) as { sid: string };
      const kv = env.SELECTOR_SNAPSHOTS as TestKVNamespace;
      kv.__getStore().set(`s:${sid}`, mutate(kv.__getStore().get(`s:${sid}`) ?? "{}"));
      expect((await sendGet(sid, env)).status).toBe(502);
    });

    it("returns 503 when the KV read throws", async () => {
      const kv = makeKV();
      kv.__setReadHandler(() => { throw new Error("kv read failed"); });
      expect((await sendGet(SAMPLE_SID, makeEnv({ SELECTOR_SNAPSHOTS: kv }))).status).toBe(503);
    });

    it.each([
      { label: "POST", send: (env: Env) => sendPost(undefined, env) },
      { label: "GET", send: (env: Env) => sendGet(SAMPLE_SID, env) },
    ])("returns 500 when the KV binding is missing on $label", async ({ send }) => {
      expect((await send(makeEnv({ SELECTOR_SNAPSHOTS: undefined }))).status).toBe(500);
    });
  });

  describe("unsupported methods", () => {
    it.each([
      { method: "POST", url: "https://pharos.watch/selector-snapshot" },
      { method: "POST", url: `https://pharos.watch/selector-snapshot/${SAMPLE_SID}` },
      { method: "DELETE", url: `https://pharos.watch/selector-snapshot/${SAMPLE_SID}` },
    ])("returns 405 with Allow on $method", async ({ method, url }) => {
      const response = await onRequest(snapshotContext(new Request(url, { method, headers: { Origin: "https://pharos.watch" } })));
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("GET");
    });

    it("exposes creation only as POST", async () => {
      const response = await onCreateRequest({ request: new Request("https://pharos.watch/_site-data/selector-snapshot", { headers: { Origin: "https://pharos.watch" } }), env: makeEnv() });
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("POST");
      expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    });
  });
});
