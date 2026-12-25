import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SafetyScoreV9MechanismReviewOverlay } from "@shared/types/safety-score-v9-mechanism-overlays";

export type MintAssuranceContradictionCode =
  | "attestation-only:missing-por"
  | "attestation-only:self-reported-por"
  | "attestation-only:weak-report-method"
  | "attestation-only:overlay-assurance-weak"
  | "attestation-only:overlay-assurance-unavailable"
  | "periodic-reconciliation:missing-por"
  | "periodic-reconciliation:self-reported-por"
  | "periodic-reconciliation:weak-report-method"
  | "periodic-reconciliation:report-no-liability-reconciliation"
  | "periodic-reconciliation:overlay-assurance-weak"
  | "periodic-reconciliation:overlay-assurance-unavailable"
  | "inferred-periodic-reconciliation:self-reported-por"
  | "inferred-periodic-reconciliation:weak-report-method"
  | "inferred-periodic-reconciliation:report-no-liability-reconciliation"
  | "inferred-periodic-reconciliation:overlay-assurance-weak"
  | "inferred-periodic-reconciliation:overlay-assurance-unavailable"
  | "continuous-reconciliation:self-reported-por"
  | "continuous-reconciliation:weak-report-method"
  | "continuous-reconciliation:report-no-liability-reconciliation"
  | "continuous-reconciliation:overlay-assurance-weak"
  | "continuous-reconciliation:overlay-assurance-unavailable"
  | "continuous-reconciliation:no-por-or-live-adapter";

export interface MintAssuranceCoinRecord {
  id: string;
  status?: string;
  mintAuthority?: {
    reconciliation?: string;
    supervision?: string;
    controls?: readonly { authorityType?: string; directMintAbility?: string }[];
  };
  proofOfReserves?: {
    type?: string;
    cadence?: string;
    latestReport?: {
      assuranceMethod?: string;
      liabilityReconciliation?: string;
      coverage?: unknown;
      periodEnd?: string;
      publishedAt?: string;
    };
  };
  liveReservesConfig?: {
    adapter?: string;
  };
}

export interface MintAssuranceContradictionFinding {
  assetId: string;
  reconciliation: string | null;
  inferredPeriodic: boolean;
  supervision: string | null;
  codes: MintAssuranceContradictionCode[];
}

const ISSUER_BACKEND_MINT_ABILITIES = new Set(["direct", "cap-limited", "can-authorize"]);
const WEAK_REPORT_METHODS = new Set(["self-verification", "unknown"]);

/**
 * Mirrors `hasPublishedReserveReconciliationEvidence` + `issuerBackendMint` in
 * `worker/src/lib/safety-score-v9/extension-mint.ts`, where an `issuer-backend`
 * coin with unset/unknown reconciliation still receives `+15` periodic credit
 * whenever a non-scoped PoR report or active cadence exists.
 */
function hasInferredPeriodicReconciliation(record: MintAssuranceCoinRecord): boolean {
  const mint = record.mintAuthority;
  if (!mint || (mint.reconciliation && mint.reconciliation !== "unknown")) return false;
  const hasIssuerBackend = (mint.controls ?? []).some(
    (control) =>
      control.authorityType === "issuer-backend" &&
      control.directMintAbility !== undefined &&
      ISSUER_BACKEND_MINT_ABILITIES.has(control.directMintAbility),
  );
  if (!hasIssuerBackend) return false;
  const proof = record.proofOfReserves;
  if (!proof || proof.latestReport?.coverage != null) return false;
  if (proof.latestReport) return true;
  return proof.cadence != null && proof.cadence !== "none" && proof.cadence !== "undisclosed";
}

function overlayAssuranceState(overlay: SafetyScoreV9MechanismReviewOverlay | undefined): "weak" | "unavailable" | null {
  const component = overlay?.components?.assuranceAndReconciliation;
  if (!component) return null;
  if ("applicability" in component && component.applicability === "unavailable") return "unavailable";
  if ("quality" in component && component.quality === "weak") return "weak";
  return null;
}

/**
 * Cross-domain static guard catching active coins where `mintAuthority` grants
 * reconciliation (`+15`) or `attestation-only` supervision (`+10`) credit in
 * `control-mint-grade.ts` while canonical reserve assurance (`proofOfReserves`
 * or mechanism overlay `assuranceAndReconciliation`) is absent, self-reported,
 * assets-only (`liabilityReconciliation: "none"`), or graded weak/unavailable.
 */
