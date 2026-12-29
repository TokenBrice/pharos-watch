import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  buildGitleaksWorktreeInput as buildWorktreeInput, collectGitleaksMergeResolutions as collectMerges,
  collectGitleaksTrustedFiles, ensurePinnedGitleaks, gitleaksCandidateMatchesTrusted, GITLEAKS_VERSION,
  resolveGitleaksPin, runGitleaks, runGitleaksConfigSelfTest, runLocalTrustedGitleaks, snapshotGitleaksTrustedInputs,
} from "../ci/run-gitleaks";

interface SelfTestFinding { File: string; StartLine: number; RuleID: string; }

function selfTestScanStatus(args: string[], transform = (findings: SelfTestFinding[]) => findings): number {
  const root = args.at(-1)!, findings: SelfTestFinding[] = [];
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    for (const [index, line] of readFileSync(file, "utf8").trimEnd().split("\n").entries()) {
      const value = JSON.parse(line), count = findings.length;
      for (const [key, rule] of [["api_key", "generic-api-key"], ["aws_access_key_id", "aws-access-token"], ["pharos_api_key", "pharos-api-key"]]) {
        if (key in value) findings.push({ File: relative(root, file), StartLine: index + 1, RuleID: rule });
      }
      if (count === findings.length && (
        /workflows\/artifacts\/[^/]+\/\d{4}\.json$/.test(file)
        || (file.endsWith("transfer-review-overlays/brsrv-blackrock.json") && String(value.contractOrTokenId ?? "").startsWith("8db269c3"))
        || (file.endsWith("transfer-review-overlays/usdm-moneta.json") && String(value.contractOrTokenId ?? "").startsWith("fe7c786a"))
        || file.endsWith("transfer-review-overlays/usdt-tether.json")
      )) {
        findings.push({ File: relative(root, file), StartLine: index + 1, RuleID: "generic-api-key" });
      }
    }
  }
  const reportPath = args.find((a) => a.startsWith("--report-path="))!.slice("--report-path=".length);
  writeFileSync(reportPath, JSON.stringify(transform(findings)));
  return findings.length ? 1 : 0;
}

function writeRepoFile(root: string, path: string, contents: string): void {
  const dest = resolve(root, path);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, contents);
}

async function withTmp<T>(prefix: string, fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function initGitRepo(cwd: string, initArgs = ["-q"]) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", ...initArgs);
  git("config", "user.email", "scanner@example.invalid");
  git("config", "user.name", "Scanner Test");
  return git;
}

