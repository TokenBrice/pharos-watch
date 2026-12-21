import { z } from "zod";
import { decodeAbiParameters, keccak256 } from "viem/utils";
import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import type { AdapterContext, AdapterResult } from "./types";
import { encodeAddressCallData, BALANCE_OF_SELECTOR, DECIMALS_SELECTOR, PAUSED_SELECTOR, TOTAL_SUPPLY_SELECTOR } from "../../lib/evm-selectors";
import { mapWithConcurrency } from "../../lib/concurrency";
import { fetchJsonWithRetry } from "./request";
import {
  decodeMulticall3Aggregate3Result,
  encodeMulticall3Aggregate3CallData,
  fetchEvmCallHexAtBlock,
  fetchEvmCodeAtBlock,
  MULTICALL3_ADDRESS,
} from "../../lib/evm-rpc";
import { getPublicFallbackRpcUrls } from "../../lib/public-rpc-registry";
import {
  buildRedemptionSnapshotMetadata,
  decimalNumberFromBigInt,
  notApplicableFreshnessMetadata,
} from "./helpers";
import { runAdapterIo } from "../../lib/reserve-observation/concurrency";
import {
  addressObservation,
  customObservation,
  executeEvmObservationPlan,
  boolObservation,
  uint256Observation,
} from "../../lib/reserve-observation/evm-observation-plan";
import { reserveDegradedWarning, reserveInfoWarning } from "./warnings";

const ADAPTER_KEY = "anzen-usdz";
const SPCT_POOL_CONTRACT = "0xf30a29F1C540724Fd8c5c4Be1AF604a6C6800D29";
const EXPECTED_SPCT_DECIMALS = 18;
// The reviewed five-chain contract inventory. Blast is a halted chain: its
// liability is carried as a frozen pin below and never read live.
const REVIEWED_CHAINS = ["ethereum", "base", "arbitrum", "blast", "manta"] as const;
type ReviewedChain = (typeof REVIEWED_CHAINS)[number];
const SUPPLY_CHAINS = ["ethereum", "base", "arbitrum", "manta"] as const;
type SupportedSupplyChain = (typeof SUPPLY_CHAINS)[number];

const EXPECTED_DEPLOYMENTS: Record<ReviewedChain, {
  address: string;
  decimals: number;
  runtimeCodeHash: string;
}> = {
  ethereum: {
    address: "0xa469b7ee9ee773642b3e93e842e5d9b5baa10067",
    decimals: 18,
    runtimeCodeHash: "0x362165471d41a934b39e4b4ae9f54b35faa8835087f182881c2ba79756183ebd",
  },
  base: {
    address: "0x04d5ddf5f3a8939889f11e97f8c4bb48317f1938",
    decimals: 18,
    runtimeCodeHash: "0x313c96fdfbc97ae74b42b004cfb2f42384221747fc9d4e4dc983c75e5797350c",
  },
  arbitrum: {
    address: "0x5018609ab477cc502e170a5accf5312b86a4b94f",
    decimals: 18,
    runtimeCodeHash: "0x6ff74d8b44325ccad039711f6301af381f62a10a113d97fd8ae262dcd197fbeb",
  },
  blast: {
    address: "0x52056ed29fe015f4ba2e3b079d10c0b87f46e8c6",
    decimals: 18,
    runtimeCodeHash: "0xc873093927468efb942cd20c27b87ffb3df6f5c74e7db1467c3fe18619eb16ab",
  },
  manta: {
    address: "0x73d23f3778a90be8846e172354a115543df2a7e4",
    decimals: 18,
    runtimeCodeHash: "0x7991d52bae7602ae657da20ec722afa2e060aa0c76486c2e409619d2743e6eab",
  },
};

export interface HaltedChainLiability {
  chain: Exclude<ReviewedChain, SupportedSupplyChain>;
  rawSupply: bigint;
  haltedAt: string;
  observedAt: string;
  reason: string;
  sourceAttemptId: string;
  /** The source run's exact liabilityRaw and the four live chains' raw supplies at its blocks. */
  snapshotLiabilityRaw: bigint;
  liveRawAtSnapshot: Record<SupportedSupplyChain, bigint>;
  liveBlocksAtSnapshot: Record<SupportedSupplyChain, number>;
}

