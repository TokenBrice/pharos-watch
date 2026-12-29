import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildMethodologyVersionArtifacts,
  parseLaneKeysByDirectoryFromMetadataSource,
} from "../build-data/generate-methodology-versions";
import { METHODOLOGY_LANES } from "@shared/lib/methodology-versions/metadata.mts";
import { CliUsageError } from "../lib/cli-args.mjs";
import {
  buildMethodologySyncSteps,
  runMethodologySyncCli,
  type MethodologySyncStep,
} from "../maintenance/methodology-sync";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

function withMethodologyFixtureRepo(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "pharos-methodology-sync-"));
  try {
    cpSync(resolve(REPO_ROOT, "shared/data/methodology-changelogs"), join(dir, "shared/data/methodology-changelogs"), {
      recursive: true,
    });
    cpSync(resolve(REPO_ROOT, ".ci/adr3-methodology-ledger.json"), join(dir, ".ci/adr3-methodology-ledger.json"));
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("methodology:sync CLI", () => {
  it("handles --help and rejects unsupported flags before running any writer", () => {
    const steps: MethodologySyncStep[] = [];
    const output: string[] = [];
    runMethodologySyncCli(["--help"], {
      runStep: (step) => {
        steps.push(step);
      },
      stdout: { write: (text) => output.push(text) },
    });
    expect(steps).toEqual([]);
    expect(output.join("")).toContain("--accept-methodology-digest");

    for (const badArgv of [
      ["--check"],
      ["--unknown"],
      ["--accept-methodology-digest=not-a-lane"],
      ["unexpected-positional"],
    ]) {
      expect(() =>
        runMethodologySyncCli(badArgv, {
          runStep: (step) => {
            steps.push(step);
          },
        }),
      ).toThrow(CliUsageError);
      expect(steps).toEqual([]);
    }
  });

  it("runs version, OpenAPI, API reference, doc-contracts, and ledger steps in order", () => {
    const steps: MethodologySyncStep[] = [];
    runMethodologySyncCli(
      ["--accept-methodology-digest=stability-index", "--accept-methodology-digest=yield"],
      {
        runStep: (step) => {
          steps.push(step);
        },
      },
    );
    expect(steps).toEqual(buildMethodologySyncSteps(["stability-index", "yield"]));
    expect(steps.map((step) => step.script)).toEqual([
      "scripts/build-data/generate-methodology-versions.ts",
      "scripts/maintenance/generate-openapi-spec.ts",
      "scripts/maintenance/generate-api-reference.ts",
      "scripts/maintenance/generate-doc-contracts.ts",
      "scripts/maintenance/generate-doc-contracts.ts",
    ]);
    expect(steps[4]!.args).toEqual([
      "--record-methodology-ledger",
      "--accept-methodology-digest=stability-index",
      "--accept-methodology-digest=yield",
    ]);
    for (const step of steps) {
      expect(existsSync(resolve(REPO_ROOT, step.script)), step.script).toBe(true);
    }
  });
});

describe("methodology version shard retention guards", () => {
  it("rejects omitting the latest shard when the derived version regresses below the ledger", () => {
    withMethodologyFixtureRepo((dir) => {
      unlinkSync(join(dir, "shared/data/methodology-changelogs/pricing-pipeline/v7.json"));
      expect(() => buildMethodologyVersionArtifacts(dir, { retentionBase: null })).toThrow(/regressed below recorded ledger version/i);
    });
  });

  it("rejects dropping an older historical shard relative to git history", () => {
    withMethodologyFixtureRepo((dir) => {
      const git = (args: string[]) =>
        execFileSync("git", args, {
          cwd: dir,
          stdio: "ignore",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
      git(["init", "-q"]);
      git(["add", "shared/data/methodology-changelogs", ".ci/adr3-methodology-ledger.json"]);
      git(["commit", "-q", "-m", "baseline"]);

      // Dropping an older shard keeps the latest version intact, so git history catches it.
      unlinkSync(join(dir, "shared/data/methodology-changelogs/pricing-pipeline/v5.json"));
      expect(() => buildMethodologyVersionArtifacts(dir, { retentionBase: "HEAD" })).toThrow(/disappeared/i);
    });
  });

  it("handles minimal historical base shard shapes and rejects unmapped historical directories", () => {
    withMethodologyFixtureRepo((dir) => {
      const git = (args: string[]) =>
        execFileSync("git", args, {
          cwd: dir,
          stdio: "ignore",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
      // Commit a base blob with minimal `{ version }` entries (simulating an older schema)
      // plus an unmapped directory test case.
      const v5Path = join(dir, "shared/data/methodology-changelogs/pricing-pipeline/v5.json");
      const realV5 = readFileSync(v5Path, "utf8");
      const minimalV5 = (JSON.parse(realV5) as Array<{ version: string }>).map(({ version }) => ({ version }));
      writeFileSync(v5Path, `${JSON.stringify(minimalV5, null, 2)}\n`, "utf8");
      git(["init", "-q"]);
      git(["add", "shared/data/methodology-changelogs", ".ci/adr3-methodology-ledger.json"]);
      git(["commit", "-q", "-m", "minimal-base"]);

      // Restore full current v5.json on HEAD working tree -> minimal base parses cleanly.
      writeFileSync(v5Path, realV5, "utf8");
      expect(() => buildMethodologyVersionArtifacts(dir, { retentionBase: "HEAD" })).not.toThrow();

      // An unmapped directory at base must fail closed rather than silently skipping.
      const strayDir = join(dir, "shared/data/methodology-changelogs/unmapped-lane");
      cpSync(join(dir, "shared/data/methodology-changelogs/pricing-pipeline"), strayDir, { recursive: true });
      git(["add", "shared/data/methodology-changelogs/unmapped-lane"]);
      git(["commit", "-q", "-m", "add-unmapped"]);
      rmSync(strayDir, { recursive: true, force: true });
      expect(() => buildMethodologyVersionArtifacts(dir, { retentionBase: "HEAD" })).toThrow(/not mapped to any lane/i);
    });
  });

  it("parses all 12 nested lane descriptors from metadata.mts and tracks directory moves", () => {
    const metadataSource = readFileSync(resolve(REPO_ROOT, "shared/lib/methodology-versions/metadata.mts"), "utf8");
    const parsed = parseLaneKeysByDirectoryFromMetadataSource(metadataSource);
    expect(parsed.size).toBe(METHODOLOGY_LANES.length);
    for (const lane of METHODOLOGY_LANES) {
      expect(parsed.get(lane.changelogDirectory)).toBe(lane.key);
    }

    withMethodologyFixtureRepo((dir) => {
      const git = (args: string[]) =>
        execFileSync("git", args, {
          cwd: dir,
          stdio: "ignore",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
      // Simulate base commit where pricing-pipeline lived in a legacy directory in real nested metadata.mts.
      const legacyDirRel = "shared/data/methodology-changelogs/pricing-pipeline-legacy";
      cpSync(join(dir, "shared/data/methodology-changelogs/pricing-pipeline"), join(dir, legacyDirRel), {
        recursive: true,
      });
      rmSync(join(dir, "shared/data/methodology-changelogs/pricing-pipeline"), { recursive: true, force: true });
      const baseMetaPath = join(dir, "shared/lib/methodology-versions/metadata.mts");
      cpSync(resolve(REPO_ROOT, "shared/lib/methodology-versions/metadata.mts"), baseMetaPath);
      writeFileSync(
        baseMetaPath,
        metadataSource.replace("shared/data/methodology-changelogs/pricing-pipeline", legacyDirRel),
        "utf8",
      );
      git(["init", "-q"]);
      git(["add", "shared/data/methodology-changelogs", "shared/lib/methodology-versions/metadata.mts", ".ci/adr3-methodology-ledger.json"]);
      git(["commit", "-q", "-m", "legacy-dir-base"]);

      // Move all shards into the current directory -> valid move passes retention.
      cpSync(join(dir, legacyDirRel), join(dir, "shared/data/methodology-changelogs/pricing-pipeline"), {
        recursive: true,
      });
      rmSync(join(dir, legacyDirRel), { recursive: true, force: true });
      expect(() => buildMethodologyVersionArtifacts(dir, { retentionBase: "HEAD" })).not.toThrow();

      // Drop a historical shard during the directory move -> fails closed against historical mapping.
      unlinkSync(join(dir, "shared/data/methodology-changelogs/pricing-pipeline/v5.json"));
      expect(() => buildMethodologyVersionArtifacts(dir, { retentionBase: "HEAD" })).toThrow(/disappeared/i);
    });
  });

  it("emits updated lane version leaf on a simulated PSI bump", () => {
    withMethodologyFixtureRepo((dir) => {
      const psiPath = join(dir, "shared/data/methodology-changelogs/stability-index/v3.json");
      const entries = JSON.parse(readFileSync(psiPath, "utf8")) as Array<Record<string, unknown>>;
      const head = entries[0]!;
      const [major, minor] = String(head.version).split(".").map(Number);
      const nextVersion = `${major}.${minor! + 1}`;
      entries.unshift({
        ...head,
        version: nextVersion,
        title: `Simulated PSI v${nextVersion}`,
        date: "2026-12-29",
        effectiveAt: Number(head.effectiveAt) + 86_400,
      });
      writeFileSync(psiPath, `${JSON.stringify(entries, null, 2)}\n`, "utf8");

      const artifacts = buildMethodologyVersionArtifacts(dir, { retentionBase: null });
      const psiLeaf = artifacts.find((artifact) => artifact.path.endsWith("stability-index.generated.ts"));
      expect(psiLeaf?.contents).toContain(`PSI_METHODOLOGY_VERSION = "${nextVersion}"`);
    });
  });
});
