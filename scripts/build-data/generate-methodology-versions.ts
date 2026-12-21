#!/usr/bin/env node
/**
 * Generate methodology version constants and current Safety Score version JSON
 * from the authoritative structured changelogs under
 * `shared/data/methodology-changelogs/`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compareMethodologyVersions } from "@shared/lib/methodology-versions/base";
import { METHODOLOGY_LANES } from "@shared/lib/methodology-versions/metadata.mts";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { syncGeneratedArtifacts } from "../lib/generated-artifacts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const USAGE = "Usage: node --import tsx scripts/build-data/generate-methodology-versions.ts [--check]";

export type MethodologyLaneKey = (typeof METHODOLOGY_LANES)[number]["key"];

type ConstantLaneBlock =
  | {
      readonly kind: "direct";
      readonly key: Exclude<MethodologyLaneKey, "safety-score">;
      readonly prefix: string;
      readonly methodologyPath?: string;
      readonly changelogPath?: string;
    }
  | {
      readonly kind: "reexport-safety-score";
      readonly key: "safety-score";
    };

/** Exact export layout of `shared/lib/methodology-versions/constants.ts`. */
const CONSTANT_LANE_BLOCKS: readonly ConstantLaneBlock[] = [
  {
    kind: "direct",
    key: "blacklist-tracker",
    prefix: "BLACKLIST_TRACKER_METHODOLOGY",
    changelogPath: "/methodology/blacklist-tracker-changelog/",
  },
  {
    kind: "direct",
    key: "chain-health",
    prefix: "CHAIN_HEALTH_METHODOLOGY",
    changelogPath: "/methodology/chain-health-changelog/",
  },
  {
    kind: "direct",
    key: "depeg-dews",
    prefix: "DEPEG_DEWS_METHODOLOGY",
    changelogPath: "/methodology/depeg-changelog/",
  },
  {
    kind: "direct",
    key: "depeg-resolver",
    prefix: "DDR_METHODOLOGY",
    changelogPath: "/methodology/depeg-resolver-changelog/",
  },
  {
    kind: "direct",
    key: "liquidity-score",
    prefix: "LIQUIDITY_METHODOLOGY",
    changelogPath: "/methodology/liquidity-score-changelog/",
  },
  {
    kind: "direct",
    key: "mint-authority",
    prefix: "MINT_AUTHORITY_METHODOLOGY",
    methodologyPath: "/methodology/#mint-authority-score",
  },
  {
    kind: "direct",
    key: "mint-burn-flow",
    prefix: "MINT_BURN_FLOW_METHODOLOGY",
    changelogPath: "/methodology/mint-burn-flow-changelog/",
  },
  {
    kind: "direct",
    key: "pricing-pipeline",
    prefix: "PRICING_PIPELINE_METHODOLOGY",
    changelogPath: "/methodology/pricing-pipeline-changelog/",
  },
  {
    kind: "direct",
    key: "redemption-backstop",
    prefix: "REDEMPTION_BACKSTOP_METHODOLOGY",
    methodologyPath: "/methodology/#redemption-backstop-methodology",
    changelogPath: "/methodology/redemption-backstop-changelog/",
  },
  {
    kind: "reexport-safety-score",
    key: "safety-score",
  },
  {
    kind: "direct",
    key: "stability-index",
    prefix: "PSI_METHODOLOGY",
    changelogPath: "/methodology/stability-index-changelog/",
  },
  {
    kind: "direct",
    key: "yield",
    prefix: "YIELD_METHODOLOGY",
    changelogPath: "/methodology/yield-changelog/",
  },
];

interface MinimalChangelogEntry {
  version: string;
  effectiveAt: number;
}

function parseChangelogFile(raw: unknown, fileLabel: string): MinimalChangelogEntry[] {
  if (!Array.isArray(raw)) {
    throw new Error(`${fileLabel}: expected a JSON array of changelog entries`);
  }
  return raw.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`${fileLabel}[${index}]: expected an object`);
    }
    const version = Reflect.get(item, "version");
    const effectiveAt = Reflect.get(item, "effectiveAt");
    if (typeof version !== "string" || version.trim() === "") {
      throw new Error(`${fileLabel}[${index}]: missing string version`);
    }
    if (typeof effectiveAt !== "number" || !Number.isInteger(effectiveAt)) {
      throw new Error(`${fileLabel}[${index}]: effectiveAt must be an integer unix timestamp`);
    }
    // Validate numeric two-segment ADR-3 shape via the shared comparator.
    compareMethodologyVersions(version, version);
    return { version, effectiveAt };
  });
}

