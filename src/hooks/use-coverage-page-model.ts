"use client";

import { useEffect, useMemo, useState } from "react";
import {
  useDexLiquidity,
  usePegSummary,
  useRedemptionBackstops,
  useReportCardsV9,
  useYieldRankings,
} from "@/hooks/api-hooks";
import { useMintBurnFlows } from "@/hooks/use-mint-burn-flows";
import { useQuerySlice } from "@/hooks/use-query-slice";
import { useStablecoins } from "@/hooks/use-stablecoins";
import { useLiveYieldRankings } from "@/hooks/use-yield-source-clock";
import { buildCoverageMatrixModel, type CoveragePageData } from "@/lib/coverage-matrix-model";
import { logosById } from "@/lib/logos";
import { buildDataCoverageModel } from "@/lib/safety-score-data-coverage";
import { useCoverageFilters } from "@/hooks/use-coverage-filters";

export function useCoveragePageModel({ complianceById, documentationLabels }: CoveragePageData) {
  const stablecoins = useQuerySlice(useStablecoins());
  const pegSummary = useQuerySlice(usePegSummary());
  const dexLiquidity = useQuerySlice(useDexLiquidity());
  const redemptionBackstops = useQuerySlice(useRedemptionBackstops());
  const yieldRankings = useQuerySlice(useLiveYieldRankings(useYieldRankings()));
  const mintBurnFlows = useQuerySlice(useMintBurnFlows());
  const reportCards = useQuerySlice(useReportCardsV9());
  const resources = useMemo(
    () => ({ stablecoins, pegSummary, dexLiquidity, redemptionBackstops, yieldRankings, mintBurnFlows, reportCards }),
    [stablecoins, pegSummary, dexLiquidity, redemptionBackstops, yieldRankings, mintBurnFlows, reportCards],
  );
  const matrix = useMemo(() => buildCoverageMatrixModel({ ...resources, complianceById }), [resources, complianceById]);
  // Only this reader validates the optional evidence block. Prefetch its schema
  // off the eager bundle and never publish counts while unavailable or invalid.
  const [evidenceSchema, setEvidenceSchema] = useState<Parameters<typeof buildDataCoverageModel>[2]>(null);
  useEffect(() => {
    if (evidenceSchema) return;
    let active = true;
    void import("@shared/types/safety-score-v9-open-evidence").then(
      ({ V9OpenEvidenceSchema }) => {
        if (active) setEvidenceSchema(V9OpenEvidenceSchema);
      },
      () => {
        if (active) setEvidenceSchema(null);
      },
    );
    return () => {
      active = false;
    };
  }, [evidenceSchema, matrix.safetyScoreResponse]);
  const safetyScoreDataCoverage = useMemo(
    () => buildDataCoverageModel(matrix.safetyScoreResponse, documentationLabels, evidenceSchema),
    [matrix.safetyScoreResponse, documentationLabels, evidenceSchema],
  );

  const filters = useCoverageFilters(matrix.rows);

  function resetFilters() {
    filters.setSearch("");
    filters.setFilter("all");
  }

  return {
    logos: logosById,
    ...matrix,
    safetyScoreDataCoverage,
    ...filters,
    resetFilters,
  };
}