// Blast halted on 2026-11-04 and no reviewed Blast RPC serves state (#2481).
// Its USDz liability is the last successful five-chain run's Blast
// totalSupply(), recovered without rounding as that run's exact liabilityRaw
// minus archive totalSupply() reads of the four live chains at the run's blocks
// (each unchanged across a 12-minute window with no mint or burn logs). It is
// never zeroed or dropped; re-review on evidence of Blast claim settlement,
// chain resumption or a burn of the stranded supply.
export const HALTED_CHAIN_LIABILITIES: readonly HaltedChainLiability[] = [{
  chain: "blast",
  rawSupply: 40_491_917_559_850_000_000_000n,
  haltedAt: "2026-11-04",
  observedAt: "2026-11-29T20:13:46Z",
  reason: "Blast halted on 2026-11-04 and no reviewed Blast RPC serves state; liability is carried at the last observed post-halt totalSupply()",
  sourceAttemptId: "usdz-anzen:f1e1b9c6-e551-48cc-8d66-8a8f1a6198df",
  snapshotLiabilityRaw: 8_119_627_623_244_926_303_620_608n,
  liveRawAtSnapshot: {
    ethereum: 803_008_278_016_476_303_620_608n,
    base: 6_698_495_049_644_440_000_000_000n,
    arbitrum: 77_466_600_115_160_000_000_000n,
    manta: 500_165_777_909_000_000_000_000n,
  },
  liveBlocksAtSnapshot: { ethereum: 26_523_232, base: 63_964_256, arbitrum: 528_646_959, manta: 10_175_926 },
}];
const SUPPLY_SOURCE_LABEL =
  "USDz totalSupply() read live on Ethereum, Base, Arbitrum and Manta plus Blast's frozen post-halt totalSupply() (observed 2026-11-29)";

// USDz's Ethereum/Base OFT pair is the only LayerZero graph accepted here.
const LAYERZERO_METADATA_URL = "https://metadata.layerzero-api.com/v1/metadata/experiment/ofts/list?symbols=USDz";
const LAYERZERO_ENDPOINT = "0x1a44076050125825900e736c501f859c50fe728c";
const LAYERZERO_SHARED_DECIMALS = 8;

// USDz.redeem() pays USDC out of the USDz contract after pulling it from the
// SPCT pool. These identities and route controls are read in the same
// Ethereum Multicall3 request as pooledSPCT and the reserve/liability facts.
const USDC_CONTRACT = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const USDC_DECIMALS = 6;
const SPCT_PRICE_ORACLE_CONTRACT = "0x900fff3bbf47ded50fd4940d055e1324f38b0d4f";
const ANZEN_REDEEM_DOC_URL = "https://docs.anzen.finance/usdz-101/overview";
const SPCT_RUNTIME_CODE_HASH = "0xe72ed6f9f3222f61a7901b61e2a44bd7869bf79ac4146c777a97226137baeeaf";
const ANZEN_ETHEREUM_FALLBACK_RPC_URL = "https://eth.drpc.org";
const RPC_ATTEMPT_BUDGET_MS = 20_000;
const RPC_DEADLINE_HEADROOM_MS = 2_000;
const RPC_REQUEST_TIMEOUT_MS = 4_000;

const SYMBOL_SELECTOR = "0x95d89b41";
const USDZ_USDC_SELECTOR = "0x3e413bee";
const USDZ_SPCT_SELECTOR = "0x090a1cc8";
const USDZ_ORACLE_SELECTOR = "0x7dc0d1d0";
const USDZ_ENDPOINT_SELECTOR = "0x5e280f11";
const USDZ_COLLATERAL_RATE_SELECTOR = "0x58a6be1c";
const USDZ_MODE_SELECTOR = "0x295a5212";
const REDEEM_FEE_RATE_SELECTOR = "0x5872e6fa";
const FEE_COEFFICIENT_SELECTOR = "0xf05a6b6d";
const SPCT_RESERVE_USD_SELECTOR = "0x664692f2";
const SPCT_IS_WHITELIST_SELECTOR = "0xc683630d";
const ORACLE_GET_PRICE_SELECTOR = "0x98d5fdca";

interface AnzenRedemptionProbe {
  capacityUsd: number;
  reserveUsdRaw: string;
  spctUsdcRaw: string;
  usdzUsdcRaw: string;
  routeOpen: boolean;
  routePaused: boolean;
  feeBps: number | null;
}

