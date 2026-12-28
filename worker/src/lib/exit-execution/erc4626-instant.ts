import { EIP1967_IMPLEMENTATION_SLOT, EIP1967_BEACON_SLOT } from "../reserve-observation/onchain-identity";
import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, parseAbiParameters } from "viem/utils";
import type { ExitExecutionCanonicalAttempt, ExitExecutionCertificate, ExitExecutionModelReview, ExitExecutionRequestPoint } from "@shared/types/exit-route";
import { requestedExitRawInput, exitRawUsd, exitUsdBoundary } from "@shared/lib/safety-score-v9/exit-execution-units";
import { sha256Hex } from "@shared/lib/sha256";
import { domainDigest } from "@shared/lib/safety-score-v9/primitives";
import { fetchEvmBlockNumber, fetchEvmBlockHeader, fetchEvmCodeStatusAtBlock, fetchEvmStorageAtBlock, fetchEvmRpcBatchDetailed, evmRpcUrlsForCalls, isRpcExecutionRevertError, MULTICALL3_ADDRESS, type EvmRpcBatchError, type EvmRpcOptions } from "../evm-rpc";
import { getRpcRequestObserver, withRpcRequestObserver } from "../rpc-request-observer";

const ABI = parseAbi([
  "function asset() view returns (address)", "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)", "function balanceOf(address) view returns (uint256)",
  "function convertToAssets(uint256) view returns (uint256)", "function convertToShares(uint256) view returns (uint256)",
  "function previewRedeem(uint256) view returns (uint256)", "function maxRedeem(address) view returns (uint256)",
  "function maxWithdraw(address) view returns (uint256)",
  "function redeem(uint256,address,address) returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function feeRecipient() view returns (address)",
  "function performanceFeeRecipient() view returns (address)",
  "function managementFeeRecipient() view returns (address)",
]);
const MULTICALL_ABI = parseAbi(["function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[] returnData)"]);
const ZERO_SLOT = `0x${"0".repeat(64)}`;
const HOLDER = MULTICALL3_ADDRESS as `0x${string}`;
const word = (value: bigint) => `0x${value.toString(16).padStart(64, "0")}`;
const uint = (value: string) => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) throw new Error("erc4626-read-invalid");
  return BigInt(value);
};

export class Erc4626CanonicalAttemptError extends Error {
  constructor(public readonly canonicalAttempt: ExitExecutionCanonicalAttempt) {
    super("erc4626-realized-output-inconsistent");
  }
}

/** Cost in bps of getting `paid` of the `gross` assets behind `inputUsd` of shares: the haircut or the whole loss of value, whichever is larger. */
export function vaultExitCostBps(gross: bigint, paid: bigint, inputUsd: bigint, paidUsd: bigint, gasUsd: bigint): number {
  const haircutBps = Number(((gross > paid ? gross - paid : 0n) * 1_000_000n + gross - 1n) / gross) / 100;
  return inputUsd === 0n ? haircutBps
    : Math.max(haircutBps, Number((((inputUsd > paidUsd ? inputUsd - paidUsd : 0n) + gasUsd) * 1_000_000n + inputUsd - 1n) / inputUsd) / 100);
}

type PerShare = { assets: bigint; shares: bigint };

/** What the failed attempts still saw. An older reading must stand up to the worst of it. */
interface VaultSigns {
  /** The lowest share rate before fees. */
  leastRate?: PerShare;
  /** The fewest assets per share offered as withdrawal limit, preview or payment. */
  leastPaid?: PerShare;
  /** The highest value of one share at the rate read, and of one ETH. */
  shareUnitValueUsd?: number;
  nativeUnitValueUsd?: number;
}

const least = (seen: PerShare | undefined, assets: bigint, shares: bigint): PerShare =>
  seen && seen.assets * shares <= assets * seen.shares ? seen : { assets, shares };

/** The provider gave no usable answer, so another one may. A contract answer (revert, drift, inconsistency) is never this error. */
export class Erc4626ProviderReadError extends Error {
  /** The fewest issued shares any attempt read, so no older reading can stand for more than that. */
  issuedShares?: bigint;
  signs?: VaultSigns;
  constructor(reason: string, public readonly providerReason: string) {
    super(reason);
  }
}

function available<T>(value: T | null, method: string, providerReason = "no-answer"): T {
  if (value === null) throw new Erc4626ProviderReadError(`erc4626-read-unavailable:${method}`, providerReason);
  return value;
}

/** The code is untrusted provider JSON and ends up in a telemetry key, so only an integer passes. */
function rpcErrorReason(error: { code?: unknown } | undefined): string {
  const code = error?.code;
  return `rpc-error:${typeof code === "number" && Number.isSafeInteger(code) ? code : "unknown"}`;
}

/** Runs one single-call read, whose helper returns null for any failure, and keeps the JSON-RPC error code the provider sent. */
async function readSingle<T>(method: string, read: () => Promise<T | null>): Promise<T> {
  const parent = getRpcRequestObserver();
  let providerReason: string | undefined;
  const value = await withRpcRequestObserver({
    ...parent,
    beforeRequest: (url) => parent?.beforeRequest(url) ?? true,
    onOutcome: (url, outcome, scope) => {
      parent?.onOutcome(url, outcome, scope);
      const error = "rows" in outcome ? outcome.rows.get(1)?.error : undefined;
      providerReason = error ? rpcErrorReason(error) : undefined;
    },
  }, read);
  return available(value, method, providerReason);
}

/** A revert is the contract's answer and wins over a failed sibling row; every other row error is the provider's. */
function rowError(errors: readonly EvmRpcBatchError[], unavailable: string, reverted: string): Error {
  return errors.some(isRpcExecutionRevertError) ? new Error(reverted)
    : new Erc4626ProviderReadError(unavailable, rpcErrorReason(errors[0]));
}

const MAX_PROVIDER_ATTEMPTS = 3;

/** A load-balanced provider can announce a head that its other nodes lack, and they answer a read pinned to that hash with -32001. */
const DEFAULT_EXIT_SIMULATION_HEAD_LAG_BLOCKS = 2;

/** DEC-20261228-10: when only this vault's `maxWithdraw` reverts, a full redemption proven at the same block still counts. */
const WITHDRAW_REVERT_EXCEPTION = { assetId: "autousd-auto-finance", endpoint: "ethereum:0xa7569a44f348d3d70d8ad5889e50f78e33d80d35" };

/** One failed provider attempt; `exhausted` marks the one that ended the observation without a reading. */
export interface ExitProviderFailure {
  provider: string;
  reason: string;
  exhausted: boolean;
}

