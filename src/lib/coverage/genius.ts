import {
  GENIUS_AUTHORIZATION_STATUS_DESCRIPTIONS,
  GENIUS_STATUS_SHORT_LABELS,
} from "@shared/lib/genius";
import type { GeniusClientProfile } from "@shared/types/stablecoin-client-meta";
import type { CoverageStatus } from "@/lib/coverage-types";
import {
  createPresetStatus,
  definePresetCoverageFeature,
  legendItemsFromPresets,
  type CoverageStatusPreset,
} from "./shared";

function preset(kind: keyof typeof GENIUS_AUTHORIZATION_STATUS_DESCRIPTIONS, tone: CoverageStatusPreset["tone"], sortRank: number): CoverageStatusPreset {
  return { kind, label: GENIUS_STATUS_SHORT_LABELS[kind], tone, sortRank, available: true, detail: GENIUS_AUTHORIZATION_STATUS_DESCRIPTIONS[kind] };
}

const GENIUS_STATUS_PRESETS = {
  "ppsi-approved": preset("ppsi-approved", "emerald", 7),
  "state-qualified": preset("state-qualified", "emerald", 6),
  "official-application-pending": preset("official-application-pending", "amber", 5),
  "issuer-announced-intent": preset("issuer-announced-intent", "sky", 4),
  "no-public-authorization-found": preset("no-public-authorization-found", "slate", 3),
  "not-applicable": preset("not-applicable", "slate", 2),
  unknown: preset("unknown", "amber", 1),
  unassessed: {
    kind: "unassessed",
    label: "Not Assessed",
    tone: "slate",
    available: false,
    sortRank: 0,
    detail:
      "No structured GENIUS Act assessment is available for this active stablecoin. Missing metadata is not an authorization, no-authorization, or not-applicable finding.",
  },
} satisfies Record<string, CoverageStatusPreset>;

function resolveGenius(profile?: GeniusClientProfile | null): CoverageStatus {
  if (!profile) {
    return createPresetStatus(GENIUS_STATUS_PRESETS.unassessed);
  }

  return createPresetStatus(GENIUS_STATUS_PRESETS[profile.authorizationStatus]);
}

const GENIUS_LEGEND = legendItemsFromPresets(GENIUS_STATUS_PRESETS, [
  "ppsi-approved",
  "state-qualified",
  "official-application-pending",
  "issuer-announced-intent",
  "no-public-authorization-found",
  "not-applicable",
  "unknown",
  "unassessed",
]);

export const coverageFeature = definePresetCoverageFeature({
  presets: GENIUS_STATUS_PRESETS,
  breakdown: [
    { key: "ppsi-approved", label: "ppsi approved" },
    { key: "state-qualified", label: "state qualified" },
    { key: "official-application-pending", label: "filing pending" },
    { key: "issuer-announced-intent", label: "issuer intent" },
    { key: "no-public-authorization-found", label: "none found" },
    { key: "not-applicable", label: "not applicable" },
    { key: "unknown", label: "unknown" },
    { key: "unassessed", label: "not assessed" },
  ],
  legendItems: GENIUS_LEGEND,
  resolve: resolveGenius,
});
