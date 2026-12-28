import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { allocatePort } from "../lib/smoke-runtime.mjs";
import { ensureCompactLogosForDev } from "../maintenance/dev";

const nonLoopbackAddress = Object.values(networkInterfaces()).flat()
  .find((address) => address?.family === "IPv4" && !address.internal)?.address;

async function startProxy(port: number, upstream: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["--import", "tsx", "scripts/maintenance/dev-api-proxy.ts"], {
    cwd: resolve(import.meta.dirname, "../.."),
    env: { ...process.env, SITE_API_SHARED_SECRET: "local-fixture-only", DEV_PROXY_PORT: String(port), DEV_PROXY_UPSTREAM: upstream },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`Proxy exited during startup: ${code}`)));
      let output = "";
      child.stdout!.on("data", (chunk) => {
        output += chunk.toString();
        if (output.includes(" → ")) resolve();
      });
    });
    return child;
  } catch (error) {
    child.kill("SIGTERM");
    throw error;
  }
}

async function stopProxy(child: ChildProcess): Promise<void> {
  if (child.exitCode != null || child.signalCode != null) return;
  const stopped = once(child, "exit");
  child.kill("SIGTERM");
  await stopped;
}

describe("dev-api-proxy", () => {
  it("fails before listening and explains both secret-free workflows when the secret is absent", () => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/maintenance/dev-api-proxy.ts"], {
      cwd: resolve(import.meta.dirname, "../.."), encoding: "utf8", timeout: 10_000,
      env: { ...process.env, SITE_API_SHARED_SECRET: " ", DEV_PROXY_UPSTREAM: "", DEV_PROXY_PORT: "3001" },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Set SITE_API_SHARED_SECRET in .env.local");
    expect(result.stderr).toContain("npm run dev -- --offline-replay");
    expect(result.stderr).toContain("npm run preview:agent");
  });

  it("routes Next to an ephemeral replay instead of spawning the authenticated proxy", async () => {
    const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
    const spawnNext = vi.fn().mockReturnValue(child);
    const close = vi.fn();
    vi.resetModules();
    vi.doMock("node:child_process", () => ({ spawn: spawnNext }));
    vi.doMock("../maintenance/generate-compact-logos", () => ({
      generateCompactLogos: vi.fn(async () => ({ ok: true, problems: [], generated: 0, pruned: [], bytesOriginal: 0, bytesCompact: 0 })),
    }));
    vi.doMock("../maintenance/preview-agent", () => ({
      startReplay: async () => ({ port: 4321, origin: "http://127.0.0.1:4321", close }),
    }));
    const on = vi.spyOn(process, "on").mockReturnValue(process);
    try {
      const { runDev } = await import("../maintenance/dev");
      await runDev(["--offline-replay"]);
      expect(spawnNext).toHaveBeenCalledExactlyOnceWith("next", ["dev", "--webpack"], expect.objectContaining({
        env: expect.objectContaining({ DEV_PROXY_PORT: "4321", NEXT_PUBLIC_API_BASE: "", NEXT_PUBLIC_FORCE_SITE_DATA_PROXY: "false" }),
      }));
      on.mock.calls.find(([name]) => name === "SIGINT")?.[1]("SIGINT");
      expect(close).toHaveBeenCalledOnce();
      expect(child.kill).toHaveBeenCalledWith("SIGINT");
    } finally {
      vi.doUnmock("../maintenance/preview-agent");
      vi.doUnmock("../maintenance/generate-compact-logos");
      vi.doUnmock("node:child_process");
      vi.restoreAllMocks();
      vi.resetModules();
    }
  });

  it.each([[0, false], [1, false], [1, true]] as const)("signals survivors before child %i spawn failure exits (proxy skipped: %s)", async (failed, skipped) => {
    const children = [0, 1].map(() => Object.assign(new EventEmitter(), { kill: vi.fn() }));
    const stopped = new Error("supervisor exited");
    vi.resetModules();
    vi.doMock("node:child_process", () => ({ spawn: vi.fn().mockReturnValueOnce(children[0]).mockReturnValueOnce(children[1]) }));
    vi.doMock("../maintenance/generate-compact-logos", () => ({
      generateCompactLogos: vi.fn(async () => ({ ok: true, problems: [], generated: 0, pruned: [], bytesOriginal: 0, bytesCompact: 0 })),
    }));
    vi.spyOn(process, "on").mockReturnValue(process);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      children.forEach((child, index) => {
        if (index === failed || (index === 0 && skipped)) expect(child.kill).not.toHaveBeenCalled();
        else expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
      });
      throw stopped;
    });
    try {
      const { runDev } = await import("../maintenance/dev");
      await runDev([]);
      if (skipped) {
        children[0].emit("exit", 0, null);
        expect(exit).not.toHaveBeenCalled();
        expect(children[1].kill).not.toHaveBeenCalled();
      }
      expect(() => children[failed].emit("error", new Error("spawn unavailable"))).toThrow(stopped);
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    } finally {
      vi.doUnmock("../maintenance/generate-compact-logos");
      vi.doUnmock("node:child_process");
      vi.restoreAllMocks();
      vi.resetModules();
    }
  });

  it("regenerates compact logos when a variant is missing, a source is newer, or the map is missing, and skips when fresh", async () => {
    const root = mkdtempSync(join(tmpdir(), "dev-compact-logos-"));
    const paths = {
      logosDir: join(root, "public/logos"),
      compactDir: join(root, "public/logos/compact"),
      chainsDir: join(root, "public/chains"),
      compactChainsDir: join(root, "public/chains/compact"),
      mapPath: join(root, "src/lib/logo-variants.generated.json"),
    };
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      mkdirSync(paths.compactDir, { recursive: true });
      mkdirSync(paths.compactChainsDir, { recursive: true });
      mkdirSync(join(root, "src/lib"), { recursive: true });

      const tSource = new Date("2026-12-01T00:00:00.000Z");
      const tOutput = new Date("2026-12-02T00:00:00.000Z");
      const tNewer = new Date("2026-12-03T00:00:00.000Z");

      const writeTimed = (filePath: string, content: string, time: Date) => {
        writeFileSync(filePath, content);
        utimesSync(filePath, time, time);
      };

      const seedFresh = () => {
        writeTimed(join(paths.logosDir, "usdc.png"), "logo", tSource);
        writeTimed(join(paths.chainsDir, "ethereum.png"), "chain", tSource);
        writeTimed(join(paths.compactDir, "usdc.webp"), "w32", tOutput);
        writeTimed(join(paths.compactDir, "usdc-100.webp"), "w100", tOutput);
        writeTimed(join(paths.compactChainsDir, "ethereum.webp"), "c56", tOutput);
        writeTimed(join(paths.compactChainsDir, "ethereum-100.webp"), "c100", tOutput);
        writeTimed(paths.mapPath, JSON.stringify({
          "/chains": { sizes: [56, 100], sources: ["ethereum.png"] },
          "/logos": { sizes: [32, 100], sources: ["usdc.png"] },
        }), tOutput);
      };

      const generate = vi.fn(async () => ({
        ok: true, problems: [], generated: 4, pruned: [], bytesOriginal: 100, bytesCompact: 40,
      }));

      // Fresh populated dirs + map: skip regeneration.
      seedFresh();
      expect(await ensureCompactLogosForDev(paths, generate)).toBe(false);
      expect(generate).not.toHaveBeenCalled();

      // (a) Populated dirs with one missing mapped variant: must regenerate.
      rmSync(join(paths.compactDir, "usdc-100.webp"));
      expect(await ensureCompactLogosForDev(paths, generate)).toBe(true);
      expect(generate).toHaveBeenCalledTimes(1);

      // (b) Populated dirs with a changed/newer source logo: must regenerate.
      seedFresh();
      writeTimed(join(paths.logosDir, "usdc.png"), "updated-logo", tNewer);
      expect(await ensureCompactLogosForDev(paths, generate)).toBe(true);
      expect(generate).toHaveBeenCalledTimes(2);

      // (c) Populated dirs with missing logo-variants.generated.json map: must regenerate.
      seedFresh();
      rmSync(paths.mapPath);
      expect(await ensureCompactLogosForDev(paths, generate)).toBe(true);
      expect(generate).toHaveBeenCalledTimes(3);

      // Verify dev:next invokes compact-logo ensure before starting Next.
      const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../package.json"), "utf8")) as { scripts: Record<string, string> };
      expect(pkg.scripts["dev:next"]).toContain("scripts/maintenance/dev.ts --ensure-compact-logos");
    } finally {
      logSpy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("forwards allowlisted GETs but denies internal build inputs and non-admitted methods before adding credentials", async () => {
    const requests: Array<{ url: string | undefined; secret: string | string[] | undefined }> = [];
    const upstream = createServer((req, res) => {
      requests.push({ url: req.url, secret: req.headers["x-pharos-site-proxy-secret"] });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Missing upstream address");
    let child: ChildProcess | undefined;
    try {
      const port = await allocatePort("127.0.0.1");
      child = await startProxy(port, `http://127.0.0.1:${address.port}`);
      const base = `http://127.0.0.1:${port}`;
      const admitted = await fetch(`${base}/api/stablecoins?fixture=yes`);
      expect(admitted.status).toBe(200);
      expect(await admitted.json()).toEqual({ ok: true });
      expect((await fetch(`${base}/api/stablecoin-detail-snapshot-inputs?ids=usdc-circle`)).status).toBe(404);
      for (const method of ["POST", "HEAD", "DELETE"]) {
        expect((await fetch(`${base}/api/stablecoins`, { method })).status).toBe(405);
      }
      expect(requests).toEqual([{ url: "/api/stablecoins?fixture=yes", secret: "local-fixture-only" }]);
    } finally {
      if (child) await stopProxy(child);
      await new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()));
    }
  }, 15_000);

  it("resends a GET once when the upstream drops the connection, so a dead keep-alive socket never surfaces as a 502", async () => {
    let attempts = 0;
    const upstream = createServer((req, res) => {
      attempts += 1;
      if (attempts === 1) {
        req.socket.destroy();
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Missing upstream address");
    let child: ChildProcess | undefined;
    try {
      const port = await allocatePort("127.0.0.1");
      child = await startProxy(port, `http://127.0.0.1:${address.port}`);
      const response = await fetch(`http://127.0.0.1:${port}/api/stablecoins`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(attempts).toBe(2);
    } finally {
      if (child) await stopProxy(child);
      await new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()));
    }
  }, 15_000);

  it.skipIf(!nonLoopbackAddress)("binds only IPv4 loopback rather than the developer network interface", async () => {
    const port = await allocatePort("127.0.0.1");
    const child = await startProxy(port, "http://127.0.0.1:1");
    try {
      await expect(fetch(`http://${nonLoopbackAddress}:${port}/api/stablecoins`, {
        signal: AbortSignal.timeout(1000),
      })).rejects.toThrow();
    } finally {
      await stopProxy(child);
    }
  }, 15_000);
});
