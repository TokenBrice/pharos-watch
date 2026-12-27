import { uint256FromMulticallResult } from "./onchain";
import { z } from "zod";
import { mapWithConcurrency } from "../../lib/concurrency";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import { getCanonicalReserveAssetRisk } from "@shared/lib/reserve-asset-risk";
import { CHAIN_META } from "@shared/types/chain-identity";
import { isFixedDecimalDeployment } from "@shared/lib/deployment-amounts";
import type { ContractDeployment } from "@shared/types/stablecoin-meta-primitives";
import type { ReserveSlice } from "@shared/types/reserves";
import type { ReserveAdapterCoin } from "@shared/types/stablecoin-meta-schemas";
import type { LiveReserveWarning } from "@shared/types/live-reserves";
import { encodeBalanceOfCallData, TOTAL_SUPPLY_SELECTOR } from "../../lib/evm-selectors";
import { decodeStrictAddressWord, decodeStrictBoolWord } from "../../lib/evm-abi-codec";
import type { AdapterFn, AdapterContext, AdapterResult } from "./types";
import {
  buildRedemptionSnapshotMetadata,
  decimalNumberFromBigInt,
  fetchErc20Balance,
  fetchErc20TotalSupply,
  fetchJsonAdapterInput,
  fetchOnchainMulticall3,
  parseDigitString,
  parseFiniteNumber,
  parseTimestampLikeToUnixSeconds,
  reserveDegradedWarning,
  reserveInfoWarning,
  slicesFromValues,
  verifiedFreshnessMetadata,
  type OnchainMulticall3Call,
} from "./helpers";

const ADAPTER_KEY = "krwq-custodian";

// Reviewed canonical collateral token addresses. The custodian/treasury holder
// addresses are issuer-reported per snapshot, but these token identities are
// fixed on-chain facts that the adapter pins alongside reviewed holder identities.
const USDC_ETHEREUM = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const KRWQ_ETHEREUM = "0xc00db6b41473d065027f5ed6fada20fde75f142e";
// LayerZero adapter escrowing the KRWQ represented on other chains (identity
// reviewed in shared/lib/onchain-supply-probe.ts).
const KRWQ_OFT_ESCROW = "0xbdc82654f3574a113cdbd62f39cbe02e5b522d57";
// Reviewed September 15, 2026: verified custodian immutable token bindings;
// treasury Safe shares the custodian owner's 3-of-5 signer set. This is dated
// identity evidence, not continuous Safe control or legal segregation monitoring.
const REVIEWED_HOLDERS = {
  usdc: "0x5573b8db24043bee020c36ee0df32694dffef04c",
  frxusd: "0x7e88ac6a9c2dad21fea4de6b54c764ca4d99c05d",
  treasury: "0xa3e0b562c6fd7d6f570b2afc2cc4e240226d8b54",
} as const;
const FRXUSD_ETHEREUM = "0xcacd6fd266af91b8aed52accc382b4e165586e29";

type KrwqLegKey = "usdc" | "frxusd" | "treasury";

const KrwqAmountSchema = z.union([z.number(), z.string()]);

const KrwqLegPayloadSchema = z.object({
  /** Issuer-reported USD value. */
  totalAssets: KrwqAmountSchema.optional(),
  /** Issuer-reported raw token units (native decimals). */
  totalAssetsRaw: KrwqAmountSchema.optional(),
  custodianAddress: z.string().optional(),
  treasuryAddress: z.string().optional(),
});

// Unreviewed top-level keys stay on the payload as `unknown` so the adapter can
// surface a positive unrecognized leg instead of a stripping parser dropping it.
const KrwqCustodianPayloadSchema = z.looseObject({
  usdc: KrwqLegPayloadSchema.optional(),
  frxusd: KrwqLegPayloadSchema.optional(),
  treasury: KrwqLegPayloadSchema.optional(),
  totalKrwqMinted: KrwqAmountSchema.optional(),
  totalKrwqMintedRaw: KrwqAmountSchema.optional(),
  reserveRatio: KrwqAmountSchema.optional(),
  timestamp: z.string().optional(),
});

export type KrwqCustodianPayload = z.output<typeof KrwqCustodianPayloadSchema>;

interface KrwqLegConfig {
  key: KrwqLegKey;
  name: string;
  risk: ReserveSlice["risk"];
  coinId: string;
  chain: "ethereum" | "base";
  tokenAddress: string;
  decimals: number;
}

