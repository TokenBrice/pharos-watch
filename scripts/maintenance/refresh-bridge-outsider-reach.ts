import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseEnv } from "node:util";
import {
  decodeAbiParameters,
  decodeFunctionResult,
  encodeFunctionData,
  formatUnits,
  parseAbi,
  zeroHash,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import {
  BRIDGE_ISSUER_SIGNERS,
  BRIDGE_OUTSIDER_REACH_MAX_AGE_SEC,
} from "@shared/lib/safety-score-v9/bridge-outsider-reach";
import { normalizeDeploymentId } from "@shared/types/deployment-id";
import {
  BridgeRouteRiskProfileSchema,
  type BridgeIssuerSigner,
  type BridgeRouteControl,
} from "@shared/types/stablecoin-meta-control-schemas";
import {
  assertCliUsage,
  parseCliInteger,
  parseStrictCliArgs,
  runDirectCli,
  writeCliHelpIfRequested,
  writeFileResolved,
} from "../lib/cli-args.mjs";
import { resolvePinnedProvider } from "../lib/pinned-rpc-providers.mjs";

const USAGE = `Usage: npm run refresh:bridge-outsider-reach -- [options]

Fail-closed on-chain verification and refresh for bridgeRouteRisk.controls[].outsiderReach
records across shared/data/stablecoins/domains/risk-review/*.json.

Modes:
  --dry-run                    Verify on-chain and report diffs without editing files (default)
  --execute                    Write verified in-tolerance readings back to risk-review JSON files

Selection & Tolerances:
  --days <n>                   Refresh horizon in days until 90-day expiry (default: 30, range: 0..3650)
  --asset <id>                 Filter to specific stablecoin id (repeatable)
  --escrow-drift-pct <n>       Max relative % drift allowed for auto-updating escrow balances (default: 25)
  --mint-limit-drift-pct <n>   Max relative % drift allowed for auto-updating mint limits (default: 1)
  --concurrency <n>            Max concurrent record verifications (default: 4, range: 1..8)

Output:
  --json                       Print machine-readable JSON report to stdout
  --out <path>                 Write JSON report to a file
  -h, --help                   Show this help

RPC Credentials:
  Uses DWELLIR_API_KEY, ALCHEMY_API_KEY, DRPC_API_KEY, or RPC_URL_<CHAIN> from environment
  or repo-root .env.local, with public RPC fallbacks from scripts/lib/pinned-rpc-providers.mjs.

Exit codes: 0 all selected records verified (or none due), 1 verification failure/drift/error, 2 usage error.`;

const RISK_REVIEW_DIR = resolve("shared/data/stablecoins/domains/risk-review");
const DAY_SEC = 86_400;
const MAX_PIN_AGE_SEC = 2 * 3_600;
const MAX_PIN_FUTURE_SKEW_SEC = 300;
/** One Solana verification reads several accounts; wider slot spreads (~2 min) are not one coherent observation. */
const MAX_SOLANA_READ_SLOT_SPREAD = 300;
const LAYERZERO_METADATA_URL = "https://metadata.layerzero-api.com/v1/metadata";
const SOLANA_SYSTEM_PROGRAM = "11111111111111111111111111111111";
const SOLANA_BPF_UPGRADEABLE_LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";
const SOLANA_LZ_ENDPOINT_V2 = "76y77prsiCMvXMjuoZ5VRrhG5qYBrUMYTE5WgHqgjEn6";
const SOLANA_LZ_RECEIVE_ULN_302 = "7a4WjyR8VZ7yZz5XJAKm39BUGn5iT9CKcv2pmG9tdXVH";
const SOLANA_PAXOS_OFT_PROGRAM = "paxosVkYuJBKUQoZGAidRA47Qt4uidqG5fAt5kmr1nR";
const SOLANA_PUBLIC_RPC = "https://api.mainnet-beta.solana.com";

/**
 * Reviewed per-chain allowlist for EVM chains whose RPCs do not implement the
 * `finalized` block tag. Empty by default: all currently tracked EVM chains
 * serve `finalized`. Any future entry requires a documented chain reason.
 */
export const EVM_NON_FINALIZED_TAG_ALLOWLIST: Readonly<
  Record<string, { readonly tag: "safe"; readonly reason: string }>
> = {};

const WORMHOLE_MAINNET_CHAIN_IDS: readonly number[] = [
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 18, 19, 20, 21, 22, 23, 24, 25,
  26, 28, 30, 32, 34, 35, 36, 37, 38, 39, 40, 42, 43, 44, 45, 46, 47, 48, 50, 51, 52, 53,
  54, 55, 56, 57, 58, 59, 60,
];

const WORMHOLE_CHAIN_NAMES: Readonly<Record<number, string>> = {
  1: "solana",
  2: "ethereum",
  4: "bsc",
  5: "polygon",
  6: "avalanche",
  14: "celo",
  23: "arbitrum",
  24: "optimism",
  30: "base",
  44: "unichain",
  46: "ink",
  48: "monad",
};

const CCIP_SELECTOR_NAMES: Readonly<Record<string, string>> = {
  "5009297550715157269": "ethereum",
  "2183018362218727504": "monad",
  "11344663589394136015": "bsc",
  "15971525489660198786": "base",
  "4949039107694359620": "arbitrum",
  "3734403246176062136": "optimism",
  "4051577828743386545": "polygon",
  "124615329519749607": "solana",
  "8481857512324358265": "monad",
  "3016212468291539606": "xlayer",
};

const CHAIN_NAME_ALIASES: Readonly<Record<string, string>> = {
  robinhoodchain: "robinhood",
  xlayer: "xlayer",
  opmainnet: "optimism",
  bnbchain: "bsc",
  binance: "bsc",
};

const ERC20_ABI = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function isMinter(address account) view returns (bool)",
  "function minterAllowance(address minter) view returns (uint256)",
  "function wards(address account) view returns (uint256)",
]);

const SKY_L1_BRIDGE_ABI = parseAbi([
  "function escrow() view returns (address)",
]);

const CCIP_POOL_ABI = parseAbi([
  "function getSupportedChains() view returns (uint64[])",
  "function getCurrentInboundRateLimiterState(uint64 remoteChainSelector) view returns ((uint128 tokens, uint32 lastUpdated, bool isEnabled, uint128 capacity, uint128 rate))",
  "function typeAndVersion() view returns (string)",
  "function getToken() view returns (address)",
]);

const NTT_MANAGER_ABI = parseAbi([
  "function mode() view returns (uint8)",
  "function token() view returns (address)",
  "function rateLimitDuration() view returns (uint64)",
  "function getPeer(uint16 chainId_) view returns ((bytes32 peerAddress, uint8 tokenDecimals))",
  "function getInboundLimitParams(uint16 chainId_) view returns ((uint256 limit, uint256 currentCapacity, uint64 lastTxTimestamp))",
]);

const AGORA_OFT_ABI = parseAbi([
  "function token() view returns (address)",
  "function getRateLimits() view returns ((uint256 limit, uint256 window), (uint256 limit, uint256 window))",
  "function getRateLimitExemptRoleMembers() view returns (address[])",
]);

const PARALLEL_BRIDGE_ABI = parseAbi([
  "function getPrincipalToken() view returns (address)",
  "function getDailyCreditLimit() view returns (uint256)",
  "function getGlobalCreditLimit() view returns (uint256)",
]);

const LZ_OFT_ADAPTER_ABI = parseAbi([
  "function approvalRequired() view returns (bool)",
  "function token() view returns (address)",
  "function endpoint() view returns (address)",
  "function peers(uint32 eid) view returns (bytes32)",
]);

const LZ_ENDPOINT_ABI = parseAbi([
  "function getReceiveLibrary(address _receiver, uint32 _srcEid) view returns (address lib, bool isDefault)",
  "function getConfig(address _oapp, address _lib, uint32 _eid, uint32 _configType) view returns (bytes config)",
  "function receiveLibraryTimeout(address _receiver, uint32 _srcEid) view returns (address lib, uint256 expiry)",
  "function defaultReceiveLibraryTimeout(uint32 _srcEid) view returns (address lib, uint256 expiry)",
  "function isValidReceiveLibrary(address _receiver, uint32 _srcEid, address _actualReceiveLib) view returns (bool)",
]);

const PAXOS_PATH_ABI = parseAbi([
  "function WITNESS_ROLE() view returns (bytes32)",
  "function ATTESTOR_ROLE() view returns (bytes32)",
  "function DEFAULT_ADMIN_ROLE() view returns (bytes32)",
  "function BRIDGE_MANAGER_ROLE() view returns (bytes32)",
  "function defaultAdmin() view returns (address)",
  "function getRoleAdmin(bytes32 role) view returns (bytes32)",
  "function isRegisteredToken(address token) view returns (bool)",
]);

export type OutsiderReachRecord = NonNullable<BridgeRouteControl["outsiderReach"]>[number];

export type EscrowVerifierFamily =
  | "escrow-oft-adapter"
  | "escrow-wormhole-ntt"
  | "escrow-ccip-lock-release"
  | "escrow-ccip-lockbox"
  | "escrow-sky-l1";

export type MintLimitVerifierFamily =
  | "mint-limit-agora-oft"
  | "mint-limit-wormhole-ntt"
  | "mint-limit-ccip-master-minter"
  | "mint-limit-ccip-rate-limiter"
  | "mint-limit-parallel-credit";

export type IssuerSignatureVerifierFamily =
  | "issuer-signature-paxos-path-evm"
  | "issuer-signature-paxos-path-solana"
  | "issuer-signature-layerzero-evm"
  | "issuer-signature-layerzero-solana";

export type OutsiderReachVerifierFamily =
  | EscrowVerifierFamily
  | MintLimitVerifierFamily
  | IssuerSignatureVerifierFamily;

export interface DiscoveredReachRecord {
  readonly assetId: string;
  readonly filePath: string;
  readonly controlIndex: number;
  readonly reachIndex: number;
  readonly control: BridgeRouteControl;
  readonly allControls: readonly BridgeRouteControl[];
  readonly reach: OutsiderReachRecord;
  readonly expiresAtIso: string;
  readonly daysUntilExpiry: number;
}

export interface ChainBlockPin {
  readonly chain: string;
  readonly protocol: "evm" | "solana";
  readonly blockNumber: number;
  readonly blockHash: string | null;
  readonly timestamp: string;
  readonly blockTag: string;
  /** Every provider that served a read behind this pin, joined with "+". */
  readonly provider: string;
  /** Solana only: highest context slot read; `blockNumber` is the lowest. */
  readonly maxContextSlot?: number;
}

export type VerificationStatus =
  | "verified"
  | "needs-manual-review"
  | "drift-exceeds-tolerance"
  | "invariant-violation"
  | "rpc-error"
  | "selector-or-decode-error"
  | "unsupported-target";

export interface ReachDiff {
  readonly observedAt: { readonly before: string; readonly after: string };
  readonly observedBlock: { readonly before: number; readonly after: number };
  readonly heldTokens?: { readonly before: number; readonly after: number; readonly driftPct: number };
  readonly capacityTokens?: { readonly before: number; readonly after: number; readonly driftPct: number };
  readonly refillTokensPerSec?: { readonly before: number; readonly after: number; readonly driftPct: number };
}

export interface VerificationResult {
  readonly assetId: string;
  readonly controlId: string;
  readonly routeRef: string;
  readonly kind: OutsiderReachRecord["kind"];
  readonly verifier: string;
  readonly targetChain: string;
  readonly targetAddress: string | null;
  readonly status: VerificationStatus;
  readonly reason: string | null;
  readonly daysUntilExpiry: number;
  readonly expiresAt: string;
  readonly pin: ChainBlockPin | null;
  readonly diff: ReachDiff | null;
  readonly details: Record<string, unknown>;
  readonly proposedRecord: OutsiderReachRecord | null;
  readonly written: boolean;
}

export interface RefreshReport {
  readonly mode: "dry-run" | "execute";
  readonly runAt: string;
  readonly horizonDays: number;
  readonly tolerances: {
    readonly escrowDriftPct: number;
    readonly mintLimitDriftPct: number;
  };
  readonly totalDiscovered: number;
  readonly selectedCount: number;
  readonly skippedOutsideHorizon: number;
  readonly summary: {
    readonly verified: number;
    readonly failed: number;
    readonly written: number;
    readonly byStatus: Record<string, number>;
    readonly byKind: Record<string, { readonly total: number; readonly verified: number; readonly failed: number }>;
  };
  readonly pins: Record<string, ChainBlockPin | { readonly error: string }>;
  readonly results: readonly VerificationResult[];
}

export interface CliOptions {
  readonly mode: "dry-run" | "execute";
  readonly days: number;
  readonly assets: readonly string[];
  readonly escrowDriftPct: number;
  readonly mintLimitDriftPct: number;
  readonly concurrency: number;
  readonly json: boolean;
  readonly outPath: string | null;
  readonly help: boolean;
}

export interface ProviderEndpoint {
  readonly label: string;
  readonly url: string;
  readonly headers: Record<string, string>;
}

