import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import {
  buildSafetyMapSummary,
  createSafetyMapPlanReader,
  planSafetyMapPublication,
  publishSafetyMapPublication,
  renderSafetyMapPublication,
  type PublicationIo,
  type SafetyMapKvAdapter,
  type SafetyMapPublishState,
} from "../maintenance/publish-safety-score-map";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, writeFileSync: vi.fn(fs.writeFileSync) };
});

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "pharos-safety-map-publish-"));
  temporaryDirectories.push(directory);
  return directory;
}

function createIo(): PublicationIo & { output: string[]; text: string[] } {
  const text: string[] = [];
  const output: string[] = [];
  return {
    text,
    output,
    stdout: { write: (value) => text.push(value) },
    warning: (title, message) => text.push(`${title}: ${message}`),
    writeOutput: (name, value) => output.push(`${name}=${value}`),
  };
}

class MockKvAdapter implements SafetyMapKvAdapter {
  readonly puts: Array<{ key: string; path: string }> = [];
  listings = new Map<string, string[]>();
  values = new Map<string, Buffer>();
  readbackOverride?: Buffer;

  async list(prefix: string): Promise<string[]> {
    return this.listings.get(prefix) ?? [];
  }

  async get(key: string): Promise<Buffer> {
    if (key.includes(".png") && this.readbackOverride) return this.readbackOverride;
    const value = this.values.get(key);
    if (!value) throw new Error(`missing mock value for ${key}`);
    return value;
  }

  async put(key: string, path: string): Promise<void> {
    this.puts.push({ key, path });
    this.values.set(key, readFileSync(path));
  }
}

function writeRenderedState(directory: string, overrides: Partial<SafetyMapPublishState> = {}): string {
  const pngPath = join(directory, "latest.png");
  const altPath = join(directory, "latest.alt.json");
  const manifestPath = join(directory, "kv-manifest.json");
  writeFileSync(pngPath, "png bytes");
  writeFileSync(join(directory, "latest.webp"), "webp bytes");
  writeFileSync(join(directory, "latest-400.webp"), "mobile webp");
  writeFileSync(altPath, "alt bytes");
  writeFileSync(manifestPath, "manifest bytes");
  const state: SafetyMapPublishState = {
    phase: "rendered",
    eventName: "schedule",
    mode: "ensure",
    plannedAtSec: 1_785_283_200,
    alreadyPublished: false,
    hadManifest: false,
    manifestPath,
    manifest: {
      date: "2026-07-27",
      asOfSec: 1_785_282_000,
      renderedAtSec: 1_785_283_200,
      edition: "daily",
      methodologyVersion: "9.44",
      publicationStatus: "held",
      updatedAt: "2026-07-27T07:59:00.000Z",
      publicationHealth: { status: "held" },
      counts: { graded: 42, notRated: 3 },
      bytes: { png: 9, alt: 9, webp: 10, webpMobile: 11 },
    },
    ...overrides,
  };
  const statePath = join(directory, "publish-state.json");
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
  return statePath;
}

