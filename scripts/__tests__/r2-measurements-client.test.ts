import { afterEach, describe, expect, it, vi } from "vitest";
import { uploadWorkerCatalogBlob } from "../build-data/generate-worker-stablecoin-catalog";
import { createR2MeasurementsClient } from "../lib/r2-measurements-client";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import sharp from "sharp";
import { R2ObjectExistsError, SignedR2ObjectClient, type R2PutOptions } from "../lib/r2-object-client";
import { onRequest } from "../../functions/datasets/[[path]]";
import { renderDatasetRows } from "../lib/public-dataset-artifacts";
import { publishDatasetEditions, runDatasetEditionPublisherCli } from "../maintenance/publish-dataset-editions";
import { publishSocialPreviews, runSocialPreviewPublisherCli } from "../maintenance/publish-social-previews";
import { SOCIAL_PREVIEW_MAP_PATH } from "../lib/social-preview-build";
import { SOCIAL_PREVIEW_BUCKET_NAME } from "../../shared/lib/social-preview-storage";
import {
  PUBLIC_SNAPSHOT_ARCHIVE_BUCKET,
  buildPublicSnapshotArchiveManifest,
  publicSnapshotArchiveManifestKey,
  publicSnapshotArchiveObjectKey,
  type PublicSnapshotArchiveRow,
} from "../../shared/lib/public-snapshot-archive";
import { createScratchTables, runPublicSnapshotOffloadCli } from "../maintenance/offload-public-snapshots";
import { createTempRepoTracker } from "./helpers/test-state";

const { makeRoot, cleanup } = createTempRepoTracker("social-preview-publisher");
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const credentials = {
  accountId: "account-123",
  accessKeyId: "access-key",
  secretAccessKey: "secret-key",
  now: () => new Date("2026-09-03T12:34:56.000Z"),
};

const previewClient = (fetch: typeof globalThis.fetch) => new SignedR2ObjectClient({
  ...credentials, fetch, bucket: SOCIAL_PREVIEW_BUCKET_NAME,
  accessKeyEnv: "R2_SOCIAL_PREVIEWS_ACCESS_KEY_ID", secretKeyEnv: "R2_SOCIAL_PREVIEWS_SECRET_ACCESS_KEY",
});