export function findMintAssuranceContradictions(
  records: readonly MintAssuranceCoinRecord[],
  overlayById: ReadonlyMap<string, SafetyScoreV9MechanismReviewOverlay>,
): MintAssuranceContradictionFinding[] {
  const findings: MintAssuranceContradictionFinding[] = [];
  for (const record of records) {
    if ((record.status ?? "active") !== "active") continue;
    const mint = record.mintAuthority;
    if (!mint) continue;
    const rec = mint.reconciliation ?? null;
    const sup = mint.supervision ?? null;
    const inferredPeriodic = hasInferredPeriodicReconciliation(record);
    const proof = record.proofOfReserves;
    const latest = proof?.latestReport;
    const ovState = overlayAssuranceState(overlayById.get(record.id));
    const adapter = record.liveReservesConfig?.adapter ?? null;
    const codes: MintAssuranceContradictionCode[] = [];

    if (sup === "attestation-only") {
      if (!proof) codes.push("attestation-only:missing-por");
      else if (proof.type === "self-reported") codes.push("attestation-only:self-reported-por");
      if (latest?.assuranceMethod && WEAK_REPORT_METHODS.has(latest.assuranceMethod)) {
        codes.push("attestation-only:weak-report-method");
      }
      if (ovState === "weak") codes.push("attestation-only:overlay-assurance-weak");
      else if (ovState === "unavailable") codes.push("attestation-only:overlay-assurance-unavailable");
    }

    if (rec === "periodic" || inferredPeriodic) {
      if (!proof) {
        if (!inferredPeriodic) codes.push("periodic-reconciliation:missing-por");
      } else if (proof.type === "self-reported") {
        codes.push(
          inferredPeriodic
            ? "inferred-periodic-reconciliation:self-reported-por"
            : "periodic-reconciliation:self-reported-por",
        );
      }
      if (latest?.assuranceMethod && WEAK_REPORT_METHODS.has(latest.assuranceMethod)) {
        codes.push(
          inferredPeriodic
            ? "inferred-periodic-reconciliation:weak-report-method"
            : "periodic-reconciliation:weak-report-method",
        );
      }
      if (latest?.liabilityReconciliation === "none") {
        codes.push(
          inferredPeriodic
            ? "inferred-periodic-reconciliation:report-no-liability-reconciliation"
            : "periodic-reconciliation:report-no-liability-reconciliation",
        );
      }
      if (ovState === "weak") {
        codes.push(
          inferredPeriodic
            ? "inferred-periodic-reconciliation:overlay-assurance-weak"
            : "periodic-reconciliation:overlay-assurance-weak",
        );
      } else if (ovState === "unavailable") {
        codes.push(
          inferredPeriodic
            ? "inferred-periodic-reconciliation:overlay-assurance-unavailable"
            : "periodic-reconciliation:overlay-assurance-unavailable",
        );
      }
    }

    if (rec === "continuous") {
      if (proof?.type === "self-reported") codes.push("continuous-reconciliation:self-reported-por");
      if (latest?.assuranceMethod && WEAK_REPORT_METHODS.has(latest.assuranceMethod)) {
        codes.push("continuous-reconciliation:weak-report-method");
      }
      if (latest?.liabilityReconciliation === "none") {
        codes.push("continuous-reconciliation:report-no-liability-reconciliation");
      }
      if (ovState === "weak") codes.push("continuous-reconciliation:overlay-assurance-weak");
      else if (ovState === "unavailable") codes.push("continuous-reconciliation:overlay-assurance-unavailable");
      if (!proof && (!adapter || adapter === "curated-validated")) {
        codes.push("continuous-reconciliation:no-por-or-live-adapter");
      }
    }

    if (codes.length > 0) {
      findings.push({ assetId: record.id, reconciliation: rec, inferredPeriodic, supervision: sup, codes });
    }
  }
  return findings.sort((a, b) => (a.assetId < b.assetId ? -1 : a.assetId > b.assetId ? 1 : 0));
}

