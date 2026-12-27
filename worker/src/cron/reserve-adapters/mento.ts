import { z } from "zod";
import { decodeAbiParameters, encodeFunctionData, parseAbi, parseAbiParameters } from "viem/utils";
import type { ReserveSlice } from "@shared/types/reserves";
import type { LiveReserveWarning, LiveReservesConfig } from "@shared/types/live-reserves";
import { parseLiveReserveAdapterParams } from "@shared/lib/live-reserve-adapters";
import { CANONICAL_ETH_RESERVE_RISK, getCanonicalReserveAssetRisk } from "@shared/lib/reserve-asset-risk";
import type { AdapterFn, AdapterContext, AdapterResult } from "./types";
import { toErrorMessage } from "@shared/lib/error-utils";
import { isRecord } from "@shared/lib/type-guards";
import { canonicalEvmAddress } from "@shared/lib/evm-address";
import {
  calculateRawPercentageSumDeviation,
  decimalNumberFromBigInt,
  fetchOnchainMulticall3,
  verifiedFreshnessMetadata,
  fetchJsonWithRetry,
  fetchTextWithRetry,
  parseTimestampLikeToUnixSeconds,
  reserveDegradedWarning,
  reserveInfoWarning,
  sameRunRenderClockFreshnessMetadata,
  normalizeSlices,
  slicesFromValues,
  unverifiedFreshnessMetadata,
} from "./helpers";
import { fetchWithBrowserFallback, getCachedRequest } from "./request";
import { requireJsonInput } from "./input-guards";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { extractEscapedJsonValueAfterKey } from "./html";
import { fetchMentoRedemptionMetadata, MentoFxMarketClosedError, MentoRedemptionBlockedError } from "./mento-redemption";
import { pinnedBlockPlan } from "../../lib/reserve-observation/evm-observation-plan";
import { decodeStrictAddressWord, decodeUint256Word } from "../../lib/evm-abi-codec";
import { parseDecimalNumber } from "./strict-amount";
import { encodeBalanceOfCallData } from "../../lib/evm-selectors";
import { rethrowIfAborted } from "../../lib/abort";

type MentoCdpStablecoin = "GBPm" | "JPYm" | "CHFm";

interface MentoReserveEntry {
  symbol: string;
  percent: number;
  chain?: string;
  address?: unknown;
  walletEvidence?: { balance: number; wallets: string[] };
}

interface MentoCdpTroveEntry {
  stablecoin: MentoCdpStablecoin;
  collateralToken: string;
  collateralUsd: number;
  debtUsd: number;
  ratio?: number;
}

interface MentoReserveApiAsset {
  symbol?: unknown;
  percentage?: unknown;
  chain?: unknown;
  address?: unknown;
  balance?: unknown;
  sources?: unknown;
}

interface MentoCdpTroveApiEntry {
  stablecoin?: unknown;
  collateral_token?: unknown;
  collateral_amount?: unknown;
  debt_amount?: unknown;
  collateral_usd?: unknown;
  debt_usd?: unknown;
  ratio?: unknown;
  status?: unknown;
}

// The schema pins the envelope only: row fields stay `unknown` so the existing
// use-site checks can skip an unusable row without discarding its usable neighbours.
const MentoReserveApiResponseSchema = z.object({
  collateral: z.object({ assets: z.array(z.record(z.string(), z.unknown())).optional() }).optional(),
  cdp_troves: z.object({ troves: z.array(z.record(z.string(), z.unknown())).optional() }).optional(),
});

type MentoReserveApiResponse = z.output<typeof MentoReserveApiResponseSchema>;

// The Mento dashboard ships its reserve payload as a React Query cache entry
// embedded in the Next.js Flight payload. The reserve-scoped timestamp appears
// near the historical `troves` array or the current `cdp_backings` array and the
// `dataUpdateCount` cache marker. Anchoring on those neighbours rules out the
// many unrelated `"timestamp":"..."` occurrences in the bundle.
const MENTO_DASHBOARD_PAYLOAD_KEYS = ["cdp_backings", "troves"] as const;
const MENTO_DASHBOARD_MAX_ESCAPE_DEPTH = 5;
const MENTO_DASHBOARD_PAYLOAD_WINDOW_CHARS = 64_000;
const MENTO_DASHBOARD_TIMESTAMP_IN_WINDOW_PATTERN =
  /\\{1,5}"timestamp\\{1,5}"\s*:\s*\\{1,5}"([^"\\]+)\\{1,5}"/;
const MENTO_DASHBOARD_DATA_UPDATE_COUNT_IN_WINDOW_PATTERN = /\\{1,5}"dataUpdateCount\\{1,5}"/;
const MENTO_DASHBOARD_DATA_UPDATED_AT_IN_WINDOW_PATTERN = /\\{1,5}"dataUpdatedAt\\{1,5}"\s*:\s*(\d{13,})/;

function hasEscapedQuoteAt(value: string, index: number): boolean {
  let slashCount = 0;
  while (
    slashCount < MENTO_DASHBOARD_MAX_ESCAPE_DEPTH &&
    value[index + slashCount] === "\\"
  ) {
    slashCount += 1;
  }

  return slashCount > 0 && value[index + slashCount] === "\"";
}

function findDashboardPayloadKeyIndex(html: string, key: string): number | null {
  let keyIndex = html.indexOf(key);
  while (keyIndex >= 0) {
    if (hasEscapedQuoteAt(html, keyIndex + key.length)) {
      return keyIndex;
    }
    keyIndex = html.indexOf(key, keyIndex + key.length);
  }

  return null;
}

function extractMentoDashboardPayloadWindow(html: string): string | null {
  for (const key of MENTO_DASHBOARD_PAYLOAD_KEYS) {
    const keyIndex = findDashboardPayloadKeyIndex(html, key);
    if (keyIndex != null) {
      return html.slice(
        keyIndex,
        Math.min(html.length, keyIndex + MENTO_DASHBOARD_PAYLOAD_WINDOW_CHARS),
      );
    }
  }

  return null;
}

interface TokenConfig {
  key: string;
  name: string;
  risk: ReserveSlice["risk"];
  coinId?: string;
  stableLike?: boolean;
  intermediary?: ReserveSlice["intermediary"];
}

