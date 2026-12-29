import { chainSplitRowsSha256, economicPartitionInventoryDigest } from "@shared/lib/safety-score-v9/economic-partition";
import { LIVE_RESERVE_FRESHNESS_SEC } from "../../../lib/live-reserve-policy";
import { fetchEearnSuiSupply } from "./sui-vault-supply";
import { fetchAptosSupply } from "./usdy-aptos-supply";
import { fetchStellarSupply, observeStellarSupply } from "./stellar-supply";
import { fetchXdaiNativeSupply } from "./xdai-native-supply";
import { fetchXprSupply } from "./xpr-supply";
import { fetchXrplSupply, XrplSupplyValidationError } from "./xrpl-supply";
import { logWorkerEventArgs } from "../../../lib/structured-log";
import type { WorkerStablecoinMetaView } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { LiveReserveInput } from "@shared/types/live-reserves";
import {
  JLTXX_ETHEREUM_CONTRACT,
  JLTXX_NATIVE_SHARE_DECIMALS,
  JLTXX_SOLANA_MINT,
  JLTXX_SOLANA_TOKEN_PROGRAM,
  PinnedNativeShareObservationSchema,
  type PinnedNativeShareEthereumLeg,
  type PinnedNativeShareLeg,
  type PinnedNativeShareObservation,
  type PinnedNativeShareSolanaLeg,
} from "@shared/types/reserve-nav-supply";
import type { SfraxStockPerimeterObservation } from "@shared/types/sfrax-supply";
import type { SupplyObservedAtKind } from "@shared/types/supply";
import { fetchSfraxStockSupply } from "./sfrax-supply";
import { fetchEvmBlockNumber, fetchEvmBlockHeader, fetchEvmMulticall3Aggregate3AtBlock, fetchEvmUint256AtBlock, parseUint256Hex, type EvmBlockHeader, type EvmRpcOptions } from "../../../lib/evm-rpc";
import { readFreshPinnedHead } from "../../../lib/evm-pinned-head";
import { CHAIN_META } from "@shared/types/chain-identity";
import { isFixedDecimalDeployment } from "@shared/lib/deployment-amounts";
import { isKinesisWrapperSupplyCutoverActive } from "@shared/lib/supply-perimeter-changes";
import {
  CURATED_AGGREGATE_CANONICAL_SUPPLY_CHAINS,
  CURATED_AGGREGATE_ESCROW_RESIDUALS,
  NAV_SUPPLY_LEDGER_FRESHNESS,
  REVIEWED_ONCHAIN_SUPPLY_PLANS,
  SFRAX_STOCK_PERIMETER,
  XAUM_SUI_COIN_TYPE,
  reviewedOnchainSupplyReader,
  lacksReviewedSupplyLeg,
  onchainSupplyProbeFamily,
  getOnchainSupplyHoldReason,
  isKinesisWrapperSupplyId,
  isOnchainSupplyPartitionExcluded,
  leavesOutReviewedStock,
  requiresOnchainSupplyStateClock,
  selectCuratedAggregateOnchainSupplyProbeContracts,
  selectSupplementalOnchainSupplyProbeContract,
  shareRateQuoteChain,
  type CuratedOnchainSupplyContractConfig,
  type OnchainSupplyProbeFamily,
  type SupplementalOnChainSupplySource,
} from "@shared/lib/onchain-supply-probe";
import {
  registryRpcEndpoints,
  type ChainRpcConfig,
} from "../../../lib/chain-registry";
import { throwIfAborted } from "../../../lib/abort";
import type { DwellirNativeCapability } from "../../../lib/dwellir-native";
import { DECIMALS_SELECTOR, TOTAL_SUPPLY_SELECTOR, encodeAddress, encodeAddressCallData, encodeBalanceOfCallData, encodeUint256 } from "../../../lib/evm-selectors";
import { logWorkerEvent } from "../../../lib/structured-log";
import {
  computeExcludedBalanceAdjustedSupplyRaw,
  CURATED_ONCHAIN_SUPPLY_EXCLUSIONS,
} from "../../../lib/onchain-supply-exclusions";
import { ERC4626_CONVERT_TO_ASSETS_SELECTOR } from "../../reserve-adapters/erc4626";
import { createKoiosReader } from "../../reserve-adapters/koios";
import { fetchSuiCoinSupply } from "../../reserve-adapters/matrixdock-frs";
import { fetchTronStateBoundErc20TotalSupply } from "../../reserve-adapters/onchain";
import {
  fetchErc20TotalSupply,
  fetchIcrcLedgerTotalSupply,
  fetchStarknetTotalSupply,
  probeTrackedTokenSupply,
} from "../../reserve-adapters/helpers";
import {
  fetchMoveFungibleAssetSupply,
  fetchSolanaAccounts,
  fetchSolanaTokenSupply,
  readSolanaMint,
  readSolanaTokenAccount,
} from "../../../lib/chain-observation";
import { observeSolanaTokenSupply } from "../../../lib/native-token-supply";
import { scaledSolanaRawAmount } from "../../../lib/solana-observation";
import { jsonRequestExecutor } from "../../../lib/json-request";
import { mapWithConcurrency } from "../../../lib/concurrency";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import type { PeggedAsset } from "../enrich-prices";
import { isSupplyObservationWithinRestoreCeiling, rescaleChainPartition } from "../supply-restore";

export { computeExcludedBalanceAdjustedSupplyRaw };
export { prefersOnChainSupplyMcap } from "@shared/lib/onchain-supply-probe";

