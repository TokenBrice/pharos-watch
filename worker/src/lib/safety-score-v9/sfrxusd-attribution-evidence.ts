import { z } from "zod";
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
const REFERENCES = [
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
const COMPTROLLER_CONTRACTS = new Set([
  NATIVE.ethereum,
  "0x206689daedd00c82870d616c2e49b9d601a3d292",
  "0x18574c2047a2d4786567a2c31b4f25ae291ed6bf",
  "0x15e4ff94b70a8f146b4e4afd069014d126035752",
]);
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
    : row.address === "0x4b45d73b83686e69d08e61105fdb7f7b51f41bc1" && COMPTROLLER_CONTRACTS.has(row.contractAddress);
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
  const { source, rows } = await readSheet(input.signal, blockers);
  const { sourceObservedAtSec } = source;
  if (!UnixSecondsSchema.safeParse(input.clockSec).success) blockers.add("invalid-clock");
  if (sourceObservedAtSec === null) blockers.add("invalid-source-clock");
  else if (sourceObservedAtSec > input.clockSec) blockers.add("future-source-clock");
  else if (input.clockSec - sourceObservedAtSec > observationMaxAgeSec) blockers.add("stale-source-clock");

  const { supplies, ...evidence } = classify(rows, blockers);
  const contracts = ACTIVE_META_BY_ID.get(ASSET_ID)?.contracts ?? [];
  const chains = new Set([...Object.keys(NATIVE), ...REMOTE_EIDS.keys(), ...contracts.map(row => row.chain)]);
  const observedClocks: number[] = [];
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
    for (const reason of reasons) blockers.add(reason);
    return {
      chain, eid, deploymentKey, documentedAddress, reported,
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
  const comparable = deployments.filter(row => row.deltaE18 !== null);
  return {
    assetId: ASSET_ID, status: "blocked" as const, admissible: false as const, blockers: [...blockers], clockSec: input.clockSec,
    observationMaxAgeSec, observationMaxSkewSec,
    source, references: REFERENCES, deployments, unknownDeploymentKeys, ...evidence,
    comparable: comparable.length, exact: comparable.filter(row => row.deltaE18 === "0").length,
    mismatches: comparable.filter(row => row.deltaE18 !== "0").map(row => row.deploymentKey),
  };
}
