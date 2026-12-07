import { z } from "zod";
import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReserveWarning, LiveReservesConfig } from "@shared/types/live-reserves";
import { parseJsonObjectWithSchema } from "../../lib/json-parse";
import type { AdapterContext, AdapterResult } from "./types";
import {
  buildCoverageShortfallWarnings,
  fetchJsonAdapterInput,
  freshnessMetadataFromTimestamp,
  parseTimestampLikeToUnixSeconds,
  reserveDegradedWarning,
  reserveInfoWarning,
} from "./helpers";

const SolsticeTimestampSchema = z.union([z.string(), z.number()]);

const SolsticeTimelinePointSchema = z.object({
  ts: SolsticeTimestampSchema.optional(),
  date: z.string().optional(),
  reserves: z.number().optional(),
  supply: z.number().optional(),
  delta_neutral: z.boolean().optional(),
  overcollateralized: z.boolean().optional(),
});
type SolsticeTimelinePoint = z.infer<typeof SolsticeTimelinePointSchema>;

const SolsticeZkpSideSchema = z.object({
  params: z.unknown().optional(),
});
type SolsticeZkpSide = z.infer<typeof SolsticeZkpSideSchema>;

const SolsticeZkpParamsSchema = z.object({ dataHash: z.string().optional() });

const SolsticeAttestationsBlockSchema = z.object({
  sev: z.object({ addr: z.unknown().optional() }).nullable().optional(),
  merkle_root: z.object({ rootHash: z.unknown().optional(), ts: SolsticeTimestampSchema.optional() }).nullable().optional(),
  snapshot: z.object({ ts: SolsticeTimestampSchema.optional() }).nullable().optional(),
  zkp: z.object({
    liabilities: SolsticeZkpSideSchema.nullable().optional(),
    collateral: SolsticeZkpSideSchema.nullable().optional(),
  }).nullable().optional(),
});
type SolsticeAttestationsBlock = z.infer<typeof SolsticeAttestationsBlockSchema>;

const SolsticeDashboardPayloadSchema = z.object({
  res: z.string().optional(),
  data: z.object({
    collateralization: z.number().optional(),
    ts: SolsticeTimestampSchema.optional(),
    attestations: SolsticeAttestationsBlockSchema.nullable().optional(),
    reserves: z.object({
      verifiability: z.union([z.string(), z.number()]).optional(),
      interval: z.string().optional(),
      timeline: z.array(SolsticeTimelinePointSchema).optional(),
      total_reserves: z.object({ value: z.unknown().optional() }).nullable().optional(),
      total_supply: z.object({ value: z.unknown().optional() }).nullable().optional(),
    }).optional(),
  }).optional(),
});
type SolsticeDashboardPayload = z.infer<typeof SolsticeDashboardPayloadSchema>;

/** Tolerance for the SO3 cross-check between the `reserves.total_*` headline
 *  totals and the values carried by the selected timeline point. */
const SOLSTICE_TOTAL_MISMATCH_TOLERANCE = 0.005;

/** SO2: proof artifacts the dashboard publishes beside the aggregate timeline.
 *  Ids and hashes only — nothing here is verified in-adapter, so the emitted
 *  basis informs an evidence-class review but never upgrades the class. */
export interface SolsticeEvidenceBasis {
  merkleRoot: string | null;
  zkpLiabilitiesHash: string | null;
  zkpCollateralHash: string | null;
  snapshotTsMs: number | null;
  sevAttestation: string | null;
}

function zkpDataHash(side: SolsticeZkpSide | null | undefined): string | null {
  if (typeof side?.params !== "string") return null;
  // Params is upstream JSON-in-a-string; an unparseable side reads as missing.
  const params = parseJsonObjectWithSchema(side.params, SolsticeZkpParamsSchema);
  return typeof params?.dataHash === "string" && params.dataHash.length > 0 ? params.dataHash : null;
}

