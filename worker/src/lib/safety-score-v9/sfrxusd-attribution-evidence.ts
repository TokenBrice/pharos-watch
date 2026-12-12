import { z } from "zod";
import { keccak256, toFunctionSelector } from "viem/utils";
import { PUBLIC_RPC_URLS, SUPPLY_RPC_DEFAULTS } from "@shared/lib/chain-rpc-registry";
import { HYPEREVM_HISTORY_RPC_URL } from "@shared/lib/evm-rpc-capabilities";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { throwIfAborted } from "../abort";
import { decodeAbiWordAt, decodeStrictAddressWord, decodeUint256Word } from "../evm-abi-codec";
import {
  fetchEvmBlockHeader, fetchEvmCodeAtBlock, fetchEvmMulticall3Aggregate3AtBlock,
  fetchEvmCallHexAtBlock, fetchEvmStorageAtBlock, resolveClosestBlockAtOrBeforeTimestamp,
} from "../evm-rpc";
import { DECIMALS_SELECTOR, TOTAL_SUPPLY_SELECTOR, encodeAddress, encodeBalanceOfCallData, encodeUint256 } from "../evm-selectors";
import { EIP1967_IMPLEMENTATION_SLOT } from "../reserve-observation/onchain-identity";
import { decodeEvmAddress, decodeEvmUint256 } from "./supply-observation-primitives";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { sha256HexFromBytes } from "@shared/lib/sha256";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { parseIsoDateOrUtcInstantSec } from "@shared/types/date-primitives";
import { safetyScoreV9TransferDeploymentKey } from "@shared/types/safety-score-v9-transfer-overlays";
import { UnixSecondsSchema } from "@shared/types/safety-schema-primitives";
import { USER_AGENT } from "../constants";
import { fetchBinaryWithRetry } from "../fetch-retry";
import { parseJson } from "../json-parse";
import type { SafetyScoreV9TransferMaterialityObservation } from "./transfer-materiality";

const ASSET_ID = "sfrxusd-frax";
const SHEET_URL = "https://api.frax.finance/v2/sfrxusd/balance-sheet/latest";
const FRAX_SOURCE = "https://github.com/FraxFinance/frax-oft-upgradeable/blob/5afc65dc05c1f86a79bc5e0255b8e14bfc33b7c4";
const REFERENCES = [
  FRAX_SOURCE + "/scripts/ops/V120/UpgradeV120Base.s.sol",
  FRAX_SOURCE + "/scripts/ops/V120/supply/252.manual.json",
  FRAX_SOURCE + "/contracts/modules/SupplyTrackingModule.sol",
  FRAX_SOURCE + "/contracts/FraxOFTMintableAdapterUpgradeable.sol",
  FRAX_SOURCE.replace("/blob/", "/tree/") + "/scripts/ops/V120/fraxtal/txs",
  "https://docs.frax.com/protocol/assets/frxusd/addresses",
  "https://docs.frax.com/protocol/crosschain/addresses",
  "https://docs.frax.com/protocol/crosschain/configuration",
  "https://metadata.layerzero-api.com/v1/metadata/deployments",
];

