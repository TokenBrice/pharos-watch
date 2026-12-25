import { lacksVerifiedReserveReport } from "./classification/reserve-report";
import { WORKER_TRACKED_META_BY_ID, type WorkerRuntimeStablecoinMeta } from "./stablecoins/worker-runtime-registry";
import type { RedemptionBackstopEntry, RedemptionDocSource, RedemptionDocsProvenance } from "../types/redemption";
import type { RedemptionBackstopConfig } from "./redemption-backstop-configs/schema";

type RedemptionDocs = NonNullable<RedemptionBackstopEntry["docs"]>;
type RedemptionDocSources = NonNullable<RedemptionDocs["sources"]>;
type RedemptionDocsConfig = Pick<
  RedemptionBackstopConfig,
  "reviewedAt" | "capacityModel" | "docs"
>;

function buildDocs(
  config: Pick<RedemptionDocsConfig, "reviewedAt">,
  provenance: RedemptionDocsProvenance,
  sources: RedemptionDocSources,
): RedemptionBackstopEntry["docs"] | undefined {
  if (sources.length === 0) return undefined;
  const [primary] = sources;
  return {
    label: primary.label,
    url: primary.url,
    provenance,
    ...(config.reviewedAt ? { reviewedAt: config.reviewedAt } : {}),
    sources,
  };
}

function pushDedupedSource(sources: RedemptionDocSource[], seen: Set<string>, source: RedemptionDocSource): void {
  const key = `${source.label}:${source.url}`;
  if (seen.has(key)) return;
  seen.add(key);
  sources.push(source);
}

/** A page on file for a coin without a verified reserve report is not a reserve feed (ADR-29). */
function verifiedProofOfReserves({ proofOfReserves }: Pick<WorkerRuntimeStablecoinMeta, "proofOfReserves">) {
  return proofOfReserves?.url && !lacksVerifiedReserveReport(proofOfReserves) ? proofOfReserves : undefined;
}

export function trackedRedemptionDocSources(
  stablecoinId: string,
  options?: { includeLiveReserveDisplay?: boolean },
): RedemptionDocSource[] {
  const meta = WORKER_TRACKED_META_BY_ID.get(stablecoinId);
  if (!meta) {
    throw new Error(`Unknown tracked stablecoin id "${stablecoinId}" while building redemption docs`);
  }

  const sources: RedemptionDocSource[] = [];
  const seen = new Set<string>();
  const push = (source: RedemptionDocSource) => pushDedupedSource(sources, seen, source);

  if (options?.includeLiveReserveDisplay && meta.liveReservesConfig?.display?.url) {
    push({
      label: meta.liveReservesConfig.display.label ?? "Live reserve source",
      url: meta.liveReservesConfig.display.url,
      supports: ["capacity"],
    });
  }

  const proof = verifiedProofOfReserves(meta);
  if (proof) {
    push({
      label: proof.provider ? `${proof.provider} feed` : "Reserve feed",
      url: proof.url,
      supports: ["capacity"],
    });
  }

  for (const link of meta.links ?? []) {
    if (
      link.label === "Docs" ||
      link.label === "Proof of Reserve" ||
      link.label === "Transparency" ||
      link.label === "Website"
    ) {
      push({ label: link.label, url: link.url });
    }
  }

  return sources;
}

export function resolveRedemptionDocs(
  stablecoinId: string,
  config: RedemptionDocsConfig,
): RedemptionBackstopEntry["docs"] | undefined {
  if (config.docs && config.docs.length > 0) {
    return buildDocs(config, "config-reviewed", config.docs);
  }

  const meta = WORKER_TRACKED_META_BY_ID.get(stablecoinId);
  if (!meta) {
    throw new Error(`Unknown tracked stablecoin id "${stablecoinId}" while resolving redemption docs`);
  }

  const includeLiveReserveDisplay =
    config.capacityModel.kind === "reserve-sync-metadata" && Boolean(meta.liveReservesConfig?.display?.url);
  const sources = trackedRedemptionDocSources(stablecoinId, { includeLiveReserveDisplay });
  if (sources.length === 0) return undefined;

  if (includeLiveReserveDisplay) {
    return buildDocs(config, "live-reserve-display", sources);
  }
  if (verifiedProofOfReserves(meta)) {
    return buildDocs(config, "proof-of-reserves", sources);
  }
  return buildDocs(config, "preferred-link", sources);
}
