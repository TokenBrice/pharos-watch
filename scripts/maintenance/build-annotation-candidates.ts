#!/usr/bin/env tsx
/**
 * Builds candidate rows for the chart-annotation editorial queue.
 *
 * Reads four signals (depeg tape, blacklist surge tape, recent launches,
 * recent pre-launch milestones) and writes them to
 * `agents/annotation-candidates.{md,json}`. The files live under the gitignored
 * `agents/` scratch folder and feeds the `annotations-refresh` skill.
 *
 * Promotion to `shared/data/annotations/coins/<stablecoin-id>.json` is always
 * editorial — this producer never writes there.
 *
 * Failure mode: source-by-source. If the worker endpoint is unreachable —
 * or `PHAROS_API_KEY` is unset, which is the same thing from the queue's
 * point of view — the producer emits a note for that source and keeps
 * going so the repo-local sources still surface; the snapshot's `collection`
 * block then reports `degraded` with every unresolved window. Invalid replay or
 * ledger input, or a filesystem failure, exits non-zero. --replay merges
 * retained snapshots offline; only reviewer decisions in the tracked
 * `shared/data/annotations/review-ledger.json` close individual event IDs.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { loadPerCoinStablecoinEntries } from "../lib/stablecoin-catalog-sources";
import {
  DEFAULT_MAINTENANCE_API_BASE_URL,
  buildMaintenanceApiRequest,
} from "../lib/maintenance-api";
import { assertCliUsage, parseStrictCliArgs, requireCliString, runDirectCli } from "../lib/cli-args.mjs";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import {
  OPEN_REVIEW_LEDGER_STATUSES,
  REVIEW_LEDGER_SCHEMA_VERSION,
  ReviewLedgerEntrySchema,
  ReviewLedgerSchema,
  parseReviewLedger,
  serializeReviewLedger,
  type ReviewLedger,
} from "@shared/types/review-ledgers";

const ROOT = process.cwd();
const API_BASE_URL = process.env.PHAROS_API_BASE?.trim() || DEFAULT_MAINTENANCE_API_BASE_URL;

// Overlap covers a missed weekly collection; retained snapshots cover review cadence.
const DEFAULT_LOOKBACK_DAYS = 14;
const LAUNCH_LOOKBACK_DAYS = 30;
const FETCH_TIMEOUT_MS = 6000;
const SOURCE_TIMEOUT_MS = 30_000;
const MAX_TAPE_PAGES = 25;
const TAPE_SOURCES = ["depeg", "freeze"] as const;
const DEFAULT_REVIEW_LEDGER_PATH = "shared/data/annotations/review-ledger.json";
const QUEUE_ID_RE = /^(?:tape|freeze-wave|launch|notice|compliance|legacy):\S+$/;
const OPEN_STATUSES: ReadonlySet<string> = new Set(OPEN_REVIEW_LEDGER_STATUSES);
const CURATED_COVERAGE_WINDOW_DAYS = 7;

const LAST_SWEPT_RE = /<!--\s*last_swept_at:\s*(\d{4}-\d{2}-\d{2})\s*-->/;

const FreezeWaveEventFactSchema = z.object({
  id: z.string().min(1),
  severity: z.enum(["high", "med", "low"]),
  amountUsd: z.number().finite().positive().nullable(),
  destroyed: z.boolean(),
  chain: z.string().min(1).nullable(),
  // Snapshot generation that read this fact. Kept on merge, because a merged snapshot is newer than its facts.
  observedAt: z.string().datetime().optional(),
});
type FreezeWaveEventFact = z.infer<typeof FreezeWaveEventFactSchema>;

const CandidateSchema = z.object({
  id: z.string().min(1).optional(),
  coinId: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  kind: z.string().min(1),
  description: z.string(),
  source: z.string(),
  severity: z.string().optional(),
  queueRow: z.string().optional(),
  observedAt: z.string().datetime().optional(),
  sourceIds: z.array(z.string().min(1)).optional(),
  sourceEvents: z.array(FreezeWaveEventFactSchema).optional(),
});
export type Candidate = z.infer<typeof CandidateSchema>;

export async function fetchTapeJson(url: string, headers: Record<string, string>, timeoutMs = FETCH_TIMEOUT_MS): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal, headers });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

const TapePageSchema = z.object({
  events: z.array(z.object({
    id: z.string().min(1),
    type: z.string(),
    severity: z.string(),
    ts: z.number().finite(),
    coinId: z.string().nullable(),
    title: z.string(),
    summary: z.string(),
    payload: z.record(z.string(), z.unknown()).optional(),
    sourceUrl: z.string().nullable(),
  })),
  nextCursor: z.string().min(1).nullable(),
});
type TapeEventLite = z.infer<typeof TapePageSchema>["events"][number];

export interface TapeCollection {
  events: TapeEventLite[];
  complete: boolean;
  pages: number;
  note?: string;
}

export async function fetchTapeEvents(
  classFilter: string,
  sinceMs: number,
  untilMs: number,
  { apiKey = process.env.PHAROS_API_KEY, maxPages = MAX_TAPE_PAGES, timeoutMs = SOURCE_TIMEOUT_MS } = {},
): Promise<TapeCollection> {
  // A missing or malformed credential is a source failure like any other, not
  // a reason to abandon the repo-local sources. buildMaintenanceApiRequest
  // throws on an empty key, and it sits outside the fetch guard below, so
  // without this catch the whole producer exits non-zero and the launch and
  // milestone rows are lost with it.
  let request: { url: string; headers: Record<string, string> };
  try {
    request = buildMaintenanceApiRequest(API_PATHS.events(), apiKey, API_BASE_URL);
  } catch {
    return { events: [], complete: false, pages: 0, note: "PHAROS_API_KEY is not set" };
  }
  const url = new URL(request.url);
  url.searchParams.set("class", classFilter);
  url.searchParams.set("severityFloor", "warning");
  url.searchParams.set("since", String(sinceMs));
  url.searchParams.set("until", String(untilMs));
  url.searchParams.set("limit", "200");

  const events: TapeEventLite[] = [];
  const cursors = new Set<string>();
  const deadline = Date.now() + timeoutMs;
  let pages = 0;
  try {
    while (pages < maxPages) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("source deadline reached");
      const page = TapePageSchema.parse(await fetchTapeJson(url.toString(), request.headers, Math.min(FETCH_TIMEOUT_MS, remaining)));
      pages += 1;
      events.push(...page.events);
      if (page.nextCursor === null) return { events, complete: true, pages };
      if (cursors.has(page.nextCursor)) throw new Error("repeated cursor");
      cursors.add(page.nextCursor);
      url.searchParams.set("cursor", page.nextCursor);
    }
    throw new Error(`page limit reached (${maxPages})`);
  } catch (error) {
    return { events, complete: false, pages, note: error instanceof Error ? error.message : String(error) };
  }
}

function toIsoDate(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function mapDepegCandidate(event: TapeEventLite): Candidate | null {
  if (!event.coinId) return null;
  const severity =
    event.severity === "critical"
      ? "high"
      : event.severity === "severe"
        ? "high"
        : event.severity === "warning"
          ? "med"
          : "low";
  return {
    id: `tape:${event.id}`,
    coinId: event.coinId,
    date: toIsoDate(event.ts),
    kind: "depeg",
    description: event.title || event.summary || "depeg event",
    source: "depeg tape (/api/events)",
    severity,
  };
}

export function buildCoinIdResolver(coins: readonly StablecoinMeta[]): (symbolOrName: unknown) => string | null {
  const byLabel = new Map<string, string | null>();
  const add = (label: string, coinId: string) => {
    const key = label.trim().toLowerCase();
    if (!key) return;
    if (!byLabel.has(key)) {
      byLabel.set(key, coinId);
      return;
    }
    const existing = byLabel.get(key);
    if (existing !== coinId) byLabel.set(key, null);
  };
  for (const coin of coins) {
    add(coin.id, coin.id);
    add(coin.symbol, coin.id);
    add(coin.name, coin.id);
  }
  return (symbolOrName: unknown) => {
    if (typeof symbolOrName !== "string") return null;
    return byLabel.get(symbolOrName.trim().toLowerCase()) ?? null;
  };
}

function mapTapeSeverity(severity: string): "high" | "med" | "low" {
  return severity === "critical" || severity === "severe"
    ? "high"
    : severity === "warning"
      ? "med"
      : "low";
}

const CANDIDATE_SEVERITY_RANK: Record<string, number> = { high: 3, med: 2, low: 1 };

function formatWaveUsd(value: number): string {
  const scales = [
    { threshold: 1_000_000_000, suffix: "B" },
    { threshold: 1_000_000, suffix: "M" },
    { threshold: 1_000, suffix: "K" },
  ] as const;
  const scale = scales.find((candidate) => value >= candidate.threshold);
  if (!scale) return `$${Math.round(value).toLocaleString("en-US")}`;
  const scaled = value / scale.threshold;
  const precision = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
  return `$${scaled.toFixed(precision).replace(/\.0+$|(?<=\.[0-9])0+$/, "")}${scale.suffix}`;
}

function pickHigherSeverity(a: string | undefined, b: string | undefined): "high" | "med" | "low" {
  const rankA = a ? (CANDIDATE_SEVERITY_RANK[a] ?? 1) : 1;
  const rankB = b ? (CANDIDATE_SEVERITY_RANK[b] ?? 1) : 1;
  const best = Math.max(rankA, rankB);
  return best >= 3 ? "high" : best >= 2 ? "med" : "low";
}

function summarizeFreezeWave(
  rawSourceIds: readonly string[],
  eventsById: ReadonlyMap<string, FreezeWaveEventFact>,
  fallbackSeverity?: string,
): { description: string; severity: "high" | "med" | "low"; sourceIds: string[]; sourceEvents: FreezeWaveEventFact[] } {
  const sourceIds = [...new Set(rawSourceIds)].sort();
  let maxSeverity: "high" | "med" | "low" = "low";
  let totalUsd = 0;
  let pricedCount = 0;
  let destroyedCount = 0;
  let hasMissingEventFacts = false;
  const chainSet = new Set<string>();
  const sourceEvents: FreezeWaveEventFact[] = [];

  for (const sourceId of sourceIds) {
    const fact = eventsById.get(sourceId);
    if (!fact) {
      hasMissingEventFacts = true;
      continue;
    }
    sourceEvents.push(fact);
    maxSeverity = pickHigherSeverity(maxSeverity, fact.severity);
    if (fact.destroyed) destroyedCount += 1;
    if (fact.amountUsd != null && Number.isFinite(fact.amountUsd) && fact.amountUsd > 0) {
      totalUsd += fact.amountUsd;
      pricedCount += 1;
    }
    if (fact.chain) chainSet.add(fact.chain);
  }
  if (hasMissingEventFacts && fallbackSeverity) {
    maxSeverity = pickHigherSeverity(maxSeverity, fallbackSeverity);
  }

  const chains = [...chainSet].sort();
  const count = sourceIds.length;
  const countLabel = `${count} freeze ${count === 1 ? "event" : "events"}${
    destroyedCount > 0 ? ` (${destroyedCount} destroyed)` : ""
  }`;
  // Withhold USD total whenever per-event amount data is incomplete across constituents.
  const usdLabel = !hasMissingEventFacts && count > 0 && pricedCount === count
    ? `${formatWaveUsd(totalUsd)} total`
    : "amount unavailable";
  const chainLabel = chains.length === 0
    ? null
    : chains.length <= 3
      ? chains.join(", ")
      : `${chains.slice(0, 3).join(", ")} +${chains.length - 3}`;

  return {
    description: [countLabel, usdLabel, chainLabel].filter(Boolean).join(" · "),
    severity: maxSeverity,
    sourceIds,
    sourceEvents,
  };
}

/**
 * Collapses same-day per-coin freeze/blacklist tape events into one compact daily
 * wave row per `(date, coinId)`, preserving every constituent `tape:<id>` and
 * per-event facts under a deterministic `freeze-wave:<coinId>:<date>` identity.
 */
