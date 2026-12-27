import type { Address, Hex, PublicClient } from "viem";
import type { FailureScenario } from "../../types/failure-scenarios";

/** Injected read-only viem actions. No wallet, transaction, transport or Node APIs. */
export type ScenarioReadClient = Pick<PublicClient,
  "readContract" | "call" | "getBytecode" | "getStorageAt" | "getLogs" |
  "getBlock" | "getBalance" | "getTransaction" | "getTransactionReceipt" | "getBlockNumber"
>;

export interface ScenarioChainContext {
  client: ScenarioReadClient;
  /** Resolve once per chain at runner startup; every current-state read uses this pin. */
  blockNumber: bigint;
}

export interface ScenarioCheckContext {
  /** The authoritative record, injected rather than imported into each coin module. */
  record: FailureScenario;
  /** Numeric EVM chain ids. Missing chains must produce unavailable, never holds. */
  chains: Readonly<Partial<Record<number, ScenarioChainContext>>>;
  /** Runner-fetched documents and reviewed baselines for the current document watch. */
  documentWatch?: {
    recorded: readonly ScenarioDocument[];
    fetched: readonly ScenarioDocument[];
  };
  /**
   * One coin's run-scoped read memo, shared by its checks and discarded when
   * the run ends. Modules memoize through `memoizeRead` instead of holding
   * module-level caches, so no read outlives the run that pinned it.
   */
  memo: Map<string, Promise<unknown>>;
}

/**
 * Share one pinned read across a coin's checks within a run. A rejected read
 * is kept, deliberately: a figure must not silently retry into a different
 * measurement than the one its sibling checks saw. Keys must name the chain
 * pin they read at.
 */
export function memoizeRead<T>(context: ScenarioCheckContext, key: string, read: () => Promise<T>): Promise<T> {
  const cached = context.memo.get(key);
  if (cached) return cached as Promise<T>;
  const pending = read();
  context.memo.set(key, pending);
  return pending;
}

/** JSON-safe evidence: convert bigint to decimal strings before returning values. */
export type ScenarioCheckValue = string | number | boolean | null |
  ScenarioCheckValue[] | { [key: string]: ScenarioCheckValue };

export type ScenarioCheckVerdict =
  | { verdict: "holds"; observed: ScenarioCheckValue; recorded: ScenarioCheckValue; reason?: string }
  | { verdict: "changed"; observed: ScenarioCheckValue; recorded: ScenarioCheckValue; reason?: string }
  | { verdict: "unavailable"; reason: string; observed?: ScenarioCheckValue; recorded?: ScenarioCheckValue };

export interface ScenarioDocumentFingerprint {
  contentHash: string;
  /** PDF byte hash also catches visual/font changes not faithfully extracted as text. */
  fileHash?: string;
  /** Corroborating transport metadata only; CDN drift cannot decide a watch. */
  lastModified: string | null;
  etag: string | null;
  revision: string | null;
}

/** A failed fetch never has a fingerprint; normalizedText supports a human diff. */
export interface ScenarioDocument {
  sourceId: string;
  url: string;
  publisher: string;
  fetchedAt: string;
  fingerprint?: ScenarioDocumentFingerprint;
  normalizedText?: string;
  unavailableReason?: string;
}

export type ScenarioDocumentBaselines = Record<string, Record<string, ScenarioDocument[]>>;

/**
 * Each coin module default-exports readonly ScenarioCheck[]. id is a falsifier id
 * from the injected record; multiple checks may test the same falsifier. All reads
 * are read-only and pinned. Historical baseline reads use checkedAtBlock/source
 * blocks explicitly; never silently substitute current state for a baseline.
 * holds means the tested premise still holds, not that every numerical value is
 * identical (e.g. a voting-share check tests the recorded 51% boundary). changed
 * is drift requiring human review, NOT an automatic declaration of status=met.
 * A failed read returns unavailable (or throws, which the runner converts to it).
 * No check means unchecked in the report, not a successful verification.
 * Only changed falsifiers and unchecked falsifiers fail the run. unavailable
 * requests human review and has its own count; it never implies holds or failure.
 * Numeric published figures use kind="figure", a unique id, and recordField
 * naming the keyFigures/exposure entry by its label. Drift is informational,
 * appears in a separate figures-to-refresh section, and never fails the run.
 * Other supplemental facts use kind="observation"; these are also informational
 * and never count as falsifier coverage or substitute for off-chain review.
 * Document watches use kind="document" and register a human-review route for a
 * falsifier, not a decisive check. Fingerprint drift is separately reported and
 * never fails the run; even unchanged documents leave the condition a judgement.
 */
export type ScenarioCheck = {
  id: string;
  label: string;
  run(context: ScenarioCheckContext): Promise<ScenarioCheckVerdict>;
} & (
  | { kind?: "falsifier"; recordField?: never }
  | { kind: "figure"; recordField: { collection: "keyFigures" | "exposure"; label: string } }
  | { kind: "observation"; recordField?: never }
  | { kind: "document"; recordField?: never; documentSources: readonly { sourceId: string; publisher: string }[]; humanReviewReason: string }
);

