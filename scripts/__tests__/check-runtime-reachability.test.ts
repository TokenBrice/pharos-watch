import { afterEach, describe, expect, it } from "vitest";

import { checkRuntimeReachabilityPolicy } from "../ci/check-runtime-reachability";
import { getRuntimeReachabilityPolicy } from "../lib/runtime-reachability-policies.mts";
import { createTempRepoTracker } from "./helpers/test-state";

const { cleanup, makeRoot, writeText } = createTempRepoTracker("pharos-runtime-reachability");

afterEach(cleanup);

function policy(id: string) {
  const found = getRuntimeReachabilityPolicy(id);
  if (!found) throw new Error(`Missing test policy: ${id}`);
  return found;
}

function writeFiles(files: Record<string, string>, root = makeRoot()): string {
  for (const [path, content] of Object.entries(files)) writeText(root, path, content);
  return root;
}

function writePublicInitializationFixture(root = makeRoot()): string {
  const selector = policy("public-safety-projections").entrypoints;
  if (selector.kind !== "paths") throw new Error("Public initialization roots must be explicit");
  for (const entrypoint of selector.paths) writeText(root, entrypoint, "export const publicRoot = true;\n");
  return root;
}

const OK = "export const ok = true;\n";
const REG = "shared/lib/stablecoins/registry.ts";
const checkPolicy = (id: string, root: string) => checkRuntimeReachabilityPolicy(policy(id), root);
const writeMintBurn = (extra: Record<string, string>) => writeFiles({
  "worker/src/handlers/scheduled/mint-burn-extended-slot.ts": OK,
  "worker/src/handlers/scheduled/five-minute-telegram.ts": OK,
  "worker/src/cron/prune-detail-cache.ts": OK,
  "worker/src/cron/snapshot-supply.ts": OK,
  ...extra,
});
const writeWorkspace = (extra: Record<string, string>, workspaces = ["shared/local"], root = makeRoot()) => writeFiles({
  "package.json": JSON.stringify({ workspaces }),
  "shared/local/package.json": JSON.stringify({ name: "@fixture/local", exports: { "./public": "./public.ts" } }),
  ...extra,
}, root);

async function checkValidPolicy(root: string, policy: string) {
  const result = await checkPolicy(policy, root);
  expect(result.configurationErrors).toEqual([]);
  return result;
}

