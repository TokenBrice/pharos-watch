import {
  BLACKLIST_STABLECOINS,
  type BlacklistStablecoin,
  type BlacklistEventType,
} from "@shared/types/blacklist";
import {
  BLACKLIST_CONTRACT_SPECS,
  type BlacklistContractSpec,
  type BlacklistEventFamilyId,
  type BlacklistTrackedChainId,
} from "@shared/lib/blacklist-contract-specs";
import { requireChainConfig, type ChainConfig } from "./chain-config";
import { resolveRequiredTrackedContractConfig } from "./tracked-contract-resolution";

export interface ContractEventConfig {
  configKey: string;
  chain: ChainConfig;
  stablecoinId: string;
  stablecoin: BlacklistStablecoin;
  contractAddress: string;
  decimals: number;        // Token decimals (6 for USDC/USDT/XAUT, 18 for PAXG)
  startBlock?: number;     // Optional deployment/start block for initial sync bootstrapping
  /** Inclusive contiguous bootstrap windows from `startBlock`; see BlacklistContractSpec. */
  bootstrapWindows?: readonly (readonly [number, number])[];
  /** When true on Tron, bootstrap from `startBlock` (and optional `bootstrapWindows`) via JSON-RPC. */
  tronRpcBootstrap?: boolean;
  events: BlacklistEventDef[];
}

export interface BlacklistIndexedTopicFilter {
  readonly index: 1 | 2;
  readonly value: string;
}

export interface BlacklistTopicQuery {
  readonly topicHash: string;
  readonly indexedTopic?: BlacklistIndexedTopicFilter;
}

export interface BlacklistEventDef {
  signature: string;     // Human-readable event signature
  topicHash: string;     // Keccak256 of the event signature
  /** Optional exact indexed-topic predicate (e.g. OpenZeppelin AccessControl role hash
   *  in topics[1]). Explorer and RPC queries filter on this topic slot, and local log
   *  matching requires exact case-insensitive equality on `topics[index]`. */
  indexedTopicFilter?: BlacklistIndexedTopicFilter;
  eventType: BlacklistEventType;
  hasAmount: boolean;
  addressTopicIndex?: number;  // EVM: which topics[] slot holds the affected address (default 1)
  addressDataIndex?: number;   // EVM: which 32-byte data slot holds the affected address
  addressArrayData?: boolean;  // EVM: event data is ABI-encoded address[]; emits one row per address
  amountTopicIndex?: number;   // EVM: which topics[] slot holds an indexed uint256 amount
  amountDataIndex?: number;    // EVM: which 32-byte data slot holds a non-indexed uint256 amount
  tronResultKey?: string;      // Tron: which result key holds the affected address
  tronAmountKey?: string;      // Tron: which result key holds the amount
  tronBoolKey?: string;        // Tron: which result key holds the direction bool when eventTypeFromDataBoolIndex is set
  /** When set, the uint8/bool at this 32-byte data slot decides whether this
   *  event means 'blacklist' (non-zero) or 'unblacklist' (zero). Overrides
   *  `eventType` for the produced row. */
  eventTypeFromDataBoolIndex?: number;
}

const BLACKLIST_CHAIN_CONFIGS: Record<BlacklistTrackedChainId, ChainConfig> = {
  ethereum: requireChainConfig("ethereum"),
  arbitrum: requireChainConfig("arbitrum"),
  base: requireChainConfig("base"),
  optimism: requireChainConfig("optimism"),
  polygon: requireChainConfig("polygon"),
  avalanche: requireChainConfig("avalanche"),
  bsc: requireChainConfig("bsc"),
  gnosis: requireChainConfig("gnosis"),
  tron: requireChainConfig("tron"),
  arc: requireChainConfig("arc"),
  celo: requireChainConfig("celo"),
  ink: requireChainConfig("ink"),
  linea: requireChainConfig("linea"),
  mantle: requireChainConfig("mantle"),
  plasma: requireChainConfig("plasma"),
  robinhood: requireChainConfig("robinhood"),
  xlayer: requireChainConfig("xlayer"),
};

// --- Event topic hashes (Keccak256) ---

// USDC events
const USDC_BLACKLISTED_TOPIC = "0xffa4e6181777692565cf28528fc88fd1516ea86b56da075235fa575af6a4b855"; // Blacklisted(address)
const USDC_UNBLACKLISTED_TOPIC = "0x117e3210bb9aa7d9baff172026820255c6f6c30ba8999d1c2fd88e2848137c4e"; // UnBlacklisted(address)

// USDT legacy events (Ethereum, Tron, and historical pre-USDT0 implementations)
const USDT_ADDED_BLACKLIST_TOPIC = "0x42e160154868087d6bfdc0ca23d96a1c1cfa32f1b72ba9ba27b69b98a0d819dc"; // AddedBlackList(address)
const USDT_REMOVED_BLACKLIST_TOPIC = "0xd7e9ec6e6ecd65492dce6bf513cd6867560d49544421d0783ddf06e76c24470c"; // RemovedBlackList(address)
const USDT_DESTROYED_FUNDS_TOPIC = "0x61e6e66b0d6339b2980aecc6ccc0039736791f0ccde9ed512e789a7fbdd698c6"; // DestroyedBlackFunds(address,uint256)

// USDT0 events (new Tether L2 contract: WithBlockedList + TetherToken, uses indexed address)
const USDT0_BLOCK_PLACED_TOPIC = "0x406bbf2d8d145125adf1198d2cf8a67c66cc4bb0ab01c37dccd4f7c0aae1e7c7"; // BlockPlaced(address indexed)
const USDT0_BLOCK_RELEASED_TOPIC = "0x665918c9e02eb2fd85acca3969cb054fc84c138e60ec4af22ab6ef2fd4c93c27"; // BlockReleased(address indexed)
const USDT0_DESTROYED_FUNDS_TOPIC = "0x6a2859ae7902313752498feb80a014e6e7275fe964c79aa965db815db1c7f1e9"; // DestroyedBlockedFunds(address indexed,uint256)

function addressEvent(signature: string, topicHash: string, eventType: BlacklistEventType): BlacklistEventDef {
  return { signature, topicHash, eventType, hasAmount: false };
}

// --- USDC event definitions ---

const USDC_EVENT_FAMILY: readonly BlacklistEventDef[] = [
  addressEvent("Blacklisted(address)", USDC_BLACKLISTED_TOPIC, "blacklist"),
  addressEvent("UnBlacklisted(address)", USDC_UNBLACKLISTED_TOPIC, "unblacklist"),
];

