import { wholeSlice } from "./slice-math";
import { z } from "zod";
import { LIVE_RESERVE_FRESHNESS_SEC } from "../../lib/live-reserve-policy";
import type { ReserveSlice } from "@shared/types/reserves";
import { parseLiveReserveAdapterParams, type LiveReserveAdapterParamsByKey } from "@shared/lib/live-reserve-adapters";
import { MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC } from "@shared/lib/live-reserve-freshness";
import type { LiveReserveWarning } from "@shared/types/live-reserves";
import { logWorkerEvent } from "../../lib/structured-log";
import { throwIfAborted } from "../../lib/abort";
import {
  requireRecord,
  decimalNumberFromBigInt,
  notApplicableFreshnessMetadata,
  requireJsonInput,
  reserveInfoWarning,
  reserveDegradedWarning,
} from "./helpers";
import { fetchJsonPostWithRetry, fetchJsonWithRetry } from "./request";
import type { AdapterFn, AdapterContext } from "./types";

const ADAPTER = "initia-wrapper-vault" as const;
type InitiaWrapperVaultParams = LiveReserveAdapterParamsByKey[typeof ADAPTER];
const MOVE_METADATA_TYPE = "0x1::fungible_asset::Metadata";
const MOVE_OBJECT_CORE_TYPE = "0x1::object::ObjectCore";
const MOVE_VIEW_URL = "/initia/move/v1/view/json";
const BANK_SUPPLY_URL = "/cosmos/bank/v1beta1/supply/by_denom";
const RESOURCES_BY_STRUCT_TAG_URL = "/initia/move/v1/accounts";
const NODE_INFO_URL = "/cosmos/base/tendermint/v1beta1/node_info";
const LATEST_BLOCK_URL = "/cosmos/base/tendermint/v1beta1/blocks/latest";
const REQUEST_TIMEOUT_MS = 12_000;

/**
 * Initia mainnet. A chain-object or network migration changes what every read
 * below means, so the adapter only ever reads this reviewed chain.
 */
const REVIEWED_CHAIN_ID = "interwoven-1";
/**
 * Reviewed transport allowlist bound. The params list may not grow past three
 * endpoints without a code review of the failover and corroboration contract.
 */
const MAX_REVIEWED_LCD_ENDPOINTS = 3;
/**
 * A latest-state batch is only one coherent observation when the head it
 * starts from and the head it ends at are close. Initia produces roughly a
 * block every 2.3s; twenty blocks (~46s) allows for the sequential
 * LCD reads while still catching a load-balanced provider whose reads land on
 * different replicas. Crossing it retries the batch once, then publishes with
 * `latest-state-height-drift`.
 */
const MAX_BATCH_BLOCK_HEIGHT_DRIFT = 20;
// Use a small surplus band for stray USDC.inj transfers and preserve the measured ratio.
const DUST_TOLERANCE_RAW = 5_000_000n;
const DUST_TOLERANCE_TOKENS = 5;

/**
 * A deliberate repeat read of the same URL inside one adapter run. The shared
 * request cache exists to coalesce callers, so the head reads that bracket the
 * batch (and every read replayed by a height-drift retry) must opt out of it.
 */
const REPEAT_READ_OPTIONS = { onResponse: () => undefined } as const;

const initiaViewResponseSchema = z.object({ data: z.string() });
type InitiaViewResponse = z.output<typeof initiaViewResponseSchema>;

const initiaSupplyResponseSchema = z.object({
  amount: z.object({ denom: z.string(), amount: z.string() }),
});
type InitiaSupplyResponse = z.output<typeof initiaSupplyResponseSchema>;

const initiaResourceEnvelopeSchema = z.object({
  resource: z.object({ address: z.string(), struct_tag: z.string(), move_resource: z.string() }),
});
type InitiaResourceEnvelope = z.output<typeof initiaResourceEnvelopeSchema>;

const initiaTableEntriesSchema = z.object({
  table_entries: z.array(z.object({ address: z.string(), key: z.string() })),
  pagination: z.object({ next_key: z.string().nullable() }).optional(),
});

interface ParsedMoveResource {
  type: string;
  data: Record<string, unknown>;
}

interface CollateralMetadata {
  name: string;
  symbol: string;
  decimals: number;
  projectUri: string;
}

interface ReviewedLcdEndpoints {
  endpoints: string[];
  chainId: string;
}