type AnzenStateValues =
  Record<"usdz:total-supply" | "usdz:decimals" | "usdz:total-pooled-spct" |
    "usdz:collateral-rate" | "usdz:mode" | "usdz:redeem-fee-rate" | "usdz:fee-coefficient" |
    "spct:balance-of-usdz" | "spct:reserve-usd" | "spct:redeem-fee-rate" | "spct:fee-coefficient" |
    "usdc:spct-balance" | "usdc:usdz-balance" | "oracle:price" | "spct:decimals", bigint> &
  Record<"usdz:spct" | "usdz:usdc" | "usdz:oracle" | "usdz:symbol", string> &
  Record<"usdz:paused" | "spct:paused" | "spct:usdz-whitelisted", boolean> &
  { "usdz:endpoint": string | null };

interface ChainObservation {
  chain: SupportedSupplyChain;
  address: string;
  rawSupply: bigint;
  symbol: string;
  decimals: number;
  endpoint: string | null;
  codeHash: string;
  values: AnzenStateValues;
}

const LayerZeroMetadataSchema = z.object({
  USDz: z.array(z.object({
    sharedDecimals: z.number().int(),
    endpointVersion: z.string(),
    deployments: z.record(z.string(), z.object({
      address: z.string(),
      localDecimals: z.number().int(),
      type: z.string(),
    })),
  })),
});
type LayerZeroMetadata = z.output<typeof LayerZeroMetadataSchema>;

function getRequiredContract(coin: ReserveAdapterCoin, chain: ReviewedChain): { address: string; decimals: number } {
  const contract = coin.contracts?.find((entry) => entry.chain === chain);
  if (!contract) throw new Error(`${ADAPTER_KEY} missing ${chain} contract metadata for ${coin.id}`);
  const expected = EXPECTED_DEPLOYMENTS[chain];
  if (contract.address.toLowerCase() !== expected.address || contract.decimals !== expected.decimals) {
    throw new Error(`${ADAPTER_KEY} ${chain} contract metadata drifted for ${coin.id}`);
  }
  return { address: contract.address, decimals: contract.decimals };
}

function assertContractInventory(coin: ReserveAdapterCoin): void {
  const contracts = coin.contracts ?? [];
  const actual = contracts.map((entry) => `${entry.chain}:${entry.address.toLowerCase()}`).sort();
  const expected = REVIEWED_CHAINS.map((chain) => `${chain}:${EXPECTED_DEPLOYMENTS[chain].address}`).sort();
  if (actual.length !== expected.length || actual.some((value, index) => value !== expected[index])) {
    throw new Error(`${ADAPTER_KEY} configured coin-contract set is not the reviewed five-chain set`);
  }
}

/**
 * Mixed live + frozen liability: exactly the four live reads plus each verified
 * halted-chain pin, every reviewed chain counted once. Refuses an unverified pin,
 * a missing or extra live chain, or any break in total = live + frozen.
 */
export function reconcileUsdzLiability(
  observations: readonly { chain: string; rawSupply: bigint }[],
  halted: readonly HaltedChainLiability[] = HALTED_CHAIN_LIABILITIES,
): { liveLiabilityRaw: bigint; frozenLiabilityRaw: bigint; liabilityRaw: bigint } {
  const observedChains = observations.map((observation) => observation.chain);
  if (observedChains.length !== SUPPLY_CHAINS.length || SUPPLY_CHAINS.some((chain) => !observedChains.includes(chain))) {
    throw new Error(`${ADAPTER_KEY} live supply reads are not exactly the reviewed four-chain set`);
  }
  for (const pin of halted) {
    const pinnedLiveRaw = SUPPLY_CHAINS.reduce((sum, chain) => sum + pin.liveRawAtSnapshot[chain], 0n);
    if (pin.rawSupply <= 0n || pin.rawSupply + pinnedLiveRaw !== pin.snapshotLiabilityRaw) {
      throw new Error(`${ADAPTER_KEY} ${pin.chain} halted-chain pin is unverified`);
    }
  }
  const counted = [...observedChains, ...halted.map((pin) => pin.chain)];
  if (counted.length !== REVIEWED_CHAINS.length || REVIEWED_CHAINS.some((chain) => !counted.includes(chain))) {
    throw new Error(`${ADAPTER_KEY} live and halted chains do not cover the reviewed five-chain set exactly once`);
  }
  const liveLiabilityRaw = observations.reduce((sum, observation) => sum + observation.rawSupply, 0n);
  const frozenLiabilityRaw = halted.reduce((sum, pin) => sum + pin.rawSupply, 0n);
  const liabilityRaw = [...observations.map((observation) => observation.rawSupply), ...halted.map((pin) => pin.rawSupply)]
    .reduce((sum, raw) => sum + raw, 0n);
  if (liabilityRaw !== liveLiabilityRaw + frozenLiabilityRaw) {
    throw new Error(`${ADAPTER_KEY} liability does not equal live plus frozen supply`);
  }
  return { liveLiabilityRaw, frozenLiabilityRaw, liabilityRaw };
}

