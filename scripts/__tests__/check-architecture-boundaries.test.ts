import { expect, it } from "vitest";
import { checkArchitectureBoundaries } from "../ci/check-architecture-boundaries.ts";
import { withTempRepo } from "./helpers/test-state";

const adapter = "worker/src/cron/reserve-adapters";
const config = JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler" } });

it("isolates script globals from batched modules when resolving network names", () => {
  withTempRepo("architecture-bind", {
    "tsconfig.json": config,
    [`${adapter}/local.ts`]: "const fetch = () => 1; fetch();",
    [`${adapter}/remote.ts`]: "export const request = fetch;",
    [`${adapter}/shadow.ts`]: "export const fetch = () => 1;",
  }, (root) => {
    expect(checkArchitectureBoundaries(root, ["reserve-network"])).toEqual([
      `reserve-network: ${adapter}/remote.ts: network capability`,
    ]);
  });
});

it("reports syntax errors on authored edges without emitting JavaScript", () => {
  withTempRepo("architecture-authored", {
    "tsconfig.json": config,
    "worker/src/invalid.ts": "export const x = ;",
  }, (root) => {
    expect(checkArchitectureBoundaries(root, ["telegram-public-surface"])).toEqual([
      expect.stringMatching(/^telegram-public-surface: worker\/src\/invalid\.ts: /),
    ]);
  });
});

it("checks executable .d.foo.mts and .d.foo.cts modules instead of skipping them as declarations", () => {
  withTempRepo("architecture-decl-ext", {
    "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", allowArbitraryExtensions: true } }),
    "src/lib/fake.d.foo.mts": 'import x from "../app/page";\nexport const leak = x;\n',
    "src/lib/fake.d.foo.cts": 'import y from "../app/page";\nexport const leak = y;\n',
    "src/app/page.ts": "export default 1;\n",
  }, (root) => {
    const violations = checkArchitectureBoundaries(root, ["frontend-routes"]);
    expect(violations).toEqual(expect.arrayContaining([
      expect.stringContaining("src/lib/fake.d.foo.mts -> src/app/page.ts: forbidden dependency"),
      expect.stringContaining("src/lib/fake.d.foo.cts -> src/app/page.ts: forbidden dependency"),
    ]));
  });
});

it("requires the runtime JSON asset when a value import resolves through a .d.json.ts stub", () => {
  withTempRepo("architecture-missing-json", {
    "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", allowArbitraryExtensions: true } }),
    "src/lib/missing.d.json.ts": "declare const v: { ok: true };\nexport default v;\n",
    "src/lib/consumer.ts": 'import data from "./missing.json";\nexport const ok = data.ok;\n',
  }, (root) => {
    const violations = checkArchitectureBoundaries(root, ["frontend-routes"]);
    expect(violations).toEqual(expect.arrayContaining([
      expect.stringContaining("src/lib/consumer.ts: missing runtime asset src/lib/missing.json for ./missing.json"),
    ]));
  });
});

it("treats multi-dot arbitrary-extension .d.module.css.ts declarations as declaration stubs without crashing", () => {
  withTempRepo("architecture-multidot-decl", {
    "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", allowArbitraryExtensions: true } }),
    "src/lib/theme.module.css": ".root {}\n",
    "src/lib/theme.d.module.css.ts": "declare const styles: { readonly root: string };\nexport default styles;\n",
    "src/lib/foo.d.bar.json": '{"ok":true}\n',
    "src/lib/foo.d.bar.d.json.ts": "declare const data: { ok: true };\nexport default data;\n",
    "src/lib/consumer.ts": 'import styles from "./theme.module.css";\nimport data from "./foo.d.bar.json";\nexport const cls = styles.root + String(data.ok);\n',
  }, (root) => {
    expect(checkArchitectureBoundaries(root, ["frontend-routes"])).toEqual([]);
  });
});
