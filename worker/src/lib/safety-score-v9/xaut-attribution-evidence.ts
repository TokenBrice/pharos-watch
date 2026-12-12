import { z } from "zod";
import { toFunctionSelector, toHex } from "viem/utils";
import { base64UrlToBytes } from "@shared/lib/base64url";
import { PUBLIC_RPC_URLS, SUPPLY_RPC_DEFAULTS } from "@shared/lib/chain-rpc-registry";
import { HYPEREVM_HISTORY_RPC_URL } from "@shared/lib/evm-rpc-capabilities";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { sha256Hex } from "@shared/lib/sha256";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { CHAIN_META, resolveChainId } from "@shared/types/chain-identity";
import { safetyScoreV9TransferDeploymentKey as deploymentKey } from "@shared/types/safety-score-v9-transfer-overlays";
import { throwIfAborted } from "../abort";
import { fetchTonJettonSupply, solanaPublicKey } from "../chain-observation";
import { buildChainRpcs } from "../chain-registry";
import { mapWithConcurrency } from "../concurrency";
import { decodeStrictAddressWord, decodeUint256Word } from "../evm-abi-codec";
import { fetchEvmBlockHeader, fetchEvmCallHexAtBlock, fetchEvmMulticall3Aggregate3AtBlock, MULTICALL3_ADDRESS,
  resolveClosestBlockAtOrBeforeTimestamp } from "../evm-rpc";
import { DECIMALS_SELECTOR, TOTAL_SUPPLY_SELECTOR, encodeBalanceOfCallData, encodeUint256 } from "../evm-selectors";
import { fetchTextWithRetry } from "../fetch-retry";
import { tryParseJson } from "../json-parse";
import { decodeEvmHexBytes, decodeEvmUint256 } from "./supply-observation-primitives";
import type { SafetyScoreV9TransferMaterialityObservation } from "./transfer-materiality";
import { TRANSFER_MATERIALITY_CAPTURE_BUDGET as budget } from "./transfer-materiality-observer";
import {
  buildXautRepresentationGroupInventory, buildXautTransparencySource, XAUT0_ADAPTER_ADDRESS,
  XAUT_ASSET_ID, XAUT_CANONICAL_ROUTE_ID, XAUT_DISCLOSURE_MAX_AGE_SEC, XAUT_SUPPLY_ATTRIBUTION_MAX_AGE_SEC,
} from "./xaut-supply-attribution-contract";
import {
  parseXautEthereumDisclosure, parseXautTransparencyDisclosure, readXautLockMintState,
  xautDisclosureRejection, xautReconciliationRejection,
} from "./xaut-supply-observer";

const GOLD_STATS_URL = "https://gold.tether.to/api/stats";
const TENET_URL = "https://docs.tenet.network/api/deployments";
const TON_RPC = "https://toncenter.com/api/v2";
// Diagnostic scope only. Zero reuses Monad's addresses but has no reviewed Pharos route.
const ZERO_KEY = "eip155:33002:0x01bff41798a0bcf287b996046ca68b395dbc1071";
const ZERO_RPC = "https://public.evm.zero.layerzero.network";
const TON_OFT = "EQCQ2f8ceBRwX8x0-LdZhHbWXzuVNvwTJymwYG8L6C5hf_5V";
const { observationMaxAgeSec, observationMaxSkewSec } = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution;
const RawTransparency = z.object({ data: z.object({ xaut: z.object({
  currency_iso: z.literal("xaut"), id: z.unknown(), totaltokens_eth: z.unknown(),
  reserve_balance_eth: z.unknown(), quarantined_eth: z.unknown(),
}) }) });
const GoldStats = z.strictObject({
  success: z.literal(true),
  data: z.object({
    marketCap: z.number().positive(), barsCount: z.number().int().positive(), massKg: z.number().positive(),
  }).strict(),
});
const TenetNetwork = z.object({
  name: z.string().min(1),
  chainId: z.number().int().positive().optional(),
  lzEid: z.string().regex(/^[1-9]\d{0,9}$/).refine(value => Number(value) <= 0xffff_ffff).optional(),
  isSource: z.boolean().optional(),
  contracts: z.array(z.object({ name: z.string().min(1), address: z.string().min(1) })).min(1),
});
const TenetDeployments = z.object({
  xaut0: z.strictObject({ native: z.array(TenetNetwork).min(2).max(64), legacyMesh: z.array(z.unknown()) }),
});