// --- USDT event definitions ---

const USDT_EVENT_FAMILY: readonly BlacklistEventDef[] = [
  addressEvent("AddedBlackList(address)", USDT_ADDED_BLACKLIST_TOPIC, "blacklist"),
  addressEvent("RemovedBlackList(address)", USDT_REMOVED_BLACKLIST_TOPIC, "unblacklist"),
  {
    signature: "DestroyedBlackFunds(address,uint256)",
    topicHash: USDT_DESTROYED_FUNDS_TOPIC,
    eventType: "destroy",
    hasAmount: true,
  },
];

// --- USDT0 event definitions (Arbitrum and other USDT0-upgraded L2s) ---
// These use indexed address params, so the address is in topics[1] not data.

const USDT0_EVENT_FAMILY: readonly BlacklistEventDef[] = [
  addressEvent("BlockPlaced(address)", USDT0_BLOCK_PLACED_TOPIC, "blacklist"),
  addressEvent("BlockReleased(address)", USDT0_BLOCK_RELEASED_TOPIC, "unblacklist"),
  {
    signature: "DestroyedBlockedFunds(address,uint256)",
    topicHash: USDT0_DESTROYED_FUNDS_TOPIC,
    eventType: "destroy",
    hasAmount: true,
  },
];

// Combined: listen for both legacy and USDT0 events on chains where
// the old bridged USDT was upgraded in-place to USDT0 (Arbitrum, Polygon)
const USDT_UPGRADED_EVENT_FAMILY: readonly BlacklistEventDef[] = [
  ...USDT_EVENT_FAMILY,
  ...USDT0_EVENT_FAMILY,
];

// --- PAXG event definitions ---
// AddressFrozen/AddressUnfrozen/FrozenAddressWiped — address is indexed (in topics[1])

const PAXG_FROZEN_TOPIC = "0x90811a8edd3b3c17eeaefffc17f639cc69145d41a359c9843994dc2538203690"; // AddressFrozen(address)
const PAXG_UNFROZEN_TOPIC = "0xc3776b472ebf54114339eec9e4dc924e7ce307a97f5c1ee72b6d474e6e5e8b7c"; // AddressUnfrozen(address)
const PAXG_WIPED_TOPIC = "0xfc5960f1c5a5d2b60f031bf534af053b1bf7d9881989afaeb8b1d164db23aede"; // FrozenAddressWiped(address)

// --- pyUSD event definitions (Paxos PaxosTokenV2 contract) ---
// FreezeAddress/UnfreezeAddress/FrozenAddressWiped — address is indexed (in topics[1])

const PYUSD_FREEZE_TOPIC = "0x1aa660498c83ea285bc55e4cfc00afcaa7120798db87b74f3c0d7c6e001bc392"; // FreezeAddress(address)
const PYUSD_UNFREEZE_TOPIC = "0x150465b020dfc06a59269da94ed66db9b65a516cf4fdd5f583b0f12752339bbe"; // UnfreezeAddress(address)
const PYUSD_WIPED_TOPIC = PAXG_WIPED_TOPIC; // FrozenAddressWiped(address) — same signature as PAXG

const PYUSD_EVENT_FAMILY: readonly BlacklistEventDef[] = [
  addressEvent("FreezeAddress(address)", PYUSD_FREEZE_TOPIC, "blacklist"),
  addressEvent("UnfreezeAddress(address)", PYUSD_UNFREEZE_TOPIC, "unblacklist"),
  {
    signature: "FrozenAddressWiped(address)",
    topicHash: PYUSD_WIPED_TOPIC,
    eventType: "destroy",
    hasAmount: false, // Amountless wipe: unavailable without exact event-position evidence.
  },
];

// PAXG upgraded to the current Paxos freeze names. Retain both historical
// address-freeze topics; FrozenAddressWiped is shared and must appear only once.
const PAXG_EVENT_FAMILY: readonly BlacklistEventDef[] = [
  addressEvent("AddressFrozen(address)", PAXG_FROZEN_TOPIC, "blacklist"),
  addressEvent("AddressUnfrozen(address)", PAXG_UNFROZEN_TOPIC, "unblacklist"),
  ...PYUSD_EVENT_FAMILY,
];

// --- USD1 event definitions (World Liberty Financial Stablecoin contract) ---
// Freeze(address indexed caller, address indexed account) / Unfreeze — affected address in topics[2]

const USD1_FREEZE_TOPIC = "0x51d18786e9cb144f87d46e7b796309ea84c7c687d91e09c97f051eacf59bc528"; // Freeze(address,address)
const USD1_UNFREEZE_TOPIC = "0x4f3ab9ff0cc4f039268532098e01239544b0420171876e36889d01c62c784c79"; // Unfreeze(address,address)
const WLFI_FROZEN_DRAINED_TOPIC = "0x76fa81ac53e82d7102caacc3866ae3ca5684caa4c24d995ff4d76ce8a10fbfef"; // FrozenAccountDrained(address,address,uint256)
const WLFI_FROZEN_REALLOCATED_TOPIC = "0x10aa54b8d21641b161adf6251c11512c46fcf822feaf6f66057c006dc29def4a"; // FrozenFundsReallocated(address,address,address,uint256)

const DUAL_INDEX_FREEZE_EVENT_FAMILY: readonly BlacklistEventDef[] = [
  {
    signature: "Freeze(address,address)",
    topicHash: USD1_FREEZE_TOPIC,
    eventType: "blacklist",
    hasAmount: false,
    addressTopicIndex: 2,
    tronResultKey: "account",
  },
  {
    signature: "Unfreeze(address,address)",
    topicHash: USD1_UNFREEZE_TOPIC,
    eventType: "unblacklist",
    hasAmount: false,
    addressTopicIndex: 2,
    tronResultKey: "account",
  },
];

/** WLFI-specific destroy events that live only on the USD1/U contracts, not on
 * shared dual-index-freeze implementations (FDUSD on Arbitrum, EURI). */
