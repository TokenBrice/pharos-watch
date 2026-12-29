import { LIVE_RESERVE_ADAPTER_KEYS, type LiveReserveAdapterKey } from "../../types/live-reserve-core";
import { ASSURANCE_AND_DISCLOSURE_PARAMS } from "./assurance-and-disclosures";
import { CDP_AND_BRANCH_PARAMS } from "./cdp-and-branches";
import { ERC4626_AND_ESCROW_PARAMS } from "./erc4626-and-escrow";
import { NAV_AND_POR_PARAMS } from "./nav-and-por";
import { PROTOCOL_DASHBOARD_PARAMS } from "./protocol-dashboards";
import { noParamsSpec, type LiveReserveAdapterParamSpec } from "./shared";
import { VAULTS_AND_STRATEGIES_PARAMS } from "./vaults-and-strategies";

export {
  DEFAULT_MAX_RESERVE_SUPPLY_SKEW_SEC,
  type IssuerNativeLiabilityScope,
  type LiabilityScope,
  type NotComparableLiabilityScope,
} from "./nav-and-por";
export type { LiveReserveAdapterParamSpec } from "./shared";

const NO_PARAMS_ADAPTERS = {
  "spark-usdc-v1-inventory": noParamsSpec,
  "leverup-lvusd": noParamsSpec,
  "3jane-usd3": noParamsSpec,
  "axis-issuer-classes": noParamsSpec,
  crvusd: noParamsSpec,
  "theo-thusd-redemption": noParamsSpec,
  "dola-inverse": noParamsSpec,
  ethena: noParamsSpec,
  falcon: noParamsSpec,
  "flying-tulip-ftusd": noParamsSpec,
  "frax-balance-sheet": noParamsSpec,
  "gemini-independent-assurance": noParamsSpec,
  "sodax-sonic": noParamsSpec,
  infinifi: noParamsSpec,
  "kava-cdp": noParamsSpec,
  "krwq-custodian": noParamsSpec,
  m0: noParamsSpec,
  "maple-syrup-pool": noParamsSpec,
  "megausd-custody": noParamsSpec,
  "monetrix-hypercore": noParamsSpec,
  "re-metrics": noParamsSpec,
  reservoir: noParamsSpec,
  "saturn-susdat": noParamsSpec,
  "solstice-attestation": noParamsSpec,
  "sky-makercore": noParamsSpec,
  "solomon-chancery": noParamsSpec,
  "river-protocol-info": noParamsSpec,
  "usdtb-transparency": noParamsSpec,
  "youves-tezos": noParamsSpec,
  "zephyr-scanner": noParamsSpec,
  "onre-holdings-csv": noParamsSpec,
  "avant-reserves-api": noParamsSpec,
  "coinbase-oned-por": noParamsSpec,
} as const;

const RAW_LIVE_RESERVE_ADAPTER_PARAMS = {
  ...ASSURANCE_AND_DISCLOSURE_PARAMS,
  ...NAV_AND_POR_PARAMS,
  ...ERC4626_AND_ESCROW_PARAMS,
  ...CDP_AND_BRANCH_PARAMS,
  ...VAULTS_AND_STRATEGIES_PARAMS,
  ...PROTOCOL_DASHBOARD_PARAMS,
  ...NO_PARAMS_ADAPTERS,
} as const satisfies Record<LiveReserveAdapterKey, LiveReserveAdapterParamSpec>;

export type LiveReserveAdapterParamMap = typeof RAW_LIVE_RESERVE_ADAPTER_PARAMS;

/** Per-adapter Zod params specs in canonical `LIVE_RESERVE_ADAPTER_KEYS` order. */
export const LIVE_RESERVE_ADAPTER_PARAMS = Object.fromEntries(
  LIVE_RESERVE_ADAPTER_KEYS.map((key) => [key, RAW_LIVE_RESERVE_ADAPTER_PARAMS[key]]),
) as LiveReserveAdapterParamMap;
