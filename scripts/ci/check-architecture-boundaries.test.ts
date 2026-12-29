import { realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkArchitectureBoundaries } from "./check-architecture-boundaries";
import { reportViolations } from "../lib/report-violations.mts";
import { createTempRepoTracker } from "../__tests__/helpers/test-state";

const { cleanup, makeRoot, writeText } = createTempRepoTracker("pharos-architecture-boundaries");
afterEach(cleanup);

function fixture() {
  const root = makeRoot();
  writeText(root, "tsconfig.json", JSON.stringify({ compilerOptions: {
    target: "ES2022", module: "ESNext", moduleResolution: "Bundler", resolveJsonModule: true,
    paths: { "@/*": ["./src/*"], "@shared/*": ["./shared/*"], "repo/*": ["./*"], "transport": ["./worker/src/lib/fetch-retry.ts"] },
  } }));
  return root;
}

function contractsFixture(entry: string) {
  const root = fixture();
  writeText(root, "package.json", JSON.stringify({ workspaces: ["shared/contracts"] }));
  writeText(root, "shared/contracts/package.json", JSON.stringify({ name: "@pharos/contracts", exports: { [`./${entry}`]: `./${entry}.ts` } }));
  return root;
}

const ADAPTER = "worker/src/cron/reserve-adapters/example.ts";
const SCRUBBER = "src/lib/api-key-verification-url.ts";
const ANALYTICS = "src/components/google-analytics.tsx";
const LIGHT = "src/lib/api-query-domains/stability-light.ts";

type Rule = NonNullable<Parameters<typeof checkArchitectureBoundaries>[1]>[number];
const expectNoViolations = (root: string, rule: Rule) => expect(checkArchitectureBoundaries(root, [rule])).toEqual([]);

function expectFetchRetryViolation(root: string, source: string) {
  writeText(root, "worker/src/lib/fetch-retry.ts", source);
  expectViolation(root, "reserve-network", `reserve-network: ${ADAPTER} -> worker/src/lib/fetch-retry.ts: forbidden dependency`);
}

const expectViolation = (root: string, rule: Rule, violation: string) => expect(checkArchitectureBoundaries(root, [rule])).toEqual([violation]);

