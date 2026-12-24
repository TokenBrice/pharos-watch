import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import {
  createD1Client,
  sqlString,
  type D1Client,
  type D1Target,
  type RemoteD1Client,
} from "../../../scripts/lib/remote-d1";

export { sqlString, type RemoteD1Client };

const WORKER_CWD = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Serialize a nullable JavaScript value as a SQL literal; non-finite numbers are refused. */
export function sqlValue(value: unknown): string {
  if (value == null) return "NULL";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Refusing to serialize a non-finite SQL number");
    return String(value);
  }
  return sqlString(String(value));
}

export function createWorkerD1Client(
  database: string,
  target: D1Target = "remote",
  options: { cwd?: string; failedSqlDirectory?: string } = {},
): D1Client {
  return createD1Client(database, {
    cwd: options.cwd ?? WORKER_CWD,
    maxBuffer: 64 * 1024 * 1024,
    target,
    failedSqlDirectory: options.failedSqlDirectory,
  });
}

export function createRemoteD1Client(database: string, options: { failedSqlDirectory?: string } = {}): RemoteD1Client {
  return createWorkerD1Client(database, "remote", options);
}

/** Current D1 Time Travel bookmark; capture fails closed instead of returning an unusable restore point. */
export function readCurrentTimeTravelBookmark(database: string): string {
  const result: unknown = JSON.parse(execFileSync("npx", ["wrangler", "d1", "time-travel", "info", database, "--json"], {
    cwd: WORKER_CWD, encoding: "utf8", stdio: "pipe", maxBuffer: 1024 * 1024,
  }));
  if (result == null || typeof result !== "object" || !("bookmark" in result) ||
      typeof result.bookmark !== "string" || result.bookmark.trim().length === 0) {
    throw new Error("Time Travel restore point capture returned no bookmark; no writes");
  }
  return result.bookmark;
}
