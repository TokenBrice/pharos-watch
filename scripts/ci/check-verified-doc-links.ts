#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { collectMarkdownFiles, getVerifiedDocFiles, iterInlineCodeSpans, splitLines } from "../lib/doc-files.mts";
import { GENERATED_ARTIFACT_REGISTRY } from "../lib/automation-registry.mjs";
import { reportViolations } from "../lib/report-violations.mts";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { collectMarkdownReferences, requiresDocNavigation } from "../lib/doc-markdown.mts";
import { ADR_ACTIVE_STATUS_PREFIXES, ADR_METADATA_KEYS, matchesAdrStatusPrefix, parseArchitectureAdrDocument } from "../lib/architecture-adrs.mts";
import { PUBLIC_DOC_BY_SLUG, PUBLIC_DOCS, preparePublicDocMarkdown } from "../../shared/lib/public-docs.ts";

const USAGE = `Usage: node --import tsx scripts/ci/check-verified-doc-links.ts [--skills-only | --base <ref> | --audit-public]

Options:
  --base <ref>    Compare R1/R4 with this Git tree (default PR_BASE_SHA or HEAD)
  --audit-public  List all raw public R4 violations, including pre-existing ones
  --skills-only   Check only the agent skill tree (links, source paths, scripts, artifact ids, symbol homes)
  -h, --help      Show this help`;

const NAVIGATION_SCAN_LINES = 20;
const ROOT_PATH_PREFIXES = [
  ".agents/",
  ".ci/",
  ".claude/",
  ".codex/",
  ".github/",
  "data/",
  "docs/",
  "functions/",
  "public/",
  "scripts/",
  "shared/",
  "src/",
  "worker/",
];

const ROOT_FILE_NAMES = new Set([
  ".env.example",
  ".gitleaksignore",
  "AGENTS.md",
  "CLAUDE.md",
  "README.md",
  "next.config.ts",
  "package-lock.json",
  "package.json",
  "tsconfig.json",
  "tsconfig.typecheck.json",
  "vitest.config.ts",
]);

// Cited by design while absent from a clean checkout: an ignored per-checkout
// file and a policy file that only exists once it has been qualified.
const OPTIONAL_PATHS = new Set([
  ".ci/safety-score-v9-resource-budget.json",
  ".codex/hooks.json",
]);

interface HistoricalCandidate {
  revision: string;
  path: string;
}


