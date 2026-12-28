import { z } from "zod";
import { getChainObservationRequests, type ChainObservationContext } from "./chain-observation-context";
import { throwIfAborted } from "./abort";
import { redactProviderUrls } from "./safe-error-message";
import { toErrorMessage } from "@shared/lib/error-utils";
import { PUBLIC_RPC_URLS } from "@shared/lib/chain-rpc-registry";
import { DWELLIR_NATIVE_ENDPOINTS, type DwellirNativeEndpoint } from "@shared/lib/dwellir-native-endpoints";
import { sha256Hex } from "@shared/lib/sha256";
import { stableJsonStringifyV1 } from "@shared/lib/stable-json";
import { getRpcAuthHeaders, registryRpcUrls } from "./chain-registry";

const SolanaContextSchema = z.object({ slot: z.number().int().optional() });
/** `getBlockTime` answers `result: <unix seconds>`, or null when the slot is unavailable. */
const SolanaBlockTimeSchema = z.object({ result: z.number().int().nullable().optional() });
/** `getAccountInfo(jsonParsed)` of an SPL mint; `result` is null for an unknown account. */
const SolanaMintAccountSchema = z.object({
  result: z.object({
    context: SolanaContextSchema.optional(),
    value: z.object({
      owner: z.string().optional(),
      data: z.object({
        parsed: z.object({
          type: z.string().optional(),
          info: z.object({ supply: z.string().optional(), decimals: z.number().int().optional() }).optional(),
        }).optional(),
      }).optional(),
    }).nullable().optional(),
  }).nullable().optional(),
});
/** `getTokenSupply`; `result` is null for an unknown mint. */
const SolanaTokenSupplySchema = z.object({
  result: z.object({
    context: SolanaContextSchema.optional(),
    value: z.object({ amount: z.string().optional() }).optional(),
  }).nullable().optional(),
});

const SOLANA_RPC_URLS = [
  "https://api.mainnet-beta.solana.com",
  "https://api.mainnet.solana.com",
  "https://solana-rpc.publicnode.com",
] as const;

const MOVE_CONCURRENT_SUPPLY_TYPE = "0x1::fungible_asset::ConcurrentSupply";
const MOVE_METADATA_TYPE = "0x1::fungible_asset::Metadata";

interface MoveLedgerResponse {
  chain_id?: number;
  ledger_version?: string;
  ledger_timestamp?: string;
  oldest_ledger_version?: string;
}

interface MoveBlockResponse {
  first_version?: string;
  last_version?: string;
  block_timestamp?: string;
}

const MOVE_INTEGER_RE = /^(0|[1-9][0-9]*)$/;

function moveTimestampSec(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,19}$/.test(value)) return undefined;
  const seconds = Number(BigInt(value) / 1_000_000n);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined;
}

interface MoveResourceResponse {
  type?: string;
  data?: Record<string, unknown>;
}

export interface MoveFungibleAssetSupplyObservation {
  rawSupply: bigint;
  decimals: number;
  ledgerVersion: string;
  /** Ledger timestamp in unix seconds when the node reports one. */
  ledgerTimestampSec?: number;
  /** Present for identity-bound economic reads; legacy supply probes are unchanged. */
  metadataAddress?: string;
  responseSha256?: string;
}

export interface MoveFungibleAssetSupplyReadOptions {
  clockSec: number;
  expectedChainId?: number;
  /** Exact deployed OFT package identity, resolved through its pinned mint/burn refs. */
  identityKind?: "metadata-address" | "oft-package";
  expectedMetadataAddress?: string;
  expectedDecimals?: number;
  /** Optional streamed body ceiling; omitted readers preserve their existing limits. */
  maxResponseBytes?: number;
}

type DwellirMoveEndpoint = Extract<DwellirNativeEndpoint, { protocol: "aptos-rest" }>;

interface MoveReadPin {
  network?: "aptos" | "movement";
  ledgerVersion?: string;
  ledgerTimestampSec?: number;
}

/**
 * Reads an Aptos-framework fungible asset's supply and decimals at one pinned
 * ledger version. Serves every Move chain on the Aptos framework REST API
 * (Aptos mainnet, Movement).
 */