export interface LayerZeroMetadataCatalog {
  readonly mainnetEids: readonly { readonly eid: number; readonly chainKey: string }[];
  readonly paxosDvnByChain: Readonly<Record<string, string>>;
  readonly dvnNamesByChain?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export function parseRefreshCliArgs(argv: readonly string[]): CliOptions {
  const { values } = parseStrictCliArgs(argv, {
    conflicts: [["dry-run", "execute"]],
    options: {
      "dry-run": { type: "boolean" },
      execute: { type: "boolean" },
      days: { type: "string" },
      asset: { type: "string", multiple: true },
      "escrow-drift-pct": { type: "string" },
      "mint-limit-drift-pct": { type: "string" },
      concurrency: { type: "string" },
      json: { type: "boolean" },
      out: { type: "string" },
    },
  });

  if (values.help === true) {
    return {
      mode: "dry-run",
      days: 30,
      assets: [],
      escrowDriftPct: 25,
      mintLimitDriftPct: 1,
      concurrency: 4,
      json: false,
      outPath: null,
      help: true,
    };
  }

  const days = values.days === undefined
    ? 30
    : parseCliInteger(values.days, { name: "--days", min: 0, max: 3650 });
  const escrowDriftPct = values["escrow-drift-pct"] === undefined
    ? 25
    : parseCliInteger(values["escrow-drift-pct"], { name: "--escrow-drift-pct", min: 0, max: 100 });
  const mintLimitDriftPct = values["mint-limit-drift-pct"] === undefined
    ? 1
    : parseCliInteger(values["mint-limit-drift-pct"], { name: "--mint-limit-drift-pct", min: 0, max: 100 });
  const concurrency = values.concurrency === undefined
    ? 4
    : parseCliInteger(values.concurrency, { name: "--concurrency", min: 1, max: 8 });
  const assets = Array.isArray(values.asset) ? values.asset.map(String) : [];

  return {
    mode: values.execute === true ? "execute" : "dry-run",
    days,
    assets,
    escrowDriftPct,
    mintLimitDriftPct,
    concurrency,
    json: values.json === true,
    outPath: typeof values.out === "string" ? values.out : null,
    help: false,
  };
}

export function computeExpiryMetrics(observedAt: string, nowMs: number): {
  expiresAtIso: string;
  daysUntilExpiry: number;
} {
  const observedMs = Date.parse(observedAt);
  if (!Number.isFinite(observedMs)) {
    return { expiresAtIso: "invalid-date", daysUntilExpiry: Number.NEGATIVE_INFINITY };
  }
  const expiresMs = observedMs + BRIDGE_OUTSIDER_REACH_MAX_AGE_SEC * 1000;
  const daysUntilExpiry = Math.round(((expiresMs - nowMs) / (DAY_SEC * 1000)) * 100) / 100;
  return {
    expiresAtIso: new Date(expiresMs).toISOString().slice(0, 10),
    daysUntilExpiry,
  };
}

export function computeRelativeDriftPct(before: number, after: number): number {
  if (before === after) return 0;
  if (before === 0) return after === 0 ? 0 : 100;
  return Math.round((Math.abs(after - before) / Math.abs(before)) * 10_000) / 100;
}

export function parseRouteRef(routeRef: string): { chain: string; address: string } {
  const normalized = normalizeDeploymentId(routeRef);
  const colon = normalized.indexOf(":");
  if (colon <= 0 || colon === normalized.length - 1) {
    throw new Error(`Malformed routeRef: ${routeRef}`);
  }
  return {
    chain: normalized.slice(0, colon),
    address: normalized.slice(colon + 1),
  };
}

export function extractEvmAddressFromSources(sources: readonly { url: string }[]): Address | null {
  for (const source of sources) {
    const match = /\/address\/(0x[0-9a-fA-F]{40})(?:[/?#]|$)/u.exec(source.url);
    if (match?.[1]) return match[1].toLowerCase() as Address;
  }
  return null;
}

export function extractSolanaAddressFromSources(sources: readonly { url: string }[]): string | null {
  for (const source of sources) {
    const match = /\/account\/([1-9A-HJ-NP-Za-km-z]{32,44})(?:[/?#]|$)/u.exec(source.url);
    if (match?.[1]) return match[1];
  }
  return null;
}

function roundEscrowTokens(raw: bigint, decimals: number): number {
  const value = Number(formatUnits(raw, decimals));
  if (!Number.isFinite(value)) throw new Error("Escrow balance overflowed safe number");
  return value < 1000 ? Math.round(value * 1_000_000) / 1_000_000 : Math.round(value * 100) / 100;
}

function roundLimitTokens(raw: bigint, decimals: number): number {
  const value = Number(formatUnits(raw, decimals));
  if (!Number.isFinite(value)) throw new Error("Mint limit overflowed safe number");
  return Math.round(value * 10_000) / 10_000;
}

function roundRefillRate(ratePerSec: number): number {
  return Math.round(ratePerSec * 10_000) / 10_000;
}

function formatTokenCount(value: number): string {
  return value.toLocaleString("en-US", {
    minimumFractionDigits: value < 1000 && !Number.isInteger(value) ? 2 : 0,
    maximumFractionDigits: value < 1000 ? 6 : 2,
  });
}

export function decodeNttTrimmedAmount(packed: bigint): { amount: bigint; decimals: number; tokens: number } {
  const decimals = Number(packed & 0xffn);
  const amount = packed >> 8n;
  if (decimals > 30) {
    throw new Error(`Invalid Wormhole NTT TrimmedAmount decimals: ${decimals}`);
  }
  const tokens = Number(formatUnits(amount, decimals));
  if (!Number.isFinite(tokens)) {
    throw new Error("Wormhole NTT TrimmedAmount overflowed safe number");
  }
  return { amount, decimals, tokens };
}

function normalizePeerName(name: string): string {
  const compact = name.toLowerCase().replace(/[^a-z0-9]/gu, "");
  return CHAIN_NAME_ALIASES[compact] ?? compact;
}

function normalizeDvnName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/gu, " ");
}

function splitListText(text: string): string[] {
  return text
    .split(/\s*(?:,| and )\s*/iu)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * Detect unverified human-audit historical claims in existing prose that this
 * automated verifier does NOT re-read (e.g., full role event history or
 * bytecode equivalence against another chain's contract).
 */
export function detectUnverifiedHistoricalClaims(evidence: string): string | null {
  if (/full role history/iu.test(evidence)) {
    return "Existing evidence asserts full role-event history that this automated verifier does not scan; manual re-verification required";
  }
  if (/code equals the verified/iu.test(evidence)) {
    return "Existing evidence asserts cross-chain bytecode equivalence that this automated verifier does not re-check; manual re-verification required";
  }
  return null;
}

/**
 * Parse reviewed LayerZero peers and required DVN names from either curated
 * prose or this script's machine-generated evidence format.
 */
export function extractReviewedLayerZeroExpectations(evidence: string): {
  readonly peers: readonly string[] | null;
  readonly requiredDvns: readonly string[] | null;
} {
  let peers: string[] | null = null;
  const autoPeersMatch = /active peers \[([^\]]+)\]/iu.exec(evidence);
  if (autoPeersMatch?.[1]) {
    peers = autoPeersMatch[1]
      .split(",")
      .map((entry) => entry.replace(/\(\d+\)/gu, "").trim())
      .filter((entry) => entry.length > 0)
      .map(normalizePeerName)
      .sort();
  } else {
    const prosePeersMatch = /\bonly ([^.;]+?) can send\b/iu.exec(evidence);
    if (prosePeersMatch?.[1]) {
      peers = splitListText(prosePeersMatch[1]).map(normalizePeerName).sort();
    }
  }

  let requiredDvns: string[] | null = null;
  const autoDvnsMatch = /(?:required|require) DVNs \[([^\]]+)\]/iu.exec(evidence);
  if (autoDvnsMatch?.[1]) {
    requiredDvns = autoDvnsMatch[1]
      .split(",")
      .map(normalizeDvnName)
      .filter((entry) => entry.length > 0)
      .sort();
  } else {
    const proseDvnsMatch = /\bpath requires ([^.;]+?)(?:, with no optional signer|\.)/iu.exec(evidence);
    if (proseDvnsMatch?.[1]) {
      requiredDvns = splitListText(proseDvnsMatch[1]).map(normalizeDvnName).sort();
    }
  }

  return { peers, requiredDvns };
}

/**
 * Parse reviewed sender chain names from existing mint-limit evidence (NTT or CCIP).
 */
export function extractReviewedMintLimitSenders(evidence: string): readonly string[] | null {
  const autoNttMatch = /active Wormhole chain IDs \[([^\]]+)\]/iu.exec(evidence);
  if (autoNttMatch?.[1]) {
    return autoNttMatch[1]
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .map((entry) => {
        const num = Number(entry);
        return Number.isSafeInteger(num) ? (WORMHOLE_CHAIN_NAMES[num] ?? String(num)) : normalizePeerName(entry);
      })
      .sort();
  }
  const autoCcipMatch = /supported chain selectors? \[([^\]]+)\]/iu.exec(evidence);
  if (autoCcipMatch?.[1]) {
    return autoCcipMatch[1]
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .map((entry) => CCIP_SELECTOR_NAMES[entry] ?? normalizePeerName(entry))
      .sort();
  }
  const onlyProseMatch = /\bOnly ([^.;]+?) can send\b/u.exec(evidence);
  if (onlyProseMatch?.[1]) {
    return splitListText(onlyProseMatch[1]).map(normalizePeerName).sort();
  }
  const singleProseMatch = /\b([A-Za-z][A-Za-z0-9 ]{1,30}) is the only chain that can send\b/u.exec(evidence);
  if (singleProseMatch?.[1]) {
    return [normalizePeerName(singleProseMatch[1])];
  }
  return null;
}

function diffStringSets(expected: readonly string[], observed: readonly string[]): {
  readonly added: readonly string[];
  readonly removed: readonly string[];
} {
  const expSet = new Set(expected);
  const obsSet = new Set(observed);
  const added = [...obsSet].filter((item) => !expSet.has(item)).sort();
  const removed = [...expSet].filter((item) => !obsSet.has(item)).sort();
  return { added, removed };
}

export function classifyEscrowFamily(record: DiscoveredReachRecord): EscrowVerifierFamily | null {
  if (record.reach.kind !== "escrow") return null;
  const controlText = `${record.control.id} ${record.control.label}`;
  const lockboxText = `${record.control.label} ${record.control.routeChecks?.lockboxOrEscrow ?? ""}`;

  if (/\b(?:oft|shareoft)\b/iu.test(controlText)) {
    return "escrow-oft-adapter";
  }
  if (/\bntt\b/iu.test(controlText)) {
    return "escrow-wormhole-ntt";
  }
  if (/\bccip\b/iu.test(controlText) && /\berc20lockbox\b|\blockbox\b/iu.test(lockboxText)) {
    return "escrow-ccip-lockbox";
  }
  if (/\bccip\b/iu.test(controlText) && /lock[-/ ]?release/iu.test(controlText)) {
    return "escrow-ccip-lock-release";
  }
  if (resolvePairedSkyL1BridgeControl(record) !== null) {
    return "escrow-sky-l1";
  }
  return null;
}

export function classifyMintLimitFamily(record: DiscoveredReachRecord): MintLimitVerifierFamily | null {
  if (record.reach.kind !== "mint-limit") return null;
  const controlText = `${record.control.id} ${record.control.label}`;

  if (/MintBurnOFTAdapter/iu.test(controlText) || record.assetId === "ausd-agora") {
    return "mint-limit-agora-oft";
  }
  if (/\bntt\b/iu.test(controlText)) {
    return "mint-limit-wormhole-ntt";
  }
  if (/\bccip\b/iu.test(controlText)) {
    if (record.reach.refillTokensPerSec === 0 || /MasterMinter|minterAllowance/iu.test(record.reach.evidence)) {
      return "mint-limit-ccip-master-minter";
    }
    return "mint-limit-ccip-rate-limiter";
  }
  if (record.assetId === "usdp-parallel" || /\bparallel\b/iu.test(record.control.id)) {
    return "mint-limit-parallel-credit";
  }
  return null;
}

export function classifyIssuerSignatureFamily(record: DiscoveredReachRecord): IssuerSignatureVerifierFamily | null {
  if (record.reach.kind !== "issuer-signature") return null;
  const { chain } = parseRouteRef(record.reach.routeRef);
  const controlIdentity = `${record.control.id} ${record.control.label}`;
  const isPath = /-path-|\bPATH\b/u.test(controlIdentity);
  if (isPath) {
    return chain === "solana" ? "issuer-signature-paxos-path-solana" : "issuer-signature-paxos-path-evm";
  }
  if (/layerzero|oft/iu.test(controlIdentity)) {
    return chain === "solana" ? "issuer-signature-layerzero-solana" : "issuer-signature-layerzero-evm";
  }
  return null;
}

export function classifyOutsiderReachVerifier(record: DiscoveredReachRecord): OutsiderReachVerifierFamily | null {
  switch (record.reach.kind) {
    case "escrow":
      return classifyEscrowFamily(record);
    case "mint-limit":
      return classifyMintLimitFamily(record);
    case "issuer-signature":
      return classifyIssuerSignatureFamily(record);
  }
}

function resolvePairedSkyL1BridgeControl(record: DiscoveredReachRecord): {
  readonly controlId: string;
  readonly address: Address;
} | null {
  if (!/^susds-[a-z0-9]+-l1-escrow$/u.test(record.control.id)) return null;
  const { chain } = parseRouteRef(record.reach.routeRef);
  const normalizedTargetRefs = new Set(record.control.routeRefs.map(normalizeDeploymentId));
  const prefix = record.control.id.replace(/-l1-escrow$/u, "");
  for (const sibling of record.allControls) {
    if (sibling.id === record.control.id) continue;
    if (sibling.controllerChain !== chain) continue;
    if (!sibling.controllerAddress || !/^0x[0-9a-fA-F]{40}$/u.test(sibling.controllerAddress)) continue;
    if (!sibling.id.startsWith(`${prefix}-l1-token-`)) continue;
    const siblingRefs = new Set(sibling.routeRefs.map(normalizeDeploymentId));
    const sharesAll = [...normalizedTargetRefs].every((ref) => siblingRefs.has(ref));
    if (sharesAll) {
      return {
        controlId: sibling.id,
        address: sibling.controllerAddress.toLowerCase() as Address,
      };
    }
  }
  return null;
}

export function discoverOutsiderReachRecords(
  riskReviewDir: string = RISK_REVIEW_DIR,
  nowMs: number = Date.now(),
): DiscoveredReachRecord[] {
  const files = readdirSync(riskReviewDir).filter((file) => file.endsWith(".json")).sort();
  const discovered: DiscoveredReachRecord[] = [];
  for (const file of files) {
    const filePath = resolve(riskReviewDir, file);
    const assetId = file.replace(/\.json$/u, "");
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as {
      bridgeRouteRisk?: { controls?: BridgeRouteControl[] };
    };
    const controls = raw.bridgeRouteRisk?.controls ?? [];
    for (let controlIndex = 0; controlIndex < controls.length; controlIndex += 1) {
      const control = controls[controlIndex]!;
      const reaches = control.outsiderReach ?? [];
      for (let reachIndex = 0; reachIndex < reaches.length; reachIndex += 1) {
        const reach = reaches[reachIndex]!;
        const { expiresAtIso, daysUntilExpiry } = computeExpiryMetrics(reach.observedAt, nowMs);
        discovered.push({
          assetId,
          filePath,
          controlIndex,
          reachIndex,
          control,
          allControls: controls,
          reach,
          expiresAtIso,
          daysUntilExpiry,
        });
      }
    }
  }
  return discovered;
}

// ---------------------------------------------------------------------------
// Solana Base58 & Ed25519 PDA Derivation (pure Node.js, zero external deps)
// ---------------------------------------------------------------------------

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_MAP = new Map([...B58_ALPHABET].map((ch, idx) => [ch, BigInt(idx)]));
const ED25519_P = (1n << 255n) - 19n;
const ED25519_D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;

export function base58Decode(value: string): Buffer {
  let acc = 0n;
  for (const ch of value) {
    const digit = B58_MAP.get(ch);
    if (digit === undefined) throw new Error(`Invalid base58 character: ${ch}`);
    acc = acc * 58n + digit;
  }
  const hex = acc === 0n ? "" : acc.toString(16);
  const bytes = Buffer.from(hex.length % 2 === 1 ? `0${hex}` : hex, "hex");
  let leadingZeros = 0;
  for (const ch of value) {
    if (ch === "1") leadingZeros += 1;
    else break;
  }
  return Buffer.concat([Buffer.alloc(leadingZeros), bytes]);
}

export function base58Encode(bytes: Uint8Array): string {
  let acc = BigInt(`0x${Buffer.from(bytes).toString("hex") || "00"}`);
  let out = "";
  while (acc > 0n) {
    out = `${B58_ALPHABET[Number(acc % 58n)]}${out}`;
    acc /= 58n;
  }
  for (const byte of bytes) {
    if (byte === 0) out = `1${out}`;
    else break;
  }
  return out;
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let current = ((base % mod) + mod) % mod;
  let remaining = exp;
  while (remaining > 0n) {
    if (remaining & 1n) result = (result * current) % mod;
    current = (current * current) % mod;
    remaining >>= 1n;
  }
  return result;
}

function isOnEd25519Curve(bytes: Buffer): boolean {
  if (bytes.length !== 32) return false;
  const copy = Buffer.from(bytes);
  copy[31] = (copy[31] ?? 0) & 0x7f;
  let y = 0n;
  for (let i = 31; i >= 0; i -= 1) {
    y = (y << 8n) | BigInt(copy[i]!);
  }
  if (y >= ED25519_P) return false;
  const y2 = (y * y) % ED25519_P;
  const u = (y2 - 1n + ED25519_P) % ED25519_P;
  const v = ((ED25519_D * y2) % ED25519_P + 1n) % ED25519_P;
  const vInv = modPow(v, ED25519_P - 2n, ED25519_P);
  const x2 = (u * vInv) % ED25519_P;
  if (x2 === 0n) return true;
  return modPow(x2, (ED25519_P - 1n) / 2n, ED25519_P) === 1n;
}

export function findSolanaPda(seeds: readonly Buffer[], programId: string): string {
  const progBuf = base58Decode(programId);
  const marker = Buffer.from("ProgramDerivedAddress");
  for (let bump = 255; bump >= 0; bump -= 1) {
    const hash = createHash("sha256");
    for (const seed of seeds) hash.update(seed);
    hash.update(Buffer.from([bump]));
    hash.update(progBuf);
    hash.update(marker);
    const candidate = hash.digest();
    if (!isOnEd25519Curve(candidate)) return base58Encode(candidate);
  }
  throw new Error(`Unable to derive Solana PDA for program ${programId}`);
}

const SOLANA_LZ_RECEIVE_ULN_302_MESSAGE_LIB = findSolanaPda(
  [Buffer.from("MessageLib")],
  SOLANA_LZ_RECEIVE_ULN_302,
);

export function decodeSolanaUlnReceiveConfig(raw: Buffer): {
  confirmations: bigint;
  requiredDvnCount: number;
  optionalDvnCount: number;
  optionalDvnThreshold: number;
  requiredDvns: string[];
  optionalDvns: string[];
} {
  // Anchor layout: 8-byte discriminator + 1-byte bump + u64 confirmations + 3*u8 + vec<Pubkey> + vec<Pubkey>
  if (raw.length < 28) throw new Error(`ReceiveConfig account too short (${raw.length} bytes)`);
  let offset = 9;
  const confirmations = raw.readBigUInt64LE(offset);
  offset += 8;
  const requiredDvnCount = raw[offset++]!;
  const optionalDvnCount = raw[offset++]!;
  const optionalDvnThreshold = raw[offset++]!;
  const reqLen = raw.readUInt32LE(offset);
  offset += 4;
  if (offset + reqLen * 32 + 4 > raw.length) {
    throw new Error(`ReceiveConfig requiredDVNs length ${reqLen} exceeds buffer (${raw.length} bytes)`);
  }
  const requiredDvns: string[] = [];
  for (let i = 0; i < reqLen; i += 1) {
    requiredDvns.push(base58Encode(raw.subarray(offset, offset + 32)));
    offset += 32;
  }
  const optLen = raw.readUInt32LE(offset);
  offset += 4;
  if (offset + optLen * 32 > raw.length) {
    throw new Error(`ReceiveConfig optionalDVNs length ${optLen} exceeds buffer (${raw.length} bytes)`);
  }
  const optionalDvns: string[] = [];
  for (let i = 0; i < optLen; i += 1) {
    optionalDvns.push(base58Encode(raw.subarray(offset, offset + 32)));
    offset += 32;
  }
  return {
    confirmations,
    requiredDvnCount,
    optionalDvnCount,
    optionalDvnThreshold,
    requiredDvns,
    optionalDvns,
  };
}

interface SolanaReceiveLibraryConfig {
  readonly messageLib: string;
  readonly timeout: { readonly messageLib: string; readonly expirySlot: bigint } | null;
}

export function decodeSolanaReceiveLibraryConfig(raw: Buffer): SolanaReceiveLibraryConfig {
  // Anchor layout: 8-byte discriminator + 32-byte message_lib Pubkey + 1-byte Option<ReceiveLibraryTimeout> tag
  // + (when set) 32-byte timeout message_lib Pubkey + u64 expiry slot
  if (raw.length < 41) {
    throw new Error(`ReceiveLibraryConfig account too short (${raw.length} bytes)`);
  }
  const messageLib = base58Encode(raw.subarray(8, 40));
  const timeoutTag = raw[40]!;
  if (timeoutTag !== 0 && timeoutTag !== 1) {
    throw new Error(`ReceiveLibraryConfig invalid Option tag ${timeoutTag}`);
  }
  if (timeoutTag === 0) return { messageLib, timeout: null };
  if (raw.length < 81) {
    throw new Error(`ReceiveLibraryConfig timeout truncated (${raw.length} bytes)`);
  }
  return {
    messageLib,
    timeout: { messageLib: base58Encode(raw.subarray(41, 73)), expirySlot: raw.readBigUInt64LE(73) },
  };
}

/**
 * Resolves the library Endpoint V2 accepts for one peer, and why a second one
 * may also be accepted. The default config's timeout applies whenever the OApp
 * inherits the default library. A live grace-period library is harmless only
 * when it is ULN302 itself, whose ReceiveConfig the caller checks.
 */
export function resolveSolanaReceiveLibrary(
  customRaw: Buffer | null,
  defaultRaw: Buffer | null,
  floorSlot: number,
): { readonly library: string | null; readonly review: string | null } {
  try {
    const custom = customRaw ? decodeSolanaReceiveLibraryConfig(customRaw) : null;
    const inherits = !custom || custom.messageLib === SOLANA_SYSTEM_PROGRAM;
    const fallback = inherits && defaultRaw ? decodeSolanaReceiveLibraryConfig(defaultRaw) : null;
    const library = inherits ? fallback?.messageLib ?? null : custom.messageLib;
    for (const timeout of [custom?.timeout, fallback?.timeout]) {
      if (timeout && timeout.expirySlot > BigInt(floorSlot) && timeout.messageLib !== SOLANA_LZ_RECEIVE_ULN_302_MESSAGE_LIB) {
        return { library, review: `receive-library timeout still accepts ${timeout.messageLib} until slot ${timeout.expirySlot}` };
      }
    }
    return { library, review: null };
  } catch (error) {
    return { library: null, review: `unreadable receive-library config (${error instanceof Error ? error.message : String(error)})` };
  }
}

export function decodeSolanaOftStoreTokenMint(raw: Buffer): string {
  // Anchor layout: 8-byte discriminator + 1-byte oft_type + 8-byte ld2sd_rate + 32-byte token_mint Pubkey
  if (raw.length < 49) {
    throw new Error(`Solana OFTStore account too short (${raw.length} bytes)`);
  }
  return base58Encode(raw.subarray(17, 49));
}

// ---------------------------------------------------------------------------
// Credential Loading, Secret Redaction & Multi-Provider Pinned RPC Transport
// ---------------------------------------------------------------------------

const SECRET_ENV_NAME_RE = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|AUTH)(?:$|_)/iu;
const SECRET_QUERY_PARAM_RE = /(?:key|token|secret|auth|pass|sig|api)/iu;

