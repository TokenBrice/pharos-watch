import { execFileSync, spawnSync } from "node:child_process";
import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  buildPermissionRequestHookOutput,
  buildPreToolUseHookOutput,
  buildSessionStartHookOutput,
  classifyChangedFiles,
  findShellCommandViolation,
  formatContract,
  runCli,
} from "../ci/pharos-change-contract.ts";
import { runCliEntrypoint } from "../lib/cli-args.mjs";
import { buildHookConfig } from "../lib/hook-manifest.mjs";
import { getCodexHookStates, runAgentHookSetup } from "../maintenance/setup-agent-hooks.ts";

const HARD_RESET = "git reset --hard HEAD";
const REMOTE_D1 = "npx wrangler d1 execute stablecoin-db --remote";
const BLOCKED = { decision: "block", hookSpecificOutput: { permissionDecision: "deny" } };
const PRE_DENY = { hookSpecificOutput: { permissionDecision: "deny" } };

type HookMode = "pre-tool-use" | "permission-request" | "session-start";

function preToolCommand(command: string) {
  return buildPreToolUseHookOutput({ tool_input: { command } });
}

function permissionRequest(command: string) {
  return buildPermissionRequestHookOutput({ tool_input: { command } });
}

function runHookCliProcess(hook: HookMode, input = "", env: NodeJS.ProcessEnv = process.env, extraArgs: readonly string[] = []) {
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", resolve(process.cwd(), "scripts/ci/pharos-change-contract.ts"), `--hook=${hook}`, ...extraArgs],
    { cwd: process.cwd(), encoding: "utf8", env, input, timeout: 15_000 },
  );
  return { ...result, stderr: String(result.stderr ?? ""), stdout: String(result.stdout ?? "") };
}

async function runContractCli(
  argv: readonly string[],
  { readStdin, env = {} }: { readStdin?: () => string; env?: Readonly<Record<string, string | undefined>> } = {},
) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(" ")); });
  const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")); });
  const previousExitCode = process.exitCode;
  const previousEnv = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
  process.exitCode = undefined;
  Object.assign(process.env, env);
  try {
    await runCliEntrypoint(() => runCli(argv, { readStdin }), {
      label: "pharos-change-contract",
      stderr: { write: (text: string) => { stderr.push(text); } },
    });
    return { status: process.exitCode ?? 0, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  } finally {
    process.exitCode = previousExitCode;
    for (const [key, value] of previousEnv.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    log.mockRestore();
    error.mockRestore();
  }
}

const runHookInProcess = (
  hook: HookMode,
  input = "",
  env: Readonly<Record<string, string | undefined>> = {},
  extraArgs: readonly string[] = [],
) => runContractCli([`--hook=${hook}`, ...extraArgs], { readStdin: () => input, env });

describe("lightweight change-contract lookup", () => {
  it("returns scoped guides, family checks, declared tests, and runbooks without routing-incomplete aborts", async () => {
    const frontend = classifyChangedFiles(["src/app/page.tsx"]);
    expect(frontend.scopedContext).toEqual(["src/AGENTS.md"]);
    expect(frontend.mappings.map((m) => m.id)).toContain("frontend-routes");

    const api = classifyChangedFiles(["worker/src/api/health.ts"]);
    expect(api.scopedContext).toEqual(["worker/AGENTS.md"]);
    expect(api.mappings.map((m) => m.id)).toContain("worker-api-auth");
    expect(api.checks).toContain("npm run test:critical-contracts");
    expect(api.declaredTests.length).toBeGreaterThan(0);

    const runbook = classifyChangedFiles(["docs/runbooks/db-connectivity.md"]);
    expect(runbook.runbooks).toEqual([expect.objectContaining({ path: "docs/runbooks/db-connectivity.md", kind: "symptom" })]);

    const unmapped = await runContractCli(["--file", "untracked/novel-path.xyz", "--json"]);
    expect(unmapped.status).toBe(0);
    expect(JSON.parse(unmapped.stdout)).toMatchObject({
      changedFiles: ["untracked/novel-path.xyz"],
      mappings: [],
    });

    const formatted = formatContract(api);
    expect(formatted).toContain("Scoped guides:\n- worker/AGENTS.md");
    expect(formatted).toContain("Checks:");
  });

  it("supports --no-checks and emits concise SessionStart context", async () => {
    const res = await runContractCli(["--file", "src/app/page.tsx", "--no-checks", "--json"]);
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout).checks).toEqual([]);

    const session = buildSessionStartHookOutput(classifyChangedFiles(["src/app/page.tsx"]));
    expect(session.hookSpecificOutput.additionalContext).toContain("src/AGENTS.md");
  });
});