const KRWQ_LEGS: readonly KrwqLegConfig[] = [
  {
    key: "usdc",
    name: "USDC custodian reserves",
    risk: getCanonicalReserveAssetRisk("USDC") ?? "low",
    coinId: "usdc-circle",
    chain: "ethereum",
    tokenAddress: USDC_ETHEREUM,
    decimals: 6,
  },
  {
    key: "frxusd",
    name: "frxUSD custodian reserves",
    risk: getCanonicalReserveAssetRisk("FRXUSD") ?? "low",
    coinId: "frxusd-frax",
    chain: "ethereum",
    tokenAddress: FRXUSD_ETHEREUM,
    decimals: 18,
  },
  {
    // The Base treasury bucket holds USDC today while the issuer transitions
    // toward Korean Treasury Bonds; the slice documents that intent in its name.
    key: "treasury",
    name: "Treasury USDC (Korean Treasury Bond transition)",
    risk: getCanonicalReserveAssetRisk("USDC") ?? "low",
    coinId: "usdc-circle",
    chain: "base",
    tokenAddress: USDC_BASE,
    decimals: 6,
  },
];

export interface KrwqOnchainBalances {
  usdc: bigint | null;
  frxusd: bigint | null;
  treasury: bigint | null;
}

export interface KrwqCustodianBindings {
  usdc: boolean;
  frxusd: boolean;
}

/** Null when a custodian's fee, access flag or KRW price could not be read. */
export type KrwqCustodianTerms = Record<"usdc" | "frxusd", { feeBps: number; isPublic: boolean; krwUsd: number } | null> & {
  /** KRWQ on Ethereum outside the LayerZero escrow; the only KRWQ a custodian can burn. */
  ethereumKrwq: number | null;
};

export interface KrwqSupplyContribution {
  chain: string;
  tokenAddress: string;
  raw: bigint;
  decimals: number;
}

export interface KrwqSupplyAggregate {
  contributions: KrwqSupplyContribution[];
  omittedNonEvmChains: string[];
  omittedReadFailureChains: string[];
}

function parseStrictAmount(value: unknown, label: string): number {
  return parseFiniteNumber(value, {
    label: `${ADAPTER_KEY} ${label}`,
    allowGrouped: true,
  });
}

function parseRawAmount(value: unknown, label: string): bigint {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return BigInt(value);
  }
  const normalized = typeof value === "string" ? value.trim() : value;
  return parseDigitString(
    normalized,
    `${ADAPTER_KEY} ${label} is not an unsigned integer${typeof value === "string" ? " string" : ""}: ${String(value)}`,
  );
}

function holderAddressFor(payload: KrwqCustodianPayload, key: KrwqLegKey): string | null {
  const leg = payload[key];
  if (!leg || typeof leg !== "object") return null;
  return canonicalEvmAddress(key === "treasury" ? leg.treasuryAddress : leg.custodianAddress);
}

async function aggregateKrwqSupply(
  coin: ReserveAdapterCoin,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<KrwqSupplyAggregate> {
  const contracts = coin.contracts ?? [];
  const evmContracts = contracts.filter(
    (contract) => CHAIN_META[contract.chain]?.type === "evm",
  );
  const omittedNonEvmChains = contracts
    .filter((contract) => CHAIN_META[contract.chain]?.type !== "evm")
    .map((contract) => contract.chain);

  const reads = await mapWithConcurrency(evmContracts, 4, async (contract) => {
    if (!isFixedDecimalDeployment(contract)) return { contract, raw: null };
    const raw = await fetchErc20TotalSupply(
      { kind: "onchain-evm", chain: contract.chain, rpcMode: "public-rpc" },
      contract.address,
      signal,
      ctx,
    );
    return { contract, raw };
  });

  return {
    contributions: reads
      .filter((entry): entry is { contract: ContractDeployment & { decimals: number }; raw: bigint } => entry.raw != null && isFixedDecimalDeployment(entry.contract))
      .map((entry) => ({
        chain: entry.contract.chain,
        tokenAddress: entry.contract.address,
        raw: entry.raw,
        decimals: entry.contract.decimals,
      })),
    omittedNonEvmChains,
    omittedReadFailureChains: reads
      .filter((entry) => entry.raw == null)
      .map((entry) => entry.contract.chain),
  };
}

const KRWQ_PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  ...KRWQ_LEGS.map((leg) => leg.key), "totalKrwqMinted", "totalKrwqMintedRaw", "reserveRatio", "timestamp",
]);

