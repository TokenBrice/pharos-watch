interface ShockCoverageBranchContribution {
  branchIndex: number;
  stressLiquidatableDebt: string;
  stressPoolOffsetDebt: string;
  stressLiquidationCoverageRatio: number;
}

interface ShockCoverageMeasurementEntry {
  journalPath: string;
  journalSha256: string;
  assetId: string;
  archetype: string;
  family: string;
  applicability: "measured" | "not-measured";
  failureReason: string | null;
  complete: boolean;
  blockers: string[];
  exactReplayPassed: boolean;
  replayVerification: {
    attestationPath: string;
    attestedAt: string;
    toolPath: string;
    toolVersion: string;
    mode: "offline-byte-identical";
    callsConsumed: number;
    codePinsConsumed: number;
  } | null;
  block: {
    number: number;
    hash: string;
    timestampUnix: number;
    timestampIso: string;
  };
  sourcePin: {
    repository: string;
    commit: string;
    liquidationContractPath: string;
  };
  shockPolicy: {
    scoreShockFractionPpm: number;
    sensitivityShockFractionsPpm: number[];
    debtReconciliationTolerancePpm: number;
  };
  measuredFacts: {
    applicability?: "measured" | "not-measured";
    failureReason?: string | null;
    stressShockFraction: number | null;
    stressLiquidatableDebt: string | null;
    stressPoolOffsetDebt: string | null;
    stressLiquidationCoverageRatio: number | null;
    branchContributions: ShockCoverageBranchContribution[];
  };
  codePins: Array<{
    name: string;
    address: string;
    role: string;
    codeHash: string;
  }>;
}

interface ShockCoverageMeasurementsAsset {
  schemaVersion: 1;
  kind: "safety-score-v9-shock-coverage-registry";
  measurements: ShockCoverageMeasurementEntry[];
}

declare const shockCoverageMeasurementsAsset: ShockCoverageMeasurementsAsset;
export default shockCoverageMeasurementsAsset;
