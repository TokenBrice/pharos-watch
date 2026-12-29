import { existsSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { GENERATED_ARTIFACT_REGISTRY } from "./automation-registry.mjs";

const OUTPUT_GLOB_PATTERN = /[*?[\]{}]/;

interface RegistryArtifact {
  id: string;
  bootstrap?: boolean;
  requiresGitHistory?: boolean;
  outputPaths: readonly string[];
}

export interface MissingArtifactEntry {
  artifactId: string;
  outputPath: string;
}

export interface MissingArtifactPreflightResult {
  ok: boolean;
  missing: MissingArtifactEntry[];
  remediation: string;
}

export interface FindMissingBootstrapArtifactsOptions {
  cwd?: string;
  artifactIds?: readonly string[];
  includeHistory?: boolean;
}

export class MissingBootstrapArtifactsError extends Error {
  readonly code = "MISSING_BOOTSTRAP_ARTIFACTS";
  readonly missing: readonly MissingArtifactEntry[];
  readonly remediation: string;

  constructor(message: string, result: MissingArtifactPreflightResult) {
    super(message);
    this.name = "MissingBootstrapArtifactsError";
    this.missing = result.missing;
    this.remediation = result.remediation;
  }
}

function isOutputPresent(cwd: string, outputPath: string): boolean {
  const fullPath = resolve(cwd, outputPath);
  if (!existsSync(fullPath)) return false;
  if (statSync(fullPath).isDirectory()) {
    return readdirSync(fullPath).length > 0;
  }
  return true;
}

/**
 * Check whether required bootstrap (and optionally history-derived) generated
 * outputs exist on disk. Fails closed on unknown artifact IDs or empty output
 * directories.
 */
export function findMissingBootstrapArtifacts({
  cwd = process.cwd(),
  artifactIds,
  includeHistory = false,
}: FindMissingBootstrapArtifactsOptions = {}): MissingArtifactPreflightResult {
  const registry = GENERATED_ARTIFACT_REGISTRY as readonly RegistryArtifact[];
  let selected: readonly RegistryArtifact[];

  if (artifactIds !== undefined) {
    const byId = new Map(registry.map((artifact) => [artifact.id, artifact]));
    const unknown = [...new Set(artifactIds.filter((id) => !byId.has(id)))].sort();
    if (unknown.length > 0) {
      throw new Error(`Unknown generated artifact id(s): ${unknown.join(", ")}`);
    }
    const wanted = new Set(artifactIds);
    selected = registry.filter((artifact) => wanted.has(artifact.id));
  } else {
    selected = registry.filter(
      (artifact) => artifact.bootstrap === true || (includeHistory && artifact.requiresGitHistory === true),
    );
  }

  const missing: MissingArtifactEntry[] = [];
  let missingBootstrap = false;
  let missingHistory = false;

  for (const artifact of selected) {
    for (const outputPath of artifact.outputPaths) {
      if (!outputPath || OUTPUT_GLOB_PATTERN.test(outputPath)) continue;
      if (!isOutputPresent(cwd, outputPath)) {
        missing.push({ artifactId: artifact.id, outputPath });
        if (artifact.requiresGitHistory === true && artifact.bootstrap !== true) {
          missingHistory = true;
        } else {
          missingBootstrap = true;
        }
      }
    }
  }

  const remediation = missingHistory && missingBootstrap
    ? "npm run bootstrap:generated:all"
    : missingHistory
      ? "npm run bootstrap:generated:history"
      : "npm run bootstrap:generated";

  return {
    ok: missing.length === 0,
    missing,
    remediation,
  };
}

export function formatMissingArtifactsError(
  context: string,
  result: MissingArtifactPreflightResult,
  { maxListed = 10 }: { maxListed?: number } = {},
): string {
  const shown = result.missing.slice(0, maxListed).map((entry) => entry.outputPath);
  const remaining = result.missing.length - shown.length;
  const suffix = remaining > 0 ? `, ... (+${remaining} more)` : "";
  return (
    `[${context}] Missing ${result.missing.length} generated artifact output(s): `
    + `${shown.join(", ")}${suffix}. Run \`${result.remediation}\` first.`
  );
}

export function assertBootstrapArtifactsPresent(
  context: string,
  options: FindMissingBootstrapArtifactsOptions = {},
): MissingArtifactPreflightResult {
  const result = findMissingBootstrapArtifacts(options);
  if (!result.ok) {
    throw new MissingBootstrapArtifactsError(formatMissingArtifactsError(context, result), result);
  }
  return result;
}
