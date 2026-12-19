import { afterEach, describe, expect, it, vi } from "vitest";
import { uploadWorkerCatalogBlob } from "../build-data/generate-worker-stablecoin-catalog";
import { createR2MeasurementsClient } from "../lib/r2-measurements-client";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import sharp from "sharp";
import { R2ObjectExistsError, SignedR2ObjectClient, type R2PutOptions } from "../lib/r2-object-client";
import { publishSocialPreviews, runSocialPreviewPublisherCli } from "../maintenance/publish-social-previews";
import { SOCIAL_PREVIEW_MAP_PATH } from "../lib/social-preview-build";
import { SOCIAL_PREVIEW_BUCKET_NAME } from "../../shared/lib/social-preview-storage";
import {
  PUBLIC_SNAPSHOT_ARCHIVE_BUCKET,
  buildPublicSnapshotArchiveManifest,
  publicSnapshotArchiveManifestKey,
  publicSnapshotArchiveObjectKey,
} from "../../shared/lib/public-snapshot-archive";
import { runPublicSnapshotOffloadCli } from "../maintenance/offload-public-snapshots";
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
    const client = new SignedR2ObjectClient({
      ...credentials, fetch: fetchMock, bucket: SOCIAL_PREVIEW_BUCKET_NAME,
      accessKeyEnv: "R2_SOCIAL_PREVIEWS_ACCESS_KEY_ID", secretKeyEnv: "R2_SOCIAL_PREVIEWS_SECRET_ACCESS_KEY",
    });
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
    const client = new SignedR2ObjectClient({
      ...credentials, fetch: fetchMock, bucket: SOCIAL_PREVIEW_BUCKET_NAME,
      accessKeyEnv: "R2_SOCIAL_PREVIEWS_ACCESS_KEY_ID", secretKeyEnv: "R2_SOCIAL_PREVIEWS_SECRET_ACCESS_KEY",
    });
    await expect(client.list("evergreen/v2/")).resolves.toEqual(["evergreen/v2/a.png", "evergreen/v2/b&c.png"]);
    const [[first, firstInit], [second, secondInit]] = fetchMock.mock.calls;
    expect(first).toBe("https://account-123.r2.cloudflarestorage.com/pharos-social-previews?list-type=2&prefix=evergreen%2Fv2%2F");
    expect(second).toBe("https://account-123.r2.cloudflarestorage.com/pharos-social-previews?continuation-token=a%2Bb%2Fc%3D&list-type=2&prefix=evergreen%2Fv2%2F");
    // Independently calculated with Python hashlib/hmac from the literal canonical requests.
    expect(new Headers(firstInit?.headers).get("authorization")).toContain("Signature=bbd01e504270fd78a9f5c1965f51d9731844c77b8e34ab50ec6573a2d9534f39");
    expect(new Headers(secondInit?.headers).get("authorization")).toContain("Signature=06dfd24c8c13589c79abe2e10505180332ca29ecfa3d3dbbf1d7db24cdbb41dc");
    await expect(client.list("evergreen/v2/")).rejects.toThrow(/LIST.*403/);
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

