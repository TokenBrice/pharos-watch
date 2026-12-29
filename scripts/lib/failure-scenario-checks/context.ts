import type { Address, Hex, PublicClient } from "viem";
import type { FailureScenario } from "@shared/types/failure-scenarios";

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

export function scenarioFalsifierCondition(context: ScenarioCheckContext, id: string): string {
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
export async function readScenarioBytecode(
  context: ScenarioCheckContext,
  chainId: number,
  address: `0x${string}`,
  blockNumber: bigint,
): Promise<Hex | null> {
  const { client } = requireScenarioChain(context, chainId);
  const code = await client.getBytecode({ address, blockNumber });
  if (code === undefined || code === "0x") return null;
  if (typeof code !== "string" || code.length % 2 !== 0 || !/^0x[0-9a-f]+$/i.test(code)) {
    throw new ScenarioReadUnavailableError(
      `Malformed or missing bytecode at ${address}, chain ${chainId}, block ${blockNumber}`,
    );
  }
  return code;
}

export async function readScenarioCodeBytes(
  context: ScenarioCheckContext, chainId: number, address: Address, blockNumber: bigint,
): Promise<number> {
  const code = await readScenarioBytecode(context, chainId, address, blockNumber);
  return code === null ? 0 : (code.length - 2) / 2;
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
  const code = await readScenarioBytecode(context, chainId, address, blockNumber);
  if (code === null) {
    if (options?.allowEmpty) return null;
    throw new ScenarioReadUnavailableError(
      `No contract code at ${address} on chain ${chainId} at block ${blockNumber}`,
    );
  }
  return hashHex(code);
}

export const ERC20_BALANCE_SIGNATURES = [
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
] as const;

export const ERC1967_SLOTS = {
  implementation: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
  admin: "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103",
  beacon: "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50",
} as const;

export async function readErc1967Proxy(
  context: ScenarioCheckContext, chainId: number, proxy: Address, blockNumber: bigint,
) {
  const implementation = await readScenarioStoredAddress(context, chainId, proxy, ERC1967_SLOTS.implementation, blockNumber);
  const proxyAdmin = await readScenarioStoredAddress(context, chainId, proxy, ERC1967_SLOTS.admin, blockNumber);
  return { implementation, proxyAdmin };
}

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
async function readSafeCodeState<T extends ScenarioCheckValue>(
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

export function readSafeWithOwnerCodeBytes(
  context: ScenarioCheckContext, chainId: number, safe: Address, blockNumber: bigint,
  hashHex: (value: Hex) => Hex, options: { requireOwners?: boolean } = {},
) {
  return readSafeCodeState(context, chainId, safe, blockNumber, {
    hashHex, ...options,
    readOwner: async (address) => ({ address, codeBytes: await readScenarioCodeBytes(context, chainId, address, blockNumber) }),
  });
}

export function readSafeWithOwnerCodeHashes(
  context: ScenarioCheckContext, chainId: number, safe: Address, blockNumber: bigint,
  hashHex: (value: Hex) => Hex, options: { requireOwners?: boolean } = {},
) {
  return readSafeCodeState(context, chainId, safe, blockNumber, {
    hashHex, ...options,
    readOwner: async (address) => ({
      address, codeHash: await readScenarioCodeHash(context, chainId, address, blockNumber, hashHex, { allowEmpty: true }),
    }),
  });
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
