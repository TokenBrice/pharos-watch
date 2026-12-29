import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { describe, expect, it, afterEach, beforeEach, vi } from "vitest";
import { checkWorkerWranglerConfig, evaluateWorkerWranglerConfig as evalCfg } from "../ci/check-worker-wrangler-config";
import {
  checkHeavyReachability,
  checkSourceMapSizes,
  checkWorkerMethodologyIsolation,
  checkWorkerPackage,
  WORKER_SOURCE_MAP_GZIP_BUDGET_BYTES,
  WORKER_UPLOAD_GZIP_BUDGET_BYTES,
} from "../ci/check-worker-package";
import {
  collectRuntimeEnvReads, collectSourceEnvKeys, findEnvExamplePolicyErrors, findUndeclaredRuntimeEnvKeys,
  findWranglerBindingContractErrors, getWorkerEnvBindings, parseWranglerWorkerConfigBindings,
} from "../ci/check-env-contract";
import { withTempRepo } from "./helpers/test-state";

const HEAVY_CONFIG = readFileSync("worker/wrangler.heavy.toml", "utf8");
const evalHeavy = (toml: string) => evalCfg(toml, { workerRole: "heavy" });
const budgets = {
  SITE_SESSION_RATE_LIMIT: 90, SITE_SOURCE_RATE_LIMIT: 600, KEY_PICKUP_RATE_LIMIT: 10,
  DONOR_KEY_CLAIM_RATE_LIMIT: 10, SAFETY_GRADES_RATE_LIMIT: 60, FEEDBACK_PREAUTH_RATE_LIMIT: 20,
  API_KEY_LOOKUP_RATE_LIMIT: 300, OG_IMAGE_RATE_LIMIT: 120,
};
const VALID_CONFIG = `
name = "stablecoin-api"
main = "src/index.ts"
compatibility_date = "2026-04-18"
compatibility_flags = ["nodejs_compat", "global_fetch_strictly_public"]
workers_dev = false
preview_urls = false
minify = true
keep_names = true
upload_source_maps = true
routes = [
  { pattern = "api.pharos.watch", custom_domain = true },
  { pattern = "site-api.pharos.watch", custom_domain = true },
  { pattern = "ops-api.pharos.watch", custom_domain = true }
]
[version_metadata]
binding = "CF_VERSION_METADATA"
[[d1_databases]]
binding = "DB"
database_id = "8f3f54ca-e035-4cdf-9ec5-a4fbbe48b27a"
[[r2_buckets]]
binding = "PUBLIC_SNAPSHOT_ARCHIVE"
bucket_name = "pharos-public-snapshot-archive"
[[services]]
binding = "HEAVY_EXECUTOR"
service = "stablecoin-heavy"
[[queues.producers]]
binding = "RESERVE_CONTINUATION_QUEUE"
queue = "pharos-reserve-continuation"
[[queues.consumers]]
queue = "pharos-reserve-continuation"
max_batch_size = 1
max_batch_timeout = 0
max_concurrency = 1
max_retries = 3
retry_delay = 60
dead_letter_queue = "pharos-reserve-continuation-dlq"
[limits]
cpu_ms = 300000
[observability]
enabled = true
head_sampling_rate = 0.1
[observability.logs]
enabled = true
invocation_logs = true
[vars]
ADDRESS_PRICE_PROVIDERS_ENABLED = "coingecko-onchain-address"
PROJECT_TAPE_PLACED_EXECUTOR = "on"
WORKER_RESERVE_QUEUE_MODE = "on"
WORKER_SLOT_CATCH_UP_MODE = "on"
${Object.entries(budgets).map(([name, limit], i) => `[[ratelimits]]
name = "${name}"
namespace_id = "${2026111502 + i}"
[ratelimits.simple]
limit = ${limit}
period = 60`).join("\n")}
[[rules]]
type = "Data"
globs = ["**/*.ttf"]
fallthrough = true
[[rules]]
type = "CompiledWasm"
globs = ["**/*.wasm"]
fallthrough = true
`;

