import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SafetyScoreV9MechanismReviewOverlay } from "@shared/types/safety-score-v9-mechanism-overlays";

export type MintAssuranceContradictionCode =
  | "attestation-only:missing-por"
  | "attestation-only:self-reported-por"
  | "attestation-only:undated-attestation-por"
  | "attestation-only:weak-report-method"
  | "attestation-only:overlay-assurance-weak"
  | "attestation-only:overlay-assurance-unavailable"
  | "periodic-reconciliation:missing-por"
  | "periodic-reconciliation:undated-attestation-por"
  | "periodic-reconciliation:report-no-liability-reconciliation"
  | "periodic-reconciliation:report-unknown-liability-reconciliation"
  | "periodic-reconciliation:overlay-assurance-weak"
  | "periodic-reconciliation:overlay-assurance-unavailable"
  | "inferred-periodic-reconciliation:undated-attestation-por"
  | "inferred-periodic-reconciliation:report-no-liability-reconciliation"
  | "inferred-periodic-reconciliation:report-unknown-liability-reconciliation"
  | "inferred-periodic-reconciliation:overlay-assurance-weak"
  | "inferred-periodic-reconciliation:overlay-assurance-unavailable"
  | "continuous-reconciliation:undated-attestation-por"
  | "continuous-reconciliation:report-no-liability-reconciliation"
  | "continuous-reconciliation:report-unknown-liability-reconciliation"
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

