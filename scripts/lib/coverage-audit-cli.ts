import { fetchMaintenanceJson } from "./maintenance-api";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { formatCompactUsdWithOptions } from "@shared/lib/format";
import { isRecord, numberValue, stringValue } from "@shared/lib/type-guards";
import { markdownValue } from "./markdown-report";
import { CliUsageError, parseCliInteger, parseStrictCliArgs, writeFileResolved } from "./cli-args.mjs";
import { siteDataSessionHeaders } from "./site-session";

export { isRecord, markdownValue, numberValue, stringValue };

export const PROD_ORIGIN = "https://pharos.watch";
const PROD_REPORT_CARDS_URL = `${PROD_ORIGIN}/_site-data/report-cards/v9`;
export const PROD_STABLECOINS_URL = `${PROD_ORIGIN}/_site-data/stablecoins`;

export interface UnknownRecord {
  [key: string]: unknown;
}

export function extractStablecoinRows(
  payload: unknown,
  { unwrapPayload = true }: { unwrapPayload?: boolean } = {},
): UnknownRecord[] {
  const envelope = unwrapPayload && isRecord(payload) && isRecord(payload.payload) ? payload.payload : payload;
  const rows = Array.isArray(envelope)
    ? envelope
    : isRecord(envelope) && Array.isArray(envelope.peggedAssets)
      ? envelope.peggedAssets
      : [];
  return rows.filter(isRecord);
}

export function circulatingForStablecoinRow(
  row: { circulating?: Record<string, number> | null | undefined } | undefined,
): number | null {
  return getCirculatingRawOrNull(row);
}

function marketCapForStablecoinRow(row: UnknownRecord): number | null {
  const direct = numberValue(row.marketCapUsd ?? row.marketCap ?? row.mcapUsd);
  if (direct != null) return direct;
  return circulatingForStablecoinRow(row as { circulating?: Record<string, number> | null | undefined });
}

export function sortByMarketCapOrRank<T extends { marketCapUsd: number | null; rank: number; coinId: string }>(
  rows: T[],
): T[] {
  return rows.sort((left, right) => {
    if (left.marketCapUsd != null || right.marketCapUsd != null) {
      return (right.marketCapUsd ?? -1) - (left.marketCapUsd ?? -1) || left.coinId.localeCompare(right.coinId);
    }
    return left.rank - right.rank || left.coinId.localeCompare(right.coinId);
  });
}

export function resolveSelectedStablecoins<T>(
  coinIds: readonly string[],
  activeMetaById: ReadonlyMap<string, T>,
  activeStablecoins: readonly T[],
): T[] {
  if (coinIds.length > 0) {
    return coinIds.map((id) => {
      const coin = activeMetaById.get(id);
      if (!coin) throw new Error(`Unknown active stablecoin ID: ${id}`);
      return coin;
    });
  }
  return [...activeStablecoins];
}

export function formatNumber(value: number): string {
  return formatCompactUsdWithOptions(value, {
    currencyPrefix: "",
    decimals: { trillion: 2, billion: 2, million: 2, thousand: 2, unit: 2 },
    invalidFallback: (invalid) => new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 })
      .format(invalid as number),
    maximumTier: null,
    trimTrailingZeros: true,
    useGrouping: true,
  });
}

export function formatUsd(value: number | null): string {
  if (value == null) return "";
  return formatCompactUsdWithOptions(value, {
    compactNegative: false,
    decimals: { trillion: 2, billion: 2, million: 2, thousand: 2, unit: 2 },
    invalidFallback: (invalid) => `$${formatNumber(invalid as number)}`,
    maximumTier: "billion",
    signPosition: "after-currency",
    trimTrailingZeros: true,
    useGrouping: true,
  });
}

export function readJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

export function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

