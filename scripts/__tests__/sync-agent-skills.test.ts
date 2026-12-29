import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inspectAgentSkills, syncAgentSkills } from "../maintenance/sync-agent-skills.mjs";

let rootDir: string;
const DESCRIPTION = "Run a test workflow. Use for tests. Not for production.";
const skillSource = (name: string, frontmatter = `description: ${DESCRIPTION}`) => `---\nname: ${name}\n${frontmatter}\n---\n\n# Workflow\n`;

function createSkill(name: string) {
  const skillPath = join(rootDir, ".agents/skills", name);
  mkdirSync(join(skillPath, "references"), { recursive: true });
  writeFileSync(join(skillPath, "SKILL.md"), skillSource(name));
  writeFileSync(join(skillPath, "references/context.md"), "Project context.\n");
  return skillPath;
}

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), "pharos-agent-skills-"));
  for (const dir of [".agents/skills", ".claude", ".codex"]) mkdirSync(join(rootDir, dir), { recursive: true });
  symlinkSync("../.agents/skills", join(rootDir, ".claude/skills"));
  symlinkSync("../.agents/skills", join(rootDir, ".codex/skills"));
});

afterEach(() => rmSync(rootDir, { recursive: true, force: true }));

describe("sync-agent-skills", () => {
  it("accepts symlinked .claude/skills and .codex/skills and summarizes canonical skills", () => {
    createSkill("example");
    expect(inspectAgentSkills(rootDir)).toMatchObject({
      violations: [], canonicalSkills: ["example"], facadeSkills: ["example"],
      skills: [{ id: "example", description: DESCRIPTION, bytes: { body: 103, folder: 120 } }],
    });
  });

  it("checks each optional path glob against tracked files, excluding untracked matches", () => {
    const dir = createSkill("example");
    const index = (...args: string[]) => execFileSync("git", args, { cwd: rootDir });
    index("init", "-q");
    index("add", ".agents");
    writeFileSync(join(rootDir, "manual.md"), "pending");
    writeFileSync(join(dir, "SKILL.md"), skillSource("example",
      `description: ${DESCRIPTION}\nmetadata:\n  paths: ".agents/**/context.md, *.md"`));
    expect(syncAgentSkills({ rootDir }).violations).toEqual([
      'skill example: metadata.paths glob "*.md" matches no tracked file',
    ]);
    index("add", "manual.md");
    expect(inspectAgentSkills(rootDir)).toMatchObject({
      violations: [], skills: [{ paths: [".agents/**/context.md", "*.md"] }],
    });
  });

  it("enforces frontmatter keys, name, description shape and metadata", () => {
    const skillPath = createSkill("example");
    writeFileSync(join(skillPath, "SKILL.md"), skillSource("other", `description: ${"x".repeat(221)}\nmetadata:\n  n: 1\nversion: 2`));

    expect(inspectAgentSkills(rootDir).violations).toEqual([
      'skill example: frontmatter key "version" is not allowed (allowed: name, description, metadata)',
      'skill example: frontmatter name "other" does not match directory example',
      "skill example: description is 221 characters (max 220)",
      'skill example: description must state the action, then "Use …" triggers, then "Not for …" exclusions',
      "skill example: frontmatter metadata must be a mapping of string values",
    ]);
  });

  it("reports SKILL.md and folder bytes over guidelines as advisory warnings for every skill", () => {
    for (const name of ["example", "stablecoin-pulse-report"]) {
      const skillPath = createSkill(name);
      mkdirSync(join(skillPath, "scripts"));
      writeFileSync(join(skillPath, "scripts/tool.mjs"), "x".repeat(30_000));
      writeFileSync(join(skillPath, "references/context.md"), "x".repeat(26_000));
    }
    writeFileSync(join(rootDir, ".agents/skills/example/SKILL.md"), `${skillSource("example")}${"x".repeat(10_240)}`);

    const inspected = inspectAgentSkills(rootDir);
    expect(inspected.violations).toEqual([]);
    expect(inspected.warnings).toEqual(expect.arrayContaining([
      "skill example: SKILL.md is 10343 bytes (advisory limit 10240); consider moving branch detail to references/",
      "skill example: folder is 36343 bytes excluding scripts/ (advisory limit 25600)",
    ]));
    expect(inspected.warnings.join("\n")).toContain("skill stablecoin-pulse-report: folder");
    expect(syncAgentSkills({ rootDir }).status).toBe(0);
  });

  it("creates or repairs missing/wrong mirror symlinks only in write mode", () => {
    createSkill("example");
    unlinkSync(join(rootDir, ".claude/skills"));
    unlinkSync(join(rootDir, ".codex/skills"));
    symlinkSync("../wrong/target", join(rootDir, ".codex/skills"));

    expect(syncAgentSkills({ rootDir })).toMatchObject({ status: 1, changes: [] });
    expect(syncAgentSkills({ rootDir, write: true })).toMatchObject({
      status: 0,
      violations: [],
      changes: [
        "created symlink .claude/skills -> ../.agents/skills",
        "repaired symlink .codex/skills -> ../.agents/skills",
      ],
    });
    expect(readlinkSync(join(rootDir, ".claude/skills"))).toBe("../.agents/skills");
    expect(readlinkSync(join(rootDir, ".codex/skills"))).toBe("../.agents/skills");
    expect(syncAgentSkills({ rootDir, write: true })).toMatchObject({ status: 0, changes: [] });
  });

  it("rejects physical .claude/skills or .codex/skills directories without deleting them", () => {
    createSkill("example");
    unlinkSync(join(rootDir, ".claude/skills"));
    mkdirSync(join(rootDir, ".claude/skills"), { recursive: true });
    writeFileSync(join(rootDir, ".claude/skills/local.md"), "Keep me.\n");

    const result = syncAgentSkills({ rootDir, write: true });
    expect(result.status).toBe(1);
    expect(result.violations).toContain(".claude/skills is not a symlink; expected ../.agents/skills");
    expect(lstatSync(join(rootDir, ".claude/skills")).isDirectory()).toBe(true);
    expect(readFileSync(join(rootDir, ".claude/skills/local.md"), "utf8")).toBe("Keep me.\n");
  });

  it("rejects broken or escaping symlinks inside canonical skills", () => {
    const skillPath = createSkill("example");
    symlinkSync("/etc/hosts", join(skillPath, "escape.md"));
    symlinkSync("missing.md", join(skillPath, "broken.md"));
    const violations = inspectAgentSkills(rootDir).violations;
    expect(violations).toContain(".agents/skills/example/broken.md is a broken symlink");
    expect(violations).toContain(".agents/skills/example/escape.md resolves outside repository");
  });

  it("does not mutate mirror links when the canonical root is missing", () => {
    rmSync(join(rootDir, ".agents/skills"), { recursive: true });
    unlinkSync(join(rootDir, ".claude/skills"));
    expect(syncAgentSkills({ rootDir, write: true })).toMatchObject({ status: 1, changes: [] });
    expect(() => lstatSync(join(rootDir, ".claude/skills"))).toThrow();
  });
});
