import { MORPHO_NET_YIELD_SOURCES } from "@shared/lib/yield-source-cadence";

/**
 * Pinned DL pools whose `apyReward` is an eligibility-gated campaign that a
 * general depositor cannot claim. DeFiLlama folds the campaign into `apy`, so
 * DL intake (`filterValidDlPools`) publishes them as base-only payloads.
 * Each entry cites the campaign and must be removed when it ends or opens up.
 */
export const YIELD_POOL_RESTRICTED_REWARD_IDS: ReadonlySet<string> = new Set([
  // steakUSDG (Robinhood Chain): the reward leg is the Merkl WHITELIST campaign
  // "[Robinhood Users Only] Supply to Steakhouse USDG V2 vault on Morpho"
  // (https://api.merkl.xyz/v4/opportunities?chainId=4663&search=steakUSDG).
  // Morpho reports the vault with no rewards: netApy 3.81%, 30d 4.04% vs DL
  // apy 7.00% = apyBase 3.85% + apyReward 3.16% (observed 2026-11-17).
  "32f586b4-5358-5aa2-88ee-c842139e7023",
]);

export const YIELD_POOL_MAP: Record<string, string> = {
  // Brix reports the Ethereum iTRY deposit asset for the wiTRY receipt.
  "witry-brix": "da8c4ac9-733d-4a98-85a5-83b76b7e84d1",
  // USD3 - 3Jane senior credit tranche, Ethereum, native NAV appreciation
  "usd3-3jane": "f8cd444e-d99f-4132-b234-fd3482bf8806",
  // VBILL - VanEck Treasury Fund, BSC; distributed holder yield, not NAV appreciation.
  "vbill-vaneck": "2f7d9d91-af21-4424-92e4-1c8aef7e8f76",
  // Both Prime receipts have same-symbol siblings; the UUID owns the vault identity.
  // steakUSDT's fee-bearing V1 sibling is ded5a855-23c1-459d-8390-ba2707fac7c5.
  "steakusdt-steakhouse": "ef5d3acb-b974-4db1-8076-e8db9f142493",
  "steakusdc-steakhouse": "931ea9be-5f4d-428e-beaf-205fc5b4e2b5",
  // Robinhood has no generic Worker rate-RPC route. Live DL native row binds the
  // unique STEAKUSDG symbol and exact USDG underlying to this tracked deployment.
  "steakusdg-steakhouse": "32f586b4-5358-5aa2-88ee-c842139e7023",
  "sdola-inverse-finance": "bf0f95c9-bc46-467d-9762-1d80ff50cd74",
  // sUSDe - ethena-usde native staking, Ethereum, $3.5B TVL, ~3.6% APY
  "susde-ethena": "66985a81-9c51-46ca-9977-42b4fe7bc6df",
  // Strata's native senior receipt; DL reports its catalogued USDe deposit asset.
  "srusde-strata": "843be062-d836-43ef-9670-c78d6ecb60bf",
  // USTB issuer fund on Ethereum, not the Aave collateral market or bridged venues.
  "ustb-superstate": "1910847a-f8b5-40ce-a1ab-1dafdded5fbb",
  // USYC - Circle native fund shares, Ethereum; underlying matches the tracked contract.
  "usyc-hashnote": "448a64ff-06fd-4e56-b63c-03662ac39010",
  // BUIDL (173) - no DL pool; Blackrock/Securitize fund not tracked by DL Yields
  // YLDS (272) - no DL pool; Figure Markets not tracked by DL Yields
  // reUSD -> reUSDe uses the Re Protocol API; no verified DeFiLlama pool UUID
  // TBILL - openeden-tbill native, Ethereum (primary NAV fund yield pool; BSC carries most supply)
  "tbill-openeden": "e140f3b2-0327-46ea-93f5-88b17b0a0a16",
  // USDO - openeden-usdo BSC rebase, $144k TVL; pins the pick Layer 3 used to
  // make now that lending-venue matches are skipped. The Ethereum pool
  // f083596e-032d-4d6b-a7a8-1836d3f99bcd ($12.6M) is the larger instrument;
  // switching to it is a curation follow-up.
  "usdo-openeden": "85d9b9d3-3ca0-410c-bde0-d8ab07fe21c3",
  // YUSD - aegis native, Ethereum, $36M TVL, ~5.7% APY
  "yusd-aegis": "f91b2168-c279-475c-a98a-673220f4fee7",
  // USDB (172) - no native DL pool; Blast native yield is not tracked by DL Yields
  // OUSD - origin-dollar native, Ethereum, $7M TVL, ~5.4% APY
  "ousd-origin-protocol": "529258ee-9b27-4fcf-a32c-b82abb3fda68",
  // syrupUSDC - maple native USDC pool, Ethereum, $3.2B TVL, ~4.6% APY
  //             (syrupUSDC is the yield wrapper for USDC deposits into Maple)
  "syrupusdc-maple": "43641cf5-a92e-416b-bce9-27113d3c0db6",
  // syrupUSDT - maple native USDT pool, Ethereum, $1.4B TVL, ~4.4% APY
  //             (syrupUSDT is the yield wrapper for USDT deposits into Maple)
  "syrupusdt-maple": "8edfdf02-cdbb-43f7-bca6-954e5fe56813",
  // yoUSD - Yield Optimizer strategies are read deterministically by the
  //         Base ERC-4626 reader; the former pendle SY pin c7c9e2c5-... is gone
  //         from DeFiLlama and no native pool replaced it.
  // DUSD - makina native machine share, Ethereum, $5.8M TVL, ~4.0% APY
  "dusd-dialectic": "a0387f4b-18ba-5fb5-8171-0f177254dfeb",
  // bUSD0 - usual-usd0 liquid bond, Ethereum, $500M+ TVL, ~3.3% APY
  "busd0-usual": "55b0893b-1dbb-47fd-9912-5e439cd3d511",
  // ── Wave 1: Native yield coins (C+ or above) ─────────────────────
  // sUSDS - sky-lending, Ethereum, $5.3B TVL, ~4.0% APY
  "susds-sky": "d8c4eff5-c8a9-46fc-a888-057c4c668e72",
  // Gnosis Savings xDAI receipt; the Ethereum Sky sDAI has its own rate reader.
  "sdai-gnosis": "13392973-be6e-4b2f-bce9-4f7dd53d1c3a",
  // scrvUSD - curve native savings, Ethereum, $40M TVL, ~6.7% APY
  "scrvusd-curve": "5fd328af-4203-471b-bd16-1705c726d926",
  // sfrxUSD - frax native staking, Ethereum, $26M TVL, ~4.3% APY
  "sfrxusd-frax": "42523cca-14b0-44f6-95fb-4781069520a5",
  // BOLD (269) - not yield-bearing by itself; its Stability Pool opportunity is
  //              published by the deterministic Liquity V2 branch reader
  //              (`onchain:bold-liquity`), not by a curated DeFiLlama pool.
  // fxUSD - fx-protocol Stability Pool, Ethereum, $33.9M TVL, ~4.0% APY
  //         (DL symbol is FXUSDSTABILITYPOOLV2.0, not fxUSD — must use static map)
  "fxusd-f-x-protocol": "abd6c9e1-3b52-459a-a31b-9022a4dcf7e2",
  // ── Stablewatch Wave 1: New wrapper pools ─────────────────────────
  // infiniFi siUSD - infinifi native savings, Ethereum (handed off from iusd-infinifi)
  "siusd-infinifi": "8fa2e60e-365a-41fc-8d50-fadde5041f94",
  // Tracked Falcon sUSDf owns native savings yield, not its USDf parent.
  "susdf-falcon": "0f67a08c-3f24-4a4b-963e-541f5a5c0364",
  // GAIB sAID - gaib native savings, Ethereum, $15M TVL, ~10.5% APY
  "said-gaib": "e575606e-5642-4f87-b9ad-3e53d6f83c82",
  // sUSDai - usd-ai native savings, Arbitrum, $217M TVL, ~7.7% APY
  "susdai-usd-ai": "712ce948-bd9e-4f4a-8916-b72c447f7578",
  // wsrUSD - reservoir-protocol native, Ethereum, $159M TVL, ~4.8% APY
  "wsrusd-reservoir": "d646f32f-d5af-4e34-a29f-8ebeea6a8520",
  // savUSD - Avant native savings, Avalanche, $62M TVL, APY via savUSD/avUSD exchange-rate growth
  "savusd-avant": "c74227a1-e738-4021-bbe1-13363815aecb",
  // Neutrl USD -> sNUSD: the pendle PT-buying pin 0f38d9a4-... left DeFiLlama
  // and Neutrl paused ordinary mint/redemption in August 2026; no native pool.
  // Yuzu USD -> syzUSD - yuzu-money native savings, Plasma, $28M TVL, ~7.3% APY
  "yzusd-yuzu": "6174b1d6-8212-4964-95bf-ca9c539864ba",
  // Staked Yuzu USD (syzUSD) - shares the yuzu-money Plasma savings pool with parent yzusd-yuzu (DefiLlama tracks only the SYZUSD wrapper)
  "syzusd-yuzu": "6174b1d6-8212-4964-95bf-ca9c539864ba",
  // Noon USN -> sUSN - morpho-v1 collateral, Ethereum, $10M TVL, APY via on-chain rate
  "usn-noon": "a18a761b-49cd-416d-8342-839cac722094",
  // Cap stcUSD - cap native staking, Ethereum, $90M+ TVL, ~5.9% APY
  "stcusd-cap": "bf6ca887-e357-49ec-8031-0d1a6141c455",
  // Corroborating quotes for the selected Morpho V1 API rows.
  "gtusdc-gauntlet": MORPHO_NET_YIELD_SOURCES.gtusdcMorpho.corroboratingPoolId,
  "bbqusdc-steakhouse": MORPHO_NET_YIELD_SOURCES.bbqusdcMorpho.corroboratingPoolId,
  // spUSDC - spark-savings USDC vault, Ethereum, $946M TVL, ~3.65% APY
  "susdc-spark": "c5c74dd1-995c-4445-9d84-3e710bad7d52",
  // spUSDT - spark-savings USDT vault, Ethereum, $1.18B TVL, ~2.50% APY
  "susdt-spark": "a5d67f7e-5b51-4a9d-969d-caf051a7f5a4",
  // yBOLD - yearn-finance Liquity wrapper, Ethereum, $5.5M TVL, ~7.0% APY.
  //         Pinned only to keep the pool reserved. It quotes the staked vault's
  //         30-day return, so yield-opportunity-exclusions.ts holds it and only
  //         the first-party reader (`protocol-api:yearn:ybold`) publishes.
  "ybold-yearn": "4c29f645-12db-461f-a1d7-16900d624271",
  // yvUSDC - yearn-finance USDC vault, Ethereum, $29M TVL, ~3.43% APY
  "yvusdc-yearn": "7d89af7a-24c9-4292-aa38-7c71b05fbd6d",
  // yvUSD - yearn-finance unlocked USD yVault (0x696d02Db...), Ethereum, ~$12.2M TVL, ~7.37% APY (distinct from Locked yvUSD 13995c55-...)
  "yvusd-yearn": "d5959f91-86ce-4177-b234-49e1f17d8f82",
  // apyUSD holder vault; DL labels its apxUSD deposit asset. RateView measures vested holder income.
  "apyusd-apyx": "cb6139f9-4a68-4efd-8245-0312a92aee55",
  // Fluid Lite USD Vault (fLiteUSD) - fluid-lite, Ethereum, $41.0M TVL, ~7.3% APY
  "fliteusd-fluid": "488f06db-5a36-450e-9ba9-b4321be39c7c",
  // StableEarn Prime PYUSD (gPYUSDse) - morpho-blue on Stable, $77.5M TVL
  "gpyusdse-galaxy": "7fd83ff8-a794-53fc-8652-7453a856c2b9",
  // RockawayX USDC Yield (roxUSDCy) - morpho-blue on Ethereum, $27.5M TVL
  "roxusdcy-rockawayx": "caa9ffc0-2983-4c18-9556-4e3ad4dfe6ac",
  // ── Wave 3B Y2/Y3/Y4: verified 2026-12-07 against yields.llama.fi/pools ──
  // earnUSD - Lido Earn USD Mellow vault, Ethereum, $55.4M TVL (poolMeta "Lido
  //           earnUSD"; the on-chain token is symbol earnUSD / name "Lido Earn
  //           USD" at block 26574616 and exposes no ERC-4626 rate selector).
  "earnusd-lido": "d44f890a-3dcb-5abb-a9bf-8c4e5bb62559",
  // fxSAVE - concentrator, Ethereum, $21.4M TVL; underlying is fxSP. Supplies
  //          measured venue TVL for the nav() Tier-1 reader as a DL alternative.
  "fxsave-f-x-protocol": "ee0b7069-f8f3-4aa2-a415-728f13e6cc3d",
  // Pareto FalconX credit vault (USDC deposit, poolMeta "FalconX"), Ethereum,
  // $139.0M TVL = IdleCDO getContractValue() 139016998776231 USDC at block
  // 26574616. The only return source: virtualPrice(AA) moves only at monthly
  // settlements, so a rolling window on it misses or overcounts one.
  "aa-falconx-mev-capital": "2eb2bdf8-c3e3-5b30-8d49-8d5232294184",
  // srUSD - reservoir-protocol savings vault, Ethereum, $0.6M TVL. The share
  //         exposes no ERC-4626/exchange-rate selector at block 26574616.
  "srusd-reservoir": "402b0554-9525-40af-8703-3c59b0aa863c",
  // ONyc - OnRe native insurance-collateral pool, Solana, $249.9M TVL; the
  //        Kamino ONYC market is a separate lending venue and stays unpinned.
  "onyc-onre": "7083d6a5-e3cb-4eeb-8204-f1b735e4ecbb",
  // Midas RWA vaults (DeFiLlama lists the USDC deposit as symbol and the share
  // contract as underlying). Each underlying below is the tracked deployment.
  // mF-ONE on Ethereum, $66.6M TVL.
  "mf-one-midas": "7d491f26-a03b-4eca-ae2c-e068391b15d3",
  // mGLOBAL on Ethereum, $50.8M TVL.
  "mglobal-midas-fasanara": "4e11cab6-afe4-5785-ac9d-cf3b46dc67f7",
  // mGLO on Base, $103.8M TVL. The Robinhood Chain sibling 38cae0ab-... ($88.0M)
  // shares the deployment family but is not aggregated here.
  "mglo-midas-fasanara": "70267deb-6203-537d-b013-c861e063419c",
  // JTRSY - Anemoy Treasury Fund via centrifuge-protocol (poolMeta "JTRSY
  //         deRWA"), Ethereum, $14.3M TVL; underlying is the tracked JTRSY share.
  "jtrsy-anemoy": "99181d82-5589-4ae6-b737-594aa11ded9f",
  // steakUSDC - Steakhouse Prime USDC Morpho vault on Base, $107.3M TVL. The
  //             tracked 0xbeef0e08... vault's totalAssets was 107,207,919 USDC
  //             at Base block 67056570; the sibling Base STEAKUSDC pools
  //             81ae8812-... ($92.5M) and 7820bd3c-... ($7.8M) do not match.
  "steakusdc-steakhouse-base": "ba68527f-8ec2-4c55-827a-8f4673ae047c",
  // steakEURCV - Steakhouse EURCV Morpho vault, Ethereum, $164.6M TVL. EURCV's
  //              lending override lists the same pool, so the shared UUID keeps
  //              the vault's on-chain row from adding a second EURCV row.
  "steakeurcv-steakhouse": "d3b28212-a46b-4db8-8bb7-2c946b3cbe76",
};
