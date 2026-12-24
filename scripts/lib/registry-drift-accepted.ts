import type { RegistryDriftCheck } from "../maintenance/check-registry-drift";

export interface RegistryDriftAcceptance {
  check: RegistryDriftCheck;
  /** The finding's key, as printed in the weekly report. */
  key: string;
  reason: string;
  reviewedAt: string;
  /** First day on which the finding is reported again. */
  expiresAt: string;
}

/** Listing decisions stay with the owner. These rows only keep a known, open question out of the weekly report for a while. */
const openListingQuestion = (llamaId: string, name: string, fact: string): RegistryDriftAcceptance => ({
  check: "untracked-supply", key: `defillama-${llamaId}`, reason: `${name}: ${fact} Listing decision open in #2790.`,
  reviewedAt: "2026-12-24", expiresAt: "2027-02-01",
});
const sameCoin = (llamaId: string, reason: string): RegistryDriftAcceptance => ({
  check: "untracked-supply", key: `defillama-${llamaId}`, reason, reviewedAt: "2026-12-24", expiresAt: "2027-06-24",
});

export const REGISTRY_DRIFT_ACCEPTED: readonly RegistryDriftAcceptance[] = [
  {
    check: "deployments", key: "cngn-compliant-naira:base", reviewedAt: "2026-12-24", expiresAt: "2027-06-24",
    reason: "CoinGecko lists an older cNGN contract on Base, paused with about 1.0M supply on 2026-12-24. The registry token has the same deployer and is the only Base mainnet address on the issuer's page (docs.cngn.co).",
  },
  {
    check: "deployments", key: "tusd-trueusd:binancecoin", reviewedAt: "2026-12-24", expiresAt: "2027-12-24",
    reason: "BNB Beacon Chain had its final sunset fork on 2024-11-19 (bnbchain.org/en/bnb-chain-fusion).",
  },
  sameCoin("153", "Binance-Peg copy of BUSD, which is in the cemetery."),
  sameCoin("439", "Delisted and excluded as usdb-bridge."),
  sameCoin("437", "Tracked before launch as hkdap-anchorpoint."),
  sameCoin("458", "Tracked before launch as ddsc-aedc."),
  sameCoin("498", "Tracked as usdk-kast, with supply read on chain."),
  openListingQuestion("497", "USD.infra", "CoinGecko and DefiLlama have a price."),
  openListingQuestion("451", "ARGt", "CoinGecko and DefiLlama have a price."),
  openListingQuestion("391", "USDST", "DefiLlama has a price, CoinGecko has none."),
  openListingQuestion("398", "Valtorum USD", "DefiLlama and CoinGecko have no price."),
  openListingQuestion("499", "Coinflow USD", "DefiLlama and CoinGecko have no price."),
  openListingQuestion("469", "MoneyGram USD", "DefiLlama and CoinGecko have no price."),
  openListingQuestion("468", "Decibel Dollar", "DefiLlama and CoinGecko have no price."),
  openListingQuestion("440", "Deel USD", "DefiLlama and CoinGecko have no price."),
];
