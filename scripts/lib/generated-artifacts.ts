import { existsSync, readFileSync } from "node:fs";
import { basename, relative } from "node:path";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested, writeFileResolved } from "./cli-args.mjs";

interface GeneratedArtifact {
  path: string;
  contents: string;
}

interface SyncGeneratedArtifactsOptions {
  artifacts: readonly GeneratedArtifact[];
  check: boolean;
  staleMessage: string;
  currentMessage: string;
  writtenMessage: string;
  encoding?: BufferEncoding;
}

export const DRIFT_PREFIX = "PHAROS_ARTIFACT_DRIFT=";

export function driftedArtifactPaths(artifacts: readonly GeneratedArtifact[], encoding: BufferEncoding = "utf8"): string[] {
  return artifacts
    .filter(({ path, contents }) => !existsSync(path) || readFileSync(path, encoding) !== contents)
    .map(({ path }) => relative(process.cwd(), path).replaceAll("\\", "/"));
}

export function syncGeneratedArtifacts({
  artifacts,
  check,
  staleMessage,
  currentMessage,
  writtenMessage,
  encoding = "utf8",
}: SyncGeneratedArtifactsOptions): void {
  if (check) {
    const paths = driftedArtifactPaths(artifacts, encoding);
    if (paths.length) {
      if (process.env.PHAROS_REPORT_ARTIFACT_DRIFT === "1") console.error(DRIFT_PREFIX + JSON.stringify(paths));
      console.error(staleMessage);
      process.exit(1);
    }

    console.log(currentMessage);
    return;
  }

  for (const artifact of artifacts) {
    writeFileResolved(artifact.path, Buffer.from(artifact.contents, encoding), { ifChanged: true });
  }

  console.log(writtenMessage);
}

/** Parse before building any artifacts, including generators that inspect Git history. */
export function runGeneratorCli(moduleUrl: string, build: (check: boolean) => Omit<SyncGeneratedArtifactsOptions, "check"> | void) {
  runDirectCli(moduleUrl, () => {
    const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { check: { type: "boolean" } } });
    if (writeCliHelpIfRequested(values, `Usage: ${basename(process.argv[1])} [--check]`)) return;
    const check = values.check === true;
    const descriptor = build(check);
    if (descriptor) syncGeneratedArtifacts({ ...descriptor, check });
  });
}
