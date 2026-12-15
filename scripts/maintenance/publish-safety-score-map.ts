#!/usr/bin/env node

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  SAFETY_MAP_ALT_KEY,
  SAFETY_MAP_LATEST_KEY,
  SAFETY_MAP_MANIFEST_KEY as MANIFEST_KEY,
  SAFETY_MAP_MANIFEST_MAX_BYTES as MAX_MANIFEST_BYTES,
  SAFETY_MAP_TEASER_KEY,
  SAFETY_MAP_TEASER_MOBILE_HEIGHT,
  SAFETY_MAP_TEASER_MOBILE_KEY,
  SAFETY_MAP_TEASER_MOBILE_WIDTH,
  safetyMapArchiveKey,
} from "../../shared/lib/safety-map-artifacts.ts";
import { parseStrictCliArgs, assertCliUsage, runCliEntrypoint, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { runShellCommand, type CommandImplementation } from "../lib/command-runner.mts";

const execFileAsync = promisify(execFile);

const USAGE = `Usage: npx tsx scripts/maintenance/publish-safety-score-map.ts <phase> [options]

Phases:
  plan       Inspect KV and decide whether this run should render
  render     Render and validate the daily map; build its KV manifest
  publish    Refuse backwards publication, then write and verify KV in order
  summary    Append the run summary to GITHUB_STEP_SUMMARY (or stdout)

Options:
  --state <path>         Run-state JSON (default: agents/safety-score-map/ci/publish-state.json)
  --out-dir <path>       Render output directory (default: agents/safety-score-map/ci)
  --event-name <name>    GitHub event name (plan; default: GITHUB_EVENT_NAME or workflow_dispatch)
  --mode <mode>          Plan mode, required for plan: ensure skips when today's map is live; force supersedes it
  --job-status <status>  GitHub job status (summary; default: unknown)
  --dry-run              Plan only: inspect and print the decision without KV writes
  --plan-token <token>   Render/publish token emitted by plan; refuses a different plan
  -h, --help             Show this help`;

export interface SafetyMapKvAdapter {
  list(prefix: string): Promise<string[]>;
  get(key: string, options?: { text?: boolean }): Promise<Buffer>;
  put(key: string, path: string): Promise<void>;
}

interface SafetyMapManifest {
  date: string;
  asOfSec: unknown;
  renderedAtSec: unknown;
  edition: unknown;
  methodologyVersion: unknown;
  publicationStatus: unknown;
  updatedAt: unknown;
  publicationHealth: unknown;
  counts: Record<string, unknown>;
  mapSummary?: unknown;
  bytes: { png: number; alt: number; webp: number; webpMobile?: number };
}

export type SafetyMapPlanMode = "force" | "ensure";

export interface SafetyMapPublishState {
  phase: "planned" | "rendered" | "published";
  eventName: string;
  mode: SafetyMapPlanMode;
  plannedAtSec: number;
  planToken?: string;
  alreadyPublished: boolean;
  hadManifest: boolean;
  priorManifest?: Record<string, unknown>;
  manifest?: SafetyMapManifest;
  manifestPath?: string;
  renderSeconds?: number;
}

export interface PublicationIo {
  stdout: { write(text: string): unknown };
  warning: (title: string, message: string) => void;
  writeOutput: (name: string, value: string | number | boolean) => void;
}

const DEFAULT_IO: PublicationIo = {
  stdout: process.stdout,
  warning: (title, message) => process.stdout.write(`::warning title=${title}::${message}\n`),
  writeOutput: (name, value) => {
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  },
};

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function extractJson(raw: Buffer, opening: "[" | "{"): unknown {
  const text = raw.toString("utf8");
  const closing = opening === "[" ? "]" : "}";
  const start = text.indexOf(opening);
  const end = text.lastIndexOf(closing);
  if (start < 0 || end < start) throw new Error(`output did not contain a JSON ${opening === "[" ? "array" : "object"}`);
  return JSON.parse(text.slice(start, end + 1)) as unknown;
}

function requireObject(value: unknown, message: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}

export class WranglerSafetyMapKvAdapter implements SafetyMapKvAdapter {
  private readonly namespaceId: string;
  private readonly wranglerPath: string;

  constructor(namespaceId: string, wranglerPath = resolve("node_modules/.bin/wrangler")) {
    if (!namespaceId.trim()) throw new Error("KV_NAMESPACE_ID is required");
    this.namespaceId = namespaceId;
    this.wranglerPath = wranglerPath;
  }

  private async run(args: string[]): Promise<Buffer> {
    try {
      const { stdout } = await execFileAsync(this.wranglerPath, args, {
        encoding: "buffer",
        env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
        maxBuffer: 32 * 1024 * 1024,
      });
      return Buffer.from(stdout);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`wrangler ${args.slice(0, 4).join(" ")} failed: ${detail}`, { cause: error });
    }
  }

  async list(prefix: string): Promise<string[]> {
    const raw = await this.run(["kv", "key", "list", "--remote", `--namespace-id=${this.namespaceId}`, `--prefix=${prefix}`]);
    let parsed: unknown;
    try {
      parsed = extractJson(raw, "[");
    } catch (error) {
      throw new Error(`Unreadable KV listing for ${prefix}; refusing to guess what is live.`, { cause: error });
    }
    if (!Array.isArray(parsed)) throw new Error(`Unreadable KV listing for ${prefix}; expected an array.`);
    return parsed.flatMap((entry) => {
      const name = typeof entry === "object" && entry !== null ? (entry as { name?: unknown }).name : null;
      return typeof name === "string" ? [name] : [];
    });
  }

  get(key: string, options: { text?: boolean } = {}): Promise<Buffer> {
    return this.run([
      "kv", "key", "get", "--remote", `--namespace-id=${this.namespaceId}`,
      ...(options.text ? ["--text"] : []), key,
    ]);
  }

  async put(key: string, path: string): Promise<void> {
    await this.run(["kv", "key", "put", "--remote", `--namespace-id=${this.namespaceId}`, key, `--path=${path}`]);
  }
}