const WLFI_FREEZE_DESTROY_EVENTS: readonly BlacklistEventDef[] = [
  {
    signature: "FrozenAccountDrained(address,address,uint256)",
    topicHash: WLFI_FROZEN_DRAINED_TOPIC,
    eventType: "destroy",
    hasAmount: true,
    addressTopicIndex: 2,
    amountDataIndex: 0,
    tronResultKey: "account",
    tronAmountKey: "amount",
  },
  {
    signature: "FrozenFundsReallocated(address,address,address,uint256)",
    topicHash: WLFI_FROZEN_REALLOCATED_TOPIC,
    eventType: "destroy",
    hasAmount: true,
    addressTopicIndex: 2,
    amountDataIndex: 0,
    tronResultKey: "account",
    tronAmountKey: "amount",
  },
];

// USD1 (WLFI) is the sole consumer of the full freeze+destroy family. FDUSD,
// EURI, and U reuse only the freeze half (DUAL_INDEX_FREEZE_EVENT_FAMILY)
// because their implementations don't emit FrozenAccountDrained or
// FrozenFundsReallocated.
const USD1_EVENT_FAMILY: readonly BlacklistEventDef[] = [
  ...DUAL_INDEX_FREEZE_EVENT_FAMILY,
  ...WLFI_FREEZE_DESTROY_EVENTS,
];

// StablecoinV3's recoverFrozenFunds moves a frozen balance to the token owner. Supply
// does not change, so it is a destroy only in the FrozenFundsReallocated sense: the
// frozen account loses the tokens.
const FDUSD_RECOVERY_EVENT_FAMILY: readonly BlacklistEventDef[] = [
  ...DUAL_INDEX_FREEZE_EVENT_FAMILY,
  {
    signature: "FrozenFundsRecovered(address,address,uint256)",
    topicHash: "0xedcd49030ac6d3af7cca7623917ba88f408bb1e8fa6980db52293707ef6c4601",
    eventType: "destroy",
    hasAmount: true,
    addressTopicIndex: 2,
    amountDataIndex: 0,
  },
];

// --- RLUSD event definitions (Ripple StablecoinUpgradeableV2 contract) ---
// AccountPaused/AccountUnpaused — affected address is non-indexed in data

const RLUSD_ACCOUNT_PAUSED_TOPIC = "0xae7f60c1b8f645c3beffeb531169cbc446874bbf247698325318879ac850c346"; // AccountPaused(address)
const RLUSD_ACCOUNT_UNPAUSED_TOPIC = "0x0c18efbde61ac471ead6960a3f1097735c68ecdb685ae8e2a108c28385399a65"; // AccountUnpaused(address)

const RLUSD_EVENT_FAMILY: readonly BlacklistEventDef[] = [
  addressEvent("AccountPaused(address)", RLUSD_ACCOUNT_PAUSED_TOPIC, "blacklist"),
  addressEvent("AccountUnpaused(address)", RLUSD_ACCOUNT_UNPAUSED_TOPIC, "unblacklist"),
];

// --- USDTB event definitions (Anchorage / Ethena USDtb contract) ---
// AccountsBlocked/AccountsUnblocked — event data is a dynamic address[].

const USDTB_ACCOUNTS_BLOCKED_TOPIC = "0x5444f9841c04ce78987f28701fa07fc4c112840c1c8439e8f52bda50c3788a87"; // AccountsBlocked(address[])
const USDTB_ACCOUNTS_UNBLOCKED_TOPIC = "0x4a637dd1cd99ae43d353009d0ffbc16b05cc69808b819ebf852c68ea47b34dd4"; // AccountsUnblocked(address[])

const USDTB_EVENT_FAMILY: readonly BlacklistEventDef[] = [
  {
    signature: "AccountsBlocked(address[])",
    topicHash: USDTB_ACCOUNTS_BLOCKED_TOPIC,
    eventType: "blacklist",
    hasAmount: false,
    addressArrayData: true,
  },
  {
    signature: "AccountsUnblocked(address[])",
    topicHash: USDTB_ACCOUNTS_UNBLOCKED_TOPIC,
    eventType: "unblacklist",
    hasAmount: false,
    addressArrayData: true,
  },
];

// --- A7A5 event definitions (Old Vector RUB-backed token) ---
// Blacklisted/DeBlacklisted addresses are non-indexed in event data.

const A7A5_DEBLACKLISTED_TOPIC = "0x8e6c9e5ceff66044a0b27759779a9be2e7c99655252b235ff3f754efb6b8a616"; // DeBlacklisted(address)

const A7A5_EVENT_FAMILY: readonly BlacklistEventDef[] = [
  {
    signature: "Blacklisted(address)",
    topicHash: USDC_BLACKLISTED_TOPIC,
    eventType: "blacklist",
    hasAmount: false,
    addressDataIndex: 0,
    tronResultKey: "token",
  },
  {
    signature: "DeBlacklisted(address)",
    topicHash: A7A5_DEBLACKLISTED_TOPIC,
    eventType: "unblacklist",
    hasAmount: false,
    addressDataIndex: 0,
    tronResultKey: "token",
  },
  {
    signature: "DestroyedBlackFunds(address,uint256)",
    topicHash: USDT_DESTROYED_FUNDS_TOPIC,
    eventType: "destroy",
    hasAmount: true,
    addressDataIndex: 0,
    amountDataIndex: 1,
    tronResultKey: "user",
  },
];

// --- AccountFrozen/AccountUnfrozen event definitions (Agora AUSD) ---

const ACCOUNT_FROZEN_TOPIC = "0x4f2a367e694e71282f29ab5eaa04c4c0be45ac5bf2ca74fb67068b98bdc2887d"; // AccountFrozen(address)
const ACCOUNT_UNFROZEN_TOPIC = "0xf915cd9fe234de6e8d3afe7bf2388d35b2b6d48e8c629a24602019bde79c213a"; // AccountUnfrozen(address)

const ACCOUNT_FREEZE_EVENT_FAMILY: readonly BlacklistEventDef[] = [
  addressEvent("AccountFrozen(address)", ACCOUNT_FROZEN_TOPIC, "blacklist"),
  addressEvent("AccountUnfrozen(address)", ACCOUNT_UNFROZEN_TOPIC, "unblacklist"),
];

// --- FRXUSD (Frax USD) freeze event definitions ---
// Verified ABI on implementation 0x0000000048d2c8baf31742f6765383278bada4d5
// (behind TransparentUpgradeableProxy 0xcacd6fd266af91b8aed52accc382b4e165586e29)
// emits AccountFrozen(address) / AccountThawed(address) — both with the address
// param as NON-INDEXED (in data[0]). The AccountFrozen topic hash matches the
// Agora AUSD family (same signature, indexed-ness does not affect keccak), but
// the unfreeze event uses AccountThawed instead of AccountUnfrozen, so a
// distinct topic constant is required.

