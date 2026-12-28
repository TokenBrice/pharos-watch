import { mapWithConcurrency } from "@shared/lib/concurrency";
import { isFixedDecimalDeployment } from "@shared/lib/deployment-amounts";
import { supportsEvmRpcBlockSelectors } from "@shared/lib/evm-rpc-capabilities";
import {
  getOnchainSupplyHoldReason, isKinesisWrapperSupplyId, isOnchainSupplyPartitionExcluded, leavesOutReviewedStock, onchainSupplyProbeFamily, REVIEWED_ONCHAIN_SUPPLY_PLANS,
  selectCuratedAggregateOnchainSupplyProbeContracts, selectSupplementalOnchainSupplyProbeContract,
} from "@shared/lib/onchain-supply-probe";
import { isRecord } from "@shared/lib/type-guards";
import { CHAIN_META } from "@shared/types/chain-identity";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { Comparison, Finding, PublishedCoin, RegistryCoin } from "../maintenance/check-registry-drift";
import { SOLANA_CLOCK } from "./registry-control-authorities";
import { belowComparisonFloor, createDriftRpc, isCurrentObservation, publicOperators } from "./registry-control-drift";

/** Independent operators can observe different blocks. Larger differences leave the comparison unsettled. */
const OPERATOR_BAND = 0.01;
/** Public nodes on fast chains drop state after about 30 seconds, so coins share a block only this long. */
const PIN_MAX_AGE_MS = 15_000;
/** A failed block read is not kept, but an endpoint that keeps failing may not use up the run. */
const PIN_FAILURE_LIMIT = 3;
const SOLANA_TOKEN_PROGRAMS: readonly unknown[] = ["spl-token", "spl-token-2022"];

export type SuppliedCoin = Omit<RegistryCoin, "contracts"> & Pick<StablecoinMeta, "contracts">;
interface TokenLeg { chain: string; address: string; decimals: number; mayBeZero: boolean }
type TokenReader = (url: string, leg: TokenLeg) => Promise<number>;

/**
 * The contracts whose supplies add up to the whole coin, taken from the reviewed supply plans. A lock-and-mint copy is
 * already inside its canonical chain's supply and is left out. Undefined when no complete perimeter is reviewed, null
 * when there is one that this reader cannot add up: other chain families, a reader of its own, issuer stock to subtract,
 * separate rates, or a plan that no longer matches the registered contracts. Kinesis wrappers are only part of the coin.
 */
function completeTokenLegs(coin: SuppliedCoin): TokenLeg[] | null | undefined {
  const plan = REVIEWED_ONCHAIN_SUPPLY_PLANS[coin.id];
  if (isOnchainSupplyPartitionExcluded(coin.id) || getOnchainSupplyHoldReason(coin.id) || plan?.nativeWorkflow
    || isKinesisWrapperSupplyId(coin.id)) return undefined;
  const roster = selectCuratedAggregateOnchainSupplyProbeContracts(coin);
  const single = selectSupplementalOnchainSupplyProbeContract(coin);
  // The roster leaves out which legs need their own reader, so ask the plan.
  if (plan?.aggregateContracts && (!roster || plan.aggregateContracts.some(({ reader }) => reader))) return null;
  if (!roster && !single) return undefined;
  const selected = roster ?? [{ config: { chain: single!.chain }, contract: single! }];
  if (plan?.shareRates || plan?.unreadableDeployments?.length || plan?.excludedBalances || leavesOutReviewedStock(coin.id)
    || selected.some(({ config }) => config.scaledUi || config.hotwallet)) return null;
  const canonical = plan?.canonicalSupplyChain;
  const counted = canonical ? selected.filter(({ config }) => config.chain === canonical || config.addsToCanonical) : selected;
  if (canonical && counted.filter(({ config }) => !config.addsToCanonical).length !== 1) return null;
  const legs = counted.flatMap(({ config, contract }) => {
    const family = onchainSupplyProbeFamily(contract, config.stellarAssetCode);
    return isFixedDecimalDeployment(contract) && (family === "evm" || family === "solana")
      ? [{ chain: contract.chain, address: contract.address, decimals: contract.decimals, mayBeZero: config.allowZeroSupply === true }] : [];
  });
  return legs.length > 0 && legs.length === counted.length ? legs : null;
}

