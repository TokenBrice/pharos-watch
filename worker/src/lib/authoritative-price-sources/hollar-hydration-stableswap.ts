import { isRecord } from "@shared/lib/type-guards";
import { CIRCUIT_SOURCE, USER_AGENT } from "../constants";
import { DEX_PRICE_OBSERVATION_MIN_TVL_USD } from "../dex-cron-constants";
import { throwIfAborted } from "../abort";
import { fetchJsonWithRetry } from "../fetch-retry";
import { hasPublishableCurrentPrice } from "../price-publication-state";
import { logWorkerEvent, logWorkerEventArgs } from "../structured-log";
import { AUTHORITATIVE_MAX_BLOCK_AGE_SEC } from "./constants";
import { resolveTrustedOverrideParent, selectOldestObservedClock, type CurrentPriceOverride, type LivePriceContext, type PriceSourceProvider, type TrustedOverrideParent } from "./helpers";

const SOURCE = "hydration-stableswap";
// Ordered mainnet failover. Each attempt reads one host only; the genesis pin
// rejects a testnet such as Nice Hydration (`rpc.nice.hydration.cloud`).
const HOSTS = [
  { name: "primary", url: "https://rpc.hydradx.cloud" },
  { name: "secondary", url: "https://hydration-rpc.n.dwellir.com" },
] as const;
const GENESIS = "0xafdc188f45c71dacbaa0b62e16a91f726c7b8699a9748cdf715459de6b7f366d";
// Two serial batches per host and at most two hosts fit the 6s candidate deadline.
const REQUEST_TIMEOUT_MS = 1_400;
const MAX_AGE_SEC = AUTHORITATIVE_MAX_BLOCK_AGE_SEC;
const HOLLAR = 222;
const UNIT = 10n ** 18n;
const SAMPLE = 1_000n;
const DEPTH_MULTIPLE = 100n;
const MAX_SPREAD_BPS = 500;
// blake2_128_concat(u32le(id)) for each pool and asset id.
const ID_KEY: Record<number, string> = {
  110: "1306d8e133f2a20f05849285a634ff226e000000", 111: "3d5443f2ed15d18b5283b3a1972142a96f000000",
  222: "0b7a1acca77abc693e0289ab5a2b4909de000000", 1002: "7f2072543d39c452e533542863875651ea030000",
  1003: "9e33584c644370201ab6d4d2c7157ce4eb030000",
};
const STABLESWAP = "0x58972220a05bbe4c157921de509b5316"; // twox128("Stableswap")
const poolsKey = (pool: number) => `${STABLESWAP}4c72016d74b63ae83d79b02efdb5528e${ID_KEY[pool]}`;
const pegsKey = (pool: number) => `${STABLESWAP}a4f46bb2b8769ef8c61169a03c329686${ID_KEY[pool]}`;
const tradabilityKey = (pool: number, asset: number) => `${STABLESWAP}ac9cb06b4d9903a0e21485d412426838${ID_KEY[pool]}${ID_KEY[asset]}`;
const assetKey = (asset: number) => `0x6e9a9b71050cd23f2d7d1b72e8c1a625682a59d51ab9e48a8c8cc418ff9708d2${ID_KEY[asset]}`;
const TIMESTAMP_NOW = "0xf0c365c3cf59d671eb72da0e7a4113c49f1f0515f462cdcf84e0f1d6045dfcbb";
const SYSTEM_NUMBER = "0x26aa394eea5630e07c48ae0c9558cef702a5c1b19ab7a04f536c519aca4983ac";
// Canonical HOLLAR pools; accounts are blake2_256("sts" ++ u32le(pool id)).
const POOLS = [
  { id: 110, pair: 1003, parent: "usdc-circle", account: "0cfd4ae3c8db0e5d06a84cd788c72cb15f8d0c247117b1cc75f69907002674c6" },
  { id: 111, pair: 1002, parent: "usdt-tether", account: "a2b5686f85e1059633c979983f2269dfc40a7c79136424553c818a60d2a65d03" },
] as const;
// AssetRegistry symbol (hex) and decimals for each asset the quote normalizes.
const ASSETS: Record<number, [symbol: string, decimals: number]> = {
  222: ["484f4c4c4152", 18], 1003: ["6155534443", 6], 1002: ["6155534454", 6],
};
const ASSET_IDS: readonly number[] = [HOLLAR, 1003, 1002];
const u32le = (value: number) => value.toString(16).padStart(8, "0").match(/../g)!.reverse().join("");
const le = (hex: string, at: number, bytes: number): bigint =>
  BigInt(`0x${hex.slice(2 + at * 2, 2 + (at + bytes) * 2).match(/../g)!.reverse().join("")}`);