describe("resolved architecture boundaries", () => {
  it("keeps JSON machine-readable and escapes GitHub annotation properties and messages", () => {
    const violations = [{ rule: "routes", file: "a,b.ts", line: 4, column: 2, message: "line\n100%", fix: "move helper" }];
    let stdout = "", stderr = "";
    expect(reportViolations({
      guard: "architecture", violations, json: true, githubActions: true,
      stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } },
    })).toBe(1);
    expect(JSON.parse(stdout)).toEqual({ guard: "architecture", violations });
    expect(stderr).toBe("::error file=a%2Cb.ts,line=4,col=2::[routes] line%0A100%25 (fix: move helper)\n");
  });

  it("traces dynamic imports from both TypeScript module formats", () => {
    const root = fixture();
    writeText(root, "src/app/content.mts", "export const x = 1;");
    for (const ext of ["mts", "cts"]) {
      writeText(root, `src/hooks/use-content.${ext}`, 'export const load = () => import("../app/content.mjs");');
    }
    expect(checkArchitectureBoundaries(root, ["frontend-routes"])).toEqual(["cts", "mts"].map((ext) =>
      `frontend-routes: src/hooks/use-content.${ext} -> src/app/content.mts: forbidden dependency`));
  });

  it("enforces route boundaries with canonical diagnostics through a symlinked repository root", () => {
    const root = fixture();
    const linkedRoot = join(makeRoot(), "repository");
    symlinkSync(root, linkedRoot, "junction");
    writeText(root, "src/components/card.ts", 'export { value } from "@shared/lib/content";');
    writeText(root, "shared/lib/content.ts", 'export { value } from "../../src/app/learn/content";');
    writeText(root, "src/app/learn/content.ts", "export const value = 1;");
    const expected = [
      "frontend-routes: src/components/card.ts -> shared/lib/content.ts -> src/app/learn/content.ts: forbidden dependency",
    ];
    expect(checkArchitectureBoundaries(realpathSync(root), ["frontend-routes"])).toEqual(expected);
    expect(checkArchitectureBoundaries(linkedRoot, ["frontend-routes"])).toEqual(expected);
  });

  it("rejects a nested adapter's aliased transport re-export but permits the approved request gateway", () => {
    const root = fixture();
    writeText(root, ADAPTER, 'export { request } from "./nested/helper";');
    writeText(root, "worker/src/cron/reserve-adapters/nested/helper.ts", 'export { request } from "transport";');
    writeText(root, "worker/src/lib/fetch-retry.ts", 'export const request = fetch;');
    expect(checkArchitectureBoundaries(root, ["reserve-network"])).toEqual(expect.arrayContaining([
      expect.stringContaining("worker/src/lib/fetch-retry.ts: forbidden dependency"),
    ]));
    writeText(root, "worker/src/cron/reserve-adapters/nested/helper.ts", 'export { request } from "../request";');
    writeText(root, "worker/src/cron/reserve-adapters/request.ts", 'export { request } from "transport";');
    expectNoViolations(root, "reserve-network");
  });

  it.each([
    'const request = fetch; export const run = () => request("url");',
    'const g = globalThis; const request = g["fetch"]; export { request };',
    'const { fetch: request } = globalThis; export { request };',
    'export const request = globalThis["fet" + "ch"];',
    'export const run = () => new WebSocket("url");',
  ])("rejects acquisition of network capabilities: %s", (source) => {
    const root = fixture();
    writeText(root, ADAPTER, 'export { run } from "@shared/lib/helper";');
    writeText(root, "shared/lib/helper.ts", source);
    expectViolation(root, "reserve-network", `reserve-network: ${ADAPTER} -> shared/lib/helper.ts: network capability`);
  });

  it("permits comments, type-only edges, and locally shadowed network names", () => {
    const root = fixture();
    writeText(root, ADAPTER, `
      import type { Secret } from "../../daily-digest";
      export type { Secret } from "../../daily-digest";
      // fetch("not executable"); import("../../daily-digest")
      export function run(window: string, fetch: () => number) { return window[0] + fetch(); }
      export const label = "api.openai.com fetch()";
    `);
    expectNoViolations(root, "reserve-network");
  });

  it("rejects relative route reachability through a shared re-export and accepts the content-layer cutover", () => {
    const root = fixture();
    writeText(root, "src/components/card.ts", 'export { value } from "@shared/lib/content";');
    writeText(root, "shared/lib/content.ts", 'export { value } from "../../src/app/learn/content";');
    writeText(root, "src/app/learn/content.ts", "export const value = 1;");
    expectViolation(root, "frontend-routes", "frontend-routes: src/components/card.ts -> shared/lib/content.ts -> src/app/learn/content.ts: forbidden dependency");
    writeText(root, "shared/lib/content.ts", "export const value = 1;");
    expectNoViolations(root, "frontend-routes");
  });

  it("follows workspace exports to forbidden route dependencies", () => {
    const root = contractsFixture("content");
    writeText(root, "src/components/card.ts", 'export { value } from "@pharos/contracts/content";');
    writeText(root, "shared/contracts/content.ts", 'export { value } from "../../src/app/learn/content";');
    writeText(root, "src/app/learn/content.ts", "export const value = 1;");
    expectViolation(root, "frontend-routes", "frontend-routes: src/components/card.ts -> shared/contracts/content.ts -> src/app/learn/content.ts: forbidden dependency");
  });

  it("fails closed on an unexported workspace dependency", () => {
    const root = contractsFixture("public");
    writeText(root, "shared/contracts/public.ts", "export const value = 1;");
    writeText(root, "src/components/card.ts", 'export { value } from "@pharos/contracts/private";');
    expectViolation(root, "frontend-routes", "frontend-routes: src/components/card.ts: unresolved dependency @pharos/contracts/private: Unresolved workspace export @pharos/contracts/private: subpath is not exported");
  });

  it("rejects route-owned script content registries, while permitting an index re-export", () => {
    const root = fixture();
    writeText(root, "src/lib/content.ts", "export const value = 1;");
    writeText(root, "src/app/learn/mechanisms/content/index.ts", 'export { value } from "@/lib/content";');
    expectNoViolations(root, "frontend-routes");
    writeText(root, "src/app/learn/mechanisms/content/nested/article.ts", "export const value = 1;");
    expectViolation(root, "frontend-routes", "frontend-routes: src/app/learn/mechanisms/content/nested/article.ts: route-owned content registry");
  });

  it.each(['import("../../lib/fetch-retry")', 'require("../../lib/fetch-retry")'])("rejects executable transport loading via %s", (load) => {
    const root = fixture();
    writeText(root, ADAPTER, `export const run = () => ${load};`);
    expectFetchRetryViolation(root, "export const run = () => 1;");
    writeText(root, ADAPTER, "export const run = () => 1;");
    expectNoViolations(root, "reserve-network");
  });

  it("requires the analytics entry to reach a schema-free verification scrubber", () => {
    const root = fixture();
    writeText(root, ANALYTICS, 'export { scrub } from "@/lib/api-key-verification-url";');
    writeText(root, SCRUBBER, 'export { scrub } from "@shared/lib/bridge";');
    writeText(root, "shared/lib/bridge.ts", 'export { scrub } from "../types/index";');
    writeText(root, "shared/types/index.ts", "export const scrub = () => 1;");
    expectViolation(root, "verification-url", `verification-url: ${SCRUBBER} -> shared/lib/bridge.ts -> shared/types/index.ts: forbidden dependency`);
    writeText(root, SCRUBBER, "export const scrub = () => 1;");
    expectNoViolations(root, "verification-url");
    writeText(root, ANALYTICS, "export const render = () => 1;");
    expectViolation(root, "verification-url", `verification-url: google-analytics must reach ${SCRUBBER}`);
  });

  it("keeps the verification scrubber out of workspace contracts while erasing type-only edges", () => {
    const root = contractsFixture("api-meta");
    writeText(root, ANALYTICS, 'export { scrub } from "@/lib/api-key-verification-url";');
    writeText(root, SCRUBBER, 'export { scrub } from "@pharos/contracts/api-meta";');
    writeText(root, "shared/contracts/api-meta.ts", "export const scrub = () => 1; export type Meta = string;");
    expectViolation(root, "verification-url", `verification-url: ${SCRUBBER} -> shared/contracts/api-meta.ts: forbidden dependency`);
    writeText(root, SCRUBBER, 'import type { Meta } from "@pharos/contracts/api-meta"; export const scrub = () => 1;');
    expectNoViolations(root, "verification-url");
  });

  it("rejects transitive full stability schemas but erases type-only imports", () => {
    const root = fixture();
    writeText(root, LIGHT, 'export const load = () => import("@shared/lib/bridge");');
    writeText(root, "shared/lib/bridge.ts", 'export * from "../types/stability";');
    writeText(root, "shared/types/stability.ts", "export const schema = {};");
    expectViolation(root, "stability-light", `stability-light: ${LIGHT} -> shared/lib/bridge.ts -> shared/types/stability.ts: forbidden dependency`);
    writeText(root, LIGHT, 'import type { Schema } from "@shared/types/stability"; export const parse = () => 1;');
    expectNoViolations(root, "stability-light");
  });

  it("rejects zod package subpaths reached by a lightweight contract", () => {
    const root = fixture();
    writeText(root, LIGHT, 'export { schema } from "./bridge";');
    writeText(root, "src/lib/api-query-domains/bridge.ts", 'export { schema } from "zod/v4";');
    writeText(root, "node_modules/zod/package.json", JSON.stringify({ name: "zod", exports: { "./v4": "./v4/index.js" } }));
    writeText(root, "node_modules/zod/v4/index.js", "export const schema = {};");
    expectViolation(root, "stability-light", `stability-light: ${LIGHT} -> src/lib/api-query-domains/bridge.ts -> package:zod: forbidden dependency`);
  });

  it("rejects zod and policy data reached from definition copy", () => {
    const root = fixture();
    writeText(root, "node_modules/zod/package.json", '{"name":"zod"}');
    writeText(root, "node_modules/zod/index.js", "");
    writeText(root, "shared/data/safety-score-v9/policy.json", "{}");
    for (const file of ["lib/glossary.ts", "lib/methodology-context.ts", "components/methodology-hint.tsx", "components/term.tsx"]) {
      writeText(root, `src/${file}`, "export {};");
    }
    writeText(root, "src/lib/definitions.ts", 'import "zod"; import "@shared/data/safety-score-v9/policy.json";');
    expect(checkArchitectureBoundaries(root, ["definitions-light"])).toEqual(["package:zod", "shared/data/safety-score-v9/policy.json"].map(
      (target) => `definitions-light: src/lib/definitions.ts -> ${target}: forbidden dependency`));
  });

  it("resolves import-equals and refuses escaped require loaders", () => {
    const root = fixture();
    writeText(root, ADAPTER, 'import transport = require("../../lib/fetch-retry"); export { transport };');
    expectFetchRetryViolation(root, "export const run = () => 1;");
    writeText(root, ADAPTER, 'const load = require; export const run = () => load("../../lib/fetch-retry");');
    expectViolation(root, "reserve-network", `reserve-network: ${ADAPTER}: non-literal executable dependency (escaped require)`);
  });

  it.each(['import("./missing")', 'require(target)', 'import("node:not-a-real-builtin")'])("fails closed on unresolved graph edges: %s", (load) => {
    const root = fixture();
    writeText(root, ADAPTER, `export const run = (target: string) => ${load};`);
    expect(checkArchitectureBoundaries(root, ["reserve-network"])).toEqual([
      expect.stringMatching(/reserve-network: .*: (unresolved dependency|non-literal executable dependency)/),
    ]);
  });

  it("expands template imports rather than hiding executable dependencies", () => {
    const root = fixture();
    writeText(root, ADAPTER, 'export const load = (id: string) => import(`../../lib/${id}.ts`);');
    writeText(root, "worker/src/lib/safe.ts", "export const value = 1;");
    expectNoViolations(root, "reserve-network");
    expectFetchRetryViolation(root, "export const value = 1;");
  });
});