export async function fetchJson(
  url: string,
  fetchImpl: typeof fetch,
  apiKey: string | undefined,
  extraHeaders: Record<string, string> = {},
): Promise<unknown> {
  const headers: Record<string, string> = { Accept: "application/json", ...extraHeaders };
  if (apiKey) return (await fetchMaintenanceJson(url, apiKey, { fetchImpl })).body;

  const response = await fetchImpl(url, { headers, redirect: "error", signal: AbortSignal.timeout(30_000) });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`Failed to fetch ${url}: ${response.status} ${body.slice(0, 160)}`);
  }
  return JSON.parse(body) as unknown;
}

export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}${path}`;
}

export function readRequiredJsonFile(path: string, label: string): unknown {
  if (!existsSync(path)) {
    throw new Error(`${label} file not found: ${path}`);
  }
  return readJsonFile(path);
}

export function resolveGeneratedAt(options: { generatedAt: string | null }): string {
  if (options.generatedAt === "now") return new Date().toISOString();
  return options.generatedAt ?? new Date().toISOString();
}

export type CoverageAuditReportFormat = "markdown" | "json";

export interface CoverageAuditShellOptions {
  helpText?: string;
  format: CoverageAuditReportFormat;
  reportPath: string | null;
}

export interface CoverageAuditOptionDescriptor<T> {
  flag: string;
  kind: "boolean" | "value";
  missingMessage?: string;
  apply: (options: T, value?: string) => void;
}

export interface CoverageAuditCliDescriptor<T extends CoverageAuditShellOptions> {
  createOptions: () => T;
  options?: readonly CoverageAuditOptionDescriptor<T>[];
  includeGeneratedAt?: boolean;
  generatedAtMissingMessage?: string;
  includeMarkdown?: boolean;
  includeCheck?: boolean;
  usage?: () => string;
  validate?: (options: T) => void;
}

export function parseCoverageAuditCliArgs<T extends CoverageAuditShellOptions>(
  argv: readonly string[],
  descriptor: CoverageAuditCliDescriptor<T>,
): T & { helpText?: string } {
  const options = descriptor.createOptions();
  const flags = new Map((descriptor.options ?? []).map(option => [option.flag.slice(2), option]));
  const definitions: Record<string, { type: "boolean" | "string" }> = {
    json: { type: "boolean" }, report: { type: "string" },
  };
  if (descriptor.includeMarkdown !== false) definitions.markdown = { type: "boolean" };
  if (descriptor.includeCheck) definitions.check = { type: "boolean" };
  if (descriptor.includeGeneratedAt) definitions["generated-at"] = { type: "string" };
  for (const [name, option] of flags) definitions[name] = { type: option.kind === "value" ? "string" : "boolean" };

  try {
    const { values } = parseStrictCliArgs(argv, { options: definitions, conflicts: [["json", "markdown"]] });
    if (values.help) {
      const usage = Object.entries(definitions).map(([name, option]) => `[--${name}${option.type === "string" ? " <value>" : ""}]`).join(" ");
      return { ...options, helpText: descriptor.usage?.() ?? `Usage: ${process.argv[1]} ${usage}` };
    }
    if (values.json) options.format = "json";
    if (values.markdown) options.format = "markdown";
    if (typeof values.report === "string") options.reportPath = values.report;
    if (values.check) Object.assign(options, { check: true });
    if (values["generated-at"]) Object.assign(options, { generatedAt: values["generated-at"] });
    for (const [name, option] of flags) {
      const value = values[name];
      if (value !== undefined) option.apply(options, typeof value === "string" ? value : undefined);
    }
    descriptor.validate?.(options);
    return options;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const missing = message.startsWith("Unknown") ? undefined : message.match(/(?:Option |argument for )['"]--([a-z0-9-]+)/i)?.[1];
    if (missing) {
      const hint = missing === "generated-at" ? descriptor.generatedAtMissingMessage : flags.get(missing)?.missingMessage;
      throw new CliUsageError(hint ?? `--${missing} requires a value`);
    }
    throw new CliUsageError(message);
  }
}

export interface CoverageAuditRunDescriptor<TOptions extends CoverageAuditShellOptions, TAudit> {
  parse: (argv: string[]) => TOptions;
  build: (options: TOptions) => TAudit | Promise<TAudit>;
  renderMarkdown: (audit: TAudit) => string;
  cwd?: string;
  stdout?: Pick<NodeJS.WriteStream, "write">;
  writeMessage?: (target: string) => string;
  resolveReportPath?: (audit: TAudit, options: TOptions) => string | null;
  shouldWriteToStdout?: (options: TOptions, reportPath: string | null) => boolean;
  evaluate?: (audit: TAudit, options: TOptions) => readonly string[];
  checkMessage?: (audit: TAudit, failures: readonly string[]) => string;
}

export async function runCoverageAuditCli<TOptions extends CoverageAuditShellOptions, TAudit>(
  argv: string[],
  descriptor: CoverageAuditRunDescriptor<TOptions, TAudit>,
): Promise<number> {
  const options = descriptor.parse(argv);
  if (options.helpText) {
    (descriptor.stdout ?? process.stdout).write(`${options.helpText}\n`);
    return 0;
  }
  const audit = await descriptor.build(options);
  const output = renderCoverageAuditReport(audit, options.format, descriptor.renderMarkdown);
  const stdout = descriptor.stdout ?? process.stdout;
  const failures = descriptor.evaluate?.(audit, options) ?? [];
  const reportPath = descriptor.resolveReportPath
    ? descriptor.resolveReportPath(audit, options)
    : options.reportPath;
  const shouldWriteToStdout = descriptor.shouldWriteToStdout?.(options, reportPath) ?? !reportPath;
  if (shouldWriteToStdout || !reportPath) {
    stdout.write(output);
  } else {
    const target = writeOutputFile(reportPath, output, descriptor.cwd);
    if (descriptor.writeMessage) stdout.write(`${descriptor.writeMessage(target)}\n`);
    if (descriptor.checkMessage && (options as TOptions & { check?: boolean }).check) {
      stdout.write(`${descriptor.checkMessage(audit, failures)}\n`);
    }
  }
  return failures.length > 0 ? 1 : 0;
}

export interface CandidateReportCliOptions {
  coinIds: string[];
  limit: number;
  all: boolean;
  format: CoverageAuditReportFormat;
  reportPath: string | null;
  stdout: boolean;
  generatedAt: string | null;
}

export function createCandidateReportCliOptions({
  defaultLimit,
  defaultOutputPath,
}: {
  defaultLimit: number;
  defaultOutputPath: string;
}): CandidateReportCliOptions {
  return {
    coinIds: [],
    limit: defaultLimit,
    all: false,
    format: "markdown",
    reportPath: defaultOutputPath,
    stdout: false,
    generatedAt: null,
  };
}

export function parseCandidateReportArgs(argv: readonly string[], defaults: CandidateReportCliOptions) {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      coin: { type: "string", multiple: true }, limit: { type: "string" }, all: { type: "boolean" },
      json: { type: "boolean" }, markdown: { type: "boolean" }, report: { type: "string" },
      stdout: { type: "boolean" }, "generated-at": { type: "string" },
    },
    conflicts: [["json", "markdown"], ["all", "limit"]],
  });
  return {
    ...defaults,
    help: values.help === true,
    coinIds: (values.coin as string[] | undefined) ?? [],
    limit: values.limit ? parseCliInteger(values.limit, { name: "--limit", min: 1 }) : defaults.limit,
    all: values.all === true,
    format: values.json ? "json" as const : "markdown" as const,
    reportPath: typeof values.report === "string" ? values.report : defaults.reportPath,
    stdout: values.stdout === true,
    generatedAt: typeof values["generated-at"] === "string" ? values["generated-at"] : null,
  };
}

export function renderCoverageAuditReport<T>(
  audit: T,
  format: CoverageAuditReportFormat,
  renderMarkdown: (audit: T) => string,
): string {
  return format === "json" ? `${JSON.stringify(audit, null, 2)}\n` : renderMarkdown(audit);
}

export function writeCandidateReportCliOutput({
  options,
  output,
  cwd,
  stdout,
  protectedRoot,
  protectedMessage,
  missingMessage,
  writtenMessage,
}: {
  options: Pick<CandidateReportCliOptions, "stdout" | "reportPath">;
  output: string;
  cwd: string;
  stdout: Pick<NodeJS.WriteStream, "write">;
  protectedRoot: string;
  protectedMessage: string;
  missingMessage: (target: string) => string;
  writtenMessage: (target: string) => string;
}): void {
  if (options.stdout || !options.reportPath) {
    stdout.write(output);
    return;
  }

  const target = writeAdvisoryReport(cwd, options.reportPath, output, {
    protectedRoot,
    message: protectedMessage,
  });
  if (!existsSync(target)) {
    throw new Error(missingMessage(target));
  }
  stdout.write(`${writtenMessage(target)}\n`);
}

export async function loadCoverageAuditSiteDataInputs(
  options: { prod: boolean; apiBase: string | null; apiKeyEnv: string },
  fetchImpl: typeof fetch,
): Promise<{ reportCards: unknown; stablecoins: unknown; mode: "prod" | "api" } | null> {
  if (options.prod) {
    const siteDataHeaders = {
      ...await siteDataSessionHeaders(PROD_REPORT_CARDS_URL),
      Origin: PROD_ORIGIN,
      Referer: `${PROD_ORIGIN}/coverage/`,
    };
    const [reportCards, stablecoins] = await Promise.all([
      fetchJson(PROD_REPORT_CARDS_URL, fetchImpl, undefined, siteDataHeaders),
      fetchJson(PROD_STABLECOINS_URL, fetchImpl, undefined, siteDataHeaders),
    ]);
    return { reportCards, stablecoins, mode: "prod" };
  }

  if (options.apiBase) {
    const apiKey = process.env[options.apiKeyEnv] ?? process.env.PHAROS_API_KEY ?? process.env.SMOKE_API_KEY;
    const [reportCards, stablecoins] = await Promise.all([
      fetchJson(joinUrl(options.apiBase, "/api/report-cards/v9"), fetchImpl, apiKey),
      fetchJson(joinUrl(options.apiBase, "/api/stablecoins"), fetchImpl, apiKey),
    ]);
    return { reportCards, stablecoins, mode: "api" };
  }

  return null;
}

export function buildMarketCapMapFromStablecoins(
  stablecoinsPayload: unknown | undefined,
  { trimId = true }: { trimId?: boolean } = {},
): Map<string, number> | null {
  if (stablecoinsPayload === undefined) return null;

  const map = new Map<string, number>();
  for (const row of extractStablecoinRows(stablecoinsPayload)) {
    const id = stringValue(row.id, { trim: trimId });
    if (!id) continue;
    const supplyUsd = marketCapForStablecoinRow(row);
    if (supplyUsd !== null) map.set(id, supplyUsd);
  }
  return map;
}

export function writeOutputFile(path: string, contents: string, cwd: string = process.cwd()): string {
  return writeFileResolved(path, contents, { cwd });
}

function assertAdvisoryReportPath(
  cwd: string,
  reportPath: string,
  protectedRoot: string,
  message: string,
): string {
  const target = resolve(cwd, reportPath);
  const pathFromProtectedRoot = relative(protectedRoot, target);
  const isProtectedPath =
    pathFromProtectedRoot === "" ||
    (!!pathFromProtectedRoot &&
      !pathFromProtectedRoot.startsWith("..") &&
      !isAbsolute(pathFromProtectedRoot));

  if (isProtectedPath) {
    throw new Error(message);
  }
  return target;
}

function writeAdvisoryReport(
  cwd: string,
  reportPath: string,
  contents: string,
  options: { protectedRoot: string; message: string },
): string {
  const target = assertAdvisoryReportPath(cwd, reportPath, options.protectedRoot, options.message);
  return writeFileResolved(target, contents);
}
