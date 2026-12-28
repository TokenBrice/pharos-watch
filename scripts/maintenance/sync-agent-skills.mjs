#!/usr/bin/env node

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";

const CANONICAL_SKILLS_PATH = ".agents/skills";
const CLAUDE_SKILLS_PATH = ".claude/skills";
const CODEX_SKILLS_PATH = ".codex/skills";

/** Agent Skills frontmatter keys Pharos accepts; `metadata` is an optional string map. */
export const SKILL_FRONTMATTER_KEYS = Object.freeze(["name", "description", "metadata"]);
export const SKILL_DESCRIPTION_MAX_CHARS = 220;
/** Advisory size guidelines: one body, and the folder minus `scripts/`. */
export const SKILL_BODY_MAX_BYTES = 10 * 1024;
export const SKILL_FOLDER_MAX_BYTES = 25 * 1024;
/** Advisory folder-size allowances for larger skills. */
export const SKILL_FOLDER_BYTE_ALLOWANCES = Object.freeze({
  "stablecoin-pulse-report": 28 * 1024,
});
/** @param {string} name */
const isKebabCase = (name) => /^[a-z0-9-]+$/.test(name) && !/^-|-$|--/.test(name);
// "<action and scope>. Use … Not for …": the trigger precedes the exclusion.
const DESCRIPTION_USE_PATTERN = /(?:^|[.;]\s+)Use\b/;
const DESCRIPTION_NOT_FOR_PATTERN = /(?:^|[.;]\s+)Not for\b/;

const USAGE = `Usage: node scripts/maintenance/sync-agent-skills.mjs [--check|--write] [--json]

Options:
  --check       Validate the canonical skill tree and Claude facade (default)
  --write       Create or repair Claude facade symlinks, prune removed skills
                and orphan companion symlinks
  --json        Print the result, with harness-neutral skill ids, as JSON
  -h, --help    Show this help`;

/** @param {string} path */
function readStats(path) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/**
 * @param {string} path
 * @returns {{ path: string, name: string, isDirectory: boolean, isSymlink: boolean }[] | null}
 */
