import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { OwnerRulingsRegistrySchema } from "@shared/types/owner-rulings";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";

const usage = "Usage: npm run check:review-registry-wiring -- [--json]";
type Registry = { registry: string; ownerSkill?: string; source?: string; sourceSymbol?: string; coinField?: string };
const dateField = /^(?:reviewBy|expiresAt|nextReviewAt)$/;

function jsonFields(value: unknown, prefix = ""): string[] {
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([name, child]) => {
    if (dateField.test(name)) return [prefix];
    return jsonFields(child, prefix ? `${prefix}.${name}` : name);
  });
}

// Look for authored deadlines in data declarations, excluding types, schema
// validators and runtime TTLs computed from request timestamps.
function hasDeadline(node: ts.Node): boolean {
  if (ts.isPropertyAssignment(node) && dateField.test(node.name.getText().replace(/["']/g, ""))) {
    const value = node.initializer;
    return ts.isStringLiteralLike(value) || ts.isNumericLiteral(value)
      || /^(?:Date\.(?:UTC|parse)\(|nextReviewAt\(|[A-Z][A-Z_0-9]+$)/.test(value.getText());
  }
  return ts.forEachChild(node, hasDeadline) === true;
}

export function checkWiring(root: string, registries: readonly Registry[], digest: string) {
  const errors: string[] = [];
  const symbols = new Set<string>();
  const sources = new Set<string>();
  const fields = new Set<string>();
  for (const { registry, ownerSkill, source, sourceSymbol, coinField } of registries) {
    if (!ownerSkill || !/^[a-z0-9-]+$/.test(ownerSkill)
      || !statSync(join(root, ".agents/skills", ownerSkill, "SKILL.md"), { throwIfNoEntry: false })?.isFile()) {
      errors.push(`${registry}: invalid ownerSkill ${ownerSkill ?? "(missing)"}`);
    }
    if (source) sources.add(source);
    if (coinField) fields.add(coinField);
    const symbol = sourceSymbol ?? /\(([A-Z_0-9]+)\)$/.exec(registry)?.[1];
    if (symbol) symbols.add(symbol);
  }
  const imports = new Set<string>();
  for (const match of digest.matchAll(/from\s+["'](\.\.\/\.\.\/[^"']+)["']/g)) {
    imports.add(relative(root, resolve(root, "scripts/maintenance", match[1]!)));
  }
  function verify(file: string, symbol: string, node: ts.Node) {
    if (hasDeadline(node) && (!imports.has(file) || !symbols.has(symbol))) {
      errors.push(`${file}: unwired registry ${symbol}`);
    }
  }
  for (const dir of ["shared", "worker/src"]) {
    for (const entry of readdirSync(join(root, dir), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(?:[cm]?[jt]s|json)$/.test(entry.name)) continue;
      const file = relative(root, join(entry.parentPath, entry.name));
      if (/\/(?:__tests__|__fixtures__|test-helpers)\/|\.(?:test|spec|generated)\.|\/coins\.client\//.test(file)) continue;
      const text = readFileSync(resolve(root, file), "utf8");
      if (file === "shared/data/owner-rulings.json") {
        const result = OwnerRulingsRegistrySchema.safeParse(JSON.parse(text));
        if (!result.success) errors.push(`${file}: ${result.error.message}`);
      }
      if (!/\b(?:reviewBy|expiresAt|nextReviewAt)\b/.test(text)) continue;
      if (file.endsWith(".json")) {
        const coin = /^shared\/data\/stablecoins\/(coins|domains)\//.test(file);
        for (const field of new Set(jsonFields(JSON.parse(text)))) {
          if (coin ? [...fields].some((key) => field === key || field.startsWith(key + ".")) : sources.has(file)) continue;
          errors.push(`${file}: unwired review ${field}`);
        }
        continue;
      }
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      for (const statement of source.statements) {
        if (ts.isVariableStatement(statement)) {
          for (const { name, initializer } of statement.declarationList.declarations) {
            if (initializer) verify(file, name.getText(), initializer);
          }
        } else if (ts.isFunctionDeclaration(statement) && statement.body && /review|waiver|registry/i.test(statement.name?.text ?? "")) {
          verify(file, statement.name?.text ?? "default", statement.body);
        } else if (ts.isExportAssignment(statement)) {
          verify(file, "default", statement.expression);
        }
      }
    }
  }
  return { registries: registries.length, errors };
}

runDirectCli(import.meta.url, async () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: { json: { type: "boolean" } } });
  if (writeCliHelpIfRequested(values, usage)) return;
  const digest = "../maintenance/weekly-curation-digest.mjs";
  const { buildDatedReviewRegistries, REVIEW_LEDGERS } = await import(digest);
  const now = Date.now();
  const registries = buildDatedReviewRegistries(now, now, []);
  for (const [registry, ledger] of Object.entries(REVIEW_LEDGERS)) {
    registries.push({ registry, ...ledger as Pick<Registry, "ownerSkill"> });
  }
  const result = checkWiring(process.cwd(), registries,
    readFileSync(new URL(digest, import.meta.url), "utf8"));
  if (values.json) console.log(JSON.stringify(result));
  else console.log([`${result.registries} registries, ${result.errors.length} errors`, ...result.errors].join("\n"));
  if (result.errors.length) process.exitCode = 1;
}, { usage });
