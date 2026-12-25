import { execFileSync } from "node:child_process";
import { reportViolations, sourceViolation } from "../lib/report-violations.mts";
import { mechanismExplainerIssues } from "../../src/lib/mechanism-explainers/editorial-check";
import { existsSync, globSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { z } from "zod";
import { createHash } from "node:crypto";
import type { ChangelogEntry, MethodologyChangelogDetailBlock } from "@shared/types/editorial-content";
import { METHODOLOGY_CHANGELOG_REGISTRY } from "@shared/lib/methodology-versions/registry";
import { MINT_AUTHORITY_METHODOLOGY_PATH, MINT_AUTHORITY_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/constants";
import { EDITORIAL_POLICY, scanEditorialText } from "@shared/lib/editorial-style";
import { PUBLIC_ROUTE_PATHS } from "../../src/lib/public-route-inventory";
import { CaseStudyContentSchema, DependencyExposureContentSchema, DependencyMapContentSchema, MethodologyContentSchema, WeeklyContentSchema } from "@shared/types/editorial-content";
import { editorialReferenceIssues, validateMethodologyVersion } from "../lib/editorial-content";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { collectSourceFiles } from "../lib/source-files.mts";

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
const SELECTOR_EDITORIAL_RULE_IDS = new Set(
  EDITORIAL_POLICY.rules
    .filter(
      (rule) =>
        rule.severity.byRegister?.["analytical-explanation"] !== undefined ||
        rule.id === "no-investment-recommendation",
    )
    .map((rule) => rule.id),
);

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

export function scanSelectorEditorialSource(file: string, source: string): SelectorEditorialFinding[] {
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
      if (!SELECTOR_EDITORIAL_RULE_IDS.has(finding.ruleId)) continue;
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

/**
 * Active coin notices are urgent Pharos prose: hard `notice`-register findings
 * fail the gate, advisory ones stay authoring feedback. Archived and stub
 * coins keep their historical wording.
 */
function coinNoticeEditorialIssues(repoRoot: string, coinFiles: readonly string[]): string[] {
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
        // One legacy incident narrative exceeds the ordinary message budget.
        const legacy = file === "bnbusd-sigma-money.json" && index === 0;
        const limit = field === "title" ? 80 : legacy ? 764 : 500;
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
  "119e43ecf57da72a49215fbd", "4d2688545784a250d6dc7961", "554fcba8b44128c1b5af18d2", "631c0a248683f9e41ac7470c",
  "6b34a2cc94f2776b236ea86e", "85733039e2b2bad1a972e525", "89ba6cf1f19411581eed5cfe", "a163e44c5c9f58e32ce4f6fe",
  "bbbe1b04ad9e1932f5d8f38d", "bf3c3b9003d811e34831a3e3",
];

const summaries = z.record(z.string(), z.object({ title: z.string(), text: z.string(), updatedAt: z.string().optional(), factsAsOf: z.string().optional() }));
const MONTH = "(?:January|February|March|April|May|June|July|August|September|October|November|December)";
/** The group is set when the text names a month without a day. */
const STATED_DATE = new RegExp(String.raw`\b(?:\d{1,2} ${MONTH}|${MONTH} \d{1,2},?|(${MONTH})) 20\d{2}\b`, "g");
const annotations = z.array(z.object({ label: z.string(), note: z.string().optional(), quoted: z.boolean().optional() }));

function proseGuard(issues: string[]) {
  const remaining = new Set<string>([...LEGACY_EDITORIAL, ...LEGACY_PILLAR_RANKING]);
  function reject(path: string, field: string, rule: string, value: string, message: string) {
    const fingerprint = createHash("sha256").update(JSON.stringify([path, field, rule, value])).digest("hex").slice(0, 24);
    if (!remaining.delete(fingerprint)) issues.push(`${path}:${field} [${rule}] ${message}`);
  }

  function scan(path: string, field: string, register: string, value: string | undefined) {
    if (value === undefined) return;
    const hard = scanEditorialText(value, { register, field }).filter((finding) => finding.severity === "hard");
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

  function finish() {
    const base = process.env.PR_BASE_SHA || process.env.GITHUB_BASE_SHA;
    if (base) {
      const prior = execFileSync("git", ["show", "--end-of-options", `${base}:scripts/ci/check-editorial-content.ts`], { encoding: "utf8" });
      // The first adoption has no baseline. Once present, replacements as
      // well as net growth must fail even when old debt is removed together.
      for (const [name, fingerprints] of Object.entries({ LEGACY_EDITORIAL, LEGACY_PILLAR_RANKING })) {
        if (!prior.includes(`const ${name} = [`)) continue;
        for (const fingerprint of fingerprints) {
          if (!prior.includes(`"${fingerprint}"`)) issues.push(`[new-editorial-allowance] Remove ${fingerprint}`);
        }
      }
    }
    for (const fingerprint of remaining) issues.push(`[stale-editorial-allowance] Remove ${fingerprint}`);
  }
  return { scanSidecars, weekly, methodology, finish };
}

export function checkEditorialContent(repoRoot = process.cwd()): string[] {
  const issues: string[] = [];
  const guard = proseGuard(issues);
  guard.scanSidecars(repoRoot);
  const routes = new Set(PUBLIC_ROUTE_PATHS);
  const coinFiles = readdirSync(join(repoRoot, "shared/data/stablecoins/coins")).filter((name) => name.endsWith(".json")).sort();
  issues.push(...coinNoticeEditorialIssues(repoRoot, coinFiles));
  const references = {
    routes,
    coinIds: new Set(coinFiles.map((name) => name.slice(0, -5))),
    cemeteryIds: new Set<string>((JSON.parse(readFileSync(join(repoRoot, "public/datasets/stablecoin-cemetery.json"), "utf8")).rows as { id: string }[]).map((row) => row.id)),
  };
  const surfaces = [
    { dir: "shared/data/methodology-changelogs", schema: MethodologyContentSchema, owners: ["shared/lib/methodology-versions/registry.ts", "shared/lib/methodology-versions/depeg-resolver.ts", "shared/lib/methodology-versions/mint-authority.ts"] },
    { dir: "src/data/changelogs", schema: WeeklyContentSchema, owners: ["src/data/changelogs/index.ts"] },
    { dir: "src/lib/case-studies", schema: CaseStudyContentSchema, owners: ["src/lib/case-studies/index.ts"] },
  ];
  const validData = new Map<string, unknown>();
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
      validData.set(label, parsed.data);
      issues.push(...editorialReferenceIssues(parsed.data, references).map((issue) => `${label}:${issue}`));
      if (surface.dir === "src/data/changelogs") {
        const entry = WeeklyContentSchema.parse(parsed.data);
        guard.weekly(label, entry);
        if (basename(path, ".json") !== entry.dateRange.to) issues.push(`${label}: Filename must match dateRange.to`);
      } else if (surface.dir === "shared/data/methodology-changelogs") {
        if (Array.isArray(parsed.data)) guard.methodology(label, parsed.data);
      } else if (surface.dir === "src/lib/case-studies") {
        const study = CaseStudyContentSchema.parse(parsed.data);
        if (basename(path, ".json") !== study.slug) issues.push(`${label}: Filename must match slug`);
      }
    }
  }
  guard.finish();
  for (const [path, schema] of [
    ["src/app/dependency-map/content.json", DependencyMapContentSchema],
    ["src/lib/dependency-exposure-content.json", DependencyExposureContentSchema],
  ] as const) {
    const parsed = schema.safeParse(JSON.parse(readFileSync(join(repoRoot, path), "utf8")));
    if (!parsed.success) issues.push(...parsed.error.issues.map((issue) => `${path}:${issue.path.join(".")}: ${issue.message}`));
    else issues.push(...editorialReferenceIssues(parsed.data, references).map((issue) => `${path}:${issue}`));
  }
  // Validate ADR-3 declarations here even when generation/checks run in production mode.
  for (const lane of METHODOLOGY_CHANGELOG_REGISTRY) {
    try { validateMethodologyVersion({ currentVersion: lane.currentLabel.slice(1), changelogPath: lane.publicPath, changelog: lane.entries }); }
    catch (error) { issues.push(`${lane.publicPath}: ${String(error)}`); }
  }
  issues.push(...mechanismExplainerIssues());
  const mint = validData.get("shared/data/methodology-changelogs/mint-authority/v1.json");
  if (mint) {
    try { validateMethodologyVersion({ currentVersion: MINT_AUTHORITY_METHODOLOGY_VERSION, changelogPath: MINT_AUTHORITY_METHODOLOGY_PATH, changelog: MethodologyContentSchema.parse(mint) }); }
    catch (error) { issues.push(`mint-authority: ${String(error)}`); }
  }
  try {
    for (const file of discoverSelectorEditorialCorpus(repoRoot)) {
      for (const finding of scanSelectorEditorialSource(file, readFileSync(file, "utf8"))) {
        issues.push(`${relative(repoRoot, file)}:${finding.line} [${finding.rule}] ${finding.match} — ${finding.excerpt}`);
      }
    }
  } catch (error) {
    issues.push(error instanceof Error ? error.message : String(error));
  }
  return issues;
}

runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { json: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const issues = checkEditorialContent();
  process.exitCode = reportViolations({
    guard: "editorial-content", json: values.json === true,
    violations: issues.map((issue) => sourceViolation(issue.match(/\[([a-z-]+)\]/)?.[1] ?? "editorial-content", issue, "scripts/ci/check-editorial-content.ts")),
    summary: issues.length ? undefined : "Editorial JSON metadata, registry membership, ADR-3, internal references, and prose in active notices, AI summaries, annotations and changelogs validated.",
  });
}, { label: "check:editorial-content", usage: USAGE });