export async function fetchMoveFungibleAssetSupply(
  metadataAddress: string,
  signal: AbortSignal,
  rpcUrl: string,
  ctx: ChainObservationContext,
  options?: MoveFungibleAssetSupplyReadOptions,
  network?: "aptos" | "movement",
): Promise<MoveFungibleAssetSupplyObservation | null> {
  if (!ctx?.dwellirNative) {
    const movementPin: MoveReadPin | undefined = network === "movement" ? { network } : undefined;
    return fetchMoveSupplyAtEndpoint(metadataAddress, signal, rpcUrl, ctx, options, movementPin);
  }
  const knownEndpoint = DWELLIR_NATIVE_ENDPOINTS.find((entry): entry is DwellirMoveEndpoint =>
    entry.protocol === "aptos-rest" && (options?.expectedChainId !== undefined
      ? entry.expectedChainId === options.expectedChainId
      : PUBLIC_RPC_URLS[entry.network] === rpcUrl.replace(/\/$/, "") || entry.baseUrl === rpcUrl.replace(/\/$/, "")),
  );
  const pin: MoveReadPin = { network: network ?? knownEndpoint?.network };
  let lastError: unknown;
  const tryEndpoint = async (url: string, nativeEndpoint?: DwellirMoveEndpoint) => {
    try {
      return await fetchMoveSupplyAtEndpoint(metadataAddress, signal, url, ctx, options, pin, nativeEndpoint);
    } catch (error) {
      throwIfAborted(signal);
      lastError = error;
      return null;
    }
  };
  const endpoint = DWELLIR_NATIVE_ENDPOINTS.find((entry): entry is DwellirMoveEndpoint =>
    entry.protocol === "aptos-rest" && entry.network === pin.network,
  );
  if (endpoint) {
    const preferred = await tryEndpoint(endpoint.baseUrl, endpoint);
    if (preferred) return preferred;
  }
  if (rpcUrl.replace(/\/$/, "") !== endpoint?.baseUrl) {
    const primary = await tryEndpoint(rpcUrl);
    if (primary) return primary;
  }
  // An unknown custom REST origin can establish chain identity, but cannot
  // select a native route before it has done so.
  const discoveredEndpoint = endpoint ? undefined : DWELLIR_NATIVE_ENDPOINTS.find((entry): entry is DwellirMoveEndpoint =>
    entry.protocol === "aptos-rest" && entry.network === pin.network,
  );
  if (discoveredEndpoint) {
    const preferred = await tryEndpoint(discoveredEndpoint.baseUrl, discoveredEndpoint);
    if (preferred) return preferred;
  }
  if (pin.network) {
    const defaultUrl = PUBLIC_RPC_URLS[pin.network];
    if (rpcUrl.replace(/\/$/, "") !== defaultUrl) {
      const fallback = await tryEndpoint(defaultUrl);
      if (fallback) return fallback;
    }
  }
  if (lastError) throw lastError;
  return null;
}