function getAdapterRpcUrls(chain: SupportedSupplyChain): string[] {
  const registered = getPublicFallbackRpcUrls(chain);
  if (chain !== "ethereum") return registered;
  return Array.from(new Set([registered[0], ANZEN_ETHEREUM_FALLBACK_RPC_URL].filter((url): url is string => Boolean(url))));
}

function buildStateFields(chain: SupportedSupplyChain, usdz: string) {
  const fields = [
    uint256Observation({
      label: "usdz:total-supply",
      contract: usdz,
      data: TOTAL_SUPPLY_SELECTOR,
    }),
    uint256Observation({
      label: "usdz:decimals",
      contract: usdz,
      data: DECIMALS_SELECTOR,
      verify: (value) => value === BigInt(EXPECTED_DEPLOYMENTS[chain].decimals)
        ? null
        : "token decimals drifted",
    }),
    customObservation({
      label: "usdz:symbol",
      contract: usdz,
      data: SYMBOL_SELECTOR,
      decode: (raw) => decodeString(raw, `${chain} symbol()`),
      verify: (value) => value === "USDz" ? null : "token symbol drifted",
    }),
    addressObservation({
      label: "usdz:endpoint",
      contract: usdz,
      data: USDZ_ENDPOINT_SELECTOR,
      allowFailure: true,
      optional: true,
      verify: (value) => (chain !== "ethereum" && chain !== "base") || value === LAYERZERO_ENDPOINT
        ? null
        : "LayerZero endpoint drifted",
    }),
  ] as const;
  if (chain !== "ethereum") return fields;

  return [
    ...fields,
    uint256Observation({ label: "usdz:total-pooled-spct", contract: usdz, data: "0x8abb1eb4" }),
    addressObservation({ label: "usdz:spct", contract: usdz, data: USDZ_SPCT_SELECTOR }),
    addressObservation({ label: "usdz:usdc", contract: usdz, data: USDZ_USDC_SELECTOR }),
    addressObservation({ label: "usdz:oracle", contract: usdz, data: USDZ_ORACLE_SELECTOR }),
    boolObservation({ label: "usdz:paused", contract: usdz, data: PAUSED_SELECTOR }),
    uint256Observation({ label: "usdz:collateral-rate", contract: usdz, data: USDZ_COLLATERAL_RATE_SELECTOR }),
    uint256Observation({ label: "usdz:mode", contract: usdz, data: USDZ_MODE_SELECTOR }),
    uint256Observation({ label: "usdz:redeem-fee-rate", contract: usdz, data: REDEEM_FEE_RATE_SELECTOR }),
    uint256Observation({ label: "usdz:fee-coefficient", contract: usdz, data: FEE_COEFFICIENT_SELECTOR }),
    uint256Observation({ label: "spct:balance-of-usdz", contract: SPCT_POOL_CONTRACT, data: encodeAddressCallData(BALANCE_OF_SELECTOR, usdz) }),
    uint256Observation({ label: "spct:reserve-usd", contract: SPCT_POOL_CONTRACT, data: SPCT_RESERVE_USD_SELECTOR }),
    boolObservation({ label: "spct:paused", contract: SPCT_POOL_CONTRACT, data: PAUSED_SELECTOR }),
    uint256Observation({ label: "spct:redeem-fee-rate", contract: SPCT_POOL_CONTRACT, data: REDEEM_FEE_RATE_SELECTOR }),
    uint256Observation({ label: "spct:fee-coefficient", contract: SPCT_POOL_CONTRACT, data: FEE_COEFFICIENT_SELECTOR }),
    boolObservation({ label: "spct:usdz-whitelisted", contract: SPCT_POOL_CONTRACT, data: encodeAddressCallData(SPCT_IS_WHITELIST_SELECTOR, usdz) }),
    uint256Observation({ label: "usdc:spct-balance", contract: USDC_CONTRACT, data: encodeAddressCallData(BALANCE_OF_SELECTOR, SPCT_POOL_CONTRACT) }),
    uint256Observation({ label: "usdc:usdz-balance", contract: USDC_CONTRACT, data: encodeAddressCallData(BALANCE_OF_SELECTOR, usdz) }),
    uint256Observation({ label: "oracle:price", contract: SPCT_PRICE_ORACLE_CONTRACT, data: ORACLE_GET_PRICE_SELECTOR }),
    uint256Observation({
      label: "spct:decimals",
      contract: SPCT_POOL_CONTRACT,
      data: DECIMALS_SELECTOR,
      verify: (value) => value === BigInt(EXPECTED_SPCT_DECIMALS) ? null : "SPCT decimals drifted",
    }),
  ] as const;
}

