import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, afterEach, beforeEach, vi } from "vitest";
import { checkWorkerWranglerConfig, evaluateWorkerWranglerConfig } from "../ci/check-worker-wrangler-config";
import { randomBytes } from "node:crypto";
import { checkHeavyReachability, checkSourceMapSizes, checkWorkerPackage, WORKER_SOURCE_MAP_GZIP_BUDGET_BYTES, WORKER_UPLOAD_GZIP_BUDGET_BYTES } from "../ci/check-worker-package";
import {
  collectRuntimeEnvReads,
  collectSourceEnvKeys,
  findEnvExamplePolicyErrors,
  findUndeclaredRuntimeEnvKeys,
  findWranglerBindingContractErrors,
  getWorkerEnvBindings,
  parseWranglerWorkerConfigBindings,
} from "../ci/check-env-contract";
import { withTempRepo } from "./helpers/test-state";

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

[[ratelimits]]
name = "SITE_SESSION_RATE_LIMIT"
namespace_id = "2026111502"
[ratelimits.simple]
limit = 90
period = 60

[[ratelimits]]
name = "SITE_SOURCE_RATE_LIMIT"
namespace_id = "2026111503"
[ratelimits.simple]
limit = 600
period = 60

[[ratelimits]]
name = "KEY_PICKUP_RATE_LIMIT"
namespace_id = "2026120101"
[ratelimits.simple]
limit = 10
period = 60

[[rules]]
type = "Data"
globs = ["**/*.ttf"]
fallthrough = true

[[rules]]
type = "CompiledWasm"
globs = ["**/*.wasm"]
fallthrough = true