export function aggregateFreezeWaveCandidates(
  events: readonly TapeEventLite[],
  resolveCoinId: (symbolOrName: unknown) => string | null,
): Candidate[] {
  const groups = new Map<string, { date: string; coinId: string; events: TapeEventLite[] }>();
  for (const event of events) {
    const coinId = event.coinId ?? resolveCoinId(event.payload?.stablecoin);
    if (!coinId) continue;
    const date = toIsoDate(event.ts);
    const key = `${date}|${coinId}`;
    const group = groups.get(key);
    if (group) group.events.push(event);
    else groups.set(key, { date, coinId, events: [event] });
  }

  const waves: Candidate[] = [];
  for (const { date, coinId, events: groupEvents } of groups.values()) {
    const sorted = [...groupEvents].sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
    const eventsById = new Map<string, FreezeWaveEventFact>();
    for (const event of sorted) {
      const sourceId = `tape:${event.id}`;
      const amount = event.payload?.amountUsdAtEvent;
      const amountUsd = typeof amount === "number" && Number.isFinite(amount) && amount > 0 ? amount : null;
      const chain = typeof event.payload?.chainName === "string" && event.payload.chainName.trim()
        ? event.payload.chainName.trim()
        : typeof event.payload?.chainId === "string" && event.payload.chainId.trim()
          ? event.payload.chainId.trim()
          : null;
      eventsById.set(sourceId, {
        id: sourceId,
        severity: mapTapeSeverity(event.severity),
        amountUsd,
        destroyed: event.type === "freeze.destroyed",
        chain,
      });
    }
    const summary = summarizeFreezeWave([...eventsById.keys()], eventsById);
    waves.push({
      id: `freeze-wave:${coinId}:${date}`,
      coinId,
      date,
      kind: "blacklist-surge",
      description: summary.description,
      source: "freeze tape (/api/events)",
      severity: summary.severity,
      sourceIds: summary.sourceIds,
      sourceEvents: summary.sourceEvents,
    });
  }

  return waves.sort((a, b) => a.date.localeCompare(b.date) || a.coinId.localeCompare(b.coinId));
}

