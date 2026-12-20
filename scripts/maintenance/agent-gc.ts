import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { parseCliInteger, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { checkClosure } from "./agent-closure-check";

const usage = `Usage: npm run agent:gc -- [--min-age-days <n>] [--json] [--execute]
Preview settled or inactive campaign intermediates (default 30 days) and merged clean worktrees.
Only --execute removes the listed files and checkouts. Branches are retained.`;
type Candidate = { kind: "intermediate" | "worktree"; path: string; bytes: number; reason: string };
function isIntermediate(name: string) {
  return /\.(?:sqlite3?|db)(?:-wal|-shm)?$/i.test(name)
    || /\.(?:wal|tgz|tar|tar\.gz|tar\.xz|tar\.zst|log|log\.\d+)$/i.test(name)
    || (/(?:^|[-_.])replays?[-_.]/i.test(name) && /\.jsonl?(?:\.gz)?$/i.test(name));
}

function git(root: string, ...args: string[]) {
  return execFileSync("git", ["--no-optional-locks", ...args], { cwd: root, encoding: "utf8" });
}

function* files(dir: string, scratch = false): Generator<string> {
  if (scratch && (existsSync(join(dir, ".git")) || basename(dir) === "node_modules")) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* files(path, scratch);
    else if (entry.isFile()) yield path;
  }
}

function scratchPlan(root: string, cutoff: number): Candidate[] {
  const scratch = join(root, "agents");
  if (!existsSync(scratch) || !lstatSync(scratch).isDirectory()) return [];
  const tracked = new Set(git(root, "ls-files", "-z", "--", "agents").split("\0").map((p) => resolve(root, p)));
  const retained = new Set<string>();
  const plan: Candidate[] = [];
  for (const entry of readdirSync(scratch, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(scratch, entry.name);
    const closure = join(dir, "closure.json");
    const marker = lstatSync(closure, { throwIfNoEntry: false });
    if (marker && !marker.isFile()) continue;
    const settled = Boolean(marker);
    if (settled) {
      const { manifest, errors, localLinks } = checkClosure(closure, root);
      for (const path of localLinks) retained.add(path);
      if (manifest.status !== "settled" || errors.length) continue;
    } else if (!/^\d{4}-\d{2}-\d{2}-/.test(entry.name) || lstatSync(dir).mtimeMs > cutoff) continue;

    const items: Candidate[] = [];
    let active = false;
    for (const path of files(dir, true)) {
      const stat = lstatSync(path);
      if (!settled && stat.mtimeMs > cutoff) active = true;
      if (tracked.has(path) || stat.nlink !== 1 || !isIntermediate(basename(path))) continue;
      items.push({ kind: "intermediate", path, bytes: stat.size, reason: settled ? "settled" : "inactive" });
    }
    if (!active) plan.push(...items);
  }
  return plan.filter(({ path }) => ![...retained].some((p) => path === p || path.startsWith(p + sep)));
}

function worktreePlan(root: string): Candidate[] {
  const records = git(root, "worktree", "list", "--porcelain", "-z").split("\0\0");
  const result: Candidate[] = [];
  // Git lists the primary checkout first, including when invoked in a linked checkout.
  for (const record of records.slice(1)) {
    const fields = record.split("\0");
    const path = fields[0]?.slice("worktree ".length);
    const head = fields.find((line) => line.startsWith("HEAD "))?.slice(5);
    if (!path || !head || fields.some((line) => /^(?:locked|prunable|bare)\b/.test(line))) continue;
    if (!fields.includes("detached") && !fields.some((line) => line.startsWith("branch refs/heads/hbt/child/"))) continue;
    if (!existsSync(path) || realpathSync(path) !== path || path === root || root.startsWith(path + sep)) continue;
    const merged = spawnSync("git", ["merge-base", "--is-ancestor", head, "refs/heads/main"], { cwd: root });
    if (merged.status === 1) continue;
    if (merged.status !== 0) throw new Error(`Cannot establish main ancestry for ${path}`);
    // Even ignored evidence would be lost by git worktree remove.
    if (git(path, "rev-parse", "HEAD").trim() !== head) continue;
    if (git(path, "status", "--porcelain", "--untracked-files=normal", "--ignored=matching", "--ignore-submodules=none")) continue;
    let bytes = 0;
    for (const file of files(path)) bytes += lstatSync(file).size;
    result.push({ kind: "worktree", path, bytes, reason: `${head} merged into main` });
  }
  return result;
}

export function planCleanup(root: string, minAgeDays: number) {
  const cwd = realpathSync(root);
  const items = [...scratchPlan(cwd, Date.now() - minAgeDays * 86_400_000), ...worktreePlan(cwd)];
  return { items, bytes: items.reduce((sum, item) => sum + item.bytes, 0) };
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: { execute: { type: "boolean" }, json: { type: "boolean" }, "min-age-days": { type: "string" } },
  });
  if (writeCliHelpIfRequested(values, usage)) return;
  const minAgeDays = parseCliInteger(values["min-age-days"] ?? 30, { name: "--min-age-days", min: 1 });
  const root = git(process.cwd(), "rev-parse", "--show-toplevel").trimEnd();
  const plan = planCleanup(root, minAgeDays);
  if (values.execute) {
    if (JSON.stringify(plan) !== JSON.stringify(planCleanup(root, minAgeDays))) throw new Error("Cleanup plan changed, retry");
    for (const item of plan.items) {
      if (item.kind === "worktree") git(root, "worktree", "remove", "--", item.path);
      else unlinkSync(item.path);
    }
  }
  if (values.json) console.log(JSON.stringify({ dryRun: !values.execute, minAgeDays, ...plan }));
  else {
    console.table(plan.items);
    console.log(`${values.execute ? "Removed" : "Dry run"}: ${plan.bytes} bytes`);
  }
}, { usage });