interface BlockHeaderObservation {
  height: number;
  timeSec: number;
  timeIso: string;
}

interface EndpointBatchObservation {
  before: BlockHeaderObservation;
  after: BlockHeaderObservation;
  vaultBalanceRaw: bigint;
  iusdSupplyRaw: bigint;
  collateralMetadata: CollateralMetadata;
  baseTokensLength: number;
  secondaryCollateralBalancesRaw: Record<string, string>;
  heightDriftBlocks: number;
}

interface EndpointObservation extends EndpointBatchObservation {
  provider: string;
  heightDriftRetried: boolean;
}

interface SupplyObservation {
  provider: string;
  supplyRaw: bigint;
}

interface TransportFailure {
  provider: string;
  reason: string;
}

function parseWithSchema<T extends z.ZodType>(schema: T, raw: unknown, label: string): z.output<T> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(
      `${ADAPTER}: ${label} failed schema validation at ${issue?.path.join(".") || "root"}: ${issue?.message}`,
    );
  }
  return parsed.data;
}

function parseMoveResource(value: string, label: string): ParsedMoveResource {
  let decoded: unknown;
  try {
    decoded = JSON.parse(value);
  } catch {
    throw new Error(`${ADAPTER}: ${label} move_resource is not valid JSON`);
  }
  const resource = requireRecord(decoded, `${ADAPTER}: ${label} move_resource is missing or malformed`);
  const type = resource.type;
  const data = requireRecord(resource.data, `${ADAPTER}: ${label} move_resource.data is missing or malformed`);
  if (typeof type !== "string" || type.length === 0) {
    throw new Error(`${ADAPTER}: ${label} move_resource.type is missing`);
  }
  return { type, data };
}

function assertResourceIdentity(
  response: InitiaResourceEnvelope,
  expectedAddress: string,
  expectedStructTag: string,
  label: string,
): ParsedMoveResource {
  const resource = response.resource;
  if (resource.address !== expectedAddress) {
    throw new Error(
      `${ADAPTER}: ${label} address mismatch (expected ${expectedAddress}, got ${String(resource.address)})`,
    );
  }
  if (resource.struct_tag !== expectedStructTag) {
    throw new Error(
      `${ADAPTER}: ${label} struct tag mismatch (expected ${expectedStructTag}, got ${String(resource.struct_tag)})`,
    );
  }
  const parsed = parseMoveResource(resource.move_resource, label);
  if (parsed.type !== expectedStructTag) {
    throw new Error(
      `${ADAPTER}: ${label} move resource type mismatch (expected ${expectedStructTag}, got ${parsed.type})`,
    );
  }
  return parsed;
}

function parseRawUnsigned(value: unknown, label: string): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new Error(`${ADAPTER}: ${label} must be a non-negative integer string`);
  }
  try {
    return BigInt(value);
  } catch {
    throw new Error(`${ADAPTER}: ${label} is outside the supported integer range`);
  }
}

/** Initia's JSON view wraps the u64 return value in an escaped JSON string. */
function parseViewBalance(response: InitiaViewResponse): bigint {
  let value: unknown = response.data;
  try {
    const decoded: unknown = JSON.parse(response.data);
    if (typeof decoded === "string") {
      value = decoded;
    }
  } catch {
    // Some compatible LCD proxies return the unescaped numeric string directly.
    // It is still checked strictly below; arbitrary text never becomes zero.
  }
  return parseRawUnsigned(value, "vault collateral balance");
}

function parseBankSupply(response: InitiaSupplyResponse, expectedDenom: string): bigint {
  const amount = response.amount;
  if (amount.denom !== expectedDenom) {
    throw new Error(
      `${ADAPTER}: iUSD denom mismatch (expected ${expectedDenom}, got ${String(amount.denom)})`,
    );
  }
  return parseRawUnsigned(amount.amount, "iUSD bank supply");
}

function readSlice(params: InitiaWrapperVaultParams): ReserveSlice {
  if (params.slice.coinId !== "usdc-circle" || params.slice.depType !== "wrapper") {
    throw new Error(`${ADAPTER}: slice must target usdc-circle with depType wrapper`);
  }
  return wholeSlice("initia-wrapper-vault:usdc-inj", params.slice);
}