const U256 = 1n << 256n;
const U128 = 1n << 128n;
const u256 = (value: bigint): bigint => { if (value >= U256) throw new RangeError("u256 overflow"); return value; };
const converged = (prev: bigint, next: bigint) => next <= prev ? prev - next < 1n : next - prev <= 1n;

// HydraDX-math stableswap (`math/src/stableswap/math.rs`) for default (1, 1) pegs:
// sorted normalized reserves, ann = amplification * n, +2 rounding per Newton step.
function calculateD(reserves: bigint[], amplification: bigint): bigint {
  const xp = [...reserves].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const n = BigInt(xp.length), ann = amplification * n, sum = xp.reduce((a, b) => a + b, 0n);
  let d = sum;
  for (let i = 0; i < 64; i += 1) {
    let dp = d;
    for (const x of xp) dp = u256(dp * d) / (x * n);
    const prev = d;
    d = u256((ann * sum + dp * n) * d) / ((ann - 1n) * d + (n + 1n) * dp) + 2n;
    if (converged(prev, d)) break;
  }
  if (d >= U128) throw new RangeError("D exceeds u128");
  return d;
}

function calculateY(others: bigint[], d: bigint, amplification: bigint): bigint {
  const n = BigInt(others.length + 1), ann = amplification * n;
  let c = d;
  for (const x of [...others].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) c = u256(c * d) / (x * n);
  c = u256(c * d) / (ann * n);
  const b = others.reduce((a, x) => a + x, 0n) + d / ann;
  let y = d;
  for (let i = 0; i < 128; i += 1) {
    const prev = y;
    const denominator = 2n * y + b - d;
    if (denominator <= 0n) throw new RangeError("Y denominator");
    y = u256(y * y + c) / denominator + 2n;
    if (converged(prev, y)) break;
  }
  if (y >= U128) throw new RangeError("Y exceeds u128");
  return y;
}

/** Ramp per `calculate_amplification`, using the parachain `System` block number. */
function calculateAmplification(initial: bigint, final: bigint, initialBlock: bigint, finalBlock: bigint, block: bigint): bigint {
  if (block < initialBlock || finalBlock <= initialBlock) return initial;
  if (block >= finalBlock) return final;
  const step = (final > initial ? final - initial : initial - final) * (block - initialBlock) / (finalBlock - initialBlock);
  return final > initial ? initial + step : initial - step;
}

/** Exact `calculate_out_given_in_with_fee` for an 18-decimal input and 6-decimal output. */
function quoteHydrationStableswapSell(reserveIn: bigint, reserveOut6: bigint, amountIn: bigint, amplification: bigint, feePermill: bigint): bigint {
  const reserveOut = reserveOut6 * 10n ** 12n;
  const y = calculateY([reserveIn + amountIn], calculateD([reserveIn, reserveOut], amplification), amplification);
  if (y > reserveOut) throw new RangeError("Y exceeds reserve");
  const gross = (reserveOut - y) / 10n ** 12n;
  const out = gross > 0n ? gross - 1n : 0n;
  return out - (out * feePermill) / 1_000_000n;
}

