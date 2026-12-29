export const CHECKS = ["deployments", "supply", "yield", "untracked-supply", "controls", "links", "deployment-chains", "listed-supply"] as const;
export type RegistryDriftCheck = (typeof CHECKS)[number];

export interface Finding { key: string; text: string; /** CoinGecko's supply divided by ours. */ ratio?: number; /** Carried over from the open issue, not confirmed by this run. */ kept?: true }
export interface Comparison {
  compared: number;
  note?: string;
  findings: Finding[];
  /** True for a finding key that this run could not judge. */
  unread?: (subject: string) => boolean;
  /** True when too little was read for a result without findings to count as clean. */
  mostlyUnread?: boolean;
}
export interface Section extends Omit<Comparison, "unread" | "mostlyUnread"> { check: RegistryDriftCheck; accepted: number; unavailable?: string }

export interface RegistryCoin {
  id: string;
  symbol: string;
  status?: string;
  flags?: { yieldBearing?: boolean };
  geckoId?: string;
  llamaId?: string;
  contracts?: readonly { chain: string; address: string }[];
  links?: readonly { url: string }[];
  notices?: readonly { sources?: readonly { url: string }[] }[];
}

/** An undefined source does not apply. Null means that the supply could not be verified. */
export interface PublishedCoin {
  id: string;
  native: number | null | undefined;
  listedNative?: number | null;
  usd: number | null;
}
