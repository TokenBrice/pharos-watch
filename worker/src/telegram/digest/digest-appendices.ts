import { logWorkerEventArgs } from "../../lib/structured-log";
import { DEAD_STABLECOINS } from "@shared/lib/dead-stablecoins";
import { CAUSE_META } from "@shared/lib/cause-of-death";
import { formatCurrency } from "@shared/lib/format";
import {
  WORKER_FROZEN_IDS,
  WORKER_FROZEN_META_BY_ID,
  WORKER_TRACKED_META_BY_ID,
  WORKER_TRACKED_STABLECOINS,
} from "@shared/lib/stablecoins/worker-runtime-registry";
import type { DeadStablecoin } from "@shared/types/cemetery";
import { getCache, setCache } from "../../lib/db-cache";
import { escapeHtml } from "../delivery/telegram";

const CEMETERY_SNAPSHOT_CACHE_KEY = "telegram:cemetery-snapshot";
const CEMETERY_FOOTER_INDEX_CACHE_KEY = "telegram:cemetery-footer-index";
const TRACKED_SNAPSHOT_CACHE_KEY = "telegram:tracked-stablecoins-snapshot";
export const TRACKED_PENDING_CACHE_KEY = "telegram:tracked-stablecoins-pending";
export const TRACKED_CONSUMED_CACHE_KEY = "telegram:tracked-stablecoins-consumed";
const PRE_LAUNCH_SNAPSHOT_CACHE_KEY = "telegram:prelaunch-stablecoins-snapshot";
const FROZEN_SNAPSHOT_CACHE_KEY = "frozen_ids_snapshot";

export const CEMETERY_FOOTERS = [
  "The cemetery remains a growth sector.",
  "Stability, once again, proved negotiable.",
  "Another peg has entered the afterlife.",
  "The market has finished another obituary for us.",
  'Another reminder that "stable" is often aspirational.',
  "Reflexivity, leverage, and neglect keep excellent undertakers.",
  "The graveyard shift in stablecoins never really ends.",
  "One more monument to the distance between promise and peg.",
  "The peg graveyard grows.",
  "Another headstone for the stablecoin experiment.",
] as const;

type TrackedStablecoinMeta = (typeof WORKER_TRACKED_STABLECOINS)[number];

function isTrackedAnnouncementCoin(coin: TrackedStablecoinMeta): boolean {
  return coin.status == null || coin.status === "active" || coin.status === "pre-launch";
}

export interface TelegramDigestSuccessAction {
  key: string;
  value: string;
}

export interface TelegramDigestAppendixMetadata {
  hasAppendix: boolean;
  cemeteryDetected: number;
  trackedDetected: number;
  preLaunchDetected: number;
  launchedDetected: number;
  frozenDetected: number;
  cemeterySymbols: string[];
  trackedSymbols: string[];
  preLaunchSymbols: string[];
  launchedSymbols: string[];
  frozenSymbols: string[];
  seededSnapshots: string[];
}

export interface PreparedTelegramDigestAppendices {
  appendixHtml: string | null;
  cemeterySpan?: { start: number; end: number };
  metadata: TelegramDigestAppendixMetadata;
  successActions?: readonly TelegramDigestSuccessAction[];
}

export interface QueueTrackedStablecoinAdditionsResult {
  queuedIds: string[];
  totalPending: number;
  baselineMissing: boolean;
}

function buildLegacyDeadStablecoinKey(coin: DeadStablecoin): string {
  return `${coin.symbol.toUpperCase()}|${coin.deathDate}|${coin.name.toLowerCase()}`;
}

function buildDeadStablecoinKey(coin: DeadStablecoin): string {
  return coin.id;
}

function wasDeadStablecoinPreviouslySeen(previousKeys: ReadonlySet<string>, coin: DeadStablecoin): boolean {
  if (previousKeys.has(coin.id)) {
    return true;
  }
  if (coin.llamaId && previousKeys.has(`llama:${coin.llamaId}`)) {
    return true;
  }
  return previousKeys.has(buildLegacyDeadStablecoinKey(coin));
}

function buildCemeterySnapshotPayload(): string {
  return JSON.stringify(DEAD_STABLECOINS.map(buildDeadStablecoinKey));
}

function buildFrozenSnapshotPayload(): string {
  return JSON.stringify([...WORKER_FROZEN_IDS]);
}

