import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import sharp from "sharp";
import { sha256HexFromBytes } from "@shared/lib/sha256";

export function serializeJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function writeFileEnsuringDir(path: string, contents: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

type SceneProblem = { kind: "image-modified" | "image-dimensions"; message: string };
type BudgetProblem = { kind: "over-budget"; message: string };
export function verifySceneImage(path: string, expectedDigest: string, format: "png", width: number, height: number): Promise<SceneProblem[]>;
export function verifySceneImage(path: string, expectedDigest: string, format: "webp", width: number, height: number, budget: number): Promise<Array<SceneProblem | BudgetProblem>>;
export async function verifySceneImage(
  path: string, expectedDigest: string, format: "webp" | "png", width: number, height: number, budget?: number,
) {
  const bytes = readFileSync(path);
  const problems: Array<{ kind: "image-modified" | "image-dimensions" | "over-budget"; message: string }> = [];
  if (sha256HexFromBytes(bytes) !== expectedDigest) {
    problems.push({ kind: "image-modified", message: `${path} does not match the hash recorded when it was generated` });
  }
  if (budget !== undefined && bytes.length > budget) {
    problems.push({ kind: "over-budget", message: `${path} is ${bytes.length} B (budget ${budget} B)` });
  }
  const actual = await sharp(bytes).metadata();
  if (format !== actual.format || actual.width !== width || actual.height !== height) {
    problems.push({ kind: "image-dimensions", message: `${path} is ${actual.format} ${actual.width}x${actual.height}; expected ${format} ${width}x${height}` });
  }
  return problems;
}