/** A matching source is unchanged text, never a re-decision of the falsifier. */
export function scenarioDocumentWatch(
  id: string,
  label: string,
  documentSources: readonly { sourceId: string; publisher: string }[],
  humanReviewReason: string,
): ScenarioCheck {
  return {
    kind: "document", id, label, documentSources, humanReviewReason,
    async run(context) {
      const review = documentSources.map(({ sourceId }) => {
        const source = context.record.sources.find((entry) => entry.id === sourceId);
        if (!source) throw new Error(`Missing recorded document source ${sourceId}`);
        return `${source.label} (${source.url})`;
      });
      const reason = `A human must re-read ${review.join("; ")}. ${humanReviewReason}`;
      if (!context.documentWatch) return { verdict: "unavailable", reason: `Runner did not fetch watched documents. ${reason}` };
      const { recorded, fetched } = context.documentWatch;
      const evidence = (documents: readonly ScenarioDocument[]): ScenarioCheckValue => documents.map((document) => ({
        sourceId: document.sourceId, url: document.url, publisher: document.publisher,
        fetchedAt: document.fetchedAt, fingerprint: document.fingerprint ? {
          contentHash: document.fingerprint.contentHash, fileHash: document.fingerprint.fileHash ?? null,
          lastModified: document.fingerprint.lastModified, etag: document.fingerprint.etag,
          revision: document.fingerprint.revision,
        } : null,
        unavailableReason: document.unavailableReason ?? null,
      }));
      const unavailable: string[] = [];
      let changed = false;
      const differences: ScenarioCheckValue[] = [];
      const transportMetadataChanges: ScenarioCheckValue[] = [];
      for (const { sourceId } of documentSources) {
        const baseline = recorded.find((entry) => entry.sourceId === sourceId);
        const observed = fetched.find((entry) => entry.sourceId === sourceId);
        if (!observed?.fingerprint) {
          unavailable.push(`${sourceId}: ${observed?.unavailableReason ?? "Document was not fetched"}`);
          continue;
        }
        if (!baseline?.fingerprint) {
          unavailable.push(`${sourceId}: ${baseline?.unavailableReason ?? "No reviewed fingerprint recorded"}; maintainer must review before --refresh-documents`);
          continue;
        }
        if (baseline.fingerprint.lastModified !== observed.fingerprint.lastModified ||
            baseline.fingerprint.etag !== observed.fingerprint.etag) {
          transportMetadataChanges.push({
            sourceId,
            recorded: { lastModified: baseline.fingerprint.lastModified, etag: baseline.fingerprint.etag },
            observed: { lastModified: observed.fingerprint.lastModified, etag: observed.fingerprint.etag },
          });
        }
        if (baseline.url !== observed.url || baseline.publisher !== observed.publisher ||
            baseline.fingerprint.contentHash !== observed.fingerprint.contentHash ||
            baseline.fingerprint.fileHash !== observed.fingerprint.fileHash ||
            baseline.fingerprint.revision !== observed.fingerprint.revision) {
          changed = true;
          const before = baseline.normalizedText ?? "";
          const after = observed.normalizedText ?? "";
          let offset = 0;
          while (offset < before.length && offset < after.length && before[offset] === after[offset]) offset++;
          differences.push({
            sourceId, firstDifferenceOffset: before === after ? null : offset,
            recordedExcerpt: before.slice(Math.max(0, offset - 100), offset + 300),
            observedExcerpt: after.slice(Math.max(0, offset - 100), offset + 300),
            recordedCharacters: before.length, observedCharacters: after.length,
          });
        }
      }
      const observed = { documents: evidence(fetched), differences, transportMetadataChanges };
      const baseline = evidence(recorded);
      // A detected change stays visible even when another cited document failed.
      if (changed) return { verdict: "changed", observed, recorded: baseline, reason: `Source fingerprint changed; review and diff the cited document. ${unavailable.join("; ")} ${reason}` };
      if (unavailable.length) return { verdict: "unavailable", observed, recorded: baseline, reason: `${unavailable.join("; ")}. ${reason}` };
      return { verdict: "holds", observed, recorded: baseline, reason: `Source substance and printed revision are unchanged; transport metadata is corroborating only${transportMetadataChanges.length ? " (Last-Modified/ETag drift is reported separately)" : ""}. The underlying condition was not re-decided. ${reason}` };
    },
  };
}

export function requireScenarioChain(context: ScenarioCheckContext, chainId = 1): ScenarioChainContext {
  const chain = context.chains[chainId];
  if (!chain) throw new Error(`Pinned read-only client unavailable for chain ${chainId}`);
  return chain;
}

export function scenarioSourceAddress(record: FailureScenario, sourceId: string): `0x${string}` {
  const source = record.sources.find((entry) => entry.id === sourceId);
  const address = source?.url.match(/0x[0-9a-fA-F]{40}/)?.[0];
  if (!address) throw new Error(`No recorded contract address for source ${sourceId}`);
  return address as `0x${string}`;
}

export function scenarioSourceBlock(context: ScenarioCheckContext, sourceId: string): bigint {
  const block = context.record.sources.find((entry) => entry.id === sourceId)?.block;
  if (block == null) throw new Error(`No recorded source block for ${sourceId}`);
  return BigInt(block);
}

export function scenarioFalsifierBlock(context: ScenarioCheckContext, id: string): bigint {
  const block = context.record.falsifiers.find((entry) => entry.id === id)?.checkedAtBlock;
  if (block == null) throw new Error(`No recorded baseline block for ${id}`);
  return BigInt(block);
}

function scenarioFalsifierCondition(context: ScenarioCheckContext, id: string): string {
  const text = context.record.falsifiers.find((entry) => entry.id === id)?.condition;
  if (!text) throw new Error(`No recorded condition for ${id}`);
  return text;
}

export function scenarioRecordedFigure(context: ScenarioCheckContext, label: string): string {
  const value = context.record.keyFigures.find((entry) => entry.label === label)?.value;
  if (!value) throw new Error(`Recorded key figure "${label}" is missing`);
  return value;
}

export function scenarioRecordedExposure(context: ScenarioCheckContext, label: string): string {
  const detail = context.record.exposure.find((entry) => entry.label === label)?.detail;
  if (!detail) throw new Error(`Recorded exposure "${label}" is missing`);
  return detail;
}

export function scenarioRecordedExposureMatch(
  context: ScenarioCheckContext,
  label: string,
  expression: RegExp,
): string {
  const detail = scenarioRecordedExposure(context, label);
  const figure = detail.match(expression)?.[1];
  if (!figure) throw new Error(`Cannot parse recorded exposure: ${label}`);
  return figure;
}

export function scenarioStageTargetAddress(
  context: ScenarioCheckContext,
  label: string,
  chainId?: number,
): `0x${string}` {
  const stages = [
    ...context.record.stages,
    ...(context.record.branchPoint?.branches.flatMap((branch) => branch.stages) ?? []),
  ];
  const entry = stages
    .flatMap((stage) => stage.targets ?? [])
    .find((target) => target.label === label && (chainId === undefined || target.chainId === chainId));
  if (!entry) {
    throw new Error(
      chainId === undefined
        ? `Recorded target "${label}" is missing`
        : `Recorded target "${label}" on chain ${chainId} is missing`,
    );
  }
  return entry.address;
}