const TOKEN_CONFIG: Record<string, TokenConfig> = {
  sUSDS: {
    key: "sUSDS",
    name: "sUSDS (Sky savings USDS)",
    risk: "low",
    coinId: "susds-sky",
    stableLike: true,
  },
  EURC: {
    key: "EURC",
    name: "EURC (Circle euro stablecoin)",
    risk: "low",
    coinId: "eurc-circle",
    stableLike: true,
  },
  EUROP: {
    key: "EUROP",
    name: "EUROP (Schuman euro stablecoin)",
    risk: "low",
    coinId: "europ-schuman",
    stableLike: true,
  },
  axlEUROC: {
    key: "axlEUROC",
    name: "axlEUROC (Axelar EURC)",
    risk: "low",
    coinId: "eurc-circle",
    stableLike: true,
    intermediary: { kind: "bridge", label: "axlEUROC (Axelar)", chain: "celo", contract: "0x061cc5a2C863E0C1Cb404006D559dB18A34C762d", verified: true, sourceUrl: "https://github.com/mento-protocol/mento-analytics-api/blob/main/src/api/reserve/config/assets.config.ts" },
  },
  CELO: { key: "CELO", name: "CELO", risk: getCanonicalReserveAssetRisk("CELO") ?? "high" },
  USDGLO: {
    key: "USDGLO",
    name: "USDGLO (Glo Dollar)",
    risk: "low",
    coinId: "usdglo-glo",
    stableLike: true,
  },
  stETH: {
    key: "stETH",
    name: "stETH (Lido staked ETH)",
    risk: getCanonicalReserveAssetRisk("stETH") ?? "low",
  },
  USDT: {
    key: "USDT",
    name: "USDT",
    risk: "low",
    coinId: "usdt-tether",
    stableLike: true,
  },
  USDT0: {
    key: "USDT0",
    name: "USDT0 (Monad)",
    risk: "low",
    coinId: "usdt-tether",
    stableLike: true,
    intermediary: { kind: "bridge", label: "USDT0", chain: "monad", contract: "0xe7cd86e13ac4309349f30b3435a9d337750fc82d", verified: true, sourceUrl: "https://github.com/mento-protocol/mento-analytics-api/blob/main/src/api/reserve/config/assets.config.ts" },
  },
  USDC: {
    key: "USDC",
    name: "USDC",
    risk: "low",
    coinId: "usdc-circle",
    stableLike: true,
  },
  axlUSDC: {
    key: "axlUSDC",
    name: "axlUSDC (Axelar USDC)",
    risk: "low",
    coinId: "usdc-circle",
    stableLike: true,
    intermediary: { kind: "bridge", label: "axlUSDC (Axelar)", chain: "celo", contract: "0xEB466342C4d449BC9f53A865D5Cb90586f405215", verified: true, sourceUrl: "https://github.com/mento-protocol/mento-analytics-api/blob/main/src/api/reserve/config/assets.config.ts" },
  },
  AUSD: {
    key: "AUSD",
    name: "AUSD (Agora Dollar)",
    risk: getCanonicalReserveAssetRisk("AUSD") ?? "low",
    coinId: "ausd-agora",
    stableLike: true,
  },
  ETH: { key: "ETH", name: "ETH", risk: CANONICAL_ETH_RESERVE_RISK },
  WETH: { key: "ETH", name: "ETH", risk: CANONICAL_ETH_RESERVE_RISK },
  WBTC: {
    key: "WBTC",
    name: "WBTC",
    risk: getCanonicalReserveAssetRisk("WBTC") ?? "medium",
  },
  USDm: {
    key: "USDm",
    name: "USDm (Mento Dollar)",
    risk: "low",
    coinId: "cusd-celo",
    stableLike: true,
  },
};

const SFRXUSD_REPRESENTATIONS = {
  celo: {
    key: "sfrxUSD",
    name: "sfrxUSD (Staked Frax USD, Celo OFT)",
    risk: "medium",
    coinId: "sfrxusd-frax",
    stableLike: true,
    address: "0x00000000fD8C4B8A413A06821456801295921a71",
    intermediary: { kind: "bridge", label: "sfrxUSD (LayerZero OFT)", chain: "celo", contract: "0x00000000fD8C4B8A413A06821456801295921a71", verified: true, sourceUrl: "https://github.com/mento-protocol/mento-analytics-api/blob/main/src/api/reserve/config/assets.config.ts" },
  },
  ethereum: {
    key: "sfrxUSD-ethereum",
    name: "sfrxUSD (Staked Frax USD, Ethereum)",
    risk: "medium",
    coinId: "sfrxusd-frax",
    stableLike: true,
    address: "0xcf62F905562626CfcDD2261162a51fd02Fc9c5b6",
  },
} satisfies Record<string, TokenConfig & { address: string }>;

const CDP_COLLATERAL_CONFIG: Record<string, TokenConfig & { depType: ReserveSlice["depType"] }> = {
  USDm: {
    key: "USDm",
    name: "USDm (Mento Dollar) CDP collateral",
    risk: "low",
    coinId: "cusd-celo",
    stableLike: true,
    depType: "collateral",
  },
};

function getCollateralAssets(payload: unknown): MentoReserveApiAsset[] {
  if (!payload || typeof payload !== "object") {
    throw new Error("mento: layout-changed: response was not an object");
  }

  const response = payload as MentoReserveApiResponse;
  const assets = response.collateral?.assets;
  if (!Array.isArray(assets)) {
    throw new Error("mento: layout-changed: missing collateral.assets");
  }

  return assets;
}

function parseMentoWalletEvidence(asset: MentoReserveApiAsset): MentoReserveEntry["walletEvidence"] {
  const balance = parseDecimalNumber(asset.balance);
  if (balance == null || balance <= 0 || !Array.isArray(asset.sources)) return undefined;

  const sources: unknown[] = asset.sources;
  const wallets = new Set<string>();
  for (const source of sources) {
    if (!isRecord(source) || source.type !== "wallet") continue;
    const wallet = canonicalEvmAddress(source.identifier, { allowZero: false });
    if (!wallet) return undefined;
    wallets.add(wallet);
  }
  return wallets.size > 0 ? { balance, wallets: [...wallets] } : undefined;
}