interface CuratedAnnotationRow {
  date: string;
  kind: string;
  href?: string;
}

function loadCuratedAnnotationsForCoin(root: string, coinId: string): CuratedAnnotationRow[] {
  const path = join(root, "shared/data/annotations/coins", `${coinId}.json`);
  if (!existsSync(path)) return [];
  const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const record = row as Record<string, unknown>;
    if (typeof record.date !== "string" || typeof record.kind !== "string") return [];
    return [{
      date: record.date.slice(0, 10),
      kind: record.kind,
      ...(typeof record.href === "string" ? { href: record.href } : {}),
    }];
  });
}

function isCoveredByCuratedAnnotation(
  curated: readonly CuratedAnnotationRow[],
  date: string,
  kind: string,
  sourceUrls: ReadonlySet<string>,
): boolean {
  const targetMs = Date.parse(`${date}T00:00:00Z`);
  return curated.some((row) => {
    if (row.href && sourceUrls.has(row.href)) return true;
    if (row.kind !== kind) return false;
    const rowMs = Date.parse(`${row.date}T00:00:00Z`);
    return Number.isFinite(targetMs) && Number.isFinite(rowMs)
      && Math.abs(targetMs - rowMs) <= CURATED_COVERAGE_WINDOW_DAYS * 86_400_000;
  });
}

function isClosedInLedger(ledger: ReviewLedger | undefined, id: string): boolean {
  const entry = ledger?.entries[id];
  return Boolean(entry && !OPEN_STATUSES.has(entry.status));
}

function classifyNoticeKind(notice: NonNullable<StablecoinMeta["notices"]>[number]): string {
  if (notice.kind === "depeg") return "depeg";
  const text = `${notice.title} ${notice.message}`;
  if (/\b(?:sanction|ofac|regulat|mica|genius|sec|nydfs|licens|prohibit|enforc)\w*\b/i.test(text)) return "regulatory";
  if (/\b(?:exploit|hack|drain|attack|compromis|bad\s+debt)\w*\b/i.test(text)) return "exploit";
  if (/\b(?:freeze|blacklist|blocklist)\w*\b/i.test(text)) return "blacklist-surge";
  return "governance";
}

const ACTIONABLE_GENIUS_AUTH = new Set(["ppsi-approved", "state-qualified", "official-application-pending"]);
const ACTIONABLE_GENIUS_ENFORCEMENT = new Set(["warning-or-notice", "prohibited-or-revoked"]);
const ACTIONABLE_GENIUS_DASP = new Set(["restricted", "foreign-lawful-order-condition-active"]);

/**
 * Local registry/sidecar collector for live active `notices[]` (with dates and
 * primary sources) and reviewed compliance transitions (MiCA / GENIUS), skipping
 * items already represented in curated annotations or closed in the review ledger.
 */
export function collectLocalRegistryCandidates(
  coins: readonly StablecoinMeta[],
  untilMs: number,
  root = ROOT,
  ledger?: ReviewLedger,
): Candidate[] {
  const cutoffMs = untilMs - LAUNCH_LOOKBACK_DAYS * 86_400_000;
  const curatedCache = new Map<string, CuratedAnnotationRow[]>();
  const getCurated = (coinId: string): CuratedAnnotationRow[] => {
    let cached = curatedCache.get(coinId);
    if (!cached) {
      cached = loadCuratedAnnotationsForCoin(root, coinId);
      curatedCache.set(coinId, cached);
    }
    return cached;
  };
  const candidates: Candidate[] = [];

  for (const coin of coins) {
    if ((coin.status ?? "active") !== "active") continue;
    const curated = getCurated(coin.id);

    for (const notice of coin.notices ?? []) {
      const sources = notice.sources ?? [];
      const rawDate = notice.asOf ?? notice.deadline;
      if (!rawDate || sources.length === 0) continue;
      const date = rawDate.slice(0, 10);
      const ts = Date.parse(`${date}T00:00:00Z`);
      if (Number.isNaN(ts)) continue;
      const inWindow = notice.asOf
        ? ts >= cutoffMs && ts <= untilMs
        : ts >= cutoffMs;
      if (!inWindow) continue;
      const kind = classifyNoticeKind(notice);
      const urls = new Set(sources.map((src) => src.url));
      const hash = createHash("sha256")
        .update(JSON.stringify([coin.id, notice.title, date]))
        .digest("hex")
        .slice(0, 12);
      const id = `notice:${coin.id}:${date}:${hash}`;
      if (isClosedInLedger(ledger, id) || isCoveredByCuratedAnnotation(curated, date, kind, urls)) continue;
      candidates.push({
        id,
        coinId: coin.id,
        date,
        kind,
        description: `${notice.title}${notice.kind ? ` [${notice.kind}]` : ""}`,
        source: `notice (${sources[0]!.url})`,
        severity: notice.type === "danger" ? "high" : notice.type === "warning" ? "med" : "low",
      });
    }

    const mica = coin.mica;
    if (mica && mica.status !== "out-of-scope" && mica.reviewedAt) {
      const date = mica.reviewedAt.slice(0, 10);
      const ts = Date.parse(`${date}T00:00:00Z`);
      if (!Number.isNaN(ts) && ts >= cutoffMs && ts <= untilMs) {
        const id = `compliance:${coin.id}:mica:${mica.status}:${date}`;
        const urls = new Set((mica.references ?? []).map((ref) => ref.url));
        if (!isClosedInLedger(ledger, id) && !isCoveredByCuratedAnnotation(curated, date, "regulatory", urls)) {
          candidates.push({
            id,
            coinId: coin.id,
            date,
            kind: "regulatory",
            description: `MiCA status: ${mica.status}${mica.authorizedEntity ? ` (${mica.authorizedEntity})` : ""}${
              mica.competentAuthority ? ` via ${mica.competentAuthority}` : ""
            }`,
            source: mica.references?.[0]?.url ? `compliance sidecar (${mica.references[0].url})` : "compliance sidecar (mica)",
            severity: mica.status === "non-compliant" ? "high" : mica.status === "authorized" ? "med" : "low",
          });
        }
      }
    }

    const genius = coin.genius;
    if (genius && genius.reviewedAt) {
      const date = genius.reviewedAt.slice(0, 10);
      const ts = Date.parse(`${date}T00:00:00Z`);
      if (!Number.isNaN(ts) && ts >= cutoffMs && ts <= untilMs) {
        const urls = new Set((genius.references ?? []).map((ref) => ref.url));
        const source = genius.references?.[0]?.url
          ? `compliance sidecar (${genius.references[0].url})`
          : "compliance sidecar (genius)";
        if (ACTIONABLE_GENIUS_AUTH.has(genius.authorizationStatus)) {
          const id = `compliance:${coin.id}:genius-auth:${genius.authorizationStatus}:${date}`;
          if (!isClosedInLedger(ledger, id) && !isCoveredByCuratedAnnotation(curated, date, "regulatory", urls)) {
            candidates.push({
              id,
              coinId: coin.id,
              date,
              kind: "regulatory",
              description: `GENIUS status: ${genius.authorizationStatus}${
                genius.licensingRegulator ? ` (${genius.licensingRegulator})` : ""
              }`,
              source,
              severity: genius.authorizationStatus === "official-application-pending" ? "low" : "med",
            });
          }
        }
        const enforcementSlug = genius.enforcementStatus && ACTIONABLE_GENIUS_ENFORCEMENT.has(genius.enforcementStatus)
          ? genius.enforcementStatus
          : genius.daspOfferSaleStatus && ACTIONABLE_GENIUS_DASP.has(genius.daspOfferSaleStatus)
            ? genius.daspOfferSaleStatus
            : null;
        if (enforcementSlug) {
          const id = `compliance:${coin.id}:genius-enforcement:${enforcementSlug}:${date}`;
          if (!isClosedInLedger(ledger, id) && !isCoveredByCuratedAnnotation(curated, date, "regulatory", urls)) {
            candidates.push({
              id,
              coinId: coin.id,
              date,
              kind: "regulatory",
              description: `GENIUS enforcement/restriction: ${enforcementSlug}`,
              source,
              severity: enforcementSlug === "prohibited-or-revoked" ? "high" : "med",
            });
          }
        }
      }
    }
  }

  return candidates;
}

