import { defineMethodologySectionContent } from "./shared";

export const INFRASTRUCTURE_SECTION_CONTENT = defineMethodologySectionContent({
  id: "infrastructure-methodology",
  title: "Infrastructure Tagging",
  markdownParagraphs: [
    "Infrastructure tags identify stablecoins that share issuance frameworks, protocol mechanisms, or operational dependencies. Examples include Liquity v1, Liquity v2, and M0.",
    "Tags help Pharos group related assets without pretending they are the same stablecoin. They support navigation, taxonomy pages, comparison context, and dependency-aware risk review.",
    "Infrastructure tags do not override the underlying governance, backing, peg, collateral, or report-card inputs. They are descriptive metadata used to expose shared machinery.",
  ],
});
