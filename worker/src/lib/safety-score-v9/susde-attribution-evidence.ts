import { keccak256, toFunctionSelector, toHex } from "viem/utils";
import { z } from "zod";
import { APTOS_PUBLIC_REST_URL, PUBLIC_RPC_URLS, SUPPLY_RPC_DEFAULTS } from "@shared/lib/chain-rpc-registry";
import { HYPEREVM_HISTORY_RPC_URL } from "@shared/lib/evm-rpc-capabilities";
import { selectCuratedAggregateOnchainSupplyProbeContracts, CURATED_AGGREGATE_ESCROW_RESIDUALS } from "@shared/lib/onchain-supply-probe";
import { V9_CANDIDATE_POLICY_V1 } from "@shared/lib/safety-score-v9/policy";
import { sha256Hex } from "@shared/lib/sha256";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { ACTIVE_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { safetyScoreV9TransferDeploymentKey as key } from "@shared/types/safety-score-v9-transfer-overlays";
import { throwIfAborted } from "../abort";
import { mapWithConcurrency } from "../concurrency";
import { fetchMoveFungibleAssetSupply, fetchTonJettonSupply } from "../chain-observation";
import { decodeStrictBoolWord, decodeUint256Word } from "../evm-abi-codec";
import { fetchEvmBlockHeader, fetchEvmBlockNumber, fetchEvmMulticall3Aggregate3AtBlock } from "../evm-rpc";
import { DECIMALS_SELECTOR, TOTAL_SUPPLY_SELECTOR, encodeAddress, encodeBalanceOfCallData, encodeUint256 } from "../evm-selectors";
import { jsonRequestExecutor } from "../json-request";
import { findEvmBlockHeaderInTimestampWindow } from "./supply-observation-primitives";
import type { SafetyScoreV9TransferMaterialityObservation } from "./transfer-materiality";

const ASSET = "susde-ethena";
const VAULT = "0x9d39a5de30e57443bff2a8307a4256c8797a3497";
const ADAPTER = "0x211cc4dd073734da055fbf44a2b4667d5e5fe5d2";
const TEMPO_TOKEN = "0x20c000000000000000000000bd95bfb69fbe6ce3";
const TEMPO_OFT = "0x100c123770be9015321a9fcfa4ae3e77dcb2cf1a";
const APTOS_FA = "0xb30a694a344edee467d9f82330bbe7c3b89f440a1ecd2da1f3bca266560fce69";
const APTOS_OFT = "0xa84fcc405fa7e5415f02f50167aac3d4ec2947187aabb9087f6b16d31c8715e5";
const APTOS_ENDPOINT = "0xe60045e20fc2c99e869c1c34a65b9291c020cd12a0d37a00a53ac1348af4f43c";
const APTOS_COMMON = "0xe1dc2a62b445403bea0dbd73df8cee03b3ead0a06b003e72e401c030a810a133";
// Decoded Solana OFT mint authority D27Yp9iR2UAgD8BkBbWrHeK6MooSQu353NJm3SVmEvXw
// from the scoped route review. A matching peer does not prove delivery.
const SOLANA_OFT = "0xb2953a744464aac979ffe7b20a9612cc33e9ba1c687e5eb7336f8e5c9c89aafe";
const TON_JETTON = "EQDQ5UUyPHrLcQJlPAczd_fjxn8SLrlNQwolBznxCdSlfQwr";
const TON_RPC = "https://toncenter.com/api/v2";
const { observationMaxAgeSec, observationMaxSkewSec } = V9_CANDIDATE_POLICY_V1.policy.semantic.supplyAttribution;

// @layerzerolabs/lz-definitions 4.0.24 MainnetV2EndpointId. Catalog plus
// additional live peers at Ethereum 26611522. Neither a historical census nor
// permission to treat a retired channel's outstanding receipts as burned.
const EIDS: Readonly<Record<string, number>> = {
  bsc: 30102, avalanche: 30106, aptos: 30108, arbitrum: 30110, optimism: 30111,
  metis: 30151, zksync: 30165, solana: 30168, kava: 30177, mantle: 30181, linea: 30183,
  base: 30184, scroll: 30214, manta: 30217, blast: 30243, fraxtal: 30255, mode: 30260,
  xlayer: 30274, zircuit: 30303, "morph-l2": 30322, swellchain: 30335, ink: 30339,
  ton: 30343, berachain: 30362, hyperevm: 30367, plasma: 30383, monad: 30390,
  megaeth: 30398, tempo: 30410, robinhood: 30416, tron: 30420, stellar: 30600,
};
const peerCall = (eid: number) => toFunctionSelector("peers(uint32)") + encodeUint256(eid);
const ETHEREUM_EID = 30101;
// LayerZero mainnet v2 deployments, checked 2026-12-12. Require the
// OApp's endpoint address AND the endpoint's own EID at the stock pin.
const ETHEREUM_ENDPOINT = "0x1a44076050125825900e736c501f859c50fe728c";
const MONAD_ENDPOINT = "0x6f475642a6e85809b1c36fa62763669b1b48dd5b";
const REMOTE_ENDPOINTS = new Map([
  ["tempo", "0x20bb7c2e2f4e5ca2b4c57060d1ae2615245dcc9c"], ["ink", "0xca29f3a6f966cb2fc0de625f8f325c0c46dbe958"],
  ["hyperevm", "0x3a73033c0b1407574c76bdbac67f126f6b4a9aa9"],
  ...["megaeth", "robinhood", "monad", "berachain", "plasma", "morph-l2"].map(chain => [chain, MONAD_ENDPOINT] as const),
  ...["arbitrum", "avalanche", "base", "bsc", "fraxtal", "mantle", "optimism", "xlayer"].map(chain => [chain, ETHEREUM_ENDPOINT] as const),
]);
const endpointCall = toFunctionSelector("endpoint()");
const eidCall = toFunctionSelector("eid()");
const conversionCall = toFunctionSelector("decimalConversionRate()");
const addressWord = (address: string) => "0x" + encodeAddress(address);
const tokenCall = toFunctionSelector("token()");
const sharedDecimalsCall = toFunctionSelector("sharedDecimals()");
const issuerRole = keccak256(toHex("ISSUER_ROLE"));

// OftImpl's FA mint/burn references are checked by the stock reader. Resolve
// the reverse peer from the actual OApp table and cross-check its public view
// at that same version. The signer lives in endpoint_v2_common, not endpoint_v2.
async function readAptosBinding(ledgerVersion: string, rawSupply: string, observedAtSec: number, signal: AbortSignal) {
  const options = { maxResponseBytes: 128 * 1024, maxRetries: 0, redirect: "manual" as const };
  const url = (path: string) => `${APTOS_PUBLIC_REST_URL}/${path}?ledger_version=${ledgerVersion}`;
  const post = (path: string, body: unknown) => jsonRequestExecutor.post(url(path), body, signal, 5000, options);
  const view = (name: string, args: number[] = []) => post("view", { function: name, type_arguments: [], arguments: args });
  const word = z.string().regex(/^0x[0-9a-f]{64}$/);
  const header = async () => z.object({
    block_hash: word, last_version: z.literal(ledgerVersion), block_timestamp: z.string().regex(/^[1-9][0-9]{0,19}$/),
  }).parse(await jsonRequestExecutor.get(
    `${APTOS_PUBLIC_REST_URL}/blocks/by_version/${ledgerVersion}?with_transactions=false`, signal, 5000, options,
  ));
  const before = await header();
  if (BigInt(before.block_timestamp) / 1_000_000n !== BigInt(observedAtSec)) return null;
  const resources = z.array(z.object({ type: z.string(), data: z.unknown() })).parse(
    await jsonRequestExecutor.get(url(`accounts/${APTOS_OFT}/resources`), signal, 5000, options),
  );
  const resource = (type: string) => {
    const matches = resources.filter(row => row.type === type);
    return matches.length === 1 ? matches[0]!.data : null;
  };
  const store = z.object({
    contract_signer: z.object({ contract_address: z.literal(APTOS_OFT) }), peers: z.object({ handle: word }),
    admin: word, delegate: word,
  }).parse(resource(`${APTOS_OFT}::oapp_store::OAppStore`));
  const packages = z.object({ packages: z.array(z.object({
    name: z.string(), deps: z.array(z.object({ account: z.string(), package_name: z.string() })),
  })) }).parse(resource("0x1::code::PackageRegistry")).packages;
  const oft = packages.filter(pkg => pkg.name === "oft");
  if (oft.length !== 1) return null;
  const hasDependency = (name: string, address: string) => {
    const deps = oft[0]!.deps.filter(d => d.package_name === name);
    return deps.length === 1 && deps[0]!.account === address;
  };
  if (!hasDependency("endpoint_v2", APTOS_ENDPOINT) || !hasDependency("endpoint_v2_common", APTOS_COMMON)) return null;
  z.object({ shared_decimals: z.literal(6), decimal_conversion_rate: z.literal("1") })
    .parse(resource(`${APTOS_OFT}::oft_store::OftStore`));
  z.tuple([z.literal(EIDS.aptos!)]).parse(await view(`${APTOS_COMMON}::universal_config::eid`));
  z.tuple([z.literal(rawSupply)]).parse(await view(`${APTOS_OFT}::oft_fa::supply`));
  const peer = z.object({ bytes: word }).parse(await post(`tables/${store.peers.handle}/item`, {
    key_type: "u32", key: ETHEREUM_EID, value_type: `${APTOS_COMMON}::bytes32::Bytes32`,
  })).bytes;
  z.tuple([z.literal(peer)]).parse(await view(`${APTOS_OFT}::oft::get_peer`, [ETHEREUM_EID]));
  const after = await header();
  if (before.block_hash !== after.block_hash || before.block_timestamp !== after.block_timestamp) return null;
  return { blockHash: before.block_hash, endpoint: APTOS_ENDPOINT, eid: EIDS.aptos, peer,
    admin: store.admin, delegate: store.delegate, peerTable: store.peers.handle,
    responseSha256: sha256Hex(stableJsonStringifyV1({ before, resources, peer, rawSupply, eid: EIDS.aptos })) };
}

function current(clockSec: number, observedAtSec: number) {
  return Number.isSafeInteger(observedAtSec) && observedAtSec > 0 && observedAtSec <= clockSec &&
    clockSec - observedAtSec <= observationMaxAgeSec;
}

function censusStock(
  matches: readonly SafetyScoreV9TransferMaterialityObservation[], decimals: number | null, evm: boolean, clockSec: number,
) {
  const row = matches[0];
  if (!row) return { reason: "missing", stock: null };
  if (matches.length > 1) return { reason: "duplicate", stock: null };
  if (row.status !== "accepted") return { reason: "rejected", stock: null };
  const { observedAtSec, blockNumber, blockHash, rawTokenUnits } = row;
  if (observedAtSec === null || !current(clockSec, observedAtSec)) return { reason: "clock-out-of-window", stock: null };
  if (typeof blockNumber !== "string" || !/^[1-9][0-9]{0,19}$/.test(blockNumber) ||
      (evm && (!Number.isSafeInteger(Number(blockNumber)) || typeof blockHash !== "string" || !/^0x[0-9a-f]{64}$/.test(blockHash)))) {
    return { reason: "invalid-pin", stock: null };
  }
  if (decimals === null || decimals !== row.decimals || typeof rawTokenUnits !== "string" ||
      !/^(0|[1-9][0-9]{0,77})$/.test(rawTokenUnits) || BigInt(rawTokenUnits) >= 2n ** 256n) {
    return { reason: "invalid-stock", stock: null };
  }
  return { reason: null, stock: { rawTokenUnits, observedAtSec, blockNumber, blockHash: evm ? blockHash! : null } };
}

async function readWords(chain: string, url: string, clockSec: number, signal: AbortSignal,
  calls: readonly (readonly [string, string])[], censusPin?: { blockNumber: string; blockHash: string; observedAtSec: number }) {
  const options = { signal, extraRpcUrls: [url], maxRetries: 0, maxResponseBytes: 1024 * 1024 };
  const finalized = await fetchEvmBlockHeader(chain, "finalized", options);
  if (!finalized) return null;
  const fetchHeader = (n: number) => fetchEvmBlockHeader(chain, n, options);
  // Robinhood's public node prunes finalized state. Its numbered pre-clock
  // observation is explicitly non-final evidence, never a pending-proof pin.
  const head = chain === "robinhood" ? await fetchEvmBlockNumber(chain, options) : null;
  const initialHeader = head === null ? finalized : await fetchHeader(head);
  if (!initialHeader) return null;
  const pin = censusPin ? await fetchHeader(Number(censusPin.blockNumber)) : await findEvmBlockHeaderInTimestampWindow({
    initialHeader, earliestTimestamp: clockSec - observationMaxAgeSec, latestTimestamp: clockSec, fetchHeader, signal,
  });
  if (!pin || !current(clockSec, pin.timestamp)) return null;
  if (pin.number === finalized.number && (pin.hash !== finalized.hash || pin.timestamp !== finalized.timestamp)) return null;
  if (censusPin && (String(pin.number) !== censusPin.blockNumber ||
      pin.hash !== censusPin.blockHash || pin.timestamp !== censusPin.observedAtSec)) return null;
  const result = await fetchEvmMulticall3Aggregate3AtBlock(chain, calls.map(([target, callData]) => ({
    target, callData, label: callData, allowFailure: false,
  })), pin.number, { ...options, stateBlockHash: pin.hash });
  if (!result || result.length !== calls.length) return null;
  const words: string[] = [];
  for (const item of result) {
    if (!item.success || decodeUint256Word(item.returnData) === null) return null;
    words.push(item.returnData.toLowerCase());
  }
  const check = await fetchHeader(pin.number);
  if (!check || check.number !== pin.number || check.hash !== pin.hash || check.timestamp !== pin.timestamp) return null;
  return {
    words, blockNumber: String(pin.number), blockHash: pin.hash, observedAtSec: pin.timestamp,
    finalized: pin.number <= finalized.number,
  };
}

/** On-demand diagnostics only. No enrollment, materiality shares, USD, or accepted evidence packet. */
export async function readAttributionEvidence(input: {
  clockSec: number; observations: readonly SafetyScoreV9TransferMaterialityObservation[]; signal: AbortSignal;
}) {
  const { clockSec, observations, signal } = input;
  throwIfAborted(signal);
  if (!Number.isSafeInteger(clockSec) || clockSec <= 0) throw new Error("invalid-observation-clock");
  const meta = ACTIVE_META_BY_ID.get(ASSET);
  const roster = meta && selectCuratedAggregateOnchainSupplyProbeContracts(meta);
  const selected = new Set(roster?.map(({ contract }) => key(contract.chain, contract.address)));
  const blockers = new Set([
    "economic-plan-unreviewed", "historical-peer-inventory-incomplete", "oft-pending-unobserved",
    "census-generation-unbound", "non-evm-delivery-proof-missing", "tsusde-escrow-backing-split-unknown", "tempo-exclusive-mint-path-unverified",
  ]);
  const deployments = (meta?.contracts ?? []).map(({ chain, address, decimals }) => {
    const deploymentKey = key(chain, address);
    const matches = observations.filter(row => row.deploymentKey === deploymentKey);
    const { reason, stock } = censusStock(matches, decimals, /^0x[0-9a-f]{40}$/i.test(address), clockSec);
    if (reason) blockers.add(`census-${reason}:${chain}`);
    if ((chain === "aptos" && address !== APTOS_FA) || (chain === "ton" && address !== TON_JETTON)) {
      blockers.add(`issuer-catalog-mismatch:${chain}`);
    }
    if (chain !== "ethereum" && !Object.hasOwn(EIDS, chain)) blockers.add(`missing-endpoint-id:${chain}`);
    return { deploymentKey, chain, address, decimals, inStockProbe: selected.has(deploymentKey), reason, stock };
  });
  const extraRows = observations.filter(row => !deployments.some(d => d.deploymentKey === row.deploymentKey)).length;
  if (extraRows) blockers.add("unexpected-census-deployments");
  const sources: string[] = [];
  async function probe<T>(chain: string, url: string, read: (child: AbortSignal) => Promise<T | null>) {
    throwIfAborted(signal);
    if (!sources.includes(url)) sources.push(url);
    const timeout = createTimeoutSignal({ parentSignal: signal, timeoutMs: 20_000, timeoutReason: "probe-timeout" });
    try {
      const result = await read(timeout.signal);
      throwIfAborted(signal);
      if (result === null) blockers.add(`${chain}-pin-or-identity-unverified`);
      return result;
    } catch {
      throwIfAborted(signal);
      blockers.add(`${chain}-${timeout.isTimedOut() ? "timeout" : "read-failed"}`);
      return null;
    } finally { timeout.dispose(); }
  }

  const vault = deployments.find(d => d.deploymentKey === key("ethereum", VAULT));
  const canonical = vault?.stock;
  const ethereum = await probe("ethereum", PUBLIC_RPC_URLS.ethereum!, async child => {
    const state = await readWords("ethereum", PUBLIC_RPC_URLS.ethereum!, clockSec, child, [
      [VAULT, TOTAL_SUPPLY_SELECTOR], [VAULT, DECIMALS_SELECTOR], [VAULT, encodeBalanceOfCallData(ADAPTER)],
      [ADAPTER, tokenCall], [ADAPTER, endpointCall], [ADAPTER, sharedDecimalsCall],
      [ETHEREUM_ENDPOINT, eidCall], [ADAPTER, conversionCall],
      ...Object.values(EIDS).map(eid => [ADAPTER, peerCall(eid)] as const),
    ], canonical?.blockHash ? { ...canonical, blockHash: canonical.blockHash } : undefined);
    if (!state) return null;
    const { words: [total, decimals, locked, token, endpoint, shared, localEid, conversion, ...peers], ...pin } = state;
    if (BigInt(decimals!) !== 18n || token !== addressWord(VAULT) || BigInt(shared!) !== 6n ||
        endpoint !== addressWord(ETHEREUM_ENDPOINT) || BigInt(localEid!) !== BigInt(ETHEREUM_EID) ||
        BigInt(conversion!) !== 10n ** 12n) return null;
    if (!pin.finalized) blockers.add("ethereum-census-pin-not-finalized");
    const totalSupplyRaw = BigInt(total!).toString();
    if (canonical && canonical.rawTokenUnits !== totalSupplyRaw) blockers.add("ethereum-census-stock-mismatch");
    if (BigInt(locked!) > BigInt(total!)) blockers.add("escrow-exceeds-vault-supply");
    return {
      ...pin, vault: VAULT, adapter: ADAPTER, endpoint: ETHEREUM_ENDPOINT, eid: ETHEREUM_EID,
      totalSupplyRaw, escrowRaw: BigInt(locked!).toString(),
      outsideAdapterRaw: BigInt(locked!) <= BigInt(total!) ? (BigInt(total!) - BigInt(locked!)).toString() : null,
      peers: Object.entries(EIDS).map(([chain, eid], i) => {
        const peer = peers[i]!;
        const catalog = deployments.find(d => d.chain === chain);
        if (BigInt(peer) !== 0n && !catalog) blockers.add(`uncatalogued-peer:${chain}`);
        if (BigInt(peer) !== 0n && catalog && /^0x[0-9a-f]{40}$/.test(catalog.address)) {
          if (peer !== addressWord(catalog.address)) blockers.add(`unexpected-hub-peer:${chain}`);
          if (!REMOTE_ENDPOINTS.has(chain)) blockers.add(`missing-reviewed-endpoint:${chain}`);
        }
        if (chain === "solana" && peer !== SOLANA_OFT) blockers.add("solana-oft-peer-unverified");
        if (BigInt(peer) === 0n && catalog && chain !== "ton") blockers.add(`unpeered-catalog-deployment:${chain}`);
        return { chain, eid, peer };
      }),
    };
  });
  const hubPeer = (chain: string) => ethereum?.peers.find(row => row.chain === chain)?.peer;
  // A local staking receipt can exist with no current LayerZero peer. Never
  // subtract the jetton supply, or infer zero backing from an unset peer.
  const ton = await probe("ton", TON_RPC, async child => {
    const data = await fetchTonJettonSupply(TON_JETTON, child, TON_RPC, { clockSec, expectedDecimals: 6 });
    return data && current(clockSec, data.blockTimestampSec) ? {
      ...data, master: TON_JETTON, rawSupply: data.rawSupply.toString(),
    } : null;
  });
  const aptosStock = await probe("aptos", APTOS_PUBLIC_REST_URL, async child => {
    const data = await fetchMoveFungibleAssetSupply(APTOS_OFT, child, APTOS_PUBLIC_REST_URL, undefined, {
      clockSec, identityKind: "oft-package", expectedMetadataAddress: APTOS_FA, expectedChainId: 1, expectedDecimals: 6,
    });
    if (!data?.ledgerTimestampSec || !current(clockSec, data.ledgerTimestampSec) || data.metadataAddress !== APTOS_FA ||
      !data.responseSha256 || data.decimals !== 6) return null;
    return { ...data, ledgerTimestampSec: data.ledgerTimestampSec, oft: APTOS_OFT, rawSupply: data.rawSupply.toString() };
  });
  const binding = aptosStock && await probe("aptos-peer", APTOS_PUBLIC_REST_URL, child =>
    readAptosBinding(aptosStock.ledgerVersion, aptosStock.rawSupply, aptosStock.ledgerTimestampSec, child));
  const hubNamesOft = ethereum ? hubPeer("aptos") === APTOS_OFT : null;
  const aptos = aptosStock && {
    ...aptosStock, hubNamesOft, binding,
    reciprocal: binding && ethereum && Math.abs(ethereum.observedAtSec - aptosStock.ledgerTimestampSec) <= observationMaxSkewSec
      ? hubNamesOft && binding.peer === addressWord(ADAPTER) : null,
  };
  if (!aptos?.reciprocal) blockers.add("aptos-oft-binding-unverified");
  const aptosCensus = deployments.find(d => d.deploymentKey === key("aptos", APTOS_FA))?.stock;
  if (aptos && aptosCensus && (aptos.ledgerVersion !== aptosCensus.blockNumber ||
    aptos.ledgerTimestampSec !== aptosCensus.observedAtSec || aptos.rawSupply !== aptosCensus.rawTokenUnits)) {
    blockers.add("aptos-census-pin-or-stock-mismatch");
  }

  // Inspect the actual token and OApp separately. The TIP-20 issuer role
  // proves mint capability only; it cannot establish historical exclusivity.
  const supplyRpcs: Readonly<Record<string, { rpcUrl: string }>> = SUPPLY_RPC_DEFAULTS;
  const supplemental = await mapWithConcurrency([...REMOTE_ENDPOINTS], 3, async ([chain, endpoint]) => {
    const token = chain === "tempo" ? TEMPO_TOKEN : ADAPTER;
    const oft = chain === "tempo" ? TEMPO_OFT : ADAPTER;
    const deployment = deployments.find(d => d.deploymentKey === key(chain, token));
    const census = deployment?.stock;
    const url = chain === "hyperevm" ? HYPEREVM_HISTORY_RPC_URL : PUBLIC_RPC_URLS[chain] ?? supplyRpcs[chain]?.rpcUrl;
    if (!url) {
      blockers.add(`missing-rpc:${chain}`);
      return { chain, token, oft, endpoint, eid: EIDS[chain], observation: null };
    }
    const observation = await probe(chain, url, async child => {
      const state = await readWords(chain, url, clockSec, child, [
        [token, TOTAL_SUPPLY_SELECTOR], [token, DECIMALS_SELECTOR], [oft, tokenCall], [oft, peerCall(ETHEREUM_EID)],
        [oft, sharedDecimalsCall], [oft, endpointCall], [endpoint, eidCall], [oft, conversionCall],
        ...(chain === "tempo" ? [[token, toFunctionSelector("hasRole(address,bytes32)") + encodeAddress(oft) + issuerRole.slice(2)] as const] : []),
      ], census?.blockHash ? { ...census, blockHash: census.blockHash } : undefined);
      if (!state) return null;
      const { words: [stock, decimals, underlying, peer, shared, remoteEndpoint, eid, conversion, role], ...pin } = state;
      if (underlying !== addressWord(token) || BigInt(shared!) !== 6n || BigInt(decimals!) !== (chain === "tempo" ? 6n : 18n) ||
        remoteEndpoint !== addressWord(endpoint) || Number(BigInt(eid!)) !== EIDS[chain] ||
        BigInt(conversion!) !== 10n ** (BigInt(decimals!) - 6n)) return null;
      if (!pin.finalized) blockers.add(`${chain}-pin-not-finalized`);
      const rawSupply = BigInt(stock!).toString();
      const matchesCensus = census ? census.rawTokenUnits === rawSupply && deployment.decimals === Number(BigInt(decimals!)) : null;
      if (matchesCensus === false) blockers.add(`${chain}-census-stock-mismatch`);
      const reciprocal = ethereum && Math.abs(ethereum.observedAtSec - pin.observedAtSec) <= observationMaxSkewSec
        ? peer === addressWord(ADAPTER) && hubPeer(chain) === addressWord(oft) : null;
      if (!reciprocal) blockers.add(`${chain}-reciprocal-peer-unverified`);
      const oftHasIssuerRole = decodeStrictBoolWord(role);
      if (chain === "tempo" && !oftHasIssuerRole) blockers.add("tempo-issuer-role-unverified");
      return { ...pin, rawSupply, matchesCensus, decimals: Number(BigInt(decimals!)), peer, reciprocal, oftHasIssuerRole };
    });
    return { chain, token, oft, endpoint, eid: EIDS[chain], observation };
  }, { signal });
  const evidenceClocks = [
    ethereum?.observedAtSec, aptos?.ledgerTimestampSec, ton?.blockTimestampSec,
    ...supplemental.map(d => d.observation?.observedAtSec), ...deployments.map(d => d.stock?.observedAtSec),
  ].filter(time => time !== undefined);
  if (Math.max(...evidenceClocks) - Math.min(...evidenceClocks) > observationMaxSkewSec) blockers.add("deployment-observation-skew");

  // Reproduce the existing stock probe's *whole* reviewed basket in vault
  // units. Never turn a partial sum, pending guess or remote-only stock into
  // an allocation. The signed difference is diagnostic even when exactly zero.
  const basket = deployments.filter(d => d.inStockProbe);
  const receipts = basket.filter(d => d.chain !== "ethereum");
  const times = basket.flatMap(d => d.stock ? [d.stock.observedAtSec] : []);
  let probeReceiptStockRaw: string | null = null;
  let probeStockDifferenceRaw: string | null = null;
  if (vault?.decimals !== 18 ||
      !roster || selected.size !== roster.length || basket.length !== selected.size || !receipts.length ||
      !selected.has(key("ethereum", VAULT)) || CURATED_AGGREGATE_ESCROW_RESIDUALS[ASSET]?.escrowAddress !== ADAPTER ||
      receipts.some(d => d.chain === "ton" || d.chain === "aptos" || d.chain === "tempo" ||
        d.decimals === null || d.decimals > 18)) blockers.add("stock-probe-inventory-mismatch");
  else if (times.length !== basket.length || extraRows || supplemental.some(d =>
    d.observation?.matchesCensus === false && selected.has(key(d.chain, d.token)))) blockers.add("stock-probe-incomplete");
  else if (Math.max(...times) - Math.min(...times) > observationMaxSkewSec) blockers.add("stock-probe-skew");
  else if (ethereum && ethereum.outsideAdapterRaw !== null && canonical?.rawTokenUnits === ethereum.totalSupplyRaw) {
    const receiptRaw = receipts.reduce((sum, d) => sum + BigInt(d.stock!.rawTokenUnits) * 10n ** BigInt(18 - d.decimals!), 0n);
    probeReceiptStockRaw = receiptRaw.toString();
    probeStockDifferenceRaw = (BigInt(ethereum.escrowRaw) - receiptRaw).toString();
    if (receiptRaw > BigInt(ethereum.escrowRaw)) blockers.add("receipt-stock-exceeds-escrow");
    if (receiptRaw < BigInt(ethereum.escrowRaw)) blockers.add("escrow-exceeds-probed-receipts");
  }
  return {
    assetId: ASSET, status: "blocked" as const, clockSec, observationMaxAgeSec, observationMaxSkewSec,
    sources, references: [
      "https://docs.ethena.fi/technical-design/key-addresses", "https://ethena.ston.fi/",
      "https://docs.layerzero.network/v2/concepts/technical-reference/oft-reference",
      "https://docs.layerzero.network/v2/deployments/chains/ethereum",
      "https://metadata.layerzero-api.com/v1/metadata/deployments",
      `https://eth.blockscout.com/api/v2/smart-contracts/${ADAPTER}`,
      "https://www.npmjs.com/package/@layerzerolabs/lz-definitions/v/4.0.24",
      "https://tempo.com/developers/docs/protocol/tip20/spec",
    ],
    census: { expected: deployments.length, observed: deployments.filter(d => d.stock).length, extraRows },
    deployments, ethereum, aptos, ton, supplemental,
    probeReceiptStockRaw, probeStockDifferenceRaw, pendingRaw: null, blockers: [...blockers],
  };
}