function findRecentLaunches(coins: readonly StablecoinMeta[], untilMs: number): Candidate[] {
  const cutoffMs = untilMs - LAUNCH_LOOKBACK_DAYS * 86_400_000;
  const candidates: Candidate[] = [];
  for (const coin of coins) {
    const status = coin.status ?? "active";
    if (status !== "active") continue;
    const launchDate = coin.launchDate;
    if (typeof launchDate !== "string" || launchDate.length < 10) continue;
    const ts = Date.parse(`${launchDate.slice(0, 10)}T00:00:00Z`);
    if (Number.isNaN(ts) || ts < cutoffMs || ts > untilMs) continue;
    candidates.push({
      id: `launch:${coin.id}:${launchDate.slice(0, 10)}`,
      coinId: coin.id,
      date: launchDate.slice(0, 10),
      kind: "launch",
      description: `mainnet live ${launchDate.slice(0, 10)} per launchDate`,
      source: "registry launchDate",
      severity: "med",
    });
  }
  return candidates;
}

function findRecentMilestones(coins: readonly StablecoinMeta[], untilMs: number): Candidate[] {
  const cutoffMs = untilMs - LAUNCH_LOOKBACK_DAYS * 86_400_000;
  const launchKeywords = /\b(mainnet|launch|live|public|production|go[- ]?live)\b/i;
  const candidates: Candidate[] = [];
  for (const coin of coins) {
    if ((coin.status ?? "active") !== "pre-launch") continue;
    const milestones = coin.milestones ?? [];
    for (const m of milestones) {
      if (typeof m.date !== "string" || m.date.length < 10) continue;
      const ts = Date.parse(`${m.date.slice(0, 10)}T00:00:00Z`);
      if (Number.isNaN(ts) || ts < cutoffMs || ts > untilMs) continue;
      if (!launchKeywords.test(m.title) && m.type !== "milestone") continue;
      candidates.push({
        coinId: coin.id,
        date: m.date.slice(0, 10),
        kind: "launch",
        description: `${m.title} (milestone: ${m.type})`,
        source: m.sourceUrl ? `milestone (${m.sourceUrl})` : "pre-launch milestone",
        severity: "med",
      });
    }
  }
  return candidates;
}

export function candidateId(c: Candidate): string {
  return c.id ?? `legacy:${createHash("sha256")
    .update(JSON.stringify([c.date, c.coinId, c.kind, c.description, c.source]))
    .digest("hex").slice(0, 24)}`;
}