// Frax's pathway table, plus LayerZero V2 mainnet IDs for historical endpoints.
// An endpoint identifies a chain, never a token, live route, or zero balance.
const REMOTE_EIDS = new Map(Object.entries({
  arbitrum: 30110, avalanche: 30106, base: 30184, bsc: 30102, celo: 30125, hyperevm: 30367,
  ink: 30339, katana: 30375, linea: 30183, monad: 30390, optimism: 30111, plume: 30370,
  polygon: 30109, robinhood: 30416, sei: 30280, somnia: 30380, sonic: 30332, stable: 30396,
  tempo: 30410, unichain: 30320, worldchain: 30319, xlayer: 30274, zksync: 30165, solana: 30168,
  abstract: 30324, aptos: 30108, aurora: 30211, berachain: 30362, blast: 30243, mode: 30260,
  movement: 30325, "polygon-zkevm": 30158, scroll: 30214,
}));
const NATIVE = {
  ethereum: "0xcf62f905562626cfcdd2261162a51fd02fc9c5b6",
  fraxtal: "0xfc00000000000000000000000000000000000008",
};
const DETERMINISTIC_OFT = "0x00000000fd8c4b8a413a06821456801295921a71";
// The sheet identifies the Comptroller's own token and its three pool
// positions separately. New contracts require review before netting them.
// Convex Booster poolInfo(499/439) binds the two staked balances to
// their Curve pools at Ethereum block 26613832. The third LP is unstaked.
const CONVEX_VOTER = "0x989aeb4d175e16225e39e87d0d97a3360524ad80";
const POOLS = [
  { position: "0x206689daedd00c82870d616c2e49b9d601a3d292", pool: "0xf292eb6c5dcb693eaaf392d0562a01c3710e5978", index: 0,
    gauge: "0x9a356132605ad599aba34651aa2a606730bacaaa" },
  { position: "0x18574c2047a2d4786567a2c31b4f25ae291ed6bf", pool: "0xed785af60bed688baa8990cd5c4166221599a441", index: 1,
    gauge: "0x5c0b03914f68f2717d779a0211fd98c2cc45a4dd" },
  { position: "0x15e4ff94b70a8f146b4e4afd069014d126035752", pool: "0x15e4ff94b70a8f146b4e4afd069014d126035752", index: 0 },
];
const COMPTROLLER = "0x4b45d73b83686e69d08e61105fdb7f7b51f41bc1";
const COMPTROLLER_CONTRACTS = new Set([NATIVE.ethereum, ...POOLS.map(row => row.position)]);
const SUPPLY = "liability:remaining_frax_supply";
const ADDRESS = z.string().regex(/^0x[\da-f]{40}$/i).toLowerCase();
const UNSIGNED = z.string().regex(/^(0|[1-9]\d{0,77})$/).pipe(z.string().refine(value => BigInt(value) < (1n << 256n)));
const Liability = z.object({
  category: z.enum([SUPPLY, "liability:misc"]),
  chain: z.enum(["ethereum", "fraxtal"]),
  tokenSymbol: z.literal("sfrxUSD"),
  tokenAddress: ADDRESS,
  contractAddress: ADDRESS,
  address: z.union([z.literal(""), ADDRESS]),
  description: z.string().min(1).max(256),
  tokenQuantityE18: z.string().refine(value => value !== "-0" && UNSIGNED.safeParse(value.replace(/^-/, "")).success),
  error: z.never().optional(),
  errors: z.array(z.never()).optional(),
});
type Liability = z.infer<typeof Liability>;
const Sheet = z.object({
  asOfBlock: z.object({ ethereum: z.int().positive(), fraxtal: z.int().positive() }),
  liabilities: z.array(Liability).nonempty(),
  error: z.never().optional(),
  errors: z.array(z.never()).optional(),
});

// On the issuer sheet these are custody/strategy offsets, not additional
// deployments. Keep their signed rows separate even for the L1 bridge.
function isDeduction(row: Liability): boolean {
  if (row.description.startsWith("Total supply") || BigInt(row.tokenQuantityE18) > 0n) return false;
  if (row.category === SUPPLY) {
    return row.chain === "ethereum" && row.address === "0x34c0bd5877a5ee7099d0f5688d65f4bb9158bde2" &&
      row.contractAddress === row.tokenAddress;
  }
  return row.chain === "fraxtal"
    ? row.address === "0xbfc4d34db83553725ec6c768da71d2d9c1456b55" && row.contractAddress === row.tokenAddress
    : row.address === COMPTROLLER && COMPTROLLER_CONTRACTS.has(row.contractAddress);
}

function supplyChain(row: Liability, blockers: Set<string>) {
  if (row.category !== SUPPLY || row.address !== "" || row.contractAddress !== row.tokenAddress ||
    row.tokenQuantityE18.startsWith("-")) return null;
  if (row.description === `Total supply of sfrxUSD on ${row.chain}`) return row.chain;
  // Remote balances are reported on the Fraxtal token. Only the description
  // contains the destination. Never route by array position or EID alone.
  const match = /^Total supply of sfrxUSD on ([a-z0-9_]+) \(LayerZero EID ([1-9]\d{4})\)$/.exec(row.description);
  if (!match || row.chain !== "fraxtal") return null;
  const chain = match[1] === "polygon_zkevm" ? "polygon-zkevm" : match[1]!;
  const eid = Number(match[2]);
  if (REMOTE_EIDS.get(chain) === eid) return chain;
  blockers.add([...REMOTE_EIDS.values()].includes(eid) ? "eid-chain-mismatch" : "unknown-eid");
  return null;
}