[[rules]]
type = "Text"
globs = ["**/coins.worker-full.generated.json"]
fallthrough = true
`;

describe("check-worker-wrangler-config", () => {
  it.each(["SITE_SESSION_RATE_LIMIT", "SITE_SOURCE_RATE_LIMIT", "KEY_PICKUP_RATE_LIMIT"])("guards %s budgets and namespace isolation", (name) => {
    const block = [...VALID_CONFIG.matchAll(/\[\[ratelimits\]\]\nname = "([^"]+)"[\s\S]*?(?=\n\[\[|$)/g)].find((match) => match[1] === name)![0];
    for (const mutation of ["", block + "\n" + block, block.replace(/limit = \d+/, "limit = 1"),
      block.replace("period = 60", "period = 10"), block.replace(/namespace_id = "\d+"/, 'namespace_id = ""'),
      block.replace(/namespace_id = "\d+"/, `namespace_id = "${name === "SITE_SESSION_RATE_LIMIT" ? "2026111503" : "2026111502"}"`)]) {
      expect(evaluateWorkerWranglerConfig(VALID_CONFIG.replace(block, mutation)).issues.some((issue) => issue.includes(name))).toBe(true);
    }
  });
  it.each(["public", "heavy"] as const)("rejects enabled or omitted previews and workers.dev on %s", (workerRole) => {
    const toml = workerRole === "public" ? VALID_CONFIG : readFileSync("worker/wrangler.heavy.toml", "utf8");
    for (const key of ["preview_urls", "workers_dev"]) for (const replacement of [`${key} = true`, ""]) {
      expect(evaluateWorkerWranglerConfig(toml.replace(`${key} = false`, replacement), { workerRole }).issues)
        .toContain(`${workerRole} [root].${key} must be false.`);
    }
  });
  it("bounds public Queue consumption and permits mode-only rollback", () => {
    expect(evaluateWorkerWranglerConfig(VALID_CONFIG.replace(
      'WORKER_RESERVE_QUEUE_MODE = "on"', 'WORKER_RESERVE_QUEUE_MODE = "off"',
    )).failed).toBe(false);
    expect(evaluateWorkerWranglerConfig(VALID_CONFIG.replace(
      'WORKER_SLOT_CATCH_UP_MODE = "on"', 'WORKER_SLOT_CATCH_UP_MODE = "off"',
    )).failed).toBe(false);
    for (const [before, after] of [
      ["max_batch_size = 1", "max_batch_size = 2"],
      ["max_batch_timeout = 0", "max_batch_timeout = 1"],
      ["max_concurrency = 1", "max_concurrency = 2"],
      ["max_retries = 3", "max_retries = 100"],
      ["retry_delay = 60", "retry_delay = 0"],
      ['WORKER_RESERVE_QUEUE_MODE = "on"', 'WORKER_RESERVE_QUEUE_MODE = "maybe"'],
      ['WORKER_SLOT_CATCH_UP_MODE = "on"', 'WORKER_SLOT_CATCH_UP_MODE = "maybe"'],
      ['binding = "RESERVE_CONTINUATION_QUEUE"', 'binding = "OTHER"'],
      ['dead_letter_queue = "pharos-reserve-continuation-dlq"', 'dead_letter_queue = "other"'],
    ]) expect(evaluateWorkerWranglerConfig(VALID_CONFIG.replace(before, after)).failed).toBe(true);
    expect(evaluateWorkerWranglerConfig(
      VALID_CONFIG.replace("[vars]", '[vars]\nWORKER_V9_QUEUE_MODE = "off"'),
    ).failed).toBe(true);
    const heavy = readFileSync("worker/wrangler.heavy.toml", "utf8");
    // Mode-agnostic: the checked-in heavy config may be "on" or a rehearsed "off".
    const v9Mode = heavy.match(/WORKER_V9_QUEUE_MODE = "(?:on|off)"/)?.[0] ?? "missing WORKER_V9_QUEUE_MODE";
    for (const mode of ["on", "off"]) expect(evaluateWorkerWranglerConfig(
      heavy.replace(v9Mode, `WORKER_V9_QUEUE_MODE = "${mode}"`),
      { workerRole: "heavy" },
    ).failed).toBe(false);
    for (const [before, after] of [
      ["max_batch_size = 1", "max_batch_size = 2"],
      ["max_batch_timeout = 0", "max_batch_timeout = 1"],
      ["max_concurrency = 1", "max_concurrency = 2"],
      ["max_retries = 3", "max_retries = 100"],
      ["retry_delay = 60", "retry_delay = 0"],
      [v9Mode, 'WORKER_V9_QUEUE_MODE = "maybe"'],
      ['binding = "V9_CONTINUATION_QUEUE"', 'binding = "OTHER"'],
      ['dead_letter_queue = "pharos-v9-continuation-dlq"', 'dead_letter_queue = "other"'],
    ]) expect(evaluateWorkerWranglerConfig(heavy.replace(before, after), { workerRole: "heavy" }).failed).toBe(true);
    expect(evaluateWorkerWranglerConfig(
      `${heavy}\n[[queues.consumers]]\nqueue = "other"\n`,
      { workerRole: "heavy" },
    ).failed).toBe(true);
  });
  it("validates the private heavy configuration with fetch-only placement", () => {
    const toml = readFileSync("worker/wrangler.heavy.toml", "utf8");
    expect(evaluateWorkerWranglerConfig(toml, { workerRole: "heavy" })).toEqual({ failed: false, issues: [] });
    for (const mutation of [
      toml.replace("workers_dev = false", "workers_dev = true"),
      toml.replace("preview_urls = false", "preview_urls = true"),
      toml.replace('name = "stablecoin-heavy"', 'name = "stablecoin-api"'),
      toml.replace('main = "src/index.heavy.ts"', 'main = "src/index.ts"'),
      toml.replace("upload_source_maps = true", "upload_source_maps = false"),
      toml.replace(/^upload_source_maps = true\n/m, ""),
      toml.replace('[alias]', 'routes = []\n[alias]'),
      `${toml}\n[[ratelimits]]\nname = "HTTP"\n`,
      toml.replace('binding = "SAFETY_CAPTURE_ARCHIVE"', 'binding = "WRONG_ARCHIVE"'),
      toml.replace('bucket_name = "pharos-measurements"', 'bucket_name = "wrong-bucket"'),
      `${toml}\n[vars]\nWORKER_V9_WORKFLOW_MODE = "shadow"\n`,
      `${toml}\n[vars]\nWORKER_V9_WORKFLOW_MODE = "off"\n`,
      toml.replace('region = "aws:eu-central-1"', 'region = "aws:us-east-1"'),
      toml.replace('[placement]', '[placement]\nmode = "smart"'),
      `${toml}\n[[services]]\nbinding = "HEAVY_EXECUTOR"\nservice = "stablecoin-heavy"\n`,
    ]) {
      expect(evaluateWorkerWranglerConfig(mutation, { workerRole: "heavy" }).failed).toBe(true);
    }
  });
  it.each(["public", "heavy"] as const)("rejects retired Workflow bindings on %s", (workerRole) => {
    const toml = workerRole === "public" ? VALID_CONFIG : readFileSync("worker/wrangler.heavy.toml", "utf8");
    const report = evaluateWorkerWranglerConfig(
      `${toml}\n[[workflows]]\nname = "safety-score-v9-publication"\nbinding = "SAFETY_SCORE_V9_WORKFLOW"\nclass_name = "SafetyScoreV9PublicationWorkflow"\n`,
      { workerRole },
    );
    expect(report.issues).toContain(`${workerRole} must not declare retired Workflow bindings.`);
  });
  it("rejects accepted-capture bucket ownership on public", () => {
    const report = evaluateWorkerWranglerConfig(
      `${VALID_CONFIG}\n[[r2_buckets]]\nbinding = "SAFETY_CAPTURE_ARCHIVE"\nbucket_name = "pharos-measurements"\n`,
    );
    expect(report.issues).toContain("Public must not own the accepted Safety capture archive bucket binding.");
  });
  it("rejects the retired Workflow mode on public", () => {
    const report = evaluateWorkerWranglerConfig(
      VALID_CONFIG.replace('[vars]', '[vars]\nWORKER_V9_WORKFLOW_MODE = "shadow"'),
    );
    expect(report.issues).toContain('public must not declare retired WORKER_V9_WORKFLOW_MODE.');
  });

  it.each([
    ["compatibility_date", /^compatibility_date\s*=.*$/m, 'compatibility_date = "2026-10-08"'],
    ["compatibility_flags", /^compatibility_flags\s*=.*$/m, 'compatibility_flags = ["nodejs_compat"]'],
    ["minify", /^minify\s*=.*$/m, "minify = false"],
    ["keep_names", /^keep_names\s*=.*$/m, "keep_names = false"],
    ["upload_source_maps", /^upload_source_maps\s*=.*$/m, "upload_source_maps = false"],
  ])("rejects paired runtime drift in %s without reading documentation", (key, pattern, replacement) => {
    const directory = mkdtempSync(join(tmpdir(), "pharos-paired-date-test-"));
    try {
      const publicPath = join(directory, "public.toml");
      const heavyPath = join(directory, "heavy.toml");
      writeFileSync(publicPath, readFileSync("worker/wrangler.toml", "utf8"));
      writeFileSync(heavyPath, readFileSync("worker/wrangler.heavy.toml", "utf8").replace(
        pattern, replacement,
      ));
      const report = checkWorkerWranglerConfig(publicPath, heavyPath);
      expect(report.failed).toBe(true);
      expect(report.issues.some((issue) => issue.includes("Paired runtime configuration differs") && issue.includes(key))).toBe(true);
      if (key === "upload_source_maps") {
        expect(report.issues).toContain("heavy [root].upload_source_maps must be true.");
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it.each(["public", "heavy"] as const)("requires private source maps on %s", (workerRole) => {
    const toml = workerRole === "public" ? VALID_CONFIG : readFileSync("worker/wrangler.heavy.toml", "utf8");
    expect(evaluateWorkerWranglerConfig(toml, { workerRole })).toEqual({ failed: false, issues: [] });
    for (const mutation of [
      toml.replace("upload_source_maps = true", "upload_source_maps = false"),
      toml.replace(/^upload_source_maps = true\n/m, ""),
    ]) {
      const report = evaluateWorkerWranglerConfig(mutation, { workerRole });
      expect(report.issues).toContain(`${workerRole} [root].upload_source_maps must be true.`);
    }
  });
  it("keeps the lossless catalog alias heavy-only", () => {
    expect(evaluateWorkerWranglerConfig(`${VALID_CONFIG}\n[alias]\n"#pharos-full-catalog" = "x"\n`).issues).toContain("Public Worker must not alias #pharos-full-catalog.");
    expect(evaluateWorkerWranglerConfig(VALID_CONFIG, { workerRole: "heavy" }).issues)
      .toContain("Heavy Worker full catalog alias must resolve to ./src/lib/full-stablecoin-catalog.ts.");
  });
  it("accepts root-owned custom domains and fallthrough asset rules", () => {
    expect(evaluateWorkerWranglerConfig(VALID_CONFIG)).toEqual({ failed: false, issues: [] });
  });

  it.each(["public", "heavy"] as const)("requires the asset glob-to-type mapping on %s", (workerRole) => {
    const toml = workerRole === "public" ? VALID_CONFIG : readFileSync("worker/wrangler.heavy.toml", "utf8");
    for (const mutation of [
      toml.replaceAll("**/*.ttf", "**/*.swap").replaceAll("**/*.wasm", "**/*.ttf").replaceAll("**/*.swap", "**/*.wasm"),
      toml.replace('globs = ["**/*.ttf"]', ""),
      toml.replace('globs = ["**/*.wasm"]', ""),
      toml.replace('globs = ["**/*.ttf"]', "globs = []"),
      toml.replace('globs = ["**/*.wasm"]', 'globs = ["**/*.wasm", "**/*.ttf"]'),
      toml.replace('globs = ["**/coins.worker-full.generated.json"]', ""),
      toml.replace('globs = ["**/coins.worker-full.generated.json"]', 'globs = ["**/*.json"]'),
    ]) {
      const report = evaluateWorkerWranglerConfig(mutation, { workerRole });
      expect(report.failed).toBe(true);
      expect(report.issues.some((issue) => issue.includes("must set globs"))).toBe(true);
    }
    expect(evaluateWorkerWranglerConfig(toml.replace('globs = ["**/*.ttf"]', "globs = [\n'**/*.ttf',\n]"), { workerRole }))
      .toEqual({ failed: false, issues: [] });
  });
  it.each(["public", "heavy"] as const)("requires the packed catalog as a separate Text module on %s", (workerRole) => {
    const toml = workerRole === "public" ? VALID_CONFIG : readFileSync("worker/wrangler.heavy.toml", "utf8");
    for (const mutation of [
      toml.replace('type = "Text"', 'type = "Data"'),
      toml.replace(/\[\[rules\]\]\ntype = "Text"\nglobs = \["\*\*\/coins\.worker-full\.generated\.json"\]\nfallthrough = true\n/, ""),
    ]) {
      expect(evaluateWorkerWranglerConfig(mutation, { workerRole }).failed).toBe(true);
    }
  });
  it("accepts the project-tape rollback flag without removing the binding", () => {
    expect(evaluateWorkerWranglerConfig(VALID_CONFIG.replace(
      'PROJECT_TAPE_PLACED_EXECUTOR = "on"', 'PROJECT_TAPE_PLACED_EXECUTOR = "off"',
    ))).toEqual({ failed: false, issues: [] });
  });

  it("rejects missing, misdirected or RPC executor bindings and invalid flags", () => {
    for (const mutation of [
      VALID_CONFIG.replace('binding = "HEAVY_EXECUTOR"', 'binding = "OTHER"'),
      VALID_CONFIG.replace('service = "stablecoin-heavy"', 'service = "stablecoin-api"'),
      VALID_CONFIG.replace('service = "stablecoin-heavy"', 'service = "stablecoin-heavy"\nentrypoint = "Executor"'),
      VALID_CONFIG.replace('PROJECT_TAPE_PLACED_EXECUTOR = "on"', 'PROJECT_TAPE_PLACED_EXECUTOR = "maybe"'),
      `${VALID_CONFIG}\n[placement]\nregion = "aws:eu-central-1"\n`,
    ]) expect(evaluateWorkerWranglerConfig(mutation).failed).toBe(true);
  });

  it("rejects routes nested under an asset rule and missing fallthrough", () => {
    const report = evaluateWorkerWranglerConfig(`