function readCollateralMetadata(
  response: InitiaResourceEnvelope,
  params: InitiaWrapperVaultParams,
): CollateralMetadata {
  const metadata = assertResourceIdentity(
    response,
    params.collateralMetadataAddress,
    MOVE_METADATA_TYPE,
    "USDC.inj metadata",
  );
  const name = metadata.data.name;
  const symbol = metadata.data.symbol;
  const decimals = metadata.data.decimals;
  const projectUri = metadata.data.project_uri;
  if (name !== `${params.collateralDenom} Coin` || symbol !== params.collateralDenom) {
    throw new Error(`${ADAPTER}: USDC.inj metadata symbol/name mismatch`);
  }
  if (decimals !== params.collateralMetadataDecimals) {
    throw new Error(
      `${ADAPTER}: USDC.inj metadata decimals mismatch (expected ${params.collateralMetadataDecimals}, got ${String(decimals)})`,
    );
  }
  if (projectUri !== "") {
    throw new Error(`${ADAPTER}: USDC.inj metadata project_uri mismatch`);
  }
  return { name, symbol, decimals, projectUri };
}

function canonicalLcdEndpoint(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:") {
    throw new Error(`${ADAPTER}: reviewed LCD endpoints must use https`);
  }
  if (url.username.length > 0 || url.password.length > 0 || url.search.length > 0 || url.hash.length > 0) {
    throw new Error(
      `${ADAPTER}: reviewed LCD endpoints must not carry credentials, a query or a fragment`,
    );
  }
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
}

function readLcdEndpointParam(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.trim() !== value) {
    throw new Error(`${ADAPTER}: ${label} must be a non-empty absolute https URL`);
  }
  try {
    return canonicalLcdEndpoint(value);
  } catch {
    throw new Error(
      `${ADAPTER}: ${label} must be an absolute https URL without credentials, a query or a fragment`,
    );
  }
}

/**
 * The reviewed transport list is additive to the shared params schema: the
 * declaration keeps `lcdUrl` as the reviewed primary, and `lcdUrls` may repeat
 * it up to three times. Those transport fields are validated here and removed
 * before the identity params reach the shared strict parser, so the adapter
 * supports the reviewed list whether or not the declaration has caught up.
 */
function readReviewedTransport(
  rawParams: Record<string, unknown>,
  parsedLcdUrl: string,
  primaryInputUrl: string,
): ReviewedLcdEndpoints {
  const chainIdParam = rawParams.chainId;
  if (chainIdParam !== undefined && chainIdParam !== REVIEWED_CHAIN_ID) {
    throw new Error(`${ADAPTER}: params.chainId must be the reviewed ${REVIEWED_CHAIN_ID}`);
  }
  const primary = readLcdEndpointParam(primaryInputUrl, "inputs.primary.url");
  const reviewedPrimary = readLcdEndpointParam(parsedLcdUrl, "params.lcdUrl");
  const lcdUrlsParam = rawParams.lcdUrls;
  if (lcdUrlsParam === undefined) {
    if (primary !== reviewedPrimary) {
      throw new Error(`${ADAPTER}: inputs.primary.url must match params.lcdUrl`);
    }
    return { endpoints: [reviewedPrimary], chainId: REVIEWED_CHAIN_ID };
  }
  if (chainIdParam === undefined) {
    throw new Error(`${ADAPTER}: params.chainId is required when params.lcdUrls is present`);
  }
  if (!Array.isArray(lcdUrlsParam) || lcdUrlsParam.length < 1 || lcdUrlsParam.length > MAX_REVIEWED_LCD_ENDPOINTS) {
    throw new Error(
      `${ADAPTER}: params.lcdUrls must be an array of 1-${MAX_REVIEWED_LCD_ENDPOINTS} reviewed LCD endpoints`,
    );
  }
  const endpoints = lcdUrlsParam.map((value, index) => readLcdEndpointParam(value, `params.lcdUrls[${index}]`));
  if (new Set(endpoints).size !== endpoints.length) {
    throw new Error(`${ADAPTER}: params.lcdUrls contains a duplicate endpoint`);
  }
  if (endpoints[0] !== primary || endpoints[0] !== reviewedPrimary) {
    throw new Error(`${ADAPTER}: params.lcdUrls[0] must equal inputs.primary.url and params.lcdUrl`);
  }
  return { endpoints, chainId: REVIEWED_CHAIN_ID };
}