async function fetchMoveSupplyAtEndpoint(
  metadataAddress: string,
  signal: AbortSignal,
  rpcUrl: string,
  ctx: ChainObservationContext,
  options?: MoveFungibleAssetSupplyReadOptions,
  pin?: MoveReadPin,
  nativeEndpoint?: DwellirMoveEndpoint,
): Promise<MoveFungibleAssetSupplyObservation | null> {
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(metadataAddress)) return null;
  const baseUrl = rpcUrl.replace(/\/$/, "");
  const bounded = options?.expectedMetadataAddress !== undefined
    ? { maxResponseBytes: options.maxResponseBytes ?? 128 * 1024, maxRetries: 0, headers: getRpcAuthHeaders(baseUrl) }
    : options?.maxResponseBytes === undefined ? undefined : { maxResponseBytes: options.maxResponseBytes };
  const read = <T>(url: string) => nativeEndpoint
    ? ctx!.dwellirNative!.readJson<T>(nativeEndpoint.network, url.slice(baseUrl.length), signal, ctx?.jsonRequestExecutor)
    : getChainObservationRequests(ctx).get<T>(url, signal, 10_000, bounded);
  const ledger = await read<MoveLedgerResponse>(baseUrl);
  if (!ledger.ledger_version || !MOVE_INTEGER_RE.test(ledger.ledger_version)) return null;
  if (options?.expectedChainId !== undefined && ledger.chain_id !== options.expectedChainId) return null;
  if (pin && !pin.network) {
    pin.network = DWELLIR_NATIVE_ENDPOINTS.find((entry): entry is DwellirMoveEndpoint =>
      entry.protocol === "aptos-rest" && entry.expectedChainId === ledger.chain_id,
    )?.network;
  }
  if (nativeEndpoint && ledger.chain_id !== nativeEndpoint.expectedChainId) return null;
  if (pin?.network && ledger.chain_id !== DWELLIR_NATIVE_ENDPOINTS.find(
    (entry): entry is DwellirMoveEndpoint => entry.protocol === "aptos-rest" && entry.network === pin.network,
  )!.expectedChainId) return null;
  const oldest = nativeEndpoint?.requiresRetainedLedgerFloor ? ledger.oldest_ledger_version : "0";
  if (oldest === undefined || !MOVE_INTEGER_RE.test(oldest)) return null;
  let ledgerVersion = pin?.ledgerVersion ?? ledger.ledger_version;
  let ledgerTimestampSec = pin?.ledgerVersion ? pin.ledgerTimestampSec : moveTimestampSec(ledger.ledger_timestamp);
  if (BigInt(ledgerVersion) < BigInt(oldest) || BigInt(ledgerVersion) > BigInt(ledger.ledger_version)) return null;
  if (options && !pin?.ledgerVersion) {
    if (!Number.isSafeInteger(options.clockSec) || options.clockSec <= 0 || ledgerTimestampSec === undefined) return null;
    if (ledgerTimestampSec > options.clockSec) {
      // Locate the newest complete block at/before the scoring clock. Never
      // attach an old clock to the latest supply, or read partial block state.
      let low = BigInt(oldest);
      let high = BigInt(ledgerVersion);
      let historicalVersion: string | null = null;
      let historicalTimestamp: number | undefined;
      let bracketed = false;
      let offset = 0n;
      for (let probe = 0; low <= high && probe < 64; probe += 1) {
        throwIfAborted(signal);
        // Near-clock captures need near-head state, not a pruned half-chain
        // probe. Walk back exponentially before bisecting the retained bracket.
        const middle = bracketed ? (low + high) / 2n
          : BigInt(ledgerVersion) > offset ? BigInt(ledgerVersion) - offset : 0n;
        if (middle < BigInt(oldest)) return null;
        const block = await read<MoveBlockResponse>(
          `${baseUrl}/blocks/by_version/${middle}?with_transactions=false`,
        );
        const timestamp = moveTimestampSec(block.block_timestamp);
        if (!block.first_version || !block.last_version || !MOVE_INTEGER_RE.test(block.first_version) ||
            !MOVE_INTEGER_RE.test(block.last_version) || timestamp === undefined) return null;
        const first = BigInt(block.first_version);
        const last = BigInt(block.last_version);
        if (first > middle || last < middle || last > BigInt(ledger.ledger_version)) return null;
        if (timestamp <= options.clockSec) {
          historicalVersion = block.last_version;
          historicalTimestamp = timestamp;
          low = last + 1n;
          bracketed = true;
        } else {
          high = first - 1n;
          const nextOffset = offset === 0n ? 1n : offset * 2n;
          offset = nextOffset > BigInt(ledgerVersion) - high ? nextOffset : BigInt(ledgerVersion) - high;
        }
      }
      if (low <= high || historicalVersion === null || historicalTimestamp === undefined) return null;
      ledgerVersion = historicalVersion;
      ledgerTimestampSec = historicalTimestamp;
    }
  }
  if (pin && !pin.ledgerVersion) {
    pin.ledgerVersion = ledgerVersion;
    pin.ledgerTimestampSec = ledgerTimestampSec;
  }
  if (options?.identityKind === "oft-package") {
    const packageType = `${metadataAddress}::oft_fa::OftImpl`;
    const oft = await read<MoveResourceResponse>(
      `${baseUrl}/accounts/${metadataAddress}/resource/${packageType}?ledger_version=${ledgerVersion}`,
    );
    if (oft.type !== packageType) return null;
    const inner = (value: unknown): unknown =>
      value !== null && typeof value === "object" && "inner" in value ? value.inner : null;
    const metadata = inner(oft.data?.metadata);
    if (typeof metadata !== "string" || !/^0x[0-9a-f]{64}$/.test(metadata)) return null;
    for (const name of ["mint_ref", "burn_ref", "transfer_ref"]) {
      const ref = oft.data?.[name];
      if (ref === null || typeof ref !== "object" || !("metadata" in ref) ||
          inner(ref.metadata) !== metadata) return null;
    }
    metadataAddress = metadata;
  }
  if (options?.expectedMetadataAddress !== undefined &&
      metadataAddress !== options.expectedMetadataAddress) return null;

  const resourceUrl = (type: string) =>
    `${baseUrl}/accounts/${metadataAddress}/resource/${type}?ledger_version=${ledgerVersion}`;
  const supply = await read<MoveResourceResponse>(resourceUrl(MOVE_CONCURRENT_SUPPLY_TYPE));
  const metadata = await read<MoveResourceResponse>(resourceUrl(MOVE_METADATA_TYPE));
  if (supply.type !== MOVE_CONCURRENT_SUPPLY_TYPE || metadata.type !== MOVE_METADATA_TYPE) return null;

  const current = supply.data?.current;
  const raw = current && typeof current === "object" ? (current as Record<string, unknown>).value : null;
  const decimals = metadata.data?.decimals;
  if (typeof raw !== "string" || !/^(0|[1-9][0-9]*)$/.test(raw)) return null;
  if (!Number.isInteger(decimals) || (decimals as number) < 0 || (decimals as number) > 30) return null;
  if (options?.expectedDecimals !== undefined && decimals !== options.expectedDecimals) return null;
  let identity: MoveResourceResponse | undefined;
  if (options?.expectedMetadataAddress !== undefined) {
    identity = await read<MoveResourceResponse>(resourceUrl("0x1::object::ObjectCore"));
    const events = identity.data?.transfer_events as { guid?: { id?: { addr?: unknown } } } | undefined;
    if (identity.type !== "0x1::object::ObjectCore" || events?.guid?.id?.addr !== metadataAddress) return null;
  }

  return {
    rawSupply: BigInt(raw),
    decimals: decimals as number,
    ledgerVersion,
    ...(ledgerTimestampSec !== undefined ? { ledgerTimestampSec } : {}),
    ...(identity ? { metadataAddress, responseSha256: sha256Hex(stableJsonStringifyV1({
      ledgerVersion, ledgerTimestampSec, metadataAddress, supply, metadata, identity,
    })) } : {}),
  };
}

