interface LaneEmitterEntry {
  address: string;
  expectedRuntimeCodeSha256: string;
  families: string[];
  chain?: string;
}

interface LaneEmitterProvenanceEntry {
  address: string;
  role: "route-deployment" | "governed-contract";
  label: string;
  chain: string;
  observedBlock: number;
  observedAt: string;
  abiBasis: {
    kind: "verified-source" | "same-runtime-code" | "same-verified-type";
    chain: string;
    address: string;
    runtimeIdentity: string;
    verifiedSourceUrl: string;
  };
}

interface LaneEmitterDescriptorRow {
  subjectDeploymentKey: string;
  emitters: LaneEmitterEntry[];
  lookbackBlocks: number;
  provenance: {
    assetIds: string[];
    controlIds: string[];
    rail: string;
    reviewedAt: string;
    contributors: Array<{
      controlId: string;
      emitterAddresses: string[];
    }>;
    emitters: LaneEmitterProvenanceEntry[];
  };
}

interface LaneEmitterNoReviewedEntry {
  subjectDeploymentKey: string;
  assetIds: string[];
  reason: string;
}

interface LaneEmitterDescriptorsAsset {
  schemaVersion: 1;
  policy: {
    laneIdentity: string;
    runtimeHashConvention: string;
    runtimeIdentityAdmission: string;
    lookbackFloorBlocks: number;
    families: string[];
  };
  summary: {
    lanes: number;
    covered: number;
    noReviewedEmitter: number;
    noReviewedEmitterByReason: Record<string, number>;
    lanesNonEvm: number;
  };
  descriptors: LaneEmitterDescriptorRow[];
  noReviewedEmitter: LaneEmitterNoReviewedEntry[];
  pilot: LaneEmitterDescriptorRow[];
}

declare const laneEmitterDescriptorsAsset: LaneEmitterDescriptorsAsset;
export default laneEmitterDescriptorsAsset;
