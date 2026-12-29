import type { V9LaneAdminEventFamily } from "../../types/safety-score-v9-incidents";

type LaneNoReviewedEmitterReason =
  | "no-reviewed-inventory"
  | "invalid-inventory-lane"
  | "contributor-mismatch"
  | "contributor-without-emitter"
  | "emitter-pin-not-decoded"
  | "emitter-abi-basis-unverified"
  | "emitter-abi-events-empty"
  | "abi-not-covered"
  | "lookback-below-floor";

interface LaneEmitterAbiBasis {
  kind: "verified-source" | "same-runtime-code" | "same-verified-type";
  chain: string;
  address: string;
  runtimeIdentity: string;
  verifiedSourceUrl: string;
}

interface LaneEmitterEntry {
  address: string;
  expectedRuntimeCodeSha256: string;
  families: readonly V9LaneAdminEventFamily[];
  chain?: string;
}

interface LaneEmitterProvenanceEntry {
  address: string;
  role: "route-deployment" | "governed-contract";
  label: string;
  chain: string;
  observedBlock: number;
  observedAt: string;
  abiBasis: LaneEmitterAbiBasis;
}

interface LaneEmitterDescriptorRow {
  subjectDeploymentKey: string;
  emitters: readonly LaneEmitterEntry[];
  lookbackBlocks: number;
  provenance: {
    assetIds: readonly string[];
    controlIds: readonly string[];
    rail: string;
    reviewedAt: string;
    contributors: readonly {
      controlId: string;
      emitterAddresses: readonly string[];
    }[];
    emitters: readonly LaneEmitterProvenanceEntry[];
  };
}

interface LaneEmitterNoReviewedEntry {
  subjectDeploymentKey: string;
  reason: LaneNoReviewedEmitterReason;
  assetIds: readonly string[];
  controlIds: readonly string[];
  unpinnedControlIds?: readonly string[];
  uncoveredEvents?: readonly string[];
}

interface LaneEmitterPilotLane {
  subjectDeploymentKey: string;
  assetIds: readonly string[];
  rail: string;
  lookbackBlocks: number | null;
  admission: { admitted: boolean; reason: LaneNoReviewedEmitterReason | null };
  contributors: readonly { controlId: string; emitterAddresses: readonly string[] }[];
  emitters: readonly {
    address: string;
    chain: string;
    role: "route-deployment" | "governed-contract";
    label: string;
    observedBlock: number;
    observedAt: string;
    runtimeIdentity: string;
    abiBasis: LaneEmitterAbiBasis;
    adminEvents: readonly string[];
    screenedFamilies: readonly string[];
    unscreenedEvents: readonly string[];
  }[];
  uncoveredEvents: readonly string[];
}

interface LaneEmitterDescriptorsAsset {
  schemaVersion: 1;
  policy: {
    laneIdentity: "bridge-route-deployment";
    runtimeHashConvention: "sha256-decoded-runtime-bytes";
    runtimeIdentityAdmission: string;
    lookbackFloorBlocks: number;
    families: readonly V9LaneAdminEventFamily[];
    notes: readonly string[];
  };
  summary: {
    lanes: number;
    covered: number;
    noReviewedEmitter: number;
    noReviewedEmitterByReason: Readonly<Record<LaneNoReviewedEmitterReason, number>>;
    lanesNonEvm: number;
    controls: {
      bridge: { total: number; withoutController: number };
      routeOnly: { total: number; withoutController: number };
      mint: { total: number; withoutController: number };
      routeRefs: { total: number; nonEvm: number; malformed: number };
    };
    sidecars: { riskReview: number; mintAuthority: number };
    inventory: {
      reviewedAt: string;
      pilotLanes: number;
      pilotEmitters: number;
      admittedLanes: number;
      uncoveredEvents: readonly string[];
    };
  };
  descriptors: readonly LaneEmitterDescriptorRow[];
  noReviewedEmitter: readonly LaneEmitterNoReviewedEntry[];
  pilot: readonly LaneEmitterPilotLane[];
}

declare const laneEmitterDescriptorsAsset: LaneEmitterDescriptorsAsset;
export default laneEmitterDescriptorsAsset;