const SCANNER = "scripts/ci/run-gitleaks.ts", LEAF = "scripts/lib/scanner-leaf.mjs";
const fixtureBinary = async () => "/fake/gitleaks", scanDecodedGzip = () => 0;
const LOG_OPTS = "--log-opts=--no-renames --text";
const gitRange = (base: string, head: string): NodeJS.ProcessEnv => ({ GITLEAKS_BASE_REF: base, GITLEAKS_HEAD_REF: head, NODE_ENV: "test" });
const candidateArgs = (trusted: string) => ["--range", "--candidate-policy", `--trusted-root=${trusted}`];
const flagVal = (args: string[], prefix: string) => args.find((a) => a.startsWith(prefix))!.slice(prefix.length);
const stubBinary = (scanStatus: number | ((args: string[]) => number)) => vi.fn((_b: string, args: string[], _o: Record<string, unknown>) => ({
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
    await expect(runGitleaks({ argv: ["--range", "--lenient-platform"], ensureBinary, platformKey: "win32-x64" })).resolves.toEqual({ status: 0 });
    expect(ensureBinary).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledOnce();
    expect(warning).toHaveBeenCalledWith("[gitleaks] SKIPPED: no pinned binary for win32/x64");
  });

  it("throws without bootstrapping on an unsupported strict platform", async () => {
    const ensureBinary = vi.fn<() => Promise<string>>();
    await expect(runGitleaks({ argv: ["--range"], ensureBinary, platformKey: "win32-x64" })).rejects.toThrow("No pinned Gitleaks binary for win32/x64");
    expect(ensureBinary).not.toHaveBeenCalled();
  });

  it.each([[0, 0, 0], [1, 0, 1], [0, 1, 1]])("shares one policy self-test across range=%i and tree=%i scans", async (rangeStatus, treeStatus, status) => {
    const lines = ["merge resolution bytes"], collectMerge = vi.fn(() => [{ path: "a.ts", lines }]);
    const runBinary = stubBinary((args) => args[0] === "git" ? rangeStatus : treeStatus);
    await expect(runGitleaks({
      argv: ["--range", "--tree", "--policy-root=/trusted"], env: gitRange("frozen-base", "frozen-head"),
      ensureBinary: fixtureBinary, platformKey: "linux-x64", runBinary, collectMergeResolutions: collectMerge, scanDecodedGzip,
    })).resolves.toEqual({ status });
    expect(runBinary.mock.calls.map(([, args]) => args[0])).toEqual(["dir", "dir", "dir", "dir", "git", "detect", "stdin"]);
    const scans = runBinary.mock.calls.filter(([, args]) => ["git", "stdin"].includes(args[0]));
    for (const [, args] of scans) { expect(args).toContain("--config=/trusted/.gitleaks.toml"); expect(args).toContain("--gitleaks-ignore-path=/trusted/.gitleaksignore"); }
    expect(scans[0][1]).toContain(`${LOG_OPTS} --no-merges frozen-base..frozen-head`);
    expect(scans[1][2]).toMatchObject({ input: Buffer.from(`\n${lines[0]}\n`) });
    expect(collectMerge).toHaveBeenCalledWith(expect.objectContaining({ baseRef: "frozen-base", headRef: "frozen-head" }));
  });

  it("fails closed for nonzero scans, spawn errors, and signal termination", async () => {
    for (const [scanResult, status] of [[{ status: 9 }, 9], [{ error: new Error("spawn failed") }, 1], [{ status: null }, 1]] as const) {
      const runBinary = vi.fn((_b: string, args: string[]): { status?: number | null; error?: unknown } => args[0] === "dir" ? { status: selfTestScanStatus(args) } : scanResult);
      await expect(runGitleaks({ argv: ["--range"], env: { NODE_ENV: "test" }, platformKey: "linux-x64", ensureBinary: fixtureBinary, runBinary })).resolves.toEqual({ status });
    }
  });

  it("scans only the bytes a merge resolution introduced and fails closed on them", async () => {
    const lines = ['api_key = "introduced-by-resolution"'], runBinary = stubBinary(1);
    const buildWorktree = vi.fn(() => Buffer.from("unused\n")), collectMerge = vi.fn(() => [{ path: "a.ts", lines }]);
    await expect(runGitleaks({ argv: ["--tree"], env: { NODE_ENV: "test" }, platformKey: "linux-x64", ensureBinary: fixtureBinary, runBinary, buildWorktreeInput: buildWorktree, collectMergeResolutions: collectMerge })).resolves.toEqual({ status: 1 });
    const scan = runBinary.mock.calls.at(-1)!;
    expect([scan[1][0], scan[1].some((a) => a.startsWith("--log-opts"))]).toEqual(["stdin", false]);
    expect(scan[2]).toMatchObject({ input: Buffer.from(`\n${lines[0]}\n`) });
    expect(buildWorktree).not.toHaveBeenCalled();
    expect(collectMerge).toHaveBeenCalledWith(expect.objectContaining({ baseRef: "origin/main", fullHistory: false, headRef: "HEAD" }));
  });

  it.each([["clean", 0], ["leak", 1]] as const)("scans merge results under their paths and unread files without one (%s)", async (scope, status) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const runBinary = stubBinary((args) => {
      if (args[0] !== "detect") return 0;
      const root = flagVal(args, "--source="), canary = { File: join(root, "0/data/a.json"), StartLine: 3, RuleID: "aws-access-token" };
      expect(readFileSync(canary.File, "utf8").split("\n").slice(0, 2)).toEqual(["one", "two"]);
      writeFileSync(flagVal(args, "--report-path="), JSON.stringify([canary, ...(scope === "leak" ? [{ ...canary, StartLine: 2 }] : [])]));
      return 1;
    });
    await expect(runGitleaks({
      argv: ["--tree"], env: { NODE_ENV: "test" }, platformKey: "linux-x64", ensureBinary: fixtureBinary, runBinary, scanDecodedGzip,
      collectMergeResolutions: () => [{ path: "data/a.json", lines: ["one", "two"] }, { path: "package-lock.json", lines: ["skipped"] }, { path: "../out", lines: ["odd"] }],
    })).resolves.toEqual({ status });
    expect(runBinary.mock.calls.at(-1)![2]).toMatchObject({ input: Buffer.from("\nskipped\nodd\n") });
  });

  it.each(["range", "other extension", "historical merge", "checkout merge", "worktree", "worktree symlink", "corrupt"])(
    "fails closed on changed gzip content from %s",
    (scope) => withTmp("gitleaks-gzip-history-", async (dir) => {
      const git = initGitRepo(dir), fixture = scope === "other extension" ? "fixtures/secret.csv.gz" : "fixtures/secret.json.gz";
      const secret = ["AKIA", "Q7M2V3N4P6R2S3T5"].join(""), payload = JSON.stringify({ aws_access_key_id: secret }), merge = scope.endsWith("merge");
      git("commit", "-qm", "base", "--allow-empty");
      const base = git("rev-parse", "HEAD");
      mkdirSync(join(dir, "fixtures"));
      if (scope === "worktree symlink") { writeFileSync(join(dir, "target.gz"), gzipSync(payload)); symlinkSync(join(dir, "target.gz"), join(dir, fixture)); }
      else { writeFileSync(join(dir, fixture), scope === "corrupt" ? "invalid gzip" : gzipSync(payload)); git("add", "--", fixture); }
      if (merge) {
        const other = git("commit-tree", git("rev-parse", "HEAD^{tree}"), "-p", base, "-m", "other parent");
        git("update-ref", "HEAD", git("commit-tree", git("write-tree"), "-p", base, "-p", other, "-m", "resolution"));
      } else if (!scope.startsWith("worktree")) git("commit", "-qm", "gzip added");
      if (scope === "range" || scope === "other extension" || scope === "historical merge") { git("rm", "--", fixture); git("commit", "-qm", "gzip removed before head"); }
      vi.spyOn(process, "cwd").mockReturnValue(dir);
      const runBinary = stubBinary((args) => {
        if (args[0] !== "detect") return 0;
        expect(args).toEqual(expect.arrayContaining(["--no-git", "--config=/trusted/.gitleaks.toml"]));
        return JSON.parse(readFileSync(join(flagVal(args, "--source="), fixture.slice(0, -3)), "utf8")).aws_access_key_id === secret ? 1 : 0;
      });
      const scan = runGitleaks({
        argv: [merge ? "--tree" : scope.startsWith("worktree") ? "--worktree" : "--range", "--policy-root=/trusted"],
        env: gitRange(base, scope === "checkout merge" ? base : git("rev-parse", "HEAD")),
        ensureBinary: fixtureBinary, runBinary, platformKey: "linux-x64",
        collectMergeResolutions: () => [], buildWorktreeInput: () => Buffer.alloc(0),
      });
      const decodeFailure = scope === "corrupt" || scope === "worktree symlink";
      if (decodeFailure) await expect(scan).rejects.toThrow(`Could not decode gzip fixture: ${fixture}`);
      else await expect(scan).resolves.toEqual({ status: 1 });
      expect(runBinary.mock.calls.filter(([, args]) => args[0] === "detect")).toHaveLength(decodeFailure ? 0 : 1);
    }),
  );

  it("extracts combined-diff lines present in neither parent and nothing for a non-merge HEAD", () => {
    const combined = 'diff --cc config.ts\n--- a/config.ts\n+++ b/config.ts\n@@@ -1,2 -1,2 +1,3 @@@\n  shared line\n+ from parent two only\n +from parent one only\n++token = "resolution-only"';
    const execFile = vi.fn((_f: string, args: readonly string[]) => args.includes("--merges") ? "historical-merge\n" : args.includes("--parents") ? "merge parent1 parent2\n" : combined);
    const resolution = { path: "config.ts", lines: ['token = "resolution-only"'] };
    expect(collectMerges({ execFile })).toEqual([resolution]);
    expect(execFile).toHaveBeenCalledWith("git", ["rev-list", "--merges", "origin/main..HEAD"], { encoding: "utf8" });
    expect(execFile).toHaveBeenLastCalledWith("git", expect.arrayContaining(["--stdin", "--cc"]), expect.objectContaining({ input: "merge\nhistorical-merge\n" }));
    const single = vi.fn((_f: string, args: readonly string[]) => args.includes("--merges") ? "\n" : args.includes("--parents") ? "head parent1\n" : combined);
    expect(collectMerges({ execFile: single })).toEqual([]);
    expect(single).toHaveBeenCalledTimes(2);
  });

  it("preserves plus-prefixed hunk payload while excluding real unified and combined file headers", () => {
    const src = '++counter; const marker = "synthetic-review-control-value";';
    const unified = `diff --git a/config.ts b/config.ts\n--- a/config.ts\n+++ b/config.ts\n@@ -0,0 +1 @@\n+${src}\ndiff --git a/other.ts b/other.ts\n--- a/other.ts\n+++ b/other.ts`;
    expect(buildWorktreeInput({ execFile: (_f, args) => args[0] === "diff" ? unified : "" }).toString()).toBe(`${src}\n`);
    const combined = `diff --cc config.ts\n--- a/config.ts\n+++ b/config.ts\n@@@ -1 -1 +1 @@@\n++${src}`;
    expect(collectMerges({ execFile: (_f, args) => args.includes("--parents") ? "head parent\n" : args.includes("--merges") ? "historical-merge\n" : combined })).toEqual([{ path: "config.ts", lines: [src] }]);
  });

  it("omits large deleted bodies without dropping added or untracked worktree bytes", () => withTmp("gitleaks-worktree-relocation-", (dir) => {
    const git = initGitRepo(dir);
    writeRepoFile(dir, "ledger.json", "reviewed public evidence\n".repeat(60_000));
    writeRepoFile(dir, "changed.ts", "original\n");
    git("add", "."); git("commit", "--quiet", "-m", "fixture");
    rmSync(join(dir, "ledger.json"));
    writeRepoFile(dir, "changed.ts", "original\nnew tracked bytes\n");
    writeRepoFile(dir, "relocated/ledger.json", "new untracked bytes\n");
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    const input = buildWorktreeInput({ execFile: (_f, args, opts) => execFileSync("git", args, { ...opts, cwd: dir }) }).toString();
    expect(input).toContain("new tracked bytes\n");
    expect(input).toContain("FILE:relocated/ledger.json\nnew untracked bytes\n");
    expect(input).not.toContain("reviewed public evidence");
  }));

  it("extracts resolution-only lines introduced by historical merges inside the scan range", () => withTmp("gitleaks-merge-history-", (dir) => {
    const git = initGitRepo(dir, ["-q", "-b", "main", "."]);
    writeFileSync(join(dir, "config.txt"), "base\n"); git("add", "."); git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "config.txt"), "main-side\n"); git("commit", "-qam", "main side");
    git("checkout", "-qb", "pr"); git("reset", "-q", "--hard", base);
    writeFileSync(join(dir, "config.txt"), "pr-side\n"); git("commit", "-qam", "pr side");
    try { execFileSync("git", ["merge", "--no-commit", "main"], { cwd: dir, encoding: "utf8", stdio: "ignore" }); } catch {}
    const cred = ['++counter; const api', '_key = "', "A1b2C3d4E5f6G7h8", 'I9j0K1l2M3n4O5p6"'].join("");
    writeFileSync(join(dir, "config.txt"), `${"resolved\n".repeat(130_000)}${cred}\n`); writeFileSync(join(dir, "blob.dat"), `\0${cred}`);
    git("add", "."); git("commit", "-qm", "merge with resolution-only credential");
    writeFileSync(join(dir, "trailer.txt"), "later commit\n"); git("add", "."); git("commit", "-qm", "later pr commit");
    const execFile = (file: string, args: string[], opts: { encoding: "utf8" }) => execFileSync(file, args, { ...opts, cwd: dir }) as string;
    for (const fullHistory of [false, true]) {
      const [binary, resolution, ...others] = collectMerges({ baseRef: fullHistory ? "HEAD" : base, execFile, fullHistory, headRef: "HEAD" });
      expect([binary, resolution.path, resolution.lines.length, resolution.lines.at(-1), others]).toEqual([{ path: "blob.dat", lines: [cred] }, "config.txt", 130_001, cred, []]);
    }
    expect(git("rev-list", "--parents", "-n", "1", "HEAD").split(/\s+/g)).toHaveLength(2);
  }));

  it("rejects untrusted downloads and never extracts them", () => withTmp("gitleaks-checksum-", async (cacheRoot) => {
    const execFile = vi.fn();
    await expect(ensurePinnedGitleaks({ cacheRoot, platformKey: "linux-x64", execFile, fetchImpl: vi.fn(async () => new Response("untrusted tarball")) })).rejects.toThrow("tarball checksum mismatch");
    expect(execFile).not.toHaveBeenCalled();
    expect(readdirSync(join(cacheRoot, `${GITLEAKS_VERSION}-linux-x64`))).toEqual([]);
  }));

  it("refuses a tampered cached binary and attempts a verified replacement", () => withTmp("gitleaks-cache-", async (cacheRoot) => {
    const dir = join(cacheRoot, `${GITLEAKS_VERSION}-linux-x64`), fetchImpl = vi.fn(async () => new Response("bad replacement"));
    mkdirSync(dir);
    writeFileSync(join(dir, "gitleaks"), "original binary");
    writeFileSync(join(dir, "verified.json"), JSON.stringify({ tarballSha256: resolveGitleaksPin("linux-x64")!.sha256, binarySha256: createHash("sha256").update("original binary").digest("hex") }));
    await expect(ensurePinnedGitleaks({ cacheRoot, platformKey: "linux-x64", fetchImpl })).resolves.toBe(join(dir, "gitleaks"));
    expect(fetchImpl).not.toHaveBeenCalled();
    writeFileSync(join(dir, "gitleaks"), "tampered binary");
    await expect(ensurePinnedGitleaks({ cacheRoot, platformKey: "linux-x64", fetchImpl })).rejects.toThrow("tarball checksum mismatch");
    expect(fetchImpl).toHaveBeenCalledOnce();
  }));

  it("batches self-tests into four scans while retaining per-line rule assertions", () => {
    const reports: SelfTestFinding[][] = [], fixtures: Array<Array<{ File: string; StartLine: number }>> = [];
    const runBinary = vi.fn((_b: string, args: string[]) => {
      const root = args.at(-1)!;
      fixtures.push(readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).flatMap((e) => {
        const file = join(e.parentPath, e.name);
        return readFileSync(file, "utf8").trimEnd().split("\n").map((_, i) => ({ File: relative(root, file), StartLine: i + 1 }));
      }));
      return { status: selfTestScanStatus(args, (f) => { reports.push(f); return f; }) };
    });
    runGitleaksConfigSelfTest("/fake/gitleaks", { runBinary });
    expect(runBinary).toHaveBeenCalledTimes(4);
    expect(fixtures[0].length).toBeGreaterThan(0);
    expect([fixtures[2], fixtures[3]]).toEqual([fixtures[0], fixtures[0]]);
    expect(fixtures[0]).toEqual(expect.arrayContaining(fixtures[1]));
    expect(reports[0]).toEqual(expect.arrayContaining([
      { File: ".github/workflows/artifacts/safety-score-missing-data-reviewed-ledger/0001.json", StartLine: 1, RuleID: "generic-api-key" },
      { File: "shared/data/safety-score-v9/transfer-review-overlays/brsrv-blackrock.json", StartLine: 2, RuleID: "generic-api-key" },
      { File: "shared/data/safety-score-v9/transfer-review-overlays/usdm-moneta.json", StartLine: 2, RuleID: "generic-api-key" },
      { File: "shared/data/safety-score-v9/transfer-review-overlays/usdt-tether.json", StartLine: 1, RuleID: "generic-api-key" },
    ]));
    expect(reports[0]).toHaveLength(4);
    for (const [i, RuleID] of [[1, "aws-access-token"], [2, "generic-api-key"], [3, "pharos-api-key"]] as const) {
      expect(reports[i]).toHaveLength(fixtures[i].length);
      expect(reports[i]).toEqual(expect.arrayContaining(fixtures[i].map((f) => ({ ...f, RuleID }))));
    }
    const dualPathControls = [
      { File: "shared/data/safety-score-v9/reserve-bound-facts-v1.json", lines: 1 },
      { File: "shared/data/safety-score-v9/reserve-bound-facts/usdy-ondo-finance.json", lines: 1 },
      { File: "shared/data/stablecoins/domains/reserves/stbt-matrixdock.json", lines: 1 },
      { File: "shared/data/safety-score-v9/transfer-review-overlays/stbt-matrixdock.json", lines: 1 },
      { File: "shared/data/safety-score-v9/transfer-review-overlays-v1.json", lines: 8 },
      { File: "shared/data/safety-score-v9/transfer-review-overlays/usda-anzens.json", lines: 1 },
      { File: "shared/data/safety-score-v9/transfer-review-overlays/usdm-moneta.json", lines: 2 },
      { File: "shared/data/safety-score-v9/transfer-review-overlays/chfsafo-spiko.json", lines: 3 },
      { File: "shared/data/safety-score-v9/transfer-review-overlays/kgst-kyrgyz-som.json", lines: 1 },
      { File: "shared/data/safety-score-v9/transfer-review-overlays/wsrusd-reservoir.json", lines: 1 },
      { File: "shared/data/safety-score-v9/transfer-review-overlays/audd-novatti.json", lines: 1 },
      { File: "shared/data/safety-score-v9/transfer-review-overlays/dusd-standx.json", lines: 1 },
      { File: "shared/data/safety-score-v9/transfer-review-overlays/brsrv-blackrock.json", lines: 2 },
      { File: "shared/data/safety-score-v9/transfer-review-overlays/usdt-tether.json", lines: 1 },
    ];
    for (const { File, lines } of dualPathControls) {
      for (let StartLine = 1; StartLine <= lines; StartLine += 1) {
        expect(fixtures[0]).toContainEqual({ File, StartLine });
        expect(reports[1]).toContainEqual({ File, StartLine, RuleID: "aws-access-token" });
        expect(reports[2]).toContainEqual({ File, StartLine, RuleID: "generic-api-key" });
        expect(reports[3]).toContainEqual({ File, StartLine, RuleID: "pharos-api-key" });
      }
    }
    for (const File of [
      "scripts/maintenance/run-worker-smoke.mjs", "worker/src/lib/__tests__/v9-slot-window.test.ts",
      "shared/lib/cron-jobs.ts", "shared/lib/__tests__/cron-jobs.test.ts", "scripts/ci/check-cron-connection-budget.test.ts",
      "worker/src/cron/dex-liquidity/__tests__/fixtures/raydium-wave4-simulation.json",
      "worker/src/cron/dex-liquidity/__tests__/fixtures/solana-clmm-wave4-pinned.json",
    ]) {
      expect(reports[1]).toContainEqual({ File, StartLine: 1, RuleID: "aws-access-token" });
      expect(reports[2]).toContainEqual({ File, StartLine: 1, RuleID: "generic-api-key" });
    }
    expect(reports.flat().some((f) => f.File.endsWith("meteora-dlmm-pinned.json"))).toBe(false);
    expect(fixtures[0].some(({ File }) => File.endsWith("ledger/0000.json"))).toBe(true);
    expect(fixtures[0].some(({ File }) => File.endsWith("ledger/0001.json"))).toBe(true);
  });

  it.each(["aws", "generic", "pharos"])("rejects a single missing %s finding even when the scan exits 1", (group) => {
    const runBinary = vi.fn((_b: string, args: string[]) => ({ status: selfTestScanStatus(args, (f) => args.at(-1)!.endsWith(group) ? f.slice(1) : f) }));
    expect(() => runGitleaksConfigSelfTest("/fake/gitleaks", { runBinary })).toThrow(`${group} control failed`);
  });

  it("rejects a public control finding and a positive finding with the wrong rule", () => {
    for (const failure of ["public", "rule"]) {
      const runBinary = vi.fn((_b: string, args: string[]) => ({
        status: selfTestScanStatus(args, (f) => failure === "public" && args.at(-1)!.endsWith("public")
          ? [{ File: "shared/data/stablecoins/coins/xaum-matrixdock.json", StartLine: 1, RuleID: "generic-api-key" }]
          : failure === "rule" ? f.map((x, i) => i === 0 ? { ...x, RuleID: "wrong-rule" } : x) : f),
      }));
      expect(() => runGitleaksConfigSelfTest("/fake/gitleaks", { runBinary })).toThrow("control failed");
    }
  });

  it("snapshots the actual scanner without installing or scanning", () => withTmp("gitleaks-trusted-", async (rawDest) => {
    const dest = realpathSync(rawDest), ensureBinary = vi.fn<() => Promise<string>>();
    await expect(runGitleaks({ argv: [`--snapshot-trusted=${dest}`], ensureBinary })).resolves.toEqual({ status: 0 });
    expect(ensureBinary).not.toHaveBeenCalled();
    for (const f of [SCANNER, ".gitleaks.toml", ".gitleaksignore"]) expect(readFileSync(join(dest, f))).toEqual(readFileSync(resolve(f)));
    expect(JSON.parse(readFileSync(join(dest, "package.json"), "utf8"))).toEqual({ private: true, type: "module" });
    expect(execFileSync(process.execPath, [join(dest, SCANNER), "--range", "--candidate-policy", `--trusted-root=${dest}`], { cwd: process.cwd(), encoding: "utf8" }))
      .toContain("[gitleaks] candidate policy identical to trusted base; skipping");
  }));

  it("copies transitive imports, re-exports and literal dynamic imports with repo-relative paths", () => withTmp("gitleaks-closure-", (root) => withTmp("gitleaks-snapshot-", (dest) => {
    scannerRepo(root);
    writeRepoFile(root, LEAF, 'import { resolve } from "node:path";\nexport const value = /["\']/;\nvoid import("./dynamic.mjs");\n');
    writeRepoFile(root, "scripts/lib/dynamic.mjs", 'export const text = "import \\"./not-a-dependency.mjs\\"";\n');
    const files = collectGitleaksTrustedFiles(root);
    expect(files).toEqual([".gitleaks.toml", ".gitleaksignore", SCANNER, "scripts/lib/dynamic.mjs", "scripts/lib/scanner-helper.mjs", LEAF]);
    snapshotGitleaksTrustedInputs(root, dest);
    for (const file of files) expect(readFileSync(join(dest, file))).toEqual(readFileSync(join(root, file)));
  })));

  it.each(['import "./missing.mjs";', 'import "not-installed";', "void import(computedPath);", 'void import("../lib/scanner-leaf.mjs" + suffix);'])(
    "fails closed for an unresolved or nonliteral scanner import: %s",
    (source) => withTmp("gitleaks-closure-fail-", (root) => { scannerRepo(root); writeRepoFile(root, SCANNER, source); expect(() => collectGitleaksTrustedFiles(root)).toThrow(); }),
  );

  it.each(["range", "full", "tree", "worktree"])("uses trusted policy/cache but cwd git input for %s, with all merges after a zero base", async (mode) => {
    const policyRoot = resolve("/trusted/policy"), ensureBinary = vi.fn(fixtureBinary), input = Buffer.from("cwd git bytes\n");
    const collectMerge = vi.fn(() => []), buildWorktree = vi.fn(() => input), runBinary = stubBinary(0);
    await expect(runGitleaks({
      argv: [`--${mode === "full" ? "range" : mode}`, `--policy-root=${policyRoot}`], env: gitRange(mode === "full" ? "000000" : "base", "head"),
      ensureBinary, runBinary, collectMergeResolutions: collectMerge, buildWorktreeInput: buildWorktree, scanDecodedGzip, platformKey: "linux-x64",
    })).resolves.toEqual({ status: 0 });
    expect(ensureBinary).toHaveBeenCalledWith({ cacheRoot: resolve(policyRoot, ".cache/gitleaks"), platformKey: "linux-x64" });
    for (const call of runBinary.mock.calls) expect(call[1]).toContain(`--config=${resolve(policyRoot, ".gitleaks.toml")}`);
    const [scan, ...rest] = runBinary.mock.calls.slice(4), history = mode === "range" || mode === "full", merges = mode === "tree" || mode === "full";
    for (const [, args] of [scan, ...rest]) expect(args).toContain(`--gitleaks-ignore-path=${resolve(policyRoot, ".gitleaksignore")}`);
    expect([scan[1][0], rest.length]).toEqual([history ? "git" : "stdin", mode === "full" ? 1 : 0]);
    if (history) expect(scan[1]).toContain(`${LOG_OPTS} ${mode === "full" ? "--full-history --all --diff-filter=d" : "--no-merges base..head"}`);
    expect(collectMerge.mock.calls).toEqual(merges ? [[expect.objectContaining({ fullHistory: mode === "full", headRef: "head" })]] : []);
    if (mode === "worktree") expect(scan[2]).toMatchObject({ input });
    expect(buildWorktree).toHaveBeenCalledTimes(mode === "worktree" ? 1 : 0);
  });

  it.each(["identical", "config", "ignore", "scanner", "helper", "closure"])("checks candidate %s inputs against trusted bytes", (change) => withTmp("gitleaks-candidate-", (root) => withTmp("gitleaks-base-", async (trusted) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    scannerRepo(root);
    snapshotGitleaksTrustedInputs(root, trusted);
    const paths: Record<string, string> = { config: ".gitleaks.toml", ignore: ".gitleaksignore", scanner: SCANNER, helper: LEAF };
    if (paths[change]) writeFileSync(join(root, paths[change]), `${readFileSync(join(root, paths[change]), "utf8")}\n// changed\n`);
    if (change === "closure") { writeRepoFile(root, LEAF, 'import "./added.mjs";\n'); writeRepoFile(root, "scripts/lib/added.mjs", "export const added = 1;\n"); }
    vi.spyOn(process, "cwd").mockReturnValue(root);
    const ensureBinary = vi.fn(fixtureBinary), runBinary = stubBinary(1);
    const result = await runGitleaks({ argv: candidateArgs(trusted), env: gitRange("base", "head"), ensureBinary, runBinary, platformKey: "linux-x64" });
    if (change === "identical") {
      expect(result).toEqual({ status: 0 });
      expect(log).toHaveBeenCalledWith("[gitleaks] candidate policy identical to trusted base; skipping");
      expect(ensureBinary).not.toHaveBeenCalled();
      expect(runBinary).not.toHaveBeenCalled();
    } else {
      expect(result).toEqual({ status: 1 });
      expect(runBinary).toHaveBeenCalledTimes(5);
      expect(runBinary.mock.calls[0][1]).toContain(`--config=${resolve(root, ".gitleaks.toml")}`);
      expect(runBinary.mock.calls.at(-1)![1]).toContain(`${LOG_OPTS} --no-merges base..head`);
      expect(log).not.toHaveBeenCalled();
    }
  })));

  it("fails changed candidate policy before the range scan when one self-test finding is absent", () => withTmp("gitleaks-candidate-fail-", (root) => withTmp("gitleaks-trusted-fail-", async (trusted) => {
    scannerRepo(root);
    snapshotGitleaksTrustedInputs(root, trusted);
    writeRepoFile(root, ".gitleaksignore", "# changed candidate\n");
    vi.spyOn(process, "cwd").mockReturnValue(root);
    const runBinary = vi.fn((_b: string, args: string[]) => ({ status: selfTestScanStatus(args, (f) => f.slice(1)) }));
    await expect(runGitleaks({ argv: candidateArgs(trusted), ensureBinary: fixtureBinary, runBinary, platformKey: "linux-x64" })).rejects.toThrow("public control failed");
    expect(runBinary.mock.calls.every((c) => c[1][0] === "dir")).toBe(true);
  })));

  it("requires a trusted root for candidate mode and rejects changing its policy or scan mode", async () => {
    for (const argv of [["--candidate-policy"], ["--candidate-policy", "--trusted-root=/trusted", "--policy-root=/other"], ["--candidate-policy", "--trusted-root=/trusted", "--tree"]]) {
      await expect(runGitleaks({ argv })).rejects.toThrow();
    }
  });

  it("dispositions exactly the two reviewed historical public identifiers", () => {
    const entries = readFileSync(".gitleaksignore", "utf8").split("\n");
    for (const entry of [
      "aa117604c0ad6f7f352ac0e65fd6395374ae6a36:docs/runbooks/blacklist-sync.md:generic-api-key:53",
      "e9ffbf3f450f9f461080c069472f7144b29a843e:worker/src/lib/__tests__/scheduler-liveness.test.ts:generic-api-key:68",
    ]) {
      expect(entries.filter((l) => l === entry)).toHaveLength(1);
      const [c, p, r, ln] = entry.split(":");
      for (const v of [`${c.replace(/.$/, c.endsWith("0") ? "1" : "0")}:${p}:${r}:${ln}`, `${c}:${p}.bak:${r}:${ln}`, `${c}:${p}:aws-access-token:${ln}`, `${c}:${p}:${r}:${Number(ln) + 1}`]) {
        expect(entries).not.toContain(v);
      }
    }
    for (const path of ["docs/runbooks/blacklist-sync.md", "worker/src/lib/__tests__/scheduler-liveness.test.ts"]) {
      for (const line of entries.filter((e) => e.includes(path))) {
        const [commit, entryPath, rule, lineNo] = line.split(":");
        expect(commit).toMatch(/^[0-9a-f]{40}$/);
        expect([entryPath, rule.length > 0, /^\d+$/.test(lineNo)]).toEqual([path, true, true]);
      }
    }
  });
});

