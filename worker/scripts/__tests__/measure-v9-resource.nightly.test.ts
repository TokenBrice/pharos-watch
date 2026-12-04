// Nightly tier: PR coverage retained by worker/scripts/__tests__/measure-v9-resource.test.ts
// Real probe builds split from that critical owner, which cannot carry tagged cases.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import type * as Esbuild from "esbuild";
import { assertResourceProbeCatalog, buildResourceProbe, readHeavyProbeBuildSettings } from "../../src/lib/__tests__/safety-score-v9-resource-budget.test-support";

// Resolved by path at runtime, as in measure-v9-resource.test.ts (ADR-2).
const CLASSIFIER_MODULE = "../../../scripts/ci/classify-deploy-changes";
const { hasV9ResourceImpact } = await import(CLASSIFIER_MODULE) as { hasV9ResourceImpact(files: readonly string[]): boolean };

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
const temporary = () => directories[directories.push(mkdtempSync(join(tmpdir(), "v9-resource-protocol-"))) - 1]!;

describe("V9 resource diagnostic failure modes", () => {
  // Two real builds (~2.6 s on CI). A selected PR's v9 lane builds both probes
  // via buildResourceProbe; the minify/keep_names effects and the wrong-loader
  // rejection are nightly only.
  it("proves alias, minify and keep_names translation through bundled behavior", async () => {
    const root = temporary();
    mkdirSync(join(root, "worker"));
    writeFileSync(join(root, "worker/wrangler.heavy.toml"), 'minify = true\nkeep_names = true\n[alias]\n"#pharos-full-catalog" = "./packed.ts"\n');
    writeFileSync(join(root, "worker/packed.ts"), 'import text from "./coins.worker-full.generated.json"; import ordinary from "./ordinary.json"; export function PackedWorkerCatalog() { return JSON.parse(text).value + ordinary.value; }');
    writeFileSync(join(root, "worker/coins.worker-full.generated.json"), '{"value":"packed-"}');
    writeFileSync(join(root, "worker/ordinary.json"), '{"value":"worker"}');
    const { configSha256: _configSha256, ...settings } = readHeavyProbeBuildSettings(root);
    const require = createRequire(resolve("package.json"));
    const esbuild = createRequire(require.resolve("wrangler"))("esbuild") as typeof Esbuild;
    const lengths: number[] = [];
    for (const minify of [settings.minify, false]) {
      const outfile = join(root, `behavior-${minify}.mjs`);
      const built = await esbuild.build({ absWorkingDir: root, stdin: { contents: 'import {PackedWorkerCatalog} from "#pharos-full-catalog"; console.log(JSON.stringify([PackedWorkerCatalog(), PackedWorkerCatalog.name, PackedWorkerCatalog.toString().length]));', resolveDir: root }, outfile, bundle: true, metafile: true, format: "esm", ...settings, minify });
      expect(() => assertResourceProbeCatalog(built.metafile!, "worker/packed.ts")).not.toThrow();
      expect(() => assertResourceProbeCatalog(built.metafile!, "worker/wrong-loader.ts")).toThrow("catalog-alias-not-packed-worker-loader");
      const child = spawnSync(process.execPath, [outfile], { encoding: "utf8", env: {} });
      expect(child.status).toBe(0);
      const result = JSON.parse(child.stdout);
      expect(result.slice(0, 2)).toEqual(["packed-worker", "PackedWorkerCatalog"]);
      lengths.push(result[2]);
    }
    expect(lengths[0]).toBeLessThan(lengths[1]);
  });
});

describe("V9 resource lane selection", () => {
  // Bundling the real probes takes ~25 s on CI; the PR tier keeps the per-path
  // rows in scripts/__tests__/classify-deploy-changes.test.ts.
  it("selects every input the measured setup, live and queue bundles contain", { timeout: 120_000 }, async () => {
    const root = resolve(import.meta.dirname, "../../..");
    const directory = temporary();
    const modes = ["setup", "live", "queue"] as const;
    const [heavyWarm, ...built] = await Promise.all([
      buildResourceProbe(root, temporary(), "live", "heavy-warm"),
      ...modes.map((mode) => buildResourceProbe(root, directory, mode)),
    ]);
    for (const [index, mode] of modes.entries()) {
      const bundled = built[index].inputs
        .map((input) => relative(root, input).replaceAll("\\", "/"))
        .filter((input) => !input.startsWith(".."));
      // Vendor packages and builtins are external; the toolchain pattern owns those.
      expect(bundled.length, mode).toBeGreaterThan(100);
      expect(bundled.filter((input) => !hasV9ResourceImpact([input])), mode).toEqual([]);
    }
    const has = (inputs: string[], suffix: string) => inputs.some((input) => input.replaceAll("\\", "/").endsWith(suffix));
    expect(["v9-resource-heavy-warm-probe.ts", "safety-score-v9-capture.test-support.ts", "native-token-supply.ts"]
      .map((suffix) => [has(built[1].inputs, suffix), has(heavyWarm.inputs, suffix)]))
      .toEqual([[false, true], [false, true], [false, true]]);
  });
});
