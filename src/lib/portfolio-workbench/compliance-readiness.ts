import complianceAsset from "@shared/data/stablecoins/coins.compliance.generated.json";
import { GENIUS_REGIME_STATE, isGeniusRegimeEffective } from "@shared/lib/compliance-regime-state";
import { GENIUS_STATUS_SHORT_LABELS } from "@shared/lib/genius";
import { MICA_STATUS_BADGE_STYLES } from "@shared/lib/mica";
import type { GeniusAuthorizationStatus, MicaStatus } from "@shared/types/compliance-vocabulary";
import type { PortfolioHolding } from "@/lib/portfolio-codec";

export type ComplianceBucketTone = "positive" | "warn" | "danger" | "info" | "neutral";

export interface ComplianceReadinessBucket {
  key: string;
  label: string;
  amountUsd: number;
  sharePct: number;
  tone: ComplianceBucketTone;
  coinIds: string[];
}

export interface RegimeReadinessStrip {
  regime: "mica" | "genius";
  title: string;
  subtitle: string;
  totalUsd: number;
  assessedUsd: number;
  unassessedUsd: number;
  unassessedSharePct: number;
  unassessedIds: string[];
  buckets: ComplianceReadinessBucket[];
}

export interface PortfolioComplianceReadiness {
  totalUsd: number;
  isGeniusEffective: boolean;
  mica: RegimeReadinessStrip;
  genius: RegimeReadinessStrip;
}

interface ComplianceProjectionEntry {
  id: string;
  mica?: { status: MicaStatus };
  genius?: { authorizationStatus: GeniusAuthorizationStatus };
}

const COMPLIANCE_MAP: ReadonlyMap<
  string,
  { micaStatus: MicaStatus | null; geniusStatus: GeniusAuthorizationStatus | null }
> = new Map(
  (complianceAsset as ComplianceProjectionEntry[]).map((entry) => [
    entry.id,
    {
      micaStatus: entry.mica?.status ?? null,
      geniusStatus: entry.genius?.authorizationStatus ?? null,
    },
  ]),
);

const MICA_ORDER: readonly MicaStatus[] = [
  "authorized",
  "pending",
  "transitional",
  "non-compliant",
  "out-of-scope",
];

const MICA_TONE: Record<MicaStatus, ComplianceBucketTone> = {
  authorized: "positive",
  pending: "warn",
  transitional: "info",
  "non-compliant": "danger",
  "out-of-scope": "neutral",
};

const GENIUS_ORDER: readonly GeniusAuthorizationStatus[] = [
  "ppsi-approved",
  "state-qualified",
  "official-application-pending",
  "issuer-announced-intent",
  "no-public-authorization-found",
  "not-applicable",
  "unknown",
];

const GENIUS_TONE: Record<GeniusAuthorizationStatus, ComplianceBucketTone> = {
  "ppsi-approved": "positive",
  "state-qualified": "positive",
  "official-application-pending": "warn",
  "issuer-announced-intent": "info",
  "no-public-authorization-found": "danger",
  "not-applicable": "neutral",
  unknown: "neutral",
};

export function computePortfolioComplianceReadiness(
  holdings: readonly PortfolioHolding[],
): PortfolioComplianceReadiness | null {
  const positive = holdings.filter((h) => h.amount > 0);
  const totalUsd = positive.reduce((sum, h) => sum + h.amount, 0);
  if (totalUsd <= 0) return null;

  const isGeniusEffective = isGeniusRegimeEffective(GENIUS_REGIME_STATE);

  const buildStrip = <S extends string>(
    regime: "mica" | "genius",
    title: string,
    subtitle: string,
    order: readonly S[],
    getStatus: (coinId: string) => S | null,
    getLabel: (status: S) => string,
    getTone: (status: S) => ComplianceBucketTone,
  ): RegimeReadinessStrip => {
    const acc = new Map<S, { amountUsd: number; coinIds: string[] }>();
    let assessedUsd = 0;
    let unassessedUsd = 0;
    const unassessedIds: string[] = [];

    for (const holding of positive) {
      const status = getStatus(holding.coinId);
      if (status === null) {
        unassessedUsd += holding.amount;
        unassessedIds.push(holding.coinId);
        continue;
      }
      assessedUsd += holding.amount;
      const existing = acc.get(status);
      if (existing) {
        existing.amountUsd += holding.amount;
        existing.coinIds.push(holding.coinId);
      } else {
        acc.set(status, { amountUsd: holding.amount, coinIds: [holding.coinId] });
      }
    }

    const buckets: ComplianceReadinessBucket[] = order.flatMap((status) => {
      const entry = acc.get(status);
      if (!entry) return [];
      return [
        {
          key: status,
          label: getLabel(status),
          amountUsd: entry.amountUsd,
          sharePct: (entry.amountUsd / totalUsd) * 100,
          tone: getTone(status),
          coinIds: entry.coinIds,
        },
      ];
    });

    return {
      regime,
      title,
      subtitle,
      totalUsd,
      assessedUsd,
      unassessedUsd,
      unassessedSharePct: (unassessedUsd / totalUsd) * 100,
      unassessedIds,
      buckets,
    };
  };

  return {
    totalUsd,
    isGeniusEffective,
    mica: buildStrip(
      "mica",
      "EU MiCA readiness",
      "Dollar-weighted EU Markets in Crypto-Assets status across entered holdings.",
      MICA_ORDER,
      (coinId) => COMPLIANCE_MAP.get(coinId)?.micaStatus ?? null,
      (status) => MICA_STATUS_BADGE_STYLES[status].label,
      (status) => MICA_TONE[status],
    ),
    genius: buildStrip(
      "genius",
      "US GENIUS Act readiness",
      isGeniusEffective
        ? "Dollar-weighted US GENIUS Act authorization posture across entered holdings."
        : "Pre-effective rulemaking posture (implementation signals, not present-day federal licenses).",
      GENIUS_ORDER,
      (coinId) => COMPLIANCE_MAP.get(coinId)?.geniusStatus ?? null,
      (status) => GENIUS_STATUS_SHORT_LABELS[status],
      (status) => GENIUS_TONE[status],
    ),
  };
}