export function createTokenReader(fetchImpl: typeof fetch = fetch, retryDelayMs = 1_000): TokenReader {
  const request = createDriftRpc(fetchImpl, retryDelayMs);
  const rpc = (url: string, method: string, params: unknown[]) =>
    request(url, method, params, (value) => value ?? undefined);

  // Read supply and decimals at one height. A stale node, a wrong network or a change of fork invalidates the leg.
  const head = async (url: string, chain: string) => {
    const chainId = await rpc(url, "eth_chainId", []);
    if (typeof chainId !== "string" || !/^0x[0-9a-f]+$/i.test(chainId) || Number(chainId) !== CHAIN_META[chain]?.evmChainId) {
      throw new Error("supply-read-wrong-chain");
    }
    const block = await rpc(url, "eth_getBlockByNumber", ["latest", false]);
    if (!isRecord(block) || typeof block.number !== "string" || !/^0x[0-9a-f]+$/i.test(block.number)
      || typeof block.hash !== "string" || !/^0x[0-9a-f]{64}$/i.test(block.hash)
      || typeof block.timestamp !== "string" || !isCurrentObservation(Number(block.timestamp))) throw new Error("supply-read-stale");
    return { number: block.number, hash: block.hash, timestamp: block.timestamp };
  };
  interface Pin { at: number; failures: number; block?: ReturnType<typeof head> }
  const pins = new Map<string, Pin>();
  const onPinnedBlock = async <T>(url: string, chain: string, readAt: (block: Awaited<ReturnType<typeof head>>) => Promise<T>): Promise<T> => {
    const key = `${chain}:${url}`;
    const pin = pins.get(key) ?? { at: 0, failures: 0 };
    pins.set(key, pin);
    if (pin.failures >= PIN_FAILURE_LIMIT) throw new Error("supply-read-endpoint-down");
    if (!pin.block || Date.now() - pin.at >= PIN_MAX_AGE_MS) {
      pin.at = Date.now();
      pin.block = head(url, chain);
      pin.block.then(() => { pin.failures = 0; }, () => { pin.failures++; });
    }
    const block = pin.block;
    try {
      return await readAt(await block);
    } catch (error) {
      // The node may have dropped this block, so the next contract reads a new one.
      if (pin.block === block) pin.block = undefined;
      throw error;
    }
  };
  return async (url, { chain, address, decimals }) => {
    let raw: unknown, unit: unknown;
    if (chain === "solana") {
      // One finalized snapshot gives the clock, supply and decimals. PublicNode refuses getTokenSupply without a token.
      const answer = await rpc(url, "getMultipleAccounts", [[SOLANA_CLOCK, address], { encoding: "jsonParsed", commitment: "finalized" }]);
      const [clock, mint] = (isRecord(answer) && Array.isArray(answer.value) ? answer.value : []).map((account: unknown) => {
        const data = isRecord(account) && isRecord(account.data) ? account.data : {};
        return isRecord(data.parsed) && isRecord(data.parsed.info) ? { program: data.program, type: data.parsed.type, info: data.parsed.info } : undefined;
      });
      if (clock?.type !== "clock" || typeof clock.info.unixTimestamp !== "number" || !isCurrentObservation(clock.info.unixTimestamp)) throw new Error("supply-read-stale");
      if (mint?.type !== "mint" || !SOLANA_TOKEN_PROGRAMS.includes(mint.program) || mint.info.isInitialized !== true
        || typeof mint.info.supply !== "string" || !/^\d+$/.test(mint.info.supply)) throw new Error("supply-read-invalid");
      ({ supply: raw, decimals: unit } = mint.info);
    } else {
      // Such an endpoint answers from its latest state whatever block is asked, so the closing check proves nothing.
      if (!supportsEvmRpcBlockSelectors(url)) throw new Error("supply-read-unpinned");
      [raw, unit] = await onPinnedBlock(url, chain, async (pin) => {
        const word = async (data: string) => {
          const value = await rpc(url, "eth_call", [{ to: address, data }, pin.number]);
          if (typeof value !== "string" || !/^0x[0-9a-f]{64}$/i.test(value)) throw new Error("supply-read-invalid");
          return value;
        };
        const answers = [await word("0x18160ddd"), Number(await word("0x313ce567"))];
        const end = await rpc(url, "eth_getBlockByNumber", [pin.number, false]);
        if (!isRecord(end) || end.number !== pin.number || end.hash !== pin.hash || end.timestamp !== pin.timestamp
          || !isCurrentObservation(Number(pin.timestamp))) throw new Error("supply-read-pin-changed");
        return answers;
      });
    }
    if (unit !== decimals || typeof raw !== "string") throw new Error("supply-read-invalid");
    return Number(BigInt(raw)) / 10 ** decimals;
  };
}