const TonBlockIdSchema = z.object({
  workchain: z.number().int(),
  shard: z.string(),
  seqno: z.number().int(),
  root_hash: z.string(),
  file_hash: z.string(),
});
type TonBlockId = z.infer<typeof TonBlockIdSchema>;
/** TON Center v2 wraps every payload in `{ ok, result }`; `ok: false` is not data. */
function tonEnvelopeSchema<T extends z.ZodType>(result: T) {
  return z.object({ ok: z.boolean().optional(), result: result.optional() });
}
const TonMasterchainInfoSchema = tonEnvelopeSchema(z.object({ last: TonBlockIdSchema.optional() }));
const TonHeaderSchema = tonEnvelopeSchema(z.object({
  id: TonBlockIdSchema.optional(),
  gen_utime: z.number().int().optional(),
  global_id: z.number().int().optional(),
}));
type TonHeaderEnvelope = z.infer<typeof TonHeaderSchema>;
const TonBlockLookupSchema = tonEnvelopeSchema(TonBlockIdSchema);
/** `stack` entries are `[type, value]` pairs checked by the caller. */
const TonGetterSchema = tonEnvelopeSchema(z.object({
  exit_code: z.number().int().optional(),
  stack: z.array(z.unknown()).optional(),
  block_id: TonBlockIdSchema.optional(),
}));
const TonTokenDataSchema = tonEnvelopeSchema(z.object({
  address: z.string().optional(),
  contract_type: z.string().optional(),
  total_supply: z.string().optional(),
  jetton_content: z.object({
    type: z.string().optional(),
    data: z.object({ decimals: z.string().optional() }).optional(),
  }).optional(),
}));

interface TonJettonSupplyObservation {
  rawSupply: bigint;
  decimals: number;
  masterchainSeqno: number;
  blockHash: string;
  blockTimestampSec: number;
  responseSha256: string;
}

function isTonMasterchainBlock(value: TonBlockId | undefined): value is TonBlockId {
  return value !== undefined && value.workchain === -1 && value.shard === "-9223372036854775808" &&
    Number.isSafeInteger(value.seqno) && value.seqno > 0 &&
    /^[A-Za-z0-9+/]{43}=$/.test(value.root_hash) && /^[A-Za-z0-9+/]{43}=$/.test(value.file_hash);
}
function sameTonBlock(a: TonBlockId | undefined, b: TonBlockId): boolean {
  return isTonMasterchainBlock(a) && a.seqno === b.seqno &&
    a.root_hash === b.root_hash && a.file_hash === b.file_hash;
}

