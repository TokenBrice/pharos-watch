When a multi-chain stablecoin breaks its peg, the failure rarely begins with a missing bank statement. More often, it begins with a compromised signing key, an unchecked mint path, a mutable proxy upgrade, or a bridge lockbox that stops honoring redemptions on one chain while the parent token stays solvent on Ethereum. Across all 345 active stablecoins tracked by Pharos (out of 475 non-delisted stablecoin records: 345 active, 79 pre-launch, 50 frozen, and 1 quarantined, excluding tokenized funds and delisted assets), every active coin carries a reviewed Mint Authority profile inside the Economic Control pillar, paired separately with Bridge Risk where cross-chain representations exist.

## Canonical, lock-and-mint, and burn-and-mint bridges compared

Multi-chain stablecoins move liquidity across blockchains through fundamentally different trust architectures. Across the 345 active stablecoins in Pharos's registry, `bridgeRouteRisk` tiers break down into eight distinct structural classes (with 64 coins carrying no separate bridge-route record):

| Bridge route class | Active coins | Trust and solvency boundary | Representative examples |
| --- | --- | --- | --- |
| Single-chain or native | 96 | No cross-chain representation; native deployment only | steakUSDC, gtUSDCp, yvUSDC-1 |
| External validated network | 65 | Third-party verifier set (e.g., LayerZero OFT, CCIP) authorizes cross-chain mint/burn | USD1, PYUSD, USDf, RLUSD, USD0 |
| Issuer-native burn-and-mint | 62 | Issuer's own attestation and burn/mint rail (e.g., Circle CCTP) retires source supply before minting | USDC, USDG, FDUSD, TUSD |
| External lock-and-mint | 40 | Third-party bridge locks canonical tokens in an escrow contract and mints wrapped IOUs | USDT, USDe, USDS, DAI representations |
| Canonical rollup bridge | 4 | Native L1-to-L2 rollup bridge inherits the destination rollup's proof and governance system | sUSDS, sDAI, LUSD, DEURO |
| Liquidity or intent route | 3 | Solvers or liquidity pools fill transfers without minting wrapped supply | DUSD, USDQ, NUSD |
| Issuer-native lock-and-mint | 2 | Issuer operates its own lockbox and cross-chain representation | wM, USDnr |
| Opaque or unknown | 9 | Cross-chain mechanism lacks complete primary-source verification | PAXG, KAU, KAG, PUSD |

The solvency difference between lock-and-mint and burn-and-mint is decisive under stress. In a **lock-and-mint** bridge, the destination token is only as good as the L1 lockbox: if an attacker drains the escrow contract or the bridge operator disappears, wrapped tokens on the destination chain become unbacked overnight even though the canonical issuer holds every dollar in reserve. That exact failure ended Multichain USDC in July 2023, documented in Pharos's [Multichain USDC case study](/learn/case-studies/multichain-usdc-2023/).

In an **issuer-native burn-and-mint** rail such as Circle's Cross-Chain Transfer Protocol (CCTP), source-chain tokens are permanently burned and the issuer's attestation service authorizes native minting on the destination chain. No third-party escrow lockbox accumulates a honeypot, though the issuer's attestation signers and message-passing contracts still constitute an operational authority surface. **External validated networks** (such as LayerZero OFT or Chainlink CCIP) sit in between: they can burn and mint directly when granted token-contract mint rights, which eliminates lockbox custody risk while introducing verifier-network, rate-limit, and executor-configuration risk.

## How Pharos separates Mint Authority from Bridge Risk

Conflating native issuance with bridge administration hides where dilution can actually occur. Pharos evaluates both inside the Economic Control pillar under two strict separation rules:

- **Native Mint Authority** covers canonical deployments and any control that can expand, relax, or replace native supply, including direct minters, facilitator buckets, proxy admins, fee or accountant setters, and governance executors. Because unbacked native minting on any chain dilutes every holder globally, Pharos applies a weakest-path rule: the least-protected durable mint or upgrade path sets the coin's authority score.
- **Bridge Risk** separately evaluates cross-chain representations, adapters, lockboxes, messaging limits, and bridge-specific administrators. One multisig can appear in both domains for different powers, but a bridge capability never compiles as global Mint Authority unless it holds unrestricted native mint power.

Every admitted economically effective path competes on a single authority-topology ladder in Pharos's [mint-authority scoring framework](/docs/mint-authority-scoring/):

| Effective authority topology | Base quality |
| --- | --- |
| Compromised authority or active unbacked-mint incident | 25 |
| Verified single EOA or one-signature path | 50 |
| Opaque or incompletely resolved controller | 60 |
| Verified multisig or governance without unavoidable delay | 65 |
| Verified multisig plus unavoidable timelock | 70 |
| Public governance or minority veto plus unavoidable timelock | 75 |
| Reviewed immutable execution with no discretionary economic power | 90 |