function classify(rows: Liability[] | undefined, blockers: Set<string>) {
  const supplies = new Map<string, Liability | null>();
  const deductions: Liability[] = [];
  const unresolved: Liability[] = [];
  if (!rows) return { supplies, deductions, unresolved, reportedTotalsE18: null };
  let native = 0n, remote = 0n, offsets = 0n;
  for (const row of rows) {
    if (row.tokenAddress !== NATIVE[row.chain]) {
      blockers.add("token-identity-mismatch");
      unresolved.push(row);
    } else if (isDeduction(row)) {
      if (deductions.some(other => other.address === row.address && other.contractAddress === row.contractAddress)) {
        blockers.add("duplicate-deduction");
        unresolved.push(row);
        continue;
      }
      deductions.push(row);
      offsets += BigInt(row.tokenQuantityE18);
    } else {
      const chain = supplyChain(row, blockers);
      if (!chain || supplies.has(chain)) {
        blockers.add(chain ? "duplicate-supply" : "unrecognized-liability");
        if (chain) supplies.set(chain, null);
        unresolved.push(row);
        continue;
      }
      supplies.set(chain, row);
      if (REMOTE_EIDS.has(chain)) remote += BigInt(row.tokenQuantityE18);
      else native += BigInt(row.tokenQuantityE18);
    }
  }
  const hasAllGroups = supplies.get("ethereum") && supplies.get("fraxtal") && supplies.size > 2 && deductions.length > 0;
  if (!hasAllGroups) blockers.add("incomplete-sheet");
  if (!deductions.some(row => row.category === SUPPLY) || !deductions.some(row => row.chain === "fraxtal") ||
    deductions.filter(row => row.chain === "ethereum" && row.category !== SUPPLY).length !== COMPTROLLER_CONTRACTS.size) {
    blockers.add("missing-deduction");
  }
  const net = native + remote + offsets;
  if (hasAllGroups && net < 0n) blockers.add("negative-net-liabilities");
  // Sums of disclosed rows only. Missing remote rows still block attribution.
  const reportedTotalsE18 = hasAllGroups && !unresolved.length && net >= 0n ? {
    native: native.toString(), remote: remote.toString(), deductions: offsets.toString(), net: net.toString(),
  } : null;
  return { supplies, deductions, unresolved, reportedTotalsE18 };
}

async function readSheet(signal: AbortSignal, blockers: Set<string>) {
  const result = await fetchBinaryWithRetry(SHEET_URL, {
    signal, redirect: "manual", headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
  }, 0, { timeoutMs: 10_000, maxResponseBytes: 256 * 1024, retryMode: "network-only" });
  const bytes = result?.response.status === 200 ? result.body : null;
  if (!bytes) blockers.add("source-unavailable");
  const json = bytes && parseJson(new TextDecoder().decode(bytes));
  const body = json?.ok ? json.value : null;
  const sheet = Sheet.safeParse(body);
  if (bytes && !sheet.success) blockers.add("invalid-sheet");
  const timestamp = z.object({ asOfTimestamp: z.string().includes("T") }).safeParse(body).data?.asOfTimestamp ?? null;
  const seconds = parseIsoDateOrUtcInstantSec(timestamp);
  return {
    source: {
      url: SHEET_URL, status: result?.response.status ?? null, responseSha256: bytes ? sha256HexFromBytes(bytes) : null,
      asOfTimestamp: seconds >= 0 ? timestamp : null, sourceObservedAtSec: seconds >= 0 ? seconds : null,
      asOfBlock: sheet.data?.asOfBlock ?? null,
    },
    rows: sheet.data?.liabilities,
  };
}

// At block 45131996 every live spoke's initialTotalSupply matched Frax's
// published v1.2.0 seed batch. The 1,000-token headroom in _recordPeerSupplySeed
// is intentional. It is neither a holder balance nor evidence of a pending send.
const HUB = "0x88aa7854d3b2daa5e37e7ce73a1f39669623a361";
const ETH_ADAPTER = "0x7311cea93ccf5f4f7b789ee31eba5d9b9290e126";
const SOLANA_STORE = "0x8602f005ca65b6da46a3c6ce66ecd1d15be911ca650d5f418d369df184b584cf";
const SEED_CUSHION = 1_000n * 10n ** 18n;
const SEEDS = new Map<number, bigint>([
  [30102, 1434350482000000000000n], [30106, 1000689055000000000000n], [30109, 1003127672000000000000n],
  [30110, 1113503043000000000000n], [30111, 46460795449000000000000n], [30125, 1000000000000000000000n],
  [30165, 1000000100000000000000n], [30168, 1000173865000000000000n], [30183, 1144532057000000000000n],
  [30184, 15440763013000000000000n], [30274, 1000732912000000000000n], [30280, 1049705345569000000000000n],
  [30319, 1000000100000000000000n], [30320, 1000000100000000000000n], [30332, 590827215084000000000000n],
  [30339, 1002153100000000000000n], [30367, 1000000000000000000000n], [30370, 1000000000000000000000n],
  [30375, 110933406501000000000000n], [30380, 1000000000000000000000n], [30390, 1000000000000000000000n],
  [30396, 1000000000000000000000n], [30410, 1000000000000000000000n], [30416, 1000000000000000000000n],
]);

