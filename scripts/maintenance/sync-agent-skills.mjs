#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { cachedGlobMatcher } from "../lib/glob-matcher.mts";
import { parse as parseYaml } from "yaml";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";

const CANONICAL_SKILLS_PATH = ".agents/skills";
const MIRROR_SKILLS_PATHS = Object.freeze([".claude/skills", ".codex/skills"]);
const EXPECTED_MIRROR_TARGET = "../.agents/skills";

export const SKILL_FRONTMATTER_KEYS = Object.freeze(["name", "description", "metadata"]);
export const SKILL_DESCRIPTION_MAX_CHARS = 220;
export const SKILL_BODY_MAX_BYTES = 10 * 1024;
export const SKILL_FOLDER_MAX_BYTES = 25 * 1024;

const isKebabCase = (/** @type {string} */ name) => /^[a-z0-9-]+$/.test(name) && !/^-|-$|--/.test(name);
const DESCRIPTION_USE_PATTERN = /(?:^|[.;]\s+)Use\b/;
const DESCRIPTION_NOT_FOR_PATTERN = /(?:^|[.;]\s+)Not for\b/;
const USAGE = `Usage: node scripts/maintenance/sync-agent-skills.mjs [--check|--write] [--json]
  --check  Validate canonical .agents/skills and .claude/.codex symlinks (default)
  --write  Create or repair .claude/skills and .codex/skills symlinks
  --json   Print the result as JSON`;

