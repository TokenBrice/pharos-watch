import { isRecord, stringValue } from "@shared/lib/type-guards";

import type {
  MintAuthorityClientControlSummary,
  MintAuthorityClientSummary,
} from "@shared/types/stablecoin-client-meta";
import { buildExplorerUrl } from "@shared/lib/explorer";
import { formatAddress } from "@shared/lib/format";
import { RESEARCH_REVIEW_CONFIDENCE_LABELS } from "@shared/lib/classification";
import { CLIENT_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/client-registry";
import { buildStablecoinUrl } from "@shared/lib/urls";
import {
  resolveMintAuthorityScoreDisplay,
  resolveNoPrivilegedMintDisplay,
  type MintAuthorityScoreDisplay,
  type PublishedMintComponent,
} from "@/lib/mint-authority-display";
import { buildMintAuthorityVerdict, formatMintTimelockDelay } from "@/lib/mint-authority-verdict";
import type { StablecoinDetailCoinMeta } from "@/lib/stablecoin-detail-client-coin";
import type { SafetyScoreV9IssuanceSummary } from "@shared/types/safety-score-v9-public-breakdowns";
import { normalizeDeploymentId } from "@shared/types/deployment-id";
import { selectMintAuthorityDetailControls } from "@/lib/stablecoin-detail-mint-authority-client";
import { processReasonStatus } from "@/lib/mint-issuance-diagnostics";
import { isNoPrivilegedMintPosture } from "@shared/lib/safety-score-v9/mint-posture";

/**
 * A single externally-owned key is presented as unverifiable custody unless the
 * review carries an MPC or HSM attestation. Safety 9.1 keeps the label local:
 * it is a description of the curated control row, not a score input.
 */
const EOA_UNVERIFIED_CUSTODY_LABEL = "Single-key address - custody unverifiable";

export type MintAuthorityDetailStatus = "reviewed" | "not-reviewed";

export type MintAuthorityPostureTone = "minimized" | "neutral" | "elevated";

export interface MintAuthorityDetailSourceViewModel {
  label: string;
  url: string;
}

export type MintAuthorityProcessDiagnosticViewModel = SafetyScoreV9IssuanceSummary["diagnostics"][number] & {
  key: string;
  statusLabel: "Missing evidence" | "Failed screen" | "Failed gate" | "Analytical note";
};

export interface MintAuthorityProcessMetricViewModel {
  label: string;
  value: string;
}

export interface MintAuthorityDetailControlViewModel {
  key: string;
  label: string;
  /** Raw bounded `role` key ("minter-admin", "timelock", …) for role-first rail labels. */
  roleKey: string;
  roleLabel: string;
  /** Raw bounded key ("multisig", "safe", "eoa", …) for glyph dispatch. */
  authorityTypeKey: string;
  authorityTypeLabel: string;
  /** Numeric threshold/signers when published, for signer-dot rendering. */
  threshold: number | null;
  signerCount: number | null;
  directMintAbilityLabel: string;
  locationLabel: string;
  fullLocationLabel: string;
  addressUrl: string | null;
  securitySetupLabel: string;
  thresholdLabel: string | null;
  timelockLabel: string | null;
  capDescription: string | null;
  modulesOrGuardsLabel: string | null;
  custodyLabel: string | null;
  processDiagnostics: MintAuthorityProcessDiagnosticViewModel[];
}

export interface MintAuthorityDetailScoreCapViewModel {
  kind: string;
  label: string;
  limitLabel: string;
  reason: string;
}

export interface MintAuthorityDetailIncidentViewModel {
  date: string;
  status: "active" | "resolved";
  resolvedAt: string | null;
  summary: string;
  sources: MintAuthorityDetailSourceViewModel[];
}

/**
 * Safety 9.1: the detail card renders the published V9 mint component. The
 * retired standalone engine's route/controller/bounds/posture decomposition,
 * confidence cap and weakest-control trace have no counterpart in the control
 * pillar, so the card shows what the pillar actually publishes: the graded
 * component, its posture band, and the structural caps the posture raised.
 */
export interface MintAuthorityDetailScoreViewModel {
  /** Missing publication is unavailable, not a settled NR component. */
  publicationAvailable: boolean;
  publicationPending?: boolean;
  score: number | null;
  scoreLabel: string;
  compactLabel: string;
  /** Published posture band key ("hardened" … "exposed" | "nr") for the band ladder. */
  bandKey: string;
  bandLabel: string;
  postureLabel: string;
  badgeClassName: string;
  textClassName: string;
  detail: string;
  caps: MintAuthorityDetailScoreCapViewModel[];
}

/** Parent whose mint authority governs a wrapper's or variant's underlying supply. */
export interface MintAuthorityInheritanceViewModel {
  symbol: string;
  /** The parent's Mint Authority module. */
  href: string;
}

export interface MintAuthorityDetailViewModel {
  status: MintAuthorityDetailStatus;
  reviewLabel: string;
  mintPathLabel: string;
  /** Passport-short projection of the mint path (hero strip width budget). */
  mintPathShortLabel: string;
  authorityPostureLabel: string;
  authorityPostureTone: MintAuthorityPostureTone;
  confidenceLabel: string;
  confidenceVerified: boolean;
  /**
   * Summary-layer verdict (≤25 words, no raw identifiers): the authored
   * `headline` when present, otherwise generated from structured fields.
   * Null when no review exists.
   */
  verdict: string | null;
  /** Authored reviewer narrative; folded behind "Review notes". */
  summary: string;
  inheritedFrom: MintAuthorityInheritanceViewModel | null;
  controls: MintAuthorityDetailControlViewModel[];
  totalControlCount?: number;
  controlCensusUrl?: string;
  sources: MintAuthorityDetailSourceViewModel[];
  score: MintAuthorityDetailScoreViewModel | null;
  reviewedAt: string | null;
  mintIncidents: MintAuthorityDetailIncidentViewModel[];
  sourceFreeRationale: string | null;
  unresolvedQuestions: string[];
  processDiagnostics: MintAuthorityProcessDiagnosticViewModel[];
  processMetrics: MintAuthorityProcessMetricViewModel[];
}

const NOT_REVIEWED_MINT_AUTHORITY: MintAuthorityDetailViewModel = {
  status: "not-reviewed",
  reviewLabel: "Not reviewed by Pharos",
  mintPathLabel: "Unknown",
  mintPathShortLabel: "Unknown",
  authorityPostureLabel: "Unknown",
  authorityPostureTone: "neutral",
  confidenceLabel: "Not reviewed",
  confidenceVerified: false,
  verdict: null,
  summary:
    "Pharos has not published a mint authority review for this stablecoin yet. Unknown does not mean no privileged mint authority.",
  inheritedFrom: null,
  controls: [],
  sources: [],
  score: null,
  reviewedAt: null,
  mintIncidents: [],
  sourceFreeRationale: null,
  unresolvedQuestions: [],
  processDiagnostics: [],
  processMetrics: [],
};

const MINT_PATH_LABELS: Record<string, string> = {
  "immutable-user-collateralized": "Immutable user-collateralized",
  "user-collateralized-governed": "User-collateralized, governed",
  "issuer-direct-mint": "Issuer direct mint",
  "permissioned-minter": "Permissioned minter",
  "offchain-attested-minter": "Off-chain attested minter",
  "facilitator-bucket-mint": "Facilitator bucket mint",
  "amo-or-custodian-hybrid": "AMO or custodian hybrid",
  "bridge-or-oft-synthetic": "Bridge or OFT synthetic",
  "m0-permissioned-minter": "M0 permissioned minter",
  "wrapped-or-variant-inherited": "Wrapped or inherited",
  unknown: "Unknown",
};

// Hero passport-strip projection of MINT_PATH_LABELS — authored-short for the
// strip's one-line width budget. The MintAuthoritySection card and the
// passport aria-label keep the full labels.
const MINT_PATH_PASSPORT_LABELS: Record<string, string> = {
  "immutable-user-collateralized": "Immutable CDP",
  "user-collateralized-governed": "Governed CDP",
  "issuer-direct-mint": "Issuer direct",
  "permissioned-minter": "Permissioned",
  "offchain-attested-minter": "Attested minter",
  "facilitator-bucket-mint": "Facilitator",
  "amo-or-custodian-hybrid": "AMO hybrid",
  "bridge-or-oft-synthetic": "Bridge synthetic",
  "m0-permissioned-minter": "M0 minter",
  "wrapped-or-variant-inherited": "Wrapped / inherited",
  unknown: "Unknown",
};

const AUTHORITY_POSTURE_LABELS: Record<string, string> = {
  "none-resolved": "No privileged minter",
  "none-resolved-mint": "No privileged mint path",
  "bounded-admin": "Bounded admin",
  "partially-bounded-admin": "Partially bounded admin",
  "unbounded-reconciled": "Unbounded, reconciled or prudentially supervised",
  "unbounded-governed": "Unbounded, governance-delayed",
  "unbounded-veto-guarded": "Unbounded, veto-guarded",
  "unbounded-operationally-governed": "Unbounded, operationally governed",
  "concentrated-admin": "Concentrated admin",
  "collateral-gated": "Collateral-gated admin",
  "unbounded-adverse": "Unbounded, adverse authority",
  compromised: "Compromised (active incident)",
  unknown: "Unknown",
};

const AUTHORITY_POSTURE_TONES: Record<string, MintAuthorityPostureTone> = {
  "none-resolved": "minimized",
  // Same tone as `none-resolved`: the finding about the mint path is identical,
  // only its scope is narrower. Other control domains carry their own signals.
  "none-resolved-mint": "minimized",
  "bounded-admin": "minimized",
  "partially-bounded-admin": "neutral",
  // Reconciliation or prudential supervision is real, but neither imposes
  // an economic issuance bound.
  "unbounded-reconciled": "elevated",
  "unbounded-governed": "neutral",
  "unbounded-veto-guarded": "neutral",
  "unbounded-operationally-governed": "neutral",
  "concentrated-admin": "elevated",
  "collateral-gated": "elevated",
  "unbounded-adverse": "elevated",
  compromised: "elevated",
  unknown: "neutral",
};

const CONTROL_ROLE_LABELS: Record<string, string> = {
  "direct-minter": "Direct minter",
  "minter-admin": "Minter admin",
  facilitator: "Facilitator",
  "bucket-admin": "Bucket admin",
  "cap-admin": "Cap admin",
  "proxy-admin": "Proxy admin",
  "bridge-admin": "Bridge admin",
  timelock: "Timelock",
  governor: "Governor",
  "backend-signer": "Backend signer",
  custodian: "Custodian",
  wrapper: "Wrapper",
  other: "Other",
  unknown: "Unknown",
};

const AUTHORITY_TYPE_LABELS: Record<string, string> = {
  safe: "Safe",
  multisig: "Multisig",
  eoa: "Externally owned account",
  timelock: "Timelock",
  "dao-governor": "DAO governor",
  contract: "Contract",
  "issuer-backend": "Issuer backend",
  "validator-quorum": "Validator quorum",
  bridge: "Bridge",
  custodian: "Custodian",
  none: "None",
  unknown: "Unknown",
};

const DIRECT_MINT_ABILITY_LABELS: Record<string, string> = {
  direct: "Direct",
  "cap-limited": "Cap-limited",
  "can-authorize": "Can authorize",
  "upgrade-only": "Upgrade-only",
  "parameter-only": "Parameter-only",
  none: "None",
  unknown: "Unknown",
};

const MODULES_OR_GUARDS_LABELS: Record<string, string> = {
  "none-detected": "No modules or guards detected",
  present: "Modules or guards present",
  unknown: "Modules or guards unknown",
  "not-applicable": "Not applicable",
};

const MODULES_OR_GUARDS_AUTHORITY_TYPES = new Set(["safe", "multisig", "unknown"]);

function labelFromMap(value: string | null | undefined, labels: Readonly<Record<string, string>>): string {
  const key = value;
  if (!key) return "Unknown";
  return (
    labels[key] ??
    key
      .split("-")
      .map((part) => {
        const upper = part.toUpperCase();
        if (["AMO", "DAO", "EOA", "M0", "OFT"].includes(upper)) return upper;
        return `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`;
      })
      .join(" ")
  );
}

function formatThreshold(threshold: number | null, signerCount: number | null): string | null {
  if (threshold == null && signerCount == null) return null;
  if (threshold != null && signerCount != null) return `${threshold}/${signerCount} threshold`;
  if (threshold != null) return `${threshold} threshold`;
  return `${signerCount} signers`;
}

function formatTimelock(seconds: number | null): string | null {
  if (seconds == null || seconds < 0) return null;
  return seconds === 0 ? "No timelock" : `${formatMintTimelockDelay(seconds)} timelock`;
}

function postureToneFrom(value: string): MintAuthorityPostureTone {
  return AUTHORITY_POSTURE_TONES[value] ?? "neutral";
}

function formatModulesOrGuardsLabel(
  authorityType: MintAuthorityClientControlSummary["authorityType"],
  modulesOrGuardsStatus: MintAuthorityClientControlSummary["modulesOrGuardsStatus"],
): string | null {
  if (!modulesOrGuardsStatus || modulesOrGuardsStatus === "not-applicable") return null;
  if (!MODULES_OR_GUARDS_AUTHORITY_TYPES.has(authorityType)) return null;
  return labelFromMap(modulesOrGuardsStatus, MODULES_OR_GUARDS_LABELS);
}

function buildMintIncidentViewModels(
  incidents: MintAuthorityClientSummary["mintIncidents"],
): MintAuthorityDetailIncidentViewModel[] {
  // Newest first: the callout leads with the most recent incident.
  return (incidents ?? [])
    .map((incident) => ({
      date: incident.date,
      status: incident.status,
      resolvedAt: incident.resolvedAt ?? null,
      summary: incident.summary,
      sources: incident.sources,
    }))
    .sort((a, b) => b.date.localeCompare(a.date));
}

/** Mint-relevant structural caps published on the V9 card. */
const MINT_CAP_KIND_LABELS: Record<string, string> = {
  "signal:centralized-mint:critical": "Centralized mint (critical)",
  "signal:centralized-mint:high": "Centralized mint (high)",
  "signal:centralized-mint:moderate": "Centralized mint (moderate)",
  "signal:centralized-mint:low": "Centralized mint (low)",
  "signal:active-control-incident:critical": "Active control incident",
  "signal:unreviewed-upgrade:high": "Unreviewed upgrade authority",
};

export interface PublishedMintCap {
  kind: string;
  limit: number;
  reason: string;
}

function buildMintAuthorityScoreViewModel(
  display: MintAuthorityScoreDisplay,
  caps: readonly PublishedMintCap[],
  publicationAvailable: boolean,
  publicationPending = false,
): MintAuthorityDetailScoreViewModel {
  const missingLabel = publicationPending ? "Loading" : "Unavailable";
  return {
    publicationAvailable,
    publicationPending,
    score: display.score,
    scoreLabel: publicationAvailable ? display.scoreLabel : missingLabel,
    compactLabel: publicationAvailable
      ? display.compactLabel
      : publicationPending ? "Mint score loading" : "Mint score unavailable",
    bandKey: display.bandKey,
    bandLabel: publicationAvailable ? display.bandLabel : missingLabel,
    postureLabel: labelFromMap(display.posture, AUTHORITY_POSTURE_LABELS),
    badgeClassName: display.badgeClassName,
    textClassName: display.textClassName,
    detail: publicationAvailable
      ? display.detail
      : publicationPending
        ? "The current Safety Score publication is loading; reviewed mint authority evidence is shown below."
        : "The current Safety Score publication is unavailable; reviewed mint authority evidence remains available.",
    caps: caps
      .filter((cap) => Object.hasOwn(MINT_CAP_KIND_LABELS, cap.kind))
      .map((cap) => ({
        kind: cap.kind,
        label: MINT_CAP_KIND_LABELS[cap.kind]!,
        limitLabel: `<= ${cap.limit}`,
        reason: cap.reason,
      })),
  };
}

function buildMintAuthorityControlViewModel(
  control: MintAuthorityClientControlSummary,
  index: number,
): MintAuthorityDetailControlViewModel {
  const label = control.label;
  const chain = control.chain ?? null;
  const address = control.address ?? null;
  const thresholdLabel = formatThreshold(control.threshold ?? null, control.signerCount ?? null);
  const authorityTypeLabel = labelFromMap(control.authorityType, AUTHORITY_TYPE_LABELS);
  const custodyAttestationLabel = formatMintAuthorityCustodyAttestation(control.keyCustodyAttestation);
  const locationLabel =
    [chain, address ? formatAddress(address, 8, 6) : null].filter(Boolean).join(" / ") || "No address published";
  const fullLocationLabel = [chain, address].filter(Boolean).join(" / ") || "No address published";
  const addressUrl = address
    ? buildExplorerUrl({ chainKey: chain ?? undefined, entityType: "address", value: address })
    : null;

  return {
    key: `${label}:${chain ?? "no-chain"}:${address ?? index}`,
    label,
    roleKey: control.role,
    roleLabel: labelFromMap(control.role, CONTROL_ROLE_LABELS),
    authorityTypeKey: control.authorityType,
    authorityTypeLabel,
    threshold: control.threshold ?? null,
    signerCount: control.signerCount ?? null,
    directMintAbilityLabel: labelFromMap(control.directMintAbility, DIRECT_MINT_ABILITY_LABELS),
    locationLabel,
    fullLocationLabel,
    addressUrl,
    securitySetupLabel: thresholdLabel ? `${authorityTypeLabel}, ${thresholdLabel}` : authorityTypeLabel,
    thresholdLabel,
    timelockLabel: formatTimelock(control.timelockDelaySec ?? null),
    capDescription: control.capDescription ?? null,
    modulesOrGuardsLabel: formatModulesOrGuardsLabel(control.authorityType, control.modulesOrGuardsStatus),
    custodyLabel: custodyAttestationLabel
      ? custodyAttestationLabel
      : control.authorityType === "eoa"
        ? EOA_UNVERIFIED_CUSTODY_LABEL
        : null,
    processDiagnostics: [],
  };
}

/** The published V9 mint projection the detail card renders. */
export interface PublishedMintProjection {
  mint: PublishedMintComponent | null;
  caps: readonly PublishedMintCap[];
  issuanceSummary?: SafetyScoreV9IssuanceSummary | null;
}

/**
 * Measured issuance-process values, shown under the grouped diagnostics. The
 * governance `incompleteReasonCounts` are not projected: they count distinct
 * reason strings on a different basis from the published diagnostic findings
 * (GHO: economic reach 24 reasons vs 28 findings), so printing both made the
 * fold contradict itself. The grouped diagnostics are the one reason ledger.
 */
function projectProcessMetrics(summary: SafetyScoreV9IssuanceSummary | null | undefined): MintAuthorityProcessMetricViewModel[] {
  const metrics: MintAuthorityProcessMetricViewModel[] = [];
  if (summary?.governance) {
    const governance = summary.governance;
    metrics.push({ label: "Actual governed-path delay", value: governance.minUnavoidableDelaySec === null ? "Unproved" : `${governance.minUnavoidableDelaySec} s` });
    const concentration = governance.votingControl.largestSingleControllerShareBps;
    metrics.push({ label: "Largest single voting controller", value: concentration === null ? "Unproved" : `${concentration / 100}% (diagnostic, not a concentration cap)` });
  }
  if (summary?.process) {
    const process = summary.process;
    metrics.push(
      { label: "Execution members matched", value: `${process.matchedMemberCount} / ${process.memberCount}; ${process.unknownMemberCount} unknown` },
      { label: "Envelope-transition paths", value: `${process.envelopeTransitionPathCount}` },
      { label: "Funded recurring keeper paths", value: `${process.fundedKeeperRecurringPathCount} / ${process.keeperRecurringPathCount}` },
      { label: "Envelope-raise public delay", value: process.envelopeTransitionPathCount === 0
        ? "Not applicable (no envelope-transition paths)"
        : process.minEnvelopeRaisePublicDelaySec === null ? "Unproved" : `${process.minEnvelopeRaisePublicDelaySec} s` },
      { label: "Minimum recurring keeper interval", value: process.fundedKeeperRecurringPathCount === 0
        ? "Not applicable (no funded recurring paths)"
        : process.minKeeperRecurringIntervalSec === null ? "Unproved" : `${process.minKeeperRecurringIntervalSec} s` },
    );
    for (const [label, measured, units] of [
      ["Max annual interest growth", process.maxAnnualInterestGrowthPpm, "ppm / year"],
      ["Max proportional keeper reward", process.maxKeeperProportionalRewardPpm, "ppm"],
      ["Max fixed keeper award / native supply", process.maxKeeperFixedRewardSupplyPpm, "ppm"],
      ["Max repeat awards / native supply", process.maxKeeperRepeatRewardSupplyPpmPer86400Sec, "ppm / 86400 s"],
      ["Discretionary public delay", process.minDiscretionaryPublicDelaySec, "s"],
      ["Actual operational exercise delay", process.minOperationalExerciseDelaySec, "s"],
    ] as const) metrics.push({ label, value: measured === null ? "Unproved" : `${measured} ${units}` });
  }
  return metrics;
}

export function buildMintAuthorityDetailViewModel(
  coin: StablecoinDetailCoinMeta,
  published?: PublishedMintProjection | null,
  /** The publication's first read is in flight (the prerender included): pending, not unavailable. */
  { publicationPending = false }: { publicationPending?: boolean } = {},
): MintAuthorityDetailViewModel {
  const candidate = coin.mintAuthoritySummary;
  const summary = published?.issuanceSummary;
  const diagnostics: MintAuthorityProcessDiagnosticViewModel[] = (summary?.diagnostics ?? []).map((diagnostic) => ({
    ...diagnostic,
    key: JSON.stringify([diagnostic.gate, diagnostic.code, diagnostic.classId, diagnostic.field]),
    statusLabel: processReasonStatus(diagnostic.code),
  }));
  if (!candidate) return {
    ...NOT_REVIEWED_MINT_AUTHORITY, processDiagnostics: diagnostics,
    processMetrics: projectProcessMetrics(summary),
  };

  // The producer flattens review.sources / review.reviewedAt and per-control /
  // per-incident sources onto the top-level summary, so there is no nested review
  // object to read here.
  const sources = candidate.sources ?? [];
  const mintIncidents = buildMintIncidentViewModels(candidate.mintIncidents);
  const matchedControlRefs = new Set<string>();
  const controls = selectMintAuthorityDetailControls(candidate.controls ?? []);
  const totalControlCount = candidate.totalControlCount ?? candidate.controls?.length ?? 0;
  const controlViewModels = controls.map((control, index) => {
    const viewModel = buildMintAuthorityControlViewModel(control, index);
    const ref = normalizeDeploymentId(`${control.chain ?? ""}:${control.address ?? ""}`);
    if (ref) matchedControlRefs.add(ref);
    return {
      ...viewModel,
      processDiagnostics: diagnostics.filter((diagnostic) => diagnostic.controlRefs.includes(ref)),
    };
  });
  // No published native component plus a reviewed "no privileged mint"
  // posture is a finding (Hardened), not a missing score.
  const scoreDisplay = published != null && published.mint == null && isNoPrivilegedMintPosture(candidate.authorityPosture)
    ? resolveNoPrivilegedMintDisplay(candidate.authorityPosture)
    : resolveMintAuthorityScoreDisplay(published?.mint);
  const score = buildMintAuthorityScoreViewModel(
    scoreDisplay,
    published?.caps ?? [],
    published != null,
    publicationPending && published == null,
  );
  const parentId = candidate.inheritedFrom ?? null;
  const inheritedFrom = parentId
    ? {
        symbol: CLIENT_TRACKED_META_BY_ID.get(parentId)?.symbol ?? parentId,
        href: buildStablecoinUrl(parentId, "#mint-authority"),
      }
    : null;

  return {
    status: "reviewed",
    reviewLabel: "Reviewed by Pharos",
    mintPathLabel: labelFromMap(candidate.mintPath, MINT_PATH_LABELS),
    mintPathShortLabel: labelFromMap(candidate.mintPath, MINT_PATH_PASSPORT_LABELS),
    authorityPostureLabel: labelFromMap(candidate.authorityPosture, AUTHORITY_POSTURE_LABELS),
    authorityPostureTone: postureToneFrom(candidate.authorityPosture),
    confidenceLabel: labelFromMap(candidate.confidence, RESEARCH_REVIEW_CONFIDENCE_LABELS),
    confidenceVerified: candidate.confidence === "verified",
    verdict: candidate.headline ?? buildMintAuthorityVerdict({
      symbol: coin.symbol,
      bandLabel: scoreDisplay.bandKey === "nr" ? null : scoreDisplay.bandLabel,
      // The header pill and the band ladder already name a published band, so
      // the verdict drops its "<Band> —" prefix and states the mechanism only.
      // An NR component keeps "Not rated —", which spells out the pill's "NR".
      scoreUnavailable: !score.publicationAvailable || scoreDisplay.bandKey !== "nr",
      mintPath: candidate.mintPath,
      authorityPosture: candidate.authorityPosture,
      controls,
      controlsTruncated: totalControlCount > controls.length,
      parentSymbol: inheritedFrom?.symbol ?? null,
    }),
    summary: candidate.summary,
    inheritedFrom,
    controls: controlViewModels,
    ...(totalControlCount > controlViewModels.length ? {
      totalControlCount,
      controlCensusUrl: candidate.controlCensusUrl,
    } : {}),
    processMetrics: projectProcessMetrics(summary),
    processDiagnostics: diagnostics.filter((diagnostic) => diagnostic.controlRefs.some((ref) =>
      ref === null || !matchedControlRefs.has(ref))),
    sources,
    score,
    reviewedAt: candidate.reviewedAt ?? null,
    mintIncidents,
    sourceFreeRationale: candidate.sourceFreeRationale ?? null,
    unresolvedQuestions: candidate.unresolvedQuestions ?? [],
  };
}

/**
 * Whether the module has anything to render: a review, or published issuance
 * diagnostics for an unreviewed coin. When false, `MintAuthoritySection`
 * renders nothing and the page shows its own "Not reviewed" state.
 */
export function hasMintAuthorityModuleData(profile: MintAuthorityDetailViewModel | null | undefined): boolean {
  if (!profile) return false;
  return profile.status === "reviewed" || profile.processDiagnostics.length > 0 || profile.processMetrics.length > 0;
}

function formatMintAuthorityCustodyAttestation(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const kind = stringValue(value.kind);
  if (kind === "mpc") return "MPC-attested custody";
  if (kind === "hsm") return "HSM-attested custody";
  return null;
}