export function comparePublishedFigure(
  amount: bigint,
  figure: string,
  decimals: number,
  formatUnitsFn: (value: bigint, decimals: number) => string,
  reason: string,
): ScenarioCheckVerdict {
  const match = figure.match(/^(\d+)\.(\d+)([BMk])?\b/);
  if (!match) throw new Error(`Cannot parse recorded numeric figure: ${figure}`);
  const exponent = decimals + (match[3] === "B" ? 9 : match[3] === "M" ? 6 : match[3] === "k" ? 3 : 0) - match[2]!.length;
  if (exponent < 0) throw new Error(`Recorded figure exceeds available token precision: ${figure}`);
  const unit = 10n ** BigInt(exponent);
  const expected = BigInt(match[1]! + match[2]!);
  const rounded = (amount + unit / 2n) / unit;
  return {
    verdict: rounded === expected ? "holds" : "changed",
    observed: formatUnitsFn(amount, decimals),
    recorded: figure,
    reason,
  };
}

export function scenarioNormalizedDocumentWatch(
  normalize: {
    sourceId: string;
    pattern: RegExp;
    replacement: string;
    hashPrefix: string;
    hashText: (normalizedText: string) => string;
  },
  ...args: Parameters<typeof scenarioDocumentWatch>
): ScenarioCheck {
  const watch = scenarioDocumentWatch(...args);
  const normalizeDoc = (document: ScenarioDocument): ScenarioDocument => {
    if (document.sourceId !== normalize.sourceId || !document.fingerprint || document.normalizedText === undefined) {
      return document;
    }
    const normalizedText = document.normalizedText.replace(normalize.pattern, normalize.replacement);
    return {
      ...document,
      normalizedText,
      fingerprint: {
        ...document.fingerprint,
        contentHash: `${normalize.hashPrefix}:${normalize.hashText(normalizedText)}`,
      },
    };
  };
  return {
    ...watch,
    run: (context) =>
      watch.run(
        context.documentWatch
          ? {
              ...context,
              documentWatch: {
                recorded: context.documentWatch.recorded.map(normalizeDoc),
                fetched: context.documentWatch.fetched.map(normalizeDoc),
              },
            }
          : context,
      ),
  };
}

export async function replayScenarioTimelockRoles(
  context: ScenarioCheckContext,
  chainId: number,
  timelock: `0x${string}`,
  controlAddress: `0x${string}`,
  baselineBlock: bigint,
  blockNumber: bigint,
  roleEvents: readonly unknown[],
  roleHashes: { defaultAdmin: `0x${string}`; proposer: `0x${string}`; executor: `0x${string}`; canceller: `0x${string}` },
): Promise<{ admin: string[]; proposer: string[]; executor: string[]; canceller: string[] }> {
  const { client } = requireScenarioChain(context, chainId);
  if (blockNumber < baselineBlock) {
    throw new Error(`Pinned block ${blockNumber} precedes baseline block ${baselineBlock}`);
  }
  const sets = {
    admin: new Set<string>([timelock.toLowerCase()]),
    proposer: new Set<string>([controlAddress.toLowerCase()]),
    executor: new Set<string>([controlAddress.toLowerCase()]),
    canceller: new Set<string>([controlAddress.toLowerCase()]),
  };
  const roleMap: Record<string, keyof typeof sets> = {
    [roleHashes.defaultAdmin.toLowerCase()]: "admin",
    [roleHashes.proposer.toLowerCase()]: "proposer",
    [roleHashes.executor.toLowerCase()]: "executor",
    [roleHashes.canceller.toLowerCase()]: "canceller",
  };
  for (let fromBlock = baselineBlock + 1n; fromBlock <= blockNumber; fromBlock += 10_000n) {
    const toBlock = fromBlock + 9_999n < blockNumber ? fromBlock + 9_999n : blockNumber;
    const logs = (await client.getLogs({
      address: timelock,
      events: roleEvents as never,
      fromBlock,
      toBlock,
      strict: true,
    } as never)) as unknown as readonly {
      blockNumber: bigint;
      logIndex: number;
      removed?: boolean;
      eventName: "RoleGranted" | "RoleRevoked";
      args: { role: string; account: string };
    }[];
    for (const log of [...logs].sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex)) {
      if (log.removed) {
        throw new Error(`Reorged role log observed on chain ${chainId} timelock ${timelock} at block ${log.blockNumber}`);
      }
      const bucket = roleMap[log.args.role.toLowerCase()];
      if (!bucket) continue;
      const account = log.args.account.toLowerCase();
      if (log.eventName === "RoleGranted") sets[bucket].add(account);
      else sets[bucket].delete(account);
    }
  }
  return {
    admin: [...sets.admin].sort(),
    proposer: [...sets.proposer].sort(),
    executor: [...sets.executor].sort(),
    canceller: [...sets.canceller].sort(),
  };
}

export async function readScenarioReviewedRuntimes(
  context: ScenarioCheckContext,
  memoPrefix: string,
  sources: readonly string[],
  hashHex: (value: `0x${string}`) => `0x${string}`,
): Promise<{
  recorded: Record<string, ScenarioCheckValue>;
  observed: Record<string, ScenarioCheckValue>;
  unchanged: boolean;
}> {
  const { blockNumber } = requireScenarioChain(context);
  const readRuntime = (sourceId: string, block: bigint) =>
    memoizeRead(context, `${memoPrefix}-runtime:1:${sourceId}:${block}`, () =>
      readScenarioCodeHash(context, 1, scenarioSourceAddress(context.record, sourceId), block, hashHex),
    );
  const recorded: Record<string, ScenarioCheckValue> = {};
  const observed: Record<string, ScenarioCheckValue> = {};
  for (const id of sources) {
    recorded[id] = await readRuntime(id, scenarioSourceBlock(context, id));
    observed[id] = await readRuntime(id, blockNumber);
  }
  return { recorded, observed, unchanged: JSON.stringify(recorded) === JSON.stringify(observed) };
}

export function scenarioDecimalPlaces(value: string): number {
  const dot = value.indexOf(".");
  return dot >= 0 ? value.length - dot - 1 : 0;
}

export function formatRoundedScenarioUnits(
  amount: bigint,
  tokenDecimals: number,
  scaleExponent: number,
  fractionDigits: number,
): string {
  const divisor = 10n ** BigInt(tokenDecimals + scaleExponent - fractionDigits);
  const rounded = (amount + divisor / 2n) / divisor;
  if (fractionDigits === 0) return rounded.toString();
  const scale = 10n ** BigInt(fractionDigits);
  return `${rounded / scale}.${(rounded % scale).toString().padStart(fractionDigits, "0")}`;
}

