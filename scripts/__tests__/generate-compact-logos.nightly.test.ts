// Nightly tier: PR coverage retained by scripts/maintenance/run-pr-static-checks.ts
// (`check:generated-artifacts --only=compact-logos` runs the registered `--check` on affected PRs).
import sharp from "sharp";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkCompactLogos,
  generateCompactLogos,
  type CompactLogoPaths,
} from "../maintenance/generate-compact-logos";

/** Deterministic high-entropy PNG that clears both the size and byte gates. */
async function writeNoiseLogo(logosDir: string, name: string, size: number, height = size, seed = 0x2f6e2b1): Promise<void> {
  // LCG per byte, taking the high bits (low bytes repeat with period 256):
  // keeps PNG row filters from collapsing the image to nothing.
  let state = seed;
  const data = Buffer.alloc(size * height * 3);
  for (let i = 0; i < data.length; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    data[i] = state >>> 24;
  }
  const image = sharp(data, { raw: { width: size, height, channels: 3 } });
  await (name.endsWith(".jpg") ? image.jpeg({ quality: 100 }) : image.png()).toFile(join(logosDir, name));
}

/** Flat-color PNG: large canvas but far below the 2500-byte gate. */
async function writeFlatLogo(logosDir: string, name: string, size: number): Promise<void> {
  await sharp({
    create: { width: size, height: size, channels: 3, background: "#405060" },
  })
    .png()
    .toFile(join(logosDir, name));
}

const roots: string[] = [];

function makePaths(): { paths: CompactLogoPaths } {
  const root = mkdtempSync(join(tmpdir(), "compact-logos-"));
  roots.push(root);
  const logosDir = join(root, "logos");
  mkdirSync(logosDir);
  return { paths: { logosDir, compactDir: join(logosDir, "compact"), mapPath: join(root, "map.generated.json") } };
}

async function makeGeneratedLogoFixture(): Promise<{ paths: CompactLogoPaths }> {
  const { paths } = makePaths();
  await writeNoiseLogo(paths.logosDir, "alpha.png", 100);
  await generateCompactLogos(paths);
  return { paths };
}

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

