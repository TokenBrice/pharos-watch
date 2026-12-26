export type CommandPaletteStablecoinSearchItem = readonly [
  id: string,
  name: string,
  symbol: string,
  status?: "pre-launch" | "quarantined" | "delisted" | "frozen",
  frozenAt?: string,
];

export type CommandPaletteEntitySearchItem = readonly [
  id: string,
  displayName: string,
  legalName: string,
  roles: readonly string[],
  jurisdiction: string,
  activeDirectCoinCount: number,
];

// Stable import path for the independently chunked, build-generated search projection.
export {
  COMMAND_PALETTE_ENTITIES,
  COMMAND_PALETTE_STABLECOINS,
} from "@/generated/command-palette-search-data";