export interface MintAssuranceReviewedException {
  readonly codes: readonly MintAssuranceContradictionCode[];
  readonly reason: string;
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

function isUndatedAttestationPor(proof: MintAssuranceCoinRecord["proofOfReserves"]): boolean {
  if (proof?.type !== "attestation") return false;
  const latest = proof.latestReport;
  return !latest || (!latest.periodEnd && !latest.publishedAt);
}

/**
 * Cross-domain static guard catching active coins where `mintAuthority` grants
 * reconciliation (`+15`) or `attestation-only` supervision (`+10`) credit in
 * `control-mint-grade.ts` while canonical reserve assurance (`proofOfReserves`
 * or mechanism overlay `assuranceAndReconciliation`) contradicts D33
 * (`docs/stablecoin-data.md` positive mint process evidence):
 * - `attestation-only` requires a dated independent examiner report (so missing,
 *   self-reported, undated-attestation, weak-method PoR or weak/unavailable overlay
 *   assurance fails).
 * - Recurring reconciliation (`periodic`, inferred-periodic, `continuous`) does NOT
 *   require independent PoR under D33, but requires dated liability-matching backing
 *   evidence (so missing PoR, undated attestation PoR, `liabilityReconciliation`
 *   `"none"`/`"unknown"`, weak/unavailable overlay assurance, or continuous
 *   reconciliation with neither PoR nor a live adapter fails).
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
    const undatedAttestation = isUndatedAttestationPor(proof);
    const ovState = overlayAssuranceState(overlayById.get(record.id));
    const adapter = record.liveReservesConfig?.adapter ?? null;
    const codes: MintAssuranceContradictionCode[] = [];

    if (sup === "attestation-only") {
      if (!proof) codes.push("attestation-only:missing-por");
      else if (proof.type === "self-reported") codes.push("attestation-only:self-reported-por");
      if (undatedAttestation) codes.push("attestation-only:undated-attestation-por");
      if (latest?.assuranceMethod && WEAK_REPORT_METHODS.has(latest.assuranceMethod)) {
        codes.push("attestation-only:weak-report-method");
      }
      if (ovState === "weak") codes.push("attestation-only:overlay-assurance-weak");
      else if (ovState === "unavailable") codes.push("attestation-only:overlay-assurance-unavailable");
    }

    if (rec === "periodic" || inferredPeriodic) {
      const prefix = inferredPeriodic ? "inferred-periodic-reconciliation" : "periodic-reconciliation";
      if (!proof && !inferredPeriodic) codes.push("periodic-reconciliation:missing-por");
      if (undatedAttestation) codes.push(`${prefix}:undated-attestation-por`);
      if (latest?.liabilityReconciliation === "none") {
        codes.push(`${prefix}:report-no-liability-reconciliation`);
      } else if (latest?.liabilityReconciliation === "unknown") {
        codes.push(`${prefix}:report-unknown-liability-reconciliation`);
      }
      if (ovState === "weak") codes.push(`${prefix}:overlay-assurance-weak`);
      else if (ovState === "unavailable") codes.push(`${prefix}:overlay-assurance-unavailable`);
    }

    if (rec === "continuous") {
      if (undatedAttestation) codes.push("continuous-reconciliation:undated-attestation-por");
      if (latest?.liabilityReconciliation === "none") {
        codes.push("continuous-reconciliation:report-no-liability-reconciliation");
      } else if (latest?.liabilityReconciliation === "unknown") {
        codes.push("continuous-reconciliation:report-unknown-liability-reconciliation");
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
 * Reviewed valid-credit exceptions (Group B domain verdict) whose mint credit
 * stands under D33 while a structural metadata gap remains visible to the static
 * guard. Kept separate from `MINT_ASSURANCE_CONTRADICTION_BASELINE` so draining
 * the pending #945 queue does not require withdrawing valid credit.
 *
 * The other six Group B coins (`eurcv-societe-generale-forge`,
 * `usdcv-societe-generale-forge`, `cusd-celo`, `mxnb-juno`, `usdglo-glo`,
 * `eurs-stasis`) no longer trigger contradictions once `self-reported` and
 * `weak-method` checks are limited to `attestation-only` supervision per D33.
 */
export const MINT_ASSURANCE_REVIEWED_EXCEPTIONS: Readonly<Record<string, MintAssuranceReviewedException>> = {
  "cash-phantom": {
    codes: ["continuous-reconciliation:overlay-assurance-unavailable"],
    reason:
      "2026-12-25 Operator ruling S3-D8 (EURCV D33 precedent): Bridge's live transparency API (transparency.bridge.xyz/v0/stablecoins/cash, 2026-12-25T22:50:12Z) continuously reconciles supply vs reserves; overlay assurance stays unavailable solely because no independent assurance report is published.",
  },
  "frnt-wyoming": {
    codes: ["attestation-only:self-reported-por"],
    reason:
      "Daily reserves match on-chain supply on 8 chains; attestation-only supervision stands under the existing fetch-failure ruling pending retrieval of a signed Network Firm AT-C 205 report.",
  },
  "honey-berachain": {
    codes: ["continuous-reconciliation:report-no-liability-reconciliation"],
    reason:
      "Full same-block join of assets, vaults and total supply (2026-10-21); older proofOfReserves row still carries liabilityReconciliation: none until refreshed.",
  },
  "tryb-bilira": {
    codes: ["attestation-only:overlay-assurance-weak", "periodic-reconciliation:overlay-assurance-weak"],
    reason:
      "2026-12-25 Operator ruling S3-D8: Corpus Denetim's 2026-08-17 examination is structurally full-scope (130d old on 2026-12-25); overlay assurance is weak solely due to >100d staleness, aligned with the 10-coin stale-report cohort.",
  },
  "usde-ethena": {
    codes: ["periodic-reconciliation:report-unknown-liability-reconciliation"],
    reason:
      "2026-12-25 Operator ruling S3-D8: attestation-only supervision withdrawn to none; recurring monthly issuer-operated supply-vs-backing reconciliation confirmed live (2026-11-29 snapshot published 2026-12-10) while proofOfReserves.latestReport keeps reserve-lockstep metadata.",
  },
  "usdf-falcon": {
    codes: ["attestation-only:weak-report-method"],
    reason:
      "2026-12-25 Operator ruling S3-D8: periodic reconciliation withdrawn to unknown; attestation-only supervision aligned with the stale-report cohort on HT Digital's 2026-04-30 ISAE 3000 report while latestReport retains the historical API composition lockstep.",
  },
  "usdon-ondo": {
    codes: ["attestation-only:missing-por", "periodic-reconciliation:missing-por"],
    reason:
      "Mint record cites recurring dated Ankura reports covering USDon on all three chains; add the missing proofOfReserves block rather than withdrawing credit.",
  },
  "usdsui-sui": {
    codes: ["continuous-reconciliation:overlay-assurance-weak"],
    reason:
      "2026-12-25 Operator ruling S3-D8 (EURCV D33 precedent): Bridge's live transparency API (transparency.bridge.xyz/v0/stablecoins/usd_sui, 2026-12-25T22:50:46Z) continuously reconciles supply vs reserves; overlay assurance stays weak solely due to absence of independent financial assurance.",
  },
  "usg-tangent": {
    codes: ["continuous-reconciliation:no-por-or-live-adapter"],
    reason:
      "Pinned whole-book on-chain census of 21 markets; no live reserve adapter exists yet, which is all the static guard observes.",
  },
  "usx-solstice": {
    codes: ["periodic-reconciliation:report-no-liability-reconciliation"],
    reason:
      "2026-12-25 Operator ruling S3-D8: attestation-only supervision withdrawn to none; Accountable dashboard API live-verified on 2026-12-25 with active periodic reserve-vs-supply points through 2026-12-14 ($188.08M vs $185.55M USX) while proofOfReserves retains reserve-lockstep metadata.",
  },
};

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
  "apxusd-apyx": [
    "attestation-only:undated-attestation-por",
    "periodic-reconciliation:undated-attestation-por",
  ],
  "audf-forte": ["periodic-reconciliation:report-no-liability-reconciliation"],
  "audm-macropod": [
    "attestation-only:self-reported-por",
    "attestation-only:weak-report-method",
  ],
  "brlv-crown": [
    "attestation-only:self-reported-por",
    "attestation-only:weak-report-method",
  ],
  "cadc-cad-coin": [
    "attestation-only:self-reported-por",
    "attestation-only:weak-report-method",
    "attestation-only:overlay-assurance-unavailable",
    "periodic-reconciliation:report-no-liability-reconciliation",
    "periodic-reconciliation:overlay-assurance-unavailable",
  ],
  "eure-monerium": ["inferred-periodic-reconciliation:overlay-assurance-unavailable"],
  "gbpe-monerium": ["inferred-periodic-reconciliation:overlay-assurance-unavailable"],
  "gldt-gold-dao": ["periodic-reconciliation:report-no-liability-reconciliation"],
  "hbusdt-hyperbeat": ["attestation-only:self-reported-por"],
  "mf-one-midas": [
    "attestation-only:self-reported-por",
    "attestation-only:weak-report-method",
  ],
  "mglo-midas-fasanara": ["attestation-only:self-reported-por"],
  "mglobal-midas-fasanara": ["attestation-only:self-reported-por"],
  "mxne-real-mxn": ["periodic-reconciliation:report-unknown-liability-reconciliation"],
  "nusd-neutrl": ["attestation-only:missing-por"],
  "susd-solayer": ["continuous-reconciliation:no-por-or-live-adapter"],
  "syrupusdc-maple": [
    "attestation-only:weak-report-method",
    "periodic-reconciliation:report-unknown-liability-reconciliation",
  ],
  "syrupusdt-maple": [
    "attestation-only:undated-attestation-por",
    "attestation-only:weak-report-method",
  ],
  "usdp-parallel": ["attestation-only:missing-por"],
};