function decodeString(raw: `0x${string}` | undefined, label: string): string {
  if (!raw) throw new Error(`${ADAPTER_KEY} ${label} read failed`);
  try {
    const [value] = decodeAbiParameters([{ type: "string" }], raw);
    if (typeof value !== "string" || value.length === 0) throw new Error("empty string");
    return value;
  } catch {
    throw new Error(`${ADAPTER_KEY} ${label} returned malformed data`);
  }
}

function combinedRedeemFeeBps(
  usdzRate: bigint,
  usdzCoefficient: bigint,
  spctRate: bigint,
  spctCoefficient: bigint,
): number {
  if (usdzCoefficient <= 0n || spctCoefficient <= 0n) throw new Error(`${ADAPTER_KEY} invalid fee coefficient`);
  if (usdzRate > usdzCoefficient || spctRate > spctCoefficient) {
    throw new Error(`${ADAPTER_KEY} redeem fee exceeds configured coefficient`);
  }
  const denominator = usdzCoefficient * spctCoefficient;
  const retained = (usdzCoefficient - usdzRate) * (spctCoefficient - spctRate);
  return Number(((denominator - retained) * 10_000n + denominator / 2n) / denominator);
}

async function readChain(
  chain: SupportedSupplyChain,
  contract: { address: string; decimals: number },
  signal: AbortSignal,
  deadlineMs: number,
  ctx?: AdapterContext,
): Promise<ChainObservation> {
  const stateFields = buildStateFields(chain, contract.address);
  const rpcOptions = {
    signal,
    timeoutMs: RPC_REQUEST_TIMEOUT_MS,
    deadlineMs,
    maxRetries: 0,
    chainRpcs: ctx?.chainRpcs,
    extraRpcUrls: getAdapterRpcUrls(chain),
  };
  const [code, supportingCodes, aggregate] = await runAdapterIo(
    ctx,
    `${ADAPTER_KEY}:rpc:${chain}`,
    async () => {
      const deploymentCode = await fetchEvmCodeAtBlock(chain, contract.address, "latest", rpcOptions);
      const ethereumSupportingCodes: Array<`0x${string}` | null> = [];
      if (chain === "ethereum") {
        for (const address of [SPCT_POOL_CONTRACT, SPCT_PRICE_ORACLE_CONTRACT, USDC_CONTRACT]) {
          ethereumSupportingCodes.push(await fetchEvmCodeAtBlock(chain, address, "latest", rpcOptions));
        }
      }
      const state = await fetchEvmCallHexAtBlock(
        chain,
        MULTICALL3_ADDRESS,
        encodeMulticall3Aggregate3CallData(stateFields.map((field) => ({
          label: field.label,
          target: field.contract,
          callData: field.data,
          allowFailure: field.allowFailure,
        }))),
        "latest",
        rpcOptions,
      );
      return [deploymentCode, ethereumSupportingCodes, state] as const;
    },
    { signal },
  );
  if (chain === "ethereum") {
    if (supportingCodes.some((supportingCode) => typeof supportingCode !== "string")) {
      throw new Error(`${ADAPTER_KEY} Ethereum supporting contract code is unavailable`);
    }
    if (keccak256(supportingCodes[0] as `0x${string}`).toLowerCase() !== SPCT_RUNTIME_CODE_HASH) {
      throw new Error(`${ADAPTER_KEY} Ethereum supporting contract code hash drifted`);
    }
  }
  if (typeof aggregate !== "string") throw new Error(`${ADAPTER_KEY} ${chain} state batch is unavailable`);
  const decoded = decodeMulticall3Aggregate3Result(
    aggregate as `0x${string}`,
    stateFields.map((field) => field.label),
  );
  const snapshot = await executeEvmObservationPlan({
    adapterKey: `${ADAPTER_KEY}:${chain}`,
    fields: stateFields,
    checks: [{
      label: "runtime-code",
      observe: async () => code,
      verify: (value) => {
        if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value) || value === "0x") {
          return "runtime code is unavailable";
        }
        return keccak256(value as `0x${string}`).toLowerCase() === EXPECTED_DEPLOYMENTS[chain].runtimeCodeHash
          ? null
          : "runtime code hash drifted";
      },
      metadata: {
        key: "runtimeCodeHash",
        project: (value) => keccak256(value as `0x${string}`).toLowerCase(),
      },
    }],
    read: async () => decoded,
  });
  const rawSupply = snapshot.values["usdz:total-supply"];
  const decimalsRaw = snapshot.values["usdz:decimals"];
  const symbol = snapshot.values["usdz:symbol"];
  const endpoint = snapshot.values["usdz:endpoint"];
  return {
    chain,
    address: contract.address.toLowerCase(),
    rawSupply,
    symbol,
    decimals: Number(decimalsRaw),
    endpoint,
    codeHash: snapshot.metadata.runtimeCodeHash as string,
    values: snapshot.values,
  };
}