function buildEvidenceBasis(
  attestations: SolsticeAttestationsBlock | null | undefined,
): SolsticeEvidenceBasis | null {
  if (!attestations || typeof attestations !== "object") return null;
  const rawMerkleRoot = attestations.merkle_root?.rootHash;
  const rawSevAddr = attestations.sev?.addr;
  const rawSnapshotTs = attestations.snapshot?.ts;
  const snapshotTs = typeof rawSnapshotTs === "number"
    ? rawSnapshotTs
    : typeof rawSnapshotTs === "string" ? Number(rawSnapshotTs) : Number.NaN;
  const basis: SolsticeEvidenceBasis = {
    merkleRoot: typeof rawMerkleRoot === "string" && rawMerkleRoot.length > 0 ? rawMerkleRoot : null,
    zkpLiabilitiesHash: zkpDataHash(attestations.zkp?.liabilities),
    zkpCollateralHash: zkpDataHash(attestations.zkp?.collateral),
    snapshotTsMs: Number.isFinite(snapshotTs) && snapshotTs > 0 ? snapshotTs : null,
    sevAttestation: typeof rawSevAddr === "string" && rawSevAddr.length > 0 ? rawSevAddr : null,
  };
  return Object.values(basis).some((value) => value != null) ? basis : null;
}

function timelineTotalMismatchWarning(
  label: string,
  attestedTotal: number | null,
  timelineValue: number,
): LiveReserveWarning | null {
  if (attestedTotal == null) {
    return reserveInfoWarning(
      "solstice-attested-total-unavailable",
      `Solstice dashboard omitted reserves.${label}; the headline total could not be cross-checked against the timeline`,
    );
  }
  if (timelineValue === 0) {
    return attestedTotal === 0 ? null : reserveDegradedWarning(
      "solstice-timeline-total-mismatch",
      `Solstice headline ${label} ${attestedTotal.toFixed(2)} differs from the observed zero timeline value`,
    );
  }
  const deviation = Math.abs(attestedTotal - timelineValue) / Math.abs(timelineValue);
  if (deviation <= SOLSTICE_TOTAL_MISMATCH_TOLERANCE) return null;
  return reserveDegradedWarning(
    "solstice-timeline-total-mismatch",
    `Solstice headline ${label} ${attestedTotal.toFixed(2)} deviates from the timeline value `
      + `${timelineValue.toFixed(2)} by ${(deviation * 100).toFixed(3)}% (tolerance 0.5%)`,
  );
}

function timelinePointTimestamp(point: SolsticeTimelinePoint | null): number | null {
  return parseTimestampLikeToUnixSeconds(point?.ts) ?? parseTimestampLikeToUnixSeconds(point?.date);
}

function latestTimelinePoint(points: SolsticeTimelinePoint[] | undefined): SolsticeTimelinePoint | null {
  if (!Array.isArray(points) || points.length === 0) return null;
  let latest = points[0]!;
  let latestTimestamp = timelinePointTimestamp(latest) ?? 0;
  for (let index = 1; index < points.length; index++) {
    const point = points[index]!;
    const timestamp = timelinePointTimestamp(point) ?? 0;
    if (timestamp > latestTimestamp) {
      latest = point;
      latestTimestamp = timestamp;
    }
  }
  return latest;
}