/** An object leg with any asset amount that is not a confirmed zero. */
function isPossiblyPositiveLeg(leg: unknown): boolean {
  if (leg == null || typeof leg !== "object" || Array.isArray(leg)) return false;
  return (["totalAssets", "totalAssetsRaw", "usdValue", "usdValueRaw"] as const).some((field) => {
    const value = (leg as Record<string, unknown>)[field];
    if (value == null) return false;
    try {
      return parseStrictAmount(value as string | number, field) !== 0;
    } catch {
      return true;
    }
  });
}

export function adaptKrwqCustodian(
  payload: KrwqCustodianPayload,
  onchain: KrwqOnchainBalances,
  supply: KrwqSupplyAggregate,
  bindings?: KrwqCustodianBindings,
  terms?: KrwqCustodianTerms,
): AdapterResult {
  const sourceTimestamp = parseTimestampLikeToUnixSeconds(payload.timestamp);
  if (sourceTimestamp == null) {
    throw new Error(`${ADAPTER_KEY} payload has an unreadable timestamp`);
  }

  const warnings: LiveReserveWarning[] = [];
  if (KRWQ_LEGS.some((leg) => holderAddressFor(payload, leg.key) !== REVIEWED_HOLDERS[leg.key])
    || bindings?.usdc !== true || bindings?.frxusd !== true) {
    warnings.push(reserveDegradedWarning(
      "krwq-holder-unverified",
      "Reserve holder differs from the reviewed identity or live custodian token bindings could not be verified",
    ));
  }
  const sliceInputs: Array<{
    value: number;
    sourceKey: string;
    name: string;
    risk: ReserveSlice["risk"];
    coinId: string;
    depType: "collateral";
  }> = [];

  for (const leg of KRWQ_LEGS) {
    const legPayload = payload[leg.key];
    if (!legPayload || typeof legPayload !== "object") {
      throw new Error(`${ADAPTER_KEY} payload missing ${leg.key} leg`);
    }

    const reportedValue = parseStrictAmount(legPayload.totalAssets, `${leg.key} totalAssets`);
    if (reportedValue < 0) {
      throw new Error(`${ADAPTER_KEY} ${leg.key} totalAssets is negative`);
    }

    let rawApi: bigint | null = null;
    try {
      rawApi = parseRawAmount(legPayload.totalAssetsRaw, `${leg.key} totalAssetsRaw`);
    } catch {
      rawApi = null;
    }

    const balance = onchain[leg.key];
    const value = balance != null ? decimalNumberFromBigInt(balance, leg.decimals) : reportedValue;
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`${ADAPTER_KEY} ${leg.key} on-chain amount is invalid`);
    }
    if (balance == null) {
      warnings.push(reserveDegradedWarning(
        "krwq-onchain-read-failed",
        `${leg.name} could not be verified on-chain (balanceOf failed or reverted); using observed value $${value.toFixed(2)}`,
      ));
    } else if (rawApi == null) {
      warnings.push(reserveDegradedWarning(
        "krwq-onchain-unverifiable",
        `${leg.name} reported no verifiable raw amount; using observed value $${value.toFixed(2)}`,
      ));
    } else if (balance !== rawApi) {
      warnings.push(reserveDegradedWarning(
        "krwq-onchain-mismatch",
        `${leg.name} on-chain balance ${balance.toString()} differs from issuer-reported ${rawApi.toString()}; using observed value $${value.toFixed(2)}`,
      ));
    }

    if (value === 0) continue;
    sliceInputs.push({ sourceKey: `krwq-custodian:${leg.key}`, name: leg.name, value, risk: leg.risk, coinId: leg.coinId, depType: "collateral" });
  }

  if (sliceInputs.length === 0) {
    throw new Error(`${ADAPTER_KEY} payload contained no positive reserve amounts`);
  }

  const totalReserveUsd = sliceInputs.reduce((sum, slice) => sum + slice.value, 0);
  // An extra leg's asset and unit are unreviewed, so it cannot be valued into
  // the mix: its share of reserves is undeterminable, never an implicit zero.
  const unrecognizedLegs = Object.entries(payload as Record<string, unknown>)
    .filter(([key, leg]) => !KRWQ_PAYLOAD_KEYS.has(key) && isPossiblyPositiveLeg(leg))
    .map(([key]) => key);
  if (unrecognizedLegs.length > 0) {
    warnings.push(reserveDegradedWarning(
      "krwq-unrecognized-reserve-leg",
      `Custodian payload reports unreviewed reserve leg(s) ${unrecognizedLegs.sort().join(", ")}; unknown exposure cannot be measured`,
    ));
  }

  if (supply.omittedNonEvmChains.length > 0) {
    warnings.push(reserveInfoWarning(
      "krwq-supply-chain-omitted",
      `Supply aggregation omits non-EVM chains: ${supply.omittedNonEvmChains.join(", ")}`,
    ));
  }
  if (supply.omittedReadFailureChains.length > 0) {
    warnings.push(reserveInfoWarning(
      "krwq-supply-chain-omitted",
      `Supply aggregation omits chains whose totalSupply() read failed: ${supply.omittedReadFailureChains.join(", ")}`,
    ));
  }

  // Each custodian burns Ethereum KRWQ and pays its own token in the same
  // transaction. KRWQ on other chains is escrowed on Ethereum and has to be bridged
  // back first, so it cannot be redeemed at once. The Base treasury pays no one.
  const usdcTerms = terms?.usdc;
  const frxusdTerms = terms?.frxusd;
  let redemption = {};
  if (bindings?.usdc && bindings.frxusd && usdcTerms && frxusdTerms && terms.ethereumKrwq != null
    && onchain.usdc != null && onchain.frxusd != null) {
    const usdcUsd = decimalNumberFromBigInt(onchain.usdc, 6);
    const frxusdUsd = decimalNumberFromBigInt(onchain.frxusd, 18);
    const custodianUsd = usdcUsd + frxusdUsd;
    const feeBps = Math.max(usdcTerms.feeBps, frxusdTerms.feeBps);
    const ethereumKrwqUsd = terms.ethereumKrwq * Math.min(usdcTerms.krwUsd, frxusdTerms.krwUsd) * (1 - feeBps / 10_000);
    redemption = buildRedemptionSnapshotMetadata({
      capacityUsd: Math.min(custodianUsd, ethereumKrwqUsd),
      capacityKind: "live-direct",
      freshnessKind: "same-run-onchain",
      routeStatus: "open",
      routeStatusSource: "onchain",
      routeObserved: true,
      holderEligibility: usdcTerms.isPublic && frxusdTerms.isPublic ? "any-holder" : "whitelisted-primary",
      settlementDelaySec: 0,
      feeBps,
      outputAssetKeys: ["usdc-circle", "frxusd-frax"],
      ...(custodianUsd > 0 ? {
        basketWeights: [
          { assetId: "usdc-circle", weight: usdcUsd / custodianUsd },
          { assetId: "frxusd-frax", weight: frxusdUsd / custodianUsd },
        ],
      } : {}),
    });
  } else if (terms) {
    warnings.push(reserveInfoWarning(
      "krwq-redemption-terms-unread",
      "Custodian redemption terms or Ethereum KRWQ supply could not be read; redemption capacity is unavailable",
    ));
  }

  const grossSupplyTokens = supply.contributions.reduce(
    (total, contribution) => total + decimalNumberFromBigInt(contribution.raw, contribution.decimals),
    0,
  );

  return {
    ...(terms?.ethereumKrwq === 0 || (onchain.usdc === 0n && onchain.frxusd === 0n)
      ? { redemptionHoldBlocked: true } : {}),
    slices: slicesFromValues(sliceInputs),
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      ...verifiedFreshnessMetadata(sourceTimestamp),
      ...redemption,
      totalReserveUsd,
      // Every reviewed custodian leg is required above; an unreviewed extra
      // leg leaves the unknown share unavailable.
      ...(unrecognizedLegs.length === 0 ? { unknownExposurePct: 0 } : {}),
      // Gross cross-chain KRWQ is neither USD nor reconciled circulating
      // liabilities. Keep it diagnostic until FX and bridge exclusions agree.
      details: {
        timestamp: payload.timestamp,
        grossSupplyTokens,
        supplyUnit: "KRWQ",
        supplyScope: "gross-onchain-diagnostic",
        omittedSupplyChains: [...supply.omittedNonEvmChains, ...supply.omittedReadFailureChains],
        coverageRatioUnavailableReason: "KRW-denominated gross supply requires FX valuation and cross-chain liability reconciliation",
        holderIdentityReviewedAt: "2026-09-15",
      },
    },
  };
}