export function diffFrozenIds(current: ReadonlySet<string>, previous: ReadonlySet<string>): Set<string> {
  const added = new Set<string>();
  for (const id of current) {
    if (!previous.has(id)) added.add(id);
  }
  return added;
}

// Appendix fields are wrapper-owned copy, so the delivery-wrapper style gate
// scans them as hard findings. A forbidden dash would block Telegram delivery
// and, because appendix snapshots only advance after a successful send, the
// same appendix would re-render and re-block every edition until the data or
// code changed.
function stripForbiddenDashes(value: string): string {
  return value.replace(/\s*[\u2012-\u2015]\s*/g, ", ");
}

function escapeAppendixText(value: string): string {
  return escapeHtml(stripForbiddenDashes(value));
}

function buildFrozenAppendix(ids: Iterable<string>): string {
  const lines: string[] = ["<b>Newly Frozen Stablecoins</b>"];
  for (const id of ids) {
    const meta = WORKER_FROZEN_META_BY_ID.get(id);
    if (!meta) continue;
    const epitaph = meta.obituary ? `: <i>${escapeAppendixText(meta.obituary.epitaph)}</i>` : "";
    lines.push(
      `<code>${escapeAppendixText(meta.symbol)}</code> ${escapeAppendixText(meta.name)}${epitaph}`,
    );
  }
  return lines.length > 1 ? lines.join("\n") : "";
}

function buildTrackedSnapshotPayload(): string {
  return JSON.stringify(WORKER_TRACKED_STABLECOINS.filter(isTrackedAnnouncementCoin).map((coin) => coin.id));
}

function buildPreLaunchSnapshotPayload(): string {
  return JSON.stringify(WORKER_TRACKED_STABLECOINS.filter((coin) => coin.status === "pre-launch").map((coin) => coin.id));
}

/** Pre-launch ids from the previous snapshot that are now live (pre-launch to active promotion). */
function diffLaunchedIds(previousPreLaunchIds: ReadonlySet<string>): Set<string> {
  const launched = new Set<string>();
  for (const id of previousPreLaunchIds) {
    const coin = WORKER_TRACKED_META_BY_ID.get(id);
    if (coin && (coin.status == null || coin.status === "active")) launched.add(id);
  }
  return launched;
}

function buildLaunchedAppendix(coins: TrackedStablecoinMeta[]): string {
  return [
    "<b>Launched</b>",
    "Now live after pre-launch:",
    ...coins.map(formatTrackedCoin),
  ].join("\n");
}

function parseSnapshotKeys(raw: string): Set<string> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || !parsed.every((value) => typeof value === "string")) {
      return null;
    }
    return new Set(parsed);
  } catch (err) {
    logWorkerEventArgs("lib", "warn", "[telegram-digest-appendices] ignored invalid snapshot:", err);
    return null;
  }
}

