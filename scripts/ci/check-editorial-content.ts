import { execFileSync } from "node:child_process";
import { reportViolations, sourceViolation } from "../lib/report-violations.mts";
import { existsSync, globSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { z } from "zod";
import { createHash } from "node:crypto";
import type { CaseStudy, ChangelogEntry, MethodologyChangelogDetailBlock } from "@shared/types/editorial-content";
import { METHODOLOGY_HISTORIES } from "@shared/lib/methodology-versions/registry.generated";
import { CaseStudyContentSchema, DependencyExposureContentSchema, DependencyMapContentSchema, MethodologyContentSchema, WeeklyContentSchema } from "@shared/types/editorial-content";
import { editorialReferenceIssues, validateMethodologyVersion } from "../lib/editorial-content";
import { assertMonotonicPolicyVersion, validatePolicy } from "../maintenance/generate-editorial-style";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { findMissingBootstrapArtifacts, formatMissingArtifactsError } from "../lib/missing-artifact-preflight.mts";
import { collectSourceFiles } from "../lib/source-files.mts";
import { unwrapExpression } from "../lib/ts-ast.mts";

type EditorialStyleModule = typeof import("@shared/lib/editorial-style");

let cachedEditorialStyle: EditorialStyleModule | null = null;
let cachedSelectorEditorialRuleIds: ReadonlySet<string> | null = null;

async function loadEditorialStyle(): Promise<EditorialStyleModule> {
  if (!cachedEditorialStyle) {
    cachedEditorialStyle = await import("@shared/lib/editorial-style");
  }
  return cachedEditorialStyle;
}

async function getSelectorEditorialRuleIds(): Promise<ReadonlySet<string>> {
  if (!cachedSelectorEditorialRuleIds) {
    const { EDITORIAL_POLICY } = await loadEditorialStyle();
    cachedSelectorEditorialRuleIds = new Set(
      EDITORIAL_POLICY.rules
        .filter(
          (rule) =>
            rule.severity.byRegister?.["analytical-explanation"] !== undefined ||
            rule.id === "no-investment-recommendation",
        )
        .map((rule) => rule.id),
    );
  }
  return cachedSelectorEditorialRuleIds;
}

const EDITORIAL_REQUIRED_BOOTSTRAP_ARTIFACTS = [
  "editorial-style",
  "cemetery-dataset",
  "changelog-registry",
  "stablecoin-catalog",
  "stablecoin-client-registry",
  "stablecoin-client-projections",
  "entity-client-registry",
  "case-study-client-index",
  "loan-collateral-exposure-index",
] as const;

const USAGE = "Usage: npm run check:editorial-content -- [--json]\nValidate authored JSON content, registry membership, metadata, ADR-3, internal references, and prose in active notices, AI summaries, annotations and changelogs.";

function registeredJsonFiles(repoRoot: string, owners: readonly string[]): Set<string> {
  const registered = new Set<string>();
  for (const owner of owners) {
    const path = join(repoRoot, owner);
    const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text.endsWith(".json")) {
        registered.add(resolve(dirname(path), statement.moduleSpecifier.text));
      }
    }
  }
  return registered;
}

/**
 * Selector/picker surfaces carry authored prose outside the JSON lanes. Their
 * corpus gate lives here so it runs once in the PR structural lane instead of
 * inside the shared unit suite.
 */
const SELECTOR_EDITORIAL_REQUIRED_TARGETS = [
  "shared/lib/selector/what-to-watch-templates.ts",
  "shared/lib/selector/why-keys.ts",
  "shared/lib/selector",
  "src/app/screener/picker",
  "src/components/selector",
  "scripts/fixtures/selector-editorial-examples.md",
];
const SELECTOR_EDITORIAL_CORPUS_GLOBS = [
  "shared/lib/selector/**/*.ts",
  "src/app/screener/picker/**/*.{ts,tsx}",
  "src/components/selector/**/*.{ts,tsx}",
  "scripts/fixtures/selector-editorial-examples.md",
];

export interface SelectorEditorialFinding {
  file: string;
  line: number;
  rule: string;
  match: string;
  excerpt: string;
}

export function discoverSelectorEditorialCorpus(
  root = process.cwd(),
  patterns = SELECTOR_EDITORIAL_CORPUS_GLOBS,
  required = SELECTOR_EDITORIAL_REQUIRED_TARGETS,
): string[] {
  for (const path of required) {
    if (!existsSync(join(root, path))) throw new Error(`required scan target missing: ${path}`);
  }
  return [...new Set(globSync(patterns, { cwd: root }))]
    .filter((path) => !path.split("/").some((part) => part.startsWith(".") || part === "__tests__"))
    .filter((path) => !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path))
    .map((path) => join(root, path));
}

export async function scanSelectorEditorialSource(file: string, source: string): Promise<SelectorEditorialFinding[]> {
  const { scanEditorialText } = await loadEditorialStyle();
  const selectorRuleIds = await getSelectorEditorialRuleIds();
  const findings: SelectorEditorialFinding[] = [];
  const sourceLines = source.split("\n");
  const units: Array<{ text: string; offset: number }> = [];
  if (file.endsWith(".md")) {
    units.push({ text: source, offset: 0 });
  } else {
    const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
        units.push({ text: node.text, offset: node.getStart(sourceFile) + 1 });
      } else if (ts.isJsxText(node)) {
        units.push({ text: node.getText(sourceFile), offset: node.getStart(sourceFile) });
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }

  for (const unit of units) {
    for (const finding of scanEditorialText(unit.text, { register: "analytical-explanation" })) {
      // Existing universal-rule debt is ratcheted by the repository corpus gate.
      // The Selector surfaces own the Selector-specific central rules only.
      if (!selectorRuleIds.has(finding.ruleId)) continue;
      const index = unit.offset + finding.index;
      const line = source.slice(0, index).split("\n").length;
      const excerpt = sourceLines[line - 1] ?? "";
      if (!excerpt.includes("banned-phrase-allow:")) {
        findings.push({ file, line, rule: finding.ruleId, match: finding.excerpt, excerpt: excerpt.trim().slice(0, 160) });
      }
    }
  }
  return findings;
}

const METHODOLOGY_R1_REQUIRED_TARGETS = [
  "src/lib/methodology-content",
  "src/app/methodology/sections",
  "src/lib/dependency-exposure-content.json",
] as const;
const METHODOLOGY_R1_CORPUS_GLOBS = [
  "src/lib/methodology-content/**/*.{ts,tsx}",
  "src/app/methodology/sections/**/*.{ts,tsx}",
  "src/lib/dependency-exposure-content.json",
] as const;
const METHODOLOGY_R1_PATTERN = /\b(?:since )?v\d+\.\d+\b/gi;
const METHODOLOGY_R1_NON_PROSE_ATTRS = new Set(["href", "id", "data-table-id", "data-testid"]);

