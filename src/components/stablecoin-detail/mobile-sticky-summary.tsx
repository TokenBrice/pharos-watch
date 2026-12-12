"use client";

import { useEffect, useState, type RefObject } from "react";
import { isObservedPrice } from "@shared/lib/pricing-source-policy";
import { isClientTokenizedFundId } from "@shared/lib/stablecoins/aggregate-client-registry";
import { StablecoinLogo } from "@/components/stablecoin-logo";
import { SafetyGradeQualifiers } from "./hero-card-identity";
import { SafetyGradeBadge } from "@/components/safety-scores/safety-grade-badge";
import { formatHeroNativePrice } from "@/components/stablecoin-detail/hero-card-metrics";
import { useIsMobile } from "@/hooks/use-is-mobile";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import type { DetailQuote } from "@/lib/stablecoin-detail-view-model-types";
import type { V9ConsumerCard } from "@/lib/safety-score-v9-consumers";

interface MobileStickySummaryProps {
  coin: StablecoinMeta;
  coinData: Pick<DetailQuote, "price" | "priceSource" | "priceObservedAtMode">;
  pegRef: number | null;
  logoSrc?: string;
  reportCard: V9ConsumerCard | null;
  observeTarget: RefObject<HTMLElement | null>;
}

/** Render above the tabs in the scrollspy's single measured sticky region. */
export function MobileStickySummary({
  coin,
  coinData,
  pegRef,
  logoSrc,
  reportCard,
  observeTarget,
}: MobileStickySummaryProps) {
  const active = useIsMobile(1024);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!active) return;
    const el = observeTarget.current;
    if (!el) return;
    if (typeof window === "undefined" || typeof window.IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      ([entry]) => setVisible(!entry.isIntersecting),
      { threshold: 0 },
    );
    io.observe(el);
    return () => {
      io.disconnect();
      setVisible(false);
    };
  }, [active, observeTarget]);

  if (!active || !visible) return null;
  return (
    <div className="-mx-4 -mt-1.5 mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-border/60 px-4 py-1.5 sm:-mt-2 sm:mb-2 lg:hidden">
      <StablecoinLogo src={logoSrc} name={coin.name} size={20} />
      <span className="text-sm font-semibold">{coin.symbol}</span>
      <span className="ml-auto font-mono text-sm tabular-nums">
        {formatHeroNativePrice(isObservedPrice(coinData) ? coinData.price : null, coin.flags.pegCurrency ?? "USD", pegRef, 4)}
      </span>
      {reportCard && !isClientTokenizedFundId(coin.id) ? (
        <>
          <SafetyGradeBadge
            grade={reportCard.grade}
            size="xs"
            versionTopic="safetyScore"
            versionVariant="tooltip-only"
          />
          <SafetyGradeQualifiers card={reportCard} className="basis-full justify-end" />
        </>
      ) : null}
    </div>
  );
}
