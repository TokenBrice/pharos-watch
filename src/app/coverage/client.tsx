"use client";

import { useCallback, useMemo } from "react";
import { StaleDataBanner } from "@/components/stale-data-banner";
import {
  CoverageFeatureSnapshotCard,
  CoverageMatrixCard,
  CoverageMatrixDataStateCard,
  CoveragePricingSourcesCard,
  CoverageSafetyScoreDataCard,
} from "@/components/coverage/coverage-page-sections";
import type { CoverageFilterKey } from "@/lib/coverage-page-config";
import type { CoveragePageData } from "@/lib/coverage-matrix-model";
import { buildCoverageFeatureSummary } from "@/lib/coverage";
import { coverageLensFeatures } from "@/lib/coverage-features";
import { useYieldAdapterManifest } from "@/hooks/api-hooks";
import { useCoveragePageModel } from "@/hooks/use-coverage-page-model";
import { usePrefersReducedMotion } from "@/hooks/use-prefers-reduced-motion";

export default function CoveragePageClient(data: CoveragePageData) {
  const model = useCoveragePageModel(data);
  const manifest = useYieldAdapterManifest();
  const strategies = manifest.isError ? undefined : manifest.data?.entries;
  const lenses = useMemo(
    () => coverageLensFeatures(strategies, manifest.isPending).map((feature) => buildCoverageFeatureSummary(feature, model.rows)),
    [manifest.isPending, model.rows, strategies],
  );
  const prefersReducedMotion = usePrefersReducedMotion();
  const { setFilter } = model;
  const handleSnapshotFilter = useCallback(
    (next: CoverageFilterKey) => {
      setFilter(next);
      const matrixSection = document.getElementById("coverage-matrix");
      if (!matrixSection) return;
      matrixSection.scrollIntoView({
        behavior: prefersReducedMotion ? "auto" : "smooth",
        block: "start",
      });
    },
    [setFilter, prefersReducedMotion],
  );

  return (
    // The reserve keeps the static sections below the first viewport in every
    // state. The health banner settles late, so it follows the lead card.
    <div className="flex min-h-[max(560px,calc(100svh-8rem))] flex-col gap-6">
      {model.isInitialDataLoading || model.isStablecoinDataUnavailable ? (
        <>
          <CoverageMatrixDataStateCard state={model.isStablecoinDataUnavailable ? "error" : "loading"} />
          <StaleDataBanner queries={model.staleQueries} />
        </>
      ) : (
        <>
          <CoverageFeatureSnapshotCard {...model} lenses={lenses} onFilterFeature={handleSnapshotFilter} />
          <StaleDataBanner queries={model.staleQueries} />
          <CoverageSafetyScoreDataCard safetyScoreDataCoverage={model.safetyScoreDataCoverage} />
          <CoveragePricingSourcesCard
            pricingSources={model.pricingSources}
            authoritativeSources={model.authoritativeSources}
          />
          <CoverageMatrixCard {...model} />
        </>
      )}
    </div>
  );
}
