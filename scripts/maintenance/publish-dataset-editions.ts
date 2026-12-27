#!/usr/bin/env node

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { PUBLIC_DATASET_TOPICS } from "../../shared/lib/api-endpoints/datasets";
import {
  assertDatasetEditionSets, DATASET_EDITION_CACHE_CONTROL, DATASET_EDITION_CONTENT_TYPES, DATASET_EDITION_OBJECT_PREFIX,
  datasetEditionIdentity, type DatasetEditionExtension, type DatasetEditionIdentity,
} from "../../shared/lib/dataset-edition-storage";
import { SOCIAL_PREVIEW_BUCKET_NAME } from "../../shared/lib/social-preview-storage";
import { isRecord } from "../../shared/lib/type-guards";
import { assertCliUsage, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { loadCloudflareAccountStateManifest } from "../lib/cloudflare-account-state-manifest.mjs";
import { preflightCloudflarePagesR2, readCloudflareResult } from "../lib/cloudflare-pages-r2";
import { buildPublicDatasetSourceUrl, renderDatasetRows, type PublicDatasetMetadata } from "../lib/public-dataset-artifacts";
import { createMissingR2Objects, SignedR2ObjectClient } from "../lib/r2-object-client";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DAY_MS = 86_400_000;
const EXTENSIONS = Object.keys(DATASET_EDITION_CONTENT_TYPES) as DatasetEditionExtension[];
const DEPLOYMENTS_PER_PAGE = 25;
const USAGE = `Usage: node --import tsx scripts/maintenance/publish-dataset-editions.ts [options]

Archive dated /datasets/<topic>/<date> files in permanent R2 with create-only
writes. The first published bytes win; objects are never overwritten or pruned.

  --out-dir <path>        Pages export to archive, relative to the repository (default: out)
  --backfill-from <date>  Recover editions from past Pages deployments instead, from this UTC date
  --backfill-to <date>    Last UTC date to recover (default: --backfill-from)
  --release-data-dir <dir> Recover the requested dates from an extracted pages-release-data-<sha>
                           directory containing public/datasets (requires --backfill-from)
  --dry-run               Read and validate the editions without R2 access or writes (default)
  --execute               Check Pages binding/lifecycle, then create absent objects
  -h, --help              Show this help

Remote backfill needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN with Pages
project read access, also in a dry run. It reads the static latest aliases of
the first surviving deployment for each date. For a failed pre-activation upload,
extract that run's pages-release-data.tar.zst and pass --release-data-dir with
--backfill-from YYYY-MM-DD. Dry-run first, then repeat with --execute.
Execute requires CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN with Pages and R2 bucket lifecycle read access, R2_SOCIAL_PREVIEWS_ACCESS_KEY_ID
and R2_SOCIAL_PREVIEWS_SECRET_ACCESS_KEY.`;

type Edition = DatasetEditionIdentity & { bytes: Uint8Array };
type Env = Readonly<Record<string, string | undefined>>;

function readExportEditions(datasetsDir: string): Edition[] {
  return PUBLIC_DATASET_TOPICS.flatMap((topic) => {
    const editions = readdirSync(resolve(datasetsDir, topic)).flatMap((name) => {
      const identity = datasetEditionIdentity(`/datasets/${topic}/${name}`);
      return identity ? [{ ...identity, bytes: readFileSync(resolve(datasetsDir, topic, name)) }] : [];
    });
    if (editions.length === 0) throw new Error(`Export has no dated ${topic} edition`);
    return editions;
  });
}

async function listProductionDeployments(project: string, sinceMs: number, env: Env, fetchImpl: typeof fetch) {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const apiToken = env.CLOUDFLARE_API_TOKEN?.trim();
  if (!accountId || !apiToken) throw new Error("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required for a backfill");
  const origin = new RegExp(`^https://[a-z0-9]+\\.${project}\\.pages\\.dev$`);
  const deployments: { url: string; createdMs: number }[] = [];
  for (let page = 1; ; page++) {
    const result = await readCloudflareResult(fetchImpl, apiToken,
      `/accounts/${encodeURIComponent(accountId)}/pages/projects/${encodeURIComponent(project)}/deployments?env=production&per_page=${DEPLOYMENTS_PER_PAGE}&page=${page}`,
      "Cloudflare Pages deployment list");
    if (!Array.isArray(result)) throw new Error("Cloudflare Pages deployment list is malformed");
    let oldestMs = Infinity;
    for (const row of result) {
      const createdMs = isRecord(row) && typeof row.created_on === "string" ? Date.parse(row.created_on) : Number.NaN;
      if (!isRecord(row) || typeof row.url !== "string" || !origin.test(row.url) || !Number.isFinite(createdMs)) {
        throw new Error("Cloudflare Pages deployment list has a malformed row");
      }
      oldestMs = Math.min(oldestMs, createdMs);
      const stage = isRecord(row.latest_stage) ? row.latest_stage : {};
      if (stage.name === "deploy" && stage.status === "success") deployments.push({ url: row.url, createdMs });
    }
    if (result.length < DEPLOYMENTS_PER_PAGE || oldestMs < sinceMs) break;
  }
  return deployments.sort((left, right) => left.createdMs - right.createdMs);
}

type Backfill = { from: string; to: string; releaseDataDir?: string };
type JsonEdition = {
  _meta: Omit<PublicDatasetMetadata, "sourceUrl"> & { sourceUrl: string };
  rows: Parameters<typeof renderDatasetRows>[0];
};

function assertFormatParity(editions: Edition[]) {
  assertDatasetEditionSets(editions);
  const files = new Map(editions.map(({ key, bytes }) => [key, Buffer.from(bytes)]));
  for (const { topic, date, extension, key } of editions) {
    if (extension !== "json") continue;
    const { _meta, rows } = JSON.parse(files.get(key)!.toString("utf8")) as JsonEdition;
    const timestamp = z.iso.datetime();
    if (!timestamp.safeParse(_meta.asOfISO).success || !timestamp.safeParse(_meta.windowSnapshotAsOfISO ?? _meta.asOfISO).success
      || (_meta.sourceObservationStartedAtISO !== undefined && !timestamp.safeParse(_meta.sourceObservationStartedAtISO).success)
      || typeof _meta.methodologyLabel !== "string" || !rows.every(isRecord)) {
      throw new Error(`Invalid dataset metadata or rows: ${key}`);
    }
    const sibling = (variant: DatasetEditionExtension) => key.replace(/json$/, variant);
    const headers = rows.length ? Object.keys(rows[0]!) : files.get(sibling("csv"))!.toString("utf8").split("\n", 2)[1]!.split(",");
    if (!headers.length || headers.includes("") || rows.some((row) =>
      Object.keys(row).length !== headers.length || headers.some((name) => !Object.hasOwn(row, name)))) {
      throw new Error(`Invalid dataset columns: ${key}`);
    }
    // Historical editions can cite latest.*. Compare the canonical rendering,
    // but always upload the original deployment bytes.
    const legacy = _meta.sourceUrl === buildPublicDatasetSourceUrl(SITE_ORIGIN, topic, "json");
    const expected = renderDatasetRows(rows, headers, {
      ..._meta, sourceUrl: (variant) => buildPublicDatasetSourceUrl(SITE_ORIGIN, topic, variant, legacy ? undefined : date),
    });
    for (const variant of EXTENSIONS) {
      if (!files.get(sibling(variant))!.equals(Buffer.from(expected[variant]))) {
        throw new Error(`Dataset format parity failed: ${sibling(variant)}`);
      }
    }
  }
}

/** Only latest.* bypasses the R2-first dated route (public/_routes.json).
 * On an immutable deployment host these aliases are static 200 rewrites. */
async function readDeployedEdition(origin: string, date: string, fetchImpl: typeof fetch): Promise<Edition[] | null> {
  const files: Edition[] = [];
  for (const topic of PUBLIC_DATASET_TOPICS) {
    const variants = await Promise.all(EXTENSIONS.map(async (extension) => {
      const url = `${origin}/datasets/${topic}/latest.${extension}`;
      const response = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
      if (response.status !== 200) {
        await response.body?.cancel();
        if (response.status === 404) return null;
        throw new Error(`${url} returned HTTP ${response.status}`);
      }
      const identity = datasetEditionIdentity(`/datasets/${topic}/${date}.${extension}`)!;
      return { ...identity, bytes: Buffer.from(await response.arrayBuffer()) };
    }));
    files.push(...variants.filter((file) => file !== null));
  }
  if (!files.length) return null;
  const total = PUBLIC_DATASET_TOPICS.length * EXTENSIONS.length;
  if (files.length !== total) throw new Error(`${origin} carries only ${files.length} of ${total} latest files`);
  // A successful deployment can still carry the preceding day's mirrors.
  const anchor = files.find((file) => file.topic === "top-stablecoins" && file.extension === "json")!;
  const { _meta } = JSON.parse(Buffer.from(anchor.bytes).toString("utf8")) as JsonEdition;
  if (_meta.endpoint !== anchor.topic) throw new Error(`Invalid dataset alias at ${origin}`);
  return z.iso.datetime().parse(_meta.asOfISO).slice(0, 10) === date ? files : null;
}

async function readBackfillEditions(project: string, range: Backfill, repoRoot: string, env: Env, fetchImpl: typeof fetch) {
  const fromMs = Date.parse(`${range.from}T00:00:00Z`);
  const toMs = Date.parse(`${range.to}T00:00:00Z`);
  const retained = range.releaseDataDir === undefined ? undefined : resolve(repoRoot, range.releaseDataDir, "public/datasets");
  const deployments = retained ? [] : await listProductionDeployments(project, fromMs + DAY_MS, env, fetchImpl);
  const editions: Edition[] = [];
  const missing: string[] = [];
  for (let dayMs = fromMs; dayMs <= toMs; dayMs += DAY_MS) {
    const date = new Date(dayMs).toISOString().slice(0, 10);
    if (retained) {
      for (const topic of PUBLIC_DATASET_TOPICS) for (const extension of EXTENSIONS) {
        const identity = datasetEditionIdentity(`/datasets/${topic}/${date}.${extension}`)!;
        editions.push({ ...identity, bytes: readFileSync(resolve(retained, topic, `${date}.${extension}`)) });
      }
      continue;
    }
    let files: Edition[] | null = null;
    // A release publishes the previous UTC day. The extra hours cover one that crossed midnight.
    for (const { url, createdMs } of deployments) {
      if (createdMs < dayMs + DAY_MS || createdMs >= dayMs + 2.25 * DAY_MS) continue;
      files = await readDeployedEdition(url, date, fetchImpl);
      if (files) break;
    }
    if (files) editions.push(...files);
    else missing.push(date);
  }
  return { editions, missing };
}

export async function publishDatasetEditions({
  repoRoot = REPO_ROOT, outDir = "out", backfill, execute = false, client, env = process.env, fetchImpl = fetch,
}: {
  repoRoot?: string;
  outDir?: string;
  backfill?: Backfill;
  execute?: boolean;
  client?: Pick<SignedR2ObjectClient, "list" | "put" | "get">;
  env?: Env;
  fetchImpl?: typeof fetch;
} = {}): Promise<{ files: number; created: number; existing: number; missing: string[]; dryRun: boolean }> {
  const manifest = loadCloudflareAccountStateManifest(resolve(repoRoot, "scripts/ci/cloudflare-account-state-manifest.json"));
  const datasetsDir = resolve(repoRoot, outDir, "datasets");
  if (!backfill && !existsSync(datasetsDir)) throw new Error(`No dataset export at ${datasetsDir}`);
  const { editions, missing } = backfill
    ? await readBackfillEditions(manifest.pages.project, backfill, repoRoot, env, fetchImpl)
    : { editions: readExportEditions(datasetsDir), missing: [] };
  // A created object is permanent: nothing malformed, misdated or partial may enter.
  assertFormatParity(editions);
  if (!execute) return { files: editions.length, created: 0, existing: 0, missing, dryRun: true };

  if (manifest.pages.production.requiredR2Bindings?.SOCIAL_PREVIEWS !== SOCIAL_PREVIEW_BUCKET_NAME) {
    throw new Error(`Account-state manifest must require SOCIAL_PREVIEWS=${SOCIAL_PREVIEW_BUCKET_NAME}`);
  }
  await preflightCloudflarePagesR2({
    manifest, accountId: env.CLOUDFLARE_ACCOUNT_ID, apiToken: env.CLOUDFLARE_API_TOKEN, fetchImpl,
  });
  const r2 = client ?? new SignedR2ObjectClient({
    bucket: SOCIAL_PREVIEW_BUCKET_NAME,
    accessKeyEnv: "R2_SOCIAL_PREVIEWS_ACCESS_KEY_ID",
    secretKeyEnv: "R2_SOCIAL_PREVIEWS_SECRET_ACCESS_KEY",
  });
  const stored = new Set(await r2.list(DATASET_EDITION_OBJECT_PREFIX));
  const verifyExisting = async (key: string, bytes: Uint8Array) => {
    if (!(await r2.get(key))?.equals(bytes)) {
      throw new Error(`Permanent dataset edition byte mismatch: ${key}. Resume with the original export or backfill from its extracted pages-release-data-<sha> using --release-data-dir and --backfill-from. Never overwrite R2. See docs/deployment-process.md#social-preview-storage-prerequisites.`);
    }
  };
  // A completed date belongs to its first release. A partial date may only be
  // resumed from matching bytes, including across topics and racing releases.
  const pending = new Set(editions.filter(({ key }) => !stored.has(key)).map(({ date }) => date));
  const absent: Edition[] = [];
  for (const edition of editions) {
    if (!pending.has(edition.date)) continue;
    if (stored.has(edition.key)) await verifyExisting(edition.key, edition.bytes);
    else absent.push(edition);
  }
  // Every writer (including backfill) must encounter the first differing key
  // before it can create any later file from a different generation.
  absent.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const { created, existing } = await createMissingR2Objects(r2, absent.map(({ key, bytes, extension }) => ({
    key, bytes, options: {
      contentType: DATASET_EDITION_CONTENT_TYPES[extension], cacheControl: DATASET_EDITION_CACHE_CONTROL,
      customMetadata: { sha256: createHash("sha256").update(bytes).digest("hex") },
    },
  })), verifyExisting);
  return { files: editions.length, created, existing: editions.length - absent.length + existing, missing, dryRun: false };
}

export async function runDatasetEditionPublisherCli(argv = process.argv.slice(2)): Promise<void> {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      "out-dir": { type: "string" }, "backfill-from": { type: "string" }, "backfill-to": { type: "string" },
      "release-data-dir": { type: "string" },
      "dry-run": { type: "boolean" }, execute: { type: "boolean" }, help: { type: "boolean", short: "h" },
    },
    conflicts: [["dry-run", "execute"], ["out-dir", "backfill-from"], ["out-dir", "backfill-to"]],
  });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const outDir = values["out-dir"] as string | undefined;
  const from = values["backfill-from"] as string | undefined;
  const releaseDataDir = values["release-data-dir"] as string | undefined;
  assertCliUsage(releaseDataDir === undefined || (releaseDataDir.trim().length > 0 && from !== undefined),
    "--release-data-dir must be nonblank and requires --backfill-from");
  const to = (values["backfill-to"] as string | undefined) ?? from;
  assertCliUsage(outDir === undefined || outDir.trim().length > 0, "--out-dir must be nonblank");
  assertCliUsage(from !== undefined || to === undefined, "--backfill-to requires --backfill-from");
  for (const date of [from, to]) {
    assertCliUsage(date === undefined || datasetEditionIdentity(`/datasets/scores-latest/${date}.json`) !== null, "backfill dates must be YYYY-MM-DD");
  }
  assertCliUsage(from === undefined || from <= to!, "--backfill-from must not be after --backfill-to");
  const result = await publishDatasetEditions({
    outDir, execute: values.execute === true, ...(from === undefined ? {} : { backfill: { from, to: to!, releaseDataDir } }),
  });
  console.log(`[dataset-editions] ${result.dryRun ? "dry-run" : "published"}: ${result.files} valid files; ${result.created} created, ${result.existing} already permanent`);
  if (result.missing.length > 0) console.log(`[dataset-editions] no surviving deployment for: ${result.missing.join(", ")}`);
}

runDirectCli(import.meta.url, () => runDatasetEditionPublisherCli(), { label: "publish-dataset-editions", usage: USAGE });