[[rules]]
type = "Data"
globs = ["**/*.ttf"]

[[rules]]
type = "CompiledWasm"
globs = ["**/*.wasm"]
routes = [{ pattern = "api.pharos.watch", custom_domain = true }]
`);

    expect(report.failed).toBe(true);
    expect(report.issues).toEqual(
      expect.arrayContaining([
        "Expected exactly one root routes assignment before any table; found 0.",
        "routes is owned by [rules] instead of the Wrangler root.",
        "[[rules]] entry Data must set fallthrough = true.",
        "[[rules]] entry CompiledWasm must set fallthrough = true.",
      ]),
    );
  });

  it("rejects missing, extra, or non-custom production domains", () => {
    const report = evaluateWorkerWranglerConfig(
      VALID_CONFIG.replace(
        '{ pattern = "ops-api.pharos.watch", custom_domain = true }',
        '{ pattern = "preview.pharos.watch", custom_domain = false }',
      ),
    );

    expect(report.failed).toBe(true);
    expect(report.issues).toContain("Route preview.pharos.watch must set custom_domain = true.");
    expect(report.issues.some((issue) => issue.startsWith("Root custom domains must be exactly"))).toBe(true);
  });

  it("rejects route entries that only appear in TOML comments", () => {
    const report = evaluateWorkerWranglerConfig(`
