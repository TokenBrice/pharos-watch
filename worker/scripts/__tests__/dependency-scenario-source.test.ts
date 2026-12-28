import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { DEPENDENCY_SCENARIO_EVALUATOR_MANIFEST_PATH as MANIFEST_PATH, parseCommittedEvaluationBuildManifest, resolveDependencyScenarioEvaluatorSource } from "../lib/dependency-scenario-source";

const directories: string[] = [];
afterEach(() => directories.splice(0).forEach(directory => rmSync(directory, { recursive: true, force: true })));
const FINGERPRINT = "f".repeat(64);

function manifestText(fileSha: string, domain = "safety-score-v9.evaluation-build.v1") {
  const payload = { schemaVersion: 1, domain, files: [{ path: "shared/lib/example.ts", sha256: fileSha }] };
  const manifest = { ...payload, digest: createHash("sha256").update(JSON.stringify(payload)).digest("hex") };
  return { digest: manifest.digest, text: `// Generated.\nexport const SAFETY_SCORE_V9_EVALUATION_BUILD_MANIFEST = ${JSON.stringify(manifest, null, 2)} as const;\n` };
}

function repo() {
  const cwd = mkdtempSync(resolve(tmpdir(), "pharos-scenario-source-"));
  directories.push(cwd);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" } }).trim();
  git("init", "-q", "-b", "main");
  const commit = (message: string, files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(resolve(cwd, path)), { recursive: true });
      writeFileSync(resolve(cwd, path), content);
    }
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  return { cwd, git, commit };
}
const resolveIn = (
  cwd: string,
  evaluationBuildDigest: string,
  trustedRef = "main",
  evaluatorCommitSha?: string,
) =>
  resolveDependencyScenarioEvaluatorSource({
    cwd,
    trustedRef,
    evaluationBuildDigest,
    captureRegistryFingerprint: FINGERPRINT,
    ...(evaluatorCommitSha === undefined ? {} : { evaluatorCommitSha }),
  });