export function parseMentoReserveComposition(payload: unknown): MentoReserveEntry[] {
  const assets = getCollateralAssets(payload);
  const entries = assets.flatMap((asset) => {
    if (typeof asset?.symbol !== "string" || typeof asset.percentage !== "number") return [];
    const walletEvidence = asset.symbol === "sfrxUSD" && asset.chain === "ethereum" && !("address" in asset)
      ? parseMentoWalletEvidence(asset)
      : undefined;
    return [{
      symbol: asset.symbol,
      percent: asset.percentage,
      ...(typeof asset.chain === "string" ? { chain: asset.chain } : {}),
      ...("address" in asset ? { address: asset.address } : {}),
      ...(walletEvidence ? { walletEvidence } : {}),
    }];
  });

  if (entries.length === 0) {
    throw new Error("mento: layout-changed: collateral.assets contained no usable entries");
  }

  return entries;
}

function getCdpTroves(payload: unknown): MentoCdpTroveApiEntry[] {
  if (!payload || typeof payload !== "object") {
    throw new Error("mento: layout-changed: response was not an object");
  }

  const response = payload as MentoReserveApiResponse;
  const troves = response.cdp_troves?.troves;
  if (!Array.isArray(troves)) {
    throw new Error("mento: layout-changed: missing cdp_troves.troves");
  }

  return troves;
}

function parseFiniteUsd(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }

  return value;
}

function isActiveCdpTrove(trove: MentoCdpTroveApiEntry, cdpStablecoin: MentoCdpStablecoin): boolean {
  if (trove?.stablecoin !== cdpStablecoin) return false;
  if (typeof trove.status !== "string" || !trove.status.trim()) {
    throw new Error(`mento: invalid ${cdpStablecoin} CDP status`);
  }
  return trove.status === "active";
}

export function parseMentoCdpComposition(payload: unknown, cdpStablecoin: MentoCdpStablecoin): MentoCdpTroveEntry[] {
  const troves = getCdpTroves(payload);
  const entries = troves.flatMap((trove) => {
    if (!isActiveCdpTrove(trove, cdpStablecoin)) return [];
    if (typeof trove.collateral_token !== "string" || !trove.collateral_token.trim()) {
      throw new Error(`mento: invalid active ${cdpStablecoin} CDP collateral token`);
    }

    const collateralUsd = parseFiniteUsd(trove.collateral_usd);
    const debtUsd = parseFiniteUsd(trove.debt_usd);
    if (collateralUsd == null || collateralUsd <= 0 || debtUsd == null) {
      throw new Error(`mento: invalid active ${cdpStablecoin} CDP amounts`);
    }

    return [{
      stablecoin: cdpStablecoin,
      collateralToken: trove.collateral_token,
      collateralUsd,
      debtUsd,
      ...(typeof trove.ratio === "number" && Number.isFinite(trove.ratio) ? { ratio: trove.ratio } : {}),
    }];
  });

  if (entries.length === 0) {
    throw new Error(`mento: layout-changed: cdp_troves.troves contained no active ${cdpStablecoin} entries`);
  }

  return entries;
}

export function extractMentoDashboardTimestamp(html: string): number | null {
  const payloadWindow = extractMentoDashboardPayloadWindow(html);
  if (!payloadWindow) return null;

  const timestamp = payloadWindow.match(MENTO_DASHBOARD_TIMESTAMP_IN_WINDOW_PATTERN)?.[1];
  const parsedTimestamp = parseTimestampLikeToUnixSeconds(timestamp);
  if (parsedTimestamp != null && MENTO_DASHBOARD_DATA_UPDATE_COUNT_IN_WINDOW_PATTERN.test(payloadWindow)) {
    return parsedTimestamp;
  }

  const dataUpdatedAt = payloadWindow.match(MENTO_DASHBOARD_DATA_UPDATED_AT_IN_WINDOW_PATTERN)?.[1];
  return parseTimestampLikeToUnixSeconds(dataUpdatedAt);
}

const MENTO_DASHBOARD_CDP_BACKINGS_KEY = "cdp_backings";

export interface MentoCdpBackingTotals {
  collateralUsd: number;
  debtUsd: number;
}

/**
 * Parses the dashboard's escaped `cdp_backings` array from the Next.js Flight
 * payload into per-stablecoin collateral/debt totals. Returns null when the
 * dashboard payload does not carry the array or it cannot be decoded.
 */
function parseMentoDashboardCdpBackings(html: string, cdpStablecoin?: MentoCdpStablecoin): Map<string, MentoCdpBackingTotals> | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(
      extractEscapedJsonValueAfterKey(html, MENTO_DASHBOARD_CDP_BACKINGS_KEY, "mento"),
    );
  } catch {
    return null;
  }
  if (!Array.isArray(decoded)) return null;

  const totals = new Map<string, MentoCdpBackingTotals>();
  for (const entry of decoded) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.stablecoin !== "string") continue;
    if (record.stablecoin !== cdpStablecoin) continue;
    const collateralUsd = parseFiniteUsd(record.collateral_usd);
    const debtUsd = parseFiniteUsd(record.debt_usd);
    if (collateralUsd == null || debtUsd == null) {
      throw new Error(`mento: invalid ${cdpStablecoin} dashboard CDP backing amounts`);
    }
    const existing = totals.get(record.stablecoin);
    if (existing) {
      existing.collateralUsd += collateralUsd;
      existing.debtUsd += debtUsd;
    } else {
      totals.set(record.stablecoin, { collateralUsd, debtUsd });
    }
  }
  return totals.size > 0 ? totals : null;
}

const MENTO_DASHBOARD_COHERENCE_MAX_DIVERGENCE = 0.01;

function mentoCdpDivergence(api: number, dashboard: number): number {
  const denominator = Math.max(Math.abs(api), Math.abs(dashboard));
  return denominator === 0 ? 0 : Math.abs(api - dashboard) / denominator;
}

/**
 * Dashboard-vs-API coherence gate for CDP coins: the dashboard's
 * per-stablecoin `cdp_backings` totals and the analytics API's summed
 * `cdp_troves` totals must agree within 1%. Returns both divergence
 * percentages when they diverge — the two sources then disagree materially,
 * so policy E4 publishes the analytics-API composition degraded — or null
 * when they agree.
 */