export function compareEvidence(
  observed: ScenarioCheckValue,
  recorded: ScenarioCheckValue,
  reason?: string,
): Extract<ScenarioCheckVerdict, { verdict: "holds" | "changed" }> {
  return {
    verdict: JSON.stringify(observed) === JSON.stringify(recorded) ? "holds" : "changed",
    observed,
    recorded,
    ...(reason ? { reason } : {}),
  };
}

export function isExecutionRevert(error: unknown): boolean {
  let current: unknown = error;
  const visited = new Set<unknown>();
  while (current && typeof current === "object" && !visited.has(current)) {
    visited.add(current);
    const entry = current as { name?: string; code?: number; details?: string; cause?: unknown };
    if (
      entry.name === "ExecutionRevertedError" ||
      entry.code === 3 ||
      /execution reverted/i.test(entry.details ?? "")
    ) {
      return true;
    }
    current = entry.cause;
  }
  return false;
}

/** Deterministic revert is an observation; any transport/RPC error stays unavailable. */
export async function simulateScenarioCall(
  context: ScenarioCheckContext,
  chainId: number,
  account: `0x${string}`,
  to: `0x${string}`,
  data: `0x${string}`,
  blockNumber: bigint,
  matchRevert: (error: unknown) => boolean = isExecutionRevert,
): Promise<"call succeeded" | "execution reverted"> {
  const { client } = requireScenarioChain(context, chainId);
  try {
    await client.call({ account, to, data, blockNumber });
    return "call succeeded";
  } catch (error) {
    if (!matchRevert(error)) throw error;
    return "execution reverted";
  }
}

export class ScenarioReadUnavailableError extends Error {
  override name = "ScenarioReadUnavailableError";
}

export async function requireScenarioStorageWord(
  context: ScenarioCheckContext,
  chainId: number,
  address: `0x${string}`,
  slot: `0x${string}`,
  blockNumber: bigint,
): Promise<`0x${string}`> {
  const { client } = requireScenarioChain(context, chainId);
  const raw = await client.getStorageAt({ address, slot, blockNumber });
  if (typeof raw !== "string" || !/^0x[0-9a-f]{64}$/i.test(raw)) {
    throw new ScenarioReadUnavailableError(
      `Storage word unavailable at ${address} slot ${slot} (chain ${chainId}): expected 32-byte hex`,
    );
  }
  return raw.toLowerCase() as `0x${string}`;
}

/** Fail closed on non-zero upper 12 bytes, null, or malformed storage reads. */
export async function readScenarioStoredAddress(
  context: ScenarioCheckContext,
  chainId: number,
  address: `0x${string}`,
  slot: `0x${string}`,
  blockNumber: bigint,
): Promise<`0x${string}`> {
  const raw = await requireScenarioStorageWord(context, chainId, address, slot, blockNumber);
  if (!/^0x0{24}[0-9a-f]{40}$/.test(raw)) {
    throw new ScenarioReadUnavailableError(
      `Storage slot ${slot} on ${address} (chain ${chainId}) is not a zero-padded address`,
    );
  }
  return `0x${raw.slice(-40)}` as `0x${string}`;
}

/** Fail closed on null/malformed eth_getCode results; only viem's undefined or 0x is empty code. */
export async function readScenarioCodeBytes(
  context: ScenarioCheckContext,
  chainId: number,
  address: `0x${string}`,
  blockNumber: bigint,
): Promise<number> {
  const { client } = requireScenarioChain(context, chainId);
  const code = await client.getBytecode({ address, blockNumber });
  if (code === undefined || code === "0x") return 0;
  if (typeof code !== "string" || code.length % 2 !== 0 || !/^0x[0-9a-f]+$/i.test(code)) {
    throw new ScenarioReadUnavailableError(
      `Malformed or missing bytecode at ${address}, chain ${chainId}, block ${blockNumber}`,
    );
  }
  return (code.length - 2) / 2;
}

export async function readScenarioCodeHash(
  context: ScenarioCheckContext,
  chainId: number,
  address: `0x${string}`,
  blockNumber: bigint,
  hashHex: (value: `0x${string}`) => `0x${string}`,
  options?: { allowEmpty?: false },
): Promise<`0x${string}`>;
export async function readScenarioCodeHash(
  context: ScenarioCheckContext,
  chainId: number,
  address: `0x${string}`,
  blockNumber: bigint,
  hashHex: (value: `0x${string}`) => `0x${string}`,
  options: { allowEmpty: true },
): Promise<`0x${string}` | null>;
export async function readScenarioCodeHash(
  context: ScenarioCheckContext,
  chainId: number,
  address: `0x${string}`,
  blockNumber: bigint,
  hashHex: (value: `0x${string}`) => `0x${string}`,
  options?: { allowEmpty?: boolean },
): Promise<`0x${string}` | null> {
  const { client } = requireScenarioChain(context, chainId);
  const code = await client.getBytecode({ address, blockNumber });
  if (code === undefined || code === "0x") {
    if (options?.allowEmpty) return null;
    throw new ScenarioReadUnavailableError(
      `No contract code at ${address} on chain ${chainId} at block ${blockNumber}`,
    );
  }
  if (typeof code !== "string" || code.length % 2 !== 0 || !/^0x[0-9a-f]+$/i.test(code)) {
    throw new ScenarioReadUnavailableError(
      `Malformed or missing bytecode at ${address}, chain ${chainId}, block ${blockNumber}`,
    );
  }
  return hashHex(code as `0x${string}`);
}

export const ERC1967_SLOTS = {
  implementation: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
  admin: "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103",
  beacon: "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50",
} as const;

export const SAFE_SENTINEL = "0x0000000000000000000000000000000000000001";
export const SAFE_SLOTS = {
  singleton: "0x0000000000000000000000000000000000000000000000000000000000000000",
  guard: "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8",
  moduleGuard: "0xb104e0b93118902c651344349b610029d694cfdec91c589c91ebafbcd0289947",
  fallback: "0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5",
  // Safe's linked-list head is keccak256(abi.encode(SENTINEL_MODULES, uint256(1))).
  moduleHead: "0xcc69885fda6bcc1a4ace058b4a62bf5e179ea78fd58a1ccd71c22cc9b688792f",
} as const;