// Shrink only. Grandfathered `vX.Y` / `since vX.Y` diary mentions in
// methodology prose (`src/lib/methodology-content/` and
// `src/app/methodology/sections/`). State current rules and link to structured
// changelog archives instead of adding new chronological patch diaries.
const LEGACY_METHODOLOGY_DIARY_MENTIONS: Readonly<Record<string, readonly string[]>> = {
  "src/app/methodology/sections/core-sections-pricing.tsx": [
    "since v6.47", "since v6.80", "since v6.83", "v6.52", "v6.52", "v6.55",
    "v6.64", "v6.66", "v6.67", "v6.68", "v6.69", "v6.81",
  ],
  "src/app/methodology/sections/core/liquidity-overview.tsx": [
    "since v6.93", "since v7.60", "since v7.70", "v6.95", "v7.51", "v7.51",
    "v7.56", "v7.58", "v7.59", "v7.61", "v7.62", "v7.63", "v7.64", "v7.65",
    "v7.66", "v7.67", "v7.68", "v7.71", "v7.74", "v7.75",
  ],
  "src/app/methodology/sections/core/liquidity-pool-matching-details.tsx": [
    "since v6.9", "since v6.93", "since v7.4", "since v7.54", "since v7.55",
    "since v7.56", "since v7.64", "since v7.75", "v6.0", "v6.2", "v6.3",
    "v6.44", "v6.9", "v6.9", "v6.93", "v7.3", "v7.56", "v7.62",
  ],
  "src/app/methodology/sections/core/liquidity-technical-details.tsx": ["v6.97"],
  "src/app/methodology/sections/core/mint-burn-flow-section.tsx": ["since v6.27", "v6.22", "v6.41"],
  "src/app/methodology/sections/core/redemption-backstop-section.tsx": ["since v4.71", "v4.49", "v4.5"],
  "src/app/methodology/sections/core/safety-scores-technical-details.tsx": ["v8.17"],
  "src/app/methodology/sections/core/stability-index-section.tsx": ["v3.67", "v3.68", "v3.69", "v3.71"],
  "src/app/methodology/sections/monitoring/chain-health-section.tsx": ["v1.91"],
  "src/app/methodology/sections/monitoring/pegscore-dews-overview.tsx": ["since v6.41"],
  "src/app/methodology/sections/monitoring/pegscore-dews-technical-details.tsx": ["v6.56"],
  "src/app/methodology/sections/monitoring/yield-intelligence-section.tsx": ["v8.31", "v8.43"],
  "src/lib/methodology-content/blacklist.ts": ["v4.3"],
  "src/lib/methodology-content/chain-health.ts": ["v1.91"],
  "src/lib/methodology-content/depeg-resolver.ts": ["v4.7"],
  "src/lib/methodology-content/liquidity.ts": [
    "since v6.0", "since v7.53", "since v7.54", "since v7.54", "since v7.55",
    "since v7.56", "since v7.61", "since v7.63", "since v7.70", "since v7.73",
    "v6.44", "v6.93", "v6.95", "v6.96", "v7.1", "v7.1", "v7.2", "v7.2",
    "v7.4", "v7.51", "v7.52", "v7.56", "v7.56", "v7.58", "v7.64", "v7.65",
    "v7.66", "v7.67", "v7.68", "v7.71", "v7.74", "v7.75",
  ],
  "src/lib/methodology-content/mint-authority.ts": ["v9.1"],
  "src/lib/methodology-content/mint-burn.ts": [
    "v6.24", "v6.26", "v6.27", "v6.29", "v6.30", "v6.31", "v6.31", "v6.32",
    "v6.33", "v6.34", "v6.35", "v6.36", "v6.38", "v6.38", "v6.39", "v6.40",
    "v6.41", "v6.42", "v6.43", "v6.44", "v6.53", "v6.54", "v6.55", "v6.56",
  ],
  "src/lib/methodology-content/pegscore-dews.ts": [
    "v6.33", "v6.34", "v6.41", "v6.41", "v6.45", "v6.49", "v6.55", "v6.56",
    "v6.57", "v6.59", "v6.60",
  ],
  "src/lib/methodology-content/pricing.ts": ["v6.72"],
  "src/lib/methodology-content/redemption.ts": [
    "since v4.39", "since v4.4", "since v4.42", "since v4.44", "since v4.72",
    "v1.2", "v4.48", "v4.49", "v4.5", "v4.51", "v4.58", "v4.59", "v4.60",
    "v4.61", "v4.62", "v4.63", "v4.64", "v4.65", "v4.66", "v4.68", "v4.69",
    "v4.70", "v4.71",
  ],
  "src/lib/methodology-content/safety/exit-and-morpho.ts": ["v1.1"],
  "src/lib/methodology-content/safety/index.ts": ["v8.17"],
  "src/lib/methodology-content/safety/publication-and-admission.ts": ["v8.17"],
  "src/lib/methodology-content/stability.ts": ["v3.67", "v3.68", "v3.69", "v3.71"],
  "src/lib/methodology-content/yield.ts": [
    "v8.48", "v8.49", "v8.51", "v8.52", "v8.53", "v8.63", "v8.68", "v8.69",
    "v8.71", "v8.72", "v8.73", "v8.74", "v8.75", "v8.76",
  ],
};

export function scanMethodologyDiaryTokens(file: string, source: string): string[] {
  const isJson = file.endsWith(".json");
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    isJson ? ts.ScriptKind.JSON : file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const tokens: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isPropertyAssignment(node)) {
      const key = propertyKeyName(node.name);
      if (key === "href" || key === "id") return;
      if (isJson) {
        visit(node.initializer);
        return;
      }
    }
    if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name) && METHODOLOGY_R1_NON_PROSE_ATTRS.has(node.name.text)) {
      return;
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      for (const match of node.text.replace(/\s+/g, " ").matchAll(METHODOLOGY_R1_PATTERN)) {
        tokens.push(match[0].toLowerCase());
      }
    } else if (ts.isJsxText(node)) {
      for (const match of node.getText(sourceFile).replace(/\s+/g, " ").matchAll(METHODOLOGY_R1_PATTERN)) {
        tokens.push(match[0].toLowerCase());
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return tokens;
}

export function collectMethodologyDiaryViolations(
  repoRoot = process.cwd(),
  baseline: Readonly<Record<string, readonly string[]>> = LEGACY_METHODOLOGY_DIARY_MENTIONS,
): string[] {
  for (const target of METHODOLOGY_R1_REQUIRED_TARGETS) {
    if (!existsSync(join(repoRoot, target))) {
      return [`${target}: [methodology-r1-diary] Required methodology prose scan target is missing`];
    }
  }
  const files = [...new Set(globSync([...METHODOLOGY_R1_CORPUS_GLOBS], { cwd: repoRoot }))]
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !file.split("/").some((part) => part.startsWith(".") || part === "__tests__"))
    .filter((file) => !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file))
    .sort();
  const remaining = new Map<string, string[]>(
    Object.entries(baseline).map(([file, tokens]) => [file, [...tokens]]),
  );
  const issues: string[] = [];
  for (const file of files) {
    const allowed = remaining.get(file);
    for (const token of scanMethodologyDiaryTokens(file, readFileSync(join(repoRoot, file), "utf8"))) {
      const idx = allowed ? allowed.indexOf(token) : -1;
      if (idx >= 0) {
        allowed!.splice(idx, 1);
      } else {
        issues.push(
          `${file}: [methodology-r1-diary] New version diary mention "${token}" (state the current rule and link to the structured changelog archive instead)`,
        );
      }
    }
  }
  for (const [file, tokens] of remaining.entries()) {
    for (const token of tokens) {
      issues.push(`${file}: [stale-methodology-r1-allowance] Remove retired diary baseline entry "${token}"`);
    }
  }
  return issues;
}