describe("check-worker-wrangler-config", () => {
  it.each(Object.keys(budgets))("guards %s budgets and namespace isolation", (name) => {
    const block = [...VALID_CONFIG.matchAll(/\[\[ratelimits\]\]\nname = "([^"]+)"[\s\S]*?(?=\n\[\[|$)/g)].find((m) => m[1] === name)![0];
    for (const mut of [
      "", `${block}\n${block}`, block.replace(/limit = \d+/, "limit = 1"), block.replace("period = 60", "period = 10"),
      block.replace(/namespace_id = "\d+"/, 'namespace_id = ""'),
      block.replace(/namespace_id = "\d+"/, `namespace_id = "${name === "SITE_SESSION_RATE_LIMIT" ? "2026111503" : "2026111502"}"`),
    ]) expect(evalCfg(VALID_CONFIG.replace(block, mut)).issues.some((i) => i.includes(name))).toBe(true);
  });

  it.each(["public", "heavy"] as const)("rejects enabled or omitted previews and workers.dev on %s", (workerRole) => {
    const toml = workerRole === "public" ? VALID_CONFIG : HEAVY_CONFIG;
    for (const key of ["preview_urls", "workers_dev"]) {
      for (const rep of [`${key} = true`, ""]) expect(evalCfg(toml.replace(`${key} = false`, rep), { workerRole }).issues).toContain(`${workerRole} [root].${key} must be false.`);
    }
  });

  it("bounds public Queue consumption and permits mode-only rollback", () => {
    for (const key of ["WORKER_RESERVE_QUEUE_MODE", "WORKER_SLOT_CATCH_UP_MODE"]) {
      expect(evalCfg(VALID_CONFIG.replace(`${key} = "on"`, `${key} = "off"`)).failed).toBe(false);
    }
    const queueMuts: [string, string][] = [["max_batch_size = 1", "max_batch_size = 2"], ["max_batch_timeout = 0", "max_batch_timeout = 1"], ["max_concurrency = 1", "max_concurrency = 2"], ["max_retries = 3", "max_retries = 100"], ["retry_delay = 60", "retry_delay = 0"]];
    for (const [b, a] of [...queueMuts, ['WORKER_RESERVE_QUEUE_MODE = "on"', 'WORKER_RESERVE_QUEUE_MODE = "maybe"'], ['WORKER_SLOT_CATCH_UP_MODE = "on"', 'WORKER_SLOT_CATCH_UP_MODE = "maybe"'], ['binding = "RESERVE_CONTINUATION_QUEUE"', 'binding = "OTHER"'], ['dead_letter_queue = "pharos-reserve-continuation-dlq"', 'dead_letter_queue = "other"']]) {
      expect(evalCfg(VALID_CONFIG.replace(b, a)).failed).toBe(true);
    }
    expect(evalCfg(VALID_CONFIG.replace("[vars]", '[vars]\nWORKER_V9_QUEUE_MODE = "off"')).failed).toBe(true);
    const v9Mode = HEAVY_CONFIG.match(/WORKER_V9_QUEUE_MODE = "(?:on|off)"/)?.[0] ?? "missing WORKER_V9_QUEUE_MODE";
    for (const mode of ["on", "off"]) expect(evalHeavy(HEAVY_CONFIG.replace(v9Mode, `WORKER_V9_QUEUE_MODE = "${mode}"`)).failed).toBe(false);
    for (const [b, a] of [...queueMuts, [v9Mode, 'WORKER_V9_QUEUE_MODE = "maybe"'], ['binding = "V9_CONTINUATION_QUEUE"', 'binding = "OTHER"'], ['dead_letter_queue = "pharos-v9-continuation-dlq"', 'dead_letter_queue = "other"']]) {
      expect(evalHeavy(HEAVY_CONFIG.replace(b, a)).failed).toBe(true);
    }
    expect(evalHeavy(`${HEAVY_CONFIG}\n[[queues.consumers]]\nqueue = "other"\n`).failed).toBe(true);
  });

  it("validates the private heavy configuration with fetch-only placement", () => {
    expect(evalHeavy(HEAVY_CONFIG)).toEqual({ failed: false, issues: [] });
    for (const mut of [
      HEAVY_CONFIG.replace("workers_dev = false", "workers_dev = true"), HEAVY_CONFIG.replace("preview_urls = false", "preview_urls = true"),
      HEAVY_CONFIG.replace('name = "stablecoin-heavy"', 'name = "stablecoin-api"'), HEAVY_CONFIG.replace('main = "src/index.heavy.ts"', 'main = "src/index.ts"'),
      HEAVY_CONFIG.replace("upload_source_maps = true", "upload_source_maps = false"), HEAVY_CONFIG.replace(/^upload_source_maps = true\n/m, ""),
      HEAVY_CONFIG.replace("[alias]", "routes = []\n[alias]"), `${HEAVY_CONFIG}\n[[ratelimits]]\nname = "HTTP"\n`,
      HEAVY_CONFIG.replace('binding = "SAFETY_CAPTURE_ARCHIVE"', 'binding = "WRONG_ARCHIVE"'), HEAVY_CONFIG.replace('bucket_name = "pharos-measurements"', 'bucket_name = "wrong-bucket"'),
      `${HEAVY_CONFIG}\n[vars]\nWORKER_V9_WORKFLOW_MODE = "shadow"\n`, `${HEAVY_CONFIG}\n[vars]\nWORKER_V9_WORKFLOW_MODE = "off"\n`,
      HEAVY_CONFIG.replace('region = "aws:eu-central-1"', 'region = "aws:us-east-1"'), HEAVY_CONFIG.replace("[placement]", '[placement]\nmode = "smart"'),
      `${HEAVY_CONFIG}\n[[services]]\nbinding = "HEAVY_EXECUTOR"\nservice = "stablecoin-heavy"\n`,
    ]) expect(evalHeavy(mut).failed).toBe(true);
  });

  it.each(["public", "heavy"] as const)("rejects retired Workflow bindings on %s", (workerRole) => {
    const toml = workerRole === "public" ? VALID_CONFIG : HEAVY_CONFIG;
    expect(evalCfg(`${toml}\n[[workflows]]\nname = "safety-score-v9-publication"\nbinding = "SAFETY_SCORE_V9_WORKFLOW"\nclass_name = "SafetyScoreV9PublicationWorkflow"\n`, { workerRole }).issues)
      .toContain(`${workerRole} must not declare retired Workflow bindings.`);
  });

  it("rejects accepted-capture bucket ownership on public", () => {
    expect(evalCfg(`${VALID_CONFIG}\n[[r2_buckets]]\nbinding = "SAFETY_CAPTURE_ARCHIVE"\nbucket_name = "pharos-measurements"\n`).issues)
      .toContain("Public must not own the accepted Safety capture archive bucket binding.");
    expect(evalHeavy(`${HEAVY_CONFIG}\n[[r2_buckets]]\nbinding = "PUBLIC_SNAPSHOT_ARCHIVE"\nbucket_name = "x"\n`).failed).toBe(true);
  });

  it("rejects the retired Workflow mode on public", () => {
    expect(evalCfg(VALID_CONFIG.replace("[vars]", '[vars]\nWORKER_V9_WORKFLOW_MODE = "shadow"')).issues)
      .toContain("public must not declare retired WORKER_V9_WORKFLOW_MODE.");
  });

  it.each([
    ["compatibility_date", /^compatibility_date\s*=.*$/m, 'compatibility_date = "2026-10-08"'],
    ["compatibility_flags", /^compatibility_flags\s*=.*$/m, 'compatibility_flags = ["nodejs_compat"]'],
    ["minify", /^minify\s*=.*$/m, "minify = false"],
    ["keep_names", /^keep_names\s*=.*$/m, "keep_names = false"],
    ["upload_source_maps", /^upload_source_maps\s*=.*$/m, "upload_source_maps = false"],
  ])("rejects paired runtime drift in %s without reading documentation", (key, pattern, replacement) => {
    const dir = mkdtempSync(join(tmpdir(), "pharos-paired-date-test-"));
    try {
      const publicPath = join(dir, "public.toml"), heavyPath = join(dir, "heavy.toml");
      writeFileSync(publicPath, readFileSync("worker/wrangler.toml", "utf8"));
      writeFileSync(heavyPath, HEAVY_CONFIG.replace(pattern, replacement));
      const report = checkWorkerWranglerConfig(publicPath, heavyPath);
      expect(report.failed).toBe(true);
      expect(report.issues.some((i) => i.includes("Paired runtime configuration differs") && i.includes(key))).toBe(true);
      if (key === "upload_source_maps") expect(report.issues).toContain("heavy [root].upload_source_maps must be true.");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.each(["public", "heavy"] as const)("requires private source maps on %s", (workerRole) => {
    const toml = workerRole === "public" ? VALID_CONFIG : HEAVY_CONFIG;
    expect(evalCfg(toml, { workerRole })).toEqual({ failed: false, issues: [] });
    for (const mut of [toml.replace("upload_source_maps = true", "upload_source_maps = false"), toml.replace(/^upload_source_maps = true\n/m, "")]) {
      expect(evalCfg(mut, { workerRole }).issues).toContain(`${workerRole} [root].upload_source_maps must be true.`);
    }
  });

  it("keeps the lossless catalog alias heavy-only", () => {
    expect(evalCfg(`${VALID_CONFIG}\n[alias]\n"#pharos-full-catalog" = "x"\n`).issues).toContain("Public Worker must not alias #pharos-full-catalog.");
    expect(evalHeavy(VALID_CONFIG).issues).toContain("Heavy Worker full catalog alias must resolve to ./src/lib/full-stablecoin-catalog.ts.");
  });

  it("accepts root-owned custom domains and fallthrough asset rules", () => {
    expect(evalCfg(VALID_CONFIG)).toEqual({ failed: false, issues: [] });
  });

  it.each(["public", "heavy"] as const)("requires the asset glob-to-type mapping on %s", (workerRole) => {
    const toml = workerRole === "public" ? VALID_CONFIG : HEAVY_CONFIG;
    for (const mut of [
      toml.replaceAll("**/*.ttf", "**/*.swap").replaceAll("**/*.wasm", "**/*.ttf").replaceAll("**/*.swap", "**/*.wasm"),
      toml.replace('globs = ["**/*.ttf"]', ""), toml.replace('globs = ["**/*.wasm"]', ""),
      toml.replace('globs = ["**/*.ttf"]', "globs = []"), toml.replace('globs = ["**/*.wasm"]', 'globs = ["**/*.wasm", "**/*.ttf"]'),
    ]) {
      const report = evalCfg(mut, { workerRole });
      expect([report.failed, report.issues.some((i) => i.includes("must set globs"))]).toEqual([true, true]);
    }
    expect(evalCfg(toml.replace('globs = ["**/*.ttf"]', "globs = [\n'**/*.ttf',\n]"), { workerRole })).toEqual({ failed: false, issues: [] });
  });

  it("requires the packed catalog Text module on heavy and forbids it on public", () => {
    expect(evalHeavy(HEAVY_CONFIG.replace('globs = ["**/coins.worker-full.generated.json"]', 'globs = ["**/*.json"]')).failed).toBe(true);
    expect(evalHeavy(HEAVY_CONFIG.replace('type = "Text"', 'type = "Data"')).failed).toBe(true);
    expect(evalCfg(`${VALID_CONFIG}[[rules]]\ntype = "Text"\nglobs = ["**/coins.worker-full.generated.json"]\nfallthrough = true\n`).issues)
      .toContain("public asset rules must be exactly CompiledWasm, Data; found CompiledWasm, Data, Text.");
  });

  it("accepts the project-tape rollback flag without removing the binding", () => {
    expect(evalCfg(VALID_CONFIG.replace('PROJECT_TAPE_PLACED_EXECUTOR = "on"', 'PROJECT_TAPE_PLACED_EXECUTOR = "off"'))).toEqual({ failed: false, issues: [] });
  });

  it("rejects missing, misdirected or RPC executor bindings and invalid flags", () => {
    for (const mut of [
      VALID_CONFIG.replace('binding = "HEAVY_EXECUTOR"', 'binding = "OTHER"'),
      VALID_CONFIG.replace('service = "stablecoin-heavy"', 'service = "stablecoin-api"'),
      VALID_CONFIG.replace('service = "stablecoin-heavy"', 'service = "stablecoin-heavy"\nentrypoint = "Executor"'),
      VALID_CONFIG.replace('PROJECT_TAPE_PLACED_EXECUTOR = "on"', 'PROJECT_TAPE_PLACED_EXECUTOR = "maybe"'),
      `${VALID_CONFIG}\n[placement]\nregion = "aws:eu-central-1"\n`,
    ]) expect(evalCfg(mut).failed).toBe(true);
  });

  it("rejects routes nested under an asset rule and missing fallthrough", () => {
    const report = evalCfg(`[[rules]]\ntype = "Data"\nglobs = ["**/*.ttf"]\n[[rules]]\ntype = "CompiledWasm"\nglobs = ["**/*.wasm"]\nroutes = [{ pattern = "api.pharos.watch", custom_domain = true }]\n`);
    expect(report.failed).toBe(true);
    expect(report.issues).toEqual(expect.arrayContaining([
      "Expected exactly one root routes assignment before any table; found 0.",
      "routes is owned by [rules] instead of the Wrangler root.",
      "[[rules]] entry Data must set fallthrough = true.",
      "[[rules]] entry CompiledWasm must set fallthrough = true.",
    ]));
  });

  it("rejects missing, extra, or non-custom production domains", () => {
    const report = evalCfg(VALID_CONFIG.replace('{ pattern = "ops-api.pharos.watch", custom_domain = true }', '{ pattern = "preview.pharos.watch", custom_domain = false }'));
    expect(report.failed).toBe(true);
    expect(report.issues).toContain("Route preview.pharos.watch must set custom_domain = true.");
    expect(report.issues.some((i) => i.startsWith("Root custom domains must be exactly"))).toBe(true);
  });

  it("rejects route entries that only appear in TOML comments", () => {
    const report = evalCfg(`routes = [\n  # { pattern = "api.pharos.watch", custom_domain = true },\n  # { pattern = "site-api.pharos.watch", custom_domain = true },\n  # { pattern = "ops-api.pharos.watch", custom_domain = true }\n]\n[[rules]]\ntype = "Data"\nglobs = ["**/*.ttf"]\nfallthrough = true\n[[rules]]\ntype = "CompiledWasm"\nglobs = ["**/*.wasm"]\nfallthrough = true\n`);
    expect(report.failed).toBe(true);
    expect(report.issues).toContain("Root custom domains must be exactly api.pharos.watch, ops-api.pharos.watch, site-api.pharos.watch; found none.");
  });

  it("rejects re-enabling the heavier address-price providers in production", () => {
    const report = evalCfg(VALID_CONFIG.replace('ADDRESS_PRICE_PROVIDERS_ENABLED = "coingecko-onchain-address"', 'ADDRESS_PRICE_PROVIDERS_ENABLED = "dexpaprika-address"'));
    expect(report.failed).toBe(true);
    expect(report.issues).toContain('Production address-price providers must be exactly ADDRESS_PRICE_PROVIDERS_ENABLED="coingecko-onchain-address"; found dexpaprika-address.');
  });
});

describe("check-worker-package", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "worker-package-")); vi.spyOn(process, "cwd").mockReturnValue(root); });
  afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });
  const emit = (args: string[], source = 'export const text = "\\u20ac";') => {
    const dir = args.at(-1)!;
    mkdirSync(join(dir, "chunks"), { recursive: true });
    writeFileSync(join(dir, "chunks", "worker.js"), source);
    writeFileSync(join(dir, "worker.js.map"), JSON.stringify({ version: 3, sources: ["../../src/index.heavy.ts", "../../src/handlers/scheduled.ts"], sourcesContent: ["\u20ac"] }));
    return { status: 0 };
  };

  it("packages both configs into distinct directories", () => {
    const run = vi.fn((_c: string, args: string[]) => emit(args));
    expect(checkWorkerPackage({ run })).toEqual({ status: 0 });
    expect(run).toHaveBeenCalledTimes(2);
    const [pubArgs, heavyArgs] = [run.mock.calls[0]?.[1], run.mock.calls[1]?.[1]];
    expect(pubArgs).toEqual(expect.arrayContaining(["--config", "wrangler.toml", "--dry-run"]));
    expect(heavyArgs).toEqual(expect.arrayContaining(["--config", "wrangler.heavy.toml", "--dry-run"]));
    expect(pubArgs?.at(-1)).not.toBe(heavyArgs?.at(-1));
  });

  it.each([0, 1])("fails when bundle %s fails", (failedIndex) => {
    let invocation = 0;
    const run = vi.fn((_c: string, args: string[]) => invocation++ === failedIndex ? { status: 7 } : emit(args));
    expect(checkWorkerPackage({ run })).toEqual({ status: 7 });
    expect(run).toHaveBeenCalledTimes(failedIndex + 1);
  });

  it("fails closed on spawn errors or signal termination", () => {
    expect(checkWorkerPackage({ run: () => ({ error: new Error("spawn failed"), status: null }) })).toEqual({ status: 1 });
    expect(checkWorkerPackage({ run: () => ({ status: null }) })).toEqual({ status: 1 });
  });

  it("fails closed when the Pages artifact would publish source maps", () => {
    const run = vi.fn(), error = vi.spyOn(console, "error").mockImplementation(() => {});
    mkdirSync(join(root, "out", "_next", "static", "chunks"), { recursive: true });
    writeFileSync(join(root, "out", "_next", "static", "chunks", "page.js.map"), "{}");
    expect(checkWorkerPackage({ run })).toEqual({ status: 1 });
    expect(run).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("never emit source maps into Pages assets"));
  });

  it.each([["wrangler.toml", ".js.map"], ["wrangler.heavy.toml", ".js.map"], ["wrangler.heavy.toml", ".bin"]])("rejects an oversized nested %s %s output", (config, ext) => {
    const budget = ext === ".bin" ? WORKER_UPLOAD_GZIP_BUDGET_BYTES : WORKER_SOURCE_MAP_GZIP_BUDGET_BYTES;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const run = vi.fn((_c: string, args: string[]) => {
      const res = emit(args);
      if (args.includes(config)) writeFileSync(join(args.at(-1)!, "chunks", `oversized${ext}`), randomBytes(budget + 1));
      return res;
    });
    expect(checkWorkerPackage({ run })).toEqual({ status: 1 });
    expect(run).toHaveBeenCalledTimes(config === "wrangler.toml" ? 1 : 2);
    expect(error).toHaveBeenCalledWith(expect.stringContaining(`exceeds the ${budget}-byte gzip`));
  });

  it("reports every map's gzip bytes, not its uncompressed size", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    mkdirSync(join(root, "chunks"));
    writeFileSync(join(root, "worker.js.map"), "{}");
    writeFileSync(join(root, "chunks", "large.js.map"), " ".repeat(WORKER_SOURCE_MAP_GZIP_BUDGET_BYTES + 1));
    expect(checkSourceMapSizes(root)).toBe(true);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("worker.js.map: 22 gzip bytes (budget 13500000), headroom 13499978 bytes (100.00%)"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("large.js.map:"));
  });

  it.each([[0, "\u0100"], [0, "\u2019"], [1, "\u20ac"], [1, "\u2013"], [1, "\u2014"], [1, "\ud83d\ude00"]])("rejects non-Latin-1 script source in bundle %s (%s)", (failedIndex, ch) => {
    let invocation = 0;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const run = vi.fn((_c: string, args: string[]) => emit(args, invocation++ === failedIndex ? `export const text = "${ch}";` : undefined));
    expect(checkWorkerPackage({ run })).toEqual({ status: 1 });
    expect(run).toHaveBeenCalledTimes(Number(failedIndex) + 1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Use equivalent \\uXXXX escapes"));
    expect(error).toHaveBeenCalledWith(expect.stringContaining("docs/worker-infrastructure.md#module-initialization"));
  });

  it.each([
    "../../src/api/og.tsx", "./.././src/api/og.tsx", `${"./../".repeat(10_000)}src/api/og.tsx`,
    "../../worker/src/telegram/webhook/telegram-webhook.ts", "../../worker/src/telegram/mini-app/telegram-mini-app.ts",
    "../../worker/src/telegram/admin/admin-telegram-broadcast.ts", "../../worker/src/telegram/ops/telegram-pulse.ts",
    "../../worker/src/telegram/settings/setup.ts", "../../src/telegram/presentation/status.ts",
    "../../src/telegram/webhook/telegram-webhook.ts", "../../worker/src/telegram/commands/start.ts",
    "/repo/worker/src/telegram/mini-app/telegram-mini-app.ts", "../../worker/src/telegram/callbacks/confirm.ts",
    "/repo/worker/src/telegram/webhook/telegram-ingress-abuse.ts", "..\\..\\worker\\src\\telegram\\webhook\\telegram-webhook.ts",
    "/repo/worker/src/api/og.tsx", "../../worker/src/handlers/http/request-dispatch.ts", "../../worker/src/routes/public-routes.ts",
    "../../src/handlers/http/request-dispatch.ts", "../../src/routes/public-routes.ts", "../../src/handlers/scheduled/public-runners.ts",
    "../../worker/src/router.ts", "../../assets/fonts/Inter.ttf", "../../node_modules/@resvg/resvg-wasm/index.js",
    "../../node_modules/yoga-wasm-web/dist/yoga.wasm", "..\\..\\worker\\src\\api\\health.ts",
  ])("rejects heavy source reachability for %s", (source) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const run = vi.fn((_c: string, args: string[]) => {
      const res = emit(args);
      if (args.includes("wrangler.heavy.toml")) writeFileSync(join(args.at(-1)!, "worker.js.map"), JSON.stringify({ sources: [source] }));
      return res;
    });
    expect(checkWorkerPackage({ run })).toEqual({ status: 1 });
  });

  it.each([["worker.js.map", "../../src/lib/full-stablecoin-catalog.ts"], ["worker.js.map", "../../shared/lib/stablecoins/registry.ts"], ["a-coins.worker-full.generated.json", ""]])(
    "rejects public full-catalog reachability via %s %s", (file, source) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const run = vi.fn((_c: string, args: string[]) => {
        const res = emit(args);
        if (args.includes("wrangler.toml")) writeFileSync(join(args.at(-1)!, file), JSON.stringify({ sources: [source] }));
        return res;
      });
      expect(checkWorkerPackage({ run })).toEqual({ status: 1 });
    },
  );

  it.each([
    "../../shared/lib/api-endpoints/definitions.ts", "./.././shared/lib/api-endpoints/definitions.ts", "../../shared/lib/api-freshness.ts",
    "../../shared/lib/api-query-history.ts", "../../shared/lib/api-cache-profiles.ts", "../../worker/src/lib/api-response.ts",
    "../../src/lib/api-schema.ts", "../../src/lib/api-cache-read.ts", "../../src/lib/api-methodology.ts",
    "../../node_modules/zod/v4/core/api.js", "../../node_modules/example/src/api/helpers.js",
    "../../worker/src/telegram/delivery/telegram.ts", "../../worker/src/telegram/digest/digest-outbox.ts",
    "../../worker/src/telegram/digest/digest-message.ts", "../../worker/src/telegram/delivery/pending-capacity.ts",
    "../../worker/src/cron/digest/telegram-transport.ts",
  ])("permits shared primitives and Telegram transport/outbox in the heavy graph (%s)", (source) => {
    writeFileSync(join(root, "worker.js.map"), JSON.stringify({ sources: [source] }));
    expect(checkHeavyReachability(root)).toBe(true);
  });

  it.each(["font.ttf", "font.otf", "font.woff", "font.woff2", "render.wasm"])("rejects heavy binary rendering asset %s", (asset) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mkdirSync(join(root, "chunks"), { recursive: true });
    writeFileSync(join(root, "worker.js.map"), JSON.stringify({ sources: ["src/index.heavy.ts"] }));
    writeFileSync(join(root, "chunks", asset), "");
    expect(checkHeavyReachability(root)).toBe(false);
  });

  it.each([null, "not JSON", "{}", '{"sources":[]}', '{"sources":[42]}'])("fails closed when source-map evidence is missing or invalid (%s)", (map) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    if (map !== null) writeFileSync(join(root, "worker.js.map"), map);
    expect(checkHeavyReachability(root)).toBe(false);
  });

  it("permits HTTP sources and rendering assets only in the public package", () => {
    const run = vi.fn((_c: string, args: string[]) => {
      const res = emit(args);
      if (args.includes("wrangler.toml")) {
        writeFileSync(join(args.at(-1)!, "worker.js.map"), JSON.stringify({ sources: ["../../src/api/og.tsx"] }));
        writeFileSync(join(args.at(-1)!, "font.ttf"), "");
        writeFileSync(join(args.at(-1)!, "render.wasm"), "");
      }
      return res;
    });
    expect(checkWorkerPackage({ run })).toEqual({ status: 0 });
  });

  it.each(["public", "heavy"] as const)("rejects methodology changelog prose in %s bundles via source map, nested path, or flattened shard", (role) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    writeFileSync(join(root, "worker.js.map"), JSON.stringify({ sources: ["../../shared/lib/methodology-versions/windows.generated.ts"] }));
    expect(checkWorkerMethodologyIsolation(root, role)).toBe(true);

    // Source-map reference to registry.generated.ts fails.
    writeFileSync(join(root, "worker.js.map"), JSON.stringify({ sources: ["../../shared/lib/methodology-versions/registry.generated.ts"] }));
    expect(checkWorkerMethodologyIsolation(root, role)).toBe(false);

    // Separate emitted file under shared/data/methodology-changelogs/ fails even with a clean map.
    writeFileSync(join(root, "worker.js.map"), JSON.stringify({ sources: ["../../shared/lib/methodology-versions/windows.generated.ts"] }));
    mkdirSync(join(root, "shared/data/methodology-changelogs/pricing-pipeline"), { recursive: true });
    writeFileSync(join(root, "shared/data/methodology-changelogs/pricing-pipeline/v5.json"), "[]");
    expect(checkWorkerMethodologyIsolation(root, role)).toBe(false);
    rmSync(join(root, "shared"), { recursive: true, force: true });

    // Flattened Wrangler JSON asset matching a real changelog shard hash also fails.
    const shardBytes = readFileSync("shared/data/methodology-changelogs/pricing-pipeline/v5.json");
    mkdirSync(join(root, "chunks"), { recursive: true });
    writeFileSync(join(root, "chunks/abc123-v5.json"), shardBytes);
    expect(checkWorkerMethodologyIsolation(root, role)).toBe(false);
  });
});