describe("public snapshot archive CLI", () => {
  it("defaults delete-inline to dry-run and enforces execute gates", async () => {
    let executed = false;
    let out = "";
    const d1 = {
      queryRaw: (sql: string) => JSON.stringify([{
        success: true,
        results: sql.includes("JOIN public_snapshot_archive")
          ? [{ snapshot_date: "2026-01-01", compressed_byte_size: 10 }]
          : [],
      }]),
      executeStatements: () => {
        executed = true;
      },
    };
    await runPublicSnapshotOffloadCli(["delete-inline", "--date", "2026-01-01"], {
      d1,
      stdout: { write: (text: string) => { out += text; } },
    });
    expect([JSON.parse(out).dryRun, JSON.parse(out).candidateCount, executed])
      .toEqual([true, 1, false]);
    await expect(
      runPublicSnapshotOffloadCli(["delete-inline", "--date", "2026-01-01", "--execute"], { d1 }),
    ).rejects.toThrow("--confirm-reader-floor");
  });

  it("executes paced delete-inline batches with valid receipts", async () => {
    const root = makeRoot();
    const dates = Array.from({ length: 6 }, (_, index) => `2026-01-0${index + 1}`);
    const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
    const objects = new Map<string, Buffer>();
    const rows = dates.map((date) => {
      const payload = JSON.stringify({ snapshotDate: date });
      const gz = gzipSync(payload);
      const compressedSha256 = sha(gz);
      const base = {
        snapshot_date: date,
        methodology_versions: "{}",
        content_hash: sha(payload),
        byte_size: Buffer.byteLength(payload),
        created_at: 1,
        compressed_sha256: compressedSha256,
        compressed_byte_size: gz.length,
        object_key: publicSnapshotArchiveObjectKey(compressedSha256),
      };
      const { manifestJson } = buildPublicSnapshotArchiveManifest(base);
      const row = { ...base, manifest_sha256: sha(manifestJson) };
      objects.set(row.object_key, gz);
      objects.set(publicSnapshotArchiveManifestKey(row.manifest_sha256), Buffer.from(manifestJson));
      return { row, gz };
    });
    const candidates = rows.map(({ row }) => ({
      snapshot_date: row.snapshot_date,
      inline_methodology_versions: row.methodology_versions,
      inline_content_hash: row.content_hash,
      inline_byte_size: row.byte_size,
      inline_created_at: row.created_at,
      inline_stored_bytes: row.compressed_byte_size,
      archive_methodology_versions: row.methodology_versions,
      archive_content_hash: row.content_hash,
      archive_byte_size: row.byte_size,
      archive_created_at: row.created_at,
      compressed_sha256: row.compressed_sha256,
      compressed_byte_size: row.compressed_byte_size,
      object_key: row.object_key,
      manifest_sha256: row.manifest_sha256,
    }));
    const deleteStatements: string[] = [];
    const d1 = {
      queryRaw: (sql: string) => {
        let results: unknown[] = [];
        if (sql.includes("JOIN public_snapshot_archive")) {
          results = candidates;
        } else if (sql.includes("hex(payload_gz)")) {
          const date = /snapshot_date = '([^']+)'/.exec(sql)?.[1];
          const index = dates.indexOf(date ?? "");
          if (index >= 0) {
            const { row, gz } = rows[index]!;
            results = [{
              snapshot_date: row.snapshot_date,
              payload_gz_hex: gz.toString("hex"),
              methodology_versions: row.methodology_versions,
              content_hash: row.content_hash,
              byte_size: row.byte_size,
              created_at: row.created_at,
            }];
          }
        }
        return JSON.stringify([{ success: true, results }]);
      },
      executeStatements: (statements: string[]) => {
        deleteStatements.push(...statements);
      },
    };
    const receipts = {
      "lifecycle.json": {
        schemaVersion: 1,
        kind: "public-snapshot-archive-lifecycle",
        bucket: PUBLIC_SNAPSHOT_ARCHIVE_BUCKET,
        verifiedAt: new Date().toISOString(),
        permanentPrefixes: ["pinned/public-snapshots/v1/", "manifests/"],
      },
      "reader-floor.json": {
        schemaVersion: 1,
        kind: "public-snapshot-reader-floor",
        workerName: "stablecoin-api",
        archiveReader: true,
        versionId: "reader-v1",
        deployedAt: new Date().toISOString(),
      },
      "restore.json": {
        schemaVersion: 1,
        kind: "public-snapshot-archive-restore",
        parity: true,
        restoredDates: dates,
        verifiedAt: new Date().toISOString(),
      },
    };
    for (const [name, value] of Object.entries(receipts)) {
      writeFileSync(join(root, name), JSON.stringify(value));
    }
    let out = "";
    const sleep = vi.fn(async (_ms: number) => {});
    await runPublicSnapshotOffloadCli([
      "delete-inline",
      "--dates", dates.join(","),
      "--reader-floor-receipt", join(root, "reader-floor.json"),
      "--restore-receipt", join(root, "restore.json"),
      "--lifecycle-receipt", join(root, "lifecycle.json"),
      "--time-travel-bookmark", "bookmark-123",
      "--confirm-reader-floor",
      "--confirm-restore-parity",
      "--confirm-time-travel",
      "--execute",
    ], {
      d1,
      r2: {
        get: async (key: string) => objects.get(key) ?? null,
        put: async () => undefined,
      },
      sleep,
      now: () => new Date("2026-04-01T00:00:00Z"),
      stdout: { write: (text: string) => { out += text; } },
    });
    const result = JSON.parse(out) as { deleted: string[]; batches: number; spacingMs: number };
    expect(result.deleted).toEqual(dates);
    expect([result.batches, result.spacingMs]).toEqual([2, 15_000]);
    expect(sleep.mock.calls).toEqual([[15_000]]);
    expect(deleteStatements).toHaveLength(2);
    expect(deleteStatements[0]).toContain("'2026-01-05'");
    expect(deleteStatements[0]).not.toContain("'2026-01-06'");
    expect(deleteStatements[1]).toContain("'2026-01-06'");
  });
});
