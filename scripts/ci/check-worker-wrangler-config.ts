import { assignmentKey, buildAssignmentMap, parseAssignments, unquote } from "../lib/wrangler-toml.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";
import { readCloudflareResult } from "../lib/cloudflare-pages-r2.ts";
import { isRecord } from "@shared/lib/type-guards";
import account from "./cloudflare-account-state-manifest.json";
import type { ScheduledWorkerRole } from "@shared/lib/scheduled-runner-registry";
import { API_HOSTNAME, OPS_API_HOSTNAME, SITE_API_HOSTNAME, API_ORIGIN, SITE_API_ORIGIN, SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { parse as parseYaml } from "yaml";

const EXPECTED_CUSTOM_DOMAINS = [API_HOSTNAME, OPS_API_HOSTNAME, SITE_API_HOSTNAME].sort();
const SHARED_RULE_GLOBS: Record<string, string> = {
  CompiledWasm: "**/*.wasm",
  Data: "**/*.ttf",
};
// Only Heavy reaches the packed lossless catalog (`#pharos-full-catalog`), so
// only Heavy ships it as a Text module; on public the rule could only mask a
// regression that `check:worker-package` proves absent.
const EXPECTED_RULE_GLOBS_BY_ROLE: Record<ScheduledWorkerRole, Record<string, string>> = {
  public: SHARED_RULE_GLOBS,
  heavy: { ...SHARED_RULE_GLOBS, Text: "**/coins.worker-full.generated.json" },
};
const EXPECTED_ADDRESS_PRICE_PROVIDER_SETTING = "coingecko-onchain-address";
const PAIRED_RUNTIME_FIELDS = [
  { section: "root", key: "compatibility_date" },
  { section: "root", key: "compatibility_flags" },
  { section: "root", key: "minify" },
  { section: "root", key: "keep_names" },
  { section: "root", key: "upload_source_maps" },
  { section: "limits", key: "cpu_ms" },
  { section: "observability", key: "enabled" },
  { section: "observability.logs", key: "enabled" },
  { section: "observability.logs", key: "invocation_logs" },
] as const;

interface TomlAssignment {
  key: string;
  section: string;
  value: string;
}

export interface WorkerWranglerConfigReport {
  failed: boolean;
  issues: string[];
}

interface WorkerWranglerConfigOptions {
  workerRole?: ScheduledWorkerRole;
  requireAccountBindings?: boolean;
}

export function evaluateWorkerWranglerConfig(
  toml: string,
  options: WorkerWranglerConfigOptions = {},
): WorkerWranglerConfigReport {
  const assignments = parseAssignments(toml);
  const issues: string[] = [];
  const role = options.workerRole ?? "public";
  const values = buildAssignmentMap(assignments);
  const expectValue = (section: string, key: string, expected: string) => {
    if (values.get(assignmentKey(section, key)) !== expected) {
      issues.push(`${role} [${section}].${key} must be ${expected}.`);
    }
  };
  expectValue("root", "name", role === "public" ? '"stablecoin-api"' : '"stablecoin-heavy"');
  expectValue("root", "main", role === "public" ? '"src/index.ts"' : '"src/index.heavy.ts"');
  expectValue("version_metadata", "binding", '"CF_VERSION_METADATA"');
  expectValue("d1_databases", "binding", '"DB"');
  expectValue("d1_databases", "database_id", '"8f3f54ca-e035-4cdf-9ec5-a4fbbe48b27a"');
  expectValue("root", "upload_source_maps", "true");
  expectValue("root", "workers_dev", "false");
  expectValue("root", "preview_urls", "false");
  expectValue("limits", "cpu_ms", "300000");
  expectValue("observability", "head_sampling_rate", role === "public" ? "0.1" : "1");
  expectValue("observability", "enabled", "true");
  expectValue("observability.logs", "enabled", "true");
  expectValue("observability.logs", "invocation_logs", "true");
  if (values.has(assignmentKey("vars", "WORKER_V9_WORKFLOW_MODE"))) {
    issues.push(`${role} must not declare retired WORKER_V9_WORKFLOW_MODE.`);
  }
  const workflows = assignments.filter(({ section }) => section === "workflows");
  if (workflows.length > 0) {
    issues.push(`${role} must not declare retired Workflow bindings.`);
  }
  const { rateLimits: mini, email, queue } = account.publicWorker;
  const checkAccount = options.requireAccountBindings || assignments.some(({ section, value }) =>
    section === "send_email" || value.includes("TELEGRAM_MINI_APP_"));
  const queueAssignments = assignments.filter(({ section }) => section.startsWith("queues."));
  if (role === "public") {
    const rateLimits = toml.split(/^\s*\[\[ratelimits\]\].*$/m).slice(1).map((block) => parseAssignments(block));
    const namespaces = rateLimits.map((entries) => unquote(entries.find(({ key }) => key === "namespace_id")?.value));
    for (const [name, limit] of [
      ...(checkAccount ? Object.entries(mini) : []).map(([name, rule]) => [name, rule.limit] as const),
      ["SITE_SESSION_RATE_LIMIT", 90], ["SITE_SOURCE_RATE_LIMIT", 600], ["KEY_PICKUP_RATE_LIMIT", 10],
      ["DONOR_KEY_CLAIM_RATE_LIMIT", 10], ["SAFETY_GRADES_RATE_LIMIT", 60], ["FEEDBACK_PREAUTH_RATE_LIMIT", 20],
      ["API_KEY_LOOKUP_RATE_LIMIT", 300], ["OG_IMAGE_RATE_LIMIT", 120],
    ] as const) {
      const matches = rateLimits.filter((entries) => unquote(entries.find(({ key }) => key === "name")?.value) === name);
      const entries = matches[0] ?? [];
      const namespace = unquote(entries.find(({ key }) => key === "namespace_id")?.value);
      const expectedNamespace = mini[name as keyof typeof mini]?.namespace_id;
      if (matches.length !== 1 || !namespace || !/^\d+$/.test(namespace)
        || (expectedNamespace && namespace !== expectedNamespace)
        || namespaces.filter((value) => value === namespace).length !== 1
        || entries.find(({ section, key }) => section === "ratelimits.simple" && key === "limit")?.value !== String(limit)
        || entries.find(({ section, key }) => section === "ratelimits.simple" && key === "period")?.value !== "60") {
        issues.push(`Public ${name} must declare one unique numeric namespace and a ${limit}/60s simple rate limit.`);
      }
    }
  }
  if (role === "public") {
    if (checkAccount) {
      expectValue("send_email", "name", JSON.stringify(email.name));
      expectValue("send_email", "allowed_sender_addresses", JSON.stringify(email.allowed_sender_addresses));
      if (assignments.filter(({ section }) => section === "send_email").length !== 2) issues.push("Expected one restricted SEND_EMAIL binding.");
    }
    expectValue("queues.producers", "binding", JSON.stringify(queue.name));
    expectValue("queues.producers", "queue", JSON.stringify(queue.queue_name));
    expectValue("queues.consumers", "queue", JSON.stringify(queue.queue_name));
    expectValue("queues.consumers", "max_batch_size", "1");
    expectValue("queues.consumers", "max_batch_timeout", "0");
    expectValue("queues.consumers", "max_concurrency", "1");
    expectValue("queues.consumers", "max_retries", "3");
    expectValue("queues.consumers", "retry_delay", "60");
    expectValue("queues.consumers", "dead_letter_queue", '"pharos-reserve-continuation-dlq"');
    if (queueAssignments.length !== 9) issues.push("Public must declare exactly the bounded reserve Queue producer/consumer.");
    const queueMode = values.get(assignmentKey("vars", "WORKER_RESERVE_QUEUE_MODE"));
    if (queueMode !== '"on"' && queueMode !== '"off"') issues.push('Public WORKER_RESERVE_QUEUE_MODE must be "on" or "off".');
    const catchUpMode = values.get(assignmentKey("vars", "WORKER_SLOT_CATCH_UP_MODE"));
    if (catchUpMode !== '"on"' && catchUpMode !== '"off"') issues.push('Public WORKER_SLOT_CATCH_UP_MODE must be "on" or "off".');
    if (values.has(assignmentKey("vars", "WORKER_V9_QUEUE_MODE"))) {
      issues.push("Public must not declare heavy WORKER_V9_QUEUE_MODE.");
    }
  } else {
    expectValue("queues.producers", "binding", '"V9_CONTINUATION_QUEUE"');
    expectValue("queues.producers", "queue", '"pharos-v9-continuation"');
    expectValue("queues.consumers", "queue", '"pharos-v9-continuation"');
    expectValue("queues.consumers", "max_batch_size", "1");
    expectValue("queues.consumers", "max_batch_timeout", "0");
    expectValue("queues.consumers", "max_concurrency", "1");
    expectValue("queues.consumers", "max_retries", "3");
    expectValue("queues.consumers", "retry_delay", "60");
    expectValue("queues.consumers", "dead_letter_queue", '"pharos-v9-continuation-dlq"');
    if (queueAssignments.length !== 9) issues.push("Heavy must declare exactly the bounded V9 Queue producer/consumer.");
    const v9QueueMode = values.get(assignmentKey("vars", "WORKER_V9_QUEUE_MODE"));
    if (v9QueueMode !== '"on"' && v9QueueMode !== '"off"') issues.push('Heavy WORKER_V9_QUEUE_MODE must be "on" or "off".');
  }
  const services = assignments.filter(({ section }) => section === "services");
  const placement = assignments.filter(({ section }) => section === "placement");
  if (role === "public") {
    expectValue("services", "binding", '"HEAVY_EXECUTOR"');
    expectValue("services", "service", '"stablecoin-heavy"');
    if (services.length !== 2 || services.some(({ key }) => key !== "binding" && key !== "service")) {
      issues.push("Public must declare exactly the HEAVY_EXECUTOR default-fetch service binding (no RPC entrypoint).");
    }
    const mode = values.get(assignmentKey("vars", "PROJECT_TAPE_PLACED_EXECUTOR"));
    if (mode !== '"on"' && mode !== '"off"') {
      issues.push('Public PROJECT_TAPE_PLACED_EXECUTOR must be "on" or "off".');
    }
    if (placement.length > 0) issues.push("Placement belongs only to the heavy fetch executor.");
  } else {
    expectValue("placement", "region", '"aws:eu-central-1"');
    if (placement.length !== 1) issues.push("Heavy placement must declare only the reviewed region hint.");
    if (services.length > 0) issues.push("Heavy must not declare an executor service binding.");
    const deferredMaterialization = values.get(assignmentKey("vars", "SAFETY_V9_DEFERRED_MATERIALIZATION"));
    if (deferredMaterialization !== '"on"' && deferredMaterialization !== '"off"') {
      issues.push('Heavy SAFETY_V9_DEFERRED_MATERIALIZATION must be "on" or "off".');
    }
  }
  if (role === "heavy") {
    expectValue("r2_buckets", "binding", '"SAFETY_CAPTURE_ARCHIVE"');
    expectValue("r2_buckets", "bucket_name", '"pharos-measurements"');
    if (assignments.some(({ section, key }) => section.startsWith("ratelimits") || key === "CORS_ORIGIN")) {
      issues.push("Heavy must not declare HTTP rate-limit or CORS bindings.");
    }
    if (assignments.some(({ section }) => section === "send_email" || section.endsWith(".send_email"))) {
      issues.push("Heavy must not declare send_email bindings.");
    }
  }
  if (role === "public" && assignments.some(({ section, key, value }) =>
    section === "r2_buckets" && key === "binding" && unquote(value) === "SAFETY_CAPTURE_ARCHIVE")) {
    issues.push("Public must not own the accepted Safety capture archive bucket binding.");
  }
  if (role === "public") {
    expectValue("r2_buckets", "binding", '"PUBLIC_SNAPSHOT_ARCHIVE"');
    expectValue("r2_buckets", "bucket_name", '"pharos-public-snapshot-archive"');
  } else if (assignments.some(({ section, key, value }) =>
    section === "r2_buckets" && key === "binding" && unquote(value) === "PUBLIC_SNAPSHOT_ARCHIVE")) {
    issues.push("Heavy must not own the public snapshot archive bucket binding.");
  }
  // Only heavy may load the lossless catalog; public reachability is proven absent
  // by check:worker-package, so an alias there could only mask a regression.
  const catalogAliases = assignments.filter(({ section, key }) => section === "alias" && key === "#pharos-full-catalog");
  if (role === "public" && catalogAliases.length > 0) {
    issues.push("Public Worker must not alias #pharos-full-catalog.");
  } else if (role === "heavy" && (catalogAliases.length !== 1
    || unquote(catalogAliases[0]?.value) !== "./src/lib/full-stablecoin-catalog.ts")) {
    issues.push("Heavy Worker full catalog alias must resolve to ./src/lib/full-stablecoin-catalog.ts.");
  }
  const routes = assignments.filter(({ key }) => key === "routes");
  const rootRoutes = routes.filter(({ section }) => section === "root");
  const nestedRoutes = routes.filter(({ section }) => section !== "root");

  if (role === "heavy" && routes.length > 0) {
    issues.push("Heavy must not declare routes.");
  } else if (role === "public" && rootRoutes.length !== 1) {
    issues.push(`Expected exactly one root routes assignment before any table; found ${rootRoutes.length}.`);
  }
  for (const route of nestedRoutes) {
    issues.push(`routes is owned by [${route.section}] instead of the Wrangler root.`);
  }

  if (role === "public" && rootRoutes.length === 1) {
    const routeEntries = [...rootRoutes[0].value.matchAll(/\{([^{}]+)\}/g)].map((match) => match[1]);
    const customDomains: string[] = [];
    for (const entry of routeEntries) {
      const pattern = unquote(entry.match(/(?:^|,)\s*pattern\s*=\s*("[^"]*")/)?.[1]);
      const isCustomDomain = entry.match(/(?:^|,)\s*custom_domain\s*=\s*(true|false)/)?.[1] === "true";
      if (!pattern) {
        issues.push("Every root routes entry must declare a string pattern.");
      } else if (!isCustomDomain) {
        issues.push(`Route ${pattern} must set custom_domain = true.`);
      } else {
        customDomains.push(pattern);
      }
    }

    const actualDomains = [...customDomains].sort();
    if (JSON.stringify(actualDomains) !== JSON.stringify(EXPECTED_CUSTOM_DOMAINS)) {
      issues.push(
        `Root custom domains must be exactly ${EXPECTED_CUSTOM_DOMAINS.join(", ")}; found ${actualDomains.join(", ") || "none"}.`,
      );
    }
  }

  const ruleSections: TomlAssignment[][] = [];
  let currentRule: TomlAssignment[] | undefined;
  for (const assignment of assignments) {
    if (assignment.section !== "rules") continue;
    if (assignment.key === "type") {
      currentRule = [];
      ruleSections.push(currentRule);
    }
    currentRule?.push(assignment);
  }

  const expectedRuleGlobs = EXPECTED_RULE_GLOBS_BY_ROLE[role];
  const expectedRuleTypes = Object.keys(expectedRuleGlobs).sort();
  const ruleTypes: string[] = [];
  for (const rule of ruleSections) {
    const type = unquote(rule.find(({ key }) => key === "type")?.value);
    if (type) ruleTypes.push(type);
    if (!type) {
      issues.push("Every [[rules]] entry must declare a string type.");
      continue;
    }
    const expectedGlob = Object.hasOwn(expectedRuleGlobs, type) ? expectedRuleGlobs[type] : undefined;
    const globs = rule.find(({ key }) => key === "globs")?.value.match(/^\[\s*(["'])([^"']*)\1\s*,?\s*\]$/);
    if (expectedGlob && globs?.[2] !== expectedGlob) {
      issues.push(`[[rules]] entry ${type} must set globs = ["${expectedGlob}"].`);
    }
    const fallthrough = rule.find(({ key }) => key === "fallthrough")?.value.trim();
    if (fallthrough !== "true") {
      issues.push(`[[rules]] entry ${type} must set fallthrough = true.`);
    }
  }

  const actualRuleTypes = [...ruleTypes].sort();
  if (JSON.stringify(actualRuleTypes) !== JSON.stringify(expectedRuleTypes)) {
    issues.push(
      `${role} asset rules must be exactly ${expectedRuleTypes.join(", ")}; found ${actualRuleTypes.join(", ") || "none"}.`,
    );
  }

  const addressPriceProviderVars = assignments.filter(
    ({ key, section }) => key === "ADDRESS_PRICE_PROVIDERS_ENABLED" && section === "vars",
  );
  const configuredAddressPriceProviderSetting = unquote(addressPriceProviderVars[0]?.value)?.trim();
  if (
    role === "public" && (
      addressPriceProviderVars.length !== 1 ||
      configuredAddressPriceProviderSetting !== EXPECTED_ADDRESS_PRICE_PROVIDER_SETTING
    )
  ) {
    issues.push(
      `Production address-price providers must be exactly ADDRESS_PRICE_PROVIDERS_ENABLED="${EXPECTED_ADDRESS_PRICE_PROVIDER_SETTING}"; ` +
      `found ${configuredAddressPriceProviderSetting || "unset"}.`,
    );
  }

  return { failed: issues.length > 0, issues };
}

export function printWorkerWranglerConfigReport(report: WorkerWranglerConfigReport): void {
  if (!report.failed) {
    console.log(
      "Worker Wrangler configuration check passed (public/heavy ownership, bindings and runtime limits aligned).",
    );
    return;
  }

  console.error("Worker Wrangler configuration is unsafe:");
  for (const issue of report.issues) console.error(`  - ${issue}`);
}

export function checkWorkerWranglerConfig(
  publicPath = resolve(process.cwd(), "worker/wrangler.toml"),
  heavyPath = resolve(process.cwd(), "worker/wrangler.heavy.toml"),
): WorkerWranglerConfigReport {
  const publicToml = readFileSync(publicPath, "utf8");
  const heavyToml = readFileSync(heavyPath, "utf8");
  const publicReport = evaluateWorkerWranglerConfig(publicToml, { requireAccountBindings: true });
  const heavyReport = evaluateWorkerWranglerConfig(heavyToml, { workerRole: "heavy" });
  const issues = [...publicReport.issues, ...heavyReport.issues];
  const publicValues = buildAssignmentMap(parseAssignments(publicToml));
  const heavyValues = buildAssignmentMap(parseAssignments(heavyToml));
  for (const { section, key } of PAIRED_RUNTIME_FIELDS) {
    const field = assignmentKey(section, key);
    if (publicValues.get(field) !== heavyValues.get(field)) issues.push(`Paired runtime configuration differs at ${field}.`);
  }
  // Workflow literals cannot import the runtime owner; guard their projections here.
  const workflowOrigins = {
    "deploy-cloudflare.yml": {
      DIGEST_API_URL: SITE_API_ORIGIN,
      DEPEG_EVENTS_API_URL: SITE_API_ORIGIN,
      PUBLIC_DATASETS_API_URL: SITE_API_ORIGIN,
    },
    "production-canaries.yml": {
      SMOKE_API_BASE: API_ORIGIN,
      SMOKE_API_BASE_URL: API_ORIGIN,
      SMOKE_PAGES_ASSET_URL: SITE_ORIGIN,
      SMOKE_TRANSPORT_API_URL: `${API_ORIGIN.replace(/^https:/, "http:")}/api/health?smoke=transport`,
      SMOKE_TRANSPORT_SITE_API_URL: `${SITE_API_ORIGIN.replace(/^https:/, "http:")}/api/stablecoins?limit=1&smoke=transport`,
    },
  };
  for (const [file, expected] of Object.entries(workflowOrigins)) {
    const workflow = parseYaml(readFileSync(resolve(process.cwd(), ".github/workflows", file), "utf8")) as {
      jobs: Record<string, { steps?: Array<{ env?: Record<string, unknown>; run?: string }> }>;
    };
    const steps = Object.values(workflow.jobs).flatMap((job) => job.steps ?? []);
    const envs = steps.map((step) => step.env ?? {});
    for (const [key, origin] of Object.entries(expected)) {
      const literals = envs.filter((env) => env[key] != null && env[key] !== "").map((env) => env[key]);
      if (literals.length === 0 || literals.some((value) => value !== origin)) {
        issues.push(`${file} ${key} must equal ${origin} from runtime-origins.json.`);
      }
    }
    if (file === "production-canaries.yml" && !steps.some((step) =>
      step.run === `npm run test:smoke-pages-assets -- --mode live --url ${SITE_ORIGIN}`)) {
      issues.push(`${file} live Pages asset command must use ${SITE_ORIGIN} from runtime-origins.json.`);
    }
  }
  return { failed: issues.length > 0, issues };
}

export function comparePublicBindings(settings: unknown, locks: unknown): string[] {
  const { rateLimits, queue, email, archive } = account.publicWorker;
  if (!isRecord(settings) || !Array.isArray(settings.bindings) || !isRecord(locks) || !Array.isArray(locks.rules)) {
    return ["Public Worker settings or archive locks unavailable."];
  }
  const bindings = settings.bindings.filter(isRecord);
  const issues: string[] = [];
  const requireBinding = (name: string, type: string, valid: (binding: Record<string, unknown>) => boolean) => {
    const matches = bindings.filter(binding => binding.name === name);
    if (matches.length !== 1 || matches[0].type !== type || !valid(matches[0])) issues.push(`Public binding drift: ${name}`);
  };
  for (const [name, rule] of Object.entries(rateLimits)) {
    requireBinding(name, "ratelimit", b => String(b.namespace_id) === rule.namespace_id &&
      isRecord(b.simple) && b.simple.limit === rule.limit && b.simple.period === 60);
  }
  requireBinding(email.name, "send_email", b => JSON.stringify(b.allowed_sender_addresses) === JSON.stringify(email.allowed_sender_addresses));
  requireBinding(queue.name, "queue", b => b.queue_name === queue.queue_name);
  requireBinding(archive.name, "r2_bucket", b => b.bucket_name === archive.bucket_name);
  for (const prefix of archive.permanentPrefixes) {
    if (!locks.rules.some(r => isRecord(r) && r.enabled === true && r.prefix === prefix &&
        isRecord(r.condition) && r.condition.type === "Indefinite")) issues.push(`Missing permanent archive lock: ${prefix}`);
  }
  return issues;
}

runDirectCli(import.meta.url, async () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: { execute: { type: "boolean" }, json: { type: "boolean" } },
  });
  if (values.help) return console.log("Usage: npm run check:worker-config -- [--execute] [--json] (live account reads require --execute)");
  const report = checkWorkerWranglerConfig();
  if (values.execute) {
    const token = process.env.CLOUDFLARE_ACCOUNT_STATE_DRIFT_API_TOKEN;
    const id = process.env.CLOUDFLARE_ACCOUNT_ID;
    if (!token || !id) throw new Error("Missing read-only Cloudflare account credentials");
    const read = (path: string) => readCloudflareResult(fetch, token, `/accounts/${encodeURIComponent(id)}/${path}`, "Worker account verification");
    report.issues.push(...comparePublicBindings(
      await read(`workers/scripts/${account.workerCustomDomains.service}/settings`),
      await read(`r2/buckets/${account.publicWorker.archive.bucket_name}/lock`),
    ));
    report.failed = report.issues.length > 0;
  }
  if (values.json) console.log(JSON.stringify(report));
  else printWorkerWranglerConfigReport(report);
  if (report.failed) process.exitCode = 1;
});