// Independent of the redemption allowlist (#2480). Only the sheet's two
// native pins and their mintable adapters are authenticated here, never all
// downstream implementations or the full historical peer set.
const PROXIES = {
  ethereum: [
    [NATIVE.ethereum, "0xdd4b3531efd0868f7755e1a8319c0a162d26fcf7031737e138124ca203340161",
      "0xaad4a1d92053a62ce7a787641d8b4e5883e96700", "0x86c7d4a64d615ce99a5854eba00b5f9b29feb0f0a4a109090ead27b4bfe94cda"],
    [ETH_ADAPTER, "0xb4f5c38a2e07f9b950021e747baaac7ef44fe24b9494fedd56066ea70861f853",
      "0x7786c1d12f0e5ef1c1ec47dc00faa846e6c84c68", "0x8742e3e9fb1e35593d68224647ab626761b5d163f6f7cf841a3d0b029a9a09ec"],
  ],
  fraxtal: [
    [NATIVE.fraxtal, "0x7e4526c92b11a85a3811ccbededda626daa7cfbe543c53f82b7b8c5f99b271f5",
      "0xba026e978eb1b11d72adabf33b7cf6f3e321ca83", "0x366b284d00eff2d60ef704b572d58031ebc2f2caa33bc24725d9f6fcbfec6bf9"],
    [HUB, "0x98c2ac167f85f9d70ecbe4e0b22996953a045499657f55f8c517cdd715216aae",
      "0xc6d5da387baf20931688e9a1116683a97fc5ae0c", "0x3b4cc9ec8ceb63d5661494164c8409185808c1822b7d1fd3c7f8dc3189def17b"],
  ],
} as const;

