import { z } from "zod";
import { HomepageSnapshotSchema, type HomepageSnapshot } from "@shared/types/homepage";
import { DEPEG_DEWS_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/depeg-dews.generated";
import { PSI_METHODOLOGY_VERSION } from "@shared/lib/methodology-versions/stability-index.generated";
import { FRONTEND_API_QUERY_DESCRIPTORS } from "@/lib/api-query-descriptors";
import { isRetainableHomepageLane } from "@/lib/retained-evidence-policy";
import { withPublicEvidence } from "@/lib/public-evidence-database";

export const HOMEPAGE_EVIDENCE_QUERY_KEY = FRONTEND_API_QUERY_DESCRIPTORS.homepageSnapshot.queryKey;
// v2 (K-031): retained v1 envelopes predate chain-coverage counts and could revive a false complete verdict.
export const HOMEPAGE_EVIDENCE_VERSION = 2;
export const HOMEPAGE_EVIDENCE_METHODOLOGY = `psi:${PSI_METHODOLOGY_VERSION};peg:${DEPEG_DEWS_METHODOLOGY_VERSION}`;
export const HOMEPAGE_EVIDENCE_MAX_CHARS = 32_768;
const KEY = "homepage";
const LANES = ["market", "psi", "incidents"] as const;

const EvidenceEnvelopeSchema = z.object({
  version: z.literal(HOMEPAGE_EVIDENCE_VERSION),
  methodology: z.literal(HOMEPAGE_EVIDENCE_METHODOLOGY),
  snapshot: HomepageSnapshotSchema,
});

/** Treat disk as untrusted input; no producer clock is derived from storage/receipt time. */
export function parseHomepageEvidence(raw: unknown, nowMs = Date.now()): HomepageSnapshot | null {
  if (typeof raw !== "string" || raw.length > HOMEPAGE_EVIDENCE_MAX_CHARS) return null;
  try {
    const result = EvidenceEnvelopeSchema.safeParse(JSON.parse(raw));
    if (!result.success) return null;
    const snapshot = result.data.snapshot;
    const market = snapshot.market;
    if (market.data?.asOfISO != null
      && (!Number.isFinite(Date.parse(market.data.asOfISO))
        || market.meta.updatedAt === null || Date.parse(market.data.asOfISO) !== market.meta.updatedAt * 1000)) return null;
    return LANES.some((key) => snapshot[key].data !== null && isRetainableHomepageLane(snapshot[key].meta, nowMs))
      ? snapshot : null;
  } catch {
    return null;
  }
}

/** Merge per producer, never by an envelope's receipt/assessment clock. */
export function mergeHomepageEvidence(
  previous: HomepageSnapshot | null,
  incoming: HomepageSnapshot,
  nowMs = Date.now(),
): HomepageSnapshot {
  function lane<K extends typeof LANES[number]>(key: K): HomepageSnapshot[K] {
    const next = incoming[key];
    const saved = previous?.[key];
    if (saved && saved.data !== null && isRetainableHomepageLane(saved.meta, nowMs)
      && (next.data === null || !isRetainableHomepageLane(next.meta, nowMs) || next.meta.updatedAt! < saved.meta.updatedAt!)) return saved;
    return next;
  }
  return { market: lane("market"), psi: lane("psi"), incidents: lane("incidents") };
}


export async function restoreHomepageEvidence(): Promise<HomepageSnapshot | null> {
  return withPublicEvidence(KEY, "readonly", (raw) => parseHomepageEvidence(raw));
}

/** Only a bounded public projection is admitted, not query caches or user preferences. */
export async function persistHomepageEvidence(data: unknown): Promise<void> {
  const parsed = HomepageSnapshotSchema.safeParse(data);
  if (!parsed.success) return;
  await withPublicEvidence(KEY, "readwrite", (raw, store) => {
    const snapshot = mergeHomepageEvidence(parseHomepageEvidence(raw), parsed.data);
    const encoded = JSON.stringify({ version: HOMEPAGE_EVIDENCE_VERSION, methodology: HOMEPAGE_EVIDENCE_METHODOLOGY, snapshot });
    if (encoded.length <= HOMEPAGE_EVIDENCE_MAX_CHARS) store.put(encoded, KEY);
  });
}
