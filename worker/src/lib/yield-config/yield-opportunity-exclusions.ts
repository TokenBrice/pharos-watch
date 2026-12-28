import { resolveLinkedVariantSourceOwnerId } from "../yield-source-links";

type YieldOpportunityExclusion = {
  projects: readonly string[];
  /** Exact DeFiLlama UUIDs keep replacement deployments outside the hold. */
  poolIds?: readonly string[];
  /** Also hold known contracts if the feed changes their project slug. */
  legacyPoolIds?: readonly string[];
  assetSources?: {
    stablecoinId: string;
    sourceKeys: readonly string[];
    sourceKeyPrefixes?: readonly string[];
    sourceLabels?: readonly string[];
    legacyParent?: { stablecoinId: string; poolId: string };
  };
  since: string;
  reviewedAt: string;
  owner: "ops";
  reason: string;
} & (
  | { disposition: "temporary"; nextReviewAt: string }
  | { disposition: "terminal"; reopenTrigger: string; nextReviewAt?: never }
);

/** Owner-reviewed holds stay closed after their review deadline, never auto-resume. */
export const YIELD_OPPORTUNITY_EXCLUSIONS: readonly YieldOpportunityExclusion[] = [
  {
    projects: ["radiant-v2"],
    disposition: "terminal",
    reopenTrigger: "New live DefiLlama lending rows or a supported lending deployment resumes.",
    since: "2026-11-07", reviewedAt: "2026-12-24", owner: "ops",
    reason: "Radiant DAO sunset into recovery-only maintenance with zero live DefiLlama yield rows. https://medium.com/@RadiantCapital/sunsetting-radiant-capital-dao-entering-recovery-phase-and-lessons-for-the-future-of-defi-c47837ffa499",
  },
  {
    projects: ["sovryn-dex"],
    disposition: "temporary",
    since: "2026-11-07", reviewedAt: "2026-12-24", nextReviewAt: "2027-01-07", owner: "ops",
    reason: "Zero APY across Rootstock rows and unverified withdrawal/loss recovery since Nov 7 halt. https://yields.llama.fi/pools https://forum.sovryn.com/t/sovryn-mitigation-and-recovery-manifest/3611",
  },
  {
    projects: ["truefi"],
    // Legacy BUSD, USDT, TUSD and USDC contracts, mapped by https://yields.llama.fi/distinctID.
    legacyPoolIds: [
      "51752c3a-a277-4c54-b07f-5023bc476b71", "64bb6a50-3ace-4c90-960a-7e1e828e944f",
      "53406189-a08c-4654-8588-2eb4e83a44c9", "ca6ed758-967b-46ec-9e88-8fe50d7cc188",
    ],
    disposition: "terminal",
    reopenTrigger: "New live TrueFi DefiLlama rows or changed settlement or withdrawal terms for the legacy pools.",
    since: "2026-11-07", reviewedAt: "2026-12-24", owner: "ops",
    reason: "TrueFi sunset under Brila with all four legacy pool UUIDs absent from DefiLlama. https://brila.finance/blog/brila-mainnet-coming",
  },
  {
    projects: ["blend-pools-v2"],
    // All registered reserves of incumbent CAJJZSG / CCCCIQSD, not the V2.1 deployments.
    poolIds: [
      "e8a6579f-75bd-4b55-9084-de31affed8e2", "ecf788e3-d2ef-4fdd-9ece-8a2d96226ddf",
      "3a61420f-6f6e-45f9-accc-8d23f5a32d33", "240d9ba0-4701-4192-849f-507507668b88",
      "2d401ed8-2ced-4116-bda9-deb9058d423d", "799fd51e-bd83-4a75-8ace-1f33d7e7ffc0",
      "16086e0b-cd47-41ec-8c4e-9b157c24ae6d", "cd52bdc8-a5d3-438e-af73-bdaaa3084630",
      "48c597dc-9367-4b4a-aa10-49b9755c4c2e", "9a2f1f81-0a6e-441d-8219-c13b3520bd57",
    ],
    disposition: "temporary",
    since: "2026-11-07", reviewedAt: "2026-12-24", nextReviewAt: "2027-01-07", owner: "ops",
    reason: "Incumbent Stellar V2 pools lack verified recovery while V2.1 migration stays open. https://yields.llama.fi/pools https://github.com/blend-capital/blend-contracts-v2/discussions/64",
  },
  {
    projects: ["loopscale", "loopscale-lending"],
    disposition: "temporary",
    since: "2026-11-07", reviewedAt: "2026-12-24", nextReviewAt: "2027-01-07", owner: "ops",
    reason: "Held pending technical post-mortem and independent verification of Genesis vault withdrawals and bad-debt recovery. https://x.com/Loopscale/status/2119183228011422122",
  },
  {
    projects: ["k3"],
    assetSources: {
      stablecoinId: "sbold-k3-capital",
      sourceLabels: ["K3: sBOLD", "Liquity Stability Pool (via K3 sBOLD)", "K3 sBOLD Stability Pool vault"],
      sourceKeyPrefixes: ["protocol-api:k3:"],
      legacyParent: { stablecoinId: "bold-liquity", poolId: "dac71f4f-7b97-463a-b19f-9796c56c21f1" },
      sourceKeys: [
        "price-derived",
        "2ce146c4-4443-50eb-851b-fc7d37a3cd0a",
      ],
    },
    disposition: "temporary",
    since: "2026-11-18", reviewedAt: "2026-12-24", nextReviewAt: "2027-01-07", owner: "ops",
    reason: "sBOLD vault remains paused with convertToAssets()=0; held until verified vault reopening and K3 recovery outcome (#2106). https://yields.llama.fi/pools https://etherscan.io/block/26700019 https://x.com/i/article/2123376353923764224",
  },
  {
    projects: ["yearn-finance"],
    assetSources: {
      stablecoinId: "ybold-yearn",
      sourceKeys: ["price-derived", "4c29f645-12db-461f-a1d7-16900d624271"],
    },
    disposition: "temporary",
    since: "2026-12-23", reviewedAt: "2026-12-23", nextReviewAt: "2027-01-06", owner: "ops",
    reason: "DefiLlama conflates 30d staked yBOLD return with unstaked yBOLD and price-derived fails to measure staked yield. https://yields.llama.fi/chart/4c29f645-12db-461f-a1d7-16900d624271 https://kong.yearn.fi/api/gql",
  },
  {
    projects: ["stables-labs-usdx"],
    disposition: "terminal",
    reopenTrigger: "New live DefiLlama rows or verified USDX backing and redemptions resume.",
    since: "2026-12-25", reviewedAt: "2026-12-25", owner: "ops",
    reason: "Permanent Nov 2025 USDX collapse with bad debt and $0 DeFiLlama TVL (DEC-20261225-5 D22). https://defillama.com/protocol/stables-labs-usdx",
  },
  {
    projects: ["overnight-finance"],
    disposition: "temporary",
    since: "2026-12-25", reviewedAt: "2026-12-25", nextReviewAt: "2027-01-08", owner: "ops",
    reason: "May 2026 federal treasury-misappropriation lawsuit and $0 DeFiLlama TVL (DEC-20261225-5 D22). https://defillama.com/protocol/overnight-finance",
  },
  {
    projects: ["lazy-summer-protocol"],
    disposition: "terminal",
    reopenTrigger: "New live DefiLlama rows or vault deposits reopen after the wind-down.",
    since: "2026-12-25", reviewedAt: "2026-12-25", owner: "ops",
    reason: "Post-exploit wind-down; all 16 vaults withdrawal-only with $0 yield pools (DEC-20261225-5 D22). https://forum.summer.fi/raw/1006",
  },
  {
    projects: ["more-markets"],
    disposition: "temporary",
    since: "2026-12-25", reviewedAt: "2026-12-25", nextReviewAt: "2027-01-08", owner: "ops",
    reason: "Paused after 2026-11-16 liquidation exploit with all nine Flow EVM reserves frozen (DEC-20261225-5 D22). https://docs.more.markets/resources/organization.md",
  },
  {
    projects: ["segment-finance"],
    disposition: "temporary",
    since: "2026-12-25", reviewedAt: "2026-12-25", nextReviewAt: "2027-01-08", owner: "ops",
    reason: "Distressed BNB utilization ($272k TVL vs $403k borrowed); removed from lending allowlist (DEC-20261225-5 D22). https://defillama.com/protocol/segment-finance",
  },
  {
    projects: ["bitway", "bitway-earn"],
    disposition: "temporary",
    since: "2026-12-25", reviewedAt: "2026-12-25", nextReviewAt: "2027-01-08", owner: "ops",
    reason: "Unverifiable off-chain custody balances behind a 2-of-3 zero-delay Safe (DEC-20261225-5 D22). https://docs.bitway.com/bitway-earn/how-does-it-work.md",
  },
  {
    projects: ["royco-dawn"],
    disposition: "temporary",
    since: "2026-12-25", reviewedAt: "2026-12-25", nextReviewAt: "2027-01-08", owner: "ops",
    reason: "Legacy deployment with known accounting limitations no longer actively developed (DEC-20261225-5 D22). https://docs.royco.org/royco-dawn/legacy-deployment.md",
  },
  {
    projects: ["hive"],
    assetSources: {
      stablecoinId: "hbd-hive",
      sourceKeys: ["onchain:hbd-hive"],
    },
    disposition: "temporary",
    since: "2026-12-25", reviewedAt: "2026-12-25", nextReviewAt: "2027-01-08", owner: "ops",
    reason: "HBD debt ratio above 30% haircut threshold with 3-day lock; held pending risk disclosure (DEC-20261225-5 D22). https://hive.io/hbd/",
  },
];