async function fetchLayerZeroMetadata(signal: AbortSignal, ctx?: AdapterContext): Promise<LayerZeroMetadata> {
  const rawResponse = await fetchJsonWithRetry<unknown>(
    LAYERZERO_METADATA_URL,
    signal,
    12_000,
    ctx,
    { headers: { Accept: "application/json" }, maxRetries: 0, maxResponseBytes: 64 * 1024 },
  );
  const parsed = LayerZeroMetadataSchema.safeParse(rawResponse);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`${ADAPTER_KEY} LayerZero metadata failed schema validation (invalid payload): ${issue?.message ?? "schema mismatch"}`);
  }
  const response = parsed.data;
  const entry = response.USDz;
  if (entry.length !== 1) throw new Error(`${ADAPTER_KEY} LayerZero USDz topology is ambiguous`);
  const graph = entry[0];
  if (graph.sharedDecimals !== LAYERZERO_SHARED_DECIMALS || graph.endpointVersion !== "v2") {
    throw new Error(`${ADAPTER_KEY} LayerZero metadata version drifted`);
  }
  const deployments = graph.deployments;
  if (Object.keys(deployments).sort().join(",") !== "base,ethereum") {
    throw new Error(`${ADAPTER_KEY} LayerZero deployment set drifted`);
  }
  for (const chain of ["ethereum", "base"] as const) {
    const deployment = deployments[chain];
    if (
      deployment.address.toLowerCase() !== EXPECTED_DEPLOYMENTS[chain].address ||
      deployment.localDecimals !== EXPECTED_DEPLOYMENTS[chain].decimals ||
      deployment.type !== "OFT"
    ) {
      throw new Error(`${ADAPTER_KEY} LayerZero ${chain} deployment drifted`);
    }
  }
  return response;
}

function observeAnzenRedemption(values: ChainObservation["values"]): AnzenRedemptionProbe {
  if (values["usdz:usdc"] !== USDC_CONTRACT) throw new Error(`${ADAPTER_KEY} usdc() identity drifted`);
  if (values["usdz:spct"] !== SPCT_POOL_CONTRACT.toLowerCase()) throw new Error(`${ADAPTER_KEY} spct() identity drifted`);
  if (values["usdz:oracle"] !== SPCT_PRICE_ORACLE_CONTRACT) throw new Error(`${ADAPTER_KEY} oracle() identity drifted`);
  const usdzPaused = values["usdz:paused"];
  const spctPaused = values["spct:paused"];
  const whitelisted = values["spct:usdz-whitelisted"];
  const reserveUsdRaw = values["spct:reserve-usd"];
  const spctUsdcRaw = values["usdc:spct-balance"];
  const usdzUsdcRaw = values["usdc:usdz-balance"];
  const collateralRate = values["usdz:collateral-rate"];
  const oraclePriceRaw = values["oracle:price"];
  const mode = values["usdz:mode"];
  const pooledSpctRaw = values["usdz:total-pooled-spct"];
  const routePaused = usdzPaused || spctPaused || !whitelisted || mode !== 0n ||
    pooledSpctRaw === 0n || oraclePriceRaw < collateralRate;
  const settleableRaw = spctUsdcRaw + usdzUsdcRaw;
  const bindingRaw = reserveUsdRaw < settleableRaw ? reserveUsdRaw : settleableRaw;
  const capacityUsd = decimalNumberFromBigInt(bindingRaw, USDC_DECIMALS);
  if (!Number.isFinite(capacityUsd) || capacityUsd < 0) {
    throw new Error(`${ADAPTER_KEY} USDz redemption capacity is not finite`);
  }
  return {
    capacityUsd,
    reserveUsdRaw: reserveUsdRaw.toString(),
    spctUsdcRaw: spctUsdcRaw.toString(),
    usdzUsdcRaw: usdzUsdcRaw.toString(),
    routeOpen: !routePaused && capacityUsd > 0,
    routePaused,
    feeBps: combinedRedeemFeeBps(
      values["usdz:redeem-fee-rate"],
      values["usdz:fee-coefficient"],
      values["spct:redeem-fee-rate"],
      values["spct:fee-coefficient"],
    ),
  };
}