function identityParamsOnly(params: Record<string, unknown>): Record<string, unknown> {
  const identity = { ...params };
  delete identity.lcdUrls;
  delete identity.chainId;
  return identity;
}

function parseNodeInfoChainId(value: unknown): string {
  const nodeInfo = requireRecord(
    requireRecord(value, `${ADAPTER}: node info is missing or malformed`).default_node_info,
    `${ADAPTER}: node info default_node_info is missing or malformed`,
  );
  const network = nodeInfo.network;
  if (typeof network !== "string" || network.length === 0) {
    throw new Error(`${ADAPTER}: node info network is missing`);
  }
  return network;
}

function parseLatestBlockHeader(value: unknown, expectedChainId: string): BlockHeaderObservation {
  const block = requireRecord(requireRecord(value, `${ADAPTER}: latest block is missing or malformed`).block, `${ADAPTER}: latest block body is missing or malformed`);
  const header = requireRecord(block.header, `${ADAPTER}: latest block header is missing or malformed`);
  if (header.chain_id !== expectedChainId) {
    throw new Error(
      `${ADAPTER}: latest block chain id does not match the reviewed ${expectedChainId} (got ${String(header.chain_id)})`,
    );
  }
  const rawHeight = header.height;
  if (typeof rawHeight !== "string" || !/^(0|[1-9][0-9]*)$/.test(rawHeight)) {
    throw new Error(`${ADAPTER}: latest block height is missing or malformed`);
  }
  const height = Number(rawHeight);
  if (!Number.isSafeInteger(height) || height <= 0) {
    throw new Error(`${ADAPTER}: latest block height is outside the supported range`);
  }
  const rawTime = header.time;
  if (typeof rawTime !== "string") {
    throw new Error(`${ADAPTER}: latest block time is missing or malformed`);
  }
  const timeMs = Date.parse(rawTime);
  if (!Number.isFinite(timeMs)) {
    throw new Error(`${ADAPTER}: latest block time is not a parseable timestamp`);
  }
  return { height, timeSec: Math.floor(timeMs / 1_000), timeIso: rawTime };
}

/** Freshness verdict: a halted chain is not a current latest-state observation. */
function assertLatestStateClock(
  before: BlockHeaderObservation,
  after: BlockHeaderObservation,
  nowSec: number,
): void {
  const newestTimeSec = Math.max(before.timeSec, after.timeSec);
  if (newestTimeSec > nowSec + MAX_FUTURE_SOURCE_TIMESTAMP_SKEW_SEC) {
    throw new Error(
      `${ADAPTER}: latest block clock is ${newestTimeSec - nowSec}s ahead of the run clock`,
    );
  }
  const oldestTimeSec = Math.min(before.timeSec, after.timeSec);
  const ageSec = nowSec - oldestTimeSec;
  if (ageSec > LIVE_RESERVE_FRESHNESS_SEC) {
    const message = before.height === after.height
      ? `${ADAPTER}: latest block clock exceeds the latest-state budget at height ${after.height}`
      : `${ADAPTER}: latest block clock exceeds the latest-state budget with conflicting heights ${before.height} and ${after.height}`;
    logWorkerEvent({
      scope: "lib", level: "warn", event: "initia_stale_block", message,
      metadata: { beforeHeight: before.height, afterHeight: after.height, ageSec, budgetSec: LIVE_RESERVE_FRESHNESS_SEC },
    });
    throw new Error(message);
  }
}

/**
 * Transport and 5xx/timeout failures are the only failures the reviewed
 * allowlist may route around. Identity, schema, denom, owner and metadata
 * mismatches mean the chain object itself changed, so they fail the snapshot.
 */
function describeTransportFailure(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  if (error.name === "AbortError" || error.name === "TimeoutError") return "timeout";
  const statusMatch = /^HTTP (\d{3}) for /.exec(error.message);
  if (statusMatch) {
    const status = Number(statusMatch[1]);
    return status === 408 || status >= 500 ? `http-${status}` : null;
  }
  return /^(?:POST )?fetch failed for /i.test(error.message) ? "fetch-failed" : null;
}

function describeTransportFailures(failures: readonly TransportFailure[]): string {
  return failures
    .map((failure) => `${failure.provider}: ${failure.reason === "fetch-failed" ? "fetch failed" : failure.reason}`)
    .join(", ");
}