function trimToken(token: string): string {
  return stripLineColumnSuffix(token
    .trim()
    .replace(/^[("'[{]+/, "")
    .replace(/[)"'\]},.;]+$/, ""));
}

function isUnsignedInteger(value: string): boolean {
  if (value.length === 0) return false;
  for (const char of value) {
    if (char < "0" || char > "9") return false;
  }
  return true;
}

function stripLineColumnSuffix(value: string): string {
  const parts = value.split(":");
  if (parts.length <= 1 || !isUnsignedInteger(parts.at(-1) ?? "")) {
    return value;
  }
  parts.pop();
  if (parts.length > 1 && isUnsignedInteger(parts.at(-1) ?? "")) {
    parts.pop();
  }
  return parts.join(":");
}

function shouldSkipCandidate(candidate: string): boolean {
  return (
    candidate.length === 0 ||
    candidate.endsWith("/") ||
    candidate.includes("*") ||
    candidate.includes("<") ||
    candidate.includes(">") ||
    candidate.includes("{") ||
    candidate.includes("}") ||
    candidate.includes("...") ||
    candidate.includes("$") ||
    candidate.includes("\\")
  );
}

function isRepoPathCandidate(candidate: string): boolean {
  if (ROOT_FILE_NAMES.has(candidate) || /^[\w.-]+\.config\.[cm]?[jt]s$/.test(candidate)) return true;
  return ROOT_PATH_PREFIXES.some((prefix) => candidate.startsWith(prefix));
}

function normalizeCandidate(token: string): string | null {
  const stripped = trimToken(token).split("#", 1)[0].replace(/^\.\//, "");
  if (!isRepoPathCandidate(stripped) || shouldSkipCandidate(stripped) || OPTIONAL_PATHS.has(stripped)) {
    return null;
  }
  return stripped;
}

function parseHistoricalCandidate(token: string): HistoricalCandidate | null {
  const stripped = trimToken(token);
  const match = stripped.match(/^git:([0-9a-f]{7,40}):(.+)$/i);
  if (!match) return null;
  const [, revision = "", path = ""] = match;
  if (!isRepoPathCandidate(path) || shouldSkipCandidate(path)) return null;
  return { revision, path };
}

interface ResolvedDocTarget {
  filePath: string;
  fragment: string | null;
}

function hasExplicitScheme(target: string): boolean {
  const colonIndex = target.indexOf(":");
  if (colonIndex <= 0) return false;

  const firstSlashIndex = target.indexOf("/");
  const firstHashIndex = target.indexOf("#");
  const firstBoundaryIndex = [firstSlashIndex, firstHashIndex]
    .filter((index) => index >= 0)
    .reduce((min, index) => Math.min(min, index), Number.POSITIVE_INFINITY);

  if (firstBoundaryIndex < colonIndex) {
    return false;
  }

  for (let index = 0; index < colonIndex; index += 1) {
    const char = target[index].toLowerCase();
    const isLetter = char >= "a" && char <= "z";
    if (!isLetter) {
      return false;
    }
  }

  return true;
}

function isExternalTarget(target: string): boolean {
  return target.startsWith("mailto:") || target.includes("://") || hasExplicitScheme(target);
}

function resolveDocTarget(sourceFile: string, target: string, repoRoot: string): ResolvedDocTarget {
  const [rawPath, rawFragment] = target.split("#", 2);
  const fragment = rawFragment?.trim() || null;

  if (!rawPath) {
    return { filePath: sourceFile, fragment };
  }

  if (rawPath.startsWith("/")) {
    return {
      filePath: resolve(repoRoot, rawPath.slice(1)),
      fragment,
    };
  }

  return {
    filePath: resolve(dirname(sourceFile), rawPath),
    fragment,
  };
}

export function collectAdrNavigationViolations(content: string): string[] {
  const { adrs, malformedHeadings, quickNavLines } = parseArchitectureAdrDocument(content);
  const headings = adrs.map((adr) => String(adr.id));
  const navigation: string[] = [];
  for (const { text } of quickNavLines) {
    for (const entry of text.matchAll(/\(#adr-(\d+)\)/g)) navigation.push(entry[1]);
  }

  const violations: string[] = [];
  for (const { line, text } of malformedHeadings) {
    violations.push(`docs/architecture.md:${line}: malformed ADR heading "${text}" (must be "#### ADR-N")`);
  }
  const headingIds = new Set(headings);
  const navigationIds = new Set(navigation);
  for (const id of headingIds) {
    if (!navigationIds.has(id)) {
      violations.push(`docs/architecture.md: ADR-${id} heading is missing from the ADR quick-nav`);
    }
  }
  for (const id of navigationIds) {
    if (!headingIds.has(id)) {
      violations.push(`docs/architecture.md: ADR-${id} quick-nav entry has no heading`);
    }
  }
  for (const id of new Set([...headings, ...navigation])) {
    if (Number(id) >= 11 && Number(id) <= 18) violations.push(`docs/architecture.md: ADR-${id} is a reserved never-used ID`);
  }
  for (const [label, ids] of [["heading", headings], ["quick-nav entry", navigation]] as const) {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) duplicates.add(id);
      seen.add(id);
    }
    for (const id of duplicates) {
      violations.push(`docs/architecture.md: duplicate ADR-${id} ${label}`);
    }
  }
  return violations;
}

export interface AdrReferenceCatalog {
  npmScripts: ReadonlySet<string>;
  eslintRules: ReadonlySet<string>;
  exists(path: string): boolean;
}

function loadAdrReferenceCatalog(repoRoot: string): AdrReferenceCatalog {
  const eslintSources = [readFileSync(resolve(repoRoot, "eslint.config.mjs"), "utf8")];
  const eslintRulesDir = resolve(repoRoot, "scripts/lib/eslint-rules");
  if (existsSync(eslintRulesDir) && statSync(eslintRulesDir).isDirectory()) {
    for (const entry of readdirSync(eslintRulesDir)) {
      if (entry.endsWith(".mjs")) {
        eslintSources.push(readFileSync(resolve(eslintRulesDir, entry), "utf8"));
      }
    }
  }
  const eslintRules = new Set(
    eslintSources.flatMap((source) => [...source.matchAll(/["'](pharos\/[\w-]+)["']/g)].map((match) => match[1])),
  );
  return {
    npmScripts: loadSkillReferenceCatalog(repoRoot).npmScripts,
    eslintRules,
    exists: (path) => {
      const full = resolve(repoRoot, path);
      return existsSync(full) && statSync(full).isFile();
    },
  };
}

/** true: verified; string: violation; null: not a checkable reference. */
function verifyEnforcementToken(token: string, catalog: AdrReferenceCatalog): true | string | null {
  const trimmed = token.trim();
  if (trimmed.startsWith("npm run ")) {
    const parts = trimmed.split(/\s+/);
    const script = parts[2] ?? "";
    const rest = parts.slice(3);
    const validArgs = rest.length === 0 || (rest[0] === "--" && rest.slice(1).every((arg) => !/[&|;]/.test(arg)));
    if (parts[0] !== "npm" || parts[1] !== "run" || !/^[\w:.-]+$/.test(script) || !validArgs) return `invalid npm run command "${trimmed}"`;
    return catalog.npmScripts.has(script) || `npm script ${script} does not exist`;
  }
  if (/^[a-z][\w-]*:[\w:.-]+$/.test(trimmed)) return catalog.npmScripts.has(trimmed) || `npm script ${trimmed} does not exist`;
  if (trimmed.startsWith("pharos/")) return catalog.eslintRules.has(trimmed) || `ESLint rule ${trimmed} is not configured`;
  const path = normalizeCandidate(trimmed);
  return path === null ? null : catalog.exists(path) || `${path} does not exist`;
}

const RECIPROCAL_RELATIONS: Readonly<Record<string, string>> = {
  supersedes: "superseded by", "superseded by": "supersedes",
  consolidates: "consolidated into", "consolidated into": "consolidates",
  falsifies: "falsified by", "falsified by": "falsifies",
  narrows: "narrowed by", "narrowed by": "narrows",
};
const hasRelativeMarkdownLink = (markdown: string) =>
  collectMarkdownReferences(markdown).links.some((target) => target.length > 0 && !isExternalTarget(target) && !target.startsWith("//"));
const RECIPROCAL_VERB_RE = /\b(?:supersedes|superseded by|consolidates|consolidated into|falsifies|falsified by|narrows|narrowed by)\b/i;

/** Charter metadata grammar: docs/process/agent-artifacts.md#architectural-decisions. */
export function collectAdrMetadataViolations(content: string, catalog: AdrReferenceCatalog): string[] {
  const violations: string[] = [];
  const { adrs } = parseArchitectureAdrDocument(content);
  const ids = new Set(adrs.map((adr) => adr.id));
  const edges = new Set<string>();
  for (const adr of adrs) {
    const report = (message: string) => violations.push(`docs/architecture.md:${adr.line}: ADR-${adr.id} ${message}`);
    if (adr.metadata === null) report("needs a metadata line immediately after its heading");
    const late = adr.body.find((entry) => !entry.fenced && /^\*\*(?:Status|Relations|Enforcement|Evidence|Acceptance|Approval):\*\*/.test(entry.text));
    if (late) report(`has a late metadata line ${late.line}`);
    const seen = new Set<string>();
    for (const { key, value } of adr.segments) {
      if (key === "Acceptance" || key === "Approval") report(`uses retired ${key}: metadata`);
      else if (!(ADR_METADATA_KEYS as readonly string[]).includes(key)) report(`has unknown metadata segment "${key || value}"`);
      if (/\*\*[A-Za-z]+:\*\*/.test(value)) report(`${key || "metadata"}: has an unsplit metadata segment (separate with " · ")`);
      if (seen.has(key)) report(`repeats ${key}:`);
      seen.add(key);
      if (!value) report(`has an empty ${key}:`);
      if ((key === "Status" || key === "Relations") && value.includes(`](#adr-${adr.id})`)) report(`links itself in ${key}:`);
    }
    const value = (key: string) => adr.segments.find((segment) => segment.key === key)?.value;
    const status = adr.status;
    if (status !== undefined && !adr.tombstone && !ADR_ACTIVE_STATUS_PREFIXES.some((prefix) => matchesAdrStatusPrefix(status, prefix))) {
      report(`has unknown Status "${status}"`);
    }
    const plainBody = adr.body.filter((entry) => !entry.fenced);
    if (adr.tombstone) {
      if (status !== undefined && (status.startsWith("Consolidated into ") || status.startsWith("Demoted to ")) && !hasRelativeMarkdownLink(status)) {
        report("Status: tombstone target needs a relative Markdown link");
      }
      const text = plainBody.map((entry) => entry.text).join("\n");
      if (!hasRelativeMarkdownLink(text)) report("tombstone needs a relative Markdown link");
      const words = text.replace(/\]\([^)]*\)/g, "]").split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
      if (words > 40) report(`tombstone has ${words} words (max 40)`);
    } else {
      if (!plainBody.some((entry) => /^ {0,3}- \S/.test(entry.text))) report("needs a decision bullet");
      const enforcement = value("Enforcement") ?? "";
      let verified = 0;
      for (const [, token = ""] of enforcement.matchAll(/`([^`]+)`/g)) {
        const result = verifyEnforcementToken(token, catalog);
        if (result === true) verified += 1;
        else if (result) report(`Enforcement: ${result}`);
      }
      if (verified === 0) report("needs an Enforcement: naming a verified npm script, pharos/* rule or repo path");
    }
    const relations = value("Relations");
    const clauses = (relations ?? "").split(";").map((entry) => entry.trim()).filter(Boolean);
    if (relations && clauses.length === 0) report("Relations: has no clauses");
    for (const clause of clauses) {
      if (/\)\s*[–—-]\s*\[|ADR-\d+\s*[–—]\s*\d/.test(clause)) report(`Relations: "${clause}" uses an ADR range`);
      const verb = clause.split("[", 1)[0]!.trim();
      const links = [...clause.matchAll(/\[([^\]]*)\]\(([^)]*)\)/g)];
      if (links.length === 0) report(`Relations: "${clause}" names no ADR link`);
      else if (!verb) report(`Relations: "${clause}" needs a leading relation verb`);
      const firstLinkEnd = links[0] ? (links[0].index ?? 0) + links[0][0].length : clause.length;
      const trailing = clause.slice(firstLinkEnd).replace(/\[[^\]]*\]\([^)]*\)|\([^)]*\)/g, " ");
      if (RECIPROCAL_VERB_RE.test(trailing)) report(`Relations: "${clause}" mixes multiple verbs (separate clauses with ";")`);
      const normVerb = verb.toLowerCase();
      for (const [, label, target = ""] of links) {
        const id = /^#adr-(\d+)$/.exec(target)?.[1];
        if (!id || label !== `ADR-${id}`) report(`Relations: [${label}](${target}) must be [ADR-N](#adr-n)`);
        else if (!ids.has(Number(id))) report(`Relations: ADR-${id} has no heading`);
        else if (RECIPROCAL_RELATIONS[normVerb]) edges.add(`${adr.id}|${normVerb}|${id}`);
      }
    }
  }
  for (const edge of edges) {
    const [from, verb = "", to] = edge.split("|");
    const reciprocal = RECIPROCAL_RELATIONS[verb];
    if (!edges.has(`${to}|${reciprocal}|${from}`)) {
      violations.push(`docs/architecture.md: ADR-${from} "${verb}" ADR-${to} lacks the reciprocal "${reciprocal}" ADR-${from}`);
    }
  }
  return violations;
}

export function collectNavigationBlockViolations(
  filePaths: readonly string[],
  repoRoot = process.cwd(),
): string[] {
  const violations: string[] = [];

  for (const filePath of filePaths) {
    const content = readFileSync(filePath, "utf8");
    const lines = splitLines(content);
    if (relative(repoRoot, filePath).replaceAll("\\", "/") === "docs/architecture.md") {
      violations.push(...collectAdrNavigationViolations(content));
      violations.push(...collectAdrMetadataViolations(content, loadAdrReferenceCatalog(repoRoot)));
    }
    if (!requiresDocNavigation(content)) continue;

    const hasTopNavigation = lines
      .slice(0, NAVIGATION_SCAN_LINES)
      .some((line) => line.startsWith("> **Agent navigation**"));
    if (!hasTopNavigation) {
      violations.push(
        `${relative(repoRoot, filePath)}: docs at or above 400 lines or 50 KB must include a top `
          + `\`> **Agent navigation**\` block (docs/README.md#documentation-rules)`,
      );
    }
  }

  return violations;
}

export function collectLinkViolations(filePaths: readonly string[], repoRoot: string): string[] {
  const errors: string[] = [];
  const anchorCache = new Map<string, Set<string>>();

  for (const filePath of filePaths) {
    const content = readFileSync(filePath, "utf8");

    for (const target of collectMarkdownReferences(content).links) {
      if (!target) continue;
      const publicDocLink = /^https:\/\/pharos\.watch\/docs\/([^/?#]+)/.exec(target);
      if (!publicDocLink && isExternalTarget(target)) continue;

      const publicDoc = publicDocLink ? PUBLIC_DOC_BY_SLUG.get(publicDocLink[1]) : undefined;
      if (publicDocLink && !publicDoc) {
        errors.push(`${relative(repoRoot, filePath)} -> ${target}: unknown public documentation slug "${publicDocLink[1]}"`);
        continue;
      }

      const resolvedTarget = publicDoc
        ? {
          filePath: resolve(repoRoot, "docs", publicDoc.source),
          fragment: target.split("#", 2)[1]?.trim() || null,
        }
        : resolveDocTarget(filePath, target, repoRoot);
      const repoRelative = relative(repoRoot, resolvedTarget.filePath).replaceAll("\\", "/");
      if (repoRelative === ".." || repoRelative.startsWith("../") || isAbsolute(repoRelative)) {
        errors.push(`${relative(repoRoot, filePath)} -> ${target}: absolute path is outside the repo`);
        continue;
      }
      if (!existsSync(resolvedTarget.filePath) || !statSync(resolvedTarget.filePath).isFile()) {
        errors.push(`${relative(repoRoot, filePath)} -> ${target}: target file does not exist`);
        continue;
      }

      if (!resolvedTarget.fragment) continue;

      const anchorCacheKey = publicDoc ? `public:${resolvedTarget.filePath}` : resolvedTarget.filePath;
      if (!anchorCache.has(anchorCacheKey)) {
        const markdown = readFileSync(resolvedTarget.filePath, "utf8");
        const renderedMarkdown = publicDoc ? preparePublicDocMarkdown(markdown, { stripTitle: true }) : markdown;
        anchorCache.set(anchorCacheKey, collectMarkdownReferences(renderedMarkdown).anchors);
      }

      const anchors = anchorCache.get(anchorCacheKey);
      if (!anchors || !anchors.has(resolvedTarget.fragment)) {
        errors.push(
          `${relative(repoRoot, filePath)} -> ${target}: missing heading anchor "#${resolvedTarget.fragment}" in ${relative(repoRoot, resolvedTarget.filePath)}`,
        );
      }
    }
  }

  return errors;
}

// Preserve line numbers and require a closing fence of the same kind and at least the
// opening length. A triple-backtick example inside a longer fence does not end it.
function proseLines(content: string): string[] {
  let fence = "";
  return splitLines(content).map((line) => {
    let text = line;
    while (/^ {0,3}>/.test(text)) text = text.replace(/^ {0,3}> ?/, "");
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(text)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = "";
      return "";
    }
    const open = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(text);
    if (!open) return line;
    fence = open[1] ?? open[2];
    return "";
  });
}

const publicSources = new Set(PUBLIC_DOCS.map(({ source }) => source));

function policyFindings(file: string, content: string, sources: Set<string>): string[] {
  const findings: string[] = [];
  if (!/(?:^|\/)(?:changelogs?|appendices)\//i.test(file) && !/(?:\/|-)(?:changelog|appendix)\.md$/i.test(file)) {
    for (const line of proseLines(content)) {
      if (/^ {0,3}#{2,4}\s.*\bv\d+\.\d+/i.test(line) || /\bsince\s+v\d+\.\d+/i.test(line)) findings.push(`R1: ${line.trim()}`);
    }
  }
  if (!sources.has(file.slice("docs/".length))) return findings;

  // Inspect the authored source before preparePublicDocMarkdown can remove private links.
  for (const href of collectMarkdownReferences(content).links) {
    if (href.startsWith("#") || isExternalTarget(href)) continue;
    if (!sources.has(href.split("#")[0].replace(/^\.\//, ""))) findings.push(`R4 private link: ${href}`);
  }
  for (const line of splitLines(content)) {
    const text = line.replace(/https?:\/\/[^\s)`<>\]]+/gi, (url) => {
      const path = /^https?:\/\/github\.com\/TokenBrice\/pharos-watch\/blob\/[^/]+\/([^?#]+)/i.exec(url)?.[1];
      if (path && !(path.startsWith("docs/") && sources.has(path.slice(5)))) findings.push(`R4 GitHub blob: ${url}`);
      return " ";
    });
    const prose = text.replace(/\]\([^)]+\)/g, "]").replaceAll("../", " ").replaceAll("./", " ");
    for (const [path] of prose.matchAll(/(?<![\w/-])(?:worker|scripts|src|functions|shared|\.github)\/[\w./@*-]+/g)) {
      findings.push(`R4 internal path: ${path.replace(/\.$/, "")}`);
    }
  }
  return findings;
}

// A multiset per file prevents a new leak replacing an unrelated old one at equal count.
// The base manifest matters when a formerly private document becomes public.
export function collectPolicyViolations(file: string, content: string, before = "", baseSources = publicSources): string[] {
  const previous = policyFindings(file, before, baseSources);
  const errors: string[] = [];
  for (const finding of policyFindings(file, content, publicSources)) {
    const index = previous.indexOf(finding);
    if (index >= 0) previous.splice(index, 1);
    else errors.push(`${file}: ${finding}`);
  }
  return errors;
}

function checkDocChanges(files: string[], repoRoot: string, base: string): string[] {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" });
  const tree = git("rev-parse", "--verify", "--end-of-options", `${base}^{tree}`).trim();
  const manifest = "shared/lib/public-doc-manifest.json";
  const tracked = new Set(git("ls-tree", "-rz", "--name-only", tree, "--", "docs", manifest).split("\0"));
  const previous = (file: string) => tracked.has(file) ? git("show", `${tree}:${file}`) : "";
  const baseSources = new Set<string>(JSON.parse(previous(manifest) || "[]"));
  const changed = new Set(git("diff", "--no-renames", "--name-only", "-z", tree, "--", "docs").split("\0"));
  const manifestChanged = PUBLIC_DOCS.some(({ source }) => !baseSources.has(source)) || baseSources.size !== publicSources.size;
  return files.flatMap((path) => {
    const file = relative(repoRoot, path).replaceAll("\\", "/");
    if (!file.startsWith("docs/")) return [];
    if (tracked.has(file) && !changed.has(file) && !(manifestChanged && publicSources.has(file.slice(5)))) return [];
    return collectPolicyViolations(file, readFileSync(path, "utf8"), previous(file), baseSources);
  });
}

export function collectSourcePathViolations(filePaths: readonly string[], repoRoot: string): string[] {
  const errors: string[] = [];
  for (const filePath of filePaths) {
    const content = readFileSync(filePath, "utf8");
    for (const span of iterInlineCodeSpans(proseLines(content).join("\n"))) {
      for (const rawToken of span.value.split(/\s+/)) {
        const historical = parseHistoricalCandidate(rawToken);
        if (historical) {
          const result = spawnSync("git", ["cat-file", "-e", `${historical.revision}:${historical.path}`], {
            cwd: repoRoot,
            stdio: "ignore",
          });
          if (result.status !== 0) {
            errors.push(`${relative(repoRoot, filePath)}:${span.line}: ${historical.revision}:${historical.path} does not exist`);
          }
          continue;
        }
        const candidate = normalizeCandidate(rawToken);
        if (!candidate) continue;
        const resolved = resolve(repoRoot, candidate);
        const repoRelative = relative(repoRoot, resolved);
        if (repoRelative === ".." || repoRelative.startsWith("../") || isAbsolute(repoRelative)) {
          errors.push(`${relative(repoRoot, filePath)}:${span.line}: ${candidate} resolves outside the repo`);
          continue;
        }
        if (!existsSync(resolved) || (!statSync(resolved).isFile() && !statSync(resolved).isDirectory())) {
          errors.push(`${relative(repoRoot, filePath)}:${span.line}: ${candidate} does not exist`);
        }
      }
    }
  }
  return errors;
}

export interface SkillReferenceCatalog {
  npmScripts: ReadonlySet<string>;
  /** Accepted only on a line that names the `worker` workspace. */
  workerScripts: ReadonlySet<string>;
  artifactIds: ReadonlySet<string>;
}

function loadSkillReferenceCatalog(repoRoot: string): SkillReferenceCatalog {
  const scriptsOf = (packagePath: string) => new Set(Object.keys(
    (JSON.parse(readFileSync(resolve(repoRoot, packagePath), "utf8")) as { scripts?: Record<string, string> }).scripts ?? {},
  ));
  return {
    npmScripts: scriptsOf("package.json"),
    workerScripts: scriptsOf("worker/package.json"),
    artifactIds: new Set(GENERATED_ARTIFACT_REGISTRY.map((artifact) => artifact.id)),
  };
}

/** Blank comments while keeping string literals, so commented-out code is not a home. */
function stripComments(source: string): string {
  return source.replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (_match: string, literal: string | undefined) => literal ?? " ");
}

// Matched after runs of spaces and tabs collapse to one space, so each optional
// keyword group holds a literal space rather than a nested quantifier.
const DECLARED_NAME = /(?:^|[;{}\n]) ?(?:export )?(?:default )?(?:declare )?(?:abstract )?(?:async )?(?:function ?\*? ?|class |interface |type |(?:const )?enum |(?:const|let|var) )([\w$]+)/g;
const DESTRUCTURED_NAMES = /(?:^|[;{}\n]) ?(?:export )?(?:const|let|var) ?\{([^}]*)\}/g;
const JSON_KEY = /"((?:\\.|[^"\\\n])*)"\s*:/g;

/**
 * A cited symbol's home declares it: a top-level or exported function, class,
 * variable, interface, type alias or enum (or a key of a cited JSON file).
 * A name that only reaches the file through an import, a re-export, a usage or
 * a comment is not its home.
 */
export function declaresSymbol(source: string, symbol: string, path = ""): boolean {
  if (path.endsWith(".json")) return [...source.matchAll(JSON_KEY)].some((match) => match[1] === symbol);
  const code = stripComments(source).replace(/[ \t\r]+/g, " ");
  if ([...code.matchAll(DECLARED_NAME)].some((match) => match[1] === symbol)) return true;
  // `export const { a, b: symbol = fallback, ...rest } = …` destructuring declarations.
  return [...code.matchAll(DESTRUCTURED_NAMES)].some((match) => match[1].split(",").some((entry) =>
    entry.split("=")[0].split(":").at(-1)?.replace("...", "").trim() === symbol));
}

/**
 * Skill bodies are procedures agents execute, so a renamed script, artifact id
 * or moved symbol sends a run down a dead path. Cite a symbol as
 * `` `SYMBOL` in `repo/path.ts` `` to have its home checked.
 */
export function collectSkillReferenceViolations(
  filePaths: readonly string[],
  repoRoot: string,
  catalog: SkillReferenceCatalog = loadSkillReferenceCatalog(repoRoot),
): string[] {
  const errors: string[] = [];
  for (const filePath of filePaths) {
    const label = relative(repoRoot, filePath);
    for (const [index, line] of splitLines(readFileSync(filePath, "utf8")).entries()) {
      const where = `${label}:${index + 1}`;
      for (const [, rawName = ""] of line.matchAll(/\bnpm run ([A-Za-z0-9][\w:.-]*)/g)) {
        const name = rawName.replace(/[.:]+$/, "");
        if (!catalog.npmScripts.has(name) && !(catalog.workerScripts.has(name) && /\bworker\b/.test(line))) {
          errors.push(`${where}: npm run ${name} is not a package script`);
        }
      }
      if (line.includes("generated")) {
        for (const [, ids = ""] of line.matchAll(/--only(?:=|\s+)([a-z0-9,-]+)/g)) {
          for (const id of ids.split(",").filter(Boolean)) {
            if (!catalog.artifactIds.has(id)) errors.push(`${where}: --only=${id} is not a generated artifact id`);
          }
        }
      }
      for (const [, symbol = "", rawPath = ""] of line.matchAll(/`([A-Za-z_$][\w$]*)(?:\(\))?` (?:in|from) `([^`\s]+)`/g)) {
        const candidate = normalizeCandidate(rawPath);
        if (!candidate || !/\.(?:ts|tsx|mts|mjs|json)$/.test(candidate)) continue;
        const sourcePath = resolve(repoRoot, candidate);
        if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) continue;
        if (!declaresSymbol(readFileSync(sourcePath, "utf8"), symbol, candidate)) {
          errors.push(`${where}: ${symbol} is not declared in ${candidate}`);
        }
      }
    }
  }
  return errors;
}

export function main(
  repoRoot = process.cwd(),
  { skillsOnly = false, base = process.env.PR_BASE_SHA || process.env.GITHUB_BASE_SHA || "HEAD" }: { skillsOnly?: boolean; base?: string } = {},
): number {
  const verifiedDocFiles = skillsOnly ? [] : getVerifiedDocFiles(repoRoot);
  const skillsRoot = resolve(repoRoot, ".agents/skills");
  const skillFiles = existsSync(skillsRoot) ? collectMarkdownFiles(skillsRoot) : [];
  const errors = [
    ...(skillsOnly ? [] : checkDocChanges(verifiedDocFiles, repoRoot, base)),
    ...collectLinkViolations([...verifiedDocFiles, ...skillFiles], repoRoot),
    ...collectNavigationBlockViolations(verifiedDocFiles, repoRoot),
    ...collectSourcePathViolations([...verifiedDocFiles, ...skillFiles], repoRoot),
    ...collectSkillReferenceViolations(skillFiles, repoRoot),
  ];

  return reportViolations({
    label: skillsOnly ? "Agent skill references" : "Verified documentation links",
    heading: skillsOnly ? "Agent skill reference check failed" : "Verified documentation link check failed",
    violations: errors,
    scannedCount: verifiedDocFiles.length + skillFiles.length,
  });
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: { "skills-only": { type: "boolean" }, base: { type: "string" }, "audit-public": { type: "boolean" } },
    conflicts: [["skills-only", "base", "audit-public"]],
  });
  if (writeCliHelpIfRequested({ help: values.help === true }, USAGE)) return;
  if (values["audit-public"]) {
    const violations = PUBLIC_DOCS.flatMap(({ source }) => {
      const file = `docs/${source}`;
      return collectPolicyViolations(file, readFileSync(file, "utf8")).filter((error) => error.startsWith(`${file}: R4`));
    });
    process.exitCode = reportViolations({ label: "Raw public documentation", violations, scannedCount: PUBLIC_DOCS.length });
    return;
  }
  process.exitCode = main(process.cwd(), {
    skillsOnly: values["skills-only"] === true, base: typeof values.base === "string" ? values.base : undefined,
  });
}, { label: "check-verified-doc-links", usage: USAGE });