// Keep the common selectors typed without a runtime viem import.
const SAFE_ABI = [
  { type: "function", name: "getThreshold", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "getOwners", stateMutability: "view", inputs: [], outputs: [{ type: "address[]" }] },
  {
    type: "function", name: "getModulesPaginated", stateMutability: "view",
    inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "address[]" }, { type: "address" }],
  },
] as const;

function safeReads(context: ScenarioCheckContext, chainId: number, address: Address, blockNumber: bigint) {
  const { client } = requireScenarioChain(context, chainId);
  const target = { address, blockNumber, abi: SAFE_ABI };
  return {
    threshold: () => client.readContract({ ...target, functionName: "getThreshold" }),
    owners: () => client.readContract({ ...target, functionName: "getOwners" }),
    modules: (cursor: Address, size: bigint) =>
      client.readContract({ ...target, functionName: "getModulesPaginated", args: [cursor, size] }),
  };
}

/** Bounded probes retain the next cursor. They do not establish a full module inventory. */
export function readSafeFirstPage(
  context: ScenarioCheckContext, chainId: number, safe: Address, blockNumber: bigint, pageSize: bigint,
) {
  const read = safeReads(context, chainId, safe, blockNumber);
  return Promise.all([read.threshold(), read.owners(), read.modules(SAFE_SENTINEL, pageSize)]);
}

/** Read the complete pinned inventory. Some records also require a nonempty signer roster. */
export async function readSafeState(
  context: ScenarioCheckContext, chainId: number, safe: Address, blockNumber: bigint,
  options: { requireOwners?: boolean } = {},
) {
  const read = safeReads(context, chainId, safe, blockNumber);
  const threshold = await read.threshold();
  if (threshold < 1n) throw new Error(`Safe ${safe} on chain ${chainId} reported invalid zero threshold`);
  const owners = await read.owners();
  if (options.requireOwners && owners.length === 0) throw new Error(`Safe ${safe} on chain ${chainId} reported empty signer roster`);
  const guard = await requireScenarioStorageWord(context, chainId, safe, SAFE_SLOTS.guard, blockNumber);
  const modules = await paginateScenarioSafeModules(
    (cursor) => read.modules(cursor, 100n),
    { cycleMessage: `Safe module pagination cycles at ${safe} on chain ${chainId}` },
  );
  const singleton = await readScenarioStoredAddress(context, chainId, safe, SAFE_SLOTS.singleton, blockNumber);
  return {
    threshold: threshold.toString(),
    owners: owners.map((owner) => owner.toLowerCase() as Address).sort(),
    modules: modules.sort(),
    guard,
    singleton,
  };
}

/** Pin both Safe runtimes and collect the owner evidence required by the record. */
export async function readSafeCodeState<T extends ScenarioCheckValue>(
  context: ScenarioCheckContext, chainId: number, safe: Address, blockNumber: bigint,
  options: {
    hashHex: (value: Hex) => Hex;
    requireOwners?: boolean;
    readOwner: (address: Address) => Promise<T>;
  },
) {
  const { threshold, owners, modules, guard, singleton } = await readSafeState(context, chainId, safe, blockNumber, options);
  const ownerCodes: T[] = [];
  for (const address of owners) ownerCodes.push(await options.readOwner(address));
  return {
    threshold, ownerCount: owners.length, owners: ownerCodes, modules, guard,
    safeCodeHash: await readScenarioCodeHash(context, chainId, safe, blockNumber, options.hashHex),
    singleton,
    singletonCodeHash: await readScenarioCodeHash(context, chainId, singleton, blockNumber, options.hashHex),
  };
}

async function paginateScenarioSafeModules(
  readPage: (cursor: `0x${string}`) => Promise<readonly [readonly `0x${string}`[], `0x${string}`]>,
  options: { sentinel?: `0x${string}`; cycleMessage: string },
): Promise<string[]> {
  const sentinel = (options.sentinel ?? SAFE_SENTINEL).toLowerCase();
  const modules: string[] = [];
  let cursor = sentinel as `0x${string}`;
  const seen = new Set<string>();
  do {
    const key = cursor.toLowerCase();
    if (seen.has(key)) throw new Error(options.cycleMessage);
    seen.add(key);
    const [page, next] = await readPage(cursor);
    for (const entry of page) modules.push(entry.toLowerCase());
    cursor = next;
  } while (cursor.toLowerCase() !== sentinel);
  return modules;
}

export interface SkyGovernanceTools {
  parseAbi: (signatures: readonly string[]) => readonly unknown[];
  hexToString: (value: `0x${string}`, options: { size: number }) => string;
  keccak256: (value: `0x${string}`) => `0x${string}`;
  formatUnits: (value: bigint, decimals: number) => string;
}

export interface SkyBookState {
  ilks: `0x${string}`[];
  positions: { key: string; vault: string; ilk: string; buffer: string; inkWad: string; debtRad: string; bufferUsdsWad: string }[];
  debts: { ilk: string; debtRad: bigint; lineRad: bigint }[];
}

export interface SkyGovernanceConfig {
  memoPrefix: string;
  codeMemo?: boolean;
  code: (context: ScenarioCheckContext, sourceId: string, blockNumber: bigint) => Promise<`0x${string}`>;
  haltAuthorityReason: string;
  governanceRuntimeLabel: string;
  governanceRuntimeReason: string;
  spellVetoReason: string;
  allocatorIdentitiesReason: string;
  hatApprovalWeightReason: string;
  cashAtParReason: string;
  lowercaseCashPocket: boolean;
  vowLabel: string;
  vowDebtField: "recognizedDebtRad" | "recognisedDebtRad";
  vowReason: string;
  bookDebtGroups: Readonly<Record<string, string>>;
  bookDebtGroupCountWord: string;
  bookReason: string;
  esmReasons: { unreachable: string; ready: string; review: string };
}