type Rows = readonly (string | null)[];

async function rpcBatch(host: string, calls: readonly (readonly [string, readonly unknown[]])[], signal?: AbortSignal): Promise<Rows | null> {
  const result = await fetchJsonWithRetry<unknown>(host, {
    method: "POST", signal,
    headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": USER_AGENT },
    body: JSON.stringify(calls.map(([method, params], id) => ({ jsonrpc: "2.0", id, method, params }))),
  }, 0, { timeoutMs: REQUEST_TIMEOUT_MS, maxResponseBytes: 64 * 1024 });
  throwIfAborted(signal);
  if (!result?.response.ok || !Array.isArray(result.body) || result.body.length !== calls.length) return null;
  const rows = new Map<number, string | null>();
  for (const row of result.body) {
    if (!isRecord(row) || typeof row.id !== "number" || rows.has(row.id) || row.error !== undefined) return null;
    const value = row.result;
    if (value !== null && (typeof value !== "string" || value.length % 2 !== 0 || !/^0x[0-9a-f]*$/.test(value))) return null;
    rows.set(row.id, value);
  }
  return calls.every((_, id) => rows.has(id)) ? calls.map((_, id) => rows.get(id)!) : null;
}

type Host = (typeof HOSTS)[number];
interface HydrationSnapshot { host: Host["name"]; blockNumber: bigint; observedAt: number; rows: Rows }

const STATE_KEYS = [TIMESTAMP_NOW, SYSTEM_NUMBER, ...POOLS.flatMap(({ id, pair }) =>
  [poolsKey(id), pegsKey(id), tradabilityKey(id, HOLLAR), tradabilityKey(id, pair)]), ...ASSET_IDS.map(assetKey)];
const STATE_ROW = { pool: 2, asset: 2 + POOLS.length * 4, balance: 2 + POOLS.length * 4 + ASSET_IDS.length } as const;

async function readSnapshot(host: Host, signal?: AbortSignal): Promise<HydrationSnapshot | string> {
  // Serial body-consumed batches: identity and finalized head first, then every
  // state read pinned to that finalized hash.
  const head = await rpcBatch(host.url, [["chain_getBlockHash", [0]], ["chain_getFinalizedHead", []]], signal);
  if (!head) return "head-unavailable";
  const hash = head[1];
  if (head[0] !== GENESIS || hash?.length !== 66) return "genesis";
  const rows = await rpcBatch(host.url, [
    ...STATE_KEYS.map((key) => ["state_getStorage", [key, hash]] as const),
    ...POOLS.flatMap(({ pair, account }) => [HOLLAR, pair].map((asset) =>
      ["state_call", ["CurrenciesApi_free_balance", `0x${u32le(asset)}${account}`, hash]] as const)),
  ], signal);
  if (!rows) return "state-unavailable";
  if (rows[0]?.length !== 18 || rows[1]?.length !== 10) return "clock-malformed";
  const observedAt = Math.floor(Number(le(rows[0], 0, 8)) / 1000);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!(observedAt > 0) || observedAt > nowSec + 5 || nowSec - observedAt >= MAX_AGE_SEC) return "block-age";
  return { host: host.name, blockNumber: le(rows[1], 0, 4), observedAt, rows };
}

/** SCALE `AssetDetails`: returns decimals only when the registry symbol matches. */
function readAssetDecimals(hex: string | null, symbol: string): number | null {
  if (!hex) return null;
  let at = 2;
  const byte = () => { const value = Number.parseInt(hex.slice(at, at + 2), 16); at += 2; return value; };
  const vec = () => {
    const first = byte();
    const length = (first & 3) === 0 ? first >> 2 : (first & 3) === 1 ? (first | (byte() << 8)) >> 2 : -1;
    if (length < 0) throw new RangeError("compact");
    const value = hex.slice(at, at + length * 2); at += length * 2; return value;
  };
  const option = <T>(read: () => T): T | null => { const tag = byte(); if (tag > 1) throw new RangeError("option"); return tag ? read() : null; };
  option(vec);
  if (byte() > 5) return null; // AssetType
  at += 32; // existential deposit
  const registered = option(vec), decimals = option(byte);
  option(() => { at += 32; });
  return byte() <= 1 && at === hex.length && registered === symbol ? decimals : null;
}