/**
 * TON Center v2 executes get_jetton_data at an explicit masterchain seqno.
 * Its echoed full block id and independently fetched block header certify the
 * supply clock. On-chain metadata decimals are read at that same seqno; no
 * default 9 decimals or unpinned/latest fallback is admitted.
 */
export async function fetchTonJettonSupply(
  masterAddress: string,
  signal: AbortSignal,
  rpcUrl: string,
  options: { clockSec: number; expectedDecimals: number },
  ctx: ChainObservationContext,
): Promise<TonJettonSupplyObservation | null> {
  if (!/^(?:-?[0-9]+:[0-9a-f]{64}|[EU]Q[A-Za-z0-9_-]{46})$/.test(masterAddress) ||
      !Number.isSafeInteger(options.clockSec) || options.clockSec <= 0 ||
      !Number.isInteger(options.expectedDecimals) || options.expectedDecimals < 0 || options.expectedDecimals > 36) return null;
  const base = rpcUrl.replace(/\/$/, "");
  const bounded = { maxResponseBytes: 128 * 1024, headers: getRpcAuthHeaders(base) };
  const head = TonMasterchainInfoSchema.safeParse(await getChainObservationRequests(ctx).get(
    `${base}/getMasterchainInfo`, signal, 10_000, bounded,
  ));
  if (!head.success || head.data.ok !== true) return null;
  const last = head.data.result?.last;
  if (!isTonMasterchainBlock(last)) return null;
  let pin = last;
  const headerAt = async (block: TonBlockId): Promise<{ parsed: TonHeaderEnvelope; raw: unknown } | undefined> => {
    const raw = await getChainObservationRequests(ctx).get(
      `${base}/getBlockHeader?${new URLSearchParams({
        workchain: "-1", shard: block.shard, seqno: String(block.seqno),
        root_hash: block.root_hash, file_hash: block.file_hash,
      })}`, signal, 10_000, bounded,
    );
    const header = TonHeaderSchema.safeParse(raw);
    return header.success && header.data.ok === true ? { parsed: header.data, raw } : undefined;
  };
  /** The header of exactly `block` when it carries a positive safe-integer timestamp. */
  const headerClockAt = (entry: { parsed: TonHeaderEnvelope; raw: unknown } | undefined, block: TonBlockId) => {
    const header = entry?.parsed;
    const timestamp = header?.result?.gen_utime;
    if (!entry || !header || !sameTonBlock(header.result?.id, block) ||
        typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) || timestamp <= 0) return null;
    return { header, rawHeader: entry.raw, timestamp };
  };
  let clock = headerClockAt(await headerAt(pin), pin);
  if (clock !== null && clock.timestamp > options.clockSec) {
    const lookup = TonBlockLookupSchema.safeParse(await getChainObservationRequests(ctx).get(
      `${base}/lookupBlock?workchain=-1&shard=-9223372036854775808&unixtime=${options.clockSec}`,
      signal, 10_000, bounded,
    ));
    if (!lookup.success || lookup.data.ok !== true || !isTonMasterchainBlock(lookup.data.result) ||
        lookup.data.result.seqno > pin.seqno) return null;
    pin = lookup.data.result;
    clock = headerClockAt(await headerAt(pin), pin);
  }
  // lookupBlock by time may return the first block after the requested second.
  // One predecessor is enough to bracket it; otherwise reject, never redating.
  if (clock !== null && clock.timestamp > options.clockSec) {
    const previous = TonBlockLookupSchema.safeParse(await getChainObservationRequests(ctx).get(
      `${base}/lookupBlock?workchain=-1&shard=${pin.shard}&seqno=${pin.seqno - 1}`,
      signal, 10_000, bounded,
    ));
    if (!previous.success || previous.data.ok !== true || !isTonMasterchainBlock(previous.data.result) ||
        previous.data.result.seqno !== pin.seqno - 1) return null;
    pin = previous.data.result;
    clock = headerClockAt(await headerAt(pin), pin);
  }
  if (clock === null || clock.timestamp > options.clockSec || clock.header.result?.global_id !== -239) return null;
  const timestamp = clock.timestamp;
  const getterRaw = await getChainObservationRequests(ctx).post(
    `${base}/runGetMethod`, { address: masterAddress, method: "get_jetton_data", stack: [], seqno: pin.seqno },
    signal, 10_000, bounded,
  );
  const getter = TonGetterSchema.safeParse(getterRaw);
  const entry = getter.success ? getter.data.result?.stack?.[0] : undefined;
  if (!getter.success || getter.data.ok !== true || getter.data.result?.exit_code !== 0 ||
      !sameTonBlock(getter.data.result?.block_id, pin) ||
      !Array.isArray(entry) || entry.length !== 2 || entry[0] !== "num" ||
      typeof entry[1] !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(entry[1])) return null;
  const rawSupply = BigInt(entry[1]);
  const tokenRaw = await getChainObservationRequests(ctx).post(
    `${base}/getTokenData`, { address: masterAddress, seqno: pin.seqno },
    signal, 10_000, bounded,
  );
  const token = TonTokenDataSchema.safeParse(tokenRaw);
  const decimals = token.success ? token.data.result?.jetton_content?.data?.decimals : undefined;
  if (!token.success || token.data.ok !== true || token.data.result?.address !== masterAddress ||
      token.data.result.contract_type !== "jetton_master" ||
      typeof token.data.result.total_supply !== "string" || !MOVE_INTEGER_RE.test(token.data.result.total_supply) ||
      BigInt(token.data.result.total_supply) !== rawSupply || token.data.result.jetton_content?.type !== "onchain" ||
      typeof decimals !== "string" || !MOVE_INTEGER_RE.test(decimals) ||
      Number(decimals) !== options.expectedDecimals) return null;
  const rechecked = await headerAt(pin);
  if (!rechecked?.parsed.result || !sameTonBlock(rechecked.parsed.result.id, pin) ||
      rechecked.parsed.result.gen_utime !== timestamp || rechecked.parsed.result.global_id !== -239) return null;
  return { rawSupply, decimals: options.expectedDecimals, masterchainSeqno: pin.seqno,
    blockHash: pin.root_hash, blockTimestampSec: timestamp,
    responseSha256: sha256Hex(stableJsonStringifyV1({ pin, header: clock.rawHeader, getter: getterRaw, token: tokenRaw, rechecked: rechecked.raw })) };
}