async function readSource(url: string, signal: AbortSignal) {
  throwIfAborted(signal);
  const result = await fetchTextWithRetry(url, { signal, redirect: "manual" }, 0, {
    timeoutMs: 10_000, maxResponseBytes: 1_000_000, returnFinalResponse: true,
  }).catch(() => null);
  throwIfAborted(signal);
  const text = result?.response.ok ? result.body : null;
  return {
    source: { url, httpStatus: result?.response.status ?? null, responseSha256: text === null ? null : sha256Hex(text) },
    payload: tryParseJson(text),
  };
}

function parseTenet(payload: unknown) {
  const parsed = TenetDeployments.safeParse(payload);
  if (!parsed.success) return null;
  const { native, legacyMesh } = parsed.data.xaut0;
  const rows = [];
  const chains = new Set<string>();
  const eids = new Set<string>();
  for (const network of native) {
    // Zero and Monad reuse BOTH EVM addresses. A token alone is never a deployment identity.
    const { chainId, name, lzEid, contracts, isSource = false } = network;
    const chain = chainId !== undefined ? resolveChainId(chainId) ?? `eip155:${chainId}`
      : name === "HyperCore" ? "hyperliquid" : name === "TON" ? "ton" : name === "Solana" ? "solana" : null;
    if (!chain || chains.has(chain) || (lzEid && eids.has(lzEid))) return null;
    if (chain === "hyperliquid" ? lzEid : !lzEid) return null;
    chains.add(chain);
    if (lzEid) eids.add(lzEid);
    const tokens = contracts.filter(row => row.name === (isSource ? "Source Token (XAUT)" : "Token"));
    const adapters = contracts.filter(row => row.name === (isSource ? "OFT Adapter" : "OFT"));
    if (tokens.length !== 1 || adapters.length !== (chain === "hyperliquid" ? 0 : 1)) return null;
    // The current auxiliary composers are not additional lockboxes. A new
    // contract (including a dedicated OFT Adapter) needs explicit review.
    const extras = contracts.filter(row => row !== tokens[0] && row !== adapters[0]);
    if (extras.some(row => !(chain === "hyperevm" && row.name === "HyperCore Composer") &&
        !(chainId === 33002 && ["ZoneRouter", "ZoneComposer"].includes(row.name)))) return null;
    const token = tokens[0]!.address;
    const adapter = adapters[0]?.address ?? null;
    if (chainId !== undefined && (!/^0x[\da-f]{40}$/i.test(token) ||
      !adapter || !/^0x[\da-f]{40}$/i.test(adapter))) return null;
    rows.push({ deploymentKey: deploymentKey(chain, token), chain, name, chainId: chainId ?? null,
      lzEid: lzEid ?? null, isSource, token, adapter });
  }
  return { rows, legacyMeshCount: legacyMesh.length };
}

type Network = NonNullable<ReturnType<typeof parseTenet>>["rows"][number];

// The same peer word represents a padded address, a Solana public key or a
// TON workchain-0 account. Bind the latter to the reviewed friendly address.
function decodePeer(network: Network, word: string | null) {
  if (!word || BigInt(word) === 0n) return null;
  if (network.chainId) return decodeStrictAddressWord(word);
  if (network.chain === "solana") return solanaPublicKey(decodeEvmHexBytes(word)!);
  const oft = ACTIVE_META_BY_ID.get(XAUT_ASSET_ID)?.bridgeRouteRisk?.controls?.find(c => c.id === "xaut0-ton-oft");
  return network.chain === "ton" && toHex(base64UrlToBytes(TON_OFT).slice(2, -2)) === word &&
    oft?.controllerAddress === `0:${word.slice(2)}` &&
    oft.routeRefs.includes(network.deploymentKey) ? TON_OFT : null;
}

