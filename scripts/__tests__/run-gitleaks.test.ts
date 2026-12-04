import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  buildGitleaksMergeResolutionInput,
  buildGitleaksWorktreeInput,
  collectGitleaksTrustedFiles,
  ensurePinnedGitleaks,
  gitleaksCandidateMatchesTrusted,
  GITLEAKS_VERSION,
  resolveGitleaksPin,
  runGitleaks,
  runGitleaksConfigSelfTest,
  runLocalTrustedGitleaks,
  snapshotGitleaksTrustedInputs,
} from "../ci/run-gitleaks";

interface SelfTestFinding {
  File: string;
  StartLine: number;
  RuleID: string;
}

// Report fixture lines independently of scan order.
function selfTestScanStatus(args: string[], transform = (findings: SelfTestFinding[]) => findings): number {
  const root = args.at(-1)!;
  const findings: SelfTestFinding[] = [];
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    for (const [index, line] of lines.entries()) {
      const value = JSON.parse(line);
      const count = findings.length;
      for (const [key, rule] of [["api_key", "generic-api-key"], ["aws_access_key_id", "aws-access-token"], ["pharos_api_key", "pharos-api-key"]]) {
        if (key in value) findings.push({ File: relative(root, file), StartLine: index + 1, RuleID: rule });
      }
      // The unpinned workflows/ ledger segment keeps its reviewed value detectable.
      if (count === findings.length && /workflows\/artifacts\/[^/]+\/\d{4}\.json$/.test(file)) {
        findings.push({ File: relative(root, file), StartLine: index + 1, RuleID: "generic-api-key" });
      }
    }
  }
  const reportPath = args.find((arg) => arg.startsWith("--report-path="))!.slice("--report-path=".length);
  writeFileSync(reportPath, JSON.stringify(transform(findings)));
  return findings.length ? 1 : 0;
}

function writeRepoFile(root: string, path: string, contents: string): void {
  const destination = resolve(root, path);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, contents);
}

const SCANNER = "scripts/ci/run-gitleaks.ts";
const LEAF = "scripts/lib/scanner-leaf.mjs";
const fixtureBinary = async () => "/fake/gitleaks";
const scanDecodedGzip = () => 0;
const gitRange = (base: string, head: string): NodeJS.ProcessEnv => ({ GITLEAKS_BASE_REF: base, GITLEAKS_HEAD_REF: head, NODE_ENV: "test" });
const candidateArgs = (trusted: string) => ["--range", "--candidate-policy", `--trusted-root=${trusted}`];
const stubBinary = (scanStatus: number | ((args: string[]) => number)) => vi.fn((_binary: string, args: string[], _options: Record<string, unknown>) => ({
  status: args[0] === "dir" ? selfTestScanStatus(args) : typeof scanStatus === "number" ? scanStatus : scanStatus(args),
}));

function scannerRepo(root: string): void {
  writeRepoFile(root, SCANNER, 'import "../lib/scanner-helper.mjs";\n');
  writeRepoFile(root, "scripts/lib/scanner-helper.mjs", 'export { value } from "./scanner-leaf.mjs";\n');
  writeRepoFile(root, LEAF, "export const value = 1;\n");
  writeRepoFile(root, ".gitleaks.toml", "[extend]\nuseDefault = true\n");
  writeRepoFile(root, ".gitleaksignore", "# fingerprints\n");
}