function loadLocalEnv(): Record<string, string> {
  const candidates = [resolve(".env.local")];
  try {
    const commonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (commonDir) {
      const mainRootEnv = resolve(dirname(resolve(commonDir)), ".env.local");
      if (!candidates.includes(mainRootEnv)) candidates.push(mainRootEnv);
    }
  } catch {
    // Non-git context; stick to cwd .env.local.
  }
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const parsed = parseEnv(readFileSync(path, "utf8"));
    const merged: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") merged[key] = value;
    }
    return merged;
  }
  return {};
}

export function collectSensitiveValues(
  envSources: readonly Readonly<Record<string, string | undefined>>[],
  endpoints: readonly ProviderEndpoint[] = [],
): string[] {
  const secrets = new Set<string>();
  for (const env of envSources) {
    for (const [key, value] of Object.entries(env)) {
      if (!value) continue;
      const trimmed = value.trim();
      if (SECRET_ENV_NAME_RE.test(key)) {
        if (trimmed.length >= 6) secrets.add(trimmed);
      } else if (/^RPC_URL_/iu.test(key)) {
        try {
          const parsed = new URL(trimmed);
          if (parsed.username.length >= 3) secrets.add(parsed.username);
          if (parsed.password.length >= 3) secrets.add(parsed.password);
          for (const [paramKey, paramValue] of parsed.searchParams.entries()) {
            if (SECRET_QUERY_PARAM_RE.test(paramKey) && paramValue.length >= 6) secrets.add(paramValue);
          }
        } catch {
          // Not a valid URL.
        }
      }
    }
  }
  for (const ep of endpoints) {
    for (const headerVal of Object.values(ep.headers)) {
      const trimmed = headerVal.trim();
      if (trimmed.length >= 4) secrets.add(trimmed);
    }
    try {
      const parsed = new URL(ep.url);
      if (parsed.username.length >= 3) secrets.add(parsed.username);
      if (parsed.password.length >= 3) secrets.add(parsed.password);
      for (const [paramKey, paramValue] of parsed.searchParams.entries()) {
        if (SECRET_QUERY_PARAM_RE.test(paramKey) && paramValue.length >= 6) secrets.add(paramValue);
      }
    } catch {
      // ignore invalid URL
    }
  }
  return [...secrets].sort((a, b) => b.length - a.length);
}

export function redactSecrets(
  text: string,
  secrets: readonly string[],
  endpoints: readonly ProviderEndpoint[] = [],
): string {
  let clean = text;
  for (const ep of endpoints) {
    try {
      const parsed = new URL(ep.url);
      const safeOrigin = `${parsed.protocol}//${parsed.host}`;
      clean = clean.replaceAll(ep.url, safeOrigin);
      clean = clean.replaceAll(parsed.href, safeOrigin);
    } catch {
      // ignore invalid URL
    }
  }
  // Scrub any URL userinfo (https://user:pass@host) even from unexpected URLs.
  clean = clean.replace(/(https?:\/\/)[^/\s@]+@/giu, "$1[REDACTED]@");
  for (const secret of secrets) {
    if (secret.length > 0 && clean.includes(secret)) {
      clean = clean.replaceAll(secret, "[REDACTED]");
    }
  }
  return clean;
}

async function resolveChainProviders(
  chain: string,
  localEnv: Readonly<Record<string, string>>,
): Promise<ProviderEndpoint[]> {
  const getKey = (name: string): string | undefined => {
    const value = process.env[name]?.trim() || localEnv[name]?.trim();
    return value || undefined;
  };
  const endpoints: ProviderEndpoint[] = [];
  const envOverride = getKey(`RPC_URL_${chain.toUpperCase().replaceAll("-", "_")}`);
  if (envOverride && /^https?:\/\//u.test(envOverride)) {
    endpoints.push({ label: `env:${new URL(envOverride).hostname}`, url: envOverride, headers: {} });
  }

  for (const provider of ["dwellir", "alchemy", "drpc", "public"] as const) {
    const resolved = await resolvePinnedProvider(chain, provider);
    if (!resolved) continue;
    if (chain !== "solana" && resolved.protocol !== "evm") continue;
    if (chain === "solana" && resolved.protocol !== "solana-jsonrpc") continue;

    let url = resolved.endpoint;
    const headers: Record<string, string> = {};
    if (resolved.credential) {
      const secret = getKey(resolved.credential);
      if (!secret) continue;
      if (provider === "alchemy") {
        url = `${resolved.endpoint}${secret}`;
      } else if (provider === "dwellir") {
        url = `${resolved.endpoint.replace(/\/+$/u, "")}/${secret}`;
      } else if (provider === "drpc") {
        headers["Drpc-Key"] = secret;
      }
    }
    endpoints.push({
      label: `${provider}:${new URL(url).hostname}`,
      url,
      headers,
    });
  }

  if (chain === "solana") {
    endpoints.push({ label: "public:api.mainnet-beta.solana.com", url: SOLANA_PUBLIC_RPC, headers: {} });
  }
  return endpoints;
}

function validatePinFreshness(pin: ChainBlockPin, nowMs: number): void {
  const pinMs = Date.parse(pin.timestamp);
  if (!Number.isFinite(pinMs)) {
    throw new Error(`Invalid pin timestamp "${pin.timestamp}" for ${pin.chain}`);
  }
  const ageSec = (nowMs - pinMs) / 1000;
  if (ageSec > MAX_PIN_AGE_SEC) {
    throw new Error(
      `Stale ${pin.blockTag} pin for ${pin.chain}: block ${pin.blockNumber} timestamp ${pin.timestamp} is ${Math.round(ageSec)}s old (max ${MAX_PIN_AGE_SEC}s)`,
    );
  }
  if (-ageSec > MAX_PIN_FUTURE_SKEW_SEC) {
    throw new Error(
      `Future-skewed ${pin.blockTag} pin for ${pin.chain}: block ${pin.blockNumber} timestamp ${pin.timestamp} exceeds ${MAX_PIN_FUTURE_SKEW_SEC}s skew`,
    );
  }
}

async function postJsonRpc(
  endpoint: ProviderEndpoint,
  payload: unknown,
  secrets: readonly string[],
  timeoutMs = 20_000,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(endpoint.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...endpoint.headers },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    throw new Error(redactSecrets(rawMsg, secrets, [endpoint]));
  }
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${endpoint.label}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`Malformed JSON-RPC response from ${endpoint.label}`);
  }
  return parsed;
}

class EvmPinnedChainClient {
  readonly chain: string;
  readonly endpoints: readonly ProviderEndpoint[];
  readonly secrets: readonly string[];
  readonly nowMs: number;
  pin: ChainBlockPin | null = null;
  private reqId = 0;

  constructor(
    chain: string,
    endpoints: readonly ProviderEndpoint[],
    secrets: readonly string[],
    nowMs: number,
  ) {
    this.chain = chain;
    this.endpoints = endpoints;
    this.secrets = secrets;
    this.nowMs = nowMs;
  }