export function readQueueCandidates(existingBody: string): Candidate[] {
  const candidates: Candidate[] = [];
  let currentDate: string | null = null;
  for (const line of existingBody.split("\n")) {
    const header = line.match(/^##\s+(\d{4}-\d{2}-\d{2})\s*$/);
    if (header) {
      currentDate = header[1];
      continue;
    }
    if (currentDate == null) continue;
    if (!line.startsWith("- ") || !line.includes(" | ")) continue;
    const fields = line.slice(2).split(" | ").map((field) => field.trim());
    const date = /^\d{4}-\d{2}-\d{2}$/.test(fields[0]) ? fields.shift()! : currentDate;
    const [coinId, kind, description] = fields;
    if (!coinId || !kind || !description) throw new Error(`Unrecognized queue row: ${line}`);
    const value = (label: string) => fields.find((field) => field.startsWith(`${label}: `))?.slice(label.length + 2);
    candidates.push({
      date, coinId, kind, description,
      source: value("source") ?? "legacy queue",
      severity: value("severity"),
      id: value("id"),
      // Keep legacy/editorial annotations verbatim while giving the row an identity.
      queueRow: line.replace(/ \| id: [^|]+/, "").replace(/ \| review: (?:defer|deferred|watched)\b[^\n]*/, "").trimEnd(),
    });
  }
  return candidates;
}


function renderRow(c: Candidate): string {
  const sevTag = c.severity ? ` | severity: ${c.severity}` : "";
  const clean = (value: string) => value.replace(/[\r\n|]/g, " ");
  const row = c.queueRow ?? `- ${c.date} | ${c.coinId} | ${c.kind} | ${clean(c.description)} | source: ${clean(c.source)}${sevTag}`;
  return `${row} | id: ${candidateId(c)}`;
}

export function renderAppendBlock(date: string, candidates: Candidate[], notes: string[]): string {
  const lines: string[] = [];
  let currentDate: string | null = null;
  const startDate = (sectionDate: string) => {
    if (currentDate === sectionDate) return;
    if (lines.length > 0 && lines[lines.length - 1] !== "") lines.push("");
    lines.push(`## ${sectionDate}`);
    currentDate = sectionDate;
  };

  if (notes.length > 0 || candidates.length === 0) {
    startDate(date);
    for (const note of notes) {
      lines.push(`<!-- ${note} -->`);
    }
    if (candidates.length === 0) {
      lines.push(`<!-- producer found no new candidates this run -->`);
    }
  }

  for (const c of candidates) {
    startDate(c.date);
    lines.push(renderRow(c));
  }
  lines.push("");
  return lines.join("\n");
}

function stripFooter(body: string): string {
  return body.replace(/\n*<!--\s*last_swept_at:[^>]*-->\s*$/m, "");
}

export function buildFile(existingBody: string, appendBlock: string): string {
  const reviewFooter = LAST_SWEPT_RE.exec(existingBody)?.[0] ?? "";
  const trimmed = stripFooter(existingBody.trimEnd());
  const header =
    trimmed === ""
      ? "# Annotation candidates\n\nReview queue feeding the `annotations-refresh` skill. Each identified row is a machine-found event — record it as promoted, dismissed, deferred, or watched in `shared/data/annotations/review-ledger.json` with `--record-decision`. Generation never records review decisions.\n"
      : "";
  const sections = [header, trimmed, appendBlock, reviewFooter].filter(Boolean);
  return (
    sections
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trimEnd() + "\n"
  );
}

const SourceCoverageSchema = z.object({
  source: z.string(),
  since: z.string().datetime(),
  until: z.string().datetime(),
  complete: z.boolean(),
  pages: z.number().int().nonnegative(),
  note: z.string().optional(),
});
type SourceCoverage = z.infer<typeof SourceCoverageSchema>;
const CollectionSchema = z.object({
  status: z.enum(["complete", "degraded"]),
  unresolvedGaps: z.array(SourceCoverageSchema),
  missingSources: z.array(z.string()),
});
export type AnnotationCollection = z.infer<typeof CollectionSchema>;
export const AnnotationSnapshotSchema = z.object({
  version: z.literal(1),
  generatedAt: z.string().datetime(),
  coverage: z.array(SourceCoverageSchema),
  // Derived on every write; snapshots retained before it existed omit it.
  collection: CollectionSchema.optional(),
  candidates: z.array(CandidateSchema),
});
export type AnnotationSnapshot = z.infer<typeof AnnotationSnapshotSchema>;

/**
 * An incomplete window stays unresolved until a complete window of the same
 * source spans it. A tape source with no recorded window is missing, never
 * an empty clean collection.
 */
export function summarizeCollection(coverage: readonly SourceCoverage[]): AnnotationCollection {
  const spans = (outer: SourceCoverage, inner: SourceCoverage) =>
    Date.parse(outer.since) <= Date.parse(inner.since) && Date.parse(outer.until) >= Date.parse(inner.until);
  const unresolvedGaps = coverage.filter((gap) => !gap.complete
    && !coverage.some((entry) => entry.complete && entry.source === gap.source && spans(entry, gap)));
  const missingSources = TAPE_SOURCES.filter((source) => !coverage.some((entry) => entry.source === source));
  return {
    status: unresolvedGaps.length === 0 && missingSources.length === 0 ? "complete" : "degraded",
    unresolvedGaps,
    missingSources,
  };
}

interface FreezeWaveMerge {
  base: Candidate;
  sourceIds: Set<string>;
  eventsById: Map<string, FreezeWaveEventFact>;
  /** Highest severity among observations that lacked a fact for one of their events. */
  fallbackSeverity?: string;
}

/** The newest observation wins whole; equal generations break ties on content, so input order never matters. */
function supersedes(next: Candidate | FreezeWaveEventFact, prior: Candidate | FreezeWaveEventFact): boolean {
  const ageDelta = Date.parse(next.observedAt ?? "") - Date.parse(prior.observedAt ?? "");
  return ageDelta === 0 ? JSON.stringify(next) > JSON.stringify(prior) : ageDelta > 0;
}

function addWaveObservation(waves: Map<string, FreezeWaveMerge>, candidate: Candidate, generatedAt: string): void {
  const id = candidateId(candidate);
  const wave: FreezeWaveMerge = waves.get(id) ?? { base: candidate, sourceIds: new Set(), eventsById: new Map() };
  if (candidate !== wave.base && supersedes(candidate, wave.base)) wave.base = candidate;
  waves.set(id, wave);
  const facts = candidate.sourceEvents ?? [];
  for (const fact of facts) {
    const observed = { ...fact, observedAt: fact.observedAt ?? generatedAt };
    const prior = wave.eventsById.get(fact.id);
    if (!prior || supersedes(observed, prior)) wave.eventsById.set(fact.id, observed);
  }
  for (const sourceId of candidate.sourceIds ?? []) {
    wave.sourceIds.add(sourceId);
    if (!facts.some((fact) => fact.id === sourceId)) {
      wave.fallbackSeverity = pickHigherSeverity(wave.fallbackSeverity, candidate.severity);
    }
  }
}

// A legacy replay may have been rendered long after its last source read.
function legacyObservationClock(candidate: Candidate, coverage: Iterable<SourceCoverage>, generatedAt: string): string {
  const source = candidate.sourceIds?.length || candidate.source.startsWith("freeze tape") ? "freeze"
    : candidate.id?.startsWith("tape:") || candidate.source.startsWith("depeg tape") ? "depeg" : "registry";
  let latest: string | undefined;
  for (const window of coverage) {
    if (window.source !== source) continue;
    if (!latest || Date.parse(window.until) > Date.parse(latest)) latest = window.until;
  }
  return latest && Date.parse(latest) < Date.parse(generatedAt) ? latest : generatedAt;
}

export function mergeSnapshots(
  snapshots: AnnotationSnapshot[],
  existingBody: string,
): AnnotationSnapshot & { collection: AnnotationCollection } {
  // Re-rendering history must never advance the collection clock.
  if (!snapshots.length) throw new Error("Missing annotation snapshots");
  const generatedAt = new Date(snapshots.reduce((latest, s) => Math.max(latest, Date.parse(s.generatedAt)), -Infinity)).toISOString();
  const candidates = new Map<string, Candidate>();
  const coverage = new Map<string, AnnotationSnapshot["coverage"][number]>();
  const waves = new Map<string, FreezeWaveMerge>();
  for (const snapshot of snapshots) {
    for (const window of snapshot.coverage) {
      const entry = SourceCoverageSchema.parse(window);
      coverage.set(JSON.stringify(entry), entry);
    }
    for (const raw of snapshot.candidates) {
      const observedAt = raw.observedAt ?? legacyObservationClock(raw, snapshot.coverage, snapshot.generatedAt);
      const id = candidateId(raw);
      const candidate = CandidateSchema.parse({ ...raw, id, observedAt });
      if (candidate.sourceIds?.length) {
        addWaveObservation(waves, candidate, observedAt);
      } else {
        const prior = candidates.get(id);
        if (!prior || supersedes(candidate, prior)) candidates.set(id, candidate);
      }
    }
  }
  // Markdown is a projection. Only import rows absent from the structured history.
  for (const candidate of readQueueCandidates(existingBody)) {
    const id = candidateId(candidate);
    if (!candidates.has(id)) {
      const observedAt = legacyObservationClock(candidate, coverage.values(), generatedAt);
      candidates.set(id, CandidateSchema.parse({ ...candidate, id, observedAt }));
    }
  }
  // Collected waves replace their rendered queue rows, which carry no per-event facts.
  for (const [id, wave] of waves) {
    const { sourceEvents, ...summary } = summarizeFreezeWave([...wave.sourceIds], wave.eventsById, wave.fallbackSeverity);
    candidates.set(id, CandidateSchema.parse({
      ...wave.base,
      id,
      queueRow: undefined,
      ...summary,
      sourceEvents: sourceEvents.length > 0 ? sourceEvents : undefined,
    }));
  }
  const subsumedIds = new Set<string>();
  for (const candidate of candidates.values()) {
    for (const sourceId of candidate.sourceIds ?? []) subsumedIds.add(sourceId);
  }
  for (const sourceId of subsumedIds) candidates.delete(sourceId);
  const windows = [...coverage.keys()].sort().map((key) => coverage.get(key)!);
  return {
    version: 1,
    generatedAt,
    coverage: windows,
    collection: summarizeCollection(windows),
    candidates: [...candidates.values()].map((candidate) => ({ ...candidate, id: candidateId(candidate) }))
      .sort((a, b) => a.date.localeCompare(b.date) || a.coinId.localeCompare(b.coinId) || a.id.localeCompare(b.id)),
  };
}

function renderCollectionBanner(collection: AnnotationCollection): string {
  if (collection.status === "complete") {
    return "> Collection: complete — every source window was collected in full. A complete window is not a completed review.\n";
  }
  return [
    "> **Collection: DEGRADED** — the rows below are what was collected, not the full backlog. " +
      "Each unresolved window or missing source is unreviewed coverage until a complete collection spans it.",
    ...collection.unresolvedGaps.map((gap) =>
      `> Unresolved window: ${gap.source} ${gap.since} through ${gap.until}; ${gap.pages} page(s)${gap.note ? `; ${gap.note}` : ""}`),
    ...collection.missingSources.map((source) => `> Missing source: ${source} (no collection window recorded)`),
  ].join("\n>\n") + "\n";
}

export function renderReviewQueue(snapshot: AnnotationSnapshot, ledger: ReviewLedger, existingBody = "", hasLegacyBackup = false): string {
  const pending = snapshot.candidates.filter((candidate) => {
    const entry = ledger.entries[candidateId(candidate)];
    if (candidate.sourceIds?.length) {
      // A freeze wave closes only when every constituent sourceId has been reviewed,
      // so later newly arrived same-day freeze events reopen a previously dismissed wave.
      const waveReviewedIds = entry && !OPEN_STATUSES.has(entry.status) && entry.sourceIds?.length
        ? new Set(entry.sourceIds)
        : null;
      const allReviewed = candidate.sourceIds.every((sourceId) => {
        if (waveReviewedIds?.has(sourceId)) return true;
        const sourceEntry = ledger.entries[sourceId];
        return Boolean(sourceEntry && !OPEN_STATUSES.has(sourceEntry.status));
      });
      return !allReviewed;
    }
    if (entry && !OPEN_STATUSES.has(entry.status)) return false;
    return true;
  });
  const notes = snapshot.coverage.map((entry) =>
    `${entry.source}: ${entry.complete ? "complete collection" : "INCOMPLETE collection"} ` +
    `${entry.since} through ${entry.until}; ${entry.pages} page(s)${entry.note ? `; ${entry.note}` : ""}`);
  // A collection interval is never an editorial watermark. Preserve the legacy
  // comment for compatibility, but only explicit dispositions suppress rows.
  const footer = LAST_SWEPT_RE.exec(existingBody)?.[0] ?? "";
  const block = renderAppendBlock(snapshot.generatedAt.slice(0, 10), pending, notes);
  const clean = (value: string) => value.replace(/[\r\n|]/g, " ");
  const withDeferrals = block.split("\n").map((line) => {
    const id = / \| id: ([^|]+)$/.exec(line)?.[1]?.trim();
    const entry = id ? ledger.entries[id] : undefined;
    return entry && OPEN_STATUSES.has(entry.status)
      ? `${line} | review: ${entry.status} — ${clean(entry.reason)}; trigger: ${clean(entry.trigger ?? "unspecified")}`
      : line;
  }).join("\n");
  const body = buildFile(footer, withDeferrals);
  const withLegacy = hasLegacyBackup
    ? body.replace("# Annotation candidates\n", "# Annotation candidates\n\n" +
      "Legacy review evidence: [original queue](annotation-candidates.legacy.md). Read its preserved notes, deferral evidence, and collection gaps alongside these rows; keep it with the review handoff.\n")
    : body;
  return withLegacy.replace("# Annotation candidates\n",
    `# Annotation candidates\n\n${renderCollectionBanner(snapshot.collection ?? summarizeCollection(snapshot.coverage))}`);
}

export function readSnapshotHistory(directory: string): AnnotationSnapshot[] {
  const snapshots: AnnotationSnapshot[] = [];
  const walk = (path: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile() && entry.name === "annotation-candidates.json") {
        snapshots.push(AnnotationSnapshotSchema.parse(JSON.parse(readFileSync(child, "utf8"))));
      }
    }
  };
  walk(directory);
  if (snapshots.length === 0) throw new Error(`No annotation-candidates.json snapshots found under ${directory}`);
  return snapshots.sort((a, b) => a.generatedAt.localeCompare(b.generatedAt));
}

