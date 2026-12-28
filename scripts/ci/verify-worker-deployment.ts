#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

import { parseStrictCliArgs, requireCliString, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";

export interface WorkerDeploymentVersion {
  percentage?: number;
  version_id?: string;
}

/** Cloudflare Workers deployments API entry (the first entry is active). */
export interface ActiveWorkerDeployment {
  annotations?: Record<string, string | undefined>;
  id?: string;
  versions?: readonly WorkerDeploymentVersion[];
}

/** Deployment history entries from the same Cloudflare API response. */
export interface ListedWorkerDeployment {
  created_on?: string;
  id?: string;
  versions?: readonly WorkerDeploymentVersion[];
}

export interface VerifiedWorkerDeployment {
  deploymentId: string | null;
  workerVersion: string;
}

export interface WorkerVersionDetails {
  annotations?: Record<string, string | null | undefined>;
  id?: string;
}

export interface WorkerActivationSelection {
  activationAtSec: number | null;
  createdOn: string | null;
}

/** A changed marker alone could be a rollback. Unknown ancestry is never proof. */
export function isSuccessorCommit(expected: string | undefined, observed: unknown): boolean {
  return !!expected && typeof observed === "string" && expected !== observed &&
    /^[a-f0-9]{40}$/.test(expected) && /^[a-f0-9]{40}$/.test(observed) &&
    spawnSync("git", ["merge-base", "--is-ancestor", expected, observed], { stdio: "ignore" }).status === 0;
}

export function workerDeployMessage(sha: string | undefined): string {
  return `GitHub Actions deploy ${sha}`;
}

export function workerDeployTag(sha: string | undefined): string {
  return `sha-${sha}`;
}

export function verifyWorkerVersionTag(
  version: WorkerVersionDetails,
  expectedTag: string,
): void {
  const tag = typeof version?.annotations?.["workers/tag"] === "string"
    ? version.annotations["workers/tag"]
    : "";
  if (tag !== expectedTag) {
    throw new Error(
      `Active Worker version tag did not match this release: ${JSON.stringify({
        versionId: version?.id ?? null,
        expectedTag,
        observedTag: tag,
      })}`,
    );
  }
}

/**
 * The SHA-tagged deployment must be the sole active version at 100% traffic.
 * Anything else fails the release instead of recording activation evidence.
 */
export function verifyActiveWorkerDeployment(
  deployment: ActiveWorkerDeployment,
  expectedMessage: string,
): VerifiedWorkerDeployment {
  const versions = Array.isArray(deployment?.versions) ? deployment.versions : [];
  const message = deployment?.annotations?.["workers/message"] ?? "";
  const version = versions[0];

  if (
    versions.length !== 1
    || version?.percentage !== 100
    || typeof version?.version_id !== "string"
    || !version.version_id.trim()
    || message !== expectedMessage
  ) {
    throw new Error(
      `Active Worker deployment did not match this release: ${JSON.stringify({
        deploymentId: deployment?.id ?? null,
        message,
        versions,
      })}`,
    );
  }

  return { deploymentId: deployment.id ?? null, workerVersion: version.version_id };
}

/**
 * Activation time is the `created_on` of the Cloudflare deployment that carries
 * the verified version — never CI wall time and never the newest history entry.
 * The history is unordered, may repeat a timestamp across deployments, and may
 * omit the deployment entirely, so selection is by deployment identity plus
 * version match. An unmatched, unlisted, or unparseable entry yields `null`, and
 * the caller then skips the write-once marker so version reconciliation stays
 * fail-closed instead of recording a wrong activation instant.
 */
export function selectWorkerActivationAt({
  deploymentId,
  deployments,
  workerVersion,
}: {
  deploymentId: string | null;
  deployments: readonly ListedWorkerDeployment[];
  workerVersion: string;
}): WorkerActivationSelection {
  const listed = deploymentId === null
    ? undefined
    : (Array.isArray(deployments) ? deployments : []).find((candidate) => candidate?.id === deploymentId);
  const listedVersions: readonly WorkerDeploymentVersion[] = Array.isArray(listed?.versions) ? listed.versions : [];
  const listedVersionMatches = listedVersions.some((candidate) => candidate?.version_id === workerVersion);
  const createdOn = typeof listed?.created_on === "string" ? listed.created_on : null;
  const utc = createdOn && /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:Z|\.\d+Z)$/.exec(createdOn);
  const parsed = utc ? Date.parse(createdOn!) : NaN;
  const activationAtMs = Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 19) === utc?.[1]
    ? parsed : NaN;
  const activationAtSec = listedVersionMatches && Number.isFinite(activationAtMs)
    ? Math.floor(activationAtMs / 1000)
    : Number.NaN;

  return {
    activationAtSec: Number.isSafeInteger(activationAtSec) && activationAtSec > 0 ? activationAtSec : null,
    createdOn,
  };
}