function parseLegacyMethodologyDiaryMap(source: string): Record<string, string[]> | null {
  const sf = ts.createSourceFile("check-editorial-content.ts", source, ts.ScriptTarget.Latest, true);
  const expr = findConstInitializer(sf, "LEGACY_METHODOLOGY_DIARY_MENTIONS");
  if (!expr || !ts.isObjectLiteralExpression(expr)) return null;
  const out: Record<string, string[]> = {};
  for (const prop of expr.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = propertyKeyName(prop.name);
    const val = unwrapExpression(prop.initializer);
    if (!key || !ts.isArrayLiteralExpression(val)) continue;
    out[key] = val.elements.flatMap((el) => {
      const unwrapped = unwrapExpression(el);
      return ts.isStringLiteralLike(unwrapped) ? [unwrapped.text] : [];
    });
  }
  return out;
}

/**
 * Active coin notices are urgent Pharos prose: hard `notice`-register findings
 * fail the gate, advisory ones stay authoring feedback. Archived and stub
 * coins keep their historical wording.
 */
function coinNoticeEditorialIssues(
  repoRoot: string,
  coinFiles: readonly string[],
  scanEditorialText: EditorialStyleModule["scanEditorialText"],
): string[] {
  const issues: string[] = [];
  for (const file of coinFiles) {
    let coin: { status?: unknown; notices?: unknown } | null;
    try { coin = JSON.parse(readFileSync(join(repoRoot, "shared/data/stablecoins/coins", file), "utf8")); }
    catch (error) { issues.push(`shared/data/stablecoins/coins/${file}: ${String(error)}`); continue; }
    if (coin == null || (coin.status != null && coin.status !== "active") || !Array.isArray(coin.notices)) continue;
    const path = `shared/data/stablecoins/coins/${file}`;
    if (coin.notices.length > 3) issues.push(`${path}: [notice-count] At most 3 active notices per coin`);
    for (const [index, notice] of (coin.notices as (Record<string, unknown> | null)[]).entries()) {
      for (const field of ["title", "message"] as const) {
        const text = notice?.[field];
        if (typeof text !== "string") continue;
        const limit = field === "title" ? 80 : 500;
        if (text.length > limit) issues.push(`${path}:notices[${index}].${field} [notice-length] Limit is ${limit} characters`);
        for (const finding of scanEditorialText(text, { register: "notice", field })) {
          if (finding.severity === "hard") issues.push(`shared/data/stablecoins/coins/${file}:notices[${index}].${field} [${finding.ruleId}] ${finding.excerpt}`);
        }
      }
    }
  }
  return issues;
}

