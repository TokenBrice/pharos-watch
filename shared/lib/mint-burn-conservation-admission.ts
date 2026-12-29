import { canonicalTronAddress } from "./tron-address";
import {
  BONUS_MULTIPLIER_SIGNATURE,
  CONSERVATION_SELECTOR as SELECTOR,
  CONSERVATION_WORD as WORD,
  conservationIdentityAddress,
  isMintBurnConservationUnsupportedReason,
  type MintBurnConservationRuntimeEntry,
  type ReviewedConservationEntry,
} from "./mint-burn-conservation-primitives";

const UNSIGNED_DECIMAL = /^\d+$/;
const SIGNED_DECIMAL = /^-?\d+$/;
const ZERO_WORD = /^0x0{64}$/;

function isPassingReviewedConservationWindow(window: unknown): boolean {
  if (typeof window !== "object" || window === null) return false;
  if (!("residualRaw" in window) || !("mintRaw" in window) || !("burnRaw" in window) ||
    !("supplyDeltaRaw" in window) || !("fromBlockHash" in window) || !("toBlockHash" in window)) return false;
  const { residualRaw, mintRaw, burnRaw, supplyDeltaRaw, fromBlockHash, toBlockHash } =
    window as Record<"residualRaw" | "mintRaw" | "burnRaw" | "supplyDeltaRaw" | "fromBlockHash" | "toBlockHash", unknown>;
  if (residualRaw !== "0"
    || typeof mintRaw !== "string" || !UNSIGNED_DECIMAL.test(mintRaw)
    || typeof burnRaw !== "string" || !UNSIGNED_DECIMAL.test(burnRaw)
    || typeof supplyDeltaRaw !== "string" || !SIGNED_DECIMAL.test(supplyDeltaRaw)
    || typeof fromBlockHash !== "string" || !WORD.test(fromBlockHash) || ZERO_WORD.test(fromBlockHash)
    || typeof toBlockHash !== "string" || !WORD.test(toBlockHash) || ZERO_WORD.test(toBlockHash)
    || fromBlockHash.toLowerCase() === toBlockHash.toLowerCase()) return false;
  try {
    return BigInt(mintRaw) - BigInt(burnRaw) === BigInt(supplyDeltaRaw);
  } catch {
    return false;
  }
}

/**
 * Section-3 structural rules for one reviewed sidecar entry. Returns one message per
 * violated rule; an empty array means the entry is structurally valid.
 */