  async initializePin(): Promise<ChainBlockPin> {
    if (this.pin) return this.pin;
    if (this.endpoints.length === 0) {
      throw new Error(`No RPC providers configured for chain ${this.chain}`);
    }
    const allowlisted = EVM_NON_FINALIZED_TAG_ALLOWLIST[this.chain];
    const blockTag = allowlisted ? allowlisted.tag : "finalized";
    const errors: string[] = [];

    for (const endpoint of this.endpoints) {
      try {
        const result = await this.singleRpc(endpoint, "eth_getBlockByNumber", [blockTag, false]) as {
          number?: string;
          hash?: string;
          timestamp?: string;
        } | null;
        if (!result?.number || !result?.hash || !result?.timestamp) {
          errors.push(`${endpoint.label}(${blockTag}): null or incomplete block header`);
          continue;
        }
        const blockNumber = Number(BigInt(result.number));
        const timestampSec = Number(BigInt(result.timestamp));
        if (!Number.isSafeInteger(blockNumber) || blockNumber <= 0 || !Number.isFinite(timestampSec) || timestampSec <= 0) {
          errors.push(`${endpoint.label}(${blockTag}): invalid block number or timestamp`);
          continue;
        }
        const candidate: ChainBlockPin = {
          chain: this.chain,
          protocol: "evm",
          blockNumber,
          blockHash: result.hash.toLowerCase(),
          timestamp: new Date(timestampSec * 1000).toISOString(),
          blockTag,
          provider: endpoint.label,
        };
        validatePinFreshness(candidate, this.nowMs);
        this.pin = candidate;
        return this.pin;
      } catch (error) {
        errors.push(`${endpoint.label}(${blockTag}): ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    throw new Error(
      `Failed to pin ${blockTag} block for ${this.chain}: ${redactSecrets(errors.slice(0, 4).join("; "), this.secrets, this.endpoints)}`,
    );
  }

  private async singleRpc(endpoint: ProviderEndpoint, method: string, params: unknown[]): Promise<unknown> {
    const id = ++this.reqId;
    const raw = await postJsonRpc(endpoint, { jsonrpc: "2.0", id, method, params }, this.secrets) as {
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    if (raw.error) {
      throw new Error(
        redactSecrets(`RPC error ${raw.error.code ?? "?"}: ${raw.error.message ?? "unknown"}`, this.secrets, [endpoint]),
      );
    }
    if (!Object.hasOwn(raw, "result")) {
      throw new Error(`RPC response missing result for ${method}`);
    }
    return raw.result;
  }

  async rpc(method: string, params: unknown[]): Promise<unknown> {
    const errors: string[] = [];
    for (const endpoint of this.endpoints) {
      try {
        return await this.singleRpc(endpoint, method, params);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/execution reverted|revert|VM Exception/iu.test(message)) {
          throw new Error(redactSecrets(message, this.secrets, this.endpoints));
        }
        errors.push(`${endpoint.label}: ${message}`);
      }
    }
    throw new Error(
      `All RPC providers failed for ${this.chain} ${method}: ${redactSecrets(errors.slice(0, 3).join("; "), this.secrets, this.endpoints)}`,
    );
  }

  async getCode(address: Address): Promise<Hex> {
    const pin = await this.initializePin();
    const blockHex = `0x${pin.blockNumber.toString(16)}`;
    const result = await this.rpc("eth_getCode", [address, blockHex]);
    if (typeof result !== "string" || !result.startsWith("0x")) {
      throw new Error(`Invalid eth_getCode response for ${address}`);
    }
    return result as Hex;
  }

  async callContract<T = unknown>(
    address: Address,
    abi: Abi,
    functionName: string,
    args: readonly unknown[] = [],
  ): Promise<T> {
    const pin = await this.initializePin();
    const blockHex = `0x${pin.blockNumber.toString(16)}`;
    const data = encodeFunctionData({ abi, functionName, args });
    const raw = await this.rpc("eth_call", [{ to: address, data }, blockHex]);
    if (typeof raw !== "string" || !raw.startsWith("0x") || raw === "0x") {
      throw new Error(`Empty eth_call return for ${functionName} on ${this.chain}:${address}`);
    }
    return decodeFunctionResult({ abi, functionName, data: raw as Hex }) as T;
  }

  /**
   * Fail-closed batched eth_call: NEVER swallows reverts, null, or empty ("0x")
   * return data. Every call in the batch must return non-empty hex bytes.
   */
  async batchEthCalls(calls: readonly { to: Address; data: Hex }[]): Promise<Hex[]> {
    const pin = await this.initializePin();
    const blockHex = `0x${pin.blockNumber.toString(16)}`;
    const CHUNK = 40;
    const out: Hex[] = [];
    for (let start = 0; start < calls.length; start += CHUNK) {
      const slice = calls.slice(start, start + CHUNK);
      const batchResult = await this.runBatchChunk(slice, blockHex);
      out.push(...batchResult);
    }
    return out;
  }

  private async runBatchChunk(
    slice: readonly { to: Address; data: Hex }[],
    blockHex: string,
  ): Promise<Hex[]> {
    const errors: string[] = [];
    for (const endpoint of this.endpoints) {
      try {
        const requests = slice.map((call) => ({
          jsonrpc: "2.0",
          id: ++this.reqId,
          method: "eth_call",
          params: [{ to: call.to, data: call.data }, blockHex],
        }));
        const raw = await postJsonRpc(endpoint, requests, this.secrets, 25_000);
        if (!Array.isArray(raw) || raw.length !== requests.length) {
          throw new Error("Incomplete batch response");
        }
        const byId = new Map<number, { result?: unknown; error?: { message?: string } }>();
        for (const item of raw) {
          if (item && typeof item === "object" && typeof item.id === "number") {
            byId.set(item.id, item);
          }
        }
        const results: Hex[] = [];
        for (const req of requests) {
          const entry = byId.get(req.id);
          if (!entry) throw new Error("Missing batch response id");
          if (entry.error) {
            throw new Error(entry.error.message ?? "Batch item RPC error");
          }
          if (typeof entry.result !== "string" || !entry.result.startsWith("0x") || entry.result === "0x") {
            throw new Error(`Empty or non-hex batch eth_call return (id=${req.id})`);
          }
          results.push(entry.result as Hex);
        }
        return results;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Execution revert is authoritative and fails closed immediately.
        if (/execution reverted|revert|VM Exception/iu.test(message)) {
          throw new Error(
            `Batch eth_call reverted on ${this.chain}: ${redactSecrets(message, this.secrets, this.endpoints)}`,
          );
        }
        errors.push(`${endpoint.label}: ${message}`);
      }
    }
    // Fallback to sequential single calls if providers refused JSON-RPC batching.
    const sequential: Hex[] = [];
    for (const call of slice) {
      const res = await this.rpc("eth_call", [{ to: call.to, data: call.data }, blockHex]);
      if (typeof res !== "string" || !res.startsWith("0x") || res === "0x") {
        throw new Error(
          `Empty or non-hex sequential eth_call return on ${this.chain} (prior batch errors: ${redactSecrets(errors.join("; "), this.secrets, this.endpoints)})`,
        );
      }
      sequential.push(res as Hex);
    }
    return sequential;
  }
}

interface SolanaSlotRead {
  readonly slot: number;
  readonly provider: string;
}

class SolanaPinnedChainClient {
  readonly endpoints: readonly ProviderEndpoint[];
  readonly secrets: readonly string[];
  readonly nowMs: number;
  pin: ChainBlockPin | null = null;
  private reqId = 0;

  constructor(
    endpoints: readonly ProviderEndpoint[],
    secrets: readonly string[],
    nowMs: number,
  ) {
    this.endpoints = endpoints;
    this.secrets = secrets;
    this.nowMs = nowMs;
  }

  async initializePin(): Promise<ChainBlockPin> {
    if (this.pin) return this.pin;
    if (this.endpoints.length === 0) {
      throw new Error("No Solana RPC providers configured");
    }
    const errors: string[] = [];
    for (const endpoint of this.endpoints) {
      try {
        const slot = await this.singleRpc<number>(endpoint, "getSlot", [{ commitment: "finalized" }]);
        if (!Number.isSafeInteger(slot) || slot <= 0) {
          errors.push(`${endpoint.label}: invalid finalized slot ${String(slot)}`);
          continue;
        }
        const timestamp = await this.resolveVerifiedBlockTime(slot, endpoint);
        const candidate: ChainBlockPin = {
          chain: "solana",
          protocol: "solana",
          blockNumber: slot,
          blockHash: null,
          timestamp,
          blockTag: "finalized",
          provider: endpoint.label,
        };
        validatePinFreshness(candidate, this.nowMs);
        this.pin = candidate;
        return this.pin;
      } catch (error) {
        errors.push(`${endpoint.label}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    throw new Error(
      `Failed to pin finalized Solana slot with verified getBlockTime: ${redactSecrets(errors.slice(0, 4).join("; "), this.secrets, this.endpoints)}`,
    );
  }

  async resolveVerifiedBlockTime(slot: number, preferredEndpoint?: ProviderEndpoint): Promise<string> {
    const ordered = preferredEndpoint
      ? [preferredEndpoint, ...this.endpoints.filter((ep) => ep !== preferredEndpoint)]
      : this.endpoints;
    const errors: string[] = [];
    for (const endpoint of ordered) {
      try {
        const blockTime = await this.singleRpc<number | null>(endpoint, "getBlockTime", [slot]);
        if (typeof blockTime === "number" && Number.isSafeInteger(blockTime) && blockTime > 0) {
          return new Date(blockTime * 1000).toISOString();
        }
        errors.push(`${endpoint.label}: getBlockTime(${slot}) returned ${String(blockTime)}`);
      } catch (error) {
        errors.push(`${endpoint.label}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    throw new Error(
      `Solana getBlockTime(${slot}) unavailable across all providers (refusing local clock fallback): ${redactSecrets(errors.slice(0, 3).join("; "), this.secrets, this.endpoints)}`,
    );
  }

  private async singleRpc<T = unknown>(endpoint: ProviderEndpoint, method: string, params: unknown[]): Promise<T> {
    const id = ++this.reqId;
    const raw = await postJsonRpc(endpoint, { jsonrpc: "2.0", id, method, params }, this.secrets, 25_000) as {
      result?: T;
      error?: { code?: number; message?: string };
    };
    if (raw.error) {
      throw new Error(
        redactSecrets(`Solana RPC error ${raw.error.code ?? "?"}: ${raw.error.message ?? "unknown"}`, this.secrets, [endpoint]),
      );
    }
    if (!Object.hasOwn(raw, "result")) throw new Error("Missing Solana RPC result");
    return raw.result as T;
  }

  /**
   * Account reads at or above the pinned finalized slot. `minContextSlot` asks
   * the node to refuse older state; the returned context slot is checked too,
   * because a provider may ignore the parameter. All requests of one read come
   * from one provider, and a lagging provider falls through to the next.
   */
  private async readAccounts<V>(
    method: "getAccountInfo" | "getMultipleAccounts",
    targets: readonly (string | readonly string[])[],
    encoding: "base64" | "jsonParsed",
    assertValue: (value: V, target: string | readonly string[]) => void = () => undefined,
  ): Promise<{ reads: SolanaSlotRead[]; values: V[] }> {
    const { blockNumber: minContextSlot } = await this.initializePin();
    const errors: string[] = [];
    for (const endpoint of this.endpoints) {
      try {
        const reads: SolanaSlotRead[] = [];
        const values: V[] = [];
        for (const target of targets) {
          const res = await this.singleRpc<{ context?: { slot?: number }; value: V } | null>(
            endpoint, method, [target, { encoding, commitment: "finalized", minContextSlot }],
          );
          const slot = res?.context?.slot;
          if (!res || !Number.isSafeInteger(slot) || slot! < minContextSlot) {
            throw new Error(`${method} context slot ${String(slot)} is below the finalized floor ${minContextSlot}`);
          }
          assertValue(res.value, target);
          reads.push({ slot: slot!, provider: endpoint.label });
          values.push(res.value);
        }
        return { reads, values };
      } catch (error) {
        errors.push(`${endpoint.label}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    throw new Error(
      `All Solana RPC providers failed for ${method}: ${redactSecrets(errors.join("; "), this.secrets, this.endpoints)}`,
    );
  }

  async getAccountInfo(pubkey: string, encoding: "base64" | "jsonParsed"): Promise<{
    reads: SolanaSlotRead[];
    value: { executable: boolean; owner: string; data: unknown } | null;
  }> {
    const { reads, values } = await this.readAccounts<{ executable: boolean; owner: string; data: unknown } | null>(
      "getAccountInfo", [pubkey], encoding,
    );
    return { reads, value: values[0]! };
  }

  async getMultipleAccountsBase64(pubkeys: readonly string[]): Promise<{
    reads: SolanaSlotRead[];
    accounts: Array<Buffer | null>;
  }> {
    const CHUNK = 90;
    const chunks: string[][] = [];
    for (let start = 0; start < pubkeys.length; start += CHUNK) chunks.push(pubkeys.slice(start, start + CHUNK));
    const { reads, values } = await this.readAccounts<Array<{ data: [string, string] } | null>>(
      "getMultipleAccounts", chunks, "base64",
      (value, chunk) => {
        if (!Array.isArray(value) || value.length !== chunk.length) {
          throw new Error(`Incomplete Solana getMultipleAccounts response (${value?.length ?? 0}/${chunk.length})`);
        }
      },
    );
    return {
      reads,
      accounts: values.flat().map((acc) => (acc?.data?.[0] ? Buffer.from(acc.data[0], "base64") : null)),
    };
  }

  /**
   * Pin that describes what was actually read: the lowest context slot, the
   * highest one, and every provider that answered. Claiming the highest slot
   * would overstate the freshness of the older reads.
   */
  async pinForReads(reads: readonly SolanaSlotRead[]): Promise<ChainBlockPin> {
    const floor = await this.initializePin();
    const slots = reads.map((read) => read.slot);
    const blockNumber = Math.min(...slots);
    const maxContextSlot = Math.max(...slots);
    if (maxContextSlot - blockNumber > MAX_SOLANA_READ_SLOT_SPREAD) {
      throw new Error(`Inconsistent Solana reads: context slots span ${blockNumber}-${maxContextSlot}`);
    }
    const pin: ChainBlockPin = {
      ...floor,
      blockNumber,
      maxContextSlot,
      timestamp: blockNumber === floor.blockNumber ? floor.timestamp : await this.resolveVerifiedBlockTime(blockNumber),
      provider: [...new Set(reads.map((read) => read.provider))].join("+"),
    };
    validatePinFreshness(pin, this.nowMs);
    return pin;
  }
}

// ---------------------------------------------------------------------------
// LayerZero Metadata Catalog (Paxos DVN Addresses, DVN Names + Mainnet V2 EIDs)
// ---------------------------------------------------------------------------

async function fetchLayerZeroMetadata(secrets: readonly string[]): Promise<LayerZeroMetadataCatalog> {
  let response: Response;
  try {
    response = await fetch(LAYERZERO_METADATA_URL, {
      headers: { "User-Agent": "Pharos bridge-outsider-reach verifier (https://pharos.watch)" },
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new Error(redactSecrets(error instanceof Error ? error.message : String(error), secrets));
  }
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`LayerZero metadata returned HTTP ${response.status}`);
  }
  const raw = JSON.parse(text) as Record<string, {
    deployments?: Array<{ version?: number; eid?: string | number; stage?: string }>;
    dvns?: Record<string, { canonicalName?: string }>;
  }>;

  const mainnetEids: Array<{ eid: number; chainKey: string }> = [];
  const seenEids = new Set<number>();
  const paxosDvnByChain: Record<string, string> = {};
  const dvnNamesByChain: Record<string, Record<string, string>> = {};

  for (const [chainKey, chainInfo] of Object.entries(raw)) {
    const isTestnet = /testnet|sepolia|amoy|fuji|holesky|devnet/iu.test(chainKey);
    for (const dep of chainInfo.deployments ?? []) {
      if (dep.version !== 2 || dep.eid === undefined) continue;
      if (dep.stage && dep.stage !== "mainnet") continue;
      const eid = Number(dep.eid);
      if (!Number.isSafeInteger(eid) || eid < 30_000 || eid >= 40_000 || seenEids.has(eid)) continue;
      seenEids.add(eid);
      mainnetEids.push({ eid, chainKey });
    }
    if (!isTestnet && chainInfo.dvns) {
      const chainDvns: Record<string, string> = {};
      for (const [addr, info] of Object.entries(chainInfo.dvns)) {
        const canonical = (info.canonicalName ?? "").trim();
        const key = chainKey === "solana" ? addr : addr.toLowerCase();
        if (canonical) chainDvns[key] = canonical;
        if (/^paxos$/iu.test(canonical)) {
          paxosDvnByChain[chainKey] = key;
        }
      }
      dvnNamesByChain[chainKey] = chainDvns;
    }
  }
  mainnetEids.sort((a, b) => a.eid - b.eid);
  if (mainnetEids.length < 50) {
    throw new Error(`LayerZero metadata returned unexpectedly few mainnet EIDs (${mainnetEids.length})`);
  }
  return { mainnetEids, paxosDvnByChain, dvnNamesByChain };
}

// ---------------------------------------------------------------------------
// Per-Kind On-Chain Verifiers (Fail-Closed)
// ---------------------------------------------------------------------------

export interface VerificationRuntime {
  readonly localEnv: Readonly<Record<string, string>>;
  readonly secrets: string[];
  readonly nowMs: number;
  readonly escrowDriftPct: number;
  readonly mintLimitDriftPct: number;
  readonly endpointsOverride?: Readonly<Record<string, readonly ProviderEndpoint[]>>;
  readonly evmClients: Map<string, Promise<EvmPinnedChainClient>>;
  solanaClientPromise: Promise<SolanaPinnedChainClient> | null;
  lzMetadataPromise: Promise<LayerZeroMetadataCatalog> | null;
  readonly lzEvmMemo: Map<string, Promise<LzVerificationOutcome>>;
  readonly lzSolanaMemo: Map<string, Promise<LzVerificationOutcome>>;
  readonly pathEvmMemo: Map<string, Promise<PathEvmBaseOutcome>>;
  readonly pathSolanaMemo: Map<string, Promise<PathSolanaOutcome>>;
}

export function createVerificationRuntime(opts: {
  readonly localEnv?: Readonly<Record<string, string>>;
  readonly nowMs?: number;
  readonly escrowDriftPct?: number;
  readonly mintLimitDriftPct?: number;
  readonly endpointsOverride?: Readonly<Record<string, readonly ProviderEndpoint[]>>;
  readonly lzMetadata?: LayerZeroMetadataCatalog;
} = {}): VerificationRuntime {
  const localEnv = opts.localEnv ?? {};
  const overrideEndpoints = opts.endpointsOverride ? Object.values(opts.endpointsOverride).flat() : [];
  const secrets = collectSensitiveValues([process.env, localEnv], overrideEndpoints);
  return {
    localEnv,
    secrets,
    nowMs: opts.nowMs ?? Date.now(),
    escrowDriftPct: opts.escrowDriftPct ?? 25,
    mintLimitDriftPct: opts.mintLimitDriftPct ?? 1,
    endpointsOverride: opts.endpointsOverride,
    evmClients: new Map(),
    solanaClientPromise: null,
    lzMetadataPromise: opts.lzMetadata ? Promise.resolve(opts.lzMetadata) : null,
    lzEvmMemo: new Map(),
    lzSolanaMemo: new Map(),
    pathEvmMemo: new Map(),
    pathSolanaMemo: new Map(),
  };
}

function registerEndpointSecrets(rt: VerificationRuntime, endpoints: readonly ProviderEndpoint[]): void {
  const extra = collectSensitiveValues([], endpoints);
  const existing = new Set(rt.secrets);
  let changed = false;
  for (const val of extra) {
    if (!existing.has(val)) {
      rt.secrets.push(val);
      changed = true;
    }
  }
  if (changed) rt.secrets.sort((a, b) => b.length - a.length);
}

interface LzPeerVerificationDetail {
  readonly eid: number;
  readonly chainKey: string;
  readonly requiredDvns: readonly string[];
  readonly requiredDvnNames: readonly string[];
  readonly receiveLibrary: string;
}

interface LzVerificationOutcome {
  readonly pin: ChainBlockPin;
  readonly tokenAddress: string;
  readonly endpointOrProgram: string;
  readonly scannedMainnetEids: number;
  readonly activePeers: readonly LzPeerVerificationDetail[];
  readonly verifiedPaxosDvn: string;
  readonly failedPeers: readonly string[];
  /** Peers whose receive-library timeout is unreadable or admits an unproven library. */
  readonly reviewPeers: readonly string[];
}

interface PathEvmBaseOutcome {
  readonly pin: ChainBlockPin;
  readonly defaultAdmin: Address;
  readonly witnessRole: Hex;
  readonly attestorRole: Hex;
  readonly witnessAdmin: Hex;
  readonly attestorAdmin: Hex;
  readonly defaultAdminRole: Hex;
  readonly bridgeManagerRole: Hex | null;
  readonly bridgeManagerAdmin: Hex | null;
}

interface PathSolanaOutcome {
  readonly pin: ChainBlockPin;
  readonly executable: boolean;
  readonly owner: string;
  readonly programData: string | null;
  readonly upgradeAuthority: string | null;
}

function getEvmClient(rt: VerificationRuntime, chain: string): Promise<EvmPinnedChainClient> {
  let cached = rt.evmClients.get(chain);
  if (!cached) {
    cached = (async () => {
      const endpoints = rt.endpointsOverride?.[chain]
        ? [...rt.endpointsOverride[chain]!]
        : await resolveChainProviders(chain, rt.localEnv);
      registerEndpointSecrets(rt, endpoints);
      const client = new EvmPinnedChainClient(chain, endpoints, rt.secrets, rt.nowMs);
      await client.initializePin();
      return client;
    })();
    rt.evmClients.set(chain, cached);
  }
  return cached;
}

function getSolanaClient(rt: VerificationRuntime): Promise<SolanaPinnedChainClient> {
  if (!rt.solanaClientPromise) {
    rt.solanaClientPromise = (async () => {
      const endpoints = rt.endpointsOverride?.solana
        ? [...rt.endpointsOverride.solana]
        : await resolveChainProviders("solana", rt.localEnv);
      registerEndpointSecrets(rt, endpoints);
      const client = new SolanaPinnedChainClient(endpoints, rt.secrets, rt.nowMs);
      await client.initializePin();
      return client;
    })();
  }
  return rt.solanaClientPromise;
}

function getLzMetadata(rt: VerificationRuntime): Promise<LayerZeroMetadataCatalog> {
  if (!rt.lzMetadataPromise) {
    rt.lzMetadataPromise = fetchLayerZeroMetadata(rt.secrets);
  }
  return rt.lzMetadataPromise;
}

function checkPinMonotonicity(record: DiscoveredReachRecord, pin: ChainBlockPin): string | null {
  if (pin.blockNumber < record.reach.observedBlock) {
    return `Pinned ${pin.chain} block ${pin.blockNumber} is older than stored observedBlock ${record.reach.observedBlock}`;
  }
  const observedAt = pin.timestamp.slice(0, 10);
  if (observedAt < record.reach.observedAt) {
    return `Pinned ${pin.chain} date ${observedAt} predates stored observedAt ${record.reach.observedAt}`;
  }
  return null;
}

function pinHeaderText(pin: ChainBlockPin): string {
  return pin.protocol === "solana"
    ? `Automated finalized-slot read via ${pin.provider} at solana slot ${pin.blockNumber}${
        pin.maxContextSlot && pin.maxContextSlot !== pin.blockNumber ? ` (account context slots through ${pin.maxContextSlot})` : ""
      }`
    : `Automated ${pin.blockTag}-block read via ${pin.provider} at ${pin.chain} block ${pin.blockNumber} (${pin.blockHash})`;
}

async function verifyEscrowRecord(
  record: DiscoveredReachRecord,
  rt: VerificationRuntime,
): Promise<VerificationResult> {
  const reach = record.reach;
  if (reach.kind !== "escrow") throw new Error("Expected escrow record");
  const { chain, address: tokenAddress } = parseRouteRef(reach.routeRef);
  const family = classifyEscrowFamily(record);
  const escrowAddress = extractEvmAddressFromSources(reach.sources)
    ?? (record.control.controllerChain === chain && record.control.controllerAddress?.startsWith("0x")
      ? record.control.controllerAddress.toLowerCase() as Address
      : null);

  if (!family) {
    return makeFailure(record, "escrow-unsupported", chain, escrowAddress, null, "unsupported-target",
      `No typed escrow verifier family matches control "${record.control.id}"`, {}, rt.secrets);
  }
  if (!escrowAddress) {
    return makeFailure(record, family, chain, null, null, "unsupported-target",
      "Could not resolve EVM escrow address from sources or controllerAddress", {}, rt.secrets);
  }
  if (record.control.capabilities.includes("bridge-mint")) {
    return makeFailure(record, family, chain, escrowAddress, null, "invariant-violation",
      "Escrow record attached to a control with bridge-mint capability", {}, rt.secrets);
  }
  const historicalHold = detectUnverifiedHistoricalClaims(reach.evidence);
  if (historicalHold) {
    return makeFailure(record, family, chain, escrowAddress, null, "needs-manual-review",
      historicalHold, {}, rt.secrets);
  }

  let client: EvmPinnedChainClient;
  let pin: ChainBlockPin;
  try {
    client = await getEvmClient(rt, chain);
    pin = await client.initializePin();
  } catch (error) {
    return makeFailure(record, family, chain, escrowAddress, null, "rpc-error",
      error instanceof Error ? error.message : String(error), {}, rt.secrets);
  }

  const monoErr = checkPinMonotonicity(record, pin);
  if (monoErr) {
    return makeFailure(record, family, chain, escrowAddress, pin, "rpc-error", monoErr, {}, rt.secrets);
  }

  try {
    const code = await client.getCode(escrowAddress);
    if (code === "0x") {
      return makeFailure(record, family, chain, escrowAddress, pin, "invariant-violation",
        `Escrow address ${escrowAddress} has empty bytecode at block ${pin.blockNumber}`, {}, rt.secrets);
    }

    const checkNotes: Record<string, unknown> = { escrowAddress, tokenAddress, family };
    let invariantSummary = "";

    switch (family) {
      case "escrow-oft-adapter": {
        const [approvalRequired, oftToken] = await Promise.all([
          client.callContract<boolean>(escrowAddress, LZ_OFT_ADAPTER_ABI, "approvalRequired"),
          client.callContract<Address>(escrowAddress, LZ_OFT_ADAPTER_ABI, "token"),
        ]);
        checkNotes.approvalRequired = approvalRequired;
        checkNotes.oftToken = oftToken.toLowerCase();
        if (!approvalRequired) {
          return makeFailure(record, family, chain, escrowAddress, pin, "invariant-violation",
            `LayerZero adapter ${escrowAddress} returned approvalRequired() = false (may mint/burn instead of lock/release)`,
            checkNotes, rt.secrets);
        }
        if (oftToken.toLowerCase() !== tokenAddress.toLowerCase()) {
          return makeFailure(record, family, chain, escrowAddress, pin, "invariant-violation",
            `LayerZero adapter token() ${oftToken} does not match routeRef ${tokenAddress}`,
            checkNotes, rt.secrets);
        }
        invariantSummary = `LayerZero adapter ${escrowAddress} returned approvalRequired() = true and token() = ${tokenAddress}`;
        break;
      }
      case "escrow-wormhole-ntt": {
        const [mode, nttToken] = await Promise.all([
          client.callContract<number>(escrowAddress, NTT_MANAGER_ABI, "mode"),
          client.callContract<Address>(escrowAddress, NTT_MANAGER_ABI, "token"),
        ]);
        checkNotes.nttMode = Number(mode);
        checkNotes.nttToken = nttToken.toLowerCase();
        if (Number(mode) !== 0) {
          return makeFailure(record, family, chain, escrowAddress, pin, "invariant-violation",
            `Wormhole NTT manager ${escrowAddress} mode() = ${mode}, expected 0 (LOCKING)`,
            checkNotes, rt.secrets);
        }
        if (nttToken.toLowerCase() !== tokenAddress.toLowerCase()) {
          return makeFailure(record, family, chain, escrowAddress, pin, "invariant-violation",
            `Wormhole NTT token() ${nttToken} does not match routeRef ${tokenAddress}`,
            checkNotes, rt.secrets);
        }
        invariantSummary = `Wormhole NTT manager ${escrowAddress} returned mode() = 0 (LOCKING) and token() = ${tokenAddress}`;
        break;
      }
      case "escrow-ccip-lock-release": {
        const [typeAndVersion, poolToken] = await Promise.all([
          client.callContract<string>(escrowAddress, CCIP_POOL_ABI, "typeAndVersion"),
          client.callContract<Address>(escrowAddress, CCIP_POOL_ABI, "getToken"),
        ]);
        checkNotes.ccipTypeAndVersion = typeAndVersion;
        checkNotes.ccipToken = poolToken.toLowerCase();
        if (!/LockRelease/iu.test(typeAndVersion)) {
          return makeFailure(record, family, chain, escrowAddress, pin, "invariant-violation",
            `CCIP pool ${escrowAddress} typeAndVersion() = "${typeAndVersion}", expected LockRelease`,
            checkNotes, rt.secrets);
        }
        if (poolToken.toLowerCase() !== tokenAddress.toLowerCase()) {
          return makeFailure(record, family, chain, escrowAddress, pin, "invariant-violation",
            `CCIP pool getToken() ${poolToken} does not match routeRef ${tokenAddress}`,
            checkNotes, rt.secrets);
        }
        invariantSummary = `CCIP pool ${escrowAddress} returned typeAndVersion() = "${typeAndVersion}" and getToken() = ${tokenAddress}`;
        break;
      }
      case "escrow-ccip-lockbox": {
        const [typeAndVersion, lockboxToken] = await Promise.all([
          client.callContract<string>(escrowAddress, CCIP_POOL_ABI, "typeAndVersion"),
          client.callContract<Address>(escrowAddress, CCIP_POOL_ABI, "getToken"),
        ]);
        checkNotes.ccipTypeAndVersion = typeAndVersion;
        checkNotes.ccipToken = lockboxToken.toLowerCase();
        if (!/^ERC20LockBox\b/iu.test(typeAndVersion)) {
          return makeFailure(record, family, chain, escrowAddress, pin, "invariant-violation",
            `CCIP lockbox ${escrowAddress} typeAndVersion() = "${typeAndVersion}", expected ERC20LockBox`,
            checkNotes, rt.secrets);
        }
        if (lockboxToken.toLowerCase() !== tokenAddress.toLowerCase()) {
          return makeFailure(record, family, chain, escrowAddress, pin, "invariant-violation",
            `CCIP lockbox getToken() ${lockboxToken} does not match routeRef ${tokenAddress}`,
            checkNotes, rt.secrets);
        }
        invariantSummary = `CCIP lockbox ${escrowAddress} returned typeAndVersion() = "${typeAndVersion}" and getToken() = ${tokenAddress}`;
        break;
      }
      case "escrow-sky-l1": {
        const pairedBridge = resolvePairedSkyL1BridgeControl(record);
        if (!pairedBridge) {
          return makeFailure(record, family, chain, escrowAddress, pin, "unsupported-target",
            `Sky L1 escrow ${escrowAddress} has no paired L1 token bridge/gateway control`,
            checkNotes, rt.secrets);
        }
        const bridgeCode = await client.getCode(pairedBridge.address);
        if (bridgeCode === "0x") {
          return makeFailure(record, family, chain, escrowAddress, pin, "invariant-violation",
            `Paired Sky L1 bridge ${pairedBridge.address} has empty bytecode at block ${pin.blockNumber}`,
            checkNotes, rt.secrets);
        }
        const [bridgeEscrow, escrowWard, bridgeWard, escrowAllowance] = await Promise.all([
          client.callContract<Address>(pairedBridge.address, SKY_L1_BRIDGE_ABI, "escrow"),
          client.callContract<bigint>(tokenAddress as Address, ERC20_ABI, "wards", [escrowAddress]),
          client.callContract<bigint>(tokenAddress as Address, ERC20_ABI, "wards", [pairedBridge.address]),
          client.callContract<bigint>(tokenAddress as Address, ERC20_ABI, "allowance", [escrowAddress, pairedBridge.address]),
        ]);
        checkNotes.pairedBridgeControlId = pairedBridge.controlId;
        checkNotes.pairedBridgeAddress = pairedBridge.address;
        checkNotes.bridgeEscrow = bridgeEscrow.toLowerCase();
        checkNotes.tokenWardsEscrow = escrowWard.toString();
        checkNotes.tokenWardsBridge = bridgeWard.toString();
        checkNotes.escrowAllowancePositive = escrowAllowance > 0n;

        if (bridgeEscrow.toLowerCase() !== escrowAddress.toLowerCase()) {
          return makeFailure(record, family, chain, escrowAddress, pin, "invariant-violation",
            `Sky L1 bridge ${pairedBridge.address} escrow() returned ${bridgeEscrow}, expected ${escrowAddress}`,
            checkNotes, rt.secrets);
        }
        if (escrowWard !== 0n || bridgeWard !== 0n) {
          return makeFailure(record, family, chain, escrowAddress, pin, "invariant-violation",
            `Sky token wards() non-zero (escrow=${escrowWard}, bridge=${bridgeWard}); lock-only invariant broken`,
            checkNotes, rt.secrets);
        }
        if (escrowAllowance <= 0n) {
          return makeFailure(record, family, chain, escrowAddress, pin, "invariant-violation",
            `Sky escrow ${escrowAddress} has zero allowance to paired L1 bridge ${pairedBridge.address}`,
            checkNotes, rt.secrets);
        }
        invariantSummary = `Sky L1 bridge ${pairedBridge.address} returned escrow() = ${escrowAddress} with token wards(escrow) = 0, wards(bridge) = 0, and positive escrow allowance`;
        break;
      }
    }

    const [decimals, rawBalance] = await Promise.all([
      client.callContract<number>(tokenAddress as Address, ERC20_ABI, "decimals"),
      client.callContract<bigint>(tokenAddress as Address, ERC20_ABI, "balanceOf", [escrowAddress]),
    ]);
    const observedHeld = roundEscrowTokens(rawBalance, Number(decimals));
    const driftPct = computeRelativeDriftPct(reach.heldTokens, observedHeld);
    const observedAt = pin.timestamp.slice(0, 10);
    const diff: ReachDiff = {
      observedAt: { before: reach.observedAt, after: observedAt },
      observedBlock: { before: reach.observedBlock, after: pin.blockNumber },
      heldTokens: { before: reach.heldTokens, after: observedHeld, driftPct },
    };
    checkNotes.decimals = Number(decimals);
    checkNotes.rawBalance = rawBalance.toString();

    if (driftPct > rt.escrowDriftPct) {
      return {
        assetId: record.assetId,
        controlId: record.control.id,
        routeRef: reach.routeRef,
        kind: reach.kind,
        verifier: family,
        targetChain: chain,
        targetAddress: escrowAddress,
        status: "drift-exceeds-tolerance",
        reason: `Escrow balance drifted ${driftPct}% (${reach.heldTokens} -> ${observedHeld}), exceeding ${rt.escrowDriftPct}% tolerance`,
        daysUntilExpiry: record.daysUntilExpiry,
        expiresAt: record.expiresAtIso,
        pin,
        diff,
        details: checkNotes,
        proposedRecord: null,
        written: false,
      };
    }

    const freshEvidence = `${pinHeaderText(pin)}: ${invariantSummary}, and balanceOf(${escrowAddress}) = ${formatTokenCount(observedHeld)} tokens (${Number(decimals)} decimals).`;
    const proposedRecord: OutsiderReachRecord = {
      ...reach,
      heldTokens: observedHeld,
      observedAt,
      observedBlock: pin.blockNumber,
      evidence: freshEvidence,
    };
    return {
      assetId: record.assetId,
      controlId: record.control.id,
      routeRef: reach.routeRef,
      kind: reach.kind,
      verifier: family,
      targetChain: chain,
      targetAddress: escrowAddress,
      status: "verified",
      reason: null,
      daysUntilExpiry: record.daysUntilExpiry,
      expiresAt: record.expiresAtIso,
      pin,
      diff,
      details: checkNotes,
      proposedRecord,
      written: false,
    };
  } catch (error) {
    return makeFailure(record, family, chain, escrowAddress, pin, "selector-or-decode-error",
      error instanceof Error ? error.message : String(error), {}, rt.secrets);
  }
}

async function verifyMintLimitRecord(
  record: DiscoveredReachRecord,
  rt: VerificationRuntime,
): Promise<VerificationResult> {
  const reach = record.reach;
  if (reach.kind !== "mint-limit") throw new Error("Expected mint-limit record");
  const { chain, address: tokenAddress } = parseRouteRef(reach.routeRef);
  const verifier = classifyMintLimitFamily(record);
  const sourceAddress = extractEvmAddressFromSources(reach.sources);
  const controllerAddr = record.control.controllerChain === chain && record.control.controllerAddress?.startsWith("0x")
    ? record.control.controllerAddress.toLowerCase() as Address
    : null;
  const targetAddress = sourceAddress ?? controllerAddr;

  if (!verifier) {
    return makeFailure(record, "mint-limit-unsupported", chain, targetAddress, null, "unsupported-target",
      `No registered mint-limit verifier matches control "${record.control.id}"`, {}, rt.secrets);
  }
  if (!targetAddress) {
    return makeFailure(record, verifier, chain, null, null, "unsupported-target",
      "Could not resolve EVM bridge contract address from sources or controllerAddress", {}, rt.secrets);
  }
  const historicalHold = detectUnverifiedHistoricalClaims(reach.evidence);
  if (historicalHold) {
    return makeFailure(record, verifier, chain, targetAddress, null, "needs-manual-review",
      historicalHold, {}, rt.secrets);
  }

  let client: EvmPinnedChainClient;
  let pin: ChainBlockPin;
  try {
    client = await getEvmClient(rt, chain);
    pin = await client.initializePin();
  } catch (error) {
    return makeFailure(record, verifier, chain, targetAddress, null, "rpc-error",
      error instanceof Error ? error.message : String(error), {}, rt.secrets);
  }

  const monoErr = checkPinMonotonicity(record, pin);
  if (monoErr) {
    return makeFailure(record, verifier, chain, targetAddress, pin, "rpc-error", monoErr, {}, rt.secrets);
  }

  try {
    const code = await client.getCode(targetAddress);
    if (code === "0x") {
      return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
        `Mint-limit contract ${targetAddress} has empty bytecode at block ${pin.blockNumber}`, {}, rt.secrets);
    }
    const decimals = Number(await client.callContract<number>(tokenAddress as Address, ERC20_ABI, "decimals"));
    let capacityTokens: number;
    let refillTokensPerSec: number;
    let freshEvidence = "";
    const details: Record<string, unknown> = { tokenAddress, targetAddress, decimals };

    switch (verifier) {
      case "mint-limit-agora-oft": {
        const [adapterToken, exemptMembers, rateLimits] = await Promise.all([
          client.callContract<Address>(targetAddress, AGORA_OFT_ABI, "token"),
          client.callContract<readonly Address[]>(targetAddress, AGORA_OFT_ABI, "getRateLimitExemptRoleMembers"),
          client.callContract<readonly [{ limit: bigint; window: bigint }, { limit: bigint; window: bigint }]>(
            targetAddress, AGORA_OFT_ABI, "getRateLimits",
          ),
        ]);
        const inbound = rateLimits[1];
        details.adapterToken = adapterToken.toLowerCase();
        details.exemptMembers = exemptMembers;
        details.inboundLimitRaw = inbound.limit.toString();
        details.inboundWindowSec = Number(inbound.window);

        if (adapterToken.toLowerCase() !== tokenAddress.toLowerCase()) {
          return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
            `Agora adapter token() ${adapterToken} does not match routeRef ${tokenAddress}`, details, rt.secrets);
        }
        if (exemptMembers.length > 0) {
          return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
            `Agora adapter has ${exemptMembers.length} rate-limit exempt member(s): ${exemptMembers.join(", ")}`,
            details, rt.secrets);
        }
        if (inbound.window <= 0n || inbound.limit <= 0n) {
          return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
            `Agora inbound rate limit is disabled or zero (limit=${inbound.limit}, window=${inbound.window})`,
            details, rt.secrets);
        }
        capacityTokens = roundLimitTokens(inbound.limit, decimals);
        refillTokensPerSec = roundRefillRate(capacityTokens / Number(inbound.window));
        freshEvidence = `${pinHeaderText(pin)}: Agora adapter ${targetAddress} returned token() = ${tokenAddress}, getRateLimitExemptRoleMembers() = [] (0 exempt), and inbound rate limit ${formatTokenCount(capacityTokens)} tokens per ${Number(inbound.window)}s (${refillTokensPerSec}/s).`;
        break;
      }
      case "mint-limit-wormhole-ntt": {
        const [mode, nttToken, duration] = await Promise.all([
          client.callContract<number>(targetAddress, NTT_MANAGER_ABI, "mode"),
          client.callContract<Address>(targetAddress, NTT_MANAGER_ABI, "token"),
          client.callContract<bigint>(targetAddress, NTT_MANAGER_ABI, "rateLimitDuration"),
        ]);
        details.mode = Number(mode);
        details.nttToken = nttToken.toLowerCase();
        details.rateLimitDurationSec = Number(duration);

        if (Number(mode) !== 1) {
          return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
            `Wormhole NTT manager mode() = ${mode}, expected 1 (BURNING)`, details, rt.secrets);
        }
        if (nttToken.toLowerCase() !== tokenAddress.toLowerCase()) {
          return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
            `Wormhole NTT token() ${nttToken} does not match routeRef ${tokenAddress}`, details, rt.secrets);
        }
        if (duration <= 0n) {
          return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
            `Wormhole NTT rateLimitDuration() = ${duration}`, details, rt.secrets);
        }

        const peerCalls = WORMHOLE_MAINNET_CHAIN_IDS.map((whId) => ({
          to: targetAddress,
          data: encodeFunctionData({ abi: NTT_MANAGER_ABI, functionName: "getPeer", args: [whId] }),
        }));
        const peerReturns = await client.batchEthCalls(peerCalls);
        const activeChainIds: number[] = [];
        for (let i = 0; i < WORMHOLE_MAINNET_CHAIN_IDS.length; i += 1) {
          const whId = WORMHOLE_MAINNET_CHAIN_IDS[i]!;
          const rawHex = peerReturns[i];
          if (!rawHex || rawHex === "0x") {
            return makeFailure(record, verifier, chain, targetAddress, pin, "selector-or-decode-error",
              `Null or empty getPeer(${whId}) response; refusing to assume peer is inactive`, details, rt.secrets);
          }
          const decoded = decodeFunctionResult({
            abi: NTT_MANAGER_ABI,
            functionName: "getPeer",
            data: rawHex,
          }) as { peerAddress: Hex };
          if (decoded.peerAddress !== zeroHash) {
            activeChainIds.push(whId);
          }
        }
        if (activeChainIds.length === 0) {
          return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
            "Wormhole NTT manager returned 0 active peers across canonical Wormhole chain IDs", details, rt.secrets);
        }

        const reviewedSenders = extractReviewedMintLimitSenders(reach.evidence);
        if (reviewedSenders) {
          const observedNames = activeChainIds.map((id) => WORMHOLE_CHAIN_NAMES[id] ?? String(id));
          const { added, removed } = diffStringSets(reviewedSenders, observedNames);
          if (added.length > 0 || removed.length > 0) {
            return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
              `Wormhole NTT active peer set drifted from reviewed set (added=[${added.join(", ")}], removed=[${removed.join(", ")}])`,
              { ...details, reviewedSenders, activeWormholeChainIds: activeChainIds }, rt.secrets);
          }
        }