// Shrink only. Each fingerprint binds one file, stable field, rule and exact
// offending value. A changed field must pass, and retired allowances must go.
const LEGACY_EDITORIAL = [
  // shared/data/methodology-changelogs/depeg-dews/v6.json
  "7bc9d9743621923141b96f82", "c24d007ce829749f21fac1e1", "669fe3b051fbfa87d2a17cff",
  // shared/data/methodology-changelogs/depeg-resolver/v4.json
  "0e77023c4b5590403f108eac",
  // shared/data/methodology-changelogs/depeg-resolver/v5.json
  "f6c02b5a4fec1df2217c44f9", "1bd6e7dde7645b28eda00ac0",
  // shared/data/methodology-changelogs/liquidity-score/v6.json
  "b525a5d332489f7b1c43c324", "e6ad3e7ed110c481e6cecce3", "cda1b806656699f84e8f727a", "08720e080b6823bc134d2dbe",
  "fea5a68c1a0991cac86c7dec", "7bae69a9f79a64a34c28d642", "f81ba04657a5d1e16a9b9c32", "f7fb756bf0aa94ffe2255c12",
  "52363351637604ba20305faa",
  // shared/data/methodology-changelogs/mint-burn-flow/v6.json
  "822414cc223e84f534f5cb9b",
  // shared/data/methodology-changelogs/pricing-pipeline/v6.json
  "9777c466c053016b888f38e3", "8671ddbaa4f988d3542f4d85", "20c769532b92d0253ef29ffe", "f56972b3a46160bab46f69f2",
  "74d455a1a140f19db41b2eb7", "c6d8dbd7ce3eccaad032452d", "48727563c44cf8dc57235ca2", "8482f5804ce03823d1bda6cd",
  "9f1384e3328a886902b01809", "663d1a253aadbe1dae3d9748",
  // shared/data/methodology-changelogs/redemption-backstop/v4.json
  "3bce391e7205a60ee2ead0e6", "49f2999cbbaf5eb63fbf9c86",
  // shared/data/methodology-changelogs/safety-score/v1.json
  "90dc66efca75bb0adaa80a53",
  // shared/data/methodology-changelogs/safety-score/v10.json
  "7313769ffeb3b708320a2a08", "d65fae82ed6da474b2267b0d", "2e8c7942bfa14515ceab8c63", "436afc6e1c7266b2aebf62d1",
  "270f048818867dae281fc4a3", "ad6ac16c16e7d638fa81ca3b", "c42eafb720abc35e614bfa7a", "19a872ef6b2501119fed68f4",
  "22a83751557ab3b3b664cace", "6bbf0c4c563efc759b53ec2f", "3e6e9f8f674604e0a7a6aee8", "016171366b8d8aa57beced66",
  "fcb33074e5a5c7b7edee5673", "51a729f3f41315b228d2a556", "c2a004ae90d43bd1f521ef81", "8fe28200438a1787f34e1e12",
  "f3dcff0bd79950462645eb37", "bfaa59cfe71f824c58db1694", "49e1e2247d037b91aebba6f6", "a9ca5880e07c0b7c6fa475aa",
  "5fb3e88b45b2733e68c25475", "35966630db22e45bee20b3bd", "697938782e69ddfe6c9aeac3", "db2ca1d7fabdbf12dfa02b8e",
  "26c2147341e70cd3d72e89ae", "57dffb81e9ff1a0c9ca2b03a", "25838a4db5794f2e5d479970", "904fb96440ac63f767db41fd",
  "095d03a1eed3a31fe4aa0d73", "b7157c7ef99385f1c2b0a750", "a1da19c8a60403eabd59ea92", "0849376b66d58e9e048511ac",
  "a177a9ffddcaf9391e4afefb", "104c676438ade4f82d5c7de0", "d404962cde90e97dc00413da", "d9bd38f95d52afa810071742",
  "7085a6f27a8fa7d98d3cffe8", "33035f56e4e16186e88282e5", "40a7e450530355eca375b160", "0808d6197850dddfdf07c6e9",
  "a5a77985334702f92cc7ff92", "9a2a619cf83dae0cfa3e43d4", "2f75657475ea32b42a9e4a02", "8f328d53ebb6def29a6210de",
  "5fd0f307091dd771277110d5", "4104b64ab08dc5509d1c2e83", "bfa1decd8cbc09a87771bf9c", "8e1dbcbee081d67435097bcb",
  "6eb6839ecceed6a67f10161a", "e7057ba7561bb73ab9c70d53", "139073c5bc25a5dec96c3e9f", "d459e396c2312785fcf8c3b0",
  "021c45e60a95566baf3c6ce6", "f51431bc1989c770e5e96be8", "31cb40dc6736958628c0d151", "0cad4dcc2765f4b503249d30",
  "05113f41da6000249dee1d4c", "30990e7bcef4c73f347084c9", "5e14ae55928e5b3055b51c65", "487a3ab07fbe6e7a6007b904",
  "1b1fb2ed86280bcdebfe365e", "2606d44954bd59f70a6fc36a", "7ad1c2c4dd667cfd009100fb", "a79ccd4ba67b8c594845f109",
  "5cb84c1ed60ee2c8e6155fbc", "4c4deac3191b8a9ae9c3faaf", "a89e526a9450fb591e8a771c", "e77481bb2c339371648e5333",
  "c9c2876f7e36effb7f43431a", "ef8b1b4ce7122168b136c00d", "5ac947e1d59df9c31fa69e27",
  // shared/data/methodology-changelogs/safety-score/v3.json
  "c26c6942512ae4e4b4c398bf",
  // shared/data/methodology-changelogs/safety-score/v5.json
  "853330fe5f48a095412d7e97", "4a7a7dc0a991f4101a67e95c", "5df8fd47993a4eb02b520b0b", "4f0daee00c4f27b625e2d067",
  "5f758a8a6b62bc45d55fb206",
  // shared/data/methodology-changelogs/safety-score/v8.json
  "95bdf585c90276ad5999c98a", "a8f3549759d7d1ba35210f7f", "ed36de5b439d341d13b7a16c",
  // shared/data/methodology-changelogs/safety-score/v9-activation.json
  "4d5671c974731f6d6b9a049c", "79f39a9718323427a98d625e",
  // shared/data/methodology-changelogs/yield-methodology/v8.json
  "7cf5783f58825064793d0800", "dfacb319edd323c0cadaaa99", "53a10db43a1cac0bf2e28ffe", "e349a39225b119fc5034f5cd",
  "1f2f0da476b870def6e31c8e", "01d46f166de6e8149c0b66bc", "47c12a64ec795d2a8a12a329", "1e3c03b29a1a2d953058649a",
  // src/data/changelogs/2026-04-19.json
  "4f848731567963bc7cef03ba", "7db2bf1eb13e37167a6da996", "bccceb9f6593774bed68c6a5", "dff32a8e519c3426c008033a",
  "cf5038eeeba790c89cce0fa5",
  // src/data/changelogs/2026-05-03.json
  "4bcd9e2b319e753127c8c595",
  // src/data/changelogs/2026-05-17.json
  "e17987adce8a985597058376", "84890157493aa7c8d10cd017", "cbfb4cde5ec3898472f194e0", "ca79554adfb7a41ec13df60d",
  // src/data/changelogs/2026-05-24.json
  "7aaebf5ac5bf1fa1b331b15a", "4e0bcc8cb5279fb91ce6df2c", "ba576b96181bff3252fb0294", "f4275078b730f27aac6de9c3",
  "0d6b51484f1944db6d1be188",
  // src/data/changelogs/2026-06-21.json
  "ae7cfea26e4d15a99fbf1cf7",
  // src/data/changelogs/2026-07-05.json
  "0cfedae7d8b21a42cb58320b",
  // src/data/changelogs/2026-07-12.json
  "5924aefd8ab0faf6bb92d0f7",
  // src/data/changelogs/2026-08-09.json
  "ed5a8a74d21ab9f200ca4088",
  // src/data/changelogs/2026-08-23.json
  "d2a44d3683b71981f37692e6", "3a4438d4cf7bbad82c4786b9",
  // src/data/changelogs/2026-09-13.json
  "d538e323f673879c73bd4f11",
  // src/data/changelogs/2026-09-20.json
  "dfd939c81492a91fba9d55db",
  // src/data/changelogs/2026-09-27.json
  "7d6d947bae383d28cc2417c2",
  // src/data/changelogs/2026-10-18.json
  "73444d9c1f08606c4cdc49e0",
  // src/data/changelogs/2026-11-22.json
  "2b1cda2b2b4ae2c43d04b4dc",
  // src/data/changelogs/2026-11-29.json
  "f6fa701aebb59245f2c16afb",
  // src/data/changelogs/2026-12-06.json
  "0bfd686f65de58d39557cc25",
  // src/data/changelogs/2026-12-13.json
  "c3dd0f0728a76e76a2c9d2f7",
  // src/data/changelogs/2026-12-20.json
  "ec2491be10e1ba80fee20bea",
];

// Shrink only, from the adoption of `no-pillar-ranking` (policy 1.5): summaries
// that may not be rewritten, such as those of frozen coins.
const LEGACY_PILLAR_RANKING = [
  "119e43ecf57da72a49215fbd", "554fcba8b44128c1b5af18d2", "85733039e2b2bad1a972e525", "89ba6cf1f19411581eed5cfe",
  "a163e44c5c9f58e32ce4f6fe", "bbbe1b04ad9e1932f5d8f38d",
];

// Shrink only: legacy hard findings across the six extended prose corpora
// (case studies, blog, mechanism explainers, failure scenarios, cemetery, compare).
const LEGACY_SIX_CORPUS_EDITORIAL = [
  // data/failure-scenarios.json
  "870f14443c0428c32e619e0f", "bd2ce098d6f6190c73c592ce", "d2bc8e1223f22df35b7d90d7", "0c1e6ac641684ab497e0cb7d",
  "5b5da2cac0254efac3ea4539", "aa860a339f0255e87adad2f1", "8eb19106ffc5c5f91dcfb8a5", "0fbff176f62a3603829c5b47",
  "0931d558c53d26a9ff2d1d03", "2493220a09f9e1b28c6f1708", "89a349878f228d0b099ef301", "7822adf65dc5cb0795249769",
  "080790508e849e1c273c8bae", "220da7f4e8bb6cbbb8c30f64", "ee5e66f908a026dee1e8bc9d", "4da3d3d1bd379171549cf4a4",
  "9f64916efd64d1e784796340", "82398c80de38b2d58a7f9ff6", "d4a248c349839a521a142a3d", "4c170302c25e655b666e352f",
  // shared/data/dead-stablecoins.json
  "063d9dad58a4037d3e5b1260", "15236dcd6a99cbee44cb07fc",
  // src/lib/compare-pages.ts
  "6649b385c38d353dad294ed5",
];