describe("5-footgun PreToolUse & PermissionRequest guards", () => {
  it("Guard 1: blocks destructive git, direct push to main, --no-verify, and non-merge PR merges", () => {
    for (const cmd of [
      "git reset --hard",
      "git reset --hard HEAD~1",
      "git clean -fd",
      "git checkout .",
      "git checkout -- .",
      "git restore .",
      "git restore --worktree .",
      "git push origin main",
      "git push origin HEAD:main",
      "git push origin HEAD:refs/heads/main",
      "git push --force",
      "git push -f",
      "git push --force-with-lease",
      "git push --force-if-includes",
      "git push origin +feat",
      "git commit --no-verify -m x",
      "git commit -n -m x",
      "git push --no-verify origin feat",
      "gh pr merge --squash",
      "gh pr merge --rebase",
      "gh pr merge --squash=true",
      "gh pr -R o/r merge -ds",
      "echo $(git reset --hard HEAD)",
      "echo 'git push -f' | sh",
    ]) {
      expect(findShellCommandViolation(cmd)?.rule, cmd).toBe("git-destructive");
    }

    for (const safe of [
      "git status",
      "git push origin feat/my-branch",
      "git push --dry-run origin main",
      "git clean -fd --dry-run",
      "git restore --staged .",
      "gh pr merge --merge",
      "echo 'git push --force'",
      "echo '$(git reset --hard)'",
    ]) {
      expect(findShellCommandViolation(safe), safe).toBeNull();
    }
  });

  it("Guard 2: blocks rm -rf of repo root or critical dirs while allowing rm -rf out/.next", () => {
    for (const cmd of ["rm -rf .", "rm -rf /", "rm -rf src", "rm -rf worker/src", "rm -rf shared/data", "rm -rf .git", "rm -rf docs"]) {
      expect(findShellCommandViolation(cmd)?.rule, cmd).toBe("rm-critical");
    }
    for (const safe of ["rm -rf out", "rm -rf out/", "rm -rf .next", "rm -rf /tmp/pharos-scratch"]) {
      expect(findShellCommandViolation(safe), safe).toBeNull();
    }
  });

  it("Guard 3: blocks raw production deploys and remote D1 mutations while permitting read-only SELECTs", () => {
    for (const cmd of [
      "npx wrangler deploy",
      "npx wrangler versions deploy",
      "npx wrangler pages deploy out",
      "npm run deploy",
      "pnpm deploy",
    ]) {
      expect(findShellCommandViolation(cmd)?.rule, cmd).toBe("deploy");
    }
    expect(findShellCommandViolation("npx wrangler deploy --dry-run")).toBeNull();

    for (const cmd of [
      "npx wrangler d1 migrations apply stablecoin-db --remote",
      `${REMOTE_D1} --command "DELETE FROM cache"`,
      `${REMOTE_D1} --command "UPDATE cache SET value = 'x'"`,
      `${REMOTE_D1} --command "DROP TABLE cache"`,
      `${REMOTE_D1} --command "PRAGMA journal_mode = WAL"`,
      `${REMOTE_D1} --command "WITH x AS (DELETE FROM cache RETURNING *) SELECT * FROM x"`,
    ]) {
      expect(findShellCommandViolation(cmd)?.rule, cmd).toBe("d1-remote-mutation");
    }

    for (const safe of [
      `${REMOTE_D1} --command "SELECT 1"`,
      `${REMOTE_D1} --command "EXPLAIN QUERY PLAN SELECT 1"`,
      `${REMOTE_D1} --command "PRAGMA table_info(cache)"`,
      `${REMOTE_D1} --command "WITH c AS (SELECT 1) SELECT * FROM c"`,
    ]) {
      expect(findShellCommandViolation(safe), safe).toBeNull();
    }
  });

  it("Guard 4: blocks direct writes to secrets, .git, and build/generated outputs plus reading/copying secrets", () => {
    for (const tool_input of [
      { file_path: ".env.local", content: "SECRET=1" },
      { file_path: ".dev.vars", content: "SECRET=1" },
      { file_path: "worker/.dev.vars", content: "SECRET=1" },
      { file_path: ".git/config", content: "x" },
      { file_path: "out/index.html", content: "x" },
      { file_path: "src/generated/sitemap-dates.json", content: "{}" },
      { file_path: "shared/data/stablecoins/coins.generated.json", content: "{}" },
      { command: "echo x > out/file" },
      { command: "echo bad >& .env" },
      { command: "echo bad >&.env" },
      { command: "echo bad &> .env" },
      { command: "echo bad &>> .env" },
      { command: "touch .env.example.local" },
      { command: "rm -rf .next/file" },
      { command: "rm -rf out .env.local" },
      { command: "cat .env.local" },
      { command: "head worker/.dev.vars" },
      { command: "cp .env.local /tmp/leak" },
    ]) {
      expect(buildPreToolUseHookOutput({ tool_input }), JSON.stringify(tool_input)).toMatchObject(BLOCKED);
    }

    for (const tool_input of [
      { file_path: ".env.example", content: "FOO=\n" },
      { command: "touch .env.example" },
      { command: "cd docs && ls 2>/dev/null | head" },
      { command: "cd docs && ls 2>&1 | head" },
      { command: "cd docs && ls > /tmp/pharos-hook-out.txt | head" },
      { command: 'node -e \'writeFileSync("docs/out/data", "build out of tree")\'' },
    ]) {
      expect(buildPreToolUseHookOutput({ tool_input }), JSON.stringify(tool_input)).toEqual({});
    }
  });

  it("Guard 5: blocks editing applied numbered migrations and destructive/unreviewed migration SQL", () => {
    const appliedMigration = "worker/migrations/0329_d1_read_scan_indexes.sql";
    expect(buildPreToolUseHookOutput({ tool_input: { file_path: appliedMigration, content: "-- edit" } })).toMatchObject(BLOCKED);

    const marker = "-- pharos:reviewed-dml #42";
    const patch = (sql: string, other: string, path = "docs/example.md") => ({
      patch: `*** Begin Patch\n*** Add File: worker/migrations/9999_new.sql\n+${sql}\n*** Update File: ${path}\n+${other}\n*** End Patch`,
    });

    expect(buildPreToolUseHookOutput({ tool_input: patch("CREATE TABLE t(id);", "DROP TABLE t;") })).toEqual({});
    expect(buildPreToolUseHookOutput({ tool_input: patch(`${marker}\n+DELETE FROM t;`, "DROP TABLE t;") })).toEqual({});
    expect(buildPreToolUseHookOutput({ tool_input: patch("DELETE FROM t;", marker) })).toMatchObject(BLOCKED);
    expect(buildPreToolUseHookOutput({ tool_input: patch(`${marker}\n+DROP TABLE t;`, "") })).toMatchObject(BLOCKED);
    expect(buildPreToolUseHookOutput({ tool_input: patch(marker, "DELETE FROM t;", "worker/migrations/9998_other.sql") })).toMatchObject(BLOCKED);
    expect(buildPreToolUseHookOutput({ tool_input: patch(`/*\n+${marker}\n+*/\n+DELETE FROM t;`, "") })).toMatchObject(BLOCKED);
  });
});

