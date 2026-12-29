import { splitCompositePriceSource } from "@shared/lib/pricing-sources";
import { CACHED_VAULT_RATE_SOURCE, PROTOCOL_REDEEM_SOURCE } from "./constants";

export const SUSD1PLUS_LORENZO_ID = "susd1plus-lorenzo";

/** Coins published only at the issuer's contract NAV. A market quote for one is comparison data, never its price. */
export function isContractNavOnlyPrice(stablecoinId: string): boolean {
  return stablecoinId === SUSD1PLUS_LORENZO_ID;
}

/** True only when every named contributor is the live or cached-rate contract NAV route. */
export function isContractNavSource(source: string | null | undefined): boolean {
  const parts = splitCompositePriceSource(source ?? "");
  return parts.length > 0 && parts.every((part) => part === PROTOCOL_REDEEM_SOURCE || part === CACHED_VAULT_RATE_SOURCE);
}

/**
 * Zero-adapter route capability lookup for authoritative price sources.
 * Kept strictly in sync with `AUTHORITATIVE_PRICE_PROVIDERS` in `index.ts`
 * (enforced by parity tests in `authoritative-price-sources.test.ts`).
 */
const VAULT_RATE_LEDGER_IDS = new Set<string>([
  "aa-falconx-mev-capital",
  "arcusdc-galaxy",
  "armusdcs-wintermute",
  "autousd-auto-finance",
  "bbqusdc-steakhouse",
  "bbqusdc-steakhouse-v2",
  "cscbusdc-clearstar",
  "eearn-ember",
  "ethenausdc-steakhouse",
  "fliteusd-fluid",
  "gpyusdse-galaxy",
  "gtusdc-gauntlet",
  "gtusdcp-gauntlet",
  "hyperusdca-hyperithm",
  "krusdc-keyrock",
  "pendleusdc-pendle",
  "roxusdcy-rockawayx",
  "said-gaib",
  "savusd-avant",
  "sbold-k3-capital",
  "senpathusd-sentora",
  "senpyusdmain-sentora",
  "senpyusdmwin-sentora",
  "senpyusdprimev2-sentora",
  "senpyusdpst-sentora",
  "senrlusdv2-sentora",
  "sfrax-frax",
  "sgho-aave",
  "sirloinusdc-steakhouse",
  "siusd-infinifi",
  "skymoneyusdsflagship-sky",
  "skymoneyusdtsavings-sky",
  "sparkusdc-spark",
  "sparkusdtbc-spark",
  "sreusd-resupply",
  "srusde-strata",
  "steakeurcv-steakhouse",
  "steakusdc-steakhouse",
  "steakusdc-steakhouse-base",
  "steakusdg-steakhouse",
  "steakusdt-steakhouse",
  "stkgho-umbrella-aave",
  "stusds-sky",
  "susd1plus-lorenzo",
  "susdc-spark",
  "susdc-spark-v1",
  "susde-ethena",
  "susdf-falcon",
  "susds-sky",
  "susdt-spark",
  "susn-noon",
  "svzchf-frankencoin",
  "sxsrlusd-sentora",
  "syusd-aegis",
  "syzusd-yuzu",
  "ybold-yearn",
  "yvusd-yearn",
  "yvusdc-yearn",
]);

const NON_VAULT_AUTHORITATIVE_ROUTE_IDS = new Set<string>([
  "a7a5-old-vector",
  "aid-gaib",
  "audm-mento",
  "cadm-mento",
  "chfm-mento",
  "copm-mento",
  "cusd-cap",
  "deuro-deuro",
  "hollar-hydrated",
  "iusd-infinifi",
  "jpym-mento",
  "m-m0",
  "moveusd-cfx",
  "nusd-nexus",
  "oned-gennius",
  "pyusdx-moonpay",
  "stbt-matrixdock",
  "susd-solayer",
  "swanusd-swan",
  "usbd-bima",
  "usdaf-asymmetry",
  "usdai-usd-ai",
  "usdcx-movement",
  "usdk-kast",
  "usdn-noble",
  "usdnr-nerona",
  "usdq-quill",
  "usdr-rise",
  "usdu-universal",
  "usdu-usdu-finance",
  "usdx-kava",
  "wm-m0",
  "xofm-mento",
  "zarm-mento",
]);

/** False once a coin's protocol route is retired. */
export function hasAuthoritativePriceRoute(stablecoinId: string): boolean {
  return VAULT_RATE_LEDGER_IDS.has(stablecoinId) || NON_VAULT_AUTHORITATIVE_ROUTE_IDS.has(stablecoinId);
}

export function usesVaultRateLedger(stablecoinId: string): boolean {
  return VAULT_RATE_LEDGER_IDS.has(stablecoinId);
}