const SKY_SHARED_ABI_SIGNATURES = [
  "function hat() view returns (address)",
  "function approvals(address candidate) view returns (uint256)",
  "function delay() view returns (uint256)",
  "function owner() view returns (address)",
  "function authority() view returns (address)",
  "function proxy() view returns (address)",
  "function min() view returns (uint256)",
  "function Sum() view returns (uint256)",
  "function gem() view returns (address)",
  "function end() view returns (address)",
  "function live() view returns (uint256)",
  "function wards(address account) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function dai(address account) view returns (uint256)",
  "function sin(address account) view returns (uint256)",
  "function pocket() view returns (address)",
  "function usds() view returns (address)",
  "function vat() view returns (address)",
  "function list() view returns (bytes32[])",
  "function getAddress(bytes32 key) view returns (address)",
  "function ilks(bytes32 ilk) view returns (uint256 Art, uint256 rate, uint256 spot, uint256 line, uint256 dust)",
  "function urns(bytes32 ilk, address urn) view returns (uint256 ink, uint256 art)",
  "function ilk() view returns (bytes32)",
  "function buffer() view returns (address)",
] as const;

const SKY_ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/** Shared Sky governance/allocator/ESM/Vow check factory using injected viem helpers (keeps context.ts type-only). */
export function createSkyGovernanceHelpers(config: SkyGovernanceConfig, tools: SkyGovernanceTools) {
  const abi = tools.parseAbi(SKY_SHARED_ABI_SIGNATURES) as Parameters<ScenarioReadClient["readContract"]>[0]["abi"];
  const read = <T>(
    client: ScenarioReadClient,
    address: `0x${string}`,
    functionName: string,
    blockNumber: bigint,
    args?: readonly unknown[],
  ) => client.readContract({ address, abi, functionName, blockNumber, ...(args ? { args } : {}) } as never) as Promise<T>;
  const name = (key: `0x${string}`) => tools.hexToString(key, { size: 32 }).replace(/\u0000+$/, "");

  const allocatorAddresses = (context: ScenarioCheckContext, blockNumber: bigint): Promise<Record<string, `0x${string}`>> => {
    const { client } = requireScenarioChain(context);
    return memoizeRead(context, `${config.memoPrefix}-allocator-addresses:1:${blockNumber}`, async () => {
      const chainlog = scenarioSourceAddress(context.record, "chainlog");
      const keys = (await read<readonly `0x${string}`[]>(client, chainlog, "list", blockNumber))
        .filter((key) => /^ALLOCATOR_.*_(VAULT|BUFFER)$/.test(name(key)))
        .sort();
      if (keys.length === 0) throw new Error("Chainlog contains no allocator vaults or buffers");
      const allocators: Record<string, `0x${string}`> = {};
      for (const key of keys) {
        allocators[name(key)] = (await read<`0x${string}`>(client, chainlog, "getAddress", blockNumber, [key])).toLowerCase() as `0x${string}`;
      }
      return allocators;
    });
  };

  const book = async (context: ScenarioCheckContext, blockNumber: bigint): Promise<SkyBookState> => {
    const { client } = requireScenarioChain(context);
    const registry = scenarioSourceAddress(context.record, "ils");
    const ilks = [...await read<readonly `0x${string}`[]>(client, registry, "list", blockNumber)].sort();
    if (new Set(ilks).size !== ilks.length || ilks.length === 0) throw new Error("Ilk registry enumeration is empty or contains duplicates");
    const allocators = await allocatorAddresses(context, blockNumber);
    const vat = scenarioSourceAddress(context.record, "vat");
    const debts: SkyBookState["debts"] = [];
    for (const ilk of ilks) {
      try {
        const [art, rate, , line] = await read<readonly [bigint, bigint, bigint, bigint, bigint]>(client, vat, "ilks", blockNumber, [ilk]);
        debts.push({ ilk: name(ilk), debtRad: art * rate, lineRad: line });
      } catch (error) {
        throw new Error(`Cannot measure registered ilk ${name(ilk)}: Vat.ilks at block ${blockNumber} needs a working historical eth_call provider. ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const positions: SkyBookState["positions"] = [];
    for (const [key, address] of Object.entries(allocators)) {
      if (!key.endsWith("_VAULT")) continue;
      try {
        const allocatorVat = await read<`0x${string}`>(client, address, "vat", blockNumber);
        if (allocatorVat.toLowerCase() !== vat.toLowerCase()) throw new Error(`Allocator Vat ${allocatorVat} differs from the recorded shared-book Vat ${vat}`);
        const ilk = await read<`0x${string}`>(client, address, "ilk", blockNumber);
        const buffer = await read<`0x${string}`>(client, address, "buffer", blockNumber);
        const [ink, art] = await read<readonly [bigint, bigint]>(client, vat, "urns", blockNumber, [ilk, address]);
        const [, rate] = await read<readonly [bigint, bigint, bigint, bigint, bigint]>(client, vat, "ilks", blockNumber, [ilk]);
        const usds = await read<`0x${string}`>(client, address, "usds", blockNumber);
        if (usds.toLowerCase() !== scenarioSourceAddress(context.record, "usds").toLowerCase()) throw new Error(`Allocator buffer token ${usds} differs from the recorded USDS`);
        const bufferUsds = await read<bigint>(client, usds, "balanceOf", blockNumber, [buffer]);
        positions.push({ key, vault: address, ilk: name(ilk), buffer: buffer.toLowerCase(), inkWad: ink.toString(), debtRad: (art * rate).toString(), bufferUsdsWad: bufferUsds.toString() });
      } catch (error) {
        throw new Error(`Cannot measure ${key} (${address}) at block ${blockNumber}: need vault ilk/buffer/usds getters, Vat urn debt and buffer balance before reporting allocator figures. ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { ilks, positions, debts };
  };

  const groupLabels = Object.keys(config.bookDebtGroups);
  const parsePublishedGroupShares = (published: string): Map<string, number> => {
    const shares = new Map<string, number>();
    for (const label of groupLabels) {
      let offset = 0;
      while (offset < published.length) {
        const idx = published.indexOf(label, offset);
        if (idx === -1) break;
        const afterChar = published[idx + label.length];
        if (afterChar && /[A-Za-z0-9_-]/.test(afterChar)) {
          offset = idx + label.length;
          continue;
        }
        const prefixMatch = published.slice(0, idx).match(/(?:^|[^0-9.])([\d.]+)% $/);
        if (prefixMatch) {
          if (shares.has(label)) {
            throw new Error(`Shared collateral book contains duplicate recorded debt share for ${label}`);
          }
          shares.set(label, Number(prefixMatch[1]));
        }
        offset = idx + label.length;
      }
    }
    return shares;
  };

  const sharedChecks: Record<
    | "litepsmHaltAuthority"
    | "pauseDelay"
    | "governanceRuntime"
    | "spellVeto"
    | "allocatorIdentities"
    | "hatApprovalWeight"
    | "litepsmCashAtPar"
    | "vowSurplus"
    | "sharedBookPositions"
    | "esmCanFire",
    ScenarioCheck
  > = {
    litepsmHaltAuthority: {
      id: "litepsm-halt-authority",
      label: "The live Chief hat can still halt the LitePSM immediately",
      async run(context) {
        const { client, blockNumber } = requireScenarioChain(context);
        const chief = scenarioSourceAddress(context.record, "chief");
        const mom = scenarioSourceAddress(context.record, "lite-psm-mom");
        const psm = scenarioSourceAddress(context.record, "lite-psm");
        const recorded = { chiefLive: "1", authority: chief.toLowerCase(), momWard: "1" };
        const [chiefLive, authority, momWard] = await Promise.all([
          read<bigint>(client, chief, "live", blockNumber),
          read<`0x${string}`>(client, mom, "authority", blockNumber),
          read<bigint>(client, psm, "wards", blockNumber, [mom]),
        ]);
        const observed = { chiefLive: chiefLive.toString(), authority: authority.toLowerCase(), momWard: momWard.toString() };
        return compareEvidence(observed, recorded, config.haltAuthorityReason);
      },
    },
    pauseDelay: {
      id: "pause-delay",
      label: "DSPause retains the reviewed 48-hour delay",
      async run(context) {
        const { client, blockNumber } = requireScenarioChain(context);
        const seconds = scenarioFalsifierCondition(context, "pause-delay").match(/differs from ([\d,]+) seconds/)?.[1];
        if (!seconds) throw new Error("No exact recorded pause delay");
        const reviewed = BigInt(seconds.replaceAll(",", ""));
        const actual = await read<bigint>(client, scenarioSourceAddress(context.record, "pause"), "delay", blockNumber);
        return {
          verdict: actual === reviewed ? "holds" : "changed",
          recorded: { delaySeconds: reviewed.toString() },
          observed: { delaySeconds: actual.toString() },
          reason: "Any delay change outdates the stated notice and reopening window without closing either path. The timing code has a separate runtime check.",
        };
      },
    },
    governanceRuntime: {
      id: "governance-runtime",
      label: config.governanceRuntimeLabel,
      async run(context) {
        const { blockNumber } = requireScenarioChain(context);
        const readCodes = (block: bigint) => Promise.all(["chief", "pause", "pause-proxy"].map(async (id) => ({
          id, codeHash: await config.code(context, id, block),
        })));
        const recorded = await readCodes(scenarioFalsifierBlock(context, "governance-runtime"));
        const observed = await readCodes(blockNumber);
        return compareEvidence(observed, recorded, config.governanceRuntimeReason);
      },
    },
    spellVeto: {
      id: "spell-veto",
      label: "DSPause has no separate owner with cancellation authority",
      async run(context) {
        const { client, blockNumber } = requireScenarioChain(context);
        const observed = (await read<`0x${string}`>(client, scenarioSourceAddress(context.record, "pause"), "owner", blockNumber)).toLowerCase();
        return {
          verdict: observed === SKY_ZERO_ADDRESS ? "holds" : "changed",
          recorded: SKY_ZERO_ADDRESS,
          observed,
          reason: config.spellVetoReason,
        };
      },
    },
    allocatorIdentities: {
      id: "allocator-identities",
      label: "Allocator vault and buffer identities against the reviewed pin",
      async run(context) {
        const { blockNumber } = requireScenarioChain(context);
        const recorded = await allocatorAddresses(context, scenarioFalsifierBlock(context, "allocator-identities"));
        const observed = await allocatorAddresses(context, blockNumber);
        return compareEvidence(observed, recorded, config.allocatorIdentitiesReason);
      },
    },
    hatApprovalWeight: {
      id: "hat-approval-weight",
      kind: "figure",
      recordField: { collection: "keyFigures", label: "Approvals to beat" },
      label: "Live SKY approvals needed to outvote the sitting hat",
      async run(context) {
        const { client, blockNumber } = requireScenarioChain(context);
        const chief = scenarioSourceAddress(context.record, "chief");
        const pin = scenarioSourceBlock(context, "chief");
        const readWeight = async (block: bigint) => {
          const hat = await read<`0x${string}`>(client, chief, "hat", block);
          const approvals = await read<bigint>(client, chief, "approvals", block, [hat]);
          return { hat: hat.toLowerCase(), approvalsWad: approvals.toString(), approvalsSky: tools.formatUnits(approvals, 18) };
        };
        const previous = await readWeight(pin);
        const current = await readWeight(blockNumber);
        return {
          verdict: current.hat === previous.hat && current.approvalsWad === previous.approvalsWad ? "holds" : "changed",
          recorded: { published: scenarioRecordedFigure(context, "Approvals to beat"), sourceBlock: pin.toString(), ...previous },
          observed: current,
          reason: config.hatApprovalWeightReason,
        };
      },
    },
    litepsmCashAtPar: {
      id: "litepsm-cash-at-par",
      kind: "figure",
      recordField: { collection: "keyFigures", label: "USDC in the LitePSM pocket" },
      label: "LitePSM pocket balance against the published cash figure",
      async run(context) {
        const { client, blockNumber } = requireScenarioChain(context);
        const published = scenarioRecordedFigure(context, "USDC in the LitePSM pocket");
        const match = published.match(/^([\d.]+)bn USDC$/);
        if (!match) throw new Error(`Cannot parse recorded cash figure: ${published}`);
        const psm = scenarioSourceAddress(context.record, "lite-psm");
        const pocket = await read<`0x${string}`>(client, psm, "pocket", blockNumber);
        const balance = await read<bigint>(client, scenarioSourceAddress(context.record, "usdc"), "balanceOf", blockNumber, [pocket]);
        const precision = scenarioDecimalPlaces(match[1]!);
        const denominator = 10n ** BigInt(15 - precision);
        const rounded = (balance + denominator / 2n) / denominator;
        const recorded = BigInt(match[1]!.replace(".", ""));
        return {
          verdict: rounded === recorded ? "holds" : "changed",
          recorded: published,
          observed: {
            pocket: config.lowercaseCashPocket ? pocket.toLowerCase() : pocket,
            balanceUsdcBaseUnits: balance.toString(),
            billionUsdc: (Number(balance) / 1e15).toFixed(precision),
          },
          reason: config.cashAtParReason,
        };
      },
    },
    vowSurplus: {
      id: "vow-surplus",
      kind: "figure",
      recordField: { collection: "keyFigures", label: "Vow cushion at the pin" },
      label: config.vowLabel,
      async run(context) {
        const { client, blockNumber } = requireScenarioChain(context);
        const vat = scenarioSourceAddress(context.record, "vat");
        const vow = scenarioSourceAddress(context.record, "vow");
        const readBalances = async (block: bigint) => {
          const credit = await read<bigint>(client, vat, "dai", block, [vow]);
          const debt = await read<bigint>(client, vat, "sin", block, [vow]);
          return { credit, debt, net: credit - debt };
        };
        const previous = await readBalances(scenarioSourceBlock(context, "vow"));
        const current = await readBalances(blockNumber);
        const values = (state: { credit: bigint; debt: bigint; net: bigint }): ScenarioCheckValue => ({
          creditRad: state.credit.toString(),
          [config.vowDebtField]: state.debt.toString(),
          netRad: state.net.toString(),
        });
        return {
          verdict: current.net === previous.net ? "holds" : "changed",
          recorded: values(previous),
          observed: values(current),
          reason: config.vowReason,
        };
      },
    },
    sharedBookPositions: {
      id: "shared-book-positions",
      kind: "figure",
      recordField: { collection: "exposure", label: "Shared collateral book" },
      label: "Shared ilk debt weights and allocator positions",
      async run(context) {
        const { blockNumber } = requireScenarioChain(context);
        const published = scenarioRecordedExposure(context, "Shared collateral book");
        const current = await book(context, blockNumber);
        const previous = await book(context, scenarioSourceBlock(context, "ils"));
        const total = current.debts.reduce((sum, entry) => sum + entry.debtRad, 0n);
        if (total === 0n) throw new Error("Registered ilk book has zero debt; no debt-share denominator");
        const weights = current.debts.map((entry) => ({
          ilk: entry.ilk,
          debtRad: entry.debtRad.toString(),
          debtCeilingRad: entry.lineRad.toString(),
          sharePercent: Number((entry.debtRad * 1_000n + total / 2n) / total) / 10,
        }));
        const publishedShares = parsePublishedGroupShares(published);
        if (publishedShares.size !== groupLabels.length) {
          throw new Error(`Shared collateral book does not contain ${config.bookDebtGroupCountWord} parseable recorded debt shares`);
        }
        const sharesMatch = [...publishedShares.entries()].every(
          ([label, sharePercent]) => weights.find((entry) => entry.ilk === config.bookDebtGroups[label])?.sharePercent === sharePercent,
        );
        const count = published.match(/([\d,]+) ilks/);
        const publishedTotal = published.match(/carried \$([\d,.]+)bn of Vat debt/);
        if (!count || !publishedTotal) throw new Error("Shared collateral book lacks a parseable ilk count or total debt figure");
        const currentBn = (Number(total) / 1e54).toFixed(scenarioDecimalPlaces(publishedTotal[1]!));
        const positionsMatch = JSON.stringify(previous.positions) === JSON.stringify(current.positions);
        return {
          verdict: sharesMatch && Number(count[1]!.replaceAll(",", "")) === current.ilks.length
            && currentBn === publishedTotal[1]!.replaceAll(",", "") && positionsMatch ? "holds" : "changed",
          recorded: { published, sourceBlock: scenarioSourceBlock(context, "ils").toString(), allocatorPositions: previous.positions },
          observed: { block: blockNumber.toString(), ilkCount: current.ilks.length, totalIlkDebtRad: total.toString(), totalIlkDebtBillionUsd: currentBn, ilkWeights: weights, allocatorPositions: current.positions },
          reason: config.bookReason,
        };
      },
    },
    esmCanFire: {
      id: "esm-can-fire",
      kind: "observation",
      label: "ESM activation threshold against staked and potentially stakeable MKR",
      async run(context) {
        const { client, blockNumber } = requireScenarioChain(context);
        const address = scenarioSourceAddress(context.record, "esm");
        const pin = scenarioSourceBlock(context, "esm");
        const readState = async (block: bigint) => {
          const min = await read<bigint>(client, address, "min", block);
          const staked = await read<bigint>(client, address, "Sum", block);
          const gem = await read<`0x${string}`>(client, address, "gem", block);
          const supply = await read<bigint>(client, gem, "totalSupply", block);
          const held = await read<bigint>(client, gem, "balanceOf", block, [address]);
          if (held > supply) throw new Error("ESM MKR balance exceeds token supply");
          const end = await read<`0x${string}`>(client, address, "end", block);
          const live = await read<bigint>(client, address, "live", block);
          const endLive = await read<bigint>(client, end, "live", block);
          const endWard = await read<bigint>(client, end, "wards", block, [address]);
          return { min, staked, upperBound: staked + supply - held, gem, end, live, endLive, endWard };
        };
        const previous = await readState(pin);
        const current = await readState(blockNumber);
        const values = (state: Awaited<ReturnType<typeof readState>>) => ({
          min: state.min.toString(),
          stakedMkrWad: state.staked.toString(),
          reachableMkrUpperBoundWad: state.upperBound.toString(),
          gem: state.gem,
          end: state.end,
          live: state.live.toString(),
          endLive: state.endLive.toString(),
          endWard: state.endWard.toString(),
        });
        const recorded = { ...values(previous), code: await config.code(context, "esm", pin) };
        const observed = { ...values(current), code: await config.code(context, "esm", blockNumber) };
        const wiringChanged = current.gem.toLowerCase() !== previous.gem.toLowerCase() || current.end.toLowerCase() !== previous.end.toLowerCase();
        const reachable = current.live === 1n && current.endLive === 1n && current.endWard === 1n && current.min <= current.upperBound;
        return {
          verdict: observed.code !== recorded.code || wiringChanged || reachable ? "changed" : "holds",
          recorded,
          observed,
          reason: current.min > current.upperBound
            ? config.esmReasons.unreachable
            : current.staked >= current.min && current.live === 1n && current.endLive === 1n && current.endWard === 1n
              ? config.esmReasons.ready
              : config.esmReasons.review,
        };
      },
    },
  };

  return { allocatorAddresses, book, checks: sharedChecks };
}