const summaries = z.record(z.string(), z.object({ title: z.string(), text: z.string(), updatedAt: z.string().optional(), factsAsOf: z.string().optional() }));
const MONTH = "(?:January|February|March|April|May|June|July|August|September|October|November|December)";
/** The group is set when the text names a month without a day. */
const STATED_DATE = new RegExp(String.raw`\b(?:\d{1,2} ${MONTH}|${MONTH} \d{1,2},?|(${MONTH})) 20\d{2}\b`, "g");
const annotations = z.array(z.object({ label: z.string(), note: z.string().optional(), quoted: z.boolean().optional() }));
const cemeteryRows = z.array(z.object({ id: z.string(), epitaph: z.string().optional(), obituary: z.string().optional() }));
const scenarioStage = z.object({
  id: z.string(),
  title: z.string().optional(),
  actor: z.string().optional(),
  action: z.string().optional(),
  actionIsCode: z.boolean().optional(),
  elapsed: z.string().optional(),
  cost: z.string().optional(),
  missingDefense: z.string().optional(),
  explanation: z.string().optional(),
});
const scenarioMap = z.record(z.string(), z.object({
  title: z.string().optional(),
  thesis: z.string().optional(),
  premise: z.string().optional(),
  stages: z.array(scenarioStage).optional(),
  branchPoint: z.object({
    branches: z.array(z.object({
      id: z.string(),
      label: z.string().optional(),
      keys: z.string().optional(),
      premise: z.string().optional(),
      stages: z.array(scenarioStage).optional(),
    })),
  }).optional(),
  keyFigures: z.array(z.object({ label: z.string().optional() })).optional(),
  window: z.object({ label: z.string().optional(), note: z.string().optional() }).optional(),
  defenders: z.array(z.object({ why: z.string().optional() })).optional(),
  falsifiers: z.array(z.object({ id: z.string(), condition: z.string().optional() })).optional(),
  exposure: z.array(z.object({ label: z.string().optional(), detail: z.string().optional() })).optional(),
}));

const MECHANISM_NON_PROSE_KEYS = new Set(["archetype", "id", "coinId", "href", "date", "name"]);

function findConstInitializer(sourceFile: ts.SourceFile, name: string): ts.Expression | null {
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === name && declaration.initializer) {
        return unwrapExpression(declaration.initializer);
      }
    }
  }
  return null;
}

function propertyKeyName(name: ts.PropertyName): string | null {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : null;
}

