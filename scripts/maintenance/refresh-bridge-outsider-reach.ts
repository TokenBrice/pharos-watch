import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
const LAYERZERO_METADATA_URL = "https://metadata.layerzero-api.com/v1/metadata";
const SOLANA_BPF_UPGRADEABLE_LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";
const SOLANA_LZ_RECEIVE_ULN_302 = "7a4WjyR8VZ7yZz5XJAKm39BUGn5iT9CKcv2pmG9tdXVH";
const SOLANA_PAXOS_OFT_PROGRAM = "paxosVkYuJBKUQoZGAidRA47Qt4uidqG5fAt5kmr1nR";
const SOLANA_PUBLIC_RPC = "https://api.mainnet-beta.solana.com";

const WORMHOLE_MAINNET_CHAIN_IDS: readonly number[] = [
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 18, 19, 20, 21, 22, 23, 24, 25,
  26, 28, 30, 32, 34, 35, 36, 37, 38, 39, 40, 42, 43, 44, 45, 46, 47, 48, 50, 51, 52, 53,
  54, 55, 56, 57, 58, 59, 60,
];

const ERC20_ABI = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function isMinter(address account) view returns (bool)",
  "function minterAllowance(address minter) view returns (uint256)",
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
  readonly provider: string;
}

export type VerificationStatus =
  | "verified"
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