        const limitCalls = activeChainIds.map((whId) => ({
          to: targetAddress,
          data: encodeFunctionData({ abi: NTT_MANAGER_ABI, functionName: "getInboundLimitParams", args: [whId] }),
        }));
        const limitReturns = await client.batchEthCalls(limitCalls);
        let totalLimitTokens = 0;
        const peerLimits: Record<string, string> = {};
        for (let i = 0; i < activeChainIds.length; i += 1) {
          const whId = activeChainIds[i]!;
          const rawHex = limitReturns[i];
          if (!rawHex || rawHex === "0x") {
            return makeFailure(record, verifier, chain, targetAddress, pin, "selector-or-decode-error",
              `Missing getInboundLimitParams(${whId}) response`, details, rt.secrets);
          }
          const decoded = decodeFunctionResult({
            abi: NTT_MANAGER_ABI,
            functionName: "getInboundLimitParams",
            data: rawHex,
          }) as { limit: bigint };
          const trimmed = decodeNttTrimmedAmount(decoded.limit);
          totalLimitTokens += trimmed.tokens;
          peerLimits[String(whId)] = `${trimmed.tokens} (trimmedDecimals=${trimmed.decimals})`;
        }
        details.activeWormholeChainIds = activeChainIds;
        details.peerLimits = peerLimits;
        capacityTokens = Math.round(totalLimitTokens * 10_000) / 10_000;
        refillTokensPerSec = roundRefillRate(capacityTokens / Number(duration));
        freshEvidence = `${pinHeaderText(pin)}: Wormhole NTT manager ${targetAddress} returned mode() = 1 (BURNING), token() = ${tokenAddress}, rateLimitDuration() = ${Number(duration)}s, active Wormhole chain IDs [${activeChainIds.join(", ")}], and summed inbound limit ${formatTokenCount(capacityTokens)} tokens (${refillTokensPerSec}/s).`;
        break;
      }
      case "mint-limit-ccip-master-minter": {
        const [poolToken, supportedChains, isMinter, allowance] = await Promise.all([
          client.callContract<Address>(targetAddress, CCIP_POOL_ABI, "getToken"),
          client.callContract<readonly bigint[]>(targetAddress, CCIP_POOL_ABI, "getSupportedChains"),
          client.callContract<boolean>(tokenAddress as Address, ERC20_ABI, "isMinter", [targetAddress]),
          client.callContract<bigint>(tokenAddress as Address, ERC20_ABI, "minterAllowance", [targetAddress]),
        ]);
        const selectorStrings = supportedChains.map(String);
        details.poolToken = poolToken.toLowerCase();
        details.supportedChains = selectorStrings;
        details.isMinter = isMinter;
        details.minterAllowanceRaw = allowance.toString();

        if (poolToken.toLowerCase() !== tokenAddress.toLowerCase()) {
          return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
            `CCIP pool getToken() ${poolToken} does not match routeRef ${tokenAddress}`, details, rt.secrets);
        }
        if (supportedChains.length === 0) {
          return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
            "CCIP pool returned 0 supported chains", details, rt.secrets);
        }
        if (!isMinter) {
          return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
            `CCIP pool ${targetAddress} isMinter() returned false on ${tokenAddress}`, details, rt.secrets);
        }
        const reviewedSenders = extractReviewedMintLimitSenders(reach.evidence);
        if (reviewedSenders) {
          const observedNames = selectorStrings.map((sel) => CCIP_SELECTOR_NAMES[sel] ?? sel);
          const { added, removed } = diffStringSets(reviewedSenders, observedNames);
          if (added.length > 0 || removed.length > 0) {
            return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
              `CCIP supported chain selectors drifted from reviewed set (added=[${added.join(", ")}], removed=[${removed.join(", ")}])`,
              { ...details, reviewedSenders }, rt.secrets);
          }
        }
        capacityTokens = roundLimitTokens(allowance, decimals);
        refillTokensPerSec = 0;
        freshEvidence = `${pinHeaderText(pin)}: CCIP pool ${targetAddress} returned getToken() = ${tokenAddress}, supported chain selectors [${selectorStrings.join(", ")}], isMinter() = true, and minterAllowance() = ${formatTokenCount(capacityTokens)} tokens (0/s refill).`;
        break;
      }
      case "mint-limit-ccip-rate-limiter": {
        const [poolToken, supportedChains] = await Promise.all([
          client.callContract<Address>(targetAddress, CCIP_POOL_ABI, "getToken"),
          client.callContract<readonly bigint[]>(targetAddress, CCIP_POOL_ABI, "getSupportedChains"),
        ]);
        const selectorStrings = supportedChains.map(String);
        details.poolToken = poolToken.toLowerCase();
        details.supportedChains = selectorStrings;

        if (poolToken.toLowerCase() !== tokenAddress.toLowerCase()) {
          return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
            `CCIP pool getToken() ${poolToken} does not match routeRef ${tokenAddress}`, details, rt.secrets);
        }
        if (supportedChains.length === 0) {
          return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
            "CCIP pool returned 0 supported chains", details, rt.secrets);
        }
        const reviewedSenders = extractReviewedMintLimitSenders(reach.evidence);
        if (reviewedSenders) {
          const observedNames = selectorStrings.map((sel) => CCIP_SELECTOR_NAMES[sel] ?? sel);
          const { added, removed } = diffStringSets(reviewedSenders, observedNames);
          if (added.length > 0 || removed.length > 0) {
            return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
              `CCIP supported chain selectors drifted from reviewed set (added=[${added.join(", ")}], removed=[${removed.join(", ")}])`,
              { ...details, reviewedSenders }, rt.secrets);
          }
        }

        let sumCapacity = 0n;
        let sumRate = 0n;
        const chainStates: Record<string, { isEnabled: boolean; capacity: string; rate: string }> = {};
        for (const selector of supportedChains) {
          const state = await client.callContract<{
            isEnabled: boolean;
            capacity: bigint;
            rate: bigint;
          }>(targetAddress, CCIP_POOL_ABI, "getCurrentInboundRateLimiterState", [selector]);
          chainStates[selector.toString()] = {
            isEnabled: state.isEnabled,
            capacity: formatUnits(state.capacity, decimals),
            rate: formatUnits(state.rate, decimals),
          };
          if (!state.isEnabled) {
            return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
              `CCIP inbound rate limiter is DISABLED for remote chain selector ${selector.toString()}`,
              { ...details, chainStates }, rt.secrets);
          }
          sumCapacity += state.capacity;
          sumRate += state.rate;
        }
        details.chainStates = chainStates;
        capacityTokens = roundLimitTokens(sumCapacity, decimals);
        refillTokensPerSec = roundRefillRate(Number(formatUnits(sumRate, decimals)));
        freshEvidence = `${pinHeaderText(pin)}: CCIP pool ${targetAddress} returned getToken() = ${tokenAddress} with enabled inbound rate limiters across supported chain selectors [${selectorStrings.join(", ")}], summing to ${formatTokenCount(capacityTokens)} tokens capacity and ${refillTokensPerSec}/s refill.`;
        break;
      }
      case "mint-limit-parallel-credit": {
        const [principalToken, dailyLimit, globalLimit] = await Promise.all([
          client.callContract<Address>(targetAddress, PARALLEL_BRIDGE_ABI, "getPrincipalToken"),
          client.callContract<bigint>(targetAddress, PARALLEL_BRIDGE_ABI, "getDailyCreditLimit"),
          client.callContract<bigint>(targetAddress, PARALLEL_BRIDGE_ABI, "getGlobalCreditLimit"),
        ]);
        details.principalToken = principalToken.toLowerCase();
        details.dailyCreditLimitRaw = dailyLimit.toString();
        details.globalCreditLimitRaw = globalLimit.toString();

        if (principalToken.toLowerCase() !== tokenAddress.toLowerCase()) {
          return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
            `Bridge module getPrincipalToken() ${principalToken} does not match routeRef ${tokenAddress}`,
            details, rt.secrets);
        }
        if (dailyLimit <= 0n || globalLimit < dailyLimit) {
          return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
            `Unexpected Parallel bridge limits (daily=${dailyLimit}, global=${globalLimit})`,
            details, rt.secrets);
        }
        capacityTokens = roundLimitTokens(dailyLimit, decimals);
        const globalTokens = roundLimitTokens(globalLimit, decimals);
        refillTokensPerSec = roundRefillRate(capacityTokens / DAY_SEC);
        freshEvidence = `${pinHeaderText(pin)}: Parallel bridge module ${targetAddress} returned getPrincipalToken() = ${tokenAddress}, daily credit limit ${formatTokenCount(capacityTokens)} tokens (${refillTokensPerSec}/s), and global credit limit ${formatTokenCount(globalTokens)} tokens.`;
        break;
      }
    }

    const capDriftPct = computeRelativeDriftPct(reach.capacityTokens, capacityTokens);
    const refillDriftPct = computeRelativeDriftPct(reach.refillTokensPerSec, refillTokensPerSec);
    const observedAt = pin.timestamp.slice(0, 10);
    const diff: ReachDiff = {
      observedAt: { before: reach.observedAt, after: observedAt },
      observedBlock: { before: reach.observedBlock, after: pin.blockNumber },
      capacityTokens: { before: reach.capacityTokens, after: capacityTokens, driftPct: capDriftPct },
      refillTokensPerSec: { before: reach.refillTokensPerSec, after: refillTokensPerSec, driftPct: refillDriftPct },
    };

    if (capDriftPct > rt.mintLimitDriftPct || refillDriftPct > rt.mintLimitDriftPct) {
      return {
        assetId: record.assetId,
        controlId: record.control.id,
        routeRef: reach.routeRef,
        kind: reach.kind,
        verifier,
        targetChain: chain,
        targetAddress,
        status: "drift-exceeds-tolerance",
        reason: `Mint limit drifted beyond ${rt.mintLimitDriftPct}% tolerance (capacity ${reach.capacityTokens} -> ${capacityTokens} [${capDriftPct}%], refill ${reach.refillTokensPerSec} -> ${refillTokensPerSec} [${refillDriftPct}%])`,
        daysUntilExpiry: record.daysUntilExpiry,
        expiresAt: record.expiresAtIso,
        pin,
        diff,
        details,
        proposedRecord: null,
        written: false,
      };
    }

    const proposedRecord: OutsiderReachRecord = {
      ...reach,
      capacityTokens,
      refillTokensPerSec,
      observedAt,
      observedBlock: pin.blockNumber,
      evidence: freshEvidence,
    };
    return {
      assetId: record.assetId,
      controlId: record.control.id,
      routeRef: reach.routeRef,
      kind: reach.kind,
      verifier,
      targetChain: chain,
      targetAddress,
      status: "verified",
      reason: null,
      daysUntilExpiry: record.daysUntilExpiry,
      expiresAt: record.expiresAtIso,
      pin,
      diff,
      details,
      proposedRecord,
      written: false,
    };
  } catch (error) {
    return makeFailure(record, verifier, chain, targetAddress, pin, "selector-or-decode-error",
      error instanceof Error ? error.message : String(error), {}, rt.secrets);
  }
}