/**
 * CoinGecko's total against a complete read of the coin's own contracts. One operator per chain settles a match. A
 * difference is read again from other operators: if they disagree the coin counts as not read.
 */
export async function compareListedSupply(
  coins: readonly SuppliedCoin[], published: readonly PublishedCoin[],
  { band, earlier = [], operatorsOf = publicOperators, read = createTokenReader() }:
    { band: number; earlier?: readonly Finding[]; operatorsOf?: typeof publicOperators; read?: TokenReader },
): Promise<Comparison> {
  const listedById = new Map(published.filter((row) => row.listedNative !== undefined).map((row) => [row.id, row.listedNative]));
  const open = new Set(earlier.map(({ key }) => key));
  const findings: Finding[] = [];
  const judged = new Set<string>();
  let [expected, withoutPerimeter] = [0, 0];
  const skipped = new Map<string, number>();
  const skip = (reason: string) => { skipped.set(reason, (skipped.get(reason) ?? 0) + 1); };
  /** Null unless every contract answers, each from the first operator that `used` does not name yet. */
  const total = async (legs: readonly TokenLeg[], used: Map<TokenLeg, string[]>): Promise<number | null> => {
    let sum = 0;
    for (const leg of legs) {
      const tried = used.get(leg) ?? [];
      used.set(leg, tried);
      let amount: number | null = null;
      for (const url of await operatorsOf(leg.chain)) {
        if (tried.includes(url)) continue;
        tried.push(url);
        amount = await read(url, leg).catch(() => null);
        if (amount !== null) break;
      }
      if (amount === null || !Number.isFinite(amount) || amount < 0 || (amount === 0 && !leg.mayBeZero)) return null;
      sum += amount;
    }
    return Number.isFinite(sum) ? sum : null;
  };
  await mapWithConcurrency(coins.filter((coin) => (coin.status ?? "active") === "active" && listedById.has(coin.id)), 6, async (coin) => {
    const legs = completeTokenLegs(coin);
    if (legs === undefined) { withoutPerimeter++; return; }
    expected++;
    const native = listedById.get(coin.id);
    if (!legs) return skip("have contracts this check cannot add up");
    if (native == null || !Number.isFinite(native) || native < 0) return skip("have no current published amount");
    const used = new Map<TokenLeg, string[]>();
    const first = await total(legs, used);
    // The read stops at the first contract without an answer.
    if (first === null) return skip(`have no usable read on ${legs[used.size - 1]!.chain}`);
    const differs = (chain: number) => Math.abs(native - chain) > band * chain;
    let suffix = "";
    if (differs(first) || open.has(coin.id)) {
      const second = await total(legs, used);
      if (second === null && !differs(first)) return skip("match at one operator, too little to clear an earlier finding");
      if (second !== null && (differs(first) !== differs(second) || Math.abs(second - first) > OPERATOR_BAND * first)) {
        return skip("got two different answers");
      }
      if (second === null) suffix = " (one operator)";
    }
    if (differs(first)) {
      const amount = (value: number) => value.toLocaleString("en-US", { maximumSignificantDigits: 4 });
      findings.push({ key: coin.id, ...(first > 0 && { ratio: native / first }), text: `published ${amount(native)} tokens from CoinGecko, chain ${amount(first)}${suffix}` });
    }
    judged.add(coin.id);
  });
  const reasons = [...skipped].sort(([a], [b]) => a.localeCompare(b)).map(([reason, count]) => `${count} ${reason}`).join(", ");
  return {
    compared: judged.size, findings: findings.toSorted((a, b) => a.key.localeCompare(b.key)),
    unread: (id) => !judged.has(id), mostlyUnread: belowComparisonFloor(judged.size, expected),
    note: `${expected - judged.size} coins were not compared${reasons && ` (${reasons})`}, ${withoutPerimeter} more have no reviewed complete contract list`,
  };
}
