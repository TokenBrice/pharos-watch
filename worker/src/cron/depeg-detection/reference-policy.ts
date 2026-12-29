// Compatibility for sync-stablecoins until its pricing imports move to the Worker library.
export {
  attachDetectionReferenceContext,
  isIndependentDexObservation,
  knownPrimaryUpstreamKeys,
  selectedKnownUpstreamKeys,
} from "../../lib/peg-reference-admission/reference-policy";