/**
 * Strictly shrinking-ceiling baseline of pre-existing active coins with
 * mint-vs-assurance contradictions queued for Operator-gated score review
 * (Draft PR #2 / #945).
 *
 * Rules enforced by `evaluateMintAssuranceBaseline`:
 * 1. Zero new coins or new contradiction codes may enter `main`.
 * 2. Resolving any coin or contradiction code requires deleting its entry here
 *    so the ceiling strictly decreases over time.
 */
export const MINT_ASSURANCE_CONTRADICTION_BASELINE: Readonly<Record<string, readonly MintAssuranceContradictionCode[]>> = {
  "a7a5-old-vector": [
    "attestation-only:self-reported-por",
    "attestation-only:overlay-assurance-unavailable",
  ],
  "audf-forte": ["periodic-reconciliation:report-no-liability-reconciliation"],
  "audm-macropod": [
    "attestation-only:self-reported-por",
    "attestation-only:weak-report-method",
    "periodic-reconciliation:self-reported-por",
    "periodic-reconciliation:weak-report-method",
  ],
  "brlv-crown": [
    "attestation-only:self-reported-por",
    "attestation-only:weak-report-method",
    "continuous-reconciliation:self-reported-por",
    "continuous-reconciliation:weak-report-method",
  ],
  "cadc-cad-coin": [
    "attestation-only:self-reported-por",
    "attestation-only:weak-report-method",
    "attestation-only:overlay-assurance-unavailable",
    "periodic-reconciliation:self-reported-por",
    "periodic-reconciliation:weak-report-method",
    "periodic-reconciliation:report-no-liability-reconciliation",
    "periodic-reconciliation:overlay-assurance-unavailable",
  ],
  "cash-phantom": [
    "continuous-reconciliation:weak-report-method",
    "continuous-reconciliation:overlay-assurance-unavailable",
  ],
  "cusd-celo": ["continuous-reconciliation:weak-report-method"],
  "eurcv-societe-generale-forge": [
    "periodic-reconciliation:self-reported-por",
    "periodic-reconciliation:weak-report-method",
  ],
  "eure-monerium": [
    "inferred-periodic-reconciliation:self-reported-por",
    "inferred-periodic-reconciliation:overlay-assurance-unavailable",
  ],
  "eurs-stasis": ["periodic-reconciliation:self-reported-por"],
  "frnt-wyoming": [
    "attestation-only:self-reported-por",
    "periodic-reconciliation:self-reported-por",
  ],
  "fusd-finchain": ["continuous-reconciliation:self-reported-por"],
  "fusd-freedom-dollar": ["continuous-reconciliation:self-reported-por"],
  "gbpe-monerium": [
    "inferred-periodic-reconciliation:self-reported-por",
    "inferred-periodic-reconciliation:overlay-assurance-unavailable",
  ],
  "gldt-gold-dao": ["periodic-reconciliation:report-no-liability-reconciliation"],
  "hbusdt-hyperbeat": [
    "attestation-only:self-reported-por",
    "periodic-reconciliation:self-reported-por",
  ],
  "honey-berachain": ["continuous-reconciliation:report-no-liability-reconciliation"],
  "mf-one-midas": [
    "attestation-only:self-reported-por",
    "attestation-only:weak-report-method",
    "periodic-reconciliation:self-reported-por",
    "periodic-reconciliation:weak-report-method",
  ],
  "mglo-midas-fasanara": [
    "attestation-only:self-reported-por",
    "periodic-reconciliation:self-reported-por",
  ],
  "mglobal-midas-fasanara": [
    "attestation-only:self-reported-por",
    "periodic-reconciliation:self-reported-por",
  ],
  "mxnb-juno": ["periodic-reconciliation:weak-report-method"],
  "nusd-neutrl": ["attestation-only:missing-por"],
  "pathusd-bridge": ["continuous-reconciliation:self-reported-por"],
  "susd-solayer": ["continuous-reconciliation:no-por-or-live-adapter"],
  "syrupusdc-maple": [
    "attestation-only:weak-report-method",
    "periodic-reconciliation:weak-report-method",
  ],
  "syrupusdt-maple": ["attestation-only:weak-report-method"],
  "tryb-bilira": [
    "attestation-only:overlay-assurance-weak",
    "periodic-reconciliation:overlay-assurance-weak",
  ],
  "usdcv-societe-generale-forge": [
    "periodic-reconciliation:self-reported-por",
    "periodic-reconciliation:weak-report-method",
  ],
  "usde-ethena": [
    "attestation-only:weak-report-method",
    "periodic-reconciliation:weak-report-method",
  ],
  "usdf-falcon": [
    "attestation-only:weak-report-method",
    "periodic-reconciliation:weak-report-method",
  ],
  "usdglo-glo": [
    "periodic-reconciliation:self-reported-por",
    "periodic-reconciliation:weak-report-method",
  ],
  "usdh-hermetica": ["periodic-reconciliation:self-reported-por"],
  "usdm-moneta": ["periodic-reconciliation:self-reported-por"],
  "usdo-openeden": ["periodic-reconciliation:weak-report-method"],
  "usdon-ondo": [
    "attestation-only:missing-por",
    "periodic-reconciliation:missing-por",
  ],
  "usdp-parallel": ["attestation-only:missing-por"],
  "usdsui-sui": [
    "continuous-reconciliation:self-reported-por",
    "continuous-reconciliation:overlay-assurance-weak",
  ],
  "usdu-usdu-finance": ["continuous-reconciliation:no-por-or-live-adapter"],
  "usg-tangent": ["continuous-reconciliation:no-por-or-live-adapter"],
  "usx-solstice": ["periodic-reconciliation:report-no-liability-reconciliation"],
  "wtgxx-wisdomtree": ["periodic-reconciliation:self-reported-por"],
  "xaum-matrixdock": ["periodic-reconciliation:report-no-liability-reconciliation"],
};