describe("R2 measurements client", () => {
  it("verifies new and existing pinned catalog bytes", async () => {
    const blob = Buffer.from("abc");
    const put = vi.fn();
    const get = vi.fn().mockResolvedValue(blob);
    const upload = () => uploadWorkerCatalogBlob({ put, get }, "key", blob);
    await upload();
    expect(put).toHaveBeenCalledWith("key", blob, { contentType: "application/gzip", ifNoneMatch: "*" });
    expect(get).toHaveBeenCalledWith("key");
    put.mockRejectedValue(new R2ObjectExistsError("key"));
    await upload();
    expect(get).toHaveBeenCalledTimes(2);
    get.mockResolvedValue(Buffer.from("bad"));
    await expect(upload()).rejects.toThrow("verification failed");
  });

  it("matches an independent SigV4 vector for reserved URI bytes and normalized headers", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
    const client = createR2MeasurementsClient({ ...credentials, fetch: fetchMock });
    await client.put("captures/a b!+?#.json.gz", new TextEncoder().encode("body"), {
      contentType: " application/json;  \tcharset=utf-8 ",
      contentEncoding: "gzip",
    });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(url).toBe("https://account-123.r2.cloudflarestorage.com/pharos-measurements/captures/a%20b%21%2B%3F%23.json.gz");
    expect(init?.method).toBe("PUT");
    expect(init?.body).toEqual(Buffer.from("body"));
    const headers = new Headers(init?.headers);
    // Independently calculated with Python hashlib/hmac from the literal canonical request.
    expect(headers.get("x-amz-content-sha256")).toBe("230d8358dc8e8890b4c58deeb62912ee2f20357ae92a5cc861b98e68fe31acb5");
    expect(headers.get("authorization")).toBe("AWS4-HMAC-SHA256 Credential=access-key/20260903/auto/s3/aws4_request, SignedHeaders=content-encoding;content-type;host;x-amz-content-sha256;x-amz-date, Signature=fc0a531814821839f4e4642379d0c1eb1db7b7545eb4f71468c847835fa6bee3");
  });

  it("returns GET bytes and distinguishes missing objects from successful HEAD metadata", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("compressed"))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { headers: { etag: '"version-1"', "content-length": "123", "content-type": "application/gzip" } }));
    const client = createR2MeasurementsClient({ ...credentials, fetch: fetchMock });
    await expect(client.get("capture.gz")).resolves.toEqual(Buffer.from("compressed"));
    await expect(client.get("missing.gz")).resolves.toBeNull();
    await expect(client.head("missing.gz")).resolves.toBeNull();
    await expect(client.head("capture.gz")).resolves.toEqual({ etag: '"version-1"', contentLength: 123, contentType: "application/gzip", customMetadata: {} });
  });

  it("refuses traversal and absolute keys before fetching", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const client = createR2MeasurementsClient({ ...credentials, fetch: fetchMock });
    for (const key of ["../capture", "captures/../secret", "/absolute", "captures\\secret"]) {
      await expect(client.get(key)).rejects.toThrow(/relative path/);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("requires each credential before fetching", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    expect(() => createR2MeasurementsClient({ ...credentials, accountId: "", fetch: fetchMock })).toThrow(/CLOUDFLARE_ACCOUNT_ID/);
    for (const field of ["accessKeyId", "secretAccessKey"] as const) {
      const client = createR2MeasurementsClient({ ...credentials, [field]: "", fetch: fetchMock });
      await expect(client.get("capture.gz")).rejects.toThrow(/Missing R2_MEASUREMENTS_/);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("propagates non-404 HTTP failures for every method", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
    const client = createR2MeasurementsClient({ ...credentials, fetch: fetchMock });
    await expect(client.put("capture.gz", new Uint8Array())).rejects.toThrow(/PUT.*503/);
    await expect(client.get("capture.gz")).rejects.toThrow(/GET.*503/);
    await expect(client.head("capture.gz")).rejects.toThrow(/HEAD.*503/);
  });
});

describe("shared R2 object transport", () => {
  it("signs create-only conditions and image metadata for the dedicated bucket", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 412 }))
      .mockResolvedValueOnce(new Response(null, { headers: {
        "content-length": "4", "content-type": "image/png", "x-amz-meta-png-sha256": "original-hash",
      } }));
    const client = previewClient(fetchMock);
    await expect(client.put("evergreen/v2/card.png", Buffer.from("body"), {
      ifNoneMatch: "*", contentType: "image/png", cacheControl: "public, max-age=31536000, immutable",
      customMetadata: { "png-sha256": "original-hash" },
    })).rejects.toBeInstanceOf(R2ObjectExistsError);
    const [url, init] = fetchMock.mock.calls[0]!;
    const headers = new Headers(init?.headers);
    expect(url).toContain("/pharos-social-previews/evergreen/v2/card.png");
    expect(init?.redirect).toBe("error");
    expect(headers.get("if-none-match")).toBe("*");
    expect(headers.get("authorization")).toContain("SignedHeaders=cache-control;content-type;host;if-none-match;x-amz-content-sha256;x-amz-date;x-amz-meta-png-sha256");
    expect((await client.head("evergreen/v2/card.png"))?.customMetadata).toEqual({ "png-sha256": "original-hash" });
  });

  it("lists a prefix across continuation pages with signed canonical queries", async () => {
    const page = (keys: string[], token?: string) => new Response(`<ListBucketResult>${keys.map((key) => `<Contents><Key>${key}</Key></Contents>`).join("")}<IsTruncated>${token !== undefined}</IsTruncated>${token === undefined ? "" : `<NextContinuationToken>${token}</NextContinuationToken>`}</ListBucketResult>`);
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(page(["evergreen/v2/a.png"], "a+b/c="))
      .mockResolvedValueOnce(page(["evergreen/v2/b&amp;c.png"]))
      .mockResolvedValueOnce(new Response("denied", { status: 403 }));
    const client = previewClient(fetchMock);
    await expect(client.list("evergreen/v2/")).resolves.toEqual(["evergreen/v2/a.png", "evergreen/v2/b&c.png"]);
    const [[first, firstInit], [second, secondInit]] = fetchMock.mock.calls;
    expect(first).toBe("https://account-123.r2.cloudflarestorage.com/pharos-social-previews?list-type=2&prefix=evergreen%2Fv2%2F");
    expect(second).toBe("https://account-123.r2.cloudflarestorage.com/pharos-social-previews?continuation-token=a%2Bb%2Fc%3D&list-type=2&prefix=evergreen%2Fv2%2F");
    // Independently calculated with Python hashlib/hmac from the literal canonical requests.
    expect(new Headers(firstInit?.headers).get("authorization")).toContain("Signature=bbd01e504270fd78a9f5c1965f51d9731844c77b8e34ab50ec6573a2d9534f39");
    expect(new Headers(secondInit?.headers).get("authorization")).toContain("Signature=06dfd24c8c13589c79abe2e10505180332ca29ecfa3d3dbbf1d7db24cdbb41dc");
    await expect(client.list("evergreen/v2/")).rejects.toThrow(/LIST.*403/);
    fetchMock.mockResolvedValueOnce(new Response("<ListBucketResult><IsTruncated>false</IsTruncated>"))
      .mockResolvedValueOnce(page([], "a")).mockResolvedValueOnce(page([], "b")).mockResolvedValueOnce(page([], "a"));
    await expect(client.list("x")).rejects.toThrow("malformed XML");
    await expect(client.list("x")).rejects.toThrow("repeated");
    fetchMock.mockResolvedValueOnce(page(["x/a"], "next")).mockResolvedValueOnce(new Response(
      "<ListBucketResult><Key>x/b</Key><IsTruncated>false</IsTruncated></ListBucketResult>"));
    await expect(client.list("x")).rejects.toThrow("malformed XML");
  });
});

function productionBinding(layout: "legacy" | "unified", name = "SOCIAL_PREVIEWS", bucket = SOCIAL_PREVIEW_BUCKET_NAME) {
  return layout === "legacy"
    ? { r2_buckets: { [name]: { name: bucket } } }
    : { bindings: [{ type: "r2_bucket", name, bucket_name: bucket }] };
}