describe("generateCompactLogos", () => {
  it("qualifies dimensions at 65 but not 64, even when only one axis exceeds the gate", async () => {
    const { paths } = makePaths();
    await writeNoiseLogo(paths.logosDir, "edge.png", 64);
    await writeNoiseLogo(paths.logosDir, "wide.png", 65, 64);
    await writeNoiseLogo(paths.logosDir, "tall.png", 64, 65);
    expect((await generateCompactLogos(paths)).generated).toBe(4);
    expect(readdirSync(paths.compactDir).sort()).toEqual(["tall-100.webp", "tall.webp", "wide-100.webp", "wide.webp"]);
  });

  it("generates 32px and 100px variants only for logos past both gates and writes the sorted map", async () => {
    const { paths } = makePaths();
    await writeNoiseLogo(paths.logosDir, "alpha.png", 100);
    await writeNoiseLogo(paths.logosDir, "beta.jpg", 80);
    await writeNoiseLogo(paths.logosDir, "tiny.png", 32); // dimension gate
    await writeFlatLogo(paths.logosDir, "flat.png", 100); // byte gate

    const result = await generateCompactLogos(paths);

    expect(result.ok).toBe(true);
    expect(result.problems).toEqual([]);
    expect(result.generated).toBe(4);
    expect(result.pruned).toEqual([]);
    expect(readdirSync(paths.compactDir).sort()).toEqual(["alpha-100.webp", "alpha.webp", "beta-100.webp", "beta.webp"]);

    const compactMeta = await sharp(join(paths.compactDir, "alpha.webp")).metadata();
    expect(compactMeta.format).toBe("webp");
    expect(compactMeta.width).toBe(32);
    expect(compactMeta.height).toBe(32);

    expect(JSON.parse(readFileSync(paths.mapPath, "utf8"))).toEqual({
      "/logos": { sizes: [32, 100], sources: ["alpha.png", "beta.jpg"] },
    });
    expect((await sharp(join(paths.compactDir, "alpha-100.webp")).metadata()).width).toBe(100);
  });

  it("converts chain rasters below the stablecoin gates, preserving vector originals", async () => {
    const { paths } = makePaths();
    paths.chainsDir = join(paths.logosDir, "../chains");
    paths.compactChainsDir = join(paths.chainsDir, "compact");
    mkdirSync(paths.chainsDir);
    await writeFlatLogo(paths.chainsDir, "small.png", 28);
    await writeNoiseLogo(paths.chainsDir, "large.png", 200);
    writeFileSync(join(paths.chainsDir, "vector.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const result = await generateCompactLogos(paths);
    expect(result.ok).toBe(true);
    expect(result.generated).toBe(4);
    expect(JSON.parse(readFileSync(paths.mapPath, "utf8"))).toEqual({
      "/chains": { sizes: [56, 100], sources: ["large.png", "small.png"] },
    });
    const meta = await sharp(join(paths.compactChainsDir, "large.webp")).metadata();
    expect([meta.width, meta.height]).toEqual([56, 56]);
    expect((await checkCompactLogos(paths)).ok).toBe(true);
    writeFileSync(join(paths.compactChainsDir, "orphan.webp"), "orphan");
    expect((await checkCompactLogos(paths)).problems.map((problem) => problem.kind)).toEqual(["orphan-output"]);
    expect((await generateCompactLogos(paths)).pruned).toContain(join(paths.compactChainsDir, "orphan.webp"));
  });

  it("rejects basename collisions before writing any output", async () => {
    const { paths } = makePaths();
    await writeNoiseLogo(paths.logosDir, "alpha.png", 100);
    await writeNoiseLogo(paths.logosDir, "alpha.jpg", 100);

    const result = await generateCompactLogos(paths);

    expect(result.ok).toBe(false);
    expect(result.problems.map((problem) => problem.kind)).toEqual(["collision", "collision"]);
    expect(result.problems[0].message).toContain("alpha.png");
    expect(result.problems[0].message).toContain("alpha.jpg");
    expect(result.problems.map((problem) => problem.message).join("\n")).toContain("alpha.webp");
    expect(existsSync(paths.compactDir)).toBe(false);
    expect(existsSync(paths.mapPath)).toBe(false);
  });
});

describe("checkCompactLogos", () => {
  it("detects changed source pixels without writing any source, output, or map bytes", async () => {
    const { paths } = await makeGeneratedLogoFixture();
    await writeNoiseLogo(paths.logosDir, "alpha.png", 100, 100, 123);
    const files = [join(paths.logosDir, "alpha.png"), join(paths.compactDir, "alpha.webp"), paths.mapPath];
    const before = files.map((file) => readFileSync(file));
    expect((await checkCompactLogos(paths)).problems.map((problem) => problem.kind)).toEqual(["stale-output", "stale-output"]);
    expect(files.map((file) => readFileSync(file))).toEqual(before);
    expect(readdirSync(paths.compactDir).sort()).toEqual(["alpha-100.webp", "alpha.webp"]);
  });

  it("fails on a stale or missing variant map", async () => {
    const { paths } = await makeGeneratedLogoFixture();

    writeFileSync(paths.mapPath, "{}\n");
    const stale = await checkCompactLogos(paths);
    expect(stale.ok).toBe(false);
    expect(stale.problems.map((problem) => problem.kind)).toEqual(["stale-map"]);

    rmSync(paths.mapPath);
    const missing = await checkCompactLogos(paths);
    expect(missing.ok).toBe(false);
    expect(missing.problems.map((problem) => problem.kind)).toEqual(["stale-map"]);
  });

  it("fails on a missing compact output", async () => {
    const { paths } = makePaths();
    await writeNoiseLogo(paths.logosDir, "alpha.png", 100);
    await writeNoiseLogo(paths.logosDir, "beta.jpg", 80);
    await generateCompactLogos(paths);

    rmSync(join(paths.compactDir, "beta.webp"));

    const result = await checkCompactLogos(paths);
    expect(result.ok).toBe(false);
    expect(result.problems.map((problem) => problem.kind)).toEqual(["missing-output"]);
    expect(result.problems[0].message).toContain("beta.webp");
  });

  it.each([
    ["a compact output whose bytes no longer match its source", "alpha.webp", "stale-output"],
    ["an orphaned compact asset", "orphan.webp", "orphan-output"],
  ] as const)("fails on %s", async (_title, file, kind) => {
    const { paths } = await makeGeneratedLogoFixture();

    writeFileSync(join(paths.compactDir, file), Buffer.from([1, 2, 3]));

    const result = await checkCompactLogos(paths);
    expect(result.ok).toBe(false);
    expect(result.problems.map((problem) => problem.kind)).toEqual([kind]);
    expect(result.problems[0].message).toContain(file);
  });

  it("fails on basename collisions as well", async () => {
    const { paths } = makePaths();
    await writeNoiseLogo(paths.logosDir, "alpha.png", 100);
    await writeNoiseLogo(paths.logosDir, "alpha.jpg", 100);

    const result = await checkCompactLogos(paths);
    expect(result.ok).toBe(false);
    expect(result.problems.map((problem) => problem.kind)).toEqual(["collision", "collision"]);
  });

  it("supports --map-only generation and verification without requiring rendered WebPs", async () => {
    const { paths } = makePaths();
    await writeNoiseLogo(paths.logosDir, "alpha.png", 100);

    const generated = await generateCompactLogos(paths, { mapOnly: true });
    expect(generated.ok).toBe(true);
    expect(generated.generated).toBe(0);
    expect(existsSync(paths.compactDir)).toBe(false);
    expect(JSON.parse(readFileSync(paths.mapPath, "utf8"))).toEqual({
      "/logos": { sizes: [32, 100], sources: ["alpha.png"] },
    });

    expect((await checkCompactLogos(paths, { mapOnly: true })).ok).toBe(true);
    // Full check still requires the rendered WebPs.
    expect((await checkCompactLogos(paths)).problems.map((problem) => problem.kind)).toEqual([
      "missing-output",
      "missing-output",
    ]);

    writeFileSync(paths.mapPath, "{}\n");
    expect((await checkCompactLogos(paths, { mapOnly: true })).problems.map((problem) => problem.kind)).toEqual([
      "stale-map",
    ]);
  });
});