describe("run-gitleaks", () => {
  afterEach(() => vi.restoreAllMocks());
  it.each([
    ["linux-x64", "linux_x64.tar.gz", "79a3ab579b53f71efd634f3aaf7e04a0fa0cf206b7ed434638d1547a2470a66e"],
    ["linux-arm64", "linux_arm64.tar.gz", "b4cbbb6ddf7d1b2a603088cd03a4e3f7ce48ee7fd449b51f7de6ee2906f5fa2f"],
    ["darwin-arm64", "darwin_arm64.tar.gz", "b251ab2bcd4cd8ba9e56ff37698c033ebf38582b477d21ebd86586d927cf87e7"],
    ["darwin-x64", "darwin_x64.tar.gz", "ca221d012d247080c2f6f61f4b7a83bffa2453806b0c195c795bbe9a8c775ed5"],
  ])("selects the pinned %s release", (platformKey, assetSuffix, sha256) => {
    expect(resolveGitleaksPin(platformKey)).toEqual({ assetSuffix, sha256 });
  });

  it("returns success without bootstrapping on an unsupported lenient platform", async () => {
    const ensureBinary = vi.fn<() => Promise<string>>();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(
      runGitleaks({ argv: ["--range", "--lenient-platform"], ensureBinary, platformKey: "win32-x64" }),
    ).resolves.toEqual({ status: 0 });

    expect(ensureBinary).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledOnce();
    expect(warning).toHaveBeenCalledWith("[gitleaks] SKIPPED: no pinned binary for win32/x64");
    warning.mockRestore();
  });

  it("throws without bootstrapping on an unsupported strict platform", async () => {
    const ensureBinary = vi.fn<() => Promise<string>>();

    await expect(runGitleaks({ argv: ["--range"], ensureBinary, platformKey: "win32-x64" })).rejects.toThrow(
      "No pinned Gitleaks binary for win32/x64",
    );
    expect(ensureBinary).not.toHaveBeenCalled();
  });

  it("selects requested history ranges, zero-base full history, and worktree bytes", async () => {
    for (const mode of ["range", "full", "worktree"]) {
      const bytes = Buffer.from("new worktree bytes\n");
      const runBinary = stubBinary(0);
      const buildWorktreeInput = vi.fn(() => bytes);
      expect(await runGitleaks({
        argv: [mode === "worktree" ? "--worktree" : "--range"],
        env: gitRange(mode === "full" ? "000000" : "base-sha", "head-sha"),
        platformKey: "linux-x64", ensureBinary: fixtureBinary, runBinary, buildWorktreeInput, scanDecodedGzip,
      })).toEqual({ status: 0 });
      const scan = runBinary.mock.calls.at(-1)!;
      if (mode === "range") expect(scan[1]).toContain("--log-opts=--no-merges base-sha..head-sha");
      if (mode === "full") {
        expect(scan[1][0]).toBe("git");
        expect(scan[1].some((arg) => arg.startsWith("--log-opts"))).toBe(false);
      }
      if (mode === "worktree") {
        expect(scan[1][0]).toBe("stdin");
        expect(scan[2]).toMatchObject({ input: bytes });
      } else expect(buildWorktreeInput).not.toHaveBeenCalled();
    }
  });

  it.each([[0, 0, 0], [1, 0, 1], [0, 1, 1]])(
    "shares one policy self-test across range=%i and tree=%i scans",
    async (rangeStatus, treeStatus, status) => {
      const resolution = Buffer.from("merge resolution bytes");
      const buildMergeResolutionInput = vi.fn(() => resolution);
      const runBinary = stubBinary((args) => args[0] === "git" ? rangeStatus : treeStatus);
      await expect(runGitleaks({
        argv: ["--range", "--tree", "--policy-root=/trusted"],
        env: gitRange("frozen-base", "frozen-head"),
        ensureBinary: fixtureBinary, platformKey: "linux-x64",
        runBinary, buildMergeResolutionInput, scanDecodedGzip,
      })).resolves.toEqual({ status });
      expect(runBinary.mock.calls.map(([, args]) => args[0])).toEqual(["dir", "dir", "dir", "dir", "git", "stdin"]);
      const scans = runBinary.mock.calls.slice(4);
      for (const [, args] of scans) {
        expect(args).toContain("--config=/trusted/.gitleaks.toml");
        expect(args).toContain("--gitleaks-ignore-path=/trusted/.gitleaksignore");
      }
      expect(scans[0][1]).toContain("--log-opts=--no-merges frozen-base..frozen-head");
      expect(scans[1][2]).toMatchObject({ input: resolution });
      expect(buildMergeResolutionInput).toHaveBeenCalledWith({ baseRef: "frozen-base", headRef: "frozen-head" });
    },
  );

  it("fails closed for nonzero scans, spawn errors, and signal termination", async () => {
    for (const [scanResult, status] of [[{ status: 9 }, 9], [{ error: new Error("spawn failed") }, 1], [{ status: null }, 1]] as const) {
      const runBinary = vi.fn((_binary: string, args: string[]): { status?: number | null; error?: unknown } =>
        args[0] === "dir" ? { status: selfTestScanStatus(args) } : scanResult);
      await expect(runGitleaks({
        argv: ["--range"], env: { NODE_ENV: "test" }, platformKey: "linux-x64",
        ensureBinary: fixtureBinary, runBinary,
      })).resolves.toEqual({ status });
    }
  });

  it("scans only the bytes a merge resolution introduced and fails closed on them", async () => {
    const resolution = Buffer.from("api_key = \"introduced-by-resolution\"\n");
    const runBinary = stubBinary(1);
    const buildWorktreeInput = vi.fn(() => Buffer.from("unused\n"));
    const buildMergeResolutionInput = vi.fn(() => resolution);

    await expect(runGitleaks({
      argv: ["--tree"], env: { NODE_ENV: "test" }, platformKey: "linux-x64",
      ensureBinary: fixtureBinary, runBinary, buildWorktreeInput, buildMergeResolutionInput,
    })).resolves.toEqual({ status: 1 });

    const scan = runBinary.mock.calls.at(-1)!;
    expect(scan[1][0]).toBe("stdin");
    expect(scan[1].some((arg) => arg.startsWith("--log-opts"))).toBe(false);
    expect(scan[2]).toMatchObject({ input: resolution });
    expect(buildWorktreeInput).not.toHaveBeenCalled();
    expect(buildMergeResolutionInput).toHaveBeenCalledWith({ baseRef: "origin/main", headRef: "HEAD" });
  });

  it.each(["range", "other extension", "historical merge", "checkout merge", "worktree", "worktree symlink", "corrupt"])(
    "fails closed on changed gzip content from %s",
    async (scope) => {
      const repo = mkdtempSync(join(tmpdir(), "gitleaks-gzip-history-"));
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
      const fixture = scope === "other extension" ? "fixtures/secret.csv.gz" : "fixtures/secret.json.gz";
      const decodedName = fixture.slice(0, -3);
      const secret = ["AKIA", "Q7M2V3N4P6R2S3T5"].join("");
      const payload = JSON.stringify({ aws_access_key_id: secret });
      try {
        git("init", "-q");
        git("config", "user.email", "scanner@example.invalid");
        git("config", "user.name", "Scanner Test");
        git("commit", "-qm", "base", "--allow-empty");
        const base = git("rev-parse", "HEAD");
        const merge = scope.endsWith("merge");
        mkdirSync(join(repo, "fixtures"));
        if (scope === "worktree symlink") {
          writeFileSync(join(repo, "target.gz"), gzipSync(payload));
          symlinkSync(join(repo, "target.gz"), join(repo, fixture));
        } else {
          writeFileSync(join(repo, fixture), scope === "corrupt" ? "invalid gzip" : gzipSync(payload));
          git("add", "--", fixture);
        }
        if (merge) {
          const otherParent = git("commit-tree", git("rev-parse", "HEAD^{tree}"), "-p", base, "-m", "other parent");
          git("update-ref", "HEAD", git("commit-tree", git("write-tree"), "-p", base, "-p", otherParent, "-m", "resolution"));
        } else if (!scope.startsWith("worktree")) {
          git("commit", "-qm", "gzip added");
        }
        if (scope === "range" || scope === "other extension" || scope === "historical merge") {
          git("rm", "--", fixture);
          git("commit", "-qm", "gzip removed before head");
        }
        vi.spyOn(process, "cwd").mockReturnValue(repo);
        const runBinary = stubBinary((args) => {
          if (args[0] !== "detect") return 0;
          expect(args).toContain("--no-git");
          expect(args).toContain("--config=/trusted/.gitleaks.toml");
          const source = args.find((arg) => arg.startsWith("--source="))!.slice("--source=".length);
          const decoded = JSON.parse(readFileSync(join(source, decodedName), "utf8"));
          return decoded.aws_access_key_id === secret ? 1 : 0;
        });
        const scan = runGitleaks({
          argv: [merge ? "--tree" : scope.startsWith("worktree") ? "--worktree" : "--range", "--policy-root=/trusted"],
          env: gitRange(base, scope === "checkout merge" ? base : git("rev-parse", "HEAD")),
          ensureBinary: fixtureBinary, runBinary, platformKey: "linux-x64",
          buildMergeResolutionInput: () => Buffer.alloc(0), buildWorktreeInput: () => Buffer.alloc(0),
        });
        const decodeFailure = scope === "corrupt" || scope === "worktree symlink";
        if (decodeFailure) await expect(scan).rejects.toThrow(`Could not decode gzip fixture: ${fixture}`);
        else await expect(scan).resolves.toEqual({ status: 1 });
        expect(runBinary.mock.calls.filter(([, args]) => args[0] === "detect")).toHaveLength(decodeFailure ? 0 : 1);
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    },
  );

  it("extracts combined-diff lines present in neither parent and nothing for a non-merge HEAD", () => {
    const combined = [
      "diff --cc config.ts",
      "--- a/config.ts",
      "+++ b/config.ts",
      "@@@ -1,2 -1,2 +1,3 @@@",
      "  shared line",
      "+ from parent two only",
      " +from parent one only",
      "++token = \"resolution-only\"",
    ].join("\n");
    const execFile = vi.fn((_file: string, args: readonly string[]) =>
      args.includes("--merges") ? "historical-merge\n" : args.includes("--parents") ? "merge parent1 parent2\n" : combined);
    expect(buildGitleaksMergeResolutionInput({ execFile }).toString()).toBe("token = \"resolution-only\"\ntoken = \"resolution-only\"\n");
    expect(execFile).toHaveBeenCalledWith("git", ["rev-list", "--merges", "origin/main..HEAD"], { encoding: "utf8" });
    expect(execFile).toHaveBeenCalledWith("git", ["diff-tree", "--cc", "--no-color", "-r", "historical-merge"], { encoding: "utf8" });

    const single = vi.fn((_file: string, args: readonly string[]) =>
      args.includes("--merges") ? "\n" : args.includes("--parents") ? "head parent1\n" : combined);
    expect(buildGitleaksMergeResolutionInput({ execFile: single }).toString()).toBe("\n");
    expect(single).toHaveBeenCalledTimes(2);
  });

  it("preserves plus-prefixed hunk payload while excluding real unified and combined file headers", () => {
    const source = '++counter; const marker = "synthetic-review-control-value";';
    const unified = [
      "diff --git a/config.ts b/config.ts", "--- a/config.ts", "+++ b/config.ts",
      "@@ -0,0 +1 @@", `+${source}`,
      "diff --git a/other.ts b/other.ts", "--- a/other.ts", "+++ b/other.ts",
    ].join("\n");
    expect(buildGitleaksWorktreeInput({
      execFile: (_file, args) => args[0] === "diff" ? unified : "",
    }).toString()).toBe(`${source}\n`);
    const combined = [
      "diff --cc config.ts", "--- a/config.ts", "+++ b/config.ts",
      "@@@ -1 -1 +1 @@@", `++${source}`,
    ].join("\n");
    const execFile = (_file: string, args: string[]) =>
      args.includes("--parents") ? "head parent\n" : args.includes("--merges") ? "historical-merge\n" : combined;
    expect(buildGitleaksMergeResolutionInput({ execFile }).toString()).toBe(`${source}\n`);
  });

  it("omits large deleted bodies without dropping added or untracked worktree bytes", () => {
    const repo = mkdtempSync(join(tmpdir(), "gitleaks-worktree-relocation-"));
    const git = (args: string[], options: { encoding: "utf8" } = { encoding: "utf8" }) =>
      execFileSync("git", args, { ...options, cwd: repo });
    try {
      git(["init", "--quiet"]);
      git(["config", "user.email", "scanner-test@example.com"]);
      git(["config", "user.name", "Scanner Test"]);
      writeRepoFile(repo, "ledger.json", `${"reviewed public evidence\n".repeat(60_000)}`);
      writeRepoFile(repo, "changed.ts", "original\n");
      git(["add", "."]);
      git(["commit", "--quiet", "-m", "fixture"]);
      rmSync(join(repo, "ledger.json"));
      writeRepoFile(repo, "changed.ts", "original\nnew tracked bytes\n");
      writeRepoFile(repo, "relocated/ledger.json", "new untracked bytes\n");
      vi.spyOn(process, "cwd").mockReturnValue(repo);
      const input = buildGitleaksWorktreeInput({
        execFile: (_file, args, options) => git(args, options),
      }).toString();
      expect(input).toContain("new tracked bytes\n");
      expect(input).toContain("FILE:relocated/ledger.json\nnew untracked bytes\n");
      expect(input).not.toContain("reviewed public evidence");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("extracts resolution-only lines introduced by historical merges inside the scan range", () => {
    const repo = mkdtempSync(join(tmpdir(), "gitleaks-merge-history-"));
    const git = (args: string[]) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    try {
      git(["init", "-q", "-b", "main", "."]);
      git(["config", "user.email", "t@example.com"]);
      git(["config", "user.name", "t"]);
      writeFileSync(join(repo, "config.txt"), "base\n");
      git(["add", "."]);
      git(["commit", "-qm", "base"]);
      const base = git(["rev-parse", "HEAD"]).trim();

      writeFileSync(join(repo, "config.txt"), "main-side\n");
      git(["commit", "-qam", "main side"]);
      git(["checkout", "-qb", "pr"]);
      git(["reset", "-q", "--hard", base]);
      writeFileSync(join(repo, "config.txt"), "pr-side\n");
      git(["commit", "-qam", "pr side"]);
      // Merge main into the PR branch; the intended conflict makes git exit nonzero.
      try {
        execFileSync("git", ["merge", "--no-commit", "main"], { cwd: repo, encoding: "utf8", stdio: "ignore" });
      } catch {
      }
      // Resolve with a line that exists in neither parent: only a merge-aware lane can see it.
      // Assembled at runtime so the repository's own scan never sees a literal credential.
      const credentialLine = ["++counter; const api", "_key = \"", "A1b2C3d4E5f6G7h8", "I9j0K1l2M3n4O5p6\""].join("");
      writeFileSync(join(repo, "config.txt"), `${credentialLine}\n`);
      git(["add", "."]);
      git(["commit", "-qm", "merge with resolution-only credential"]);
      writeFileSync(join(repo, "trailer.txt"), "later commit\n");
      git(["add", "."]);
      git(["commit", "-qm", "later pr commit"]);
      const head = git(["rev-parse", "HEAD"]).trim();

      const execFile = (file: string, args: string[], options: { encoding: "utf8" }) =>
        execFileSync(file, args, { ...options, cwd: repo }) as string;
      const input = buildGitleaksMergeResolutionInput({ baseRef: base, execFile, headRef: head }).toString();
      expect(input).toContain(credentialLine);
      // The checked-out HEAD is a plain commit here, so the historical merge is
      // the only lane that can carry the resolution-only line.
      expect(git(["rev-list", "--parents", "-n", "1", "HEAD"]).trim().split(/\s+/g)).toHaveLength(2);
    } finally {
      rmSync(repo, { force: true, recursive: true });
    }
  });

  it("rejects untrusted downloads and never extracts them", async () => {
    const cacheRoot = mkdtempSync(join(tmpdir(), "gitleaks-checksum-"));
    const execFile = vi.fn();
    try {
      await expect(ensurePinnedGitleaks({
        cacheRoot, platformKey: "linux-x64", execFile,
        fetchImpl: vi.fn(async () => new Response("untrusted tarball")),
      })).rejects.toThrow("tarball checksum mismatch");
      expect(execFile).not.toHaveBeenCalled();
      expect(readdirSync(join(cacheRoot, `${GITLEAKS_VERSION}-linux-x64`))).toEqual([]);
    } finally {
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });

  it("refuses a tampered cached binary and attempts a verified replacement", async () => {
    const cacheRoot = mkdtempSync(join(tmpdir(), "gitleaks-cache-"));
    const directory = join(cacheRoot, `${GITLEAKS_VERSION}-linux-x64`);
    const fetchImpl = vi.fn(async () => new Response("bad replacement"));
    try {
      mkdirSync(directory);
      writeFileSync(join(directory, "gitleaks"), "original binary");
      writeFileSync(join(directory, "verified.json"), JSON.stringify({
        tarballSha256: resolveGitleaksPin("linux-x64")!.sha256,
        binarySha256: createHash("sha256").update("original binary").digest("hex"),
      }));
      await expect(ensurePinnedGitleaks({ cacheRoot, platformKey: "linux-x64", fetchImpl }))
        .resolves.toBe(join(directory, "gitleaks"));
      expect(fetchImpl).not.toHaveBeenCalled();
      writeFileSync(join(directory, "gitleaks"), "tampered binary");
      await expect(ensurePinnedGitleaks({ cacheRoot, platformKey: "linux-x64", fetchImpl }))
        .rejects.toThrow("tarball checksum mismatch");
      expect(fetchImpl).toHaveBeenCalledOnce();
    } finally {
      rmSync(cacheRoot, { recursive: true, force: true });
    }
  });
  it("batches self-tests into four scans while retaining per-line rule assertions", () => {
    const reports: SelfTestFinding[][] = [];
    const fixtures: Array<Array<{ File: string; StartLine: number }>> = [];
    const runBinary = vi.fn((_binary: string, args: string[]) => {
      const root = args.at(-1)!;
      fixtures.push(readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .flatMap((entry) => {
          const file = join(entry.parentPath, entry.name);
          return readFileSync(file, "utf8").trimEnd().split("\n")
            .map((_, index) => ({ File: relative(root, file), StartLine: index + 1 }));
        }));
      return { status: selfTestScanStatus(args, (findings) => {
        reports.push(findings);
        return findings;
      }) };
    });
    runGitleaksConfigSelfTest("/fake/gitleaks", { runBinary });
    expect(runBinary).toHaveBeenCalledTimes(4);
    expect(fixtures[0].length).toBeGreaterThan(0);
    expect(fixtures[2]).toEqual(fixtures[0]);
    expect(fixtures[3]).toEqual(fixtures[0]);
    expect(fixtures[0]).toEqual(expect.arrayContaining(fixtures[1]));
    expect(reports[0]).toEqual([{
      File: ".github/workflows/artifacts/safety-score-missing-data-reviewed-ledger/0001.json", StartLine: 1, RuleID: "generic-api-key",
    }]);
    for (const [index, RuleID] of [[1, "aws-access-token"], [2, "generic-api-key"], [3, "pharos-api-key"]] as const) {
      expect(reports[index]).toHaveLength(fixtures[index].length);
      expect(reports[index]).toEqual(expect.arrayContaining(
        fixtures[index].map((fixture) => ({ ...fixture, RuleID })),
      ));
    }
    for (const path of [
      "scripts/maintenance/run-worker-smoke.mjs",
      "worker/src/lib/__tests__/v9-slot-window.test.ts",
      "shared/lib/cron-jobs.ts",
      "shared/lib/__tests__/cron-jobs.test.ts",
      "scripts/ci/check-cron-connection-budget.test.ts",
    ]) {
      expect(reports[1]).toContainEqual({ File: path, StartLine: 1, RuleID: "aws-access-token" });
      expect(reports[2]).toContainEqual({ File: path, StartLine: 1, RuleID: "generic-api-key" });
    }
    expect(reports.flat().some((finding) => finding.File.endsWith("meteora-dlmm-pinned.json"))).toBe(false);
    expect(fixtures[0].some(({ File }) => File.endsWith("ledger/0001.json"))).toBe(true);
    for (const fixture of ["raydium-wave4-simulation", "solana-clmm-wave4-pinned"]) {
      const File = `worker/src/cron/dex-liquidity/__tests__/fixtures/${fixture}.json`;
      expect(reports[1]).toContainEqual({ File, StartLine: 1, RuleID: "aws-access-token" });
      expect(reports[2]).toContainEqual({ File, StartLine: 1, RuleID: "generic-api-key" });
    }
  });

  it.each(["aws", "generic", "pharos"])("rejects a single missing %s finding even when the scan exits 1", (group) => {
    const runBinary = vi.fn((_binary: string, args: string[]) => ({
      status: selfTestScanStatus(args, (findings) => args.at(-1)!.endsWith(group) ? findings.slice(1) : findings),
    }));
    expect(() => runGitleaksConfigSelfTest("/fake/gitleaks", { runBinary })).toThrow(`${group} control failed`);
  });

  it("rejects a public control finding and a positive finding with the wrong rule", () => {
    for (const failure of ["public", "rule"]) {
      const runBinary = vi.fn((_binary: string, args: string[]) => ({
        status: selfTestScanStatus(args, (findings) => {
          if (failure === "public" && args.at(-1)!.endsWith("public")) {
            return [{ File: "shared/data/stablecoins/coins/xaum-matrixdock.json", StartLine: 1, RuleID: "generic-api-key" }];
          }
          return failure === "rule" ? findings.map((finding, index) =>
            index === 0 ? { ...finding, RuleID: "wrong-rule" } : finding) : findings;
        }),
      }));
      expect(() => runGitleaksConfigSelfTest("/fake/gitleaks", { runBinary })).toThrow("control failed");
    }
  });

  it("snapshots the actual scanner without installing or scanning", async () => {
    const destination = realpathSync(mkdtempSync(join(tmpdir(), "gitleaks-trusted-")));
    const ensureBinary = vi.fn<() => Promise<string>>();
    try {
      await expect(runGitleaks({ argv: [`--snapshot-trusted=${destination}`], ensureBinary })).resolves.toEqual({ status: 0 });
      expect(ensureBinary).not.toHaveBeenCalled();
      expect(readFileSync(join(destination, SCANNER)))
        .toEqual(readFileSync(resolve(SCANNER)));
      expect(readFileSync(join(destination, ".gitleaks.toml"))).toEqual(readFileSync(".gitleaks.toml"));
      expect(readFileSync(join(destination, ".gitleaksignore"))).toEqual(readFileSync(".gitleaksignore"));
      expect(JSON.parse(readFileSync(join(destination, "package.json"), "utf8"))).toEqual({ private: true, type: "module" });
      const output = execFileSync(process.execPath, [
        join(destination, SCANNER), "--range", "--candidate-policy", `--trusted-root=${destination}`,
      ], { cwd: process.cwd(), encoding: "utf8" });
      expect(output).toContain("[gitleaks] candidate policy identical to trusted base; skipping");
    } finally {
      rmSync(destination, { recursive: true, force: true });
    }
  });

  it("copies transitive imports, re-exports and literal dynamic imports with repo-relative paths", () => {
    const root = mkdtempSync(join(tmpdir(), "gitleaks-closure-"));
    const destination = mkdtempSync(join(tmpdir(), "gitleaks-snapshot-"));
    try {
      scannerRepo(root);
      writeRepoFile(root, LEAF,
        'import { resolve } from "node:path";\nexport const value = /["\']/;\nvoid import("./dynamic.mjs");\n');
      writeRepoFile(root, "scripts/lib/dynamic.mjs", 'export const text = "import \\"./not-a-dependency.mjs\\"";\n');
      const files = collectGitleaksTrustedFiles(root);
      expect(files).toEqual([
        ".gitleaks.toml", ".gitleaksignore", SCANNER,
        "scripts/lib/dynamic.mjs", "scripts/lib/scanner-helper.mjs", LEAF,
      ]);
      snapshotGitleaksTrustedInputs(root, destination);
      for (const file of files) expect(readFileSync(join(destination, file))).toEqual(readFileSync(join(root, file)));
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(destination, { recursive: true, force: true });
    }
  });

  it.each([
    'import "./missing.mjs";',
    'import "not-installed";',
    'void import(computedPath);',
    'void import("../lib/scanner-leaf.mjs" + suffix);',
  ])("fails closed for an unresolved or nonliteral scanner import: %s", (source) => {
    const root = mkdtempSync(join(tmpdir(), "gitleaks-closure-fail-"));
    try {
      scannerRepo(root);
      writeRepoFile(root, SCANNER, source);
      expect(() => collectGitleaksTrustedFiles(root)).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["range", "full", "tree", "worktree"])("uses trusted policy/cache but cwd git input for %s", async (mode) => {
    const policyRoot = resolve("/trusted/policy");
    const ensureBinary = vi.fn(fixtureBinary);
    const input = Buffer.from("cwd git bytes\n");
    const buildMergeResolutionInput = vi.fn(() => input);
    const buildWorktreeInput = vi.fn(() => input);
    const runBinary = stubBinary(0);
    await expect(runGitleaks({
      argv: [`--${mode === "full" ? "range" : mode}`, `--policy-root=${policyRoot}`],
      env: gitRange(mode === "full" ? "000000" : "base", "head"),
      ensureBinary, runBinary, buildMergeResolutionInput, buildWorktreeInput, scanDecodedGzip, platformKey: "linux-x64",
    })).resolves.toEqual({ status: 0 });
    expect(ensureBinary).toHaveBeenCalledWith({ cacheRoot: resolve(policyRoot, ".cache/gitleaks"), platformKey: "linux-x64" });
    for (const call of runBinary.mock.calls) expect(call[1]).toContain(`--config=${resolve(policyRoot, ".gitleaks.toml")}`);
    const scan = runBinary.mock.calls.at(-1)!;
    expect(scan[1]).toContain(`--gitleaks-ignore-path=${resolve(policyRoot, ".gitleaksignore")}`);
    expect(scan[1]).not.toContain("--config=.gitleaks.toml");
    if (mode === "range") expect(scan[1]).toContain("--log-opts=--no-merges base..head");
    if (mode === "tree") expect(buildMergeResolutionInput).toHaveBeenCalledWith({ baseRef: "base", headRef: "head" });
    if (mode === "worktree") expect(buildWorktreeInput).toHaveBeenCalledOnce();
  });

  it.each(["identical", "config", "ignore", "scanner", "helper", "closure"])("checks candidate %s inputs against trusted bytes", async (change) => {
    const root = mkdtempSync(join(tmpdir(), "gitleaks-candidate-"));
    const trusted = mkdtempSync(join(tmpdir(), "gitleaks-base-"));
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      scannerRepo(root);
      snapshotGitleaksTrustedInputs(root, trusted);
      const paths: Record<string, string> = {
        config: ".gitleaks.toml", ignore: ".gitleaksignore", scanner: SCANNER,
        helper: LEAF,
      };
      if (paths[change]) writeFileSync(join(root, paths[change]), `${readFileSync(join(root, paths[change]), "utf8")}\n// changed\n`);
      if (change === "closure") {
        writeRepoFile(root, LEAF, 'import "./added.mjs";\n');
        writeRepoFile(root, "scripts/lib/added.mjs", "export const added = 1;\n");
      }
      vi.spyOn(process, "cwd").mockReturnValue(root);
      const ensureBinary = vi.fn(fixtureBinary);
      const runBinary = stubBinary(1);
      const result = await runGitleaks({
        argv: candidateArgs(trusted),
        env: gitRange("base", "head"),
        ensureBinary, runBinary, platformKey: "linux-x64",
      });
      if (change === "identical") {
        expect(result).toEqual({ status: 0 });
        expect(log).toHaveBeenCalledWith("[gitleaks] candidate policy identical to trusted base; skipping");
        expect(ensureBinary).not.toHaveBeenCalled();
        expect(runBinary).not.toHaveBeenCalled();
      } else {
        expect(result).toEqual({ status: 1 });
        expect(runBinary).toHaveBeenCalledTimes(5);
        expect(runBinary.mock.calls[0][1]).toContain(`--config=${resolve(root, ".gitleaks.toml")}`);
        expect(runBinary.mock.calls.at(-1)![1]).toContain("--log-opts=--no-merges base..head");
        expect(log).not.toHaveBeenCalled();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(trusted, { recursive: true, force: true });
    }
  });

  it("fails changed candidate policy before the range scan when one self-test finding is absent", async () => {
    const root = mkdtempSync(join(tmpdir(), "gitleaks-candidate-fail-"));
    const trusted = mkdtempSync(join(tmpdir(), "gitleaks-trusted-fail-"));
    try {
      scannerRepo(root);
      snapshotGitleaksTrustedInputs(root, trusted);
      writeRepoFile(root, ".gitleaksignore", "# changed candidate\n");
      vi.spyOn(process, "cwd").mockReturnValue(root);
      const runBinary = vi.fn((_binary: string, args: string[]) => ({
        status: selfTestScanStatus(args, (findings) => findings.slice(1)),
      }));
      await expect(runGitleaks({
        argv: candidateArgs(trusted),
        ensureBinary: fixtureBinary, runBinary, platformKey: "linux-x64",
      })).rejects.toThrow("public control failed");
      expect(runBinary.mock.calls.every((call) => call[1][0] === "dir")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(trusted, { recursive: true, force: true });
    }
  });

  it("requires a trusted root for candidate mode and rejects changing its policy or scan mode", async () => {
    for (const argv of [
      ["--candidate-policy"],
      ["--candidate-policy", "--trusted-root=/trusted", "--policy-root=/other"],
      ["--candidate-policy", "--trusted-root=/trusted", "--tree"],
    ]) {
      await expect(runGitleaks({ argv })).rejects.toThrow();
    }
  });

  it("dispositions exactly the two reviewed historical public identifiers", () => {
    const entries = readFileSync(".gitleaksignore", "utf8").split("\n");
    const reviewed = [
      "aa117604c0ad6f7f352ac0e65fd6395374ae6a36:docs/runbooks/blacklist-sync.md:generic-api-key:53",
      "e9ffbf3f450f9f461080c069472f7144b29a843e:worker/src/lib/__tests__/scheduler-liveness.test.ts:generic-api-key:68",
    ];
    for (const entry of reviewed) {
      expect(entries.filter((line) => line === entry)).toHaveLength(1);
      const [commit, path, rule, line] = entry.split(":");
      for (const variant of [
        `${commit.replace(/.$/, commit.endsWith("0") ? "1" : "0")}:${path}:${rule}:${line}`,
        `${commit}:${path}.bak:${rule}:${line}`,
        `${commit}:${path}:aws-access-token:${line}`,
        `${commit}:${path}:${rule}:${Number(line) + 1}`,
      ]) {
        expect(entries).not.toContain(variant);
      }
    }
    // Exact fingerprints only: every entry naming these paths is commit-pinned with a rule and line.
    for (const path of ["docs/runbooks/blacklist-sync.md", "worker/src/lib/__tests__/scheduler-liveness.test.ts"]) {
      for (const line of entries.filter((entry) => entry.includes(path))) {
        const [commit, entryPath, rule, lineNo] = line.split(":");
        expect(commit).toMatch(/^[0-9a-f]{40}$/);
        expect([entryPath, rule.length > 0, /^\d+$/.test(lineNo)]).toEqual([path, true, true]);
      }
    }
  });
});

const strongPolicy = "[extend]\nuseDefault = true\n";
const weakPolicy = "[extend]\nuseDefault = false\n";

interface FixtureRepo {
  root: string;
  baseSha: string;
  strongHeadSha: string;
  weakHeadSha: string;
  legacySetupSha: string;
  mergeSha: string;
  git: (...args: string[]) => string;
}

let repo: FixtureRepo;

// One repository serves every case; revisions are committed once in beforeAll
// and each test only reads objects. Rebuilding an 11-command repository per
// case was the fixture's dominant cost.
beforeAll(() => {
  const root = mkdtempSync(join(tmpdir(), "pharos-local-trusted-test-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" }).trim();
  const put = (path: string, bytes: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), bytes);
  };
  git("init", "--quiet");
  git("config", "user.name", "Scanner Test");
  git("config", "user.email", "scanner@example.invalid");
  put(SCANNER, 'import "../lib/scanner-helper.mjs";\n');
  put("scripts/lib/scanner-helper.mjs", "export const marker = 'trusted';\n");
  put(".gitleaks.toml", strongPolicy);
  put(".gitleaksignore", "# reviewed fingerprints\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  const baseSha = git("rev-parse", "HEAD");
  put("change.txt", "candidate content\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "head");
  const strongHeadSha = git("rev-parse", "HEAD");
  git("checkout", "--quiet", "--detach", baseSha);
  put(".gitleaks.toml", weakPolicy);
  put("change.txt", "candidate content\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "weak-policy head");
  const weakHeadSha = git("rev-parse", "HEAD");
  git("checkout", "--quiet", "--detach", baseSha);
  put(SCANNER, 'export async function runGitleaks() { throw new Error("private scanner diagnostic"); }\n');
  git("add", SCANNER);
  git("commit", "--quiet", "-m", "scanner setup failure");
  const legacySetupSha = git("rev-parse", "HEAD");
  // Make the caller's checkout differ from every requested head, and its policy
  // differ from every commit: neither ambient input may select scanner policy.
  git("checkout", "--quiet", "--detach", baseSha);
  put(".gitleaks.toml", "# ambient policy must not be read\n");
  const mergeSha = git("commit-tree", git("rev-parse", `${baseSha}^{tree}`),
    "-p", baseSha, "-p", weakHeadSha, "-m", "synthetic merge");
  repo = { root, baseSha, strongHeadSha, weakHeadSha, legacySetupSha, mergeSha, git };
});

afterAll(() => {
  if (repo) rmSync(repo.root, { recursive: true, force: true });
});

function fixture(weaken = false) {
  return { ...repo, headSha: weaken ? repo.weakHeadSha : repo.strongHeadSha };
}

type ScannerOptions = Record<string, unknown>;
function stubScanner(onScan: (args: string[], options: ScannerOptions) => number = () => 0) {
  return vi.fn((_binary: string, args: string[], options: ScannerOptions) => {
    const snapshot = args.find((arg) => arg.startsWith("--snapshot-trusted="));
    if (snapshot) {
      snapshotGitleaksTrustedInputs(resolve(dirname(args[1]), "../.."), snapshot.slice("--snapshot-trusted=".length));
      return { status: 0 };
    }
    return { status: onScan(args, options) };
  });
}

describe("local trusted Gitleaks", () => {
  it.each([
    ["", "a".repeat(40)],
    ["origin/main", "a".repeat(40)],
    ["a".repeat(40), "HEAD"],
    ["0".repeat(40), "a".repeat(40)],
    ["a".repeat(40), "a".repeat(39)],
  ])("rejects invalid frozen refs before running a scanner (%s, %s)", async (baseSha, headSha) => {
    const runScanner = stubScanner();
    const result = await runLocalTrustedGitleaks({ baseSha, headSha, repoRoot: "/nonexistent" }, { runScanner });
    expect(result).toMatchObject({ ok: false, exitCode: 2 });
    expect(runScanner).not.toHaveBeenCalled();
  });

  it.each([
    ["--local-trusted"],
    ["--local-trusted", "--base=HEAD", `--head=${"a".repeat(40)}`],
    ["--local-trusted", `--base=${"a".repeat(40)}`, `--head=${"b".repeat(40)}`, "--lenient-platform"],
    ["--local-trusted", "--range"],
    ["--local-trusted", "--base"],
    ["--local-trusted", "--unknown"],
    ["--local-trusted", "unexpected"],
    ["--local-trusted", `--base=${"a".repeat(40)}`, `--base=${"a".repeat(40)}`],
  ])("rejects ambiguous or weaker local CLI arguments: %j", async (...argv) => {
    const ensureBinary = vi.fn();
    await expect(runGitleaks({ argv, ensureBinary })).rejects.toThrow();
    expect(ensureBinary).not.toHaveBeenCalled();
  });

  it("uses base policy even when candidate policy is weaker, and stops on trusted findings", async () => {
    const { root, baseSha, headSha } = fixture(true);
    let scanRoot = "";
    const runScanner = stubScanner((args, options) => {
      scanRoot = String(options.cwd);
      const policyRoot = args.find((arg) => arg.startsWith("--policy-root="))!.slice("--policy-root=".length);
      // Model the historical regression: weak candidate would be clean, but
      // the trusted policy detects findings. No fixture secret is required.
      return readFileSync(join(policyRoot, ".gitleaks.toml"), "utf8") === strongPolicy ? 1 : 0;
    });
    const result = await runLocalTrustedGitleaks({ repoRoot: root, baseSha, headSha }, { runScanner });
    expect(result).toMatchObject({ ok: false, exitCode: 1 });
    expect(runScanner).toHaveBeenCalledTimes(2);
    expect(existsSync(scanRoot)).toBe(false);
  });

  it.each([false, true])("sequences trusted passes before candidate policy (changed=%s) on the frozen head", async (weaken) => {
    const { root, baseSha, headSha, git } = fixture(weaken);
    let scanRoot = "";
    let candidateScanNeeded = false;
    const phases: string[] = [];
    const runScanner = stubScanner((args, options) => {
      scanRoot = String(options.cwd);
      const currentHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: scanRoot, encoding: "utf8" }).trim();
      expect(currentHead).toBe(headSha);
      expect(options.env).toMatchObject({ GITLEAKS_BASE_REF: baseSha, GITLEAKS_HEAD_REF: headSha, GITLEAKS_FULL_HISTORY: "0" });
      if (args.includes("--candidate-policy")) {
        phases.push("candidate");
        const trustedRoot = args.find((arg) => arg.startsWith("--trusted-root="))!.slice("--trusted-root=".length);
        candidateScanNeeded = !gitleaksCandidateMatchesTrusted(scanRoot, trustedRoot);
        expect(readFileSync(join(scanRoot, ".gitleaks.toml"), "utf8")).toBe(weaken ? weakPolicy : strongPolicy);
      } else {
        phases.push(args.includes("--tree") ? "tree" : "range");
        const trustedRoot = args.find((arg) => arg.startsWith("--policy-root="))!.slice("--policy-root=".length);
        expect(readFileSync(join(trustedRoot, "scripts/lib/scanner-helper.mjs"), "utf8")).toContain("trusted");
        expect(readFileSync(join(trustedRoot, ".gitleaks.toml"), "utf8")).toBe(strongPolicy);
      }
      return 0;
    });
    const result = await runLocalTrustedGitleaks({ repoRoot: root, baseSha, headSha }, { runScanner });
    expect(result).toMatchObject({ ok: true, exitCode: 0 });
    expect(phases).toEqual(["range", "tree", "candidate"]);
    expect(candidateScanNeeded).toBe(weaken);
    expect(git("rev-parse", "HEAD")).toBe(baseSha);
    expect(readFileSync(join(root, ".gitleaks.toml"), "utf8")).toBe("# ambient policy must not be read\n");
    expect(existsSync(dirname(scanRoot))).toBe(false);
  });

  it("adds a parity merge checkout without changing branch range or candidate policy", async () => {
    const { root, baseSha, headSha, mergeSha, git } = fixture(true);
    // The synthetic merge tree intentionally has base policy, while the branch
    // has weaker candidate policy. Candidate inputs must still come from head.
    let scanRoot = "";
    const runScanner = stubScanner((args, options) => {
      scanRoot = String(options.cwd);
      expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: scanRoot, encoding: "utf8" }).trim()).toBe(mergeSha);
      expect(options.env).toMatchObject({ GITLEAKS_BASE_REF: baseSha, GITLEAKS_HEAD_REF: headSha });
      if (args.includes("--candidate-policy")) {
        expect(readFileSync(join(scanRoot, ".gitleaks.toml"), "utf8")).toBe(weakPolicy);
      }
      return 0;
    });
    expect(await runLocalTrustedGitleaks({ repoRoot: root, baseSha, headSha, mergeSha }, { runScanner }))
      .toMatchObject({ ok: true, exitCode: 0 });
    expect(runScanner).toHaveBeenCalledTimes(4);
    expect(git("rev-parse", "HEAD")).toBe(baseSha);
    expect(existsSync(dirname(scanRoot))).toBe(false);
  });

  it("rejects an invalid optional parity merge before scanning", async () => {
    const runScanner = stubScanner();
    expect(await runLocalTrustedGitleaks({
      repoRoot: "/nonexistent", baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeSha: "HEAD",
    }, { runScanner })).toMatchObject({ ok: false, exitCode: 2 });
    expect(runScanner).not.toHaveBeenCalled();
  });

  it("cleans temporary inputs after a scanner setup exception without exposing its message", async () => {
    const { root, baseSha, headSha } = fixture();
    let scanRoot = "";
    const runScanner = stubScanner((_args, options) => {
      scanRoot = String(options.cwd);
      throw new Error("private scanner diagnostic");
    });
    const result = await runLocalTrustedGitleaks({ repoRoot: root, baseSha, headSha }, { runScanner });
    expect(result).toMatchObject({ ok: false, exitCode: 2 });
    expect(result.summary).not.toContain("private scanner diagnostic");
    expect(existsSync(dirname(scanRoot))).toBe(false);
  });

  it("reports unavailable history as setup failure without starting a scanner", async () => {
    const { root, baseSha } = fixture();
    const runScanner = stubScanner();
    expect(await runLocalTrustedGitleaks({ repoRoot: root, baseSha, headSha: "f".repeat(40) }, { runScanner }))
      .toMatchObject({ ok: false, exitCode: 2 });
    expect(runScanner).not.toHaveBeenCalled();
  });

  it("maps legacy scanner setup throws to exit 2 without printing private diagnostics", async () => {
    const { root, legacySetupSha } = fixture();
    const outcome = await runLocalTrustedGitleaks({ repoRoot: root, baseSha: legacySetupSha, headSha: legacySetupSha });
    expect(outcome).toMatchObject({ ok: false, exitCode: 2 });
    expect(outcome.summary).not.toContain("private scanner diagnostic");
  });

  it("returns help and usage exit codes at the direct and symlinked CLI boundary", () => {
    const root = mkdtempSync(join(tmpdir(), "gitleaks-cli-symlink-"));
    try {
      const scanner = resolve(SCANNER);
      const alias = join(root, "run-gitleaks.ts");
      symlinkSync(scanner, alias);
      for (const entry of [scanner, alias]) {
        const help = spawnSync(process.execPath, [entry, "--help"], { encoding: "utf8" });
        expect(help.status).toBe(0);
        expect(help.stdout).toContain("Usage: run-gitleaks.ts");
        const outcome = spawnSync(process.execPath, [entry, "--local-trusted"], { encoding: "utf8" });
        expect(outcome.status).toBe(2);
        expect(outcome.stderr).not.toContain("Secret:");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
