#!/usr/bin/env node

import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, relative, resolve } from "node:path";
import { reportViolations } from "../lib/report-violations.mts";
import { collectSourceFilesUnderRoots } from "../lib/source-files.mts";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";

const TOOL_ROOTS = ["scripts", "worker/scripts", "worker/package.json", ".codex/skills", ".agents/skills"];
const SCAN_ROOTS = [...TOOL_ROOTS, "docs", "package.json", ".github/workflows", ".github/actions"];
const SOURCE_EXTENSIONS = new Set([".md", ".mjs", ".js", ".ts", ".mts", ".tsx", ".json", ".yml", ".yaml"]);
const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "out", "coverage"]);
const ALLOWED_SCRIPT_PREFIXES = [
  "scripts/maintenance/",
  "scripts/ci/",
  "scripts/build-data/",
  "scripts/lib/",
  ".github/scripts/",
  "worker/scripts/",
];
const SCRIPT_COMMANDS = ["node", "tsx"];
const SCRIPT_PATH_TERMINATORS = new Set([" ", "\t", "\r", "\n", "`", "'", '"', ")"]);
const NODE_FLAGS_WITH_VALUE = [
  "--conditions",
  "--env-file",
  "--eval",
  "--import",
  "--input-type",
  "--loader",
  "--print",
  "--require",
  "-C",
  "-e",
  "-p",
  "-r",
];
// Reverse mode: every runnable script in these directories must be *runnable*
// — referenced from package.json, a CI workflow, or another script. `docs/` is
// deliberately excluded: a documentation row describes a script, it does not
// keep it reachable, and doc mentions were what let a batch of never-executed
// checks survive as orphans.
const REVERSE_ENTRYPOINT_DIRS = ["scripts/maintenance", "scripts/ci", "scripts/build-data", ".github/scripts", "worker/scripts"];
const REVERSE_ENTRYPOINT_EXTENSIONS = new Set([".mjs", ".js", ".ts", ".mts"]);
const REVERSE_REFERENCE_ROOTS = [...TOOL_ROOTS, "package.json", ".github"];
// Reviewed data artifacts (the multi-MB curation ledger and its segments) cite
// script paths as evidence; that never makes a script runnable, and reading them
// is the bulk of this check's I/O.
const REVERSE_REFERENCE_EXCLUDED_PREFIXES = [".github/artifacts/", "scripts/lib/script-catalog-manifest.mjs"];
const REVERSE_REFERENCE_EXTENSIONS = new Set([".md", ".mjs", ".js", ".ts", ".mts", ".tsx", ".json", ".yml", ".yaml"]);
// Standalone operator CLIs intentionally kept off package.json (destructive,
// one-off, or rare runbook tools). Every entry must exist on disk and remain
// documented under docs/; any new unreferenced script still fails the reverse check.
const MANUAL_OPERATOR_SCRIPTS = new Set([
  "scripts/maintenance/audit-dex-pricing-source-gaps.ts",
  "scripts/maintenance/audit-seo-render-budget.mjs",
  "scripts/maintenance/benchmark-worker-compatibility-date.ts",
  "scripts/maintenance/measure-protocol-api-mechanism-metrics.ts",
  "scripts/maintenance/migrate-stablecoin-sidecar.ts",
  "scripts/maintenance/offload-public-snapshots.ts",
  "scripts/maintenance/refresh-independent-assurance-reports.ts",
  "worker/scripts/audit-mint-burn-conservation-admission.ts",
  "worker/scripts/check-safety-score-attribution-evidence.ts",
  "worker/scripts/export-safety-score-capture-archive.ts",
  "worker/scripts/rebuild-blacklist-current-balances.ts",
  "worker/scripts/reconcile-blacklist-current-balances-from-kyc-rip.ts",
  "worker/scripts/reconcile-blacklist-events-from-kyc-rip.ts",
  "worker/scripts/reconcile-night-watch-blacklist.ts",
  "worker/scripts/record-depeg-input-corruption.ts",
  "worker/scripts/replay-blacklist-config-history.ts",
  "worker/scripts/report-live-reserve-config-changes.ts",
  "worker/scripts/safety-score-movement-ledger.ts",
  "worker/scripts/worker-status-profile.mjs",
  "worker/scripts/yield-history-cleanup.ts",
]);


function isTestPath(path: string): boolean {
  return path.includes("__tests__") || /\.test\.[a-z]+$/.test(path);
}

