import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TYPED_LINT_PATTERNS } from "../lib/typed-lint-scope.mjs";
import {
  isLeafNonImportedTypedLintRoot,
  readTypedLintPatterns,
  runChangedEslint,
  selectTypedLintFiles,
  selectTypedLintWithImporters,
} from "../ci/run-changed-eslint.ts";
import { getStaticGuardBaselineDigest } from "../lib/static-guard-baseline.mjs";

const tempDirs: string[] = [];

function createTempWorkspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "pharos-run-changed-eslint-"));
  tempDirs.push(dir);
  for (const [relPath, contents] of Object.entries(files)) {
    const abs = join(dir, relPath);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, contents);
  }
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("run-changed-eslint typed-lint narrowing", () => {
  it("shares one canonical typed-lint scope constant matching package.json lint:typed", () => {
    expect([...TYPED_LINT_PATTERNS]).toEqual(readTypedLintPatterns());
  });

  it("identifies test/mock leaf roots while keeping src/app, components, declarations, and generated modules in importer scope", () => {
    for (const leaf of [
      "worker/src/lib/__tests__/auth.test.ts",
      "src/lib/utils.test.ts",
      "shared/lib/supply.spec.ts",
      "worker/src/__mocks__/d1.ts",
    ]) {
      expect(isLeafNonImportedTypedLintRoot(leaf), leaf).toBe(true);
    }
    for (const nonLeaf of [
      "src/app/page.tsx",
      "src/app/pharoswatchbot/app/mini-app-api.ts",
      "shared/data/stablecoins/coins.generated.d.json.ts",
      "shared/lib/editorial-style.generated.ts",
      "src/components/header.tsx",
      "scripts/ci/check-unused-code.ts",
      "shared/types/status.ts",
      "shared/lib/supply.ts",
      "src/lib/api.ts",
      "src/hooks/use-data.ts",
      "worker/src/lib/auth.ts",
      "functions/api/proxy.ts",
    ]) {
      expect(isLeafNonImportedTypedLintRoot(nonLeaf), nonLeaf).toBe(false);
    }
  });

  it("short-circuits unimported route/component/script and test edits while catching app and component hook importers", async () => {
    const cwd = createTempWorkspace({
      "src/app/page.tsx": "export default function Page() { return null; }\n",
      "src/app/pharoswatchbot/app/mini-app-api.ts": "export const fetchMiniApp = () => 1;\n",
      "src/app/pharoswatchbot/app/use-mini-app-context.ts": 'import { fetchMiniApp } from "./mini-app-api";\nexport const useMiniAppContext = () => fetchMiniApp();\n',
      "src/components/header.tsx": "export const Header = () => null;\n",
      "src/components/badge.tsx": "export const Badge = () => null;\n",
      "scripts/ci/helper.ts": "export const helper = 1;\n",
      "worker/src/lib/__tests__/auth.test.ts": "export const t = 1;\n",
      "src/lib/consumer.ts": 'import { Badge } from "@/components/badge";\nexport { Badge };\n',
    });

    const unimportedChanges = [
      "src/app/page.tsx",
      "src/components/header.tsx",
      "scripts/ci/helper.ts",
      "worker/src/lib/__tests__/auth.test.ts",
    ];
    expect(selectTypedLintFiles(unimportedChanges, { exists: () => true })).toEqual([]);
    await expect(selectTypedLintWithImporters(unimportedChanges, cwd)).resolves.toEqual([]);
    await expect(selectTypedLintWithImporters(["src/components/badge.tsx"], cwd)).resolves.toEqual(["src/lib/consumer.ts"]);
    await expect(selectTypedLintWithImporters(["src/app/pharoswatchbot/app/mini-app-api.ts"], cwd))
      .resolves.toEqual(["src/app/pharoswatchbot/app/use-mini-app-context.ts"]);

    const runCommand = vi.fn(async () => ({ status: 0, aborted: false }));
    const prevCwd = process.cwd();
    process.chdir(cwd);
    try {
      const code = await runChangedEslint({
        argv: ["--typed", ...unimportedChanges.flatMap((file) => ["--file", file])],
        runCommand,
      });
      expect(code).toBe(0);
      expect(runCommand).not.toHaveBeenCalled();
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("still selects typed-lint targets and direct importers for mixed changes", async () => {
    const cwd = createTempWorkspace({
      "src/app/page.tsx": "export default function Page() { return null; }\n",
      "shared/types/status.ts": "export interface Status { ok: boolean }\n",
      "src/lib/status.ts": 'import type { Status } from "@shared/types/status";\nexport type S = Status;\n',
    });
    const selected = await selectTypedLintWithImporters(["src/app/page.tsx", "shared/types/status.ts"], cwd);
    expect(selected).toEqual(["src/lib/status.ts"]);
  });

  it("maps .d.json.ts and .generated.ts edits to their typed-lint importers and catches escaped specifiers", async () => {
    const cwd = createTempWorkspace({
      "shared/data/safety-score-v9/lane-emitter-descriptors-v1.generated.json": '{"lanes":[]}\n',
      "shared/data/safety-score-v9/lane-emitter-descriptors-v1.generated.d.json.ts": "declare const data: { lanes: unknown[] };\nexport default data;\n",
      "worker/src/lib/lane-consumer.ts": 'import descriptors from "@shared/data/safety-score-v9/lane-emitter-descriptors-v1.generated.json";\nexport const count = descriptors.lanes.length;\n',
      "shared/data/foo.d.bar.json": '{"ok":true}\n',
      "shared/data/foo.d.bar.d.json.ts": "declare const data: { ok: true };\nexport default data;\n",
      "worker/src/lib/repeated-marker-consumer.ts": 'import data from "@shared/data/foo.d.bar.json";\nexport const ok = data.ok;\n',
      "shared/lib/editorial-style.generated.ts": "export const RULES = [];\n",
      "shared/lib/editorial-style.ts": 'import { RULES } from "./editorial-style.generated";\nexport { RULES };\n',
      "shared/types/status.ts": "export interface Status { ok: boolean }\n",
      "src/lib/escaped-status.ts": 'import type { Status } from "@shared/types/st\\u0061tus";\nexport type S = Status;\n',
      "src/lib/identity-escaped-status.ts": 'import type { Status } from "@shared/types/st\\atus";\nexport type S = Status;\n',
      "src/lib/continued-status.ts": 'import type { Status } from "@shared/types/st\\\natus";\nexport type S = Status;\n',
    });

    await expect(
      selectTypedLintWithImporters(["shared/data/safety-score-v9/lane-emitter-descriptors-v1.generated.d.json.ts"], cwd),
    ).resolves.toEqual(["worker/src/lib/lane-consumer.ts"]);

    await expect(
      selectTypedLintWithImporters(["shared/data/foo.d.bar.d.json.ts"], cwd),
    ).resolves.toEqual(["worker/src/lib/repeated-marker-consumer.ts"]);

    await expect(
      selectTypedLintWithImporters(["shared/lib/editorial-style.generated.ts"], cwd),
    ).resolves.toEqual(["shared/lib/editorial-style.ts"]);

    await expect(
      selectTypedLintWithImporters(["shared/types/status.ts"], cwd),
    ).resolves.toEqual([
      "src/lib/continued-status.ts",
      "src/lib/escaped-status.ts",
      "src/lib/identity-escaped-status.ts",
    ]);
  });

  it("keeps run-pr-static-checks.ts free of eager typescript and typescript-eslint imports", () => {
    const probe = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "--import",
        "tsx",
        "-e",
        [
          'await import("./scripts/maintenance/run-pr-static-checks.ts");',
          'const { createRequire } = await import("node:module");',
          'const req = createRequire(import.meta.url);',
          'const keys = Object.keys(req.cache ?? {});',
          'const heavy = keys.filter((k) => /[\\\\/]node_modules[\\\\/](?:typescript|typescript-eslint)[\\\\/]/.test(k));',
          'console.log(JSON.stringify(heavy));',
        ].join(" "),
      ],
      { cwd: process.cwd(), encoding: "utf8" },
    ).trim();
    expect(JSON.parse(probe)).toEqual([]);
  });
});

describe("getStaticGuardBaselineDigest cache scoping", () => {
  it("hashes only ESLint allowances so unrelated guard edits preserve ESLint cache", () => {
    const base: {
      schemaVersion: number;
      guards: Record<string, Record<string, Record<string, { count: number; reason: string; fingerprints: string[] }>>>;
    } = {
      schemaVersion: 3,
      guards: {
        "eslint-hard-rules": {},
        "g5-d1-write-fencing": {},
        "g1-fail-open-reads": {
          "worker/src/lib/a.ts": {
            "catch-empty-fallback": { count: 1, reason: "legacy", fingerprints: ["abc"] },
          },
        },
        "g3-sql-d1-safety": {
          "worker/src/api/b.ts": {
            interpolation: { count: 1, reason: "legacy", fingerprints: ["def"] },
          },
        },
      },
    };
    const cwd = createTempWorkspace({
      ".ci/static-guard-baselines.json": JSON.stringify(base, null, 2),
    });
    const initial = getStaticGuardBaselineDigest(cwd);
    expect(initial).toMatch(/^[a-f0-9]{16}$/);

    // Editing g3-sql-d1-safety must NOT rotate the ESLint baseline digest.
    const g3Changed = structuredClone(base);
    g3Changed.guards["g3-sql-d1-safety"] = {};
    writeFileSync(join(cwd, ".ci/static-guard-baselines.json"), JSON.stringify(g3Changed, null, 2));
    expect(getStaticGuardBaselineDigest(cwd)).toBe(initial);

    const hardChanged = structuredClone(base);
    hardChanged.guards["eslint-hard-rules"] = base.guards["g1-fail-open-reads"];
    writeFileSync(join(cwd, ".ci/static-guard-baselines.json"), JSON.stringify(hardChanged, null, 2));
    expect(getStaticGuardBaselineDigest(cwd)).not.toBe(initial);

    // Editing g1-fail-open-reads MUST rotate the ESLint baseline digest.
    const g1Changed = structuredClone(base);
    g1Changed.guards["g1-fail-open-reads"] = {};
    writeFileSync(join(cwd, ".ci/static-guard-baselines.json"), JSON.stringify(g1Changed, null, 2));
    expect(getStaticGuardBaselineDigest(cwd)).not.toBe(initial);
  });
});