export function validateReviewedConservationEntry(entry: ReviewedConservationEntry): string[] {
  const label = `${entry.chainId}/${entry.stablecoinId}/${entry.address}/${entry.decimals}`;
  if (entry.disposition !== "admitted" && entry.disposition !== "unsupported") {
    return [`${label}: disposition must be "admitted" or "unsupported"`];
  }
  if (entry.chainId === "tron") {
    if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(entry.address) || canonicalTronAddress(entry.address) == null) {
      return [`${label}: address must be a checksummed Tron Base58 value`];
    }
  } else if (!/^0x[0-9a-f]{40}$/.test(entry.address)) return [`${label}: address must be a lowercase 0x-hex value`];
  if (!Number.isSafeInteger(entry.decimals) || entry.decimals < 0) return [`${label}: decimals must be a non-negative integer`];
  const range = entry.supplyBurnProof?.range;
  if (range) {
    if (entry.disposition !== "unsupported" ||
      entry.chainId !== "ethereum" || entry.identity?.sourceVerified !== true || entry.totalSupplyView?.isStoredSum !== true ||
      !entry.unsupportedReason?.startsWith("zero-address-transfer-without-supply-change:") ||
      range.law !== "paired-supply-zero-transfers-v1" || !["source-only", "require-empty"].includes(range.mintEvidence) ||
      (entry.eventSet != null && entry.eventSet !== "transfer") ||
      (entry.invariant != null && entry.invariant !== "transfer-supply")) return [`${label}: invalid conditional range law`];
    if (entry.identity?.proxy?.isProxy === true && !range.guard) return [`${label}: range law requires a proxy guard`];
    if (range.guard?.status === "pinned" && (!WORD.test(range.guard.slot) ||
      !/^0x[0-9a-f]{40}$/.test(range.guard.expected) || !WORD.test(range.guard.changeTopic))) {
      return [`${label}: invalid conditional range guard`];
    }
  }
  const receiptEvent = entry.supplyBurnProof?.receiptEvent;
  if (receiptEvent) {
    const hasSlot = receiptEvent.amountSlot !== undefined;
    const hasTopic = receiptEvent.amountTopic !== undefined;
    if ((receiptEvent.emitter != null && !/^0x[0-9a-f]{40}$/.test(receiptEvent.emitter))
      || typeof receiptEvent.signature !== "string" || receiptEvent.signature.length === 0
      || !WORD.test(receiptEvent.topicHash ?? "")
      || !Number.isSafeInteger(receiptEvent.topicArity) || receiptEvent.topicArity < 2 || receiptEvent.topicArity > 4
      || !Number.isSafeInteger(receiptEvent.dataWords) || receiptEvent.dataWords < 0
      || !Number.isSafeInteger(receiptEvent.accountTopic) || receiptEvent.accountTopic < 1 || receiptEvent.accountTopic >= receiptEvent.topicArity
      || hasSlot === hasTopic
      || (hasSlot && (!Number.isSafeInteger(receiptEvent.amountSlot) || receiptEvent.amountSlot! < 0 || receiptEvent.amountSlot! >= receiptEvent.dataWords))
      || (hasTopic && (!Number.isSafeInteger(receiptEvent.amountTopic) || receiptEvent.amountTopic! < 1 || receiptEvent.amountTopic! >= receiptEvent.topicArity))
      || (receiptEvent.adjacency != null && receiptEvent.adjacency !== "next-log")) {
      return [`${label}: invalid supplyBurnProof receiptEvent`];
    }
  }
  if (entry.disposition === "unsupported") {
    return isMintBurnConservationUnsupportedReason(entry.unsupportedReason)
      ? [] : [`${label}: unsupported requires a reason from the fixed vocabulary`];
  }
  const problems: string[] = [];
  const notes = typeof entry.notes === "string" ? entry.notes : "";
  if (entry.identity?.sourceVerified !== true && !notes.startsWith("source-exception:")) {
    problems.push(`${label}: admitted requires identity.sourceVerified or a notes exception starting "source-exception:"`);
  }
  const externalMatch = Array.isArray(entry.identity?.externalMatches) && entry.identity.externalMatches.some((match) =>
    typeof match?.value === "string" && conservationIdentityAddress(entry.chainId, match.value) === entry.address);
  const identityIssue = typeof entry.identityIssue === "string" ? entry.identityIssue : "";
  if (!externalMatch && !identityIssue.startsWith("no-external-match:")) {
    problems.push(`${label}: admitted requires an externalMatches value equal to the address or an identityIssue starting "no-external-match:"`);
  }
  if (entry.identity?.onChain?.decimals !== entry.decimals) problems.push(`${label}: identity.onChain.decimals must equal the entry decimals`);
  if (!Array.isArray(entry.unpairedPaths) || entry.unpairedPaths.length > 0) {
    problems.push(`${label}: admitted requires unpairedPaths to be empty`);
  }
  // The shares law audits the stored totalShares view, so totalSupply() being computed is expected.
  if (entry.totalSupplyView?.isStoredSum !== true && entry.invariant !== "usdo-bonus-multiplier-shares") {
    problems.push(`${label}: admitted requires totalSupplyView.isStoredSum to be true`);
  }
  // The zero-address Transfer pairing rule only governs laws that sum Transfer events.
  if (entry.eventSet !== "config-events" && entry.zeroRecipientTransferReverts === false && entry.zeroRecipientTransferBurns !== true) {
    problems.push(`${label}: admitted requires zeroRecipientTransferReverts !== false or zeroRecipientTransferBurns true`);
  }
  problems.push(...validateReviewedConservationLaw(entry, label));
  if (!Array.isArray(entry.windows) || !entry.windows.some(isPassingReviewedConservationWindow)) {
    problems.push(`${label}: admitted requires at least one window with residualRaw "0", mintRaw - burnRaw === supplyDeltaRaw and distinct boundary hashes`);
  }
  return problems;
}