function readDirectoryEntries(path) {
  const stats = readStats(path);
  if (!stats?.isDirectory()) return null;

  return readdirSync(path)
    .map((name) => {
      const entryPath = join(path, name);
      const entryStats = readStats(entryPath);
      return {
        path: entryPath,
        name,
        isDirectory: entryStats?.isDirectory() === true,
        isSymlink: entryStats?.isSymbolicLink() === true,
      };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
}

/** @param {string} root @param {string} path */
function displayPath(root, path) {
  return relative(root, path) || ".";
}

/** @param {string} parent @param {string} child */
function isInside(parent, child) {
  const childRelativePath = relative(parent, child);
  return (
    childRelativePath.length > 0
    && childRelativePath !== ".."
    && !childRelativePath.startsWith(`..${sep}`)
    && !isAbsolute(childRelativePath)
  );
}

/** @param {string} path */
function realPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** @param {string} rootDir @param {string} skillPath @param {string[]} violations */
function checkCanonicalSymlinks(rootDir, skillPath, violations) {
  const rootRealPath = realPath(rootDir);
  for (const entry of readDirectoryEntries(skillPath) ?? []) {
    if (entry.isSymlink) {
      const target = realPath(entry.path);
      if (!target) {
        violations.push(`${displayPath(rootDir, entry.path)} is a broken symlink`);
      } else if (!rootRealPath || (target !== rootRealPath && !isInside(rootRealPath, target))) {
        violations.push(`${displayPath(rootDir, entry.path)} resolves outside repository`);
      }
    } else if (entry.isDirectory) {
      checkCanonicalSymlinks(rootDir, entry.path, violations);
    }
  }
}

/** @param {string} facadePath @param {string} canonicalPath */
function expectedSymlinkTarget(facadePath, canonicalPath) {
  return relative(dirname(facadePath), canonicalPath).split(sep).join("/");
}

/** @param {string} rootDir @param {string[]} violations */
function checkCodexSkillsLink(rootDir, violations) {
  const codexSkillsPath = join(rootDir, CODEX_SKILLS_PATH);
  const stats = readStats(codexSkillsPath);
  if (!stats) {
    violations.push(`${CODEX_SKILLS_PATH} must be a symlink to ../.agents/skills`);
    return;
  }
  if (!stats.isSymbolicLink()) {
    violations.push(`${CODEX_SKILLS_PATH} is not a symlink; expected ../.agents/skills`);
    return;
  }

  let target;
  try {
    target = readlinkSync(codexSkillsPath);
  } catch {
    violations.push(`${CODEX_SKILLS_PATH} symlink target cannot be read`);
    return;
  }
  if (target !== "../.agents/skills") {
    violations.push(`${CODEX_SKILLS_PATH} points to ${target}; expected ../.agents/skills`);
  }

  const resolvedTarget = realPath(codexSkillsPath);
  const canonicalPath = join(rootDir, CANONICAL_SKILLS_PATH);
  const canonicalRealPath = existsSync(canonicalPath) ? realPath(canonicalPath) : null;
  if (!resolvedTarget) {
    violations.push(`${CODEX_SKILLS_PATH} is a broken symlink`);
  } else if (canonicalRealPath && resolvedTarget !== canonicalRealPath) {
    violations.push(`${CODEX_SKILLS_PATH} does not resolve to ${CANONICAL_SKILLS_PATH}`);
  }
}

/**
 * Validate one skill's frontmatter. Messages name the harness-neutral skill id,
 * not a harness directory.
 *
 * @param {string} skillPath
 * @param {string} skillName
 * @param {string[]} violations
 * @returns {string | null} the description when it is a string
 */
function checkFrontmatter(skillPath, skillName, violations) {
  const report = (message) => violations.push(`skill ${skillName}: ${message}`);
  let source;
  try {
    source = readFileSync(join(skillPath, "SKILL.md"), "utf8");
  } catch {
    report("SKILL.md cannot be read");
    return null;
  }

  const lines = source.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") {
    report("SKILL.md has no YAML frontmatter opening delimiter");
    return null;
  }

  const closingIndex = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (closingIndex < 0) {
    report("SKILL.md has no YAML frontmatter closing delimiter");
    return null;
  }

  let frontmatter;
  try {
    frontmatter = parseYaml(lines.slice(1, closingIndex).join("\n"));
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message.split("\n", 1)[0]}` : "";
    report(`YAML frontmatter does not parse${detail}`);
    return null;
  }

  if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) {
    report("YAML frontmatter must be a mapping");
    return null;
  }

  for (const key of Object.keys(frontmatter)) {
    if (!SKILL_FRONTMATTER_KEYS.includes(key)) {
      report(`frontmatter key ${JSON.stringify(key)} is not allowed (allowed: ${SKILL_FRONTMATTER_KEYS.join(", ")})`);
    }
  }

  const { name, description, metadata } = frontmatter;
  if (typeof name !== "string" || name.trim().length === 0) {
    report("frontmatter requires a non-empty name");
  } else if (name !== skillName) {
    report(`frontmatter name ${JSON.stringify(name)} does not match directory ${skillName}`);
  }
  if (!isKebabCase(skillName)) {
    report("directory name must be lowercase kebab-case");
  }

  if (typeof description !== "string" || description.trim().length === 0) {
    report("frontmatter requires a non-empty description");
  } else {
    if (description.length > SKILL_DESCRIPTION_MAX_CHARS) {
      report(`description is ${description.length} characters (max ${SKILL_DESCRIPTION_MAX_CHARS})`);
    }
    if (/[\r\n]/.test(description) || description !== description.trim()) {
      report("description must be a single trimmed line");
    }
    const useMatch = DESCRIPTION_USE_PATTERN.exec(description);
    const notForMatch = DESCRIPTION_NOT_FOR_PATTERN.exec(description);
    if (!useMatch || !notForMatch || notForMatch.index < useMatch.index) {
      report("description must state the action, then \"Use …\" triggers, then \"Not for …\" exclusions");
    }
  }

  if (metadata !== undefined && (
    !metadata || typeof metadata !== "object" || Array.isArray(metadata)
    || Object.values(metadata).some((value) => typeof value !== "string")
  )) {
    report("frontmatter metadata must be a mapping of string values");
  }

  return typeof description === "string" ? description : null;
}

/**
 * Sum regular-file bytes below a skill directory, skipping its top-level
 * `scripts/` (executable helpers are code, not agent context) and symlinks.
 *
 * @param {string} skillPath
 * @returns {number}
 */
function skillFolderBytes(skillPath) {
  let total = 0;
  /** @param {string} directory @param {boolean} top */
  const visit = (directory, top) => {
    for (const entry of readDirectoryEntries(directory) ?? []) {
      if (entry.isSymlink) continue;
      if (entry.isDirectory) {
        if (!(top && entry.name === "scripts")) visit(entry.path, false);
        continue;
      }
      total += readStats(entry.path)?.size ?? 0;
    }
  };
  visit(skillPath, true);
  return total;
}

/**
 * @param {string} skillPath
 * @param {string} skillName
 * @param {string[]} warnings
 * @returns {{ body: number, folder: number }}
 */
function checkSkillSize(skillPath, skillName, warnings) {
  const body = readStats(join(skillPath, "SKILL.md"))?.size ?? 0;
  const folder = skillFolderBytes(skillPath);
  const folderLimit = SKILL_FOLDER_BYTE_ALLOWANCES[skillName] ?? SKILL_FOLDER_MAX_BYTES;
  if (body > SKILL_BODY_MAX_BYTES) {
    warnings.push(`skill ${skillName}: SKILL.md is ${body} bytes (advisory limit ${SKILL_BODY_MAX_BYTES}); consider moving branch detail to references/`);
  }
  if (folder > folderLimit) {
    warnings.push(`skill ${skillName}: folder is ${folder} bytes excluding scripts/ (advisory limit ${folderLimit})`);
  }
  return { body, folder };
}

/**
 * @param {string} rootDir
 * @param {string} skillName
 * @param {{ path: string, name: string, isDirectory: boolean, isSymlink: boolean }[]} canonicalEntries
 * @param {{ path: string, name: string, isDirectory: boolean, isSymlink: boolean }[]} facadeEntries
 * @param {string[]} violations
 */
function checkFacadeSkill(
  rootDir,
  skillName,
  canonicalEntries,
  facadeEntries,
  violations,
) {
  const canonicalSkillPath = join(rootDir, CANONICAL_SKILLS_PATH, skillName);
  const facadeSkillPath = join(rootDir, CLAUDE_SKILLS_PATH, skillName);
  const canonicalByName = new Map(canonicalEntries.map((entry) => [entry.name, entry]));

  for (const canonicalEntry of canonicalEntries) {
    if (!facadeEntries.some((entry) => entry.name === canonicalEntry.name)) {
      violations.push(
        `missing facade symlink ${displayPath(rootDir, join(facadeSkillPath, canonicalEntry.name))}`,
      );
    }
  }

  let canonicalRealPath = null;
  try {
    canonicalRealPath = realpathSync(canonicalSkillPath);
  } catch {
    // The containing skill directory was already reported as unavailable.
  }

  for (const facadeEntry of facadeEntries) {
    const facadeEntryPath = facadeEntry.path;
    const canonicalEntry = canonicalByName.get(facadeEntry.name);
    if (!canonicalEntry) {
      violations.push(`unexpected facade entry ${displayPath(rootDir, facadeEntryPath)}`);
    }

    if (!facadeEntry.isSymlink) {
      violations.push(
        facadeEntry.name === "SKILL.md"
          ? `${displayPath(rootDir, facadeEntryPath)} is a physical SKILL.md; it must be a symlink`
          : `${displayPath(rootDir, facadeEntryPath)} must be a symlink`,
      );
      continue;
    }

    let rawTarget;
    try {
      rawTarget = readlinkSync(facadeEntryPath);
    } catch {
      violations.push(`${displayPath(rootDir, facadeEntryPath)} symlink target cannot be read`);
      continue;
    }
    if (isAbsolute(rawTarget)) {
      violations.push(`${displayPath(rootDir, facadeEntryPath)} must use a relative symlink target`);
    }

    const resolvedTarget = realPath(facadeEntryPath);
    if (!resolvedTarget) {
      violations.push(`${displayPath(rootDir, facadeEntryPath)} is a broken symlink`);
      continue;
    }
    if (!canonicalRealPath || !isInside(canonicalRealPath, resolvedTarget)) {
      violations.push(
        `${displayPath(rootDir, facadeEntryPath)} resolves outside canonical skill directory`,
      );
      continue;
    }

    if (canonicalEntry) {
      let expectedRealPath = null;
      try {
        expectedRealPath = realpathSync(canonicalEntry.path);
      } catch {
        // The canonical entry was already reported as unavailable.
      }
      if (expectedRealPath && resolvedTarget !== expectedRealPath) {
        violations.push(
          `${displayPath(rootDir, facadeEntryPath)} points to ${displayPath(rootDir, resolvedTarget)}; expected ${displayPath(rootDir, canonicalEntry.path)}`,
        );
      }
    }
  }
}

/**
 * @typedef {{ id: string, description: string | null, bytes: { body: number, folder: number } }} SkillSummary
 */

/**
 * Inspect the repository-local skill layout without changing it.
 *
 * @param {string} [rootDir]
 * @returns {{ violations: string[], warnings: string[], canonicalSkills: string[], facadeSkills: string[], skills: SkillSummary[] }}
 */
export function inspectAgentSkills(rootDir = process.cwd()) {
  const resolvedRoot = resolve(rootDir);
  const canonicalRoot = join(resolvedRoot, CANONICAL_SKILLS_PATH);
  const facadeRoot = join(resolvedRoot, CLAUDE_SKILLS_PATH);
  const violations = [];
  const warnings = [];

  const canonicalRootEntries = readDirectoryEntries(canonicalRoot);
  if (!canonicalRootEntries) {
    violations.push(`${CANONICAL_SKILLS_PATH} must be an existing directory`);
  }
  const facadeRootEntries = readDirectoryEntries(facadeRoot);
  if (!facadeRootEntries) {
    violations.push(`${CLAUDE_SKILLS_PATH} must be an existing directory`);
  }

  checkCodexSkillsLink(resolvedRoot, violations);

  const canonicalSkillEntries = new Map(
    (canonicalRootEntries ?? [])
      .filter((entry) => entry.isDirectory)
      .map((entry) => [entry.name, entry]),
  );
  const facadeSkillEntries = new Map(
    (facadeRootEntries ?? [])
      .filter((entry) => entry.isDirectory)
      .map((entry) => [entry.name, entry]),
  );

  for (const entry of canonicalRootEntries ?? []) {
    if (!entry.isDirectory) {
      violations.push(`${displayPath(resolvedRoot, entry.path)} must be a skill directory`);
    }
  }
  for (const entry of facadeRootEntries ?? []) {
    if (!entry.isDirectory) {
      violations.push(`${displayPath(resolvedRoot, entry.path)} must be a skill directory`);
    }
  }

  for (const skillName of [...canonicalSkillEntries.keys()].sort()) {
    if (!facadeSkillEntries.has(skillName)) {
      violations.push(`missing facade skill directory ${displayPath(resolvedRoot, join(facadeRoot, skillName))}`);
    }
  }
  for (const skillName of [...facadeSkillEntries.keys()].sort()) {
    if (!canonicalSkillEntries.has(skillName)) {
      violations.push(`unexpected facade skill directory ${displayPath(resolvedRoot, join(facadeRoot, skillName))}`);
    }
  }

  /** @type {SkillSummary[]} */
  const skills = [];
  for (const skillName of [...canonicalSkillEntries.keys()].sort()) {
    const canonicalSkillPath = canonicalSkillEntries.get(skillName).path;
    checkCanonicalSymlinks(resolvedRoot, canonicalSkillPath, violations);
    const description = checkFrontmatter(canonicalSkillPath, skillName, violations);
    const bytes = checkSkillSize(canonicalSkillPath, skillName, warnings);
    skills.push({ id: skillName, description, bytes });

    const facadeSkillEntry = facadeSkillEntries.get(skillName);
    if (!facadeSkillEntry) continue;
    const facadeEntries = readDirectoryEntries(facadeSkillEntry.path);
    if (!facadeEntries) {
      violations.push(`${displayPath(resolvedRoot, facadeSkillEntry.path)} must be a directory`);
      continue;
    }
    const canonicalEntries = readDirectoryEntries(canonicalSkillPath) ?? [];
    checkFacadeSkill(
      resolvedRoot,
      skillName,
      canonicalEntries,
      facadeEntries,
      violations,
    );
  }

  return {
    violations: [...new Set(violations)],
    warnings: [...new Set(warnings)],
    canonicalSkills: [...canonicalSkillEntries.keys()].sort(),
    facadeSkills: [...facadeSkillEntries.keys()].sort(),
    skills,
  };
}

/** @param {string} rootDir */
function repairFacade(rootDir) {
  const resolvedRoot = resolve(rootDir);
  const canonicalRoot = join(resolvedRoot, CANONICAL_SKILLS_PATH);
  const facadeRoot = join(resolvedRoot, CLAUDE_SKILLS_PATH);
  const changes = [];
  const canonicalRootEntries = readDirectoryEntries(canonicalRoot);
  if (!canonicalRootEntries) return changes;

  const canonicalSkillEntries = canonicalRootEntries.filter((entry) => entry.isDirectory);
  const codexSkillsPath = join(resolvedRoot, CODEX_SKILLS_PATH);
  const codexStats = readStats(codexSkillsPath);
  if (!codexStats) {
    mkdirSync(dirname(codexSkillsPath), { recursive: true });
    symlinkSync("../.agents/skills", codexSkillsPath);
    changes.push(`created symlink ${CODEX_SKILLS_PATH} -> ../.agents/skills`);
  } else if (codexStats.isSymbolicLink()) {
    let target = null;
    try {
      target = readlinkSync(codexSkillsPath);
    } catch {
      target = null;
    }
    if (target !== "../.agents/skills") {
      unlinkSync(codexSkillsPath);
      symlinkSync("../.agents/skills", codexSkillsPath);
      changes.push(`repaired symlink ${CODEX_SKILLS_PATH} -> ../.agents/skills`);
    }
  }
  const facadeRootStats = readStats(facadeRoot);
  if (!facadeRootStats) {
    mkdirSync(facadeRoot, { recursive: true });
    changes.push(`created directory ${displayPath(resolvedRoot, facadeRoot)}`);
  } else if (!facadeRootStats.isDirectory()) {
    return changes;
  }

  const canonicalNames = new Set(canonicalRootEntries.map((entry) => entry.name));
  for (const facadeSkillEntry of readDirectoryEntries(facadeRoot) ?? []) {
    if (!facadeSkillEntry.isDirectory || canonicalNames.has(facadeSkillEntry.name)) continue;
    const facadeEntries = readDirectoryEntries(facadeSkillEntry.path) ?? [];
    const canonicalSkillPath = join(canonicalRoot, facadeSkillEntry.name);
    if (facadeEntries.length === 0 || !facadeEntries.every((entry) => (
      entry.isSymlink
      && readlinkSync(entry.path) === expectedSymlinkTarget(entry.path, join(canonicalSkillPath, entry.name))
    ))) continue;

    for (const entry of facadeEntries) {
      unlinkSync(entry.path);
      changes.push(`removed symlink ${displayPath(resolvedRoot, entry.path)}`);
    }
    rmdirSync(facadeSkillEntry.path);
    changes.push(`removed directory ${displayPath(resolvedRoot, facadeSkillEntry.path)}`);
  }

  for (const skillEntry of canonicalSkillEntries) {
    const skillName = skillEntry.name;
    const canonicalSkillPath = skillEntry.path;
    const facadeSkillPath = join(facadeRoot, skillName);
    const facadeSkillStats = readStats(facadeSkillPath);
    if (!facadeSkillStats) {
      mkdirSync(facadeSkillPath, { recursive: true });
      changes.push(`created directory ${displayPath(resolvedRoot, facadeSkillPath)}`);
    } else if (!facadeSkillStats.isDirectory()) {
      continue;
    }

    const canonicalEntries = readDirectoryEntries(canonicalSkillPath) ?? [];
    const canonicalEntryNames = new Set(canonicalEntries.map((entry) => entry.name));
    // A companion moved or deleted in the canonical tree leaves its managed
    // facade symlink dangling; prune only exact managed symlinks.
    for (const facadeEntry of readDirectoryEntries(facadeSkillPath) ?? []) {
      if (!facadeEntry.isSymlink || canonicalEntryNames.has(facadeEntry.name)) continue;
      let currentTarget;
      try {
        currentTarget = readlinkSync(facadeEntry.path);
      } catch {
        continue;
      }
      if (currentTarget !== expectedSymlinkTarget(facadeEntry.path, join(canonicalSkillPath, facadeEntry.name))) continue;
      unlinkSync(facadeEntry.path);
      changes.push(`removed orphan symlink ${displayPath(resolvedRoot, facadeEntry.path)}`);
    }

    for (const canonicalEntry of canonicalEntries) {
      const facadeEntryPath = join(facadeSkillPath, canonicalEntry.name);
      const facadeEntryStats = readStats(facadeEntryPath);
      if (!facadeEntryStats) {
        const target = expectedSymlinkTarget(facadeEntryPath, canonicalEntry.path);
        symlinkSync(target, facadeEntryPath);
        changes.push(`created symlink ${displayPath(resolvedRoot, facadeEntryPath)} -> ${target}`);
        continue;
      }
      if (!facadeEntryStats.isSymbolicLink()) continue;

      const expectedTarget = expectedSymlinkTarget(facadeEntryPath, canonicalEntry.path);
      let currentTarget;
      try {
        currentTarget = readlinkSync(facadeEntryPath);
      } catch {
        currentTarget = null;
      }
      if (currentTarget !== expectedTarget) {
        unlinkSync(facadeEntryPath);
        symlinkSync(expectedTarget, facadeEntryPath);
        changes.push(
          `repaired symlink ${displayPath(resolvedRoot, facadeEntryPath)} -> ${expectedTarget}`,
        );
      }
    }
  }

  return changes;
}

/**
 * Check the skill facade, optionally repairing only its directories and symlinks.
 *
 * @param {{ rootDir?: string, write?: boolean }} [options]
 * @returns {{ status: number, changes: string[], violations: string[], warnings: string[], canonicalSkills: string[], facadeSkills: string[], skills: SkillSummary[] }}
 */
export function syncAgentSkills({ rootDir = process.cwd(), write = false } = {}) {
  const changes = write ? repairFacade(rootDir) : [];
  const inspection = inspectAgentSkills(rootDir);
  return {
    status: inspection.violations.length > 0 ? 1 : 0,
    changes,
    ...inspection,
  };
}

/** @param {readonly string[]} argv */
export function parseAgentSkillsArgs(argv) {
  const { values } = parseStrictCliArgs(argv, {
    conflicts: [["check", "write"]],
    options: {
      check: { type: "boolean" },
      json: { type: "boolean" },
      write: { type: "boolean" },
    },
  });
  return {
    check: values.check === true || values.write !== true,
    help: values.help === true,
    json: values.json === true,
    write: values.write === true,
  };
}

/** @param {readonly string[]} argv @param {string} [rootDir] */
export function runAgentSkillsCli(argv = process.argv.slice(2), rootDir = process.cwd()) {
  const options = parseAgentSkillsArgs(argv);
  if (writeCliHelpIfRequested(options, USAGE)) return 0;

  const result = syncAgentSkills({ rootDir, write: options.write });
  if (options.json) {
    console.log(JSON.stringify({
      ok: result.status === 0,
      mode: options.write ? "write" : "check",
      skills: result.skills,
      changes: result.changes,
      warnings: result.warnings,
      violations: result.violations,
    }, null, 2));
    return result.status;
  }
  for (const change of result.changes) console.log(`[sync-agent-skills] ${change}`);
  for (const warning of result.warnings) console.log(`[sync-agent-skills] warning: ${warning}`);
  for (const violation of result.violations) console.error(`[sync-agent-skills] ${violation}`);

  if (result.status !== 0) return result.status;
  if (result.changes.length === 0 && options.write) {
    console.log("[sync-agent-skills] --write: no changes needed");
  }
  console.log(`[sync-agent-skills] OK (${result.canonicalSkills.length} skills)`);
  return 0;
}

runDirectCli(import.meta.url, () => {
  const status = runAgentSkillsCli();
  if (status !== 0) process.exitCode = status;
}, { label: "sync-agent-skills", usage: USAGE });
