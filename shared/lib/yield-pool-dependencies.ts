/** Published alternate sources also carry provider inputs and freshness risk. */
export function isDefiLlamaDataSource(dataSource?: string): boolean {
  return dataSource === "defillama" || dataSource === "defillama-auto";
}

type Source = { dataSource?: string };

export function usesDefiLlamaPools(rows: readonly (Source & { altSources?: readonly Source[] })[]): boolean {
  return rows.some((row) => isDefiLlamaDataSource(row.dataSource) ||
    row.altSources?.some((alternate) => isDefiLlamaDataSource(alternate.dataSource)));
}
