import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inspectAgentSkills, syncAgentSkills } from "../maintenance/sync-agent-skills.mjs";

let rootDir: string;
const DESCRIPTION = "Run a test workflow. Use for tests. Not for production.";
const skillSource = (name: string, frontmatter = `description: ${DESCRIPTION}`) => `---\nname: ${name}\n${frontmatter}\n---\n\n# Workflow\n`;
const link = (name: string, entry: string) => `../../../.agents/skills/${name}/${entry}`;
const facadeLink = (name: string, entry: string) => readlinkSync(join(rootDir, ".claude/skills", name, entry));

function createSkill(name: string) {
  const skillPath = join(rootDir, ".agents/skills", name);
  mkdirSync(join(skillPath, "references"), { recursive: true });
  writeFileSync(join(skillPath, "SKILL.md"), skillSource(name));
  writeFileSync(join(skillPath, "references/context.md"), "Project context.\n");
  return skillPath;
}

function createFacade(name: string) {
  const facadePath = join(rootDir, ".claude/skills", name);
  mkdirSync(facadePath, { recursive: true });
  for (const entry of ["SKILL.md", "references"]) symlinkSync(link(name, entry), join(facadePath, entry));
  return facadePath;
}

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), "pharos-agent-skills-"));
  for (const dir of [".agents/skills", ".claude/skills", ".codex"]) mkdirSync(join(rootDir, dir), { recursive: true });
  symlinkSync("../.agents/skills", join(rootDir, ".codex/skills"));
});

afterEach(() => rmSync(rootDir, { recursive: true, force: true }));