const ACCOUNT_THAWED_TOPIC = "0x74bb8c2778db9c683c274e7bfdcb56dba4f1c737411c8182363097eec281eea4"; // AccountThawed(address)

const FRAX_FREEZE_FAMILY: readonly BlacklistEventDef[] = [
  {
    signature: "AccountFrozen(address)",
    topicHash: ACCOUNT_FROZEN_TOPIC,
    eventType: "blacklist",
    hasAmount: false,
    addressDataIndex: 0,
  },
  {
    signature: "AccountThawed(address)",
    topicHash: ACCOUNT_THAWED_TOPIC,
    eventType: "unblacklist",
    hasAmount: false,
    addressDataIndex: 0,
  },
];

// --- OpenEden / tokenized issuer account ban events ---

const ACCOUNT_BANNED_TOPIC = "0xf5ccd95e2294edead25b59a71c189b3543cffbde2ec0d763800bdcc8807c7c3e"; // AccountBanned(address)
const ACCOUNT_UNBANNED_TOPIC = "0xc98af8f4ec4ddc4c9cd83aa9d9adbf34053062dc51ad93a562c787c2cc5dbc47"; // AccountUnbanned(address)

const ACCOUNT_BAN_EVENT_FAMILY: readonly BlacklistEventDef[] = [
  addressEvent("AccountBanned(address)", ACCOUNT_BANNED_TOPIC, "blacklist"),
  addressEvent("AccountUnbanned(address)", ACCOUNT_UNBANNED_TOPIC, "unblacklist"),
];

// --- Hex Trust blacklist events ---

const HEX_TRUST_ADDED_BLACKLIST_TOPIC = "0x86c048150dfc5def3c35f7bc81582956dd964e56d8c028c9f4f5e978bb203c31"; // AddedBlacklist(address)
const HEX_TRUST_REMOVED_BLACKLIST_TOPIC = "0x90792cb7177eb70be35a14e39400d4143370da97f528237fd2b069e408ca68fb"; // RemovedBlacklist(address)

const ADDED_REMOVED_BLACKLIST_EVENT_FAMILY: readonly BlacklistEventDef[] = [
  addressEvent("AddedBlacklist(address)", HEX_TRUST_ADDED_BLACKLIST_TOPIC, "blacklist"),
  addressEvent("RemovedBlacklist(address)", HEX_TRUST_REMOVED_BLACKLIST_TOPIC, "unblacklist"),
];

const ADDED_TO_DENY_LIST_TOPIC = "0x02dd2f2ab1d45714c6f178e8ff8c5594023ec5d134bb99bbb230adabdb718c05"; // AddedToDenyList(address[])
const REMOVED_FROM_DENY_LIST_TOPIC = "0xfe849628f690f8527fe506998b4ddf44a5b11ecb3ec64257db0951b62d9a4f38"; // RemovedFromDenyList(address[])

const DENY_LIST_EVENT_FAMILY: readonly BlacklistEventDef[] = [
  {
    signature: "AddedToDenyList(address[])",
    topicHash: ADDED_TO_DENY_LIST_TOPIC,
    eventType: "blacklist",
    hasAmount: false,
    addressArrayData: true,
  },
  {
    signature: "RemovedFromDenyList(address[])",
    topicHash: REMOVED_FROM_DENY_LIST_TOPIC,
    eventType: "unblacklist",
    hasAmount: false,
    addressArrayData: true,
  },
];

// --- Tokenised GBP ban events ---

const BANNED_TOPIC = "0x30d1df1214d91553408ca5384ce29e10e5866af8423c628be22860e41fb81005"; // Banned(address)
const UNBANNED_TOPIC = "0xb39966eac8a0ae96284afcbb1a1e8eb366677548a09cf1bf773b39b26bedd234"; // UnBanned(address)

const BANNED_EVENT_FAMILY: readonly BlacklistEventDef[] = [
  addressEvent("Banned(address)", BANNED_TOPIC, "blacklist"),
  addressEvent("UnBanned(address)", UNBANNED_TOPIC, "unblacklist"),
];

// --- Securitize / BUIDL seize-only events ---

const SECURITIZE_SEIZE_TOPIC = "0x5068c48f7f290ce2b8d555bd28014be9f312999bb621037ea3e9fc86335a21d7"; // Seize(address,address,uint256,string)
const SECURITIZE_OMNIBUS_SEIZE_TOPIC = "0x5c719d01bb88860dfca685ad3818d8b61a083caaf8f68abe6fa0fba4e40e33a9"; // OmnibusSeize(address,address,uint256,string,uint8)

const SECURITIZE_SEIZE_EVENT_FAMILY: readonly BlacklistEventDef[] = [
  {
    signature: "Seize(address,address,uint256,string)",
    topicHash: SECURITIZE_SEIZE_TOPIC,
    eventType: "destroy",
    hasAmount: true,
    addressTopicIndex: 1, // from (victim)
    amountDataIndex: 0,   // value occupies the first 32-byte data slot (reason follows as dynamic tail)
  },
  {
    signature: "OmnibusSeize(address,address,uint256,string,uint8)",
    topicHash: SECURITIZE_OMNIBUS_SEIZE_TOPIC,
    eventType: "destroy",
    hasAmount: true,
    addressDataIndex: 0,
    amountDataIndex: 1,
  },
];

// --- Societe Generale Forge (EURCV) event definitions ---
// Verified implementation ABI (0xdd97c532fe49726111d0db1a34982128cd24a200,
// behind ERC1967Proxy 0x5f7827fdeb7c20b443265fc2f40845b715385ff2) emits batch
// AddressesFrozen(address[]) / AddressesUnFrozen(address[]) events (note the
// capital F in UnFrozen — differs from the plan's assumed AddressesUnfrozen).

const SOCGEN_ADDRESSES_FROZEN_TOPIC = "0x07381cac78ed3e2aa4d96e0d2c80e39d1c2fff09d8f6f079fa7249b553f45425"; // AddressesFrozen(address[])
const SOCGEN_ADDRESSES_UNFROZEN_TOPIC = "0xb474664863a35c00b84f99fe9155ea67676b17495d6f9d6b0277787801f77a45"; // AddressesUnFrozen(address[])

