import type { execFileSync } from "node:child_process";

export type TestEnv = Record<string, string | undefined>;

export type TestExecFileSync = (
  cmd: string,
  args: readonly string[],
  options?: {
    encoding?: BufferEncoding;
    stdio?: "ignore" | "inherit" | "pipe" | "overlapped";
  },
) => string | Buffer;

export function testEnv(values: TestEnv = {}): NodeJS.ProcessEnv {
  return values as NodeJS.ProcessEnv;
}

export function mockExecFileSync(impl: TestExecFileSync): typeof execFileSync {
  return impl as unknown as typeof execFileSync;
}

export function mockConsole(impl: Partial<Pick<Console, "error" | "log" | "warn">>): Console {
  return { ...console, ...impl };
}

export function mockFsImpl(impl: {
  existsSync?: (path: string) => boolean;
  readFileSync?: (path: string) => string;
}): typeof import("node:fs") {
  return impl as unknown as typeof import("node:fs");
}