async function readNativePin(
  chain: keyof typeof NATIVE, block: number, clockSec: number, sourceSec: number,
  deductions: Liability[], signal: AbortSignal, blockers: Set<string>,
) {
  const fail = (reason: string) => { blockers.add(`${chain}-${reason}`); return null; };
  const url = chain === "ethereum" ? PUBLIC_RPC_URLS.ethereum! : SUPPLY_RPC_DEFAULTS.fraxtal.rpcUrl;
  const timeout = createTimeoutSignal({ parentSignal: signal, timeoutMs: 20_000, timeoutReason: "probe-timeout" });
  const options = { signal: timeout.signal, extraRpcUrls: [url], maxRetries: 0, maxResponseBytes: 256 * 1024 };
  try {
    const pin = await fetchEvmBlockHeader(chain, block, options);
    if (!pin || pin.number !== block) return fail("sheet-pin-unavailable");
    const { observationMaxAgeSec, observationMaxSkewSec } = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution;
    if (pin.timestamp > clockSec || clockSec - pin.timestamp > observationMaxAgeSec ||
      Math.abs(pin.timestamp - sourceSec) > observationMaxSkewSec) return fail("sheet-pin-clock");
    const state = { ...options, stateBlockHash: pin.hash };
    for (const [proxy, runtime, implementation, implementationHash] of PROXIES[chain]) {
      const code = await fetchEvmCodeAtBlock(chain, proxy, block, state);
      const slot = await fetchEvmStorageAtBlock(chain, proxy, EIP1967_IMPLEMENTATION_SLOT, block, state);
      if (!code || !slot) return fail("proxy-read-failed");
      if (keccak256(code) !== runtime || slot.toLowerCase() !== "0x" + encodeAddress(implementation)) return fail("proxy-drift");
      const logic = await fetchEvmCodeAtBlock(chain, implementation, block, state);
      if (!logic) return fail("implementation-read-failed");
      if (keccak256(logic) !== implementationHash) return fail("implementation-drift");
    }
    const token = NATIVE[chain];
    const adapter = chain === "ethereum" ? ETH_ADAPTER : HUB;
    const direct = deductions.filter(row => row.chain === chain && row.contractAddress === token);
    const calls = [
      { target: token, callData: TOTAL_SUPPLY_SELECTOR, label: "total" },
      { target: token, callData: DECIMALS_SELECTOR, label: "decimals" },
      { target: adapter, callData: toFunctionSelector("token()"), label: "token" },
      { target: token, callData: encodeBalanceOfCallData(adapter), label: "adapter" },
      ...direct.map(({ address }) => ({ target: token, callData: encodeBalanceOfCallData(address), label: address })),
    ];
    if (chain === "ethereum") {
      for (const { position, pool, index } of POOLS) {
        calls.push(
          { target: pool, callData: toFunctionSelector("coins(uint256)") + encodeUint256(index), label: pool + ":coin" },
          { target: pool, callData: toFunctionSelector("balances(uint256)") + encodeUint256(index), label: pool + ":stock" },
          { target: pool, callData: TOTAL_SUPPLY_SELECTOR, label: pool + ":lp" },
          { target: position, callData: encodeBalanceOfCallData(COMPTROLLER), label: position + ":held" },
        );
      }
      for (const { position, gauge } of POOLS) {
        if (!gauge) continue;
        calls.push(
          { target: gauge, callData: encodeBalanceOfCallData(CONVEX_VOTER), label: gauge },
          { target: position, callData: TOTAL_SUPPLY_SELECTOR, label: position },
        );
      }
    } else {
      for (const eid of REMOTE_EIDS.values()) {
        for (const signature of ["peers(uint32)", "totalTransfersAndInitialTotalSupply(uint32)"]) {
          calls.push({ target: HUB, callData: toFunctionSelector(signature) + encodeUint256(eid), label: signature + eid });
        }
      }
    }
    const results = await fetchEvmMulticall3Aggregate3AtBlock(chain, calls, block, state);
    const check = await fetchEvmBlockHeader(chain, block, options);
    if (!check || check.number !== block || pin.hash !== check.hash || pin.timestamp !== check.timestamp) return fail("sheet-pin-changed");
    if (!results || results.length !== calls.length || results.some(row => !row.success)) return fail("sheet-state-unavailable");
    const total = decodeEvmUint256(results[0]);
    const balance = decodeEvmUint256(results[3]);
    if (total === null || balance === null || decodeEvmUint256(results[1]) !== 18n ||
      decodeEvmAddress(results[2]) !== token) return fail("invalid-native-state");
    if (balance !== 0n) blockers.add(`${chain}-mintable-adapter-holds-stock`);
    const offsets = direct.map((row, i) => {
      const held = decodeEvmUint256(results[4 + i]);
      if (held === null || held !== -BigInt(row.tokenQuantityE18)) blockers.add(`${chain}-deduction-unreconciled`);
      return { address: row.address, heldE18: held?.toString() ?? null, signedE18: row.tokenQuantityE18 };
    });
    const remaining = results.slice(4 + direct.length);
    // Test a proportional LP claim at E18 precision. Never force residuals
    // into rounding tolerance or substitute this model for the issuer row.
    const pools = chain === "ethereum" ? POOLS.map(({ position, pool, gauge }, i) => {
      const reported = deductions.find(row => row.contractAddress === position);
      const stock = decodeEvmUint256(remaining[4 * i + 1]);
      const lp = decodeEvmUint256(remaining[4 * i + 2]);
      const held = decodeEvmUint256(remaining[4 * i + 3]);
      if (!reported || decodeEvmAddress(remaining[4 * i]) !== token || stock === null || !lp || held === null || held > lp) {
        blockers.add("invalid-pool-deduction");
        return { position, pool, deltaE18: null };
      }
      const amount = (held * 10n ** 18n / lp) * stock / 10n ** 18n;
      const delta = -BigInt(reported.tokenQuantityE18) - amount;
      if (delta !== 0n) blockers.add("pool-deduction-unreconciled");
      const directLp = { position, pool, stockE18: stock.toString(), lp: lp.toString(), held: held.toString(),
        proportionalE18: amount.toString(), deltaE18: delta.toString() };
      if (!gauge) return directLp;
      // The gauge holds LP for unstaked deposit tokens too. Compare the
      // reward pool's pro rata split separately, without claiming ownership.
      const stake = decodeEvmUint256(remaining.find(row => row.label === position));
      const deposited = decodeEvmUint256(remaining.find(row => row.label === gauge));
      if (!stake || deposited === null || stake > deposited || deposited > lp || held > stake) {
        blockers.add("invalid-convex-position");
        return { ...directLp, gauge, gaugeDeltaE18: null };
      }
      const gaugeClaim = stock * deposited * held / (lp * stake);
      return { ...directLp, gauge, stake: stake.toString(), deposited: deposited.toString(),
        gaugeDeltaE18: (-BigInt(reported.tokenQuantityE18) - gaugeClaim).toString() };
    }) : [];
    const net = deductions.filter(row => row.chain === chain).reduce((sum, row) => sum + BigInt(row.tokenQuantityE18), total);
    if (net < 0n) blockers.add("negative-native-liabilities");
    return {
      pin: { url, ...pin, proxies: PROXIES[chain], totalSupplyE18: total.toString(), adapterBalanceE18: balance.toString(),
        offsets, pools, afterReportedDeductionsE18: net < 0n ? null : net.toString() },
      ledger: new Map(remaining.map(row => [row.label, row.returnData])),
    };
  } catch {
    throwIfAborted(signal);
    return fail(timeout.isTimedOut() ? "sheet-pin-timeout" : "sheet-pin-read-failed");
  } finally { timeout.dispose(); }
}