async function publicationFixture(assets = 1) {
  const repoRoot = makeRoot();
  const bytes = await sharp({ create: { width: 1200, height: 630, channels: 4, background: "#15283b" } }).png().toBuffer();
  const urls = Array.from({ length: assets }, (_, index) => `/og/v2/image-${createHash("sha256").update(`${index}`).digest("hex")}.png`);
  const url = urls[0];
  const write = (path: string, value: string | Uint8Array) => {
    mkdirSync(dirname(join(repoRoot, path)), { recursive: true });
    writeFileSync(join(repoRoot, path), value);
  };
  // Routes sharing a drawing share one image.
  write(SOCIAL_PREVIEW_MAP_PATH, JSON.stringify({ "/shared/": { url }, ...Object.fromEntries(urls.map((url, index) => [`/${index}/`, { url }])) }));
  for (const assetUrl of urls) write(`out${assetUrl}`, bytes);
  const accountStatePath = "scripts/ci/cloudflare-account-state-manifest.json";
  const accountState = JSON.parse(readFileSync(join(process.cwd(), accountStatePath), "utf8"));
  write(accountStatePath, JSON.stringify(accountState));
  const env = { CLOUDFLARE_ACCOUNT_ID: "account-123", CLOUDFLARE_API_TOKEN: "configuration-read-token" };
  const events: string[] = [];
  const responses: Partial<Record<"project" | "lifecycle", Response | Error>> = {};
  const project = (production: unknown) => Response.json({ success: true, result: {
    name: accountState.pages.project, deployment_configs: { production },
  } });
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const resource = path === `/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/pages/projects/${accountState.pages.project}`
      ? "project"
      : path === `/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/r2/buckets/${SOCIAL_PREVIEW_BUCKET_NAME}/lifecycle`
        ? "lifecycle" : null;
    if (!resource) throw new Error(`Unexpected configuration URL: ${input}`);
    events.push(resource);
    const response = responses[resource];
    if (response instanceof Error) throw response;
    return response ?? (resource === "project"
      ? project(productionBinding("legacy"))
      : Response.json({ success: true, result: { rules: [] } }));
  });
  const stored = new Map<string, { bytes: Buffer; options: R2PutOptions }>();
  const client = {
    get: vi.fn(async (key: string) => stored.get(key)?.bytes ?? null),
    list: vi.fn(async (prefix: string) => {
      events.push("list");
      return [...stored.keys()].filter((key) => key.startsWith(prefix));
    }),
    put: vi.fn(async (key: string, body: Uint8Array, options: R2PutOptions = {}) => {
      events.push("put");
      if (options.ifNoneMatch !== "*") throw new Error("unconditional write refused");
      if (stored.has(key)) throw new R2ObjectExistsError(key);
      stored.set(key, { bytes: Buffer.from(body), options });
    }),
  };
  const publish = (options: Parameters<typeof publishSocialPreviews>[0] = {}) =>
    publishSocialPreviews({ repoRoot, client, env, fetchImpl, ...options });
  const noS3 = () => {
    for (const operation of Object.values(client)) expect(operation).not.toHaveBeenCalled();
  };
  const rejectBeforeS3 = async (message: string | RegExp, options = {}) => {
    await expect(publish({ execute: true, ...options })).rejects.toThrow(message);
    noS3();
  };
  return { repoRoot, bytes, url, write, client, stored, env, fetchImpl, events, accountState,
    accountStatePath, responses, project, publish, noS3, rejectBeforeS3 };
}

async function rejectConfiguration(resource: "project" | "lifecycle", response: Response | Error, message: string | RegExp) {
  const { responses, rejectBeforeS3 } = await publicationFixture();
  responses[resource] = response;
  await rejectBeforeS3(message);
}

