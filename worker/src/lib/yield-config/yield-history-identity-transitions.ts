import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import {
  RETIRED_DL_TO_ONCHAIN_TRANSITIONS,
  RETIRED_NATIVE_YIELD_POOLS,
  canonicalizeYieldSourceSwitchIdentity,
  resolveLinkedVariantOwnerId,
  type RetiredDlToOnChainTransition,
} from "@shared/lib/yield-history-identity-transitions";
import { buildOnChainSourceKey } from "../yield-utils";

export { RETIRED_NATIVE_YIELD_POOLS };

export function resolveLinkedVariantSourceOwnerId(stablecoinId: string, sourceKey: string | null | undefined): string | null {
  return resolveLinkedVariantOwnerId(stablecoinId, sourceKey, (ownerId) => WORKER_TRACKED_META_BY_ID.get(ownerId)?.variantOf);
}

interface YieldHistoryIdentityTransitions {
  onChainAliases: Array<{ stablecoinId: string; sourceKey: string }>;
  /**
   * Retired DeFiLlama pool UUIDs replaced by first-party on-chain readers for
   * the same underlying yield instrument (#2936 PR 2 / PR 4).
   * Keeps historical `defillama` rows readable while avoiding false 30-day
   * source-switch penalties and chart switch markers across the cutover.
   */
  retiredDlToOnChainTransitions: readonly RetiredDlToOnChainTransition[];
  legacyCarryForwardBreaks: Array<{ stablecoinId: string; sourceKey: string }>;
  ownershipHandoffs: Record<string, string[]>;
  linkedVariantFalseSwitchRepair: { lookbackDays: number; sql: string };
}

export const YIELD_HISTORY_IDENTITY_TRANSITIONS: YieldHistoryIdentityTransitions = {
  onChainAliases: [
    { stablecoinId: "lusd-liquity", sourceKey: "bprotocol-lqty-only" },
  ],
  retiredDlToOnChainTransitions: RETIRED_DL_TO_ONCHAIN_TRANSITIONS,
  legacyCarryForwardBreaks: [
    { stablecoinId: "scrvusd-curve", sourceKey: "onchain:scrvusd-curve:scrvusd-current-rate" },
  ],
  ownershipHandoffs: {
    "usde-ethena": [
      buildOnChainSourceKey("usde-ethena"),
      RETIRED_NATIVE_YIELD_POOLS["susde-ethena"],
    ],
    "usds-sky": [
      buildOnChainSourceKey("usds-sky"),
      RETIRED_NATIVE_YIELD_POOLS["susds-sky"],
    ],
    "dai-makerdao": [
      buildOnChainSourceKey("dai-makerdao"),
      RETIRED_NATIVE_YIELD_POOLS["sdai-gnosis"],
    ],
    "frxusd-frax": [
      buildOnChainSourceKey("frxusd-frax"),
      RETIRED_NATIVE_YIELD_POOLS["sfrxusd-frax"],
    ],
    "crvusd-curve": [
      RETIRED_NATIVE_YIELD_POOLS["scrvusd-curve"],
      "onchain:crvusd-curve:scrvusd-current-rate",
    ],
    "avusd-avant": [
      buildOnChainSourceKey("avusd-avant"),
      "2fe112ff-95a5-4ba0-8ee3-a741e6a8f7c9",
      RETIRED_NATIVE_YIELD_POOLS["savusd-avant"],
    ],
    "dusd-dtrinity": [
      "defillama-weighted:dtrinity-sdusd",
      "78049985-79a8-4343-8618-3c27d41d5054",
      "f42cf641-393d-4671-895a-3c85cf7b1a57",
      "664664bb-31e0-4e65-808d-6dc82bdb05bb",
    ],
    "reusd-re-protocol": [
      "protocol-api:re-protocol-reusde",
    ],
    "iusd-infinifi": [
      buildOnChainSourceKey("iusd-infinifi"),
      RETIRED_NATIVE_YIELD_POOLS["siusd-infinifi"],
    ],
  },
  linkedVariantFalseSwitchRepair: {
    lookbackDays: 7,
    sql: `WITH ranked_generations AS (
           SELECT d.stablecoin_id, d.generation_id, d.selected_source_key, d.source_switch,
                  ROW_NUMBER() OVER (
                    PARTITION BY d.stablecoin_id
                    ORDER BY d.created_at DESC, d.generation_id DESC
                  ) AS generation_rank
            FROM yield_source_decisions d INDEXED BY idx_yield_source_decisions_created_coin
             JOIN yield_publication_generations g
               ON g.generation_id = d.generation_id
              AND g.state = 'published'
            WHERE d.created_at >= ?
         ), verified_clean_identities AS (
           SELECT stablecoin_id, MIN(selected_source_key) AS selected_source_key
             FROM ranked_generations
            WHERE generation_rank <= 2
            GROUP BY stablecoin_id
           HAVING COUNT(*) = 2
              AND SUM(CASE WHEN source_switch = 0 AND selected_source_key LIKE 'linked-variant:%' THEN 1 ELSE 0 END) = 2
              AND MIN(selected_source_key) = MAX(selected_source_key)
         )
         UPDATE yield_source_decisions
            SET source_switch = 0,
                retention_reason = 'audit'
          WHERE source_switch = 1
            AND previous_best_source_key = 'onchain:' || stablecoin_id
            AND (stablecoin_id, selected_source_key) IN (
              SELECT stablecoin_id, selected_source_key FROM verified_clean_identities
            )`,
  },
};

export function isLegacyDeterministicOnChainSourceKey(
  stablecoinId: string,
  sourceKey: string | null | undefined,
): boolean {
  return YIELD_HISTORY_IDENTITY_TRANSITIONS.onChainAliases.some(
    (alias) => alias.stablecoinId === stablecoinId && alias.sourceKey === sourceKey,
  );
}

/**
 * Maps a retired DeFiLlama UUID to its replacement on-chain source key for
 * source-switch continuity comparisons without mutating the stored historical key.
 */
export function canonicalizeSourceSwitchIdentity(
  stablecoinId: string,
  sourceKey: string,
): string {
  return canonicalizeYieldSourceSwitchIdentity(
    stablecoinId,
    sourceKey,
    (ownerId) => WORKER_TRACKED_META_BY_ID.get(ownerId)?.variantOf,
  );
}
