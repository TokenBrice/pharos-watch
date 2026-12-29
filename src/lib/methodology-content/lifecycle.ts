import { defineMethodologySectionContent } from "./shared";

export const LIFECYCLE_PHASES_SECTION_CONTENT = defineMethodologySectionContent({
  id: "lifecycle-phases-methodology",
  title: "Stablecoin Lifecycle Phases",
  markdownParagraphs: [
    "Every tracked stablecoin sits in one of five lifecycle phases: active, pre-launch, quarantined, delisted, or frozen. The phase controls which surfaces ingest, score, and display the coin. It is a data-collection lifecycle policy, not a scoring methodology — per-domain version constants (Safety Scores, Liquidity, PegScore + DEWS, PSI, Yield, Mint/Burn Flow, Pricing Pipeline, Blacklist Tracker, Chain Health) are unaffected when a coin transitions between phases.",
    "Active coins receive full data collection subject to each domain's coverage and listing-class eligibility. Under listing policy v2 (dated cutover), tokenized fund shares leave the core stablecoin monetary aggregate without restating prior history; tracked variants, tokenized funds, and review-hold listings remain browsable outside independent core supply. Pre-launch coins have dedicated upcoming profiles but no live data. Quarantined records are temporarily withheld after a reviewed lack of positive supply or market-cap coverage; delisted records failed listing scope. Both retain static profiles without new provider collection. Frozen coins retain historical archive data in the cemetery. Missing price coverage and genuine depegs remain active monitoring problems rather than reasons to hide an asset through lifecycle state.",
  ],
});