function normalizePoolId(pool: string | null | undefined): string {
  const trimmed = pool?.trim() ?? "";
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)
    ? trimmed.toLowerCase()
    : trimmed;
}

function publishedPoolIdFromSourceKey(sourceKey: string): string | undefined {
  const withoutLink = sourceKey.replace(/^linked-variant:[^:]+:/, "");
  const candidate = withoutLink.startsWith("defillama-auto:")
    ? withoutLink.slice("defillama-auto:".length)
    : withoutLink.startsWith("defillama:")
      ? withoutLink.slice("defillama:".length)
      : withoutLink;
  const normalized = normalizePoolId(candidate);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(normalized)
    ? normalized
    : undefined;
}

export function findReviewedYieldSourceExclusion(params: {
  stablecoinId?: string;
  sourceKey?: string | null;
  project?: string | null;
  pool?: string | null;
}): YieldOpportunityExclusion | undefined {
  const normalizedPool = normalizePoolId(params.pool);
  return YIELD_OPPORTUNITY_EXCLUSIONS.find(({ assetSources, poolIds, legacyPoolIds, projects }) => {
    if (legacyPoolIds?.includes(normalizedPool)) return true;
    if (assetSources) {
      const { sourceKey } = params;
      return assetSources.stablecoinId === params.stablecoinId && sourceKey != null &&
        (assetSources.sourceKeys.includes(sourceKey)
          || (normalizedPool !== "" && assetSources.sourceKeys.includes(normalizedPool))
          || assetSources.legacyParent?.poolId === sourceKey
          || (normalizedPool !== "" && assetSources.legacyParent?.poolId === normalizedPool)
          || assetSources.sourceKeyPrefixes?.some((prefix) => sourceKey.startsWith(prefix)) === true);
    }
    return poolIds
      ? poolIds.includes(normalizedPool)
      : projects.includes(params.project?.trim().toLowerCase() ?? "");
  });
}

