import { execFileSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const DETAIL_SNAPSHOT_DIR = "data/generated/stablecoin-detail-snapshots";

export const PAGES_RELEASE_DATA_PATHS = [
  "data/digests.json",
  "data/depeg-events",
  "public/datasets",
  "public/_redirects",
  "src/lib/datasets/public-dataset-current.ts",
  DETAIL_SNAPSHOT_DIR,
] as const;

/** Server-only outputs rebuilt from candidate code after public input replay. */
export const PAGES_RELEASE_DERIVED_DATA_PATHS = [
  "src/generated/social-preview-images.json",
] as const;
export const PAGES_RELEASE_BUILD_ID_EXCLUSIONS = [
  ...PAGES_RELEASE_DATA_PATHS,
  ...PAGES_RELEASE_DERIVED_DATA_PATHS,
] as const;
export const PAGES_RELEASE_DATA_ARCHIVE = "pages-release-data.tar.zst";
const REPOSITORY = "TokenBrice/pharos-watch";
const DATASET_ALIAS_START = "# BEGIN GENERATED PUBLIC DATASET ALIASES";
const DATASET_ALIAS_END = "# END GENERATED PUBLIC DATASET ALIASES";

/** Explicit public inputs only: never archive a workspace, .env, or credentials. */
export function createPagesReleaseDataArchive(repoRoot: string, archivePath: string): void {
  const validate = (path: string) => {
    const stat = lstatSync(join(repoRoot, path));
    if (!isPagesReleaseDataMember(path) || (!stat.isFile() && !stat.isDirectory())) {
      throw new Error(`pages-artifact-data-invalid: refusing to archive ${path}`);
    }
    if (stat.isDirectory()) for (const file of readdirSync(join(repoRoot, path))) validate(`${path}/${file}`);
  };
  for (const path of PAGES_RELEASE_DATA_PATHS) validate(path);
  mkdirSync(dirname(archivePath), { recursive: true });
  execFileSync("tar", ["--use-compress-program=zstd -T0 -3", "-cf", archivePath, ...PAGES_RELEASE_DATA_PATHS], { cwd: repoRoot, stdio: "inherit" });
}

export function isPagesReleaseDataMember(member: string): boolean {
  const path = member.replace(/\/$/, "");
  if (path.split("/").some((part) => !part || part === "." || part === "..")) return false;
  if (PAGES_RELEASE_DATA_PATHS.includes(path as typeof PAGES_RELEASE_DATA_PATHS[number])) return true;
  if (path.startsWith("public/datasets/")) {
    const parts = path.split("/");
    if (parts.length === 3) return /^[a-z0-9-]+$/.test(parts[2]) || /^[a-z0-9-]+\.(?:json|csv|ndjson)$/.test(parts[2]);
    return parts.length === 4 && /^[a-z0-9-]+$/.test(parts[2])
      && /^\d{4}-\d{2}-\d{2}\.(?:json|csv|ndjson)$/.test(parts[3]);
  }
  return /^data\/depeg-events\/(?:index|\d{4})\.json$/.test(path)
    || path === "data/depeg-events/metadata"
    || path === "data/depeg-events/metadata/capture.json"
    || (path.startsWith(`${DETAIL_SNAPSHOT_DIR}/`) && /^[a-z0-9-]+\.json$/.test(path.slice(DETAIL_SNAPSHOT_DIR.length + 1)));
}

export function mergeDatasetAliases(candidate: string, snapshot: string): string {
  const block = (text: string): [number, number] => {
    const start = text.indexOf(DATASET_ALIAS_START);
    const end = text.indexOf(DATASET_ALIAS_END, start);
    if (start < 0 || end < start) throw new Error("pages-artifact-data-invalid: missing public dataset alias block");
    return [start, end + DATASET_ALIAS_END.length];
  };
  const [start, end] = block(candidate);
  const [snapshotStart, snapshotEnd] = block(snapshot);
  return candidate.slice(0, start) + snapshot.slice(snapshotStart, snapshotEnd) + candidate.slice(end);
}

export function replayPagesDetailSnapshots(repoRoot: string, staging: string): void {
  const path = DETAIL_SNAPSHOT_DIR;
  // Bootstrap enumerates the candidate catalog first. New coins keep explicit
  // empty envelopes; removed coins must not re-enter from the old release.
  for (const file of readdirSync(join(repoRoot, path))) {
    const source = join(staging, path, file);
    if (existsSync(source)) cpSync(source, join(repoRoot, path, file));
  }
}

// The first PR after a move still replays the last published main archive.
// Accept exactly one layout on read. New archives always use the current path.
const PREVIOUS_DETAIL_DIR = `src/generated/${basename(DETAIL_SNAPSHOT_DIR)}`;

export function validatePagesReleaseDataArchive(archivePath: string): string {
  const members = execFileSync("tar", ["--zstd", "-tf", archivePath], { encoding: "utf8" }).trim().split("\n");
  const legacy = members.some((member) => member.replace(/\/$/, "") === PREVIOUS_DETAIL_DIR);
  const currentMembers = legacy ? members.map((member) => {
    if (member === DETAIL_SNAPSHOT_DIR || member.startsWith(`${DETAIL_SNAPSHOT_DIR}/`)) {
      throw new Error("pages-artifact-data-invalid: mixed detail snapshot directories");
    }
    return member === PREVIOUS_DETAIL_DIR || member.startsWith(`${PREVIOUS_DETAIL_DIR}/`)
      ? DETAIL_SNAPSHOT_DIR + member.slice(PREVIOUS_DETAIL_DIR.length)
      : member;
  }) : members;
  if (currentMembers.some((member) => !isPagesReleaseDataMember(member))) throw new Error("pages-artifact-data-invalid: unexpected archive path");
  const types = execFileSync("tar", ["--zstd", "-tvf", archivePath], { encoding: "utf8" }).trim().split("\n");
  if (types.some((entry) => !["-", "d"].includes(entry[0]))) throw new Error("pages-artifact-data-invalid: archive links are forbidden");
  for (const path of PAGES_RELEASE_DATA_PATHS) {
    if (!currentMembers.some((member) => member.replace(/\/$/, "") === path)) throw new Error(`pages-artifact-data-invalid: missing ${path}`);
  }
  return legacy ? PREVIOUS_DETAIL_DIR : DETAIL_SNAPSHOT_DIR;
}

export function overlayPagesReleaseData(repoRoot: string, archivePath: string, staging: string, replayDetails = true): void {
  const detailDir = validatePagesReleaseDataArchive(archivePath);
  mkdirSync(staging, { recursive: true });
  execFileSync("tar", ["--zstd", "-xf", archivePath, "--no-same-owner", "-C", staging]);
  if (detailDir !== DETAIL_SNAPSHOT_DIR) {
    mkdirSync(dirname(join(staging, DETAIL_SNAPSHOT_DIR)), { recursive: true });
    renameSync(join(staging, detailDir), join(staging, DETAIL_SNAPSHOT_DIR));
  }
  for (const path of PAGES_RELEASE_DATA_PATHS) {
    if (!existsSync(join(staging, path))) throw new Error(`pages-artifact-data-invalid: missing ${path}`);
    if (path === "public/_redirects") {
      writeFileSync(join(repoRoot, path), mergeDatasetAliases(readFileSync(join(repoRoot, path), "utf8"), readFileSync(join(staging, path), "utf8")));
    } else if (path === DETAIL_SNAPSHOT_DIR) {
      if (replayDetails) replayPagesDetailSnapshots(repoRoot, staging);
    } else {
      cpSync(join(staging, path), join(repoRoot, path), { recursive: true });
    }
  }
}

const TRUSTED_WORKFLOW_FILES = ["deploy-cloudflare.yml", "rebuild-pages.yml"] as const;
const TRUSTED_WORKFLOW_PATHS: readonly string[] = TRUSTED_WORKFLOW_FILES.map((file) => `.github/workflows/${file}`);
type TrustedWorkflowFile = typeof TRUSTED_WORKFLOW_FILES[number];
type PartialRunListingReason = `partial-run-listing:${TrustedWorkflowFile}`;
const TRUSTED_EVENTS: readonly string[] = ["push", "schedule", "workflow_dispatch"];

interface ReleaseArtifact {
  id: number;
  name: string;
  expired: boolean;
  created_at: string;
  workflow_run?: { id: number; head_branch: string; head_sha: string; head_repository_id: number; repository_id: number };
}
interface ReleaseRun {
  id: number;
  status: string;
  conclusion: string;
  head_branch: string;
  head_sha: string;
  path: string;
  event: string;
  created_at: string;
  updated_at?: string;
  head_repository?: { full_name: string };
}

const nonempty = (value: unknown) => typeof value === "string" && value.trim() !== "";
const validId = (id: number) => Number.isSafeInteger(id) && id > 0;
const validSha = (sha: string) => typeof sha === "string" && /^[a-f0-9]{40}$/.test(sha);
function validListingEntry(entry: ReleaseRun | ReleaseArtifact): boolean {
  return entry != null && validId(entry.id) && nonempty(entry.created_at) && Number.isFinite(Date.parse(entry.created_at));
}

export function selectPagesReleaseArtifacts(artifacts: readonly ReleaseArtifact[]): ReleaseArtifact[] {
  return artifacts.filter((artifact) => validId(artifact.id)
    && !artifact.expired && artifact.workflow_run?.head_branch === "main"
    && artifact.workflow_run.head_repository_id === artifact.workflow_run.repository_id
    && artifact.name === `pages-release-data-${artifact.workflow_run.head_sha}`
    && validSha(artifact.workflow_run.head_sha))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export function selectPagesReleaseRuns(runs: readonly ReleaseRun[]): ReleaseRun[] {
  const seen = new Set<number>();
  return runs.filter((run) => {
    if (!validId(run.id) || seen.has(run.id)) return false;
    if (run.status !== "completed" || run.conclusion !== "success" || run.head_branch !== "main"
      || !validSha(run.head_sha) || !TRUSTED_EVENTS.includes(run.event)
      || run.head_repository?.full_name !== REPOSITORY || !TRUSTED_WORKFLOW_PATHS.includes(run.path)) return false;
    seen.add(run.id);
    return true;
  }).sort((a, b) =>
    (b.created_at || "").localeCompare(a.created_at || "")
    || b.id - a.id,
  );
}

interface AcquiredReleaseData { archive: string; name: string }

function acquireReleaseData(directory: string, repoRoot: string): AcquiredReleaseData | PartialRunListingReason | undefined {
  const gh = (args: string[]) => execFileSync("gh", args, { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 128 * 1024 * 1024 });
  // No ambient repo inference: forks still replay only successful trusted-main
  // release data. Every GitHub operation below is GET-only.
  const runs: ReleaseRun[] = [];
  const failedWorkflows: TrustedWorkflowFile[] = [];
  let lastWorkflowError: unknown;
  for (const workflow of TRUSTED_WORKFLOW_FILES) {
    try {
      const response = JSON.parse(
        gh(["api", "--method", "GET", `repos/${REPOSITORY}/actions/workflows/${workflow}/runs?branch=main&status=success&per_page=30`]).toString(),
      ) as { workflow_runs?: ReleaseRun[] };
      if (!Array.isArray(response.workflow_runs) || response.workflow_runs.some((run) =>
        !validListingEntry(run) || ![run.status, run.conclusion, run.head_branch, run.path, run.event,
          run.head_repository?.full_name].every(nonempty) || !validSha(run.head_sha))) {
        throw new Error("Malformed workflow listing");
      }
      runs.push(...response.workflow_runs);
    } catch (error) {
      failedWorkflows.push(workflow);
      lastWorkflowError = error;
    }
  }
  if (failedWorkflows.length === TRUSTED_WORKFLOW_FILES.length) throw lastWorkflowError;
  // A failed listing can hide the newest trusted run, so the surviving listing
  // could replay older data: name the gap as degraded data, never a snapshot
  // that earns the PR replay age waiver.
  if (failedWorkflows.length > 0) return `partial-run-listing:${failedWorkflows[0]}`;
  for (const run of selectPagesReleaseRuns(runs)) {
    const expectedName = `pages-release-data-${run.head_sha}`;
    const response = JSON.parse(
      gh(["api", "--method", "GET", `repos/${REPOSITORY}/actions/runs/${run.id}/artifacts?name=${expectedName}&per_page=100`]).toString(),
    ) as { artifacts?: ReleaseArtifact[] };
    if (!Array.isArray(response.artifacts) || response.artifacts.some((item) =>
      !validListingEntry(item) || !nonempty(item.name) || typeof item.expired !== "boolean" || !item.workflow_run
      || !validId(item.workflow_run.id) || !validId(item.workflow_run.repository_id) || !validId(item.workflow_run.head_repository_id)
      || !nonempty(item.workflow_run.head_branch) || !validSha(item.workflow_run.head_sha))) {
      throw new Error("Malformed artifact listing");
    }
    const artifact = selectPagesReleaseArtifacts(response.artifacts)
      .find((candidate) => candidate.workflow_run?.id === run.id && candidate.workflow_run?.head_sha === run.head_sha);
    if (!artifact) continue;
    const zip = join(directory, "release-data.zip");
    writeFileSync(zip, gh(["api", "--method", "GET", `repos/${REPOSITORY}/actions/artifacts/${artifact.id}/zip`]));
    const members = execFileSync("unzip", ["-Z1", zip], { encoding: "utf8" }).trim().split("\n");
    if (members.length !== 1 || members[0] !== PAGES_RELEASE_DATA_ARCHIVE) throw new Error("pages-artifact-data-invalid: unexpected artifact contents");
    const archive = join(directory, PAGES_RELEASE_DATA_ARCHIVE);
    writeFileSync(archive, execFileSync("unzip", ["-p", zip, PAGES_RELEASE_DATA_ARCHIVE], { maxBuffer: 128 * 1024 * 1024 }));
    validatePagesReleaseDataArchive(archive);
    return { archive, name: artifact.name };
  }
  return undefined;
}

export interface PagesReleaseDataAcquisitionResult {
  schemaVersion: 1;
  dataStatus: "release-snapshot" | "degraded-data";
  artifactName?: string;
  reason?: "pages-artifact-data-unavailable" | PartialRunListingReason;
}

/** Dependency-free acquisition owner, snapshotted from the trusted PR base. */
export function preparePagesReleaseData(directory: string, repoRoot: string): PagesReleaseDataAcquisitionResult {
  mkdirSync(directory, { recursive: true });
  let result: PagesReleaseDataAcquisitionResult = { schemaVersion: 1, dataStatus: "degraded-data", reason: "pages-artifact-data-unavailable" };
  try {
    const retained = acquireReleaseData(directory, repoRoot);
    if (typeof retained === "string") result = { ...result, reason: retained };
    else if (retained) result = { schemaVersion: 1, dataStatus: "release-snapshot", artifactName: retained.name };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("pages-artifact-data-invalid:")) throw error;
    // Unavailable gh/auth/API has the same explicit fallback locally and in CI.
    // Never print the underlying command error: it can include credentials.
  }
  writeFileSync(join(directory, "release-data-result.json"), `${JSON.stringify(result)}\n`);
  console.log(JSON.stringify(result));
  return result;
}
