import { getBlacklistStablecoinById } from "@shared/lib/blacklist-contract-specs";

// Keep this projection independent of generated coin data for phase-zero sitemap generation.
const CURATED_SUBHUBS = [
  ["usdt-tether", "usdt"],
  ["usdc-circle", "usdc"],
  ["paxg-paxos", "paxg"],
] as const;

export const FREEZEWATCH_SUBHUB_ROUTES = CURATED_SUBHUBS.flatMap(([id, slug]) => {
  const symbol = getBlacklistStablecoinById(id);
  return symbol ? [{ id, slug, symbol, href: `/freezewatch/${slug}/` as const }] : [];
});