export function evaluateMintAssuranceBaseline(
  findings: readonly MintAssuranceContradictionFinding[],
  baseline: Readonly<Record<string, readonly MintAssuranceContradictionCode[]>> = MINT_ASSURANCE_CONTRADICTION_BASELINE,
): string[] {
  const messages: string[] = [];
  const findingById = new Map(findings.map((finding) => [finding.assetId, finding]));

  for (const finding of findings) {
    const allowed = baseline[finding.assetId];
    if (!allowed) {
      messages.push(
        `${finding.assetId}: new mint-vs-assurance contradiction (${finding.codes.join(", ")}) — mint reconciliation/supervision credit requires independent assurance`,
      );
      continue;
    }
    const allowedSet = new Set(allowed);
    const added = finding.codes.filter((code) => !allowedSet.has(code));
    if (added.length > 0) {
      messages.push(
        `${finding.assetId}: new mint-vs-assurance contradiction code(s) (${added.join(", ")}) beyond pending #945 baseline`,
      );
    }
  }

  for (const assetId of Object.keys(baseline).sort()) {
    const expected = baseline[assetId]!;
    const current = findingById.get(assetId);
    if (!current) {
      messages.push(
        `${assetId}: mint-vs-assurance contradiction resolved — remove from MINT_ASSURANCE_CONTRADICTION_BASELINE to tighten the ratchet`,
      );
      continue;
    }
    const currentSet = new Set(current.codes);
    const resolved = expected.filter((code) => !currentSet.has(code));
    if (resolved.length > 0) {
      messages.push(
        `${assetId}: resolved mint-vs-assurance baseline code(s) (${resolved.join(", ")}) — remove from MINT_ASSURANCE_CONTRADICTION_BASELINE to tighten the ratchet`,
      );
    }
  }

  return messages;
}

/** Reads per-coin and mint-authority domain files directly so the guard needs no generated catalog. */
export function readMintAssuranceCoinRecords(v9Root: string): MintAssuranceCoinRecord[] {
  const coinsDir = join(v9Root, "../stablecoins/coins");
  const mintDir = join(v9Root, "../stablecoins/domains/mint-authority");
  const records: MintAssuranceCoinRecord[] = [];
  for (const file of readdirSync(coinsDir).filter((name) => name.endsWith(".json")).sort()) {
    const coin = JSON.parse(readFileSync(join(coinsDir, file), "utf8")) as Omit<MintAssuranceCoinRecord, "mintAuthority">;
    const mintPath = join(mintDir, file);
    const mintAuthority = existsSync(mintPath)
      ? (JSON.parse(readFileSync(mintPath, "utf8")) as { mintAuthority?: MintAssuranceCoinRecord["mintAuthority"] }).mintAuthority
      : undefined;
    records.push({ ...coin, mintAuthority });
  }
  return records;
}