An enforceable economic bound preserved across every bypass and upgrade path adds 10 points. Independent external reserve-to-liability reconciliation adds up to 15 points, and prudential supervision (15 points) or attestation-only supervision (10 points) can lift total assurance credit up to 30 points, clamped once at 90. Proving that an opaque controller is a single EOA lowers its base from 60 to 50: resolving evidence makes risk visible rather than granting credit for opacity.

## Proxy upgradeability, pause switches, and hidden execution paths

Even when a token's current `mint()` function appears capped or deposit-gated, a mutable proxy contract lets its upgrade administrator replace the entire logic in a single transaction unless an unavoidable timelock stands in the way. Across Pharos's 345 active stablecoins, upgradeability splits heavily toward mutable architectures:

- **Mutable proxies (243 active coins):** 92 use `transparent-proxy`, 78 use `uups`, 69 use `custom` upgrade mechanics, 3 use `beacon` proxies, and 1 uses a `diamond` proxy.
- **Immutable contracts (97 active coins):** 97 carry an explicit `immutable` native upgradeability model.
- **No native upgradeability record (5 active coins):** `USDCx`, `xDAI`, `KAU`, `USDK`, and `KAG` have no native upgradeability record (cross-chain representation upgrades are reviewed separately under Bridge Risk rather than counted as immutable).

An immutable proxy does not prove immutable economics if a separate module, facilitator, or strategist role can mint unbacked supply or drain vault reserves. Likewise, Safe modules, guards, fallback handlers, and arbitrary-call executors must be audited alongside the headline owner address. A 3-of-5 multisig with a 48-hour timelock provides no real delay if a co-equal Safe module or unguarded role can execute immediate mints or upgrades around it.

## Lessons from recorded mint and bridge incidents

Pharos's `mintIncidents` registry preserves dated primary records of both malicious key compromises and operational mis-mints across tracked coins:

- **Compromised off-chain minter keys:** On March 22, 2026, a compromised off-chain `SERVICE_ROLE` key and unchecked mint parameters allowed an attacker to mint 80 million unbacked USR, ending Resolv USD ([USR case study](/learn/case-studies/usr-resolv-2026/)). On May 24, 2026, a compromised StablR mint and governance key enabled unbacked issuance of USDR and EURR, both now frozen.
- **Operational mis-mints:** On July 13, 2019, Tether accidentally minted 5 billion USDT during an Omni-to-Tron chain swap instead of the intended 50 million and burned the excess. On October 15, 2025, a Paxos internal transfer error minted roughly 300 trillion PYUSD before Paxos burned the erroneous supply minutes later. Even without holder loss, operational mis-mints prove the absence of hard on-chain rate limits on privileged minter addresses.
- **Collateral-accounting and proxy exploits:** Zoth's ZeUSD suffered a collateral-accounting exploit on March 1, 2025 followed by a compromised admin key performing a malicious proxy upgrade on March 21, 2025. Resupply's REUSD suffered an exchange-rate and solvency exploit in its crvUSD/wstUSR market on June 26, 2025.
- **Host-chain and bridge discontinuation:** Blast's USDB held DAI on Ethereum through a canonical yield manager, yet existed solely on Blast L2. When Blast wound down its L2 in October 2026 and closed its normal withdrawal UI with about $40.4M remaining in the canonical bridge, Blast pools went idle even though L1 bridge contracts stayed intact ([USDB Blast case study](/learn/case-studies/usdb-blast-2026/)).

## Cross-chain depeg transmission and what to monitor

Bridge and mint-authority weaknesses transmit depegs across chains in two opposite directions:

1. **Isolated destination depeg (lock-and-mint failure):** When a third-party bridge pauses or loses escrow backing, the wrapped representation on the destination chain trades at a steep discount while the canonical L1 token holds $1.00. Holders on the affected chain absorb the entire loss unless the bridge operator restores backing.
2. **Global dilution (native mint compromise):** When an unrestricted native minter or burn-and-mint bridge endpoint is compromised on any single chain, newly minted tokens sell immediately into cross-chain DEX liquidity and arbitrage rails, dragging down the peg across every chain simultaneously until the issuer freezes stolen balances or absorbs the deficit.

When reviewing any multi-chain stablecoin on Pharos, open the **Control** section on its profile alongside the [Safety Scores](/safety-scores/) board and [FreezeWatch](/freezewatch/). Check three concrete facts: which chains hold native versus bridged supply, whether the weakest minter or proxy admin is bounded by a multisig plus unavoidable timelock, and whether external reconciliation verifies total supply across every deployment rather than one flagship chain.
