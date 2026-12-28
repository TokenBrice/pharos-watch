export type StaticGuardId =
  | "g1-fail-open-reads"
  | "g2-freshness-clock-hygiene"
  | "g2-freshness-clock-hygiene-frontend"
  | "g3-sql-d1-safety"
  | "g4-unvalidated-json-generics"
  | "g4-json-parse-assertions";

export interface GuardBaselineEntry {
  count: number;
  reason: string;
  kind?: string;
  fingerprints?: string[];
}

export type GuardBaselineMap<T = number | GuardBaselineEntry> = Record<string, Record<string, T>>;

export interface StaticGuardBaselineDocument<T = number | GuardBaselineEntry> {
  schemaVersion: 1 | 2 | 3;
  guards: Record<StaticGuardId, GuardBaselineMap<T>>;
}

/** A base revision may predate a guard; the ratchet skips sections it lacks. */
export interface RatchetBaselineDocument {
  schemaVersion: 1 | 2 | 3;
  guards: Partial<Record<StaticGuardId, GuardBaselineMap>>;
}

export interface StaleBaselineViolation {
  file: string;
  line: number;
  rule: "stale-baseline";
  text: string;
}

export const STATIC_GUARD_BASELINE_PATH: string;
export const STATIC_GUARD_IDS: readonly StaticGuardId[];

export function siteFingerprint(rule: string, snippet: string): string;
export function guardSiteFingerprint(site: { rule: string; text: string; snippet?: string }): string;
export function failOpenSiteFingerprint(rule: string, lines: readonly string[], index: number): string;
export function normalizeBaselineFilePath(filePath: string): string;
export function getStaticGuardBaselineDigest(cwd?: string): string;
export function hasStaticGuardBaselineEntry(filePath: string, cwd?: string): boolean;
export function validateStaticGuardBaselineDocument(raw: unknown, label?: string): StaticGuardBaselineDocument;
export function validateStaticGuardBaselineDocument(
  raw: unknown,
  label: string | undefined,
  options: { allowMissingGuards?: boolean; allowUnknownGuards?: boolean },
): RatchetBaselineDocument;
export function loadStaticGuardBaselines(
  cwd?: string,
  options?: { required?: boolean; rich?: false },
): StaticGuardBaselineDocument<number>;
export function loadStaticGuardBaselines(
  cwd: string | undefined,
  options: { required?: boolean; rich: true },
): StaticGuardBaselineDocument;
export function getFileBaselineRules(
  guardId: StaticGuardId,
  relPath: string,
  cwd?: string,
  options?: { required?: boolean },
): Record<string, number>;
export function applyFailOpenBaselineToFindings<T extends { line?: number; node?: { loc?: { start?: { line: number } } } }>(
  relPath: string,
  rule: string,
  findings: readonly T[],
  lines: readonly string[],
  options?: { cwd?: string; required?: boolean },
): T[];
export function applyGuardBaselineToViolations<T extends { file: string; line: number; rule: string; text: string }>(
  guardId: StaticGuardId,
  violations: readonly T[],
  options?: {
    cwd?: string;
    baseline?: GuardBaselineMap;
    coveredRoots?: readonly string[];
    coveredRules?: readonly string[];
    checkStale?: boolean;
    required?: boolean;
  },
): { violations: T[]; stale: StaleBaselineViolation[] };
export function compareBaselineRatchet(
  baseDoc: RatchetBaselineDocument,
  currentDoc: RatchetBaselineDocument,
): string[];
export function verifyStaticGuardBaselineRatchet(options?: {
  cwd?: string;
  baseRef?: string;
  required?: boolean;
  execGit?: (args: string[], cwd: string) => string;
}): string[];