type PlanReader = Pick<SafetyMapKvAdapter, "list" | "get">;

// CI plans before npm ci. Keep the listing as the namespace probe: a
// missing value after a successful listing must never authorize a write.
export function createSafetyMapPlanReader(env: Readonly<Record<string, string | undefined>>, fetchImpl = fetch): PlanReader {
  const { CLOUDFLARE_ACCOUNT_ID: account, KV_NAMESPACE_ID: namespace } = env;
  const token = env.CLOUDFLARE_API_TOKEN?.trim();
  if (!account || !namespace || !token || !/^[a-f0-9]{32}$/i.test(account) || !/^[a-f0-9]{32}$/i.test(namespace)) {
    throw new Error("Safety Map planning requires a valid Cloudflare account, KV namespace and token.");
  }
  const base = `https://api.cloudflare.com/client/v4/accounts/${account}/storage/kv/namespaces/${namespace}`;
  async function read(path: string): Promise<unknown> {
    const response = await fetchImpl(base + path, {
      headers: { Authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Safety Map KV read failed (HTTP ${response.status}).`);
    }
    return response.json();
  }
  return {
    async list(prefix) {
      const page = requireObject(await read(`/keys?prefix=${encodeURIComponent(prefix)}`), "Unreadable KV listing");
      const info = requireObject(page.result_info, "Missing KV listing metadata");
      if (page.success !== true || !Array.isArray(page.result) || info.cursor || (info.count != null && info.count !== page.result.length)) {
        throw new Error("Incomplete or unreadable KV listing");
      }
      return page.result.map((item: unknown) => {
        const { name } = requireObject(item, "Invalid KV key");
        if (typeof name !== "string" || !name.startsWith(prefix)) throw new Error("Unexpected KV key");
        return name;
      });
    },
    async get(key) {
      const manifest = requireObject(await read(`/values/${encodeURIComponent(key)}`), "Invalid KV manifest");
      return Buffer.from(JSON.stringify(manifest));
    },
  };
}

function readState(path: string): SafetyMapPublishState {
  return requireObject(JSON.parse(readFileSync(path, "utf8")), `Invalid publication state at ${path}`) as unknown as SafetyMapPublishState;
}

function writeState(path: string, state: SafetyMapPublishState): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function utcDate(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

function parseManifest(raw: Buffer): Record<string, unknown> {
  try {
    return requireObject(extractJson(raw, "{"), "manifest is not a JSON object");
  } catch (error) {
    throw new Error(`${MANIFEST_KEY} exists but did not read back as JSON. Refusing to publish over an unknown state.`, { cause: error });
  }
}

export async function planSafetyMapPublication({
  adapter,
  dryRun = false,
  eventName,
  mode,
  io = DEFAULT_IO,
  nowSec = Math.floor(Date.now() / 1000),
  statePath,
}: {
  adapter: PlanReader;
  dryRun?: boolean;
  eventName: string;
  mode: SafetyMapPlanMode;
  io?: PublicationIo;
  nowSec?: number;
  statePath: string;
}): Promise<SafetyMapPublishState> {
  const manifestNames = await adapter.list(MANIFEST_KEY);
  const hadManifest = manifestNames.includes(MANIFEST_KEY);
  const priorManifest = hadManifest ? parseManifest(await adapter.get(MANIFEST_KEY, { text: true })) : undefined;

  const today = utcDate(nowSec);
  const ageSec = nowSec - Number(priorManifest?.asOfSec);
  // `ensure` never re-renders a date that is already live: its dated PNG is the
  // URL the digest has embedded and CDNs cache as immutable. Only `force`
  // supersedes a same-day poster.
  const alreadyPublished = mode === "ensure" && priorManifest?.date === today;
  const planToken = buildPlanToken({
    alreadyPublished,
    eventName,
    mode,
    hadManifest,
    nowSec,
    priorManifest,
  });
  const state: SafetyMapPublishState = {
    phase: "planned",
    eventName,
    mode,
    plannedAtSec: nowSec,
    planToken,
    alreadyPublished,
    hadManifest,
    ...(priorManifest ? { priorManifest } : {}),
  };

  if (!hadManifest) io.stdout.write(`No existing ${MANIFEST_KEY} — treating this as the first publication.\n`);
  io.stdout.write(alreadyPublished
    ? `Manifest for ${today} is already live (data ${Math.round(ageSec / 60)}m old) — ensure mode skips the re-render.\n`
    : `Proceeding: manifest date=${priorManifest?.date ?? "none"}, today=${today}, event=${eventName}, mode=${mode}, data age=${Math.round(ageSec / 60)}m.\n`);

  if (!dryRun) writeState(statePath, state);
  io.writeOutput("already_published", alreadyPublished);
  io.writeOutput("should_render", !alreadyPublished);
  io.writeOutput("has_manifest", hadManifest);
  io.writeOutput("plan_token", planToken);
  return state;
}

function buildPlanToken({
  alreadyPublished,
  eventName,
  mode,
  hadManifest,
  nowSec,
  priorManifest,
}: {
  alreadyPublished: boolean;
  eventName: string;
  mode: SafetyMapPlanMode;
  hadManifest: boolean;
  nowSec: number;
  priorManifest?: Record<string, unknown>;
}): string {
  return sha256(Buffer.from(JSON.stringify({
    version: 2,
    eventName,
    mode,
    plannedAtSec: nowSec,
    alreadyPublished,
    hadManifest,
    priorManifest: priorManifest ?? null,
  }), "utf8"));
}

function assertPlanToken(state: SafetyMapPublishState, expectedPlanToken?: string): void {
  if (expectedPlanToken === undefined) return;
  const computedPlanToken = buildPlanToken({
    alreadyPublished: state.alreadyPublished,
    eventName: state.eventName,
    mode: state.mode,
    hadManifest: state.hadManifest,
    nowSec: state.plannedAtSec,
    priorManifest: state.priorManifest,
  });
  if (!state.planToken || state.planToken !== expectedPlanToken || state.planToken !== computedPlanToken) {
    throw new Error("Publication state does not match the supplied plan token; refusing to continue.");
  }
}

function buildManifest(outDir: string): { manifest: SafetyMapManifest; manifestPath: string } {
  const png = join(outDir, "latest.png");
  const alt = join(outDir, "latest.alt.json");
  const renderManifest = join(outDir, "latest.manifest.json");
  const meta = requireObject(JSON.parse(readFileSync(renderManifest, "utf8")), "latest.manifest.json must be an object");
  const required = ["date", "asOfSec", "renderedAtSec", "edition", "counts"];
  const absent = required.filter((key) => meta[key] === undefined || meta[key] === null);
  if (absent.length > 0) throw new Error(`latest.manifest.json is missing ${absent.join(", ")}. The generator output contract changed.`);
  if (meta.edition !== "daily") throw new Error(`Rendered edition is "${meta.edition}", expected "daily".`);
  if (typeof meta.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(meta.date)) throw new Error(`Bad archive date: "${meta.date}" is not YYYY-MM-DD.`);
  const runDate = utcDate(Number(meta.renderedAtSec));
  if (meta.date !== runDate) throw new Error(`Archive date is not the run date: render manifest says ${meta.date}, renderedAtSec resolves to ${runDate} UTC.`);
  const manifest: SafetyMapManifest = {
    date: meta.date,
    asOfSec: meta.asOfSec,
    renderedAtSec: meta.renderedAtSec,
    edition: meta.edition,
    methodologyVersion: meta.methodologyVersion ?? null,
    publicationStatus: meta.publicationStatus ?? null,
    updatedAt: meta.updatedAt ?? null,
    publicationHealth: meta.publicationHealth ?? null,
    counts: requireObject(meta.counts, "latest.manifest.json counts must be an object"),
    ...(meta.mapSummary === undefined ? {} : { mapSummary: meta.mapSummary }),
    bytes: {
      png: statSync(png).size,
      alt: statSync(alt).size,
      webp: statSync(join(outDir, "latest.webp")).size,
      webpMobile: statSync(join(outDir, "latest-400.webp")).size,
    },
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  if (Buffer.byteLength(manifestText, "utf8") >= MAX_MANIFEST_BYTES) throw new Error(`KV manifest is ${Buffer.byteLength(manifestText, "utf8")} bytes; it must stay under ${MAX_MANIFEST_BYTES} bytes.`);
  const manifestPath = join(outDir, "kv-manifest.json");
  writeFileSync(manifestPath, manifestText, "utf8");
  return { manifest, manifestPath };
}

export async function renderSafetyMapPublication({
  commandRunner = runShellCommand,
  io = DEFAULT_IO,
  outDir,
  planToken,
  statePath,
}: {
  commandRunner?: CommandImplementation;
  io?: PublicationIo;
  outDir: string;
  planToken?: string;
  statePath: string;
}): Promise<SafetyMapPublishState> {
  const state = readState(statePath);
  assertPlanToken(state, planToken);
  if (state.alreadyPublished) return state;
  const started = Date.now();
  const command = `npm run build:safety-score-map -- --out ${shellQuote(join(outDir, "latest.png"))}`;
  const result = await commandRunner(command, {}, {});
  const status = typeof result === "number" ? result : result.status;
  if (status !== 0) {
    writeState(statePath, state);
    throw new Error(`Safety Map render failed with status ${status}`);
  }
  // The site teasers are derivatives of this exact render, never a separate
  // data fetch or a checked-in snapshot with a different publication clock.
  const { default: sharp } = await import("sharp");
  const latestPngPath = join(outDir, "latest.png");
  await sharp(latestPngPath)
    .resize(800, 450)
    .webp({ quality: 78, effort: 6 })
    .toFile(join(outDir, "latest.webp"));
  await sharp(latestPngPath)
    .resize(SAFETY_MAP_TEASER_MOBILE_WIDTH, SAFETY_MAP_TEASER_MOBILE_HEIGHT)
    .webp({ quality: 74, effort: 6 })
    .toFile(join(outDir, "latest-400.webp"));
  const { manifest, manifestPath } = buildManifest(outDir);
  Object.assign(state, { phase: "rendered", manifest, manifestPath, renderSeconds: Math.floor((Date.now() - started) / 1000) });
  writeState(statePath, state);
  io.writeOutput("date", manifest.date);
  return state;
}

export function safetyMapPublicationEntries(state: SafetyMapPublishState, outDir: string): Array<{ key: string; path: string; verify?: true }> {
  if (!state.manifest || !state.manifestPath) throw new Error("Publication state has no rendered manifest");
  return [
    { key: SAFETY_MAP_ALT_KEY, path: join(outDir, "latest.alt.json") },
    { key: safetyMapArchiveKey(state.manifest.date), path: join(outDir, "latest.png"), verify: true },
    { key: SAFETY_MAP_LATEST_KEY, path: join(outDir, "latest.png") },
    { key: SAFETY_MAP_TEASER_KEY, path: join(outDir, "latest.webp") },
    { key: SAFETY_MAP_TEASER_MOBILE_KEY, path: join(outDir, "latest-400.webp") },
    { key: MANIFEST_KEY, path: state.manifestPath },
  ];
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function publishSafetyMapPublication({
  adapter,
  io = DEFAULT_IO,
  outDir,
  planToken,
  statePath,
}: {
  adapter: SafetyMapKvAdapter;
  io?: PublicationIo;
  outDir: string;
  planToken?: string;
  statePath: string;
}): Promise<SafetyMapPublishState> {
  const state = readState(statePath);
  assertPlanToken(state, planToken);
  if (state.alreadyPublished) return state;
  if (!state.manifest) throw new Error("Publication state has not completed the render phase");
  if (state.hadManifest) {
    const priorAt = Number(state.priorManifest?.renderedAtSec ?? state.priorManifest?.asOfSec ?? 0);
    if (!Number.isFinite(priorAt)) throw new Error("The live manifest has no comparable timestamp. Refusing to publish over it.");
    if (priorAt > Number(state.manifest.renderedAtSec)) {
      throw new Error(`Backwards publish refused: live render ${priorAt} (${new Date(priorAt * 1000).toISOString()}) is later than this run at ${state.manifest.renderedAtSec}. Nothing was published.`);
    }
    io.stdout.write(`Ordering OK: live=${priorAt} < this run=${state.manifest.renderedAtSec}\n`);
  }
  const entries = safetyMapPublicationEntries(state, outDir);
  for (const entry of entries) {
    await adapter.put(entry.key, entry.path);
    if (entry.verify) {
      const expected = sha256(readFileSync(entry.path));
      const actual = sha256(await adapter.get(entry.key));
      if (actual !== expected) throw new Error(`${entry.key} failed SHA-256 readback comparison. The stable latest image remains untouched and the manifest was NOT written.`);
      io.stdout.write(`Readback OK: ${entry.key} = sha256:${actual}.\n`);
    }
  }
  state.phase = "published";
  writeState(statePath, state);
  return state;
}


export function buildSafetyMapSummary(state: SafetyMapPublishState | null, jobStatus: string): string {
  const manifest = state?.manifest;
  const value = (input: unknown) => input === undefined || input === null ? "—" : String(input);
  const lines = [
    `## Safety Map refresh — ${jobStatus}`, "", "| | |", "|---|---|",
    `| Archive date (UTC) | \`${value(manifest?.date)}\` |`,
    `| Data \`asOfSec\` | \`${value(manifest?.asOfSec)}\` |`,
    `| Safety Score source | \`${value(manifest?.publicationStatus)}\` |`,
    `| Render started | \`${value(manifest?.renderedAtSec)}\` |`,
    `| Render wall-clock | ${value(state?.renderSeconds)}s |`,
    `| Graded coins | ${value(manifest?.counts.graded)} |`,
    `| Not rated | ${value(manifest?.counts.notRated)} |`,
    `| PNG | ${value(manifest?.bytes.png)} bytes |`,
    `| WebP teaser (800×450) | ${value(manifest?.bytes.webp)} bytes |`,
    `| WebP mobile teaser (${SAFETY_MAP_TEASER_MOBILE_WIDTH}×${SAFETY_MAP_TEASER_MOBILE_HEIGHT}) | ${value(manifest?.bytes.webpMobile)} bytes |`,
    `| Alt text | ${value(manifest?.bytes.alt)} bytes |`,
    `| Prior manifest existed | ${value(state?.hadManifest ?? "unknown")} |`, "",
  ];
  if (state?.alreadyPublished) {
    lines.push("### Skipped — today is already published", "", "The live `safety-map:latest.json` already carries today's date, so this", `\`${state.mode}\`-mode run exited without rendering or writing; only a \`force\` dispatch supersedes a same-day map.`);
  } else if (jobStatus === "success" && state?.phase === "published" && manifest) {
    lines.push("### Published keys", "", ...safetyMapPublicationEntries(state, dirname(state.manifestPath ?? "")).map(({ key }) => `- \`${key}\`${key === MANIFEST_KEY ? " — manifest, written last" : key === safetyMapArchiveKey(manifest.date) ? " — the URL the digest embeds" : ""}`));
  } else {
    lines.push("### Publication incomplete or unverified", "", "This run did not confirm a complete publication. Live keys may have changed,", "including dated images referenced by the previous manifest. The manifest may", "also have been written before a failed acknowledgement or local state save.", "", "Inspect the publish logs and live KV to verify the served key set.", "", "The digest is not blocked by this miss; it may carry forward a recent dated map", "within its bounded continuity window and labels the date it depicts.");
  }
  return `${lines.join("\n")}\n`;
}

function defaultAdapter(): SafetyMapKvAdapter {
  return new WranglerSafetyMapKvAdapter(process.env.KV_NAMESPACE_ID ?? "");
}

export async function runSafetyMapPublicationCli(argv: readonly string[], io: PublicationIo = DEFAULT_IO): Promise<void> {
  const { positionals, values } = parseStrictCliArgs(argv, {
    allowPositionals: true,
    options: {
      state: { type: "string" },
      "out-dir": { type: "string" },
      "event-name": { type: "string" },
      "job-status": { type: "string" },
      "dry-run": { type: "boolean" },
      "plan-token": { type: "string" },
      mode: { type: "string" },
    },
  });
  if (writeCliHelpIfRequested(values, USAGE, io.stdout)) return;
  assertCliUsage(positionals.length === 1, "exactly one phase is required");
  const phase = positionals[0];
  assertCliUsage(["plan", "render", "publish", "summary"].includes(phase), `unknown phase: ${phase}`);
  assertCliUsage(values["dry-run"] !== true || phase === "plan", "--dry-run is only valid with plan");
  const outDir = resolve(typeof values["out-dir"] === "string" ? values["out-dir"] : "agents/safety-score-map/ci");
  const statePath = resolve(typeof values.state === "string" ? values.state : join(outDir, "publish-state.json"));
  const planToken = typeof values["plan-token"] === "string" ? values["plan-token"] : undefined;
  if (phase === "plan") {
    const mode = values.mode;
    assertCliUsage(mode === "force" || mode === "ensure", "plan requires --mode=force or --mode=ensure");
    const adapter = process.env.GITHUB_ACTIONS === "true" ? createSafetyMapPlanReader(process.env) : defaultAdapter();
    await planSafetyMapPublication({ adapter, dryRun: values["dry-run"] === true, eventName: typeof values["event-name"] === "string" ? values["event-name"] : process.env.GITHUB_EVENT_NAME ?? "workflow_dispatch", mode, io, statePath });
  } else if (phase === "render") {
    await renderSafetyMapPublication({ io, outDir, planToken, statePath });
  } else if (phase === "publish") {
    await publishSafetyMapPublication({ adapter: defaultAdapter(), io, outDir, planToken, statePath });
  } else {
    const state = existsSync(statePath) ? readState(statePath) : null;
    const summary = buildSafetyMapSummary(state, typeof values["job-status"] === "string" ? values["job-status"] : "unknown");
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    else io.stdout.write(summary);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runCliEntrypoint(() => runSafetyMapPublicationCli(process.argv.slice(2)), { label: "publish-safety-score-map", usage: USAGE });
}