describe("permanent social preview publication", () => {
  it("runs local-only dry runs in Node and rejects invalid CLI usage before effects", async () => {
    const { repoRoot, publish, noS3, fetchImpl } = await publicationFixture();
    const result = { assets: 1, created: 0, existing: 0, dryRun: true };
    await expect(publish({ env: {} })).resolves.toEqual(result);
    noS3();
    expect(fetchImpl).not.toHaveBeenCalled();
    const node = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
      import { publishSocialPreviews } from ${JSON.stringify(new URL("../maintenance/publish-social-previews.ts", import.meta.url).href)};
      process.stdout.write(JSON.stringify(await publishSocialPreviews({ repoRoot: ${JSON.stringify(repoRoot)}, env: {} })));
    `], { cwd: resolve(import.meta.dirname, "../.."), encoding: "utf8" });
    expect(node.status, node.stderr).toBe(0);
    expect(JSON.parse(node.stdout)).toEqual(result);
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(runSocialPreviewPublisherCli(["--help"])).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    for (const argv of [["--unknown"], ["--execute", "--dry-run"], ["--out-dir"], ["--out-dir=out", "--out-dir=other"]]) {
      await expect(runSocialPreviewPublisherCli(argv)).rejects.toThrow();
    }
  });

  it("lists once, preflights concurrently, then creates missing images with create-only writes", async () => {
    const { accountState, accountStatePath, write, publish, stored, bytes, url, events, fetchImpl, env, client, project } = await publicationFixture();
    accountState.pages.project = "manifest-selected-project";
    write(accountStatePath, JSON.stringify(accountState));
    const p = Promise.withResolvers<Response>(), l = Promise.withResolvers<Response>(), orig = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementationOnce(() => (events.push("project"), p.promise)).mockImplementationOnce(() => (events.push("lifecycle"), l.promise));
    const first = publish({ execute: true });
    await vi.waitFor(() => expect(events).toEqual(["project", "lifecycle"]));
    expect(client.list).not.toHaveBeenCalled();
    l.resolve(Response.json({ success: true, result: { rules: [] } }));
    p.resolve(project(productionBinding("legacy")));
    await expect(first).resolves.toEqual({ assets: 1, created: 1, existing: 0, dryRun: false });
    fetchImpl.mockImplementation(orig);
    await expect(publish({ execute: true })).resolves.toEqual({ assets: 1, created: 0, existing: 1, dryRun: false });
    expect([new Set(events.slice(0, 2)), events.slice(2, 4), new Set(events.slice(4, 6)), events.slice(6)])
      .toEqual([new Set(["project", "lifecycle"]), ["list", "put"], new Set(["project", "lifecycle"]), ["list"]]);
    expect(client.list).toHaveBeenCalledWith("evergreen/v2/");
    expect(stored.get(`evergreen/v2/${url.slice(7)}`)).toEqual({ bytes, options: {
      ifNoneMatch: "*", contentType: "image/png", cacheControl: "public, max-age=31536000, immutable",
      customMetadata: { "png-sha256": createHash("sha256").update(bytes).digest("hex") },
    } });
    for (const [request, init] of fetchImpl.mock.calls) {
      expect([new URL(String(request)).origin, init?.method, new Headers(init?.headers).get("Authorization")])
        .toEqual(["https://api.cloudflare.com", "GET", `Bearer ${env.CLOUDFLARE_API_TOKEN}`]);
    }
  });

  it.each([["CLOUDFLARE_ACCOUNT_ID", {}], ["CLOUDFLARE_API_TOKEN", { CLOUDFLARE_ACCOUNT_ID: "account-123" }]])("requires %s before configuration requests or S3 operations", async (name, env) => {
    const { rejectBeforeS3, fetchImpl } = await publicationFixture();
    await rejectBeforeS3(`${name} is required`, { env });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  describe.each(["project", "lifecycle"] as const)("%s preflight", (resource) => {
    const message = resource === "project" ? "Cloudflare Pages project lookup" : /lifecycle|object deletion/;
    it.each([[403, '{"success":false}'], [404, '{"success":false}'], [500, '{"success":false}'], [200, '{"success":false}'], [200, "not JSON"], [200, '{"success":true,"result":null}']])("blocks S3 on unreadable configuration (HTTP %s, %s)", async (status, body) => {
      await rejectConfiguration(resource, new Response(body, { status }), message);
    });
    it("blocks S3 on connection failure", async () => { const e = `${resource} configuration connection failed`; await rejectConfiguration(resource, new Error(e), e); });
  });

  it.each([{ name: "wrong-project", deployment_configs: { production: {} } }, { name: "stablecoin-dashboard" }])("blocks S3 on malformed Pages project identity %j", async (result) => {
    await rejectConfiguration("project", Response.json({ success: true, result }), "Cloudflare Pages project lookup");
  });

  it.each([{ r2_buckets: {} }, productionBinding("legacy", "OTHER_PREVIEWS"), productionBinding("legacy", "SOCIAL_PREVIEWS", "wrong-bucket"), productionBinding("unified", "OTHER_PREVIEWS"), productionBinding("unified", "SOCIAL_PREVIEWS", "wrong-bucket")])("refuses publication when production Pages binding identity differs: %j", async (production) => {
    const { responses, project, rejectBeforeS3 } = await publicationFixture();
    responses.project = project(production);
    await rejectBeforeS3("pages.production.r2Bindings.SOCIAL_PREVIEWS");
  });

  it.each([
    {},
    { rules: [] },
    { rules: [{ id: "abort-incomplete", enabled: true, conditions: { prefix: "" },
      abortMultipartUploadsTransition: { condition: { type: "Age", maxAge: 604800 } } }] },
    { rules: [{ id: "disabled-deletion", enabled: false, conditions: { prefix: "" }, deleteObjectsTransition: {} }] },
  ])("publishes with a unified binding and legitimate non-expiring lifecycle %j", async (result) => {
    const { responses, project, publish, client } = await publicationFixture();
    responses.project = project(productionBinding("unified"));
    responses.lifecycle = Response.json({ success: true, result });
    await expect(publish({ execute: true })).resolves.toMatchObject({ created: 1, dryRun: false });
    expect(client.put).toHaveBeenCalled();
  });

  it.each([
    undefined,
    { rules: null },
    { rules: [{}] },
    { rules: [{ id: "other-prefix-expiry", enabled: true, conditions: { prefix: "unrelated/" },
      deleteObjectsTransition: { condition: { type: "Age", maxAge: 86400 } } }] },
  ])("blocks S3 on deletion or malformed lifecycle %j", async (result) => {
    await rejectConfiguration("lifecycle", Response.json({ success: true, result }), /lifecycle|object deletion/);
  });

  it("accepts a racing create of the same identity but fails on any other create error", async () => {
    const { publish, client } = await publicationFixture();
    client.put.mockRejectedValueOnce(new R2ObjectExistsError("evergreen/v2/raced.png"));
    await expect(publish({ execute: true })).resolves.toMatchObject({ created: 0, existing: 1 });
    client.put.mockRejectedValueOnce(new Error("R2 PUT returned HTTP 500"));
    await expect(publish({ execute: true })).rejects.toThrow("HTTP 500");
  });

  it("bounds publication to four workers and drains in-flight creates before rejecting", async () => {
    const { publish, client } = await publicationFixture(8);
    const fail = Promise.withResolvers<void>(), drain = Promise.withResolvers<void>();
    let puts = 0, active = 0, peak = 0, settled = false;
    client.put.mockImplementation(async () => {
      const first = puts++ === 0; peak = Math.max(peak, ++active); await (first ? fail.promise : drain.promise); active--;
      if (first) throw new Error("R2 PUT returned HTTP 500");
    });
    const publication = publish({ execute: true }).finally(() => { settled = true; });
    const rejection = expect(publication).rejects.toThrow("HTTP 500");
    try {
      await vi.waitFor(() => expect(puts).toBe(4));
      expect(peak).toBe(4); fail.resolve();
      await vi.waitFor(() => expect(active).toBe(3));
      expect(settled).toBe(false);
    } finally { fail.resolve(); drain.resolve(); }
    await rejection;
    expect([puts, active]).toEqual([4, 0]);
  });

  it("rejects a current image missing from or malformed in the export before any remote call", async () => {
    const { write, url, repoRoot, rejectBeforeS3, fetchImpl } = await publicationFixture();
    write(`out${url}`, "<html>not a png</html>");
    await rejectBeforeS3("Invalid social preview PNG");
    rmSync(join(repoRoot, `out${url}`));
    await rejectBeforeS3(/ENOENT/);
    write(SOCIAL_PREVIEW_MAP_PATH, JSON.stringify({ "/": { url: "/og-card.png" } }));
    await rejectBeforeS3("Invalid social preview route map URL");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("supports R2-first exports without out/og/v2 by rendering only absent identities fail-closed", async () => {
    const { repoRoot, bytes, stored, client, publish } = await publicationFixture(2);
    rmSync(join(repoRoot, "out/og/v2"), { recursive: true, force: true });
    await expect(publish({ env: {} })).resolves.toEqual({ assets: 2, created: 0, existing: 0, dryRun: true });
    const [k0, k1] = ["0", "1"].map((n) => `evergreen/v2/image-${createHash("sha256").update(n).digest("hex")}.png`);
    stored.set(k0, { bytes, options: {} }); stored.set(k1, { bytes, options: {} });
    const renderMissing = vi.fn(async () => new Map<string, Buffer>());
    await expect(publish({ execute: true, renderMissing })).resolves.toEqual({ assets: 2, created: 0, existing: 2, dryRun: false });
    expect(renderMissing).not.toHaveBeenCalled();
    stored.delete(k1); renderMissing.mockResolvedValueOnce(new Map([[k1, bytes]]));
    await expect(publish({ execute: true, renderMissing })).resolves.toEqual({ assets: 2, created: 1, existing: 1, dryRun: false });
    expect(renderMissing).toHaveBeenCalledExactlyOnceWith(new Set([k1]));
    expect(stored.get(k1)?.bytes).toEqual(bytes);
    stored.delete(k1); client.put.mockClear();
    renderMissing.mockResolvedValueOnce(new Map());
    await expect(publish({ execute: true, renderMissing })).rejects.toThrow("Missing rendered social preview bytes");
    renderMissing.mockResolvedValueOnce(new Map([[k1, Buffer.from("not-png")]]));
    await expect(publish({ execute: true, renderMissing })).rejects.toThrow("Invalid social preview PNG");
    expect(client.put).not.toHaveBeenCalled();
  });
});

describe("dated dataset edition archive", () => {
  const topics = ["top-stablecoins", "depeg-history", "scores-latest", "peg-mechanism-distribution"];
  // One record whose quoted field holds a comma, a quote and a line break.
  const body = (topic: string, extension: string, date = "2026-12-24", id = "a") =>
    renderDatasetRows([{ id, name: 'b,"\nc' }], ["id", "name"], {
      endpoint: topic, asOfISO: `${date}T08:00:00Z`, methodologyLabel: "fixture",
      sourceUrl: (ext) => `https://pharos.watch/datasets/${topic}/${date}.${ext}`,
    })[extension as "csv" | "json" | "ndjson"];

  it("archives an export once, dry by default, and refuses a malformed edition", async () => {
    const { repoRoot, write, client, stored, env, fetchImpl, noS3 } = await publicationFixture();
    const date = "2026-12-24";
    const writeEdition = (id: string, dir = "out") => {
      for (const topic of topics) for (const ext of ["csv", "json", "ndjson"]) {
        write(`${dir}/datasets/${topic}/${date}.${ext}`, body(topic, ext, date, id));
      }
    };
    writeEdition("a");
    const options = { repoRoot, client, env, fetchImpl };
    const publish = (execute = false) => publishDatasetEditions({ ...options, execute });
    await expect(publish()).resolves.toEqual({ files: 12, created: 0, existing: 0, missing: [], dryRun: true });
    noS3();
    await expect(publish(true)).resolves.toMatchObject({ created: 12, existing: 0 });
    writeEdition("changed");
    await expect(publish(true)).resolves.toMatchObject({ created: 0, existing: 12 });
    expect(stored.get("datasets/v1/scores-latest/2026-12-24.csv")?.bytes.toString()).toBe(body("scores-latest", "csv"));
    const missing = "datasets/v1/scores-latest/2026-12-24.json";
    stored.delete(missing);
    await expect(publish(true)).rejects.toThrow(/byte mismatch.*original export or backfill.*Never overwrite R2/);
    const transport = previewClient(vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 412 })));
    client.list.mockResolvedValueOnce([]);
    client.put.mockImplementationOnce(transport.put.bind(transport));
    vi.useFakeTimers();
    try {
      const failed = expect(publish(true)).rejects.toThrow("byte mismatch");
      await vi.runAllTimersAsync();
      await failed;
    } finally { vi.useRealTimers(); }
    expect(stored.has(missing)).toBe(false);
    writeEdition("a");
    writeEdition("a", "public");
    await expect(publishDatasetEditions({ ...options, execute: true, backfill: { from: date, to: date, releaseDataDir: "." } }))
      .resolves.toMatchObject({ created: 1 });
    const refuse = async (extension: string, value: string, message: string) => {
      write(`out/datasets/depeg-history/2026-12-24.${extension}`, value);
      await expect(publish(true)).rejects.toThrow(message);
      write(`out/datasets/depeg-history/2026-12-24.${extension}`, body("depeg-history", extension));
    };
    await refuse("json", "<!DOCTYPE html>", "Invalid dataset edition depeg-history/2026-12-24.json");
    for (const extension of ["csv", "json", "ndjson"]) await refuse(extension, body("depeg-history", extension, "2026-11-07"), "dated 2026-11-07");
    const csv = body("depeg-history", "csv");
    for (const broken of [`${csv}d\n`, csv.slice(0, -1), csv.slice(0, -3)]) await refuse("csv", broken, "truncated or uneven CSV records");
    for (const ext of ["csv", "ndjson"]) await refuse(ext, body("depeg-history", ext, date, "b"), "format parity");
    await refuse("csv", `${csv}d,e\n`, "Inconsistent dataset edition depeg-history/2026-12-24");
    rmSync(join(repoRoot, "out/datasets/depeg-history/2026-12-24.ndjson"));
    await expect(publish(true)).rejects.toThrow("Incomplete dataset edition depeg-history/2026-12-24: only csv, json");
  });

  it("recovers the first release's bytes and names dates without a deployment", async () => {
    const { repoRoot, client, env, fetchImpl: config, stored } = await publicationFixture();
    const deployment = (id: string, created_on: string, status = "success") =>
      ({ url: `https://${id}.stablecoin-dashboard.pages.dev`, created_on, latest_stage: { name: "deploy", status } });
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "api.cloudflare.com" && !url.pathname.endsWith("/deployments")) return config(input);
      if (url.hostname === "api.cloudflare.com") return Response.json({ success: true, result: [
        deployment("late", "2026-12-02T15:00:00Z"), deployment("first", "2026-12-02T09:00:00Z"),
        deployment("failed", "2026-12-02T08:00:00Z", "failure"), deployment("old", "2026-12-01T09:00:00Z"),
      ] });
      const [, , topic, file] = url.pathname.split("/");
      const get = async (key: string) => stored.has(key) ? new Response(stored.get(key)!.bytes.toString()) : null;
      return onRequest({ request: new Request(url), env: { SOCIAL_PREVIEWS: { get, put: vi.fn() } },
        next: async () => new Response(body(topic!, file!.split(".")[1]!, "2026-12-01")) });
    });
    const options = { repoRoot, client, env, fetchImpl, backfill: { from: "2026-12-01", to: "2026-12-02" } };
    await expect(publishDatasetEditions(options))
      .resolves.toEqual({ files: 12, created: 0, existing: 0, missing: ["2026-12-02"], dryRun: true });
    const key = "datasets/v1/top-stablecoins/2026-12-01.csv";
    stored.set(key, { bytes: Buffer.from(body("top-stablecoins", "csv", "2026-12-01", "old")), options: {} });
    await expect(publishDatasetEditions({ ...options, execute: true })).rejects.toThrow("byte mismatch");
    expect(client.put).not.toHaveBeenCalled();
    expect(new Set(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).hostname.split(".")[0]))).toEqual(new Set(["api", "first"]));
  });

  it.each([["--execute", "--dry-run"], ["--backfill-to=2026-12-01"], ["--backfill-from=2026-02-30"], ["--backfill-from=2026-12-02", "--backfill-to=2026-12-01"], ["--backfill-from=2026-12-01", "--out-dir=out"]])(
    "rejects invalid usage %s %s", async (...argv) => { await expect(runDatasetEditionPublisherCli(argv.filter(Boolean))).rejects.toThrow(); });
});