describe("Telegram public surface", () => {
  it.each([
    "worker/src/telegram/webhook/telegram-webhook-private.ts",
    "worker/src/telegram/commands/private.ts",
    "worker/src/telegram/callbacks/private.ts",
    "worker/src/telegram/common/private.ts",
    "worker/src/cron/telegram/target-plans/private.ts",
    "worker/src/telegram/store/private.ts",
  ].flatMap((target) => [
    [`import { value } from "repo/${target}"; export { value };`, target],
    [`export const load = () => import("repo/${target}");`, target],
    [`export { value } from "repo/${target}";`, target],
    [`import type { Value } from "repo/${target}"; export type Result = Value;`, target],
    [`export type { Value } from "repo/${target}";`, target],
    [`import { type Value } from "repo/${target}"; export type Result = Value;`, target],
    [`export { type Value } from "repo/${target}";`, target],
    [`export type Result = import("repo/${target}").Value;`, target],
  ]))("rejects an external deep edge: %s", (source, target) => {
    const root = fixture();
    writeText(root, "worker/src/lib/consumer.ts", source);
    writeText(root, target, "export const value = 1; export type Value = number;");
    expectViolation(root, "telegram-public-surface", `telegram-public-surface: worker/src/lib/consumer.ts -> ${target}: forbidden dependency`);
  });

  it.each([
    "worker/src/telegram/webhook/telegram-webhook.ts",
  ])("permits the exact registered entry %s and its internal dependencies", (target) => {
    const root = fixture();
    writeText(root, "worker/src/routes/messaging-routes.ts", `export const load = () => import("repo/${target}");`);
    writeText(root, target, 'export { value } from "repo/worker/src/telegram/store/private";');
    writeText(root, "worker/src/telegram/store/private.ts", "export const value = 1;");
    expectNoViolations(root, "telegram-public-surface");
    writeText(root, "worker/src/lib/unregistered.ts", `export * from "repo/${target}";`);
    expectViolation(root, "telegram-public-surface", `telegram-public-surface: worker/src/lib/unregistered.ts -> ${target}: forbidden dependency`);
  });

  it("permits core-to-cron imports and unrelated shared infrastructure", () => {
    const root = fixture();
    writeText(root, "worker/src/telegram/webhook/telegram-webhook.ts", `
      export { value } from "../../cron/telegram/target-plans/private";
      export type { Value } from "@shared/lib/infrastructure";
    `);
    writeText(root, "worker/src/cron/telegram/target-plans/private.ts", 'export { value } from "../../../telegram/store/private";');
    writeText(root, "worker/src/telegram/store/private.ts", "export const value = 1;");
    writeText(root, "worker/src/lib/consumer.ts", 'export { value } from "@shared/lib/infrastructure";');
    writeText(root, "shared/lib/infrastructure.ts", "export const value = 1; export type Value = number;");
    writeText(root, "worker/src/routes/messaging-routes.ts", 'export { value } from "../telegram/webhook/telegram-webhook";');
    expectNoViolations(root, "telegram-public-surface");
  });

  it("keeps wrapper checks on digest formatting without granting transport access", () => {
    const root = fixture();
    const wrapper = "worker/src/cron/digest/wrapper-style-gate.ts";
    const message = "worker/src/telegram/digest/digest-message.ts";
    const transport = "worker/src/telegram/delivery/telegram.ts";
    for (const file of [message, transport]) writeText(root, file, "export type Body = string;");
    writeText(root, wrapper, 'import type { Body } from "../../telegram/delivery/telegram";');
    expect(checkArchitectureBoundaries(root, ["telegram-public-surface"]))
      .toContain(`telegram-public-surface: ${wrapper} -> ${transport}: forbidden dependency`);
  });

  it("rejects a registered grant whose importer no longer imports an existing entry", () => {
    const root = fixture();
    const entry = "worker/src/telegram/digest/digest-outbox.ts";
    writeText(root, entry, "export const value = 1;");
    writeText(root, "worker/src/cron/digest/publish.ts", 'export { value } from "../../telegram/digest/digest-outbox";');
    writeText(root, "worker/src/handlers/scheduled/digest-trigger-poll.ts", "export const value = 1;");
    expectViolation(root, "telegram-public-surface", `telegram-public-surface: worker/src/handlers/scheduled/digest-trigger-poll.ts -> ${entry}: stale public grant`);
  });

  it("checks external re-export bridges without treating public entries as transitive bans", () => {
    const root = fixture();
    writeText(root, "worker/src/lib/consumer.ts", 'export { value } from "./bridge";');
    writeText(root, "worker/src/lib/bridge.ts", 'export { value } from "../telegram/store/private";');
    writeText(root, "worker/src/telegram/store/private.ts", "export const value = 1;");
    expectViolation(root, "telegram-public-surface", "telegram-public-surface: worker/src/lib/bridge.ts -> worker/src/telegram/store/private.ts: forbidden dependency");
  });

  it.each([
    ["worker/src/handlers/scheduled/five-minute-telegram.ts", "worker/src/cron/telegram/dispatch/dispatch-telegram-alerts.ts"],
    ["worker/src/handlers/scheduled/five-minute-telegram.ts", "worker/src/cron/telegram/maintenance/telegram-degradation-watchdog.ts"],
    ["worker/src/handlers/scheduled/daily-0300.ts", "worker/src/cron/telegram/maintenance/telegram-inactive-cleanup.ts"],
    ["worker/src/handlers/scheduled/daily-0300.ts", "worker/src/cron/telegram/maintenance/telegram-retention-cleanup.ts"],
    ["worker/src/cron/reserve-post-sync-watchdog.ts", "worker/src/cron/telegram/sources/telegram-alert-snapshots.ts"],
  ])("permits the registered cron entry from %s to %s", (importer, target) => {
    const root = fixture();
    writeText(root, importer, `export const load = () => import("repo/${target}");`);
    writeText(root, target, "export const value = 1;");
    expectNoViolations(root, "telegram-public-surface");
    writeText(root, "worker/src/lib/unregistered.ts", `export * from "repo/${target}";`);
    expectViolation(root, "telegram-public-surface", `telegram-public-surface: worker/src/lib/unregistered.ts -> ${target}: forbidden dependency`);
  });

  it("counts registered type-only edges and rejects the retired admin-actions transport grant", () => {
    const root = fixture();
    const entry = "worker/src/telegram/delivery/delivery-sli.ts";
    writeText(root, "worker/src/lib/status/telegram-bot-stats.ts", `import type { Value } from "repo/${entry}"; export type Result = Value;`);
    writeText(root, entry, "export type Value = number;");
    expectNoViolations(root, "telegram-public-surface");
    const transport = "worker/src/telegram/delivery/telegram.ts";
    writeText(root, "worker/src/api/admin-actions.ts", `import type { Value } from "repo/${transport}"; export type Result = Value;`);
    writeText(root, transport, "export type Value = number;");
    expect(checkArchitectureBoundaries(root, ["telegram-public-surface"]))
      .toContain(`telegram-public-surface: worker/src/api/admin-actions.ts -> ${transport}: forbidden dependency`);
  });

  it("fails closed when a registered entry is missing", () => {
    const root = fixture();
    writeText(root, "worker/src/routes/messaging-routes.ts", 'export const load = () => import("../telegram/webhook/telegram-webhook");');
    expectViolation(root, "telegram-public-surface", "telegram-public-surface: worker/src/routes/messaging-routes.ts: unresolved dependency ../telegram/webhook/telegram-webhook");
  });

  it("rejects the full publication parser in the materialization reader", () => {
    const root = fixture();
    const reader = "worker/src/lib/report-cards-v9-materialization.ts";
    writeText(root, reader, "export const value = 1;");
    expectNoViolations(root, "materialization-no-full-parser");

    writeText(root, reader, 'import { parseSafetyScoreV9Publication as parse } from "./codec"; export const value = parse;');
    expectViolation(root, "materialization-no-full-parser", `${"materialization-no-full-parser"}: ${reader}: references the full publication parser`);
  });

  it("keeps failure-scenario leaves registry-free below the context", () => {
    const root = fixture();
    const dir = "scripts/lib/failure-scenario-checks";
    writeText(root, `${dir}/context.ts`,
      'import type { PublicClient } from "viem";\nimport type { FailureScenario } from "@shared/types/failure-scenarios";\nexport type Context = PublicClient;');
    writeText(root, `${dir}/leaf.ts`,
      'import type { Context } from "./context";\nimport data from "@shared/data/failure-scenarios/leaf.json";\nexport default [data, {} as Context];');
    writeText(root, `${dir}/index.ts`,
      'import leaf from "./leaf";\nexport const FAILURE_SCENARIO_CHECKS = { leaf };');
    expectNoViolations(root, "failure-scenario-checks");

    const helper = 'import type { Context } from "./context"; export const check = (_: Context) => true;';
    const sky = 'import type { Context } from "./context"; export { check } from "./sky-helpers";';
    writeText(root, `${dir}/sky-helpers.ts`, helper);
    writeText(root, `${dir}/dai-makerdao.ts`, sky);
    expectNoViolations(root, "failure-scenario-checks");

    writeText(root, `${dir}/sky-helpers.ts`, helper + ' void import("./index");');
    writeText(root, `${dir}/leaf.ts`, sky);
    expect(checkArchitectureBoundaries(root, ["failure-scenario-checks"])).toEqual([
      expect.stringContaining("leaf.ts: imports ./context, ./sky-helpers"),
      expect.stringContaining("sky-helpers.ts: imports ./context, ./index"),
    ]);

    writeText(root, `${dir}/sky-helpers.ts`, helper);
    writeText(root, `${dir}/leaf.ts`, 'import type { Context } from "./context"; void import("./helper");');
    expect(checkArchitectureBoundaries(root, ["failure-scenario-checks"])).toEqual([
      expect.stringContaining("imports ./context, ./helper"),
    ]);

    writeText(root, `${dir}/leaf.ts`, 'import { helper } from "./helper";\nexport default helper;');
    expectViolation(root, "failure-scenario-checks", "failure-scenario-checks: scripts/lib/failure-scenario-checks/leaf.ts: imports ./helper; expected only ./context");

    writeText(root, `${dir}/leaf.ts`, 'import type { Context } from "./context";\nexport default {} as Context;');
    writeText(root, `${dir}/context.ts`, 'import { PublicClient } from "viem";\nexport type Context = PublicClient;');
    expect(checkArchitectureBoundaries(root, ["failure-scenario-checks"])).toEqual([
      "failure-scenario-checks: scripts/lib/failure-scenario-checks/context.ts: imports must be type-only",
      "failure-scenario-checks: scripts/lib/failure-scenario-checks/context.ts: imports viem, expected viem, @shared/types/failure-scenarios",
    ]);
  });

  it("rejects a data-health component reachable from the homepage and keeps reviewed imports", () => {
    const root = fixture();
    for (let index = 0; index < 100; index++) {
      writeText(root, `src/components/chain-${index}.ts`, `export { value } from "./chain-${index + 1}";`);
    }
    writeText(root, "src/components/chain-100.ts", "export const value = 1;");
    writeText(root, "src/components/data-health-banner.tsx", "export const Banner = 1;");
    writeText(root, "src/app/page.tsx", 'export { value } from "../components/chain-0";');
    expectNoViolations(root, "homepage-warning-free");

    writeText(root, "src/app/page.tsx",
      'export { value } from "../components/chain-0";\nexport { Banner } from "../components/data-health-banner";');
    expectViolation(root, "homepage-warning-free", "homepage-warning-free: src/app/page.tsx -> src/components/data-health-banner.tsx: forbidden dependency");

    // A reviewed importer reaches only the listed warnings.
    writeText(root, "src/components/section-error-boundary.tsx", "export const Boundary = 1;");
    writeText(root, "src/components/homepage/home-section-error-boundary.tsx", 'export { Boundary } from "../section-error-boundary";');
    writeText(root, "src/app/page.tsx",
      'export { value } from "../components/chain-0";\nexport { Boundary } from "../components/homepage/home-section-error-boundary";');
    expectNoViolations(root, "homepage-warning-free");

    // Homepage-policy files mounted outside the page tree (the layout tape) are entries too.
    writeText(root, "src/components/stale-data-banner.tsx", "export const Stale = 1;");
    writeText(root, "src/components/homepage/homepage-tape.tsx", 'export { Stale } from "../stale-data-banner";');
    expectViolation(root, "homepage-warning-free", "homepage-warning-free: src/components/homepage/homepage-tape.tsx -> src/components/stale-data-banner.tsx: forbidden dependency");
  });

  it("treats unmaterialized git-history-derived leaf JSON outputs as zero-dependency leaves", () => {
    const root = fixture();
    for (let index = 0; index < 100; index++) {
      writeText(root, `src/components/chain-${index}.ts`, `export { value } from "./chain-${index + 1}";`);
    }
    writeText(root, "src/components/chain-100.ts", "export const value = 1;");
    writeText(root, "src/lib/page-metadata.ts",
      'import sitemapDates from "@/generated/sitemap-dates.json";\nimport docsMeta from "../generated/docs-metadata.json";\nexport const meta = [sitemapDates, docsMeta];');
    writeText(root, "src/app/page.tsx",
      'export { value } from "../components/chain-0";\nexport { meta } from "../lib/page-metadata";');
    expectNoViolations(root, "frontend-routes");
    expectNoViolations(root, "homepage-warning-free");
  });
});