async function readEndpointBatch(
  provider: string,
  params: InitiaWrapperVaultParams,
  chainId: string,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
  refresh: boolean,
): Promise<EndpointBatchObservation> {
  const refreshOptions = refresh ? REPEAT_READ_OPTIONS : undefined;

  throwIfAborted(signal);
  const before = parseLatestBlockHeader(
    await fetchJsonWithRetry<unknown>(
      `${provider}${LATEST_BLOCK_URL}`,
      signal,
      REQUEST_TIMEOUT_MS,
      ctx,
      REPEAT_READ_OPTIONS,
    ),
    chainId,
  );

  // Keep reads sequential to stay within the trigger-wide connection budget.
  async function readVaultBalance(metadataAddress: string): Promise<bigint> {
    throwIfAborted(signal);
    const response = parseWithSchema(
      initiaViewResponseSchema,
      await fetchJsonPostWithRetry<unknown>(
        `${provider}${MOVE_VIEW_URL}`,
        {
          address: "0x1",
          module_name: "primary_fungible_store",
          function_name: "balance",
          type_args: [MOVE_METADATA_TYPE],
          args: [JSON.stringify(params.vaultOwnerAddress), JSON.stringify(metadataAddress)],
        },
        signal,
        REQUEST_TIMEOUT_MS,
        ctx,
        refreshOptions,
      ),
      "vault balance view response",
    );
    return parseViewBalance(response);
  }

  const vaultBalanceRaw = await readVaultBalance(params.collateralMetadataAddress);

  throwIfAborted(signal);
  const supplyResponse = parseWithSchema(
    initiaSupplyResponseSchema,
    await fetchJsonWithRetry<unknown>(
      `${provider}${BANK_SUPPLY_URL}?denom=${encodeURIComponent(params.iusdDenom)}`,
      signal,
      REQUEST_TIMEOUT_MS,
      ctx,
      refreshOptions,
    ),
    "iUSD bank supply response",
  );
  const iusdSupplyRaw = parseBankSupply(supplyResponse, params.iusdDenom);

  throwIfAborted(signal);
  const iusdIdentity = parseWithSchema(
    initiaResourceEnvelopeSchema,
    await fetchJsonWithRetry<unknown>(
      `${provider}${RESOURCES_BY_STRUCT_TAG_URL}/${params.iusdMetadataAddress}/resources/by_struct_tag?struct_tag=${encodeURIComponent(MOVE_OBJECT_CORE_TYPE)}`,
      signal,
      REQUEST_TIMEOUT_MS,
      ctx,
      refreshOptions,
    ),
    "iUSD ObjectCore resource response",
  );
  const iusdObjectCore = assertResourceIdentity(
    iusdIdentity,
    params.iusdMetadataAddress,
    MOVE_OBJECT_CORE_TYPE,
    "iUSD ObjectCore",
  );
  if (iusdObjectCore.data.owner !== params.vaultOwnerAddress) {
    throw new Error(
      `${ADAPTER}: iUSD metadata owner mismatch (expected ${params.vaultOwnerAddress}, got ${String(iusdObjectCore.data.owner)})`,
    );
  }

  throwIfAborted(signal);
  const moduleStoreType = `${params.vaultModuleAddress}::vault::ModuleStore`;
  const moduleStore = assertResourceIdentity(
    parseWithSchema(
      initiaResourceEnvelopeSchema,
      await fetchJsonWithRetry<unknown>(
        `${provider}${RESOURCES_BY_STRUCT_TAG_URL}/${params.vaultModuleAddress}/resources/by_struct_tag?struct_tag=${encodeURIComponent(moduleStoreType)}`,
        signal,
        REQUEST_TIMEOUT_MS,
        ctx,
        refreshOptions,
      ),
      "vault ModuleStore resource response",
    ),
    params.vaultModuleAddress,
    moduleStoreType,
    "vault ModuleStore",
  );
  const baseTokens = requireRecord(moduleStore.data.base_tokens, `${ADAPTER}: vault base_tokens is missing or malformed`);
  const baseTokensLength = parseRawUnsigned(baseTokens.length, "vault base_tokens.length");
  if (baseTokensLength !== BigInt(params.expectedBaseTokenCount)) {
    throw new Error(`${ADAPTER}: unexpected-base-token-count (${baseTokensLength})`);
  }

  // Count alone would miss a collateral substitution that leaves the roster size unchanged.
  const handle = baseTokens.handle;
  if (typeof handle !== "string" || !/^0x[0-9a-f]{64}$/.test(handle)) {
    throw new Error(`${ADAPTER}: vault base_tokens table handle is missing or malformed`);
  }
  throwIfAborted(signal);
  const roster = parseWithSchema(
    initiaTableEntriesSchema,
    await fetchJsonWithRetry<unknown>(
      `${provider}/initia/move/v1/tables/${handle}/entries?pagination.limit=${params.expectedBaseTokenCount + 1}`,
      signal,
      REQUEST_TIMEOUT_MS,
      ctx,
      refreshOptions,
    ),
    "vault base_tokens table entries response",
  );
  const expected = new Set<string>([params.collateralMetadataAddress, ...params.secondaryBaseTokenMetadataAddresses]);
  if (
    roster.table_entries.length !== expected.size ||
    roster.pagination?.next_key !== null ||
    !roster.table_entries.every((row) => {
      let parsedKey: unknown;
      try {
        parsedKey = JSON.parse(row.key);
      } catch {
        return false;
      }
      const key =
        typeof parsedKey === "object" && parsedKey !== null && !Array.isArray(parsedKey)
          ? (parsedKey as Record<string, unknown>)
          : null;
      return row.address === handle && typeof key?.inner === "string" && expected.delete(key.inner);
    })
  ) {
    throw new Error(`${ADAPTER}: unexpected-base-token-roster`);
  }

  const secondaryCollateralBalancesRaw: Record<string, string> = {};
  for (const address of params.secondaryBaseTokenMetadataAddresses) {
    const balance = await readVaultBalance(address);
    if (balance > 0n) {
      throw new Error(`${ADAPTER}: unexpected-secondary-collateral-balance (${address}: ${balance})`);
    }
    secondaryCollateralBalancesRaw[address] = balance.toString();
  }

  // This identifies the local voucher. IBC trace and escrow reconciliation are dated research.
  throwIfAborted(signal);
  const collateralMetadataResponse = parseWithSchema(
    initiaResourceEnvelopeSchema,
    await fetchJsonWithRetry<unknown>(
      `${provider}${RESOURCES_BY_STRUCT_TAG_URL}/${params.collateralMetadataAddress}/resources/by_struct_tag?struct_tag=${encodeURIComponent(MOVE_METADATA_TYPE)}`,
      signal,
      REQUEST_TIMEOUT_MS,
      ctx,
      refreshOptions,
    ),
    "USDC.inj metadata resource response",
  );
  const collateralMetadata = readCollateralMetadata(collateralMetadataResponse, params);

  throwIfAborted(signal);
  const after = parseLatestBlockHeader(
    await fetchJsonWithRetry<unknown>(
      `${provider}${LATEST_BLOCK_URL}`,
      signal,
      REQUEST_TIMEOUT_MS,
      ctx,
      REPEAT_READ_OPTIONS,
    ),
    chainId,
  );

  return {
    before,
    after,
    vaultBalanceRaw,
    iusdSupplyRaw,
    collateralMetadata,
    baseTokensLength: Number(baseTokensLength),
    secondaryCollateralBalancesRaw,
    heightDriftBlocks: Math.abs(after.height - before.height),
  };
}