// Research only. Check each receipt's supply, token identity and reciprocal
// peer on one canonical hash. A failed transfer read stays failed in the
// original census, even where a separate, explicitly sourced read succeeds.
async function readEvmReceipt(network: Network, url: string, clockSec: number, signal: AbortSignal,
  census: SafetyScoreV9TransferMaterialityObservation | null, systemAddress: string | null) {
  const { chain, chainId, token, adapter } = network;
  if (!chainId || !adapter) return null;
  const options = { extraRpcUrls: [url], signal, maxRetries: 0,
    deadlineMs: Date.now() + budget.chainTimeoutMs, maxResponseBytes: budget.maxResponseBytes };
  const number = census ? Number(census.blockNumber) : await resolveClosestBlockAtOrBeforeTimestamp(
    chain, clockSec, { blockTimestampByNumber: new Map() }, options);
  if (number === null || !Number.isSafeInteger(number) || number <= 0) return null;
  const pin = await fetchEvmBlockHeader(chain, number, options);
  if (!pin || pin.number !== number || pin.timestamp > clockSec || clockSec - pin.timestamp > observationMaxAgeSec ||
      (census && (pin.hash !== census.blockHash || pin.timestamp !== census.observedAtSec))) return null;
  const calls = [
    [MULTICALL3_ADDRESS, toFunctionSelector("getChainId()")],
    [token, TOTAL_SUPPLY_SELECTOR], [token, DECIMALS_SELECTOR],
    [adapter, toFunctionSelector("token()")], [adapter, toFunctionSelector("sharedDecimals()")],
    [adapter, toFunctionSelector("peers(uint32)") + encodeUint256(30101)],
    [adapter, toFunctionSelector("endpoint()")],
    ...(systemAddress ? [[token, encodeBalanceOfCallData(systemAddress)]] : []),
  ];
  const results = await fetchEvmMulticall3Aggregate3AtBlock(chain, calls.map(([target, callData]) => ({
    label: callData, target, callData, allowFailure: false,
  })), number, { ...options, stateBlockHash: pin.hash });
  if (!results || results.length !== calls.length || results.some(row => !row.success)) return null;
  const [id, stock, decimals, underlying, shared, peer, endpointWord, escrow] = results;
  const endpoint = decodeStrictAddressWord(endpointWord?.returnData);
  if (!endpoint || !network.lzEid) return null;
  const eid = await fetchEvmCallHexAtBlock(chain, endpoint, toFunctionSelector("eid()"), number,
    { ...options, stateBlockHash: pin.hash });
  if (decodeUint256Word(eid) !== BigInt(network.lzEid)) return null;
  const total = decodeEvmUint256(stock);
  const held = decodeEvmUint256(escrow);
  if (decodeEvmUint256(id) !== BigInt(chainId) || total === null || decodeEvmUint256(decimals) !== 6n ||
      decodeStrictAddressWord(underlying?.returnData) !== token.toLowerCase() || decodeEvmUint256(shared) !== 6n ||
      decodeStrictAddressWord(peer?.returnData) !== XAUT0_ADAPTER_ADDRESS ||
      (census && census.rawTokenUnits !== String(total)) || (systemAddress && (held === null || held > total))) return null;
  const check = await fetchEvmBlockHeader(chain, number, options);
  if (!check || check.number !== number || check.hash !== pin.hash || check.timestamp !== pin.timestamp) return null;
  return { blockNumber: String(number), blockHash: pin.hash, observedAtSec: pin.timestamp,
    rawTokenUnits: String(total), ethereumAdapter: XAUT0_ADAPTER_ADDRESS,
    systemEscrow: held === null ? null : { systemAddress, heldRaw: String(held), outsideRaw: String(total - held) } };
}

