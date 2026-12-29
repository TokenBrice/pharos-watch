#!/usr/bin/env node

/**
 * Worker runtime lookup for mint/burn raw-token conservation eligibility.
 *
 * The committed shards in `worker/src/lib/mint-burn-conservation-reviewed/`
 * carry the full reviewer evidence — identity proof, supply-path review, audited
 * windows — and grow with every admission wave. The Worker must not parse it at
 * isolate startup on the mint/burn lane (ADR-23/24/25 CPU/memory history, 128 MB
 * limit), so this generator projects it down to the identity and eligibility
 * fields and writes `worker/src/lib/mint-burn-conservation-runtime.generated.json`,
 * the only conservation file the Worker imports. Tests, the admission CLI, and
 * docs keep reading the reviewed shards directly.
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compareCodeUnits } from "@shared/lib/compare";
import { validateReviewedConservationEntry } from "@shared/lib/mint-burn-conservation-admission";
import type { ReviewedConservationEntry } from "@shared/lib/mint-burn-conservation-primitives";
import { runGeneratorCli } from "../lib/generated-artifacts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SIDECAR_REL = "worker/src/lib/mint-burn-conservation-reviewed";
const OUTPUT_REL = "worker/src/lib/mint-burn-conservation-runtime.generated.json";

type ConservationIdentity = Pick<MintBurnConservationRuntimeEntry, "chainId" | "stablecoinId" | "address">;

// Decimals are reviewed attributes. A correction replaces the same address shard.
export function conservationShardName({ chainId, stablecoinId, address }: ConservationIdentity): string {
  if (![chainId, stablecoinId].every(id => typeof id === "string" && /^[a-z0-9-]+$/.test(id)) ||
      typeof address !== "string" || !(chainId === "tron" ? /^T[1-9A-HJ-NP-Za-km-z]{33}$/ : /^0x[0-9a-f]{40}$/).test(address)) {
    throw new Error(`${SIDECAR_REL}: invalid conservation shard identity`);
  }
  return `${chainId}__${stablecoinId}__${address}.json`;
}

export function assembleConservationReviews<T extends ConservationIdentity>(entries: T[]) {
  // Sort fields separately so a shorter ID precedes its longer variants.
  entries.sort((a, b) => compareCodeUnits(a.chainId, b.chainId) ||
    compareCodeUnits(a.stablecoinId, b.stablecoinId) || compareCodeUnits(a.address, b.address));
  return { version: 1, entries };
}

export function loadConservationReviews<T extends ConservationIdentity = ConservationIdentity>(directory = resolve(REPO_ROOT, SIDECAR_REL)) {
  const entries = readdirSync(directory).map(file => {
    const entry = JSON.parse(readFileSync(resolve(directory, file), "utf8")) as T;
    if (conservationShardName(entry) !== file) throw new Error(`${SIDECAR_REL}/${file}: identity mismatch`);
    return entry;
  });
  if (!entries.length) throw new Error(`${SIDECAR_REL}: no reviewed identities`);
  return assembleConservationReviews(entries);
}

/** Identity and eligibility fields only; every other sidecar key is evidence. */
const RUNTIME_ENTRY_KEYS = [
  "chainId",
  "stablecoinId",
  "address",
  "decimals",
  "disposition",
  "unsupportedReason",
  "eventSet",
  "invariant",
  "conservationOnlyEvents",
  "requiresNotDeprecated",
  "invariantParams",
  "supplyBurnProof",
] as const;

export interface MintBurnConservationRuntimeEntry {
  chainId: string;
  stablecoinId: string;
  address: string;
  decimals: number;
  disposition: "admitted" | "unsupported";
  unsupportedReason?: string;
  eventSet?: "transfer" | "config-events";
  invariant?: string;
  conservationOnlyEvents?: unknown[];
  requiresNotDeprecated?: boolean;
  invariantParams?: Record<string, unknown>;
  supplyBurnProof?: Record<string, unknown>;
}

export interface MintBurnConservationRuntimeLookup {
  version: 1;
  entries: MintBurnConservationRuntimeEntry[];
}