async function readEndpointObservation(
  provider: string,
  params: InitiaWrapperVaultParams,
  chainId: string,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
  nowSec: number,
): Promise<EndpointObservation> {
  const network = parseNodeInfoChainId(
    await fetchJsonWithRetry<unknown>(`${provider}${NODE_INFO_URL}`, signal, REQUEST_TIMEOUT_MS, ctx),
  );
  if (network !== chainId) {
    throw new Error(
      `${ADAPTER}: node info chain id does not match the reviewed ${chainId} (got ${network})`,
    );
  }

  let batch = await readEndpointBatch(provider, params, chainId, signal, ctx, false);
  assertLatestStateClock(batch.before, batch.after, nowSec);
  if (batch.heightDriftBlocks <= MAX_BATCH_BLOCK_HEIGHT_DRIFT) {
    return { provider, ...batch, heightDriftRetried: false };
  }
  batch = await readEndpointBatch(provider, params, chainId, signal, ctx, true);
  assertLatestStateClock(batch.before, batch.after, nowSec);
  return { provider, ...batch, heightDriftRetried: true };
}

/**
 * Corroborate only the liability the ratio divides by. One published balance
 * and an exactly agreeing supply is a coherent observation; a second balance
 * read at a different block would only add height-skew noise the dust
 * tolerance already covers.
 */