export const fetchKrwqCustodianReserves: AdapterFn = async (coin, config, signal, ctx) => {
  const rawPayload = await fetchJsonAdapterInput<unknown>(
    config,
    ADAPTER_KEY,
    signal,
    12_000,
    ctx,
  );
  const parsedPayload = KrwqCustodianPayloadSchema.safeParse(rawPayload);
  if (!parsedPayload.success) {
    const issue = parsedPayload.error.issues[0];
    const path = issue && issue.path.length > 0 ? `.${issue.path.join(".")}` : "";
    throw new Error(`${ADAPTER_KEY} payload failed schema validation${path}: ${issue?.message}`);
  }
  const payload = parsedPayload.data;

  let blocked = false;
  const onchain: KrwqOnchainBalances = { usdc: null, frxusd: null, treasury: null };
  const bindings: KrwqCustodianBindings = { usdc: false, frxusd: false };
  const terms: KrwqCustodianTerms = { usdc: null, frxusd: null, ethereumKrwq: null };

  // Both Ethereum legs read in a single Multicall3 aggregate (the frxUSD
  // balanceOf can revert, so each call is allowFailure=true and decoded
  // independently).
  const ethCalls: OnchainMulticall3Call[] = [
    { label: "krwq-supply", contract: KRWQ_ETHEREUM, data: TOTAL_SUPPLY_SELECTOR, allowFailure: true },
    { label: "krwq-escrow", contract: KRWQ_ETHEREUM, data: encodeBalanceOfCallData(KRWQ_OFT_ESCROW), allowFailure: true },
  ];
  for (const leg of KRWQ_LEGS) {
    if (leg.chain !== "ethereum") continue;
    const holder = REVIEWED_HOLDERS[leg.key];
    ethCalls.push({
      label: `${leg.key}-balance`,
      contract: leg.tokenAddress,
      data: encodeBalanceOfCallData(holder),
      allowFailure: true,
    });
    ethCalls.push(
      { label: `${leg.key}-krwq`, contract: holder, data: "0x1ee5e23a", allowFailure: true },
      { label: `${leg.key}-collateral`, contract: holder, data: "0x9de54cd3", allowFailure: true },
      { label: `${leg.key}-fee`, contract: holder, data: "0x965fa21e", allowFailure: true }, // redeemFee(), 1e18 = 100%
      { label: `${leg.key}-public`, contract: holder, data: "0xdc9a1535", allowFailure: true }, // isPublic()
      // getCustodianOraclePrice() reverts on a stale KRW price, as redeem() does.
      { label: `${leg.key}-price`, contract: holder, data: "0x8b2ebdaa", allowFailure: true },
    );
  }
  if (ethCalls.length > 0) {
    const results = await fetchOnchainMulticall3({ chain: "ethereum", calls: ethCalls, signal, ctx });
    if (results != null) {
      for (const leg of KRWQ_LEGS) {
        if (leg.key === "treasury") continue;
        onchain[leg.key] = uint256FromMulticallResult(results.find((result) => result.label === `${leg.key}-balance`));
        const krwq = results.find((result) => result.label === `${leg.key}-krwq`);
        const collateral = results.find((result) => result.label === `${leg.key}-collateral`);
        bindings[leg.key] = krwq?.success === true && collateral?.success === true
          && decodeStrictAddressWord(krwq.returnData) === KRWQ_ETHEREUM
          && decodeStrictAddressWord(collateral.returnData) === leg.tokenAddress;
        const read = (name: string) => results.find((result) => result.label === `${leg.key}-${name}`);
        const fee = uint256FromMulticallResult(read("fee"));
        const price = uint256FromMulticallResult(read("price"));
        const access = read("public");
        const isPublic = access?.success ? decodeStrictBoolWord(access.returnData) : null;
        blocked ||= price === 0n || (fee != null && fee >= 10n ** 18n);
        if (fee != null && fee <= 10n ** 18n && price != null && price > 0n && isPublic != null) {
          terms[leg.key] = { feeBps: Number(fee) / 1e14, isPublic, krwUsd: decimalNumberFromBigInt(price, 8) };
        }
      }
      const krwqSupply = uint256FromMulticallResult(results.find((result) => result.label === "krwq-supply"));
      const krwqEscrow = uint256FromMulticallResult(results.find((result) => result.label === "krwq-escrow"));
      if (krwqSupply != null && krwqEscrow != null && krwqEscrow <= krwqSupply) {
        terms.ethereumKrwq = decimalNumberFromBigInt(krwqSupply - krwqEscrow, 18);
      }
    }
  }

  // Base treasury USDC is a second chain, read via the standard balance helper.
  const treasuryHolder = REVIEWED_HOLDERS.treasury;
  if (treasuryHolder != null) {
    onchain.treasury = await fetchErc20Balance(
      { kind: "onchain-evm", chain: "base", rpcMode: "public-rpc" },
      USDC_BASE,
      treasuryHolder,
      signal,
      ctx,
    );
  }

  const supply = await aggregateKrwqSupply(coin, signal, ctx);

  const result = adaptKrwqCustodian(payload, onchain, supply, bindings, terms);
  if (blocked) result.redemptionHoldBlocked = true;
  return result;
};
