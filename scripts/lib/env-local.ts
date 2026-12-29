import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseEnv } from "node:util";

const repo = resolve(import.meta.dirname, "../..");

/** Prefer this checkout. A linked worktree may inherit the main checkout's file. */
export function readEnvLocal(root = repo): Record<string, string> | undefined {
  const read = (dir: string) => {
    try {
      const entries = parseEnv(readFileSync(resolve(dir, ".env.local"), "utf8"));
      return Object.fromEntries(Object.entries(entries).filter((pair): pair is [string, string] => pair[1] !== undefined));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return undefined;
    }
  };
  const local = read(root);
  if (local) return local;
  let main: string;
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000,
    }).trim();
    main = dirname(common);
  } catch { return undefined; }
  return main === resolve(root) ? undefined : read(main);
}

export function readEnvKey(key: string, root = repo) {
  return process.env[key]?.trim() || readEnvLocal(root)?.[key]?.trim() || undefined;
}

/** Compatibility for commands whose dependencies consume process.env. */
export function loadRepoEnvLocal(root = repo) {
  for (const [key, value] of Object.entries(readEnvLocal(root) ?? {})) {
    if (value !== undefined) process.env[key] ??= value;
  }
}