interface PoolQuote { pool: number; price: number; tvlUsd: number; parent: TrustedOverrideParent }

function evaluatePool(index: number, snapshot: HydrationSnapshot, parent: TrustedOverrideParent): PoolQuote | string {
  const { id, pair } = POOLS[index];
  const { rows } = snapshot;
  const [info, pegs, sellRule, buyRule] = rows.slice(STATE_ROW.pool + index * 4, STATE_ROW.pool + index * 4 + 4);
  if (info?.length !== 52 || !info.startsWith("0x08") || le(info, 1, 4) !== BigInt(HOLLAR) || le(info, 5, 4) !== BigInt(pair)) return "identity";
  if ([HOLLAR, pair].some((asset) =>
    readAssetDecimals(rows[STATE_ROW.asset + ASSET_IDS.indexOf(asset)], ASSETS[asset][0]) !== ASSETS[asset][1])) return "decimals";
  if (pegs !== null) return "pegs";
  const allows = (rule: string | null, bit: number) => rule === null || (rule.length === 4 && (Number.parseInt(rule.slice(2), 16) & bit) !== 0);
  if (!allows(sellRule, 1) || !allows(buyRule, 2)) return "tradability";
  const [initialAmp, finalAmp, fee] = [le(info, 9, 2), le(info, 11, 2), le(info, 21, 4)];
  if (initialAmp === 0n || finalAmp === 0n || fee >= 1_000_000n) return "pool-params";
  const [hollarHex, pairHex] = rows.slice(STATE_ROW.balance + index * 2, STATE_ROW.balance + index * 2 + 2);
  if (hollarHex?.length !== 34 || pairHex?.length !== 34) return "reserves-malformed";
  const hollar = le(hollarHex, 0, 16), output = le(pairHex, 0, 16);
  if (hollar < 10_000n * UNIT || output < 10_000n * 10n ** 6n) return "inventory";
  const amp = calculateAmplification(initialAmp, finalAmp, le(info, 13, 4), le(info, 17, 4), snapshot.blockNumber);
  const small = quoteHydrationStableswapSell(hollar, output, SAMPLE * UNIT, amp, fee);
  const depth = quoteHydrationStableswapSell(hollar, output, SAMPLE * DEPTH_MULTIPLE * UNIT, amp, fee);
  if (small <= 0n || depth <= 0n || depth >= output ||
    depth * 100n < small * DEPTH_MULTIPLE * 95n || depth * 100n > small * DEPTH_MULTIPLE * 105n) return "quote-depth";
  const parentPrice = parent.trustedParent.price;
  const price = Number(small) / Number(SAMPLE * 10n ** 6n) * parentPrice;
  const tvlUsd = Number(hollar) / 1e18 * price + Number(output) / 1e6 * parentPrice;
  if (!Number.isFinite(price) || price <= 0) return "price-invalid";
  if (!Number.isFinite(tvlUsd) || tvlUsd < DEX_PRICE_OBSERVATION_MIN_TVL_USD) return "tvl-floor";
  return { pool: id, price, tvlUsd, parent };
}

