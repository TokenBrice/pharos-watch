import type { StablecoinClientListMeta } from "../../types/stablecoin-client-meta";

/** The generator validates each field-set index and row against the original projection. */
export function decodeClientList({ fields, rows }: { fields: string[][]; rows: unknown[][] }): StablecoinClientListMeta[] {
  return rows.map((row) => {
    const keys = fields[row[0] as number];
    const coin: Record<string, unknown> = {};
    for (let i = 0; i < keys.length; i++) coin[keys[i]] = row[i + 1];
    return coin as StablecoinClientListMeta;
  });
}