describe("dependency scenario evaluator source resolver", () => {
  it("selects the newest first-parent commit carrying the accepted manifest while main is ahead", () => {
    const { cwd, commit } = repo();
    commit("before manifest", { "README.md": "x" });
    const accepted = manifestText("a".repeat(64));
    commit("accepted evaluator", { [MANIFEST_PATH]: accepted.text });
    const newestAccepted = commit("reader-only change", { "worker/reader.ts": "export {};" });
    const ahead = manifestText("b".repeat(64));
    const tip = commit("main ahead", { [MANIFEST_PATH]: ahead.text });
    expect(resolveIn(cwd, accepted.digest)).toEqual({
      schemaVersion: 1, kind: "dependency-scenario-evaluator-source", trustedRefSha: tip, commitSha: newestAccepted,
      evaluationBuildDigest: accepted.digest, manifestDomain: "safety-score-v9.evaluation-build.v1",
      registry: { ref: newestAccepted, captureFingerprint: FINGERPRINT },
    });
    expect(resolveIn(cwd, ahead.digest).commitSha).toBe(tip);
  });

  it("resolves an older v1 manifest across a v2 canonical-JSON domain change", () => {
    const { cwd, commit } = repo();
    const v1 = manifestText("a".repeat(64));
    const acceptedV1 = commit("v1 evaluator", { [MANIFEST_PATH]: v1.text });
    const v2 = manifestText("b".repeat(64), "safety-score-v9.evaluation-build.v2");
    const tip = commit("v2 domain", { [MANIFEST_PATH]: v2.text });
    expect(resolveIn(cwd, v1.digest)).toMatchObject({ commitSha: acceptedV1, manifestDomain: "safety-score-v9.evaluation-build.v1" });
    expect(resolveIn(cwd, v2.digest)).toMatchObject({ commitSha: tip, manifestDomain: "safety-score-v9.evaluation-build.v2" });
  });

  it("ignores manifests reachable only through a merged side parent", () => {
    const { cwd, git, commit } = repo();
    commit("root", { [MANIFEST_PATH]: manifestText("a".repeat(64)).text });
    git("checkout", "-q", "-b", "side");
    const side = manifestText("c".repeat(64));
    commit("side evaluator", { [MANIFEST_PATH]: side.text });
    commit("side revert", { [MANIFEST_PATH]: manifestText("a".repeat(64)).text });
    git("checkout", "-q", "main");
    commit("main work", { "README.md": "y" });
    git("merge", "-q", "--no-ff", "-m", "merge side", "side");
    expect(() => resolveIn(cwd, side.digest)).toThrow("dependency-scenario-source-absent");
  });

  it.each([
    ["absent", () => manifestText("0".repeat(64)).text, "dependency-scenario-source-absent"],
    ["malformed", (digest: string) => `export const SAFETY_SCORE_V9_EVALUATION_BUILD_MANIFEST = { "digest": "${digest}", } as const;`, "dependency-scenario-source-manifest-malformed"],
    ["unknown-domain", () => manifestText("d".repeat(64), "safety-score-v9.evaluation-build.v9").text, "dependency-scenario-source-manifest-unknown"],
  ] as const)("fails closed on an %s match", (label, text, reason) => {
    const { cwd, commit } = repo();
    const target = label === "unknown-domain" ? manifestText("d".repeat(64), "safety-score-v9.evaluation-build.v9").digest : "e".repeat(64);
    commit("candidate", { [MANIFEST_PATH]: text(target) });
    expect(() => resolveIn(cwd, target)).toThrow(reason);
  });

  it("rejects a manifest whose recorded digest does not cover its content", () => {
    const valid = manifestText("a".repeat(64));
    expect(() => parseCommittedEvaluationBuildManifest(valid.text.replace("a".repeat(64), "b".repeat(64))))
      .toThrow("digest does not match manifest content");
  });

  it("refuses a shallow ancestry instead of resolving against a truncated history", () => {
    const { cwd, commit } = repo();
    const accepted = manifestText("a".repeat(64));
    commit("accepted", { [MANIFEST_PATH]: accepted.text });
    commit("later", { "README.md": "z" });
    const clone = mkdtempSync(resolve(tmpdir(), "pharos-scenario-source-shallow-"));
    directories.push(clone);
    execFileSync("git", ["clone", "-q", "--depth", "1", `file://${cwd}`, clone]);
    expect(() => resolveIn(clone, accepted.digest, "HEAD")).toThrow("dependency-scenario-source-ancestry-shallow");
  });

  it("resolves directly via evaluatorCommitSha for post-untracking first-parent ancestors without a committed manifest", () => {
    const { cwd, commit } = repo();
    const postUntrack = commit("untracked manifest evaluator", { "worker/eval.ts": "export const v = 1;" });
    const tip = commit("later commit on main", { "README.md": "later" });
    const digest = "1".repeat(64);
    expect(resolveIn(cwd, digest, "main", postUntrack)).toEqual({
      schemaVersion: 1,
      kind: "dependency-scenario-evaluator-source",
      trustedRefSha: tip,
      commitSha: postUntrack,
      evaluationBuildDigest: digest,
      manifestDomain: "safety-score-v9.evaluation-build.v2",
      registry: { ref: postUntrack, captureFingerprint: FINGERPRINT },
    });
  });

  it("verifies a committed manifest digest when evaluatorCommitSha points to a pre-untracking commit", () => {
    const { cwd, commit } = repo();
    const v1 = manifestText("a".repeat(64), "safety-score-v9.evaluation-build.v1");
    const preUntrack = commit("pre-untracking evaluator", { [MANIFEST_PATH]: v1.text });
    const tip = commit("later commit", { "README.md": "later" });
    expect(resolveIn(cwd, v1.digest, "main", preUntrack)).toEqual({
      schemaVersion: 1,
      kind: "dependency-scenario-evaluator-source",
      trustedRefSha: tip,
      commitSha: preUntrack,
      evaluationBuildDigest: v1.digest,
      manifestDomain: "safety-score-v9.evaluation-build.v1",
      registry: { ref: preUntrack, captureFingerprint: FINGERPRINT },
    });
    expect(() => resolveIn(cwd, "2".repeat(64), "main", preUntrack))
      .toThrow("dependency-scenario-source-commit-digest-mismatch");
  });

  it("fails closed when evaluatorCommitSha is invalid, forged, on a merged side branch, or in a shallow clone", () => {
    const { cwd, git, commit } = repo();
    const root = commit("root", { "README.md": "root" });
    git("checkout", "-q", "-b", "side");
    const sideCommit = commit("side work", { "side.txt": "side" });
    git("checkout", "-q", "main");
    commit("main work", { "main.txt": "main" });
    git("merge", "-q", "--no-ff", "-m", "merge side", "side");
    const digest = "3".repeat(64);

    for (const invalid of ["", "not-a-sha", "A".repeat(40), `${"a".repeat(39)}`, `--flag=${"a".repeat(33)}`]) {
      expect(() => resolveIn(cwd, digest, "main", invalid)).toThrow("dependency-scenario-source-commit-sha-invalid");
    }
    expect(() => resolveIn(cwd, digest, "main", sideCommit)).toThrow("dependency-scenario-source-commit-untrusted");
    expect(() => resolveIn(cwd, digest, "main", "9".repeat(40))).toThrow("dependency-scenario-source-commit-untrusted");

    const clone = mkdtempSync(resolve(tmpdir(), "pharos-scenario-source-shallow-sha-"));
    directories.push(clone);
    execFileSync("git", ["clone", "-q", "--depth", "1", `file://${cwd}`, clone]);
    expect(() => resolveIn(clone, digest, "HEAD", root)).toThrow("dependency-scenario-source-ancestry-shallow");
  });

  it("surfaces dependency-scenario-source-provenance-missing on a post-cutover tip without provenance while preserving historical pre-cutover fallback", () => {
    const { cwd, git, commit } = repo();
    const historical = manifestText("a".repeat(64));
    const preCutover = commit("pre-cutover manifest", { [MANIFEST_PATH]: historical.text });
    git("rm", "-q", MANIFEST_PATH);
    git("commit", "-q", "-m", "untrack manifest");
    const tip = commit("post-cutover work", { "README.md": "post-cutover" });

    // Pre-cutover publications without provenance still resolve via the committed manifest walk.
    expect(resolveIn(cwd, historical.digest)).toEqual({
      schemaVersion: 1,
      kind: "dependency-scenario-evaluator-source",
      trustedRefSha: tip,
      commitSha: preCutover,
      evaluationBuildDigest: historical.digest,
      manifestDomain: "safety-score-v9.evaluation-build.v1",
      registry: { ref: preCutover, captureFingerprint: FINGERPRINT },
    });

    // Post-cutover publications missing provenance surface the distinct operational error.
    expect(() => resolveIn(cwd, "9".repeat(64))).toThrow("dependency-scenario-source-provenance-missing");
  });
});
