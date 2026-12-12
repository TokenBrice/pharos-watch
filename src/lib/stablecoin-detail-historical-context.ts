import type { StablecoinLink } from "@shared/types/stablecoin-meta-primitives";
import type { FaqItem } from "@/lib/faq";

interface StablecoinHistoricalContext {
  faq: FaqItem;
  profileHeading: string;
  references: StablecoinLink[];
}

/** Reviewed historical context, separate from the dossier's live peg verdict. */
export const STABLECOIN_HISTORICAL_CONTEXT: Readonly<Partial<Record<string, StablecoinHistoricalContext>>> = {
  "hyusd-hylo": {
    faq: {
      question: "Why did hyUSD depeg in December 2026?",
      answer:
        "Hylo paused redemptions after a hyloSOL pricing exploit on December 11. CoinGecko’s five-minute quotes fell from $0.9945 at 23:30 UTC to $0.8905 at 23:35 UTC. On December 12, Bitquery recorded a trade near $0.31. The lowest five-minute CoinGecko sample through 17:58 UTC was $0.6492. Individual trades can fall between samples.",
    },
    profileHeading: "December 2026 hyUSD depeg",
    references: [
      { label: "Hylo incident report", url: "https://x.com/hylo_so/status/2131576253475946896" },
      { label: "CoinGecko hyUSD prices", url: "https://www.coingecko.com/en/coins/hylo-usd" },
      { label: "Bitquery trade analysis", url: "https://bitquery.io/investigations/hylo-exploit-solana-stablecoin" },
    ],
  },
  "usdc-circle": {
    faq: {
      question: "Has USDC depegged?",
      answer:
        "Yes. USDC traded below its $1 target in March 2023 after Silicon Valley Bank failed and Circle disclosed reserve exposure to the bank. It recovered after authorities announced protection for SVB depositors. This historical recovery is not a guarantee of future peg stability.",
    },
    profileHeading: "USDC depeg history",
    references: [
      { label: "March 2023 USDC depeg timeline", url: "/depeg/usdc-2023-03-11/" },
      { label: "Why USDC depegged during the SVB crisis", url: "/learn/case-studies/usdc-svb-2023/" },
    ],
  },
};