function mentoCdpCoherenceDivergence(
  dashboard: MentoCdpBackingTotals,
  apiCollateralUsd: number,
  apiDebtUsd: number,
): { collateralPct: number; debtPct: number } | null {
  const collateralPct = mentoCdpDivergence(apiCollateralUsd, dashboard.collateralUsd) * 100;
  const debtPct = mentoCdpDivergence(apiDebtUsd, dashboard.debtUsd) * 100;
  if (
    collateralPct <= MENTO_DASHBOARD_COHERENCE_MAX_DIVERGENCE * 100
    && debtPct <= MENTO_DASHBOARD_COHERENCE_MAX_DIVERGENCE * 100
  ) {
    return null;
  }
  return { collateralPct, debtPct };
}

export function adaptMentoReserveComposition(
  payload: unknown,
  sourceTimestamp: number | null = null,
  options?: { corroboratedEthereumSfrxUsdRows: ReadonlySet<number> },
): AdapterResult {
  const entries = parseMentoReserveComposition(payload);
  const warnings: LiveReserveWarning[] = [];

  if (entries.length < 3) {
    warnings.push(reserveInfoWarning(
      "mento-low-entry-count",
      `Mento reserve composition has only ${entries.length} entries (expected >= 3)`,
    ));
  }

  const grouped = new Map<string, {
    name: string;
    risk: ReserveSlice["risk"];
    coinId?: string;
    intermediary?: ReserveSlice["intermediary"];
    pct: number;
    stableLike: boolean;
  }>();

  let stablePct = 0;
  for (const [index, entry] of entries.entries()) {
    const representation: (TokenConfig & { address: string }) | undefined =
      entry.symbol === "sfrxUSD" && (entry.chain === "celo" || entry.chain === "ethereum")
        ? SFRXUSD_REPRESENTATIONS[entry.chain]
        : undefined;
    const reviewed = representation ?? TOKEN_CONFIG[entry.symbol];
    const expectedAddress = representation?.address ?? reviewed?.intermediary?.contract;
    const addressMatches = !expectedAddress || ("address" in entry
      ? typeof entry.address === "string" && entry.address.toLowerCase() === expectedAddress.toLowerCase()
      : entry.symbol !== "sfrxUSD" || entry.chain !== "ethereum" || options?.corroboratedEthereumSfrxUsdRows.has(index));
    const config = addressMatches && (!reviewed?.intermediary || entry.chain === reviewed.intermediary.chain)
      ? reviewed
      : undefined;
    if ((entry.symbol === "sfrxUSD" || reviewed?.intermediary) && !config) {
      warnings.push(reserveInfoWarning("unverified-mento-representation", `Unverified ${entry.symbol} representation on ${entry.chain}; canonical linkage withheld.`));
    }
    if (!config) {
      warnings.push(reserveDegradedWarning("unknown-asset", `Unmapped Mento reserve symbol: ${entry.symbol}`));
      const key = `unverified-${entry.symbol}-${entry.chain ?? "unknown"}`.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
      const existing = grouped.get(key);
      if (existing) {
        existing.pct += entry.percent;
      } else {
        grouped.set(key, {
          name: entry.symbol,
          risk: "medium",
          pct: entry.percent,
          stableLike: false,
        });
      }
      continue;
    }

    const existing = grouped.get(config.key);
    if (existing) {
      existing.pct += entry.percent;
    } else {
      grouped.set(config.key, {
        name: config.name,
        risk: config.risk,
        coinId: config.coinId,
        intermediary: config.intermediary,
        pct: entry.percent,
        stableLike: config.stableLike ?? false,
      });
    }

    if (config.stableLike) {
      stablePct += entry.percent;
    }
  }

  const totalPct = entries.reduce((sum, entry) => sum + entry.percent, 0);
  if (Math.abs(totalPct - 100) > 1.5) {
    throw new Error(`Mento reserve composition sum to ${totalPct.toFixed(1)}% (expected 100% ± 1.5%)`);
  }
  const slices = normalizeSlices(
    Array.from(grouped.entries(), ([key, group]) => ({
      sourceKey: `mento:reserve:${key.toLowerCase()}`,
      name: group.name,
      pct: group.pct,
      risk: group.risk,
      ...(group.coinId ? { coinId: group.coinId, depType: "collateral" as const } : {}),
      ...(group.intermediary ? { intermediary: group.intermediary } : {}),
    })),
    null,
  );

  return {
    slices,
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      diag: { rawSumDeviation: calculateRawPercentageSumDeviation(entries.map((entry) => entry.percent)) },
      entryCount: entries.length,
      totalPct,
      ...(sourceTimestamp != null
        ? sameRunRenderClockFreshnessMetadata(sourceTimestamp)
        : unverifiedFreshnessMetadata(
            "mento-analytics-api",
            "Mento analytics API exposes reserve composition but not a trustworthy payload update timestamp",
          )),
      stableReservePct: stablePct,
      representations: entries.map((entry) => ({ symbol: entry.symbol, chain: entry.chain ?? null, pct: entry.percent })),
    },
  };
}