const SOCGEN_FREEZE_FAMILY: readonly BlacklistEventDef[] = [
  {
    signature: "AddressesFrozen(address[])",
    topicHash: SOCGEN_ADDRESSES_FROZEN_TOPIC,
    eventType: "blacklist",
    hasAmount: false,
    addressArrayData: true,
  },
  {
    signature: "AddressesUnFrozen(address[])",
    topicHash: SOCGEN_ADDRESSES_UNFROZEN_TOPIC,
    eventType: "unblacklist",
    hasAmount: false,
    addressArrayData: true,
  },
];

// --- Neutrl (NUSD) event definitions ---
// Verified ABI on 0xe556aba6fe6036275ec1f87eda296be72c811bce emits separate
// AddedToDenylist(address indexed) / RemovedFromDenylist(address indexed)
// events — no bool discriminator, no amount payload.

const NEUTRL_ADDED_TO_DENYLIST_TOPIC = "0x8d6233ac6005c4f3eaa99b3aebdbe7ad15476dd961858142c4080952392f979d"; // AddedToDenylist(address)
const NEUTRL_REMOVED_FROM_DENYLIST_TOPIC = "0x29e32a16a9d465ee92796d9fc7e93d2a9ab78cdc803298df7ed84b52d19cd42f"; // RemovedFromDenylist(address)

const NEUTRL_DENYLIST_FAMILY: readonly BlacklistEventDef[] = [
  addressEvent("AddedToDenylist(address)", NEUTRL_ADDED_TO_DENYLIST_TOPIC, "blacklist"),
  addressEvent("RemovedFromDenylist(address)", NEUTRL_REMOVED_FROM_DENYLIST_TOPIC, "unblacklist"),
];

// --- Fidelity Digital Dollar (FIDD) event definitions ---
// Verified implementation ABI (0x8ae9cb3d9095da33555494110f567e3d974c6753,
// behind ERC1967Proxy 0x7c135549504245b5eae64fc0e99fa5ebabb8e35d) emits
// TransferRestrictionImposed(address indexed) / TransferRestrictionRemoved(
// address indexed) — not the AccountRestricted / AccountUnrestricted names
// anticipated in the plan. Address is indexed, so default topics[1] applies.

const FIDELITY_RESTRICTED_TOPIC = "0x31180c9d9d89196003f30f7b6643004f76e5feb146dbf10ae71764a88cfed5ef"; // TransferRestrictionImposed(address)
const FIDELITY_UNRESTRICTED_TOPIC = "0x1c425db0931b7efc6b31b2491db198b75f20cfd6885f51c35f5f2a5495ef4619"; // TransferRestrictionRemoved(address)

const FIDELITY_RESTRICTION_FAMILY: readonly BlacklistEventDef[] = [
  addressEvent("TransferRestrictionImposed(address)", FIDELITY_RESTRICTED_TOPIC, "blacklist"),
  addressEvent("TransferRestrictionRemoved(address)", FIDELITY_UNRESTRICTED_TOPIC, "unblacklist"),
];

// --- TrueUSD (TUSD) event definitions ---
// Blacklisted(address indexed account, bool isBlacklisted) — single event for
// both directions; the bool at data slot 0 disambiguates add vs remove via the
// eventTypeFromDataBoolIndex hook.
// DestroyedBlackFunds(address indexed _blackListedUser, uint256 _balance) —
// same topic hash as the USDT legacy family (signature matches; indexed-ness
// does not affect keccak); parser extracts the address from topics[1] when
// topics.length > 1.

const TRUEUSD_BLACKLISTED_TOPIC = "0xcf3473b85df1594d47b6958f29a32bea0abff9dd68296f7bf33443646793cfd8"; // Blacklisted(address,bool)

const TRUEUSD_EVENT_FAMILY: readonly BlacklistEventDef[] = [
  {
    signature: "Blacklisted(address,bool)",
    topicHash: TRUEUSD_BLACKLISTED_TOPIC,
    eventType: "blacklist", // fallback — actual direction resolved from bool slot
    hasAmount: false,
    addressTopicIndex: 1,
    eventTypeFromDataBoolIndex: 0,
    tronResultKey: "account",
    tronBoolKey: "isBlacklisted",
  },
  {
    signature: "DestroyedBlackFunds(address,uint256)",
    topicHash: USDT_DESTROYED_FUNDS_TOPIC,
    eventType: "destroy",
    hasAmount: true,
    addressTopicIndex: 1,
    amountDataIndex: 0,
    tronResultKey: "_blackListedUser",
  },
];

// --- JPYC (CENTRE-fork) event definitions ---
// FiatTokenV1 implementation (ETH 0xafac17fc3936a29ca2d2787ced3c5d1c52007d2e, behind ERC1967Proxy)
// emits Blocklisted(address indexed) / UnBlocklisted(address indexed) — distinct from USDC's
// Blacklisted/UnBlacklisted (note the 'ock' vs 'ack' spelling difference) so the keccak differs.

const JPYC_BLOCKLISTED_TOPIC = "0x917c251bb231c4b997a420bebe47edad5c20e70715da16c38e9b2e172e44ab92"; // Blocklisted(address)
const JPYC_UNBLOCKLISTED_TOPIC = "0xbc3fe0fc667d12a7a22748747f024a7d971127ffc48f6622675d3e97a2591a51"; // UnBlocklisted(address)

const CENTRE_BLOCKLISTED_FAMILY: readonly BlacklistEventDef[] = [
  addressEvent("Blocklisted(address)", JPYC_BLOCKLISTED_TOPIC, "blacklist"),
  addressEvent("UnBlocklisted(address)", JPYC_UNBLOCKLISTED_TOPIC, "unblacklist"),
];

// --- Falcon USD (USDf) event definitions ---
// Verified implementation ABI emits AddressRestrictionSet(address indexed,bool):
// account address in topics[1] and direction bool at data slot 0 resolved via
// eventTypeFromDataBoolIndex (true -> blacklist, false -> unblacklist).

const FALCON_ADDRESS_RESTRICTION_SET_TOPIC =
  "0xf28feb0f201748ef16ccc442dd23ba17ae3e2957006c4e351a718bcd5f65d516"; // AddressRestrictionSet(address,bool)

const FALCON_RESTRICTION_FAMILY: readonly BlacklistEventDef[] = [
  {
    signature: "AddressRestrictionSet(address,bool)",
    topicHash: FALCON_ADDRESS_RESTRICTION_SET_TOPIC,
    eventType: "blacklist", // fallback — actual direction resolved from bool slot
    hasAmount: false,
    addressTopicIndex: 1,
    eventTypeFromDataBoolIndex: 0,
  },
];