function validateSupplyBurnReceiptEvent(source: Record<string, unknown>, index: number): void {
  const proof = source.supplyBurnProof as Record<string, unknown> | undefined;
  const event = proof?.receiptEvent as Record<string, unknown> | undefined;
  if (event === undefined) return;
  const err = (reason: string) => new Error(`${SIDECAR_REL}: entry ${index} receiptEvent ${reason}`);
  if (typeof event !== "object" || event === null || Array.isArray(event)) throw err("must be an object");
  if (event.emitter !== undefined && (typeof event.emitter !== "string" || !/^0x[0-9a-f]{40}$/.test(event.emitter))) {
    throw err("has an invalid emitter address");
  }
  if (typeof event.signature !== "string" || event.signature.length === 0) throw err("requires a signature");
  if (typeof event.topicHash !== "string" || !/^0x[0-9a-f]{64}$/.test(event.topicHash)) throw err("has an invalid topicHash");
  const topicArity = event.topicArity;
  if (typeof topicArity !== "number" || !Number.isSafeInteger(topicArity) || topicArity < 2 || topicArity > 4) {
    throw err("has an invalid topicArity");
  }
  const dataWords = event.dataWords;
  if (typeof dataWords !== "number" || !Number.isSafeInteger(dataWords) || dataWords < 0) {
    throw err("has an invalid dataWords");
  }
  if (typeof event.accountTopic !== "number" || !Number.isSafeInteger(event.accountTopic)
    || event.accountTopic < 1 || event.accountTopic >= topicArity) {
    throw err("has an invalid accountTopic");
  }
  const hasSlot = event.amountSlot !== undefined;
  const hasTopic = event.amountTopic !== undefined;
  if (hasSlot === hasTopic) throw err("requires exactly one of amountSlot or amountTopic");
  if (hasSlot && (typeof event.amountSlot !== "number" || !Number.isSafeInteger(event.amountSlot)
    || event.amountSlot < 0 || event.amountSlot >= dataWords)) throw err("has an invalid amountSlot");
  if (hasTopic && (typeof event.amountTopic !== "number" || !Number.isSafeInteger(event.amountTopic)
    || event.amountTopic < 1 || event.amountTopic >= topicArity)) throw err("has an invalid amountTopic");
  if (event.adjacency !== undefined && event.adjacency !== "next-log") throw err("has an invalid adjacency mode");
}

function validateConditionalRangeProof(source: Record<string, unknown>, index: number): void {
  const proof = source.supplyBurnProof as Record<string, unknown> | undefined;
  if (proof?.range === undefined) return;
  const fail = (reason: string): never => {
    throw new Error(`${SIDECAR_REL}: entry ${index} range proof ${reason}`);
  };
  if (source.disposition !== "unsupported" || typeof source.unsupportedReason !== "string" ||
      !source.unsupportedReason.startsWith("zero-address-transfer-without-supply-change:") ||
      (source.eventSet !== undefined && source.eventSet !== "transfer") ||
      (source.invariant !== undefined && source.invariant !== "transfer-supply")) {
    fail("requires the reviewed zero-address Transfer family");
  }
  const range = proof.range as Record<string, unknown>;
  if (typeof range !== "object" || range === null || Array.isArray(range) ||
      range.law !== "paired-supply-zero-transfers-v1" ||
      (range.mintEvidence !== "source-only" && range.mintEvidence !== "require-empty")) {
    fail("has an invalid law or mint-evidence mode");
  }
  const identity = source.identity as { sourceVerified?: boolean; proxy?: { isProxy?: boolean; implementation?: string } } | undefined;
  const supplyView = source.totalSupplyView as { isStoredSum?: boolean } | undefined;
  if (source.chainId !== "ethereum" || identity?.sourceVerified !== true || supplyView?.isStoredSum !== true) {
    fail("requires verified paired stored-supply source");
  }
  const guard = range.guard as Record<string, unknown> | undefined;
  if (identity?.proxy?.isProxy === true && guard === undefined) fail("requires an explicit implementation/delegate guard");
  if (guard === undefined) return;
  if (typeof guard !== "object" || guard === null || Array.isArray(guard) ||
      (guard.kind !== "implementation" && guard.kind !== "delegate")) fail("has an invalid guard");
  if (guard.status === "required-unavailable") {
    if (typeof guard.reason !== "string" || guard.reason.length === 0) fail("requires an unavailable-guard reason");
  } else if (guard.status === "pinned") {
    if (typeof guard.slot !== "string" || !/^0x[0-9a-f]{64}$/.test(guard.slot) ||
        typeof guard.expected !== "string" || !/^0x[0-9a-f]{40}$/.test(guard.expected) ||
        typeof guard.changeTopic !== "string" || !/^0x[0-9a-f]{64}$/.test(guard.changeTopic) ||
        guard.expected !== identity?.proxy?.implementation) fail("has an invalid implementation/delegate pin");
  } else fail("has an invalid guard status");
}

