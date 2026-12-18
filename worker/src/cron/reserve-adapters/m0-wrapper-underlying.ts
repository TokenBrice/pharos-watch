import { mapWithConcurrency } from "../../lib/concurrency";
import {
  parseLiveReserveAdapterParams,
} from "@shared/lib/live-reserve-adapters";
import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReservesConfig } from "@shared/types/live-reserves";
import { getPublicRpcUrl } from "../../lib/public-rpc-registry";
import {
  DECIMALS_SELECTOR,
  PAUSED_SELECTOR,
  TOTAL_SUPPLY_SELECTOR,
  encodeAddress,
  encodeBalanceOfCallData,
} from "../../lib/evm-selectors";
import { decodeNonZeroAddressWord, decodeStrictBoolWord, decodeUint8Word, decodeUint256Word } from "../../lib/evm-abi-codec";
import { normalizeEvmAddress, resolveCoinContractAddress } from "./evm";
import {
  fetchOnchainMulticall3,
  makeOnchainCallers,
  notApplicableFreshnessMetadata,
  requireOnchainInput,
  reserveInfoWarning,
  type OnchainCallers,
} from "./helpers";
import { pinnedBlockPlan } from "./evm-observation-plan";
import { multicallResultOrNull } from "./erc4626";
import { reserveDegradedWarning } from "./warnings";
import type { AdapterContext, AdapterResult } from "./types";
import { readWrapperCoverage, wrapperCoverageResult } from "./wrapper-coverage";

const ADAPTER_KEY = "m0-wrapper-underlying";
const DEFAULT_M_TOKEN_SELECTOR = "0xc3b6f939"; // mToken()
const DEFAULT_SWAP_FACILITY_SELECTOR = "0xae06b7e4"; // swapFacility()
const DEFAULT_CAN_SWAP_VIA_PATH_SELECTOR = "0xd8e21132"; // canSwapViaPath(address,address,address)

function normalizeAddress(address: string): `0x${string}` {
  const normalized = normalizeEvmAddress(address);
  if (!normalized) {
    throw new Error(`${ADAPTER_KEY} invalid EVM address: ${address}`);
  }
  return normalized as `0x${string}`;
}

function encodeCanSwapViaPathCall(
  selector: string,
  swapper: string,
  fromToken: string,
  toToken: string,
): `0x${string}` {
  return `${selector}${encodeAddress(swapper)}${encodeAddress(fromToken)}${encodeAddress(toToken)}` as `0x${string}`;
}

interface WrapperUnderlyingBalances {
  onchain: OnchainCallers;
  mTokenAddress: `0x${string}`;
  totalSupplyRaw: bigint;
  wrapperDecimals: number;
  underlyingBalanceRaw: bigint;
  underlyingDecimals: number;
}