// --- Usual USD0 event definitions ---
// Verified Ethereum implementation emits Blacklist(address) / UnBlacklist(address)
// with the account unindexed in data word 0 (topics carry only topic0).

const USUAL_BLACKLIST_TOPIC = "0x7811ed4e4b787e4f0f046ffb4a5ec1e064b0eb6d191ffabb66270ed8be89b325"; // Blacklist(address)
const USUAL_UNBLACKLIST_TOPIC = "0xc653d95790bb2472667b557ef27642a37cac57b69d6d5fddcaacef8f62589dcb"; // UnBlacklist(address)

const USUAL_BLACKLIST_FAMILY: readonly BlacklistEventDef[] = [
  { signature: "Blacklist(address)", topicHash: USUAL_BLACKLIST_TOPIC, eventType: "blacklist", hasAmount: false, addressDataIndex: 0 },
  { signature: "UnBlacklist(address)", topicHash: USUAL_UNBLACKLIST_TOPIC, eventType: "unblacklist", hasAmount: false, addressDataIndex: 0 },
];

// --- Ethena StakedUSDeV2 (sUSDe) role-filtered event definitions ---
// Verified non-proxy contract 0x9d39a5de30e57443bff2a8307a4256c8797a3497 inherits
// OpenZeppelin AccessControl: addToBlacklist/removeFromBlacklist emit
// RoleGranted/RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender).
// Filter strictly on topics[1] === keccak256("FULL_RESTRICTED_STAKER_ROLE") with account in topics[2].
// LockedAmountRedistributed under destroy is intentionally deferred per owner decision D4
// pending owner wording lock.

const ETHENA_ROLE_GRANTED_TOPIC = "0x2f8788117e7eff1d82e926ec794901d17c78024a50270940304540a733656f0d"; // RoleGranted(bytes32,address,address)
const ETHENA_ROLE_REVOKED_TOPIC = "0xf6391f5c32d9c69d2a47ea670b442974b53935d1edc7fd64eb21e047a839171b"; // RoleRevoked(bytes32,address,address)
export const ETHENA_FULL_RESTRICTED_STAKER_ROLE =
  "0x0a4af4bcc1942295207d9f047442ebdae6170a6e324850f758b14cf99b65c3bd"; // keccak256("FULL_RESTRICTED_STAKER_ROLE")

const ETHENA_RESTRICTED_STAKER_FAMILY: readonly BlacklistEventDef[] = [
  {
    signature: "RoleGranted(bytes32,address,address)",
    topicHash: ETHENA_ROLE_GRANTED_TOPIC,
    indexedTopicFilter: { index: 1, value: ETHENA_FULL_RESTRICTED_STAKER_ROLE },
    eventType: "blacklist",
    hasAmount: false,
    addressTopicIndex: 2,
  },
  {
    signature: "RoleRevoked(bytes32,address,address)",
    topicHash: ETHENA_ROLE_REVOKED_TOPIC,
    indexedTopicFilter: { index: 1, value: ETHENA_FULL_RESTRICTED_STAKER_ROLE },
    eventType: "unblacklist",
    hasAmount: false,
    addressTopicIndex: 2,
  },
];

const ADDRESS_UNBLOCKLISTED: BlacklistEventDef = {
  signature: "AddressUnblocklisted(address)",
  topicHash: "0x6aa12fece129abcce316cbd448229b1720b8441f5f3e228c9ce0b71a2f21b829",
  eventType: "unblacklist",
  addressTopicIndex: 1,
  hasAmount: false,
};

// --- Ethena LayerZero OFT blacklist family (USDtb L2s, sUSDe L2s) ---
// RedistributeFunds(address,uint256) is intentionally held out under Owner Decision D4.
const ETHENA_OFT_BLACKLIST_FAMILY: readonly BlacklistEventDef[] = [
  {
    signature: "BlackListUpdated(address,bool)",
    topicHash: "0x0baadf7b35b83c7d3a00874b5406dca58c60d0ff7d8c825ad02ec55484beb455",
    eventType: "blacklist",
    hasAmount: false,
    addressTopicIndex: 1,
    eventTypeFromDataBoolIndex: 0,
  },
];

// --- BlacklistUpdated(address indexed, bool) family (USDai Arbitrum, USDat BSC/XLayer) ---
const BLACKLIST_UPDATED_BOOL_FAMILY: readonly BlacklistEventDef[] = [
  {
    signature: "BlacklistUpdated(address,bool)",
    topicHash: "0x6a12b3df6cba4203bd7fd06b816789f87de8c594299aed5717ae070fac781bac",
    eventType: "blacklist",
    hasAmount: false,
    addressTopicIndex: 1,
    eventTypeFromDataBoolIndex: 0,
  },
];

// --- M0 Extension freeze family (PYUSDx, USDat Eth, MUSD) ---
// Frozen/Unfrozen carry a uint256 timestamp in data[0], not an amount.
// ForcedTransfer(address,address,address,uint256) is held out pending Operator classification.
const M0_EXTENSION_FREEZE_FAMILY: readonly BlacklistEventDef[] = [
  {
    signature: "Frozen(address,uint256)",
    topicHash: "0x68e0d8c112165d0949ce87205b719ed7d98c7401866c34a159f7c67c6f5620e7",
    eventType: "blacklist",
    hasAmount: false,
    addressTopicIndex: 1,
  },
  {
    signature: "Unfrozen(address,uint256)",
    topicHash: "0x07d647ad688e085159820c1d8d030e5765cdc5274d4ee4065c6066b388a2ef59",
    eventType: "unblacklist",
    hasAmount: false,
    addressTopicIndex: 1,
  },
];

// --- Open Standard StablecoinTemplateV3 (OUSD Ethereum) ---
const OPEN_STANDARD_BLOCK_FAMILY: readonly BlacklistEventDef[] = [
  {
    signature: "BlockedAddress(address,address)",
    topicHash: "0x44ffc75edc0d2dba001f2a5d26ec52dff9f7e77f1654021dbcc5119545b9306d",
    eventType: "blacklist",
    hasAmount: false,
    addressTopicIndex: 1,
  },
  {
    signature: "UnblockedAddress(address,address)",
    topicHash: "0xdb574e7c626cefb65c18b65b36698cbb3eb0bee9e7ca4c7a6f5ba2cd08c46a08",
    eventType: "unblacklist",
    hasAmount: false,
    addressTopicIndex: 1,
  },
  {
    signature: "BurnedFromBlockedAddress(uint256,address,address)",
    topicHash: "0x4796fa1e0545e885dae91dcb742880319cfe97dfa6ac75a59c51cbb3df1c0a85",
    eventType: "destroy",
    hasAmount: true,
    addressTopicIndex: 1,
    amountDataIndex: 0,
  },
];