describe("sync-agent-skills", () => {
  it("accepts symlink-only facades, summarizes skills and requires every companion to mirror", () => {
    createSkill("example");
    createFacade("example");

    expect(inspectAgentSkills(rootDir)).toMatchObject({
      violations: [], canonicalSkills: ["example"], facadeSkills: ["example"],
      skills: [{ id: "example", description: DESCRIPTION, bytes: { body: 103, folder: 120 } }],
    });
    mkdirSync(join(rootDir, ".agents/skills/example/agents"));
    expect(inspectAgentSkills(rootDir).violations).toEqual(["missing facade symlink .claude/skills/example/agents"]);
  });

  it("enforces frontmatter keys, name, description shape and metadata", () => {
    const skillPath = createSkill("example");
    createFacade("example");
    writeFileSync(join(skillPath, "SKILL.md"), skillSource("other", `description: ${"x".repeat(221)}\nmetadata:\n  n: 1\nversion: 2`));

    expect(inspectAgentSkills(rootDir).violations).toEqual([
      'skill example: frontmatter key "version" is not allowed (allowed: name, description, metadata)',
      'skill example: frontmatter name "other" does not match directory example',
      "skill example: description is 221 characters (max 220)",
      'skill example: description must state the action, then "Use …" triggers, then "Not for …" exclusions',
      "skill example: frontmatter metadata must be a mapping of string values",
    ]);
  });

  it("reports SKILL.md and folder bytes over guidelines as advisory warnings while honoring allowances", () => {
    for (const name of ["example", "stablecoin-pulse-report"]) {
      const skillPath = createSkill(name);
      const facadePath = createFacade(name);
      mkdirSync(join(skillPath, "scripts"));
      symlinkSync(link(name, "scripts"), join(facadePath, "scripts"));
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
    expect(inspected.warnings.join("\n")).not.toContain("skill stablecoin-pulse-report");
    expect(syncAgentSkills({ rootDir }).status).toBe(0);
  });

  it("creates missing facades only in write mode and converges without further changes", () => {
    createSkill("example");

    expect(syncAgentSkills({ rootDir })).toMatchObject({ status: 1, changes: [] });
    expect(() => lstatSync(join(rootDir, ".claude/skills/example"))).toThrow();
    expect(syncAgentSkills({ rootDir, write: true }).status).toBe(0);
    expect(facadeLink("example", "SKILL.md")).toBe(link("example", "SKILL.md"));
    expect(syncAgentSkills({ rootDir, write: true })).toMatchObject({ status: 0, changes: [] });
  });

  it("prunes only managed orphan companion symlinks after a canonical move", () => {
    createSkill("example");
    const facadePath = createFacade("example");
    symlinkSync(link("example", "reference.md"), join(facadePath, "reference.md"));
    symlinkSync(link("another", "local.md"), join(facadePath, "local.md"));

    expect(syncAgentSkills({ rootDir, write: true }).changes).toEqual(["removed orphan symlink .claude/skills/example/reference.md"]);
    expect(() => lstatSync(join(facadePath, "reference.md"))).toThrow();
    expect(lstatSync(join(facadePath, "local.md")).isSymbolicLink()).toBe(true);
  });

  it.each(["identical", "different"])("rejects a %s physical skill body without replacing it", (body) => {
    const canonicalPath = createSkill("example");
    const bodyPath = join(createFacade("example"), "SKILL.md");
    const source = body === "identical" ? readFileSync(join(canonicalPath, "SKILL.md"), "utf8") : "Different body.\n";
    unlinkSync(bodyPath);
    writeFileSync(bodyPath, source);

    const result = syncAgentSkills({ rootDir, write: true });
    expect(result.status).toBe(1);
    expect(result.violations).toContain(".claude/skills/example/SKILL.md is a physical SKILL.md; it must be a symlink");
    expect(readFileSync(bodyPath, "utf8")).toBe(source);
  });

  it("rejects physical companion directories without replacing them", () => {
    createSkill("example");
    const facadePath = createFacade("example");
    unlinkSync(join(facadePath, "references"));
    mkdirSync(join(facadePath, "references"));
    writeFileSync(join(facadePath, "references/context.md"), "Physical context.\n");

    const result = syncAgentSkills({ rootDir, write: true });
    expect(result.status).toBe(1);
    expect(result.violations).toContain(".claude/skills/example/references must be a symlink");
    expect(readFileSync(join(facadePath, "references/context.md"), "utf8")).toBe("Physical context.\n");
  });

  it("prunes a deleted skill's managed facade only in write mode", () => {
    const facadePath = createFacade("removed");
    expect(syncAgentSkills({ rootDir })).toMatchObject({ status: 1, changes: [], violations: ["unexpected facade skill directory .claude/skills/removed"] });
    expect(lstatSync(join(facadePath, "references")).isSymbolicLink()).toBe(true);

    const result = syncAgentSkills({ rootDir, write: true });
    expect(result).toMatchObject({ status: 0, violations: [], canonicalSkills: [], facadeSkills: [] });
    expect(result.changes).toEqual([
      "removed symlink .claude/skills/removed/references", "removed symlink .claude/skills/removed/SKILL.md", "removed directory .claude/skills/removed",
    ]);
    expect(() => lstatSync(facadePath)).toThrow();
    expect(syncAgentSkills({ rootDir, write: true })).toMatchObject({ status: 0, changes: [] });
  });

  it("prunes an old managed facade and creates its replacement after a canonical rename", () => {
    const oldFacadePath = createFacade("old-name");
    const newPath = join(rootDir, ".agents/skills/new-name");
    renameSync(createSkill("old-name"), newPath);
    writeFileSync(join(newPath, "SKILL.md"), skillSource("new-name"));
    createSkill("unchanged");
    createFacade("unchanged");

    expect(syncAgentSkills({ rootDir, write: true })).toMatchObject({
      status: 0, violations: [], canonicalSkills: ["new-name", "unchanged"], facadeSkills: ["new-name", "unchanged"],
    });
    expect(() => lstatSync(oldFacadePath)).toThrow();
    expect(facadeLink("new-name", "SKILL.md")).toBe(link("new-name", "SKILL.md"));
    expect(facadeLink("unchanged", "references")).toBe(link("unchanged", "references"));
  });

  it.each(["physical file", "physical directory", "unmanaged symlink", "empty directory"])(
    "preserves an orphan wrapper containing an %s and all of its entries",
    (kind) => {
      const facadePath = createFacade("removed");
      if (kind === "physical file") writeFileSync(join(facadePath, "local.md"), "Keep me.\n");
      if (kind === "physical directory") mkdirSync(join(facadePath, "local"));
      if (kind === "unmanaged symlink") symlinkSync(link("another", "local.md"), join(facadePath, "local.md"));
      if (kind === "empty directory") for (const entry of ["SKILL.md", "references"]) unlinkSync(join(facadePath, entry));

      const result = syncAgentSkills({ rootDir, write: true });
      expect(result).toMatchObject({ status: 1, changes: [] });
      expect(result.violations).toContain("unexpected facade skill directory .claude/skills/removed");
      expect(lstatSync(facadePath).isDirectory()).toBe(true);
      if (kind !== "empty directory") {
        expect(facadeLink("removed", "SKILL.md")).toBe(link("removed", "SKILL.md"));
        expect(facadeLink("removed", "references")).toBe(link("removed", "references"));
        expect(lstatSync(join(facadePath, kind === "physical directory" ? "local" : "local.md"))).toBeDefined();
      }
    },
  );

  it("does not prune anything when the canonical root is missing", () => {
    createSkill("example");
    createFacade("example");
    rmSync(join(rootDir, ".agents/skills"), { recursive: true });

    expect(syncAgentSkills({ rootDir, write: true })).toMatchObject({ status: 1, changes: [] });
    expect(facadeLink("example", "SKILL.md")).toBe(link("example", "SKILL.md"));
  });
});