function assertLaneCoverage(): void {
  const metadataKeys = new Set<string>(METHODOLOGY_LANES.map((lane) => lane.key));
  const blockKeys = new Set<string>(CONSTANT_LANE_BLOCKS.map((block) => block.key));
  for (const key of metadataKeys) {
    if (!blockKeys.has(key)) {
      throw new Error(`Missing methodology constant block for lane "${key}"`);
    }
  }
  for (const key of blockKeys) {
    if (!metadataKeys.has(key)) {
      throw new Error(`Unknown methodology constant block lane "${key}"`);
    }
  }
}

export function deriveMethodologyVersions(root: string = ROOT): Record<MethodologyLaneKey, string> {
  assertLaneCoverage();
  const versions = {} as Record<MethodologyLaneKey, string>;

  for (const lane of METHODOLOGY_LANES) {
    const dirAbs = resolve(root, lane.changelogDirectory);
    const files = readdirSync(dirAbs).filter((name) => name.endsWith(".json")).sort();
    if (files.length === 0) {
      throw new Error(`${lane.changelogDirectory}: no changelog JSON files found`);
    }

    const entries: MinimalChangelogEntry[] = [];
    const seenVersions = new Set<string>();
    for (const file of files) {
      const fileLabel = `${lane.changelogDirectory}/${file}`;
      const parsed: unknown = JSON.parse(readFileSync(join(dirAbs, file), "utf8"));
      for (const entry of parseChangelogFile(parsed, fileLabel)) {
        if (seenVersions.has(entry.version)) {
          throw new Error(`${fileLabel}: duplicate methodology version "${entry.version}" in lane "${lane.key}"`);
        }
        seenVersions.add(entry.version);
        entries.push(entry);
      }
    }

    if (entries.length === 0) {
      throw new Error(`${lane.changelogDirectory}: lane "${lane.key}" has zero changelog entries`);
    }

    entries.sort((left, right) => {
      const versionDiff = compareMethodologyVersions(right.version, left.version);
      return versionDiff !== 0 ? versionDiff : right.effectiveAt - left.effectiveAt;
    });
    versions[lane.key] = entries[0]!.version;
  }

  return versions;
}

export function renderMethodologyVersionConstants(versions: Readonly<Record<MethodologyLaneKey, string>>): string {
  assertLaneCoverage();
  const blocks: string[] = [
    "// Generated by scripts/build-data/generate-methodology-versions.ts. Do not edit manually.\n"
      + "function methodologyLabel(version: string): string {\n"
      + "  return `v${version}`;\n"
      + "}",
  ];

  for (const block of CONSTANT_LANE_BLOCKS) {
    if (block.kind === "reexport-safety-score") {
      blocks.push(
        "export {\n"
          + "  SAFETY_SCORE_METHODOLOGY_CHANGELOG_PATH,\n"
          + "  SAFETY_SCORE_METHODOLOGY_VERSION,\n"
          + "  SAFETY_SCORE_METHODOLOGY_VERSION_LABEL,\n"
          + '} from "./safety-score";',
      );
      continue;
    }

    const version = versions[block.key];
    const lines = [
      `export const ${block.prefix}_VERSION = ${JSON.stringify(version)};`,
      `export const ${block.prefix}_VERSION_LABEL = methodologyLabel(${block.prefix}_VERSION);`,
    ];
    if (block.methodologyPath) {
      lines.push(`export const ${block.prefix}_PATH = ${JSON.stringify(block.methodologyPath)};`);
    }
    if (block.changelogPath) {
      lines.push(`export const ${block.prefix}_CHANGELOG_PATH = ${JSON.stringify(block.changelogPath)};`);
    }
    blocks.push(lines.join("\n"));
  }

  return `${blocks.join("\n\n")}\n`;
}

export function renderCurrentSafetyScoreVersionJson(versions: Readonly<Record<MethodologyLaneKey, string>>): string {
  return `${JSON.stringify({ currentVersion: versions["safety-score"] }, null, 2)}\n`;
}

export function buildMethodologyVersionArtifacts(root: string = ROOT) {
  const versions = deriveMethodologyVersions(root);
  return [
    {
      path: resolve(root, "shared/lib/methodology-versions/constants.ts"),
      contents: renderMethodologyVersionConstants(versions),
    },
    {
      path: resolve(root, "shared/lib/methodology-versions/current-version.json"),
      contents: renderCurrentSafetyScoreVersionJson(versions),
    },
  ] as const;
}

export function runCli(argv: readonly string[] = process.argv.slice(2), root: string = ROOT): void {
  const { values } = parseStrictCliArgs(argv, { options: { check: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  syncGeneratedArtifacts({
    artifacts: buildMethodologyVersionArtifacts(root),
    check: values.check === true,
    staleMessage: "Methodology version constants are stale. Run: node --import tsx scripts/build-data/generate-methodology-versions.ts",
    currentMessage: "Methodology version constants are current",
    writtenMessage: "Generated methodology version constants",
  });
}

runDirectCli(import.meta.url, () => runCli(), { label: "[methodology-versions]", usage: USAGE });
