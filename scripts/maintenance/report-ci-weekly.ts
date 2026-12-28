/**
 * Shared CI budget threshold and GitHub issue-hygiene classification helpers.
 *
 * The standalone weekly CI report workflow job was retired; keep only the
 * actively imported constants and issue-hygiene helpers used by
 * `check-test-corpus-budget.ts` and curation hygiene tests.
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { REPO_ROOT } from "../lib/change-contract-common.ts";

/** Per-file budget: a test file slower than this on the nightly run is flagged. */
export const SLOW_TEST_FILE_SECONDS = 10;

const STANDING_TRACKER_LABELS = new Set(["ops:tracker", "ci:weekly-report", "ci:nightly-red", "ci:weekly-red"]);
const CALENDAR_DEFER_WINDOW_MS = 7 * 86_400_000;
const TRACKED_ISSUE_LABELS = [
  "ops:followup",
  "ops:calendar",
  "ops:upstream-wait",
  "ops:decision",
  "bug",
] as const;

export type TrackedIssueLabel = (typeof TRACKED_ISSUE_LABELS)[number];

export interface WindowOpenedIssue {
  number: number;
  createdAt: string;
  labels: string[];
}

export interface WindowClosedIssue {
  number: number;
  closedAt: string;
  labels: string[];
}

export interface OpenIssueSnapshot {
  number: number;
  title: string;
  labels: string[];
  due?: string | null;
}

export interface IssueHygieneInput {
  version: 1;
  openedInWindow: WindowOpenedIssue[];
  closedInWindow: WindowClosedIssue[];
  openNow: OpenIssueSnapshot[];
}

export interface IssueHygieneSummary {
  opened: number;
  closed: number;
  net: number;
  openTotal: number;
  standingTrackers: number;
  calendarOpen: number;
  upstreamWaitOpen: number;
  actionableOpen: number;
  byLabel: Record<TrackedIssueLabel, number>;
}

// Older snapshots predate ops:tracker. Read the producers' literal titles only
// for that transition, keeping each workflow authoritative for its own title.
function legacyTrackerTitles(): Set<string> {
  const dir = resolve(REPO_ROOT, ".github/workflows");
  const titles = new Set<string>();
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".yml"))) {
    const source = readFileSync(resolve(dir, file), "utf8");
    const title = /gh issue create --title (["'])([^"'$\n]+)\1/.exec(source)?.[2];
    if (title && (source.includes("issue list") || source.includes(".title =="))) titles.add(title);
    for (const match of source.matchAll(/uses:\s*[^\n]*upsert-incident-issue[\s\S]*?\btitle:\s*["']?([^"'\n]+)["']?/g)) {
      if (match[1]?.trim()) titles.add(match[1].trim());
    }
  }
  return titles;
}

function parseIssueNumber(raw: unknown, label: string): number {
  if (!Number.isInteger(raw) || (raw as number) <= 0) throw new Error(`${label}.number must be a positive integer`);
  return raw as number;
}

function parseIssueTimestamp(raw: unknown, label: string): string {
  if (typeof raw !== "string" || !Number.isFinite(Date.parse(raw))) throw new Error(`${label} must be an ISO timestamp`);
  return raw;
}

function parseIssueLabels(raw: unknown, label: string): string[] {
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
    throw new Error(`${label}.labels must be a string array`);
  }
  return raw as string[];
}