// --- SoFi Stablecoin (SOFID Ethereum) ---
// Note lowercase 'b' in Unblacklisted(address) (distinct from USDC's UnBlacklisted).
const SOFI_BLACKLIST_FAMILY: readonly BlacklistEventDef[] = [
  {
    signature: "Blacklisted(address)",
    topicHash: USDC_BLACKLISTED_TOPIC,
    eventType: "blacklist",
    hasAmount: false,
    addressTopicIndex: 1,
  },
  {
    signature: "Unblacklisted(address)",
    topicHash: "0x7534c63860313c46c473e4e98328f37017e9674e2162faf1a3ad7a96236c3b7b",
    eventType: "unblacklist",
    hasAmount: false,
    addressTopicIndex: 1,
  },
];

// --- BRLA AccessControl BLACKLISTED role family ---
export const BRLA_BLACKLISTED_ROLE =
  "0xf48dee1a72497b9e734e498e1b3086c0d2dbcca13f16f15848f974469f906bbf"; // keccak256("BLACKLISTED")

const BRLA_BLACKLISTED_ROLE_FAMILY: readonly BlacklistEventDef[] = [
  {
    signature: "RoleGranted(bytes32,address,address)",
    topicHash: ETHENA_ROLE_GRANTED_TOPIC,
    indexedTopicFilter: { index: 1, value: BRLA_BLACKLISTED_ROLE },
    eventType: "blacklist",
    hasAmount: false,
    addressTopicIndex: 2,
  },
  {
    signature: "RoleRevoked(bytes32,address,address)",
    topicHash: ETHENA_ROLE_REVOKED_TOPIC,
    indexedTopicFilter: { index: 1, value: BRLA_BLACKLISTED_ROLE },
    eventType: "unblacklist",
    hasAmount: false,
    addressTopicIndex: 2,
  },
];

// --- Minteo COPM TokenV1 freeze + burn family (Celo) ---
const MINTEO_COPM_FREEZE_FAMILY: readonly BlacklistEventDef[] = [
  {
    signature: "Frozen(address)",
    topicHash: "0x8a5c4736a33c7b7f29a2c34ea9ff9608afc5718d56f6fd6dcbd2d3711a1a4913",
    eventType: "blacklist",
    hasAmount: false,
    addressTopicIndex: 1,
  },
  {
    signature: "Thawed(address)",
    topicHash: "0x6fda897d48d5c966a4c6312d6d9776784d44f0aa4d9954a453d4a5a14bf65e8e",
    eventType: "unblacklist",
    hasAmount: false,
    addressTopicIndex: 1,
  },
  {
    signature: "BurnedFrozen(address,uint256)",
    topicHash: "0x53a80e52279f7b0c5c3669d68e97c18cb9b842f220481b1948db2ccd73b66526",
    eventType: "destroy",
    hasAmount: true,
    addressTopicIndex: 1,
    amountDataIndex: 0,
  },
];

const BLACKLIST_EVENT_FAMILIES: Record<BlacklistEventFamilyId, readonly BlacklistEventDef[]> = {
  usdc: USDC_EVENT_FAMILY,
  usdt: USDT_EVENT_FAMILY,
  usdt0: USDT0_EVENT_FAMILY,
  "usdt-upgraded": USDT_UPGRADED_EVENT_FAMILY,
  paxg: PAXG_EVENT_FAMILY,
  pyusd: PYUSD_EVENT_FAMILY,
  "dual-index-freeze": DUAL_INDEX_FREEZE_EVENT_FAMILY,
  "fdusd-recovery": FDUSD_RECOVERY_EVENT_FAMILY,
  usd1: USD1_EVENT_FAMILY,
  rlusd: RLUSD_EVENT_FAMILY,
  usdtb: USDTB_EVENT_FAMILY,
  a7a5: A7A5_EVENT_FAMILY,
  "account-freeze": ACCOUNT_FREEZE_EVENT_FAMILY,
  "frax-freeze": FRAX_FREEZE_FAMILY,
  "account-ban": ACCOUNT_BAN_EVENT_FAMILY,
  "added-removed-blacklist": ADDED_REMOVED_BLACKLIST_EVENT_FAMILY,
  "deny-list": DENY_LIST_EVENT_FAMILY,
  banned: BANNED_EVENT_FAMILY,
  "securitize-seize": SECURITIZE_SEIZE_EVENT_FAMILY,
  "socgen-freeze": SOCGEN_FREEZE_FAMILY,
  "neutrl-denylist": NEUTRL_DENYLIST_FAMILY,
  "fidelity-restriction": FIDELITY_RESTRICTION_FAMILY,
  trueusd: TRUEUSD_EVENT_FAMILY,
  "centre-blocklisted": CENTRE_BLOCKLISTED_FAMILY,
  "falcon-restriction": FALCON_RESTRICTION_FAMILY,
  "usual-blacklist": USUAL_BLACKLIST_FAMILY,
  "ethena-restricted-staker": ETHENA_RESTRICTED_STAKER_FAMILY,
  "doma-blocklist": [
    {
      signature: "AddressBlocklisted(address)",
      topicHash: "0xdb9ecf6896ed025e58391b82cd67e321fcb310ee63af415b58efe93c7dde8577",
      eventType: "blacklist",
      addressTopicIndex: 1,
      hasAmount: false,
    },
    ADDRESS_UNBLOCKLISTED,
  ],
  "silvertimes-blocklist": [
    {
      signature: "AddressBlocklisted(address,string)",
      topicHash: "0xe6903f62a072433b0468fae0bd56b14d092dfdd4f6ce667dd896061cc721b38b",
      eventType: "blacklist",
      addressTopicIndex: 1, // Data starts with the reason offset, never the account.
      hasAmount: false,
    },
    ADDRESS_UNBLOCKLISTED,
  ],
  "ethena-oft-blacklist": ETHENA_OFT_BLACKLIST_FAMILY,
  "blacklist-updated-bool": BLACKLIST_UPDATED_BOOL_FAMILY,
  "m0-extension-freeze": M0_EXTENSION_FREEZE_FAMILY,
  "open-standard-block": OPEN_STANDARD_BLOCK_FAMILY,
  "sofi-blacklist": SOFI_BLACKLIST_FAMILY,
  "brla-blacklisted-role": BRLA_BLACKLISTED_ROLE_FAMILY,
  "minteo-copm-freeze": MINTEO_COPM_FREEZE_FAMILY,
};