function resolveLayerZeroTargetOnChain(record: DiscoveredReachRecord, targetChain: string): string | null {
  const isLzControl = (ctrl: BridgeRouteControl) => /layerzero|oft/iu.test(`${ctrl.id} ${ctrl.label}`);
  const owningControl = record.control.controllerChain === targetChain
    ? record.control
    : record.allControls.find((ctrl) => ctrl.controllerChain === targetChain && isLzControl(ctrl));
  const candidate = owningControl ?? record.control;

  if (targetChain === "solana") {
    if (candidate.controllerChain === "solana" && candidate.controllerAddress) {
      return candidate.controllerAddress;
    }
    const fromReach = extractSolanaAddressFromSources(record.reach.sources);
    if (fromReach) return fromReach;
    const siblingReach = candidate.outsiderReach?.find((entry) => parseRouteRef(entry.routeRef).chain === "solana");
    return siblingReach ? extractSolanaAddressFromSources(siblingReach.sources) : null;
  }

  const siblingReach = candidate.outsiderReach?.find((entry) => parseRouteRef(entry.routeRef).chain === targetChain);
  const fromSibling = siblingReach ? extractEvmAddressFromSources(siblingReach.sources) : null;
  if (fromSibling) return fromSibling;
  return extractEvmAddressFromSources(record.reach.sources);
}

async function verifyLayerZeroEvmAdapter(
  rt: VerificationRuntime,
  chain: string,
  adapterAddress: Address,
): Promise<LzVerificationOutcome> {
  const memoKey = `${chain}:${adapterAddress.toLowerCase()}`;
  const cached = rt.lzEvmMemo.get(memoKey);
  if (cached) return cached;

  const task = (async (): Promise<LzVerificationOutcome> => {
    const [client, metadata] = await Promise.all([
      getEvmClient(rt, chain),
      getLzMetadata(rt),
    ]);
    const pin = await client.initializePin();
    const expectedPaxosDvn = metadata.paxosDvnByChain[chain];
    if (!expectedPaxosDvn) {
      throw new Error(`LayerZero metadata has no canonical Paxos DVN for chain ${chain}`);
    }
    const code = await client.getCode(adapterAddress);
    if (code === "0x") {
      throw new Error(`LayerZero adapter ${adapterAddress} has empty bytecode on ${chain}`);
    }
    const [adapterToken, endpoint] = await Promise.all([
      client.callContract<Address>(adapterAddress, LZ_OFT_ADAPTER_ABI, "token"),
      client.callContract<Address>(adapterAddress, LZ_OFT_ADAPTER_ABI, "endpoint"),
    ]);
    const epCode = await client.getCode(endpoint);
    if (epCode === "0x") {
      throw new Error(`LayerZero endpoint ${endpoint} returned by ${adapterAddress} has empty bytecode`);
    }

    const peerCalls = metadata.mainnetEids.map(({ eid }) => ({
      to: adapterAddress,
      data: encodeFunctionData({ abi: LZ_OFT_ADAPTER_ABI, functionName: "peers", args: [eid] }),
    }));
    const peerReturns = await client.batchEthCalls(peerCalls);
    const activeRawPeers: Array<{ eid: number; chainKey: string }> = [];
    for (let i = 0; i < metadata.mainnetEids.length; i += 1) {
      const hex = peerReturns[i];
      if (!hex || hex === "0x") {
        throw new Error(`Null or empty peers(${metadata.mainnetEids[i]!.eid}) response on ${chain}:${adapterAddress}`);
      }
      const peer = decodeFunctionResult({ abi: LZ_OFT_ADAPTER_ABI, functionName: "peers", data: hex }) as Hex;
      if (peer !== zeroHash) activeRawPeers.push(metadata.mainnetEids[i]!);
    }

    const dvnNameMap = metadata.dvnNamesByChain?.[chain] ?? {};
    const activePeers: LzPeerVerificationDetail[] = [];
    const failedPeers: string[] = [];
    const reviewPeers: string[] = [];
    const readUln = async (library: Address, eid: number): Promise<{ requiredLower: string[]; problem: string | null }> => {
      const cfgBytes = await client.callContract<Hex>(
        endpoint, LZ_ENDPOINT_ABI, "getConfig", [adapterAddress, library, eid, 2],
      );
      const [uln] = decodeAbiParameters(
        [{
          type: "tuple",
          components: [
            { name: "confirmations", type: "uint64" },
            { name: "requiredDVNCount", type: "uint8" },
            { name: "optionalDVNCount", type: "uint8" },
            { name: "optionalDVNThreshold", type: "uint8" },
            { name: "requiredDVNs", type: "address[]" },
            { name: "optionalDVNs", type: "address[]" },
          ],
        }],
        cfgBytes,
      );
      const requiredLower = uln.requiredDVNs.map((addr) => addr.toLowerCase());
      const problem = uln.optionalDVNThreshold !== 0
        ? `optionalDVNThreshold=${uln.optionalDVNThreshold}`
        : uln.requiredDVNCount !== requiredLower.length || requiredLower.length === 0
          ? `requiredDVNCount=${uln.requiredDVNCount} mismatch`
          : !requiredLower.includes(expectedPaxosDvn.toLowerCase())
            ? `missing Paxos DVN ${expectedPaxosDvn}`
            : null;
      return { requiredLower, problem };
    };
    for (const peer of activeRawPeers) {
      const peerLabel = `${peer.chainKey}(${peer.eid})`;
      const [recvLib, isDefault] = await client.callContract<readonly [Address, boolean]>(
        endpoint, LZ_ENDPOINT_ABI, "getReceiveLibrary", [adapterAddress, peer.eid],
      );
      const { requiredLower, problem } = await readUln(recvLib, peer.eid);
      activePeers.push({
        eid: peer.eid,
        chainKey: peer.chainKey,
        requiredDvns: requiredLower,
        requiredDvnNames: requiredLower.map((addr) => dvnNameMap[addr] ?? addr).sort(),
        receiveLibrary: recvLib.toLowerCase(),
      });
      if (problem) failedPeers.push(`${peerLabel}: ${problem}`);

      // Endpoint V2 also accepts a replaced library until its timeout expires.
      // The endpoint decides liveness itself: expiry is compared with
      // block.number, which is not the pinned block number on every L2.
      try {
        const [timeoutLib, expiry] = await client.callContract<readonly [Address, bigint]>(
          endpoint,
          LZ_ENDPOINT_ABI,
          isDefault ? "defaultReceiveLibraryTimeout" : "receiveLibraryTimeout",
          isDefault ? [peer.eid] : [adapterAddress, peer.eid],
        );
        if (expiry === 0n || timeoutLib.toLowerCase() === recvLib.toLowerCase()) continue;
        const accepted = await client.callContract<boolean>(
          endpoint, LZ_ENDPOINT_ABI, "isValidReceiveLibrary", [adapterAddress, peer.eid, timeoutLib],
        );
        const fallbackProblem = accepted ? (await readUln(timeoutLib, peer.eid)).problem : null;
        if (fallbackProblem) {
          reviewPeers.push(`${peerLabel}: receive-library timeout still accepts ${timeoutLib} (expiry ${expiry}): ${fallbackProblem}`);
        }
      } catch (error) {
        reviewPeers.push(`${peerLabel}: unreadable receive-library timeout (${error instanceof Error ? error.message : String(error)})`);
      }
    }

    return {
      pin,
      tokenAddress: adapterToken.toLowerCase(),
      endpointOrProgram: endpoint.toLowerCase(),
      scannedMainnetEids: metadata.mainnetEids.length,
      activePeers,
      verifiedPaxosDvn: expectedPaxosDvn,
      failedPeers,
      reviewPeers,
    };
  })();

  rt.lzEvmMemo.set(memoKey, task);
  return task;
}