describe("Safety Map publication CLI", () => {
  it("publishes a fresh render in exact key order with the manifest last", async () => {
    const directory = temporaryDirectory();
    const statePath = writeRenderedState(directory);
    const adapter = new MockKvAdapter();

    const result = await publishSafetyMapPublication({ adapter, outDir: directory, statePath });

    expect(result.phase).toBe("published");
    const summary = buildSafetyMapSummary(result, "success");
    expect(summary).toContain("### Published keys");
    expect(summary).toContain("WebP teaser (800×450)");
    expect(summary).toContain("WebP mobile teaser (400×225)");
    expect(adapter.puts.map(({ key }) => key)).toEqual([
      "safety-map:alt:latest",
      "safety-map:2026-07-27.png",
      "safety-map:latest.png",
      "safety-map:latest.webp",
      "safety-map:latest-400.webp",
      "safety-map:latest.json",
    ]);
  });

  it("lets ensure mode skip any live same-day manifest while force and older dates render", async () => {
    const directory = temporaryDirectory();
    const statePath = join(directory, "publish-state.json");
    const nowSec = Date.UTC(2026, 6, 27, 8) / 1000;
    const id = "a".repeat(32);
    const base = `https://api.cloudflare.com/client/v4/accounts/${id}/storage/kv/namespaces/${id}`;
    const key = "safety-map:latest.json";
    let date = "2026-07-27";
    const read = vi.fn<typeof fetch>(async (url, init) => {
      expect(init?.method ?? "GET").toBe("GET");
      expect(init?.redirect).toBe("error");
      expect((init?.headers as Record<string, string>)?.Authorization).toBe("Bearer test");
      if (url === base + "/keys?prefix=" + encodeURIComponent(key)) {
        return Response.json({ success: true, result: [{ name: key }], result_info: { count: 1 } });
      }
      expect(url).toBe(base + "/values/" + encodeURIComponent(key));
      return Response.json({ date, asOfSec: nowSec - 20 * 3600, renderedAtSec: nowSec - 100 });
    });
    const adapter = createSafetyMapPlanReader({ CLOUDFLARE_ACCOUNT_ID: id, KV_NAMESPACE_ID: id, CLOUDFLARE_API_TOKEN: "test" }, read);
    const io = createIo();
    const dryPath = join(directory, "dry-run.json");
    const plan = (mode: "ensure" | "force", dryRun = false, eventName = "workflow_dispatch") =>
      planSafetyMapPublication({ adapter, eventName, mode, io, nowSec, statePath: dryRun ? dryPath : statePath, dryRun });
    const ensured = await plan("ensure");
    expect(ensured.alreadyPublished).toBe(true);
    expect(buildSafetyMapSummary(ensured, "success")).toContain("### Skipped");
    expect(io.output).toContain("should_render=false");

    expect((await plan("force", true)).alreadyPublished).toBe(false);
    expect(existsSync(dryPath)).toBe(false);
    date = "2026-07-26";
    expect((await plan("ensure", true, "schedule")).alreadyPublished).toBe(false);
    read.mockResolvedValueOnce(Response.json({ success: false, result: [], result_info: {} }));
    await expect(plan("force")).rejects.toThrow(/listing/);
    read.mockResolvedValueOnce(new Response("secret-err", { status: 500 }));
    await expect(plan("force")).rejects.toThrow(/^Safety Map KV read failed \(HTTP 500\)\.$/);
  });

  it("renders directly from canonical inputs and builds the KV manifest", async () => {
    const directory = temporaryDirectory();
    const statePath = join(directory, "publish-state.json");
    const adapter = new MockKvAdapter();
    const nowSec = Date.UTC(2026, 6, 27, 8, 0, 0) / 1000;
    await planSafetyMapPublication({
      adapter,
      eventName: "workflow_dispatch",
      mode: "force",
      nowSec,
      statePath,
    });

    let renderCommand = "";
    const rendered = await renderSafetyMapPublication({
      commandRunner: async (command) => {
        renderCommand = command;
        await sharp({ create: { width: 3200, height: 1800, channels: 3, background: "#05070d" } })
          .png()
          .toFile(join(directory, "latest.png"));
        writeFileSync(join(directory, "latest.alt.json"), "alt bytes");
        writeFileSync(join(directory, "latest.manifest.json"), JSON.stringify({
          date: "2026-07-27",
          asOfSec: nowSec - 60,
          renderedAtSec: nowSec,
          edition: "daily",
          methodologyVersion: "9.44",
          publicationStatus: "held",
          updatedAt: "2026-07-27T07:59:00.000Z",
          publicationHealth: { status: "held" },
          counts: { graded: 43, notRated: 2 },
        }));
        return 0;
      },
      outDir: directory,
      statePath,
    });

    expect(rendered.manifest?.publicationStatus).toBe("held");
    const teaser = await sharp(join(directory, "latest.webp")).metadata();
    expect([teaser.width, teaser.height, teaser.format]).toEqual([800, 450, "webp"]);
    expect(rendered.manifest?.bytes.webp).toBeLessThan(300_000);
    const mobileTeaser = await sharp(join(directory, "latest-400.webp")).metadata();
    expect([mobileTeaser.width, mobileTeaser.height, mobileTeaser.format]).toEqual([400, 225, "webp"]);
    expect(rendered.manifest?.bytes.webpMobile).toBeGreaterThan(0);
    expect(rendered.manifest?.bytes.webpMobile).toBeLessThan(300_000);
    expect(renderCommand).toBe(`npm run build:safety-score-map -- --out '${join(directory, "latest.png")}'`);
  });

  it("refuses to publish behind the live manifest before the first write", async () => {
    const directory = temporaryDirectory();
    const statePath = writeRenderedState(directory, {
      hadManifest: true,
      priorManifest: { renderedAtSec: 1_785_283_201 },
    });
    const adapter = new MockKvAdapter();

    await expect(publishSafetyMapPublication({ adapter, outDir: directory, statePath }))
      .rejects.toThrow("Backwards publish refused");
    expect(adapter.puts).toEqual([]);
  });

  it("aborts after a dated PNG readback mismatch without touching latest PNG or manifest", async () => {
    const directory = temporaryDirectory();
    const statePath = writeRenderedState(directory);
    const adapter = new MockKvAdapter();
    adapter.readbackOverride = Buffer.from("corrupt readback");

    await expect(publishSafetyMapPublication({ adapter, outDir: directory, statePath }))
      .rejects.toThrow("failed SHA-256 readback comparison");
    expect(adapter.puts.map(({ key }) => key)).toEqual([
      "safety-map:alt:latest",
      "safety-map:2026-07-27.png",
    ]);
    expect(adapter.puts.some(({ key }) => key === "safety-map:latest.json")).toBe(false);
  });

  it.each(["safety-map:latest.png", "safety-map:latest.json", "state-save"])("reports uncertain live state after failure at %s", async (failureAt) => {
    const directory = temporaryDirectory();
    const statePath = writeRenderedState(directory);
    const adapter = new MockKvAdapter();
    const put = adapter.put.bind(adapter);
    adapter.put = async (key, path) => {
      await put(key, path);
      if (failureAt === "state-save" && key === "safety-map:latest.json") {
        vi.mocked(writeFileSync).mockImplementationOnce(() => { throw new Error("state save failed"); });
      } else if (key === failureAt) throw new Error("publication response lost");
    };

    await expect(publishSafetyMapPublication({ adapter, outDir: directory, statePath }))
      .rejects.toThrow(failureAt === "state-save" ? "state save failed" : "publication response lost");
    expect(adapter.values.has(failureAt === "state-save" ? "safety-map:latest.json" : failureAt)).toBe(true);
    const state = JSON.parse(readFileSync(statePath, "utf8")) as SafetyMapPublishState;
    expect(state.phase).toBe("rendered");
    const summary = buildSafetyMapSummary(state, "failure");
    expect(summary).toContain("### Publication incomplete or unverified");
    expect(summary).toContain("Live keys may have changed");
    expect(summary).not.toMatch(/Nothing was committed|consumers are unaffected|did not reach the manifest write/);
  });
});
