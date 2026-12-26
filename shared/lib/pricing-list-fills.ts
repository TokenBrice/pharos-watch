import { getPegTaxonomyByCurrency } from "./peg-taxonomy";
import { DEFILLAMA_LIST_FX_FILL_MIN_ASSETS } from "./pricing-pipeline-constants";
import { REGISTRY_BY_LLAMA_ID } from "./stablecoin-id-registry";
import { WORKER_ACTIVE_META_BY_ID } from "./stablecoins/worker-runtime-registry";

export interface ProspectiveFxFillCandidate {
  llamaId: string;
  id?: string;
  pegCurrency: string;
  navToken?: boolean;
}

export interface DetectTrackedFxListFillsOptions<T> {
  prospectiveCandidate?: ProspectiveFxFillCandidate;
  isAdmittedPeer?: (row: T) => boolean;
}

/**
 * A provider can repeat a currency fixing for just two tracked tokens even
 * when it differs from our FX reference. Count distinct active identities in
 * the same fiat currency, never provider labels, untracked rows or NAV shares.
 */
export function detectTrackedFxListFills<T extends { id?: unknown; price?: unknown }>(
  rows: readonly T[],
  options?: DetectTrackedFxListFillsOptions<T>,
): Set<T> {
  const groups = new Map<string, { ids: Set<string>; rows: T[] }>();
  const candidate = options?.prospectiveCandidate;
  for (const row of rows) {
    if (typeof row.price !== "number" || !Number.isFinite(row.price) || row.price <= 0) continue;
    if (typeof row.id !== "string" && typeof row.id !== "number") continue;
    if (options?.isAdmittedPeer && !options.isAdmittedPeer(row)) continue;
    const rowId = String(row.id);
    const meta = REGISTRY_BY_LLAMA_ID.get(rowId);
    let canonicalId: string;
    let pegCurrency: string;
    if (meta && WORKER_ACTIVE_META_BY_ID.has(meta.id)) {
      if (meta.flags.navToken) continue;
      canonicalId = meta.id;
      pegCurrency = meta.flags.pegCurrency;
    } else if (candidate && rowId === String(candidate.llamaId)) {
      if (candidate.navToken ?? meta?.flags.navToken ?? false) continue;
      canonicalId = candidate.id ?? meta?.id ?? `candidate:${rowId}`;
      pegCurrency = candidate.pegCurrency;
    } else {
      continue;
    }
    const peg = getPegTaxonomyByCurrency(pegCurrency);
    if (peg?.pegClass !== "fiat_fx") continue;
    const key = `${peg.currency}:${row.price}`;
    const group = groups.get(key) ?? { ids: new Set<string>(), rows: [] };
    group.ids.add(canonicalId);
    group.rows.push(row);
    groups.set(key, group);
  }
  const fills = new Set<T>();
  for (const group of groups.values()) {
    if (group.ids.size < DEFILLAMA_LIST_FX_FILL_MIN_ASSETS) continue;
    for (const row of group.rows) fills.add(row);
  }
  return fills;
}