// Reads mToken()/totalSupply()/decimals()/M-balance for one wrapper deployment.
// Shared by the primary chain and each `additionalDeployments` entry so a
// multichain coin's coverage ratio is computed from the true sum of supply and
// backing across every deployment rather than a single chain's snapshot.
async function readWrapperUnderlyingBalances(
  input: Parameters<typeof makeOnchainCallers>[0],
  options: Parameters<typeof makeOnchainCallers>[1],
  wrapperAddress: `0x${string}`,
  mTokenSelector: string,
  expectedMTokenAddress: `0x${string}` | null,
  coinId: string,
  deploymentLabel: string,
): Promise<WrapperUnderlyingBalances> {
  const { ctx } = await pinnedBlockPlan({ ...options, chain: input.chain });
  const pinned = { ...options, ctx, chain: input.chain };
  const onchain = makeOnchainCallers(input, pinned);
  // A reviewed target lets us read both sides together. Verify mToken() before
  // accepting any balances. Citrea has no canonical Multicall3 deployment.
  const batch = expectedMTokenAddress && input.chain !== "citrea"
    ? await fetchOnchainMulticall3({
        ...pinned,
        calls: [
          { label: "m-token", contract: wrapperAddress, data: mTokenSelector },
          { label: "supply", contract: wrapperAddress, data: TOTAL_SUPPLY_SELECTOR },
          { label: "wrapper-decimals", contract: wrapperAddress, data: DECIMALS_SELECTOR },
          { label: "balance", contract: expectedMTokenAddress, data: encodeBalanceOfCallData(wrapperAddress) },
          { label: "m-decimals", contract: expectedMTokenAddress, data: DECIMALS_SELECTOR },
        ],
      })
    : null;
  // If the aggregate is unavailable, replay the whole read at the same block.
  // Failed members of a returned aggregate remain failures.
  const read = (label: string, contract: string, data: string) =>
    batch ? multicallResultOrNull(batch, label) : onchain.raw(contract, data);
  const mTokenRaw = await read("m-token", wrapperAddress, mTokenSelector);
  const mTokenAddress = decodeNonZeroAddressWord(mTokenRaw)?.toLowerCase() as `0x${string}` | undefined;
  if (!mTokenAddress) {
    throw new Error(`${ADAPTER_KEY} could not read mToken() for ${coinId}${deploymentLabel}`);
  }
  if (expectedMTokenAddress && mTokenAddress !== expectedMTokenAddress) {
    throw new Error(
      `${ADAPTER_KEY} mToken() returned ${mTokenAddress}, expected ${expectedMTokenAddress}${deploymentLabel}`,
    );
  }

  const totalSupplyRaw = decodeUint256Word(await read("supply", wrapperAddress, TOTAL_SUPPLY_SELECTOR));
  const wrapperDecimalsRaw = await read("wrapper-decimals", wrapperAddress, DECIMALS_SELECTOR);
  const underlyingBalanceRaw = decodeUint256Word(await read("balance", mTokenAddress, encodeBalanceOfCallData(wrapperAddress)));
  const underlyingDecimalsRaw = await read("m-decimals", mTokenAddress, DECIMALS_SELECTOR);
  if (totalSupplyRaw == null) throw new Error(`${ADAPTER_KEY} totalSupply() failed for ${coinId}${deploymentLabel}`);
  if (underlyingBalanceRaw == null) {
    throw new Error(`${ADAPTER_KEY} M balanceOf(wrapper) failed for ${coinId}${deploymentLabel}`);
  }
  const wrapperDecimals = decodeUint8Word(wrapperDecimalsRaw);
  const underlyingDecimals = decodeUint8Word(underlyingDecimalsRaw);
  if (wrapperDecimals == null) throw new Error(`${ADAPTER_KEY} wrapper decimals invalid for ${coinId}${deploymentLabel}`);
  if (underlyingDecimals == null) throw new Error(`${ADAPTER_KEY} M decimals invalid for ${coinId}${deploymentLabel}`);

  return { mTokenAddress, totalSupplyRaw, wrapperDecimals, underlyingBalanceRaw, underlyingDecimals, onchain };
}

