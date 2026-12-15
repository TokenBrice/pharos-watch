import { z } from "zod";
import { DAY_SECONDS } from "@shared/lib/time-constants";
import { bucketUnixSecondsToUtcDay } from "@shared/lib/time-buckets";
import { getPsiEventScores, PSI_EVENTS } from "@shared/lib/psi-events";
import { getDisplayedPsi, getPsiBandStreak, type PsiCurrentLike } from "@shared/lib/psi-view-model";
import { isRecord } from "@shared/lib/type-guards";
import { StabilityIndexResponseSchema, type StabilityIndexHeadlineAggregates } from "@shared/types/stability";
import { D1_BATCH_SIZE } from "./constants";
import { keyPrefixRange } from "./db";
import { getCache, prepareCacheUpsert } from "./db-cache";
import { sha256HexFromUtf8Chunks } from "./hash";
import { tryParseJson } from "./json-parse";
import { logWorkerEventArgs } from "./structured-log";

const KEY = "psi:history:v1";
const PARTS = keyPrefixRange(KEY + ":part:");
const PROVENANCE_WINDOW = 91 * DAY_SECONDS;
const PART_CHARS = 500_000;

const DailyRow = z.object({
  id: z.number().int(),
  computed_at: z.number().int(),
  score: z.number(),
  band: z.string(),
  components: z.string(),
  methodology_version: z.string().nullable(),
  daily_provenance: z.string().nullable(),
  repair_method: z.string().nullable(),
  repair_reason: z.string().nullable(),
});
type DailyRow = z.infer<typeof DailyRow>;

function dailyRows(db: D1Database, now: number, limit?: number, before?: number) {
  // Only parse recent provenance: legacy replay blobs can be large.
  const dailyProvenanceProjection = `CASE WHEN computed_at >= ? THEN
    CASE WHEN json_valid(input_snapshot) THEN
    CASE WHEN json_extract(input_snapshot, '$.source') = 'daily-avg' THEN
      json_object(
        'aggregation', 'all-day',
        'sampleCount', json_extract(input_snapshot, '$.sampleCount'),
        'componentSampleCounts', json_extract(input_snapshot, '$.componentSampleCounts'),
        'methodologyBreakdown', json_extract(input_snapshot, '$.methodologyBreakdown')
      )
    END
    END
  END AS daily_provenance`;
  const repairProjection = `CASE WHEN json_valid(input_snapshot)
    THEN json_extract(input_snapshot, '$.referenceMarketRepair.method') END AS repair_method,
    CASE WHEN json_valid(input_snapshot)
    THEN json_extract(input_snapshot, '$.referenceMarketRepair.reason') END AS repair_reason`;
  // SAFETY: fixed clauses, with the cutoff, optional day and limit bound below.
  return db.prepare(`SELECT id, computed_at, score, band, components, methodology_version,
    ${dailyProvenanceProjection}, ${repairProjection}
    FROM stability_index${before == null ? "" : " WHERE computed_at < ?"} ORDER BY computed_at DESC${limit == null ? "" : " LIMIT ?"}`)
    .bind(now - PROVENANCE_WINDOW, ...(before == null ? [] : [before]), ...(limit == null ? [] : [limit]));
}

const Archive = z.object({
  day: z.number().int(),
  generatedAt: z.number().int(),
  band: z.string().nullable(),
  streak: z.number().int().nonnegative(),
  eventScores: StabilityIndexResponseSchema.shape.headlineAggregates.unwrap().shape.eventScores.length(PSI_EVENTS.length),
  digest: z.string(),
});
type Archive = z.infer<typeof Archive>;

function checksum(payload: string) {
  return sha256HexFromUtf8Chunks([JSON.stringify(PSI_EVENTS.map(({ date, dateEnd }) => [date, dateEnd])), payload]);
}

// A tombstone also fences a daily publisher that started before a historical repair,
// including a cold start where deleting an already absent key would leave no trace.
export function invalidatePsiHistory(db: D1Database) {
  return db.prepare("INSERT OR REPLACE INTO cache (key, value, updated_at) VALUES (?, 'invalid:' || hex(randomblob(16)), 0)").bind(KEY);
}

