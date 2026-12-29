import { METHODOLOGY_METRIC_SECTION_IDS } from "../../methodology-anchors";
import { defineMethodologySectionContent } from "../shared";
import { SAFETY_CORE_AND_LIMITS_PARAGRAPHS } from "./core-and-limits";
import { SAFETY_EVIDENCE_AND_RESERVES_PARAGRAPHS } from "./evidence-and-reserves";
import { SAFETY_EXIT_AND_MORPHO_PARAGRAPHS } from "./exit-and-morpho";
import { SAFETY_PUBLICATION_AND_ADMISSION_PARAGRAPHS } from "./publication-and-admission";

export const SAFETY_SCORES_SECTION_CONTENT = defineMethodologySectionContent({
  id: METHODOLOGY_METRIC_SECTION_IDS.safety,
  title: "Safety Scores Grading Methodology",
  markdownParagraphs: [
    ...SAFETY_CORE_AND_LIMITS_PARAGRAPHS,
    ...SAFETY_EXIT_AND_MORPHO_PARAGRAPHS,
    ...SAFETY_EVIDENCE_AND_RESERVES_PARAGRAPHS,
    ...SAFETY_PUBLICATION_AND_ADMISSION_PARAGRAPHS,
  ],
  historyLinks: [
    { label: "Safety Score release history", href: "/methodology/scoring-changelog/" },
    { label: "Morpho calibration and activation", href: "/methodology/scoring-changelog/archive/v10/#scoring-v10-19" },
    { label: "W1/W2 research and replay", href: "/methodology/scoring-changelog/archive/v10/#scoring-v10-18" },
    { label: "Track-record replay", href: "/methodology/scoring-changelog/archive/v10/#scoring-v10-16" },
    { label: "Issuer payout and V4 replay", href: "/methodology/scoring-changelog/archive/v9/#scoring-v9-96" },
    { label: "Evidence-count replay", href: "/methodology/scoring-changelog/archive/v9/#scoring-v9-47" },
    { label: "Native-join and commodity-output replay", href: "/methodology/scoring-changelog/archive/v9/#scoring-v9-461" },
    { label: "XAUT circulating-liability reconciliation", href: "/methodology/scoring-changelog/archive/v9/#scoring-v9-94" },
    { label: "Immaterial chain-row ambiguity", href: "/methodology/scoring-changelog/archive/v9/#scoring-v9-93" },
    { label: "Exit posture and reconciliation correction", href: "/methodology/scoring-changelog/archive/v9/#scoring-v9-25" },
    { label: "Recent evidence-rule releases", href: "/methodology/scoring-changelog/archive/v10/" },
    { label: "Historical V8.17 methodology", href: "/methodology/scoring-changelog/archive/v8/#scoring-v8-17" },
  ],
});