export function isReviewedYieldSourceExcluded(params: Parameters<typeof findReviewedYieldSourceExclusion>[0]): boolean {
  return findReviewedYieldSourceExclusion(params) !== undefined;
}

export function isReviewedPublishedYieldSourceExcluded(
  stablecoinId: string, sourceKey: string | null | undefined, yieldSource?: string,
): boolean {
  if (!sourceKey) {
    return yieldSource != null && YIELD_OPPORTUNITY_EXCLUSIONS.some(({ assetSources }) =>
      (assetSources?.stablecoinId === stablecoinId || assetSources?.legacyParent?.stablecoinId === stablecoinId)
      && assetSources.sourceLabels?.includes(yieldSource) === true);
  }
  const ownerId = resolveLinkedVariantSourceOwnerId(stablecoinId, sourceKey);
  const unwrappedKey = ownerId ? sourceKey.slice(`linked-variant:${ownerId}:`.length) : sourceKey;
  const pool = publishedPoolIdFromSourceKey(unwrappedKey);
  return isReviewedYieldSourceExcluded({
    stablecoinId: ownerId ?? stablecoinId,
    sourceKey: unwrappedKey,
    pool,
  }) || (!ownerId && YIELD_OPPORTUNITY_EXCLUSIONS.some(({ assetSources }) =>
    assetSources?.legacyParent?.stablecoinId === stablecoinId &&
    (assetSources.legacyParent.poolId === sourceKey
      || (pool !== undefined && assetSources.legacyParent.poolId === pool)
      || assetSources.sourceKeyPrefixes?.some((prefix) => sourceKey.startsWith(prefix)))));
}