export async function preparePsiHistory(db: D1Database, day: number, now: number, signal?: AbortSignal) {
  const previous = await getCache(db, KEY, signal);
  const { results } = await dailyRows(db, now, undefined, day).all<DailyRow>();
  // The newest row stays live, so the same archive works for a replacement
  // and for a guarded no-op that preserved a reviewed repair.
  const points = results.filter((row) => isRecord(tryParseJson(row.components)))
    .map(({ computed_at: date, score, band }) => ({ date, score, band }));
  const band = points.find((point) => point.date === day - DAY_SECONDS)?.band ?? null;
  const body = JSON.stringify(results);
  const payload = JSON.stringify({
    day, generatedAt: now, band,
    streak: band == null ? 0 : getPsiBandStreak(points, day, band) - 1,
    eventScores: getPsiEventScores(points.map(({ date, score }) => ({ ts: date * 1000, score }))),
    digest: sha256HexFromUtf8Chunks([body]),
  });
  // Split below D1's row ceiling even for three-byte UTF-8. Never split a surrogate pair.
  const writes = [db.prepare("DELETE FROM cache WHERE key >= ? AND key < ?").bind(...PARTS)];
  for (let offset = 0; offset < body.length;) {
    let end = Math.min(offset + PART_CHARS, body.length);
    if (/[\ud800-\udbff]/.test(body[end - 1])) end--;
    writes.push(prepareCacheUpsert(db, {
      key: PARTS[0] + String(writes.length).padStart(3, "0"), value: body.slice(offset, end), updatedAt: day,
    }));
    offset = end;
  }
  // Capture the actual row ID after the guarded replacement. A competing writer
  // invalidates this projection instead of allowing a stale pre-read to win.
  writes.push(db.prepare(`INSERT OR REPLACE INTO cache (key, value, updated_at)
    SELECT ?1, CASE WHEN (SELECT value FROM cache WHERE key = ?1) IS ?2
      THEN json_object('id', (SELECT CASE WHEN COUNT(*) = 1 THEN MAX(id) END FROM stability_index WHERE computed_at = ?3),
                       'payload', ?4, 'checksum', ?5)
      ELSE 'invalid:' || hex(randomblob(16)) END, ?3`).bind(KEY, previous?.value ?? null, day, payload, checksum(payload)));
  if (writes.length + 2 > D1_BATCH_SIZE) throw new Error("psi-history-too-large");
  return writes;
}

interface DailyHistory {
  results: DailyRow[];
  aggregateRows?: Pick<DailyRow, "computed_at" | "score" | "band">[];
  archive?: Archive;
}

export async function loadPsiSummary(db: D1Database, now: number): Promise<DailyHistory> {
  return dailyRows(db, now, 91).all<DailyRow>();
}

const Manifest = z.object({ id: z.number(), payload: z.string(), checksum: z.string() });

async function readArchive(db: D1Database, now: number, days: number | null, liveAt?: number): Promise<DailyHistory | null> {
  // One read snapshot for the actual newest row, manifest and optional archive.
  const queries = [
    dailyRows(db, now, days == null ? 1 : days + 1),
    db.prepare("SELECT value, updated_at FROM cache WHERE key = ?").bind(KEY),
  ];
  if (days == null) {
    queries.push(db.prepare("SELECT value, updated_at FROM cache WHERE key >= ? AND key < ? ORDER BY key LIMIT ?")
      .bind(...PARTS, D1_BATCH_SIZE));
  }
  const [recent, metadata, parts] = await db.batch(queries);
  const results = recent.results as DailyRow[];
  const head = results[0];
  const entry = metadata.results[0] as { value: string; updated_at: number } | undefined;
  if (!head || !entry || head.computed_at !== entry.updated_at || (liveAt != null && liveAt < head.computed_at)) return null;
  const manifest = Manifest.safeParse(tryParseJson(entry.value)).data;
  if (!manifest || manifest.id !== head.id || manifest.checksum !== checksum(manifest.payload)) return null;
  const archive = Archive.safeParse(tryParseJson(manifest.payload)).data;
  if (!archive || archive.day !== head.computed_at || archive.generatedAt > now || archive.day >= bucketUnixSecondsToUtcDay(now)) {
    return null;
  }
  if (parts) {
    const chunks = parts.results as { value: string; updated_at: number }[];
    if (chunks.some((part) => part.updated_at !== archive.day)) return null;
    const body = chunks.map((part) => part.value).join("");
    if (sha256HexFromUtf8Chunks([body]) !== archive.digest) return null;
    const rows = z.array(DailyRow).safeParse(tryParseJson(body)).data;
    if (!rows) return null;
    for (const row of rows) {
      if (row.computed_at < now - PROVENANCE_WINDOW) row.daily_provenance = null;
      results.push(row);
    }
  }
  return { results, archive };
}

export async function loadPsiDetail(db: D1Database, now: number, days: number | null, liveAt?: number): Promise<DailyHistory> {
  try {
    const cached = await readArchive(db, now, days, liveAt);
    if (cached) return cached;
  } catch (error) {
    logWorkerEventArgs("api", "warn", "[stability-index] history cache read failed", error);
  }
  if (days == null) return dailyRows(db, now).all<DailyRow>();
  const [rich, thin] = await db.batch([
    dailyRows(db, now, days + 1),
    db.prepare(`SELECT computed_at, score, band FROM stability_index
      WHERE CASE WHEN json_valid(components) THEN json_type(components) = 'object' ELSE 0 END
      ORDER BY computed_at DESC`),
  ]);
  return { results: rich.results as DailyRow[], aggregateRows: thin.results as DailyHistory["aggregateRows"] };
}

export function mergePsiArchive(
  archive: Archive | undefined, current: PsiCurrentLike,
  recent: Pick<StabilityIndexHeadlineAggregates, "daysInBand" | "eventScores">,
) {
  if (!archive) return recent;
  const day = bucketUnixSecondsToUtcDay(current.computedAt);
  // A stale sample or gap can end the live streak before the cached days start.
  const reachesArchive = day - (recent.daysInBand - 1) * DAY_SECONDS === archive.day;
  return {
    daysInBand: recent.daysInBand + (reachesArchive && getDisplayedPsi(current).band === archive.band ? archive.streak : 0),
    eventScores: recent.eventScores.map(({ date, score }, index) => {
      const prior = archive.eventScores[index].score;
      return { date, score: prior == null ? score : score == null ? prior : Math.min(score, prior) };
    }),
  };
}