export async function fetchAnzenUsdzReserves(
  coin: ReserveAdapterCoin,
  _config: LiveReservesConfig,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<AdapterResult> {
  assertContractInventory(coin);
  const contracts = Object.fromEntries(REVIEWED_CHAINS.map((chain) => [chain, getRequiredContract(coin, chain)])) as Record<ReviewedChain, { address: string; decimals: number }>;
  const rpcDeadlineMs = Date.now() + RPC_ATTEMPT_BUDGET_MS - RPC_DEADLINE_HEADROOM_MS;
  const observations = await mapWithConcurrency<() => Promise<unknown>, unknown>([
    () => fetchLayerZeroMetadata(signal, ctx),
    ...SUPPLY_CHAINS.map((chain) => () => readChain(chain, contracts[chain], signal, rpcDeadlineMs, ctx)),
  ], 4, (read) => read());
  const chainObservations = observations.slice(1) as ChainObservation[];
  const ethereum = chainObservations.find((observation) => observation.chain === "ethereum");
  if (!ethereum) throw new Error(`${ADAPTER_KEY} Ethereum observation missing`);
  const redemption = observeAnzenRedemption(ethereum.values);
  const pooledSpctRaw = ethereum.values["usdz:total-pooled-spct"];
  const heldSpctRaw = ethereum.values["spct:balance-of-usdz"];
  const { liveLiabilityRaw, frozenLiabilityRaw, liabilityRaw } = reconcileUsdzLiability(chainObservations);
  const oraclePriceRaw = ethereum.values["oracle:price"];
  const backedSpctRaw = heldSpctRaw < pooledSpctRaw ? heldSpctRaw : pooledSpctRaw;
  // getPrice() is USD per SPCT at 18 decimals, matching collateralRate().
  const reserveValueRaw = backedSpctRaw * oraclePriceRaw / 10n ** 18n;
  const surplusRaw = pooledSpctRaw - liabilityRaw;
  const toleranceRaw = (liabilityRaw / 10_000n) > 1_000n * 10n ** 18n
    ? liabilityRaw / 10_000n
    : 1_000n * 10n ** 18n;
  const warnings = [];
  if (heldSpctRaw < pooledSpctRaw || reserveValueRaw < liabilityRaw || liabilityRaw === 0n) {
    warnings.push(reserveDegradedWarning(
      "reserve-undercollateralized",
      `USDz observed pooled SPCT ${pooledSpctRaw}, held SPCT ${heldSpctRaw}, oracle-valued reserve ${reserveValueRaw}, and liabilities ${liabilityRaw}`,
    ));
  }
  if (surplusRaw > toleranceRaw) {
    warnings.push(reserveInfoWarning("reserve-overcollateralized-dust", "USDz pooled SPCT surplus exceeds the reviewed dust threshold"));
  }
  if (redemption.routePaused) {
    warnings.push(reserveDegradedWarning("route-paused", "USDz redemption route is paused or blocked by its on-chain prerequisites"));
  }
  for (const pin of HALTED_CHAIN_LIABILITIES) {
    warnings.push(reserveInfoWarning(
      "halted-chain-frozen-liability",
      `USDz liability includes ${pin.chain}'s frozen totalSupply() ${pin.rawSupply} (observed ${pin.observedAt}, chain halted ${pin.haltedAt}); it is not read live`,
    ));
  }

  const supplyByChainUsd = Object.fromEntries(chainObservations.map((observation) => [
    observation.chain,
    decimalNumberFromBigInt(observation.rawSupply, observation.decimals),
  ])) as Record<SupportedSupplyChain, number>;
  const supplyUsd = decimalNumberFromBigInt(liabilityRaw, EXPECTED_SPCT_DECIMALS);
  const totalReserveUsd = decimalNumberFromBigInt(reserveValueRaw, EXPECTED_SPCT_DECIMALS);
  if (!Number.isFinite(supplyUsd) || !Number.isFinite(totalReserveUsd)) {
    throw new Error(`${ADAPTER_KEY} computed invalid USDz reserve totals`);
  }

  return {
    slices: [{ sourceKey: "anzen-usdz:spct", name: "SPCT (Secured Private Credit Token)", pct: 100, risk: "high", blacklistable: true }],
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      ...notApplicableFreshnessMetadata({
        proofKind: "multichain-usdz-pooled-spct-live-plus-frozen-v1",
        reserveSourceLabel: "Oracle-valued USDz totalPooledSPCT() reconciled to held SPCT",
        supplySourceLabel: SUPPLY_SOURCE_LABEL,
      }),
      totalReserveUsd,
      supplyUsd,
      ...(supplyUsd > 0 ? { collateralizationRatio: totalReserveUsd / supplyUsd } : {}),
      details: {
        proofKind: "multichain-usdz-pooled-spct-live-plus-frozen-v1",
        reserveSourceLabel: "Oracle-valued USDz totalPooledSPCT() reconciled to held SPCT",
        supplySourceLabel: SUPPLY_SOURCE_LABEL,
        liabilityBasis: "live-plus-frozen-halted-chain",
        reserveContract: SPCT_POOL_CONTRACT,
        reserveChain: "ethereum",
        accountedSpctRaw: pooledSpctRaw.toString(),
        heldSpctRaw: heldSpctRaw.toString(),
        oraclePriceRaw: oraclePriceRaw.toString(),
        oraclePriceDecimals: 18,
        liabilityRaw: liabilityRaw.toString(),
        liveLiabilityRaw: liveLiabilityRaw.toString(),
        frozenLiabilityRaw: frozenLiabilityRaw.toString(),
        surplusSpct: decimalNumberFromBigInt(surplusRaw, EXPECTED_SPCT_DECIMALS),
        underlyingLoanBookScope: "outside adapter composition scope",
        supplyByChainUsd,
        supplyChains: SUPPLY_CHAINS,
        haltedChains: Object.fromEntries(HALTED_CHAIN_LIABILITIES.map((pin) => [pin.chain, {
          status: "frozen",
          rawSupply: pin.rawSupply.toString(),
          decimals: EXPECTED_DEPLOYMENTS[pin.chain].decimals,
          supplyUsd: decimalNumberFromBigInt(pin.rawSupply, EXPECTED_DEPLOYMENTS[pin.chain].decimals),
          observedAt: pin.observedAt,
          haltedAt: pin.haltedAt,
          reason: pin.reason,
          sourceAttemptId: pin.sourceAttemptId,
        }])),
        redemption: {
          proofKind: "usdz-redeem-spct-reserve-and-usdc-settlement",
          spctReserveUsdRaw: redemption.reserveUsdRaw,
          spctUsdcBalanceRaw: redemption.spctUsdcRaw,
          usdzUsdcBalanceRaw: redemption.usdzUsdcRaw,
          usdcDecimals: USDC_DECIMALS,
          routeOpen: redemption.routeOpen,
        },
      },
      ...buildRedemptionSnapshotMetadata({
        capacityUsd: redemption.capacityUsd,
        capacityKind: "live-direct",
        freshnessKind: "same-run-onchain",
        holderEligibility: "any-holder",
        settlementDelaySec: 0,
        ...(redemption.routeOpen
          ? {
              routeStatus: "open" as const,
              routeStatusSource: "onchain" as const,
              routeObserved: true as const,
              routeStatusReason:
                `USDz redeem() read in the same run: reserveUSD() is ${redemption.reserveUsdRaw} and the SPCT pool plus USDz hold ` +
                `${redemption.spctUsdcRaw} + ${redemption.usdzUsdcRaw} USDC (6 decimals)`,
            }
          : redemption.routePaused ? {
              routeStatus: "paused" as const,
              routeStatusSource: "onchain" as const,
              routeObserved: true as const,
              routeStatusReason: "USDz redemption is blocked by observed on-chain route prerequisites",
            } : {}),
        feeBps: redemption.feeBps,
        sourceUrls: [ANZEN_REDEEM_DOC_URL],
      }),
    },
  };
}
