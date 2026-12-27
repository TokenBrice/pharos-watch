import type { CaseStudy } from "@shared/types/editorial-content";
import usdcSvb2023 from "./usdc-svb-2023.json";
import terraUst2022 from "./terra-ust-2022.json";
import daiBlackThursday from "./dai-black-thursday.json";
import usdeOracle2025 from "./usde-oracle-2025.json";
import buidlTokenizedTbill2025 from "./buidl-tokenized-tbill-2025.json";
import usycNavPricing2025 from "./usyc-nav-pricing-2025.json";
import usd0ppUsual2025 from "./usd0pp-usual-2025.json";
import crvusdExploitTrilogy from "./crvusd-exploit-trilogy.json";
import ironTitan2021 from "./iron-titan-2021.json";
import feiProtocol from "./fei-protocol.json";
import usrResolv2026 from "./usr-resolv-2026.json";
import pmusdPreciousMetals from "./pmusd-precious-metals.json";
import apxusdDatCollateral from "./apxusd-dat-collateral.json";
import lusdFlightToSafety2023 from "./lusd-flight-to-safety-2023.json";
import streamElixirContagion2025 from "./stream-elixir-contagion-2025.json";
import busdPaxos2023 from "./busd-paxos-2023.json";
import multichainUsdc2023 from "./multichain-usdc-2023.json";
import eurtMicaExit2024 from "./eurt-mica-exit-2024.json";
import maiQidaoBridge2023 from "./mai-qidao-bridge-2023.json";
import susdSip4202025 from "./susd-sip420-2025.json";
import fdusdSunFdt2025 from "./fdusd-sun-fdt-2025.json";
import usdfFalcon2025 from "./usdf-falcon-2025.json";
import usdnNeutrino2022 from "./usdn-neutrino-2022.json";
import usdxKava2022 from "./usdx-kava-2022.json";
import ftxContagion2022 from "./ftx-contagion-2022.json";
import usddTronReserve2024 from "./usdd-tron-reserve-2024.json";
import usdrRealUsd2023 from "./usdr-real-usd-2023.json";
import usdbBlast2026 from "./usdb-blast-2026.json";
import xnkKinka2026 from "./xnk-kinka-2026.json";

/**
 * Canonical display + sitemap order. Tier 1 (one per archetype, marquee) first,
 * then Tier 2. The hub grid and `generateStaticParams` both follow this order.
 */
export const CASE_STUDY_LIST = [
  usdcSvb2023,
  lusdFlightToSafety2023,
  terraUst2022,
  daiBlackThursday,
  usdeOracle2025,
  buidlTokenizedTbill2025,
  usycNavPricing2025,
  usd0ppUsual2025,
  crvusdExploitTrilogy,
  susdSip4202025,
  ironTitan2021,
  usdnNeutrino2022,
  feiProtocol,
  usrResolv2026,
  streamElixirContagion2025,
  usdfFalcon2025,
  fdusdSunFdt2025,
  busdPaxos2023,
  multichainUsdc2023,
  ftxContagion2022,
  usdrRealUsd2023,
  eurtMicaExit2024,
  usddTronReserve2024,
  usdxKava2022,
  maiQidaoBridge2023,
  pmusdPreciousMetals,
  apxusdDatCollateral,
  usdbBlast2026,
  xnkKinka2026,
] as readonly CaseStudy[];

export const CASE_STUDY_OUTCOME_COUNTS: Readonly<Record<CaseStudy["outcome"], number>> =
  CASE_STUDY_LIST.reduce(
    (counts, study) => ({ ...counts, [study.outcome]: counts[study.outcome] + 1 }),
    { survived: 0, wounded: 0, died: 0 },
  );

export const CASE_STUDY_HUB = {
  title: `Stablecoin Collapse Post-Mortems: ${CASE_STUDY_LIST.length} Case Studies`,
  heading: "Stablecoin Collapse Post-Mortems & Case Studies",
  description: `${CASE_STUDY_LIST.length} historical stablecoin post-mortems and failure case studies, from Terra to USDC at SVB. See what broke and how each played out (${CASE_STUDY_OUTCOME_COUNTS.died} died, ${CASE_STUDY_OUTCOME_COUNTS.wounded} wounded, ${CASE_STUDY_OUTCOME_COUNTS.survived} survived).`,
};

export const CASE_STUDIES: Record<string, CaseStudy> = Object.fromEntries(
  CASE_STUDY_LIST.map((study) => [study.slug, study]),
);

/** Reverse lookups so other surfaces can link inward to a coin's / event's study. */
export const CASE_STUDY_BY_DEPEG_SLUG: Record<string, CaseStudy> = Object.fromEntries(
  CASE_STUDY_LIST.filter((s) => s.depegEventSlug).map((s) => [s.depegEventSlug!, s]),
);
