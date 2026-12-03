import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import type { CommandResult, SpawnCommand } from "../lib/command-runner.mts";
import {
  createExecutionUnit,
  createSpawnCommand,
  runParallelExecutionUnits,
  runShellCommand,
  runSpawnCommand,
} from "../lib/command-runner.mts";
import { assertPinnedRuntime } from "../lib/runtime-guard.mts";

describe("command runner", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([true, false])("preserves parent cancellation with initiallyAborted=%s", async (initiallyAborted) => {
    const controller = new AbortController();
    const runCommandImpl = vi.fn(() => { controller.abort(); return 0; });
    if (initiallyAborted) controller.abort();
    const result = await runParallelExecutionUnits([
      createExecutionUnit(["first"]), createExecutionUnit(["queued"]),
    ], { reporter: {}, maxParallel: 1, signal: controller.signal, runCommandImpl });

    expect(result).toMatchObject({ status: 130, aborted: true, failedCmd: null, failures: [] });
    expect(runCommandImpl.mock.calls).toHaveLength(initiallyAborted ? 0 : 1);
    expect(result.results.map((entry) => entry.unit.commands)).toEqual(initiallyAborted ? [] : [["first"]]);
    expect(result.results.map((entry) => entry.status)).toEqual(initiallyAborted ? [] : [0]);
  });

  it("keeps an aborted empty selection neutral", async () => {
    const runCommandImpl = vi.fn(() => 0);
    const result = await runParallelExecutionUnits([], {
      reporter: {}, signal: AbortSignal.abort(), runCommandImpl,
    });
    expect(result).toEqual({ status: 0, aborted: false, failedCmd: null, failures: [], results: [] });
    expect(runCommandImpl).not.toHaveBeenCalled();
  });

  it("retains a non-aborted failure over parent cancellation and omitted units", async () => {
    const controller = new AbortController();
    const runCommandImpl = vi.fn(() => { controller.abort(); return { status: 7, aborted: false }; });
    const result = await runParallelExecutionUnits([
      createExecutionUnit(["fail"]), createExecutionUnit(["queued"]),
    ], { reporter: {}, maxParallel: 1, signal: controller.signal, runCommandImpl });
    expect(result).toMatchObject({ status: 7, aborted: false, failedCmd: "fail" });
    expect(result.failures.map((entry) => entry.failedCmd)).toEqual(["fail"]);
    expect(result.results.map((entry) => entry.unit.commands)).toEqual([["fail"]]);
    expect(runCommandImpl).toHaveBeenCalledTimes(1);
  });

  it("settles aborted siblings after a rejecting parallel runner", async () => {
    const error = new Error("runner rejected");
    let settled = false;
    const units = [createExecutionUnit(["throw"]), createExecutionUnit(["wait"])];
    const options = {
      reporter: {},
      runCommandImpl: async (cmd: string, _env?: Record<string, string>, { signal }: { signal?: AbortSignal } = {}) => {
        if (cmd === "throw") throw error;
        return new Promise<number>((resolve) => {
          signal?.addEventListener("abort", () => {
            queueMicrotask(() => { settled = true; resolve(130); });
          }, { once: true });
        });
      },
    };
    const result = await runParallelExecutionUnits(units, options);
    expect(result).toMatchObject({ status: 1, failedCmd: "throw", error });
    expect(settled).toBe(true);
  });

  it("kills a real parallel sibling before returning a missing-executable failure", async () => {
    const root = mkdtempSync(join(tmpdir(), "command-cleanup-"));
    const server = createServer();
    const teardown = new AbortController();
    let socket: Socket | undefined;
    let siblingResult: CommandResult | undefined;
    let siblingRun: Promise<CommandResult> | undefined;
    let watchdog: NodeJS.Timeout | undefined;
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const ready = new Promise<void>((resolve, reject) => {
        // Real-process readiness needs a wall-clock watchdog; successful runs never wait for it.
        watchdog = setTimeout(() => reject(new Error("Child readiness watchdog expired")), 3000);
        server.once("connection", (connection) => {
          socket = connection;
          connection.once("data", () => { clearTimeout(watchdog); resolve(); });
        });
      });
      const missing = createSpawnCommand(join(root, "missing-executable"), []);
      const sibling = createSpawnCommand(process.execPath, ["-e",
        `require('node:net').connect(${(server.address() as AddressInfo).port}, '127.0.0.1', function () { this.write('ready'); });`,
      ]);
      const units = [createExecutionUnit([missing]), createExecutionUnit([sibling])];
      const options = {
        reporter: {},
        runCommandImpl: async (command: SpawnCommand, env?: Record<string, string>, { signal }: { signal?: AbortSignal } = {}) => {
          if (command === missing) {
            await ready;
            return runSpawnCommand(command, env, { signal });
          }
          siblingRun = runSpawnCommand(command, env, {
            signal: AbortSignal.any([signal!, teardown.signal]),
          });
          siblingResult = await siblingRun;
          return siblingResult;
        },
      };
      const result = await runParallelExecutionUnits(units, options);
      expect(result).toMatchObject({ status: 1, failedCmd: missing.cmd, error: { code: "ENOENT" } });
      // runSpawnCommand settles a successfully spawned child on close, not on abort.
      expect(siblingResult).toMatchObject({ status: 130, aborted: true, signal: "SIGTERM" });
    } finally {
      clearTimeout(watchdog);
      teardown.abort();
      await siblingRun;
      socket?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("continues after thrown failures when explicitly requested and removes the outer abort listener", async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const calls: string[] = [];
    const result = await runParallelExecutionUnits([
      createExecutionUnit(["throw"]), createExecutionUnit(["next"]),
    ], {
      reporter: {}, continueOnError: true, maxParallel: 1, signal: controller.signal,
      runCommandImpl: (cmd: string) => { calls.push(cmd); if (cmd === "throw") throw new Error("failure"); return 0; },
    });
    expect(calls).toEqual(["throw", "next"]);
    expect(result.failures).toHaveLength(1);
    expect(result.results.map((entry) => entry.status)).toEqual([1, 0]);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("returns every independent result without terminating after failures", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await runParallelExecutionUnits(
      [
        createExecutionUnit(["first"], { id: "first" }),
        createExecutionUnit(["second"], { id: "second" }),
        createExecutionUnit(["third"], { id: "third" }),
      ],
      {
        continueOnError: true,
        label: "aggregate",
        runCommandImpl: (cmd) => ({ status: cmd === "second" ? 6 : 0, aborted: false }),
      },
    );

    expect(result.status).toBe(6);
    expect(result.failures).toHaveLength(1);
    expect(result.results.map((item) => item.unit.id)).toEqual(["first", "second", "third"]);
    expect(result.results.map((item) => item.status)).toEqual([0, 6, 0]);
  });

  it("does not classify aborted parallel siblings as root failures", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await runParallelExecutionUnits(
      [createExecutionUnit(["fail"], { id: "fail" }), createExecutionUnit(["wait"], { id: "wait" })],
      {
        label: "abort-classification",
        runCommandImpl: (cmd, _env, { signal } = {}) => {
          if (cmd === "fail") return Promise.resolve({ status: 7, aborted: false });
          return new Promise((resolve) => {
            signal?.addEventListener("abort", () => resolve({ status: 130, aborted: true }));
          });
        },
      },
    );

    expect(result.failures.map((item) => item.unit.id)).toEqual(["fail"]);
    expect(result.results.find((item) => item.unit.id === "wait")).toMatchObject({ aborted: true, status: 130 });
  });

  it("returns an aborted result without spawning when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(runShellCommand("exit 0", {}, { signal: controller.signal })).resolves.toEqual({
      status: 130,
      aborted: true,
    });
  });

  it("merges extra environment into real shell commands", async () => {
    await expect(
      runShellCommand("node -e 'process.exit(process.env.COMMAND_RUNNER_TEST === \"yes\" ? 0 : 9)'", {
        COMMAND_RUNNER_TEST: "yes",
      }),
    ).resolves.toEqual({ status: 0, aborted: false });
  });

  it("returns real shell command failure statuses", async () => {
    await expect(runShellCommand("node -e 'process.exit(6)'")).resolves.toEqual({ status: 6, aborted: false });
  });

  it("runs structured commands directly and can capture their output", async () => {
    const command = { ...createSpawnCommand(process.execPath, ["-e", "process.stdout.write('ok')"]), captureOutput: true };
    await expect(runSpawnCommand(command)).resolves.toEqual({ status: 0, aborted: false, output: "ok" });
  });
});

const roots: string[] = [];

function fixtureRoot(pin = "24.16.0"): string {
  const root = mkdtempSync(join(tmpdir(), "pharos-runtime-"));
  roots.push(root);
  writeFileSync(join(root, ".nvmrc"), `${pin}\n`);
  return root;
}

describe("pinned readiness runtime", () => {
  afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

  it.each(["26.10.0", "24.16.1", "25.0.0"])("rejects Node %s before readiness", (node) => {
    expect(() => assertPinnedRuntime({ node, npm: "11.13.0" }, fixtureRoot()))
      .toThrow(/Node 24\.16\.0 exactly.*mise settings add idiomatic_version_file_enable_tools node && mise install/);
  });

  it.each(["12.2.0", "10.9.0", "unknown"])("rejects npm %s with provisioning guidance", (npm) => {
    expect(() => assertPinnedRuntime({ node: "24.16.0", npm }, fixtureRoot()))
      .toThrow(/npm 11\.x.*mise.*mise install/);
  });

});