export async function fetchHollarHydrationPrice(context: LivePriceContext, signal?: AbortSignal): Promise<CurrentPriceOverride | null> {
  const reject = (reason: string): null => { context.lastRejectionReason = `${SOURCE}:${reason}`; return null; };
  const fresh = (observedAt: number) => Math.floor(Date.now() / 1000) - observedAt < MAX_AGE_SEC;
  const parents = POOLS.map(({ parent }) => {
    const trusted = resolveTrustedOverrideParent(context, parent, () => `HOLLAR: trusted ${parent} unavailable`,
      { allowFreshReplaySafeSingleSourceParent: true });
    const age = trusted ? Math.floor(Date.now() / 1000) - trusted.trustedParent.observedAt : -1;
    return trusted && age >= 0 && age < MAX_AGE_SEC ? trusted : null;
  });
  if (parents.every((parent) => parent === null)) return reject("parent-unavailable");
  // One admitted parent is enough to quote its pool; per-pool reasons own the ledger.
  context.lastUntrustedParent = null;
  let snapshot: HydrationSnapshot | string = "rpc-unavailable";
  for (const host of HOSTS) {
    snapshot = await readSnapshot(host, signal);
    if (typeof snapshot !== "string") break;
    logWorkerEventArgs("lib", "warn", `[${SOURCE}] ${host.name} host rejected: ${snapshot}`);
  }
  if (typeof snapshot === "string") return reject(snapshot);
  const loaded = snapshot;
  const outcomes = POOLS.map((_, index) => {
    const parent = parents[index];
    if (!parent) return "parent-unavailable";
    try {
      const quote = evaluatePool(index, loaded, parent);
      return typeof quote === "string" || fresh(parent.trustedParent.observedAt) ? quote : "dependency-age";
    } catch { return "state-malformed"; }
  });
  const quotes = outcomes.filter((outcome): outcome is PoolQuote => typeof outcome !== "string");
  if (quotes.length === 0) return reject(outcomes.map((outcome, i) => `${POOLS[i].id}-${outcome as string}`).join("+"));
  const prices = quotes.map((quote) => quote.price);
  if ((Math.max(...prices) - Math.min(...prices)) * 10_000 > MAX_SPREAD_BPS * Math.min(...prices)) return reject("pool-divergence");
  const tvlUsd = quotes.reduce((sum, quote) => sum + quote.tvlUsd, 0);
  const price = quotes.reduce((sum, quote) => sum + quote.price * quote.tvlUsd, 0) / tvlUsd;
  const { observedAt, observedAtMode } = selectOldestObservedClock([
    { observedAt: loaded.observedAt, observedAtMode: "upstream" },
    ...quotes.map((quote) => quote.parent.trustedParent),
  ]);
  if (!Number.isFinite(price) || price <= 0) return reject("price-invalid");
  if (!fresh(observedAt)) return reject("dependency-age");
  logWorkerEvent({
    scope: "lib", level: "info", event: "hydration_stableswap_served", provider: SOURCE, source: SOURCE,
    message: `[${SOURCE}] served HOLLAR from ${quotes.length} pool(s)`,
    metadata: {
      hostFamily: loaded.host, blockNumber: Number(loaded.blockNumber), observedAt,
      pools: quotes.map(({ pool, price: poolPrice, tvlUsd: poolTvl }) => ({ pool, price: poolPrice, tvlUsd: Math.round(poolTvl) })),
      rejectedPools: outcomes.flatMap((outcome, i) => typeof outcome === "string" ? [`${POOLS[i].id}-${outcome}`] : []),
    },
  });
  return { price, source: SOURCE, confidence: "fallback", observedAt, observedAtMode };
}

export const hollarHydrationStableswapProvider: PriceSourceProvider = {
  source: SOURCE, liveMissingOnly: true, liveCircuitSource: CIRCUIT_SOURCE.HOLLAR_HYDRATION,
  livePriority: 1, liveTimeoutMs: 6_000, matches: (id) => id === "hollar-hydrated",
  // The scheduler orders on one parent; the USDC pool admits its own trusted parent independently.
  liveParentByAssetId: { "hollar-hydrated": "usdt-tether" },
  async fetchLivePrice(asset, context, signal) {
    return hasPublishableCurrentPrice(asset) ? null : fetchHollarHydrationPrice(context, signal);
  },
};