function normalizeScriptPath(rawPath: string): string {
  return rawPath.replace(/[\\.,;:]+$/, "");
}

function isCommandBoundary(char: string): boolean {
  return char === "" || /\s/.test(char) || char === "`" || char === "'" || char === '"';
}

export function collectScriptEntrypoints(content: string, { allowLineBreaks = false }: { allowLineBreaks?: boolean } = {}): string[] {
  const entrypoints: string[] = [];

  for (const command of SCRIPT_COMMANDS) {
    let searchStart = 0;

    while (searchStart < content.length) {
      const commandIndex = content.indexOf(command, searchStart);
      if (commandIndex === -1) break;

      const previousChar = commandIndex > 0 ? content[commandIndex - 1] ?? "" : "";
      const afterCommand = commandIndex + command.length;
      if (!isCommandBoundary(previousChar) || !/\s/.test(content[afterCommand] ?? "")) {
        searchStart = afterCommand;
        continue;
      }

      let pathStart = afterCommand;
      while (pathStart < content.length) {
        const char = content[pathStart] ?? "";
        if (char === " " || char === "\t") {
          pathStart += 1;
          continue;
        }
        if (char === "\\" && allowLineBreaks && /\r|\n/.test(content[pathStart + 1] ?? "")) {
          pathStart += content[pathStart + 1] === "\r" && content[pathStart + 2] === "\n" ? 3 : 2;
          continue;
        }
        if (allowLineBreaks && (char === "\r" || char === "\n")) {
          pathStart += char === "\r" && content[pathStart + 1] === "\n" ? 2 : 1;
          continue;
        }

        let tokenEnd = pathStart;
        while (tokenEnd < content.length && !SCRIPT_PATH_TERMINATORS.has(content[tokenEnd] ?? "")) {
          tokenEnd += 1;
        }
        const token = content.slice(pathStart, tokenEnd);
        if (!/^--?\w/u.test(token)) break;

        pathStart = tokenEnd;
        if (!token.includes("=") && NODE_FLAGS_WITH_VALUE.includes(token)) {
          while (pathStart < content.length && /\s/.test(content[pathStart] ?? "")) pathStart += 1;
          while (pathStart < content.length && !SCRIPT_PATH_TERMINATORS.has(content[pathStart] ?? "")) {
            pathStart += 1;
          }
        }
      }

      const quote = content[pathStart];
      if (quote === "'" || quote === '"') pathStart += 1;
      const hasRepoScriptPrefix = ["scripts/", ".github/scripts/", "worker/scripts/"].some((prefix) =>
        content.startsWith(prefix, pathStart),
      );
      if (!hasRepoScriptPrefix) {
        searchStart = afterCommand;
        continue;
      }

      let pathEnd = pathStart;
      while (pathEnd < content.length && (quote === "'" || quote === '"'
        ? content[pathEnd] !== quote && content[pathEnd] !== "\n"
        : !SCRIPT_PATH_TERMINATORS.has(content[pathEnd] ?? ""))) {
        pathEnd += 1;
      }

      entrypoints.push(content.slice(pathStart, pathEnd));
      searchStart = pathEnd;
    }
  }

  return [...new Set(entrypoints)];
}

