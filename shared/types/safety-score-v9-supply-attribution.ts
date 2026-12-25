import { z } from "zod";
import candidatePolicy from "../data/safety-score-v9/methodology-policy-candidate-v1.json";
import { BaseInputGenerationIdSchema, CanonicalChainIdSchema, CanonicalTextSchema, NonNegativeFiniteSchema, Sha256Schema, StrictIsoDateSchema, UnixSecondsSchema, uniqueKeyedCollectionSchema } from "./safety-schema-primitives";
import { CHAIN_META } from "./chain-identity";
import { NativeBankDenomSchema } from "./stablecoin-meta-primitives";
import { L2MessengerPendingReadSchema, L2MessengerPendingProofSchema } from "./safety-score-v9-l2-messenger-pending";
import { BridgeRouteRiskTierSchema } from "./bridge-risk";

const vocabulary = candidatePolicy.semantic.supplyAttribution;
function vocabularySchema(values: string[]) { return z.enum(values as [string, ...string[]]); }
const EconomicSupplyAmountBasisSchema = vocabularySchema(vocabulary.amountBases);
const EconomicSupplyHoldingKindSchema = vocabularySchema(vocabulary.holdingKinds);
const EconomicSupplyAccountingFamilySchema = vocabularySchema(vocabulary.accountingFamilies);
const EconomicSupplyInFlightTreatmentSchema = vocabularySchema(vocabulary.inFlightTreatments);
const REVIEWED_ECONOMIC_SUPPLY_MODEL = "reviewed-economic-deployment-partition-v1" as const;
/** Acquisition provenance only: never relaxes packet admission or arithmetic. */
export const SupplyAttributionAttemptDiagnosticSchema = z.strictObject({
  observer: z.enum(["economic-deployment", "ccip", "layerzero-oft", "l2-messenger"]),
  sourceId: z.string().min(1).max(160),
  laneId: z.string().max(160).nullable(),
  chainId: z.string().max(80).nullable(),
  providerOrigin: z.string().max(240).nullable(),
  method: z.string().max(80),
  phase: z.string().max(80),
  beforeCursor: z.string().max(80).nullable(),
  afterCursor: z.string().max(80).nullable(),
  targetCursor: z.string().max(80).nullable(),
  pinObservedAtSec: z.number().int().nonnegative().nullable(),
  finalizedLagBlocks: z.number().int().nonnegative().nullable(),
  persisted: z.boolean(),
  authenticatedCursorAdvanced: z.boolean(),
  incompleteBootstrap: z.boolean(),
  hardEvidenceFailure: z.boolean(),
  failurePredicate: z.string().max(160).nullable(),
  operands: z.record(z.string().max(80), z.union([z.string().max(256), z.number().finite(), z.boolean(), z.null()])).refine(value => Object.keys(value).length <= 16).optional(),
});
export type SupplyAttributionAttemptDiagnostic = z.infer<typeof SupplyAttributionAttemptDiagnosticSchema>;
export const SUPPLY_ATTRIBUTION_ATTEMPT_DIAGNOSTICS_MAX = 128;
export const SupplyAttributionAttemptDiagnosticsSchema = z.array(SupplyAttributionAttemptDiagnosticSchema).max(SUPPLY_ATTRIBUTION_ATTEMPT_DIAGNOSTICS_MAX);
export const SupplyAttributionCaptureFailureReasonSchema = z.enum(["asset-timeout", "capture-window-exhausted", "capture-window-clipped", "observer-failed"]);
export type SupplyAttributionCaptureFailureReason = z.infer<typeof SupplyAttributionCaptureFailureReasonSchema>;
export const V9SupplyAttributionPolicySchema = z.strictObject({
  amountBases: z.array(EconomicSupplyAmountBasisSchema).min(1),
  accountingFamilies: z.array(EconomicSupplyAccountingFamilySchema).min(1),
  holdingKinds: z.array(EconomicSupplyHoldingKindSchema).min(1),
  inFlightTreatments: z.array(EconomicSupplyInFlightTreatmentSchema).min(1),
  sourcePreference: z.literal("complete-provider-first"),
  journalSourceId: z.literal("reviewed.economic-deployment-partition.v1"),
  observationMaxAgeSec: z.number().int().positive(), observationMaxSkewSec: z.number().int().nonnegative(),
  referencePriceMaxAgeSec: z.number().int().positive(), postClockMaxSkewSec: z.number().int().nonnegative(),
  conservationAbsoluteToleranceUsd: z.number().finite().positive(), conservationRelativeTolerance: z.number().finite().positive(),
  reviewMaxAgeDays: z.number().int().positive(),
  /** Reviewed finalized-head lag allowance per chain, added once to an asset's pin window. */
  finalityMarginSecByChainId: z.record(CanonicalChainIdSchema, z.number().int().positive()),
}).superRefine((value, ctx) => {
  for (const key of ["amountBases", "accountingFamilies", "holdingKinds", "inFlightTreatments"] as const) {
    if (new Set(value[key]).size !== value[key].length || value[key].length !== vocabulary[key].length) ctx.addIssue({ code: "custom", path: [key], message: "Supply vocabulary must include each policy value exactly once" });
  }
  for (const [chainId, marginSec] of Object.entries(value.finalityMarginSecByChainId)) {
    if (marginSec > value.observationMaxAgeSec) ctx.addIssue({ code: "custom", path: ["finalityMarginSecByChainId", chainId], message: "Finality margin must stay within the base observation window" });
  }
});
// eslint-disable-next-line security/detect-unsafe-regex -- anchored canonical decimal over a 128-character cap; groups cannot overlap.
const DecimalSchema = z.string().max(128).regex(/^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$/);
export const CosmosBankSupplyReadSchema = z.strictObject({
  kind: z.literal("cosmos-bank-supply"),
  restUrl: z.string().url().refine(url => url.startsWith("https://") && new URL(url).pathname === "/" && !new URL(url).search && !new URL(url).hash),
  ledgerChainId: CanonicalTextSchema, denom: NativeBankDenomSchema,
  safeBlockLag: z.number().int().positive(),
});
export type CosmosBankSupplyRead = z.infer<typeof CosmosBankSupplyReadSchema>;
const ReadSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("provider-chain"), sourceChain: CanonicalTextSchema }),
  z.strictObject({ kind: z.literal("evm-total-supply"), safeBlockLag: z.number().int().positive(), pinPolicy: z.literal("finalized-preferred").optional() }),
  z.strictObject({ kind: z.literal("evm-balance"), safeBlockLag: z.number().int().positive(), account: z.string().regex(/^0x[0-9a-f]{40}$/) }),
  z.strictObject({ kind: z.literal("solana-mint"), programOwner: CanonicalTextSchema }),
  z.strictObject({ kind: z.literal("move-fa-supply"), identityKind: z.enum(["metadata-address", "oft-package"]), metadataAddress: z.string().regex(/^0x[0-9a-f]{1,64}$/), ledgerChainId: z.number().int().positive() }),
  z.strictObject({ kind: z.literal("ton-jetton-supply"), apiUrl: z.string().url().refine(url => url.startsWith("https://")) }),
  z.strictObject({ kind: z.literal("xrpl-issued-currency"), currency: CanonicalTextSchema, issuer: CanonicalTextSchema }),
  z.strictObject({ kind: z.literal("native-from-aggregate"), safeBlockLag: z.number().int().positive() }),
  CosmosBankSupplyReadSchema,
]);
const CensusRowSchema = z.strictObject({
  deploymentKey: CanonicalTextSchema, chainId: CanonicalChainIdSchema, address: CanonicalTextSchema.nullable(),
  holdingKind: EconomicSupplyHoldingKindSchema, amountBasis: EconomicSupplyAmountBasisSchema,
  decimals: z.number().int().min(0).max(36).nullable(), routeId: CanonicalTextSchema.nullable(),
  read: ReadSchema, claimUnit: CanonicalTextSchema,
  conversionSourceId: CanonicalTextSchema.nullable(),
}).superRefine((row, ctx) => {
  const expected = row.holdingKind === "native-gas" ? `${row.chainId}:native:${row.address}` : `${row.chainId}:${row.address}`;
  if (row.address === null || row.deploymentKey !== expected) ctx.addIssue({ code: "custom", message: "Holding identity must use its exact economic deployment key" });
  if ((row.amountBasis === "fixed-token-units") !== (row.decimals !== null)) ctx.addIssue({ code: "custom", message: "Only fixed token units have fixed decimals" });
  if (row.read.kind === "move-fa-supply" &&
    (!["aptos", "movement"].includes(row.chainId) || row.amountBasis !== "fixed-token-units" ||
      row.decimals === null || row.decimals > 30 || !/^0x[0-9a-f]{1,64}$/.test(row.address ?? "") ||
      row.read.ledgerChainId !== (row.chainId === "aptos" ? 1 : 126) ||
      (row.read.identityKind === "metadata-address" && row.read.metadataAddress !== row.address))) ctx.addIssue({ code: "custom", message: "Move supply must bind exact chain, metadata identity and fixed decimals" });
  if (row.read.kind === "ton-jetton-supply" &&
    (row.chainId !== "ton" || row.amountBasis !== "fixed-token-units" || row.decimals === null ||
      !/^(?:-?[0-9]+:[0-9a-f]{64}|[EU]Q[A-Za-z0-9_-]{46})$/.test(row.address ?? ""))) ctx.addIssue({ code: "custom", message: "TON supply must bind its exact jetton master and fixed decimals" });
  if (row.read.kind === "xrpl-issued-currency" &&
    (row.chainId !== "xrpl" || row.amountBasis !== "issued-currency-decimal" ||
      row.address !== `${row.read.currency}.${row.read.issuer}`)) ctx.addIssue({ code: "custom", message: "XRPL identity must bind exact currency and issuer; no fixed decimals" });
  if (row.read.kind === "cosmos-bank-supply" &&
    (CHAIN_META[row.chainId]?.nativeDenomRail?.ledgerChainId !== row.read.ledgerChainId ||
      row.address !== row.read.denom || row.amountBasis !== "fixed-token-units" || row.holdingKind !== "contract")) {
    ctx.addIssue({ code: "custom", message: "Cosmos bank reads must bind the registered native rail, exact denom and fixed token units" });
  }
});
const BalanceRuleSchema = z.strictObject({ id: CanonicalTextSchema, deploymentKey: CanonicalTextSchema, account: CanonicalTextSchema });
const ApiAmountReadSchema = z.strictObject({
  sourceId: CanonicalTextSchema, url: z.string().url().refine(url => url.startsWith("https://")),
  amountPath: z.array(CanonicalTextSchema).min(1), observedAtPath: z.array(CanonicalTextSchema).min(1),
  generationPath: z.array(CanonicalTextSchema).min(1),
});
/** Source-reviewed non-proxy vault; its runtime hash includes immutable bindings. */
const Erc4626ConversionReadSchema = z.strictObject({
  kind: z.literal("evm-erc4626-convert-to-assets"), sourceId: CanonicalTextSchema,
  chainId: CanonicalChainIdSchema, vaultAddress: z.string().regex(/^0x[0-9a-f]{40}$/),
  vaultRuntimeCodeSha256: Sha256Schema, immutable: z.literal(true),
  assetAddress: z.string().regex(/^0x[0-9a-f]{40}$/),
  shareDecimals: z.number().int().min(0).max(36), assetDecimals: z.number().int().min(0).max(36),
}).superRefine((source, ctx) => {
  if (CHAIN_META[source.chainId]?.type !== "evm") ctx.addIssue({ code: "custom", message: "ERC-4626 conversion requires an exact EVM chain" });
});
// Reviewed enumerable pending queue: count and indexed ids prove coverage, not an
// escrow-minus-receipts estimate. Amounts are raw canonical token units.
const EvmPendingStateReadSchema = z.strictObject({
  kind: z.literal("evm-pending-state"), sourceId: CanonicalTextSchema,
  chainId: CanonicalChainIdSchema, bridgeAddress: z.string().regex(/^0x[0-9a-f]{40}$/),
  bridgeRuntimeCodeSha256: Sha256Schema, finality: z.literal("finalized"),
  messageCountSelector: z.string().regex(/^0x[0-9a-f]{8}$/),
  messageIdSelector: z.string().regex(/^0x[0-9a-f]{8}$/),
  pendingAmountSelector: z.string().regex(/^0x[0-9a-f]{8}$/),
  messageIds: z.array(z.string().regex(/^0x[0-9a-f]{64}$/)).max(64),
}).superRefine((source, ctx) => {
  if (new Set(source.messageIds).size !== source.messageIds.length) ctx.addIssue({ code: "custom", message: "Pending message identities must be unique" });
});
const EvmAddressSchema = z.string().regex(/^0x[0-9a-f]{40}$/);
const EvmWordSchema = z.string().regex(/^0x[0-9a-f]{64}$/);
const NonceSchema = z.string().regex(/^(0|[1-9][0-9]*)$/).max(20).refine(value => BigInt(value) < 2n ** 64n);
const CurveBridgeSideSchema = z.strictObject({
  chainId: CanonicalChainIdSchema, bridgeAddress: EvmAddressSchema,
  bridgeRuntimeCodeSha256: Sha256Schema, endpointAddress: EvmAddressSchema,
  endpointRuntimeCodeSha256: Sha256Schema, lzChainId: z.number().int().positive().max(65535),
  deploymentBlock: z.number().int().nonnegative(),
  // Exhaustive historical send-library census, not just today's default.
  sendLibraries: z.array(z.strictObject({
    address: EvmAddressSchema, runtimeCodeSha256: Sha256Schema,
    encoding: z.enum(["packet-v1", "packet-sent-v1"]),
  })).min(1).max(8),
  outboundNonceRead: z.strictObject({
    address: EvmAddressSchema, runtimeCodeSha256: Sha256Schema,
    callData: z.string().regex(/^0x[0-9a-f]+$/).max(1026),
  }),
  supportsFailed: z.boolean(),
});
const CurveLzPendingReadSchema = z.strictObject({
  kind: z.literal("evm-curve-lz-pending"), sourceId: CanonicalTextSchema,
  chainId: CanonicalChainIdSchema, finality: z.literal("finalized"),
  sides: z.tuple([CurveBridgeSideSchema, CurveBridgeSideSchema]),
}).superRefine((source, ctx) => {
  if (source.sides[0].chainId !== source.chainId || source.sides[0].chainId === source.sides[1].chainId ||
    source.sides.some(side => new Set(side.sendLibraries.map(row => row.address)).size !== side.sendLibraries.length)) {
    ctx.addIssue({ code: "custom", message: "Curve pending review requires two distinct chains and an exact unique historical transport census" });
  }
});
const CurvePendingMessageSchema = z.strictObject({
  nonce: NonceSchema, receiver: EvmAddressSchema, amount: z.string().regex(/^[1-9][0-9]*$/).max(78),
  transactionHash: EvmWordSchema,
  state: z.enum(["sent", "delayed", "failed"]),
  timestamp: UnixSecondsSchema.nullable(),
});
const CurveHistoryCursorSchema = z.strictObject({
  nextBlock: z.number().int().nonnegative(), anchor: z.number().int().nonnegative().nullable(),
  anchorHash: EvmWordSchema.nullable(), digest: Sha256Schema,
});
export const CurveLzPendingCheckpointSchema = z.strictObject({
  schemaVersion: z.literal(1), sourceDigest: Sha256Schema,
  directions: z.array(z.strictObject({
    sent: CurveHistoryCursorSchema, received: CurveHistoryCursorSchema,
    sentNonce: NonceSchema, receivedNonce: NonceSchema,
    messages: z.array(CurvePendingMessageSchema).max(512),
    recoveries: z.array(z.strictObject({
      nonce: NonceSchema, receiver: EvmAddressSchema, amount: z.string().regex(/^[1-9][0-9]*$/).max(78),
      transactionHash: EvmWordSchema,
    })).max(512),
  })).length(2),
});
export type CurveLzPendingCheckpoint = z.infer<typeof CurveLzPendingCheckpointSchema>;
export type CurveLzPendingRead = z.infer<typeof CurveLzPendingReadSchema>;
const CurvePendingProofSchema = z.strictObject({
  sourceDigest: Sha256Schema, checkpointDigest: Sha256Schema,
  pins: z.array(z.strictObject({
    chainId: CanonicalChainIdSchema, anchor: z.number().int().nonnegative(),
    anchorHash: EvmWordSchema, observedAtSec: UnixSecondsSchema,
    sentNonce: NonceSchema, receivedNonce: NonceSchema,
  })).length(2),
});
// EndpointV2 OFT v1 messages. Each directed pathway starts before its first
// send; the initial pinned outbound nonce must be zero, never an inferred floor.
const LayerZeroOftSideSchema = z.strictObject({
  chainId: CanonicalChainIdSchema, eid: z.number().int().positive().max(4294967295),
  oappAddress: EvmAddressSchema, oappRuntimeCodeSha256: Sha256Schema,
  tokenAddress: EvmAddressSchema, localDecimals: z.number().int().min(0).max(36),
  endpointAddress: EvmAddressSchema, endpointRuntimeCodeSha256: Sha256Schema,
  deploymentBlock: z.number().int().positive(),
});
export const LayerZeroOftPendingReadSchema = z.strictObject({
  kind: z.literal("evm-layerzero-oft-pending"), sourceId: CanonicalTextSchema,
  chainId: CanonicalChainIdSchema, finality: z.literal("finalized"),
  sharedDecimals: z.number().int().min(0).max(36), localDecimals: z.number().int().min(0).max(36),
  sides: z.array(LayerZeroOftSideSchema).min(2).max(32),
  pathways: z.array(z.strictObject({
    sourceIndex: z.number().int().nonnegative(), destinationIndex: z.number().int().nonnegative(),
  })).min(1).max(1024),
}).superRefine((source, ctx) => {
  const keys = source.pathways.map(path => `${path.sourceIndex}:${path.destinationIndex}`);
  if (source.sides[0]?.chainId !== source.chainId || source.localDecimals < source.sharedDecimals ||
    source.sides.some(side => side.localDecimals < source.sharedDecimals) ||
    new Set(source.sides.map(side => `${side.chainId}:${side.oappAddress}`)).size !== source.sides.length ||
    new Set(source.sides.map(side => side.eid)).size !== source.sides.length ||
    new Set(keys).size !== keys.length ||
    source.pathways.some(path => path.sourceIndex === path.destinationIndex ||
      !source.sides[path.sourceIndex] || !source.sides[path.destinationIndex])) {
    ctx.addIssue({ code: "custom", message: "OFT pending requires unique exact directed pathways and compatible token units" });
  }
});
export type LayerZeroOftPendingRead = z.infer<typeof LayerZeroOftPendingReadSchema>;
const LayerZeroOftMessageSchema = z.strictObject({
  nonce: NonceSchema, guid: EvmWordSchema, recipient: EvmAddressSchema,
  amountSD: NonceSchema, payload: z.string().regex(/^0x[0-9a-f]+$/).max(8194),
  transactionHash: EvmWordSchema, sourceBlock: z.number().int().nonnegative(), sourceBlockHash: EvmWordSchema,
});
export const LayerZeroOftPendingCheckpointSchema = z.strictObject({
  schemaVersion: z.literal(1), sourceDigest: Sha256Schema,
  pathways: z.array(z.strictObject({
    sent: CurveHistoryCursorSchema, sentNonce: NonceSchema,
    destinationAnchor: z.number().int().nonnegative().nullable(), destinationAnchorHash: EvmWordSchema.nullable(),
    messages: z.array(LayerZeroOftMessageSchema).max(512),
  })).min(1).max(1024),
});
export type LayerZeroOftPendingCheckpoint = z.infer<typeof LayerZeroOftPendingCheckpointSchema>;
const LayerZeroOftPendingProofSchema = z.strictObject({
  sourceDigest: Sha256Schema, checkpointDigest: Sha256Schema,
  pins: z.array(z.strictObject({
    chainId: CanonicalChainIdSchema, eid: z.number().int().positive(),
    anchor: z.number().int().nonnegative(), anchorHash: EvmWordSchema, observedAtSec: UnixSecondsSchema,
  })).min(2).max(32),
  pathways: z.array(z.strictObject({
    sourceIndex: z.number().int().nonnegative(), destinationIndex: z.number().int().nonnegative(),
    sentNonce: NonceSchema, inboundNonce: NonceSchema, lazyInboundNonce: NonceSchema,
    pendingCount: z.number().int().nonnegative().max(512), pendingAmountSD: z.string().regex(/^(0|[1-9][0-9]*)$/).max(78),
  })).min(1).max(1024),
});
const CcipSideSchema = z.strictObject({
  chainId: CanonicalChainIdSchema, chainSelector: NonceSchema,
  tokenAddress: EvmAddressSchema, tokenPoolAddress: EvmAddressSchema,
  tokenPoolRuntimeCodeSha256: Sha256Schema, decimals: z.number().int().min(0).max(36),
  // Retired pools may remove peers. This reviewed historical identity pin
  // authenticates that peer binding; quantities still use current finalized pins.
  peerBindingPin: z.strictObject({ number: z.number().int().positive(), hash: EvmWordSchema }).optional(),
});
const CcipSourceStartWitnessSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("reviewed-creation"),
    chainId: CanonicalChainIdSchema, tokenAddress: EvmAddressSchema, tokenPoolAddress: EvmAddressSchema,
    onRampAddress: EvmAddressSchema, runtimeCodeSha256: Sha256Schema,
    blockNumber: z.number().int().positive(), blockHash: EvmWordSchema, blockTimestamp: UnixSecondsSchema,
    transactionHash: EvmWordSchema, deployer: EvmAddressSchema, nonce: NonceSchema,
    initcodeSha256: Sha256Schema, initialSequence: z.literal("1"),
    reviewedReceipt: z.strictObject({ status: z.literal("0x1"), contractAddress: EvmAddressSchema }),
    sequenceSemantics: z.enum(["ccip-1.6-constructor-zero", "ccip-2.0.0-constructor-zero"]),
    sourceCodeSha256: Sha256Schema, evidenceUrls: z.array(z.string().url()).min(1),
    reviewedAtSec: UnixSecondsSchema, reviewer: CanonicalTextSchema,
  }),
  z.strictObject({
    kind: z.literal("unavailable"),
    reason: z.literal("history-origin-witness-unavailable"),
  }),
]);
const CcipLockBoxSchema = z.strictObject({
  account: EvmAddressSchema,
  lockBoxRuntimeCodeSha256: Sha256Schema,
  tokenPoolAddress: EvmAddressSchema,
  tokenPoolRuntimeCodeSha256: Sha256Schema,
  staged: z.literal(true).optional(),
});
export const CcipPendingReadSchema = z.strictObject({
  kind: z.literal("evm-ccip-pending"), sourceId: CanonicalTextSchema,
  chainId: CanonicalChainIdSchema, finality: z.literal("finalized"),
  amountDecimals: z.number().int().min(0).max(36),
  lockBoxes: z.array(CcipLockBoxSchema).min(1).max(8).optional(),
  lanes: z.array(z.strictObject({
    id: CanonicalTextSchema, version: z.enum(["1.5", "1.6", "2.0.0"]),
    source: CcipSideSchema, destination: CcipSideSchema,
    onRampAddress: EvmAddressSchema, onRampRuntimeCodeSha256: Sha256Schema,
    offRampAddress: EvmAddressSchema, offRampRuntimeCodeSha256: Sha256Schema,
    // Start at deployment of this OnRamp OR this source pool. The producer
    // proves predecessor code absence and reads the initial lane sequence.
    sourceStartBlock: z.number().int().positive(),
    sourceStartWitness: CcipSourceStartWitnessSchema.optional(),
  })).min(1).max(128),
}).superRefine((source, ctx) => {
  const identities = source.lanes.map(lane => `${lane.source.chainId}:${lane.onRampAddress}:${lane.destination.chainSelector}:${lane.source.tokenPoolAddress}`);
  if (new Set(source.lanes.map(lane => lane.id)).size !== source.lanes.length ||
    new Set(identities).size !== identities.length ||
    source.lanes.some(lane => lane.source.chainId === lane.destination.chainId ||
      lane.source.chainSelector === "0" || lane.destination.chainSelector === "0") ||
    !source.lanes.some(lane => lane.source.chainId === source.chainId || lane.destination.chainId === source.chainId)) {
    ctx.addIssue({ code: "custom", message: "CCIP requires unique directed pool/lane identities and an exact canonical amount anchor" });
  }
  if (source.lockBoxes) {
    const canonicalSides = source.lanes.flatMap(lane => [lane.source, lane.destination].filter(side => side.chainId === source.chainId));
    const canonicalTokens = new Set(canonicalSides.map(side => side.tokenAddress));
    const lanePools = new Map(canonicalSides.map(side => [side.tokenPoolAddress, side.tokenPoolRuntimeCodeSha256]));
    if (canonicalTokens.size !== 1 ||
      new Set(source.lockBoxes.map(row => row.account)).size !== source.lockBoxes.length ||
      new Set(source.lockBoxes.map(row => row.tokenPoolAddress)).size !== source.lockBoxes.length ||
      source.lockBoxes.some(row => row.account === row.tokenPoolAddress || lanePools.has(row.account) ||
        (row.staged ? lanePools.has(row.tokenPoolAddress)
          : lanePools.get(row.tokenPoolAddress) !== row.tokenPoolRuntimeCodeSha256))) {
      ctx.addIssue({ code: "custom", message: "CCIP LockBox bindings must uniquely bind canonical pools without aliasing lane pools" });
    }
  }
  for (const lane of source.lanes) {
    const witness = lane.sourceStartWitness;
    if (witness?.kind !== "reviewed-creation") continue;
    if (witness.chainId !== lane.source.chainId || witness.tokenAddress !== lane.source.tokenAddress ||
      witness.tokenPoolAddress !== lane.source.tokenPoolAddress || witness.onRampAddress !== lane.onRampAddress ||
      witness.runtimeCodeSha256 !== lane.onRampRuntimeCodeSha256 || witness.blockNumber !== lane.sourceStartBlock ||
      witness.reviewedReceipt.contractAddress !== lane.onRampAddress ||
      witness.sequenceSemantics !== `ccip-${lane.version}-constructor-zero` ||
      witness.reviewedAtSec < witness.blockTimestamp) {
      ctx.addIssue({ code: "custom", message: "CCIP creation witness must bind the exact source lane, creation origin and reviewed constructor" });
    }
  }
});
export type CcipPendingRead = z.infer<typeof CcipPendingReadSchema>;
export const CcipPendingCheckpointSchema = z.strictObject({
  schemaVersion: z.union([z.literal(2), z.literal(3)]), sourceDigest: Sha256Schema,
  nextChainIndex: z.number().int().nonnegative().max(31),
  lanes: z.array(z.strictObject({
    id: CanonicalTextSchema, sent: CurveHistoryCursorSchema, executed: CurveHistoryCursorSchema,
    initialSequence: NonceSchema, lastSequence: NonceSchema,
    messages: z.array(z.strictObject({
      sequence: NonceSchema, messageId: EvmWordSchema, amount: z.string().regex(/^[1-9][0-9]*$/).max(78),
      transactionHash: EvmWordSchema, sourceBlock: z.number().int().nonnegative(),
      sourceBlockHash: EvmWordSchema, executionState: z.union([z.literal(0), z.literal(3)]),
    })).max(512),
  })).min(1).max(128),
});
export type CcipPendingCheckpoint = z.infer<typeof CcipPendingCheckpointSchema>;
const CcipPendingProofSchema = z.strictObject({
  sourceDigest: Sha256Schema, checkpointDigest: Sha256Schema, discoveryDigest: Sha256Schema,
  lockBoxes: z.array(z.strictObject({
    account: EvmAddressSchema, tokenPoolAddress: EvmAddressSchema,
  })).min(1).max(8).optional(),
  pins: z.array(z.strictObject({
    chainId: CanonicalChainIdSchema, anchor: z.number().int().nonnegative(),
    anchorHash: EvmWordSchema, observedAtSec: UnixSecondsSchema,
  })).min(2).max(32),
  lanes: z.array(z.strictObject({
    id: CanonicalTextSchema, sourcePoolAddress: EvmAddressSchema, destinationPoolAddress: EvmAddressSchema,
    sourceChainSelector: NonceSchema, destinationChainSelector: NonceSchema,
    initialSequence: NonceSchema, lastSequence: NonceSchema,
    historyOrigin: z.strictObject({
      method: z.literal("reviewed-creation"), witnessDigest: Sha256Schema,
      blockNumber: z.number().int().positive(), blockHash: EvmWordSchema,
      reviewedAtSec: UnixSecondsSchema,
    }).optional(),
    pendingCount: z.number().int().nonnegative().max(512), failedCount: z.number().int().nonnegative().max(512),
    amount: z.string().regex(/^(0|[1-9][0-9]*)$/).max(78),
  })).min(1).max(128),
});
const PendingAmountReadSchema = z.union([ApiAmountReadSchema, EvmPendingStateReadSchema, CurveLzPendingReadSchema, L2MessengerPendingReadSchema, LayerZeroOftPendingReadSchema, CcipPendingReadSchema]);
export const ReviewedEconomicSupplyPlanSchema = z.strictObject({
  assetId: CanonicalTextSchema, reviewer: CanonicalTextSchema, reviewedAtSec: UnixSecondsSchema, expiresAtSec: UnixSecondsSchema,
  evidenceUrls: z.array(z.string().url()).min(1), economicScope: CanonicalTextSchema, sourceId: CanonicalTextSchema,
  accountingFamily: EconomicSupplyAccountingFamilySchema, commonClaimUnit: CanonicalTextSchema,
  exhaustive: z.literal(true), inFlightTreatment: EconomicSupplyInFlightTreatmentSchema,
  deployments: z.array(CensusRowSchema).min(1).max(64),
  conversionSources: z.array(z.union([ApiAmountReadSchema, Erc4626ConversionReadSchema])).max(64),
  referencePriceSource: ApiAmountReadSchema.nullable(),
  liabilityInFlightSource: PendingAmountReadSchema.nullable(),
  excludedRegistryDeploymentKeys: z.array(CanonicalTextSchema), exclusions: z.array(BalanceRuleSchema).max(64),
  escrows: z.array(z.strictObject({
    id: CanonicalTextSchema, canonicalDeploymentKey: CanonicalTextSchema, account: CanonicalTextSchema,
    additionalAccounts: z.array(CanonicalTextSchema).min(1).max(7).optional(),
    receiptDeploymentKeys: z.array(CanonicalTextSchema).min(1), independentReceiptLiability: z.literal(false),
    receiptClaimSources: z.array(z.strictObject({ deploymentKey: CanonicalTextSchema, source: ApiAmountReadSchema })).max(64),
    inFlightSource: PendingAmountReadSchema.nullable(),
  })).max(64),
}).superRefine((plan, ctx) => {
  const keys = plan.deployments.map(row => row.deploymentKey);
  const ids = [...plan.exclusions, ...plan.escrows].map(row => row.id);
  const receipts = plan.escrows.flatMap(row => row.receiptDeploymentKeys);
  const escrowAccountPairs = plan.escrows.flatMap(row => [row.account, ...(row.additionalAccounts ?? [])].map(account => `${row.canonicalDeploymentKey}:${account}`));
  if (new Set(keys).size !== keys.length || new Set(ids).size !== ids.length || new Set(receipts).size !== receipts.length || new Set(escrowAccountPairs).size !== escrowAccountPairs.length) ctx.addIssue({ code: "custom", message: "Duplicate census, balance rule or escrow receipt" });
  const balances = [...plan.exclusions.map(row => `${row.deploymentKey}:${row.account.toLowerCase()}`),
    ...plan.escrows.flatMap(row => [row.account, ...(row.additionalAccounts ?? [])].map(account => `${row.canonicalDeploymentKey}:${account.toLowerCase()}`))];
  if (new Set(balances).size !== balances.length) ctx.addIssue({ code: "custom", message: "Exclusions and escrows must use distinct economic balance identities" });
  if ((plan.accountingFamily === "independent-liability" && plan.escrows.length > 0) ||
    (plan.accountingFamily !== "independent-liability" && plan.escrows.length === 0)) ctx.addIssue({ code: "custom", message: "Accounting family must match its reviewed escrow rules" });
  if (plan.referencePriceSource !== null && plan.referencePriceSource.sourceId !== plan.sourceId) ctx.addIssue({ code: "custom", message: "Reference source identity differs from reviewed source binding" });
  for (const escrow of plan.escrows) {
    const accounts = [escrow.account, ...(escrow.additionalAccounts ?? [])];
    const subsetKeys = escrow.receiptClaimSources.map(row => row.deploymentKey);
    if (new Set(subsetKeys).size !== subsetKeys.length || subsetKeys.some(key => !escrow.receiptDeploymentKeys.includes(key))) ctx.addIssue({ code: "custom", message: "Receipt subset observations require unique exact receipt identities" });
    if (escrow.additionalAccounts !== undefined &&
      (escrow.inFlightSource === null || !("kind" in escrow.inFlightSource) || escrow.inFlightSource.kind !== "evm-ccip-pending")) {
      ctx.addIssue({ code: "custom", message: "Multi-account escrow backing requires authenticated CCIP LockBox bindings" });
    }
    if (escrow.inFlightSource !== null && "kind" in escrow.inFlightSource) {
      const canonical = plan.deployments.find(row => row.deploymentKey === escrow.canonicalDeploymentKey);
      if (!canonical || canonical.chainId !== escrow.inFlightSource.chainId ||
        canonical.amountBasis !== "fixed-token-units" ||
        (canonical.read.kind !== "evm-total-supply" && canonical.read.kind !== "evm-balance")) {
        ctx.addIssue({ code: "custom", message: "On-chain pending state must share the canonical escrow's pinned EVM token-unit generation" });
      }
      if (escrow.inFlightSource.kind === "evm-ccip-pending") {
        const source = escrow.inFlightSource;
        const lanePools = new Set(source.lanes.flatMap(lane => [lane.source, lane.destination]
          .filter(side => side.chainId === source.chainId).map(side => side.tokenPoolAddress)));
        const lockBoxes = source.lockBoxes ?? [];
        const lockBoxAccounts = new Set(lockBoxes.map(row => row.account));
        const bindsActiveLanePool = accounts.some(account => lanePools.has(account) ||
          lockBoxes.some(row => row.account === account && !row.staged));
        if (source.amountDecimals !== canonical?.decimals ||
          !bindsActiveLanePool ||
          accounts.some(account => !lanePools.has(account) && !lockBoxAccounts.has(account)) ||
          lockBoxes.some(row => !accounts.includes(row.account)) ||
          source.lanes.some(lane => [lane.source, lane.destination].some(side =>
            !plan.deployments.some(row => row.chainId === side.chainId && row.address === side.tokenAddress &&
              row.decimals === side.decimals && row.claimUnit === canonical?.claimUnit)))) {
          ctx.addIssue({ code: "custom", message: "CCIP escrow lanes must bind the exact pool or LockBox and same-claim holding census" });
        }
      }
      if (escrow.inFlightSource.kind === "evm-curve-lz-pending") {
        const source = escrow.inFlightSource;
        if (escrow.account !== source.sides[0].bridgeAddress ||
          escrow.receiptDeploymentKeys.some(key => {
            const row = plan.deployments.find(deployment => deployment.deploymentKey === key);
            return !row || row.chainId !== source.sides[1].chainId ||
              row.amountBasis !== "fixed-token-units" || row.decimals !== canonical?.decimals ||
              row.claimUnit !== canonical?.claimUnit ||
              (row.read.kind !== "evm-total-supply" && row.read.kind !== "evm-balance");
          })) ctx.addIssue({ code: "custom", message: "Curve pending directions must bind the exact escrow and same-unit pinned satellite receipts" });
      } else if (escrow.inFlightSource.kind === "evm-l2-messenger-pending") {
        const source = escrow.inFlightSource;
        if (escrow.account !== source.escrowAddress || canonical?.address !== source.l1Token ||
          escrow.receiptDeploymentKeys.length !== 1 || escrow.receiptDeploymentKeys.some(key => {
            const row = plan.deployments.find(deployment => deployment.deploymentKey === key);
            return !row || row.chainId !== source.l2ChainId || row.address !== source.l2Token ||
              row.decimals !== canonical?.decimals || row.claimUnit !== canonical?.claimUnit ||
              (row.read.kind !== "evm-total-supply" && row.read.kind !== "evm-balance");
          })) ctx.addIssue({ code: "custom", message: "Canonical messenger pending must bind the exact token pair, escrow and pinned same-unit receipt" });
      }
      if (escrow.inFlightSource.kind === "evm-layerzero-oft-pending") {
        const source = escrow.inFlightSource;
        if (escrow.account !== source.sides[0]?.oappAddress || source.localDecimals !== canonical?.decimals ||
          source.sides[0]?.tokenAddress !== canonical?.address || source.sides[0]?.localDecimals !== canonical?.decimals ||
          source.sides.some(side => !plan.deployments.some(row => row.chainId === side.chainId &&
            row.address === side.tokenAddress && row.decimals === side.localDecimals &&
            row.claimUnit === canonical?.claimUnit &&
            (row.read.kind === "evm-total-supply" || row.read.kind === "evm-balance")))) {
          ctx.addIssue({ code: "custom", message: "OFT paths must bind the escrow and every exact same-claim pinned token holding" });
        }
      }
    }
  }
  if (plan.liabilityInFlightSource !== null && "kind" in plan.liabilityInFlightSource) {
    const source = plan.liabilityInFlightSource, canonical = plan.deployments[0];
    if (source.kind === "evm-layerzero-oft-pending") {
      if (canonical?.chainId !== source.chainId ||
        canonical?.decimals !== source.localDecimals || canonical?.address !== source.sides[0]?.tokenAddress ||
        canonical?.decimals !== source.sides[0]?.localDecimals ||
        source.sides.some(side => !plan.deployments.some(row => row.chainId === side.chainId &&
          row.address === side.tokenAddress && row.decimals === side.localDecimals &&
          row.claimUnit === canonical?.claimUnit &&
          (row.read.kind === "evm-total-supply" || row.read.kind === "evm-balance")))) {
        ctx.addIssue({ code: "custom", message: "On-chain liability pending must bind an exact pinned OFT census in canonical token units" });
      }
    } else if (source.kind === "evm-ccip-pending") {
      if (source.chainId !== canonical?.chainId || source.amountDecimals !== canonical?.decimals ||
        source.lockBoxes !== undefined ||
        source.lanes.some(lane => [lane.source, lane.destination].some(side =>
          !plan.deployments.some(row => row.chainId === side.chainId && row.address === side.tokenAddress &&
            row.decimals === side.decimals && row.claimUnit === canonical?.claimUnit)))) {
        ctx.addIssue({ code: "custom", message: "Typed CCIP liability requires exact common-claim holding identities" });
      }
    } else {
      ctx.addIssue({ code: "custom", message: "Typed liability pending requires a supported OFT or CCIP census" });
    }
  }
  if (plan.inFlightTreatment === "atomic-native-wrapper" &&
    (plan.accountingFamily !== "native-wrapped" || plan.escrows.length === 0 || plan.liabilityInFlightSource !== null ||
      !plan.deployments.some(row => row.holdingKind === "native-gas") ||
      plan.escrows.some(escrow => escrow.inFlightSource !== null))) ctx.addIssue({ code: "custom", message: "Atomic in-flight proof applies only to a reviewed native-wrapper accounting scope" });
  if (plan.inFlightTreatment === "observed-reconciled" && plan.escrows.some(escrow => escrow.inFlightSource === null)) ctx.addIssue({ code: "custom", message: "Asynchronous escrow accounting requires an observed pending source" });
  if (plan.expiresAtSec <= plan.reviewedAtSec || plan.expiresAtSec - plan.reviewedAtSec > vocabulary.reviewMaxAgeDays * 86400) ctx.addIssue({ code: "custom", message: "Explicit expiry exceeds review budget" });
  if (plan.deployments.some(row => row.claimUnit !== plan.commonClaimUnit && row.conversionSourceId === null)) ctx.addIssue({ code: "custom", message: "Distinct claim units require sourced conversion" });
  if (new Set(plan.conversionSources.map(row => row.sourceId)).size !== plan.conversionSources.length || plan.deployments.some(row => row.conversionSourceId !== null && !plan.conversionSources.some(source => source.sourceId === row.conversionSourceId))) ctx.addIssue({ code: "custom", message: "Conversion source must bind an exact reviewed read" });
  for (const source of plan.conversionSources) {
    if (!("kind" in source)) continue;
    const rows = plan.deployments.filter(row => row.conversionSourceId === source.sourceId);
    if (rows.length !== 1 || rows.some(row => row.chainId !== source.chainId || row.address !== source.vaultAddress ||
      row.decimals !== source.shareDecimals || row.amountBasis !== "fixed-token-units" ||
      row.claimUnit === plan.commonClaimUnit || (row.read.kind !== "evm-total-supply" && row.read.kind !== "evm-balance"))) {
      ctx.addIssue({ code: "custom", message: "ERC-4626 conversion must bind exactly its pinned vault holding and distinct share unit" });
    }
  }
  if (plan.escrows.some(row => !keys.includes(row.canonicalDeploymentKey) || row.receiptDeploymentKeys.some(key => !keys.includes(key) || key === row.canonicalDeploymentKey)) || plan.exclusions.some(row => !keys.includes(row.deploymentKey))) ctx.addIssue({ code: "custom", message: "Accounting rule references an unknown holding" });
});
/** A local attribution census; never certifies the rest of the asset's liabilities. */
export const ReviewedProviderChainPartitionSchema = z.strictObject({
  assetId: CanonicalTextSchema, chainId: CanonicalChainIdSchema,
  reviewer: CanonicalTextSchema, reviewedAtSec: UnixSecondsSchema, expiresAtSec: UnixSecondsSchema,
  evidenceUrls: z.array(z.string().url().refine(url => url.startsWith("https://"))).min(1),
  /** The code that adds up the chain row: a DefiLlama adapter, or Pharos's own on-chain supply plan. */
  adapterSourceUrls: z.array(z.string().url().regex(/^https:\/\/raw\.githubusercontent\.com\/(?:DefiLlama\/peggedassets-server\/[0-9a-f]{40}\/src\/adapters\/peggedAssets\/[^?#]+|TokenBrice\/pharos-watch\/[0-9a-f]{40}\/shared\/lib\/onchain-supply-probe\.ts)$/)).min(1).max(4),
  /** `single-counted-deployment`: the pinned adapter reads one listed deployment, so the row is that token's alone. */
  accounting: z.enum(["disjoint-same-unit-total-supplies", "single-counted-deployment"]), exhaustiveChainScope: z.literal(true),
  rationale: CanonicalTextSchema,
  deployments: z.array(z.strictObject({
    address: CanonicalTextSchema, decimals: z.number().int().min(0).max(36),
    routeId: CanonicalTextSchema, countedByProvider: z.literal(false).optional(),
  })).min(2).max(8),
}).superRefine((review, ctx) => {
  const addressFormat = review.chainId === "solana" ? /^[1-9A-HJ-NP-Za-km-z]{32,44}$/ : review.chainId === "movement" ? /^0x[0-9a-f]{64}$/
    : CHAIN_META[review.chainId]?.type === "evm" ? /^0x[0-9a-f]{40}$/ : null;
  if (review.deployments.some(row => !addressFormat?.test(row.address))) {
    ctx.addIssue({ code: "custom", message: "Chain partition addresses must use the exact chain format" });
  }
  const counted = review.deployments.filter(row => row.countedByProvider !== false).length;
  if (review.accounting === "single-counted-deployment" ? counted !== 1
    : counted !== review.deployments.length || review.chainId === "movement") {
    ctx.addIssue({ code: "custom", message: "Chain partition accounting must match the deployments its provider row counts" });
  }
  if (new Set(review.deployments.map(row => row.address)).size !== review.deployments.length ||
    review.deployments.some(row => row.routeId !== `${review.chainId}:${row.address}`)) {
    ctx.addIssue({ code: "custom", message: "Chain partition requires unique exact deployment routes" });
  }
  if (review.expiresAtSec <= review.reviewedAtSec || review.expiresAtSec - review.reviewedAtSec > vocabulary.reviewMaxAgeDays * 86400) {
    ctx.addIssue({ code: "custom", message: "Chain partition expiry exceeds review budget" });
  }
});
export type ReviewedProviderChainPartition = z.infer<typeof ReviewedProviderChainPartitionSchema>;
/** Attribution only: this proof never changes a provider observation or liability census. */
export const ReviewedProviderRowExclusionSchema = z.strictObject({
  assetId: CanonicalTextSchema, providerChainLabel: CanonicalTextSchema,
  belongsToAssetId: CanonicalTextSchema, chainId: CanonicalChainIdSchema, contractAddress: z.string().regex(/^0x[0-9a-f]{40}$/),
  reviewer: CanonicalTextSchema, reviewedAtSec: UnixSecondsSchema, expiresAtSec: UnixSecondsSchema,
  evidenceUrls: z.array(z.string().url().refine(url => url.startsWith("https://"))).min(1), rationale: CanonicalTextSchema,
  provenance: z.strictObject({
    provider: z.literal("defillama"), providerAssetId: CanonicalTextSchema,
    adapterSourceUrl: z.string().url().regex(/^https:\/\/raw\.githubusercontent\.com\/DefiLlama\/peggedassets-server\/[0-9a-f]{40}\/src\/adapters\/peggedAssets\/[^?#]+$/),
    blockNumber: z.number().int().positive(), blockHash: z.string().regex(/^0x[0-9a-f]{64}$/), observedAtSec: UnixSecondsSchema,
    rpcUrl: z.string().url().refine(url => url.startsWith("https://")),
    remoteChainId: CanonicalChainIdSchema, remoteTokenAddress: z.string().regex(/^0x[0-9a-f]{40}$/),
  }),
}).superRefine((review, ctx) => {
  if (review.assetId === review.belongsToAssetId) ctx.addIssue({ code: "custom", message: "Excluded row must belong to a distinct asset" });
  if (review.expiresAtSec <= review.reviewedAtSec || review.expiresAtSec - review.reviewedAtSec > vocabulary.reviewMaxAgeDays * 86400 ||
    review.provenance.observedAtSec > review.reviewedAtSec) ctx.addIssue({ code: "custom", message: "Provider-row proof exceeds its reviewed research window" });
});
export const AdmittedProviderRowExclusionSchema = z.strictObject({
  review: ReviewedProviderRowExclusionSchema, deploymentRouteKey: CanonicalTextSchema,
  supplyShare: z.number().finite().min(0).max(1),
});
const CuratedNativeSingleRouteReviewSchema = z.strictObject({
  assetId: CanonicalTextSchema, routeId: CanonicalTextSchema, reviewer: CanonicalTextSchema,
  reviewedAt: StrictIsoDateSchema, rationale: CanonicalTextSchema,
});
export type CuratedNativeSingleRouteSupplyAttribution = z.infer<typeof CuratedNativeSingleRouteReviewSchema>;
export const ReviewedEconomicSupplyPlanFileSchema = uniqueKeyedCollectionSchema({ itemSchema: ReviewedEconomicSupplyPlanSchema, collectionKey: "reviews", duplicateMessage: "Duplicate economic supply plan", noteSchema: CanonicalTextSchema }).extend({
  nativeSingleRouteReviews: z.array(CuratedNativeSingleRouteReviewSchema).superRefine((rows, ctx) => {
    if (new Set(rows.map(row => row.assetId)).size !== rows.length) ctx.addIssue({ code: "custom", message: "Duplicate native single-route review" });
  }),
  independentLiabilityAssetIds: z.array(CanonicalTextSchema).superRefine((ids, ctx) => {
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: "custom", message: "Duplicate independent-liability eligibility" });
  }),
  // Full-file authoring validation; runtime evidence and collisions are asset-local.
  providerRowExclusionReviews: z.array(z.object({ assetId: CanonicalTextSchema }).passthrough()).superRefine((rows, ctx) => {
    const keys = rows.map(row => `${row.assetId}:${String(row.providerChainLabel)}`);
    if (new Set(keys).size !== keys.length) ctx.addIssue({ code: "custom", message: "Duplicate provider-row exclusion review" });
  }).optional(),
  providerChainPartitionReviews: z.array(z.object({ assetId: CanonicalTextSchema }).passthrough()).optional(),
});
/** Only envelope structure and attribution are global; plan evidence and provider-row collisions are asset-local (R8). */
export const ReviewedEconomicSupplyPlanEnvelopeSchema = ReviewedEconomicSupplyPlanFileSchema.omit({ reviews: true, providerRowExclusionReviews: true }).extend({
  reviews: z.array(z.object({ assetId: CanonicalTextSchema }).passthrough()),
  providerRowExclusionReviews: z.array(z.object({ assetId: CanonicalTextSchema }).passthrough()).optional(),
});
export type ReviewedEconomicSupplyPlan = z.infer<typeof ReviewedEconomicSupplyPlanSchema>;
export function escrowBackingAccounts(
  escrow: Pick<ReviewedEconomicSupplyPlan["escrows"][number], "id" | "account" | "additionalAccounts">,
): Array<{ id: string; account: string }> {
  return [
    { id: escrow.id, account: escrow.account },
    ...(escrow.additionalAccounts ?? []).map(account => ({ id: `${escrow.id}:${account.toLowerCase()}`, account })),
  ];
}
const EconomicSupplyObservationSchema = z.strictObject({
  id: CanonicalTextSchema, deploymentKey: CanonicalTextSchema, amount: DecimalSchema,
  observedAtSec: UnixSecondsSchema, anchor: CanonicalTextSchema, anchorHash: CanonicalTextSchema, responseSha256: Sha256Schema,
  curvePendingProof: CurvePendingProofSchema.optional(),
  l2MessengerPendingProof: L2MessengerPendingProofSchema.optional(),
  layerZeroOftPendingProof: LayerZeroOftPendingProofSchema.optional(),
  ccipPendingProof: CcipPendingProofSchema.optional(),
});
const EconomicSupplyReferenceSchema = z.strictObject({
  sourceId: CanonicalTextSchema, sourceGeneration: CanonicalTextSchema, observedAtSec: UnixSecondsSchema,
  // eslint-disable-next-line security/detect-unsafe-regex -- anchored linear unsigned-decimal shape; groups cannot overlap.
  value: z.string().regex(/^[0-9]+(\.[0-9]+)?$/).refine(value => Number(value) > 0 && Number.isFinite(Number(value))),
  responseSha256: Sha256Schema,
  erc4626Proof: z.strictObject({
    anchor: z.number().int().nonnegative(), anchorHash: z.string().regex(/^0x[0-9a-f]{64}$/),
    assets: z.string().regex(/^[1-9][0-9]*$/).max(78),
  }).optional(),
});
export const ReviewedEconomicDeploymentPartitionSchema = z.strictObject({
  model: z.literal(REVIEWED_ECONOMIC_SUPPLY_MODEL), assetId: CanonicalTextSchema,
  baseInputGenerationId: BaseInputGenerationIdSchema, sourceGeneration: CanonicalTextSchema, registryFingerprint: Sha256Schema,
  scoringClockSec: UnixSecondsSchema, observedAtSec: UnixSecondsSchema, captureStartedAtSec: UnixSecondsSchema, captureEndedAtSec: UnixSecondsSchema,
  planDigest: Sha256Schema, routeInventoryDigest: Sha256Schema,
  aggregate: z.strictObject({ sourceGeneration: CanonicalTextSchema, observedAtSec: UnixSecondsSchema, supplyUsd: NonNegativeFiniteSchema }),
  referencePrice: EconomicSupplyReferenceSchema, conversions: z.array(EconomicSupplyReferenceSchema).max(64),
  observations: z.array(EconomicSupplyObservationSchema).min(1).max(256),
  inFlight: z.array(EconomicSupplyObservationSchema).max(64),
  deployments: z.array(z.strictObject({ deploymentKey: CanonicalTextSchema, chainId: CanonicalChainIdSchema, routeId: CanonicalTextSchema.nullable(), holdingKind: EconomicSupplyHoldingKindSchema, currentSupplyUsd: NonNegativeFiniteSchema })).min(1).max(64),
  unattributedSupplyUsd: NonNegativeFiniteSchema, quantitativeCompleteness: z.boolean(),
});
export type ReviewedEconomicDeploymentPartition = z.infer<typeof ReviewedEconomicDeploymentPartitionSchema>;
export type EconomicSupplyObservation = z.infer<typeof EconomicSupplyObservationSchema>;
export type EconomicSupplyReference = z.infer<typeof EconomicSupplyReferenceSchema>;

const ReviewedDeploymentSupplyObservationSchema = z.strictObject({
  routeId: z.string().trim().min(1),
  chainId: z.string().trim().min(1),
  contractAddress: z.string().trim().min(1),
  decimals: z.number().int().min(0).max(36),
  rawSupply: z.string().regex(/^(0|[1-9][0-9]*)$/),
  blockNumberOrSlot: z.string().regex(/^(0|[1-9][0-9]*)$/),
  blockTimeSec: z.number().int().nonnegative(),
  blockHash: z.string().trim().min(1),
  runtimeCodeSha256: Sha256Schema.optional(),
  implementationAddress: z.string().trim().min(1).optional(),
  implementationCodeSha256: Sha256Schema.optional(),
  underlyingTokenAddress: z.string().trim().min(1).optional(),
  controllerAddress: z.string().trim().min(1).optional(),
  controllerProgramOwner: z.string().trim().min(1).optional(),
  programOwner: z.string().trim().min(1).optional(),
  mintAuthority: z.string().trim().min(1).optional(),
});
export type ReviewedDeploymentSupplyObservation = z.output<typeof ReviewedDeploymentSupplyObservationSchema>;
const ReviewedDeploymentSupplyRowSchema = ReviewedDeploymentSupplyObservationSchema.extend({
  currentSupplyUsd: z.number().finite().nonnegative(),
});
export type ReviewedDeploymentSupplyRow = z.output<typeof ReviewedDeploymentSupplyRowSchema>;

export const ReviewedDeploymentUnitPartitionSchema = z.strictObject({
  model: z.literal("reviewed-deployment-unit-partition-v1"),
  assetId: z.string().trim().min(1),
  observedAtSec: z.number().int().nonnegative(),
  captureStartedAtSec: z.number().int().nonnegative(),
  captureEndedAtSec: z.number().int().nonnegative(),
  registryFingerprint: Sha256Schema,
  routeInventoryDigest: Sha256Schema,
  deployments: z.array(ReviewedDeploymentSupplyRowSchema).min(2),
  /** 10.26: re-derived from the last admitted packet of this generation within the carry-forward window. */
  carriedForwardFromGenerationId: z.string().min(1).optional(),
});
export type ReviewedDeploymentUnitPartitionV1 = z.output<typeof ReviewedDeploymentUnitPartitionSchema>;

const XautLockMintObservationSchema = z.strictObject({
  chainId: z.literal("ethereum"),
  canonicalTokenAddress: EvmAddressSchema,
  adapterAddress: EvmAddressSchema,
  decimals: z.number().int().min(0).max(36),
  canonicalTotalSupplyRaw: z.string().regex(/^(0|[1-9][0-9]*)$/),
  treasuryAddress: EvmAddressSchema,
  treasuryBalanceRaw: z.string().regex(/^(0|[1-9][0-9]*)$/),
  adapterLockedSupplyRaw: z.string().regex(/^(0|[1-9][0-9]*)$/),
  blockNumber: z.number().int().nonnegative(),
  blockTimeSec: z.number().int().nonnegative(),
  blockHash: EvmWordSchema,
  canonicalRuntimeCodeSha256: Sha256Schema,
  canonicalImplementationAddress: EvmAddressSchema,
  canonicalImplementationCodeSha256: Sha256Schema,
  adapterRuntimeCodeSha256: Sha256Schema,
  adapterImplementationAddress: EvmAddressSchema,
  adapterImplementationCodeSha256: Sha256Schema,
  adapterTokenAddress: EvmAddressSchema,
  adapterEndpointAddress: EvmAddressSchema,
  disclosure: z.strictObject({
    sourceId: z.literal("tether-transparency:xaut:ethereum"),
    sourceConfigDigest: Sha256Schema,
    sourceTimestampSec: z.number().int().nonnegative(),
    responseSha256: Sha256Schema,
    totalAuthorizedRaw: z.string().regex(/^(0|[1-9][0-9]*)$/),
    notIssuedRaw: z.string().regex(/^(0|[1-9][0-9]*)$/),
    quarantinedRaw: z.string().regex(/^(0|[1-9][0-9]*)$/),
  }),
});
export type XautLockMintObservation = z.output<typeof XautLockMintObservationSchema>;

export const XautRepresentationGroupSupplyAttributionV2Schema = z.strictObject({
  model: z.literal("canonical-lock-mint-group-partition-v2"),
  assetId: z.literal("xaut-tether"),
  observedAtSec: z.number().int().nonnegative(),
  /** 10.26: re-derived from the last admitted packet of this generation within the carry-forward window. */
  carriedForwardFromGenerationId: z.string().min(1).optional(),
  registryFingerprint: Sha256Schema,
  routeInventoryDigest: Sha256Schema,
  canonical: z.strictObject({
    routeId: z.string().min(1),
    chainId: z.literal("ethereum"),
    currentSupplyUsd: z.number().finite().positive(),
  }),
  representationGroup: z.strictObject({
    deploymentRouteKey: z.string().min(1),
    representationId: z.literal("xaut0-omnichain"),
    routeIds: z.array(z.string().min(1)).min(1),
    riskTier: BridgeRouteRiskTierSchema,
    failureDomainKeys: z.array(z.string().min(1)).min(1),
    currentSupplyUsd: z.number().finite().positive(),
  }),
  observation: XautLockMintObservationSchema,
});
export type XautRepresentationGroupSupplyAttributionV2 = z.output<typeof XautRepresentationGroupSupplyAttributionV2Schema>;
