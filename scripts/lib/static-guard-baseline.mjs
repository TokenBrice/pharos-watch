import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

export const STATIC_GUARD_BASELINE_PATH = ".ci/static-guard-baselines.json";
export const STATIC_GUARD_IDS = [
  "g1-fail-open-reads",
  "g2-freshness-clock-hygiene",
  "g2-freshness-clock-hygiene-frontend",
  "g3-sql-d1-safety",
  "g4-unvalidated-json-generics",
  "g4-json-parse-assertions",
  // Shared by the pharos-allow, SAFETY and ESLint comment scans.
  "inline-escape-comments",
];

const ZERO_SHA_PATTERN = /^0+$/;
const cacheByPath = new Map();

function isJsonMap(value) {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function countOf(entry) {
  return typeof entry === "number" ? entry : entry?.count ?? 0;
}

export function siteFingerprint(rule, snippet) {
  return createHash("sha256").update(rule).update("\0").update(snippet.trim().replace(/\s+/g, " ")).digest("hex").slice(0, 24);
}

// Repeated snippets consume separate allowances. Reordering a file is harmless.
function unmatchedSites(allowed, sites, fingerprint) {
  const remaining = [...allowed];
  return sites.filter((site) => {
    const index = remaining.indexOf(fingerprint(site));
    if (index < 0) return true;
    remaining.splice(index, 1);
    return false;
  });
}

export function guardSiteFingerprint(site) {
  return siteFingerprint(site.rule, site.snippet ?? site.text);
}

// ESLint consumes only counts. Anchor each G1 finding to the surrounding code
// as well, since many otherwise identical "return []" lines are unrelated.
export function failOpenSiteFingerprint(rule, lines, index) {
  return siteFingerprint(rule, lines.slice(Math.max(0, index - 2), index + 2).join("\n"));
}

function emptyBaselineDocument() {
  return {
    schemaVersion: 1,
    guards: Object.fromEntries(STATIC_GUARD_IDS.map((id) => [id, {}])),
  };
}

export function normalizeBaselineFilePath(filePath) {
  return filePath.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function getStaticGuardBaselineDigest(cwd = process.cwd()) {
  const absolutePath = resolve(cwd, STATIC_GUARD_BASELINE_PATH);
  if (!existsSync(absolutePath)) return "missing";
  return createHash("sha256").update(readFileSync(absolutePath)).digest("hex").slice(0, 16);
}

export function hasStaticGuardBaselineEntry(filePath, cwd = process.cwd()) {
  const normalized = normalizeBaselineFilePath(filePath);
  const doc = readBaselineDocument(cwd, { required: false });
  return STATIC_GUARD_IDS.some((guardId) => Object.prototype.hasOwnProperty.call(doc.guards[guardId], normalized));
}

export function validateStaticGuardBaselineDocument(raw, label = STATIC_GUARD_BASELINE_PATH, { allowMissingGuards = false } = {}) {
  if (!isJsonMap(raw)) {
    throw new Error(`${label}: expected a JSON object`);
  }
  if (raw.schemaVersion !== 1 && raw.schemaVersion !== 2 && raw.schemaVersion !== 3) {
    throw new Error(`${label}: expected schemaVersion 1, 2, or 3`);
  }
  if (!isJsonMap(raw.guards)) {
    throw new Error(`${label}: expected guards object`);
  }
  const guardKeys = Object.keys(raw.guards);
  for (const key of guardKeys) {
    if (!STATIC_GUARD_IDS.includes(key)) {
      throw new Error(`${label}: unknown guard key "${key}"`);
    }
  }
  const guards = {};
  for (const guardId of STATIC_GUARD_IDS) {
    const guardEntries = raw.guards[guardId];
    // A base revision predating a guard has no section for it; the ratchet skips that guard.
    if (allowMissingGuards && guardEntries === undefined) continue;
    if (!isJsonMap(guardEntries)) {
      throw new Error(`${label}: missing or invalid guards["${guardId}"] object`);
    }
    const normalizedGuard = {};
    for (const [rawFile, rules] of Object.entries(guardEntries)) {
      const file = normalizeBaselineFilePath(rawFile);
      if (!file || file.startsWith("/") || file.includes("..")) {
        throw new Error(`${label}: invalid repo-relative path "${rawFile}" under "${guardId}"`);
      }
      if (!isJsonMap(rules) || Object.keys(rules).length === 0) {
        throw new Error(`${label}: "${guardId}" -> "${file}" must map at least one rule to a positive integer`);
      }
      const normalizedRules = {};
      for (const [ruleId, entry] of Object.entries(rules)) {
        const name = `${label}: "${guardId}" -> "${file}" -> "${ruleId}"`;
        const count = countOf(entry);
        if (!Number.isSafeInteger(count) || count <= 0) {
          throw new Error(`${name} must have a positive integer count`);
        }
        if (typeof entry !== "number") {
          const { reason, kind, fingerprints } = entry;
          if (!isJsonMap(entry) || typeof reason !== "string" || !reason.trim()
            || (kind !== undefined && (typeof kind !== "string" || !kind.trim()))) {
            throw new Error(`${name} requires a reason and, if supplied, a nonempty kind`);
          }
          if (fingerprints !== undefined && (!Array.isArray(fingerprints) || fingerprints.length !== count
            || fingerprints.some((value) => typeof value !== "string" || !value.trim()))) {
            throw new Error(`${name} requires exactly ${count} nonempty fingerprints`);
          }
        }
        normalizedRules[ruleId] = entry;
      }
      normalizedGuard[file] = normalizedRules;
    }
    guards[guardId] = normalizedGuard;
  }
  return { schemaVersion: raw.schemaVersion, guards };
}

function readBaselineDocument(cwd = process.cwd(), { required = false } = {}) {
  const absolutePath = resolve(cwd, STATIC_GUARD_BASELINE_PATH);
  if (!existsSync(absolutePath)) {
    if (required) {
      throw new Error(`Missing required static guard baseline: ${STATIC_GUARD_BASELINE_PATH}`);
    }
    return emptyBaselineDocument();
  }
  const stats = statSync(absolutePath);
  const cached = cacheByPath.get(absolutePath);
  if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
    return cached.doc;
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(absolutePath, "utf8"));
  } catch (error) {
    throw new Error(
      `Failed to parse ${STATIC_GUARD_BASELINE_PATH}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const doc = validateStaticGuardBaselineDocument(parsed, STATIC_GUARD_BASELINE_PATH);
  cacheByPath.set(absolutePath, { mtimeMs: stats.mtimeMs, size: stats.size, doc });
  return doc;
}

function numericRules(rules) {
  return Object.fromEntries(Object.entries(rules).map(([rule, entry]) => [rule, countOf(entry)]));
}

// Preserve the numeric reader/writer API. The G4 maintenance command replaces
// its entire inline section, but only owns pharos-allow-* within that section.
export function loadStaticGuardBaselines(cwd = process.cwd(), options = {}) {
  const doc = readBaselineDocument(cwd, options);
  if (options.rich) return doc;
  const guards = {};
  for (const [id, entries] of Object.entries(doc.guards)) {
    guards[id] = Object.fromEntries(Object.entries(entries).map(([file, rules]) => [file, numericRules(rules)]));
  }
  return Object.defineProperty({ schemaVersion: doc.schemaVersion, guards }, "toJSON", {
    value() {
      const result = structuredClone(guards);
      for (const [id, entries] of Object.entries(doc.guards)) {
        for (const [file, rules] of Object.entries(entries)) {
          for (const [rule, entry] of Object.entries(rules)) {
            if (result[id][file]?.[rule] === countOf(entry)
              || (id === "inline-escape-comments" && !rule.startsWith("pharos-allow-"))) {
              (result[id][file] ??= {})[rule] = entry;
            }
          }
        }
      }
      return { schemaVersion: doc.schemaVersion, guards: result };
    },
  });
}

export function getFileBaselineRules(guardId, relPath, cwd = process.cwd(), { required = false } = {}) {
  const doc = readBaselineDocument(cwd, { required });
  return numericRules(doc.guards[guardId]?.[normalizeBaselineFilePath(relPath)] ?? {});
}

function isFileUnderRoots(file, normalizedRoots) {
  if (!normalizedRoots) return true;
  return normalizedRoots.some((root) => file === root || file.startsWith(`${root}/`));
}

export function applyGuardBaselineToViolations(
  guardId,
  violations,
  { cwd = process.cwd(), baseline, coveredRoots, coveredRules, checkStale = true, required = false } = {},
) {
  const baselineMap = baseline ?? readBaselineDocument(cwd, { required }).guards[guardId] ?? {};
  const grouped = new Map();
  for (const violation of violations) {
    const file = normalizeBaselineFilePath(violation.file);
    let byRule = grouped.get(file);
    if (!byRule) {
      byRule = new Map();
      grouped.set(file, byRule);
    }
    let list = byRule.get(violation.rule);
    if (!list) {
      list = [];
      byRule.set(violation.rule, list);
    }
    list.push(violation);
  }

  const remaining = [];
  for (const [file, byRule] of grouped) {
    const allowedByRule = baselineMap[file] ?? {};
    for (const [rule, list] of byRule) {
      const entry = allowedByRule[rule];
      remaining.push(...(entry?.fingerprints
        ? unmatchedSites(entry.fingerprints, list, guardSiteFingerprint)
        : list.slice(countOf(entry))));
    }
  }

  const stale = [];
  if (checkStale) {
    const normalizedRoots = coveredRoots
      ? coveredRoots.map((root) => normalizeBaselineFilePath(root).replace(/\/+$/, ""))
      : null;
    for (const [file, rules] of Object.entries(baselineMap)) {
      if (!isFileUnderRoots(file, normalizedRoots)) continue;
      const byRule = grouped.get(file);
      for (const [rule, entry] of Object.entries(rules)) {
        // The original fetch-body caller only scans pharos-allow-*.
        if (coveredRules && !coveredRules.includes(rule)) continue;
        if (!coveredRules && !baseline && guardId === "inline-escape-comments" && !rule.startsWith("pharos-allow-")) continue;
        const allowed = countOf(entry);
        const actual = byRule?.get(rule)?.length ?? 0;
        if (actual < allowed) {
          stale.push({
            file,
            line: 1,
            rule: "stale-baseline",
            text: `baseline allows ${allowed} ${rule} site(s) but ${actual} remain; shrink ${STATIC_GUARD_BASELINE_PATH} to ${actual}${actual === 0 ? " (or delete entry)" : ""}`,
          });
        }
      }
    }
  }

  return { violations: remaining, stale };
}

function defaultExecGit(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

export function compareBaselineRatchet(baseDoc, currentDoc) {
  const errors = [];
  if (baseDoc.schemaVersion > currentDoc.schemaVersion) errors.push("Cannot downgrade static guard baseline schema.");
  for (const guardId of STATIC_GUARD_IDS) {
    const baseGuard = baseDoc.guards[guardId];
    // A guard introduced by this change seeds its section; later changes may only shrink it.
    if (baseGuard === undefined) continue;
    const currentGuard = currentDoc.guards[guardId] ?? {};
    for (const [file, rules] of Object.entries(currentGuard)) {
      const baseRules = baseGuard[file] ?? {};
      for (const [ruleId, entry] of Object.entries(rules)) {
        // v1 scanned pharos-allow-* only. Seed just the newly enrolled rules once.
        if (guardId === "inline-escape-comments" && baseDoc.schemaVersion === 1 && currentDoc.schemaVersion === 2
          && ["safety", "eslint-disable"].includes(ruleId) && !baseRules[ruleId]) continue;
        // v2 scanned only `=` SQL interpolations. Seed the widened comparison/clause rule once on v2 -> v3.
        if (guardId === "g3-sql-d1-safety" && baseDoc.schemaVersion === 2 && currentDoc.schemaVersion === 3
          && ruleId === "interpolation" && !baseRules[ruleId]) continue;
        const count = countOf(entry);
        const base = baseRules[ruleId];
        const baseCount = countOf(base);
        if (count > baseCount) {
          errors.push(
            `${STATIC_GUARD_BASELINE_PATH}: [${guardId}] ${file} (${ruleId}) increased from ${baseCount} to ${count} — baseline is shrink-only; fix the site instead of raising the baseline${guardId === "inline-escape-comments" ? " or adding an inline // pharos-allow-* escape" : " (inline // pharos-allow-* escapes are capped by the shrink-only inline-escape-comments section too)"}.`,
          );
        } else if (base?.fingerprints && (!entry?.fingerprints
          || unmatchedSites(base.fingerprints, entry.fingerprints, (value) => value).length)) {
          errors.push(`${STATIC_GUARD_BASELINE_PATH}: [${guardId}] ${file} (${ruleId}) replaced or dropped site fingerprints; only removal of fixed sites is allowed.`);
        }
      }
    }
  }
  return errors;
}

export function verifyStaticGuardBaselineRatchet({
  cwd = process.cwd(),
  baseRef = process.env.PR_BASE_SHA,
  required = true,
  execGit = defaultExecGit,
} = {}) {
  const absolutePath = resolve(cwd, STATIC_GUARD_BASELINE_PATH);
  if (!existsSync(absolutePath)) {
    return required ? [`Missing required static guard baseline: ${STATIC_GUARD_BASELINE_PATH}`] : [];
  }
  let currentDoc;
  try {
    currentDoc = readBaselineDocument(cwd, { required: true });
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }

  const errors = [];
  for (const guardId of STATIC_GUARD_IDS) {
    for (const file of Object.keys(currentDoc.guards[guardId])) {
      if (!existsSync(resolve(cwd, file))) {
        errors.push(
          `${STATIC_GUARD_BASELINE_PATH}: [${guardId}] references deleted or missing file "${file}"; remove its baseline entry.`,
        );
      } else if (guardId === "g1-fail-open-reads") {
        const lines = readFileSync(resolve(cwd, file), "utf8").split("\n");
        for (const [rule, entry] of Object.entries(currentDoc.guards[guardId][file])) {
          if (!entry.fingerprints) continue;
          const actual = lines.map((_, index) => failOpenSiteFingerprint(rule, lines, index));
          if (unmatchedSites(actual, entry.fingerprints, (value) => value).length) {
            errors.push(`${STATIC_GUARD_BASELINE_PATH}: [${guardId}] ${file} (${rule}) missing baselined site fingerprint. Remove fixed sites, do not replace them.`);
          }
        }
      }
    }
  }

  const trimmedBase = typeof baseRef === "string" ? baseRef.trim() : "";
  if (trimmedBase && !ZERO_SHA_PATTERN.test(trimmedBase)) {
    let baseCommitAvailable = false;
    try {
      execGit(["cat-file", "-e", `${trimmedBase}^{commit}`], cwd);
      baseCommitAvailable = true;
    } catch {
      baseCommitAvailable = false;
    }
    if (!baseCommitAvailable) {
      errors.push(
        `Base commit ${trimmedBase} is not available locally; fetch it before verifying ${STATIC_GUARD_BASELINE_PATH} ratchet.`,
      );
      return errors;
    }
    let baseHasFile = false;
    try {
      execGit(["cat-file", "-e", `${trimmedBase}:${STATIC_GUARD_BASELINE_PATH}`], cwd);
      baseHasFile = true;
    } catch {
      baseHasFile = false;
    }
    if (baseHasFile) {
      try {
        const rawBase = execGit(["show", `${trimmedBase}:${STATIC_GUARD_BASELINE_PATH}`], cwd);
        const baseDoc = validateStaticGuardBaselineDocument(
          JSON.parse(rawBase),
          `${trimmedBase}:${STATIC_GUARD_BASELINE_PATH}`,
          { allowMissingGuards: true },
        );
        errors.push(...compareBaselineRatchet(baseDoc, currentDoc));
      } catch (error) {
        errors.push(
          `Failed to validate base static guard baseline at ${trimmedBase}:${STATIC_GUARD_BASELINE_PATH}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  return errors;
}