const SPL_TOKEN_PROGRAM_IDS: Readonly<Record<string, true>> = {
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: true,
  TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb: true,
};

interface SolanaMintSupplyObservation {
  rawSupply: bigint;
  decimals: number;
  slot: number;
  observedAt?: number;
}

async function fetchSolanaSlotTime(
  rpcUrl: string,
  slot: number,
  signal: AbortSignal,
  ctx: ChainObservationContext,
): Promise<number | null> {
  const time = SolanaBlockTimeSchema.safeParse(await getChainObservationRequests(ctx).post(
    rpcUrl,
    { jsonrpc: "2.0", id: 1, method: "getBlockTime", params: [slot] },
    signal, 10_000, { headers: getRpcAuthHeaders(rpcUrl) },
  ));
  const observedAt = time.success ? time.data.result : null;
  return observedAt != null && observedAt > 0 ? observedAt : null;
}

/**
 * SPL mint supply and decimals from one `getAccountInfo` (jsonParsed) read of
 * the mint account. Unlike `getTokenSupply`, keyless public endpoints serve
 * this method, and the parsed account proves the address is an SPL mint owned
 * by a token program. A clocked read requires block time from the same RPC.
 */
export async function fetchSolanaMintSupply(
  mintAddress: string,
  signal: AbortSignal,
  ctx: ChainObservationContext,
  options?: { requireStateClock: true },
): Promise<SolanaMintSupplyObservation | null> {
  let lastError: unknown = null;
  const rpcUrls = [...new Set([
    ...registryRpcUrls(ctx?.chainRpcs?.get("solana")),
    ...SOLANA_RPC_URLS,
  ])];

  for (const rpcUrl of rpcUrls) {
    throwIfAborted(signal);
    try {
      const body = SolanaMintAccountSchema.safeParse(await getChainObservationRequests(ctx).post(
        rpcUrl,
        {
          jsonrpc: "2.0",
          id: 1,
          method: "getAccountInfo",
          params: [mintAddress, { encoding: "jsonParsed", commitment: "finalized" }],
        },
        signal,
        10_000,
        { headers: getRpcAuthHeaders(rpcUrl) },
      ));
      if (!body.success) continue;
      const value = body.data.result?.value;
      const slot = body.data.result?.context?.slot;
      const parsed = value?.data?.parsed;
      const supply = parsed?.info?.supply;
      const decimals = parsed?.info?.decimals;
      if (
        !value?.owner || SPL_TOKEN_PROGRAM_IDS[value.owner] !== true || parsed?.type !== "mint"
        || typeof supply !== "string" || !/^(0|[1-9][0-9]*)$/.test(supply)
        || typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 30
        || typeof slot !== "number" || !Number.isSafeInteger(slot) || slot <= 0
      ) {
        continue;
      }
      const observation = { rawSupply: BigInt(supply), decimals, slot };
      if (!options?.requireStateClock) return observation;
      const observedAt = await fetchSolanaSlotTime(rpcUrl, observation.slot, signal, ctx);
      if (observedAt != null) return { ...observation, observedAt };
    } catch (error) {
      lastError = new Error(redactProviderUrls(toErrorMessage(error)));
    }
  }

  if (lastError) throw lastError;
  return null;
}