export async function fetchM0WrapperUnderlyingReserves(
  coin: ReserveAdapterCoin,
  config: LiveReservesConfig,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<AdapterResult> {
  const input = requireOnchainInput(config.inputs.primary, ADAPTER_KEY);
  const params = parseLiveReserveAdapterParams(ADAPTER_KEY, config.params);
  const wrapperAddress = normalizeAddress(params.wrapperAddress ?? resolveCoinContractAddress(coin, input.chain) ?? "");
  const expectedMTokenAddress = params.expectedMTokenAddress
    ? normalizeAddress(params.expectedMTokenAddress)
    : null;
  const timeoutMs = 12_000;
  const primary = await readWrapperUnderlyingBalances(
    input,
    { signal, ctx, rpcUrl: params.rpcUrl, fallbackRpcUrl: params.fallbackRpcUrl, timeoutMs },
    wrapperAddress,
    params.mTokenSelector ?? DEFAULT_M_TOKEN_SELECTOR,
    expectedMTokenAddress,
    coin.id,
    "",
  );
  const { mTokenAddress, wrapperDecimals, underlyingDecimals, onchain } = primary;
  let totalSupplyRaw = primary.totalSupplyRaw;
  let underlyingBalanceRaw = primary.underlyingBalanceRaw;

  const additionalDeployments = params.additionalDeployments ?? [];
  const deploymentBreakdown = [
    {
      chain: input.chain,
      totalSupplyRaw: primary.totalSupplyRaw.toString(),
      underlyingBalanceRaw: primary.underlyingBalanceRaw.toString(),
    },
  ];

  if (additionalDeployments.length > 0) {
    // Fail-closed: any additional-deployment read failure (RPC outage, decoding
    // failure, decimals mismatch) throws rather than computing coverage from
    // whichever deployments happened to succeed. A partial-chain aggregate is
    // exactly the false-snapshot failure mode this aggregation exists to fix.
    const additionalReads = await mapWithConcurrency(additionalDeployments, 4, async (deployment) => {
      const deploymentRpcUrl = deployment.rpcUrl ?? getPublicRpcUrl(deployment.chain);
      if (!deploymentRpcUrl) {
        throw new Error(
          `${ADAPTER_KEY} no RPC URL available for additional deployment ${deployment.chain} on ${coin.id} (refusing partial aggregate)`,
        );
      }
      const reads = await readWrapperUnderlyingBalances(
        { chain: deployment.chain, rpcMode: "public-rpc" },
        { signal, ctx: ctx?.observedBlock ? { ...ctx, observedBlock: undefined } : ctx, rpcUrl: deploymentRpcUrl, timeoutMs },
        wrapperAddress,
        params.mTokenSelector ?? DEFAULT_M_TOKEN_SELECTOR,
        mTokenAddress,
        coin.id,
        ` on additional deployment ${deployment.chain} (refusing partial aggregate)`,
      );
      if (reads.wrapperDecimals !== wrapperDecimals || reads.underlyingDecimals !== underlyingDecimals) {
        throw new Error(
          `${ADAPTER_KEY} decimals mismatch on additional deployment ${deployment.chain} for ${coin.id} (refusing partial aggregate)`,
        );
      }
      return { chain: deployment.chain, ...reads };
    });

    for (const reads of additionalReads) {
      totalSupplyRaw += reads.totalSupplyRaw;
      underlyingBalanceRaw += reads.underlyingBalanceRaw;
      deploymentBreakdown.push({
        chain: reads.chain,
        totalSupplyRaw: reads.totalSupplyRaw.toString(),
        underlyingBalanceRaw: reads.underlyingBalanceRaw.toString(),
      });
    }
  }

  let swapFacilityAddress: `0x${string}` | undefined;
  let swapFacilityPaused: boolean | null = null;
  let swapperCanRedeem: boolean | null = null;
  let routeStatus: "open" | "paused" | "cohort-limited" | "unknown" =
    params.mode === "m-extension" ? "open" : "unknown";
  let routeStatusReason: string | undefined =
    params.mode === "m-extension" ? undefined : "No same-run wrapped-M redemption route gate was observed";
  const holderEligibility = params.mode === "m-extension" ? "whitelisted-primary" : "any-holder";

  if (params.mode === "m-extension") {
    const swapFacilityRaw = await onchain.raw(
      wrapperAddress,
      params.swapFacilitySelector ?? DEFAULT_SWAP_FACILITY_SELECTOR,
    );
    swapFacilityAddress = decodeNonZeroAddressWord(swapFacilityRaw)?.toLowerCase() as `0x${string}` | undefined;
    if (!swapFacilityAddress) {
      throw new Error(`${ADAPTER_KEY} could not read swapFacility() for ${coin.id}`);
    }
    if (params.expectedSwapFacilityAddress) {
      const expectedSwapFacilityAddress = normalizeAddress(params.expectedSwapFacilityAddress);
      if (swapFacilityAddress !== expectedSwapFacilityAddress) {
        throw new Error(
          `${ADAPTER_KEY} swapFacility() returned ${swapFacilityAddress}, expected ${expectedSwapFacilityAddress}`,
        );
      }
    }

    const [pausedRaw, canSwapRaw] = await Promise.all([
      onchain.raw(swapFacilityAddress, params.pausedSelector ?? PAUSED_SELECTOR),
      params.swapperAddress
        ? onchain.raw(
            swapFacilityAddress,
            encodeCanSwapViaPathCall(
              params.canSwapViaPathSelector ?? DEFAULT_CAN_SWAP_VIA_PATH_SELECTOR,
              params.swapperAddress,
              wrapperAddress,
              mTokenAddress,
            ),
          )
        : Promise.resolve(null),
    ]);
    swapFacilityPaused = decodeStrictBoolWord(pausedRaw);
    swapperCanRedeem = decodeStrictBoolWord(canSwapRaw);
    if (swapFacilityPaused === true) {
      routeStatus = "paused";
      routeStatusReason = "M0 SwapFacility is paused for this extension route";
    } else if (swapperCanRedeem === false) {
      routeStatus = "cohort-limited";
      routeStatusReason = "Configured M0 swapper cannot redeem this extension into M";
    } else if (swapFacilityPaused == null || swapperCanRedeem == null) {
      routeStatus = "unknown";
      routeStatusReason = "Could not verify M0 SwapFacility redemption path status";
    }
  }

  const coverage = readWrapperCoverage({
    underlyingBalanceRaw,
    underlyingDecimals,
    totalSupplyRaw,
    wrapperDecimals,
  });
  const warnings = params.mode === "m-extension" && routeStatus === "unknown"
    ? [reserveDegradedWarning(
        "m0-extension-route-unverified",
        routeStatusReason ?? "Could not verify M0 SwapFacility redemption path status",
      )]
    : [];
  // A single-deployment read is not the coin's cross-chain supply. Name the
  // omitted catalog deployments instead of presenting the covered chain as the
  // whole book; Solana cannot be read by this EVM adapter at all.
  const coveredChains = new Set([input.chain, ...additionalDeployments.map((deployment) => deployment.chain)]);
  const omittedDeploymentChains = Array.from(new Set(
    (coin.contracts ?? []).map((contract) => contract.chain).filter((chain) => !coveredChains.has(chain)),
  )).sort();
  if (omittedDeploymentChains.length > 0) {
    warnings.push(reserveInfoWarning(
      "m0-wrapper-deployments-omitted",
      `M0 wrapper supply covers ${Array.from(coveredChains).join(", ")} only; catalog deployments omitted: ${omittedDeploymentChains.join(", ")}`,
    ));
  }
  const sliceConfig = params.slice;
  return wrapperCoverageResult({
    coverage,
    slice: {
      sourceKey: "m0-wrapper-underlying:m",
      name: sliceConfig.name,
      pct: 100,
      risk: sliceConfig.risk,
      ...(sliceConfig.coinId ? { coinId: sliceConfig.coinId } : {}),
      ...(sliceConfig.depType ? { depType: sliceConfig.depType } : {}),
    },
    warningMessage: (pct) => `M0 wrapper underlying balance covers ${pct}% of wrapper supply`,
    warnings,
    metadata: {
      ...notApplicableFreshnessMetadata({
        proofKind: "m0-wrapper-underlying-balance",
        ...(expectedMTokenAddress ? { mTokenAddressMatchesExpected: true } : {}),
      }),
      chain: input.chain,
      wrapperAddress,
      mTokenAddress,
      ...(additionalDeployments.length > 0 ? { deployments: deploymentBreakdown } : {}),
      ...(omittedDeploymentChains.length > 0 ? { supplyCoverageComplete: false } : {}),
      ...(swapFacilityAddress ? { swapFacilityAddress } : {}),
      ...(swapFacilityPaused != null ? { swapFacilityPaused } : {}),
      ...(swapperCanRedeem != null ? { swapperCanRedeem } : {}),
    },
    redemption: {
      routeStatus,
      routeStatusSource: params.mode === "m-extension" ? "onchain" : "static-config",
      ...(routeStatusReason ? { routeStatusReason } : {}),
      holderEligibility,
      // In wrapped-m-token mode the measured redeemable balance is the wrapper's
      // M holding, so the payout identity is the configured M slice.
      ...(params.mode === "wrapped-m-token" && sliceConfig.coinId
        ? { outputAssetKeys: [sliceConfig.coinId] }
        : {}),
      ...(params.sourceUrls ? { sourceUrls: params.sourceUrls } : {}),
    },
  });
}
