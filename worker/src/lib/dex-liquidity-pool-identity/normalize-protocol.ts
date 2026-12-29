/** Normalize protocol names for grouping (merge variants, pass through the rest). */
export function normalizeProtocol(project: string): string {
  // DefiLlama's Arc slug, matched before separators are stripped so that names
  // such as `aeroarc` or `aero-arcade` stay their own protocols.
  if (project.trim().toLowerCase() === "aero-arc") return "aero";
  const p = project.toLowerCase().replace(/[-_]/g, "");
  if (p.includes("curve")) return "curve";
  if (p.includes("uniswapv3") || p === "univ3") return "uniswap-v3";
  if (p.includes("uniswapv4")) return "uniswap-v4";
  if (p.includes("uniswap")) return "uniswap-v2";
  if (p.includes("fluid")) return "fluid";
  if (p.includes("meteora")) return "meteora";
  if (p.includes("balancer")) return "balancer";
  if (p.includes("aerodrome")) return "aerodrome";
  // Aero (Aerodrome + Velodrome merger, 2026-10-22): DefiLlama `aero-slipstream`
  // / `aero-basic`, GeckoTerminal/CoinGecko `aero-slipstream-<chain>` /
  // `aero-stable-<chain>` / `aero-volatile-<chain>`, DexScreener `aero`.
  if (p === "aero" || /^aero\s*(slipstream|basic|stable|volatile)/.test(p)) return "aero";
  if (p.includes("velodrome")) return "velodrome";
  if (p.includes("pancakeswap") || p.includes("pcsv")) return "pancakeswap";
  if (p.includes("sushiswap") || p === "sushi") return "sushiswap";
  if (p.includes("carbondefi")) return "carbon-defi";
  if (p.includes("traderjoe")) return "trader-joe";
  if (p.includes("raydium")) return "raydium";
  if (p.includes("orca")) return "orca";
  if (p.includes("stonfi") || p.includes("ston.fi")) return "stonfi";
  if (p.includes("dedust")) return "dedust";
  if (p === "cetus" || p === "cetusclmm") return "cetus";
  if (p === "bluefin" || p === "bluefinspot") return "bluefin";
  if (p.includes("quickswap")) return "quickswap";
  if (p.includes("ekubo")) return "ekubo";
  return project;
}
