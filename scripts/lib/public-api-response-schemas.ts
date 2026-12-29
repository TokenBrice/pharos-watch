import { z } from "zod";
import { ApiMetaEnvelopeSchema } from "@pharos/contracts/api-meta";

import {
  BlacklistResponseSchema,
  BlacklistSummaryResponseSchema,
} from "@shared/types/blacklist";
import { ChainsResponseSchema } from "@shared/types/chains";
import {
  ComplianceCoinResponseSchema,
  ComplianceListResponseSchema,
} from "@shared/types/compliance-api";
import { DdrResponseSchema } from "@shared/types/depeg-resolver";
import { DdrrResponseOpenApiSchema } from "@shared/types/depeg-resolver-review";
import { DependencyGraphResponseSchema } from "@shared/types/dependency-graph";
import { DependencyScenariosResponseSchema } from "@shared/types/dependency-scenarios";
import { DexLiquidityMapSchema } from "@shared/types/dex-liquidity";
import { DexLiquidityHistoryResponseSchema } from "@shared/types/dex-liquidity-history";
import {
  DailyDigestResponseOutputSchema,
  DigestArchiveResponseSchema,
  DigestSnapshotResponseSchema,
} from "@shared/types/digest";
import { FxReferenceEvidenceSchema, SelectedPegReferenceSchema } from "@shared/types/fx-reference";
import { StablecoinReservesResponseSchema } from "@shared/types/live-reserves";
import {
  MintBurnEventsResponseSchema,
  MintBurnFlowsResponseSchema,
  MintBurnPerCoinResponseSchema,
} from "@shared/types/mint-burn";
import {
  DepegEventSchema,
  DepegEventsResponseSchema,
  PegSummaryResponseSchema,
} from "@shared/types/peg";
import { PegReferenceHoldSchema } from "@shared/lib/peg-utils";
import {
  SnapshotCoinResponseSchema,
  SnapshotsIndexResponseSchema,
} from "@shared/types/public-snapshot";
import { RedemptionBackstopsResponseSchema } from "@shared/types/redemption";
import { SafetyGradesResponseSchema } from "@shared/types/report-cards-v9";
import { ReportCardsV9ResponseSchema } from "@shared/types/report-cards-v9-current";
import { ReportCardsV9DetailResponseSchema } from "@shared/types/report-cards-v9-projections";
import { ResolveResponseSchema } from "@shared/types/resolve";
import { RiskCheckResponseSchema } from "@shared/types/risk-check";
import {
  SafetyScoreHistoryResponseSchema,
  SafetyScoreHistoryV2ResponseSchema,
} from "@shared/types/safety-score-history";
import { StabilityIndexResponseSchema, UsdsStatusResponseOutputSchema } from "@shared/types/stability";
import { HealthResponseSchema, PublicStatusHistoryResponseSchema } from "@shared/types/status";
import { TelegramPulseOutputSchema } from "@shared/types/status/telegram";
import {
  StressSignalDetailResponseSchema,
  StressSignalsAllResponseSchema,
} from "@shared/types/stress";
import {
  NonUsdShareResponseSchema,
  StablecoinChartResponseSchema,
  StablecoinDetailResponseSchema,
  StablecoinListResponseSchema,
  StablecoinSummaryResponseSchema,
  SupplyHistoryResponseSchema,
} from "@shared/types/supply";
import { TapeEventsResponseSchema } from "@shared/types/tape-event";
import {
  YieldAdapterManifestResponseSchema,
  YieldHistoryResponseSchema,
  YieldRankingsResponseSchema,
} from "@shared/types/yield";
import { YieldRankingsSummaryResponseSchema } from "@shared/types/yield-summary";

export { PUBLIC_API_RESPONSE_COMPONENT_SCHEMAS } from "./public-api-component-schemas";

/**
 * snapshot-day deliberately remains a JsonValue debt entry in the artifact
 * catalog: it is a raw historical V8/V9 producer envelope whose large inline
 * union would be brittle and low-value as a published schema.
 */

// Frontend schemas validate the body after metadata extraction. Public schemas
// describe the complete wire response, including the reserved map entry.
const FreshnessEnvelopeShape = { _meta: ApiMetaEnvelopeSchema.optional() };

