import type { RegistryDriftCheck } from "./registry-drift-types";

export interface RegistryDriftAcceptance {
  check: RegistryDriftCheck;
  /** The finding's key, as printed in the weekly report. After `#` it names one contract address or one control difference. */
  key: string;
  reason: string;
  reviewedAt: string;
  /** First day on which the finding is reported again. */
  expiresAt: string;
  /** Supply rows only: CoinGecko's supply divided by ours at the review. The row hides no other gap. */
  ratio?: number;
}

/** Listing decisions stay with the owner. These rows only keep a known, open question out of the weekly report for a while. */
const openListingQuestion = (llamaId: string, name: string, fact: string): RegistryDriftAcceptance => ({
  check: "untracked-supply", key: `defillama-${llamaId}`, reason: `${name}: ${fact} Listing decision open in #2790.`,
  reviewedAt: "2026-12-24", expiresAt: "2027-02-01",
});
const sameCoin = (llamaId: string, reason: string): RegistryDriftAcceptance => ({
  check: "untracked-supply", key: `defillama-${llamaId}`, reason, reviewedAt: "2026-12-24", expiresAt: "2027-06-24",
});

/** The registry was checked at the issuer or on chain and stays as it is. */
const registryRight = (check: "deployments" | "deployment-chains", expiresAt: string, rows: Readonly<Record<string, string>>, reviewedAt = "2026-12-24"): RegistryDriftAcceptance[] =>
  Object.entries(rows).map(([key, reason]) => ({ check, key, reason, reviewedAt, expiresAt }));
const supplyRight = (rows: Readonly<Record<string, readonly [ratio: number, reason: string]>>, reviewedAt = "2026-12-24", expiresAt = "2027-06-24"): RegistryDriftAcceptance[] =>
  Object.entries(rows).map(([key, [ratio, reason]]) => ({ check: "supply", key, reason, ratio, reviewedAt, expiresAt }));

