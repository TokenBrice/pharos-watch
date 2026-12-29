/** Conditional source law; a required guard is never an implicit implementation approval. */
export interface MintBurnSupplyRangeProof {
  law: "paired-supply-zero-transfers-v1";
  mintEvidence: "source-only" | "require-empty";
  guard?: {
    kind: "implementation" | "delegate";
    status: "required-unavailable";
    reason: string;
  } | {
    kind: "implementation" | "delegate";
    status: "pinned";
    slot: string;
    expected: string;
    changeTopic: string;
  };
}

/** Source-reviewed evidence needed before a burn-shaped Transfer changes supply. */
export interface MintBurnSupplyBurnProof {
  range?: MintBurnSupplyRangeProof;
  receiptEvent?: {
    /** External reviewed emitter address; defaults to the configured token address. */
    emitter?: string;
    signature: string;
    topicHash: string;
    topicArity: number;
    dataWords: number;
    accountTopic: number;
    /** Raw-amount 32-byte word index in `log.data` (mutually exclusive with `amountTopic`). */
    amountSlot?: number;
    /** Raw-amount indexed topic slot (mutually exclusive with `amountSlot`). */
    amountTopic?: number;
    /** Require the proof event at the immediate next receipt log in `logIndex` order. */
    adjacency?: "next-log";
  };
  directCalls?: Array<{
    signature: string;
    selector: string;
    dataWords: number;
    amountSlot: number;
    account: "sender" | number;
  }>;
}

export const CONSERVATION_WORD = /^0x[0-9a-fA-F]{64}$/;
export const CONSERVATION_SELECTOR = /^0x[0-9a-f]{8}$/;
export const BONUS_MULTIPLIER_SIGNATURE = "BonusMultiplier(uint256)";

// Conservation event defs extend the config's MintBurnEventDef vocabulary with law-only roles:
// the sidecar owns them, they never reach row parsing, and only the audit consumes them.
export type ConservationAmountEncoding =
  | "transfer-value"
  | "first-data-uint256"
  | "nth-data-uint256"
  | "data-minus-data-uint256";

export interface ConservationEventDef {
  signature: string;
  topicHash: string;
  /** Required for role "sum". */
  direction?: "mint" | "burn";
  /**
   * "sum" (default) contributes the decoded amount to the mint/burn totals; "guard" is
   * shape-validated only and consumed by the reviewed invariant's guards (rebase pairing,
   * saturation, multiplier replay, proxy upgrades).
   */
  role?: "sum" | "guard";
  amountEncoding?: ConservationAmountEncoding;
  dataSlot?: number;
  /** Second data slot for amountEncoding "data-minus-data-uint256" (subtracted from dataSlot). */
  secondDataSlot?: number;
  filterTopic?: {
    index: number;
    value: string;
  };
  /** Expected topics.length; defaults to 3 (the Transfer convention). Non-indexed events use 1. */
  topicArity?: number;
  /** Emitter override; defaults to the configured token address (e.g. the OUSD vault). */
  emitter?: string;
}

/** A pinned boundary read an invariant's guards depend on, declared by the reviewed sidecar entry. */
export interface ConservationBoundaryView {
  name: string;
  address: string;
  call:
    | { kind: "eth_call"; selector: string }
    | { kind: "eth_getStorageAt"; slot: string };
  /** Pinned expected value (0x-hex word or address); a mismatch at either boundary fails the audit closed. */
  expect?: string;
}

/** Runtime parameters of a reviewed alternative conservation law. */
export interface ConservationInvariantParams {
  /** eth_call data selector for the audited supply view; default totalSupply(). */
  supplySelector?: string;
  /** Extra pinned reads at both boundary hashes. */
  boundaryViews?: ConservationBoundaryView[];
}

/**
 * One entry of the generated runtime lookup (`mint-burn-conservation-runtime.generated.json`):
 * the sidecar entry reduced to identity, disposition, reason, and law parameters. The Worker
 * bundles only this shape; `scripts/maintenance/generate-mint-burn-conservation-runtime.ts`
 * owns the projection and byte format, and `conservationOnlyEvents`/`invariantParams` pass
 * through verbatim so the reviewed alternative laws keep their parameters.
 */
export interface MintBurnConservationRuntimeEntry {
  chainId: string;
  stablecoinId: string;
  address: string;
  decimals: number;
  disposition: "admitted" | "unsupported";
  unsupportedReason?: string | null;
  eventSet?: "transfer" | "config-events";
  invariant?: string;
  conservationOnlyEvents?: ConservationEventDef[];
  requiresNotDeprecated?: boolean;
  invariantParams?: ConservationInvariantParams;
  supplyBurnProof?: MintBurnSupplyBurnProof;
}

export interface MintBurnConservationRuntimeLookup {
  version: 1;
  entries: MintBurnConservationRuntimeEntry[];
}

// Reviewed-identity evidence sidecar: worker/src/lib/mint-burn-conservation-reviewed/<identity>.json.
// One entry per config identity (chain, stablecoin id, canonical address, decimals) with the
// reviewer's identity evidence and audited windows. Structural rules are enforced by tests,
// by the runtime generator, and by the admission CLI; only they import the sidecar. The Worker
// runtime imports only mint-burn-conservation-runtime.generated.json so evidence never reaches
// the isolate bundle.
export interface ReviewedConservationWindow {
  fromBlock: number;
  fromBlockHash: string;
  fromTimestamp: number;
  toBlock: number;
  toBlockHash: string;
  toTimestamp: number;
  mintRaw: string;
  burnRaw: string;
  supplyDeltaRaw: string;
  residualRaw: string;
  logCount: number;
  journalSha256: string;
}

export interface ReviewedConservationExternalMatch {
  source: string;
  value: string;
  [field: string]: unknown;
}

export interface ReviewedConservationIdentity {
  sourceVerified: boolean;
  externalMatches?: ReviewedConservationExternalMatch[];
  onChain?: { decimals?: number; [field: string]: unknown };
  proxy?: { implementationSourceVerified?: boolean; [field: string]: unknown };
  [field: string]: unknown;
}

export interface ReviewedConservationEntry extends MintBurnConservationRuntimeEntry {
  identity?: ReviewedConservationIdentity;
  supplyPaths?: unknown[];
  unpairedPaths?: unknown[];
  totalSupplyView?: { isStoredSum?: boolean; [field: string]: unknown };
  zeroRecipientTransferReverts?: boolean | null;
  zeroRecipientTransferBurns?: boolean | null;
  identityIssue?: string | null;
  notes?: string | null;
  windows?: ReviewedConservationWindow[];
  reviewedAt?: string;
  reviewer?: string;
}

const UNSUPPORTED_REASON_LITERALS: Readonly<Record<string, true>> = {
  "rebasing-supply-without-events": true,
  "total-supply-override": true,
  "deprecated-upgrade-forwarding": true,
  "unverified-implementation-source": true,
  "tron-historical-state-unavailable": true,
};
const UNSUPPORTED_REASON_PREFIXES: readonly string[] = [
  "unpaired-supply-path:",
  "zero-address-transfer-without-supply-change:",
];

export function isMintBurnConservationUnsupportedReason(reason: unknown): reason is string {
  return typeof reason === "string" && (UNSUPPORTED_REASON_LITERALS[reason] === true ||
    UNSUPPORTED_REASON_PREFIXES.some((prefix) => reason.startsWith(prefix)));
}

export function conservationIdentityAddress(chainId: string, address: string): string {
  return chainId === "tron" ? address : address.toLowerCase();
}
