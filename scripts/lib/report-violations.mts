import { formatScannedOk } from "./source-files.mts";

export interface OutputWriter {
  write(chunk: string): unknown;
}

export type GateLaneStatus = "failed" | "passed" | "skipped";

export interface GateLaneReport {
  id: string;
  command: string;
  status: GateLaneStatus;
  durationMs: number;
  failureTail: string;
}

export interface GateReport<TClassification = unknown> {
  base: string;
  changedFiles: string[];
  classification: TClassification;
  durationMs: number;
  head: string;
  lanes: GateLaneReport[];
  status: "failed" | "passed" | "incomplete";
  incompleteReasons?: string[];
}

const FAILURE_TAIL_MAX_CHARS = 4_000;
let stdoutPipeErrorHandlerInstalled = false;

function installStdoutPipeErrorHandler(output: OutputWriter): void {
  if (output !== process.stdout || stdoutPipeErrorHandlerInstalled) return;
  process.stdout.on("error", (error) => {
    if ((error as NodeJS.ErrnoException).code !== "EPIPE") throw error;
  });
  stdoutPipeErrorHandlerInstalled = true;
}

export function writeJsonReport(value: unknown, output: OutputWriter = process.stdout): void {
  installStdoutPipeErrorHandler(output);
  output.write(`${JSON.stringify(value)}\n`);
}

export function formatFailureTail(output: unknown, maxChars = FAILURE_TAIL_MAX_CHARS): string {
  const normalized = String(output ?? "").trim();
  if (!normalized) return "";
  if (normalized.length <= maxChars) return normalized;
  return `[...tail truncated...]\n${normalized.slice(-maxChars)}`;
}

export interface GateReportOutputOptions {
  json: boolean;
  label: string;
  stderr?: OutputWriter;
  stdout?: OutputWriter;
}

export function reportGateResult<TClassification>(
  report: GateReport<TClassification>,
  { json, stdout = process.stdout }: GateReportOutputOptions,
): void {
  if (json) writeJsonReport(report, stdout);
}

interface ReportViolationOptions {
  label: string;
  violations: readonly string[];
  heading?: string;
  hint?: string;
  scannedCount?: number;
  stdout?: OutputWriter;
  stderr?: OutputWriter;
}

/**
 * One violation reporter for the `scripts/ci` scanners.
 *
 * Failure path: writes `<heading>:` followed by one indented line per
 * violation, a violation count, and an optional `hint`, all to stderr, then
 * returns 1.
 *
 * Success path: writes `formatScannedOk(label, scannedCount)` to stdout when a
 * `scannedCount` was supplied — scanners with a bespoke OK line simply omit it
 * and print their own — then returns 0.
 *
 * The return value is the intended process exit code, so each caller can assign
 * it to `process.exitCode` from its direct CLI action.
 *
 * @param {{
 *   label: string,
 *   violations: readonly string[],
 *   heading?: string,
 *   hint?: string,
 *   scannedCount?: number,
 *   stdout?: { write: (chunk: string) => unknown },
 *   stderr?: { write: (chunk: string) => unknown },
 * }} options
 * @returns {0 | 1}
 */
function reportLegacyViolations({
  label,
  violations,
  heading = `${label} violations`,
  hint,
  scannedCount,
  stdout = process.stdout,
  stderr = process.stderr,
}: ReportViolationOptions): 0 | 1 {
  if (violations.length > 0) {
    stderr.write(`${heading}:\n\n`);
    for (const violation of violations) stderr.write(`  ${violation}\n`);
    stderr.write(`\n${violations.length} violation(s) found.\n`);
    if (hint) stderr.write(`${hint}\n`);
    return 1;
  }

  if (scannedCount !== undefined) stdout.write(formatScannedOk(label, scannedCount));
  return 0;
}

export interface GuardViolation {
  rule: string;
  file: string;
  line?: number;
  column?: number;
  message: string;
  fix?: string;
  doc?: string;
}

interface GuardOptions {
  guard: string;
  violations: readonly GuardViolation[];
  json?: boolean;
  githubActions?: boolean;
  summary?: string;
  stdout?: OutputWriter;
  stderr?: OutputWriter;
}

// Adapt existing public scanners that return "path:line message" or "path: field" strings.
export function sourceViolation(rule: string, text: string, fallback: string): GuardViolation {
  const match = /^([.\w/-]+\.[a-z0-9]+)[:\s](.*)$/is.exec(text);
  if (!match) return { rule, file: fallback, message: text };
  const location = /^(\d+)[:\s](.*)$/s.exec(match[2]);
  return location ? { rule, file: match[1], line: Number(location[1]), message: location[2].trimStart() }
    : { rule, file: match[1], message: match[2].trimStart() };
}

export function escapeGithubCommandData(text: string): string {
  return text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

export function escapeGithubCommandProperty(text: string): string {
  return escapeGithubCommandData(text).replaceAll(":", "%3A").replaceAll(",", "%2C");
}

export function reportViolations(options: GuardOptions | ReportViolationOptions): 0 | 1 {
  if ("label" in options) return reportLegacyViolations(options);
  const {
    guard, violations, json, summary, githubActions = process.env.GITHUB_ACTIONS === "true",
    stdout = process.stdout, stderr = process.stderr,
  } = options;
  if (json) writeJsonReport({ guard, violations, summary }, stdout);
  else if (violations.length) stderr.write(`${guard} violations:\n`);
  else stdout.write(`${summary ?? guard + ": OK"}\n`);

  for (const { rule, file, line, column, message, fix, doc } of violations) {
    const detail = message + (fix ? ` (fix: ${fix})` : "") + (doc ? ` (${doc})` : "");
    if (githubActions) {
      const path = escapeGithubCommandProperty(file);
      const location = `file=${path}${line ? ",line=" + line : ""}${column ? ",col=" + column : ""}`;
      stderr.write(`::error ${location}::${escapeGithubCommandData(`[${rule}] ${detail}`)}\n`);
    }
    if (!json) stderr.write(`  - ${[file, line, column].filter(Boolean).join(":")} ${detail}\n`);
  }
  return violations.length ? 1 : 0;
}