export const REGISTRY_DRIFT_ACCEPTED: readonly RegistryDriftAcceptance[] = [
  {
    check: "deployments", key: "cngn-compliant-naira:base#424483bc", reviewedAt: "2026-12-24", expiresAt: "2027-06-24",
    reason: "CoinGecko lists an older cNGN contract on Base, paused with about 1.0M supply on 2026-12-24. The registry token has the same deployer and is the only Base mainnet address on the issuer's page (docs.cngn.co).",
  },
  {
    check: "deployments", key: "tusd-trueusd:binancecoin#0f7b4658", reviewedAt: "2026-12-24", expiresAt: "2027-12-24",
    reason: "BNB Beacon Chain had its final sunset fork on 2024-11-19 (bnbchain.org/en/bnb-chain-fusion).",
  },
  {
    check: "controls", key: "ctusd-citrea:citrea:0x8d82c4e3c936c7b5724a382a9c5a4e6eb7ab6d5d:admin#1000b54f", reviewedAt: "2026-12-24", expiresAt: "2027-06-24",
    reason: "The admin slot still names the old ProxyAdmin, whose owner() is zero, so it can no longer upgrade ctUSD. The record names the IssuerGateway that can.",
  },
  sameCoin("153", "Binance-Peg copy of BUSD, which is in the cemetery."),
  sameCoin("439", "Delisted and excluded as usdb-bridge."),
  sameCoin("437", "Tracked before launch as hkdap-anchorpoint."),
  sameCoin("458", "Tracked before launch as ddsc-aedc."),
  sameCoin("498", "Tracked as usdk-kast, with supply read on chain."),
  {
    check: "untracked-supply", key: "defillama-92", reviewedAt: "2026-12-30", expiresAt: "2027-06-30",
    reason: "Meme Dollar (PINA): the owner ruled \"Decline to list (no market pricing on tracked sources)\" (DEC-20261230-7, #2790).",
  },
  { ...openListingQuestion("451", "ARGt", ""), reason: "ARGt: CoinGecko and DefiLlama have a price. The owner holds the listing (DEC-20261224-2)." },
  openListingQuestion("391", "USDST", "DefiLlama has a price, CoinGecko has none."),
  openListingQuestion("398", "Valtorum USD", "DefiLlama and CoinGecko have no price."),
  openListingQuestion("499", "Coinflow USD", "DefiLlama and CoinGecko have no price."),
  openListingQuestion("469", "MoneyGram USD", "DefiLlama and CoinGecko have no price."),
  openListingQuestion("468", "Decibel Dollar", "DefiLlama and CoinGecko have no price."),
  openListingQuestion("440", "Deel USD", "DefiLlama and CoinGecko have no price."),
  ...registryRight("deployments", "2027-06-24", {
    "brz-transfero:avalanche#8a9db419": "CoinGecko lists an old 4-decimal BRZ with 100M issued. The registry has the 18-decimal contract on Transfero's page (transfero.com/brz-stablecoin).",
    "brz-transfero:binance-smart-chain#d306bccf": "CoinGecko lists an old 4-decimal BRZ with 100M issued. The registry has the 18-decimal contract on Transfero's page (transfero.com/brz-stablecoin).",
    "brz-transfero:rootstock#62d193c4": "Not among the contracts on Transfero's page (transfero.com/brz-stablecoin). It holds 1M tokens for 19 holders.",
    "cngn-compliant-naira:lisk#c31a1aa4": "Lisk was shut down on 2026-10-31 and is not on the issuer's page (docs.cngn.co).",
    "eure-monerium:terra-2#03227dec": "An IBC copy of Noble's EURe. Monerium does not name Terra.",
    "frax-frax:evmos#b92eba04": "Evmos was shut down in May 2026 and no endpoint answers.",
    "fusd-freedom-dollar:zano#b6569c88": "A Zano asset has no contract. The owner ruling of 2026-08-10 accepts such coins without one.",
    "mai-qidao:syscoin#3948c0d1": "Supply 0, and not in QiDao's contract list.",
    "mai-qidao:boba#ebca9b56": "Supply 0, and not in QiDao's contract list.",
    "mai-qidao:klay-token#ebca9b56": "Supply 0, and not in QiDao's contract list.",
    "mai-qidao:aurora#ded5c539": "Not in QiDao's contract list. Of 1,500,000 tokens, 1,499,108.70 sit in one bridge operations wallet.",
    "mai-qidao:harmony-shard-0#ebca9b56": "Harmony's endpoints stop at a block of 2026-09-10, and QiDao's supply feed leaves the chain out.",
    "mai-qidao:moonriver#62eb0fc8": "Moonriver ended on 2026-08-10. CoinGecko also lists a different token than QiDao did.",
    "usdhl-felix:hyperliquid#6fa31d3f": "The HyperCore side of the listed HyperEVM token, already in its supply. A second row would switch off the on-chain read and fall back to CoinGecko's 8.9B.",
    "usdo-openeden:solana#fb580da0": "The address is cUSDO, listed under cusdo-openeden. OpenEden lists no USDO on Solana.",
    "usdq-quantoz:xrp#8fca522a": "The issuer rDk1XiAd... is a lookalike of Quantoz's rDk1xiAr..., the only one on its page. Never add it.",
    "xaum-matrixdock:hashkey-chain#410744a9": "Retired by Matrixdock on 2026-08-07 (docs.matrixdock.com). Supply 0.",
    "xaum-matrixdock:polygon-pos#e8debc29": "Retired by Matrixdock on 2026-08-07 (docs.matrixdock.com). Supply 0.",
    "xaum-matrixdock:tron#23d2905c": "Retired by Matrixdock on 2026-08-07 (docs.matrixdock.com). Supply 0.",
    "xaum-matrixdock:hyperliquid#d2e63ca9": "The HyperCore side of the listed HyperEVM token, already in its supply.",
    "xsgd-straitsx:zilliqa#2bf381ff": "CoinGecko lists the logic contract. The registry has the token contract that holds the balances.",
  }),
  // Open questions, so they come back sooner.
  ...registryRight("deployments", "2027-02-01", {
    "eurcv-societe-generale-forge:canton-network#3b2e89fd": "The white paper confirms EURCV on Canton but gives only half of the issuer's party ID. Not listed until the whole ID is public.",
    "usdcv-societe-generale-forge:canton-network#4df9afbd": "The white paper confirms USDCV on Canton but gives only half of the issuer's party ID, and CoinGecko's differs. The missing supply is tracked in #2813.",
    "usdp-parallel:tac#91ac783d": "Parallel's 0.58 USDp on TAC cannot be read: the chain has produced no block since its bridge exploit of 2026-12-21.",
  }),
  // The number is CoinGecko's supply divided by ours on the review date.
  ...supplyRight({
    "apxusd-apyx": [1.354, "Ours leaves out the apxUSD in Apyx's own Safes and Solana vault (DEC-20261224-1)."],
    "brz-transfero": [3.627, "Ours counts the ten contracts on Transfero's page, without tokens issued in advance on Stellar and Algorand (DEC-20261224-1)."],
    "cadc-cad-coin": [0.2583, "CoinGecko counts only the reissued tokens. Paytrie still redeems the 2,066,370 legacy ones (owner ruling D10, #2393)."],
    "cetes-etherfuse": [0.2589, "CoinGecko leaves out the 35.0M on Stellar. Etherfuse's own feed agrees with ours."],
    "ggbr-goldfish-gold": [1.139, "Ours leaves out the treasury and the loss reserve of 2.5M (DEC-20261224-3). CoinGecko still counts the reserve."],
    "gldt-gold-dao": [1.202, "The ICP ledger holds 494,000. CoinGecko's 593,999 has not changed since 2026-12-03."],
    "gldy-streamex": [0.8067, "Base holds 3,815. CoinGecko still shows 3,077.73, as before the owner ruling DEC-20261224-1."],
    "hbd-hive": [3.933, "CoinGecko shows the old gross total. Ours leaves out the 23.2M in the Hive treasury."],
    "idrt-rupiah-token": [2.026, "Ethereum, BNB Chain and Polygon hold 85.8B. CoinGecko's 173.9B has not changed since September and matches no chain."],
    "jtrsy-anemoy": [0.5502, "CoinGecko's figure is the Ethereum supply alone. Ours counts eleven chains."],
    "krwq-iq": [1.573, "CoinGecko adds Base's 447.2M, which is backed by KRWQ locked on Ethereum."],
    "lisusd-lista": [1.207, "Ours leaves out 7.2M in the USDT PSM and 2.1M unlent in Lista Lending, both supplied by Lista's own vault (DEC-20261224-1)."],
    "mai-qidao": [1.524, "CoinGecko repeats a QiDao feed that stopped on 2026-08-10. Ours leaves out more of QiDao's own wallets and Fantom (DEC-20261225-2)."],
    "meusd-mezo": [3.989, "Ours leaves out 14.2M that Mezo's own contracts hold (DEC-20261224-1)."],
    "money-defi-money": [188.2, "Ours leaves out the MONEY in 14 PegKeepers (DEC-20261224-1)."],
    "mxne-real-mxn": [0.1386, "Five Brale deployments hold 10.3M. CoinGecko's figure matches none of them."],
    "msusd-metronome": [2.12, "Ours leaves out the 23.8M msUSD that Metronome holds itself (DEC-20261224-1)."],
    "myrc-blox": [2.343, "CoinGecko counts 3.3M of the 4.1M MYRC in the wallet that ours leaves out as Blox's own (DEC-20261224-4), and leaves out Ethereum."],
    "oned-gennius": [0.00005188, "Base holds 10.7M, as in Coinbase's proof of reserves. CoinGecko shows 556."],
    "strusd-tori": [1.359, "CoinGecko adds Monad, whose strUSD is locked on Ethereum."],
    "susdc-spark": [1.417, "CoinGecko still shows the Ethereum supply of 2026-06-08."],
    "susdt-spark": [1.751, "CoinGecko shows an old Ethereum supply. The chain holds 621M there now."],
    "tbill-openeden": [0.06689, "CoinGecko's figure is the Ethereum supply alone."],
    "thbill-theo": [2.714, "CoinGecko still shows the Ethereum supply of 2026-06-30."],
    "thusd-theo": [7957, "CoinGecko shows a round trillion, which is on no chain."],
    "usdhl-felix": [30740, "CoinGecko counts 8.9B created in advance on HyperCore. The 289,136 on HyperEVM are the whole issue."],
    "usdon-ondo": [3.503, "Ours leaves out Ondo's settlement Safes and its Solana program vault (DEC-20261224-1)."],
    "usdrf-realfi": [0.7621, "CoinGecko's 5.0M is about the Cardano part alone. Ours adds the 1.5M issued on Ethereum."],
    "usg-tangent": [1.692, "Ours leaves out the 3.0M in two Peg Keepers, which no debt backs. CoinGecko leaves out about half of it."],
    "xdai-gnosis": [0.8332, "CoinGecko counts only the wrapped WXDAI. Ours counts the native coin, bridge mints less burns (DEC-20261224-4)."],
    "xmd-metal-dollar": [0.3854, "XPR Network holds 2.17M and Ethereum 317. CoinGecko's 836,600 matches neither."],
  }),
  // Reviewed again when the supply elsewhere had fallen.
  ...supplyRight({
    "susdc-spark-v1": [0.4503, "CoinGecko's figure is about the Ethereum vault alone. Ours adds four separate vaults (DEC-20261228-13)."],
    "yousd-yield-optimizer": [0.3572, "CoinGecko's figure is the Base supply alone. Ours adds Ethereum and Arbitrum."],
  }, "2026-12-30", "2027-06-30"),
  // The published supply already counts these balances (#2788, 2026-12-28).
  ...registryRight("deployment-chains", "2027-06-30", {
    "sofid-sofi:tempo": "About 1,010 SoFiUSD on Tempo, already in the published supply (#2788).",
    "sofid-sofi:polygon": "About 19 SoFiUSD on Polygon, already in the published supply (#2788).",
    "usde-ethena:movement": "A Movement copy of about 854 USDe, already in the published supply (#2788).",
    "usdt-tether:algorand": "Tether deprecated USDT on Algorand. About 840,000 still outstanding, already in the published supply (#2788).",
  }, "2026-12-30"),
  {
    check: "links", key: "https://www.silvertimes.io/terms", reviewedAt: "2026-12-24", expiresAt: "2027-06-24",
    reason: "The site answers every page but the first with 404, yet a browser shows the Terms & Conditions. There is no other address for them.",
  },
];