describe("check-env-contract manifest bindings", () => {
  it("projects platform types and ingress requiredness independently of operator requirements", () => {
    const bindings = getWorkerEnvBindings();
    expect([bindings.get("DB"), bindings.get("CORS_ORIGIN"), bindings.get("SAFETY_CAPTURE_ARCHIVE"), bindings.has("SITE_API_ORIGIN")])
      .toEqual([{ optional: false, type: "D1Database" }, { optional: false, type: "string" }, { optional: true, type: "R2Bucket" }, false]);
    for (const key of ["GITHUB_PAT", "FEEDBACK_IP_SALT", "BANXICO_TOKEN"]) expect(bindings.get(key)).toEqual({ optional: true, type: "string" });
  });

  it("accepts matching config and rejects missing keys and platform type drift", () => {
    expect(findWranglerBindingContractErrors('[vars]\nCORS_ORIGIN = "https://pharos.watch"\n[[d1_databases]]\nbinding = "DB"\n')).toEqual([]);
    expect(findWranglerBindingContractErrors('[vars]\nDB = "not-a-database"\nUNKNOWN_WORKER_BINDING = "unknown"\n')).toEqual([
      expect.stringContaining("UNKNOWN_WORKER_BINDING ([vars])"), expect.stringContaining("DB ([vars]) is string, manifest declares D1Database"),
    ]);
  });

  it("retains duplicate and unsupported deployed binding failures", () => {
    expect(findWranglerBindingContractErrors('[vars]\nCORS_ORIGIN = "https://pharos.watch"\n[[d1_databases]]\nbinding = "CORS_ORIGIN"\n[[services]]\nbinding = "invalid-binding"\n')).toEqual([
      "worker/wrangler.toml declares duplicate Worker binding keys: CORS_ORIGIN",
      expect.stringContaining("unsupported Worker binding keys: invalid-binding"),
      expect.stringContaining("CORS_ORIGIN ([[d1_databases]]) is D1Database"),
    ]);
  });
});

