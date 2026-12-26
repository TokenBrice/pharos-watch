import {
  BLACKLIST_CONTRACT_SPECS,
  BLACKLIST_TRACKED_STABLECOIN_ID_LIST,
  type BlacklistEventFamilyId,
} from "@shared/lib/blacklist-contract-specs";
import { getResolvedBlacklistStatus } from "@shared/lib/blacklist-status";
import { isTokenizedFundId } from "@shared/lib/stablecoins/listing-governance";
import { TRACKED_META_BY_ID, TRACKED_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { isActiveStablecoinMeta } from "@shared/lib/stablecoins/status";
import { resolveTrackedContractConfigCore } from "@shared/lib/stablecoins/tracked-contract-selection";
import type { BlacklistEventType } from "@shared/types/blacklist";
import { CHAIN_META } from "@shared/types/chain-identity";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { FaqItem } from "@/lib/faq";

const CURATED_SUBHUBS = [
  ["usdt-tether", "usdt"],
  ["usdc-circle", "usdc"],
  ["paxg-paxos", "paxg"],
] as const;

const FREEZE_RELEASE_WIPE = ["blacklist", "unblacklist", "destroy"] as const;
const EVENTS_BY_FAMILY: Partial<Record<BlacklistEventFamilyId, readonly BlacklistEventType[]>> = {
  usdt: FREEZE_RELEASE_WIPE,
  usdt0: FREEZE_RELEASE_WIPE,
  "usdt-upgraded": FREEZE_RELEASE_WIPE,
  usdc: ["blacklist", "unblacklist"],
  paxg: FREEZE_RELEASE_WIPE,
};

export const FREEZEWATCH_SUBHUBS = CURATED_SUBHUBS.flatMap(([id, slug]) => {
  if (!BLACKLIST_TRACKED_STABLECOIN_ID_LIST.includes(id)) return [];
  const coin = TRACKED_META_BY_ID.get(id);
  const specs = BLACKLIST_CONTRACT_SPECS.filter((spec) => spec.stablecoinId === id);
  const symbol = specs[0]?.stablecoin;
  if (!coin || !symbol) throw new Error(`Missing FreezeWatch registry entry for ${id}`);

  const contracts = specs.map((spec) => {
    const resolved = resolveTrackedContractConfigCore(coin, spec.chainId, {
      source: spec.contractSource,
      addressOverride: spec.contractAddressOverride,
      decimalsOverride: spec.decimalsOverride,
    });
    const events = EVENTS_BY_FAMILY[spec.eventFamily];
    if (!resolved || !events) throw new Error(`Missing FreezeWatch sub-hub coverage for ${id} on ${spec.chainId}`);

    return {
      chainId: spec.chainId,
      chainName: CHAIN_META[spec.chainId].name,
      address: resolved.contractAddress,
      events,
    };
  });

  return [{ id, slug, href: `/freezewatch/${slug}/` as const, symbol, coin, contracts }];
});

export type FreezeWatchSubhubSlug = (typeof FREEZEWATCH_SUBHUBS)[number]["slug"];

export const FREEZEWATCH_SUBHUB_CONTENT = {
  usdt: {
    description: "Check recorded USDT freezes, releases and wipes. Compare Tether and USDT0 contract coverage across Ethereum, Tron and other scanned chains.",
    heading: "How Tether freezes and wipes USDT",
    facts: [
      "The Ethereum and Tron TetherToken contracts expose owner-only addBlackList, removeBlackList and destroyBlackFunds functions. Adding an address blocks outgoing transfers from that account. Removing it lifts the address restriction. Destroying blacklisted funds burns the blocked balance. The owner also holds a separate token-wide pause power. FreezeWatch indexes the address events listed below.",
      "Arbitrum and Polygon upgraded their bridged USDT contracts in place. Pharos scans both the legacy Tether event names and the indexed USDT0 names on those deployments so that their historical logs remain in scope. Avalanche uses the indexed family. On Optimism, only the separate USDT0 traded contract is scanned. Legacy bridged Optimism USDT and Binance-Peg USDT on BNB Smart Chain emit no blacklist events in the reviewed coverage.",
      "Tron’s event order matters when a restriction and a destruction affect the same account in a single block. Pharos uses confirmed block and transaction positions to resolve that sequence. Ordered transfer replay can substantiate an amount for an otherwise amountless freeze if the receipt, transfer history and surrounding balances reconcile. A Tron release with no reported amount remains unavailable for valuation.",
      "Tether International’s reserve report covers its fiat-denominated tokens together. Its disclosed Treasury bills, repurchase agreements, metals, Bitcoin and loans describe the issuer’s backing rather than funds held for a particular checked address. The report leaves banking and repo counterparties unnamed. Direct dollar redemption runs through Tether for verified customers, subject to fees and the issuer’s terms. Tether’s El Salvador authorization is recorded separately in the compliance review.",
    ],
    faq: [
      { question: "Does FreezeWatch cover USDT on Tron and Ethereum?", answer: "Yes. Both TetherToken deployments are scanned for AddedBlackList, RemovedBlackList and DestroyedBlackFunds. A Tron release can appear even when the released amount is unavailable." },
      { question: "Is releasing a USDT address the same as reversing a wipe?", answer: "A release changes the recorded blacklist state. A wipe through destroyBlackFunds burns funds on the deployment where it takes effect. The ledger records those actions separately." },
      { question: "Why can two USDT deployments on one chain have different coverage?", answer: "FreezeWatch selects contracts by address. Optimism’s current USDT0 traded deployment emits the indexed events used by the scanner. Legacy bridged Optimism USDT has no covered blacklist event surface." },
    ],
  },
  usdc: {
    description: "Check recorded USDC freezes and releases, with the six scanned Circle FiatToken contracts and what a blocklist event can establish.",
    heading: "How Circle blocks transfers on USDC",
    facts: [
      "Circle’s FiatToken implementation gives a designated blacklister the power to call blacklist and unBlacklist for individual addresses. The Ethereum review confirmed the blacklister and the separately assigned pauser through contract reads. Circle’s USDC terms reserve the right to restrict on-chain transfers. A holder-level restriction is distinct from a contract-wide pause and does not burn the address balance.",
      "Pharos subscribes to Blacklisted and UnBlacklisted on six native Circle deployments. This event family contains a freeze and a release, with no wipe event or token quantity in those logs. When event-time evidence proves that a Circle log is a zero-value mirror action, it is suppressed from the public ledger. Other USDC deployments and bridged representations sit outside this contract list. For example, a search on the scanned EVM contracts does not report restrictions on Solana’s native USDC mint.",
      "To value a recorded freeze or release, Pharos needs the account’s balances before and after the block plus the intervening transfers in execution order. The matched transfers establish the balance at the restriction itself. A failed reconciliation, missing receipt evidence or ambiguous log position leaves the value unavailable. An empty amount in the ledger cannot establish that the restricted account held zero USDC.",
      "USDC reserve custody includes the BlackRock-managed Circle Reserve Fund, whose assets are held at BNY Mellon, and cash at regulated financial institutions. The reviewed filings describe segregated accounts held for the benefit of USDC holders and restrictions on pledging or lending the reserves. They leave insolvency treatment untested in court. Eligible Circle Mint customers outside the EEA use Circle’s par redemption process. The compliance registry separately records Circle Internet Financial Europe SAS as the authorized EEA issuer under MiCA, supervised by France’s ACPR.",
    ],
    faq: [
      { question: "Does a USDC blacklist event burn the balance?", answer: "Circle’s reviewed address blocklist mechanism restricts transfers without burning the holder’s balance. The scanned FiatToken event family records Blacklisted and UnBlacklisted." },
      { question: "Why might the amount for a USDC freeze be unavailable?", answer: "The log identifies the affected account and carries no amount. Without reconciled balance and transfer evidence at the position of the event, Pharos leaves the quantity unavailable." },
      { question: "Can I check a bridged version of USDC with this table?", answer: "Use the exact network and contract address to establish scope. This table lists the six native Circle contracts whose events FreezeWatch currently scans. Separate bridged token contracts are outside that scope." },
    ],
  },
  paxg: {
    description: "Check recorded PAXG freezes, releases and wipes on the scanned Ethereum contract, with Paxos’s asset-protection role and gold custody terms.",
    heading: "How Paxos freezes PAX Gold balances",
    facts: [
      "The reviewed Ethereum proxy delegates to Paxos’s token implementation. Its asset-protection role can call freeze for a single holder or freezeBatch for multiple holders. Paxos’s terms describe restrictions and seizure, forfeiture or destruction under specified circumstances. The wipeFrozenAddress function is a separate balance-destruction action. A release restores the address’s ability to transfer remaining tokens under the contract’s rules.",
      "FreezeWatch reads both generations of the Ethereum event names, AddressFrozen and AddressUnfrozen as well as FreezeAddress and UnfreezeAddress. Both versions use FrozenAddressWiped. That log has no amount. The tracker can recover quantity only when an immediately following SupplyDecreased and zero-address transfer from the same contract name the wiped account and agree on the raw amount. Unresolved amounts remain unavailable. Paxos’s Solana mint has a reviewed freeze authority and is outside this event scan.",
      "The October 2026 reserve examination reconciled redemption assets against native minting across Ethereum, Solana, Robinhood and Base. It accounted separately for temporarily access-restricted Ethereum tokens, which remained outstanding and fully backed in that examination. This distinction matters when reading a record of an address freeze: restricted transferability and the issuer’s accounting for the underlying allocated metal are separate facts.",
      "Each PAXG represents a fine troy ounce of allocated London Good Delivery gold. Paxos Trust Company, N.A. operates under an OCC national trust charter. Brink’s Global Services and ICBC Standard Bank are named vault providers. The reserve review records segregated custody and leaves the provider-level split and rehypothecation terms undisclosed. Paxos offers eligible customers a dollar quote based on the gold market or physical redemption subject to bar minimums. The regulatory review treats PAXG’s gold-linked redemption value separately from nationally denominated payment stablecoins.",
    ],
    faq: [
      { question: "Does this PAXG history include Solana?", answer: "The ledger covers only the Ethereum proxy in the table. The registry separately identifies a freeze authority for the Solana mint, whose events are outside the scan." },
      { question: "How is a PAXG wipe different from a gold redemption?", answer: "A recorded wipe is an asset-protection event on the token contract. Gold redemption follows Paxos’s customer terms. The reserve examination separately reconciles the allocated metal and outstanding tokens, including balances temporarily restricted on Ethereum." },
      { question: "When can Pharos report the amount of PAXG wiped?", answer: "The wipe event omits the amount. Pharos needs matching supply-decrease and burn-transfer evidence immediately after the wipe on the same contract. Otherwise the amount stays unavailable." },
    ],
  },
} as const satisfies Record<FreezeWatchSubhubSlug, { description: string; heading: string; facts: readonly string[]; faq: readonly FaqItem[] }>;

export function getFreezeFreeStablecoins() {
  return TRACKED_STABLECOINS.filter(
    (coin) => isActiveStablecoinMeta(coin) && !isTokenizedFundId(coin.id) && getResolvedBlacklistStatus(coin.id) === false,
  );
}

export function getFreezeExposureQualification(coin: StablecoinMeta): string | null {
  const evidence = coin.blacklistabilityReview?.evidence ?? "";
  // shortcut: confidence lives in the review prose, use a structured field when the sidecar has one.
  return /UNRESOLVED-RESERVE:|low-confidence and unresolved|full-book exposure remains unknown/i.test(evidence)
    ? "Unresolved / low-confidence"
    : null;
}
