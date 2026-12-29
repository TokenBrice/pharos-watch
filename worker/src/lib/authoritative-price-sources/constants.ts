export const ETHEREUM_CHAIN = "ethereum";

export const PROTOCOL_REDEEM_SOURCE = "protocol-redeem";

export const CACHED_VAULT_RATE_SOURCE = "protocol-redeem-cached-rate";

/**
 * Vault share rates accrue a few bps per day, so a day-old rate misprices by
 * roughly a basis point — categorically better than a missing active price
 * while staying honest through the dedicated low-confidence source key.
 */
export const CACHED_VAULT_RATE_MAX_AGE_SEC = 24 * 60 * 60;

export const USDC_CIRCLE_ID = "usdc-circle";

export const ERC4626_NAV_MIN_RATIO = 0.5;
export const ERC4626_NAV_MAX_RATIO = 10;

export const VAULT_RATE_LEDGER_UNREADABLE = "vault-rate-ledger-unreadable";

/** Shared 5-minute head/block freshness limit for pinned authoritative on-chain reads. */
export const AUTHORITATIVE_MAX_BLOCK_AGE_SEC = 300;

/** Shared cap for authoritative override asset attempt diagnostics across fetch and publication. */
export const MAX_AUTHORITATIVE_ASSET_ATTEMPTS = 512;