// The operator probe cannot use latest-only HyperEVM endpoints or rely on
// a paid Stable profile. Somnia rejects EIP-1898. Retain its bracketed
// numbered read separately; none of these can replace a rejected census row.
const SPOKE_PROBES = [
  ["hyperevm", HYPEREVM_HISTORY_RPC_URL],
  ["stable", SUPPLY_RPC_DEFAULTS.stable.rpcUrl],
  ["somnia", SUPPLY_RPC_DEFAULTS.somnia.rpcUrl],
] as const;

async function readSpoke(
  chain: string, url: string, address: string, clockSec: number, signal: AbortSignal,
) {
  const timeout = createTimeoutSignal({ parentSignal: signal, timeoutMs: 10_000, timeoutReason: "probe-timeout" });
  const options = { signal: timeout.signal, extraRpcUrls: [url], maxRetries: 0, maxResponseBytes: 128 * 1024 };
  try {
    const block = await resolveClosestBlockAtOrBeforeTimestamp(chain, clockSec, { blockTimestampByNumber: new Map() }, options);
    if (block === null) return null;
    const pin = await fetchEvmBlockHeader(chain, block, options);
    if (!pin || pin.number !== block || pin.timestamp > clockSec ||
      clockSec - pin.timestamp > V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution.observationMaxAgeSec) return null;
    const hashBound = chain !== "somnia";
    const state = hashBound ? { ...options, stateBlockHash: pin.hash } : options;
    // Stable and HyperEVM share the token address and hub peer. The local
    // endpoint distinguishes them without assuming Multicall3 on Somnia.
    const eid = REMOTE_EIDS.get(chain);
    const endpoint = decodeStrictAddressWord(
      await fetchEvmCallHexAtBlock(chain, address, toFunctionSelector("endpoint()"), block, state),
    );
    if (!eid || !endpoint) return null;
    const observed = await fetchEvmCallHexAtBlock(chain, endpoint, toFunctionSelector("eid()"), block, state);
    if (decodeUint256Word(observed) !== BigInt(eid)) return null;
    const words = [];
    for (const data of [DECIMALS_SELECTOR, TOTAL_SUPPLY_SELECTOR, toFunctionSelector("token()"),
      toFunctionSelector("peers(uint32)") + encodeUint256(30255)]) {
      const raw = await fetchEvmCallHexAtBlock(chain, address, data, block, state);
      if (decodeUint256Word(raw) === null) return null;
      words.push(raw!.toLowerCase());
    }
    const [decimals, supply, token, peer] = words;
    const check = await fetchEvmBlockHeader(chain, block, options);
    if (!check || check.number !== block || pin.hash !== check.hash || pin.timestamp !== check.timestamp ||
      BigInt(decimals!) !== 18n || token !== "0x" + encodeAddress(address) || peer !== "0x" + encodeAddress(HUB)) return null;
    return { ...pin, url, hashBound, address, peer, endpoint, eid, supplyE18: BigInt(supply!).toString() };
  } catch {
    throwIfAborted(signal);
    return null;
  } finally { timeout.dispose(); }
}

// Signed headroom is diagnostic. Frax's totalSupply(eid) can underflow on
// retired paths with non-hub history. Preserve both counters on those paths.
export function reconcileFraxHubLane(
  ledger: ReadonlyMap<string, string>, chain: string, address: string | undefined,
  captured: bigint | null, reportedE18: string | undefined, blockers: Set<string>,
) {
  const eid = REMOTE_EIDS.get(chain);
  if (eid === undefined) return null;
  const peer = ledger.get("peers(uint32)" + eid)?.toLowerCase();
  const counters = ledger.get("totalTransfersAndInitialTotalSupply(uint32)" + eid);
  if (!peer || decodeUint256Word(peer) === null || !counters || !/^0x[\da-f]{192}$/i.test(counters)) {
    blockers.add("invalid-hub-ledger");
    return null;
  }
  const from = BigInt(decodeAbiWordAt(counters, 0)!);
  const to = BigInt(decodeAbiWordAt(counters, 1)!);
  const initial = BigInt(decodeAbiWordAt(counters, 2)!);
  const headroom = initial + to - from;
  const expected = SEEDS.get(eid);
  const expectedPeer = chain === "solana" ? SOLANA_STORE : address && ADDRESS.safeParse(address).success ? "0x" + encodeAddress(address) : null;
  const active = expected !== undefined;
  const peerMatches = active ? peer === expectedPeer : BigInt(peer) === 0n;
  if (!peerMatches) blockers.add("hub-peer-drift");
  if (active && expected !== initial) blockers.add("hub-baseline-drift");
  const delta = active && expected === initial && peerMatches && captured !== null
    ? headroom - SEED_CUSHION - captured : null;
  if (delta !== null && delta !== 0n) blockers.add("hub-headroom-mismatch");
  return {
    peer, fromE18: from.toString(), toE18: to.toString(), initialE18: initial.toString(),
    headroomE18: headroom.toString(), seedE18: expected?.toString() ?? null,
    headroomLessCushionMinusStockE18: delta?.toString() ?? null,
    sheetDeltaE18: reportedE18 !== undefined ? (headroom - BigInt(reportedE18)).toString() : null,
  };
}

