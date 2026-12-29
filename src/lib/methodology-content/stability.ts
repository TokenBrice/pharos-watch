import { METHODOLOGY_METRIC_SECTION_IDS } from "../methodology-anchors";
import { defineMethodologySectionContent } from "./shared";

export const PSI_REFERENCE_ADMISSION_DESCRIPTION =
  "PSI scores confirmed peer-relative events on their own lower-confidence basis. For other non-USD events, the public FX evidence switch ships off. During a closure, a fresh same-unit legacy quote can score a severe move. With the switch on, PSI uses an admitted quote and reference or a validated trade in the peg unit. When a comparison is held, PSI can carry the last admitted contribution for that event. Reviewed exclusions and gaps in recorded event coverage leave DEWS stress eligible.";

export const STABILITY_INDEX_SECTION_CONTENT = defineMethodologySectionContent({
  id: METHODOLOGY_METRIC_SECTION_IDS.stability,
  title: "Stability Index Methodology",
  markdownParagraphs: [
    "The Pharos Stability Index (PSI) compresses stress across the core stablecoin monetary aggregate into a 0-100 condition score. Under listing policy v2 (v3.71, core-stablecoins-v2), tokenized fund shares leave the core aggregate on a dated cutover; published history is not restated and pre-cutover replays keep the frozen core-stablecoins-v1 membership. Tracked variants, tokenized funds, and review-hold listings stay browsable but are excluded from independent core supply. PSI starts at 100, subtracts penalties for severity, breadth, and stress breadth, then adds a clamped trend term before mapping the result into condition bands from BEDROCK to MELTDOWN.",
    PSI_REFERENCE_ADMISSION_DESCRIPTION,
    "Methodology v3.69 applies the same closed-market rule to history: a gold, silver or FX depeg that began while its market was shut and stayed under 25% no longer counts if it ended within six hours of the reopen, and otherwise counts from the reopen. Past daily scores were corrected by removing only those events' effect.",
    "Methodology v3.68 scores open depegs on gold, silver and FX pegs against today's reference rather than the reference on the day they opened, and holds FX, gold and silver contributions at their last pre-closure value while their market is shut.",
    "Pre-depeg stress breadth excludes active events.",
    "Severity captures how bad current deviations are. Breadth captures how many assets are involved. Stress breadth captures how many stablecoins are elevated in DEWS. Trend captures whether the system is getting better or worse over the current window: negative trend reduces the score, while positive trend can offset part of the penalty.",
    "PSI is deliberately conservative: one small depeg should not move the entire market condition, but simultaneous broad stress should pull the index down even if no single coin dominates the tape.",
    "Methodology v3.67 can change repaired historical scores without changing formula weights or condition bands. Audit repairs and bounded backfills use canonical daily-price, native-domain and DEWS archive inputs with a shared twenty-one-day supply lookback. Historical trend pairs admitted supply identities; unavailable prior denominators or required missing DEWS archives preserve accepted days rather than inventing flat growth or zero stress. Exclusion/restoration rebuilds the post-audit eligible event universe atomically with event provenance. Contributor factors retain scoring precision and thirty-day statistics use source-anchored UTC coverage. Fixed-clock changed-day attribution and owner review remain release prerequisites, not completed repair claims.",
  ],
});