export function adaptMentoCdpComposition(
  payload: unknown,
  cdpStablecoin: MentoCdpStablecoin,
  sourceTimestamp: number | null = null,
): AdapterResult {
  const entries = parseMentoCdpComposition(payload, cdpStablecoin);
  const warnings: LiveReserveWarning[] = [];

  const grouped = new Map<string, {
    name: string;
    risk: ReserveSlice["risk"];
    coinId?: string;
    depType?: ReserveSlice["depType"];
    value: number;
  }>();

  for (const entry of entries) {
    const config = CDP_COLLATERAL_CONFIG[entry.collateralToken];
    if (!config) {
      warnings.push(reserveDegradedWarning(
        "unknown-cdp-collateral",
        `Unmapped Mento CDP collateral token for ${cdpStablecoin}: ${entry.collateralToken}`,
      ));
    }

    const key = config?.key ?? entry.collateralToken;
    const existing = grouped.get(key);
    if (existing) {
      existing.value += entry.collateralUsd;
    } else {
      grouped.set(key, {
        name: config?.name ?? entry.collateralToken,
        risk: config?.risk ?? "medium",
        ...(config?.coinId ? { coinId: config.coinId } : {}),
        ...(config?.depType ? { depType: config.depType } : {}),
        value: entry.collateralUsd,
      });
    }
  }

  const totalCollateralUsd = entries.reduce((sum, entry) => sum + entry.collateralUsd, 0);
  const debtBearingCollateralUsd = entries.reduce((sum, entry) => sum + (entry.debtUsd > 0 ? entry.collateralUsd : 0), 0);
  const zeroDebtCollateralUsd = totalCollateralUsd - debtBearingCollateralUsd;
  const zeroDebtTroveCount = entries.filter((entry) => entry.debtUsd === 0).length;
  const totalDebtUsd = entries.reduce((sum, entry) => sum + entry.debtUsd, 0);
  const collateralizationRatio = totalDebtUsd > 0 ? debtBearingCollateralUsd / totalDebtUsd : undefined;
  if (zeroDebtTroveCount > 0) {
    warnings.push(reserveInfoWarning(
      "mento-cdp-zero-debt-troves-excluded",
      `Mento ${cdpStablecoin} CDP excluded ${zeroDebtTroveCount} zero-debt trove(s) ($${zeroDebtCollateralUsd.toFixed(2)}) from collateralization ratio`,
    ));
  }

  const freshness = sourceTimestamp != null
    ? sameRunRenderClockFreshnessMetadata(sourceTimestamp)
    : unverifiedFreshnessMetadata(
        "mento-analytics-api",
        "Mento analytics API exposes CDP collateral and debt but not a trustworthy payload update timestamp",
      );

  return {
    slices: slicesFromValues(
      Array.from(grouped.entries(), ([key, group]) => ({
        sourceKey: `mento:cdp:${key.toLowerCase()}`,
        name: group.name,
        value: group.value,
        risk: group.risk,
        ...(group.coinId ? { coinId: group.coinId } : {}),
        ...(group.depType ? { depType: group.depType } : {}),
      })),
      null,
    ),
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      cdpStablecoin,
      cdpActiveTroves: entries.length,
      totalCollateralUsd: zeroDebtTroveCount > 0 ? debtBearingCollateralUsd : totalCollateralUsd,
      totalDebtUsd,
      ...(collateralizationRatio != null ? { collateralizationRatio } : {}),
      ...freshness,
      ...(zeroDebtTroveCount > 0
        ? {
            details: {
              ...(freshness.details ?? {}),
              poolTotalCollateralUsd: totalCollateralUsd,
              debtBearingCollateralUsd,
              zeroDebtCollateralUsd,
              zeroDebtTroveCount,
            },
          }
        : {}),
    },
  };
}

const MENTO_CDP_MAX_TROVES = 256;
const MENTO_CDP_COLLATERAL_RECONCILIATION_TOLERANCE = 0.001;
const MENTO_TROVE_MANAGER_ABI = parseAbi([
  "function activePool() view returns (address)",
  "function getTroveIdsCount() view returns (uint256)",
  "function getTroveFromTroveIdsArray(uint256) view returns (uint256)",
  "function getLatestTroveData(uint256) view returns (uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256)",
]);
const MENTO_LATEST_TROVE_DATA_PARAMS = parseAbiParameters(
  "uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256",
);