function checkQuantity(rows: readonly SafetyScoreV9TransferMaterialityObservation[], decimals: number | null,
  clockSec: number) {
  if (rows.length !== 1) return rows.length ? "quantity-duplicate" : "quantity-missing";
  const row = rows[0]!;
  if (row.status !== "accepted") return "quantity-rejected";
  if (typeof row.rawTokenUnits !== "string" || !/^(0|[1-9]\d{0,77})$/.test(row.rawTokenUnits) || BigInt(row.rawTokenUnits) >= 2n ** 256n ||
      typeof row.blockNumber !== "string" || !/^[1-9]\d{0,19}$/.test(row.blockNumber) ||
      row.observedAtSec === null || !Number.isSafeInteger(row.observedAtSec) || row.observedAtSec < 0) {
    return "quantity-invalid";
  }
  if (decimals === null || row.decimals !== decimals) return "quantity-decimals-unverified";
  const chain = row.deploymentKey.split(":")[0]!;
  if (CHAIN_META[chain]?.type === "evm" && (!row.blockHash || !/^0x[0-9a-f]{64}$/.test(row.blockHash))) {
    return "quantity-block-hash-invalid";
  }
  if (row.observedAtSec > clockSec) return "quantity-future";
  if (clockSec - row.observedAtSec > observationMaxAgeSec) return "quantity-stale";
  return null;
}