const DECISION_OPTIONS = ["status", "reason", "trigger", "reviewed-by", "source-ids"] as const;

/** Read the tracked ledger; an absent default reads as empty, which suppresses nothing. */
function readReviewLedger(path: string, explicit: boolean): ReviewLedger {
  if (existsSync(path)) return parseReviewLedger(JSON.parse(readFileSync(path, "utf8")), "annotations");
  if (explicit) throw new Error(`Review ledger not found: ${path}`);
  return { schemaVersion: REVIEW_LEDGER_SCHEMA_VERSION, domain: "annotations", lastQuarterlyReviewAt: null, entries: {} };
}

/**
 * Event ids a decision covers. Explicit `--source-ids` are exactly what the reviewer read, so
 * the snapshot, which may hold newer unreviewed events, is only a fallback when they are omitted.
 * Prior ledger ids count as reviewed only when their decision closed the wave.
 */
function resolveWaveSourceIds(
  root: string,
  id: string,
  rawFlag: unknown,
  prior: ReviewLedger["entries"][string] | undefined,
  closing: boolean,
): string[] | undefined {
  let decided: readonly string[] = [];
  if (typeof rawFlag === "string") {
    decided = rawFlag.split(",").map((item) => item.trim()).filter(Boolean);
    assertCliUsage(decided.length > 0, "--source-ids must list at least one event id");
  } else {
    const snapshotPath = resolve(root, "agents/annotation-candidates.json");
    if (existsSync(snapshotPath)) {
      const snapshot = AnnotationSnapshotSchema.parse(JSON.parse(readFileSync(snapshotPath, "utf8")));
      decided = snapshot.candidates.find((candidate) => candidateId(candidate) === id)?.sourceIds ?? [];
    }
  }
  assertCliUsage(
    !closing || decided.length > 0,
    `No source event ids found for ${id}: pass --source-ids <id,...> or replay a snapshot that contains this wave before closing it`,
  );
  const reviewed = prior && !OPEN_STATUSES.has(prior.status) ? prior.sourceIds ?? [] : [];
  const sourceIds = [...new Set([...reviewed, ...decided])].sort();
  return sourceIds.length > 0 ? sourceIds : undefined;
}