describe("public snapshot archive CLI", () => {
  const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
  const NOW = new Date("2026-04-01T00:00:00Z");

  interface ArchivedSnapshot { row: PublicSnapshotArchiveRow; gz: Buffer }

  function buildArchivedSnapshots(dates: readonly string[], makePayload: (date: string) => string) {
    const objects = new Map<string, Buffer>();
    const rows: ArchivedSnapshot[] = dates.map((date) => {
      const payload = makePayload(date);
      const gz = gzipSync(payload);
      const base = {
        snapshot_date: date,
        methodology_versions: "{}",
        content_hash: sha(payload),
        byte_size: Buffer.byteLength(payload),
        created_at: 1,
        compressed_sha256: sha(gz),
        compressed_byte_size: gz.length,
        object_key: publicSnapshotArchiveObjectKey(sha(gz)),
      };
      const { manifestJson } = buildPublicSnapshotArchiveManifest(base);
      const row = { ...base, manifest_sha256: sha(manifestJson) };
      objects.set(row.object_key, gz);
      objects.set(publicSnapshotArchiveManifestKey(row.manifest_sha256), Buffer.from(manifestJson));
      return { row, gz };
    });
    return { objects, rows };
  }

  const databases: DatabaseSync[] = [];
  afterEach(() => databases.splice(0).forEach((db) => db.close()));

  function createSnapshotD1(rows: readonly ArchivedSnapshot[], inline?: Map<string, Buffer>) {
    const db = new DatabaseSync(":memory:");
    databases.push(db);
    createScratchTables(db);
    for (const { row, gz } of rows) {
      const { snapshot_date: date, methodology_versions, content_hash, byte_size, created_at } = row;
      db.prepare("INSERT INTO public_snapshots VALUES (?,?,?,?,?,?)").run(
        date, inline?.get(date) ?? gz, methodology_versions, content_hash, byte_size, created_at);
      db.prepare("INSERT INTO public_snapshot_archive VALUES (?,?,?,?,?,?,?,?,?,?)").run(...Object.values(row), 1);
    }
    const calls: string[] = [];
    const deleteStatements: string[] = [];
    const d1 = {
      queryRaw: (sql: string) => {
        calls.push(sql);
        return JSON.stringify([{ success: true, results: db.prepare(sql).all() }]);
      },
      executeStatements: (statements: string[]) => {
        deleteStatements.push(...statements);
        statements.forEach((sql) => db.exec(sql));
      },
    };
    return { db, d1, calls, deleteStatements };
  }

  function writeGateReceipts(root: string) {
    const receipts = {
      "lifecycle.json": {
        schemaVersion: 1,
        kind: "public-snapshot-archive-lifecycle",
        bucket: PUBLIC_SNAPSHOT_ARCHIVE_BUCKET,
        verifiedAt: NOW.toISOString(),
        permanentPrefixes: ["pinned/public-snapshots/v1/", "manifests/"],
      },
      "reader-floor.json": {
        schemaVersion: 1,
        kind: "public-snapshot-reader-floor",
        workerName: "stablecoin-api",
        archiveReader: true,
        versionId: "reader-v1",
        deployedAt: NOW.toISOString(),
      },
    };
    for (const [name, value] of Object.entries(receipts)) {
      writeFileSync(join(root, name), JSON.stringify(value));
    }
    return { lifecycle: join(root, "lifecycle.json"), readerFloor: join(root, "reader-floor.json") };
  }

  const r2For = (objects: Map<string, Buffer>) => ({ get: async (key: string) => objects.get(key) ?? null, put: async () => undefined });
  const deleteInlineArgs = (gates: ReturnType<typeof writeGateReceipts>, restoreReceipt: string, dates: readonly string[]) => [
    "delete-inline", "--dates", dates.join(","),
    "--reader-floor-receipt", gates.readerFloor, "--restore-receipt", restoreReceipt, "--lifecycle-receipt", gates.lifecycle,
    "--time-travel-bookmark", "bookmark-123",
    "--confirm-reader-floor", "--confirm-restore-parity", "--confirm-time-travel", "--execute",
  ];

  it("defaults delete-inline to dry-run and enforces execute gates", async () => {
    const { rows } = buildArchivedSnapshots(["2026-01-01"], () => "{}");
    const { d1, deleteStatements } = createSnapshotD1(rows);
    let out = "";
    await runPublicSnapshotOffloadCli(["delete-inline", "--date", "2026-01-01"], {
      d1,
      stdout: { write: (text: string) => { out += text; } },
    });
    expect([JSON.parse(out).dryRun, JSON.parse(out).candidateCount, deleteStatements.length])
      .toEqual([true, 1, 0]);
    await expect(
      runPublicSnapshotOffloadCli(["delete-inline", "--date", "2026-01-01", "--execute"], { d1 }),
    ).rejects.toThrow("--confirm-reader-floor");
  });

  it("rejects empty --dates components and mode-incompatible options before any query", async () => {
    const { d1, calls } = createSnapshotD1([]);
    const run = (argv: string[]) => runPublicSnapshotOffloadCli(argv, { d1, stdout: { write: () => {} } });
    await expect(run(["delete-inline", "--dates", ","])).rejects.toThrow("empty components");
    await expect(run(["verify", "--dates", "2026-01-01,"])).rejects.toThrow("empty components");
    await expect(run(["delete-inline", "--date", "2026-01-01", "--pilot-limit", "1"])).rejects.toThrow("--pilot-limit is not valid for delete-inline");
    await expect(run(["verify", "--date", "2026-01-01", "--execute"])).rejects.toThrow("--execute is not valid for verify");
    expect(calls).toEqual([]);
  });

  it("refuses a restore receipt when the verified bytes fail the Worker reader", async () => {
    const { objects, rows } = buildArchivedSnapshots(["2026-01-01"], (snapshotDate) => JSON.stringify({ snapshotDate }));
    await expect(runPublicSnapshotOffloadCli(["restore", "--sqlite", join(makeRoot(), "scratch.db")],
      { d1: createSnapshotD1(rows).d1, r2: r2For(objects) })).rejects.toThrow("response-parity");
  });

  it("round-trips an actual restore receipt into delete-inline and rejects tampered or stale receipts", async () => {
    const root = makeRoot();
    const dates = Array.from({ length: 6 }, (_, i) => `2026-01-0${i + 1}`);
    const { objects, rows } = buildArchivedSnapshots(dates, (date) => JSON.stringify({ snapshotDate: date, methodologyVersions: {}, reportCards: { scores: {} }, stablecoins: [{ id: "usdc-circle" }] }));
    const { db, d1, calls, deleteStatements } = createSnapshotD1(rows);
    const gates = writeGateReceipts(root);
    const receiptPath = join(root, "restore.json");
    let out = "";
    const deps = { d1, r2: r2For(objects), now: () => NOW, stdout: { write: (text: string) => { out += text; } } };
    await runPublicSnapshotOffloadCli(["restore", "--sqlite", join(root, "scratch.sqlite"), "--dates", dates.join(","), "--receipt", receiptPath], deps);
    const receipt = JSON.parse(out) as Record<string, unknown> & { restored: Array<Record<string, unknown>> };
    expect(receipt).toMatchObject({
      schemaVersion: 2,
      kind: "public-snapshot-archive-restore",
      parity: true,
      restoredDates: dates,
      restored: rows.map(({ row }) => ({
        snapshotDate: row.snapshot_date, compressedSha256: row.compressed_sha256, manifestSha256: row.manifest_sha256,
      })),
    });
    expect(readFileSync(receiptPath, "utf8")).toBe(`${JSON.stringify(receipt, null, 2)}\n`);
    const badReceipts: Array<[string, Record<string, unknown>, string]> = [
      ["tampered", { ...receipt, restored: receipt.restored.map((entry, index) => (index === 0 ? { ...entry, compressedSha256: "0".repeat(64) } : entry)) },
        `restore-receipt-archive-mismatch:${dates[0]}`],
      ["stale", { ...receipt, verifiedAt: new Date(NOW.getTime() - 25 * 3_600_000).toISOString() }, "restore-receipt-invalid"],
      ["legacy", { ...receipt, schemaVersion: 1 }, "restore-receipt-invalid"],
      ["unbound", { ...receipt, kind: undefined, restored: undefined }, "restore-receipt-invalid"],
    ];
    for (const [name, value, error] of badReceipts) {
      const path = join(root, `${name}.json`);
      writeFileSync(path, JSON.stringify(value));
      await expect(runPublicSnapshotOffloadCli(deleteInlineArgs(gates, path, dates), { ...deps, stdout: { write: () => {} } })).rejects.toThrow(error);
    }
    expect(deleteStatements).toEqual([]);
    for (const mutation of ["public_snapshot_archive SET manifest_sha256=lower(hex(zeroblob(32)))", "public_snapshots SET created_at=2"]) {
      const raced = createSnapshotD1(rows);
      const executeStatements = (sql: string[]) => {
        raced.db.exec(`UPDATE ${mutation} WHERE snapshot_date='2026-01-02'`);
        raced.d1.executeStatements(sql);
      };
      await expect(runPublicSnapshotOffloadCli(deleteInlineArgs(gates, receiptPath, dates),
        { ...deps, d1: { ...raced.d1, executeStatements } })).rejects.toThrow("ack-drift");
      expect(raced.db.prepare("SELECT snapshot_date FROM public_snapshots").all()).toHaveLength(dates.length);
    }
    const interrupted = createSnapshotD1(rows);
    const last = rows[5]!.row.object_key;
    const copy = new Map(objects);
    await expect(runPublicSnapshotOffloadCli(deleteInlineArgs(gates, receiptPath, dates), {
      ...deps, d1: interrupted.d1, r2: r2For(copy), sleep: async () => { copy.delete(last); },
    })).rejects.toThrow("archive-object-missing");
    expect(interrupted.deleteStatements).toHaveLength(1);
    out = "";
    const sleep = vi.fn(async (_ms: number) => {
      expect(db.prepare("SELECT snapshot_date FROM public_snapshots").all()).toEqual([{ snapshot_date: dates[5] }]);
    });
    await runPublicSnapshotOffloadCli(deleteInlineArgs(gates, receiptPath, dates), { ...deps, sleep });
    const result = JSON.parse(out) as { deleted: string[]; batches: number; spacingMs: number };
    expect(result.deleted).toEqual(dates);
    expect([result.batches, result.spacingMs]).toEqual([2, 15_000]);
    expect(sleep.mock.calls).toEqual([[15_000]]);
    expect(deleteStatements).toHaveLength(2);
    expect(db.prepare("SELECT snapshot_date FROM public_snapshots").all()).toEqual([]);
    const chunkReads = calls.filter((sql) => sql.includes("hex(substr(payload_gz, 1,")).length;
    expect(chunkReads).toBeGreaterThanOrEqual(dates.length);
    expect(calls.some((sql) => sql.includes("hex(payload_gz)"))).toBe(false);
  });

  it("reads inline bodies above D1's hex limit in bounded substr chunks and verifies inline byte parity", async () => {
    const dates = ["2026-01-01"];
    // ~1.25 MB gzip → ~2.5 MB hex, above D1's 2 MB column limit: three chunks.
    const { objects, rows } = buildArchivedSnapshots(dates, (date) => JSON.stringify({ snapshotDate: date, salt: randomBytes(1_150_000).toString("hex") }));
    expect(rows[0]!.gz.length).toBeGreaterThan(1_000_000);
    const { d1, calls } = createSnapshotD1(rows);
    const deps = { d1, r2: r2For(objects), now: () => NOW, stdout: { write: () => {} } };
    let out = "";
    await runPublicSnapshotOffloadCli(["verify", "--date", dates[0]!], { ...deps, stdout: { write: (text: string) => { out += text; } } });
    expect((JSON.parse(out) as { verified: unknown[] }).verified).toEqual([
      { snapshotDate: dates[0], compressedByteSize: rows[0]!.gz.length, byteSize: rows[0]!.row.byte_size },
    ]);
    expect(calls.flatMap((sql) => /hex\(substr\(payload_gz, (\d+),/.exec(sql)?.[1] ?? [])).toEqual(["1", "500001", "1000001"]);
    expect(calls.some((sql) => sql.includes("hex(payload_gz)"))).toBe(false);
    const drifted = new Map([[dates[0]!, Buffer.from(rows[0]!.gz)]]);
    drifted.get(dates[0]!)![123] ^= 0xff;
    await expect(runPublicSnapshotOffloadCli(["verify", "--date", dates[0]!], { ...deps, d1: createSnapshotD1(rows, drifted).d1 }))
      .rejects.toThrow(`inline-archive-body-drift:${dates[0]}`);
  });
});