describe("check-env-contract source references", () => {
  it("finds direct process, Worker and GitHub references without duplicates or invalid candidates", () => {
    const dir = mkdtempSync(join(tmpdir(), "pharos-env-contract-"));
    try {
      const file = join(dir, "env.ts");
      writeFileSync(file, 'process.env.PROCESS_KEY; env.WORKER_KEY; context.env.CONTEXT_KEY; secrets.SECRET_KEY; vars.VARIABLE_KEY; process.env.PROCESS_KEY; process.env.lower_key; env.PLAIN; secrets.lower_key; requireEnv("BAD-KEY"); requireEnv("lower_key"); requireEnv("_INVALID");');
      expect([...collectSourceEnvKeys([file])].sort()).toEqual(["CONTEXT_KEY", "PROCESS_KEY", "SECRET_KEY", "VARIABLE_KEY", "WORKER_KEY"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("check-env-contract runtime env reads", () => {
  it("collects binding reads per runtime and only NEXT_PUBLIC_* from the static frontend", () => {
    withTempRepo("pharos-env-reads", {
      "worker/src/runtime.ts": "export const x = env.WORKER_KEY; export const y = process.env.NODE_ENV;",
      "worker/src/__tests__/runtime.test.ts": "export const z = env.TEST_ONLY_KEY;",
      "functions/proxy.ts": "export const x = context.env.PAGES_KEY;",
      "src/lib/flags.ts": "export const a = process.env.NEXT_PUBLIC_FEATURE; export const b = process.env.PHAROS_API_KEY;",
    }, (cwd) => {
      const r = collectRuntimeEnvReads(cwd);
      expect([[...r.worker], [...r.pages], [...r.frontend]]).toEqual([["WORKER_KEY"], ["PAGES_KEY"], ["NEXT_PUBLIC_FEATURE"]]);
    });
  });

  it("reads computed access, destructuring and runtime.env, and ignores comments and strings", () => {
    withTempRepo("pharos-env-reads-ast", {
      "worker/src/computed.ts": 'export const a = env["COMPUTED_KEY"];',
      "worker/src/destructured.ts": "const { DESTRUCTURED_KEY, ALIASED_KEY: local } = env; export { local };",
      "worker/src/nested.ts": "export const a = runtime.env.RUNTIME_KEY;",
      "worker/src/noise.ts": '// env.COMMENT_KEY is optional and env.ANOTHER_KEY is not read\nexport const note = "env.STRING_KEY";\nconst template = `env.TEMPLATE_KEY`;\nexport { note, template };',
      "worker/src/lib/dash-test-support.ts": "export const s = env.SUPPORT_ONLY_KEY;",
      "src/app/stablecoin/[id]/client-test-support.tsx": "export const f = process.env.NEXT_PUBLIC_HELPER_FLAG;",
    }, (cwd) => {
      const r = collectRuntimeEnvReads(cwd);
      expect([[...r.worker].sort(), [...r.frontend]]).toEqual([["ALIASED_KEY", "COMPUTED_KEY", "DESTRUCTURED_KEY", "RUNTIME_KEY"], []]);
    });
  });

  it("rejects an undeclared read or a key declared for another runtime", () => {
    expect(findUndeclaredRuntimeEnvKeys({ worker: new Set(["CORS_ORIGIN"]), pages: new Set(["DB"]), frontend: new Set(["NEXT_PUBLIC_API_BASE"]) })).toEqual([]);
    expect(findUndeclaredRuntimeEnvKeys({ worker: new Set(["UNDECLARED_WORKER_KEY", "SITE_API_ORIGIN"]), pages: new Set(), frontend: new Set() })).toEqual([
      expect.stringContaining("Worker runtime reads undeclared env key SITE_API_ORIGIN"),
      expect.stringContaining("Worker runtime reads undeclared env key UNDECLARED_WORKER_KEY"),
    ]);
    expect(findUndeclaredRuntimeEnvKeys({ worker: new Set(), pages: new Set(), frontend: new Set(["NEXT_PUBLIC_UNDECLARED"]) }))
      .toEqual([expect.stringContaining("Frontend build reads undeclared env key NEXT_PUBLIC_UNDECLARED")]);
  });
});

describe("check-env-contract .env.example content policy", () => {
  it("rejects retired example keys and a non-canonical site API origin", () => {
    const req = ["NEXT_PUBLIC_API_BASE=", "SELECTOR_SNAPSHOT_IP_HASH_SECRET=", "SITE_API_SHARED_SECRET="];
    const valid = [...req, "SITE_API_ORIGIN=https://site-api.pharos.watch", "CORS_ORIGIN=https://pharos.watch"];
    expect(findEnvExamplePolicyErrors(valid.join("\n"))).toEqual([]);
    for (const entry of req) expect(findEnvExamplePolicyErrors(valid.filter((l) => l !== entry).join("\n"))).toEqual([`.env.example must document ${entry.slice(0, -1)}`]);
    expect(findEnvExamplePolicyErrors([...req, "DB=local-d1", "VAULTS_FYI_TOKEN=secret", "TELEGRAM_ADOPTION_IP_HASH_SECRET=secret", "SITE_API_ORIGIN=http://localhost:8787"].join("\n"))).toEqual([
      ".env.example must not document DB", ".env.example must not document TELEGRAM_ADOPTION_IP_HASH_SECRET",
      ".env.example must not document retired VAULTS_FYI_* keys (found VAULTS_FYI_TOKEN)",
      '.env.example must document SITE_API_ORIGIN=https://site-api.pharos.watch (found "http://localhost:8787")',
    ]);
    expect(findEnvExamplePolicyErrors("# empty example\n")).toEqual([
      ".env.example must document NEXT_PUBLIC_API_BASE", ".env.example must document SELECTOR_SNAPSHOT_IP_HASH_SECRET",
      ".env.example must document SITE_API_SHARED_SECRET", ".env.example must document SITE_API_ORIGIN=https://site-api.pharos.watch (found no entry)",
    ]);
  });
});

describe("check-env-contract Wrangler binding parser", () => {
  it("extracts source-owned Worker bindings and vars from wrangler.toml", () => {
    const res = parseWranglerWorkerConfigBindings('name = "stablecoin-api"\n[vars]\nCORS_ORIGIN = "https://pharos.watch"\nSELF_URL = \'https://api.pharos.watch\'\nlower_key = "ignored"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "stablecoin-db"\n[[r2_buckets]]\nbinding = "SAFETY_CAPTURE_ARCHIVE"\nbucket_name = "pharos-measurements"\n[[services]]\nbinding = "HEAVY_EXECUTOR"\nservice = "stablecoin-heavy"\n[[send_email]]\nname = "SEND_EMAIL"\n[triggers]\ncrons = ["*/15 * * * *"]\n');
    expect([...res.bindings]).toEqual([
      ["CORS_ORIGIN", { source: "[vars]", type: "string" }], ["SELF_URL", { source: "[vars]", type: "string" }],
      ["DB", { source: "[[d1_databases]]", type: "D1Database" }], ["SAFETY_CAPTURE_ARCHIVE", { source: "[[r2_buckets]]", type: "R2Bucket" }],
      ["HEAVY_EXECUTOR", { source: "[[services]]", type: "Fetcher" }], ["SEND_EMAIL", { source: "[[send_email]]", type: "SendEmail" }],
    ]);
    expect([[...res.duplicates], res.unsupported]).toEqual([[], []]);
  });
});