/** Upsert one reviewer decision, or stamp the quarterly review, and rewrite canonical ledger bytes. */
function recordReview(ledgerPath: string, ledger: ReviewLedger, values: Readonly<Record<string, unknown>>, root: string): string {
  const decidedAt = typeof values["decided-at"] === "string" ? values["decided-at"] : new Date().toISOString();
  let next: ReviewLedger;
  let message: string;
  if (typeof values["record-decision"] === "string") {
    const id = values["record-decision"];
    assertCliUsage(
      QUEUE_ID_RE.test(id),
      `--record-decision must be a printed queue row id (tape:, freeze-wave:, launch:, notice:, compliance:, or legacy:), got ${id}`,
    );
    const status = requireCliString(values.status, "--status");
    const isWave = id.startsWith("freeze-wave:");
    const sourceIds = isWave || typeof values["source-ids"] === "string"
      ? resolveWaveSourceIds(root, id, values["source-ids"], ledger.entries[id],
          isWave && (status === "promoted" || status === "dismissed"))
      : undefined;
    const entry = ReviewLedgerEntrySchema.parse({
      status,
      decidedAt,
      reason: requireCliString(values.reason, "--reason"),
      ...(typeof values.trigger === "string" ? { trigger: values.trigger } : {}),
      ...(typeof values["reviewed-by"] === "string" ? { reviewedBy: values["reviewed-by"] } : {}),
      ...(sourceIds ? { sourceIds } : {}),
    });
    next = { ...ledger, entries: { ...ledger.entries, [id]: entry } };
    message = `Recorded ${entry.status} for ${id}`;
  } else {
    const previous = ledger.lastQuarterlyReviewAt;
    next = ReviewLedgerSchema.parse({ ...ledger, lastQuarterlyReviewAt: decidedAt });
    assertCliUsage(previous === null || Date.parse(decidedAt) >= Date.parse(previous),
      `--decided-at ${decidedAt} precedes the recorded quarterly review ${previous}`);
    message = `Recorded quarterly review at ${decidedAt}`;
  }
  mkdirSync(dirname(ledgerPath), { recursive: true });
  writeFileSync(ledgerPath, serializeReviewLedger(ReviewLedgerSchema.parse(next)), "utf8");
  return `${message} in ${ledgerPath}\n`;
}

function isWorkflowNotFoundError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\b404\b|not found/i.test(message);
}

function parseWorkflowRunIds(output: string, label: string): string[] {
  const ids = output.trim().split(/\s+/).filter(Boolean);
  if (ids.some((id) => !/^\d+$/.test(id))) {
    throw new Error(`Invalid annotation run listing for ${label}`);
  }
  return ids;
}

function resolveWorkflowIdByPath(workflowFile: string, gh: (args: string[]) => string): string | null {
  try {
    const output = gh([
      "api", "--paginate", "-X", "GET",
      "repos/{owner}/{repo}/actions/workflows",
      "-f", "per_page=100",
      "--jq", `.workflows[] | select(.path == ".github/workflows/${workflowFile}") | .id`,
    ]);
    return output.trim().split(/\s+/).find((value) => /^\d+$/.test(value)) ?? null;
  } catch {
    return null;
  }
}

function listWorkflowRunIds(
  workflowFile: string,
  since: string,
  gh: (args: string[]) => string,
  allowNotFound: boolean,
): string[] {
  const queryRuns = (workflowRef: string) =>
    parseWorkflowRunIds(
      gh([
        "api", "--paginate", "-X", "GET",
        `repos/{owner}/{repo}/actions/workflows/${workflowRef}/runs`,
        "-f", `created=>=${since}`, "-f", "status=completed", "-f", "per_page=100",
        "--jq", ".workflow_runs[].id",
      ]),
      workflowRef,
    );
  try {
    return queryRuns(workflowFile);
  } catch (error) {
    if (!allowNotFound || !isWorkflowNotFoundError(error)) throw error;
    // Deleted workflows return 404 by filename immediately, while GitHub retains their
    // 90-day run history under the workflow's numeric ID. Recover via ID when present.
    const workflowId = resolveWorkflowIdByPath(workflowFile, gh);
    if (!workflowId) return [];
    try {
      return queryRuns(workflowId);
    } catch (fallbackError) {
      if (isWorkflowNotFoundError(fallbackError)) return [];
      throw fallbackError;
    }
  }
}

function wasMaintenanceCandidatesSkipped(runId: string, gh: (args: string[]) => string): boolean {
  try {
    const output = gh([
      "api", "--paginate", "-X", "GET",
      `repos/{owner}/{repo}/actions/runs/${runId}/jobs`,
      "-f", "per_page=100",
      "--jq", '.jobs[] | select(.name == "maintenance-candidates") | .conclusion // ""',
    ]);
    const conclusions = output.trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    return conclusions.length > 0 && conclusions.every((conclusion) => conclusion === "skipped");
  } catch {
    // Fail closed: an unreadable job listing stays in scope so a real gap is never hidden.
    return false;
  }
}

function downloadHistory(directory: string, gh: (args: string[]) => string) {
  const since = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);
  const legacyIds = listWorkflowRunIds("agent-maintenance-candidates.yml", since, gh, true);
  const weeklyIds = listWorkflowRunIds("curation-weekly.yml", since, gh, false)
    .filter((id) => !wasMaintenanceCandidatesSkipped(id, gh));
  const ids = [...new Set([...legacyIds, ...weeklyIds])];
  if (!ids.length || ids.some((id) => !/^\d+$/.test(id))) {
    throw new Error("Missing or invalid annotation run listing");
  }
  const gaps: string[] = [];
  for (const id of ids) {
    const dir = join(directory, id);
    try {
      if (!existsSync(dir) || !readdirSync(dir).length) gh(["run", "download", id, "--pattern", "agent-maintenance-candidates-*", "--dir", dir]);
      readSnapshotHistory(dir);
    } catch (error) {
      process.stderr.write(`Annotation history gap for run ${id}: ${String(error)}\n`);
      gaps.push(id);
    }
  }
  return gaps;
}

