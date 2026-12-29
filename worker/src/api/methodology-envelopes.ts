import { createMethodologyEnvelopeFactory } from "../lib/api-response";
import {
  DEPEG_DEWS_METHODOLOGY_VERSION,
  DEPEG_DEWS_METHODOLOGY_VERSION_LABEL,
  DEPEG_DEWS_METHODOLOGY_CHANGELOG_PATH,
} from "@shared/lib/methodology-versions/depeg-dews.generated";
import {
  PSI_METHODOLOGY_VERSION,
  PSI_METHODOLOGY_VERSION_LABEL,
  PSI_METHODOLOGY_CHANGELOG_PATH,
} from "@shared/lib/methodology-versions/stability-index.generated";
import {
  YIELD_METHODOLOGY_VERSION,
  YIELD_METHODOLOGY_VERSION_LABEL,
  YIELD_METHODOLOGY_CHANGELOG_PATH,
} from "@shared/lib/methodology-versions/yield.generated";
import {
  BLACKLIST_TRACKER_METHODOLOGY_VERSION,
  BLACKLIST_TRACKER_METHODOLOGY_VERSION_LABEL,
  BLACKLIST_TRACKER_METHODOLOGY_CHANGELOG_PATH,
} from "@shared/lib/methodology-versions/blacklist-tracker.generated";

export const dewsEnvelope = createMethodologyEnvelopeFactory(
  DEPEG_DEWS_METHODOLOGY_VERSION,
  DEPEG_DEWS_METHODOLOGY_VERSION_LABEL,
  DEPEG_DEWS_METHODOLOGY_CHANGELOG_PATH,
);
export const psiEnvelope = createMethodologyEnvelopeFactory(
  PSI_METHODOLOGY_VERSION,
  PSI_METHODOLOGY_VERSION_LABEL,
  PSI_METHODOLOGY_CHANGELOG_PATH,
);
export const yieldEnvelope = createMethodologyEnvelopeFactory(
  YIELD_METHODOLOGY_VERSION,
  YIELD_METHODOLOGY_VERSION_LABEL,
  YIELD_METHODOLOGY_CHANGELOG_PATH,
);
export const blacklistEnvelope = createMethodologyEnvelopeFactory(
  BLACKLIST_TRACKER_METHODOLOGY_VERSION,
  BLACKLIST_TRACKER_METHODOLOGY_VERSION_LABEL,
  BLACKLIST_TRACKER_METHODOLOGY_CHANGELOG_PATH,
);
