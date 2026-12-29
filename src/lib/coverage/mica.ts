import { MICA_STATUS_DESCRIPTIONS } from "@shared/lib/mica";
import type { MicaProfile } from "@shared/types/stablecoin-meta-compliance-schemas";
import type { CoverageStatus } from "@/lib/coverage-types";
import {
  createPresetStatus,
  definePresetCoverageFeature,
  legendItemsFromPresets,
  type CoverageStatusPreset,
} from "./shared";

function preset(kind: keyof typeof MICA_STATUS_DESCRIPTIONS, tone: CoverageStatusPreset["tone"], sortRank: number, label: string, spokenLabel?: string): CoverageStatusPreset {
  return { kind, label, tone, sortRank, available: true, detail: MICA_STATUS_DESCRIPTIONS[kind], ...(spokenLabel && { spokenLabel }) };
}

const MICA_STATUS_PRESETS = {
  authorized: preset("authorized", "emerald", 5, "Authorized"),
  pending: preset("pending", "amber", 4, "Pending"),
  transitional: preset("transitional", "amber", 3, "Transitional"),
  "non-compliant": preset("non-compliant", "rose", 2, "Non-Comp.", "Non-compliant"),
  "out-of-scope": preset("out-of-scope", "slate", 1, "Out Scope", "Out of scope"),
  unassessed: {
    kind: "unassessed",
    label: "Not Assessed",
    tone: "slate",
    available: false,
    sortRank: 0,
    detail:
      "No structured MiCA assessment is available for this active stablecoin. Missing metadata is not an authorization, non-compliance, or out-of-scope finding.",
  },
} satisfies Record<string, CoverageStatusPreset>;

function resolveMica(profile?: Pick<MicaProfile, "status" | "tokenType" | "competentAuthority"> | null): CoverageStatus {
  if (!profile) {
    return createPresetStatus(MICA_STATUS_PRESETS.unassessed);
  }

  const status = createPresetStatus(MICA_STATUS_PRESETS[profile.status]);
  const context = [
    profile.tokenType ? `Token type: ${profile.tokenType}.` : null,
    profile.competentAuthority ? `Authority: ${profile.competentAuthority}.` : null,
  ].filter(Boolean);

  return context.length > 0 ? { ...status, detail: `${status.detail} ${context.join(" ")}` } : status;
}

const MICA_LEGEND = legendItemsFromPresets(MICA_STATUS_PRESETS, [
  "authorized",
  "pending",
  "transitional",
  "non-compliant",
  "out-of-scope",
  "unassessed",
]);

export const coverageFeature = definePresetCoverageFeature({
  presets: MICA_STATUS_PRESETS,
  breakdown: [
    { key: "authorized", label: "authorized", tone: "emerald" },
    { key: "pending", label: "pending", tone: "amber" },
    { key: "transitional", label: "transitional", tone: "amberMuted" },
    { key: "non-compliant", label: "non-compliant", tone: "redHeavy" },
    { key: "out-of-scope", label: "out-of-scope", tone: "gap" },
    { key: "unassessed", label: "not assessed", tone: "gap" },
  ],
  legendItems: MICA_LEGEND,
  resolve: resolveMica,
});