export function evaluateMintAssuranceBaseline(
  findings: readonly MintAssuranceContradictionFinding[],
  baseline: Readonly<Record<string, readonly MintAssuranceContradictionCode[]>> = MINT_ASSURANCE_CONTRADICTION_BASELINE,
  exceptions: Readonly<Record<string, MintAssuranceReviewedException>> =
    baseline === MINT_ASSURANCE_CONTRADICTION_BASELINE ? MINT_ASSURANCE_REVIEWED_EXCEPTIONS : {},
): string[] {
  const messages: string[] = [];
  const findingById = new Map(findings.map((finding) => [finding.assetId, finding]));

  for (const assetId of Object.keys(exceptions).sort()) {
    const entry = exceptions[assetId]!;
    if (baseline[assetId] !== undefined) {
      messages.push(
        `${assetId}: listed in both MINT_ASSURANCE_CONTRADICTION_BASELINE and MINT_ASSURANCE_REVIEWED_EXCEPTIONS`,
      );
    }
    if (!entry.reason.trim()) {
      messages.push(`${assetId}: MINT_ASSURANCE_REVIEWED_EXCEPTIONS entry requires a non-empty reason`);
    }
  }

  for (const finding of findings) {
    const exception = exceptions[finding.assetId];
    const allowed = baseline[finding.assetId] ?? exception?.codes;
    if (!allowed) {
      messages.push(
        `${finding.assetId}: new mint-vs-assurance contradiction (${finding.codes.join(", ")}) — mint reconciliation requires liability-matching backing evidence and attestation-only supervision requires dated independent assurance`,
      );
      continue;
    }
    const allowedSet = new Set(allowed);
    const added = finding.codes.filter((code) => !allowedSet.has(code));
    if (added.length > 0) {
      const target = exception && !baseline[finding.assetId] ? "reviewed exception" : "pending #945 baseline";
      messages.push(
        `${finding.assetId}: new mint-vs-assurance contradiction code(s) (${added.join(", ")}) beyond ${target}`,
      );
    }
  }

  for (const [label, map] of [
    ["MINT_ASSURANCE_CONTRADICTION_BASELINE", baseline],
    [
      "MINT_ASSURANCE_REVIEWED_EXCEPTIONS",
      Object.fromEntries(Object.entries(exceptions).map(([id, entry]) => [id, entry.codes])),
    ],
  ] as const) {
    for (const assetId of Object.keys(map).sort()) {
      const expected = map[assetId]!;
      const current = findingById.get(assetId);
      if (!current) {
        messages.push(
          `${assetId}: mint-vs-assurance contradiction resolved — remove from ${label} to tighten the ratchet`,
        );
        continue;
      }
      const currentSet = new Set(current.codes);
      const resolved = expected.filter((code) => !currentSet.has(code));
      if (resolved.length > 0) {
        messages.push(
          `${assetId}: resolved mint-vs-assurance code(s) (${resolved.join(", ")}) — remove from ${label} to tighten the ratchet`,
        );
      }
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