const CONSERVATION_AMOUNT_ENCODINGS: Readonly<Record<string, true>> = {
  "transfer-value": true,
  "first-data-uint256": true,
  "nth-data-uint256": true,
  "data-minus-data-uint256": true,
};
const CONSERVATION_INVARIANTS: Readonly<Record<string, true>> = {
  "transfer-supply": true,
  "transfer-plus-vault-yield": true,
  "usdo-bonus-multiplier-shares": true,
};

/**
 * Structural rules for the runtime law fields of one sidecar entry (eventSet, invariant,
 * conservationOnlyEvents, requiresNotDeprecated, invariantParams).
 */
function validateReviewedConservationLaw(entry: MintBurnConservationRuntimeEntry, label: string): string[] {
  const problems: string[] = [];
  if (entry.eventSet != null && entry.eventSet !== "transfer" && entry.eventSet !== "config-events") {
    problems.push(`${label}: eventSet must be "transfer" or "config-events"`);
  }
  if (entry.invariant != null && CONSERVATION_INVARIANTS[entry.invariant] !== true) {
    problems.push(`${label}: invariant must be "transfer-supply", "transfer-plus-vault-yield" or "usdo-bonus-multiplier-shares"`);
  }
  if (entry.requiresNotDeprecated != null && typeof entry.requiresNotDeprecated !== "boolean") {
    problems.push(`${label}: requiresNotDeprecated must be a boolean`);
  }
  if ((entry.invariant === "transfer-plus-vault-yield" || entry.invariant === "usdo-bonus-multiplier-shares") &&
    entry.eventSet != null && entry.eventSet !== "transfer") {
    problems.push(`${label}: invariant ${entry.invariant} requires eventSet "transfer"`);
  }
  if (entry.invariant === "transfer-plus-vault-yield" &&
    !(entry.conservationOnlyEvents ?? []).some((def) => (def.role ?? "sum") === "sum" && def.emitter)) {
    problems.push(`${label}: invariant transfer-plus-vault-yield requires a summed conservationOnlyEvents def with an emitter address`);
  }
  if (entry.invariant === "usdo-bonus-multiplier-shares" &&
    !(entry.conservationOnlyEvents ?? []).some((def) => def.signature === BONUS_MULTIPLIER_SIGNATURE && def.role === "guard")) {
    problems.push(`${label}: invariant usdo-bonus-multiplier-shares requires a guard def ${BONUS_MULTIPLIER_SIGNATURE}`);
  }
  const defs = entry.conservationOnlyEvents ?? [];
  if (!Array.isArray(defs)) {
    problems.push(`${label}: conservationOnlyEvents must be an array`);
  } else {
    const seenEmitterTopics = new Set<string>();
    for (const def of defs) {
      const defLabel = `${label}: conservationOnlyEvents ${typeof def?.signature === "string" ? def.signature : "<unnamed>"}`;
      if (typeof def !== "object" || def === null) {
        problems.push(`${defLabel}: must be an object`);
        continue;
      }
      if (typeof def.signature !== "string" || def.signature.length === 0) problems.push(`${defLabel}: signature must be a non-empty string`);
      if (!WORD.test(def.topicHash ?? "")) problems.push(`${defLabel}: topicHash must be a lowercase 0x-hex topic`);
      if (def.emitter != null && !/^0x[0-9a-f]{40}$/.test(def.emitter)) problems.push(`${defLabel}: emitter must be a lowercase 0x-hex address`);
      const role = def.role ?? "sum";
      if (role !== "sum" && role !== "guard") problems.push(`${defLabel}: role must be "sum" or "guard"`);
      if (role === "sum") {
        if (def.direction !== "mint" && def.direction !== "burn") problems.push(`${defLabel}: sum defs require direction "mint" or "burn"`);
        if (typeof def.amountEncoding !== "string" || CONSERVATION_AMOUNT_ENCODINGS[def.amountEncoding] !== true) {
          problems.push(`${defLabel}: sum defs require an amountEncoding "transfer-value", "first-data-uint256", "nth-data-uint256" or "data-minus-data-uint256"`);
        }
        if (def.amountEncoding === "nth-data-uint256" && !Number.isSafeInteger(def.dataSlot)) {
          problems.push(`${defLabel}: nth-data-uint256 requires a non-negative integer dataSlot`);
        }
        if (def.amountEncoding === "data-minus-data-uint256" &&
          (!Number.isSafeInteger(def.dataSlot) || !Number.isSafeInteger(def.secondDataSlot))) {
          problems.push(`${defLabel}: data-minus-data-uint256 requires non-negative integer dataSlot and secondDataSlot`);
        }
      }
      const arity = def.topicArity ?? 3;
      if (!Number.isSafeInteger(arity) || arity < 1 || arity > 4) problems.push(`${defLabel}: topicArity must be an integer between 1 and 4`);
      if (def.filterTopic != null && (!Number.isSafeInteger(def.filterTopic.index) || def.filterTopic.index < 1 ||
        def.filterTopic.index >= arity || !WORD.test(def.filterTopic.value))) {
        problems.push(`${defLabel}: filterTopic must reference an indexed topic slot with a 0x-hex word value`);
      }
      const emitterTopic = `${(def.emitter ?? entry.address).toLowerCase()}\u0000${(def.topicHash ?? "").toLowerCase()}`;
      if (WORD.test(def.topicHash ?? "") && seenEmitterTopics.has(emitterTopic)) {
        problems.push(`${defLabel}: duplicates a previous emitter+topicHash pair`);
      }
      seenEmitterTopics.add(emitterTopic);
    }
  }
  const params = entry.invariantParams;
  if (params != null && typeof params !== "object") {
    problems.push(`${label}: invariantParams must be an object`);
  } else if (params != null) {
    if (params.supplySelector != null && !SELECTOR.test(params.supplySelector)) {
      problems.push(`${label}: invariantParams.supplySelector must be a 0x-hex 4-byte selector`);
    }
    const views = params.boundaryViews;
    if (views != null && !Array.isArray(views)) {
      problems.push(`${label}: invariantParams.boundaryViews must be an array`);
    } else if (Array.isArray(views)) {
      const names = new Set<string>();
      for (const view of views) {
        const viewLabel = `${label}: invariantParams.boundaryViews ${typeof view?.name === "string" ? view.name : "<unnamed>"}`;
        if (typeof view !== "object" || view === null || typeof view.name !== "string" || view.name.length === 0) {
          problems.push(`${viewLabel}: must be an object with a non-empty name`);
          continue;
        }
        if (names.has(view.name)) problems.push(`${viewLabel}: duplicate view name`);
        names.add(view.name);
        if (!/^0x[0-9a-f]{40}$/.test(view.address ?? "")) problems.push(`${viewLabel}: address must be a lowercase 0x-hex address`);
        const call = view.call;
        if (call?.kind === "eth_call") {
          if (!SELECTOR.test(call.selector ?? "")) problems.push(`${viewLabel}: eth_call selector must be 0x-hex 4 bytes`);
        } else if (call?.kind === "eth_getStorageAt") {
          if (!WORD.test(call.slot ?? "")) problems.push(`${viewLabel}: eth_getStorageAt slot must be a 0x-hex word`);
        } else {
          problems.push(`${viewLabel}: call must be an eth_call selector or an eth_getStorageAt slot`);
        }
        if (view.expect != null && !/^0x[0-9a-f]{1,64}$/.test(view.expect)) {
          problems.push(`${viewLabel}: expect must be a 0x-hex value`);
        }
      }
    }
  }
  return problems;
}