// GBPm treasury troves are only a subset of its borrower positions. Observe
// the complete ActivePool + DefaultPool accounting and enumerate TroveManager
// positions at one block so zero-debt zombie troves never inflate the ratio.
async function fetchMentoCdpSystem(
  payload: MentoReserveApiResponse,
  system: { activePoolAddress: string; defaultPoolAddress: string; collateralTokenAddress: string; troveManagerAddress: string },
  sourceTimestamp: number | null,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<AdapterResult> {
  if (sourceTimestamp == null) throw new Error("mento: missing CDP FX source timestamp");
  if (system.collateralTokenAddress.toLowerCase() !== "0x765de816845861e75a25fca122bb6898b8b1282a") {
    throw new Error("mento: unsupported CDP collateral token");
  }
  if (system.activePoolAddress.toLowerCase() === system.defaultPoolAddress.toLowerCase()) {
    throw new Error("mento: duplicate CDP pool addresses");
  }
  // These amounts are used only to recover the source's GBP/USD conversion,
  // never as the whole-system collateral or liability denominator.
  const troves = getCdpTroves(payload).filter((trove) => isActiveCdpTrove(trove, "GBPm"));
  const fxRates: number[] = [];
  for (const trove of troves) {
    const debtNative = typeof trove.debt_amount === "string" && trove.debt_amount.trim() !== ""
      ? Number(trove.debt_amount) : trove.debt_amount;
    const collateralNative = typeof trove.collateral_amount === "string" && trove.collateral_amount.trim() !== ""
      ? Number(trove.collateral_amount) : trove.collateral_amount;
    if (trove.collateral_token !== "USDm" || parseFiniteUsd(collateralNative) == null
      || typeof collateralNative !== "number" || collateralNative <= 0
      || parseFiniteUsd(trove.collateral_usd) == null
      || mentoCdpDivergence(collateralNative, trove.collateral_usd as number) > 0.000001
      || parseFiniteUsd(debtNative) == null || typeof debtNative !== "number"
      || parseFiniteUsd(trove.debt_usd) == null) {
      throw new Error("mento: invalid CDP USDm valuation or GBP/USD conversion");
    }
    if (debtNative === 0 && trove.debt_usd === 0) continue;
    if (debtNative <= 0 || (trove.debt_usd as number) <= 0) {
      throw new Error("mento: invalid CDP USDm valuation or GBP/USD conversion");
    }
    fxRates.push((trove.debt_usd as number) / debtNative);
  }
  const debtFxUsd = fxRates[0];
  if (!debtFxUsd || !Number.isFinite(debtFxUsd)
    || fxRates.some((rate) => !Number.isFinite(rate) || mentoCdpDivergence(rate, debtFxUsd) > 0.000001)) {
    throw new Error("mento: inconsistent or missing CDP GBP/USD conversion");
  }
  const plan = await pinnedBlockPlan({ chain: "celo", signal, ctx, requireHash: true });
  const pools = [system.activePoolAddress, system.defaultPoolAddress];
  const calls = [
    ...pools.flatMap((contract, index) => [
      { label: `${index}:collateral`, contract, data: "0x0367b302" }, // getCollBalance()
      { label: `${index}:debt`, contract, data: "0x45507998" }, // getBoldDebt()
      { label: `${index}:token`, contract, data: "0x31b8c946" }, // collToken()
    ]),
    {
      label: "tm:activePool",
      contract: system.troveManagerAddress,
      data: encodeFunctionData({ abi: MENTO_TROVE_MANAGER_ABI, functionName: "activePool" }),
    },
    {
      label: "tm:troveCount",
      contract: system.troveManagerAddress,
      data: encodeFunctionData({ abi: MENTO_TROVE_MANAGER_ABI, functionName: "getTroveIdsCount" }),
    },
  ];
  const rows = await fetchOnchainMulticall3({
    chain: "celo", signal, ctx: plan.ctx, calls, stateBlockHash: plan.observedBlock.blockHash,
  });
  const byLabel = new Map(rows?.filter((row) => row.success).map((row) => [row.label, row.returnData]));
  let collateralRaw = 0n;
  let debtRaw = 0n;
  for (const index of pools.keys()) {
    const token = decodeStrictAddressWord(byLabel.get(`${index}:token`));
    const collateral = decodeUint256Word(byLabel.get(`${index}:collateral`));
    const debt = decodeUint256Word(byLabel.get(`${index}:debt`));
    if (token !== system.collateralTokenAddress.toLowerCase() || collateral == null || debt == null) {
      throw new Error(`mento: incomplete CDP pool ${index} accounting or collateral identity mismatch`);
    }
    collateralRaw += collateral;
    debtRaw += debt;
  }
  const tmActivePool = decodeStrictAddressWord(byLabel.get("tm:activePool"));
  const troveCountRaw = decodeUint256Word(byLabel.get("tm:troveCount"));
  if (
    tmActivePool !== system.activePoolAddress.toLowerCase()
    || troveCountRaw == null
    || troveCountRaw <= 0n
    || troveCountRaw > BigInt(MENTO_CDP_MAX_TROVES)
  ) {
    throw new Error("mento: incomplete CDP TroveManager accounting or identity mismatch");
  }
  const troveCount = Number(troveCountRaw);
  const idRows = await fetchOnchainMulticall3({
    chain: "celo",
    signal,
    ctx: plan.ctx,
    stateBlockHash: plan.observedBlock.blockHash,
    calls: Array.from({ length: troveCount }, (_, index) => ({
      label: `id:${index}`,
      contract: system.troveManagerAddress,
      data: encodeFunctionData({
        abi: MENTO_TROVE_MANAGER_ABI,
        functionName: "getTroveFromTroveIdsArray",
        args: [BigInt(index)],
      }),
    })),
  });
  const idByLabel = new Map(idRows?.filter((row) => row.success).map((row) => [row.label, row.returnData]));
  const troveIds: bigint[] = [];
  const seenTroveIds = new Set<string>();
  for (let index = 0; index < troveCount; index += 1) {
    const troveId = decodeUint256Word(idByLabel.get(`id:${index}`));
    if (troveId == null || seenTroveIds.has(troveId.toString())) {
      throw new Error("mento: incomplete or duplicate CDP trove enumeration");
    }
    seenTroveIds.add(troveId.toString());
    troveIds.push(troveId);
  }
  const dataRows = await fetchOnchainMulticall3({
    chain: "celo",
    signal,
    ctx: plan.ctx,
    stateBlockHash: plan.observedBlock.blockHash,
    calls: troveIds.map((troveId, index) => ({
      label: `data:${index}`,
      contract: system.troveManagerAddress,
      data: encodeFunctionData({
        abi: MENTO_TROVE_MANAGER_ABI,
        functionName: "getLatestTroveData",
        args: [troveId],
      }),
    })),
  });
  const dataByLabel = new Map(dataRows?.filter((row) => row.success).map((row) => [row.label, row.returnData]));
  let debtBearingCollateralRaw = 0n;
  let zeroDebtCollateralRaw = 0n;
  let debtBearingTroveCount = 0;
  let zeroDebtTroveCount = 0;
  for (let index = 0; index < troveIds.length; index += 1) {
    const encoded = dataByLabel.get(`data:${index}`);
    if (!encoded) {
      throw new Error("mento: incomplete CDP trove data read");
    }
    let entireDebt: bigint;
    let entireCollateral: bigint;
    try {
      [entireDebt, entireCollateral] = decodeAbiParameters(MENTO_LATEST_TROVE_DATA_PARAMS, encoded as `0x${string}`);
    } catch {
      throw new Error("mento: malformed CDP trove data response");
    }
    if (entireDebt > 0n) {
      debtBearingCollateralRaw += entireCollateral;
      debtBearingTroveCount += 1;
    } else {
      zeroDebtCollateralRaw += entireCollateral;
      zeroDebtTroveCount += 1;
    }
  }
  const poolTotalCollateralUsd = decimalNumberFromBigInt(collateralRaw, 18);
  const enumeratedCollateralUsd = decimalNumberFromBigInt(debtBearingCollateralRaw + zeroDebtCollateralRaw, 18);
  const debtBearingCollateralUsd = decimalNumberFromBigInt(debtBearingCollateralRaw, 18);
  const zeroDebtCollateralUsd = decimalNumberFromBigInt(zeroDebtCollateralRaw, 18);
  if (
    !Number.isFinite(poolTotalCollateralUsd) || poolTotalCollateralUsd <= 0
    || !Number.isFinite(enumeratedCollateralUsd)
    || mentoCdpDivergence(enumeratedCollateralUsd, poolTotalCollateralUsd) > MENTO_CDP_COLLATERAL_RECONCILIATION_TOLERANCE
  ) {
    throw new Error("mento: enumerated CDP trove collateral does not reconcile with pool totals");
  }
  const totalDebtNative = decimalNumberFromBigInt(debtRaw, 18);
  const totalDebtUsd = totalDebtNative * debtFxUsd;
  if (!Number.isFinite(debtBearingCollateralUsd) || debtBearingCollateralUsd <= 0
    || !Number.isFinite(totalDebtUsd) || totalDebtUsd <= 0) {
    throw new Error("mento: invalid whole-system CDP collateral or debt");
  }
  const warnings: LiveReserveWarning[] = zeroDebtTroveCount > 0
    ? [reserveInfoWarning(
        "mento-cdp-zero-debt-troves-excluded",
        `Mento GBPm CDP excluded ${zeroDebtTroveCount} zero-debt trove(s) ($${zeroDebtCollateralUsd.toFixed(2)} USDm) from collateralization ratio`,
      )]
    : [];
  return {
    slices: [{ name: CDP_COLLATERAL_CONFIG.USDm.name, pct: 100, risk: "low", coinId: "cusd-celo", depType: "collateral" }],
    ...(warnings.length > 0 ? { warnings } : {}),
    metadata: {
      cdpStablecoin: "GBPm",
      totalCollateralUsd: debtBearingCollateralUsd,
      totalDebtUsd,
      collateralizationRatio: debtBearingCollateralUsd / totalDebtUsd,
      ...verifiedFreshnessMetadata(Math.min(sourceTimestamp, plan.observedBlock.timestamp)),
      details: {
        freshnessSource: "pinned-celo-block-and-dashboard-render-clock",
        observedBlock: plan.observedBlock,
        cdpScope: "active-pool-plus-default-pool",
        collateralTokenAddress: system.collateralTokenAddress,
        activePoolAddress: system.activePoolAddress,
        defaultPoolAddress: system.defaultPoolAddress,
        troveManagerAddress: system.troveManagerAddress,
        poolTotalCollateralUsd,
        debtBearingCollateralUsd,
        zeroDebtCollateralUsd,
        debtBearingTroveCount,
        zeroDebtTroveCount,
        totalDebtNative,
        debtFxUsd,
        debtFxSource: "analytics-api-trove-debt-usd-per-native-gbpm",
        debtFxSourceTimestamp: sourceTimestamp,
        debtFxClockBasis: "same-run-dashboard-render-clock",
        treasuryTroveCount: troves.length,
      },
    },
  };
}

interface MentoDashboardSnapshot {
  sourceTimestamp: number | null;
  cdpBackings: Map<string, MentoCdpBackingTotals> | null;
}

async function fetchMentoDashboardSnapshot(
  config: LiveReservesConfig,
  signal: AbortSignal,
  warnings: LiveReserveWarning[],
  ctx?: AdapterContext,
  cdpStablecoin?: MentoCdpStablecoin,
): Promise<MentoDashboardSnapshot | null> {
  const url = config.display?.url;
  if (!url) return null;
  let html: string;
  try {
    html = await fetchWithBrowserFallback(
      "https://reserve.mento.org",
      "https://reserve.mento.org/",
      (headers) => fetchTextWithRetry(url, signal, 12_000, ctx, { headers }),
      signal,
    );
  } catch (error) {
    warnings.push(reserveInfoWarning(
      "mento-dashboard-timestamp-failed",
      `Mento dashboard timestamp fetch failed (${url}): ${toErrorMessage(error)}`,
    ));
    return null;
  }
  return {
    sourceTimestamp: extractMentoDashboardTimestamp(html),
    cdpBackings: parseMentoDashboardCdpBackings(html, cdpStablecoin),
  };
}

const MENTO_REDEMPTION_TIMEOUT_MS = 8_000;
const MENTO_SFRXUSD_MAX_WALLETS = 32;

async function corroborateMentoEthereumSfrxUsd(
  payload: unknown,
  signal: AbortSignal,
  ctx?: AdapterContext,
): Promise<ReadonlySet<number>> {
  const entries = parseMentoReserveComposition(payload);
  const wallets = [...new Set(entries.flatMap(({ walletEvidence }) => walletEvidence?.wallets ?? []))].sort();
  const corroborated = new Set<number>();
  if (wallets.length === 0 || wallets.length > MENTO_SFRXUSD_MAX_WALLETS) return corroborated;

  const cacheKey = `mento:ethereum-sfrxusd-wallet-balances:${wallets.join(",")}`;
  const balances = await getCachedRequest(cacheKey, async () => {
    let value: Map<string, bigint | null> | null = null;
    try {
      const reads = await fetchOnchainMulticall3({
        chain: "ethereum",
        signal,
        ctx,
        calls: wallets.map((wallet) => ({
          label: wallet,
          contract: SFRXUSD_REPRESENTATIONS.ethereum.address,
          data: encodeBalanceOfCallData(wallet),
        })),
      });
      if (reads) value = new Map(reads.map(({ label, success, returnData }) => [
        label, success ? decodeUint256Word(returnData) : null,
      ]));
    } catch (error) {
      rethrowIfAborted(error, signal);
    }
    return { value, cacheBytes: 128 + 2 * cacheKey.length + 160 * wallets.length, basis: "declared-estimate" };
  }, ctx);
  if (!balances) return corroborated;

  for (const [index, { walletEvidence }] of entries.entries()) {
    if (!walletEvidence) continue;
    const { balance, wallets } = walletEvidence;
    let total: bigint | null = 0n;
    for (const wallet of wallets) {
      const amount = balances.get(wallet);
      if (amount == null) {
        total = null;
        break;
      }
      total += amount;
    }
    if (total == null) continue;
    const observedBalance = decimalNumberFromBigInt(total, 18);
    if (observedBalance > 0 && Math.abs(observedBalance - balance) <= Math.max(1e-9, balance * 0.01)) {
      corroborated.add(index);
    }
  }
  return corroborated;
}

export const fetchMentoReserves: AdapterFn = async (coin, config, signal, ctx) => {
  const input = requireJsonInput(config.inputs.primary, "mento");
  const dashboardWarnings: LiveReserveWarning[] = [];
  const params = parseLiveReserveAdapterParams("mento", config.params);
  const [payload, dashboard] = await Promise.all([
    fetchWithBrowserFallback(
      "https://reserve.mento.org",
      "https://reserve.mento.org/",
      async (headers) => {
        const rawPayload = await fetchJsonWithRetry<unknown>(input.url, signal, 12_000, ctx, { headers });
        const parsedPayload = MentoReserveApiResponseSchema.safeParse(rawPayload);
        if (!parsedPayload.success) {
          const issue = parsedPayload.error.issues[0];
          const path = issue && issue.path.length > 0 ? `.${issue.path.join(".")}` : "";
          throw new Error(`mento: reserve API payload failed schema validation${path}: ${issue?.message}`);
        }
        return parsedPayload.data;
      },
      signal,
    ),
    fetchMentoDashboardSnapshot(config, signal, dashboardWarnings, ctx, params.cdpStablecoin),
  ]);
  if (params.cdpSystem && params.cdpStablecoin !== "GBPm") {
    throw new Error("mento: whole-system CDP configuration is only supported for GBPm");
  }
  let result = params.cdpSystem
    ? await fetchMentoCdpSystem(payload, params.cdpSystem, dashboard?.sourceTimestamp ?? null, signal, ctx)
    : params.cdpStablecoin
    ? adaptMentoCdpComposition(payload, params.cdpStablecoin, dashboard?.sourceTimestamp ?? null)
    : adaptMentoReserveComposition(payload, dashboard?.sourceTimestamp ?? null, {
        corroboratedEthereumSfrxUsdRows: await corroborateMentoEthereumSfrxUsd(payload, signal, ctx),
      });

  // Compare like scopes: configured GBPm pool totals or the other currencies'
  // API CDP totals against the dashboard. A readable disagreement still
  // publishes degraded; malformed inputs and failed pool reads fail closed.
  if (params.cdpStablecoin) {
    const dashboardTotals = dashboard?.cdpBackings?.get(params.cdpStablecoin);
    const apiCollateralUsd = result.metadata?.totalCollateralUsd;
    const apiDebtUsd = result.metadata?.totalDebtUsd;
    const poolTotalCollateralUsd = typeof result.metadata?.details?.poolTotalCollateralUsd === "number"
      ? result.metadata.details.poolTotalCollateralUsd
      : undefined;
    if (dashboardTotals && typeof apiCollateralUsd === "number" && typeof apiDebtUsd === "number") {
      const debtBearingDivergence = mentoCdpCoherenceDivergence(dashboardTotals, apiCollateralUsd, apiDebtUsd);
      const divergence = debtBearingDivergence != null && poolTotalCollateralUsd != null
        ? mentoCdpCoherenceDivergence(dashboardTotals, poolTotalCollateralUsd, apiDebtUsd)
        : debtBearingDivergence;
      if (divergence) {
        dashboardWarnings.push(reserveDegradedWarning(
          "mento-cdp-coherence-diverged",
          `Mento dashboard-vs-${params.cdpSystem ? "system" : "API"} coherence diverged for ${params.cdpStablecoin}: dashboard collateral/debt $${dashboardTotals.collateralUsd.toFixed(2)}/$${dashboardTotals.debtUsd.toFixed(2)} vs ${params.cdpSystem ? "on-chain system" : "analytics API"} $${apiCollateralUsd.toFixed(2)}/$${apiDebtUsd.toFixed(2)} (collateral ${divergence.collateralPct.toFixed(2)}%, debt ${divergence.debtPct.toFixed(2)}%)`,
        ));
        result = {
          ...result,
          metadata: {
            ...result.metadata,
            details: {
              ...(result.metadata?.details ?? {}),
              cdpCoherenceDivergence: {
                dashboardCollateralUsd: dashboardTotals.collateralUsd,
                dashboardDebtUsd: dashboardTotals.debtUsd,
                apiCollateralUsd,
                apiDebtUsd,
                collateralDivergencePct: divergence.collateralPct,
                debtDivergencePct: divergence.debtPct,
              },
            },
          },
        };
      }
    } else if (dashboard && !dashboard.cdpBackings?.has(params.cdpStablecoin)) {
      // The dashboard was fetched but no longer carries per-stablecoin totals
      // for this coin (renamed/dropped `cdp_backings` row): the coherence gate
      // cannot run, and skipping it silently would hide exactly the upstream
      // drift the gate exists to catch.
      dashboardWarnings.push(reserveDegradedWarning(
        "mento-cdp-coherence-unavailable",
        `Mento dashboard carried no cdp_backings totals for ${params.cdpStablecoin}; dashboard-vs-API coherence gate skipped`,
      ));
    }
  }

  const warnings = [...(result.warnings ?? []), ...dashboardWarnings];

  if (!params.redemption) {
    return warnings.length > 0 ? { ...result, warnings } : result;
  }

  try {
    const redemptionTimeout = createTimeoutSignal({
      timeoutMs: MENTO_REDEMPTION_TIMEOUT_MS,
      timeoutReason: new Error("mento-redemption-timeout"),
      parentSignal: signal,
    });
    let redemptionMetadata: NonNullable<AdapterResult["metadata"]>;
    try {
      redemptionMetadata = await fetchMentoRedemptionMetadata(coin.id, params.redemption, redemptionTimeout.signal, ctx);
    } finally {
      redemptionTimeout.dispose();
    }
    const suspendedReason = redemptionMetadata.redemption?.routeStatusReason;
    if (typeof suspendedReason === "string" && suspendedReason.startsWith("TradingSuspended")) {
      // A breaker-restricted FPMM pool is an observed, published route pause
      // (telemetry keeps open pools measurable), not a telemetry read failure.
      warnings.push(reserveInfoWarning(
        "mento-fpmm-trading-suspended",
        `Mento FPMM redemption pools paused by the rate-feed breaker: ${suspendedReason}`,
      ));
    }
    return {
      ...result,
      ...(warnings.length > 0 ? { warnings } : {}),
      metadata: { ...result.metadata, ...redemptionMetadata },
    };
  } catch (error) {
    // A measured FX closure can withhold route telemetry without degrading
    // an otherwise valid reserve composition.
    const blocked = error instanceof MentoRedemptionBlockedError || error instanceof MentoFxMarketClosedError;
    warnings.push(error instanceof MentoFxMarketClosedError
      ? reserveInfoWarning(
        "mento-redemption-fx-market-closed",
        `Mento redemption capacity unavailable while the FX market is closed: ${toErrorMessage(error)}`,
      )
      : reserveDegradedWarning(
        blocked ? "mento-redemption-route-blocked" : "mento-redemption-telemetry-failed",
        `Mento redemption telemetry read failed: ${toErrorMessage(error)}`,
      ));
    return { ...result, warnings, ...(blocked ? { redemptionHoldBlocked: true } : {}) };
  }
};