function parseIssueDueDate(raw: unknown, label: string): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    throw new Error(`${label}.due must be YYYY-MM-DD or null`);
  }
  const ms = Date.parse(`${raw}T00:00:00Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== raw) {
    // Treat an impossible calendar date in an issue body as undated so one typo
    // leaves that issue actionable without discarding the whole hygiene snapshot.
    return null;
  }
  return raw;
}

export function parseIssueHygiene(payload: unknown): IssueHygieneInput {
  const record = payload as {
    version?: unknown;
    openedInWindow?: unknown;
    closedInWindow?: unknown;
    openNow?: unknown;
  } | null;
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new Error("issues input must be a JSON object");
  }
  if (record.version !== 1) throw new Error("issues input must declare version 1");
  if (!Array.isArray(record.openedInWindow)) throw new Error("issues input must declare an openedInWindow array");
  if (!Array.isArray(record.closedInWindow)) throw new Error("issues input must declare a closedInWindow array");
  if (!Array.isArray(record.openNow)) throw new Error("issues input must declare an openNow array");

  const openedInWindow = record.openedInWindow.map((entry, index) => {
    const item = entry as Partial<WindowOpenedIssue> | null;
    const loc = `openedInWindow[${index}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`${loc} must be an object`);
    return {
      number: parseIssueNumber(item.number, loc),
      createdAt: parseIssueTimestamp(item.createdAt, `${loc}.createdAt`),
      labels: parseIssueLabels(item.labels, loc),
    };
  });
  const closedInWindow = record.closedInWindow.map((entry, index) => {
    const item = entry as Partial<WindowClosedIssue> | null;
    const loc = `closedInWindow[${index}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`${loc} must be an object`);
    return {
      number: parseIssueNumber(item.number, loc),
      closedAt: parseIssueTimestamp(item.closedAt, `${loc}.closedAt`),
      labels: parseIssueLabels(item.labels, loc),
    };
  });
  const openNow = record.openNow.map((entry, index) => {
    const item = entry as Partial<OpenIssueSnapshot> | null;
    const loc = `openNow[${index}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`${loc} must be an object`);
    if (typeof item.title !== "string") throw new Error(`${loc}.title must be a string`);
    const due = parseIssueDueDate(item.due, loc);
    return {
      number: parseIssueNumber(item.number, loc),
      title: item.title,
      labels: parseIssueLabels(item.labels, loc),
      ...(due !== undefined ? { due } : {}),
    };
  });
  return { version: 1, openedInWindow, closedInWindow, openNow };
}

function dedupeByNumber<T extends { number: number }>(items: readonly T[]): T[] {
  const seen = new Set<number>();
  const unique: T[] = [];
  for (const item of items) {
    if (seen.has(item.number)) continue;
    seen.add(item.number);
    unique.push(item);
  }
  return unique;
}

function isStandingTracker(issue: OpenIssueSnapshot, legacy: Set<string>): boolean {
  return (
    issue.labels.some((label) => STANDING_TRACKER_LABELS.has(label)) ||
    legacy.has(issue.title.trim())
  );
}

export function summarizeIssueHygiene(
  data: IssueHygieneInput,
  since: string,
  until: string,
): IssueHygieneSummary {
  const sinceMs = Date.parse(since);
  const untilMs = Date.parse(until);
  if (!Number.isFinite(sinceMs) || !Number.isFinite(untilMs) || untilMs < sinceMs) {
    throw new Error("issue hygiene window must have valid ascending since/until timestamps");
  }
  const inWindow = (timestamp: string): boolean => {
    const ms = Date.parse(timestamp);
    return Number.isFinite(ms) && ms >= sinceMs && ms <= untilMs;
  };
  const opened = dedupeByNumber(data.openedInWindow).filter((issue) => inWindow(issue.createdAt)).length;
  const closed = dedupeByNumber(data.closedInWindow).filter((issue) => inWindow(issue.closedAt)).length;
  const openIssues = dedupeByNumber(data.openNow);
  const legacy = legacyTrackerTitles();
  let standingTrackers = 0;
  let calendarOpen = 0;
  let upstreamWaitOpen = 0;
  const byLabel: Record<TrackedIssueLabel, number> = {
    "ops:followup": 0,
    "ops:calendar": 0,
    "ops:upstream-wait": 0,
    "ops:decision": 0,
    bug: 0,
  };
  for (const issue of openIssues) {
    const labels = new Set(issue.labels);
    for (const label of TRACKED_ISSUE_LABELS) {
      if (labels.has(label)) byLabel[label] += 1;
    }
    const dueMs = issue.due ? Date.parse(`${issue.due}T00:00:00Z`) : Number.NaN;
    const isDeferredCalendar = labels.has("ops:calendar") && Number.isFinite(dueMs) && dueMs > untilMs + CALENDAR_DEFER_WINDOW_MS;
    if (isStandingTracker(issue, legacy)) {
      standingTrackers += 1;
    } else if (isDeferredCalendar) {
      calendarOpen += 1;
    } else if (labels.has("ops:upstream-wait")) {
      upstreamWaitOpen += 1;
    }
  }
  const openTotal = openIssues.length;
  return {
    opened,
    closed,
    net: opened - closed,
    openTotal,
    standingTrackers,
    calendarOpen,
    upstreamWaitOpen,
    actionableOpen: openTotal - standingTrackers - calendarOpen - upstreamWaitOpen,
    byLabel,
  };
}