describe("Worker dependency layers", () => {
  it.each([
    ["worker-lib-no-cron", "worker/src/lib/nested/reader.ts", 'import type { Job } from "../../cron/task";'],
    ["worker-lib-no-cron", "worker/src/lib/index.ts", 'export * from "repo/worker/src/cron/task";'],
    ["worker-scripts-no-cron", "worker/scripts/op.ts", 'export const run = () => import("../src/cron/task");'],
    ["worker-scripts-no-cron", "worker/scripts/lib/types.ts", 'export type Result = import("../../src/cron/task").Job;'],
  ] as const)("rejects %s from %s", (rule, file, source) => {
    const root = fixture();
    writeText(root, file, source);
    writeText(root, "worker/src/cron/task.ts", "export type Job = string;");
    expectViolation(root, rule, `${rule}: ${file} -> worker/src/cron/task.ts: forbidden dependency`);
  });

  it("allows scripts and jobs to consume the same library contract", () => {
    const root = fixture();
    writeText(root, "worker/src/lib/types.ts", "export type Job = string;");
    writeText(root, "worker/scripts/op.ts", 'import type { Job } from "../src/lib/types";');
    writeText(root, "worker/src/cron/task.ts", 'import type { Job } from "../lib/types";');
    expect(checkArchitectureBoundaries(root, ["worker-lib-no-cron", "worker-scripts-no-cron"])).toEqual([]);
  });

  it.each([
    ["common", "store"], ["common", "delivery"], ["store", "mini-app"], ["store", "presentation"],
    ["digest", "delivery"], ["presentation", "commands"], ["settings", "callbacks"], ["commands", "callbacks"],
    ...["commands", "callbacks", "settings", "ops", "delivery", "digest", "mini-app", "admin"].map((from) => [from, "webhook"]),
  ])("rejects Telegram %s -> %s even for types", (from, to) => {
    const root = fixture();
    const file = `worker/src/telegram/${from}/a.ts`;
    const target = `worker/src/telegram/${to}/b.ts`;
    writeText(root, file, `export type { Row } from "../${to}/b";`);
    writeText(root, target, "export type Row = string;");
    expectViolation(root, "telegram-layers", `telegram-layers: ${file} -> ${target}: forbidden dependency`);
  });

  it("checks the Telegram DAG down to shared contracts and rejects unclassified directories", () => {
    const root = fixture();
    const folder = "worker/src/telegram";
    const chain = ["webhook", "callbacks", "settings", "presentation", "store", "common"];
    for (const [index, name] of chain.entries()) {
      const next = chain[index + 1];
      writeText(root, `${folder}/${name}/index.ts`, next ? `export * from "../${next}";` : "export const value = 1;");
    }
    writeText(root, `${folder}/delivery/send.ts`, 'import "../store";');
    writeText(root, `${folder}/digest/digest-outbox.ts`, 'import "../delivery/send";');
    expectNoViolations(root, "telegram-layers");
    writeText(root, `${folder}/misc/index.ts`, 'import "../webhook";');
    expectViolation(root, "telegram-layers", `telegram-layers: ${folder}/misc/index.ts: unknown layer`);
  });

  it.each([
    ["weekly-recap/prompt", "daily-digest/prompt"], ["daily-digest/input", "weekly-recap/rollup"],
    ["digest/platform", "daily-digest/prompt"], ["digest/llm-request", "weekly-recap"],
    ["digest/editorial/parse", "digest/publish"], ["weekly-recap", "daily-digest"],
  ])("rejects digest %s -> %s", (from, to) => {
    const root = fixture();
    const file = `worker/src/cron/${from}.ts`;
    const target = `worker/src/cron/${to}.ts`;
    writeText(root, file, `export * from "repo/${target}";`);
    writeText(root, target, "export const value = 1;");
    expectViolation(root, "digest-layers", `digest-layers: ${file} -> ${target}: forbidden dependency`);
  });

  it.each([
    ["telegram-layers", "worker/src/telegram/presentation"],
    ["digest-layers", "worker/src/cron/digest"],
  ] as const)("rejects same-layer cycles including type edges in %s", (rule, folder) => {
    const root = fixture();
    writeText(root, `${folder}/a.ts`, 'import "./b"; export type A = number;');
    writeText(root, `${folder}/b.ts`, 'export type { A } from "./a";');
    expect(checkArchitectureBoundaries(root, [rule])).toEqual([expect.stringContaining(": dependency cycle")]);
  });

  it("fails closed when layer roots are absent, classifies cron/telegram, blocks helper bypasses/cycles, and guards digest-outbox directory collision", () => {
    const empty = fixture();
    expect(checkArchitectureBoundaries(empty, ["worker-lib-no-cron", "worker-scripts-no-cron", "telegram-layers", "digest-layers"]))
      .toEqual([
        "digest-layers: no entrypoints",
        "telegram-layers: no entrypoints",
        "worker-lib-no-cron: no entrypoints",
        "worker-scripts-no-cron: no entrypoints",
      ]);

    // cron/telegram -> webhook and telegram -> cron are forbidden; cycles crossing unclassified helpers are caught.
    const tg = fixture();
    writeText(tg, "worker/src/telegram/common/a.ts", 'export { helper } from "../../lib/helper";');
    writeText(tg, "worker/src/lib/helper.ts", 'export { hook } from "../telegram/webhook/entry";');
    writeText(tg, "worker/src/telegram/webhook/entry.ts", 'import "../common/a"; export const hook = 1;');
    writeText(tg, "worker/src/cron/telegram/dispatch/job.ts", 'import "../../../telegram/webhook/entry";');
    writeText(tg, "worker/src/telegram/digest-outbox/fake.ts", 'export const fake = 1;');
    const tgViolations = checkArchitectureBoundaries(tg, ["telegram-layers"]);
    expect(tgViolations).toEqual(expect.arrayContaining([
      "telegram-layers: worker/src/telegram/common/a.ts -> worker/src/lib/helper.ts -> worker/src/telegram/webhook/entry.ts: forbidden dependency",
      "telegram-layers: worker/src/cron/telegram/dispatch/job.ts -> worker/src/telegram/webhook/entry.ts: forbidden dependency",
      "telegram-layers: worker/src/telegram/digest-outbox/fake.ts: unknown layer",
    ]));

    // Direct telegram -> cron/telegram is forbidden even without helper indirection.
    const tgRev = fixture();
    writeText(tgRev, "worker/src/telegram/common/a.ts", 'import "../../cron/telegram/job";');
    writeText(tgRev, "worker/src/cron/telegram/job.ts", 'export const job = 1;');
    expectViolation(tgRev, "telegram-layers", "telegram-layers: worker/src/telegram/common/a.ts -> worker/src/cron/telegram/job.ts: forbidden dependency");

    // digest editorial cannot reach unlayered cron helpers, and cycles through unclassified helpers are caught.
    const dg = fixture();
    writeText(dg, "worker/src/cron/digest/editorial/a.ts", 'import "../../unlayered";');
    writeText(dg, "worker/src/cron/unlayered.ts", 'export const u = 1;');
    writeText(dg, "worker/src/cron/digest/b.ts", 'export { loop } from "../../lib/loop";');
    writeText(dg, "worker/src/lib/loop.ts", 'import "../cron/digest/b"; export const loop = 1;');
    const dgViolations = checkArchitectureBoundaries(dg, ["digest-layers"]);
    expect(dgViolations).toEqual(expect.arrayContaining([
      "digest-layers: worker/src/cron/digest/editorial/a.ts -> worker/src/cron/unlayered.ts: forbidden dependency",
      "digest-layers: worker/src/cron/digest/b.ts -> worker/src/lib/loop.ts -> worker/src/cron/digest/b.ts: dependency cycle",
    ]));
  });

  it("tracks createRequire loaders, ignores object property names named require, inspects authored .d.ts, and skips .spec.ts", () => {
    const root = fixture();
    writeText(root, "worker/src/cron/task.ts", "export type Job = string; export const run = 1;");
    writeText(root, "worker/src/lib/ok.ts", "export const cfg = { require: true };");
    writeText(root, "worker/src/lib/ok.spec.ts", 'import { run } from "../cron/task"; export const t = run;');
    expectNoViolations(root, "worker-lib-no-cron");

    writeText(root, "worker/src/lib/ambient.d.ts", 'import type { Job } from "../cron/task"; export type Alias = Job;');
    writeText(root, "worker/scripts/load.ts", 'import { createRequire } from "node:module"; const req = createRequire(import.meta.url); req("../src/cron/task");');
    expect(checkArchitectureBoundaries(root, ["worker-lib-no-cron", "worker-scripts-no-cron"])).toEqual(expect.arrayContaining([
      "worker-lib-no-cron: worker/src/lib/ambient.d.ts -> worker/src/cron/task.ts: forbidden dependency",
      "worker-scripts-no-cron: worker/scripts/load.ts -> worker/src/cron/task.ts: forbidden dependency",
    ]));
  });

  it("closes indirect cron/helper bypasses, order-independent SCC cycles, Module.createRequire, renamed local exports, cron-telegram folder collision, and telegram-public-surface .d.ts", () => {
    // 1. Telegram common -> unclassified handler helper -> cron/task, plus cron-telegram folder collision.
    const tg = fixture();
    writeText(tg, "worker/src/telegram/common/a.ts", 'export { run } from "../../handlers/helper";');
    writeText(tg, "worker/src/handlers/helper.ts", 'export { task } from "../cron/task";');
    writeText(tg, "worker/src/cron/task.ts", "export const task = 1;");
    writeText(tg, "worker/src/telegram/cron-telegram/fake.ts", "export const fake = 1;");
    expect(checkArchitectureBoundaries(tg, ["telegram-layers"])).toEqual(expect.arrayContaining([
      "telegram-layers: worker/src/telegram/common/a.ts -> worker/src/handlers/helper.ts -> worker/src/cron/task.ts: forbidden dependency",
      "telegram-layers: worker/src/telegram/cron-telegram/fake.ts: unknown layer",
    ]));

    // 2. Order-independent SCC cycle when unlayered helper cycle J<->H is visited before digest/z -> J.
    const scc = fixture();
    writeText(scc, "worker/src/cron/digest/a.ts", 'import "../../h";');
    writeText(scc, "worker/src/h.ts", 'import "./j"; import "./cron/digest/z";');
    writeText(scc, "worker/src/j.ts", 'import "./h";');
    writeText(scc, "worker/src/cron/digest/z.ts", 'import "../../j";');
    expect(checkArchitectureBoundaries(scc, ["digest-layers"])).toEqual([
      expect.stringContaining(": dependency cycle"),
    ]);

    // 3. Shared non-worker helper visited by daily-digest first still blocks editorial -> helper -> cron/task.
    const ed = fixture();
    writeText(ed, "worker/src/cron/daily-digest/a.ts", 'import "../../../helper";');
    writeText(ed, "worker/src/cron/digest/editorial/e.ts", 'import "../../../../helper";');
    writeText(ed, "worker/helper.ts", 'import "./src/cron/other";');
    writeText(ed, "worker/src/cron/other.ts", "export const other = 1;");
    expect(checkArchitectureBoundaries(ed, ["digest-layers"])).toEqual(expect.arrayContaining([
      "digest-layers: worker/src/cron/digest/editorial/e.ts -> worker/helper.ts -> worker/src/cron/other.ts: forbidden dependency",
    ]));

    // 4. Module.createRequire, namespace destructuring, escaped module namespace, and renamed local exports.
    const mod = fixture();
    writeText(mod, "worker/src/cron/task.ts", "export const task = 1;");
    writeText(mod, "worker/scripts/a.ts", 'import { Module } from "node:module"; const req = Module.createRequire(import.meta.url); req("../src/cron/task");');
    writeText(mod, "worker/scripts/b.ts", 'import * as m from "node:module"; const { createRequire } = m; const req = createRequire(import.meta.url); req("../src/cron/task");');
    writeText(mod, "worker/scripts/c.ts", 'import * as m from "node:module"; export const leak = m;');
    writeText(mod, "worker/scripts/d.ts", 'import { createRequire } from "node:module"; const req = createRequire(import.meta.url); export { req as loader };');
    writeText(mod, "worker/scripts/e.ts", "export { require as r };");
    expect(checkArchitectureBoundaries(mod, ["worker-scripts-no-cron"])).toEqual(expect.arrayContaining([
      "worker-scripts-no-cron: worker/scripts/a.ts -> worker/src/cron/task.ts: forbidden dependency",
      "worker-scripts-no-cron: worker/scripts/b.ts -> worker/src/cron/task.ts: forbidden dependency",
      "worker-scripts-no-cron: worker/scripts/c.ts: non-literal executable dependency (escaped createRequire)",
      "worker-scripts-no-cron: worker/scripts/d.ts: non-literal executable dependency (escaped require)",
      "worker-scripts-no-cron: worker/scripts/e.ts: non-literal executable dependency (escaped require)",
    ]));

    // 5. telegram-public-surface checks authored .d.ts declarations too.
    const pub = fixture();
    writeText(pub, "worker/src/telegram/webhook/private.ts", "export type Secret = string;");
    writeText(pub, "worker/src/lib/ambient.d.ts", 'import type { Secret } from "../telegram/webhook/private"; export type S = Secret;');
    expectViolation(pub, "telegram-public-surface",
      "telegram-public-surface: worker/src/lib/ambient.d.ts -> worker/src/telegram/webhook/private.ts: forbidden dependency");

    // 6. Reachable excluded test helpers inside a layer still have outgoing edges checked.
    const testBridge = fixture();
    writeText(testBridge, "worker/src/telegram/common/a.ts", 'export { helper } from "./__tests__/helper.test";');
    writeText(testBridge, "worker/src/telegram/common/__tests__/helper.test.ts", 'export { hook } from "../../webhook/b";');
    writeText(testBridge, "worker/src/telegram/webhook/b.ts", "export const hook = 1;");
    expectViolation(testBridge, "telegram-layers",
      "telegram-layers: worker/src/telegram/common/__tests__/helper.test.ts -> worker/src/telegram/webhook/b.ts: forbidden dependency");

    // 7. Escaped Module.createRequire / require("node:module") / parenthesized loaders / Module.register / quoted destructuring fail closed while non-loader Module.builtinModules passes.
    const esc = fixture();
    writeText(esc, "worker/src/cron/task.ts", "export const task = 1;");
    writeText(esc, "worker/scripts/ok-builtins.ts", 'import { Module } from "node:module"; export const list = Module.builtinModules;');
    expectNoViolations(esc, "worker-scripts-no-cron");
    writeText(esc, "worker/scripts/export-factory.ts", 'import { Module } from "node:module"; export const make = Module.createRequire;');
    writeText(esc, "worker/scripts/paren-factory.ts", 'import { Module } from "node:module"; export const make = (Module).createRequire;');
    writeText(esc, "worker/scripts/paren-require.ts", '(require)("../src/cron/task");');
    writeText(esc, "worker/scripts/call-factory.ts", 'import { Module } from "node:module"; Module.createRequire.call(null, import.meta.url)("../src/cron/task");');
    writeText(esc, "worker/scripts/export-mod-req.ts", 'export const mod = require("node:module");');
    writeText(esc, "worker/scripts/register-hook.ts", 'import { Module } from "node:module"; Module.register("../src/cron/task.ts", import.meta.url);');
    writeText(esc, "worker/scripts/quoted-destruct.ts", 'import * as m from "node:module"; export const { "createRequire": builtinModules } = m;');
    expect(checkArchitectureBoundaries(esc, ["worker-scripts-no-cron"])).toEqual(expect.arrayContaining([
      "worker-scripts-no-cron: worker/scripts/export-factory.ts: non-literal executable dependency (escaped createRequire)",
      "worker-scripts-no-cron: worker/scripts/paren-factory.ts: non-literal executable dependency (escaped createRequire)",
      "worker-scripts-no-cron: worker/scripts/paren-require.ts -> worker/src/cron/task.ts: forbidden dependency",
      "worker-scripts-no-cron: worker/scripts/call-factory.ts: non-literal executable dependency (escaped createRequire)",
      "worker-scripts-no-cron: worker/scripts/export-mod-req.ts: non-literal executable dependency (escaped createRequire)",
      "worker-scripts-no-cron: worker/scripts/register-hook.ts: non-literal executable dependency (escaped createRequire)",
      "worker-scripts-no-cron: worker/scripts/quoted-destruct.ts: non-literal executable dependency (escaped createRequire)",
    ]));
  });
});