/** Diagnostic only (#2328, #1919). The sheet cannot authenticate proxy
 * implementations, prove pending transfers or establish disjoint liabilities. */
export async function readAttributionEvidence(input: {
  clockSec: number;
  observations: readonly SafetyScoreV9TransferMaterialityObservation[];
  signal: AbortSignal;
}) {
  const { observationMaxAgeSec, observationMaxSkewSec } = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution;
  const blockers = new Set([
    "no-reviewed-economic-partition", "proxy-runtime-unverified", "in-flight-unreconciled", "conservation-unverified",
  ]);
  throwIfAborted(input.signal);
  const { source, rows } = await readSheet(input.signal, blockers);
  throwIfAborted(input.signal);
  const { sourceObservedAtSec } = source;
  if (!UnixSecondsSchema.safeParse(input.clockSec).success) blockers.add("invalid-clock");
  if (sourceObservedAtSec === null) blockers.add("invalid-source-clock");
  else if (sourceObservedAtSec > input.clockSec) blockers.add("future-source-clock");
  else if (input.clockSec - sourceObservedAtSec > observationMaxAgeSec) blockers.add("stale-source-clock");

  const { supplies, ...evidence } = classify(rows, blockers);
  const inspectable = UnixSecondsSchema.safeParse(input.clockSec).success && sourceObservedAtSec !== null &&
    sourceObservedAtSec <= input.clockSec && input.clockSec - sourceObservedAtSec <= observationMaxAgeSec &&
    evidence.reportedTotalsE18 !== null && !blockers.has("missing-deduction");
  const inspect = (chain: keyof typeof NATIVE) => inspectable && source.asOfBlock && sourceObservedAtSec !== null
    ? readNativePin(chain, source.asOfBlock[chain], input.clockSec, sourceObservedAtSec, evidence.deductions, input.signal, blockers)
    : null;
  const ethereum = await inspect("ethereum");
  const fraxtal = await inspect("fraxtal");
  for (const [chain, result] of Object.entries({ ethereum, fraxtal })) {
    if (result && result.pin.totalSupplyE18 !== supplies.get(chain)?.tokenQuantityE18) blockers.add("sheet-native-supply-mismatch");
  }
  const contracts = ACTIVE_META_BY_ID.get(ASSET_ID)?.contracts ?? [];
  const chains = new Set([...Object.keys(NATIVE), ...REMOTE_EIDS.keys(), ...contracts.map(row => row.chain)]);
  const observedClocks: number[] = [];
  if (ethereum) observedClocks.push(ethereum.pin.timestamp);
  if (fraxtal) observedClocks.push(fraxtal.pin.timestamp);
  const probes = new Map<string, Awaited<ReturnType<typeof readSpoke>>>();
  if (inspectable) {
    for (const [chain, url] of SPOKE_PROBES) {
      const candidates = contracts.filter(row => row.chain === chain);
      const contract = candidates.length === 1 ? candidates[0] : null;
      if (!contract || contract.decimals !== 18 || !ADDRESS.safeParse(contract.address).success ||
        (chain === "somnia" && contract.address !== DETERMINISTIC_OFT)) continue;
      const key = safetyScoreV9TransferDeploymentKey(chain, contract.address);
      const matches = input.observations.filter(row => row.deploymentKey === key);
      if (matches.length !== 1 || matches[0]?.status !== "rejected") continue;
      const probe = await readSpoke(chain, url, contract.address, input.clockSec, input.signal);
      probes.set(chain, probe);
      if (!probe) blockers.add(`${chain}-spoke-probe-failed`);
    }
  }
  const deployments = [...chains].map(chain => {
    const reasons: string[] = [];
    const candidates = contracts.filter(row => row.chain === chain);
    const contract = candidates.length === 1 ? candidates[0] : null;
    const deploymentKey = contract ? safetyScoreV9TransferDeploymentKey(chain, contract.address) : null;
    const eid = REMOTE_EIDS.get(chain) ?? null;
    const reported = supplies.get(chain) ?? null;
    const documentedAddress = ["celo", "somnia", "robinhood", "tempo"].includes(chain) ? DETERMINISTIC_OFT
      : chain === "ethereum" || chain === "fraxtal" ? NATIVE[chain] : null;
    if (!contract) reasons.push(candidates.length ? "ambiguous-deployment" : "uncatalogued-deployment");
    if (!reported) reasons.push(rows ? "missing-sheet-supply" : "sheet-unavailable");
    if (!eid && !documentedAddress) reasons.push("unmapped-chain");
    const matches = input.observations.filter(row => row.deploymentKey === deploymentKey);
    const capture = matches.length === 1 ? matches[0] : null;
    let capturedE18: bigint | null = null;
    if (contract && documentedAddress && contract.address.toLowerCase() !== documentedAddress) {
      reasons.push("catalog-identity-mismatch");
    } else if (!capture) {
      reasons.push(matches.length ? "duplicate-observation" : "missing-observation");
    } else if (capture.status !== "accepted") {
      reasons.push("rejected-observation");
    } else if (capture.decimals === null || capture.decimals !== contract?.decimals || capture.decimals > 18 || capture.rawTokenUnits === null ||
      !UNSIGNED.safeParse(capture.rawTokenUnits).success || !UNSIGNED.safeParse(capture.blockNumber).success ||
      (contract && ADDRESS.safeParse(contract.address).success && !capture.blockHash) ||
      (capture.blockHash !== undefined && !/^0x[a-f0-9]{64}$/.test(capture.blockHash)) ||
      capture.observedAtSec === null || !UnixSecondsSchema.safeParse(capture.observedAtSec).success) {
      reasons.push("invalid-observation");
    } else {
      capturedE18 = BigInt(capture.rawTokenUnits) * 10n ** BigInt(18 - capture.decimals);
      const at = capture.observedAtSec;
      observedClocks.push(at);
      if (at > input.clockSec) reasons.push("future-observation");
      if (input.clockSec - at > observationMaxAgeSec) reasons.push("stale-observation");
      if (sourceObservedAtSec !== null && Math.abs(at - sourceObservedAtSec) > observationMaxSkewSec) {
        reasons.push("source-observation-skew");
      }
    }
    const deltaE18 = reported && capturedE18 !== null ? BigInt(reported.tokenQuantityE18) - capturedE18 : null;
    if (deltaE18 !== null && deltaE18 !== 0n) reasons.push("quantity-mismatch");
    const probe = probes.get(chain) ?? null;
    if (probe) {
      observedClocks.push(probe.timestamp);
      if (sourceObservedAtSec !== null && Math.abs(probe.timestamp - sourceObservedAtSec) > observationMaxSkewSec) {
        reasons.push("source-observation-skew");
      }
      if (reported && probe.supplyE18 !== reported.tokenQuantityE18) reasons.push("spoke-supply-mismatch");
    }
    for (const reason of reasons) blockers.add(reason);
    const stock = probe ? BigInt(probe.supplyE18) : capturedE18;
    const hub = fraxtal
      ? reconcileFraxHubLane(fraxtal.ledger, chain, contract?.address, stock, reported?.tokenQuantityE18, blockers) : null;
    return {
      chain, eid, deploymentKey, documentedAddress, reported, hub, probe,
      kind: eid !== null ? "remote" : documentedAddress ? "native" : "unknown",
      capture: capture ? {
        status: capture.status, rawTokenUnits: capture.rawTokenUnits, decimals: capture.decimals,
        blockNumber: capture.blockNumber, blockHash: capture.blockHash ?? null, observedAtSec: capture.observedAtSec,
        haltedChainCheckedAtSec: capture.provenance?.checkedAtSec ?? null,
      } : null,
      capturedE18: capturedE18?.toString() ?? null, deltaE18: deltaE18?.toString() ?? null, reasons,
    };
  });
  if (observedClocks.length && Math.max(...observedClocks) - Math.min(...observedClocks) > observationMaxSkewSec) {
    blockers.add("cross-chain-skew");
  }
  const unknownDeploymentKeys = input.observations.map(row => row.deploymentKey)
    .filter(key => !deployments.some(row => row.deploymentKey === key));
  if (unknownDeploymentKeys.length) blockers.add("unknown-observation");
  // Equality describes raw arithmetic only. Timing failures remain explicit
  // even if a stale or differently pinned snapshot has the same integer.
  throwIfAborted(input.signal);
  const comparable = deployments.filter(row => row.deltaE18 !== null);
  return {
    assetId: ASSET_ID, status: "blocked" as const, admissible: false as const, blockers: [...blockers], clockSec: input.clockSec,
    observationMaxAgeSec, observationMaxSkewSec,
    nativePins: { ethereum: ethereum?.pin ?? null, fraxtal: fraxtal?.pin ?? null },
    hubSeedCushionE18: SEED_CUSHION.toString(),
    source, references: REFERENCES, deployments, unknownDeploymentKeys, ...evidence,
    comparable: comparable.length, exact: comparable.filter(row => row.deltaE18 === "0").length,
    mismatches: comparable.filter(row => row.deltaE18 !== "0").map(row => row.deploymentKey),
  };
}
