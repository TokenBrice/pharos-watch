import {
  V9_EVALUATION_BUILD_SOURCE_PATHS,
  V9_SCORE_EVALUATOR_SOURCE_PATHS,
} from "./safety-score-v9-evaluation-inputs.mts";
import { METHODOLOGY_LANES, methodologyLeafName } from "../../shared/lib/methodology-versions/metadata.mts";
import { SITEMAP_COMMIT_DERIVED_SOURCE_PATHS } from "./sitemap-source-paths.mts";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CliUsageError } from "./cli-args.mjs";
import { resolveLocalPackageImport } from "./package-imports.mts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const PUBLIC_DOC_SOURCE_FILES = createRequire(import.meta.url)("../../shared/lib/public-doc-manifest.json");
const GLOB_CHAR_RE = /[*?[{]/;

const CLOSURE_MODULE_EXTENSIONS = [".mjs", ".js", ".cjs", ".mts", ".ts", ".cts", ".jsx", ".tsx", ".json"];
const CLOSURE_PARSE_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
const CLOSURE_LOCAL_ALIASES = [
  ["@", "src"],
  ["@shared", "shared"],
  ["@data", "data"],
];
const CLOSURE_ROOT_SPECIFIER_PREFIXES = ["src/", "shared/", "worker/", "functions/", "scripts/", "data/", "public/"];
const CLOSURE_REGEX_PRECEDING_KEYWORDS = new Set([
  "await", "case", "default", "delete", "do", "else", "in", "instanceof", "new",
  "of", "return", "throw", "typeof", "void", "yield",
]);
const defaultClosureFs = { existsSync, readFileSync, realpathSync, statSync };
const declaredPackagesCache = new WeakMap();

function isIdentCode(code, start = false) {
  if (code >= 128) return false;
  if (start) return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 95 || code === 36;
}

function scanQuoted(source, index) {
  const quote = source.charCodeAt(index);
  index++;
  while (index < source.length) {
    const c = source.charCodeAt(index);
    if (c === quote) return index + 1;
    if (c === 10) return index;
    if (c === 92) index++;
    index++;
  }
  return index;
}

function scanRegex(source, index) {
  index++;
  let inClass = false;
  while (index < source.length) {
    const c = source[index];
    if (c === "\\") { index += 2; continue; }
    if (c === "\n") return index;
    if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) {
      index++;
      while (index < source.length && isIdentCode(source.charCodeAt(index))) index++;
      return index;
    }
    index++;
  }
  return index;
}

function scanTemplateExpr(source, index) {
  let depth = 1;
  let allowRegex = true;
  while (index < source.length) {
    const c = source[index];
    if (c === " " || c === "\t" || c === "\n" || c === "\r") { index++; continue; }
    if (c === "/" && source[index + 1] === "/") {
      while (index < source.length && source[index] !== "\n") index++;
      continue;
    }
    if (c === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end < 0 ? source.length : end + 2;
      continue;
    }
    if (c === "/" && allowRegex) { index = scanRegex(source, index); allowRegex = false; continue; }
    if (c === "'" || c === "\"") { index = scanQuoted(source, index); allowRegex = false; continue; }
    if (c === "`") { index = scanTemplate(source, index).end; allowRegex = false; continue; }
    if (isIdentCode(source.charCodeAt(index), true)) {
      const start = index;
      index++;
      while (index < source.length && isIdentCode(source.charCodeAt(index))) index++;
      allowRegex = CLOSURE_REGEX_PRECEDING_KEYWORDS.has(source.slice(start, index));
      continue;
    }
    if (c === "{") { depth++; index++; allowRegex = true; continue; }
    if (c === "}") {
      depth--;
      index++;
      if (depth === 0) return index;
      allowRegex = false;
      continue;
    }
    allowRegex = c === "!" ? false : /[[({,;:=&|?+\-*%<>~^]/.test(c);
    index++;
  }
  return index;
}

function scanTemplate(source, index, exprSlices) {
  index++;
  while (index < source.length) {
    const c = source[index];
    if (c === "\\") { index += 2; continue; }
    if (c === "`") return { end: index + 1, closed: true };
    if (c === "$" && source[index + 1] === "{") {
      const exprStart = index + 2;
      const exprEnd = scanTemplateExpr(source, exprStart);
      if (exprSlices && exprEnd > exprStart) {
        exprSlices.push(source.slice(exprStart, Math.max(exprStart, exprEnd - 1)));
      }
      index = exprEnd;
      continue;
    }
    index++;
  }
  return { end: index, closed: false };
}

function extractRuntimeImportSpecifiers(source) {
  const tokens = [];
  const templateExprSlices = [];
  const length = source.length;
  let index = 0;
  let allowRegex = true;
  let unterminated;
  while (index < length) {
    const code = source.charCodeAt(index);
    const next = source.charCodeAt(index + 1);
    if (code === 32 || code === 10 || code === 9 || code === 13) { index++; continue; }
    if (code === 47 && next === 47) { while (index < length && source.charCodeAt(index) !== 10) index++; continue; }
    if (code === 47 && next === 42) {
      index += 2;
      while (index < length && !(source.charCodeAt(index) === 42 && source.charCodeAt(index + 1) === 47)) index++;
      index += 2;
      continue;
    }
    if (code === 47 && allowRegex) {
      index++;
      let inClass = false;
      let closed = false;
      while (index < length) {
        const c = source.charCodeAt(index);
        if (c === 92) { index += 2; continue; }
        if (c === 10) break;
        if (c === 91) inClass = true;
        else if (c === 93) inClass = false;
        else if (c === 47 && !inClass) { index++; closed = true; break; }
        index++;
      }
      if (!closed && index >= length) unterminated ??= "unterminated regular expression";
      while (index < length && isIdentCode(source.charCodeAt(index))) index++;
      tokens.push("/regex/");
      allowRegex = false;
      continue;
    }
    if (code === 34 || code === 39) {
      const start = index;
      let closed = false;
      index++;
      while (index < length) {
        const c = source.charCodeAt(index);
        if (c === code) { closed = true; index++; break; }
        if (c === 10) break;
        if (c === 92) index++;
        index++;
      }
      if (!closed && index >= length) unterminated ??= "unterminated string literal";
      tokens.push(source.slice(start, index));
      allowRegex = false;
      continue;
    }
    if (code === 96) {
      const start = index;
      const scanned = scanTemplate(source, index, templateExprSlices);
      index = scanned.end;
      if (!scanned.closed) unterminated ??= "unterminated template literal";
      tokens.push(source.slice(start, index));
      allowRegex = false;
      continue;
    }
    if (isIdentCode(code, true)) {
      const start = index;
      index++;
      while (index < length && isIdentCode(source.charCodeAt(index))) index++;
      const word = source.slice(start, index);
      tokens.push(word);
      allowRegex = CLOSURE_REGEX_PRECEDING_KEYWORDS.has(word);
      continue;
    }
    tokens.push(source[index]);
    if (code === 33) {
      const prev = tokens[tokens.length - 2] ?? "";
      allowRegex = !(/[\w$)\]]$/.test(prev));
    } else {
      allowRegex = !(code === 41 || code === 93 || code === 125 || isIdentCode(code));
    }
    index++;
  }

  const specifiers = new Set();
  const dynamic = [];
  const quoted = (token) => token !== undefined && /^["']/.test(token);
  const templated = (token) => token !== undefined && token.startsWith("`") && token.endsWith("`");
  const decode = (token) => token.slice(1, -1).replaceAll(/\\(.)/g, "$1");
  const allTypeBindings = (open) => {
    const end = tokens.indexOf("}", open + 1);
    const bindings = tokens.slice(open + 1, end).join(" ").split(",").map((b) => b.trim()).filter(Boolean);
    return end >= 0 && bindings.length > 0 && bindings.every((b) => /^type\s+\w/.test(b));
  };
  const declarationSource = (start) => {
    for (let cursor = start + 1; cursor < tokens.length && tokens[cursor] !== ";"; cursor++) {
      if (tokens[cursor] !== "from") continue;
      if (quoted(tokens[cursor + 1])) {
        specifiers.add(decode(tokens[cursor + 1]));
        return;
      }
      if (templated(tokens[cursor + 1])) {
        const body = decode(tokens[cursor + 1]);
        if (body.includes("${")) dynamic.push(`from \`${body}\``);
        else specifiers.add(body);
        return;
      }
    }
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "require" && tokens[i + 1] === "(") {
      if (quoted(tokens[i + 2]) && tokens[i + 3] === ")") {
        specifiers.add(decode(tokens[i + 2]));
      } else if (templated(tokens[i + 2]) && tokens[i + 3] === ")") {
        const body = decode(tokens[i + 2]);
        if (body.includes("${")) dynamic.push(`require(\`${body}\`)`);
        else specifiers.add(body);
      } else {
        dynamic.push("dynamic require()");
      }
      continue;
    }
    if (token === "import") {
      if (tokens[i + 1] === "." && tokens[i + 2] === "meta" && tokens[i + 3] === "."
        && /^glob(?:Eager)?$/.test(tokens[i + 4] ?? "") && tokens[i + 5] === "(") {
        dynamic.push("import.meta.glob");
        continue;
      }
      if (tokens[i - 1] === ".") continue;
      if (tokens[i + 1] === "type" && tokens[i + 2] !== "from") continue;
      if (tokens[i + 1] === "{" && allTypeBindings(i + 1)) continue;
      if (tokens[i + 1] === "(") {
        if (quoted(tokens[i + 2]) && [")", ","].includes(tokens[i + 3])) {
          specifiers.add(decode(tokens[i + 2]));
        } else if (templated(tokens[i + 2]) && [")", ","].includes(tokens[i + 3])) {
          const body = decode(tokens[i + 2]);
          if (body.includes("${")) dynamic.push(`import(\`${body}\`)`);
          else specifiers.add(body);
        } else {
          dynamic.push("dynamic import()");
        }
      } else if (quoted(tokens[i + 1])) {
        specifiers.add(decode(tokens[i + 1]));
      } else if (templated(tokens[i + 1])) {
        const body = decode(tokens[i + 1]);
        if (body.includes("${")) dynamic.push(`import \`${body}\``);
        else specifiers.add(body);
      } else {
        declarationSource(i);
      }
      continue;
    }
    if (token === "export") {
      if (tokens[i + 1] === "type" && tokens[i + 2] !== "{") continue;
      if (tokens[i + 1] === "{") {
        if (allTypeBindings(i + 1)) continue;
        declarationSource(i);
      } else if (tokens[i + 1] === "*") {
        declarationSource(i);
      }
    }
  }
  for (const slice of templateExprSlices) {
    if (!/\b(?:import|require)\b/.test(slice)) continue;
    const nested = extractRuntimeImportSpecifiers(slice);
    for (const specifier of nested.specifiers) specifiers.add(specifier);
    for (const expr of nested.dynamic) dynamic.push(expr);
    if (nested.unterminated) unterminated ??= nested.unterminated;
  }
  return { specifiers: [...specifiers], dynamic, unterminated };
}

function getDeclaredPackageNames(cwd, fs) {
  let byCwd = declaredPackagesCache.get(fs);
  if (!byCwd) declaredPackagesCache.set(fs, byCwd = new Map());
  const cached = byCwd.get(cwd);
  if (cached) return cached;
  const names = new Set();
  const manifestPath = resolve(cwd, "package.json");
  if (fs.existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      for (const section of [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies, manifest.peerDependencies]) {
        if (section && typeof section === "object") {
          for (const name of Object.keys(section)) names.add(name);
        }
      }
    } catch { /* Fail closed by leaving names empty. */ }
  }
  byCwd.set(cwd, names);
  return names;
}

function isKnownExternalPackage(specifier, importer, cwd, fs) {
  const parts = specifier.split("/");
  const pkgName = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  if (!pkgName) return false;
  if (getDeclaredPackageNames(cwd, fs).has(pkgName)) return true;
  const root = resolve(cwd);
  let directory = resolve(cwd, dirname(importer));
  while (true) {
    if (fs.existsSync(join(directory, "node_modules", pkgName, "package.json"))) return true;
    if (directory === root) break;
    const parent = dirname(directory);
    if (parent === directory || !directory.startsWith(`${root}/`)) break;
    directory = parent;
  }
  return false;
}

function stripSpecifierQuery(specifier) {
  const query = specifier.indexOf("?");
  const hash = specifier.indexOf("#");
  const cutoff = [query, hash].filter((index) => index > 0).sort((left, right) => left - right)[0];
  return cutoff === undefined ? specifier : specifier.slice(0, cutoff);
}

let cachedGeneratedLeafOutputs = null;

function getKnownGeneratedLeafOutputs() {
  if (cachedGeneratedLeafOutputs) return cachedGeneratedLeafOutputs;
  try {
    if (typeof GENERATED_ARTIFACT_REGISTRY === "undefined" || !Array.isArray(GENERATED_ARTIFACT_REGISTRY)) {
      return new Set();
    }
    cachedGeneratedLeafOutputs = new Set(
      GENERATED_ARTIFACT_REGISTRY
        .filter((artifact) => artifact.importLeaf === true)
        .flatMap((artifact) => artifact.outputPaths ?? [])
        .map((path) => path.replaceAll("\\", "/")),
    );
    return cachedGeneratedLeafOutputs;
  } catch {
    return new Set();
  }
}

/**
 * Forward-resolve the runtime module import closure from repository-relative
 * `roots` without requiring `node_modules`. Any missing root, unreadable file,
 * unterminated literal, dynamic import, or unresolved local specifier is
 * returned in `unresolved` so callers can fail closed. When
 * `allowMissingGeneratedLeaves` is true (default), missing paths declared
 * `importLeaf: true` in `GENERATED_ARTIFACT_REGISTRY` resolve as zero-edge
 * leaves so unbootstrapped checkouts do not falsely fail closed.
 *
 * @param {readonly string[]} roots
 * @param {{ cwd?: string, fs?: typeof defaultClosureFs, allowMissingGeneratedLeaves?: boolean }} [options]
 * @returns {{ files: string[], unresolved: string[] }}
 */
export function resolveScriptImportClosure(
  roots,
  { cwd = REPO_ROOT, fs = defaultClosureFs, allowMissingGeneratedLeaves = true } = {},
) {
  const knownGeneratedLeaves = allowMissingGeneratedLeaves ? getKnownGeneratedLeafOutputs() : new Set();
  const files = new Set();
  const unresolved = new Map();
  const pending = [];
  for (const rawRoot of roots) {
    const root = rawRoot.replaceAll("\\", "/");
    if (!fs.existsSync(resolve(cwd, root))) {
      unresolved.set(root, `${root} is not present in this checkout`);
    } else {
      pending.push(root);
    }
  }
  while (pending.length > 0) {
    const file = pending.pop();
    if (files.has(file)) continue;
    files.add(file);
    if (!CLOSURE_PARSE_EXTENSIONS.has(extname(file))) continue;
    let source;
    try {
      source = fs.readFileSync(resolve(cwd, file), "utf8");
    } catch (error) {
      unresolved.set(file, `${file} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const { specifiers, dynamic, unterminated } = extractRuntimeImportSpecifiers(source);
    if (unterminated) unresolved.set(`${file}\u0000tokenizer`, `${file} has an ${unterminated}`);
    for (const expr of dynamic) unresolved.set(`${file}\u0000${expr}`, `${file} contains ${expr}`);
    for (const rawSpecifier of specifiers) {
      const specifier = stripSpecifierQuery(rawSpecifier);
      if (!specifier) {
        unresolved.set(`${file}\u0000empty`, `${file} imports an empty specifier`);
        continue;
      }
      let base;
      if (specifier.startsWith(".")) {
        base = join(dirname(file), specifier).replaceAll("\\", "/");
      } else {
        const alias = CLOSURE_LOCAL_ALIASES.find(([find]) => specifier === find || specifier.startsWith(`${find}/`));
        if (alias) {
          base = `${alias[1]}${specifier.slice(alias[0].length)}`.replaceAll("\\", "/");
        } else {
          let target = null;
          if (specifier.startsWith("#") || specifier.startsWith("@") || !specifier.includes(":")) {
            try {
              target = resolveLocalPackageImport(specifier, cwd, fs);
            } catch (error) {
              unresolved.set(`${file}\u0000${specifier}`, `${file} imports ${specifier}: ${error instanceof Error ? error.message : String(error)}`);
              continue;
            }
          }
          if (target) {
            base = relative(cwd, target).replaceAll("\\", "/");
          } else if (specifier.startsWith("#") || CLOSURE_ROOT_SPECIFIER_PREFIXES.some((prefix) => specifier.startsWith(prefix))) {
            unresolved.set(`${file}\u0000${specifier}`, `${file} imports ${specifier}: unresolved local specifier`);
            continue;
          } else if (specifier.includes(":") || isBuiltin(specifier) || isKnownExternalPackage(specifier, file, cwd, fs)) {
            continue;
          } else {
            unresolved.set(`${file}\u0000${specifier}`, `${file} imports ${specifier}: unresolved package or alias`);
            continue;
          }
        }
      }
      if (base === ".." || base.startsWith("../") || isAbsolute(base)) {
        unresolved.set(`${file}\u0000${rawSpecifier}`, `${file} imports ${rawSpecifier}, which escapes the checkout`);
        continue;
      }
      const absolute = resolve(cwd, base);
      const candidates = [
        absolute,
        ...CLOSURE_MODULE_EXTENSIONS.map((ext) => `${absolute}${ext}`),
        ...CLOSURE_MODULE_EXTENSIONS.map((ext) => join(absolute, `index${ext}`)),
      ];
      const resolvedFiles = [];
      for (const candidate of new Set(candidates)) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          resolvedFiles.push(relative(cwd, candidate).replaceAll("\\", "/"));
        }
      }
      if (resolvedFiles.length > 0) {
        for (const resolvedFile of resolvedFiles) pending.push(resolvedFile);
      } else {
        const normalizedBase = base.replaceAll("\\", "/");
        const leafMatch = [
          normalizedBase,
          ...CLOSURE_MODULE_EXTENSIONS.map((ext) => `${normalizedBase}${ext}`),
        ].find((candidate) => knownGeneratedLeaves.has(candidate));
        if (leafMatch) {
          files.add(leafMatch);
        } else {
          unresolved.set(`${file}\u0000${rawSpecifier}`, `${file} imports ${rawSpecifier}, which does not resolve to a file`);
        }
      }
    }
  }
  return { files: uniqueSorted(files), unresolved: [...unresolved.values()].sort() };
}

/**
 * Combine an artifact's dynamic forward import closure with its explicit
 * filesystem inputs, failing closed to `fallbackPaths` whenever any import edge
 * cannot be resolved.
 *
 * @param {{
 *   roots: readonly string[],
 *   explicitPaths?: readonly string[],
 *   fallbackPaths: readonly string[],
 *   cwd?: string,
 *   fs?: typeof defaultClosureFs,
 * }} options
 * @returns {string[]}
 */
export function resolveArtifactDynamicSourcePaths({
  roots,
  explicitPaths = [],
  fallbackPaths,
  cwd = REPO_ROOT,
  fs = defaultClosureFs,
}) {
  const closure = resolveScriptImportClosure(roots, { cwd, fs });
  return uniqueSorted([
    ...roots,
    ...explicitPaths,
    ...closure.files,
    ...(closure.unresolved.length > 0 ? fallbackPaths : []),
  ]);
}

// The cemetery logo atlas reads only the few top-level public/logos files that
// tracked-archive (frozen) rows use, never the tracked-coin logo set as a whole.
// The generator records those exact files in its signature. A new frozen row
// arrives through a catalog or data/logos.json change, which already selects the
// atlas; the regeneration then adds the new file to this list.
const CEMETERY_ATLAS_SIGNATURE_URL = new URL("../maintenance/state/cemetery-logo-atlas-signature.json", import.meta.url);
const CEMETERY_ATLAS_TOP_LEVEL_LOGO_PATHS = existsSync(CEMETERY_ATLAS_SIGNATURE_URL)
  ? JSON.parse(readFileSync(CEMETERY_ATLAS_SIGNATURE_URL, "utf8")).sources
    .map((source) => `public${source.logo}`)
    .filter((path) => !path.startsWith("public/logos/cemetery/"))
  : [];

function uniqueSorted(values) {
  return [...new Set(values)].sort();
}

const PAGES_EXTRA_EXACT_PATHS = [
  // Rendered into the /api/ Reference tab at build time (src/lib/api-reference-doc.ts).
  "docs/api-reference.md",
  "next.config.ts",
  "postcss.config.mjs",
  "scripts/ci/check-feature-flag-inlining.ts",
  "scripts/ci/check-phishing-signatures.ts",
  "scripts/ci/run-pages-artifact-lane.ts",
  "scripts/lib/pages-release-data.mts",
  "scripts/lib/seo-html-parse.mjs",
  "scripts/lib/seo-sitemap.mjs",
  "scripts/maintenance/critical-css-worker.mjs",
  "scripts/maintenance/inline-homepage-critical-css.ts",
  "scripts/maintenance/mark-export-scripts.ts",
  "scripts/maintenance/mark-export-scripts-worker.mjs",
  "scripts/maintenance/run-postbuild.ts",
  "scripts/maintenance/report-build-size.mjs",
  "scripts/maintenance/run-generated-artifacts.ts",
  "scripts/maintenance/run-pages-release-checks.ts",
  "scripts/maintenance/refresh-pages-release-data.ts",
  "scripts/ci/check-seo-static.mjs",
  "scripts/maintenance/build-world-map-svg.ts",
  "scripts/maintenance/generate-curated-annotations.ts",
  "scripts/maintenance/generate-docs-metadata.ts",
  "scripts/maintenance/generate-llms-txt.ts",
  "scripts/maintenance/generate-markdown-exports.ts",
  "scripts/maintenance/generate-openapi-spec.ts",
  "scripts/maintenance/generate-postman-collection.ts",
  "scripts/maintenance/serve-static-export.ts",
  "scripts/maintenance/sync-depeg-events.ts",
  "scripts/maintenance/sync-digests.ts",
  "scripts/maintenance/wait-pages-release-marker.ts",
  "tsconfig.json",
];

const PUBLIC_DOC_SOURCE_PATHS = PUBLIC_DOC_SOURCE_FILES.map((source) => `docs/${source}`);

const SHOCK_MEASUREMENT_HELPER_PATHS = [
  "scripts/lib/mechanism-measurement/capture-summary.ts",
  "scripts/lib/mechanism-measurement/shock-schema.ts",
];

const SOCIAL_PREVIEW_RENDER_PATHS = [
  "data/logos.json",
  "package-lock.json",
  "public/og-cemetery.png",
  "public/pharos-mark-on-dark.svg",
  "public/pharos-mark-on-light.svg",
  "scripts/lib/og-resvg-render.mts",
  "scripts/lib/social-card-catalog.ts",
  "scripts/lib/social-card-render.ts",
  "scripts/lib/social-preview-build.ts",
  "scripts/lib/social-preview-worker.mjs",
  "scripts/lib/social-preview-worker-runtime.ts",
  "shared/lib/classification.ts",
  "shared/lib/format.ts",
  "shared/lib/report-card-core.ts",
];

export const OG_RENDER_EXACT_PATHS = uniqueSorted([
  ...SOCIAL_PREVIEW_RENDER_PATHS,
  "package.json",
  "scripts/maintenance/build-og-cemetery.ts",
  "scripts/maintenance/build-og-evergreen.ts",
  "shared/lib/classification/domain.ts",
  "shared/lib/classification/grades.ts",
]);

const WORKER_COMMON_EXACT_PATHS = [
  ...SHOCK_MEASUREMENT_HELPER_PATHS,
  "scripts/maintenance/generate-curated-annotations.ts",
  "scripts/maintenance/generate-editorial-style.ts",
  "scripts/maintenance/generate-mint-burn-conservation-runtime.ts",
  "scripts/maintenance/generate-safety-score-v9-shock-coverage-registry.ts",
  "shared/data/funding/donations.json",
];

const WORKER_SHARED_EXCLUDED_PATHS = [
  "shared/lib/pharosville-api-contract.ts",
  "shared/lib/public-docs.ts",
  "shared/lib/public-doc-manifest.json",
  "shared/types/loan-collateral-exposure.ts",
  "shared/types/pharosville.ts",
];

const WORKER_SHARED_EXCLUDED_PREFIXES = [
  "shared/data/funding/",
  "shared/data/loan-collateral-exposure/",
  "shared/lib/loan-collateral-exposure/",
  "shared/lib/selector/",
];

export const SOCIAL_CARD_FONT_PREFIX = "worker/assets/fonts/social-card/";

export const PAGES_RUNTIME_REPLAY_PREFIXES = [
  "scripts/maintenance/lighthouse-replay/",
  "scripts/maintenance/static-export-replay/",
];

function pagesArtifactScriptSourcePaths() {
  return GENERATED_ARTIFACT_REGISTRY
    .filter((artifact) => artifact.buildLifecycle !== "maintenance-only" || artifact.id === "public-datasets")
    .flatMap((artifact) => artifact.sourcePaths)
    .filter((path) => path.startsWith("scripts/"));
}

export const DEPLOY_IMPACT_REGISTRY = {
  fullDeployInfra: {
    exactPaths: [
      ".github/workflows/deploy-cloudflare.yml",
      "package-lock.json",
      "package.json",
      "scripts/ci/classify-deploy-changes.ts",
      "scripts/lib/automation-registry.mjs",
      "scripts/lib/deploy-impact.mts",
    ],
    // Root package.json is exempted from Worker/Pages deploy impact ONLY when
    // a structural JSON diff proves `"scripts"` is the sole changed top-level key.
    scriptsOnlyExemptPaths: ["package.json"],
  },
  pages: {
    // Include release-time dataset refresh helpers alongside build generators.
    get exactPaths() {
      return uniqueSorted([
        ...PAGES_EXTRA_EXACT_PATHS,
        ...PUBLIC_DOC_SOURCE_PATHS,
        ...pagesArtifactScriptSourcePaths().filter((path) => !GLOB_CHAR_RE.test(path)),
      ]);
    },
    // Preserve wildcard `scripts/**` generator inputs (such as
    // `scripts/lib/openapi-field-dictionary/**`) for Pages deploy/publish impact.
    get globPatterns() {
      return uniqueSorted(
        pagesArtifactScriptSourcePaths().filter((path) => GLOB_CHAR_RE.test(path)),
      );
    },
    prefixes: [SOCIAL_CARD_FONT_PREFIX, "data/", "functions/", "public/", "shared/", "src/", "scripts/build-data/", "scripts/lib/seo-static/", "next.config.", "postcss.config."],
  },
  worker: {
    exactPaths: WORKER_COMMON_EXACT_PATHS,
    prefixes: ["worker/"],
    sharedExcludedPaths: WORKER_SHARED_EXCLUDED_PATHS,
    sharedExcludedPrefixes: WORKER_SHARED_EXCLUDED_PREFIXES,
  },
  workerRelease: {
    excludedPaths: ["worker/migrations/HISTORY.md", "worker/migrations/MANIFEST.md"],
    exactPaths: [
      "package-lock.json",
      "package.json",
      ...WORKER_COMMON_EXACT_PATHS,
      "worker/package.json",
      "worker/tsconfig.json",
      "worker/wrangler.toml",
      "worker/wrangler.heavy.toml",
    ],
    scriptsOnlyExemptPaths: ["package.json"],
    prefixes: ["worker/assets/", "worker/migrations/", "worker/src/"],
    sharedExcludedPaths: WORKER_SHARED_EXCLUDED_PATHS,
    sharedExcludedPrefixes: WORKER_SHARED_EXCLUDED_PREFIXES,
  },
};

export const GENERATED_ARTIFACT_BUILD_LIFECYCLES = ["compile-input", "post-refresh", "maintenance-only"];

function generatedArtifact(definition) {
  if (!GENERATED_ARTIFACT_BUILD_LIFECYCLES.includes(definition.buildLifecycle)) {
    throw new Error(
      `Generated artifact ${definition.id ?? "<unknown>"} must declare a valid buildLifecycle`,
    );
  }
  const { dynamicSourcePaths, sourcePaths, ...rest } = definition;
  const entry = {
    ...rest,
    checkable: definition.checkable ?? true,
    requiredBrowsers: definition.requiredBrowsers ?? [],
    outputPaths: uniqueSorted(definition.outputPaths ?? []),
  };
  if (dynamicSourcePaths) {
    let cachedSourcePaths;
    Object.defineProperty(entry, "sourcePaths", {
      enumerable: true,
      configurable: true,
      get() {
        if (cachedSourcePaths === undefined) {
          cachedSourcePaths = resolveArtifactDynamicSourcePaths({
            roots: [definition.script, ...(dynamicSourcePaths.roots ?? [])],
            explicitPaths: [...(sourcePaths ?? []), ...(dynamicSourcePaths.explicitPaths ?? [])],
            fallbackPaths: dynamicSourcePaths.fallbackPaths,
          });
        }
        return cachedSourcePaths;
      },
    });
  } else {
    entry.sourcePaths = uniqueSorted([definition.script, ...(sourcePaths ?? [])]);
  }
  return entry;
}

export const GENERATED_ARTIFACT_REGISTRY = [
  generatedArtifact({
    id: "methodology-versions",
    buildLifecycle: "maintenance-only",
    checkCommand: "node --import tsx scripts/build-data/generate-methodology-versions.ts --check",
    command: "node --import tsx scripts/build-data/generate-methodology-versions.ts",
    dependsOn: [],
    outputPaths: [
      ...METHODOLOGY_LANES.map(({ key }) => key === "safety-score"
        ? "shared/lib/methodology-versions/current-version.json"
        : `shared/lib/methodology-versions/${methodologyLeafName(key)}.ts`),
      "shared/lib/methodology-versions/registry.generated.ts",
      "shared/lib/methodology-versions/windows.generated.ts",
      "shared/lib/methodology-versions/tape.generated.json",
    ],
    phase: 0,
    script: "scripts/build-data/generate-methodology-versions.ts",
    sourcePaths: [
      "shared/data/methodology-changelogs/**",
      "shared/lib/methodology-versions/metadata.mts",
      "shared/lib/methodology-versions/base.ts",
      "shared/types/editorial-content.ts",
      "scripts/lib/editorial-content.ts",
      "scripts/lib/cli-args.mjs",
      "scripts/lib/generated-artifacts.ts",
      "scripts/lib/smoke-runtime.mjs",
    ],
  }),
  generatedArtifact({
    id: "curated-annotations",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/maintenance/generate-curated-annotations.ts --check",
    command: "node --import tsx scripts/maintenance/generate-curated-annotations.ts",
    bootstrap: true,
    importLeaf: true,
    dependsOn: [],
    outputPaths: ["shared/data/annotations/curated-annotations.generated.json"],
    phase: 0,
    script: "scripts/maintenance/generate-curated-annotations.ts",
    sourcePaths: [
      "shared/data/annotations/coins/*.json",
      "shared/data/stablecoins/canonical-order.json",
      "shared/lib/type-guards.ts",
      "shared/types/chart-annotation.ts",
      "shared/types/date-primitives.ts",
      "scripts/lib/cli-args.mjs",
      "scripts/lib/generated-artifacts.ts",
    ],
  }),
  generatedArtifact({
    id: "stablecoin-catalog",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/maintenance/generate-stablecoin-per-coin-asset.ts --check",
    command: "node --import tsx scripts/maintenance/generate-stablecoin-per-coin-asset.ts",
    bootstrap: true,
    importLeaf: true,
    outputPaths: ["shared/data/stablecoins/coins.generated.json"],
    phase: 0,
    script: "scripts/maintenance/generate-stablecoin-per-coin-asset.ts",
    dynamicSourcePaths: {
      explicitPaths: [
        "shared/data/stablecoins/coins/**",
        "shared/data/stablecoins/domains/**",
        "shared/data/stablecoins/canonical-order.json",
        "shared/contracts/**",
      ],
      fallbackPaths: [
        "shared/lib/stablecoins/**",
        "shared/types/**",
        "scripts/lib/stablecoin-catalog-sources.ts",
        "scripts/lib/atomic-artifact-write.mts",
      ],
    },
  }),
  generatedArtifact({
    id: "runbook-index",
    buildLifecycle: "maintenance-only",
    checkCommand: "node --import tsx scripts/maintenance/generate-runbook-index.ts --check",
    command: "node --import tsx scripts/maintenance/generate-runbook-index.ts",
    outputPaths: ["docs/README.md"],
    phase: 0,
    script: "scripts/maintenance/generate-runbook-index.ts",
    sourcePaths: [
      "docs/doc-ownership.json",
      "docs/runbooks/**",
      "docs/incident-response/**",
      "scripts/lib/doc-files.mts",
      "scripts/lib/doc-ownership-registry.mts",
      "scripts/lib/source-files.mts",
    ],
  }),
  generatedArtifact({
    id: "sitemap-dates",
    buildLifecycle: "compile-input",
    checkCommand: "node --import tsx scripts/maintenance/generate-sitemap-dates.ts --check",
    command: "node --import tsx scripts/maintenance/generate-sitemap-dates.ts",
    checkable: false,
    importLeaf: true,
    // Derives chain, peg-hub and taxonomy route lists directly from per-coin
    // source files plus pure static route constants (no generated inputs).
    dependsOn: [],
    outputPaths: [
      "src/generated/sitemap-dates.json",
      "src/generated/sitemap-dates.json.d.ts",
      "src/generated/case-study-content-dates.json",
    ],
    phase: 0,
    requiresGitHistory: true,
    script: "scripts/maintenance/generate-sitemap-dates.ts",
    sourcePaths: SITEMAP_COMMIT_DERIVED_SOURCE_PATHS,
  }),
  generatedArtifact({
    id: "case-study-client-index",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/maintenance/generate-case-study-client-index.ts --check",
    command: "node --import tsx scripts/maintenance/generate-case-study-client-index.ts",
    bootstrap: true,
    importLeaf: true,
    dependsOn: ["stablecoin-client-registry"],
    outputPaths: ["src/lib/case-study-client-index.ts"],
    phase: 2,
    script: "scripts/maintenance/generate-case-study-client-index.ts",
    sourcePaths: ["src/lib/case-studies/**", "shared/data/dead-stablecoins.json", "shared/data/stablecoins/coins.client.list.generated.json"],
  }),
  generatedArtifact({
    id: "docs-metadata",
    buildLifecycle: "compile-input",
    checkCommand: "node --import tsx scripts/maintenance/generate-docs-metadata.ts --check",
    command: "node --import tsx scripts/maintenance/generate-docs-metadata.ts",
    checkable: false,
    importLeaf: true,
    outputPaths: ["src/generated/docs-metadata.json", "src/generated/docs-metadata.json.d.ts"],
    phase: 0,
    requiresGitHistory: true,
    script: "scripts/maintenance/generate-docs-metadata.ts",
    sourcePaths: [...PUBLIC_DOC_SOURCE_PATHS, "shared/lib/public-doc-manifest.json", "shared/lib/public-docs.ts"],
  }),
  generatedArtifact({
    id: "depeg-event-search-data",
    buildLifecycle: "post-refresh",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/maintenance/generate-depeg-event-search-data.ts --check",
    command: "node --import tsx scripts/maintenance/generate-depeg-event-search-data.ts",
    bootstrap: true,
    importLeaf: true,
    outputPaths: [
      "src/generated/depeg-event-related-data.json",
      "src/generated/depeg-event-related-data.json.d.ts",
      "src/generated/depeg-event-search-data.json",
      "src/generated/depeg-event-search-data.json.d.ts",
    ],
    phase: 0,
    script: "scripts/maintenance/generate-depeg-event-search-data.ts",
    sourcePaths: ["data/depeg-events/**", "src/lib/depeg-event-config.ts"],
  }),
  generatedArtifact({
    id: "postman",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/maintenance/generate-postman-collection.ts --check",
    command: "node --import tsx scripts/maintenance/generate-postman-collection.ts",
    bootstrap: true,
    importLeaf: true,
    outputPaths: [
      "public/postman/pharos-api.postman_collection.json",
      "public/postman/pharos-api.postman_environment.json",
    ],
    dependsOn: ["methodology-versions"],
    phase: 1,
    script: "scripts/maintenance/generate-postman-collection.ts",
    sourcePaths: [
      "scripts/lib/public-api-artifact-catalog-builders.ts",
      "scripts/lib/public-api-artifact-catalog.ts",
      "scripts/lib/public-api-response-examples.ts",
      "shared/lib/api-endpoints/**",
      "shared/lib/api-query-history.ts",
      "shared/lib/chains/health.ts",
      "shared/lib/public-api-contract.ts",
    ],
  }),
  generatedArtifact({
    id: "openapi",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/maintenance/generate-openapi-spec.ts --check",
    command: "node --import tsx scripts/maintenance/generate-openapi-spec.ts",
    bootstrap: true,
    importLeaf: true,
    dependsOn: ["methodology-versions"],
    outputPaths: ["public/openapi.json"],
    phase: 1,
    script: "scripts/maintenance/generate-openapi-spec.ts",
    dynamicSourcePaths: {
      explicitPaths: [
        "scripts/lib/openapi-field-dictionary/**",
      ],
      fallbackPaths: [
        "scripts/lib/public-api-artifact-catalog-builders.ts",
        "scripts/lib/public-api-artifact-catalog.ts",
        "scripts/lib/public-api-response-examples.ts",
        "scripts/lib/public-api-response-schemas.ts",
        "shared/contracts/**",
        "shared/lib/api-endpoints/**",
        "shared/lib/api-query-history.ts",
        "shared/lib/chains/health.ts",
        "shared/lib/public-api-contract.ts",
        "shared/types/**",
      ],
    },
  }),
  generatedArtifact({
    id: "world-map",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/maintenance/build-world-map-svg.ts --check",
    command: "node --import tsx scripts/maintenance/build-world-map-svg.ts",
    bootstrap: true,
    outputPaths: ["public/maps/world-countries.svg"],
    phase: 0,
    script: "scripts/maintenance/build-world-map-svg.ts",
    sourcePaths: ["scripts/data/m49-to-iso2.ts", "scripts/data/world-countries-110m.json"],
  }),
  generatedArtifact({
    id: "mint-burn-conservation-runtime",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/maintenance/generate-mint-burn-conservation-runtime.ts --check",
    command: "node --import tsx scripts/maintenance/generate-mint-burn-conservation-runtime.ts",
    bootstrap: true,
    importLeaf: true,
    outputPaths: ["worker/src/lib/mint-burn-conservation-runtime.generated.json"],
    phase: 0,
    script: "scripts/maintenance/generate-mint-burn-conservation-runtime.ts",
    sourcePaths: ["worker/src/lib/mint-burn-conservation-reviewed.json"],
  }),
  generatedArtifact({
    id: "safety-score-v9-sharded-registries",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/build-data/build-safety-score-v9-sharded-registries.ts --check",
    command: "node --import tsx scripts/build-data/build-safety-score-v9-sharded-registries.ts",
    bootstrap: true,
    importLeaf: true,
    dependsOn: [],
    outputPaths: [
      "shared/data/safety-score-v9/incident-reviews-v1.json",
      "shared/data/safety-score-v9/evidence-gap-classifications-v1.json",
      "shared/data/safety-score-v9/mechanism-review-overlays-v1.json",
    ],
    phase: 0,
    script: "scripts/build-data/build-safety-score-v9-sharded-registries.ts",
    sourcePaths: [
      "shared/data/safety-score-v9/incident-reviews/*.json",
      "shared/data/safety-score-v9/evidence-gap-classifications/*.json",
      "shared/data/safety-score-v9/mechanism-review-overlays/*.json",
      "shared/types/safety-score-v9-incidents.ts",
      "shared/types/safety-score-v9-causes.ts",
      "shared/types/safety-score-v9-mechanism-overlays.ts",
      "shared/lib/safety-score-v9/reviewed-registry.ts",
      "shared/types/safety-score-v9-control-scope.ts",
    ],
  }),
  generatedArtifact({
    id: "design-tokens",
    buildLifecycle: "maintenance-only",
    checkCommand: "node --import tsx scripts/maintenance/generate-design-docs.ts --check",
    command: "node --import tsx scripts/maintenance/generate-design-docs.ts --execute",
    outputPaths: ["DESIGN.md"],
    phase: 0,
    script: "scripts/maintenance/generate-design-docs.ts",
    sourcePaths: [
      "src/styles/tokens/primitives.css",
      "src/styles/tokens/semantic.css",
    ],
  }),
  generatedArtifact({
    id: "safety-score-v9-shock-coverage-measurements",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/maintenance/generate-safety-score-v9-shock-coverage-registry.ts --check",
    command: "node --import tsx scripts/maintenance/generate-safety-score-v9-shock-coverage-registry.ts",
    bootstrap: true,
    importLeaf: true,
    dependsOn: [],
    outputPaths: [
      "shared/data/safety-score-v9/shock-coverage-measurements-v1.json",
      "shared/data/safety-score-v9/shock-coverage-runtime.generated.json",
    ],
    phase: 0,
    script: "scripts/maintenance/generate-safety-score-v9-shock-coverage-registry.ts",
    sourcePaths: [
      ...SHOCK_MEASUREMENT_HELPER_PATHS,
      "shared/data/safety-score-v9/mechanism-measurements/**/*.summary.json",
      "shared/data/safety-score-v9/shock-coverage-replay-attestations-v1.json",
    ],
  }),
  generatedArtifact({
    id: "safety-score-v9-custody-entities",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/build-data/generate-safety-score-v9-custody-entities.ts --check",
    command: "node --import tsx scripts/build-data/generate-safety-score-v9-custody-entities.ts",
    bootstrap: true,
    importLeaf: true,
    dependsOn: [],
    outputPaths: ["shared/data/safety-score-v9/custody-entities.generated.json"],
    phase: 0,
    script: "scripts/build-data/generate-safety-score-v9-custody-entities.ts",
    sourcePaths: [
      "shared/data/entities/aliases.json",
      "shared/data/entities/entities.json",
      "shared/data/entities/non-entity-dispositions.json",
      "shared/lib/entities/resolve.ts",
      "shared/types/entities.ts",
    ],
  }),
  generatedArtifact({
    id: "safety-score-v9-evaluation-inputs",
    buildLifecycle: "maintenance-only",
    checkCommand: "node --import tsx scripts/maintenance/generate-safety-score-v9-evaluation-build-manifest.ts --inputs-only --check",
    command: "node --import tsx scripts/maintenance/generate-safety-score-v9-evaluation-build-manifest.ts --inputs-only",
    dependsOn: [],
    outputPaths: [
      "scripts/lib/safety-score-v9-evaluation-inputs.mts",
    ],
    phase: 0,
    script: "scripts/maintenance/generate-safety-score-v9-evaluation-build-manifest.ts",
    sourcePaths: [
      ...V9_SCORE_EVALUATOR_SOURCE_PATHS,
      "scripts/lib/safety-score-v9-evaluation-closure.mts",
      "scripts/lib/safety-score-v9-evaluation-data.mts",
      "scripts/lib/package-imports.mts",
      "package.json",
    ],
  }),
  generatedArtifact({
    id: "safety-score-v9-evaluation-build",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/maintenance/generate-safety-score-v9-evaluation-build-manifest.ts --manifest-only --check",
    command: "node --import tsx scripts/maintenance/generate-safety-score-v9-evaluation-build-manifest.ts --manifest-only",
    bootstrap: true,
    stampCacheable: false,
    importLeaf: true,
    // The packed score-input bytes must exist before their identity is hashed.
    dependsOn: [
      "safety-score-v9-sharded-registries", "safety-score-v9-custody-entities",
      "stablecoin-worker-full-catalog", "safety-score-v9-incident-runtime", "stablecoin-client-registry",
      "safety-score-v9-shock-coverage-measurements",
      "safety-score-v9-lane-emitter-descriptors",
    ],
    outputPaths: [
      "shared/data/safety-score-v9/evaluation-build-manifest-v1.ts",
    ],
    phase: 2,
    script: "scripts/maintenance/generate-safety-score-v9-evaluation-build-manifest.ts",
    sourcePaths: [
      ...V9_EVALUATION_BUILD_SOURCE_PATHS,
      "scripts/lib/safety-score-v9-evaluation-closure.mts",
      "scripts/lib/safety-score-v9-evaluation-data.mts",
      "scripts/lib/package-imports.mts",
      "package.json",
      ...SHOCK_MEASUREMENT_HELPER_PATHS,
      "shared/data/safety-score-v9/mechanism-measurements/**/*.summary.json",
    ],
  }),
  generatedArtifact({
    id: "report-card-registry-fingerprint",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/maintenance/generate-report-card-registry-fingerprint.ts --check",
    command: "node --import tsx scripts/maintenance/generate-report-card-registry-fingerprint.ts",
    bootstrap: true,
    importLeaf: true,
    dependsOn: ["stablecoin-catalog"],
    outputPaths: ["shared/data/stablecoins/report-card-registry-fingerprint.generated.ts"],
    phase: 1,
    script: "scripts/maintenance/generate-report-card-registry-fingerprint.ts",
    sourcePaths: [
      "scripts/lib/report-card-registry-fingerprint.ts",
      "shared/data/stablecoins/coins.generated.json",
      "shared/data/stablecoins/canonical-order.json",
      "shared/data/dead-stablecoins.json",
      "shared/lib/dead-stablecoins.ts",
      "shared/lib/sha256.ts",
      "shared/lib/stable-json.ts",
      "shared/lib/stablecoins/registry.ts",
      "shared/lib/stablecoins/status.ts",
    ],
  }),
  generatedArtifact({
    id: "legacy-stablecoin-redirects",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/maintenance/generate-legacy-stablecoin-redirects.ts --check",
    command: "node --import tsx scripts/maintenance/generate-legacy-stablecoin-redirects.ts",
    bootstrap: true,
    importLeaf: true,
    dependsOn: ["stablecoin-client-registry"],
    outputPaths: ["shared/data/stablecoins/legacy-llama-redirects.generated.json"],
    phase: 2,
    script: "scripts/maintenance/generate-legacy-stablecoin-redirects.ts",
    sourcePaths: [
      "shared/data/stablecoins/coins.worker-runtime.generated.json",
      "shared/data/stablecoins/legacy-route-redirects.json",
      "shared/lib/stablecoin-id.ts",
      "public/_redirects",
    ],
  }),
  generatedArtifact({
    id: "stablecoin-client-registry",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/build-data/build-client-registry.ts --check",
    command: "node --import tsx scripts/build-data/build-client-registry.ts",
    bootstrap: true,
    importLeaf: true,
    importLeafDirectories: ["shared/data/stablecoins/coins.client.detail"],
    dependsOn: ["stablecoin-catalog"],
    outputPaths: [
      "shared/data/stablecoins/coins.client.list.generated.json",
      "shared/data/stablecoins/coins.client.detail",
      "shared/data/stablecoins/coins.compliance.generated.json",
      "shared/data/stablecoins/coins.telegram-mini-app.generated.json",
      "shared/data/stablecoins/coins.worker-runtime.generated.json",
    ],
    phase: 1,
    script: "scripts/build-data/build-client-registry.ts",
    sourcePaths: [
      "shared/data/entities/aliases.json",
      "shared/data/entities/corporate-groups.json",
      "shared/data/entities/entities.json",
      "shared/data/entities/non-entity-dispositions.json",
      "shared/data/stablecoins/canonical-order.json",
      "shared/data/stablecoins/coins.generated.json",
      "shared/data/stablecoins/listing-decisions.json",
      "shared/lib/blacklist-contract-specs.ts",
      "shared/lib/classification.ts",
      "shared/lib/classification/mint-authority.ts",
      "shared/lib/classification/resolve-mechanism-archetype.ts",
      "shared/lib/classification/pegs.ts",
      "shared/lib/entities/normalize.ts",
      "shared/lib/entities/resolve.ts",
      "shared/lib/peg-taxonomy.ts",
      "shared/lib/reserve-templates.ts",
      "shared/lib/stablecoins/worker-runtime-projection.ts",
      "scripts/lib/cli-args.mjs",
      "scripts/lib/generated-artifacts.ts",
      "shared/types/stablecoin-client-meta.ts",
      "scripts/lib/atomic-artifact-write.mts",
    ],
  }),
  generatedArtifact({
    id: "entity-client-registry",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/build-data/build-entity-registry.ts --check",
    command: "node --import tsx scripts/build-data/build-entity-registry.ts",
    bootstrap: true,
    importLeaf: true,
    dependsOn: ["stablecoin-catalog"],
    outputPaths: ["shared/data/entities/entities.client.generated.json"],
    phase: 1,
    script: "scripts/build-data/build-entity-registry.ts",
    sourcePaths: [
      "shared/data/entities/aliases.json",
      "shared/data/entities/corporate-groups.json",
      "shared/data/entities/entities.json",
      "shared/data/entities/non-entity-dispositions.json",
      "shared/data/stablecoins/coins.generated.json",
      "shared/lib/entities/normalize.ts",
      "shared/lib/entities/resolve.ts",
      "shared/lib/stablecoins/status.ts",
      "shared/types/entities.ts",
      "scripts/lib/atomic-artifact-write.mts",
      "scripts/lib/cli-args.mjs",
      "scripts/lib/generated-artifacts.ts",
    ],
  }),
  generatedArtifact({
    id: "loan-collateral-exposure-index",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/build-data/build-loan-collateral-exposure.ts --check",
    command: "node --import tsx scripts/build-data/build-loan-collateral-exposure.ts",
    bootstrap: true,
    importLeaf: true,
    dependsOn: [],
    outputPaths: ["shared/data/loan-collateral-exposure/index.generated.json"],
    phase: 1,
    script: "scripts/build-data/build-loan-collateral-exposure.ts",
    sourcePaths: [
      "shared/data/entities/entities.json",
      "shared/data/loan-collateral-exposure/aave-euler-markets.json",
      "shared/data/loan-collateral-exposure/morpho-vaults.json",
      "shared/data/loan-collateral-exposure/pendle-tranches.json",
      "shared/data/stablecoins/canonical-order.json",
      "shared/types/chain-identity.ts",
      "shared/types/entities.ts",
      "shared/types/loan-collateral-exposure.ts",
      "scripts/lib/atomic-artifact-write.mts",
      "scripts/lib/cli-args.mjs",
      "scripts/lib/generated-artifacts.ts",
    ],
  }),
  generatedArtifact({
    id: "safety-score-v9-incident-runtime",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/build-data/generate-safety-score-v9-incident-runtime.ts --check",
    command: "node --import tsx scripts/build-data/generate-safety-score-v9-incident-runtime.ts",
    bootstrap: true,
    importLeaf: true,
    dependsOn: ["safety-score-v9-sharded-registries"],
    outputPaths: ["shared/data/safety-score-v9/incident-runtime-v1.generated.json"],
    phase: 1,
    script: "scripts/build-data/generate-safety-score-v9-incident-runtime.ts",
    sourcePaths: [
      "shared/data/safety-score-v9/incident-reviews-v1.json",
      "scripts/lib/safety-score-v9-incident-runtime.ts",
      "shared/types/safety-score-v9-incidents.ts",
      "shared/lib/safety-score-v9/review-evidence.ts",
      "shared/lib/safety-score-v9/reviewed-registry.ts",
      "shared/types/safety-score-v9-research-evidence.ts",
    ],
  }),
  generatedArtifact({
    id: "safety-score-v9-lane-emitter-descriptors",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/build-data/generate-safety-score-v9-lane-emitter-descriptors.ts --check",
    command: "node --import tsx scripts/build-data/generate-safety-score-v9-lane-emitter-descriptors.ts",
    bootstrap: true,
    importLeaf: true,
    dependsOn: [],
    outputPaths: ["shared/data/safety-score-v9/lane-emitter-descriptors-v1.generated.json"],
    phase: 1,
    script: "scripts/build-data/generate-safety-score-v9-lane-emitter-descriptors.ts",
    sourcePaths: [
      "shared/data/stablecoins/domains/risk-review/**",
      "shared/data/stablecoins/domains/mint-authority/**",
      "shared/data/safety-score-v9/lane-screening-emitter-inventory-v1.json",
      "shared/types/chain-identity.ts",
      "shared/types/deployment-id.ts",
      "shared/types/safety-score-v9-incidents.ts",
      "scripts/lib/cli-args.mjs",
      "scripts/lib/generated-artifacts.ts",
      "scripts/lib/smoke-runtime.mjs",
    ],
  }),
  generatedArtifact({
    id: "stablecoin-worker-full-catalog",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/build-data/generate-worker-stablecoin-catalog.ts --check",
    command: "node --import tsx scripts/build-data/generate-worker-stablecoin-catalog.ts",
    bootstrap: true,
    importLeaf: true,
    dependsOn: ["stablecoin-catalog"],
    outputPaths: ["shared/data/stablecoins/coins.worker-full.generated.json", "worker/.generated/catalog.jsonl.gz"],
    phase: 1,
    script: "scripts/build-data/generate-worker-stablecoin-catalog.ts",
    sourcePaths: ["scripts/maintenance/archive-storage.ts", "shared/data/stablecoins/coins.generated.json", "shared/types/worker-catalog.ts", "shared/types/safety-schema-primitives.ts"],
  }),
  generatedArtifact({
    id: "stablecoin-client-projections",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/build-data/generate-stablecoin-client-projections.ts --check",
    command: "node --import tsx scripts/build-data/generate-stablecoin-client-projections.ts",
    bootstrap: true,
    importLeaf: true,
    dependsOn: ["stablecoin-client-registry", "entity-client-registry"],
    outputPaths: [
      "src/generated/command-palette-search-data.ts",
      "src/generated/stablecoin-static-data.ts",
    ],
    phase: 2,
    script: "scripts/build-data/generate-stablecoin-client-projections.ts",
    sourcePaths: [
      "shared/data/dead-stablecoins.json",
      "shared/data/entities/entities.client.generated.json",
      "shared/data/entities/entities.json",
      "shared/data/stablecoins/canonical-order.json",
      "shared/data/stablecoins/coins.client.list.generated.json",
      "shared/data/stablecoins/listing-decisions.json",
      "shared/lib/dead-stablecoins.ts",
      "shared/lib/stablecoins/aggregate-universe.ts",
      "shared/lib/stablecoins/client-list.ts",
      "shared/lib/stablecoins/client-registry.ts",
      "shared/lib/stablecoins/listing-governance.ts",
      "shared/lib/stablecoins/status.ts",
      "src/lib/stablecoin-taxonomy-urls.ts",
      "worker/src/lib/mint-burn-contracts-data.ts",
    ],
  }),
  generatedArtifact({
    id: "stablecoin-detail-snapshots",
    importExceptions: [{
      outputPath: "src/lib/datasets/public-dataset-current.ts",
      reason: "Reads the committed dataset module; release refresh owns live acquisition before this phase.",
    }],
    buildLifecycle: "post-refresh",
    checkCommand: "PHAROS_DETAIL_SNAPSHOT_CHECK=1 node --import tsx scripts/build-data/build-stablecoin-detail-snapshots.ts",
    command: "node --import tsx scripts/build-data/build-stablecoin-detail-snapshots.ts --execute",
    bootstrapCommand: "PHAROS_DETAIL_SNAPSHOT_BOOTSTRAP=1 node --import tsx scripts/build-data/build-stablecoin-detail-snapshots.ts",
    bootstrap: true,
    dependsOn: ["stablecoin-catalog"],
    outputPaths: ["data/generated/stablecoin-detail-snapshots"],
    phase: 1,
    script: "scripts/build-data/build-stablecoin-detail-snapshots.ts",
    sourcePaths: [
      "scripts/lib/sync-from-api.ts",
      "shared/data/stablecoins/coins.generated.json",
      "shared/lib/api-endpoints/paths.ts",
      "shared/lib/detail-snapshot-inputs.ts",
      "shared/lib/stablecoin-live-summary.ts",
      "shared/lib/stablecoin-live-summary-normalize.ts",
      "shared/types/detail-snapshot-inputs.ts",
      "shared/types/stablecoin-live-summary.ts",
      "shared/types/market.ts",
      "public/datasets/scores-latest/**",
      "src/lib/api-query-descriptors.ts",
      "src/lib/datasets/public-dataset-current.ts",
      "src/lib/safety-grade-snapshot.ts",
      "worker/src/api/stablecoin-detail.ts",
      "worker/src/api/stablecoin-detail/**",
    ],
  }),
  generatedArtifact({
    id: "cemetery-dataset",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/maintenance/generate-cemetery-dataset.ts --check",
    command: "node --import tsx scripts/maintenance/generate-cemetery-dataset.ts",
    bootstrap: true,
    importLeaf: true,
    dependsOn: ["report-card-registry-fingerprint", "stablecoin-client-registry"],
    outputPaths: ["public/datasets/stablecoin-cemetery.csv", "public/datasets/stablecoin-cemetery.json"],
    phase: 2,
    script: "scripts/maintenance/generate-cemetery-dataset.ts",
    sourcePaths: [
      "data/logos.json",
      "shared/data/dead-stablecoins.json",
      "shared/lib/cause-of-death.ts",
      "shared/lib/cemetery*.ts",
    ],
  }),
  generatedArtifact({
    id: "cemetery-logo-atlas",
    buildLifecycle: "maintenance-only",
    checkCommand: "node --import tsx scripts/maintenance/build-cemetery-logo-atlas.ts --check",
    command: "node --import tsx scripts/maintenance/build-cemetery-logo-atlas.ts",
    // Frozen cemetery rows come from the generated catalog projection.
    dependsOn: ["stablecoin-catalog", "stablecoin-client-registry"],
    outputPaths: [
      "public/logos/atlas/cemetery-atlas.webp",
      "scripts/maintenance/state/cemetery-logo-atlas-signature.json",
      "src/lib/cemetery-logo-atlas.generated.json",
    ],
    phase: 2,
    script: "scripts/maintenance/build-cemetery-logo-atlas.ts",
    sourcePaths: [
      "data/logos.json",
      ...CEMETERY_ATLAS_TOP_LEVEL_LOGO_PATHS,
      "public/logos/cemetery/**",
      "scripts/lib/scene-atlas-artifact.ts",
      "scripts/lib/scene-atlas.ts",
      "scripts/maintenance/state/cemetery-logo-atlas-signature.json",
      "shared/data/dead-stablecoins.json",
      "shared/data/stablecoins/coins.generated.json",
      "shared/lib/cemetery*.ts",
    ],
  }),
  generatedArtifact({
    id: "public-datasets",
    buildLifecycle: "maintenance-only",
    checkCommand: "node --import tsx scripts/maintenance/generate-public-datasets.ts --check",
    integrityCheckCommand: "node --import tsx scripts/maintenance/generate-public-datasets.ts --check --integrity-only",
    freshCheckCommand: "node --import tsx scripts/maintenance/generate-public-datasets.ts --check --require-fresh",
    command: "node --import tsx scripts/maintenance/generate-public-datasets.ts",
    dependsOn: ["methodology-versions", "report-card-registry-fingerprint"],
    outputPaths: ["public/_redirects", "public/datasets/**", "src/lib/datasets/public-dataset-current.ts"],
    phase: 2,
    script: "scripts/maintenance/generate-public-datasets.ts",
    sourcePaths: ["data/depeg-events/**", "scripts/lib/atomic-artifact-write.mts", "scripts/lib/depeg-ledger-capture.ts", "scripts/lib/public-dataset-artifacts.ts", "scripts/lib/public-dataset-projections.ts", "scripts/lib/retired-public-routes.mjs", "shared/data/stablecoins/listing-decisions.json", "shared/lib/api-endpoints/datasets.ts", "shared/lib/stablecoins/listing-governance.ts", "shared/lib/stablecoins/registry.ts"],
  }),
  generatedArtifact({
    id: "llms-txt",
    importExceptions: [{
      outputPath: "src/lib/datasets/public-dataset-current.ts",
      reason: "Reads the committed dataset module; release refresh owns live acquisition before this phase.",
    }],
    buildLifecycle: "post-refresh",
    ciDriftCheck: false,
    bootstrap: true,
    checkCommand: "node --import tsx scripts/maintenance/generate-llms-txt.ts --check",
    command: "node --import tsx scripts/maintenance/generate-llms-txt.ts",
    dependsOn: ["methodology-versions", "report-card-registry-fingerprint", "stablecoin-client-projections", "stablecoin-client-registry"],
    outputPaths: ["public/llms.txt"],
    phase: 3,
    script: "scripts/maintenance/generate-llms-txt.ts",
    sourcePaths: [
      "data/digests.json",
      "shared/data/stablecoins/coins.worker-runtime.generated.json",
      "shared/lib/stablecoins/worker-runtime-registry.ts",
      "data/failure-scenarios.json",
      "shared/lib/failure-scenarios.ts",
      "shared/lib/markdown-route-policy.ts",
      "src/data/blog/index.ts",
      "src/lib/chain-indexing.ts",
      "src/lib/compare-links.ts",
      "src/lib/compare-pairs.ts",
      "src/lib/freezewatch-subhub-routes.ts",
      "src/lib/freezewatch-subhubs.ts",
      "src/lib/peg-taxonomy.ts",
      "src/lib/stablecoin-taxonomy.ts",
      "shared/lib/ops-limits.ts",
      "shared/lib/public-api-contract.ts",
      "shared/lib/public-doc-manifest.json",
      "shared/lib/public-docs.ts",
      "src/lib/case-studies/**",
      "src/lib/datasets/public-dataset-current.ts",
      "shared/lib/safety-score-display-scale.ts",
      "src/lib/definitions.ts",
      "src/lib/mechanism-explainers/**",
      "src/lib/safety-grade-snapshot.ts",
    ],
  }),
  generatedArtifact({
    id: "api-reference",
    buildLifecycle: "maintenance-only",
    checkCommand: "node --import tsx scripts/maintenance/generate-api-reference.ts --check",
    command: "node --import tsx scripts/maintenance/generate-api-reference.ts",
    dependsOn: ["openapi"],
    outputPaths: ["docs/api-reference.md"],
    phase: 2,
    script: "scripts/maintenance/generate-api-reference.ts",
    sourcePaths: ["public/openapi.json"],
  }),
  generatedArtifact({
    id: "wrangler-cron-triggers",
    buildLifecycle: "maintenance-only",
    checkCommand: "node --import tsx scripts/maintenance/generate-wrangler-cron-triggers.ts --check",
    command: "node --import tsx scripts/maintenance/generate-wrangler-cron-triggers.ts",
    outputPaths: ["worker/wrangler.toml", "worker/wrangler.heavy.toml"],
    phase: 0,
    script: "scripts/maintenance/generate-wrangler-cron-triggers.ts",
    sourcePaths: [
      "shared/lib/cron-jobs.ts",
      "shared/lib/cron-cadences.ts",
      "shared/lib/scheduled-runner-registry.ts",
      "shared/lib/public-dataset-snapshot-budget.ts",
      "shared/lib/telegram-delivery-policy.ts",
      "shared/lib/time-constants.ts",
      "scripts/lib/wrangler-toml.mjs",
      "scripts/lib/cli-args.mjs",
    ],
  }),
  generatedArtifact({
    id: "cron-doc-view",
    buildLifecycle: "maintenance-only",
    checkCommand: "node --import tsx scripts/maintenance/generate-cron-doc-view.ts --check",
    command: "node --import tsx scripts/maintenance/generate-cron-doc-view.ts",
    outputPaths: ["docs/worker-infrastructure.md"],
    dependsOn: ["wrangler-cron-triggers"],
    phase: 1,
    script: "scripts/maintenance/generate-cron-doc-view.ts",
    sourcePaths: [
      "shared/lib/cron-jobs.ts",
      "shared/lib/cron-cadences.ts",
      "shared/lib/scheduled-runner-registry.ts",
      "shared/lib/public-dataset-snapshot-budget.ts",
      "shared/lib/telegram-delivery-policy.ts",
      "shared/lib/time-constants.ts",
      "worker/wrangler.toml",
      "worker/wrangler.heavy.toml",
      "scripts/ci/check-cron-schedule-sync.ts",
      "scripts/lib/cron-check-types.mts",
      "scripts/lib/wrangler-toml.mjs",
      "scripts/lib/cli-args.mjs",
    ],
  }),
  generatedArtifact({
    id: "doc-contracts",
    buildLifecycle: "maintenance-only",
    checkCommand: "node --import tsx scripts/maintenance/generate-doc-contracts.ts --check",
    command: "node --import tsx scripts/maintenance/generate-doc-contracts.ts",
    dependsOn: ["stablecoin-catalog", "stablecoin-client-registry", "api-reference", "cron-doc-view"],
    outputPaths: [
      "docs/api-reference-admin.md",
      "docs/api-reference.md",
      "docs/blacklist-tracker.md",
      "docs/cemetery-and-compare.md",
      "docs/chain-health.md",
      "docs/data-flow-map.md",
      "docs/depeg-detection.md",
      "docs/depeg-resolver.md",
      "docs/dependency-map.md",
      "docs/dews.md",
      "docs/dex-liquidity.md",
      "docs/mint-authority-scoring.md",
      "docs/mint-burn-flows.md",
      "docs/pricing-pipeline.md",
      "docs/redemption-backstops.md",
      "docs/report-cards.md",
      "docs/stability-index.md",
      "docs/stablecoin-detail-page.md",
      "docs/status-dashboard.md",
      "docs/worker-and-api-limits.md",
      "docs/worker-infrastructure.md",
      "docs/yield-intelligence-operations.md",
      "docs/yield-intelligence.md",
    ],
    phase: 3,
    script: "scripts/maintenance/generate-doc-contracts.ts",
    sourcePaths: [
      "scripts/lib/cli-args.mjs",
      "scripts/lib/doc-markdown.mts",
      "scripts/lib/doc-sync/**",
      "scripts/lib/wrangler-toml.mjs",
      "shared/data/safety-score-v9/methodology-policy-candidate-v1.json",
      "shared/lib/api-endpoints/**",
      "shared/lib/api-freshness.ts",
      "shared/lib/cemetery-merged.ts",
      "shared/lib/classification.ts",
      "shared/lib/classification/risk.ts",
      "shared/lib/cron-cadences.ts",
      "shared/lib/cron-jobs.ts",
      "shared/lib/data-surface-descriptors.ts",
      "shared/lib/depeg-config.ts",
      "shared/lib/dex-quality-multipliers.ts",
      "shared/lib/dews-config.ts",
      "shared/lib/exit-route-scoring.ts",
      "shared/lib/liquidity-score-weights.ts",
      "shared/lib/methodology-versions/**",
      "shared/lib/ops-limits.ts",
      "shared/lib/psi-policy.ts",
      "shared/lib/public-health.ts",
      "shared/lib/safety-score-v9/policy.ts",
      "shared/lib/status-thresholds.ts",
      "shared/lib/time-constants.ts",
      "shared/lib/yield-scoring.ts",
      "worker/wrangler.toml",
    ],
  }),
  generatedArtifact({
    id: "lane-freshness-matrix",
    buildLifecycle: "maintenance-only",
    checkCommand: "node --import tsx scripts/maintenance/generate-lane-freshness-matrix.ts --check",
    command: "node --import tsx scripts/maintenance/generate-lane-freshness-matrix.ts",
    dependsOn: [],
    outputPaths: ["docs/process/lane-freshness-matrix.md"],
    phase: 0,
    script: "scripts/maintenance/generate-lane-freshness-matrix.ts",
    sourcePaths: [
      "shared/lib/cron-jobs.ts",
      "shared/lib/cron-cadences.ts",
      "shared/lib/time-constants.ts",
      "scripts/lib/lane-freshness-review.ts",
      "scripts/lib/markdown-report.ts",
      "scripts/lib/cli-args.mjs",
    ],
  }),
  generatedArtifact({
    id: "changelog-registry",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    bootstrap: true,
    checkCommand: "node --import tsx scripts/maintenance/generate-changelog-registry.ts --check",
    command: "node --import tsx scripts/maintenance/generate-changelog-registry.ts",
    outputPaths: ["src/data/changelogs/index.ts"],
    phase: 2,
    script: "scripts/maintenance/generate-changelog-registry.ts",
    sourcePaths: ["src/data/changelogs/*.json", "src/data/changelogs/*.ts"],
  }),
  generatedArtifact({
    id: "editorial-style",
    buildLifecycle: "compile-input",
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/maintenance/generate-editorial-style.ts --check",
    command: "node --import tsx scripts/maintenance/generate-editorial-style.ts",
    bootstrap: true,
    stampCacheable: false,
    importLeaf: true,
    outputPaths: ["shared/lib/editorial-style.generated.ts"],
    phase: 2,
    script: "scripts/maintenance/generate-editorial-style.ts",
    sourcePaths: ["shared/data/editorial-policy.json"],
  }),
  generatedArtifact({
    id: "social-preview-images",
    requiredBrowsers: [],
    buildLifecycle: "post-refresh",
    // Outputs are ignored and bootstrap validates on every job, so PRs need no separate drift check.
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/maintenance/build-og-evergreen.ts --check",
    // Bootstrap writes only the route map; the post-refresh Pages build renders the PNGs.
    bootstrapCommand: "node --import tsx scripts/maintenance/build-og-evergreen.ts --map-only",
    command: "node --import tsx scripts/maintenance/build-og-evergreen.ts",
    bootstrap: true,
    importLeaf: true,
    dependsOn: ["methodology-versions", "stablecoin-catalog", "stablecoin-client-registry", "stablecoin-client-projections", "case-study-client-index", "changelog-registry", "og-cemetery", "entity-client-registry", "loan-collateral-exposure-index"],
    // PNGs render into the ignored public/og/v2/ build product (like out/): bootstrap never
    // writes it, so it is neither transported nor snapshotted by replay restoration.
    outputPaths: ["src/generated/social-preview-images.json"],
    phase: 4,
    script: "scripts/maintenance/build-og-evergreen.ts",
    // The catalog's and renderer's import roots plus the files the build reads.
    // Generated inputs arrive through dependsOn; scripts stay exact for Pages deploy impact.
    sourcePaths: [
      ...SOCIAL_PREVIEW_RENDER_PATHS,
      "data/ai-summaries.json",
      "data/depeg-events/*.json",
      "data/digests.json",
      "data/failure-scenarios.json",
      "public/blog/*-cover.png",
      "public/chains/*",
      "public/dexes/*",
      "public/logos/*",
      "scripts/lib/atomic-artifact-write.mts",
      "shared/data/dead-stablecoins.json",
      "shared/data/methodology-changelogs/**",
      "shared/lib/chains/**",
      "shared/lib/classification/**",
      "shared/lib/depeg-audit.ts",
      "shared/lib/failure-scenarios.ts",
      "shared/lib/metadata-copy.ts",
      "shared/lib/methodology-versions/**",
      "shared/lib/public-doc*",
      "shared/lib/relative-time.ts",
      "shared/lib/social-card/**",
      "shared/lib/social-preview*.ts",
      "shared/lib/stable-json.ts",
      "shared/lib/stablecoins/**",
      "shared/lib/urls.ts",
      "shared/lib/variant-display.ts",
      "shared/lib/yield-auto-lending.ts",
      "shared/types/**",
      "src/app/**/page.tsx",
      "src/data/blog/**",
      "src/lib/case-studies/**",
      "src/lib/case-study-outcomes.ts",
      "src/lib/changelog-history.ts",
      "src/lib/compare-links.ts",
      "src/lib/compare-pairs.ts",
      "src/lib/depeg-event-*.ts",
      "src/lib/dex-display-constants.ts",
      "src/lib/digest-registry.ts",
      "src/lib/freezewatch-subhub-routes.ts",
      "src/lib/freezewatch-subhubs.ts",
      "src/lib/mechanism-explainers/**",
      "src/lib/peg-landing.ts",
      "src/lib/public-route-inventory.ts",
      "src/lib/route-capabilities.ts",
      "src/lib/stablecoin-taxonomy*.ts",
      "src/lib/term-markup.ts",
      `${SOCIAL_CARD_FONT_PREFIX}*`,
    ],
  }),
  generatedArtifact({
    id: "og-cemetery",
    requiredBrowsers: [],
    buildLifecycle: "maintenance-only",
    checkCommand: "node --import tsx scripts/maintenance/build-og-cemetery.ts --check",
    command: "node --import tsx scripts/maintenance/build-og-cemetery.ts",
    // The card embeds the committed logo atlas, so it regenerates after the atlas does. Freshness is an input
    // signature (the rendered document's hash), so the check needs no browser and a no-change run writes nothing.
    dependsOn: ["cemetery-logo-atlas", "case-study-client-index"],
    outputPaths: ["public/og-cemetery.png", "scripts/maintenance/state/og-cemetery-signature.json"],
    phase: 3,
    script: "scripts/maintenance/build-og-cemetery.ts",
    sourcePaths: [
      "public/logos/atlas/cemetery-atlas.webp",
      "scripts/lib/scene-atlas-artifact.ts",
      "scripts/lib/scene-og.ts",
      "scripts/maintenance/state/og-cemetery-signature.json",
      "shared/data/dead-stablecoins.json",
      "shared/data/stablecoins/coins.generated.json",
      "shared/lib/cause-of-death.ts",
      "shared/lib/cemetery*.ts",
      "shared/lib/format.ts",
      "shared/lib/scene/**",
      "src/app/globals.css",
      "src/assets/fonts/*.woff2",
      "src/components/cemetery/cemetery-register-model.ts",
      "src/components/cemetery/plot-map-scene.tsx",
      "src/components/cemetery/plot-map-shapes.tsx",
      "src/components/cemetery/plot-map.module.css",
      "src/components/scene/**",
      "src/lib/cemetery-logo-atlas.generated.json",
      "src/lib/cemetery-plot-geometry.ts",
      "src/lib/cemetery-plot-map-input.ts",
      "src/lib/cemetery-plot-map.ts",
      "src/lib/cemetery-presentation.ts",
      "src/lib/cemetery-register.ts",
      "src/lib/cemetery-stats.ts",
      "src/styles/tokens/*.css",
    ],
  }),
  generatedArtifact({
    id: "compact-logos",
    buildLifecycle: "post-refresh",
    // Outputs are ignored and bootstrap validates the map on every job, so PRs need no separate drift check.
    ciDriftCheck: false,
    checkCommand: "node --import tsx scripts/maintenance/generate-compact-logos.ts --check --map-only",
    // Bootstrap writes only the variant map; the post-refresh Pages build renders the WebPs.
    bootstrapCommand: "node --import tsx scripts/maintenance/generate-compact-logos.ts --map-only",
    command: "node --import tsx scripts/maintenance/generate-compact-logos.ts",
    bootstrap: true,
    importLeaf: true,
    // WebPs render into ignored public/{logos,chains}/compact/ build products (like public/og/v2/).
    outputPaths: ["src/lib/logo-variants.generated.json"],
    phase: 3,
    script: "scripts/maintenance/generate-compact-logos.ts",
    sourcePaths: ["public/logos/*.{png,jpg,jpeg,webp}", "public/chains/*.{png,jpg,jpeg,webp}"],
  }),
];

function generatedArtifactById(registry = GENERATED_ARTIFACT_REGISTRY) {
  return new Map(registry.map((artifact) => [artifact.id, artifact]));
}

function assertKnownGeneratedArtifactIds(ids, registry = GENERATED_ARTIFACT_REGISTRY) {
  const knownIds = new Set(registry.map((artifact) => artifact.id));
  const unknownIds = uniqueSorted(ids.filter((id) => !knownIds.has(id)));
  if (unknownIds.length > 0) {
    throw new Error(`Unknown generated artifact id(s): ${unknownIds.join(", ")}`);
  }
}

function assertKnownGeneratedArtifactPhases(phases, registry = GENERATED_ARTIFACT_REGISTRY) {
  const knownPhases = new Set(registry.map((artifact) => artifact.phase));
  const unknownPhases = uniqueSorted(phases.filter((phase) => !knownPhases.has(phase)));
  if (unknownPhases.length > 0) {
    throw new Error(`Unknown generated artifact phase(s): ${unknownPhases.join(", ")}`);
  }
}

function assertKnownGeneratedArtifactBuildLifecycles(lifecycles) {
  const knownLifecycles = new Set(GENERATED_ARTIFACT_BUILD_LIFECYCLES);
  const unknownLifecycles = uniqueSorted(lifecycles.filter((lifecycle) => !knownLifecycles.has(lifecycle)));
  if (unknownLifecycles.length > 0) {
    throw new Error(`Unknown generated artifact build lifecycle(s): ${unknownLifecycles.join(", ")}`);
  }
}

/** @param {readonly string[]} ids */
export function selectCheckableArtifactIds(ids) {
  assertKnownGeneratedArtifactIds([...ids]);
  const selected = new Set(ids);
  return GENERATED_ARTIFACT_REGISTRY
    .filter((artifact) => selected.has(artifact.id) && artifact.checkable !== false && artifact.ciDriftCheck !== false)
    .map((artifact) => artifact.id);
}

/**
 * @param {{
 *   bootstrap?: boolean,
 *   buildLifecycles?: string[],
 *   check?: boolean,
 *   includeHistory?: boolean,
 *   only?: string[],
 *   phases?: number[],
 * }} [options]
 */
export function selectGeneratedArtifacts({
  bootstrap = false,
  buildLifecycles = [],
  check = false,
  includeHistory = false,
  only = [],
  phases = [],
} = {}) {
  assertKnownGeneratedArtifactIds(only);
  assertKnownGeneratedArtifactPhases(phases);
  assertKnownGeneratedArtifactBuildLifecycles(buildLifecycles);
  if (includeHistory && (check || !bootstrap)) {
    throw new CliUsageError("--include-history requires --bootstrap (and cannot be combined with --check)");
  }
  if (check) {
    const uncheckable = GENERATED_ARTIFACT_REGISTRY.filter((artifact) => only.includes(artifact.id) && artifact.checkable === false);
    if (uncheckable.length > 0) {
      const details = uncheckable.map((artifact) => {
        const remedy = artifact.requiresGitHistory
          ? "fetch full Git history, then run npm run bootstrap:generated:history"
          : `run node --import tsx scripts/maintenance/run-generated-artifacts.ts --only=${artifact.id}`;
        const origin = artifact.requiresGitHistory ? "; git-history-derived" : "";
        return `${artifact.id} (${artifact.buildLifecycle}${origin}): ${remedy}`;
      });
      throw new CliUsageError(`Cannot check build-time artifact(s): ${details.join("; ")}. Remove these IDs from --only; no checks were executed.`);
    }
  }

  const artifactById = generatedArtifactById();
  const buildLifecycleSet = new Set(buildLifecycles);
  const onlyIds = new Set(only);
  const phaseSet = new Set(phases);
  const selectedIds = new Set();
  const usesExplicitIdSelection = onlyIds.size > 0;
  const usesLifecycleSelection = buildLifecycleSet.size > 0;

  // `checkable: false` artifacts are gitignored build-time projections. They
  // are regenerated moments before any check would run, so verifying them
  // compares a file against itself; exclude them from check selection outright,
  // including when another artifact reaches them through dependsOn.
  function isCheckEligible(artifact) {
    return !check || artifact.checkable !== false;
  }

  function isBootstrapEligible(artifact) {
    return artifact.bootstrap === true || (includeHistory && artifact.requiresGitHistory === true);
  }

  function isEligibleBaseArtifact(artifact) {
    return (
      isCheckEligible(artifact) &&
      (!bootstrap || isBootstrapEligible(artifact)) &&
      (buildLifecycleSet.size === 0 || buildLifecycleSet.has(artifact.buildLifecycle)) &&
      (!usesExplicitIdSelection || onlyIds.has(artifact.id)) &&
      (phaseSet.size === 0 || phaseSet.has(artifact.phase))
    );
  }

  function includeWithDependencies(id) {
    if (selectedIds.has(id)) return;
    const artifact = artifactById.get(id);
    if (
      !artifact ||
      (bootstrap && !isBootstrapEligible(artifact)) ||
      !isCheckEligible(artifact)
    ) return;

    for (const dependency of artifact.dependsOn ?? []) {
      includeWithDependencies(dependency);
    }
    selectedIds.add(id);
  }

  for (const artifact of GENERATED_ARTIFACT_REGISTRY) {
    if (!isEligibleBaseArtifact(artifact)) continue;

    if (usesExplicitIdSelection || usesLifecycleSelection) {
      includeWithDependencies(artifact.id);
      continue;
    }
    selectedIds.add(artifact.id);
  }

  return GENERATED_ARTIFACT_REGISTRY.filter((artifact) => selectedIds.has(artifact.id));
}

/** @param {{ bootstrap?: boolean, buildLifecycles?: string[], check?: boolean, includeHistory?: boolean, integrityOnly?: boolean, only?: string[], phases?: number[], requireFresh?: boolean }} [options] */
export function buildGeneratedArtifactPhases({
  bootstrap = false,
  buildLifecycles = [],
  check = false,
  includeHistory = false,
  integrityOnly = false,
  only = [],
  phases: phaseFilters = [],
  requireFresh = false,
} = {}) {
  const phaseGroups = new Map();

  for (const artifact of selectGeneratedArtifacts({ bootstrap, buildLifecycles, check, includeHistory, only, phases: phaseFilters })) {
    const command = check && artifact.checkCommand
      ? (requireFresh
          ? artifact.freshCheckCommand ?? artifact.checkCommand
          : integrityOnly
            ? artifact.integrityCheckCommand ?? artifact.checkCommand
            : artifact.checkCommand)
      : (bootstrap ? artifact.bootstrapCommand ?? artifact.command : artifact.command);
    const phaseArtifacts = phaseGroups.get(artifact.phase) ?? [];
    phaseArtifacts.push({ ...artifact, command });
    phaseGroups.set(artifact.phase, phaseArtifacts);
  }

  return [...phaseGroups.entries()]
    .sort(([left], [right]) => left - right)
    .map(([phase, artifacts]) => ({ phase, artifacts }));
}