export function updateEvidenceText(
  priorEvidence: string,
  oldBlock: number,
  newBlock: number,
  oldHeldTokens?: number,
  newHeldTokens?: number,
): string {
  let next = priorEvidence.replaceAll(String(oldBlock), String(newBlock));
  if (oldHeldTokens !== undefined && newHeldTokens !== undefined) {
    const formattedOld = oldHeldTokens.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    const formattedNew = newHeldTokens.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    if (next.includes(formattedOld)) {
      next = next.replace(formattedOld, formattedNew);
    }
  }
  return next;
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

// ---------------------------------------------------------------------------
// Credential Loading & Multi-Provider Pinned RPC Transport
// ---------------------------------------------------------------------------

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

interface ProviderEndpoint {
  readonly label: string;
  readonly url: string;
  readonly headers: Record<string, string>;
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

function sanitizeErrorMessage(message: string, endpoints: readonly ProviderEndpoint[]): string {
  let clean = message;
  for (const ep of endpoints) {
    try {
      const origin = new URL(ep.url).origin;
      clean = clean.replaceAll(ep.url, origin);
    } catch {
      // ignore invalid URL
    }
  }
  return clean;
}

async function postJsonRpc(
  endpoint: ProviderEndpoint,
  payload: unknown,
  timeoutMs = 20_000,
): Promise<unknown> {
  const response = await fetch(endpoint.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...endpoint.headers },
    body: JSON.stringify(payload),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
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
  pin: ChainBlockPin | null = null;
  private reqId = 0;

  constructor(chain: string, endpoints: readonly ProviderEndpoint[]) {
    this.chain = chain;
    this.endpoints = endpoints;
  }

  async initializePin(): Promise<ChainBlockPin> {
    if (this.pin) return this.pin;
    if (this.endpoints.length === 0) {
      throw new Error(`No RPC providers configured for chain ${this.chain}`);
    }
    const errors: string[] = [];
    for (const endpoint of this.endpoints) {
      for (const blockTag of ["finalized", "safe", "latest"] as const) {
        try {
          const result = await this.singleRpc(endpoint, "eth_getBlockByNumber", [blockTag, false]) as {
            number?: string;
            hash?: string;
            timestamp?: string;
          } | null;
          if (!result?.number || !result?.hash || !result?.timestamp) continue;
          const blockNumber = Number(BigInt(result.number));
          const timestampSec = Number(BigInt(result.timestamp));
          if (!Number.isSafeInteger(blockNumber) || blockNumber <= 0 || !Number.isFinite(timestampSec)) continue;
          this.pin = {
            chain: this.chain,
            protocol: "evm",
            blockNumber,
            blockHash: result.hash.toLowerCase(),
            timestamp: new Date(timestampSec * 1000).toISOString(),
            blockTag,
            provider: endpoint.label,
          };
          return this.pin;
        } catch (error) {
          errors.push(`${endpoint.label}(${blockTag}): ${error instanceof Error ? error.message : String(error)}`);
          // If transport/HTTP failed, try next provider instead of remaining tags on same endpoint
          if (error instanceof Error && /HTTP |fetch failed|timeout|abort/iu.test(error.message)) break;
        }
      }
    }
    throw new Error(
      `Failed to pin block for ${this.chain}: ${sanitizeErrorMessage(errors.slice(0, 4).join("; "), this.endpoints)}`,
    );
  }

  private async singleRpc(endpoint: ProviderEndpoint, method: string, params: unknown[]): Promise<unknown> {
    const id = ++this.reqId;
    const raw = await postJsonRpc(endpoint, { jsonrpc: "2.0", id, method, params }) as {
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    if (raw.error) {
      throw new Error(`RPC error ${raw.error.code ?? "?"}: ${raw.error.message ?? "unknown"}`);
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
        // Execution revert is an authoritative contract answer, not a provider outage.
        if (/execution reverted|revert|VM Exception/iu.test(message)) {
          throw new Error(sanitizeErrorMessage(message, this.endpoints));
        }
        errors.push(`${endpoint.label}: ${message}`);
      }
    }
    throw new Error(
      `All RPC providers failed for ${this.chain} ${method}: ${sanitizeErrorMessage(errors.slice(0, 3).join("; "), this.endpoints)}`,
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

  async batchEthCalls(calls: readonly { to: Address; data: Hex }[]): Promise<Array<Hex | null>> {
    const pin = await this.initializePin();
    const blockHex = `0x${pin.blockNumber.toString(16)}`;
    const CHUNK = 40;
    const out: Array<Hex | null> = [];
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
  ): Promise<Array<Hex | null>> {
    const errors: string[] = [];
    for (const endpoint of this.endpoints) {
      try {
        const requests = slice.map((call) => ({
          jsonrpc: "2.0",
          id: ++this.reqId,
          method: "eth_call",
          params: [{ to: call.to, data: call.data }, blockHex],
        }));
        const raw = await postJsonRpc(endpoint, requests, 25_000);
        if (!Array.isArray(raw) || raw.length !== requests.length) {
          throw new Error("Incomplete batch response");
        }
        const byId = new Map<number, { result?: unknown; error?: { message?: string } }>();
        for (const item of raw) {
          if (item && typeof item === "object" && typeof item.id === "number") {
            byId.set(item.id, item);
          }
        }
        const results: Array<Hex | null> = [];
        for (const req of requests) {
          const entry = byId.get(req.id);
          if (!entry) throw new Error("Missing batch response id");
          if (entry.error) {
            if (/execution reverted|revert/iu.test(entry.error.message ?? "")) {
              results.push(null);
              continue;
            }
            throw new Error(entry.error.message ?? "Batch item RPC error");
          }
          results.push(typeof entry.result === "string" && entry.result.startsWith("0x") ? entry.result as Hex : null);
        }
        return results;
      } catch (error) {
        errors.push(`${endpoint.label}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // Fallback to sequential single calls if all providers refused JSON-RPC batching.
    const sequential: Array<Hex | null> = [];
    for (const call of slice) {
      try {
        const res = await this.rpc("eth_call", [{ to: call.to, data: call.data }, blockHex]);
        sequential.push(typeof res === "string" && res.startsWith("0x") ? res as Hex : null);
      } catch (error) {
        if (error instanceof Error && /execution reverted|revert/iu.test(error.message)) {
          sequential.push(null);
          continue;
        }
        throw new Error(
          `Batch and sequential eth_call failed on ${this.chain}: ${sanitizeErrorMessage(errors.join("; "), this.endpoints)}`,
        );
      }
    }
    return sequential;
  }
}

class SolanaPinnedChainClient {
  readonly endpoints: readonly ProviderEndpoint[];
  pin: ChainBlockPin | null = null;
  private reqId = 0;

  constructor(endpoints: readonly ProviderEndpoint[]) {
    this.endpoints = endpoints;
  }

  async initializePin(): Promise<ChainBlockPin> {
    if (this.pin) return this.pin;
    const slot = await this.rpc<number>("getSlot", [{ commitment: "finalized" }]);
    if (!Number.isSafeInteger(slot) || slot <= 0) {
      throw new Error(`Invalid Solana finalized slot: ${String(slot)}`);
    }
    let timestamp = new Date().toISOString();
    try {
      const blockTime = await this.rpc<number | null>("getBlockTime", [slot]);
      if (typeof blockTime === "number" && Number.isFinite(blockTime) && blockTime > 0) {
        timestamp = new Date(blockTime * 1000).toISOString();
      }
    } catch {
      // Some pruned providers omit getBlockTime for very recent slots; keep UTC run clock.
    }
    this.pin = {
      chain: "solana",
      protocol: "solana",
      blockNumber: slot,
      blockHash: null,
      timestamp,
      blockTag: "finalized",
      provider: this.endpoints[0]?.label ?? "solana",
    };
    return this.pin;
  }

  async rpc<T = unknown>(method: string, params: unknown[]): Promise<T> {
    const errors: string[] = [];
    for (const endpoint of this.endpoints) {
      try {
        const id = ++this.reqId;
        const raw = await postJsonRpc(endpoint, { jsonrpc: "2.0", id, method, params }, 25_000) as {
          result?: T;
          error?: { code?: number; message?: string };
        };
        if (raw.error) {
          throw new Error(`Solana RPC error ${raw.error.code ?? "?"}: ${raw.error.message ?? "unknown"}`);
        }
        if (!Object.hasOwn(raw, "result")) throw new Error("Missing Solana RPC result");
        return raw.result as T;
      } catch (error) {
        errors.push(`${endpoint.label}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    throw new Error(
      `All Solana RPC providers failed for ${method}: ${sanitizeErrorMessage(errors.join("; "), this.endpoints)}`,
    );
  }

  async getAccountInfo(pubkey: string, encoding: "base64" | "jsonParsed"): Promise<{
    slot: number;
    value: { executable: boolean; owner: string; data: unknown } | null;
  }> {
    const res = await this.rpc<{
      context: { slot: number };
      value: { executable: boolean; owner: string; data: unknown } | null;
    }>("getAccountInfo", [pubkey, { encoding, commitment: "finalized" }]);
    return { slot: res.context.slot, value: res.value };
  }

  async getMultipleAccountsBase64(pubkeys: readonly string[]): Promise<{
    slot: number;
    accounts: Array<Buffer | null>;
  }> {
    const CHUNK = 90;
    const accounts: Array<Buffer | null> = [];
    let latestSlot = 0;
    for (let start = 0; start < pubkeys.length; start += CHUNK) {
      const slice = pubkeys.slice(start, start + CHUNK);
      const res = await this.rpc<{
        context: { slot: number };
        value: Array<{ data: [string, string] } | null>;
      }>("getMultipleAccounts", [slice, { encoding: "base64", commitment: "finalized" }]);
      latestSlot = Math.max(latestSlot, res.context.slot);
      for (const acc of res.value) {
        accounts.push(acc?.data?.[0] ? Buffer.from(acc.data[0], "base64") : null);
      }
    }
    return { slot: latestSlot, accounts };
  }
}

// ---------------------------------------------------------------------------
// LayerZero Metadata Catalog (Paxos DVN Addresses + Mainnet V2 EIDs)
// ---------------------------------------------------------------------------

interface LayerZeroMetadataCatalog {
  readonly mainnetEids: readonly { readonly eid: number; readonly chainKey: string }[];
  readonly paxosDvnByChain: Readonly<Record<string, string>>;
}

async function fetchLayerZeroMetadata(): Promise<LayerZeroMetadataCatalog> {
  const response = await fetch(LAYERZERO_METADATA_URL, {
    headers: { "User-Agent": "Pharos bridge-outsider-reach verifier (https://pharos.watch)" },
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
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
      for (const [addr, info] of Object.entries(chainInfo.dvns)) {
        if (/^paxos$/iu.test((info.canonicalName ?? "").trim())) {
          paxosDvnByChain[chainKey] = chainKey === "solana" ? addr : addr.toLowerCase();
        }
      }
    }
  }
  mainnetEids.sort((a, b) => a.eid - b.eid);
  if (mainnetEids.length < 50) {
    throw new Error(`LayerZero metadata returned unexpectedly few mainnet EIDs (${mainnetEids.length})`);
  }
  return { mainnetEids, paxosDvnByChain };
}

// ---------------------------------------------------------------------------
// Per-Kind On-Chain Verifiers (Fail-Closed)
// ---------------------------------------------------------------------------

interface VerificationRuntime {
  readonly localEnv: Readonly<Record<string, string>>;
  readonly escrowDriftPct: number;
  readonly mintLimitDriftPct: number;
  readonly evmClients: Map<string, Promise<EvmPinnedChainClient>>;
  solanaClientPromise: Promise<SolanaPinnedChainClient> | null;
  lzMetadataPromise: Promise<LayerZeroMetadataCatalog> | null;
  readonly lzEvmMemo: Map<string, Promise<LzVerificationOutcome>>;
  readonly lzSolanaMemo: Map<string, Promise<LzVerificationOutcome>>;
  readonly pathEvmMemo: Map<string, Promise<PathEvmBaseOutcome>>;
  readonly pathSolanaMemo: Map<string, Promise<PathSolanaOutcome>>;
}

interface LzVerificationOutcome {
  readonly pin: ChainBlockPin;
  readonly activePeers: readonly { readonly eid: number; readonly chainKey: string }[];
  readonly verifiedPaxosDvn: string;
  readonly failedPeers: readonly string[];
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
      const endpoints = await resolveChainProviders(chain, rt.localEnv);
      const client = new EvmPinnedChainClient(chain, endpoints);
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
      const endpoints = await resolveChainProviders("solana", rt.localEnv);
      const client = new SolanaPinnedChainClient(endpoints);
      await client.initializePin();
      return client;
    })();
  }
  return rt.solanaClientPromise;
}

function getLzMetadata(rt: VerificationRuntime): Promise<LayerZeroMetadataCatalog> {
  if (!rt.lzMetadataPromise) {
    rt.lzMetadataPromise = fetchLayerZeroMetadata();
  }
  return rt.lzMetadataPromise;
}

async function verifyEscrowRecord(
  record: DiscoveredReachRecord,
  rt: VerificationRuntime,
): Promise<VerificationResult> {
  const reach = record.reach;
  if (reach.kind !== "escrow") throw new Error("Expected escrow record");
  const { chain, address: tokenAddress } = parseRouteRef(reach.routeRef);
  const escrowAddress = extractEvmAddressFromSources(reach.sources)
    ?? (record.control.controllerChain === chain && record.control.controllerAddress?.startsWith("0x")
      ? record.control.controllerAddress.toLowerCase() as Address
      : null);

  if (!escrowAddress) {
    return makeFailure(record, "escrow-erc20", chain, null, null, "unsupported-target",
      "Could not resolve EVM escrow address from sources or controllerAddress");
  }
  if (record.control.capabilities.includes("bridge-mint")) {
    return makeFailure(record, "escrow-erc20", chain, escrowAddress, null, "invariant-violation",
      "Escrow record attached to a control with bridge-mint capability");
  }

  let client: EvmPinnedChainClient;
  let pin: ChainBlockPin;
  try {
    client = await getEvmClient(rt, chain);
    pin = await client.initializePin();
  } catch (error) {
    return makeFailure(record, "escrow-erc20", chain, escrowAddress, null, "rpc-error",
      error instanceof Error ? error.message : String(error));
  }

  try {
    const code = await client.getCode(escrowAddress);
    if (code === "0x") {
      return makeFailure(record, "escrow-erc20", chain, escrowAddress, pin, "invariant-violation",
        `Escrow address ${escrowAddress} has empty bytecode at block ${pin.blockNumber}`);
    }

    // Contract-family invariants so we never blindly read an upgraded minting contract as an escrow.
    const checkNotes: Record<string, unknown> = { escrowAddress, tokenAddress };
    const evidenceText = `${record.control.label} ${reach.evidence}`;
    if (/approvalRequired/iu.test(evidenceText)) {
      const approvalRequired = await client.callContract<boolean>(escrowAddress, LZ_OFT_ADAPTER_ABI, "approvalRequired");
      const oftToken = await client.callContract<Address>(escrowAddress, LZ_OFT_ADAPTER_ABI, "token");
      checkNotes.approvalRequired = approvalRequired;
      checkNotes.oftToken = oftToken.toLowerCase();
      if (!approvalRequired) {
        return makeFailure(record, "escrow-oft-adapter", chain, escrowAddress, pin, "invariant-violation",
          `LayerZero adapter ${escrowAddress} returned approvalRequired() = false (may now mint/burn instead of lock/release)`);
      }
      if (oftToken.toLowerCase() !== tokenAddress.toLowerCase()) {
        return makeFailure(record, "escrow-oft-adapter", chain, escrowAddress, pin, "invariant-violation",
          `LayerZero adapter token() ${oftToken} does not match routeRef ${tokenAddress}`);
      }
    } else if (/Wormhole NTT|locking mode/iu.test(evidenceText)) {
      const mode = await client.callContract<number>(escrowAddress, NTT_MANAGER_ABI, "mode");
      const nttToken = await client.callContract<Address>(escrowAddress, NTT_MANAGER_ABI, "token");
      checkNotes.nttMode = mode;
      checkNotes.nttToken = nttToken.toLowerCase();
      if (Number(mode) !== 0) {
        return makeFailure(record, "escrow-wormhole-ntt", chain, escrowAddress, pin, "invariant-violation",
          `Wormhole NTT manager ${escrowAddress} mode() = ${mode}, expected 0 (LOCKING)`);
      }
      if (nttToken.toLowerCase() !== tokenAddress.toLowerCase()) {
        return makeFailure(record, "escrow-wormhole-ntt", chain, escrowAddress, pin, "invariant-violation",
          `Wormhole NTT token() ${nttToken} does not match routeRef ${tokenAddress}`);
      }
    } else if (/CCIP pool .* is a lock-release pool/iu.test(reach.evidence)) {
      const [typeAndVersion, poolToken] = await Promise.all([
        client.callContract<string>(escrowAddress, CCIP_POOL_ABI, "typeAndVersion"),
        client.callContract<Address>(escrowAddress, CCIP_POOL_ABI, "getToken"),
      ]);
      checkNotes.ccipTypeAndVersion = typeAndVersion;
      checkNotes.ccipToken = poolToken.toLowerCase();
      if (!/LockRelease/iu.test(typeAndVersion)) {
        return makeFailure(record, "escrow-ccip-lock-release", chain, escrowAddress, pin, "invariant-violation",
          `CCIP pool ${escrowAddress} typeAndVersion() = "${typeAndVersion}", expected LockRelease`);
      }
      if (poolToken.toLowerCase() !== tokenAddress.toLowerCase()) {
        return makeFailure(record, "escrow-ccip-lock-release", chain, escrowAddress, pin, "invariant-violation",
          `CCIP pool getToken() ${poolToken} does not match routeRef ${tokenAddress}`);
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
        verifier: "escrow-erc20",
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

    const proposedRecord: OutsiderReachRecord = {
      ...reach,
      heldTokens: observedHeld,
      observedAt,
      observedBlock: pin.blockNumber,
      evidence: updateEvidenceText(reach.evidence, reach.observedBlock, pin.blockNumber, reach.heldTokens, observedHeld),
    };
    return {
      assetId: record.assetId,
      controlId: record.control.id,
      routeRef: reach.routeRef,
      kind: reach.kind,
      verifier: "escrow-erc20",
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
    return makeFailure(record, "escrow-erc20", chain, escrowAddress, pin, "selector-or-decode-error",
      error instanceof Error ? error.message : String(error));
  }
}

async function verifyMintLimitRecord(
  record: DiscoveredReachRecord,
  rt: VerificationRuntime,
): Promise<VerificationResult> {
  const reach = record.reach;
  if (reach.kind !== "mint-limit") throw new Error("Expected mint-limit record");
  const { chain, address: tokenAddress } = parseRouteRef(reach.routeRef);
  const sourceAddress = extractEvmAddressFromSources(reach.sources);
  const controllerAddr = record.control.controllerChain === chain && record.control.controllerAddress?.startsWith("0x")
    ? record.control.controllerAddress.toLowerCase() as Address
    : null;
  const targetAddress = sourceAddress ?? controllerAddr;
  if (!targetAddress) {
    return makeFailure(record, "mint-limit", chain, null, null, "unsupported-target",
      "Could not resolve EVM bridge contract address from sources or controllerAddress");
  }

  let client: EvmPinnedChainClient;
  let pin: ChainBlockPin;
  try {
    client = await getEvmClient(rt, chain);
    pin = await client.initializePin();
  } catch (error) {
    return makeFailure(record, "mint-limit", chain, targetAddress, null, "rpc-error",
      error instanceof Error ? error.message : String(error));
  }

  const labelAndEvidence = `${record.control.label} ${reach.evidence}`;
  let verifier = "mint-limit-unknown";
  try {
    const code = await client.getCode(targetAddress);
    if (code === "0x") {
      return makeFailure(record, "mint-limit", chain, targetAddress, pin, "invariant-violation",
        `Mint-limit contract ${targetAddress} has empty bytecode at block ${pin.blockNumber}`);
    }
    const decimals = Number(await client.callContract<number>(tokenAddress as Address, ERC20_ABI, "decimals"));
    let capacityTokens: number;
    let refillTokensPerSec: number;
    const details: Record<string, unknown> = { tokenAddress, targetAddress, decimals };

    if (/Agora|MintBurnOFTAdapter/iu.test(labelAndEvidence)) {
      verifier = "mint-limit-agora-oft";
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
          `Agora adapter token() ${adapterToken} does not match routeRef ${tokenAddress}`);
      }
      if (exemptMembers.length > 0) {
        return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
          `Agora adapter has ${exemptMembers.length} rate-limit exempt member(s): ${exemptMembers.join(", ")}`);
      }
      if (inbound.window <= 0n || inbound.limit <= 0n) {
        return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
          `Agora inbound rate limit is disabled or zero (limit=${inbound.limit}, window=${inbound.window})`);
      }
      capacityTokens = roundLimitTokens(inbound.limit, decimals);
      refillTokensPerSec = roundRefillRate(capacityTokens / Number(inbound.window));
    } else if (/Wormhole NTT/iu.test(labelAndEvidence)) {
      verifier = "mint-limit-wormhole-ntt";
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
          `Wormhole NTT manager mode() = ${mode}, expected 1 (BURNING)`);
      }
      if (nttToken.toLowerCase() !== tokenAddress.toLowerCase()) {
        return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
          `Wormhole NTT token() ${nttToken} does not match routeRef ${tokenAddress}`);
      }
      if (duration <= 0n) {
        return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
          `Wormhole NTT rateLimitDuration() = ${duration}`);
      }

      const peerCalls = WORMHOLE_MAINNET_CHAIN_IDS.map((whId) => ({
        to: targetAddress,
        data: encodeFunctionData({ abi: NTT_MANAGER_ABI, functionName: "getPeer", args: [whId] }),
      }));
      const peerReturns = await client.batchEthCalls(peerCalls);
      const activeChainIds: number[] = [];
      for (let i = 0; i < WORMHOLE_MAINNET_CHAIN_IDS.length; i += 1) {
        const rawHex = peerReturns[i];
        if (!rawHex || rawHex === "0x") continue;
        const decoded = decodeFunctionResult({
          abi: NTT_MANAGER_ABI,
          functionName: "getPeer",
          data: rawHex,
        }) as { peerAddress: Hex };
        if (decoded.peerAddress !== zeroHash) {
          activeChainIds.push(WORMHOLE_MAINNET_CHAIN_IDS[i]!);
        }
      }
      if (activeChainIds.length === 0) {
        return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
          "Wormhole NTT manager returned 0 active peers across canonical Wormhole chain IDs");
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
            `Missing getInboundLimitParams(${whId}) response`);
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
    } else if (/MasterMinter|minterAllowance/iu.test(labelAndEvidence) && /CCIP/iu.test(labelAndEvidence)) {
      verifier = "mint-limit-ccip-master-minter";
      const [poolToken, supportedChains, isMinter, allowance] = await Promise.all([
        client.callContract<Address>(targetAddress, CCIP_POOL_ABI, "getToken"),
        client.callContract<readonly bigint[]>(targetAddress, CCIP_POOL_ABI, "getSupportedChains"),
        client.callContract<boolean>(tokenAddress as Address, ERC20_ABI, "isMinter", [targetAddress]),
        client.callContract<bigint>(tokenAddress as Address, ERC20_ABI, "minterAllowance", [targetAddress]),
      ]);
      details.poolToken = poolToken.toLowerCase();
      details.supportedChains = supportedChains.map(String);
      details.isMinter = isMinter;
      details.minterAllowanceRaw = allowance.toString();

      if (poolToken.toLowerCase() !== tokenAddress.toLowerCase()) {
        return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
          `CCIP pool getToken() ${poolToken} does not match routeRef ${tokenAddress}`);
      }
      if (supportedChains.length === 0) {
        return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
          "CCIP pool returned 0 supported chains");
      }
      if (!isMinter) {
        return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
          `CCIP pool ${targetAddress} isMinter() returned false on ${tokenAddress}`);
      }
      capacityTokens = roundLimitTokens(allowance, decimals);
      refillTokensPerSec = 0;
    } else if (/CCIP/iu.test(labelAndEvidence)) {
      verifier = "mint-limit-ccip-rate-limiter";
      const [poolToken, supportedChains] = await Promise.all([
        client.callContract<Address>(targetAddress, CCIP_POOL_ABI, "getToken"),
        client.callContract<readonly bigint[]>(targetAddress, CCIP_POOL_ABI, "getSupportedChains"),
      ]);
      details.poolToken = poolToken.toLowerCase();
      details.supportedChains = supportedChains.map(String);

      if (poolToken.toLowerCase() !== tokenAddress.toLowerCase()) {
        return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
          `CCIP pool getToken() ${poolToken} does not match routeRef ${tokenAddress}`);
      }
      if (supportedChains.length === 0) {
        return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
          "CCIP pool returned 0 supported chains");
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
            `CCIP inbound rate limiter is DISABLED for remote chain selector ${selector.toString()}`);
        }
        sumCapacity += state.capacity;
        sumRate += state.rate;
      }
      details.chainStates = chainStates;
      capacityTokens = roundLimitTokens(sumCapacity, decimals);
      refillTokensPerSec = roundRefillRate(Number(formatUnits(sumRate, decimals)));
    } else if (/global credit limit|Parallel|USDp/iu.test(labelAndEvidence)) {
      verifier = "mint-limit-parallel-credit";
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
          `Bridge module getPrincipalToken() ${principalToken} does not match routeRef ${tokenAddress}`);
      }
      if (dailyLimit <= 0n || globalLimit < dailyLimit) {
        return makeFailure(record, verifier, chain, targetAddress, pin, "invariant-violation",
          `Unexpected Parallel bridge limits (daily=${dailyLimit}, global=${globalLimit})`);
      }
      capacityTokens = roundLimitTokens(dailyLimit, decimals);
      refillTokensPerSec = roundRefillRate(capacityTokens / DAY_SEC);
    } else {
      return makeFailure(record, verifier, chain, targetAddress, pin, "unsupported-target",
        `No registered mint-limit verifier matches control "${record.control.id}"`);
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
      evidence: updateEvidenceText(reach.evidence, reach.observedBlock, pin.blockNumber),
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
      error instanceof Error ? error.message : String(error));
  }
}