export function editorialPolicyMonotonicityIssues(
  repoRoot: string,
  base: string | undefined = process.env.PR_BASE_SHA || process.env.GITHUB_BASE_SHA,
  execGit: typeof execFileSync = execFileSync,
): string[] {
  if (!base) return [];
  const isGitRepo = existsSync(join(repoRoot, ".git"));
  const policyRelPath = "shared/data/editorial-policy.json";
  const policyPath = join(repoRoot, policyRelPath);
  if (!isGitRepo && !existsSync(policyPath)) return [];

  const gitCwd = isGitRepo ? repoRoot : process.cwd();
  let listed: string;
  try {
    listed = execGit(
      "git",
      ["ls-tree", "--name-only", "--end-of-options", base, "--", policyRelPath],
      { cwd: gitCwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  } catch (error) {
    return [`${policyRelPath} [editorial-policy-version] Unable to inspect base policy at ${base}: ${error instanceof Error ? error.message : String(error)}`];
  }
  if (!listed) return [];
  if (!existsSync(policyPath)) {
    return [`${policyRelPath} [editorial-policy-version] Editorial policy file is missing in HEAD while present at ${base}.`];
  }

  let priorPolicyRaw: string;
  try {
    priorPolicyRaw = execGit(
      "git",
      ["show", "--end-of-options", `${base}:${policyRelPath}`],
      { cwd: gitCwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (error) {
    return [`${policyRelPath} [editorial-policy-version] Unable to read base policy at ${base}: ${error instanceof Error ? error.message : String(error)}`];
  }

  try {
    assertMonotonicPolicyVersion(validatePolicy(priorPolicyRaw), validatePolicy(readFileSync(policyPath, "utf8")));
  } catch (error) {
    return [`${policyRelPath} [editorial-policy-version] ${error instanceof Error ? error.message : String(error)}`];
  }
  return [];
}

function proseGuard(issues: string[], scanEditorialText: EditorialStyleModule["scanEditorialText"]) {
  const remaining = new Set<string>([...LEGACY_EDITORIAL, ...LEGACY_PILLAR_RANKING, ...LEGACY_SIX_CORPUS_EDITORIAL]);
  function reject(path: string, field: string, rule: string, value: string, message: string) {
    const fingerprint = createHash("sha256").update(JSON.stringify([path, field, rule, value])).digest("hex").slice(0, 24);
    if (!remaining.delete(fingerprint)) issues.push(`${path}:${field} [${rule}] ${message}`);
  }

  function scan(path: string, field: string, register: string, value: string | undefined, exemptions?: readonly string[]) {
    if (value === undefined) return;
    const hard = scanEditorialText(value, { register, field, exemptions }).filter((finding) => finding.severity === "hard");
    for (const rule of new Set(hard.map((finding) => finding.ruleId))) {
      const matches = hard.filter((finding) => finding.ruleId === rule).map(({ excerpt }) => excerpt);
      reject(path, field, rule, value, matches.join(", "));
    }
  }

  function scanSidecars(root: string) {
    const summaryPath = "data/ai-summaries.json";
    try {
      const data = summaries.parse(JSON.parse(readFileSync(join(root, summaryPath), "utf8")));
      for (const [id, row] of Object.entries(data)) {
        for (const field of ["title", "text"] as const) scan(summaryPath, `${id}.${field}`, "coin-summary", row[field]);
        // A date after the last edit is a deadline, not a fact. A month still running at that edit can be one too.
        const edited = row.updatedAt ?? "";
        const newest = [...row.text.matchAll(STATED_DATE)]
          .map(([date, month]) => new Date(`${date} UTC`).toISOString().slice(0, month ? 7 : 10))
          .filter((date) => date.length === 7 ? date < edited.slice(0, 7) : date <= edited).sort().at(-1);
        if (row.factsAsOf && newest && newest > row.factsAsOf) issues.push(`${summaryPath}:${id}.factsAsOf [fact-date] The text states a fact of ${newest}`);
      }
    } catch (error) { issues.push(`${summaryPath}: ${String(error)}`); }

    const dir = "shared/data/annotations/coins";
    const files = globSync(`${dir}/**/*.json`, { cwd: root });
    if (!files.length) issues.push(`${dir}: missing annotation sources`);
    for (const path of files) {
      try {
        const rows = annotations.parse(JSON.parse(readFileSync(join(root, path), "utf8")));
        rows.forEach((row, index) => {
          if (!row.quoted) scan(path, `[${index}].label`, "technical-evidence", row.label);
          scan(path, `[${index}].note`, "technical-evidence", row.note);
        });
      } catch (error) { issues.push(`${path}: ${String(error)}`); }
    }
  }

  function weekly(path: string, entry: ChangelogEntry) {
    // Commit messages are verbatim Git history. The schema caps the manifest
    // and Field Notes. Keep the authored summary inside the collection brief.
    scan(path, "headline", "release-note", entry.headline);
    scan(path, "fieldNotes", "release-note", entry.fieldNotes);
    if (entry.headline && entry.headline.length > 120) reject(path, "headline", "headline-length", entry.headline, "Limit is 120 characters");
    if (entry.summary.length > 9) reject(path, "summary", "summary-count", String(entry.summary.length), "Limit is 9 summary items");
    entry.summary.forEach(({ label, description }, i) => {
      const key = `summary[${i}]`;
      scan(path, `${key}.label`, "release-note", label);
      scan(path, `${key}.description`, "release-note", description);
      const words = label.trim().split(/\s+/).length;
      if (words < 2 || words > 4) reject(path, `${key}.label`, "label-length", label, "Expected 2 to 4 words");
      if (description.length > 220) reject(path, `${key}.description`, "description-length", description, "Limit is 220 characters");
    });
  }

  function methodology(path: string, entries: z.output<typeof MethodologyContentSchema>) {
    const prose = (field: string, text: string) => scan(path, field, "technical-release-note", text);
    function detail(prefix: string, blocks: readonly MethodologyChangelogDetailBlock[]) {
      blocks.forEach((block, index) => {
        const key = `${prefix}[${index}]`;
        switch (block.kind) {
          case "section":
            prose(`${key}.heading`, block.heading);
            detail(`${key}.blocks`, block.blocks);
            break;
          case "paragraph":
          case "list": {
            const items = block.kind === "list" ? block.items : [block.text];
            items.forEach((item, i) => prose(`${key}.text[${i}]`, typeof item === "string" ? item :
              item.map((span) => typeof span === "string" ? span : "emphasis" in span ? span.emphasis : " ").join("")));
            break;
          }
          case "table":
            prose(`${key}.ariaLabel`, block.ariaLabel);
            for (const column of block.columns) prose(`${key}.${column.id}.label`, column.label);
            for (const row of block.rows) {
              for (const [column, cell] of Object.entries(row.cells)) prose(`${key}.${row.id}.${column}`, cell);
            }
        }
      });
    }
    for (const entry of entries) {
      const key = `v${entry.version}`;
      prose(`${key}.title`, entry.title);
      prose(`${key}.summary`, entry.summary);
      entry.impact.forEach((text, i) => prose(`${key}.impact[${i}]`, text));
      entry.movers?.forEach((row) => prose(`${key}.movers.${row.assetId}.reason`, row.reason));
      detail(`${key}.detail`, entry.detail ?? []);
    }
  }

  function caseStudy(path: string, study: CaseStudy) {
    const prose = (field: string, text: string | undefined) => scan(path, field, "long-form", text);
    prose("eyebrow", study.eyebrow);
    prose("title", study.title);
    prose("subtitle", study.subtitle);
    prose("metaTitle", study.metaTitle);
    prose("metaDescription", study.metaDescription);
    study.lead.forEach((text, i) => prose(`lead[${i}]`, text));
    study.takeaways?.forEach((text, i) => prose(`takeaways[${i}]`, text));
    study.relatedCoins?.forEach((row) => prose(`relatedCoins[${row.coinId}].note`, row.note));
    study.timeline.forEach((row, i) => {
      prose(`timeline[${i}].headline`, row.headline);
      prose(`timeline[${i}].body`, row.body);
    });
    for (const section of study.sections) {
      prose(`sections[${section.id}].heading`, section.heading);
      section.paragraphs.forEach((text, j) => prose(`sections[${section.id}].paragraphs[${j}]`, text));
    }
    study.dataWidgets?.forEach((widget, i) => prose(`dataWidgets[${i}].caption`, widget.caption));
    study.watchpoints.forEach((text, i) => prose(`watchpoints[${i}]`, text));
    study.crossLinks.forEach((link, i) => prose(`crossLinks[${i}].label`, link.label));
  }

  function scanExtendedCorpora(root: string) {
    // 1. Blog markdown posts + blog registry metadata (register: long-form)
    const blogPostsDir = "src/data/blog/posts";
    const blogPostFiles = globSync(`${blogPostsDir}/*.md`, { cwd: root }).sort();
    if (!blogPostFiles.length) issues.push(`${blogPostsDir}: missing blog post sources`);
    for (const file of blogPostFiles) {
      const label = file.replaceAll("\\", "/");
      try {
        const raw = readFileSync(join(root, file), "utf8");
        const stripped = raw.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]+`/g, "");
        scan(label, "body", "long-form", stripped);
      } catch (error) { issues.push(`${label}: ${String(error)}`); }
    }
    const blogIndexPath = "src/data/blog/index.ts";
    try {
      const sf = ts.createSourceFile(blogIndexPath, readFileSync(join(root, blogIndexPath), "utf8"), ts.ScriptTarget.Latest, true);
      const postsExpr = findConstInitializer(sf, "BLOG_POSTS");
      if (!postsExpr || !ts.isArrayLiteralExpression(postsExpr)) {
        issues.push(`${blogIndexPath}: missing BLOG_POSTS array`);
      } else {
        for (const el of postsExpr.elements) {
          const obj = unwrapExpression(el);
          if (!ts.isObjectLiteralExpression(obj)) continue;
          const fields: Record<string, string> = {};
          for (const prop of obj.properties) {
            if (!ts.isPropertyAssignment(prop)) continue;
            const key = propertyKeyName(prop.name);
            const val = unwrapExpression(prop.initializer);
            if (key && ts.isStringLiteralLike(val)) fields[key] = val.text;
          }
          const slug = fields.slug ?? "unknown";
          for (const field of ["title", "description", "coverAlt"] as const) {
            scan(blogIndexPath, `${slug}.${field}`, "long-form", fields[field]);
          }
        }
      }
    } catch (error) { issues.push(`${blogIndexPath}: ${String(error)}`); }

    // 2. Mechanism explainers (register: reference-teaching)
    const mechDir = "src/lib/mechanism-explainers";
    const mechFiles = globSync(`${mechDir}/*.ts`, { cwd: root })
      .filter((file) => !["index.ts", "types.ts", "editorial-check.ts"].includes(basename(file)) && !file.endsWith(".test.ts"))
      .sort();
    if (!mechFiles.length) issues.push(`${mechDir}: missing mechanism explainer sources`);
    for (const file of mechFiles) {
      const label = file.replaceAll("\\", "/");
      try {
        const sf = ts.createSourceFile(label, readFileSync(join(root, file), "utf8"), ts.ScriptTarget.Latest, true);
        const contentExpr = findConstInitializer(sf, "content");
        if (!contentExpr) { issues.push(`${label}: missing content export`); continue; }
        const walk = (expr: ts.Expression, prefix: string): void => {
          const node = unwrapExpression(expr);
          if (ts.isStringLiteralLike(node)) { scan(label, prefix, "reference-teaching", node.text); return; }
          if (ts.isArrayLiteralExpression(node)) {
            node.elements.forEach((el, index) => {
              const unwrapped = unwrapExpression(el);
              let key = `${prefix}[${index}]`;
              if (ts.isObjectLiteralExpression(unwrapped)) {
                for (const prop of unwrapped.properties) {
                  if (!ts.isPropertyAssignment(prop)) continue;
                  const propKey = propertyKeyName(prop.name);
                  const propVal = unwrapExpression(prop.initializer);
                  if ((propKey === "id" || propKey === "coinId") && ts.isStringLiteralLike(propVal)) {
                    key = `${prefix}[${propVal.text}]`;
                    break;
                  }
                }
              }
              walk(unwrapped, key);
            });
            return;
          }
          if (ts.isObjectLiteralExpression(node)) {
            for (const prop of node.properties) {
              if (!ts.isPropertyAssignment(prop)) continue;
              const key = propertyKeyName(prop.name);
              if (!key || MECHANISM_NON_PROSE_KEYS.has(key)) continue;
              walk(prop.initializer, prefix ? `${prefix}.${key}` : key);
            }
          }
        };
        walk(contentExpr, "");
      } catch (error) { issues.push(`${label}: ${String(error)}`); }
    }

    // 3. Failure scenarios (READ-ONLY scan, register: analytical-explanation)
    const scenarioPath = "data/failure-scenarios.json";
    try {
      const scenarios = scenarioMap.parse(JSON.parse(readFileSync(join(root, scenarioPath), "utf8")));
      const scanStage = (coinId: string, prefix: string, stage: z.output<typeof scenarioStage>) => {
        const key = `${coinId}.${prefix}[${stage.id}]`;
        for (const field of ["title", "actor", "elapsed", "cost", "missingDefense", "explanation"] as const) {
          scan(scenarioPath, `${key}.${field}`, "analytical-explanation", stage[field]);
        }
        if (!stage.actionIsCode) scan(scenarioPath, `${key}.action`, "analytical-explanation", stage.action);
      };
      for (const [coinId, scenario] of Object.entries(scenarios)) {
        for (const field of ["title", "thesis", "premise"] as const) {
          scan(scenarioPath, `${coinId}.${field}`, "analytical-explanation", scenario[field]);
        }
        scenario.stages?.forEach((stage) => scanStage(coinId, "stages", stage));
        scenario.branchPoint?.branches.forEach((branch) => {
          for (const field of ["label", "keys", "premise"] as const) {
            scan(scenarioPath, `${coinId}.branches[${branch.id}].${field}`, "analytical-explanation", branch[field]);
          }
          branch.stages?.forEach((stage) => scanStage(coinId, `branches[${branch.id}].stages`, stage));
        });
        scenario.keyFigures?.forEach((fig, i) => scan(scenarioPath, `${coinId}.keyFigures[${i}].label`, "analytical-explanation", fig.label));
        if (scenario.window) {
          scan(scenarioPath, `${coinId}.window.label`, "analytical-explanation", scenario.window.label);
          scan(scenarioPath, `${coinId}.window.note`, "analytical-explanation", scenario.window.note);
        }
        scenario.defenders?.forEach((def, i) => scan(scenarioPath, `${coinId}.defenders[${i}].why`, "analytical-explanation", def.why));
        scenario.falsifiers?.forEach((fal) => scan(scenarioPath, `${coinId}.falsifiers[${fal.id}].condition`, "analytical-explanation", fal.condition));
        scenario.exposure?.forEach((exp, i) => {
          scan(scenarioPath, `${coinId}.exposure[${i}].label`, "analytical-explanation", exp.label);
          scan(scenarioPath, `${coinId}.exposure[${i}].detail`, "analytical-explanation", exp.detail);
        });
      }
    } catch (error) { issues.push(`${scenarioPath}: ${String(error)}`); }

    // 4. Cemetery (register: cemetery with literal-cemetery exemption)
    const cemeteryPath = "shared/data/dead-stablecoins.json";
    try {
      const rows = cemeteryRows.parse(JSON.parse(readFileSync(join(root, cemeteryPath), "utf8")));
      for (const row of rows) {
        scan(cemeteryPath, `${row.id}.epitaph`, "cemetery", row.epitaph, ["literal-cemetery"]);
        scan(cemeteryPath, `${row.id}.obituary`, "cemetery", row.obituary, ["literal-cemetery"]);
      }
    } catch (error) { issues.push(`${cemeteryPath}: ${String(error)}`); }

    // 5. Compare pages (register: analytical-explanation)
    const comparePath = "src/lib/compare-pages.ts";
    try {
      const sf = ts.createSourceFile(comparePath, readFileSync(join(root, comparePath), "utf8"), ts.ScriptTarget.Latest, true);
      const editorialExpr = findConstInitializer(sf, "COMPARISON_EDITORIAL");
      if (!editorialExpr || !ts.isObjectLiteralExpression(editorialExpr)) {
        issues.push(`${comparePath}: missing COMPARISON_EDITORIAL map`);
      } else {
        for (const prop of editorialExpr.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const slug = propertyKeyName(prop.name);
          const entry = unwrapExpression(prop.initializer);
          if (!slug || !ts.isObjectLiteralExpression(entry)) continue;
          for (const fieldProp of entry.properties) {
            if (!ts.isPropertyAssignment(fieldProp)) continue;
            const fieldKey = propertyKeyName(fieldProp.name);
            const fieldVal = unwrapExpression(fieldProp.initializer);
            if ((fieldKey === "intro" || fieldKey === "answer") && ts.isStringLiteralLike(fieldVal)) {
              scan(comparePath, `${slug}.${fieldKey}`, "analytical-explanation", fieldVal.text);
            } else if (fieldKey === "sections" && ts.isArrayLiteralExpression(fieldVal)) {
              fieldVal.elements.forEach((secEl, i) => {
                const secObj = unwrapExpression(secEl);
                if (!ts.isObjectLiteralExpression(secObj)) return;
                for (const secProp of secObj.properties) {
                  if (!ts.isPropertyAssignment(secProp)) continue;
                  const secKey = propertyKeyName(secProp.name);
                  const secVal = unwrapExpression(secProp.initializer);
                  if ((secKey === "question" || secKey === "answer") && ts.isStringLiteralLike(secVal)) {
                    scan(comparePath, `${slug}.sections[${i}].${secKey}`, "analytical-explanation", secVal.text);
                  }
                }
              });
            }
          }
        }
      }
    } catch (error) { issues.push(`${comparePath}: ${String(error)}`); }
  }

  function finish(repoRoot: string) {
    const base = process.env.PR_BASE_SHA || process.env.GITHUB_BASE_SHA;
    if (base) {
      const gitCwd = existsSync(join(repoRoot, ".git")) ? repoRoot : process.cwd();
      const prior = execFileSync("git", ["show", "--end-of-options", `${base}:scripts/ci/check-editorial-content.ts`], {
        cwd: gitCwd,
        encoding: "utf8",
      });
      // The first adoption has no baseline. Once present, replacements as
      // well as net growth must fail even when old debt is removed together.
      for (const [name, fingerprints] of Object.entries({ LEGACY_EDITORIAL, LEGACY_PILLAR_RANKING, LEGACY_SIX_CORPUS_EDITORIAL })) {
        if (!prior.includes(`const ${name} = [`)) continue;
        for (const fingerprint of fingerprints) {
          if (!prior.includes(`"${fingerprint}"`)) issues.push(`[new-editorial-allowance] Remove ${fingerprint}`);
        }
      }
      const priorDiary = parseLegacyMethodologyDiaryMap(prior);
      if (priorDiary) {
        // Compare as one multiset across all files so pure moves/splits of
        // grandfathered sections can re-key existing entries without adding debt.
        const priorMultiset = Object.values(priorDiary).flat();
        for (const [file, tokens] of Object.entries(LEGACY_METHODOLOGY_DIARY_MENTIONS)) {
          for (const token of tokens) {
            const idx = priorMultiset.indexOf(token);
            if (idx >= 0) priorMultiset.splice(idx, 1);
            else issues.push(`${file}: [new-methodology-r1-allowance] Remove added diary baseline entry "${token}"`);
          }
        }
      }
      issues.push(...editorialPolicyMonotonicityIssues(repoRoot, base));
    }
    for (const fingerprint of remaining) issues.push(`[stale-editorial-allowance] Remove ${fingerprint}`);
  }
  return { scanSidecars, scanExtendedCorpora, weekly, methodology, caseStudy, finish };
}

export async function checkEditorialContent(repoRoot = process.cwd()): Promise<string[]> {
  const [{ scanEditorialText }, { PUBLIC_ROUTE_PATHS }, { mechanismExplainerIssues }] = await Promise.all([
    loadEditorialStyle(),
    import("../../src/lib/public-route-inventory"),
    import("../../src/lib/mechanism-explainers/editorial-check"),
  ]);
  const issues: string[] = [];
  const guard = proseGuard(issues, scanEditorialText);
  guard.scanSidecars(repoRoot);
  guard.scanExtendedCorpora(repoRoot);
  const routes = new Set(PUBLIC_ROUTE_PATHS);
  const coinFiles = readdirSync(join(repoRoot, "shared/data/stablecoins/coins")).filter((name) => name.endsWith(".json")).sort();
  issues.push(...coinNoticeEditorialIssues(repoRoot, coinFiles, scanEditorialText));
  const references = {
    routes,
    coinIds: new Set(coinFiles.map((name) => name.slice(0, -5))),
    cemeteryIds: new Set<string>((JSON.parse(readFileSync(join(repoRoot, "public/datasets/stablecoin-cemetery.json"), "utf8")).rows as { id: string }[]).map((row) => row.id)),
  };
  const surfaces = [
    { dir: "shared/data/methodology-changelogs", schema: MethodologyContentSchema, owners: ["shared/lib/methodology-versions/registry.generated.ts"] },
    { dir: "src/data/changelogs", schema: WeeklyContentSchema, owners: ["src/data/changelogs/index.ts"] },
    { dir: "src/lib/case-studies", schema: CaseStudyContentSchema, owners: ["src/lib/case-studies/index.ts"] },
  ];
  for (const surface of surfaces) {
    const registered = registeredJsonFiles(repoRoot, surface.owners);
    const sources = collectSourceFiles(join(repoRoot, surface.dir), {
      extensions: [".json", ".ts"],
      excludedDirs: ["__tests__"],
      skipDotEntries: true,
    });
    const jsonFiles = new Set(sources.filter((path) => path.endsWith(".json")));
    for (const path of registered) if (!jsonFiles.has(path)) issues.push(`${relative(repoRoot, path)}: Registered content source is missing`);
    for (const path of sources) {
      const label = relative(repoRoot, path).replaceAll("\\", "/");
      if (path.endsWith(".ts")) {
        if (!["index.ts", "types.ts"].includes(basename(path))) issues.push(`${label}: Prose must be authored as JSON, not TypeScript`);
        continue;
      }
      if (!registered.has(path)) issues.push(`${label}: Content source is not registered`);
      let input: unknown;
      try { input = JSON.parse(readFileSync(path, "utf8")); }
      catch (error) { issues.push(`${label}: ${String(error)}`); continue; }
      const parsed = surface.schema.safeParse(input);
      if (!parsed.success) {
        issues.push(...parsed.error.issues.map((issue) => `${label}:${issue.path.join(".")}: ${issue.message}`));
        continue;
      }
      issues.push(...editorialReferenceIssues(parsed.data, references).map((issue) => `${label}:${issue}`));
      if (surface.dir === "src/data/changelogs") {
        const entry = WeeklyContentSchema.parse(parsed.data);
        guard.weekly(label, entry);
        if (basename(path, ".json") !== entry.dateRange.to) issues.push(`${label}: Filename must match dateRange.to`);
      } else if (surface.dir === "shared/data/methodology-changelogs") {
        if (Array.isArray(parsed.data)) guard.methodology(label, parsed.data);
      } else if (surface.dir === "src/lib/case-studies") {
        const study = CaseStudyContentSchema.parse(parsed.data);
        guard.caseStudy(label, study);
        if (basename(path, ".json") !== study.slug) issues.push(`${label}: Filename must match slug`);
      }
    }
  }
  guard.finish(repoRoot);
  for (const [path, schema] of [
    ["src/app/dependency-map/content.json", DependencyMapContentSchema],
    ["src/lib/dependency-exposure-content.json", DependencyExposureContentSchema],
  ] as const) {
    const parsed = schema.safeParse(JSON.parse(readFileSync(join(repoRoot, path), "utf8")));
    if (!parsed.success) issues.push(...parsed.error.issues.map((issue) => `${path}:${issue.path.join(".")}: ${issue.message}`));
    else issues.push(...editorialReferenceIssues(parsed.data, references).map((issue) => `${path}:${issue}`));
  }
  // Validate ADR-3 declarations here even when generation/checks run in production mode.
  for (const lane of Object.values(METHODOLOGY_HISTORIES)) {
    try { validateMethodologyVersion(lane); }
    catch (error) { issues.push(`${lane.changelogPath}: ${String(error)}`); }
  }
  issues.push(...mechanismExplainerIssues());
  try {
    for (const file of discoverSelectorEditorialCorpus(repoRoot)) {
      for (const finding of await scanSelectorEditorialSource(file, readFileSync(file, "utf8"))) {
        issues.push(`${relative(repoRoot, file)}:${finding.line} [${finding.rule}] ${finding.match} — ${finding.excerpt}`);
      }
    }
  } catch (error) {
    issues.push(error instanceof Error ? error.message : String(error));
  }
  issues.push(...collectMethodologyDiaryViolations(repoRoot));
  return issues;
}

export function extractEditorialViolationRule(issue: string): string {
  return issue.match(/(?:^|\s)\[([a-z][a-z0-9-]*)\](?=\s|$)/)?.[1] ?? "editorial-content";
}

runDirectCli(import.meta.url, async () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { json: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const preflight = findMissingBootstrapArtifacts({ artifactIds: EDITORIAL_REQUIRED_BOOTSTRAP_ARTIFACTS });
  if (!preflight.ok) {
    process.exitCode = reportViolations({
      guard: "editorial-content",
      json: values.json === true,
      violations: [{
        rule: "missing-bootstrap-artifacts",
        file: "scripts/ci/check-editorial-content.ts",
        message: formatMissingArtifactsError("check:editorial-content", preflight),
        fix: `Run \`${preflight.remediation}\``,
      }],
    });
    return;
  }
  const issues = await checkEditorialContent();
  process.exitCode = reportViolations({
    guard: "editorial-content", json: values.json === true,
    violations: issues.map((issue) => sourceViolation(extractEditorialViolationRule(issue), issue, "scripts/ci/check-editorial-content.ts")),
    summary: issues.length ? undefined : "Editorial JSON metadata, registry membership, ADR-3, internal references, and prose in active notices, AI summaries, annotations and changelogs validated.",
  });
}, { label: "check:editorial-content", usage: USAGE });