async function verifyLayerZeroSolanaOftStore(
  rt: VerificationRuntime,
  oftStorePubkey: string,
): Promise<LzVerificationOutcome> {
  const cached = rt.lzSolanaMemo.get(oftStorePubkey);
  if (cached) return cached;

  const task = (async (): Promise<LzVerificationOutcome> => {
    const [client, metadata] = await Promise.all([
      getSolanaClient(rt),
      getLzMetadata(rt),
    ]);
    const pin = await client.initializePin();
    const expectedPaxosDvn = metadata.paxosDvnByChain.solana;
    if (!expectedPaxosDvn) {
      throw new Error("LayerZero metadata has no canonical Paxos DVN for solana");
    }

    const storeAcc = await client.getAccountInfo(oftStorePubkey, "base64");
    if (!storeAcc.value || storeAcc.value.owner !== SOLANA_PAXOS_OFT_PROGRAM) {
      throw new Error(
        `Solana OFT store ${oftStorePubkey} missing or owned by unexpected program ${storeAcc.value?.owner ?? "null"}`,
      );
    }
    const storeDataTuple = storeAcc.value.data as [string, string] | null;
    if (!Array.isArray(storeDataTuple) || typeof storeDataTuple[0] !== "string") {
      throw new Error(`Solana OFT store ${oftStorePubkey} returned non-base64 account data`);
    }
    const storeRaw = Buffer.from(storeDataTuple[0], "base64");
    const tokenMint = decodeSolanaOftStoreTokenMint(storeRaw);

    const oftStoreBytes = base58Decode(oftStorePubkey);
    const peerPdas = metadata.mainnetEids.map(({ eid }) => {
      const eidBuf = Buffer.alloc(4);
      eidBuf.writeUInt32BE(eid);
      return findSolanaPda([Buffer.from("Peer"), oftStoreBytes, eidBuf], SOLANA_PAXOS_OFT_PROGRAM);
    });
    const { reads: peerReads, accounts: peerAccounts } = await client.getMultipleAccountsBase64(peerPdas);
    const activeRawPeers: Array<{ eid: number; chainKey: string }> = [];
    for (let i = 0; i < metadata.mainnetEids.length; i += 1) {
      const raw = peerAccounts[i];
      if (!raw) continue;
      if (raw.length < 40) {
        throw new Error(
          `Solana Peer PDA for ${metadata.mainnetEids[i]!.chainKey}(${metadata.mainnetEids[i]!.eid}) is malformed (${raw.length} bytes)`,
        );
      }
      const peerBytes = raw.subarray(8, 40);
      if (peerBytes.some((byte) => byte !== 0)) {
        activeRawPeers.push(metadata.mainnetEids[i]!);
      }
    }

    // Verify LayerZero Endpoint V2 ReceiveLibraryConfig (and DefaultReceiveLibraryConfig fallback)
    // BEFORE trusting ULN302 ReceiveConfig PDAs.
    const recvLibPdas = activeRawPeers.map(({ eid }) => {
      const eidBuf = Buffer.alloc(4);
      eidBuf.writeUInt32BE(eid);
      return findSolanaPda([Buffer.from("ReceiveLibraryConfig"), oftStoreBytes, eidBuf], SOLANA_LZ_ENDPOINT_V2);
    });
    const defaultRecvLibPdas = activeRawPeers.map(({ eid }) => {
      const eidBuf = Buffer.alloc(4);
      eidBuf.writeUInt32BE(eid);
      return findSolanaPda([Buffer.from("DefaultReceiveLibraryConfig"), eidBuf], SOLANA_LZ_ENDPOINT_V2);
    });
    const recvCfgPdas = activeRawPeers.map(({ eid }) => {
      const eidBuf = Buffer.alloc(4);
      eidBuf.writeUInt32BE(eid);
      return findSolanaPda([Buffer.from("ReceiveConfig"), eidBuf, oftStoreBytes], SOLANA_LZ_RECEIVE_ULN_302);
    });

    const [libRes, defaultLibRes, cfgRes] = await Promise.all([
      client.getMultipleAccountsBase64(recvLibPdas),
      client.getMultipleAccountsBase64(defaultRecvLibPdas),
      client.getMultipleAccountsBase64(recvCfgPdas),
    ]);

    const dvnNameMap = metadata.dvnNamesByChain?.solana ?? {};
    const activePeers: LzPeerVerificationDetail[] = [];
    const failedPeers: string[] = [];
    const reviewPeers: string[] = [];

    for (let i = 0; i < activeRawPeers.length; i += 1) {
      const peer = activeRawPeers[i]!;
      const { library: effectiveLib, review } = resolveSolanaReceiveLibrary(
        libRes.accounts[i] ?? null, defaultLibRes.accounts[i] ?? null, pin.blockNumber,
      );
      if (review) {
        reviewPeers.push(`${peer.chainKey}(${peer.eid}): ${review}`);
        continue;
      }
      if (!effectiveLib) {
        failedPeers.push(`${peer.chainKey}(${peer.eid}): missing Solana ReceiveLibraryConfig and DefaultReceiveLibraryConfig`);
        continue;
      }
      if (effectiveLib !== SOLANA_LZ_RECEIVE_ULN_302_MESSAGE_LIB) {
        failedPeers.push(
          `${peer.chainKey}(${peer.eid}): receive library ${effectiveLib} != ULN302 MessageLib ${SOLANA_LZ_RECEIVE_ULN_302_MESSAGE_LIB}`,
        );
        continue;
      }

      const raw = cfgRes.accounts[i];
      if (!raw) {
        failedPeers.push(`${peer.chainKey}(${peer.eid}): missing ReceiveConfig PDA`);
        continue;
      }
      const cfg = decodeSolanaUlnReceiveConfig(raw);
      const requiredNames = cfg.requiredDvns.map((addr) => dvnNameMap[addr] ?? addr).sort();
      activePeers.push({
        eid: peer.eid,
        chainKey: peer.chainKey,
        requiredDvns: cfg.requiredDvns,
        requiredDvnNames: requiredNames,
        receiveLibrary: effectiveLib,
      });
      if (cfg.optionalDvnThreshold !== 0) {
        failedPeers.push(`${peer.chainKey}(${peer.eid}): optionalDvnThreshold=${cfg.optionalDvnThreshold}`);
      } else if (cfg.requiredDvnCount !== cfg.requiredDvns.length || cfg.requiredDvns.length === 0) {
        failedPeers.push(`${peer.chainKey}(${peer.eid}): requiredDvnCount=${cfg.requiredDvnCount} mismatch`);
      } else if (!cfg.requiredDvns.includes(expectedPaxosDvn)) {
        failedPeers.push(`${peer.chainKey}(${peer.eid}): missing Paxos DVN ${expectedPaxosDvn}`);
      }
    }

    const finalPin = await client.pinForReads([
      ...storeAcc.reads, ...peerReads, ...libRes.reads, ...defaultLibRes.reads, ...cfgRes.reads,
    ]);
    return {
      pin: finalPin,
      tokenAddress: tokenMint,
      endpointOrProgram: SOLANA_PAXOS_OFT_PROGRAM,
      scannedMainnetEids: metadata.mainnetEids.length,
      activePeers,
      verifiedPaxosDvn: expectedPaxosDvn,
      failedPeers,
      reviewPeers,
    };
  })();

  rt.lzSolanaMemo.set(oftStorePubkey, task);
  return task;
}

async function verifyPathEvmMessengerBase(
  rt: VerificationRuntime,
  chain: string,
  messengerAddress: Address,
): Promise<PathEvmBaseOutcome> {
  const memoKey = `${chain}:${messengerAddress.toLowerCase()}`;
  const cached = rt.pathEvmMemo.get(memoKey);
  if (cached) return cached;

  const task = (async (): Promise<PathEvmBaseOutcome> => {
    const client = await getEvmClient(rt, chain);
    const pin = await client.initializePin();
    const code = await client.getCode(messengerAddress);
    if (code === "0x") {
      throw new Error(`PATH messenger ${messengerAddress} has empty bytecode on ${chain}`);
    }
    const [witnessRole, attestorRole, defaultAdminRole, defaultAdmin] = await Promise.all([
      client.callContract<Hex>(messengerAddress, PAXOS_PATH_ABI, "WITNESS_ROLE"),
      client.callContract<Hex>(messengerAddress, PAXOS_PATH_ABI, "ATTESTOR_ROLE"),
      client.callContract<Hex>(messengerAddress, PAXOS_PATH_ABI, "DEFAULT_ADMIN_ROLE"),
      client.callContract<Address>(messengerAddress, PAXOS_PATH_ABI, "defaultAdmin"),
    ]);
    const [witnessAdmin, attestorAdmin] = await Promise.all([
      client.callContract<Hex>(messengerAddress, PAXOS_PATH_ABI, "getRoleAdmin", [witnessRole]),
      client.callContract<Hex>(messengerAddress, PAXOS_PATH_ABI, "getRoleAdmin", [attestorRole]),
    ]);
    let bridgeManagerRole: Hex | null = null;
    let bridgeManagerAdmin: Hex | null = null;
    try {
      bridgeManagerRole = await client.callContract<Hex>(messengerAddress, PAXOS_PATH_ABI, "BRIDGE_MANAGER_ROLE");
      bridgeManagerAdmin = await client.callContract<Hex>(messengerAddress, PAXOS_PATH_ABI, "getRoleAdmin", [bridgeManagerRole]);
    } catch {
      // Optional on L2s where WITNESS_ROLE / ATTESTOR_ROLE are administered directly by DEFAULT_ADMIN_ROLE.
    }
    return {
      pin,
      defaultAdmin: defaultAdmin.toLowerCase() as Address,
      witnessRole,
      attestorRole,
      witnessAdmin,
      attestorAdmin,
      defaultAdminRole,
      bridgeManagerRole,
      bridgeManagerAdmin,
    };
  })();

  rt.pathEvmMemo.set(memoKey, task);
  return task;
}

async function verifyPathSolanaProgramDiagnostics(
  rt: VerificationRuntime,
  programId: string,
): Promise<PathSolanaOutcome> {
  const cached = rt.pathSolanaMemo.get(programId);
  if (cached) return cached;

  const task = (async (): Promise<PathSolanaOutcome> => {
    const client = await getSolanaClient(rt);
    const acc = await client.getAccountInfo(programId, "jsonParsed");
    if (!acc.value) {
      throw new Error(`Solana PATH program ${programId} not found`);
    }
    const parsedData = acc.value.data as { parsed?: { info?: { programData?: string } } } | null;
    const programData = parsedData?.parsed?.info?.programData ?? null;
    let upgradeAuthority: string | null = null;
    const reads = [...acc.reads];
    if (programData) {
      const pdAcc = await client.getAccountInfo(programData, "jsonParsed");
      reads.push(...pdAcc.reads);
      const pdParsed = pdAcc.value?.data as { parsed?: { info?: { authority?: string | null } } } | null;
      upgradeAuthority = pdParsed?.parsed?.info?.authority ?? null;
    }
    return {
      pin: await client.pinForReads(reads),
      executable: acc.value.executable,
      owner: acc.value.owner,
      programData,
      upgradeAuthority,
    };
  })();

  rt.pathSolanaMemo.set(programId, task);
  return task;
}

function compareLayerZeroPeersAndDvns(
  record: DiscoveredReachRecord,
  outcome: LzVerificationOutcome,
): string | null {
  const reviewed = extractReviewedLayerZeroExpectations(record.reach.evidence);
  if (reviewed.peers) {
    const observedPeers = outcome.activePeers.map((peer) => normalizePeerName(peer.chainKey));
    const { added, removed } = diffStringSets(reviewed.peers, observedPeers);
    if (added.length > 0 || removed.length > 0) {
      return `LayerZero active peers drifted from reviewed set (added=[${added.join(", ")}], removed=[${removed.join(", ")}])`;
    }
  }
  if (reviewed.requiredDvns) {
    for (const peer of outcome.activePeers) {
      const observedDvns = peer.requiredDvnNames.map(normalizeDvnName);
      const { added, removed } = diffStringSets(reviewed.requiredDvns, observedDvns);
      if (added.length > 0 || removed.length > 0) {
        return `LayerZero required DVNs on ${peer.chainKey}(${peer.eid}) drifted from reviewed set (added=[${added.join(", ")}], removed=[${removed.join(", ")}])`;
      }
    }
  }
  return null;
}

async function verifyIssuerSignatureRecord(
  record: DiscoveredReachRecord,
  rt: VerificationRuntime,
): Promise<VerificationResult> {
  const reach = record.reach;
  if (reach.kind !== "issuer-signature") throw new Error("Expected issuer-signature record");
  const { chain, address: tokenAddress } = parseRouteRef(reach.routeRef);

  const signerEntry = BRIDGE_ISSUER_SIGNERS[reach.signer as BridgeIssuerSigner];
  if (!signerEntry || !signerEntry.assetIds.includes(record.assetId)) {
    return makeFailure(record, "issuer-signature-registry", chain, null, null, "invariant-violation",
      `Signer "${reach.signer}" is not linked to ${record.assetId} in BRIDGE_ISSUER_SIGNERS`, {}, rt.secrets);
  }

  const family = classifyIssuerSignatureFamily(record);
  if (!family) {
    return makeFailure(record, "issuer-signature-unknown", chain, null, null, "unsupported-target",
      `No issuer-signature verifier matches control "${record.control.id}"`, {}, rt.secrets);
  }

  const historicalHold = detectUnverifiedHistoricalClaims(reach.evidence);
  if (historicalHold) {
    return makeFailure(record, family, chain, null, null, "needs-manual-review",
      historicalHold, { signer: reach.signer }, rt.secrets);
  }

  switch (family) {
    case "issuer-signature-paxos-path-evm": {
      const messengerAddress = extractEvmAddressFromSources(reach.sources);
      if (!messengerAddress) {
        return makeFailure(record, family, chain, null, null, "unsupported-target",
          "Could not resolve Paxos PATH EVM messenger address from sources", {}, rt.secrets);
      }
      try {
        const [base, client] = await Promise.all([
          verifyPathEvmMessengerBase(rt, chain, messengerAddress),
          getEvmClient(rt, chain),
        ]);
        const monoErr = checkPinMonotonicity(record, base.pin);
        if (monoErr) {
          return makeFailure(record, family, chain, messengerAddress, base.pin, "rpc-error", monoErr, {}, rt.secrets);
        }
        const isRegistered = await client.callContract<boolean>(
          messengerAddress, PAXOS_PATH_ABI, "isRegisteredToken", [tokenAddress as Address],
        );
        const expectedAdmin = record.control.controllerAddress?.toLowerCase();
        const roleAdminValid = (adminRole: Hex): boolean =>
          adminRole === base.defaultAdminRole
          || (base.bridgeManagerRole !== null
            && adminRole === base.bridgeManagerRole
            && base.bridgeManagerAdmin === base.defaultAdminRole);

        const details = {
          signer: reach.signer,
          messengerAddress,
          defaultAdmin: base.defaultAdmin,
          witnessRole: base.witnessRole,
          attestorRole: base.attestorRole,
          witnessAdmin: base.witnessAdmin,
          attestorAdmin: base.attestorAdmin,
          isRegisteredToken: isRegistered,
        };
        if (expectedAdmin && base.defaultAdmin !== expectedAdmin) {
          return makeFailure(record, family, chain, messengerAddress, base.pin,
            "invariant-violation", `PATH defaultAdmin() ${base.defaultAdmin} != expected ${expectedAdmin}`, details, rt.secrets);
        }
        if (!isRegistered) {
          return makeFailure(record, family, chain, messengerAddress, base.pin,
            "invariant-violation", `Token ${tokenAddress} is not registered on PATH messenger ${messengerAddress}`, details, rt.secrets);
        }
        if (base.witnessRole === zeroHash || base.attestorRole === zeroHash
          || !roleAdminValid(base.witnessAdmin) || !roleAdminValid(base.attestorAdmin)) {
          return makeFailure(record, family, chain, messengerAddress, base.pin,
            "invariant-violation", "PATH witness/attestor role administration drifted from Paxos admin hierarchy", details, rt.secrets);
        }
        const freshEvidence = `${pinHeaderText(base.pin)}: Paxos PATH messenger ${messengerAddress} returned defaultAdmin() = ${base.defaultAdmin}, isRegisteredToken(${tokenAddress}) = true, and non-zero WITNESS_ROLE and ATTESTOR_ROLE administered within the Paxos admin hierarchy.`;
        return makeVerifiedIssuerSignature(record, family, chain, messengerAddress, base.pin, details, freshEvidence);
      } catch (error) {
        return makeFailure(record, family, chain, messengerAddress, null, "rpc-error",
          error instanceof Error ? error.message : String(error), {}, rt.secrets);
      }
    }

    case "issuer-signature-paxos-path-solana": {
      const programId = extractSolanaAddressFromSources(reach.sources);
      if (!programId) {
        return makeFailure(record, family, chain, null, null, "unsupported-target",
          "Could not resolve Paxos PATH Solana program ID from sources", {}, rt.secrets);
      }
      // Fail closed: Solana PATH token registration and witness/attestor role PDAs
      // have no published on-chain IDL/PDA specification; program liveness alone
      // cannot certify issuer-signature binding for this mint.
      let diagPin: ChainBlockPin | null = null;
      const details: Record<string, unknown> = { signer: reach.signer, programId, tokenMint: tokenAddress };
      try {
        const outcome = await verifyPathSolanaProgramDiagnostics(rt, programId);
        diagPin = outcome.pin;
        details.executable = outcome.executable;
        details.owner = outcome.owner;
        details.programData = outcome.programData;
        details.upgradeAuthority = outcome.upgradeAuthority;
        if (!outcome.executable || outcome.owner !== SOLANA_BPF_UPGRADEABLE_LOADER) {
          return makeFailure(record, family, chain, programId, outcome.pin, "invariant-violation",
            `PATH Solana program ${programId} is not executable under BPFLoaderUpgradeable`, details, rt.secrets);
        }
        if (record.control.controllerAddress && outcome.upgradeAuthority !== record.control.controllerAddress) {
          return makeFailure(record, family, chain, programId, outcome.pin, "invariant-violation",
            `PATH Solana upgrade authority ${outcome.upgradeAuthority ?? "null"} != expected ${record.control.controllerAddress}`,
            details, rt.secrets);
        }
      } catch (error) {
        details.diagnosticError = redactSecrets(error instanceof Error ? error.message : String(error), rt.secrets);
      }
      return makeFailure(record, family, chain, programId, diagPin, "unsupported-target",
        "Solana PATH token registration and witness/attestor signer PDAs cannot be verified on-chain without a public IDL; program liveness alone is insufficient (manual review required)",
        details, rt.secrets);
    }

    case "issuer-signature-layerzero-evm": {
      const adapterAddress = resolveLayerZeroTargetOnChain(record, chain);
      if (!adapterAddress || !adapterAddress.startsWith("0x")) {
        return makeFailure(record, family, chain, null, null, "unsupported-target",
          `Could not resolve LayerZero EVM adapter for ${record.assetId} on ${chain}`, {}, rt.secrets);
      }
      try {
        const outcome = await verifyLayerZeroEvmAdapter(rt, chain, adapterAddress as Address);
        const monoErr = checkPinMonotonicity(record, outcome.pin);
        if (monoErr) {
          return makeFailure(record, family, chain, adapterAddress, outcome.pin, "rpc-error", monoErr, {}, rt.secrets);
        }
        const uniqueDvnNames = [...new Set(outcome.activePeers.flatMap((peer) => peer.requiredDvnNames))].sort();
        const details = {
          signer: reach.signer,
          adapterAddress,
          adapterToken: outcome.tokenAddress,
          endpoint: outcome.endpointOrProgram,
          verifiedPaxosDvn: outcome.verifiedPaxosDvn,
          scannedMainnetEids: outcome.scannedMainnetEids,
          activePeerCount: outcome.activePeers.length,
          activePeers: outcome.activePeers.map((peer) => `${peer.chainKey}(${peer.eid})`),
          requiredDvns: uniqueDvnNames,
          failedPeers: outcome.failedPeers,
          reviewPeers: outcome.reviewPeers,
        };
        if (outcome.tokenAddress.toLowerCase() !== tokenAddress.toLowerCase()) {
          return makeFailure(record, family, chain, adapterAddress, outcome.pin, "invariant-violation",
            `LayerZero adapter ${adapterAddress} token() = ${outcome.tokenAddress} does not match routeRef ${tokenAddress}`,
            details, rt.secrets);
        }
        if (outcome.activePeers.length === 0) {
          return makeFailure(record, family, chain, adapterAddress, outcome.pin, "invariant-violation",
            `LayerZero adapter ${adapterAddress} returned 0 active peers`, details, rt.secrets);
        }
        if (outcome.failedPeers.length > 0) {
          return makeFailure(record, family, chain, adapterAddress, outcome.pin, "invariant-violation",
            `Paxos DVN verification failed on peers: ${outcome.failedPeers.join("; ")}`, details, rt.secrets);
        }
        if (outcome.reviewPeers.length > 0) {
          return makeFailure(record, family, chain, adapterAddress, outcome.pin, "needs-manual-review",
            `Receive-library fallback not proven on peers: ${outcome.reviewPeers.join("; ")}`, details, rt.secrets);
        }
        const driftErr = compareLayerZeroPeersAndDvns(record, outcome);
        if (driftErr) {
          return makeFailure(record, family, chain, adapterAddress, outcome.pin, "invariant-violation",
            driftErr, details, rt.secrets);
        }
        const peerSummary = outcome.activePeers.map((peer) => `${peer.chainKey}(${peer.eid})`).join(", ");
        const freshEvidence = `${pinHeaderText(outcome.pin)}: LayerZero adapter ${adapterAddress} returned token() = ${tokenAddress} and endpoint() = ${outcome.endpointOrProgram}; across ${outcome.scannedMainnetEids} mainnet EIDs, active peers [${peerSummary}] all require DVNs [${uniqueDvnNames.join(", ")}] including Paxos DVN ${outcome.verifiedPaxosDvn} with optionalDVNThreshold = 0.`;
        return makeVerifiedIssuerSignature(record, family, chain, adapterAddress, outcome.pin, details, freshEvidence);
      } catch (error) {
        return makeFailure(record, family, chain, adapterAddress, null, "rpc-error",
          error instanceof Error ? error.message : String(error), {}, rt.secrets);
      }
    }

    case "issuer-signature-layerzero-solana": {
      const oftStore = resolveLayerZeroTargetOnChain(record, "solana");
      if (!oftStore) {
        return makeFailure(record, family, chain, null, null, "unsupported-target",
          `Could not resolve Solana OFT store for ${record.assetId}`, {}, rt.secrets);
      }
      try {
        const outcome = await verifyLayerZeroSolanaOftStore(rt, oftStore);
        const monoErr = checkPinMonotonicity(record, outcome.pin);
        if (monoErr) {
          return makeFailure(record, family, chain, oftStore, outcome.pin, "rpc-error", monoErr, {}, rt.secrets);
        }
        const uniqueDvnNames = [...new Set(outcome.activePeers.flatMap((peer) => peer.requiredDvnNames))].sort();
        const details = {
          signer: reach.signer,
          oftStore,
          tokenMint: outcome.tokenAddress,
          receiveLibrary: SOLANA_LZ_RECEIVE_ULN_302_MESSAGE_LIB,
          verifiedPaxosDvn: outcome.verifiedPaxosDvn,
          scannedMainnetEids: outcome.scannedMainnetEids,
          activePeerCount: outcome.activePeers.length,
          activePeers: outcome.activePeers.map((peer) => `${peer.chainKey}(${peer.eid})`),
          requiredDvns: uniqueDvnNames,
          failedPeers: outcome.failedPeers,
          reviewPeers: outcome.reviewPeers,
        };
        if (outcome.tokenAddress !== tokenAddress) {
          return makeFailure(record, family, chain, oftStore, outcome.pin, "invariant-violation",
            `Solana OFT store ${oftStore} tokenMint = ${outcome.tokenAddress} does not match routeRef ${tokenAddress}`,
            details, rt.secrets);
        }
        if (outcome.reviewPeers.length > 0 && outcome.failedPeers.length === 0) {
          return makeFailure(record, family, chain, oftStore, outcome.pin, "needs-manual-review",
            `Receive-library fallback not proven on peers: ${outcome.reviewPeers.join("; ")}`, details, rt.secrets);
        }
        if (outcome.activePeers.length === 0) {
          return makeFailure(record, family, chain, oftStore, outcome.pin, "invariant-violation",
            `Solana OFT store ${oftStore} returned 0 active peers`, details, rt.secrets);
        }
        if (outcome.failedPeers.length > 0) {
          return makeFailure(record, family, chain, oftStore, outcome.pin, "invariant-violation",
            `Solana Paxos DVN / ReceiveLibrary verification failed on peers: ${outcome.failedPeers.join("; ")}`,
            details, rt.secrets);
        }
        const driftErr = compareLayerZeroPeersAndDvns(record, outcome);
        if (driftErr) {
          return makeFailure(record, family, chain, oftStore, outcome.pin, "invariant-violation",
            driftErr, details, rt.secrets);
        }
        const peerSummary = outcome.activePeers.map((peer) => `${peer.chainKey}(${peer.eid})`).join(", ");
        const freshEvidence = `${pinHeaderText(outcome.pin)}: Solana OFT store ${oftStore} verified tokenMint = ${tokenAddress} under ${SOLANA_PAXOS_OFT_PROGRAM}; across ${outcome.scannedMainnetEids} mainnet EIDs, active peers [${peerSummary}] all use ULN302 receive library ${SOLANA_LZ_RECEIVE_ULN_302_MESSAGE_LIB} and require DVNs [${uniqueDvnNames.join(", ")}] including Paxos DVN ${outcome.verifiedPaxosDvn} with optionalDvnThreshold = 0.`;
        return makeVerifiedIssuerSignature(record, family, chain, oftStore, outcome.pin, details, freshEvidence);
      } catch (error) {
        return makeFailure(record, family, chain, oftStore, null, "rpc-error",
          error instanceof Error ? error.message : String(error), {}, rt.secrets);
      }
    }
  }
}