describe("runtime reachability policies", () => {
  it.each([
    ["worker/src/lib/safety-score-v9/accepted-projections.ts", "./safety-score-v9/accepted-projections"],
    ["worker/src/lib/safety-score-v9/accepted-projection-readers.ts", "./safety-score-v9/accepted-projection-readers"],
  ] as const)("rejects transitive public HTTP initialization of %s", async (forbidden, specifier) => {
    const entrypoint = "worker/src/handlers/http/request-dispatch.ts";
    const root = writeFiles({
      [entrypoint]: 'export { heavy } from "../../lib/public-projection-regression";\n',
      "worker/src/lib/public-projection-regression.ts": `export { default as heavy } from "${specifier}";\n`,
      [forbidden]: forbidden.endsWith(".json") ? '{"heavy":true}\n' : "export default true;\n",
    }, writePublicInitializationFixture());
    const result = await checkValidPolicy(root, "public-safety-projections");
    expect(result.violations).toContainEqual({ entrypoint, forbidden, kind: "reachable" });
  });

  it("covers the public entry, HTTP dispatch and all public V9 storage roots", () => {
    expect(policy("public-safety-projections").entrypoints).toEqual({
      kind: "paths",
      paths: [
        "worker/src/index.ts", "worker/src/handlers/http/request-dispatch.ts",
        "worker/src/lib/report-cards-v9-cache.ts", "worker/src/lib/public-health-assessment.ts",
        "worker/src/lib/safety-score-v9/publication-store.ts", "worker/src/lib/safety-score-index.ts",
      ],
    });
  });

  it("excludes deferred scheduled/admin imports but rejects static imports from the public entry", async () => {
    const entrypoint = "worker/src/index.ts";
    const forbidden = "worker/src/lib/safety-score-v9/accepted-projection-readers.ts";
    const root = writeFiles({
      [entrypoint]: 'export const scheduled = () => import("./handlers/scheduled");\n',
      "worker/src/handlers/http/request-dispatch.ts": 'export { admin } from "../../routes/registry";\n',
      "worker/src/routes/registry.ts": 'export { admin } from "./admin-routes";\n',
      "worker/src/routes/admin-routes.ts": 'export const admin = () => import("../handlers/admin");\n',
      "worker/src/handlers/scheduled.ts": 'export { default } from "../lib/safety-score-v9/accepted-projection-readers";\n',
      "worker/src/handlers/admin.ts": 'export { default } from "../lib/safety-score-v9/accepted-projections";\n',
      [forbidden]: "export default true;\n",
      "worker/src/lib/safety-score-v9/accepted-projections.ts": "export default true;\n",
    }, writePublicInitializationFixture());
    const deferred = await checkPolicy("public-safety-projections", root);
    expect(deferred.configurationErrors).toEqual([]);
    expect(deferred.violations).toEqual([]);

    writeText(root, entrypoint, 'export { default } from "./lib/safety-score-v9/accepted-projection-readers";\n');
    const initialized = await checkPolicy("public-safety-projections", root);
    expect(initialized.configurationErrors).toEqual([]);
    expect(initialized.violations).toContainEqual({ entrypoint, forbidden, kind: "reachable" });
  });

  const writeScheduled = (extra: Record<string, string> = {}) => writeFiles({
    "worker/src/handlers/scheduled.ts": "export const dispatch = true;\n",
    "worker/src/handlers/scheduled/public-runners.ts": 'export const loaders = { ok: () => import("./public-ok") };\n',
    "worker/src/handlers/scheduled/public-ok.ts": OK,
    "worker/src/handlers/scheduled/heavy-runners.ts": 'export const loaders = { ok: () => import("./heavy-ok") };\n',
    "worker/src/handlers/scheduled/heavy-ok.ts": OK,
    ...extra,
  });

  it.each(["public", "heavy"])("rejects a DOM-only shared module reached by a %s runner", async (role) => {
    const entrypoint = `worker/src/handlers/scheduled/${role}-ok.ts`;
    const root = writeScheduled({ [entrypoint]: 'import { href } from "@shared/lib/browser";\nexport { href };\n', "shared/lib/browser.ts": "export const href = window.location.href;\n" });
    const result = await checkValidPolicy(root, "scheduled");
    expect(result.entrypointCount).toBe(5);
    expect(result.violations).toContainEqual({ entrypoint, forbidden: "shared/lib/browser.ts", kind: "reachable" });
  });

  it("rejects missing dispatcher and role-map sources", async () => {
    const result = await checkPolicy("scheduled", makeRoot());
    expect(result.entrypointCount).toBe(0);
    expect(result.configurationErrors).toEqual([
      "Configured scheduled loader source is missing: worker/src/handlers/scheduled.ts",
      "Configured scheduled loader source is missing: worker/src/handlers/scheduled/public-runners.ts",
      "Configured scheduled loader source is missing: worker/src/handlers/scheduled/heavy-runners.ts",
    ]);
  });

  it.each(["public", "heavy"])("rejects a %s map with no dynamic-import entrypoints", async (role) => {
    const root = writeScheduled({ [`worker/src/handlers/scheduled/${role}-runners.ts`]: "export const loaders = {};\n" });
    const result = await checkPolicy("scheduled", root);
    expect(result.entrypointCount).toBe(4);
    expect(result.configurationErrors).toEqual([`Configured scheduled loader source has no dynamic-import entrypoints: worker/src/handlers/scheduled/${role}-runners.ts`]);
  });

  it("rejects a forbidden import directly from the scheduled handler", async () => {
    const root = writeScheduled({ "worker/src/handlers/scheduled.ts": 'export { href } from "@shared/lib/browser";\n', "shared/lib/browser.ts": "export const href = window.location.href;\n" });
    const result = await checkValidPolicy(root, "scheduled");
    expect(result.violations).toContainEqual({ entrypoint: "worker/src/handlers/scheduled.ts", forbidden: "shared/lib/browser.ts", kind: "reachable" });
  });

  it("rejects the full registry from a mint-burn lane", async () => {
    const entrypoint = "worker/src/handlers/scheduled/mint-burn-extended-slot.ts";
    const root = writeMintBurn({ [entrypoint]: 'import { coins } from "@shared/lib/stablecoins/registry";\nexport { coins };\n', [REG]: "export const coins = [];\n" });
    expect((await checkPolicy("mint-burn", root)).violations).toContainEqual({ entrypoint, forbidden: REG, kind: "reachable" });
  });

  it("pins the ADR-37 full V9 snapshot boundary on the Telegram lane", () => {
    const telegramPolicy = policy("mint-burn");
    expect(telegramPolicy.entrypoints).toMatchObject({ kind: "paths", paths: expect.arrayContaining(["worker/src/handlers/scheduled/five-minute-telegram.ts"]) });
    expect(telegramPolicy.forbidden).toMatchObject({ kind: "paths", paths: expect.arrayContaining(["worker/src/lib/safety-score-active-source.ts", "worker/src/lib/report-cards-v9-cache.ts"]) });
    expect(telegramPolicy.remediation).toContain("ADR-37");
  });

  it.each([
    ["safety-score-active-source", "loadActiveSafetyScoreSource"],
    ["report-cards-v9-cache", "loadPublishedReportCardsV9Snapshot"],
  ])("rejects full V9 snapshot reachability through Telegram context: %s", async (module, loader) => {
    const root = writeMintBurn({
      "worker/src/handlers/scheduled/five-minute-telegram.ts": 'export { buildAlertContextLines } from "../../cron/telegram/sources/telegram-alert-context";\n',
      "worker/src/cron/telegram/sources/telegram-alert-context.ts": `import { ${loader} } from "../../../lib/${module}";\nexport const buildAlertContextLines = ${loader};\n`,
      [`worker/src/lib/${module}.ts`]: `export const ${loader} = () => true;\n`,
    });
    const result = await checkValidPolicy(root, "mint-burn");
    expect(result.violations).toContainEqual({ entrypoint: "worker/src/handlers/scheduled/five-minute-telegram.ts", forbidden: `worker/src/lib/${module}.ts`, kind: "reachable" });
  });

  it("allows the thin Telegram envelope with a type-only full source import", async () => {
    const root = writeMintBurn({
      "worker/src/handlers/scheduled/five-minute-telegram.ts": 'export { loadActiveAlertSafetySourceAssessment } from "../../lib/alert-safety-source-cache";\n',
      "worker/src/lib/alert-safety-source-cache.ts": 'import type { ActiveSafetyScoreSource } from "./safety-score-active-source";\nexport const loadActiveAlertSafetySourceAssessment = (): Pick<ActiveSafetyScoreSource, "kind"> => ({ kind: "v9" });\n',
      "worker/src/lib/safety-score-active-source.ts": 'export interface ActiveSafetyScoreSource { kind: "v9" }\nexport const loadActiveSafetyScoreSource = () => ({ kind: "v9" });\n',
    });
    const result = await checkValidPolicy(root, "mint-burn");
    expect(result.violations).toEqual([]);
  });

  it.each(["static", "dynamic"])("traverses a %s workspace export to a forbidden dependency", async (kind) => {
    const root = writeWorkspace({
      "worker/package.json": JSON.stringify({ name: "stablecoin-api" }),
      "functions/example.ts": kind === "static" ? 'import { secret } from "@fixture/local/public";\nexport { secret };\n' : 'export const load = () => import("@fixture/local/public");\n',
      "shared/local/public.ts": 'import "ordinary-third-party";\nimport "stablecoin-api/private";\nexport { secret } from "../../worker/src/secret";\n',
      "worker/src/secret.ts": "export const secret = true;\n",
    }, ["shared/local", "worker"]);
    const result = await checkValidPolicy(root, "pages-functions");
    expect(result.violations).toContainEqual({ entrypoint: "functions/example.ts", forbidden: "worker/src/secret.ts", kind: "reachable" });
  });

  it("rejects unexported workspace paths instead of externalizing them", async () => {
    const root = writeWorkspace({ "shared/local/public.ts": "export const value = true;\n", "functions/example.ts": 'export { value } from "@fixture/local/private";\n' });
    await expect(checkPolicy("pages-functions", root)).rejects.toThrow(/Unresolved workspace export/);
  });

  it("keeps erased workspace type imports out of the runtime graph", async () => {
    const root = writeWorkspace({
      "functions/example.ts": 'import type { Payload } from "@fixture/local/public";\nexport const value: Payload = { ok: true };\n',
      "shared/local/public.ts": 'export interface Payload { ok: boolean }\nexport { secret } from "../../worker/src/secret";\n',
      "worker/src/secret.ts": "export const secret = true;\n",
    });
    const result = await checkValidPolicy(root, "pages-functions");
    expect(result.violations).toEqual([]);
  });

  it("preserves static-only policy exclusion of dynamic workspace imports", async () => {
    const root = writeWorkspace({
      "worker/src/index.ts": 'export const load = () => import("@fixture/local/public");\n',
      "shared/local/public.ts": 'export { value } from "../../worker/src/lib/safety-score-v9/accepted-projections";\n',
      "worker/src/lib/safety-score-v9/accepted-projections.ts": "export const value = true;\n",
    }, ["shared/local"], writePublicInitializationFixture());
    const result = await checkValidPolicy(root, "public-safety-projections");
    expect(result.violations).toEqual([]);
  });

  it("resolves package-private aliases for each checked runtime", async () => {
    const source = "worker/src/lib/safety-score-active-source.ts";
    const root = writeFiles({
      "package.json": '{"imports":{"#p":"./worker/src/secret.ts"}}',
      "worker/wrangler.toml": `[alias]\n"#p" = "./${source.slice(7)}"\n`,
      "functions/x.ts": 'export * from "#p";\n',
      "worker/src/handlers/scheduled/five-minute-telegram.ts": 'export * from "#p";\n',
      "worker/src/secret.ts": "export const s = 1;\n",
      [source]: "export const s = 1;\n",
    });
    for (const [id, forbidden] of [["pages-functions", "worker/src/secret.ts"], ["mint-burn", source]]) {
      expect((await checkPolicy(id, root)).violations.map((v) => v.forbidden)).toEqual([forbidden]);
    }
  });

  it("rejects the full registry from memory-constrained cron lanes", async () => {
    const entrypoint = "worker/src/handlers/scheduled/blacklist-slot.ts";
    const root = writeFiles({
      [entrypoint]: 'import { coins } from "@shared/lib/stablecoins/registry";\nexport { coins };\n',
      "worker/src/handlers/scheduled/dex-discovery-slot.ts": OK,
      "worker/src/handlers/scheduled/daily-0300.ts": OK,
      [REG]: "export const coins = [];\n",
    });
    expect((await checkPolicy("memory-constrained-cron", root)).violations).toContainEqual({ entrypoint, forbidden: REG, kind: "reachable" });
  });

  it("keeps the scheduled DEX discovery import graph on the lightweight registry", async () => {
    const result = await checkRuntimeReachabilityPolicy({
      ...policy("memory-constrained-cron"),
      entrypoints: { kind: "paths", paths: ["worker/src/handlers/scheduled/dex-discovery-slot.ts"] },
    });
    expect(result.configurationErrors).toEqual([]);
    expect(result.violations).toEqual([]);
  });

  it.each([
    '"use client";', '"use client"', '// client boundary\n"use client"',
    '/* client boundary */\n"use strict";\n"use client"', "\uFEFF'use client';",
  ])("rejects the fat stablecoin registry from a client directive prologue: %s", async (directive) => {
    const root = writeFiles({ "src/client.tsx": `${directive}\nimport { coins } from "@shared/lib/stablecoins/registry";\nexport { coins };\n`, [REG]: "export const coins = [];\n" });
    const result = await checkValidPolicy(root, "client-registry");
    expect(result.entrypointCount).toBe(1);
    expect(result.violations).toEqual([{ entrypoint: "src/client.tsx", forbidden: REG, kind: "reachable" }]);
  });

  it("ignores use-client strings outside the directive prologue", async () => {
    const root = writeFiles({
      "src/client.tsx": '"use client"; export const ok = true;',
      "src/server.tsx": 'export const server = true;\n"use client";\nexport { coins } from "@shared/lib/stablecoins/registry";',
      [REG]: "export const coins = [];",
    });
    const result = await checkValidPolicy(root, "client-registry");
    expect(result.entrypointCount).toBe(1);
    expect(result.violations).toEqual([]);
  });

  it("limits importer allowances to each entrypoint's reachable graph", async () => {
    const root = writeFiles({
      "src/allowed.ts": 'export { value } from "./restricted";',
      "src/denied.ts": 'export { value } from "./restricted";',
      "src/restricted.ts": "export const value = 42;",
      "src/first.ts": 'export { value } from "./allowed";',
      "src/second.ts": 'export { value } from "./denied";',
    });
    const fixturePolicy = {
      ...policy("client-registry"),
      entrypoints: { kind: "paths" as const, paths: ["src/first.ts", "src/second.ts"] },
      forbidden: { kind: "paths" as const, paths: ["src/restricted.ts"], allowedImporters: [{ prefix: "src/restricted.ts", importers: ["src/allowed.ts"] }] },
    };
    expect((await checkRuntimeReachabilityPolicy(fixturePolicy, root)).violations).toEqual([{ entrypoint: "src/second.ts", forbidden: "src/restricted.ts", kind: "reachable" }]);
    writeText(root, "src/first.ts", 'export { value } from "./allowed"; export { value as denied } from "./denied";');
    expect((await checkRuntimeReachabilityPolicy(fixturePolicy, root)).violations).toEqual([
      { entrypoint: "src/first.ts", forbidden: "src/restricted.ts", kind: "reachable" },
      { entrypoint: "src/second.ts", forbidden: "src/restricted.ts", kind: "reachable" },
    ]);
  });

  const directPolicy = () => ({
    ...policy("client-registry"),
    entrypoints: { kind: "paths" as const, paths: ["src/entry.ts"] },
    forbidden: { kind: "paths" as const, paths: [] },
    directImports: { entrypoints: ["src/entry.ts"], forbiddenSpecifiers: ["./restricted"] },
  });

  it.each([
    'import { value } from "./restricted";',
    'import { value } from /* boundary */ "./restricted";',
    "import { value } from\n'./restricted';",
    'import "./restricted";',
    'import type { Value } from /* boundary */ "./restricted";',
  ])("rejects forbidden direct imports even when tree-shaken: %s", async (declaration) => {
    const root = writeFiles({ "src/entry.ts": `${declaration}\n${OK}`, "src/restricted.ts": "export const value = 42;" });
    expect((await checkRuntimeReachabilityPolicy(directPolicy(), root)).violations).toEqual([
      { entrypoint: "src/entry.ts", forbidden: "./restricted", kind: "direct-import" },
    ]);
  });

  it("ignores forbidden import spellings in inert strings and comments", async () => {
    const root = writeFiles({ "src/entry.ts": '// import { value } from "./restricted";\nexport const example = \'from "./restricted"\';' });
    const result = await checkRuntimeReachabilityPolicy(directPolicy(), root);
    expect(result.configurationErrors).toEqual([]);
    expect(result.violations).toEqual([]);
  });

  it.each([
    ["shared/data/stablecoins/coins/usdc-circle.json", "@shared/data/stablecoins/coins/usdc-circle.json"],
    ["shared/data/stablecoins/domains/risk-review/usdc-circle.json", "@shared/data/stablecoins/domains/risk-review/usdc-circle.json"],
  ] as const)("rejects raw stablecoin shard runtime imports from Worker entrypoints: %s", async (forbidden, specifier) => {
    const root = writeFiles({
      "worker/src/index.ts": 'export { adapter } from "./adapter";\n',
      "worker/src/index.heavy.ts": OK,
      "worker/src/adapter.ts": `import raw from "${specifier}";\nexport const adapter = raw;\n`,
      [forbidden]: '{"id":"usdc-circle"}\n',
    });
    const result = await checkValidPolicy(root, "raw-stablecoin-shards");
    expect(result.violations).toContainEqual({ entrypoint: "worker/src/index.ts", forbidden, kind: "reachable" });
  });
});