/**
 * Runs the whole observation on one provider, so every read shares its view of the
 * pinned block, and repeats it from the start on the next one only when the provider
 * failed. The caller's signal and deadline bound all attempts together. It ends in an
 * `Erc4626ProviderReadError` only when no attempt saw the vault answer badly.
 */
export async function observeErc4626InstantExit(args: Omit<Parameters<typeof observeOnOneProvider>[0], "signs"> & {
  onProviderFailure?: (failure: ExitProviderFailure) => void;
}) {
  const { producer } = args.review;
  const { signal, deadlineMs } = args.rpcOptions ?? {};
  const urls = producer.kind !== "erc4626-instant" ? [] : evmRpcUrlsForCalls(producer.chain, [
    { method: "eth_call", params: [{}, { blockHash: ZERO_SLOT, requireCanonical: true }] },
    // Not every operator serves the pinned gas quote an external-share receipt needs.
    ...(producer.externalShareToken ? [{ method: "eth_estimateGas", params: [] }] : []),
  ], args.rpcOptions).slice(0, MAX_PROVIDER_ATTEMPTS);
  let adverseAnswer = false;
  let issuedShares: bigint | undefined;
  const signs: VaultSigns = {};
  const autoUsd = args.review.identity.assetId === WITHDRAW_REVERT_EXCEPTION.assetId &&
    args.review.identity.endpoint === WITHDRAW_REVERT_EXCEPTION.endpoint;
  let withdrawRevert: Error | undefined;
  const onAdverseAnswer = (revert?: Error) => { adverseAnswer = true; withdrawRevert ??= revert; };
  const onIncompleteBatch = (droppedRevert: boolean) => {
    onAdverseAnswer(droppedRevert && autoUsd ? new Error("erc4626-read-reverted:batch") : undefined);
  };
  for (let attempt = 0; ; attempt++) {
    const url = urls[attempt];
    try {
      return await observeOnOneProvider({
        ...args, rpcOptions: { ...args.rpcOptions, onlyRpcUrl: url, onIncompleteBatch,
          strictEnvelope: autoUsd ? "preserve-batch-errors" : args.rpcOptions?.strictEnvelope }, onAdverseAnswer, signs,
        onIssuedShares: (raw) => { if (issuedShares === undefined || raw < issuedShares) issuedShares = raw; },
      });
    } catch (error) {
      // After a contract revert, a later outage must never revive an older reading.
      if (withdrawRevert && !signal?.aborted) throw withdrawRevert;
      if (!(error instanceof Erc4626ProviderReadError) || signal?.aborted) throw error;
      const exhausted = attempt + 1 >= urls.length || (deadlineMs !== undefined && Date.now() >= deadlineMs);
      args.onProviderFailure?.({ provider: url ? new URL(url).hostname : "none", reason: error.providerReason, exhausted });
      Object.assign(error, { issuedShares, signs });
      if (exhausted) throw adverseAnswer ? new Error(error.message) : error;
    }
  }
}

/** A read-only counterfactual holder: only its reviewed share balance is changed.
 * Vault assets, totalSupply, liquidity, gates, allowances and underlying balances
 * remain the real pinned state. Multicall measures the transfer and share burn
 * in the SAME eth_call as redeem, not a quote in a separate transaction.
 */