const EXCLUDED_BALANCE_READ_CONCURRENCY = 1;
/** Longer holder lists are read in one Multicall3 call or not at all; one by one they would outlast the block's freshness. */
const MAX_SINGLE_BALANCE_READS = 10;
export const MOVEMENT_USDCX_ID = "usdcx-movement";
const MOVEMENT_XRESERVE = "0x8888888199b2Df864bf678259607d6D5EBb4e3Ce";
const MOVEMENT_XRESERVE_REMOTE_DOMAIN = encodeUint256(10_005n);
/** Circle's own domain id and ERC-20 USDC on each chain that collateralizes Movement USDCx; read back live 2026-12-28. */
const MOVEMENT_XRESERVE_LEGS = [
  { chain: "ethereum", circleDomain: 0n, usdc: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" },
  { chain: "arc", circleDomain: 26n, usdc: "0x3600000000000000000000000000000000000000" },
] as const;
const XRESERVE_DOMAIN_SELECTOR = "0xc2fb26a6"; // domain()
const XRESERVE_REMOTE_TOKEN_SELECTOR = "0xb3467549"; // getRemoteToken(uint32,address)
const XRESERVE_COLLATERAL_SELECTOR = "0xc47cf5ef"; // balanceOfNativeCollateral(address,uint32)
/** Both reserve chains together, the allowance of the other two-chain joined read (`fetchPinnedNativeShares`). */
const MOVEMENT_XRESERVE_READ_BUDGET_MS = 20_000;
const MOVEMENT_XRESERVE_EXCESS_TOLERANCE_BPS = 500n;
export const JOINED_SUPPLY_OBSERVATION_MAX_AGE_SEC = 5 * 60;
// Calibrated 2026-10-25: 45 candidates in band across three passes ($8.74B); frozen for this rollout.
export const ONCHAIN_PARTITION_POLICY = {
  entry: { minRatio: 0.90, maxRatio: 1.10 },
  retain: { minRatio: 0.85, maxRatio: 1.15 },
} as const;
// Two legs per candidate; fiat-cg keeps token concurrency two and starts the
// stage only after intake's DL list read settles, so the partition stage stays
// within the sync-stablecoins four-connection slot declaration.
export const ONCHAIN_PARTITION_LEG_CONCURRENCY = 2;

type PartitionReadFailure = "legs-unreadable" | "partition-invalid";
class OnchainSupplyValidationError extends Error {}

function joinedSupplyRpcOptions(input: {
  chainRpcs?: Map<string, ChainRpcConfig>; signal?: AbortSignal;
  curated?: { rpcUrl?: string; fallbackRpcUrl?: string };
}): EvmRpcOptions {
  return {
    signal: input.signal, timeoutMs: 10_000,
    chainRpcs: input.chainRpcs,
    extraRpcUrls: [input.curated?.rpcUrl, input.curated?.fallbackRpcUrl].filter((url): url is string => !!url),
  };
}

async function confirmJoinedSupplyBlock(chain: string, block: EvmBlockHeader, options: EvmRpcOptions): Promise<void> {
  const closing = await fetchEvmBlockHeader(chain, block.number, options);
  if (!closing) throw new Error("joined supply canonical header unavailable");
  if (closing.hash !== block.hash || closing.timestamp !== block.timestamp || closing.number !== block.number) {
    throw new OnchainSupplyValidationError("joined supply canonical header changed");
  }
}

/** Pin one recent canonical block for joined reads; never future, never older than the joined freshness limit. */
async function readJoinedSupplyBlock(chain: string, options: EvmRpcOptions): Promise<EvmBlockHeader> {
  const number = await fetchEvmBlockNumber(chain, options);
  let block = number == null ? undefined : await fetchEvmBlockHeader(chain, number, options) ?? undefined;
  const nowSec = Math.floor(Date.now() / 1000);
  if (!block) throw new Error("joined supply observation block unavailable");
  // Fast PoS validators (e.g. Polygon) occasionally stamp head blocks 1-2s ahead of wall clock;
  // step back one canonical block instead of relaxing the non-future invariant.
  if (block.timestamp > nowSec && block.timestamp <= nowSec + 5 && block.number > 0) {
    const parent = await fetchEvmBlockHeader(chain, block.number - 1, options);
    if (parent && parent.number === block.number - 1) block = parent;
  }
  if (block.timestamp > nowSec || nowSec - block.timestamp > JOINED_SUPPLY_OBSERVATION_MAX_AGE_SEC)
    throw new OnchainSupplyValidationError("joined supply observation block stale or future");
  return block;
}

export interface OnChainMcapChainRow {
  current: number;
  /** Canonical CHAIN_META id; absent for intentionally unattributed residuals. */
  chainId?: string;
}

export interface OnChainMcapResult {
  mcap: number;
  nativeSupply?: number;
  /** Average USD price per share when the legs carry their own rates; otherwise the input price applies. */
  valuationPriceUsd?: number;
  supplySource: SupplementalOnChainSupplySource;
  observedAt?: number | null;
  /** Set only when a reviewed `requireStateClock` plan dated every leg at its own pinned state. */
  observedAtKind?: SupplyObservedAtKind;
  /** Display-label keys are retained for public compatibility. */
  chainCirculating?: Record<string, OnChainMcapChainRow>;
  nativeChainPartition?: PeggedAsset["nativeChainPartition"];
  supplyPerimeter?: SfraxStockPerimeterObservation;
}

export interface SingleContractOnChainMcapResult extends OnChainMcapResult {
  chain: string;
  chainLabel: string;
}

/** JLTXX native shares are read at finalized chain-pinned state, never recovered from market cap. */
export async function fetchPinnedNativeShares(
  meta: Pick<WorkerStablecoinMetaView, "id" | "symbol" | "contracts">,
  chainRpcs?: Map<string, ChainRpcConfig>,
  signal?: AbortSignal,
): Promise<PinnedNativeShareObservation | null> {
  if (meta.id !== "jltxx-jpmorgan" || meta.symbol !== "JLTXX") return null;
  const contracts = meta.contracts;
  if (!contracts || (contracts.length !== 1 && contracts.length !== 2)) return null;

  let ethereumContract: NonNullable<WorkerStablecoinMetaView["contracts"]>[number] | null = null;
  let solanaContract: NonNullable<WorkerStablecoinMetaView["contracts"]>[number] | null = null;
  for (const contract of contracts) {
    if (contract.chain === "ethereum") {
      if (
        ethereumContract
        || contract.address.toLowerCase() !== JLTXX_ETHEREUM_CONTRACT
        || contract.decimals !== JLTXX_NATIVE_SHARE_DECIMALS
      ) {
        return null;
      }
      ethereumContract = contract;
    } else if (contract.chain === "solana") {
      if (
        solanaContract
        || contract.address !== JLTXX_SOLANA_MINT
        || contract.decimals !== JLTXX_NATIVE_SHARE_DECIMALS
      ) {
        return null;
      }
      solanaContract = contract;
    } else {
      return null;
    }
  }
  if (!ethereumContract) return null;

  const effectiveSignal = signal ?? AbortSignal.timeout(solanaContract ? 20_000 : 10_000);
  const options = { chainRpcs, signal: effectiveSignal, timeoutMs: 10_000 };
  try {
    throwIfAborted(signal);
    const head = await readFreshPinnedHead("ethereum", options, { maxAgeSec: LIVE_RESERVE_FRESHNESS_SEC });
    if (!head.ok) return null;
    const { header: block, pinnedOptions } = head;
    const raw = await fetchEvmUint256AtBlock("ethereum", ethereumContract.address, TOTAL_SUPPLY_SELECTOR, block.number, pinnedOptions);
    const decimals = await fetchEvmUint256AtBlock("ethereum", ethereumContract.address, DECIMALS_SELECTOR, block.number, pinnedOptions);
    throwIfAborted(signal);
    if (raw == null || raw <= 0n || decimals !== BigInt(JLTXX_NATIVE_SHARE_DECIMALS)) return null;
    const closing = await fetchEvmBlockHeader("ethereum", block.number, options);
    throwIfAborted(signal);
    if (!closing || closing.hash !== block.hash || closing.timestamp !== block.timestamp || closing.number !== block.number) return null;

    const ethereumLeg: PinnedNativeShareEthereumLeg = {
      chain: "ethereum",
      contractAddress: JLTXX_ETHEREUM_CONTRACT,
      rawShares: raw.toString(),
      decimals: JLTXX_NATIVE_SHARE_DECIMALS,
      blockNumber: block.number,
      blockHash: block.hash,
      observedAt: block.timestamp,
    };

    const legs: PinnedNativeShareLeg[] = [ethereumLeg];
    if (solanaContract) {
      const census = await fetchSolanaAccounts([solanaContract.address], effectiveSignal, { chainRpcs });
      throwIfAborted(signal);
      const solNowSec = Math.floor(Date.now() / 1000);
      const slot = census.observedBlock.number;
      const solObservedAt = census.observedBlock.timestamp;
      if (
        !Number.isSafeInteger(slot) || slot <= 0
        || !Number.isSafeInteger(solObservedAt) || solObservedAt <= 0
        || solObservedAt > solNowSec
        || solNowSec - solObservedAt > LIVE_RESERVE_FRESHNESS_SEC
      ) {
        return null;
      }
      const mintAccount = census.accounts.get(solanaContract.address);
      if (!mintAccount || mintAccount.executable || mintAccount.owner !== JLTXX_SOLANA_TOKEN_PROGRAM) {
        return null;
      }
      const mint = readSolanaMint(mintAccount, solObservedAt);
      if (mint.decimals !== JLTXX_NATIVE_SHARE_DECIMALS || mint.scaledUi || mint.rawSupply <= 0n) {
        return null;
      }
      const solanaLeg: PinnedNativeShareSolanaLeg = {
        chain: "solana",
        contractAddress: JLTXX_SOLANA_MINT,
        rawShares: mint.rawSupply.toString(),
        decimals: JLTXX_NATIVE_SHARE_DECIMALS,
        slot,
        programOwner: JLTXX_SOLANA_TOKEN_PROGRAM,
        observedAt: solObservedAt,
      };
      legs.push(solanaLeg);
    }

    const totalRawShares = legs.reduce((sum, leg) => sum + BigInt(leg.rawShares), 0n);
    const observedAt = Math.min(...legs.map((leg) => leg.observedAt));
    const parsed = PinnedNativeShareObservationSchema.safeParse({
      rawShares: totalRawShares.toString(),
      decimals: JLTXX_NATIVE_SHARE_DECIMALS,
      observedAt,
      legs,
    });
    return parsed.success ? parsed.data : null;
  } catch (error) {
    throwIfAborted(signal);
    logWorkerEventArgs("handler", "warn", `[fiat-cg] JLTXX pinned native shares unavailable: ${String(error).slice(0, 200)}`);
    return null;
  }
}

export function toPublicChainCirculating(
  record: OnChainMcapResult["chainCirculating"],
): NonNullable<PeggedAsset["chainCirculating"]> {
  return Object.fromEntries(
    Object.entries(record ?? {}).map(([chainLabel, row]) => [
      chainLabel,
      {
        ...(row.chainId ? { chainId: row.chainId } : {}),
        current: row.current,
      },
    ]),
  );
}

function buildEvmProbeInput(chain: string): Extract<LiveReserveInput, { kind: "onchain-evm" }> {
  return { kind: "onchain-evm", chain, rpcMode: "public-rpc" };
}

function buildProbeInput(chain: string): LiveReserveInput {
  return chain === "solana" ? { kind: "onchain-solana" } : buildEvmProbeInput(chain);
}

/**
 * Read one deployment's raw supply through the reader its chain family needs.
 *
 * Starknet and ICP have no `LiveReserveInput` kind and no shared RPC registry
 * entry, so they dispatch to their own readers instead of the EVM/Solana probe.
 * `allowZeroSupply` legs bypass `probeTrackedTokenSupply()` on both EVM and
 * Solana because that probe treats a zero read as an adapter failure.
 */
async function readContractSupplyRaw(input: {
  meta: WorkerStablecoinMetaView;
  supplyContract: NonNullable<WorkerStablecoinMetaView["contracts"]>[number] & { decimals: number };
  family: OnchainSupplyProbeFamily;
  allowZeroSupply: boolean;
  preserveObservedZero?: boolean;
  signal: AbortSignal;
  chainRpcs?: Map<string, ChainRpcConfig>;
  dwellirNative?: DwellirNativeCapability;
  rpcUrl?: string;
  fallbackRpcUrl?: string;
  stellarAssetCode?: string;
}): Promise<bigint | null> {
  const { supplyContract } = input;
  const evmContext = input.family === "evm" && input.chainRpcs
    ? { chainRpcs: input.chainRpcs }
    : undefined;

  if (input.family === "sui") {
    return fetchEearnSuiSupply(supplyContract.address, supplyContract.decimals, input.signal);
  }

  if (input.family === "stellar") {
    const stellarAddress = input.stellarAssetCode ? `${input.stellarAssetCode}-${supplyContract.address}` : supplyContract.address;
    return fetchStellarSupply(stellarAddress, supplyContract.decimals, input.signal);
  }

  if (input.family === "starknet") {
    return fetchStarknetTotalSupply({
      contract: supplyContract.address,
      signal: input.signal,
      rpcUrl: input.rpcUrl,
      fallbackRpcUrl: input.fallbackRpcUrl,
      ...(input.dwellirNative ? { ctx: { dwellirNative: input.dwellirNative } } : {}),
    });
  }

  if (input.family === "icp") {
    return fetchIcrcLedgerTotalSupply({
      canisterId: supplyContract.address,
      signal: input.signal,
      apiBaseUrl: input.rpcUrl,
      fallbackApiBaseUrl: input.fallbackRpcUrl,
    });
  }

  if (input.family === "aptos") {
    if (!input.rpcUrl) throw new Error("Aptos supply probe REST endpoint is unavailable");
    const observation = await fetchMoveFungibleAssetSupply(
      supplyContract.address,
      input.signal,
      input.rpcUrl,
      input.dwellirNative ? { dwellirNative: input.dwellirNative } : undefined,
      undefined,
      "aptos",
    );
    if (!observation) throw new Error("Aptos supply probe returned no pinned-ledger observation");
    if (observation.decimals !== supplyContract.decimals) {
      throw new OnchainSupplyValidationError("Aptos fungible-asset decimals do not match tracked metadata");
    }
    return observation.rawSupply;
  }

  if (input.allowZeroSupply || input.preserveObservedZero) {
    return input.family === "solana"
      ? fetchSolanaTokenSupply(
        supplyContract.address,
        input.signal,
        undefined,
        input.rpcUrl,
        input.fallbackRpcUrl,
      )
      : fetchErc20TotalSupply(
        buildEvmProbeInput(supplyContract.chain),
        supplyContract.address,
        input.signal,
        evmContext,
        input.rpcUrl,
        input.fallbackRpcUrl,
      );
  }

  return probeTrackedTokenSupply(
    { id: input.meta.id, name: input.meta.name, symbol: input.meta.symbol, flags: input.meta.flags, contracts: [supplyContract] },
    buildProbeInput(supplyContract.chain),
    input.signal,
    "fiat-cg",
    evmContext,
    input.rpcUrl,
    input.fallbackRpcUrl,
  );
}

function contractChainLabel(contract: NonNullable<WorkerStablecoinMetaView["contracts"]>[number]): string {
  return CHAIN_META[contract.chain]?.name ?? contract.chain;
}

async function adjustOnChainSupplyForExcludedBalances(input: {
  meta: WorkerStablecoinMetaView;
  supplyContract: NonNullable<WorkerStablecoinMetaView["contracts"]>[number];
  /** This leg's own reviewed holders; `excludedBalances` plans name theirs once for the coin. */
  excludedHolders?: readonly string[];
  excludedDeposits?: CuratedOnchainSupplyContractConfig["excludedDeposits"];
  totalSupplyRaw: bigint;
  signal: AbortSignal;
  observedBlock?: EvmBlockHeader;
  rpcOptions?: EvmRpcOptions;
}): Promise<{ raw: bigint; supplySource: SupplementalOnChainSupplySource } | null> {
  const exclusionConfig = CURATED_ONCHAIN_SUPPLY_EXCLUSIONS[input.meta.id];
  const holderAddresses = input.excludedHolders ?? exclusionConfig?.holderAddresses;
  if (!holderAddresses && !input.excludedDeposits) return null;

  const exclusionChain = exclusionConfig?.chain ?? input.supplyContract.chain;
  if (
    onchainSupplyProbeFamily(input.supplyContract) !== "evm" ||
    input.supplyContract.chain !== exclusionChain
  ) {
    throw new OnchainSupplyValidationError(
      `configured supply exclusions require an EVM deployment on ${exclusionChain}, selected ${input.supplyContract.chain}`,
    );
  }

  const reads = [
    ...(holderAddresses ?? []).map((holder) => ({ contract: input.supplyContract.address, data: encodeBalanceOfCallData(holder) })),
    ...(input.excludedDeposits ?? []).map(({ contract, selector, holder }) => ({ contract, data: encodeAddressCallData(selector, holder) })),
  ];
  const { observedBlock } = input;
  if (!observedBlock) throw new Error("excluded balances require a canonical supply block");
  const options = { ...input.rpcOptions, signal: input.signal, stateBlockHash: observedBlock.hash };
  const balances = reads.length > MAX_SINGLE_BALANCE_READS
    ? (await fetchEvmMulticall3Aggregate3AtBlock(input.supplyContract.chain,
      reads.map(({ contract, data }, index) => ({ label: String(index), target: contract, callData: data, allowFailure: false })),
      observedBlock.number, options))?.map(({ success, returnData }) => success ? parseUint256Hex(returnData) : null) ?? [null]
    : await mapWithConcurrency(reads, EXCLUDED_BALANCE_READ_CONCURRENCY,
      ({ contract, data }) => fetchEvmUint256AtBlock(input.supplyContract.chain, contract, data, observedBlock.number, options),
      { signal: input.signal });

  if (balances.some((balance): balance is null => balance == null)) {
    throw new Error("configured excluded-balance read returned null");
  }

  const adjustedRaw = computeExcludedBalanceAdjustedSupplyRaw(input.totalSupplyRaw, balances as bigint[]);
  if (adjustedRaw == null) {
    throw new OnchainSupplyValidationError("configured excluded balances are greater than or equal to total supply");
  }

  return {
    raw: adjustedRaw,
    supplySource: exclusionConfig?.supplySource ?? "onchain-circulating-supply",
  };
}

async function readClockedSolanaAccountSupply(input: {
  mintAddress: string;
  decimals: number;
  excludedTokenAccounts: readonly string[];
  scaledUi?: boolean;
  signal: AbortSignal;
  chainRpcs?: Map<string, ChainRpcConfig>;
}): Promise<{ rawSupply: bigint; excludedRaw: bigint; observedAt: number; supplySource: SupplementalOnChainSupplySource }> {
  const census = await fetchSolanaAccounts(
    [input.mintAddress, ...input.excludedTokenAccounts],
    input.signal,
    { chainRpcs: input.chainRpcs },
  );
  const observedAt = census.observedBlock.timestamp;
  const mintAccount = census.accounts.get(input.mintAddress);
  let supplyRaw: bigint;
  let excludedBalances: bigint[];
  try {
    const mint = readSolanaMint(mintAccount, observedAt);
    // A scaled-UI mint whose multiplier is 1 displays exactly its raw amounts. Any other multiplier needs a reviewed `scaledUi` leg.
    if (mint.decimals !== input.decimals || (input.scaledUi ? !mint.scaledUi : mint.multiplier !== 1)) {
      throw new Error("Solana mint decimals or scaled-UI accounting mismatch");
    }
    const shown = (raw: bigint) => input.scaledUi ? scaledSolanaRawAmount(raw, mint.multiplier) : raw;
    supplyRaw = shown(mint.rawSupply);
    excludedBalances = input.excludedTokenAccounts.map((accountAddress) =>
      shown(readSolanaTokenAccount(census.accounts.get(accountAddress), input.mintAddress, mintAccount!.owner).amount),
    );
  } catch (error) {
    throw new OnchainSupplyValidationError(error instanceof Error ? error.message : String(error));
  }
  const adjustedRaw = computeExcludedBalanceAdjustedSupplyRaw(supplyRaw, excludedBalances);
  if (adjustedRaw == null) {
    throw new OnchainSupplyValidationError("configured Solana excluded balances are greater than or equal to total supply");
  }
  return { rawSupply: adjustedRaw, excludedRaw: supplyRaw - adjustedRaw, observedAt,
    supplySource: excludedBalances.length > 0 ? "onchain-circulating-supply" : "onchain-total-supply" };
}

/** Mints of one token on Solana can be exchanged for each other, so their supplies add up only at one slot. */
async function readSolanaMintsAtOneSlot(
  contracts: readonly NonNullable<WorkerStablecoinMetaView["contracts"]>[number][],
  signal: AbortSignal,
  chainRpcs?: Map<string, ChainRpcConfig>,
): Promise<ReadonlyMap<string, { rawSupply: bigint; observedAt: number }>> {
  const census = await fetchSolanaAccounts(contracts.map(({ address }) => address), signal, { chainRpcs });
  const observedAt = census.observedBlock.timestamp;
  try {
    return new Map(contracts.map((contract) => {
      const mint = readSolanaMint(census.accounts.get(contract.address), observedAt);
      if (!isFixedDecimalDeployment(contract) || mint.decimals !== contract.decimals || mint.multiplier !== 1) {
        throw new Error("Solana mint decimals or scaled-UI accounting mismatch");
      }
      return [contract.address, { rawSupply: mint.rawSupply, observedAt }] as const;
    }));
  } catch (error) {
    throw new OnchainSupplyValidationError(error instanceof Error ? error.message : String(error));
  }
}

interface ContractOnChainMcapResult {
  mcap: number;
  nativeSupply?: number;
  rawSupply?: bigint;
  /** Reviewed issuer or protocol stock already taken out of this leg, in token units. */
  excludedSupply?: number;
  decimals?: number;
  supplySource: SupplementalOnChainSupplySource;
  observedAt: number;
  /** `observedAt` is this leg's pinned ledger, slot or EIP-1898 block clock, not the run clock. */
  stateClocked: boolean;
  /** Raw convertToAssets(one share) at the pinned block, for `shareRates` plans only. */
  shareRateRaw?: bigint;
  chain: string;
  chainLabel: string;
  observedBlock?: EvmBlockHeader;
}

/** Chains whose newest ledger may carry a time slightly ahead of this clock. */
const LEDGER_CLOCK_SKEW_FAMILIES: ReadonlySet<OnchainSupplyProbeFamily> = new Set(["solana", "stellar", "xpr", "cardano", "sui"]);

/** The tip is read before the asset, so the count is never older than its date. */
async function readClockedCardanoSupply(address: string, signal: AbortSignal, koiosUrl: string) {
  const koios = await createKoiosReader(koiosUrl, signal);
  const [asset] = await koios.assetInfo([[address.slice(0, 56), address.slice(56)]]);
  return { rawSupply: asset!.totalSupply, observedAt: koios.tip.blockTimeSec };
}

/** Supply, decimals and checkpoint time come from one query. */
async function readClockedSuiSupply(coinType: string, decimals: number, signal: AbortSignal) {
  const state = await fetchSuiCoinSupply(coinType, signal);
  if (state.decimals !== decimals) throw new OnchainSupplyValidationError("sui coin decimals differ from the catalog");
  return { rawSupply: state.supplyRaw, observedAt: Math.floor(state.checkpointTimestamp) };
}

async function readClockedTronSupply(address: string, decimals: number, signal: AbortSignal, rpcUrls: readonly (string | undefined)[]) {
  const state = await fetchTronStateBoundErc20TotalSupply(address, signal, undefined, rpcUrls.filter((url) => url != null));
  if (state && state.decimals !== decimals) throw new OnchainSupplyValidationError("tron token decimals differ from the catalog");
  return state && { rawSupply: state.raw, observedAt: state.observedAt };
}

/**
 * Movement USDCx stock at its own ledger clock, admitted only against Circle xReserve collateral on every reserve chain.
 * Supply is read first, so a mint settled in between adds collateral, never a false deficit. All reads are serial.
 */
async function readReconciledMovementSupply(input: {
  meta: WorkerStablecoinMetaView;
  supplyContract: { address: string; decimals: number };
  signal: AbortSignal;
  chainRpcs?: Map<string, ChainRpcConfig>;
  dwellirNative?: DwellirNativeCapability;
  rpcUrl?: string;
}): Promise<{ rawSupply: bigint; observedAt: number }> {
  const { supplyContract, dwellirNative } = input;
  if (input.meta.id !== MOVEMENT_USDCX_ID || !input.rpcUrl) {
    throw new Error("Movement supply probe is not configured for this asset");
  }
  const supply = await fetchMoveFungibleAssetSupply(supplyContract.address, input.signal, input.rpcUrl,
    dwellirNative ? { dwellirNative } : undefined, undefined, "movement");
  if (supply?.ledgerTimestampSec == null) throw new Error("Movement supply probe returned no clocked pinned-ledger observation");
  if (supply.decimals !== supplyContract.decimals) {
    throw new OnchainSupplyValidationError("Movement coin-resource decimals do not match tracked metadata");
  }
  if (supply.ledgerTimestampSec > Math.floor(Date.now() / 1000)) throw new OnchainSupplyValidationError("Movement ledger clock is in the future");

  const deadlineMs = Date.now() + MOVEMENT_XRESERVE_READ_BUDGET_MS;
  let backingRaw = 0n;
  let observedAt = supply.ledgerTimestampSec;
  for (const { chain, circleDomain, usdc } of MOVEMENT_XRESERVE_LEGS) {
    // Give the next endpoint time to answer. Reuse a working endpoint only on its own chain.
    const options: EvmRpcOptions = {
      chainRpcs: input.chainRpcs, signal: input.signal, deadlineMs, timeoutMs: 4_000, maxRetries: 0, rpcAffinity: {},
    };
    const block = await readJoinedSupplyBlock(chain, options);
    const read = async (contract: string, data: string): Promise<bigint> => {
      const value = await fetchEvmUint256AtBlock(chain, contract, data, block.number, { ...options, stateBlockHash: block.hash });
      if (value == null) throw new Error(`Movement xReserve read is unavailable on ${chain}`);
      return value;
    };
    if (await read(MOVEMENT_XRESERVE, XRESERVE_DOMAIN_SELECTOR) !== circleDomain
      || await read(usdc, DECIMALS_SELECTOR) !== BigInt(supplyContract.decimals)
      || await read(MOVEMENT_XRESERVE, `${XRESERVE_REMOTE_TOKEN_SELECTOR}${MOVEMENT_XRESERVE_REMOTE_DOMAIN}${encodeAddress(usdc)}`) !== BigInt(supplyContract.address)) {
      throw new OnchainSupplyValidationError(`Movement xReserve identity does not match on ${chain}`);
    }
    backingRaw += await read(MOVEMENT_XRESERVE, `${encodeAddressCallData(XRESERVE_COLLATERAL_SELECTOR, usdc)}${MOVEMENT_XRESERVE_REMOTE_DOMAIN}`);
    await confirmJoinedSupplyBlock(chain, block, options);
    observedAt = Math.min(observedAt, block.timestamp);
  }
  if (Math.floor(Date.now() / 1000) - observedAt > JOINED_SUPPLY_OBSERVATION_MAX_AGE_SEC) {
    throw new OnchainSupplyValidationError("Movement supply observation is stale");
  }
  // Under-collateralization (0 bps tolerance) fails closed; bounded excess backing
  // tolerates asynchronous xReserve deposit and burn-release settlement lag.
  if (backingRaw < supply.rawSupply) throw new OnchainSupplyValidationError("Movement supply exceeds xReserve backing");
  if ((backingRaw - supply.rawSupply) * 10_000n > supply.rawSupply * MOVEMENT_XRESERVE_EXCESS_TOLERANCE_BPS) {
    throw new OnchainSupplyValidationError("Movement xReserve excess backing exceeds 500 basis points");
  }
  return { rawSupply: supply.rawSupply, observedAt };
}

export async function fetchOnChainSupplyForContract(input: {
  meta: WorkerStablecoinMetaView;
  supplyContract: NonNullable<WorkerStablecoinMetaView["contracts"]>[number];
  priceUsd: number;
  chainRpcs?: Map<string, ChainRpcConfig>;
  dwellirNative?: DwellirNativeCapability;
  signal?: AbortSignal;
  curated?: {
    rpcUrl?: string;
    fallbackRpcUrl?: string;
    allowZeroSupply?: boolean;
    hotwallet?: readonly string[];
    stellarAssetCode?: string;
    excludedTokenAccounts?: readonly string[];
    scaledUi?: boolean;
    excludedHolders?: readonly string[];
    excludedDeposits?: CuratedOnchainSupplyContractConfig["excludedDeposits"];
  };
  observedBlocks?: Map<string, EvmBlockHeader>;
  /** The one-slot read of every Solana mint of this coin, when it has more than one. */
  solanaMints?: ReturnType<typeof readSolanaMintsAtOneSlot>;
  /** Refuse a read without its own fresh chain clock, whatever the coin's plan asks. */
  requireStateClock?: boolean;
  onFailure?: (reason: PartitionReadFailure) => void;
}): Promise<ContractOnChainMcapResult | null> {
  const supplyContract = input.supplyContract;
  const reject = (reason: string, error?: unknown, failure: PartitionReadFailure = "partition-invalid"): null => {
    input.onFailure?.(failure);
    logWorkerEvent({
      scope: "handler", level: "warn", job: "sync-stablecoins",
      event: "onchain-supply-contract-withheld",
      message: `[fiat-cg] ${input.meta.symbol} supply deployment unavailable`,
      metadata: { stablecoinId: input.meta.id, chain: supplyContract.chain, contract: supplyContract.address, reason, rule: "R4" },
      ...(error ? { error } : {}),
    });
    return null;
  };
  const family = onchainSupplyProbeFamily(supplyContract, input.curated?.stellarAssetCode);
  if (family === null || lacksReviewedSupplyLeg(input.meta, supplyContract)) return reject("unsupported-chain-family");
  const supplySignal = input.signal ?? AbortSignal.timeout(10_000);
  const chainRpc = input.chainRpcs?.get(input.supplyContract.chain);
  const allowZeroSupply = input.curated?.allowZeroSupply === true;
  let observedAt = Math.floor(Date.now() / 1000);

  try {
    const incumbentUrls = registryRpcEndpoints(chainRpc).filter((endpoint) => endpoint.operator !== "dwellir").map((endpoint) => endpoint.url);
    const rpcUrl = input.curated?.rpcUrl ?? incumbentUrls[0];
    const fallbackRpcUrl = input.curated?.fallbackRpcUrl ?? incumbentUrls[1];
    if (family === "xrpl") {
      const observation = await fetchXrplSupply(supplyContract.address, supplySignal, rpcUrl, fallbackRpcUrl, input.curated?.hotwallet);
      throwIfAborted(supplySignal);
      const mcap = observation.supply * input.priceUsd;
      if (!Number.isFinite(mcap) || mcap < 0 || (mcap === 0 && !allowZeroSupply)) return reject("supply-valuation-invalid");
      const supplySource: SupplementalOnChainSupplySource = input.curated?.hotwallet?.length
        ? "onchain-circulating-supply"
        : "onchain-total-supply";
      return { mcap, nativeSupply: observation.supply, supplySource, observedAt: observation.observedAt, stateClocked: true,
        chain: supplyContract.chain, chainLabel: contractChainLabel(supplyContract) };
    }
    if (!isFixedDecimalDeployment(supplyContract)) return reject("amount-encoding-unavailable");
    const decimals = supplyContract.decimals;
    const rpcOptions = joinedSupplyRpcOptions({ ...input, signal: supplySignal });
    const stateClockRequired = input.requireStateClock || requiresOnchainSupplyStateClock(input.meta.id);
    const needsShareRate = shareRateQuoteChain(input.meta.id) != null;
    const needsJoinedBlock = family === "evm" && (
      stateClockRequired || needsShareRate || !!CURATED_ONCHAIN_SUPPLY_EXCLUSIONS[input.meta.id] ||
      !!input.curated?.excludedHolders || !!input.curated?.excludedDeposits ||
      (!!CURATED_AGGREGATE_ESCROW_RESIDUALS[input.meta.id] &&
        CURATED_AGGREGATE_CANONICAL_SUPPLY_CHAINS[input.meta.id] === supplyContract.chain)
    );
    let observedBlock = input.observedBlocks?.get(supplyContract.chain);
    if (needsJoinedBlock && !observedBlock) {
      observedBlock = await readJoinedSupplyBlock(supplyContract.chain, rpcOptions);
      input.observedBlocks?.set(supplyContract.chain, observedBlock);
    }
    if (observedBlock) observedAt = observedBlock.timestamp;
    const reader = reviewedOnchainSupplyReader(input.meta, supplyContract);
    const stellarAddress = input.curated?.stellarAssetCode
      ? `${input.curated.stellarAssetCode}-${supplyContract.address}`
      : supplyContract.address;
    const readsSolanaAccounts = family === "solana" && Boolean(input.curated?.excludedTokenAccounts?.length || input.curated?.scaledUi);
    const clockedSupply: { rawSupply: bigint; excludedRaw?: bigint; observedAt: number; supplySource?: SupplementalOnChainSupplySource } | null | undefined =
      readsSolanaAccounts
        ? await readClockedSolanaAccountSupply({
          mintAddress: supplyContract.address,
          decimals,
          excludedTokenAccounts: input.curated!.excludedTokenAccounts ?? [],
          scaledUi: input.curated!.scaledUi,
          signal: supplySignal,
          chainRpcs: input.chainRpcs,
        })
        : family === "movement"
          ? await readReconciledMovementSupply({ ...input, supplyContract, signal: supplySignal, rpcUrl })
        : input.solanaMints
          ? (await input.solanaMints).get(supplyContract.address) ?? null
        : family === "solana" && stateClockRequired
          ? await observeSolanaTokenSupply(supplyContract.address, supplySignal, { jsonRequestExecutor }, rpcUrl, fallbackRpcUrl)
          : family === "stellar" && stateClockRequired
            ? await observeStellarSupply(stellarAddress, decimals, supplySignal)
            : reader === "buidl-aptos"
              ? await fetchAptosSupply(supplyContract.address, decimals, supplySignal, "BUIDL")
              : family === "xpr"
                ? await fetchXprSupply(supplyContract.address, input.meta.symbol, decimals, supplySignal, [rpcUrl, fallbackRpcUrl], JOINED_SUPPLY_OBSERVATION_MAX_AGE_SEC, input.curated?.excludedHolders)
                : family === "tron"
                  ? await readClockedTronSupply(supplyContract.address, decimals, supplySignal, [rpcUrl, fallbackRpcUrl])
                  : family === "cardano" && rpcUrl
                    ? await readClockedCardanoSupply(supplyContract.address, supplySignal, rpcUrl)
                    : supplyContract.address === XAUM_SUI_COIN_TYPE
                      ? await readClockedSuiSupply(supplyContract.address, decimals, supplySignal)
                      : undefined;
    if (clockedSupply === null) return reject("state-clock-unavailable", undefined, "legs-unreadable");
    const stateClocked = observedBlock != null || clockedSupply != null;
    // A reviewed state-clocked leg never falls back to a run-clocked read.
    if (stateClockRequired && !stateClocked) return reject("state-clock-unavailable", undefined, "legs-unreadable");
    if (clockedSupply) {
      observedAt = clockedSupply.observedAt;
      const stateAge = Math.floor(Date.now() / 1000) - observedAt;
      const maxFutureSkew = LEDGER_CLOCK_SKEW_FAMILIES.has(family) ? NAV_SUPPLY_LEDGER_FRESHNESS.maxFutureSkewSec : 0;
      if ((stateClockRequired || readsSolanaAccounts) && (stateAge < -maxFutureSkew || stateAge > JOINED_SUPPLY_OBSERVATION_MAX_AGE_SEC)) {
        return reject("supply-state-stale-or-future");
      }
    }
    const raw = clockedSupply ? clockedSupply.rawSupply : observedBlock && reader === "xdai-native"
      ? await fetchXdaiNativeSupply(observedBlock, rpcOptions)
      : observedBlock
      ? await fetchEvmUint256AtBlock(supplyContract.chain, supplyContract.address, TOTAL_SUPPLY_SELECTOR,
        observedBlock.number, { ...rpcOptions, stateBlockHash: observedBlock.hash })
      : await readContractSupplyRaw({
      meta: input.meta,
      supplyContract,
      family,
      allowZeroSupply,
      // The positive-only probe collapses observed zero into a read failure, which must never trigger share carry.
      preserveObservedZero: input.onFailure != null,
      signal: supplySignal,
      chainRpcs: input.chainRpcs,
      dwellirNative: input.dwellirNative,
      rpcUrl,
      fallbackRpcUrl,
      stellarAssetCode: input.curated?.stellarAssetCode,
    });
    throwIfAborted(supplySignal);
    if (raw == null) return reject("total-supply-read-unavailable", undefined, "legs-unreadable");
    if (raw < 0n || (raw === 0n && !allowZeroSupply)) return reject("total-supply-nonpositive");

    const adjustment = raw > 0n
      ? await adjustOnChainSupplyForExcludedBalances({
        meta: input.meta,
        supplyContract: input.supplyContract,
        // The XPR reader has already left its own out.
        excludedHolders: family === "xpr" ? undefined : input.curated?.excludedHolders,
        excludedDeposits: input.curated?.excludedDeposits,
        totalSupplyRaw: raw,
        signal: supplySignal,
        observedBlock,
        rpcOptions,
      })
      : null;
    const supplyRaw = adjustment?.raw ?? raw;
    const supplySource = adjustment?.supplySource ?? clockedSupply?.supplySource ?? "onchain-total-supply";
    const supply = Number(supplyRaw) / 10 ** decimals;
    const excludedRaw = adjustment ? raw - adjustment.raw : clockedSupply?.excludedRaw;
    const mcap = supply * input.priceUsd;
    let shareRateRaw: bigint | undefined;
    if (needsShareRate) {
      if (!observedBlock) return reject("share-rate-unavailable", undefined, "legs-unreadable");
      const rate = await fetchEvmUint256AtBlock(supplyContract.chain, supplyContract.address,
        `${ERC4626_CONVERT_TO_ASSETS_SELECTOR}${encodeUint256(10n ** BigInt(decimals))}`,
        observedBlock.number, { ...rpcOptions, stateBlockHash: observedBlock.hash });
      if (rate == null) return reject("share-rate-unavailable", undefined, "legs-unreadable");
      if (rate <= 0n) return reject("share-rate-nonpositive");
      shareRateRaw = rate;
    }
    if (observedBlock) await confirmJoinedSupplyBlock(supplyContract.chain, observedBlock, rpcOptions);
    if (Number.isFinite(mcap) && (mcap > 0 || allowZeroSupply)) {
      const chainLabel = contractChainLabel(input.supplyContract);
      if (mcap > 0) {
        logWorkerEventArgs("handler", "info",
          `[fiat-cg] ${chainLabel} supply fallback for ${input.meta.symbol}: ${supply.toFixed(2)} units -> $${mcap.toFixed(2)} mcap`,
        );
      }
      return { mcap, nativeSupply: supply, rawSupply: supplyRaw, ...(excludedRaw ? { excludedSupply: Number(excludedRaw) / 10 ** decimals } : {}), decimals, supplySource, observedAt, stateClocked, observedBlock, shareRateRaw, chain: input.supplyContract.chain, chainLabel };
    }
  } catch (err) {
    throwIfAborted(supplySignal);
    return reject("supply-probe-failed", err,
      err instanceof OnchainSupplyValidationError || err instanceof XrplSupplyValidationError ? "partition-invalid" : "legs-unreadable");
  }

  return reject("supply-valuation-invalid");
}

/**
 * Read canonical-chain lockboxes against the same pinned state as total supply.
 */
async function fetchEscrowBalances(input: {
  meta: WorkerStablecoinMetaView;
  escrowAddresses: readonly string[];
  supplyContract: NonNullable<WorkerStablecoinMetaView["contracts"]>[number];
  chainRpcs?: Map<string, ChainRpcConfig>;
  signal?: AbortSignal;
  curated?: { rpcUrl?: string; fallbackRpcUrl?: string };
  observedBlock: EvmBlockHeader;
  onFailure?: (reason: PartitionReadFailure) => void;
}): Promise<bigint[] | null> {
  if (!isFixedDecimalDeployment(input.supplyContract)) {
    logWorkerEventArgs("handler", "warn",
      `[fiat-cg] ${contractChainLabel(input.supplyContract)} escrow balance probe skipped for ${input.meta.symbol}: contract has no fixed-decimal amount encoding`,
    );
    return null;
  }
  try {
    const rpcOptions = joinedSupplyRpcOptions(input);
    const balances: bigint[] = [];
    for (const escrowAddress of input.escrowAddresses) {
      const balance = await fetchEvmUint256AtBlock(input.supplyContract.chain, input.supplyContract.address,
        encodeBalanceOfCallData(escrowAddress), input.observedBlock.number,
        { ...rpcOptions, stateBlockHash: input.observedBlock.hash });
      if (balance == null || balance < 0n) {
        input.onFailure?.(balance == null ? "legs-unreadable" : "partition-invalid");
        return null;
      }
      balances.push(balance);
    }
    await confirmJoinedSupplyBlock(input.supplyContract.chain, input.observedBlock, rpcOptions);
    return balances;
  } catch (err) {
    throwIfAborted(input.signal);
    input.onFailure?.(err instanceof OnchainSupplyValidationError ? "partition-invalid" : "legs-unreadable");
    logWorkerEvent({
      scope: "lib",
      level: "warn",
      event: "onchain_supply.escrow_balance_probe_failed",
      job: "sync-stablecoins",
      source: "fiat-cg",
      message: "Escrow balance probe failed",
      error: err,
      metadata: { symbol: input.meta.symbol },
    });
    return null;
  }
}

/** Fetch supply from one unambiguous on-chain contract and return mcap = supply × price. */
export async function fetchOnChainMcap(
  meta: WorkerStablecoinMetaView,
  priceUsd: number,
  chainRpcs?: Map<string, ChainRpcConfig>,
  signal?: AbortSignal,
  dwellirNative?: DwellirNativeCapability,
  onFailure?: (reason: PartitionReadFailure) => void,
): Promise<SingleContractOnChainMcapResult | null> {
  if (isKinesisWrapperSupplyId(meta.id) && !isKinesisWrapperSupplyCutoverActive(meta.id, Math.floor(Date.now() / 1000))) return null;
  // This read knows no reviewed exclusions, so after a failed roster read it would publish the gross supply.
  if (leavesOutReviewedStock(meta.id)) return null;
  const supplyContract = selectSupplementalOnchainSupplyProbeContract(meta);
  if (!supplyContract) {
    const holdReason = getOnchainSupplyHoldReason(meta.id);
    if (holdReason) {
      logWorkerEvent({
        scope: "lib", job: "sync-stablecoins", level: "warn", event: "onchain-supply-contract-withheld",
        message: "Reviewed on-chain supply fallback is unavailable until its economic float perimeter is reconciled",
        metadata: { stablecoinId: meta.id, reason: holdReason, rule: "R4" },
      });
    } else if ((meta.contracts?.length ?? 0) > 1) {
      logWorkerEventArgs("handler", "warn",
        `[fiat-cg] ${meta.symbol}: skipping on-chain supply fallback because multiple contracts could undercount global supply`,
      );
    }
    return null;
  }

  const result = await fetchOnChainSupplyForContract({
    meta,
    supplyContract,
    priceUsd,
    chainRpcs,
    signal,
    dwellirNative,
    onFailure,
  });
  if (result && result.observedAt > Math.floor(Date.now() / 1000)) {
    onFailure?.("partition-invalid");
    return null;
  }
  return result
    ? {
        mcap: result.mcap,
        nativeSupply: result.nativeSupply,
        supplySource: result.supplySource,
        observedAt: result.observedAt,
        ...(requiresOnchainSupplyStateClock(meta.id) && result.stateClocked ? { observedAtKind: "pinned-state" as const } : {}),
        chain: result.chain,
        chainLabel: result.chainLabel,
        chainCirculating: { [result.chainLabel]: { current: result.mcap, chainId: result.chain } },
      }
    : null;
}

/**
 * USD supply of every contract the catalog lists for one coin on one chain, an empty contract included. Null unless
 * each of them is read from one fresh chain state, and on a chain whose reviewed plan names a contract that cannot be
 * read. Evidence for the dropout guard, never a published number: raw supply can include bridge or issuer stock.
 */
export async function fetchListedChainSupplyUsd(
  meta: WorkerStablecoinMetaView,
  chainId: string,
  priceUsd: number,
  chainRpcs: Map<string, ChainRpcConfig>,
  signal: AbortSignal,
): Promise<number | null> {
  if (REVIEWED_ONCHAIN_SUPPLY_PLANS[meta.id]?.unreadableDeployments?.some(({ chain }) => chain === chainId)) return null;
  const contracts = meta.contracts?.filter(({ chain }) => chain === chainId) ?? [];
  const observedBlocks = new Map<string, EvmBlockHeader>();
  let totalUsd: number | null = null;
  for (const supplyContract of contracts) {
    const read = await fetchOnChainSupplyForContract({ meta, supplyContract, priceUsd, chainRpcs, signal, observedBlocks,
      requireStateClock: true, curated: { allowZeroSupply: true } });
    // Only EVM reads share a block. Several contracts elsewhere have a clock each and may count one token twice or never.
    if (!read || (contracts.length > 1 && !read.observedBlock)) return null;
    totalUsd = (totalUsd ?? 0) + read.mcap;
  }
  return totalUsd;
}

/**
 * A plan with a `readBudgetSec` must be read within it, and its oldest leg must still be fresh once the last one is read.
 * Otherwise the plan is unreadable and the caller carries the last supply; the other coins of the job go on.
 * MAI reads up to two legs at a time. Legacy Spark stays serial so their overlap with the list costs at most four connections.
 */
export async function fetchCuratedAggregateOnChainMcap(
  ...args: Parameters<typeof readCuratedAggregateOnChainMcap>
): Promise<OnChainMcapResult | null> {
  const [meta, priceUsd, chainRpcs, signal, dwellirNative, onFailure, legConcurrency = 2] = args;
  const plan = REVIEWED_ONCHAIN_SUPPLY_PLANS[meta.id];
  const budgetSec = plan?.readBudgetSec;
  if (budgetSec == null) return readCuratedAggregateOnChainMcap(...args);
  const budget = createTimeoutSignal({ timeoutMs: budgetSec * 1000, parentSignal: signal,
    timeoutReason: new DOMException("On-chain supply plan deadline", "TimeoutError") });
  let reason = "read-budget-exhausted";
  try {
    const width = Math.min(legConcurrency, plan.maxConcurrentLegs ?? legConcurrency);
    const result = await readCuratedAggregateOnChainMcap(meta, priceUsd, chainRpcs, budget.signal, dwellirNative, onFailure, width);
    if (result?.observedAt == null || Math.floor(Date.now() / 1000) - result.observedAt <= JOINED_SUPPLY_OBSERVATION_MAX_AGE_SEC) return result;
    reason = "oldest-leg-stale";
  } catch (error) {
    throwIfAborted(signal);
    if (!budget.isTimedOut()) throw error;
  } finally {
    budget.dispose();
  }
  logWorkerEvent({
    scope: "handler", job: "sync-stablecoins", level: "warn", event: "onchain-supply-aggregate-withheld",
    message: "[fiat-cg] On-chain supply plan was not read in time", metadata: { stablecoinId: meta.id, reason, rule: "R4" },
  });
  onFailure?.("legs-unreadable");
  return null;
}

async function readCuratedAggregateOnChainMcap(
  meta: WorkerStablecoinMetaView,
  priceUsd: number,
  chainRpcs?: Map<string, ChainRpcConfig>,
  signal?: AbortSignal,
  dwellirNative?: DwellirNativeCapability,
  onFailure?: (reason: PartitionReadFailure) => void,
  legConcurrency = 1,
): Promise<OnChainMcapResult | null> {
  throwIfAborted(signal);
  if (isKinesisWrapperSupplyId(meta.id) && !isKinesisWrapperSupplyCutoverActive(meta.id, Math.floor(Date.now() / 1000))) return null;
  if (!Number.isInteger(legConcurrency) || legConcurrency < 1) {
    throw new RangeError("legConcurrency requires a positive integer");
  }
  if (meta.id === SFRAX_STOCK_PERIMETER.assetId) return fetchSfraxStockSupply(meta, priceUsd, chainRpcs, signal);
  const holdReason = getOnchainSupplyHoldReason(meta.id);
  if (holdReason) {
    logWorkerEvent({
      scope: "lib", job: "sync-stablecoins", level: "warn", event: "onchain-supply-aggregate-withheld",
      message: "Reviewed aggregate is unavailable until its economic float perimeter is reconciled",
      metadata: { stablecoinId: meta.id, reason: holdReason, rule: "R4" },
    });
    return null;
  }
  const selectedContracts = selectCuratedAggregateOnchainSupplyProbeContracts(meta);
  if (!selectedContracts) {
    return null;
  }
  let observedAt: number | null = null;
  let stateClocked = true;
  let supplySource: SupplementalOnChainSupplySource = "onchain-total-supply";
  const observedBlocks = new Map<string, EvmBlockHeader>();
  const solanaContracts = selectedContracts.flatMap(({ contract }) => contract.chain === "solana" ? [contract] : []);
  let solanaMints: ReturnType<typeof readSolanaMintsAtOneSlot> | undefined;

  let totalMcap = 0;
  let totalNativeSupply = 0;
  // The asset price quotes the first leg's vault, so that leg's rate is the unit for the others.
  let quotedShareRateRaw: bigint | undefined;
  const chainCirculating: Record<string, OnChainMcapChainRow> = {};
  const canonicalSupplyChain = CURATED_AGGREGATE_CANONICAL_SUPPLY_CHAINS[meta.id];
  const residual = CURATED_AGGREGATE_ESCROW_RESIDUALS[meta.id];
  const escrowRoutes = residual?.escrowByChain ? Object.entries(residual.escrowByChain) : null;
  const representations = new Map<string, ContractOnChainMcapResult>();
  let canonicalResult: ContractOnChainMcapResult | null = null;
  let representationMcap = 0;
  let representationExcludedSupply = 0;
  let addedMcap = 0;
  let addedSupply = 0;
  const representationLegs: ContractOnChainMcapResult[] = [];
  // Read a bounded batch of legs before opening the next one; bodies drain
  // inside each reader. The first leg stays alone so an unreadable roster
  // still fails before spending a second read; later legs overlap in pairs
  // within the slot's declared connection headroom.
  let batchStart = 0;
  while (batchStart < selectedContracts.length) {
    throwIfAborted(signal);
    const batch = selectedContracts.slice(batchStart, batchStart + (batchStart === 0 ? 1 : legConcurrency));
    batchStart += batch.length;
    const batchFailures: Array<PartitionReadFailure | undefined> = [];
    const batchResults = await Promise.all(batch.map(({ config: curated, contract: supplyContract }, index) =>
      fetchOnChainSupplyForContract({
        meta,
        supplyContract,
        priceUsd,
        chainRpcs,
        signal,
        dwellirNative,
        curated,
        observedBlocks,
        solanaMints: supplyContract.chain === "solana" && solanaContracts.length > 1
          ? solanaMints ??= readSolanaMintsAtOneSlot(solanaContracts, signal ?? AbortSignal.timeout(10_000), chainRpcs)
          : undefined,
        // Passing a wrapper unconditionally would switch the reader's
        // preserve-observed-zero path even for callers without diagnostics.
        onFailure: onFailure && ((reason) => { batchFailures[index] = reason; }),
      })));
    for (let index = 0; index < batchResults.length; index++) {
      const result = batchResults[index];
      if (!result || (result.supplySource !== "onchain-total-supply" && result.supplySource !== "onchain-circulating-supply")) {
        // Keep the first in-roster failure when a batch reads more than one leg.
        if (!result) onFailure?.(batchFailures[index] ?? "partition-invalid");
        return null;
      }
      if (result.supplySource === "onchain-circulating-supply") supplySource = "onchain-circulating-supply";
      observedAt = observedAt == null ? result.observedAt : Math.min(observedAt, result.observedAt);
      stateClocked &&= result.stateClocked;
      if (result.shareRateRaw != null) {
        quotedShareRateRaw ??= result.shareRateRaw;
        result.mcap *= Number(result.shareRateRaw) / Number(quotedShareRateRaw);
      }

      if (canonicalSupplyChain) {
        if (result.chain === canonicalSupplyChain) {
          canonicalResult = result;
        } else if (batch[index]!.config.addsToCanonical) {
          addedMcap += result.mcap;
          addedSupply += result.nativeSupply ?? Number.NaN;
        } else {
          representationMcap += result.mcap;
          representationExcludedSupply += result.excludedSupply ?? 0;
          representationLegs.push(result);
          if (escrowRoutes) {
            if (representations.has(result.chain)) {
              onFailure?.("partition-invalid");
              return null;
            }
            representations.set(result.chain, result);
          }
        }
      } else {
        totalMcap += result.mcap;
        totalNativeSupply += result.nativeSupply ?? Number.NaN;
      }

      const existing = chainCirculating[result.chainLabel];
      chainCirculating[result.chainLabel] = {
        current: (existing?.current ?? 0) + result.mcap,
        chainId: existing?.chainId ?? result.chain,
      };
    }
  }

  if (canonicalSupplyChain) {
    // The canonical total also covers stock held on a representation's chain, so stock excluded
    // there leaves the total too. Escrow residuals compare gross remote supply, which is no longer known then.
    totalMcap = (canonicalResult?.mcap ?? 0) - representationExcludedSupply * priceUsd;
    if (!canonicalResult || (residual && representationExcludedSupply > 0) || (!escrowRoutes && representationMcap >= totalMcap)) {
      onFailure?.("partition-invalid");
      return null;
    }
    totalNativeSupply = (canonicalResult.nativeSupply ?? Number.NaN) - representationExcludedSupply;

    if (residual) {
      const canonicalLeg = selectedContracts.find(({ config }) => config.chain === canonicalSupplyChain);
      const decimals = canonicalResult.decimals;
      if (!canonicalLeg || !canonicalResult.observedBlock || decimals == null) {
        onFailure?.("partition-invalid");
        return null;
      }

      const escrowBalances = await fetchEscrowBalances({
        meta,
        escrowAddresses: residual.escrowByChain
          ? Object.values(residual.escrowByChain)
          : [residual.escrowAddress, ...Object.values(residual.dedicatedEscrowByChain ?? {})],
        supplyContract: canonicalLeg.contract,
        chainRpcs,
        signal,
        curated: canonicalLeg.config,
        observedBlock: canonicalResult.observedBlock,
        onFailure,
      });
      throwIfAborted(signal);
      if (!escrowBalances) return null;
      const escrowRaw = escrowBalances.reduce((total, balance) => total + balance, 0n);
      const valueRaw = (raw: bigint) => (Number(raw) / 10 ** decimals) * priceUsd;
      let canonicalMcap: number;
      let unattributedMcap: number;
      // Fail closed: the escrow read is the whole point of the refinement, so an
      // unreadable or nonsensical balance must not quietly republish the
      // unattributed remainder as canonical-chain float.
      if (escrowRoutes) {
        const canonicalRaw = canonicalResult.rawSupply;
        if (canonicalRaw == null || escrowRaw > canonicalRaw || representations.size !== escrowRoutes.length) {
          onFailure?.("partition-invalid");
          return null;
        }
        let residualRaw = 0n;
        for (const [index, [chain]] of escrowRoutes.entries()) {
          const remote = representations.get(chain);
          const balance = escrowBalances[index]!;
          if (remote?.rawSupply == null || remote.decimals !== canonicalResult.decimals || balance < remote.rawSupply) {
            onFailure?.("partition-invalid");
            return null;
          }
          residualRaw += balance - remote.rawSupply;
        }
        canonicalMcap = valueRaw(canonicalRaw - escrowRaw);
        unattributedMcap = valueRaw(residualRaw);
      } else {
        // Compare raw stock, never separately priced floats: an exactly conserved
        // lock/mint (escrow equal to the represented remote supply) is valid, and
        // IEEE-754 rounding of the summed legs must not fail it closed. Legs are
        // scaled up to the widest decimals, which is exact.
        const canonicalRaw = canonicalResult.rawSupply;
        if (canonicalRaw == null || representationLegs.some((leg) => leg.rawSupply == null || leg.decimals == null)) {
          onFailure?.("partition-invalid");
          return null;
        }
        const commonDecimals = Math.max(decimals, ...representationLegs.map((leg) => leg.decimals!));
        const scaleRaw = (raw: bigint, from: number) => raw * 10n ** BigInt(commonDecimals - from);
        const escrowScaled = scaleRaw(escrowRaw, decimals);
        const representedOn = (legs: ContractOnChainMcapResult[]) =>
          legs.reduce((total, leg) => total + scaleRaw(leg.rawSupply!, leg.decimals!), 0n);
        const representationScaled = representedOn(representationLegs);
        // Every rail covers its own legs: surplus in one escrow never hides a shortfall in another.
        const dedicatedChains = Object.keys(residual.dedicatedEscrowByChain ?? {});
        const railLegs = [
          representationLegs.filter((leg) => !dedicatedChains.includes(leg.chain)),
          ...dedicatedChains.map((chain) => representationLegs.filter((leg) => leg.chain === chain)),
        ];
        if (railLegs.some((legs, rail) => scaleRaw(escrowBalances[rail]!, decimals) < representedOn(legs)) || escrowRaw >= canonicalRaw) {
          onFailure?.("partition-invalid");
          return null;
        }
        canonicalMcap = valueRaw(canonicalRaw - escrowRaw);
        unattributedMcap = (Number(escrowScaled - representationScaled) / 10 ** commonDecimals) * priceUsd;
        if (!Number.isFinite(canonicalMcap) || !Number.isFinite(unattributedMcap)) {
          onFailure?.("partition-invalid");
          return null;
        }
      }

      chainCirculating[canonicalResult.chainLabel] = {
        current: canonicalMcap,
        chainId: canonicalResult.chain,
      };
      if (unattributedMcap > 0 || escrowRoutes) {
        chainCirculating[residual.unattributedChainLabel] = { current: unattributedMcap };
      }
    } else {
      chainCirculating[canonicalResult.chainLabel] = {
        current: totalMcap - representationMcap,
        chainId: canonicalResult.chain,
      };
    }
    totalMcap += addedMcap;
    totalNativeSupply += addedSupply;
  }

  if (
    !Number.isFinite(totalMcap) || totalMcap < 0 || (totalMcap === 0 && !isKinesisWrapperSupplyId(meta.id)) ||
    observedAt == null || observedAt > Math.floor(Date.now() / 1000)
  ) {
    onFailure?.("partition-invalid");
    return null;
  }
  return {
    mcap: totalMcap,
    nativeSupply: Number.isFinite(totalNativeSupply) ? totalNativeSupply : undefined,
    ...(quotedShareRateRaw != null && totalNativeSupply > 0 ? { valuationPriceUsd: totalMcap / totalNativeSupply } : {}),
    supplySource,
    observedAt,
    ...(requiresOnchainSupplyStateClock(meta.id) && stateClocked ? { observedAtKind: "pinned-state" as const } : {}),
    chainCirculating,
    // Only this successful all-leg read can date the native split. observedAt
    // is the oldest leg's own read (or pinned state), before cache publication.
    ...(economicPartitionInventoryDigest(meta.id) !== undefined &&
      Object.keys(chainCirculating).length === selectedContracts.length ? {
        nativeChainPartition: {
          basis: "onchain-native" as const, admission: "entered" as const,
          observedAt, onchainUsd: totalMcap, ratio: 1 as const, chainRowsSha256: chainSplitRowsSha256(chainCirculating),
        },
      } : {}),
  };
}

/** The existing readers value token units at one admitted price; only their shares attach to CG. */
export async function fetchOnChainSupplyPartition(
  meta: WorkerStablecoinMetaView,
  total: number,
  priceUsd: number,
  previous: PeggedAsset | undefined,
  chainRpcs?: Map<string, ChainRpcConfig>,
  signal?: AbortSignal,
  dwellirNative?: DwellirNativeCapability,
): Promise<Pick<PeggedAsset, "chainCirculating" | "chainPartition"> | { reason: PartitionReadFailure | "ratio-out-of-band"; ratio: number | null }> {
  throwIfAborted(signal);
  if (isOnchainSupplyPartitionExcluded(meta.id)) return { reason: "partition-invalid", ratio: null };
  let failure: PartitionReadFailure = "partition-invalid";
  const onFailure = (reason: PartitionReadFailure) => { failure = reason; };
  const observation = selectCuratedAggregateOnchainSupplyProbeContracts(meta)
    ? await fetchCuratedAggregateOnChainMcap(meta, priceUsd, chainRpcs, signal, dwellirNative, onFailure,
      ONCHAIN_PARTITION_LEG_CONCURRENCY)
    : await fetchOnChainMcap(meta, priceUsd, chainRpcs, signal, dwellirNative, onFailure);
  throwIfAborted(signal);
  if (!observation) return { reason: failure, ratio: null };
  const ratio = observation.mcap / total;
  const nowSec = Math.floor(Date.now() / 1000);
  const retained = previous?.nativeChainPartition === undefined && previous?.supplySource === "coingecko-fallback"
    && previous.chainPartition?.basis === "onchain-share"
    && (previous.chainPartition.admission === "entered" || previous.chainPartition.admission === "retained")
    && isSupplyObservationWithinRestoreCeiling(previous.chainPartition.observedAt, nowSec);
  const band = retained ? ONCHAIN_PARTITION_POLICY.retain : ONCHAIN_PARTITION_POLICY.entry;
  if (!Number.isFinite(ratio)) return { reason: "partition-invalid", ratio: null };
  if (ratio < band.minRatio || ratio > band.maxRatio) return { reason: "ratio-out-of-band", ratio };
  const chainCirculating = rescaleChainPartition(toPublicChainCirculating(observation.chainCirculating), observation.mcap, total);
  if (!chainCirculating || observation.observedAt == null) return { reason: "partition-invalid", ratio };
  return {
    chainCirculating,
    chainPartition: {
      basis: "onchain-share", observedAt: observation.observedAt, onchainUsd: observation.mcap, ratio,
      admission: retained ? "retained" : "entered",
    },
  };
}