function resolveLayerZeroTargetOnChain(record: DiscoveredReachRecord, targetChain: string): string | null {
  const isLzControl = (ctrl: BridgeRouteControl) => /layerzero|oft/iu.test(`${ctrl.id} ${ctrl.label}`);
  // Prefer the control whose own controllerChain matches targetChain (critical for cross-chain PAXG entries).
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
    const endpoint = await client.callContract<Address>(adapterAddress, LZ_OFT_ADAPTER_ABI, "endpoint");
    const epCode = await client.getCode(endpoint);
    if (epCode === "0x") {
      throw new Error(`LayerZero endpoint ${endpoint} returned by ${adapterAddress} has empty bytecode`);
    }

    const peerCalls = metadata.mainnetEids.map(({ eid }) => ({
      to: adapterAddress,
      data: encodeFunctionData({ abi: LZ_OFT_ADAPTER_ABI, functionName: "peers", args: [eid] }),
    }));
    const peerReturns = await client.batchEthCalls(peerCalls);
    const activePeers: Array<{ eid: number; chainKey: string }> = [];
    for (let i = 0; i < metadata.mainnetEids.length; i += 1) {
      const hex = peerReturns[i];
      if (!hex || hex === "0x") continue;
      const peer = decodeFunctionResult({ abi: LZ_OFT_ADAPTER_ABI, functionName: "peers", data: hex }) as Hex;
      if (peer !== zeroHash) activePeers.push(metadata.mainnetEids[i]!);
    }

    const failedPeers: string[] = [];
    for (const peer of activePeers) {
      const [recvLib] = await client.callContract<readonly [Address, boolean]>(
        endpoint, LZ_ENDPOINT_ABI, "getReceiveLibrary", [adapterAddress, peer.eid],
      );
      const cfgBytes = await client.callContract<Hex>(
        endpoint, LZ_ENDPOINT_ABI, "getConfig", [adapterAddress, recvLib, peer.eid, 2],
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
      if (uln.optionalDVNThreshold !== 0) {
        failedPeers.push(`${peer.chainKey}(${peer.eid}): optionalDVNThreshold=${uln.optionalDVNThreshold}`);
      } else if (!requiredLower.includes(expectedPaxosDvn.toLowerCase())) {
        failedPeers.push(`${peer.chainKey}(${peer.eid}): missing Paxos DVN ${expectedPaxosDvn}`);
      }
    }

    return { pin, activePeers, verifiedPaxosDvn: expectedPaxosDvn, failedPeers };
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

    const oftStoreBytes = base58Decode(oftStorePubkey);
    const peerPdas = metadata.mainnetEids.map(({ eid }) => {
      const eidBuf = Buffer.alloc(4);
      eidBuf.writeUInt32BE(eid);
      return findSolanaPda([Buffer.from("Peer"), oftStoreBytes, eidBuf], SOLANA_PAXOS_OFT_PROGRAM);
    });
    const { slot: peerSlot, accounts: peerAccounts } = await client.getMultipleAccountsBase64(peerPdas);
    const activePeers: Array<{ eid: number; chainKey: string }> = [];
    for (let i = 0; i < metadata.mainnetEids.length; i += 1) {
      const raw = peerAccounts[i];
      if (!raw || raw.length < 40) continue;
      const peerBytes = raw.subarray(8, 40);
      if (peerBytes.some((byte) => byte !== 0)) {
        activePeers.push(metadata.mainnetEids[i]!);
      }
    }

    const recvCfgPdas = activePeers.map(({ eid }) => {
      const eidBuf = Buffer.alloc(4);
      eidBuf.writeUInt32BE(eid);
      return findSolanaPda([Buffer.from("ReceiveConfig"), eidBuf, oftStoreBytes], SOLANA_LZ_RECEIVE_ULN_302);
    });
    const { slot: cfgSlot, accounts: cfgAccounts } = await client.getMultipleAccountsBase64(recvCfgPdas);
    const failedPeers: string[] = [];
    for (let i = 0; i < activePeers.length; i += 1) {
      const peer = activePeers[i]!;
      const raw = cfgAccounts[i];
      if (!raw) {
        failedPeers.push(`${peer.chainKey}(${peer.eid}): missing ReceiveConfig PDA`);
        continue;
      }
      const cfg = decodeSolanaUlnReceiveConfig(raw);
      if (cfg.optionalDvnThreshold !== 0) {
        failedPeers.push(`${peer.chainKey}(${peer.eid}): optionalDvnThreshold=${cfg.optionalDvnThreshold}`);
      } else if (!cfg.requiredDvns.includes(expectedPaxosDvn)) {
        failedPeers.push(`${peer.chainKey}(${peer.eid}): missing Paxos DVN ${expectedPaxosDvn}`);
      }
    }

    const observedSlot = Math.max(pin.blockNumber, peerSlot, cfgSlot);
    return {
      pin: { ...pin, blockNumber: observedSlot },
      activePeers,
      verifiedPaxosDvn: expectedPaxosDvn,
      failedPeers,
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

async function verifyPathSolanaProgram(
  rt: VerificationRuntime,
  programId: string,
): Promise<PathSolanaOutcome> {
  const cached = rt.pathSolanaMemo.get(programId);
  if (cached) return cached;

  const task = (async (): Promise<PathSolanaOutcome> => {
    const client = await getSolanaClient(rt);
    const pin = await client.initializePin();
    const acc = await client.getAccountInfo(programId, "jsonParsed");
    if (!acc.value) {
      throw new Error(`Solana PATH program ${programId} not found`);
    }
    const parsedData = acc.value.data as { parsed?: { info?: { programData?: string } } } | null;
    const programData = parsedData?.parsed?.info?.programData ?? null;
    let upgradeAuthority: string | null = null;
    let observedSlot = Math.max(pin.blockNumber, acc.slot);
    if (programData) {
      const pdAcc = await client.getAccountInfo(programData, "jsonParsed");
      observedSlot = Math.max(observedSlot, pdAcc.slot);
      const pdParsed = pdAcc.value?.data as { parsed?: { info?: { authority?: string | null } } } | null;
      upgradeAuthority = pdParsed?.parsed?.info?.authority ?? null;
    }
    return {
      pin: { ...pin, blockNumber: observedSlot },
      executable: acc.value.executable,
      owner: acc.value.owner,
      programData,
      upgradeAuthority,
    };
  })();

  rt.pathSolanaMemo.set(programId, task);
  return task;
}

async function verifyIssuerSignatureRecord(
  record: DiscoveredReachRecord,
  rt: VerificationRuntime,
): Promise<VerificationResult> {
  const reach = record.reach;
  if (reach.kind !== "issuer-signature") throw new Error("Expected issuer-signature record");
  const { chain, address: tokenAddress } = parseRouteRef(reach.routeRef);

  // 1. Static reviewed-link check against BRIDGE_ISSUER_SIGNERS.
  const signerEntry = BRIDGE_ISSUER_SIGNERS[reach.signer as BridgeIssuerSigner];
  if (!signerEntry || !signerEntry.assetIds.includes(record.assetId)) {
    return makeFailure(record, "issuer-signature-registry", chain, null, null, "invariant-violation",
      `Signer "${reach.signer}" is not linked to ${record.assetId} in BRIDGE_ISSUER_SIGNERS`);
  }

  const controlIdentity = `${record.control.id} ${record.control.label}`;
  const isPath = /-path-|\bPATH\b/u.test(controlIdentity);
  const isLayerZero = !isPath && /layerzero|oft/iu.test(`${controlIdentity} ${reach.evidence}`);

  if (isPath && chain !== "solana") {
    const messengerAddress = extractEvmAddressFromSources(reach.sources);
    if (!messengerAddress) {
      return makeFailure(record, "issuer-signature-paxos-path-evm", chain, null, null, "unsupported-target",
        "Could not resolve Paxos PATH EVM messenger address from sources");
    }
    try {
      const [base, client] = await Promise.all([
        verifyPathEvmMessengerBase(rt, chain, messengerAddress),
        getEvmClient(rt, chain),
      ]);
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
        return makeFailure(record, "issuer-signature-paxos-path-evm", chain, messengerAddress, base.pin,
          "invariant-violation", `PATH defaultAdmin() ${base.defaultAdmin} != expected ${expectedAdmin}`, details);
      }
      if (!isRegistered) {
        return makeFailure(record, "issuer-signature-paxos-path-evm", chain, messengerAddress, base.pin,
          "invariant-violation", `Token ${tokenAddress} is not registered on PATH messenger ${messengerAddress}`, details);
      }
      if (base.witnessRole === zeroHash || base.attestorRole === zeroHash
        || !roleAdminValid(base.witnessAdmin) || !roleAdminValid(base.attestorAdmin)) {
        return makeFailure(record, "issuer-signature-paxos-path-evm", chain, messengerAddress, base.pin,
          "invariant-violation", "PATH witness/attestor role administration drifted from Paxos admin hierarchy", details);
      }
      return makeVerifiedIssuerSignature(record, "issuer-signature-paxos-path-evm", chain, messengerAddress, base.pin, details);
    } catch (error) {
      return makeFailure(record, "issuer-signature-paxos-path-evm", chain, messengerAddress, null, "rpc-error",
        error instanceof Error ? error.message : String(error));
    }
  }

  if (isPath && chain === "solana") {
    const programId = extractSolanaAddressFromSources(reach.sources);
    if (!programId) {
      return makeFailure(record, "issuer-signature-paxos-path-solana", chain, null, null, "unsupported-target",
        "Could not resolve Paxos PATH Solana program ID from sources");
    }
    try {
      const outcome = await verifyPathSolanaProgram(rt, programId);
      const details = {
        signer: reach.signer,
        programId,
        executable: outcome.executable,
        owner: outcome.owner,
        programData: outcome.programData,
        upgradeAuthority: outcome.upgradeAuthority,
      };
      if (!outcome.executable || outcome.owner !== SOLANA_BPF_UPGRADEABLE_LOADER) {
        return makeFailure(record, "issuer-signature-paxos-path-solana", chain, programId, outcome.pin,
          "invariant-violation", `PATH Solana program ${programId} is not executable under BPFLoaderUpgradeable`, details);
      }
      if (record.control.controllerAddress && outcome.upgradeAuthority !== record.control.controllerAddress) {
        return makeFailure(record, "issuer-signature-paxos-path-solana", chain, programId, outcome.pin,
          "invariant-violation",
          `PATH Solana upgrade authority ${outcome.upgradeAuthority ?? "null"} != expected ${record.control.controllerAddress}`,
          details);
      }
      return makeVerifiedIssuerSignature(record, "issuer-signature-paxos-path-solana", chain, programId, outcome.pin, details);
    } catch (error) {
      return makeFailure(record, "issuer-signature-paxos-path-solana", chain, programId, null, "rpc-error",
        error instanceof Error ? error.message : String(error));
    }
  }

  if (isLayerZero && chain !== "solana") {
    const adapterAddress = resolveLayerZeroTargetOnChain(record, chain);
    if (!adapterAddress || !adapterAddress.startsWith("0x")) {
      return makeFailure(record, "issuer-signature-layerzero-evm", chain, null, null, "unsupported-target",
        `Could not resolve LayerZero EVM adapter for ${record.assetId} on ${chain}`);
    }
    try {
      const outcome = await verifyLayerZeroEvmAdapter(rt, chain, adapterAddress as Address);
      const details = {
        signer: reach.signer,
        adapterAddress,
        verifiedPaxosDvn: outcome.verifiedPaxosDvn,
        activePeerCount: outcome.activePeers.length,
        activePeers: outcome.activePeers.map((peer) => `${peer.chainKey}(${peer.eid})`),
        failedPeers: outcome.failedPeers,
      };
      if (outcome.activePeers.length === 0) {
        return makeFailure(record, "issuer-signature-layerzero-evm", chain, adapterAddress, outcome.pin,
          "invariant-violation", `LayerZero adapter ${adapterAddress} returned 0 active peers`, details);
      }
      if (outcome.failedPeers.length > 0) {
        return makeFailure(record, "issuer-signature-layerzero-evm", chain, adapterAddress, outcome.pin,
          "invariant-violation", `Paxos DVN verification failed on peers: ${outcome.failedPeers.join("; ")}`, details);
      }
      return makeVerifiedIssuerSignature(record, "issuer-signature-layerzero-evm", chain, adapterAddress, outcome.pin, details);
    } catch (error) {
      return makeFailure(record, "issuer-signature-layerzero-evm", chain, adapterAddress, null, "rpc-error",
        error instanceof Error ? error.message : String(error));
    }
  }

  if (isLayerZero && chain === "solana") {
    const oftStore = resolveLayerZeroTargetOnChain(record, "solana");
    if (!oftStore) {
      return makeFailure(record, "issuer-signature-layerzero-solana", chain, null, null, "unsupported-target",
        `Could not resolve Solana OFT store for ${record.assetId}`);
    }
    try {
      const outcome = await verifyLayerZeroSolanaOftStore(rt, oftStore);
      const details = {
        signer: reach.signer,
        oftStore,
        verifiedPaxosDvn: outcome.verifiedPaxosDvn,
        activePeerCount: outcome.activePeers.length,
        activePeers: outcome.activePeers.map((peer) => `${peer.chainKey}(${peer.eid})`),
        failedPeers: outcome.failedPeers,
      };
      if (outcome.activePeers.length === 0) {
        return makeFailure(record, "issuer-signature-layerzero-solana", chain, oftStore, outcome.pin,
          "invariant-violation", `Solana OFT store ${oftStore} returned 0 active peers`, details);
      }
      if (outcome.failedPeers.length > 0) {
        return makeFailure(record, "issuer-signature-layerzero-solana", chain, oftStore, outcome.pin,
          "invariant-violation", `Solana Paxos DVN verification failed on peers: ${outcome.failedPeers.join("; ")}`, details);
      }
      return makeVerifiedIssuerSignature(record, "issuer-signature-layerzero-solana", chain, oftStore, outcome.pin, details);
    } catch (error) {
      return makeFailure(record, "issuer-signature-layerzero-solana", chain, oftStore, null, "rpc-error",
        error instanceof Error ? error.message : String(error));
    }
  }

  return makeFailure(record, "issuer-signature-unknown", chain, null, null, "unsupported-target",
    `No issuer-signature verifier matches control "${record.control.id}"`);
}

function makeVerifiedIssuerSignature(
  record: DiscoveredReachRecord,
  verifier: string,
  chain: string,
  targetAddress: string,
  pin: ChainBlockPin,
  details: Record<string, unknown>,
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
    evidence: updateEvidenceText(record.reach.evidence, record.reach.observedBlock, pin.blockNumber),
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
    reason,
    daysUntilExpiry: record.daysUntilExpiry,
    expiresAt: record.expiresAtIso,
    pin,
    diff: null,
    details,
    proposedRecord: null,
    written: false,
  };
}

// ---------------------------------------------------------------------------
// File Persistence (--execute only, schema-validated before write)
// ---------------------------------------------------------------------------

export function applyVerifiedUpdatesToRiskReviewFiles(
  records: readonly DiscoveredReachRecord[],
  results: readonly VerificationResult[],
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

  const writtenKeys = new Set<string>();
  for (const [filePath, updates] of byFile.entries()) {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as {
      bridgeRouteRisk?: { controls?: BridgeRouteControl[] };
    };
    if (!raw.bridgeRouteRisk?.controls) continue;
    for (const { record, proposed } of updates) {
      const control = raw.bridgeRouteRisk.controls[record.controlIndex];
      if (!control || control.id !== record.control.id || !control.outsiderReach?.[record.reachIndex]) {
        throw new Error(`Refusing write: control/reach index mismatch in ${filePath} for ${record.control.id}`);
      }
      control.outsiderReach[record.reachIndex] = proposed;
    }
    // Validate updated bridgeRouteRisk against canonical Zod schema before touching disk.
    BridgeRouteRiskProfileSchema.parse(raw.bridgeRouteRisk);
    writeFileSync(filePath, `${JSON.stringify(raw, null, 2)}\n`);
    for (const { record } of updates) {
      writtenKeys.add(`${record.assetId}:${record.controlIndex}:${record.reachIndex}`);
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

async function runRefresh(options: CliOptions): Promise<{ report: RefreshReport; exitCode: number }> {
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

  const rt: VerificationRuntime = {
    localEnv: loadLocalEnv(),
    escrowDriftPct: options.escrowDriftPct,
    mintLimitDriftPct: options.mintLimitDriftPct,
    evmClients: new Map(),
    solanaClientPromise: null,
    lzMetadataPromise: null,
    lzEvmMemo: new Map(),
    lzSolanaMemo: new Map(),
    pathEvmMemo: new Map(),
    pathSolanaMemo: new Map(),
  };

  const rawResults = await mapWithConcurrency(selected, options.concurrency, async (record) => {
    switch (record.reach.kind) {
      case "escrow":
        return verifyEscrowRecord(record, rt);
      case "mint-limit":
        return verifyMintLimitRecord(record, rt);
      case "issuer-signature":
        return verifyIssuerSignatureRecord(record, rt);
    }
  });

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
      pins[chain] = { error: error instanceof Error ? error.message : String(error) };
    }
  }
  if (rt.solanaClientPromise) {
    try {
      const solClient = await rt.solanaClientPromise;
      if (solClient.pin) pins.solana = solClient.pin;
    } catch (error) {
      pins.solana = { error: error instanceof Error ? error.message : String(error) };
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

  return { report, exitCode: failed > 0 ? 1 : 0 };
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

  const { report, exitCode } = await runRefresh(options);
  const jsonOutput = `${JSON.stringify(report, null, 2)}\n`;
  if (options.outPath) {
    writeFileResolved(options.outPath, jsonOutput);
  }
  if (options.json) {
    process.stdout.write(jsonOutput);
  } else {
    process.stdout.write(renderHumanSummary(report));
  }
  if (exitCode !== 0) process.exitCode = exitCode;
}, { label: "refresh-bridge-outsider-reach", usage: USAGE });