export function adaptSolsticeAttestation(payload: SolsticeDashboardPayload): AdapterResult {
  if (payload.res !== "ok" || !payload.data?.reserves) {
    throw new Error("solstice-attestation returned an invalid response");
  }

  const point = latestTimelinePoint(payload.data.reserves.timeline);
  const totalReserveUsd = point?.reserves;
  const supplyUsd = point?.supply;
  if (
    typeof totalReserveUsd !== "number" || !Number.isFinite(totalReserveUsd) || totalReserveUsd < 0
    || typeof supplyUsd !== "number" || !Number.isFinite(supplyUsd) || supplyUsd < 0
  ) {
    throw new Error("solstice-attestation missing reserve/supply timeline values");
  }

  const envelopeTimestamp = parseTimestampLikeToUnixSeconds(payload.data.ts);
  const pointTimestamp = timelinePointTimestamp(point);
  const sourceTimestamp = pointTimestamp;
  const freshnessMetadata = freshnessMetadataFromTimestamp(
    sourceTimestamp,
    "solstice-attestation-api",
    "Solstice attestation payload did not expose a trustworthy source timestamp",
  );
  const collateralizationRatio = supplyUsd > 0 ? totalReserveUsd / supplyUsd : undefined;

  // SO2: same-run proof artifacts; SO3: headline totals must reconcile with the
  // timeline values the adapter actually scores.
  const warnings: LiveReserveWarning[] = buildCoverageShortfallWarnings({
    code: "reserve-undercollateralized",
    message: (pct) => `Solstice attested reserves cover ${pct}% of reported supply`,
    coverageRatio: collateralizationRatio,
  });
  if (supplyUsd === 0) {
    warnings.push(reserveDegradedWarning(
      "solstice-zero-supply",
      "Solstice reports zero token supply; reserve coverage is undefined",
    ));
  }
  const evidenceBasis = buildEvidenceBasis(payload.data.attestations);
  if (!evidenceBasis) {
    warnings.push(reserveInfoWarning(
      "solstice-attestations-unavailable",
      "Solstice attestation payload omitted the attestations block; "
        + "the merkle-root/ZKP/snapshot/SEV evidence basis is unavailable this run",
    ));
  } else {
    const missing = Object.entries(evidenceBasis).filter(([, value]) => value == null).map(([key]) => key);
    if (missing.length > 0) {
      warnings.push(reserveInfoWarning(
        "solstice-evidence-basis-partial",
        `Solstice attestation payload omitted proof fields: ${missing.join(", ")}`,
      ));
    }
  }
  // details carries freshness provenance on the unverified path; keep it.
  const details: Record<string, unknown> = { ...("details" in freshnessMetadata ? freshnessMetadata.details : {}) };
  if (envelopeTimestamp != null) details.envelopeTimestamp = envelopeTimestamp;
  if (evidenceBasis) details.evidenceBasis = evidenceBasis;
  const rawAttestedReserves = payload.data.reserves.total_reserves?.value;
  const rawAttestedSupply = payload.data.reserves.total_supply?.value;
  const attestedTotalReservesUsd = typeof rawAttestedReserves === "number" && Number.isFinite(rawAttestedReserves)
    ? rawAttestedReserves
    : null;
  const attestedTotalSupplyUsd = typeof rawAttestedSupply === "number" && Number.isFinite(rawAttestedSupply)
    ? rawAttestedSupply
    : null;
  for (const mismatch of [
    timelineTotalMismatchWarning("total_reserves", attestedTotalReservesUsd, totalReserveUsd),
    timelineTotalMismatchWarning("total_supply", attestedTotalSupplyUsd, supplyUsd),
  ]) {
    if (mismatch) warnings.push(mismatch);
  }

  return {
    slices: [
      {
        name: "Aggregate Solstice attested reserves",
        pct: 100,
        risk: "high",
      },
    ],
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      ...freshnessMetadata,
      totalReserveUsd,
      supplyUsd,
      ...(collateralizationRatio != null ? { collateralizationRatio } : {}),
      publishedCollateralizationRatio: payload.data.collateralization,
      deltaNeutral: point?.delta_neutral,
      overcollateralized: point?.overcollateralized,
      verifiability: payload.data.reserves.verifiability,
      interval: payload.data.reserves.interval,
      ...(attestedTotalReservesUsd != null ? { attestedTotalReservesUsd } : {}),
      ...(attestedTotalSupplyUsd != null ? { attestedTotalSupplyUsd } : {}),
      ...(Object.keys(details).length > 0 ? { details } : {}),
      sourceProvenance:
        "Aggregate solvency proof only. Kept proof-class until timestamped asset-category composition is source-verified.",
    },
  };
}

export async function fetchSolsticeAttestationReserves(
  _coin: ReserveAdapterCoin,
  config: LiveReservesConfig,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<AdapterResult> {
  const rawPayload = await fetchJsonAdapterInput<unknown>(
    config,
    "solstice-attestation",
    signal,
    12_000,
    ctx,
  );
  const parsed = SolsticeDashboardPayloadSchema.safeParse(rawPayload);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`solstice-attestation payload invalid${issue?.path.length ? `.${issue.path.join(".")}` : ""}: ${issue?.message}`);
  }
  return adaptSolsticeAttestation(parsed.data);
}