function makeVerifiedIssuerSignature(
  record: DiscoveredReachRecord,
  verifier: string,
  chain: string,
  targetAddress: string,
  pin: ChainBlockPin,
  details: Record<string, unknown>,
  freshEvidence: string,
): VerificationResult {
  const observedAt = pin.timestamp.slice(0, 10);
  const diff: ReachDiff = {
    observedAt: { before: record.reach.observedAt, after: observedAt },
    observedBlock: { before: record.reach.observedBlock, after: pin.blockNumber },
  };
  const proposedRecord: OutsiderReachRecord = {
    ...record.reach,
    observedAt,
    observedBlock: pin.blockNumber,
    evidence: freshEvidence,
  };
  return {
    assetId: record.assetId,
    controlId: record.control.id,
    routeRef: record.reach.routeRef,
    kind: record.reach.kind,
    verifier,
    targetChain: chain,
    targetAddress,
    status: "verified",
    reason: null,
    daysUntilExpiry: record.daysUntilExpiry,
    expiresAt: record.expiresAtIso,
    pin,
    diff,
    details,
    proposedRecord,
    written: false,
  };
}

function makeFailure(
  record: DiscoveredReachRecord,
  verifier: string,
  targetChain: string,
  targetAddress: string | null,
  pin: ChainBlockPin | null,
  status: VerificationStatus,
  reason: string,
  details: Record<string, unknown> = {},
  secrets: readonly string[] = [],
): VerificationResult {
  return {
    assetId: record.assetId,
    controlId: record.control.id,
    routeRef: record.reach.routeRef,
    kind: record.reach.kind,
    verifier,
    targetChain,
    targetAddress,
    status,
    reason: redactSecrets(reason, secrets),
    daysUntilExpiry: record.daysUntilExpiry,
    expiresAt: record.expiresAtIso,
    pin,
    diff: null,
    details,
    proposedRecord: null,
    written: false,
  };
}

export async function verifyOutsiderReachRecord(
  record: DiscoveredReachRecord,
  rt: VerificationRuntime,
): Promise<VerificationResult> {
  switch (record.reach.kind) {
    case "escrow":
      return verifyEscrowRecord(record, rt);
    case "mint-limit":
      return verifyMintLimitRecord(record, rt);
    case "issuer-signature":
      return verifyIssuerSignatureRecord(record, rt);
  }
}

// ---------------------------------------------------------------------------
// File Persistence (--execute only, all-or-nothing schema validation before write)
// ---------------------------------------------------------------------------

function detectJsonStyle(source: string): {
  readonly indent: string | number;
  readonly eol: string;
  readonly trailingNewline: boolean;
} {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const trailingNewline = source.endsWith("\n");
  const match = /\n([ \t]+)"/u.exec(source);
  const indent = match?.[1] ?? 2;
  return { indent, eol, trailingNewline };
}

export function applyVerifiedUpdatesToRiskReviewFiles(
  records: readonly DiscoveredReachRecord[],
  results: readonly VerificationResult[],
  rename: typeof renameSync = renameSync,
): Set<string> {
  const byFile = new Map<string, Array<{ record: DiscoveredReachRecord; proposed: OutsiderReachRecord }>>();
  for (let i = 0; i < records.length; i += 1) {
    const result = results[i]!;
    if (result.status !== "verified" || !result.proposedRecord) continue;
    const record = records[i]!;
    const list = byFile.get(record.filePath) ?? [];
    list.push({ record, proposed: result.proposedRecord });
    byFile.set(record.filePath, list);
  }

  // Phase 1: prepare and validate EVERY modified file against BridgeRouteRiskProfileSchema
  // before touching disk (all-or-nothing). Preserve per-file formatting.
  const pendingWrites: Array<{
    readonly filePath: string;
    readonly serialized: string;
    readonly keys: readonly string[];
  }> = [];

  for (const [filePath, updates] of byFile.entries()) {
    const originalText = readFileSync(filePath, "utf8");
    const style = detectJsonStyle(originalText);
    const raw = JSON.parse(originalText) as {
      bridgeRouteRisk?: { controls?: BridgeRouteControl[] };
    };
    if (!raw.bridgeRouteRisk?.controls) {
      throw new Error(`Refusing write: missing bridgeRouteRisk.controls in ${filePath}`);
    }
    for (const { record, proposed } of updates) {
      const control = raw.bridgeRouteRisk.controls[record.controlIndex];
      if (!control || control.id !== record.control.id || !control.outsiderReach?.[record.reachIndex]) {
        throw new Error(`Refusing write: control/reach index mismatch in ${filePath} for ${record.control.id}`);
      }
      control.outsiderReach[record.reachIndex] = proposed;
    }
    BridgeRouteRiskProfileSchema.parse(raw.bridgeRouteRisk);
    let serialized = JSON.stringify(raw, null, style.indent);
    if (style.eol === "\r\n") serialized = serialized.replaceAll("\n", "\r\n");
    if (style.trailingNewline) serialized = `${serialized}${style.eol}`;
    if (serialized === originalText) continue;

    pendingWrites.push({
      filePath,
      serialized,
      keys: updates.map(({ record }) => `${record.assetId}:${record.controlIndex}:${record.reachIndex}`),
    });
  }

  // Phase 2: stage every file beside its target, then swap them in by rename.
  // Any failure restores the files already swapped, so a batch lands whole or not at all.
  const writtenKeys = new Set<string>();
  const staged = pendingWrites.map((entry) => ({
    ...entry,
    tmpPath: `${entry.filePath}.${process.pid}.tmp`,
    backupPath: `${entry.filePath}.${process.pid}.bak`,
  }));
  const swapped: typeof staged = [];
  const unrestored = new Set<string>();
  try {
    for (const entry of staged) {
      writeFileSync(entry.tmpPath, entry.serialized, { mode: statSync(entry.filePath).mode });
      copyFileSync(entry.filePath, entry.backupPath);
    }
    for (const entry of staged) {
      rename(entry.tmpPath, entry.filePath);
      swapped.push(entry);
      for (const key of entry.keys) writtenKeys.add(key);
    }
  } catch (error) {
    for (const entry of swapped.reverse()) {
      try {
        rename(entry.backupPath, entry.filePath);
      } catch {
        unrestored.add(entry.backupPath);
      }
    }
    if (unrestored.size > 0) {
      throw new Error(`Batch write failed and rollback is incomplete; restore from ${[...unrestored].join(", ")}`, { cause: error });
    }
    throw error;
  } finally {
    for (const entry of staged) {
      rmSync(entry.tmpPath, { force: true });
      if (!unrestored.has(entry.backupPath)) rmSync(entry.backupPath, { force: true });
    }
  }
  return writtenKeys;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  async function runWorker(): Promise<void> {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await worker(items[current]!, current);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => runWorker());
  await Promise.all(workers);
  return results;
}

async function runRefresh(options: CliOptions): Promise<{
  report: RefreshReport;
  exitCode: number;
  secrets: readonly string[];
}> {
  const nowMs = Date.now();
  const discovered = discoverOutsiderReachRecords(RISK_REVIEW_DIR, nowMs);
  const assetSet = new Set(options.assets);
  if (assetSet.size > 0) {
    const knownAssets = new Set(discovered.map((entry) => entry.assetId));
    for (const requested of assetSet) {
      assertCliUsage(
        knownAssets.has(requested),
        `Unknown or outsiderReach-free asset "${requested}". Available: ${[...knownAssets].sort().join(", ")}`,
      );
    }
  }

  const filteredByAsset = assetSet.size > 0
    ? discovered.filter((entry) => assetSet.has(entry.assetId))
    : discovered;
  const selected = filteredByAsset.filter((entry) => entry.daysUntilExpiry <= options.days);
  const skippedOutsideHorizon = filteredByAsset.length - selected.length;

  const rt = createVerificationRuntime({
    localEnv: loadLocalEnv(),
    nowMs,
    escrowDriftPct: options.escrowDriftPct,
    mintLimitDriftPct: options.mintLimitDriftPct,
  });

  const rawResults = await mapWithConcurrency(selected, options.concurrency, (record) =>
    verifyOutsiderReachRecord(record, rt),
  );

  const writtenKeys = options.mode === "execute"
    ? applyVerifiedUpdatesToRiskReviewFiles(selected, rawResults)
    : new Set<string>();

  const results = rawResults.map((res, idx) => {
    const rec = selected[idx]!;
    const written = writtenKeys.has(`${rec.assetId}:${rec.controlIndex}:${rec.reachIndex}`);
    return written ? { ...res, written: true } : res;
  });

  const pins: Record<string, ChainBlockPin | { readonly error: string }> = {};
  for (const [chain, clientPromise] of [...rt.evmClients.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    try {
      const client = await clientPromise;
      if (client.pin) pins[chain] = client.pin;
    } catch (error) {
      pins[chain] = { error: redactSecrets(error instanceof Error ? error.message : String(error), rt.secrets) };
    }
  }
  if (rt.solanaClientPromise) {
    try {
      const solClient = await rt.solanaClientPromise;
      if (solClient.pin) pins.solana = solClient.pin;
    } catch (error) {
      pins.solana = { error: redactSecrets(error instanceof Error ? error.message : String(error), rt.secrets) };
    }
  }

  const byStatus: Record<string, number> = {};
  const byKind: Record<string, { total: number; verified: number; failed: number }> = {};
  let verified = 0;
  let failed = 0;
  let written = 0;

  for (const res of results) {
    byStatus[res.status] = (byStatus[res.status] ?? 0) + 1;
    const bucket = byKind[res.kind] ?? { total: 0, verified: 0, failed: 0 };
    bucket.total += 1;
    if (res.status === "verified") {
      verified += 1;
      bucket.verified += 1;
    } else {
      failed += 1;
      bucket.failed += 1;
    }
    if (res.written) written += 1;
    byKind[res.kind] = bucket;
  }

  const report: RefreshReport = {
    mode: options.mode,
    runAt: new Date(nowMs).toISOString(),
    horizonDays: options.days,
    tolerances: {
      escrowDriftPct: options.escrowDriftPct,
      mintLimitDriftPct: options.mintLimitDriftPct,
    },
    totalDiscovered: discovered.length,
    selectedCount: selected.length,
    skippedOutsideHorizon,
    summary: { verified, failed, written, byStatus, byKind },
    pins,
    results,
  };

  return { report, exitCode: failed > 0 ? 1 : 0, secrets: rt.secrets };
}

function renderHumanSummary(report: RefreshReport): string {
  const lines: string[] = [
    `Bridge outsiderReach refresh (${report.mode}, horizon <= ${report.horizonDays}d)`,
    `Discovered: ${report.totalDiscovered} | Selected: ${report.selectedCount} | Skipped: ${report.skippedOutsideHorizon}`,
    `Verified: ${report.summary.verified} | Failed: ${report.summary.failed} | Written: ${report.summary.written}`,
  ];
  for (const [kind, counts] of Object.entries(report.summary.byKind)) {
    lines.push(`  - ${kind}: ${counts.verified}/${counts.total} verified (${counts.failed} failed)`);
  }
  const failures = report.results.filter((res) => res.status !== "verified");
  if (failures.length > 0) {
    lines.push("\nFailures / Fail-Closed Holds:");
    for (const fail of failures) {
      lines.push(`  [${fail.status}] ${fail.assetId} / ${fail.controlId} (${fail.routeRef}): ${fail.reason}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

runDirectCli(import.meta.url, async () => {
  const options = parseRefreshCliArgs(process.argv.slice(2));
  if (writeCliHelpIfRequested({ help: options.help }, USAGE)) return;

  const { report, exitCode, secrets } = await runRefresh(options);
  const jsonOutput = redactSecrets(`${JSON.stringify(report, null, 2)}\n`, secrets);
  if (options.outPath) {
    writeFileResolved(options.outPath, jsonOutput);
  }
  if (options.json) {
    process.stdout.write(jsonOutput);
  } else {
    process.stdout.write(redactSecrets(renderHumanSummary(report), secrets));
  }
  if (exitCode !== 0) process.exitCode = exitCode;
}, { label: "refresh-bridge-outsider-reach", usage: USAGE });