async function observeOnOneProvider(args: {
  review: ExitExecutionModelReview;
  inputReference?: ExitExecutionCertificate["inputReference"];
  outputReference: ExitExecutionCertificate["inputReference"];
  requests: readonly { requestedNotionalUsd: number; maxCostBps: number }[];
  rpcOptions?: EvmRpcOptions;
  blockNumber?: number;
  refreshInputFromOutput?: boolean;
  /** The vault is paused, reverts, costs too much or cannot pay the request in full, even if a later read of this attempt fails.
   * A `revert` ends the observation unless this attempt succeeds. */
  onAdverseAnswer?: (revert?: Error) => void;
  onIssuedShares?: (raw: bigint) => void;
  signs: VaultSigns;
}) {
  if (args.review.producer.kind !== "erc4626-instant") throw new Error("erc4626-model-mismatch");
  const config = args.review.producer;
  const { signs } = args;
  const vault = config.contract as `0x${string}`;
  const underlying = config.outputToken as `0x${string}`;
  const deployment = `${config.chain}:${vault.toLowerCase()}`;
  const externalShares = config.externalShareToken;
  const shareToken = (externalShares?.address ?? vault) as `0x${string}`;
  const shareDeployment = `${config.chain}:${shareToken.toLowerCase()}`;
  if (args.review.holder !== "any-holder" || args.review.identity.deployment !== shareDeployment ||
      args.review.identity.endpoint !== deployment ||
      (args.inputReference && (args.inputReference.assetKey !== args.review.identity.assetId ||
        args.inputReference.deployment !== shareDeployment || args.inputReference.decimals !== config.inputDecimals)) ||
      args.outputReference.deployment !== `${config.chain}:${underlying.toLowerCase()}` ||
      args.outputReference.decimals !== config.outputDecimals ||
      args.review.identity.outputAssetKeys.length !== 1 || args.review.identity.outputAssetKeys[0] !== args.outputReference.assetKey) {
    throw new Error("erc4626-route-identity-mismatch");
  }
  if ((!args.inputReference && !args.refreshInputFromOutput) || (args.refreshInputFromOutput && externalShares)) {
    throw new Error("erc4626-input-reference-unavailable");
  }
  const block = args.blockNumber ?? Math.max(0,
    await readSingle("eth_blockNumber", () => fetchEvmBlockNumber(config.chain, args.rpcOptions)) - DEFAULT_EXIT_SIMULATION_HEAD_LAG_BLOCKS);
  const header = await readSingle("eth_getBlockByNumber", () => fetchEvmBlockHeader(config.chain, block, args.rpcOptions));
  const options = { ...args.rpcOptions, stateBlockHash: header.hash };
  const pin = { blockHash: header.hash, requireCanonical: true };
  const readStorage = (address: string, slot: string) => readSingle("eth_getStorageAt", () => fetchEvmStorageAtBlock(config.chain, address, slot, block, options));
  // Each identity is compared before the next read, so a provider that fails later cannot turn a seen change into an outage.
  const checkCode = async (address: string, codeSha256: string, mismatch: string) => {
    const read = await readSingle("eth_getCode", async () => {
      const status = await fetchEvmCodeStatusAtBlock(config.chain, address, block, options);
      return status.status === "unavailable" ? null : status;
    });
    if (read.status === "absent" || sha256Hex(read.code) !== codeSha256) throw new Error(mismatch);
    return read.code;
  };
  const code = await checkCode(vault, config.codeSha256, "erc4626-code-identity-mismatch");
  await checkCode(HOLDER, config.multicallCodeSha256, "erc4626-code-identity-mismatch");
  const implementation = await readStorage(vault, config.implementation?.slot ?? EIP1967_IMPLEMENTATION_SLOT);
  if (config.implementation) {
    const implementationAddress = config.implementation.slot
      ? `0x${implementation.slice(-40)}`
      : /^0x363d3d373d3d3d363d73[0-9a-fA-F]{40}5af43d82803e903d91602b57fd5bf3$/.test(code) ? `0x${code.slice(22, 62)}` : null;
    if (implementationAddress?.toLowerCase() !== config.implementation.address.toLowerCase()) throw new Error("erc4626-implementation-mismatch");
  } else if (implementation.toLowerCase() !== ZERO_SLOT) throw new Error("erc4626-implementation-unreviewed");
  if (uint(await readStorage(vault, EIP1967_BEACON_SLOT)) !== 0n) throw new Error("erc4626-proxy-identity-unavailable");
  if (config.implementation) await checkCode(config.implementation.address, config.implementation.codeSha256, "erc4626-implementation-mismatch");
  for (const dependency of config.dependencyCodeIdentities ?? []) {
    await checkCode(dependency.address, dependency.codeSha256, "erc4626-dependency-identity-mismatch");
  }
  if (externalShares) {
    if (config.chain !== "ethereum" || config.maxFunctions !== "binding") throw new Error("erc4626-external-share-model-unsupported");
    await checkCode(shareToken, externalShares.codeSha256, "erc4626-share-token-identity-mismatch");
    const shareImplementation = await readStorage(shareToken, EIP1967_IMPLEMENTATION_SLOT);
    if (externalShares.implementation) {
      if (`0x${shareImplementation.slice(-40)}`.toLowerCase() !== externalShares.implementation.address.toLowerCase()) throw new Error("erc4626-share-implementation-mismatch");
    } else if (shareImplementation.toLowerCase() !== ZERO_SLOT) throw new Error("erc4626-share-implementation-unreviewed");
    if (uint(await readStorage(shareToken, EIP1967_BEACON_SLOT)) !== 0n) throw new Error("erc4626-share-token-identity-mismatch");
    if (externalShares.implementation) await checkCode(externalShares.implementation.address, externalShares.implementation.codeSha256, "erc4626-share-implementation-mismatch");
  }
  const balanceKey = keccak256(encodeAbiParameters(parseAbiParameters("bytes32,bytes32"), config.balanceStorage.keyOrder === "account-slot"
    ? [word(BigInt(HOLDER)) as `0x${string}`, config.balanceStorage.slot as `0x${string}`]
    : [config.balanceStorage.slot as `0x${string}`, word(BigInt(HOLDER)) as `0x${string}`]));
  const override = (shares: bigint) => ({ [shareToken]: { stateDiff: { [balanceKey]: word(shares) } } });
  const calldata = (functionName: string, inputs: readonly unknown[] = []) => encodeFunctionData({ abi: ABI, functionName, args: inputs } as Parameters<typeof encodeFunctionData>[0]);
  // The external token's allowance is never overridden. The same simulated
  // transaction performs ordinary approval and redemption, then verifies burn
  // and transfer. Nested Multicall preserves the existing receipt indices.
  const redeemCalldata = (amount: bigint) => externalShares
    ? encodeFunctionData({ abi: MULTICALL_ABI, functionName: "aggregate3", args: [[
        { target: shareToken, allowFailure: false, callData: calldata("approve", [vault, amount]) },
        { target: vault, allowFailure: false, callData: calldata("redeem", [amount, HOLDER, HOLDER]) },
      ]] })
    : calldata("redeem", [amount, HOLDER, HOLDER]);
  let overrideVerified = false;
  /** `inspect` judges the answers that arrived, a failed row being undefined, before a failed sibling can end the attempt.
   * `admitRevert` may let the batch continue when one contract revert is its only failed row. */
  async function batch(
    calls: readonly { to: string; data: string }[],
    shares?: bigint,
    inspect?: (values: readonly (bigint | undefined)[]) => void,
    admitRevert?: (index: number, values: readonly (bigint | undefined)[], revert: Error) => boolean,
  ) {
    const response = await fetchEvmRpcBatchDetailed(config.chain, calls.map((call) => ({ method: "eth_call", params: [{ ...call, from: HOLDER, gas: "0x989680" }, pin, ...(shares === undefined ? [] : [override(shares)])] })), options);
    // Only inspected batches hold single words; the others return encoded structures.
    const values = inspect && response?.results.map((value) => typeof value === "string" ? uint(value) : undefined);
    if (values) inspect(values);
    const failedIndex = response?.errors.find(isRpcExecutionRevertError)?.index ?? response?.errors[0]?.index ?? 0;
    const selector = calls[failedIndex]?.data.slice(0, 10) ?? "batch";
    const unavailable = shares !== undefined && !overrideVerified ? "erc4626-state-override-unsupported" : `erc4626-read-unavailable:${selector}`;
    if (response?.errors.length) {
      const error = rowError(response.errors, unavailable, `erc4626-read-reverted:${selector}`);
      // A substring match can rule out reuse but cannot establish a contract revert for the exception.
      const lone = response.errors.length === 1 ? response.errors[0] : undefined;
      const message = typeof lone?.message === "string" ? lone.message.toLowerCase() : "";
      const reverted = lone?.code === 3 && (message === "execution reverted" || /^execution reverted: \S.+$/.test(message));
      if (reverted && options.strictEnvelope === "preserve-batch-errors" && values && admitRevert?.(failedIndex, values, error)) {
        return response.results.map(value => typeof value === "string" ? value : undefined);
      }
      throw error;
    }
    if (!response || response.results.some((value) => typeof value !== "string")) throw new Erc4626ProviderReadError(unavailable, "no-answer");
    return response.results as string[];
  }
  const chainResult = await fetchEvmRpcBatchDetailed(config.chain, [{ method: "eth_chainId", params: [] }], options);
  const chainId = available(chainResult && !chainResult.errors.length && typeof chainResult.results[0] === "string" ? chainResult.results[0] : null, "eth_chainId");
  if (BigInt(chainId) !== BigInt(config.chainId)) throw new Error("erc4626-chain-identity-mismatch");
  const gates = config.unrestrictedGateSelectors;
  const identity = await batch([
    { to: vault, data: calldata("asset") }, { to: shareToken, data: calldata("decimals") },
    { to: underlying, data: calldata("decimals") }, { to: vault, data: calldata("totalSupply") },
    ...gates.map((data) => ({ to: vault, data })),
    ...(config.pausedSelector ? [{ to: vault, data: config.pausedSelector }] : []),
  ], undefined, (values) => {
    if ([BigInt(underlying), BigInt(config.inputDecimals), BigInt(config.outputDecimals)].some((expected, index) => (values[index] ?? expected) !== expected)) {
      throw new Error("erc4626-asset-identity-mismatch");
    }
    if (gates.some((_, index) => values[4 + index])) throw new Error("erc4626-holder-gate-active");
    if (values[3] !== undefined) args.onIssuedShares?.(values[3]);
    if (values[4 + gates.length]) args.onAdverseAnswer?.();
  });
  const totalSupply = uint(identity[3]!);
  const paused = config.pausedSelector ? uint(identity[4 + gates.length]!) !== 0n : false;
  let nativeReference: ExitExecutionCertificate["inputReference"] | undefined;
  if (externalShares) {
    const shareIdentity = await batch([{ to: vault, data: externalShares.identitySelector }]);
    if (uint(shareIdentity[0]!) !== BigInt(shareToken)) throw new Error("erc4626-external-share-identity-mismatch");
    const feed = externalShares.nativeUsdFeed;
    await checkCode(feed.address, feed.codeSha256, "erc4626-native-feed-identity-mismatch");
    const oracleAbi = parseAbi(["function decimals() view returns (uint8)", "function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)"]);
    const oracleReads = await batch((["decimals", "latestRoundData"] as const).map((functionName) => ({
      to: feed.address, data: encodeFunctionData({ abi: oracleAbi, functionName }),
    })));
    const decimals = uint(oracleReads[0]!);
    const [roundId, answer, , updatedAt, answeredInRound] = decodeFunctionResult({
      abi: oracleAbi, functionName: "latestRoundData", data: oracleReads[1] as `0x${string}`,
    });
    if (decimals > 18n || answer <= 0n || updatedAt <= 0n || updatedAt > BigInt(header.timestamp) ||
        answeredInRound < roundId || BigInt(header.timestamp) - updatedAt > BigInt(feed.maxAgeSec)) throw new Error("erc4626-native-price-unavailable");
    const unitValueUsd = Number(answer) / 10 ** Number(decimals);
    if (!Number.isFinite(unitValueUsd) || unitValueUsd <= 0) throw new Error("erc4626-native-price-unavailable");
    signs.nativeUnitValueUsd = Math.max(signs.nativeUnitValueUsd ?? 0, unitValueUsd);
    nativeReference = {
      assetKey: "asset:eth", deployment: "ethereum:native:eth", rawUnits: "0", decimals: 18,
      unitValueUsd, expectedUnitValueUsd: unitValueUsd, sourceId: `chainlink:${feed.address.toLowerCase()}`,
      sourceGenerationId: domainDigest("safety-score-v10.exit-native-price.v1", {
        blockHash: header.hash, roundId: roundId.toString(), answer: answer.toString(), updatedAt: updatedAt.toString(),
      }), observedAtSec: Number(updatedAt),
    };
  }
  let inputReference = args.inputReference;
  if (args.refreshInputFromOutput) {
    // Missing or stale share-market prices cannot price a current request.
    // Reviewed pinned gross NAV and a separately observed underlying USD price
    // can, without inventing a seed price or dollar par.
    const nav = await batch([{ to: vault, data: calldata("convertToAssets", [10n ** BigInt(config.inputDecimals)]) }]);
    const navRaw = uint(nav[0]!);
    signs.leastRate = least(signs.leastRate, navRaw + 1n, 10n ** BigInt(config.inputDecimals));
    const navUsd = exitRawUsd(navRaw, config.outputDecimals, args.outputReference.unitValueUsd);
    if (navUsd / 10n ** 12n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("erc4626-nav-reference-unavailable");
    const unitValueUsd = exitUsdBoundary(navUsd);
    if (navRaw === 0n || !Number.isFinite(unitValueUsd) || unitValueUsd <= 0) throw new Error("erc4626-nav-reference-unavailable");
    signs.shareUnitValueUsd = Math.max(signs.shareUnitValueUsd ?? 0, unitValueUsd);
    inputReference = {
      assetKey: args.review.identity.assetId, deployment: shareDeployment, rawUnits: "0", decimals: config.inputDecimals,
      unitValueUsd, expectedUnitValueUsd: unitValueUsd,
      sourceId: `erc4626-nav:${args.outputReference.sourceId}`,
      sourceGenerationId: domainDigest("safety-score-v10.erc4626-nav-reference.v1", {
        deployment, blockHash: header.hash, navRaw: navRaw.toString(),
        outputReference: args.outputReference,
      }),
      observedAtSec: Math.min(header.timestamp, args.outputReference.observedAtSec),
    };
  }
  if (!inputReference) throw new Error("erc4626-input-reference-unavailable");
  const inputUnitValueUsd = inputReference.unitValueUsd;
  // Two distinct sentinels detect ignored overrides as well as wrong mapping layouts.
  const probe = await batch([{ to: shareToken, data: calldata("balanceOf", [HOLDER]) }], 37n);
  const probe2 = await batch([{ to: shareToken, data: calldata("balanceOf", [HOLDER]) }], 71n);
  if (uint(probe[0]!) !== 37n || uint(probe2[0]!) !== 71n) throw new Erc4626ProviderReadError("erc4626-state-override-unsupported", "state-override-ignored");
  overrideVerified = true;
  async function proveFeeShareMint(
    calls: readonly { target: `0x${string}`; allowFailure: boolean; callData: `0x${string}` }[],
    receipt: readonly { success: boolean; returnData: `0x${string}` }[],
    requested: bigint,
    amount: bigint,
  ) {
    // Do not relax the burn invariant on a quote or a separate accrual read.
    // Discover optional getters, then re-execute the IDENTICAL receipt with
    // configured-recipient identities and balances surrounding the redeem.
    if (externalShares) return false;
    const getters = ["feeRecipient", "performanceFeeRecipient", "managementFeeRecipient"].map((name) => ({
      target: vault, allowFailure: true, callData: calldata(name),
    }));
    const discovery = await batch([{ to: HOLDER, data: encodeFunctionData({
      abi: MULTICALL_ABI, functionName: "aggregate3", args: [getters],
    }) }]);
    const discovered = decodeFunctionResult({
      abi: MULTICALL_ABI, functionName: "aggregate3", data: discovery[0] as `0x${string}`,
    });
    if (discovered.length !== getters.length) return false;
    const configured = discovered.flatMap((entry, index) => {
      if (!entry.success || !/^0x0{24}[0-9a-fA-F]{40}$/.test(entry.returnData)) return [];
      const address = `0x${entry.returnData.slice(-40)}`.toLowerCase() as `0x${string}`;
      if (BigInt(address) === 0n || address === HOLDER.toLowerCase()) return [];
      return [{ getter: { ...getters[index]!, allowFailure: false }, address }];
    });
    if (configured.length === 0) return false;
    const recipients = [...new Set(configured.map((entry) => entry.address))];
    const identities = configured.map((entry) => entry.getter);
    const balances = recipients.map((address) => ({
      target: shareToken, allowFailure: false, callData: calldata("balanceOf", [address]),
    }));
    const prefix = [...identities, ...balances, {
      target: shareToken, allowFailure: false, callData: calldata("totalSupply"),
    }];
    const proofCalls = [...prefix, ...calls, ...identities, ...balances];
    const proof = await batch([{ to: HOLDER, data: encodeFunctionData({
      abi: MULTICALL_ABI, functionName: "aggregate3", args: [proofCalls],
    }) }], requested);
    const result = decodeFunctionResult({
      abi: MULTICALL_ABI, functionName: "aggregate3", data: proof[0] as `0x${string}`,
    });
    if (result.length !== proofCalls.length || result.some((entry) => !entry.success)) return false;
    const suffix = prefix.length + calls.length;
    if (configured.some((entry, index) => uint(result[index]!.returnData) !== BigInt(entry.address) ||
        uint(result[suffix + index]!.returnData) !== BigInt(entry.address)) ||
        uint(result[prefix.length - 1]!.returnData) !== totalSupply ||
        receipt.some((entry, index) => entry.success !== result[prefix.length + index]!.success ||
          entry.returnData.toLowerCase() !== result[prefix.length + index]!.returnData.toLowerCase())) return false;
    let minted = 0n;
    for (const [index] of recipients.entries()) {
      const before = uint(result[identities.length + index]!.returnData);
      const after = uint(result[suffix + identities.length + index]!.returnData);
      if (after < before) return false;
      minted += after - before;
    }
    return minted > 0n && uint(receipt[5]!.returnData) + amount === totalSupply + minted;
  }
  async function proveVaultEscrow(
    calls: readonly { target: `0x${string}`; allowFailure: boolean; callData: `0x${string}` }[],
    receipt: readonly { success: boolean; returnData: `0x${string}` }[],
    shares: bigint,
  ) {
    // An async vault (yoUSD) queues an illiquid redeem by moving the shares into
    // its own balance instead of burning them. Re-execute the IDENTICAL receipt
    // with the vault's share balance read around it; only that exact escrow counts.
    if (externalShares) return false;
    const escrow = { target: shareToken, allowFailure: false, callData: calldata("balanceOf", [vault]) };
    const proofCalls = [escrow, ...calls, escrow];
    const proof = await batch([{ to: HOLDER, data: encodeFunctionData({
      abi: MULTICALL_ABI, functionName: "aggregate3", args: [proofCalls],
    }) }], shares);
    const result = decodeFunctionResult({
      abi: MULTICALL_ABI, functionName: "aggregate3", data: proof[0] as `0x${string}`,
    });
    return result.length === proofCalls.length &&
      receipt.every((entry, index) => entry.success === result[index + 1]!.success &&
        entry.returnData.toLowerCase() === result[index + 1]!.returnData.toLowerCase()) &&
      uint(result[proofCalls.length - 1]!.returnData) === uint(result[0]!.returnData) + shares;
  }
  const points: ExitExecutionRequestPoint[] = [];
  const record = (point: ExitExecutionRequestPoint) => {
    if (point.reason !== null && point.reason !== "erc4626-request-clamped-to-issued-shares") args.onAdverseAnswer?.();
    points.push(point);
  };
  let provenShares = 0n;
  for (const request of args.requests) {
    const requested = requestedExitRawInput(request.requestedNotionalUsd, inputReference.unitValueUsd, config.inputDecimals);
    const empty = (reason: string, certification: ExitExecutionRequestPoint["certification"] = "diagnostic"): ExitExecutionRequestPoint => ({ requestedNotionalUsd: request.requestedNotionalUsd, maxCostBps: request.maxCostBps, requestedRawInput: requested.toString(), executedRawInput: "0", executableUsd: 0, executionCostBps: 0, allInCostBps: 0, fees: [], outputs: [], certification, reason });
    // An ask larger than the whole issuance describes a holder that cannot
    // exist: the counterfactual balance exceeds every share the vault issued.
    // Simulate the largest holder the vault can burn, while requestedRawInput
    // and requestedNotionalUsd keep describing the stress ask, so executableUsd
    // stays the fraction of that ask the vault serves. A clamped measurement can
    // only be a lower bound, and a vault without issued shares proves nothing.
    const clamped = requested > totalSupply;
    const simulated = clamped ? totalSupply : requested;
    if (simulated === 0n) { record(empty("erc4626-request-exceeds-issued-shares")); continue; }
    // Set only under WITHDRAW_REVERT_EXCEPTION. From then on anything short of a full, exactly paid redemption throws it.
    let withdrawRevert: Error | undefined;
    const bounds = await batch([
      { to: vault, data: calldata("maxRedeem", [HOLDER]) }, { to: vault, data: calldata("maxWithdraw", [HOLDER]) },
      { to: vault, data: calldata("convertToAssets", [simulated]) },
    ], simulated, ([redeemable, withdrawable, assets]) => {
      if (assets === 0n) args.onAdverseAnswer?.();
      if (assets !== undefined) signs.leastRate = least(signs.leastRate, assets, simulated);
      if (config.maxFunctions === "reviewed-non-binding-zero") {
        if (redeemable || withdrawable) throw new Error("erc4626-reviewed-max-behavior-changed");
        return;
      }
      if (redeemable !== undefined && redeemable > simulated) throw new Error("erc4626-max-redeem-inconsistent");
      if ((redeemable ?? simulated) < simulated || withdrawable === 0n) args.onAdverseAnswer?.();
      if (withdrawable !== undefined) signs.leastPaid = least(signs.leastPaid, withdrawable, simulated);
    }, (index, [redeemable, withdrawable, assets], revert) => {
      if (index !== 1 || withdrawable !== undefined || assets === undefined || redeemable !== requested ||
          clamped || paused || externalShares || config.maxFunctions !== "binding" ||
          args.review.identity.assetId !== WITHDRAW_REVERT_EXCEPTION.assetId || deployment !== WITHDRAW_REVERT_EXCEPTION.endpoint) return false;
      withdrawRevert = revert;
      args.onAdverseAnswer?.(revert);
      return true;
    });
    const maxRedeem = uint(bounds[0]!);
    const maxWithdraw = withdrawRevert ? null : uint(bounds[1]!);
    const grossRequest = uint(bounds[2]!);
    if (paused) {
      record(empty("erc4626-paused", "exact-lower-bound")); continue;
    }
    const inverse = await batch([
      { to: vault, data: calldata("convertToShares", [grossRequest]) },
    ]);
    // Conversion views can use opposite conservative exchange-rate rounding
    // (sBOLD does); gross + one asset unit need not round-trip to these shares.
    // Only the exact holder burn and realized transfer below prove execution.
    if (grossRequest === 0n || uint(inverse[0]!) > simulated) throw new Error("erc4626-conversion-inconsistent");
    // ERC-4626 max functions may conservatively underestimate. Only successful
    // redemption of the ENTIRE simulated balance establishes exact-complete;
    // when that balance is the clamp no point can be exact-complete.
    let amount = simulated;
    // A liquidity-reverted preview must not hide the canonical redeem or its bounded fallback.
    const quote = await batch([{ to: HOLDER, data: encodeFunctionData({ abi: MULTICALL_ABI, functionName: "aggregate3", args: [[
      { target: vault, allowFailure: false, callData: calldata("convertToAssets", [amount]) },
      { target: vault, allowFailure: true, callData: calldata("previewRedeem", [amount]) },
    ]] }) }]);
    const quoted = decodeFunctionResult({ abi: MULTICALL_ABI, functionName: "aggregate3", data: quote[0] as `0x${string}` });
    if (quoted.length !== 2 || !quoted[0]!.success) throw new Error("erc4626-quote-invalid");
    let gross = uint(quoted[0]!.returnData); let preview = quoted[1]!.success ? uint(quoted[1]!.returnData) : null;
    if (preview !== null && (preview === 0n || preview > gross)) throw new Error("erc4626-preview-max-inconsistent");
    /** Cost in bps of receiving `paid` for the current amount. Gas is known only at the end. */
    const costBps = (paid: bigint, unitValueUsd = args.outputReference.unitValueUsd, gasUsd = 0n) => vaultExitCostBps(gross, paid,
      exitRawUsd(amount, config.inputDecimals, inputUnitValueUsd), exitRawUsd(paid, config.outputDecimals, unitValueUsd), gasUsd);
    // A reverted preview is the vault's answer too, until the simulation shows that the redeem still pays.
    if (preview === null || costBps(preview) > request.maxCostBps) args.onAdverseAnswer?.();
    else signs.leastPaid = least(signs.leastPaid, preview, amount);
    const calls = [
      { target: underlying, allowFailure: false, callData: calldata("balanceOf", [HOLDER]) },
      { target: shareToken, allowFailure: false, callData: calldata("balanceOf", [HOLDER]) },
      { target: externalShares ? HOLDER : vault, allowFailure: true, callData: redeemCalldata(amount) },
      { target: underlying, allowFailure: false, callData: calldata("balanceOf", [HOLDER]) },
      { target: shareToken, allowFailure: false, callData: calldata("balanceOf", [HOLDER]) },
      { target: shareToken, allowFailure: false, callData: calldata("totalSupply") },
    ];
    const simulation = await batch([{ to: HOLDER, data: encodeFunctionData({ abi: MULTICALL_ABI, functionName: "aggregate3", args: [calls] }) }], simulated);
    let results = decodeFunctionResult({ abi: MULTICALL_ABI, functionName: "aggregate3", data: simulation[0] as `0x${string}` });
    if (results.length !== calls.length || results.some((entry, index) => index !== 2 && !entry.success)) throw new Error("erc4626-simulation-invalid");
    const canonicalResults = results;
    const canonicalNested = externalShares && results[2]!.success ? decodeFunctionResult({
      abi: MULTICALL_ABI, functionName: "aggregate3", data: results[2]!.returnData,
    }) : null;
    if (canonicalNested && (canonicalNested.length !== 2 || canonicalNested.some((entry) => !entry.success) ||
        uint(canonicalNested[0]!.returnData) !== 1n)) throw new Error("erc4626-approval-receipt-invalid");
    const canonicalBefore = uint(results[0]!.returnData);
    const canonicalAfter = uint(results[3]!.returnData);
    const canonicalAttempt: ExitExecutionCanonicalAttempt = {
      outcome: "inconsistent-receipt",
      block: { number: block, hash: header.hash, timestamp: header.timestamp },
      requestedRawInput: simulated.toString(),
      shareBalanceBefore: uint(results[1]!.returnData).toString(),
      shareBalanceAfter: uint(results[4]!.returnData).toString(),
      totalSupplyBefore: totalSupply.toString(),
      totalSupplyAfter: uint(results[5]!.returnData).toString(),
      returnedRawOutput: results[2]!.success ? uint(canonicalNested ? canonicalNested[1]!.returnData : results[2]!.returnData).toString() : null,
      receivedRawOutput: canonicalAfter >= canonicalBefore ? (canonicalAfter - canonicalBefore).toString() : null,
      revertData: results[2]!.success ? null : results[2]!.returnData,
      reason: "erc4626-realized-output-inconsistent",
    };
    const canonicalPaid = BigInt(canonicalAttempt.receivedRawOutput ?? 0);
    if (!results[2]!.success || costBps(canonicalPaid) > request.maxCostBps) args.onAdverseAnswer?.();
    signs.leastPaid = least(signs.leastPaid, canonicalPaid, amount);
    // Ends before any smaller probe: a failed, queued, unpreviewed or inexact redemption is no proof.
    if (withdrawRevert && (!results[2]!.success || canonicalPaid !== preview)) throw withdrawRevert;
    if (!results[2]!.success) {
      if (canonicalAttempt.shareBalanceBefore !== simulated.toString() ||
          canonicalAttempt.shareBalanceAfter !== canonicalAttempt.shareBalanceBefore ||
          canonicalAttempt.receivedRawOutput !== "0" || canonicalAttempt.totalSupplyAfter !== canonicalAttempt.totalSupplyBefore) {
        throw new Erc4626CanonicalAttemptError(canonicalAttempt);
      }
      canonicalAttempt.outcome = "reverted";
      canonicalAttempt.reason = "erc4626-redeem-reverted";
    } else if (canonicalAttempt.receivedRawOutput === "0") {
      // A successful queue acceptance is classified only after proving the
      // original full burn (or vault escrow), zero return and same-call supply/fee reconciliation.
      const canonicalSupplyAfter = BigInt(canonicalAttempt.totalSupplyAfter);
      if (canonicalAttempt.shareBalanceBefore !== simulated.toString() || canonicalAttempt.shareBalanceAfter !== "0" ||
          canonicalAttempt.returnedRawOutput !== "0" ||
          (canonicalSupplyAfter + simulated !== totalSupply &&
            !(canonicalSupplyAfter + simulated > totalSupply && (
              (canonicalSupplyAfter === totalSupply && await proveVaultEscrow(calls, results, simulated)) ||
              await proveFeeShareMint(calls, results, simulated, simulated))))) {
        throw new Erc4626CanonicalAttemptError(canonicalAttempt);
      }
      canonicalAttempt.outcome = "accepted-but-unfunded";
      canonicalAttempt.reason = "erc4626-canonical-accepted-but-unfunded";
    }
    // Some vaults accept an illiquid redeem into a queue and burn or escrow shares
    // but transfer no assets. That is not synchronous execution. A smaller fresh
    // simulation may prove an instant lower bound, never the queued balance.
    const deferredReceipt = canonicalAttempt.outcome === "accepted-but-unfunded";
    if (!results[2]!.success || deferredReceipt) {
      // One ordinary-max/idle fallback, then at most five smaller probes with
      // the ORIGINAL holder balance. Each retained point still requires exact
      // redeem, transfer and burn proof; no failed probe proves exhaustion.
      let candidate = maxRedeem;
      if (config.maxFunctions === "reviewed-non-binding-zero") {
        const idle = await batch([{ to: underlying, data: calldata("balanceOf", [vault]) }]);
        const idleShares = await batch([{ to: vault, data: calldata("convertToShares", [uint(idle[0]!)]) }]);
        candidate = uint(idleShares[0]!);
        if (candidate >= simulated) candidate = 0n;
        if (provenShares < simulated && provenShares > candidate) candidate = provenShares;
      }
      if (candidate > 0n && candidate < simulated) {
        const quote = await batch([{ to: vault, data: calldata("convertToAssets", [candidate]) }, { to: vault, data: calldata("previewRedeem", [candidate]) }]);
        const candidateGross = uint(quote[0]!); const candidatePreview = uint(quote[1]!);
        if (candidatePreview > candidateGross || (config.maxFunctions === "binding" && (maxWithdraw === null || candidatePreview > maxWithdraw))) throw new Error("erc4626-preview-max-inconsistent");
        // Idle dust can round to zero assets; continue the existing probes without replacing the receipt.
        if (candidatePreview > 0n) {
          amount = candidate; gross = candidateGross; preview = candidatePreview;
          calls[2]!.callData = redeemCalldata(amount);
          const retry = await batch([{ to: HOLDER, data: encodeFunctionData({ abi: MULTICALL_ABI, functionName: "aggregate3", args: [calls] }) }], simulated);
          results = decodeFunctionResult({ abi: MULTICALL_ABI, functionName: "aggregate3", data: retry[0] as `0x${string}` });
          if (results.length !== calls.length || results.some((entry, index) => index !== 2 && !entry.success)) throw new Error("erc4626-simulation-invalid");
        }
      }
      if (config.maxFunctions === "reviewed-non-binding-zero" ||
          (deferredReceipt && !externalShares && maxRedeem > 0n && maxWithdraw !== null && maxWithdraw > 0n)) {
        // V2 zero maxima and accepted-but-unfunded redemptions do not describe
        // the instant executable boundary. Keep only an actual asset receipt.
        let lower = results[2]!.success && uint(results[3]!.returnData) > uint(results[0]!.returnData) ? amount : 0n;
        let upper = simulated;
        for (let attempt = 0; attempt < 5 && lower * 100n < simulated * 95n; attempt++) {
          const candidate = (lower + upper) / 2n;
          if (candidate === lower || candidate >= simulated) break;
          const candidateQuote = await batch([
            { to: vault, data: calldata("convertToAssets", [candidate]) },
            { to: vault, data: calldata("previewRedeem", [candidate]) },
          ]);
          const candidateGross = uint(candidateQuote[0]!);
          const candidatePreview = uint(candidateQuote[1]!);
          if (candidatePreview === 0n) { upper = candidate; continue; }
          if (candidatePreview > candidateGross) throw new Error("erc4626-preview-max-inconsistent");
          calls[2]!.callData = redeemCalldata(candidate);
          const probe = await batch([{ to: HOLDER, data: encodeFunctionData({ abi: MULTICALL_ABI, functionName: "aggregate3", args: [calls] }) }], simulated);
          const candidateResults = decodeFunctionResult({ abi: MULTICALL_ABI, functionName: "aggregate3", data: probe[0] as `0x${string}` });
          if (candidateResults.length !== calls.length || candidateResults.some((entry, index) => index !== 2 && !entry.success)) throw new Error("erc4626-simulation-invalid");
          if (candidateResults[2]!.success && uint(candidateResults[3]!.returnData) > uint(candidateResults[0]!.returnData)) {
            lower = candidate;
            amount = candidate;
            gross = candidateGross;
            preview = candidatePreview;
            results = candidateResults;
          } else {
            upper = candidate;
          }
        }
      }
    }
    if (!results[2]!.success) {
      const disabled = config.maxFunctions === "binding" && (maxRedeem === 0n || maxWithdraw === 0n);
      const point = empty(disabled ? "erc4626-withdrawal-disabled" : "erc4626-redeem-reverted", disabled ? "exact-lower-bound" : "diagnostic");
      point.canonicalAttempt = canonicalAttempt;
      record(point); continue;
    }
    const before = uint(results[0]!.returnData); const after = uint(results[3]!.returnData);
    const sharesBefore = uint(results[1]!.returnData); const sharesAfter = uint(results[4]!.returnData);
    const nestedReceipt = externalShares ? results === canonicalResults ? canonicalNested : decodeFunctionResult({
      abi: MULTICALL_ABI, functionName: "aggregate3", data: results[2]!.returnData,
    }) : null;
    if (nestedReceipt && (nestedReceipt.length !== 2 || nestedReceipt.some((entry) => !entry.success) ||
        uint(nestedReceipt[0]!.returnData) !== 1n)) throw new Error("erc4626-approval-receipt-invalid");
    const returned = uint(nestedReceipt ? nestedReceipt[1]!.returnData : results[2]!.returnData);
    const received = after >= before ? after - before : 0n;
    const supplyAfter = uint(results[5]!.returnData);
    if (sharesBefore !== simulated || sharesAfter > sharesBefore || sharesBefore - sharesAfter !== amount ||
        after < before || received > gross || received === 0n || preview === null ||
        (config.redeemReturns === "gross-before-fee" ? returned !== gross : returned !== received) ||
        (config.previewRedeem !== "gross-before-fee" && received < preview)) {
      if (amount === simulated) throw new Erc4626CanonicalAttemptError(canonicalAttempt);
      throw new Error("erc4626-realized-output-inconsistent");
    }
    // Later failed/queued probes may have changed the descriptor without
    // replacing the winning receipt. Replay and gas must use that exact amount.
    calls[2]!.callData = redeemCalldata(amount);
    if (supplyAfter + amount !== totalSupply &&
        !(supplyAfter + amount > totalSupply && await proveFeeShareMint(calls, results, simulated, amount))) {
      if (amount === simulated) throw new Erc4626CanonicalAttemptError(canonicalAttempt);
      throw new Error("erc4626-realized-output-inconsistent");
    }
    if (amount === simulated) {
      canonicalAttempt.outcome = "completed";
      canonicalAttempt.reason = null;
    }
    const executableUsd = Number(amount * 1_000_000_000n / requested) / 1_000_000_000 * request.requestedNotionalUsd;
    // A dust receipt below the point's 1e-9 request resolution (for example a
    // fully utilized stUSDS vault whose binding maxRedeem is a few wei) cannot be
    // published as positive capacity, and a zero-valued positive execution is not
    // a valid proof. Record it as a zero point like a disabled withdrawal, before
    // gas and cost math (a sub-$1 dust input can value to zero and divide by it).
    if (executableUsd === 0) {
      const point = empty("erc4626-liquidity-below-resolution", config.maxFunctions === "binding" ? "exact-lower-bound" : "diagnostic");
      point.canonicalAttempt = canonicalAttempt;
      record(point); continue;
    }
    let gasRaw = 0n;
    if (externalShares) {
      // Both the execution and fee-history quote refer to this exact block.
      // This is an expiring gas observation, not a published future fee bound.
      const blockTag = `0x${block.toString(16)}`;
      const gasCalls = calls.map((call, index) => index === 2 ? { ...call, allowFailure: false } : call);
      const gas = await fetchEvmRpcBatchDetailed(config.chain, [
        { method: "eth_estimateGas", params: [{
          to: HOLDER, from: "0x0000000000000000000000000000000000000001", gasPrice: "0x0",
          data: encodeFunctionData({ abi: MULTICALL_ABI, functionName: "aggregate3", args: [gasCalls] }),
        }, blockTag, override(simulated)] },
        { method: "eth_feeHistory", params: ["0x1", blockTag, [100]] },
      ], options);
      if (!gas) throw new Erc4626ProviderReadError("erc4626-pinned-gas-unavailable", "no-answer");
      if (gas.errors.length) throw rowError(gas.errors, "erc4626-pinned-gas-unavailable", "erc4626-pinned-gas-unavailable");
      const estimate = gas.results[0];
      const history = gas.results[1] as { oldestBlock?: string; baseFeePerGas?: string[]; reward?: string[][] } | undefined;
      const hexUint = (value: unknown): value is string => typeof value === "string" && /^0x[0-9a-fA-F]+$/.test(value);
      if (!hexUint(estimate) || !hexUint(history?.oldestBlock) ||
          BigInt(history.oldestBlock) !== BigInt(block) || !hexUint(history.baseFeePerGas?.[0]) ||
          !hexUint(history.reward?.[0]?.[0]) || BigInt(estimate) <= 0n) throw new Error("erc4626-pinned-gas-unavailable");
      gasRaw = BigInt(estimate) * (BigInt(history.baseFeePerGas[0]!) + BigInt(history.reward[0]![0]!));
      if (gasRaw <= 0n || !nativeReference) throw new Error("erc4626-pinned-gas-unavailable");
    }
    const gasUsd = nativeReference ? exitRawUsd(gasRaw, nativeReference.decimals, nativeReference.unitValueUsd) : 0n;
    const allInCostBps = costBps(received, args.outputReference.unitValueUsd, gasUsd);
    const executionCostBps = externalShares ? costBps(received, args.outputReference.expectedUnitValueUsd, gasUsd) : allInCostBps;
    const aboveBudget = allInCostBps > request.maxCostBps || executionCostBps > request.maxCostBps;
    if (withdrawRevert && aboveBudget) throw withdrawRevert;
    record({ requestedNotionalUsd: request.requestedNotionalUsd, maxCostBps: request.maxCostBps, requestedRawInput: requested.toString(), executedRawInput: amount.toString(),
      executableUsd,
      executionCostBps, allInCostBps, fees: [
        { kind: "vault-withdrawal-haircut", rawUnits: (gross > received ? gross - received : 0n).toString(), assetKey: args.outputReference.assetKey },
        ...(nativeReference ? [{ kind: "gas", rawUnits: gasRaw.toString(), assetKey: nativeReference.assetKey }] : []),
      ],
      outputs: [{ ...args.outputReference, rawUnits: received.toString() }], certification: aboveBudget ? "diagnostic" : amount === requested && !clamped ? "exact-complete" : "exact-lower-bound",
      reason: aboveBudget ? "erc4626-cost-exceeds-request" : amount === requested && !clamped ? null : clamped && amount === simulated ? "erc4626-request-clamped-to-issued-shares" : "erc4626-liquidity-limited",
      canonicalAttempt });
    if (!aboveBudget && amount > provenShares) provenShares = amount;
  }
  const confirmed = await readSingle("eth_getBlockByNumber", () => fetchEvmBlockHeader(config.chain, block, options));
  if (confirmed.hash !== header.hash) throw new Error("erc4626-source-reorg");
  return { points, inputReference, nativeReference, source: { kind: "block" as const, number: block, hash: header.hash, timestamp: header.timestamp, complete: true, truncated: false }, paused };
}