describe("malformed hook input fail-closed", () => {
  it.each([
    ["empty", ""],
    ["truncated", '{"tool_name": "Bash", "tool_inp'],
    ["non-object", '"text"'],
    ["array", "[]"],
  ])("denies a %s payload in both enforcement modes", async (_label, payload) => {
    const preToolUse = await runHookInProcess("pre-tool-use", payload);
    expect(preToolUse.status).toBe(2);
    expect(JSON.parse(preToolUse.stdout)).toMatchObject({ decision: "block", hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } });
    expect(preToolUse.stderr).toContain("[rule:malformed-hook-input]");

    const permission = await runHookInProcess("permission-request", payload);
    expect(permission.status).toBe(2);
    expect(JSON.parse(permission.stdout)).toMatchObject({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny" } } });
  });

  it("keeps malformed stdin denial at the permission-request process boundary", () => {
    const result = runHookCliProcess("permission-request", '{"tool_name": "Bash", "tool_inp');
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny" } } });
    expect(result.stderr).toContain("[rule:malformed-hook-input]");
  });
});

describe("hook diagnostics", () => {
  it.each(["symlink", "hardlink", "fifo"])("does not write or block on a diagnostic %s", async (kind) => {
    const directory = mkdtempSync(join(tmpdir(), "pharos-hook-diagnostics-link-"));
    const target = join(directory, "target");
    const diagnosticsPath = join(directory, "diagnostics");
    writeFileSync(target, "unchanged");
    try {
      if (kind === "symlink") symlinkSync(target, diagnosticsPath);
      else if (kind === "hardlink") linkSync(target, diagnosticsPath);
      else execFileSync("mkfifo", [diagnosticsPath]);
      const result = await runHookInProcess("pre-tool-use", "{}", { PHAROS_HOOK_DIAGNOSTICS: "1", PHAROS_HOOK_DIAGNOSTICS_FILE: diagnosticsPath });
      expect(result.status).toBe(0);
      expect(readFileSync(target, "utf8")).toBe("unchanged");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("writes one secret-free record per hook invocation", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pharos-hook-diagnostics-on-"));
    const diagnosticsPath = join(directory, "hook-diagnostics.jsonl");
    const env = { PHAROS_HOOK_DIAGNOSTICS: "1", PHAROS_HOOK_DIAGNOSTICS_FILE: diagnosticsPath };
    const secrets = ["SECRET_ARGUMENT_91", "SECRET_CONTENT_52", "SECRET_SESSION_73"];
    const command = `git reset --hard HEAD ${secrets[0]}`;

    try {
      const results = [
        await runHookInProcess("pre-tool-use", JSON.stringify({ hook_event_name: "PreToolUse", session_id: secrets[2], tool_name: "Bash", tool_input: { command } }), env),
        await runHookInProcess("permission-request", JSON.stringify({ session_id: secrets[2], cwd: process.cwd(), model: "codex", hookEventName: "PermissionRequest", toolName: "Bash", toolInput: { command } }), env),
        await runHookInProcess("pre-tool-use", JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: ".env.local", content: secrets[1] }, session_id: secrets[2] }), env),
        await runHookInProcess("session-start", JSON.stringify({ hook_event_name: "SessionStart", session_id: secrets[2] }), env, ["--base", "HEAD", "--head", "HEAD"]),
      ];
      const contents = readFileSync(diagnosticsPath, "utf8");
      const records = contents.trim().split("\n").map((line) => JSON.parse(line));

      expect(results.every((result) => result.status === 0)).toBe(true);
      expect(records).toHaveLength(4);
      expect(records[0]).toMatchObject({ harness: "claude", event: "PreToolUse", tool: "Bash", decision: "deny", rule: "git-destructive", pathsProtected: 0 });
      expect(records[1]).toMatchObject({ harness: "codex", event: "PermissionRequest", tool: "Bash", decision: "deny", rule: "git-destructive" });
      expect(records[2]).toMatchObject({ event: "PreToolUse", tool: "Write", decision: "deny", rule: "protected-write" });
      expect(records[3]).toMatchObject({ harness: "unknown", event: "SessionStart", tool: null, decision: "none", rule: null });
      expect(records[0].ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(records[0].commandDigest).toMatch(/^[0-9a-f]{12}$/);
      expect(contents).not.toContain(command);
      for (const secret of secrets) expect(contents).not.toContain(secret);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it("keeps the hook decision and exit status when diagnostics cannot be written", () => {
    const directory = mkdtempSync(join(tmpdir(), "pharos-hook-diagnostics-failure-"));
    try {
      const result = runHookCliProcess(
        "pre-tool-use",
        JSON.stringify({ tool_name: "Bash", tool_input: { command: HARD_RESET } }),
        { ...process.env, PHAROS_HOOK_DIAGNOSTICS: "1", PHAROS_HOOK_DIAGNOSTICS_FILE: directory },
      );
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject(BLOCKED);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });
});

describe("PermissionRequest & plain-Node parity", () => {
  it.each([
    ["production deploys", { command: "npx wrangler versions deploy" }, "Production deploy permission is denied"],
    ["remote D1 mutations", { command: `${REMOTE_D1} --command 'update prices set value = 1'` }, "Remote D1 mutation permission is denied"],
    ["git reset", { command: HARD_RESET }, ""],
    ["git clean", { command: "git clean -fd" }, ""],
    ["protected command write", { command: "rm .env.local" }, ""],
    ["unsafe migration SQL", { file_path: "worker/migrations/9999_permission.sql", content: "DROP TABLE stablecoin_snapshots;" }, ""],
    ["subshell guarded command", { command: "echo $(git reset --hard HEAD)" }, ""],
  ] as const)("denies %s in both PreToolUse and PermissionRequest", (_label, tool_input, message) => {
    expect(buildPreToolUseHookOutput({ tool_input })).toMatchObject(PRE_DENY);
    expect(buildPermissionRequestHookOutput({ tool_input })).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: message ? expect.stringContaining(message) : expect.any(String) },
      },
    });
  });

  it.each(["git clean -fd --dry-run", `${REMOTE_D1} --command 'select 1'`])("allows safe command in both modes: %s", (command) => {
    expect(preToolCommand(command)).toEqual({});
    expect(permissionRequest(command)).toEqual({});
  });

  it.each(["pre-tool-use", "permission-request", "PreToolUse", "PermissionRequest"] as const)(
    "matches %s JSON with TypeScript disabled",
    async (hook) => {
      for (const input of ["{", JSON.stringify({ command: "git push -f" }), JSON.stringify({ command: "rm -rf out" })]) {
        const args = [`--hook=${hook}`];
        const fast = spawnSync(
          process.execPath,
          ["--no-experimental-strip-types", "scripts/ci/pharos-hook-fast.mjs", ...args],
          { input, encoding: "utf8" },
        );
        const contract = await runContractCli(args, { readStdin: () => input });
        expect(fast.status).toBe(contract.status);
        expect(JSON.parse(fast.stdout)).toEqual(JSON.parse(contract.stdout));
      }
    },
  );
});

describe("repo hook config", () => {
  it("upgrades managed hooks in place, preserving custom commands and their state indices", () => {
    const dir = mkdtempSync(join(tmpdir(), "pharos-merge-"));
    const hooksPath = join(dir, "hooks.json");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const legacy = buildHookConfig("codex", true);
      const custom = { type: "command", command: "local-check", timeout: 7 };
      legacy.hooks.PreToolUse[0].hooks.unshift(custom);
      legacy.hooks.PreToolUse.unshift({ matcher: "custom", hooks: [custom] });
      writeFileSync(hooksPath, JSON.stringify({ local: true, ...legacy }));
      const options = { install: true, hooksPath, configPath: join(dir, "config.toml") };
      expect(runAgentHookSetup(options)).toBe(0);
      const updated = readFileSync(hooksPath, "utf8");
      expect(JSON.parse(updated)).toMatchObject({
        local: true,
        hooks: {
          PreToolUse: [
            { matcher: "custom", hooks: [custom] },
            { hooks: [custom, { command: expect.stringContaining("pharos-hook-fast.mjs") }] },
          ],
        },
      });
      expect(getCodexHookStates(hooksPath)).toContainEqual(expect.objectContaining({
        event: "PreToolUse", eventIndex: 1, hookIndex: 1,
      }));
      expect(runAgentHookSetup(options)).toBe(0);
      expect(readFileSync(hooksPath, "utf8")).toBe(updated);
      writeFileSync(hooksPath, "{");
      expect(() => runAgentHookSetup(options)).toThrow();
      expect(readFileSync(hooksPath, "utf8")).toBe("{");
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wires only the PreToolUse guards without SessionStart", () => {
    const config = JSON.parse(readFileSync(resolve(process.cwd(), ".claude/settings.json"), "utf8"));
    expect(config).toEqual(buildHookConfig("claude"));
    expect(config.hooks.SessionStart).toBeUndefined();
    expect(config.hooks.PreToolUse[0].hooks[0].timeout).toBe(5);
    expect(config.hooks.PreToolUse[0].hooks[0].command).toContain("--hook=pre-tool-use");
    expect(config.hooks.PreToolUse[0].hooks).toHaveLength(1);
    expect(config.hooks.PreToolUse).toHaveLength(1);
    expect(config.hooks.PreToolUse[0].matcher).toBe("Bash|Edit|MultiEdit|Write");
    expect(config.hooks.UserPromptSubmit).toBeUndefined();
    expect(config.hooks.PostToolUse).toBeUndefined();
    expect(config.hooks.PostToolBatch).toBeUndefined();
  });
});

describe("compact agent:route, --symbol, --blast-radius, --why, --test, runbooks & skills", () => {
  it("emits compact ≤2 KB default output with V9 digest status and expands on --with-checks", async () => {
    const rotating = await runContractCli(["--file", "shared/lib/supply.ts"]);
    expect(rotating.status).toBe(0);
    expect(Buffer.byteLength(rotating.stdout, "utf8")).toBeLessThanOrEqual(2048);
    expect(rotating.stdout.split("\n")[1]).toContain("V9 digest: rotates");
    expect(rotating.stdout).toContain("Run: npm run check:focused -- --file 'shared/lib/supply.ts'");

    // Catalog decoders and upstream entity inputs must also report V9 digest rotation; non-data tooling stays neutral
    for (const v9Path of [
      "shared/types/worker-catalog.ts",
      "worker/src/lib/full-stablecoin-catalog.ts",
      "shared/data/entities/entities.json",
    ]) {
      const res = await runContractCli(["--file", v9Path, "--json"]);
      expect(res.status).toBe(0);
      expect(JSON.parse(res.stdout).v9Digest.status).toBe("rotates");
    }
    for (const neutralPath of ["package.json", "scripts/lib/cli-args.mjs"]) {
      const res = await runContractCli(["--file", neutralPath, "--json"]);
      expect(res.status).toBe(0);
      expect(JSON.parse(res.stdout).v9Digest.status).toBe("neutral");
    }

    const neutral = await runContractCli(["--file", "docs/testing.md"]);
    expect(neutral.status).toBe(0);
    expect(neutral.stdout).toContain("V9 digest: neutral");

    const expanded = await runContractCli(["--file", "shared/lib/supply.ts", "--with-checks", "--blast-radius", "--json"]);
    expect(expanded.status).toBe(0);
    const expandedJson = JSON.parse(expanded.stdout) as { checks: string[]; blastRadius: { suiteCount: number; sampleSuites: string[] } };
    expect(expandedJson.checks.length).toBeGreaterThan(0);
    expect(expandedJson.blastRadius.suiteCount).toBeGreaterThan(0);
    expect(expandedJson.blastRadius.sampleSuites.length).toBeGreaterThan(0);
  });

  it("supports --symbol AST lookup across shared/, --blast-radius, --why, and --test provenance", async () => {
    const sym = await runContractCli(["--symbol", "getCirculatingRawOrNull", "--json"]);
    expect(sym.status).toBe(0);
    const symJson = JSON.parse(sym.stdout) as {
      changedFiles: string[];
      symbolMatches: Array<{ file: string; kind: string; name: string }>;
      v9Digest: { status: string };
    };
    expect(symJson.changedFiles).toContain("shared/lib/supply.ts");
    expect(symJson.symbolMatches).toContainEqual(expect.objectContaining({
      file: "shared/lib/supply.ts",
      name: "getCirculatingRawOrNull",
    }));
    expect(symJson.v9Digest.status).toBe("rotates");

    const whyBr = await runContractCli(["--file", "shared/lib/supply.ts", "--blast-radius", "--why", "--json"]);
    expect(whyBr.status).toBe(0);
    const whyJson = JSON.parse(whyBr.stdout) as {
      blastRadius: { suiteCount: number };
      why: Array<{ kind: string; target: string }>;
    };
    expect(whyJson.blastRadius.suiteCount).toBeGreaterThan(0);
    expect(whyJson.why.some((entry) => entry.kind === "v9-digest" && entry.target === "rotates")).toBe(true);

    const testProv = await runContractCli(["--test", "scripts/__tests__/pharos-change-contract.test.ts", "--json"]);
    expect(testProv.status).toBe(0);
    const provJson = JSON.parse(testProv.stdout) as {
      declaredSources: string[];
      directDependencies: string[];
      familyChecks: string[];
    };
    expect(provJson.declaredSources.length).toBeGreaterThan(0);
    expect(provJson.directDependencies).toContain("scripts/ci/pharos-change-contract.ts");
  });

  it("routes optional runbooks[].sources when present and parses skill metadata.paths frontmatter", async () => {
    const {
      parseSkillPathsFrontmatter,
      selectRelevantRunbooks,
      suggestSkillsForFiles,
    } = await import("../lib/change-contract-routing.ts");

    const declaredRunbooks = [
      { path: "docs/runbooks/a.md", label: "A", kind: "symptom" as const, sources: ["worker/src/cron/yield-*.ts"] },
      { path: "docs/runbooks/b.md", label: "B", kind: "procedure" as const, sources: ["shared/lib/depeg-*.ts"] },
    ];
    const matched = selectRelevantRunbooks(["worker/src/cron/yield-sync.ts"], declaredRunbooks, new Map());
    expect(matched.map((r) => r.path)).toEqual(["docs/runbooks/a.md"]);

    const yamlList = "---\nname: demo\ndescription: Demo. Use x. Not for y.\nmetadata:\n  paths:\n    - shared/lib/supply.ts\n    - shared/data/stablecoins/**\n---\n";
    const yamlStr = "---\nname: demo\ndescription: Demo. Use x. Not for y.\nmetadata:\n  paths: shared/lib/supply.ts, docs/testing.md\n---\n";
    expect(parseSkillPathsFrontmatter(yamlList)).toEqual(["shared/lib/supply.ts", "shared/data/stablecoins/**"]);
    expect(parseSkillPathsFrontmatter(yamlStr)).toEqual(["shared/lib/supply.ts", "docs/testing.md"]);

    const dir = mkdtempSync(join(tmpdir(), "pharos-skills-routing-"));
    try {
      const { mkdirSync } = await import("node:fs");
      mkdirSync(join(dir, ".agents/skills/supply-skill"), { recursive: true });
      writeFileSync(join(dir, ".agents/skills/supply-skill/SKILL.md"), yamlStr);
      expect(suggestSkillsForFiles(["shared/lib/supply.ts"], dir)).toEqual(["supply-skill"]);
      expect(suggestSkillsForFiles(["worker/src/index.ts"], dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