function requireEnv(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  if (!value) throw new Error(`${key} is required for Worker deployment verification.`);
  return value;
}

export function readWorkerScriptName(): string {
  const config = readFileSync(new URL("../../worker/wrangler.toml", import.meta.url), "utf8");
  const topLevel = config.split(/^\s*\[/m, 1)[0];
  const name = topLevel.match(/^name\s*=\s*"([^"]+)"\s*$/m)?.[1];
  if (!name) throw new Error("worker/wrangler.toml must declare a top-level Worker name.");
  return name;
}

/**
 * GET /accounts/{account_id}/workers/scripts/{script_name}/deployments returns
 * { success, result: { deployments } }. Cloudflare documents the first entry
 * as the deployment actively serving traffic; do not sort by created_on.
 * https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/deployments/methods/list/
 */
export async function fetchWorkerDeployments(
  env: NodeJS.ProcessEnv,
  fetchApi: typeof fetch = fetch,
  scriptName: string = readWorkerScriptName(),
  timeoutMs: number = 30_000,
): Promise<(ActiveWorkerDeployment & ListedWorkerDeployment)[]> {
  const accountId = requireEnv(env, "CLOUDFLARE_ACCOUNT_ID");
  const token = requireEnv(env, "CLOUDFLARE_API_TOKEN");
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}`
    + `/workers/scripts/${encodeURIComponent(scriptName)}/deployments`;
  const response = await fetchApi(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`Cloudflare Worker deployments API returned HTTP ${response.status}.`);
  }
  const payload = await response.json() as {
    success?: boolean;
    result?: { deployments?: (ActiveWorkerDeployment & ListedWorkerDeployment)[] };
  } | null;
  if (payload?.success !== true || !Array.isArray(payload.result?.deployments)) {
    throw new Error("Cloudflare Worker deployments API returned an unsuccessful or malformed response.");
  }
  const active = payload.result.deployments[0];
  if (active !== undefined && (
    active === null || typeof active !== "object"
    || (active.id !== undefined && typeof active.id !== "string") || !Array.isArray(active.versions)
    || active.versions.some((version) => version === null || typeof version !== "object"
      || typeof version.percentage !== "number" || !Number.isFinite(version.percentage)
      || version.percentage < 0 || version.percentage > 100 || typeof version.version_id !== "string")
    || (active.annotations !== undefined && (active.annotations === null || typeof active.annotations !== "object"
      || Array.isArray(active.annotations) || Object.values(active.annotations).some((value) => typeof value !== "string")))
  )) {
    throw new Error("Cloudflare Worker deployments API returned an unsuccessful or malformed response.");
  }
  return payload.result.deployments;
}

/**
 * GET /accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}
 * returns { success, result: { id, annotations, ... } }.
 * https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/versions/methods/get/
 */
export async function fetchWorkerVersion(
  env: NodeJS.ProcessEnv,
  fetchApi: typeof fetch = fetch,
  scriptName: string = readWorkerScriptName(),
  versionId: string = "",
  timeoutMs: number = 30_000,
): Promise<WorkerVersionDetails> {
  const accountId = requireEnv(env, "CLOUDFLARE_ACCOUNT_ID");
  const token = requireEnv(env, "CLOUDFLARE_API_TOKEN");
  if (!versionId.trim()) {
    throw new Error("Worker version ID is required for version tag verification.");
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}`
    + `/workers/scripts/${encodeURIComponent(scriptName)}/versions/${encodeURIComponent(versionId)}`;
  const response = await fetchApi(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`Cloudflare Worker version API returned HTTP ${response.status}.`);
  }
  const payload = await response.json() as {
    success?: boolean;
    result?: WorkerVersionDetails | null;
  } | null;
  const result = payload?.result;
  if (
    payload?.success !== true
    || !result
    || typeof result !== "object"
    || Array.isArray(result)
    || (result.id !== undefined && typeof result.id !== "string")
    || (result.annotations !== undefined && (
      result.annotations === null
      || typeof result.annotations !== "object"
      || Array.isArray(result.annotations)
      || Object.values(result.annotations).some((value) => value !== null && typeof value !== "string")
    ))
  ) {
    throw new Error("Cloudflare Worker version API returned an unsuccessful or malformed response.");
  }
  if (result.id !== undefined && result.id !== versionId) {
    throw new Error(
      `Cloudflare Worker version API returned mismatched version ID: expected ${versionId}, got ${result.id}.`,
    );
  }
  return result;
}