export function collectScriptEntrypointErrors({
  root = process.cwd(),
  manualOperatorScripts = resolve(root) === resolve(process.cwd()) ? MANUAL_OPERATOR_SCRIPTS : new Set<string>(),
}: { root?: string; manualOperatorScripts?: ReadonlySet<string> } = {}): { errors: string[]; scannedFileCount: number } {
  const files = collectSourceFilesUnderRoots(SCAN_ROOTS, root, {
    extensions: SOURCE_EXTENSIONS,
    excludedDirs: SKIP_DIRS,
  });

  const errors: string[] = [];

  for (const relFile of files) {
    const source = readFileSync(resolve(root, relFile), "utf8");
    const scriptName = source.match(/^const SCRIPT = "([\w-]+)";/m)?.[1];
    const content = scriptName ? source.replaceAll("${SCRIPT}", scriptName) : source;
    if (relFile === "package.json") {
      const { scripts = {} } = JSON.parse(content);
      for (const [name, command] of Object.entries(scripts)) {
        if (/(?:^|[\s;&|])tsx\s/.test(String(command).replaceAll("--import tsx ", ""))) {
          errors.push(`package.json: ${name} uses bare tsx. Use node --import tsx.`);
        }
      }
    }
    const allowLineBreaks = [".yml", ".yaml"].includes(extname(relFile));
    for (const entrypoint of collectScriptEntrypoints(content, { allowLineBreaks })) {
      const scriptPath = normalizeScriptPath(entrypoint);
      if (scriptPath === "scripts/") continue;
      const allowed = ALLOWED_SCRIPT_PREFIXES.some((prefix) => scriptPath.startsWith(prefix));
      const exists = existsSync(resolve(root, scriptPath));
      if (!allowed || !exists) {
        const entrypointIndex = content.indexOf(entrypoint);
        const lineNumber = content.slice(0, entrypointIndex).split("\n").length;
        errors.push(`${relFile}:${lineNumber}: stale script entrypoint \`${scriptPath}\``);
      }
    }
  }

  const reverseCandidates = collectSourceFilesUnderRoots(REVERSE_ENTRYPOINT_DIRS, root, {
    extensions: REVERSE_ENTRYPOINT_EXTENSIONS,
    excludedDirs: SKIP_DIRS,
  });
  const referenceFiles = collectSourceFilesUnderRoots(REVERSE_REFERENCE_ROOTS, root, {
    extensions: REVERSE_REFERENCE_EXTENSIONS,
    excludedDirs: SKIP_DIRS,
  });
  const referenceContents = referenceFiles
    .filter((file) => !file.endsWith(".md") || file.includes("/skills/"))
    .filter((file) => !isTestPath(file) && !REVERSE_REFERENCE_EXCLUDED_PREFIXES.some((prefix) => file.startsWith(prefix)))
    .map((file) => ({ file, content: readFileSync(resolve(root, file), "utf8") }));

  const docContents = files
    .filter((file) => file.startsWith("docs/"))
    .map((file) => readFileSync(resolve(root, file), "utf8"));
  for (const manualScript of manualOperatorScripts) {
    if (!existsSync(resolve(root, manualScript))) {
      errors.push(`${manualScript}: listed in MANUAL_OPERATOR_SCRIPTS but missing on disk`);
    } else if (!docContents.some((content) => content.includes(manualScript))) {
      errors.push(`${manualScript}: listed in MANUAL_OPERATOR_SCRIPTS but not documented in docs/`);
    }
  }

  for (const relPath of reverseCandidates) {
    if (isTestPath(relPath) || /\.d\.[cm]?ts$/.test(relPath)) continue;
    if (manualOperatorScripts.has(relPath)) continue;
    if (relPath.startsWith("worker/scripts/") && (relPath.includes("/lib/") || (relPath.slice("worker/scripts/".length).includes("/")
      && !/runDirectCli\(|isDirectRun\(|^#!/m.test(readFileSync(resolve(root, relPath), "utf8"))))) continue;
    const bare = relPath.replace(/\.(mjs|js|ts|mts)$/, "");
    const referenced = referenceContents.some(
      ({ file, content }) => {
        if (file === relPath) return false;
        if (content.includes(relPath) || content.includes(bare)) return true;
        const path = relative(dirname(file), bare).replaceAll("\\", "/");
        const specifier = path.startsWith(".") ? path : "./" + path;
        return [specifier, specifier + extname(relPath)].some((value) =>
          content.includes(`"${value}"`) || content.includes(`'${value}'`));
      },
    );
    if (!referenced) {
      errors.push(`${relPath}: unreferenced script — wire it into package.json/CI or delete it`);
    }
  }

  return { errors, scannedFileCount: files.length };
}

export function runScriptEntrypointCheck({
  root = process.cwd(),
  exit = process.exit,
}: { root?: string; exit?: (code?: number) => never } = {}): boolean {
  const { errors, scannedFileCount } = collectScriptEntrypointErrors({ root });
  const status = reportViolations({
    label: "Script entrypoint references",
    heading: "Script entrypoint check failed",
    violations: errors,
    scannedCount: scannedFileCount,
  });
  if (status !== 0) {
    exit(1);
    return false;
  }
  return true;
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { json: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, "Usage: npm run check:script-entrypoints -- [--json]")) return;
  if (values.json) {
    const result = collectScriptEntrypointErrors();
    console.log(JSON.stringify(result));
    process.exitCode = result.errors.length ? 1 : 0;
  } else runScriptEntrypointCheck();
});
