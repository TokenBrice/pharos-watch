/**
 * Full width for multi-branch collateral pricing (the branch table needs the
 * room); every other review is a tile.
 */
export function oracleModuleSize(summary: { branchCount: number }): "module" | "tile" {
  return summary.branchCount >= 2 ? "module" : "tile";
}