const lstatOrNull = (/** @type {string} */ p) => { try { return lstatSync(p); } catch { return null; } };
const realPathOrNull = (/** @type {string} */ p) => { try { return realpathSync(p); } catch { return null; } };
const displayPath = (/** @type {string} */ root, /** @type {string} */ p) => relative(root, p) || ".";
const isInside = (/** @type {string} */ parent, /** @type {string} */ child) => {
  const rel = relative(parent, child);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

/** @param {string} path */
function readDirEntries(path) {
  if (!lstatOrNull(path)?.isDirectory()) return null;
  return readdirSync(path).map((name) => {
    const entryPath = join(path, name), stats = lstatOrNull(entryPath);
    return { path: entryPath, name, isDirectory: stats?.isDirectory() === true, isSymlink: stats?.isSymbolicLink() === true };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

/** @param {string} rootDir @param {string} dirPath @param {string[]} violations */
function checkCanonicalSymlinks(rootDir, dirPath, violations) {
  const rootReal = realPathOrNull(rootDir);
  for (const entry of readDirEntries(dirPath) ?? []) {
    if (entry.isSymlink) {
      const target = realPathOrNull(entry.path);
      if (!target) violations.push(`${displayPath(rootDir, entry.path)} is a broken symlink`);
      else if (!rootReal || (target !== rootReal && !isInside(rootReal, target))) violations.push(`${displayPath(rootDir, entry.path)} resolves outside repository`);
    } else if (entry.isDirectory) checkCanonicalSymlinks(rootDir, entry.path, violations);
  }
}

/** @param {string} rootDir @param {string} mirrorRelPath @param {string[]} violations */
function checkMirrorLink(rootDir, mirrorRelPath, violations) {
  const mirrorPath = join(rootDir, mirrorRelPath), stats = lstatOrNull(mirrorPath);
  if (!stats) { violations.push(`${mirrorRelPath} must be a symlink to ${EXPECTED_MIRROR_TARGET}`); return; }
  if (!stats.isSymbolicLink()) { violations.push(`${mirrorRelPath} is not a symlink; expected ${EXPECTED_MIRROR_TARGET}`); return; }
  let target;
  try { target = readlinkSync(mirrorPath); } catch { violations.push(`${mirrorRelPath} symlink target cannot be read`); return; }
  if (target !== EXPECTED_MIRROR_TARGET) violations.push(`${mirrorRelPath} points to ${target}; expected ${EXPECTED_MIRROR_TARGET}`);
  const resolvedTarget = realPathOrNull(mirrorPath), canonicalPath = join(rootDir, CANONICAL_SKILLS_PATH);
  const canonicalReal = existsSync(canonicalPath) ? realPathOrNull(canonicalPath) : null;
  if (!resolvedTarget) violations.push(`${mirrorRelPath} is a broken symlink`);
  else if (canonicalReal && resolvedTarget !== canonicalReal) violations.push(`${mirrorRelPath} does not resolve to ${CANONICAL_SKILLS_PATH}`);
}

/** @param {string} skillPath @param {string} skillName @param {string[]} violations */
function checkFrontmatter(skillPath, skillName, violations) {
  const report = (/** @type {string} */ msg) => violations.push(`skill ${skillName}: ${msg}`);
  let source;
  try { source = readFileSync(join(skillPath, "SKILL.md"), "utf8"); } catch { report("SKILL.md cannot be read"); return null; }
  const lines = source.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") { report("SKILL.md has no YAML frontmatter opening delimiter"); return null; }
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
  if (end < 0) { report("SKILL.md has no YAML frontmatter closing delimiter"); return null; }
  let fm;
  try { fm = parseYaml(lines.slice(1, end).join("\n")); } catch (e) { report(`YAML frontmatter does not parse${e instanceof Error ? `: ${e.message.split("\n", 1)[0]}` : ""}`); return null; }
  if (!fm || typeof fm !== "object" || Array.isArray(fm)) { report("YAML frontmatter must be a mapping"); return null; }
  for (const key of Object.keys(fm)) {
    if (!SKILL_FRONTMATTER_KEYS.includes(key)) report(`frontmatter key ${JSON.stringify(key)} is not allowed (allowed: ${SKILL_FRONTMATTER_KEYS.join(", ")})`);
  }
  const { name, description, metadata } = fm;
  if (typeof name !== "string" || !name.trim()) report("frontmatter requires a non-empty name");
  else if (name !== skillName) report(`frontmatter name ${JSON.stringify(name)} does not match directory ${skillName}`);
  if (!isKebabCase(skillName)) report("directory name must be lowercase kebab-case");
  if (typeof description !== "string" || !description.trim()) report("frontmatter requires a non-empty description");
  else {
    if (description.length > SKILL_DESCRIPTION_MAX_CHARS) report(`description is ${description.length} characters (max ${SKILL_DESCRIPTION_MAX_CHARS})`);
    if (/[\r\n]/.test(description) || description !== description.trim()) report("description must be a single trimmed line");
    const u = DESCRIPTION_USE_PATTERN.exec(description), n = DESCRIPTION_NOT_FOR_PATTERN.exec(description);
    if (!u || !n || n.index < u.index) report('description must state the action, then "Use …" triggers, then "Not for …" exclusions');
  }
  if (metadata !== undefined && (!metadata || typeof metadata !== "object" || Array.isArray(metadata) || Object.values(metadata).some((v) => typeof v !== "string"))) {
    report("frontmatter metadata must be a mapping of string values");
  }
  const paths = typeof metadata?.paths === "string" ? metadata.paths.trim().split(/[\n,]/).map((p) => p.trim()) : [];
  return { description: typeof description === "string" ? description : null, paths };
}

/** @param {string} skillPath */
function skillFolderBytes(skillPath) {
  let total = 0;
  const visit = (/** @type {string} */ dir, /** @type {boolean} */ top) => {
    for (const entry of readDirEntries(dir) ?? []) {
      if (entry.isSymlink) continue;
      if (entry.isDirectory) { if (!(top && entry.name === "scripts")) visit(entry.path, false); }
      else total += lstatOrNull(entry.path)?.size ?? 0;
    }
  };
  visit(skillPath, true);
  return total;
}

/** @typedef {{ id: string, description: string | null, paths: string[], bytes: { body: number, folder: number } }} SkillSummary */

/** @param {string} [rootDir] */
export function inspectAgentSkills(rootDir = process.cwd()) {
  const resolvedRoot = resolve(rootDir), canonicalRoot = join(resolvedRoot, CANONICAL_SKILLS_PATH);
  /** @type {string[]} */ const violations = [];
  /** @type {string[]} */ const warnings = [];
  const canonicalEntries = readDirEntries(canonicalRoot);
  if (!canonicalEntries) violations.push(`${CANONICAL_SKILLS_PATH} must be an existing directory`);
  for (const mirrorRelPath of MIRROR_SKILLS_PATHS) checkMirrorLink(resolvedRoot, mirrorRelPath, violations);

  /** @type {string[]} */ const canonicalSkills = [];
  /** @type {SkillSummary[]} */ const skills = [];
  // Comma- or newline-separated globs preserve the Agent Skills string-only metadata contract.
  // Load the index once, and only for repositories with path annotations.
  /** @type {string[] | undefined} */ let tracked;
  for (const entry of canonicalEntries ?? []) {
    if (!entry.isDirectory) { violations.push(`${displayPath(resolvedRoot, entry.path)} must be a skill directory`); continue; }
    canonicalSkills.push(entry.name);
    checkCanonicalSymlinks(resolvedRoot, entry.path, violations);
    const { description, paths } = checkFrontmatter(entry.path, entry.name, violations) ?? { description: null, paths: [] };
    for (const pattern of paths) {
      tracked ??= execFileSync("git", ["ls-files", "--cached", "-z"], {
        cwd: resolvedRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
      }).split("\0").filter(Boolean);
      if (!pattern || isAbsolute(pattern) || pattern.split("/").includes("..") || !tracked.some(cachedGlobMatcher(pattern))) {
        violations.push(`skill ${entry.name}: metadata.paths glob ${JSON.stringify(pattern)} matches no tracked file`);
      }
    }
    const body = lstatOrNull(join(entry.path, "SKILL.md"))?.size ?? 0, folder = skillFolderBytes(entry.path);
    if (body > SKILL_BODY_MAX_BYTES) warnings.push(`skill ${entry.name}: SKILL.md is ${body} bytes (advisory limit ${SKILL_BODY_MAX_BYTES}); consider moving branch detail to references/`);
    if (folder > SKILL_FOLDER_MAX_BYTES) warnings.push(`skill ${entry.name}: folder is ${folder} bytes excluding scripts/ (advisory limit ${SKILL_FOLDER_MAX_BYTES})`);
    skills.push({ id: entry.name, description, paths, bytes: { body, folder } });
  }

  const claudeResolved = realPathOrNull(join(resolvedRoot, ".claude/skills"));
  const canonicalReal = existsSync(canonicalRoot) ? realPathOrNull(canonicalRoot) : null;
  const facadeSkills = claudeResolved && canonicalReal && claudeResolved === canonicalReal ? [...canonicalSkills] : [];
  return { violations: [...new Set(violations)], warnings: [...new Set(warnings)], canonicalSkills, facadeSkills, skills };
}

/** @param {string} rootDir */
function repairMirrorLinks(rootDir) {
  const resolvedRoot = resolve(rootDir);
  if (!readDirEntries(join(resolvedRoot, CANONICAL_SKILLS_PATH))) return [];
  /** @type {string[]} */ const changes = [];
  for (const mirrorRelPath of MIRROR_SKILLS_PATHS) {
    const mirrorPath = join(resolvedRoot, mirrorRelPath), stats = lstatOrNull(mirrorPath);
    if (!stats) {
      mkdirSync(dirname(mirrorPath), { recursive: true });
      symlinkSync(EXPECTED_MIRROR_TARGET, mirrorPath);
      changes.push(`created symlink ${mirrorRelPath} -> ${EXPECTED_MIRROR_TARGET}`);
    } else if (stats.isSymbolicLink()) {
      let target = null;
      try { target = readlinkSync(mirrorPath); } catch { target = null; }
      if (target !== EXPECTED_MIRROR_TARGET) {
        unlinkSync(mirrorPath);
        symlinkSync(EXPECTED_MIRROR_TARGET, mirrorPath);
        changes.push(`repaired symlink ${mirrorRelPath} -> ${EXPECTED_MIRROR_TARGET}`);
      }
    }
  }
  return changes;
}

/** @param {{ rootDir?: string, write?: boolean }} [options] */
export function syncAgentSkills({ rootDir = process.cwd(), write = false } = {}) {
  const changes = write ? repairMirrorLinks(rootDir) : [];
  const inspection = inspectAgentSkills(rootDir);
  return { status: inspection.violations.length > 0 ? 1 : 0, changes, ...inspection };
}

/** @param {readonly string[]} argv */
export function parseAgentSkillsArgs(argv) {
  const { values } = parseStrictCliArgs(argv, { conflicts: [["check", "write"]], options: { check: { type: "boolean" }, json: { type: "boolean" }, write: { type: "boolean" } } });
  return { check: values.check === true || values.write !== true, help: values.help === true, json: values.json === true, write: values.write === true };
}

/** @param {readonly string[]} argv @param {string} [rootDir] */
export function runAgentSkillsCli(argv = process.argv.slice(2), rootDir = process.cwd()) {
  const options = parseAgentSkillsArgs(argv);
  if (writeCliHelpIfRequested(options, USAGE)) return 0;
  const result = syncAgentSkills({ rootDir, write: options.write });
  if (options.json) {
    console.log(JSON.stringify({ ok: result.status === 0, mode: options.write ? "write" : "check", skills: result.skills, changes: result.changes, warnings: result.warnings, violations: result.violations }, null, 2));
    return result.status;
  }
  for (const c of result.changes) console.log(`[sync-agent-skills] ${c}`);
  for (const w of result.warnings) console.log(`[sync-agent-skills] warning: ${w}`);
  for (const v of result.violations) console.error(`[sync-agent-skills] ${v}`);
  if (result.status !== 0) return result.status;
  if (result.changes.length === 0 && options.write) console.log("[sync-agent-skills] --write: no changes needed");
  console.log(`[sync-agent-skills] OK (${result.canonicalSkills.length} skills)`);
  return 0;
}

runDirectCli(import.meta.url, () => { const s = runAgentSkillsCli(); if (s !== 0) process.exitCode = s; }, { label: "sync-agent-skills", usage: USAGE });