export async function runAnnotationCandidates(argv: string[], root = ROOT,
  gh = (args: string[]) => execFileSync("gh", args, { encoding: "utf8" }),
): Promise<void> {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      "fetch-history": { type: "boolean" },
      "history-dir": { type: "string" },
      json: { type: "boolean" },
      replay: { type: "string" },
      "review-ledger": { type: "string" },
      "record-decision": { type: "string" },
      "record-quarterly-review": { type: "boolean" },
      status: { type: "string" },
      reason: { type: "string" },
      trigger: { type: "string" },
      "reviewed-by": { type: "string" },
      "source-ids": { type: "string" },
      "decided-at": { type: "string" },
    },
    conflicts: [["replay", "fetch-history", "record-decision", "record-quarterly-review"]],
  });
  if (values.help) {
    process.stdout.write("Usage: candidates:annotations [--replay <directory> | --fetch-history [--history-dir <dir>]] [--json] [--review-ledger <ledger.json>]\n" +
      "       candidates:annotations --record-decision <row-id> --status <promoted|dismissed|deferred|watched> --reason <text>\n" +
      "         [--trigger <text>] [--reviewed-by <name>] [--source-ids <id,...>] [--decided-at <ISO>] [--review-ledger <ledger.json>]\n" +
      "       candidates:annotations --record-quarterly-review [--decided-at <ISO>] [--review-ledger <ledger.json>]\n" +
      "Default: collect a bounded 14-day tape window and local launch signals.\n" +
      "--fetch-history: download and replay 90 days of completed candidate runs in agents/annotation-history by default.\n" +
      "--replay: merge all retained annotation snapshots offline, preserving local rows and ledger decisions.\n" +
      `Reads decisions from ${DEFAULT_REVIEW_LEDGER_PATH}; deferred and watched rows need --trigger.\n` +
      "--source-ids: comma-separated freeze-wave event ids reviewed; defaults to the wave's ids in the local snapshot, and closing a wave needs one or the other.\n" +
      "Queue runs write agents/annotation-candidates.{md,json} only; record runs write only the ledger.\n");
    return;
  }
  assertCliUsage(!values["history-dir"] || values["fetch-history"], "--history-dir requires --fetch-history");
  const explicitLedger = typeof values["review-ledger"] === "string";
  const ledgerPath = resolve(root, explicitLedger ? String(values["review-ledger"]) : DEFAULT_REVIEW_LEDGER_PATH);
  const recording = values["record-decision"] !== undefined || values["record-quarterly-review"] === true;
  for (const name of DECISION_OPTIONS) {
    assertCliUsage(values[name] === undefined || values["record-decision"] !== undefined, `--${name} requires --record-decision`);
  }
  assertCliUsage(values["decided-at"] === undefined || recording, "--decided-at requires --record-decision or --record-quarterly-review");
  if (recording) {
    // Recording may create a ledger at an explicit migration or test path.
    const message = recordReview(ledgerPath, readReviewLedger(ledgerPath, false), values, root);
    process.stdout.write(values.json ? JSON.stringify({ ledgerPath, message }) + "\n" : message);
    return;
  }
  const ledger = readReviewLedger(ledgerPath, explicitLedger);
  const outputPath = resolve(root, "agents/annotation-candidates.md");
  const snapshotPath = resolve(root, "agents/annotation-candidates.json");
  const legacyPath = resolve(root, "agents/annotation-candidates.legacy.md");
  const existingBody = existsSync(outputPath) ? readFileSync(outputPath, "utf8") : "";
  const hasSnapshot = existsSync(snapshotPath);
  const snapshots: AnnotationSnapshot[] = hasSnapshot
    ? [AnnotationSnapshotSchema.parse(JSON.parse(readFileSync(snapshotPath, "utf8")))]
    : [];
  let historyGaps: string[] = [];
  if (values["fetch-history"]) {
    const directory = resolve(root, String(values["history-dir"] ?? "agents/annotation-history"));
    historyGaps = downloadHistory(directory, gh);
    snapshots.push(...readSnapshotHistory(directory));
  } else if (typeof values.replay === "string") {
    snapshots.push(...readSnapshotHistory(resolve(root, values.replay)));
  } else {
    const generatedAt = new Date().toISOString();
    const untilMs = Date.parse(generatedAt);
    const sinceMs = untilMs - DEFAULT_LOOKBACK_DAYS * 86_400_000;
    const coins = loadPerCoinStablecoinEntries(root).map((entry) => entry.coin);
    const resolveCoinId = buildCoinIdResolver(coins);
    const [depeg, freeze] = await Promise.all([
      fetchTapeEvents("depeg", sinceMs, untilMs),
      fetchTapeEvents("freeze", sinceMs, untilMs),
    ]);
    const candidates = [
      ...depeg.events.map(mapDepegCandidate),
      ...aggregateFreezeWaveCandidates(freeze.events, resolveCoinId),
      ...findRecentLaunches(coins, untilMs),
      ...findRecentMilestones(coins, untilMs),
      ...collectLocalRegistryCandidates(coins, untilMs, root, ledger),
    ].filter((candidate): candidate is Candidate => candidate !== null);
    snapshots.push({
      version: 1,
      generatedAt,
      coverage: [
        ...([ ["depeg", depeg], ["freeze", freeze] ] as const).map(([source, result]) => ({
          source, since: new Date(sinceMs).toISOString(), until: generatedAt,
          complete: result.complete, pages: result.pages, ...(result.note ? { note: result.note } : {}),
        })),
        { source: "registry", since: new Date(untilMs - LAUNCH_LOOKBACK_DAYS * 86_400_000).toISOString(),
          until: generatedAt, complete: true, pages: 0 },
      ],
      candidates,
    });
  }
  const snapshot = mergeSnapshots(snapshots, existingBody);
  // Rows are structured; historical free-form notes are not. Save the entire
  // original before migration so indented evidence and gap notes cannot vanish.
  const migrating = !hasSnapshot && existingBody.trim().length > 0;
  if (migrating && existsSync(legacyPath) && readFileSync(legacyPath, "utf8") !== existingBody) {
    throw new Error(`Legacy backup already contains different evidence: ${legacyPath}. Preserve both queues before migrating.`);
  }
  const body = renderReviewQueue(snapshot, ledger, existingBody, migrating || existsSync(legacyPath));
  mkdirSync(dirname(outputPath), { recursive: true });
  if (migrating && !existsSync(legacyPath)) writeFileSync(legacyPath, existingBody, { encoding: "utf8", flag: "wx" });
  writeFileSync(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  writeFileSync(outputPath, body, "utf8");
  const { status, unresolvedGaps, missingSources } = snapshot.collection;
  if (historyGaps.length) process.exitCode = 1;
  if (values.json) {
    process.stdout.write(JSON.stringify({ ...snapshot, historyGaps }) + "\n");
    return;
  }
  process.stdout.write(`Annotation candidates: ${readQueueCandidates(body).length} pending row(s); collection ${status} ` +
    `(${unresolvedGaps.length} unresolved window(s), ${missingSources.length} missing source(s)). Full queue: ${outputPath}\n`);
}

runDirectCli(import.meta.url, () => runAnnotationCandidates(process.argv.slice(2)), { label: "Failed to build annotation candidates" });
