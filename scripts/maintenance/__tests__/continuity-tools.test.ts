import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { checkWiring } from "../../ci/check-review-registry-wiring";
import { checkClosure, ClosureManifestSchema, renderClosure } from "../agent-closure-check";
import { planCleanup } from "../agent-gc";

const root = mkdtempSync(join(tmpdir(), "continuity-"));
const dir = join(root, "agents/demo");
const file = join(dir, "closure.json");
const settled = {
  campaignId: "demo", status: "settled", summary: "Done", retentionOwner: "ops",
  artifacts: ["keep.log"], evidenceLinks: [], issues: [], pendingChecks: [],
};
function prepare(extra = {}) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "keep.log"), "proof");
  writeFileSync(file, JSON.stringify({ ...settled, ...extra }));
}
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

it("checks retained links, owner and settled status, including indirect scratch evidence", () => {
  const paths = ["shared", "scripts", "worker", "src", "docs", "other"];
  for (const path of paths) mkdirSync(join(root, path), { recursive: true });
  prepare({ evidenceLinks: paths });
  const { manifest, errors } = checkClosure(file, root);
  expect(errors).toEqual([]);
  symlinkSync(tmpdir(), join(dir, "escape"));
  prepare({ artifacts: ["../../..", "escape"] });
  expect(checkClosure(file, root).errors).toHaveLength(2);
  expect(renderClosure(manifest)).toContain("Retention owner: ops");
  for (const extra of [{ retentionOwner: " " }, { pendingChecks: ["wait"] }]) {
    expect(ClosureManifestSchema.safeParse({ ...settled, ...extra }).success).toBe(false);
  }
  prepare({ evidenceLinks: ["missing"], issues: [{ number: 1, labels: ["ops:calendar"], evidenceLinks: ["agents/demo/keep.log"] }] });
  expect(checkClosure(file, root).errors).toHaveLength(2);
});

it("plans only unretained scratch and clean merged siblings without deleting files", () => {
  prepare();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-b", "main");
  writeFileSync(join(root, ".gitignore"), "node_modules/\n.env*\nagents/\n");
  git("add", ".gitignore");
  const commit = () => git("-c", "user.email=test@example.org", "-c", "user.name=test", "commit", "--allow-empty", "-m", "test");
  commit();
  git("branch", "hbt/child/a");
  commit();
  git("worktree", "add", "--detach", "clean", "HEAD");
  git("worktree", "add", "dirty", "hbt/child/a");
  expect(planCleanup(root, 30).items).toEqual([]);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 86400000);
  for (const sub of ["clean/node_modules", "agents/broken"]) mkdirSync(join(root, sub));
  writeFileSync(join(root, "clean/node_modules/dep"), "generated");
  writeFileSync(join(root, "agents/broken/closure.json"), "{");
  writeFileSync(join(root, "dirty/user"), "private");
  const log = join(dir, "dump.sqlite-wal");
  writeFileSync(log, "1234");
  symlinkSync(log, join(dir, "alias.log"));
  const plan = planCleanup(root, 30);
  expect(plan.items.map((item) => item.path)).toEqual([log, join(root, "clean")]);
  expect(plan.warnings[0]).toContain("broken");
  prepare({ evidenceLinks: ["clean/.gitignore"] });
  expect(planCleanup(root, 30).items).toHaveLength(1);
  expect(plan.items[0]?.bytes).toBe(4);
  expect(existsSync(log)).toBe(true);
  prepare({ status: "open" });
  for (const name of [".env.local", ".gitignore"]) {
    writeFileSync(join(root, "clean", name), "private");
    expect(planCleanup(root, 30).items).toEqual([]);
    if (name === ".env.local") rmSync(join(root, "clean", name));
  }
  git("-C", "clean", "restore", ".gitignore");
  git("-C", "clean", "-c", "user.email=test@example.org", "-c", "user.name=test", "commit", "--allow-empty", "-m", "unmerged");
  expect(planCleanup(root, 30).items).toEqual([]);
});

it("requires an inactive dated campaign for legacy cleanup", () => {
  const old = join(root, "agents/2020-01-01-demo");
  mkdirSync(old, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: root });
  const replay = join(old, "replay.json");
  writeFileSync(replay, "[]");
  utimesSync(old, 1, 1);
  expect(planCleanup(root, 30).items).toEqual([]);
  utimesSync(replay, 1, 1);
  expect(planCleanup(root, 30)).toMatchObject({ bytes: 2, items: [{ path: replay }] });
});

it("rejects unwired declarations and invalid owners, ignoring type-only fields", () => {
  for (const path of ["shared", "worker/src", ".agents/skills/example"]) mkdirSync(join(root, path), { recursive: true });
  writeFileSync(join(root, "shared/a.ts"), "interface T { expiresAt: string }; export const REVIEWS = [{reviewBy:'2027-01-01'}]");
  writeFileSync(join(root, "worker/src/b.json"), '[{"nextReviewAt":"2027-02-01"}]');
  const registries = [{ registry: "Alpha (REVIEWS)", ownerSkill: "example", source: "worker/src/b.json" }];
  expect(checkWiring(root, [], "").errors).toHaveLength(2);
  const digest = 'import { REVIEWS } from "../../shared/a.ts"';
  expect(checkWiring(root, registries, digest).errors[0]).toContain("ownerSkill");
  writeFileSync(join(root, ".agents/skills/example/SKILL.md"), "Example");
  expect(checkWiring(root, registries, digest).errors).toEqual([]);
});