function appendGithubOutput(env: NodeJS.ProcessEnv, line: string): void {
  // Local read-only smoke runs need no output file.
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, line);
}

export async function runWorkerDeploymentVerification(
  env: NodeJS.ProcessEnv = process.env,
  fetchApi: typeof fetch = fetch,
  scriptName: string = readWorkerScriptName(),
): Promise<void> {
  const releaseSha = requireEnv(env, "GITHUB_SHA");
  const expectedMessage = workerDeployMessage(releaseSha);
  const expectedTag = workerDeployTag(releaseSha);
  const deadline = Date.now() + 60_000;
  let deployments: (ActiveWorkerDeployment & ListedWorkerDeployment)[];
  let verified: VerifiedWorkerDeployment;
  let lastMismatch: unknown = "unavailable (no deployment read)";
  const deadlineError = () => new Error(
    `Worker deployment verification exhausted its 60-second deadline. Last observed identity: ${lastMismatch}`,
  );
  for (;;) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw deadlineError();
    try {
      deployments = await fetchWorkerDeployments(env, fetchApi, scriptName, Math.min(30_000, remainingMs));
    } catch (error) {
      if (Date.now() >= deadline) throw deadlineError();
      throw error;
    }
    const deployment = deployments[0];
    if (!deployment) throw new Error("Cloudflare Worker deployment history is empty; active identity is unavailable.");
    // Only the read-only acceptance recheck can observe a successor. The deploy
    // steps still require exact SHA proof before writing activation markers.
    if (env.ACCEPTANCE_RECHECK === "true") {
      const sha = /^GitHub Actions deploy ([a-f0-9]{40})$/.exec(deployment.annotations?.["workers/message"] ?? "")?.[1];
      if (sha && isSuccessorCommit(env.GITHUB_SHA, sha)) {
        const active = verifyActiveWorkerDeployment(deployment, workerDeployMessage(sha));
        appendGithubOutput(env, `worker_version=${active.workerVersion}\nsuperseded_by=${sha}\n`);
        return;
      }
    }
    try {
      verified = verifyActiveWorkerDeployment(deployment, expectedMessage);
      if (Date.now() < deadline) break;
    } catch (error) {
      lastMismatch = error;
    }
    if (Date.now() >= deadline) {
      lastMismatch = JSON.stringify(deployment);
      throw deadlineError();
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, Math.max(0, Math.min(10_000, deadline - Date.now()))));
  }
  if (env.VERIFY_WORKER_VERSION_TAG === "true") {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw deadlineError();
    const version = await fetchWorkerVersion(
      env,
      fetchApi,
      scriptName,
      verified.workerVersion,
      Math.min(30_000, remainingMs),
    );
    if (Date.now() >= deadline) throw deadlineError();
    verifyWorkerVersionTag(version, expectedTag);
  }
  const activation = selectWorkerActivationAt({
    deploymentId: verified.deploymentId,
    deployments,
    workerVersion: verified.workerVersion,
  });

  console.log(
    `[worker-deployment] OK script=${scriptName} deployment=${verified.deploymentId} version=${verified.workerVersion} traffic=100%`,
  );
  appendGithubOutput(env, `worker_version=${verified.workerVersion}\n`);
  if (activation.activationAtSec === null) {
    console.log(
      `::warning::Cloudflare deployment ${verified.deploymentId} had no valid matching created_on;`
      + " the activation marker will be skipped.",
    );
    return;
  }
  appendGithubOutput(env, `worker_activation_at=${activation.activationAtSec}\n`);
  console.log(
    `[worker-deployment] Cloudflare activation created_on=${activation.createdOn}`
    + ` epoch=${activation.activationAtSec}`,
  );
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: { "script-name": { type: "string" } },
  });
  if (writeCliHelpIfRequested(values, "Usage: tsx scripts/ci/verify-worker-deployment.ts [--script-name <name>]")) return;
  const scriptName = values["script-name"] === undefined
    ? readWorkerScriptName()
    : requireCliString(values["script-name"], "script-name");
  return runWorkerDeploymentVerification(process.env, fetch, scriptName);
});