/** Diagnostic only. No fixed-input generation, aggregate or authority to create a partition. */
export async function readAttributionEvidence(input: {
  clockSec: number;
  observations: readonly SafetyScoreV9TransferMaterialityObservation[];
  signal: AbortSignal;
}) {
  const { clockSec, observations, signal } = input;
  if (!Number.isSafeInteger(clockSec) || clockSec < 0) throw new Error("invalid-scoring-clock");
  const blockers = new Set<string>();
  const source = buildXautTransparencySource();
  const tether = source && await readSource(source.url, signal);
  const disclosure = parseXautTransparencyDisclosure(tether?.payload);
  const disclosureIssue = !source ? "transparency-source-config-unavailable"
    : !tether?.source.responseSha256 ? "transparency-source-unavailable"
    : !disclosure ? "transparency-payload-invalid" : xautDisclosureRejection(disclosure, clockSec)?.rejectionCode ?? null;
  if (disclosureIssue) blockers.add(disclosureIssue);
  if (disclosure && disclosure.quarantinedRaw !== "0") blockers.add("transparency-liability-state-invalid");

  // A second encoding in the same response can show inconsistency but cannot
  // provide an independent clock or replace the configured disclosure.
  const raw = RawTransparency.safeParse(tether?.payload).data?.data.xaut;
  const mirror = raw ? parseXautEthereumDisclosure(raw.id, {
    totalAuthorized: raw.totaltokens_eth, notIssued: raw.reserve_balance_eth, quarantined: raw.quarantined_eth,
  }) : null;
  const mirrorIssue = !mirror ? "raw-transparency-unavailable"
    : !disclosure ? "formatted-transparency-unavailable"
    : mirror.sourceTimestampSec !== disclosure.sourceTimestampSec ? "transparency-timestamp-mismatch"
    : mirror.totalAuthorizedRaw !== disclosure.totalAuthorizedRaw || mirror.notIssuedRaw !== disclosure.notIssuedRaw ||
      mirror.quarantinedRaw !== disclosure.quarantinedRaw ? "transparency-amount-mismatch" : null;
  if (mirror && disclosure && mirrorIssue) blockers.add(mirrorIssue);

  const gold = await readSource(GOLD_STATS_URL, signal);
  const stats = GoldStats.safeParse(gold.payload);
  const goldIssues = !gold.source.responseSha256 ? ["gold-stats-unavailable"]
    : !stats.success ? ["gold-stats-payload-invalid"]
    : ["gold-stats-no-observation-clock", "gold-stats-no-ethereum-liability-disclosure"];

  const tenet = await readSource(TENET_URL, signal);
  const registry = parseTenet(tenet.payload);
  if (!registry) {
    blockers.add(tenet.source.responseSha256 ? "tenet-payload-invalid" : "tenet-source-unavailable");
  } else {
    const origins = registry.rows.filter(row => row.isSource);
    if (origins.length !== 1 || origins[0]!.deploymentKey !== XAUT_CANONICAL_ROUTE_ID || origins[0]!.lzEid !== "30101" ||
        origins[0]!.adapter?.toLowerCase() !== XAUT0_ADAPTER_ADDRESS) blockers.add("tenet-lockbox-identity-mismatch");
    if (registry.legacyMeshCount) blockers.add("tenet-legacy-mesh-unreviewed");
  }

  // Probe the existing hash-pinned reader independently, even on stale disclosures. Never
  // feed that state back into the producer or use block time to renew issuer evidence.
  const rpcOrigins = new Set<string>();
  const pin = await readXautLockMintState({
    scoringClockSec: clockSec, chainRpcs: buildChainRpcs(), signal,
    peerEids: registry?.rows.flatMap(row => !row.isSource && row.lzEid ? [Number(row.lzEid)] : []),
    beforeRequest(url) { rpcOrigins.add(new URL(url).origin); return true; },
  }).catch(() => null);
  throwIfAborted(signal);
  const state = pin?.status === "observed" ? pin.state : null;
  const lockboxIssue = !pin ? "chain-rpc-unavailable" : pin.status === "rejected" ? pin.rejectionCode : null;
  if (lockboxIssue) blockers.add(lockboxIssue);
  const comparison = state && source && disclosure && tether?.source.responseSha256 && disclosure.quarantinedRaw === "0"
    ? xautReconciliationRejection({ ...state, disclosure: {
        ...disclosure, sourceId: source.sourceId, sourceConfigDigest: source.configDigest,
        responseSha256: tether.source.responseSha256,
      } })?.rejectionCode ?? "matched" : null;
  if (comparison && comparison !== "matched") blockers.add(comparison);

  const inventory = buildXautRepresentationGroupInventory();
  const meta = ACTIVE_META_BY_ID.get(XAUT_ASSET_ID);
  const contracts = meta?.contracts ?? [];
  if (!inventory) blockers.add("route-inventory-unavailable");
  const routes = new Set([XAUT_CANONICAL_ROUTE_ID, ...(inventory?.routes.map(row => row.routeId) ?? [])]);
  const catalog = new Map(contracts.map(row => [deploymentKey(row.chain, row.address), row.decimals]));
  if (catalog.size !== contracts.length) blockers.add("duplicate-catalog-deployment");
  const networks = new Map(registry?.rows.map(row => [row.deploymentKey, row]));
  const keys = new Set([...routes, ...catalog.keys(), ...networks.keys(), ...observations.map(row => row.deploymentKey)]);
  const deployments = [...keys].sort().map(key => {
    const rows = observations.filter(row => row.deploymentKey === key);
    const decimals = catalog.get(key) ?? null;
    const issues = [];
    if (!routes.has(key) || !catalog.has(key)) issues.push("unreviewed-deployment");
    const network = networks.get(key);
    if (registry && !network) issues.push("tenet-deployment-missing");
    let ethereumPeer = null;
    if (network && !network.isSource && network.lzEid && pin?.status === "observed") {
      ethereumPeer = decodePeer(network, pin.peers[Number(network.lzEid)] ?? null);
      if (!ethereumPeer) issues.push("lockbox-peer-unavailable");
      else if (ethereumPeer !== (network.chainId ? network.adapter?.toLowerCase() : network.adapter)) issues.push("lockbox-peer-mismatch");
    }
    const directPin = key === XAUT_CANONICAL_ROUTE_ID && comparison === "matched" &&
      decimals === state?.decimals && !rows.length ? state : null;
    let quantityIssue: string | null = directPin ? null : checkQuantity(rows, decimals, clockSec);
    const quantity = rows.length === 1 ? rows[0]! : null;
    if (quantity && !quantityIssue && key === XAUT_CANONICAL_ROUTE_ID && state) {
      if (quantity.blockNumber !== String(state.blockNumber) || quantity.blockHash !== state.blockHash ||
          quantity.observedAtSec !== state.blockTimeSec) quantityIssue = "canonical-pin-mismatch";
      else if (quantity.rawTokenUnits !== state.canonicalTotalSupplyRaw) quantityIssue = "canonical-quantity-mismatch";
    }
    if (quantityIssue) issues.push(quantityIssue);
    for (const issue of issues) blockers.add(issue);
    return { deploymentKey: key, decimals, tenet: network ?? null, ethereumPeer, issues,
      quantitySource: directPin ? "lockbox-pin" : quantity ? "transfer-observation" : null,
      maxAgeSec: directPin ? XAUT_SUPPLY_ATTRIBUTION_MAX_AGE_SEC : observationMaxAgeSec,
      observedAtSec: directPin?.blockTimeSec ?? quantity?.observedAtSec ?? null,
      blockNumber: directPin?.blockNumber.toString() ?? quantity?.blockNumber ?? null,
      blockHash: directPin?.blockHash ?? quantity?.blockHash ?? null,
      rawTokenUnits: quantityIssue ? null : directPin?.canonicalTotalSupplyRaw ?? quantity?.rawTokenUnits ?? null };
  });
  const clocks = deployments.flatMap(row => row.rawTokenUnits !== null && row.observedAtSec !== null ? [row.observedAtSec] : []);
  const observedQuantityCount = clocks.length;
  if (state) clocks.push(state.blockTimeSec);
  if (clocks.length && Math.max(...clocks) - Math.min(...clocks) > observationMaxSkewSec) blockers.add("quantity-clock-skew");

  // This is a separate census of Tenet's disclosed receipt stock. HyperCore
  // custody is inside HyperEVM totalSupply, never an additional OFT receipt.
  const core = registry?.rows.find(row => row.chain === "hyperliquid");
  const system = meta?.bridgeRouteRisk?.controls?.find(c => c.id === "xaut0-hypercore-system-transport");
  const systemAddress = core && system?.controllerChain === "hyperevm" && system.routeRefs.includes(core.deploymentKey)
    ? system.controllerAddress ?? null : null;
  const receipts = await mapWithConcurrency(deployments.filter(row => row.tenet && !row.tenet.isSource &&
    row.tenet.chain !== "hyperliquid"), budget.chainConcurrency, async row => {
    const network = row.tenet!;
    const { chain, deploymentKey: key, token } = network;
    const zero = key === ZERO_KEY && network.lzEid === "33002";
    const census = observations.find(item => item.deploymentKey === key && item.status === "accepted") ?? null;
    const unresolved = (reason: string, url: string | null = null) => ({ deploymentKey: key, url, reason, stock: null });
    if ((!zero && row.decimals !== 6) || !row.ethereumPeer || row.issues.includes("lockbox-peer-mismatch") ||
        row.issues.includes("quantity-duplicate") || (census && row.rawTokenUnits === null)) return unresolved("receipt-identity-unverified");
    if (chain === "solana") {
      if (!census) return unresolved("spl-stock-unavailable");
      return { deploymentKey: key, url: null, reason: null, stock: {
        blockNumber: census.blockNumber!, observedAtSec: census.observedAtSec!, rawTokenUnits: census.rawTokenUnits!,
      } };
    }
    if (chain === "ton") {
      const data = await fetchTonJettonSupply(token, signal, TON_RPC, { clockSec, expectedDecimals: 6 }).catch(() => null);
      if (!data || clockSec - data.blockTimestampSec > observationMaxAgeSec || data.blockTimestampSec > clockSec ||
          (census && (census.rawTokenUnits !== String(data.rawSupply) || census.blockNumber !== String(data.masterchainSeqno)))) {
        return unresolved("jetton-stock-unavailable", TON_RPC);
      }
      return { deploymentKey: key, url: TON_RPC, reason: null, stock: {
        blockNumber: String(data.masterchainSeqno), observedAtSec: data.blockTimestampSec, blockHash: data.blockHash,
        rawTokenUnits: String(data.rawSupply), responseSha256: data.responseSha256,
      } };
    }
    const url = zero ? ZERO_RPC : chain === "hyperevm" ? HYPEREVM_HISTORY_RPC_URL
      : PUBLIC_RPC_URLS[chain] ?? SUPPLY_RPC_DEFAULTS[chain as keyof typeof SUPPLY_RPC_DEFAULTS]?.rpcUrl;
    if (!url || (chain === "hyperevm" && !systemAddress)) return unresolved("receipt-config-unavailable");
    const stock = await readEvmReceipt(network, url, clockSec, signal, census,
      chain === "hyperevm" ? systemAddress : null).catch(() => null);
    return stock ? { deploymentKey: key, url, reason: null, stock } : unresolved("receipt-pin-or-identity-unverified", url);
  }, { signal });
  throwIfAborted(signal);
  const stocks = receipts.flatMap(r => r.stock ? [r.stock] : []);
  const times = stocks.map(s => s.observedAtSec);
  const complete = registry && inventory && core && systemAddress && networks.has(ZERO_KEY) &&
    stocks.some(s => "systemEscrow" in s && s.systemEscrow) &&
    stocks.length === receipts.length && !registry.legacyMeshCount && !blockers.has("duplicate-catalog-deployment") &&
    !blockers.has("tenet-lockbox-identity-mismatch") && comparison === "matched" &&
    deployments.every(row => row.tenet && (!row.issues.includes("unreviewed-deployment") || row.deploymentKey === ZERO_KEY));
  const skewSec = complete ? Math.max(...times) - Math.min(...times) : null;
  const lockboxSkewSec = complete && state ? Math.max(...times, state.blockTimeSec) - Math.min(...times, state.blockTimeSec) : null;
  const destinationStockRaw = skewSec !== null && skewSec <= observationMaxSkewSec
    ? String(stocks.reduce((sum, stock) => sum + BigInt(stock.rawTokenUnits), 0n)) : null;
  const canonical = deployments.find(row => row.deploymentKey === XAUT_CANONICAL_ROUTE_ID);
  const differenceRaw = state && destinationStockRaw !== null && lockboxSkewSec !== null && lockboxSkewSec <= observationMaxSkewSec &&
    canonical?.issues.length === 0 && !mirrorIssue && !disclosureIssue
    ? String(BigInt(state.adapterLockedSupplyRaw) - BigInt(destinationStockRaw)) : null;
  if (!complete) blockers.add("destination-stock-incomplete");
  else if (destinationStockRaw === null) blockers.add("destination-stock-clock-skew");
  else if (differenceRaw === null) blockers.add("destination-stock-comparison-unavailable");
  else if (differenceRaw !== "0") blockers.add("destination-stock-mismatch");
  // Neither a system balance nor an exact arithmetic match proves delivery.
  blockers.add("destination-overlap-and-in-flight-unverified");
  return {
    assetId: XAUT_ASSET_ID, clockSec, status: "diagnostic-only", blockers: [...blockers],
    sources: {
      transparency: { ...tether?.source, observedAtSec: disclosure?.sourceTimestampSec ?? null,
        maxAgeSec: XAUT_DISCLOSURE_MAX_AGE_SEC, rejection: disclosureIssue, disclosure,
        rawMirror: { disclosure: mirror, issue: mirrorIssue },
        disclosedLiabilityRaw: disclosure ? String(BigInt(disclosure.totalAuthorizedRaw) - BigInt(disclosure.notIssuedRaw)) : null },
      goldStats: { ...gold.source, observedAtSec: null, data: stats.success ? stats.data.data : null, blockers: goldIssues },
      tenet: { ...tenet.source, observedAtSec: null, networkCount: registry?.rows.length ?? null,
        legacyMeshCount: registry?.legacyMeshCount ?? null },
      lockbox: { rpcOrigins: [...rpcOrigins], rejection: lockboxIssue,
        observedAtSec: pin?.status === "rejected" ? pin.rejectedSourceObservedAtSec : state?.blockTimeSec ?? null,
        maxAgeSec: XAUT_SUPPLY_ATTRIBUTION_MAX_AGE_SEC, state, identityAndLiabilityComparison: comparison },
    },
    routeInventoryDigest: inventory?.digest ?? null, observationMaxAgeSec, observationMaxSkewSec,
    observedQuantityCount, deployments,
    tenetStock: { receipts, skewSec, lockboxSkewSec, destinationStockRaw, lockboxMinusStockRaw: differenceRaw },
  };
}