const BLACKLIST_STABLECOIN_SET = new Set<BlacklistStablecoin>(BLACKLIST_STABLECOINS);

function resolveBlacklistStablecoinSymbol(
  stablecoinId: string,
  symbol: BlacklistStablecoin,
): BlacklistStablecoin {
  if (!BLACKLIST_STABLECOIN_SET.has(symbol)) {
    throw new Error(`Unsupported blacklist stablecoin symbol for ${stablecoinId}`);
  }
  return symbol;
}

function validateBootstrapWindows(spec: BlacklistContractSpec): void {
  const windows = spec.bootstrapWindows;
  if (!windows) return;
  let expectedFrom = spec.startBlock;
  for (const [from, to] of windows) {
    if (from !== expectedFrom || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to < from) {
      throw new Error(`Bootstrap windows for ${spec.stablecoinId} on ${spec.chainId} must be contiguous from startBlock`);
    }
    expectedFrom = to + 1;
  }
}

function resolveBlacklistContractConfig(
  spec: BlacklistContractSpec,
): ContractEventConfig {
  validateBootstrapWindows(spec);
  const chain = BLACKLIST_CHAIN_CONFIGS[spec.chainId];
  const resolvedContract = resolveRequiredTrackedContractConfig(spec.stablecoinId, spec.chainId, {
    source: spec.contractSource,
    addressOverride: spec.contractAddressOverride,
    decimalsOverride: spec.decimalsOverride,
  });

  if (spec.tronRpcBootstrap && (spec.chainId !== "tron" || typeof spec.startBlock !== "number"
    || !Number.isSafeInteger(spec.startBlock) || spec.startBlock <= 0)) {
    throw new Error(`tronRpcBootstrap for ${spec.stablecoinId} on ${spec.chainId} requires a Tron spec with positive integer startBlock`);
  }
  return {
    configKey: buildBlacklistConfigKey(spec.chainId, resolvedContract.contractAddress),
    chain,
    stablecoinId: spec.stablecoinId,
    stablecoin: resolveBlacklistStablecoinSymbol(spec.stablecoinId, spec.stablecoin),
    contractAddress: resolvedContract.contractAddress,
    decimals: resolvedContract.decimals,
    startBlock: spec.startBlock,
    ...(spec.bootstrapWindows ? { bootstrapWindows: spec.bootstrapWindows } : {}),
    ...(spec.tronRpcBootstrap ? { tronRpcBootstrap: true } : {}),
    events: [...BLACKLIST_EVENT_FAMILIES[spec.eventFamily]],
  };
}

export const CONTRACT_CONFIGS: ContractEventConfig[] = BLACKLIST_CONTRACT_SPECS.map(
  resolveBlacklistContractConfig,
);

const CONTRACT_CONFIG_BY_KEY = new Map(CONTRACT_CONFIGS.map((config) => [config.configKey, config]));

/** Stablecoin IDs the live freeze/blacklist tracker indexes. */
export const BLACKLIST_TRACKED_STABLECOIN_IDS: ReadonlySet<string> = new Set(
  CONTRACT_CONFIGS.map((config) => config.stablecoinId),
);

function buildBlacklistConfigKey(chainId: string, contractAddress: string): string {
  return `${chainId}-${contractAddress.toLowerCase()}`;
}

export function getBlacklistConfigByKey(configKey: string): ContractEventConfig | undefined {
  return CONTRACT_CONFIG_BY_KEY.get(configKey.toLowerCase());
}

export function getBlacklistConfigByContract(
  chainId: string,
  contractAddress: string,
): ContractEventConfig | undefined {
  return CONTRACT_CONFIG_BY_KEY.get(buildBlacklistConfigKey(chainId, contractAddress));
}

export function getBlacklistConfigsForSymbolAndChain(
  stablecoin: BlacklistStablecoin,
  chainId: string,
): ContractEventConfig[] {
  return CONTRACT_CONFIGS.filter((config) => config.stablecoin === stablecoin && config.chain.chainId === chainId);
}

export function getBlacklistEventByTopic(
  config: Pick<ContractEventConfig, "events">,
  topicHash: string | null | undefined,
  topics?: readonly string[],
): BlacklistEventDef | undefined {
  if (!topicHash) return undefined;
  // All *_TOPIC constants and indexedTopicFilter values are already lowercase hex;
  // only normalize caller-supplied values.
  const normalized = topicHash.toLowerCase();
  return config.events.find((event) => {
    if (event.topicHash !== normalized) return false;
    if (!event.indexedTopicFilter) return true;
    if (!topics) return false;
    const actual = topics[event.indexedTopicFilter.index];
    return typeof actual === "string" && actual.toLowerCase() === event.indexedTopicFilter.value;
  });
}

export function getBlacklistEventBySignature(
  config: Pick<ContractEventConfig, "events">,
  signature: string | null | undefined,
): BlacklistEventDef | undefined {
  if (!signature) return undefined;
  return config.events.find((event) => event.signature === signature || event.signature.split("(")[0] === signature);
}

export function getBlacklistTopicHashes(
  config: Pick<ContractEventConfig, "events">,
): string[] {
  return [...new Set(config.events.map((event) => event.topicHash))];
}

export function getBlacklistTopicQueries(
  config: Pick<ContractEventConfig, "events">,
): BlacklistTopicQuery[] {
  const seen = new Set<string>();
  const queries: BlacklistTopicQuery[] = [];
  for (const event of config.events) {
    const key = event.indexedTopicFilter
      ? `${event.topicHash}:${event.indexedTopicFilter.index}:${event.indexedTopicFilter.value}`
      : event.topicHash;
    if (seen.has(key)) continue;
    seen.add(key);
    queries.push(
      event.indexedTopicFilter
        ? { topicHash: event.topicHash, indexedTopic: event.indexedTopicFilter }
        : { topicHash: event.topicHash },
    );
  }
  return queries;
}
