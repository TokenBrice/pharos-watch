import { spawnSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { describe, expect, it, afterEach, vi } from "vitest";
import { collectOpenApiRoutes, END_MARKER, loadOpenapi, renderGeneratedBlock, replaceGeneratedBlock, START_MARKER } from "../maintenance/generate-api-reference.ts";
import { PUBLIC_API_ARTIFACT_ENDPOINTS } from "../lib/public-api-artifact-catalog";
import { readFileSync } from "node:fs";
import {
  assertMonotonicPolicyVersion,
  validatePolicy,
} from "../maintenance/generate-editorial-style.ts";
import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
import { CRON_SCHEDULES, CRON_TRIGGER_SCHEDULES, type CronScheduleKey } from "@shared/lib/cron-jobs";
import { SCHEDULED_SLOT_PLANS, SCHEDULED_TASK_DESCRIPTORS } from "@shared/lib/scheduled-runner-registry";
import {
  loadCronDocTriggers,
  renderCronDocView,
  renderScheduledTaskTopology,
  replaceCronDocView,
  START_MARKER as CRON_START_MARKER,
  END_MARKER as CRON_END_MARKER,
  TASK_START_MARKER,
  TASK_END_MARKER,
} from "../maintenance/generate-cron-doc-view";
import type { DocOwnershipRegistry, DocReference } from "../lib/doc-ownership-registry.mts";
import {
  END_MARKER as RUNBOOK_END_MARKER,
  collectRunbookIndex,
  renderRunbookIndex,
  main,
  START_MARKER as RUNBOOK_START_MARKER,
} from "../maintenance/generate-runbook-index";
import { createTempRepoTracker } from "./helpers/test-state";
import { buildLegacyStablecoinRedirects } from "../maintenance/generate-legacy-stablecoin-redirects";

describe("API reference generated markers", () => {
  it("replaces current markers without changing authored prose", () => {
    expect(replaceGeneratedBlock(`before\n${START_MARKER}\nstale\n${END_MARKER}\nafter`, "fresh"))
      .toBe("before\nfresh\nafter");
  });

  it.each([
    "no generated markers",
    `${START_MARKER}\nmissing end`,
    `missing start\n${END_MARKER}`,
    `${END_MARKER}\nreversed\n${START_MARKER}`,
    "<!-- GENERATED-START: public-endpoints-quick-reference -->\nlegacy\n<!-- GENERATED-END: public-endpoints-quick-reference -->",
  ])("rejects missing, reversed, or retired markers: %s", (doc) => {
    expect(() => replaceGeneratedBlock(doc, "fresh")).toThrow("Could not find a valid generated block");
  });
});

describe("API reference endpoint narratives", () => {
  it("points catalog integration guidance at the canonical Reference document", () => {
    const linked = PUBLIC_API_ARTIFACT_ENDPOINTS.filter((endpoint) => endpoint.description.includes("https://pharos.watch/api/"));
    expect(linked.length).toBeGreaterThan(0);
    for (const endpoint of linked) {
      expect(endpoint.description).toContain("https://pharos.watch/api/reference/#");
      expect(endpoint.description).not.toContain("https://pharos.watch/api/#");
    }
  });

  it("uses catalog descriptions through OpenAPI without a second operation inventory", () => {
    const spec = loadOpenapi();
    const routes = collectOpenApiRoutes(spec);
    const rendered = renderGeneratedBlock(spec);
    for (const endpoint of PUBLIC_API_ARTIFACT_ENDPOINTS) {
      const route = routes.find((candidate) => candidate.path === endpoint.path);
      expect(route?.description).toBe(endpoint.description);
      expect(rendered).toContain(endpoint.description.split(/(?<=[.!?])\s/, 1)[0]);
      expect(endpoint.description).not.toMatch(/\]\((?:\.\/|#)/);
    }
  });

  it("marks the legacy history route and the five retiring mintBurn fields in published OpenAPI", () => {
    const spec = JSON.parse(readFileSync(resolve(ROOT, "public/openapi.json"), "utf8"));
    expect(spec.paths["/api/safety-score-history"].get.deprecated).toBe(true);
    const fields = spec.components.schemas.HealthResponse.properties.mintBurn.properties;
    for (const name of ["latestEventTs", "latestHourlyTs", "freshnessAgeSec", "majorStaleCount", "staleMajorSymbols"]) {
      expect(fields[name]).toHaveProperty("deprecated", true);
    }
  });

  it("uses catalog reference order even when OpenAPI paths arrive in a different order", () => {
    const spec = loadOpenapi();
    const reversed = { ...spec, paths: Object.fromEntries(Object.entries(spec.paths).reverse()) };
    const expected = [...PUBLIC_API_ARTIFACT_ENDPOINTS].sort((a, b) => a.referenceOrder - b.referenceOrder);
    expect(new Set(expected.map((endpoint) => endpoint.referenceOrder)).size).toBe(expected.length);
    expect(collectOpenApiRoutes(reversed).map((route) => route.operationId))
      .toEqual(expected.map((endpoint) => endpoint.operationId));
  });

  it("keeps the Markdown preview compact while linking to the full OpenAPI narrative", () => {
    const spec = loadOpenapi();
    const path = spec.paths["/api/stablecoins"] as { get: { description: string } };
    path.get.description = "One endpoint preview. Detailed contract retained only in the exported description.";
    const rendered = renderGeneratedBlock(spec);
    expect(rendered).toContain("One endpoint preview. [Full endpoint contract](https://pharos.watch/openapi.json#/paths/~1api~1stablecoins/get)");
    expect(rendered).not.toContain("Detailed contract retained only in the exported description.");
    expect(collectOpenApiRoutes(spec).find((route) => route.path === "/api/stablecoins")?.description)
      .toBe(path.get.description);
  });

  it("accepts an operation's narrative and identity directly from OpenAPI", () => {
    const spec = { paths: { "/api/stablecoins": { get: {
      operationId: "catalogIdentity", description: "One authored endpoint narrative.",
    } } } };
    expect(collectOpenApiRoutes(spec)[0]).toMatchObject({
      operationId: "catalogIdentity", description: "One authored endpoint narrative.",
    });
    expect(() => collectOpenApiRoutes({ paths: { "/api/stablecoins": { get: {
      operationId: "catalogIdentity",
    } } } })).toThrow("Missing description for GET /api/stablecoins");
  });
});

describe("generate-api-reference check mode", () => {
  it("checks stale and current generated API blocks without writing the document", () => {
    // Keep both the filesystem mocks and exit status out of Vitest's shared
    // process. Use a path-specific read, not a next-call mock that a loader can
    // consume. One probe process covers both fixtures: main() is re-entrant and
    // the per-probe exit status is captured before the next fixture is patched.
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
      import fs from "node:fs";
      import { resolve } from "node:path";
      import { syncBuiltinESMExports } from "node:module";
      import * as generator from ${JSON.stringify(pathToFileURL(resolve("scripts/maintenance/generate-api-reference.ts")).href)};
      const docPath = resolve("docs/api-reference.md");
      const readFileSync = fs.readFileSync;
      const writeFileSync = fs.writeFileSync;
      const originalDocument = readFileSync(docPath, "utf8");
      const results = [];
      for (const modified of [true, false]) {
        const block = modified
          ? generator.START_MARKER + "\\nmodified generated content\\n" + generator.END_MARKER
          : generator.renderGeneratedBlock(generator.loadOpenapi());
        const fixture = "hand-authored prefix\\n" + block + "\\nhand-authored suffix";
        let writes = 0;
        fs.readFileSync = (path, ...args) => path === docPath ? fixture : readFileSync(path, ...args);
        fs.writeFileSync = () => { writes++; };
        syncBuiltinESMExports();
        process.exitCode = undefined;
        generator.main(true);
        results.push({ modified, status: process.exitCode ?? 0, writes, unchanged: readFileSync(docPath, "utf8") === originalDocument });
        fs.writeFileSync = writeFileSync;
      }
      console.log("@PROBE@" + JSON.stringify(results));
    `], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(result.error).toBeUndefined();
    const output = `${String(result.stdout)}${String(result.stderr)}`;
    expect(output).toContain("docs/api-reference.md is out of date");
    expect(output).toContain("docs/api-reference.md is current");
    const probe = String(result.stdout).split("\n").find((line) => line.startsWith("@PROBE@"));
    expect(JSON.parse(probe!.slice("@PROBE@".length))).toEqual([
      { modified: true, status: 1, writes: 0, unchanged: true },
      { modified: false, status: 0, writes: 0, unchanged: true },
    ]);
  });
});

type MutablePolicy = Record<string, unknown> & {
  version: string;
  oneLineDirective: string;
  registers: Array<Record<string, unknown>>;
  rules: Array<Record<string, unknown>>;
};

function readPolicy(): ReturnType<typeof validatePolicy> {
  const markdown = readFileSync(resolve(process.cwd(), "docs/editorial-style.md"), "utf8");
  expect(markdown).toContain("shared/data/editorial-policy.json");
  return validatePolicy(readFileSync(resolve(process.cwd(), "shared/data/editorial-policy.json"), "utf8"));
}

function clonePolicy(policy: ReturnType<typeof validatePolicy>): MutablePolicy {
  return JSON.parse(JSON.stringify(policy)) as MutablePolicy;
}

/** Next MINOR above the committed policy, so these probes never go stale on a real bump. */
function bumpedVersion(policy: ReturnType<typeof validatePolicy>): string {
  const [major, minor] = policy.version.split(".");
  return `${major}.${Number(minor) + 1}`;
}

describe("editorial policy generator", () => {
  it("requires a monotonic version bump for semantic changes", () => {
    const current = readPolicy();
    const changed = clonePolicy(current);
    const firstPattern = (changed.rules[0]!.patterns as Array<Record<string, unknown>>)[0]!;
    firstPattern.source = `${String(firstPattern.source)}(?:)`;
    expect(() => assertMonotonicPolicyVersion(current, changed as unknown as ReturnType<typeof validatePolicy>)).toThrow(
      /semantic policy changes require a version above/,
    );

    changed.version = bumpedVersion(current);
    expect(() => assertMonotonicPolicyVersion(current, changed as unknown as ReturnType<typeof validatePolicy>)).not.toThrow();
  });

  it("requires new rules to declare the version that introduced them", () => {
    const current = readPolicy();
    const next = clonePolicy(current);
    next.version = bumpedVersion(current);
    const added = JSON.parse(JSON.stringify(next.rules[0])) as Record<string, unknown>;
    added.id = "new-test-rule";
    added.introducedIn = "0.9";
    next.rules.push(added);
    const validated = validatePolicy(JSON.stringify(next));
    expect(() => assertMonotonicPolicyVersion(current, validated)).toThrow(
      new RegExp(`must set introducedIn to policy version ${next.version.replace(".", "\\.")}`),
    );

    added.introducedIn = next.version;
    expect(() =>
      assertMonotonicPolicyVersion(current, validatePolicy(JSON.stringify(next))),
    ).not.toThrow();
  });

  it("does not allow an existing rule's introducedIn history to be rewritten", () => {
    const current = readPolicy();
    const next = clonePolicy(current);
    next.version = bumpedVersion(current);
    next.rules[0]!.introducedIn = "0.9";
    expect(() =>
      assertMonotonicPolicyVersion(current, validatePolicy(JSON.stringify(next))),
    ).toThrow(/must keep introducedIn/);
  });

  it.each([
    ["duplicate rule ids", (candidate: MutablePolicy) => {
      candidate.rules[1]!.id = candidate.rules[0]!.id;
    }, /Duplicate rule id/],
    ["invalid regular expressions", (candidate: MutablePolicy) => {
      (candidate.rules[0]!.patterns as Array<Record<string, unknown>>)[0]!.source = "[";
    }, /uncompilable pattern/],
    ["non-global regular expressions", (candidate: MutablePolicy) => {
      (candidate.rules[0]!.patterns as Array<Record<string, unknown>>)[0]!.flags = "i";
    }, /global/],
    ["unknown register references", (candidate: MutablePolicy) => {
      (candidate.rules[0]!.severity as Record<string, unknown>).byRegister = { "not-a-register": "hard" };
    }, /unknown register/],
    ["unknown exception references", (candidate: MutablePolicy) => {
      candidate.rules[0]!.exceptions = ["not-a-policy-exception"];
    }, /unknown exception/],
    ["missing prompt labels", (candidate: MutablePolicy) => {
      candidate.rules[0]!.promptLabel = "";
    }, /needs a promptLabel/],
    ["missing violating examples", (candidate: MutablePolicy) => {
      (candidate.rules[0]!.examples as Record<string, unknown>).violating = [];
    }, /needs at least one violating example/],
    ["ambiguous versions", (candidate: MutablePolicy) => {
      candidate.version = "1.01";
    }, /unambiguous MAJOR.MINOR/],
    ["missing introducedIn", (candidate: MutablePolicy) => {
      delete candidate.rules[0]!.introducedIn;
    }, /needs an unambiguous MAJOR.MINOR introducedIn/],
  ])("rejects %s", (_name, mutate, expected) => {
    const candidate = clonePolicy(readPolicy());
    mutate(candidate);
    expect(() => validatePolicy(JSON.stringify(candidate))).toThrow(expected);
  });
});

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const triggers = loadCronDocTriggers(ROOT);

describe("generate-cron-doc-view", () => {
  it("projects every slot once with its registry role and deployed aliases", () => {
    const block = renderCronDocView(triggers);
    for (const key of Object.keys(CRON_SCHEDULES) as CronScheduleKey[]) {
      const plan = SCHEDULED_SLOT_PLANS[key];
      const cadence = CRON_SCHEDULE_CADENCES[key];
      const physical = CRON_TRIGGER_SCHEDULES[key].map((expression) => `\`${expression}\``).join("<br>");
      const row = `| \`${plan.scheduleKey}\` | \`${plan.schedule}\` | ${cadence.intervalSec} / ${cadence.offsetSec} | ${physical} | ${plan.worker} |`;
      expect(block.split("\n").filter((line) => line === row)).toHaveLength(1);
      for (const expression of plan.triggerSchedules) expect(triggers[plan.worker]).toContain(expression);
    }
    expect(block.split("\n").filter((line) => line.startsWith("| `"))).toHaveLength(Object.keys(CRON_SCHEDULES).length);
  });

  it("projects every executable task with its chain position and descriptor policies", () => {
    const block = renderScheduledTaskTopology();
    const rows = block.split("\n").filter((line) => line.startsWith("| `"));
    expect(rows).toHaveLength(SCHEDULED_TASK_DESCRIPTORS.length);
    for (const descriptor of SCHEDULED_TASK_DESCRIPTORS) {
      const matches = rows.filter((row) => row.startsWith(`| \`${descriptor.scheduleKey}\` | \`${descriptor.job}\` |`));
      expect(matches).toHaveLength(1);
      expect(matches[0]).toContain(`| ${descriptor.maxConnections} | ${descriptor.timeoutMs / 1_000} |`);
      expect(matches[0]).toContain(descriptor.chainIndex == null
        ? `side stage, task ${descriptor.taskIndex + 1}`
        : `chain ${descriptor.chainIndex + 1}, task ${descriptor.taskIndex + 1}`);
    }
    expect(block).toContain("at most four authoritative production edits");
    expect(block).toContain("300-second timeout");
    expect(block).toContain("30 / 3");
    expect(block).toContain("admission evidence required");
    expect(block).toContain("DEX publication slot");
    expect(block).toContain("Monday UTC");
    expect(block).toContain("not leased by the scheduled wrapper");
  });

  it("inserts and independently refreshes generated blocks in their owning documents", () => {
    const doc = "# Worker Infrastructure\n\n## Cron Scheduling\n\nAuthored scheduling.\n";
    const appendix = "# Runtime Contracts Appendix\n\n## Cron Scheduling\n\nAuthored lifecycle.\n";
    const cadence = renderCronDocView(triggers);
    const tasks = renderScheduledTaskTopology();
    const nextDoc = replaceCronDocView(doc, cadence);
    const nextAppendix = replaceCronDocView(appendix, tasks, "tasks");
    for (const marker of [CRON_START_MARKER, CRON_END_MARKER]) {
      expect(nextDoc.split(marker)).toHaveLength(2);
      expect(nextAppendix).not.toContain(marker);
    }
    for (const marker of [TASK_START_MARKER, TASK_END_MARKER]) {
      expect(nextAppendix.split(marker)).toHaveLength(2);
      expect(nextDoc).not.toContain(marker);
    }
    expect(nextDoc).toContain("Authored scheduling.");
    expect(nextAppendix).toContain("Authored lifecycle.");
    expect(nextAppendix.indexOf(TASK_END_MARKER)).toBeLessThan(nextAppendix.indexOf("## Cron Scheduling"));
    expect(replaceCronDocView(nextDoc, cadence)).toBe(nextDoc);
    expect(replaceCronDocView(nextAppendix, tasks, "tasks")).toBe(nextAppendix);
  });

  it("rejects missing, reversed or duplicate generated-task markers", () => {
    const tasks = renderScheduledTaskTopology();
    for (const doc of [
      TASK_START_MARKER,
      TASK_END_MARKER,
      `${TASK_END_MARKER}\n${TASK_START_MARKER}`,
      `${tasks}\n${TASK_START_MARKER}`,
      `${tasks}\n${TASK_END_MARKER}`,
    ]) {
      expect(() => replaceCronDocView(doc, tasks, "tasks")).toThrow("Expected exactly one complete scheduled-task-topology");
    }
    expect(() => replaceCronDocView("no insertion heading", tasks, "tasks")).toThrow("Cron Scheduling");
  });
});

const roots = createTempRepoTracker("runbook-index");

function registryWith(...references: DocReference[]): DocOwnershipRegistry {
  return { mappings: [{ id: "existing-owner", label: "Existing owner", risk: "low", sources: ["docs/runbooks/**"], docs: references }] };
}

const procedure: DocReference = {
  path: "docs/runbooks/opaque-name.md",
  runbook: { label: "Reviewed operator task", kind: "procedure" },
};

describe("runbook index generator", () => {
  afterEach(() => { roots.cleanup(); vi.restoreAllMocks(); });

  it("renders selector and required runbook metadata once across repeated reading modes", () => {
    const registry = registryWith();
    const mapping = registry.mappings![0];
    mapping.reading = [{ sources: ["worker/**"], local: [procedure], contract: [procedure],
      required: [{ ...procedure, path: "docs/runbooks/required.md", runbook: { label: "Required recovery", kind: "symptom" } }] }];
    mapping.required = [procedure];
    const entries = collectRunbookIndex(registry);
    expect(entries).toHaveLength(2);
    expect(renderRunbookIndex(entries)).toContain("| procedure | [Reviewed operator task](./runbooks/opaque-name.md) |");
    expect(renderRunbookIndex(entries)).toContain("| symptom | [Required recovery](./runbooks/required.md) |");
    mapping.reading[0].contract = [{ ...procedure, runbook: { label: "Conflicting label", kind: "procedure" } }];
    expect(() => collectRunbookIndex(registry)).toThrow("Duplicate runbook index metadata");
  });

  it("writes its owned output and check mode detects drift without rewriting", () => {
    const fixture = roots.makeRoot();
    roots.writeText(fixture, "docs/doc-ownership.json", JSON.stringify(registryWith(procedure)));
    roots.writeText(fixture, procedure.path, "# Reviewed operator task\n");
    roots.writeText(fixture, "docs/README.md", `before\n${RUNBOOK_START_MARKER}\n${RUNBOOK_END_MARKER}\nafter\n`);
    vi.spyOn(console, "log").mockImplementation(() => {});
    main([], fixture);
    const generated = readFileSync(resolve(fixture, "docs/README.md"), "utf8");
    expect(generated).toContain("Reviewed operator task");
    expect(() => main(["--check"], fixture)).not.toThrow();
    roots.writeText(fixture, "docs/README.md", generated.replace("Reviewed operator task", "stale"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("stale-output exit"); });
    expect(() => main(["--check"], fixture)).toThrow("stale-output exit");
    expect(readFileSync(resolve(fixture, "docs/README.md"), "utf8")).toContain("[stale]");
  });
});

describe("legacy stablecoin redirect generation", () => {
  it("preserves historical identities after provider removal and imports retirement policy", () => {
    expect(buildLegacyStablecoinRedirects(
      [{ id: "usdc-circle" }, { id: "usdt-tether", llamaId: "1" }, { id: "usd-dinari", llamaId: "465" }],
      { "2": "/stablecoin/usdc-circle/", "cg-usdc": "/stablecoin/usdc-circle/", "cg-dinari-usd": "/stablecoin/usd-dinari/" },
      "/stablecoin/retired-coin/* /coverage/ 301\n/stablecoin/retired-coin /coverage/ 301\n/stablecoin/retired-usd /stablecoins/usd/ 301\n/stablecoin/dead-coin /cemetery/#dead-coin-usd-2024-01 301\n",
    )).toEqual({
      "1": "/stablecoin/usdt-tether/",
      "2": "/stablecoin/usdc-circle/",
      "465": "/stablecoin/usd-dinari/",
      "cg-dinari-usd": "/stablecoin/usd-dinari/",
      "cg-usdc": "/stablecoin/usdc-circle/",
      "dead-coin": "/cemetery/#dead-coin-usd-2024-01",
      "retired-coin": "/coverage/",
      "retired-usd": "/stablecoins/usd/",
    });
  });

  it("fails closed for conflicting identities, dead targets, unsafe paths and current aliases", () => {
    const source = [{ id: "usdc-circle", llamaId: "2" }, { id: "usdt-tether" }];
    expect(() => buildLegacyStablecoinRedirects(source, { "2": "/stablecoin/usdt-tether/" }, ""))
      .toThrow("Conflicting");
    const invalidHistories: Record<string, string>[] = [
      { "9": "/stablecoin/not-tracked/" },
      { "9": "https://evil.example/" },
      { "9": "/stablecoins/../admin/" },
      { "9": "/cemetery/#<script>" },
      { "../admin": "/coverage/" },
      { "usdc-circle": "/coverage/" },
    ];
    for (const historical of invalidHistories) {
      expect(() => buildLegacyStablecoinRedirects(source, historical, "")).toThrow("Invalid");
    }
  });
});