const strongPolicy = "[extend]\nuseDefault = true\n", weakPolicy = "[extend]\nuseDefault = false\n";
let repo: { root: string; baseSha: string; strongHeadSha: string; weakHeadSha: string; mergeSha: string; git: (...args: string[]) => string };

beforeAll(() => {
  const root = mkdtempSync(join(tmpdir(), "pharos-local-trusted-test-")), git = initGitRepo(root);
  const put = (p: string, b: string) => writeRepoFile(root, p, b);
  const commit = (msg: string) => { git("add", "."); git("commit", "-qm", msg); return git("rev-parse", "HEAD"); };
  put(SCANNER, `import "../lib/scanner-helper.mjs";
    import { cpSync, realpathSync } from "node:fs";
    if (realpathSync(process.argv[1]) === import.meta.filename) throw new Error("direct entry");
    export async function runGitleaks({ argv }) {
      const mode = argv.includes("--candidate-policy") ? "--candidate-policy" : argv[0].split("=")[0];
      console.log(mode);
      if (mode === "--snapshot-trusted") cpSync(new URL("../..", import.meta.url), argv[0].slice(mode.length + 1), { recursive: true });
      if (mode !== "--range") return { status: 0 };
      if (process.env.SCAN_RESULT === "throw") throw new Error("private scanner diagnostic");
      return { status: Number(process.env.SCAN_RESULT) };
    }`);
  put("scripts/lib/scanner-helper.mjs", "export const marker = 'trusted';\n");
  put(".gitleaks.toml", strongPolicy); put(".gitleaksignore", "# reviewed fingerprints\n");
  const baseSha = commit("base");
  put("change.txt", "candidate content\n");
  const strongHeadSha = commit("head");
  git("checkout", "--quiet", "--detach", baseSha); put(".gitleaks.toml", weakPolicy); put("change.txt", "candidate content\n");
  const weakHeadSha = commit("weak-policy head");
  git("checkout", "--quiet", "--detach", baseSha); put(".gitleaks.toml", "# ambient policy must not be read\n");
  const mergeSha = git("commit-tree", git("rev-parse", `${baseSha}^{tree}`), "-p", baseSha, "-p", weakHeadSha, "-m", "synthetic merge");
  repo = { root, baseSha, strongHeadSha, weakHeadSha, mergeSha, git };
});
afterAll(() => { if (repo) rmSync(repo.root, { recursive: true, force: true }); });