export const PUBLIC_API_RESPONSE_SCHEMAS = {
  HealthResponse: HealthResponseSchema,
  StablecoinDetailResponse: StablecoinDetailResponseSchema,
  StablecoinSummaryResponse: StablecoinSummaryResponseSchema,
  NonUsdShareResponse: NonUsdShareResponseSchema,
  SnapshotsIndexResponse: SnapshotsIndexResponseSchema,
  SnapshotCoinResponse: SnapshotCoinResponseSchema,
  StablecoinListResponse: StablecoinListResponseSchema.extend({
    ...FreshnessEnvelopeShape,
    // The runtime map decoders quarantine invalid entries. Document the normalized values.
    fxReferenceObservations: z.record(z.string(), FxReferenceEvidenceSchema).optional(),
    selectedPegReferences: z.record(z.string(), SelectedPegReferenceSchema).optional(),
  }),
  StablecoinReservesResponse: StablecoinReservesResponseSchema,
  StablecoinChartResponse: StablecoinChartResponseSchema,
  PegSummaryResponse: PegSummaryResponseSchema,
  DexLiquidityResponse: DexLiquidityMapSchema,
  DepegEventsResponse: DepegEventsResponseSchema.extend({
    events: z.array(DepegEventSchema.safeExtend({
      referenceHold: PegReferenceHoldSchema.optional(),
    })),
  }),
  TapeEventsResponse: TapeEventsResponseSchema,
  UsdsStatusResponse: UsdsStatusResponseOutputSchema.extend(FreshnessEnvelopeShape),
  DexLiquidityHistoryResponse: DexLiquidityHistoryResponseSchema,
  ReportCardsV9Response: ReportCardsV9ResponseSchema,
  ReportCardsV9DetailResponse: ReportCardsV9DetailResponseSchema,
  SafetyGradesResponse: SafetyGradesResponseSchema,
  DependencyGraphResponse: DependencyGraphResponseSchema,
  DependencyScenariosResponse: DependencyScenariosResponseSchema,
  DdrResponse: DdrResponseSchema,
  DdrrResponse: DdrrResponseOpenApiSchema,
  RedemptionBackstopsResponse: RedemptionBackstopsResponseSchema,
  StabilityIndexResponse: StabilityIndexResponseSchema,
  BlacklistResponse: BlacklistResponseSchema,
  BlacklistSummaryResponse: BlacklistSummaryResponseSchema,
  StressSignalsResponse: z.union([StressSignalsAllResponseSchema, StressSignalDetailResponseSchema]),
  MintBurnFlowsResponse: z.union([MintBurnFlowsResponseSchema, MintBurnPerCoinResponseSchema]),
  MintBurnEventsResponse: MintBurnEventsResponseSchema,
  YieldRankingsResponse: YieldRankingsResponseSchema,
  // `?projection=summary` returns a different 200 body from the same path, so both
  // variants are published and the operation points at both (F5).
  YieldRankingsSummaryResponse: YieldRankingsSummaryResponseSchema,
  YieldAdapterManifestResponse: YieldAdapterManifestResponseSchema,
  YieldHistoryResponse: YieldHistoryResponseSchema,
  ChainsResponse: ChainsResponseSchema,
  SupplyHistoryResponse: SupplyHistoryResponseSchema,
  SafetyScoreHistoryResponse: SafetyScoreHistoryResponseSchema,
  SafetyScoreHistoryV2Response: SafetyScoreHistoryV2ResponseSchema,
  DailyDigestResponse: DailyDigestResponseOutputSchema,
  DigestArchiveResponse: DigestArchiveResponseSchema,
  DigestSnapshotResponse: DigestSnapshotResponseSchema,
  PublicStatusHistoryResponse: PublicStatusHistoryResponseSchema,
  TelegramPulseResponse: TelegramPulseOutputSchema,
  ComplianceListResponse: ComplianceListResponseSchema,
  ComplianceCoinResponse: ComplianceCoinResponseSchema,
  ResolveResponse: ResolveResponseSchema,
  RiskCheckResponse: RiskCheckResponseSchema,
} as const satisfies Record<string, z.ZodType>;

export type PublicApiResponseSchemaName = keyof typeof PUBLIC_API_RESPONSE_SCHEMAS;