routes = [
  # { pattern = "api.pharos.watch", custom_domain = true },
  # { pattern = "site-api.pharos.watch", custom_domain = true },
  # { pattern = "ops-api.pharos.watch", custom_domain = true }
]

[[rules]]
type = "Data"
globs = ["**/*.ttf"]
fallthrough = true

[[rules]]
type = "CompiledWasm"
globs = ["**/*.wasm"]
fallthrough = true
`);

    expect(report.failed).toBe(true);
    expect(report.issues).toContain(
      "Root custom domains must be exactly api.pharos.watch, ops-api.pharos.watch, site-api.pharos.watch; found none.",
    );
  });

  it("rejects re-enabling the heavier address-price providers in production", () => {
    const report = evaluateWorkerWranglerConfig(
      VALID_CONFIG.replace(
        'ADDRESS_PRICE_PROVIDERS_ENABLED = "coingecko-onchain-address"',
        'ADDRESS_PRICE_PROVIDERS_ENABLED = "dexpaprika-address"',
      ),
    );

    expect(report.failed).toBe(true);
    expect(report.issues).toContain(
      'Production address-price providers must be exactly ADDRESS_PRICE_PROVIDERS_ENABLED="coingecko-onchain-address"; found dexpaprika-address.',
    );
  });
});

describe("check-worker-package", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "worker-package-"));
    vi.spyOn(process, "cwd").mockReturnValue(root);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });
  function emit(args: string[], source = 'export const text = "\\u20ac";') {
    const directory = args.at(-1)!;
    mkdirSync(join(directory, "chunks"), { recursive: true });
    writeFileSync(join(directory, "chunks", "worker.js"), source);
    writeFileSync(join(directory, "worker.js.map"), JSON.stringify({
      version: 3, sources: ["../../src/index.heavy.ts", "../../src/handlers/scheduled.ts"], sourcesContent: ["\u20ac"],
    }));
    return { status: 0 };
  }
  it("packages both configs into distinct directories", () => {
    const run = vi.fn((_command: string, args: string[]) => emit(args));
    expect(checkWorkerPackage({ run })).toEqual({ status: 0 });
    expect(run).toHaveBeenCalledTimes(2);
    const publicArgs = run.mock.calls[0]?.[1];
    const heavyArgs = run.mock.calls[1]?.[1];
    expect(publicArgs).toEqual(expect.arrayContaining(["--config", "wrangler.toml", "--dry-run"]));
    expect(heavyArgs).toEqual(expect.arrayContaining(["--config", "wrangler.heavy.toml", "--dry-run"]));
    expect(publicArgs?.at(-1)).not.toBe(heavyArgs?.at(-1));
  });

  it.each([0, 1])("fails when bundle %s fails", (failedIndex) => {
    let invocation = 0;
    const run = vi.fn((_command: string, args: string[]) =>
      invocation++ === failedIndex ? { status: 7 } : emit(args));
    expect(checkWorkerPackage({ run })).toEqual({ status: 7 });
    expect(run).toHaveBeenCalledTimes(failedIndex + 1);
  });

  it("fails closed on spawn errors or signal termination", () => {
    expect(checkWorkerPackage({ run: () => ({ error: new Error("spawn failed"), status: null }) })).toEqual({ status: 1 });
    expect(checkWorkerPackage({ run: () => ({ status: null }) })).toEqual({ status: 1 });
  });

  it("fails closed when the Pages artifact would publish source maps", () => {
    const run = vi.fn();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    mkdirSync(join(root, "out", "_next", "static", "chunks"), { recursive: true });
    writeFileSync(join(root, "out", "_next", "static", "chunks", "page.js.map"), "{}");
    expect(checkWorkerPackage({ run })).toEqual({ status: 1 });
    expect(run).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("never emit source maps into Pages assets"));
  });

  it.each([["wrangler.toml", ".js.map"], ["wrangler.heavy.toml", ".js.map"], ["wrangler.heavy.toml", ".bin"]])("rejects an oversized nested %s %s output", (config, extension) => {
    const budget = extension === ".bin" ? WORKER_UPLOAD_GZIP_BUDGET_BYTES : WORKER_SOURCE_MAP_GZIP_BUDGET_BYTES;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const run = vi.fn((_command: string, args: string[]) => {
      const result = emit(args);
      if (args.includes(config)) writeFileSync(join(args.at(-1)!, "chunks", `oversized${extension}`), randomBytes(budget + 1));
      return result;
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
    expect(log).toHaveBeenCalledWith(expect.stringContaining("worker.js.map: 22 gzip bytes (budget 13500000)"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("large.js.map:"));
  });

  it.each([
    [0, "\u0100"],
    [0, "\u2019"],
    [1, "\u20ac"],
    [1, "\u2013"],
    [1, "\u2014"],
    [1, "\ud83d\ude00"],
  ])("rejects non-Latin-1 script source in bundle %s (%s)", (failedIndex, character) => {
    let invocation = 0;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const run = vi.fn((_command: string, args: string[]) =>
      emit(args, invocation++ === failedIndex ? `export const text = "${character}";` : undefined));
    expect(checkWorkerPackage({ run })).toEqual({ status: 1 });
    expect(run).toHaveBeenCalledTimes(Number(failedIndex) + 1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Use equivalent \\uXXXX escapes"));
    expect(error).toHaveBeenCalledWith(expect.stringContaining("docs/worker-infrastructure.md#module-initialization"));
  });

  it.each([
    "../../src/api/og.tsx",
    "./.././src/api/og.tsx",
    `${"./../".repeat(10_000)}src/api/og.tsx`,
    "../../worker/src/telegram/webhook/telegram-webhook.ts",
    "../../worker/src/telegram/mini-app/telegram-mini-app.ts",
    "../../worker/src/telegram/admin/admin-telegram-broadcast.ts",
    "../../worker/src/telegram/webhook/telegram-pulse.ts",
    "../../src/telegram/webhook/telegram-webhook.ts",
    "../../worker/src/telegram/commands/start.ts",
    "/repo/worker/src/telegram/mini-app/telegram-mini-app.ts",
    "../../worker/src/telegram/callbacks/confirm.ts",
    "/repo/worker/src/telegram/webhook/telegram-ingress-abuse.ts",
    "..\\..\\worker\\src\\telegram\\webhook\\telegram-webhook.ts",
    "/repo/worker/src/api/og.tsx",
    "../../worker/src/handlers/http/request-dispatch.ts",
    "../../worker/src/routes/public-routes.ts",
    "../../src/handlers/http/request-dispatch.ts",
    "../../src/routes/public-routes.ts",
    "../../src/handlers/scheduled/public-runners.ts",
    "../../worker/src/router.ts",
    "../../assets/fonts/Inter.ttf",
    "../../node_modules/@resvg/resvg-wasm/index.js",
    "../../node_modules/yoga-wasm-web/dist/yoga.wasm",
    "..\\..\\worker\\src\\api\\health.ts",
  ])("rejects heavy source reachability for %s", (source) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const run = vi.fn((_command: string, args: string[]) => {
      const result = emit(args);
      if (args.includes("wrangler.heavy.toml")) {
        writeFileSync(join(args.at(-1)!, "worker.js.map"), JSON.stringify({ sources: [source] }));
      }
      return result;
    });
    expect(checkWorkerPackage({ run })).toEqual({ status: 1 });
  });

  it.each([
    ["worker.js.map", "../../src/lib/full-stablecoin-catalog.ts"],
    ["worker.js.map", "../../shared/lib/stablecoins/registry.ts"],
    ["a-coins.worker-full.generated.json", ""],
  ])("rejects public full-catalog reachability via %s %s", (file, source) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const run = vi.fn((_command: string, args: string[]) => {
      const result = emit(args);
      if (args.includes("wrangler.toml")) writeFileSync(join(args.at(-1)!, file), JSON.stringify({ sources: [source] }));
      return result;
    });
    expect(checkWorkerPackage({ run })).toEqual({ status: 1 });
  });

  it.each([
    "../../shared/lib/api-endpoints/definitions.ts",
    "./.././shared/lib/api-endpoints/definitions.ts",
    "../../shared/lib/api-freshness.ts",
    "../../shared/lib/api-query-history.ts",
    "../../shared/lib/api-cache-profiles.ts",
    "../../worker/src/lib/api-response.ts",
    "../../src/lib/api-schema.ts",
    "../../src/lib/api-cache-read.ts",
    "../../src/lib/api-methodology.ts",
    "../../node_modules/zod/v4/core/api.js",
    "../../node_modules/example/src/api/helpers.js",
    "../../worker/src/telegram/delivery/telegram.ts",
    "../../worker/src/telegram/outbox/digest-outbox.ts",
    "../../worker/src/cron/telegram/delivery/telegram-digest-transport.ts",
  ])("permits shared primitives and Telegram transport/outbox in the heavy graph (%s)", (source) => {
    writeFileSync(join(root, "worker.js.map"), JSON.stringify({ sources: [source] }));
    expect(checkHeavyReachability(root)).toBe(true);
  });

  it.each(["font.ttf", "font.otf", "font.woff", "font.woff2", "render.wasm"])(
    "rejects heavy binary rendering asset %s", (asset) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      mkdirSync(join(root, "chunks"), { recursive: true });
      writeFileSync(join(root, "worker.js.map"), JSON.stringify({ sources: ["src/index.heavy.ts"] }));
      writeFileSync(join(root, "chunks", asset), "");
      expect(checkHeavyReachability(root)).toBe(false);
    },
  );

  it.each([null, "not JSON", "{}", '{"sources":[]}', '{"sources":[42]}'])(
    "fails closed when source-map evidence is missing or invalid (%s)", (map) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      if (map !== null) writeFileSync(join(root, "worker.js.map"), map);
      expect(checkHeavyReachability(root)).toBe(false);
    },
  );

  it("permits HTTP sources and rendering assets only in the public package", () => {
    const run = vi.fn((_command: string, args: string[]) => {
      const result = emit(args);
      if (args.includes("wrangler.toml")) {
        writeFileSync(join(args.at(-1)!, "worker.js.map"), JSON.stringify({ sources: ["../../src/api/og.tsx"] }));
        writeFileSync(join(args.at(-1)!, "font.ttf"), "");
        writeFileSync(join(args.at(-1)!, "render.wasm"), "");
      }
      return result;
    });
    expect(checkWorkerPackage({ run })).toEqual({ status: 0 });
  });

});

function withTempEnvSource<T>(source: string, run: (filePath: string) => T, filename = "env.ts"): T {
  const dir = mkdtempSync(join(tmpdir(), "pharos-env-contract-"));
  try {
    const filePath = join(dir, filename);
    writeFileSync(filePath, source);
    return run(filePath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("check-env-contract manifest bindings", () => {
  it("projects platform types and ingress requiredness independently of operator requirements", () => {
    const bindings = getWorkerEnvBindings();
    expect(bindings.get("DB")).toEqual({ optional: false, type: "D1Database" });
    expect(bindings.get("CORS_ORIGIN")).toEqual({ optional: false, type: "string" });
    expect(bindings.get("SAFETY_CAPTURE_ARCHIVE")).toEqual({ optional: true, type: "R2Bucket" });
    for (const key of ["GITHUB_PAT", "FEEDBACK_IP_SALT", "BANXICO_TOKEN"]) {
      expect(bindings.get(key)).toEqual({ optional: true, type: "string" });
    }
    expect(bindings.has("SITE_API_ORIGIN")).toBe(false);
  });

  it("accepts matching config and rejects missing keys and platform type drift", () => {
    expect(findWranglerBindingContractErrors(`
      [vars]
      CORS_ORIGIN = "https://pharos.watch"
      [[d1_databases]]
      binding = "DB"
    `)).toEqual([]);
    expect(findWranglerBindingContractErrors(`
      [vars]
      DB = "not-a-database"
      UNKNOWN_WORKER_BINDING = "unknown"
    `)).toEqual([
      expect.stringContaining("UNKNOWN_WORKER_BINDING ([vars])"),
      expect.stringContaining("DB ([vars]) is string, manifest declares D1Database"),
    ]);
  });

  it("retains duplicate and unsupported deployed binding failures", () => {
    expect(findWranglerBindingContractErrors(`
      [vars]
      CORS_ORIGIN = "https://pharos.watch"
      [[d1_databases]]
      binding = "CORS_ORIGIN"
      [[services]]
      binding = "invalid-binding"
    `)).toEqual([
      "worker/wrangler.toml declares duplicate Worker binding keys: CORS_ORIGIN",
      expect.stringContaining("unsupported Worker binding keys: invalid-binding"),
      expect.stringContaining("CORS_ORIGIN ([[d1_databases]]) is D1Database"),
    ]);
  });
});

describe("check-env-contract source references", () => {
  it("finds direct process, Worker and GitHub references without duplicates or invalid candidates", () => {
    withTempEnvSource(`
      process.env.PROCESS_KEY; env.WORKER_KEY; context.env.CONTEXT_KEY;
      secrets.SECRET_KEY; vars.VARIABLE_KEY; process.env.PROCESS_KEY;
      process.env.lower_key; env.PLAIN; secrets.lower_key;
      requireEnv("BAD-KEY"); requireEnv("lower_key"); requireEnv("_INVALID");
    `, (filePath) => {
      expect([...collectSourceEnvKeys([filePath])].sort()).toEqual([
        "CONTEXT_KEY", "PROCESS_KEY", "SECRET_KEY", "VARIABLE_KEY", "WORKER_KEY",
      ]);
    });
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
      const reads = collectRuntimeEnvReads(cwd);
      expect([...reads.worker]).toEqual(["WORKER_KEY"]);
      expect([...reads.pages]).toEqual(["PAGES_KEY"]);
      expect([...reads.frontend]).toEqual(["NEXT_PUBLIC_FEATURE"]);
    });
  });

  it("reads computed access, destructuring and runtime.env, and ignores comments and strings", () => {
    withTempRepo("pharos-env-reads-ast", {
      "worker/src/computed.ts": 'export const a = env["COMPUTED_KEY"];',
      "worker/src/destructured.ts": "const { DESTRUCTURED_KEY, ALIASED_KEY: local } = env; export { local };",
      "worker/src/nested.ts": "export const a = runtime.env.RUNTIME_KEY;",
      "worker/src/noise.ts": [
        "// env.COMMENT_KEY is optional and env.ANOTHER_KEY is not read",
        'export const note = "env.STRING_KEY";',
        "const template = `env.TEMPLATE_KEY`;",
        "export { note, template };",
      ].join("\n"),
      "worker/src/lib/dash-test-support.ts": "export const s = env.SUPPORT_ONLY_KEY;",
      "src/app/stablecoin/[id]/client-test-support.tsx": "export const f = process.env.NEXT_PUBLIC_HELPER_FLAG;",
    }, (cwd) => {
      const reads = collectRuntimeEnvReads(cwd);
      // `ALIASED_KEY: local` reads ALIASED_KEY from the binding, not the local name.
      expect([...reads.worker].sort()).toEqual(["ALIASED_KEY", "COMPUTED_KEY", "DESTRUCTURED_KEY", "RUNTIME_KEY"]);
      expect([...reads.frontend]).toEqual([]);
    });
  });

  it("rejects an undeclared read or a key declared for another runtime", () => {
    expect(findUndeclaredRuntimeEnvKeys({
      worker: new Set(["CORS_ORIGIN"]),
      pages: new Set(["DB"]),
      frontend: new Set(["NEXT_PUBLIC_API_BASE"]),
    })).toEqual([]);

    expect(findUndeclaredRuntimeEnvKeys({
      worker: new Set(["UNDECLARED_WORKER_KEY", "SITE_API_ORIGIN"]),
      pages: new Set(),
      frontend: new Set(),
    })).toEqual([
      expect.stringContaining("Worker runtime reads undeclared env key SITE_API_ORIGIN"),
      expect.stringContaining("Worker runtime reads undeclared env key UNDECLARED_WORKER_KEY"),
    ]);

    expect(findUndeclaredRuntimeEnvKeys({
      worker: new Set(),
      pages: new Set(),
      frontend: new Set(["NEXT_PUBLIC_UNDECLARED"]),
    })).toEqual([expect.stringContaining("Frontend build reads undeclared env key NEXT_PUBLIC_UNDECLARED")]);
  });
});

describe("check-env-contract .env.example content policy", () => {
  it("rejects retired example keys and a non-canonical site API origin", () => {
    const requiredEntries = [
      "NEXT_PUBLIC_API_BASE=",
      "SELECTOR_SNAPSHOT_IP_HASH_SECRET=",
      "SITE_API_SHARED_SECRET=",
    ];
    const validEntries = [
      ...requiredEntries,
      "SITE_API_ORIGIN=https://site-api.pharos.watch",
      "CORS_ORIGIN=https://pharos.watch",
    ];
    expect(findEnvExamplePolicyErrors(validEntries.join("\n"))).toEqual([]);
    for (const entry of requiredEntries) {
      expect(findEnvExamplePolicyErrors(validEntries.filter((line) => line !== entry).join("\n"))).toEqual([
        `.env.example must document ${entry.slice(0, -1)}`,
      ]);
    }

    expect(findEnvExamplePolicyErrors([
      ...requiredEntries,
      "DB=local-d1",
      "VAULTS_FYI_TOKEN=secret",
      "TELEGRAM_ADOPTION_IP_HASH_SECRET=secret",
      "SITE_API_ORIGIN=http://localhost:8787",
    ].join("\n"))).toEqual([
      ".env.example must not document DB",
      ".env.example must not document TELEGRAM_ADOPTION_IP_HASH_SECRET",
      ".env.example must not document retired VAULTS_FYI_* keys (found VAULTS_FYI_TOKEN)",
      '.env.example must document SITE_API_ORIGIN=https://site-api.pharos.watch (found "http://localhost:8787")',
    ]);
    expect(findEnvExamplePolicyErrors("# empty example\n")).toEqual([
      ".env.example must document NEXT_PUBLIC_API_BASE",
      ".env.example must document SELECTOR_SNAPSHOT_IP_HASH_SECRET",
      ".env.example must document SITE_API_SHARED_SECRET",
      ".env.example must document SITE_API_ORIGIN=https://site-api.pharos.watch (found no entry)",
    ]);
  });
});

describe("check-env-contract Wrangler binding parser", () => {
  it("extracts source-owned Worker bindings and vars from wrangler.toml", () => {
    const result = parseWranglerWorkerConfigBindings(`
      name = "stablecoin-api"

      [vars]
      CORS_ORIGIN = "https://pharos.watch"
      SELF_URL = 'https://api.pharos.watch'
      lower_key = "ignored"

      [[d1_databases]]
      binding = "DB"
      database_name = "stablecoin-db"


      [[r2_buckets]]
      binding = "SAFETY_CAPTURE_ARCHIVE"
      bucket_name = "pharos-measurements"
      [[services]]
      binding = "HEAVY_EXECUTOR"
      service = "stablecoin-heavy"
      [[send_email]]
      name = "SEND_EMAIL"
      [triggers]
      crons = ["*/15 * * * *"]
    `);

    expect([...result.bindings]).toEqual([
      ["CORS_ORIGIN", { source: "[vars]", type: "string" }],
      ["SELF_URL", { source: "[vars]", type: "string" }],
      ["DB", { source: "[[d1_databases]]", type: "D1Database" }],
      ["SAFETY_CAPTURE_ARCHIVE", { source: "[[r2_buckets]]", type: "R2Bucket" }],
      ["HEAVY_EXECUTOR", { source: "[[services]]", type: "Fetcher" }],
      ["SEND_EMAIL", { source: "[[send_email]]", type: "SendEmail" }],
    ]);
    expect([...result.duplicates]).toEqual([]);
    expect(result.unsupported).toEqual([]);
  });
});