const fixture = (weaken = false) => ({ ...repo, headSha: weaken ? repo.weakHeadSha : repo.strongHeadSha });
const stubScanner = (onScan: (args: string[], opts: Record<string, unknown>) => number = () => 0) => vi.fn((_b: string, args: string[], opts: Record<string, unknown>) => {
  const snap = args.find((a) => a.startsWith("--snapshot-trusted="));
  if (snap) { snapshotGitleaksTrustedInputs(resolve(dirname(args[1]), "../.."), snap.slice("--snapshot-trusted=".length)); return { status: 0 }; }
  return { status: onScan(args, opts) };
});

describe("local trusted Gitleaks", () => {
  it.each([["", "a".repeat(40)], ["origin/main", "a".repeat(40)], ["a".repeat(40), "HEAD"], ["0".repeat(40), "a".repeat(40)], ["a".repeat(40), "a".repeat(39)]])(
    "rejects invalid frozen refs before running a scanner (%s, %s)",
    async (baseSha, headSha) => {
      const runScanner = stubScanner();
      expect(await runLocalTrustedGitleaks({ baseSha, headSha, repoRoot: "/nonexistent" }, { runScanner })).toMatchObject({ ok: false, exitCode: 2 });
      expect(runScanner).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["--local-trusted"], ["--local-trusted", "--base=HEAD", `--head=${"a".repeat(40)}`],
    ["--local-trusted", `--base=${"a".repeat(40)}`, `--head=${"b".repeat(40)}`, "--lenient-platform"],
    ["--local-trusted", "--range"], ["--local-trusted", "--base"], ["--local-trusted", "--unknown"],
    ["--local-trusted", "unexpected"], ["--local-trusted", `--base=${"a".repeat(40)}`, `--base=${"a".repeat(40)}`],
  ])("rejects ambiguous or weaker local CLI arguments: %j", async (...argv) => {
    const ensureBinary = vi.fn();
    await expect(runGitleaks({ argv, ensureBinary })).rejects.toThrow();
    expect(ensureBinary).not.toHaveBeenCalled();
  });

  it("uses base policy even when candidate policy is weaker, and stops on trusted findings", async () => {
    const { root, baseSha, headSha } = fixture(true);
    let scanRoot = "";
    const runScanner = stubScanner((args, opts) => { scanRoot = String(opts.cwd); return readFileSync(join(flagVal(args, "--policy-root="), ".gitleaks.toml"), "utf8") === strongPolicy ? 1 : 0; });
    expect(await runLocalTrustedGitleaks({ repoRoot: root, baseSha, headSha }, { runScanner })).toMatchObject({ ok: false, exitCode: 1 });
    expect(runScanner).toHaveBeenCalledTimes(2);
    expect(existsSync(scanRoot)).toBe(false);
  });

  it.each([[false, false], [true, false], [true, true]])("sequences trusted passes before candidate policy (changed=%s, parity merge=%s)", async (weaken, parity) => {
    const { root, baseSha, headSha, git } = fixture(weaken), phases: string[] = [];
    const mergeSha = parity ? repo.mergeSha : undefined;
    let scanRoot = "", candidateScanNeeded = false;
    const runScanner = stubScanner((args, opts) => {
      scanRoot = String(opts.cwd);
      expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: scanRoot, encoding: "utf8" }).trim()).toBe(mergeSha ?? headSha);
      expect(opts.env).toMatchObject({ GITLEAKS_BASE_REF: baseSha, GITLEAKS_HEAD_REF: headSha, GITLEAKS_FULL_HISTORY: "0" });
      if (args.includes("--candidate-policy")) {
        phases.push("candidate");
        candidateScanNeeded = !gitleaksCandidateMatchesTrusted(scanRoot, flagVal(args, "--trusted-root="));
        expect(readFileSync(join(scanRoot, ".gitleaks.toml"), "utf8")).toBe(weaken ? weakPolicy : strongPolicy);
      } else {
        phases.push(args.includes("--tree") ? "tree" : "range");
        const trustedRoot = flagVal(args, "--policy-root=");
        expect(readFileSync(join(trustedRoot, "scripts/lib/scanner-helper.mjs"), "utf8")).toContain("trusted");
        expect(readFileSync(join(trustedRoot, ".gitleaks.toml"), "utf8")).toBe(strongPolicy);
      }
      return 0;
    });
    expect(await runLocalTrustedGitleaks({ repoRoot: root, baseSha, headSha, mergeSha }, { runScanner })).toMatchObject({ ok: true, exitCode: 0 });
    expect(runScanner).toHaveBeenCalledTimes(4);
    expect([phases, candidateScanNeeded, git("rev-parse", "HEAD"), readFileSync(join(root, ".gitleaks.toml"), "utf8"), existsSync(dirname(scanRoot))])
      .toEqual([["range", "tree", "candidate"], weaken, baseSha, "# ambient policy must not be read\n", false]);
  });

  it("rejects an invalid optional parity merge before scanning", async () => {
    const runScanner = stubScanner();
    expect(await runLocalTrustedGitleaks({ repoRoot: "/nonexistent", baseSha: "a".repeat(40), headSha: "b".repeat(40), mergeSha: "HEAD" }, { runScanner })).toMatchObject({ ok: false, exitCode: 2 });
    expect(runScanner).not.toHaveBeenCalled();
  });

  it("cleans temporary inputs after a scanner setup exception without exposing its message", async () => {
    const { root, baseSha, headSha } = fixture();
    let scanRoot = "";
    const runScanner = stubScanner((_a, opts) => { scanRoot = String(opts.cwd); throw new Error("private scanner diagnostic"); });
    const result = await runLocalTrustedGitleaks({ repoRoot: root, baseSha, headSha }, { runScanner });
    expect(result).toMatchObject({ ok: false, exitCode: 2 });
    expect(result.summary).not.toContain("private scanner diagnostic");
    expect(existsSync(dirname(scanRoot))).toBe(false);
  });

  it("reports unavailable history as setup failure without starting a scanner", async () => {
    const { root, baseSha } = fixture(), runScanner = stubScanner();
    expect(await runLocalTrustedGitleaks({ repoRoot: root, baseSha, headSha: "f".repeat(40) }, { runScanner })).toMatchObject({ ok: false, exitCode: 2 });
    expect(runScanner).not.toHaveBeenCalled();
  });

  it.each([["0", 0], ["1", 1], ["throw", 2]] as const)("launches each frozen mode once for range result %s", (range, status) => {
    const { root, baseSha, headSha } = fixture();
    const result = spawnSync(process.execPath, [resolve(SCANNER), "--local-trusted", `--base=${baseSha}`, `--head=${headSha}`],
      { cwd: root, encoding: "utf8", env: { ...process.env, SCAN_RESULT: range } });
    expect(result.status).toBe(status);
    expect(result.stdout.match(/^--.+/gm)).toEqual(["--snapshot-trusted", "--range", "--tree", "--candidate-policy"].slice(0, status ? 2 : 4));
    expect(result.stdout + result.stderr).not.toContain("private scanner diagnostic");
  });

  it("returns help and usage exit codes at the direct and symlinked CLI boundary", () => withTmp("gitleaks-cli-symlink-", (root) => {
    const scanner = resolve(SCANNER), alias = join(root, "run-gitleaks.ts");
    symlinkSync(scanner, alias);
    for (const entry of [scanner, alias]) {
      const help = spawnSync(process.execPath, [entry, "--help"], { encoding: "utf8" });
      expect([help.status, help.stdout]).toEqual([0, expect.stringContaining("Usage: run-gitleaks.ts")]);
      const outcome = spawnSync(process.execPath, [entry, "--local-trusted"], { encoding: "utf8" });
      expect(outcome.status).toBe(2);
      expect(outcome.stderr).not.toContain("Secret:");
    }
  }));
});