function parseFooterIndex(raw: string | null): number {
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function formatCemeteryCoin(coin: DeadStablecoin): string {
  const header = `<code>${escapeAppendixText(coin.symbol)}</code> ${escapeAppendixText(coin.name)} (${escapeAppendixText(coin.deathDate)}; ${escapeAppendixText(CAUSE_META[coin.causeOfDeath].label)})`;
  const lines = [header];

  if (coin.epitaph) {
    lines.push(`<i>${escapeAppendixText(coin.epitaph)}</i>`);
  }

  if (typeof coin.peakMcap === "number" && Number.isFinite(coin.peakMcap)) {
    lines.push(`Peak mcap: ${escapeHtml(formatCurrency(coin.peakMcap))}`);
  }

  return lines.join("\n");
}

function formatTrackedCoin(coin: TrackedStablecoinMeta): string {
  return `<code>${escapeAppendixText(coin.symbol)}</code> ${escapeAppendixText(coin.name)}`;
}

function buildCemeteryAppendix(coins: DeadStablecoin[], footer: string): string {
  return [
    "<b>New Cemetery Entries</b>",
    ...coins.map(formatCemeteryCoin),
    `<i>${escapeAppendixText(footer)}</i>`,
  ].join("\n");
}

function buildTrackedAppendix(
  trackedCoins: TrackedStablecoinMeta[],
  preLaunchCoins: TrackedStablecoinMeta[],
): string {
  const sections = ["<b>Tracking Changes</b>"];

  if (trackedCoins.length > 0) {
    sections.push(
      "Newly tracked stablecoins:",
      ...trackedCoins.map(formatTrackedCoin),
    );
  }

  if (preLaunchCoins.length > 0) {
    sections.push(
      "Newly tracked pre-launch stablecoins:",
      ...preLaunchCoins.map(formatTrackedCoin),
    );
  }

  return sections.join("\n");
}

async function applyCacheWrites(db: D1Database, writes: readonly TelegramDigestSuccessAction[]): Promise<void> {
  for (const write of writes) {
    await setCache(db, write.key, write.value);
  }
}

async function prepareSetSnapshotAppendix<T>(
  db: D1Database,
  options: {
    cacheKey: string;
    snapshotPayload: string;
    seedReasons: readonly [firstRun: string, invalid: string];
    diff: (previousKeys: ReadonlySet<string>) => T;
    mergePending?: (additions: T | null) => T | Promise<T>;
    hasAdditions: (additions: T) => boolean;
    render: (additions: T) => {
      appendixHtml: string;
      successActions?: readonly TelegramDigestSuccessAction[];
    } | Promise<{
      appendixHtml: string;
      successActions?: readonly TelegramDigestSuccessAction[];
    }>;
    applyMetadata: (additions: T) => void;
  },
  state: {
    immediateWrites: TelegramDigestSuccessAction[];
    postSuccessWrites: TelegramDigestSuccessAction[];
    appendixSections: string[];
    seededSnapshots: string[];
  },
): Promise<void> {
  const cachedSnapshot = await getCache(db, options.cacheKey);
  const previousKeys = cachedSnapshot ? parseSnapshotKeys(cachedSnapshot.value) : null;
  const seedReason = previousKeys == null
    ? options.seedReasons[cachedSnapshot ? 1 : 0]
    : null;
  let additions = previousKeys == null ? null : options.diff(previousKeys);
  if (options.mergePending) {
    additions = await options.mergePending(additions);
  }
  if (additions == null || !options.hasAdditions(additions)) {
    if (seedReason != null || cachedSnapshot?.value !== options.snapshotPayload) {
      state.immediateWrites.push({ key: options.cacheKey, value: options.snapshotPayload });
    }
    if (seedReason != null) state.seededSnapshots.push(seedReason);
    return;
  }

  const rendered = await options.render(additions);
  state.appendixSections.push(rendered.appendixHtml);
  options.applyMetadata(additions);
  state.postSuccessWrites.push(
    { key: options.cacheKey, value: options.snapshotPayload },
    ...(rendered.successActions ?? []),
  );
  if (seedReason != null) state.seededSnapshots.push(seedReason);
}

export async function queuePendingTrackedStablecoinAdditions(
  db: D1Database,
  previousAssetIds: Iterable<string>,
  currentAssetIds: Iterable<string>,
): Promise<QueueTrackedStablecoinAdditionsResult> {
  const previousIds = new Set(Array.from(previousAssetIds, String));
  if (previousIds.size === 0) {
    return {
      queuedIds: [],
      totalPending: 0,
      baselineMissing: true,
    };
  }

  const cachedPending = await getCache(db, TRACKED_PENDING_CACHE_KEY);
  const parsedPending = cachedPending ? parseSnapshotKeys(cachedPending.value) : null;
  const pendingIds = new Set(
    Array.from(parsedPending ?? [], String).filter((id) => WORKER_TRACKED_META_BY_ID.has(id)),
  );

  const queuedIds = Array.from(new Set(Array.from(currentAssetIds, String)))
    .filter((id) => WORKER_TRACKED_META_BY_ID.has(id))
    .filter((id) => !previousIds.has(id))
    .filter((id) => !pendingIds.has(id));

  if (queuedIds.length === 0) {
    return {
      queuedIds,
      totalPending: pendingIds.size,
      baselineMissing: false,
    };
  }

  // Union only this producer's additions with the live row. A concurrent
  // finalizer may already have removed IDs present in the earlier read.
  const updated = await db.prepare(
    `INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = (
       SELECT json_group_array(DISTINCT value) FROM (
         SELECT value FROM json_each(cache.value) UNION ALL SELECT value FROM json_each(excluded.value)
       )
     ), updated_at = excluded.updated_at
     WHERE json_type(cache.value) = 'array' AND NOT EXISTS (
       SELECT 1 FROM json_each(cache.value) WHERE type != 'text'
     )
     RETURNING json_array_length(value) AS total`,
  ).bind(TRACKED_PENDING_CACHE_KEY, JSON.stringify(queuedIds), Math.floor(Date.now() / 1000))
    .first<{ total: number }>();
  if (!updated) throw new Error("Invalid pending tracked stablecoins");
  return {
    queuedIds,
    totalPending: updated.total,
    baselineMissing: false,
  };
}

export async function prepareTelegramDigestAppendices(
  db: D1Database,
): Promise<PreparedTelegramDigestAppendices> {
  const immediateWrites: TelegramDigestSuccessAction[] = [];
  const postSuccessWrites: TelegramDigestSuccessAction[] = [];
  const appendixSections: string[] = [];
  const metadata: TelegramDigestAppendixMetadata = {
    hasAppendix: false,
    cemeteryDetected: 0,
    trackedDetected: 0,
    preLaunchDetected: 0,
    launchedDetected: 0,
    frozenDetected: 0,
    cemeterySymbols: [],
    trackedSymbols: [],
    preLaunchSymbols: [],
    launchedSymbols: [],
    frozenSymbols: [],
    seededSnapshots: [],
  };
  const snapshotAppendixState = {
    immediateWrites,
    postSuccessWrites,
    appendixSections,
    seededSnapshots: metadata.seededSnapshots,
  };

  await prepareSetSnapshotAppendix(
    db,
    {
      cacheKey: CEMETERY_SNAPSHOT_CACHE_KEY,
      snapshotPayload: buildCemeterySnapshotPayload(),
      seedReasons: ["cemetery:first-run", "cemetery:invalid-reseeded"],
      diff: (previousKeys) => DEAD_STABLECOINS.filter(
        (coin) => !wasDeadStablecoinPreviouslySeen(previousKeys, coin),
      ),
      hasAdditions: (coins) => coins.length > 0,
      render: async (coins) => {
        const cachedFooterIndex = await getCache(db, CEMETERY_FOOTER_INDEX_CACHE_KEY);
        const footerIndex = parseFooterIndex(cachedFooterIndex?.value ?? null);
        const footer = CEMETERY_FOOTERS[footerIndex % CEMETERY_FOOTERS.length];
        return {
          appendixHtml: buildCemeteryAppendix(coins, footer),
          successActions: [{
            key: CEMETERY_FOOTER_INDEX_CACHE_KEY,
            value: String(footerIndex + 1),
          }],
        };
      },
      applyMetadata: (coins) => {
        metadata.cemeteryDetected = coins.length;
        metadata.cemeterySymbols = coins.map((coin) => coin.symbol);
      },
    },
    snapshotAppendixState,
  );

  const cemetery = appendixSections.pop();

  // Promotions run before tracked additions: sync-stablecoins also queues a
  // promoted coin as newly tracked, and it is announced once, as a launch.
  let launchedIds: ReadonlySet<string> = new Set();
  await prepareSetSnapshotAppendix(
    db,
    {
      cacheKey: PRE_LAUNCH_SNAPSHOT_CACHE_KEY,
      snapshotPayload: buildPreLaunchSnapshotPayload(),
      seedReasons: ["launched:first-run", "launched:invalid-reseeded"],
      diff: diffLaunchedIds,
      hasAdditions: (ids) => ids.size > 0,
      render: (ids) => {
        launchedIds = ids;
        return {
          appendixHtml: buildLaunchedAppendix(
            [...ids].map((id) => WORKER_TRACKED_META_BY_ID.get(id)).filter((coin): coin is TrackedStablecoinMeta => coin != null),
          ),
          successActions: [{ key: TRACKED_CONSUMED_CACHE_KEY, value: JSON.stringify([...ids]) }],
        };
      },
      applyMetadata: (ids) => {
        metadata.launchedDetected = ids.size;
        metadata.launchedSymbols = [...ids]
          .map((id) => WORKER_TRACKED_META_BY_ID.get(id)?.symbol)
          .filter((symbol): symbol is string => typeof symbol === "string");
      },
    },
    snapshotAppendixState,
  );

  const trackedSnapshotPayload = buildTrackedSnapshotPayload();
  let evaluatedTrackedIds: ReadonlySet<string> = new Set();
  await prepareSetSnapshotAppendix(
    db,
    {
      cacheKey: TRACKED_SNAPSHOT_CACHE_KEY,
      snapshotPayload: trackedSnapshotPayload,
      seedReasons: ["tracked:first-run", "tracked:invalid-reseeded"],
      diff: (previousKeys) => new Set(
        WORKER_TRACKED_STABLECOINS
          .filter(isTrackedAnnouncementCoin)
          .filter((coin) => !previousKeys.has(coin.id))
          .map((coin) => coin.id),
      ),
      mergePending: async (additions) => {
        const cachedPending = await getCache(db, TRACKED_PENDING_CACHE_KEY);
        const parsedPending = cachedPending ? parseSnapshotKeys(cachedPending.value) : null;
        evaluatedTrackedIds = new Set([
          ...(additions ?? []),
          ...Array.from(parsedPending ?? []).filter((id) => WORKER_TRACKED_META_BY_ID.has(id)),
        ].filter((id) => !launchedIds.has(id)));
        return new Set([...evaluatedTrackedIds].filter((id) => {
          const coin = WORKER_TRACKED_META_BY_ID.get(id);
          return coin != null && isTrackedAnnouncementCoin(coin);
        }));
      },
      hasAdditions: (ids) => ids.size > 0,
      render: (ids) => {
        const trackedCoins: TrackedStablecoinMeta[] = [];
        const preLaunchCoins: TrackedStablecoinMeta[] = [];
        for (const id of ids) {
          const coin = WORKER_TRACKED_META_BY_ID.get(id);
          if (!coin || !isTrackedAnnouncementCoin(coin)) continue;
          if (coin.status === "pre-launch") preLaunchCoins.push(coin);
          else trackedCoins.push(coin);
        }
        return {
          appendixHtml: buildTrackedAppendix(trackedCoins, preLaunchCoins),
        };
      },
      applyMetadata: (ids) => {
        const coins = [...ids]
          .map((id) => WORKER_TRACKED_META_BY_ID.get(id))
          .filter((coin): coin is TrackedStablecoinMeta =>
            coin != null && isTrackedAnnouncementCoin(coin));
        const trackedCoins = coins.filter((coin) => coin.status !== "pre-launch");
        const preLaunchCoins = coins.filter((coin) => coin.status === "pre-launch");
        metadata.trackedDetected = trackedCoins.length;
        metadata.preLaunchDetected = preLaunchCoins.length;
        metadata.trackedSymbols = trackedCoins.map((coin) => coin.symbol);
        metadata.preLaunchSymbols = preLaunchCoins.map((coin) => coin.symbol);
      },
    },
    snapshotAppendixState,
  );
  if (evaluatedTrackedIds.size > 0) {
    postSuccessWrites.push({ key: TRACKED_CONSUMED_CACHE_KEY, value: JSON.stringify([...evaluatedTrackedIds]) });
  }

  const tracking = appendixSections.splice(0).reverse().join("\n\n");
  await prepareSetSnapshotAppendix(
    db,
    {
      cacheKey: FROZEN_SNAPSHOT_CACHE_KEY,
      snapshotPayload: buildFrozenSnapshotPayload(),
      seedReasons: ["frozen:first-run", "frozen:invalid-reseeded"],
      diff: (previousKeys) => diffFrozenIds(WORKER_FROZEN_IDS, previousKeys),
      hasAdditions: (ids) => ids.size > 0,
      render: (ids) => ({ appendixHtml: buildFrozenAppendix(ids) }),
      applyMetadata: (ids) => {
        metadata.frozenDetected = ids.size;
        metadata.frozenSymbols = [...ids]
          .map((id) => WORKER_FROZEN_META_BY_ID.get(id)?.symbol)
          .filter((symbol): symbol is string => typeof symbol === "string");
      },
    },
    snapshotAppendixState,
  );

  await applyCacheWrites(db, immediateWrites);

  const box = (content?: string) => content ? `<blockquote expandable>${content}</blockquote>` : null;
  const trackingHtml = box(tracking);
  const cemeteryAppendixHtml = box(cemetery);
  const start = trackingHtml ? trackingHtml.length + 2 : 0;
  const appendixHtml = [trackingHtml, cemeteryAppendixHtml, box(appendixSections[0])].filter(Boolean).join("\n\n") || null;
  metadata.hasAppendix = appendixHtml != null;

  return {
    appendixHtml,
    cemeterySpan: cemeteryAppendixHtml ? { start, end: start + cemeteryAppendixHtml.length } : undefined,
    metadata,
    successActions: postSuccessWrites,
  };
}