/**
 * Project one sidecar document to the runtime lookup. Sidecar entry order is
 * preserved (the sidecar is sorted by identity), keys that are absent or null
 * on the source entry are omitted, and `unsupportedReason` — present as `null`
 * on every admitted sidecar entry — survives only on unsupported entries.
 */
export function projectMintBurnConservationRuntime(sidecar: unknown): MintBurnConservationRuntimeLookup {
  if (typeof sidecar !== "object" || sidecar === null) {
    throw new Error(`${SIDECAR_REL}: expected { version: 1, entries: [...] }`);
  }
  const { version, entries: rawEntries } = sidecar as { version?: unknown; entries?: unknown };
  if (version !== 1 || !Array.isArray(rawEntries)) {
    throw new Error(`${SIDECAR_REL}: expected { version: 1, entries: [...] }`);
  }
  const entries = rawEntries.map((raw, index): MintBurnConservationRuntimeEntry => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error(`${SIDECAR_REL}: entry ${index} is not an object`);
    }
    const source = raw as Record<string, unknown>;
    validateSupplyBurnReceiptEvent(source, index);
    validateConditionalRangeProof(source, index);
    const { chainId, stablecoinId, address, decimals, disposition } = source;
    if (typeof chainId !== "string" || typeof stablecoinId !== "string" || typeof address !== "string" ||
      typeof decimals !== "number" || (disposition !== "admitted" && disposition !== "unsupported")) {
      throw new Error(`${SIDECAR_REL}: entry ${index} is missing its identity/disposition core`);
    }
    const admissionProblems = validateReviewedConservationEntry(source as unknown as ReviewedConservationEntry);
    if (admissionProblems.length > 0) {
      throw new Error(`${SIDECAR_REL}: entry ${index} failed admission validation: ${admissionProblems.join("; ")}`);
    }
    const entry: MintBurnConservationRuntimeEntry = { chainId, stablecoinId, address, decimals, disposition };
    const runtimeEntry = entry as unknown as Record<string, unknown>;
    for (const key of RUNTIME_ENTRY_KEYS) {
      const value = source[key];
      if (value === undefined || value === null) continue;
      if (key === "unsupportedReason" && disposition !== "unsupported") continue;
      runtimeEntry[key] = value;
    }
    return entry;
  });
  return { version: 1, entries };
}

/** Byte-exact committed form of the runtime lookup: 2-space JSON, trailing newline. */
export function renderMintBurnConservationRuntime(sidecar: unknown): string {
  return `${JSON.stringify(projectMintBurnConservationRuntime(sidecar), null, 2)}\n`;
}

runGeneratorCli(import.meta.url, () => {
  const sidecar = loadConservationReviews();
  const entryCount = sidecar.entries.length;
  return {
    artifacts: [{ path: resolve(REPO_ROOT, OUTPUT_REL), contents: renderMintBurnConservationRuntime(sidecar) }],
    staleMessage: `${OUTPUT_REL} is stale. Run \`tsx scripts/maintenance/generate-mint-burn-conservation-runtime.ts\`.`,
    currentMessage: `${OUTPUT_REL}: matches ${SIDECAR_REL} (${entryCount} entries)`,
    writtenMessage: `${OUTPUT_REL}: projected ${entryCount} entries from ${SIDECAR_REL}`,
  };
});