async function readCorroboratingSupply(
  provider: string,
  params: InitiaWrapperVaultParams,
  chainId: string,
  signal: AbortSignal,
  ctx: AdapterContext | undefined,
): Promise<SupplyObservation> {
  const network = parseNodeInfoChainId(
    await fetchJsonWithRetry<unknown>(`${provider}${NODE_INFO_URL}`, signal, REQUEST_TIMEOUT_MS, ctx),
  );
  if (network !== chainId) {
    throw new Error(
      `${ADAPTER}: node info chain id does not match the reviewed ${chainId} (got ${network})`,
    );
  }
  const supplyResponse = parseWithSchema(
    initiaSupplyResponseSchema,
    await fetchJsonWithRetry<unknown>(
      `${provider}${BANK_SUPPLY_URL}?denom=${encodeURIComponent(params.iusdDenom)}`,
      signal,
      REQUEST_TIMEOUT_MS,
      ctx,
    ),
    "iUSD bank supply response",
  );
  return { provider, supplyRaw: parseBankSupply(supplyResponse, params.iusdDenom) };
}

export const fetchInitiaWrapperVaultReserves: AdapterFn = async (coin, config, signal, ctx) => {
  const input = requireJsonInput(config.inputs.primary, ADAPTER);
  const rawParams = config.params ?? {};
  const params = parseLiveReserveAdapterParams(ADAPTER, identityParamsOnly(rawParams));
  const denomMetadataAddress = params.iusdDenom.startsWith("move/")
    ? `0x${params.iusdDenom.slice("move/".length)}`
    : "";
  if (denomMetadataAddress !== params.iusdMetadataAddress) {
    throw new Error(
      `${ADAPTER}: iUSD denom and metadata address do not identify the same asset`,
    );
  }
  const transport = readReviewedTransport(rawParams, params.lcdUrl, input.url);
  const slice = readSlice(params);
  const nowSec = ctx?.nowSec ?? Math.floor(Date.now() / 1_000);

  const transportFailures: TransportFailure[] = [];
  let observation: EndpointObservation | null = null;
  let publisherIndex = -1;
  for (const [index, provider] of transport.endpoints.entries()) {
    throwIfAborted(signal);
    try {
      observation = await readEndpointObservation(provider, params, transport.chainId, signal, ctx, nowSec);
      publisherIndex = index;
      break;
    } catch (error) {
      if (signal.aborted) throw error;
      const reason = describeTransportFailure(error);
      if (reason === null) throw error;
      transportFailures.push({ provider, reason });
    }
  }
  if (!observation) {
    throw new Error(
      `${ADAPTER}: no reviewed Initia LCD endpoint answered (${describeTransportFailures(transportFailures)})`,
    );
  }

  const corroborating: SupplyObservation[] = [];
  for (const provider of transport.endpoints.slice(publisherIndex + 1)) {
    throwIfAborted(signal);
    try {
      const supply = await readCorroboratingSupply(provider, params, transport.chainId, signal, ctx);
      // Exact raw-unit agreement: a rounding-equivalent token amount is still a
      // different liability, and a disagreement is a failed snapshot, not a
      // reason to prefer another provider.
      if (supply.supplyRaw !== observation.iusdSupplyRaw) {
        throw new Error(
          `${ADAPTER}: reviewed LCD endpoints disagree on iusdSupply (${observation.provider} ${observation.iusdSupplyRaw} vs ${provider} ${supply.supplyRaw})`,
        );
      }
      corroborating.push(supply);
    } catch (error) {
      if (signal.aborted) throw error;
      const reason = describeTransportFailure(error);
      if (reason === null) throw error;
      transportFailures.push({ provider, reason });
    }
  }

  const supplyTokens = decimalNumberFromBigInt(observation.iusdSupplyRaw, params.decimals);
  const vaultBalanceTokens = decimalNumberFromBigInt(observation.vaultBalanceRaw, params.decimals);
  const collateralizationRatio = observation.iusdSupplyRaw > 0n
    ? Number(observation.vaultBalanceRaw) / Number(observation.iusdSupplyRaw)
    : undefined;
  if (!Number.isFinite(supplyTokens) || !Number.isFinite(vaultBalanceTokens) ||
      (collateralizationRatio !== undefined && !Number.isFinite(collateralizationRatio))) {
    throw new Error(`${ADAPTER}: reserve values are outside the supported numeric range`);
  }

  const surplusRaw = observation.vaultBalanceRaw - observation.iusdSupplyRaw;

  const warnings: LiveReserveWarning[] = [];
  if (observation.heightDriftBlocks > MAX_BATCH_BLOCK_HEIGHT_DRIFT) {
    warnings.push(reserveDegradedWarning(
      "latest-state-height-drift",
      `${coin.id} Initia reads straddled ${observation.heightDriftBlocks} blocks across a retry (budget ${MAX_BATCH_BLOCK_HEIGHT_DRIFT})`,
    ));
  }
  if (corroborating.length === 0) {
    warnings.push(reserveInfoWarning(
      "single-node-observation",
      `${coin.id} iUSD supply was observed on one reviewed Initia LCD (${new URL(observation.provider).host}); no second provider corroborated it`,
    ));
  }
  if (surplusRaw > 0n) {
    warnings.push(reserveInfoWarning(
      "reserve-overcollateralized-dust",
      `${coin.id} vault exceeds iUSD supply by ${decimalNumberFromBigInt(surplusRaw, params.decimals)} USDC.inj (${surplusRaw <= DUST_TOLERANCE_RAW ? "within" : "above"} the ${DUST_TOLERANCE_TOKENS} USDC.inj dust threshold)`,
    ));
  }
  if (surplusRaw < 0n || observation.iusdSupplyRaw === 0n) {
    warnings.push(reserveDegradedWarning(
      "reserve-undercollateralized",
      `${coin.id} observed vault balance ${observation.vaultBalanceRaw} and iUSD supply ${observation.iusdSupplyRaw} raw units`,
    ));
  }

  return {
    slices: [slice],
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      ...notApplicableFreshnessMetadata({ proofKind: "initia-move-view" }),
      supplyTokens,
      totalReserveQuantity: vaultBalanceTokens,
      ...(collateralizationRatio !== undefined ? { collateralizationRatio } : {}),
      details: {
        proofKind: "initia-wrapper-vault-balance-vs-bank-supply",
        chainId: transport.chainId,
        lcdProvider: observation.provider,
        lcdProviders: transport.endpoints,
        corroboratingLcdProviders: corroborating.map((entry) => entry.provider),
        providerTransportFailures: transportFailures,
        batchStartHeight: observation.before.height,
        latestStateHeight: observation.after.height,
        latestStateBlockTime: observation.after.timeIso,
        latestStateBlockTimeSec: observation.after.timeSec,
        heightDriftBlocks: observation.heightDriftBlocks,
        heightDriftToleranceBlocks: MAX_BATCH_BLOCK_HEIGHT_DRIFT,
        ...(observation.heightDriftRetried ? { heightDriftRetried: true } : {}),
        iusdSupplyAgreement: {
          observedEndpoints: corroborating.length + 1,
          // A single observation never becomes an agreement claim.
          agreement: corroborating.length > 0 ? "exact" : "unavailable",
        },
        providerObservations: [
          {
            provider: observation.provider,
            supplyRaw: observation.iusdSupplyRaw.toString(),
            blockHeight: observation.after.height,
            blockTimeSec: observation.after.timeSec,
          },
          ...corroborating.map((entry) => ({
            provider: entry.provider,
            supplyRaw: entry.supplyRaw.toString(),
          })),
        ],
        vaultBalanceRaw: observation.vaultBalanceRaw.toString(),
        iusdSupplyRaw: observation.iusdSupplyRaw.toString(),
        surplusRaw: surplusRaw.toString(),
        dustToleranceRaw: DUST_TOLERANCE_RAW.toString(),
        vaultOwnerAddress: params.vaultOwnerAddress,
        iusdMetadataAddress: params.iusdMetadataAddress,
        iusdDenom: params.iusdDenom,
        baseTokensLength: observation.baseTokensLength,
        secondaryCollateralBalancesRaw: observation.secondaryCollateralBalancesRaw,
        collateralDenom: params.collateralDenom,
        collateralMetadataAddress: params.collateralMetadataAddress,
        collateralMetadata: observation.collateralMetadata,
      },
    },
  };
};