/**
 * Raw SPL mint supply in base units, or null when no endpoint answers.
 *
 * `probeTrackedTokenSupply()` treats a zero read as an adapter failure, which is
 * right for reserve adapters but wrong for curated aggregate legs that opt into
 * `allowZeroSupply`. Those callers read the mint through this reader directly,
 * mirroring how the EVM branch bypasses the probe with `fetchErc20TotalSupply`.
 */
export async function fetchSolanaTokenSupply(
  mintAddress: string,
  signal: AbortSignal,
  ctx: ChainObservationContext,
  rpcUrl?: string,
  fallbackRpcUrl?: string,
): Promise<bigint | null> {
  return (await readSolanaTokenSupply(mintAddress, signal, ctx, rpcUrl, fallbackRpcUrl, false))?.rawSupply ?? null;
}

export async function observeSolanaTokenSupply(
  mintAddress: string,
  signal: AbortSignal,
  ctx: ChainObservationContext,
  rpcUrl?: string,
  fallbackRpcUrl?: string,
): Promise<{ rawSupply: bigint; slot: number; observedAt: number } | null> {
  const read = await readSolanaTokenSupply(mintAddress, signal, ctx, rpcUrl, fallbackRpcUrl, true);
  return read?.slot != null && read.observedAt != null
    ? { rawSupply: read.rawSupply, slot: read.slot, observedAt: read.observedAt } : null;
}

async function readSolanaTokenSupply(
  mintAddress: string,
  signal: AbortSignal,
  ctx: ChainObservationContext,
  rpcUrl: string | undefined,
  fallbackRpcUrl: string | undefined,
  requireClock: boolean,
): Promise<{ rawSupply: bigint; slot?: number; observedAt?: number } | null> {
  let lastError: unknown = null;
  const configuredRpc = ctx?.chainRpcs?.get("solana");
  const rpcUrls = [...new Set([
    ...registryRpcUrls(configuredRpc),
    rpcUrl,
    fallbackRpcUrl,
    ...SOLANA_RPC_URLS,
  ].filter((url): url is string => typeof url === "string" && url.length > 0))];

  for (const rpcUrl of rpcUrls) {
    throwIfAborted(signal);
    try {
      const body = SolanaTokenSupplySchema.safeParse(await getChainObservationRequests(ctx).post(
        rpcUrl,
        {
          jsonrpc: "2.0",
          id: 1,
          method: "getTokenSupply",
          params: requireClock ? [mintAddress, { commitment: "finalized" }] : [mintAddress],
        },
        signal,
        10_000,
        { headers: getRpcAuthHeaders(rpcUrl) },
      ));
      if (!body.success) continue;

      const amount = body.data.result?.value?.amount;
      // Canonical u64 decimal only: BigInt(" ") is 0n and BigInt("0x10") is 16n.
      if (typeof amount !== "string" || !/^(0|[1-9][0-9]*)$/.test(amount)) {
        continue;
      }

      const rawSupply = BigInt(amount);
      if (!requireClock) return { rawSupply };
      const slot = body.data.result?.context?.slot;
      if (typeof slot !== "number" || !Number.isSafeInteger(slot) || slot <= 0) continue;
      const observedAt = await fetchSolanaSlotTime(rpcUrl, slot, signal, ctx);
      if (observedAt != null) return { rawSupply, slot, observedAt };
    } catch (error) {
      lastError = new Error(redactProviderUrls(toErrorMessage(error)));
      continue;
    }
  }

  if (lastError) throw lastError;
  return null;
}
