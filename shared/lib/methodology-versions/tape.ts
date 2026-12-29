import { gunzipSync, strFromU8 } from "fflate";
import { base64ToBytes } from "../base64";
import type { MethodologyChangelogEntry } from "../../types/editorial-content";
import domains from "./tape.generated.json";

export type MethodologyTapeEntry = Pick<MethodologyChangelogEntry,
  "version" | "effectiveAt" | "title" | "date" | "summary" | "impact"
>;

export interface MethodologyDomain {
  domain: string;
  label: string;
  href: string;
  changelog: readonly MethodologyTapeEntry[];
}

/**
 * Only the tape projector needs release prose. Inflate on demand without
 * retaining a ~1.6 MB module-level cache across Worker isolate lifetimes.
 */
export function getMethodologyTapeDomains(): readonly MethodologyDomain[] {
  return domains.map(({ changelogGzip, ...lane }) => ({
    ...lane,
    changelog: JSON.parse(strFromU8(gunzipSync(base64ToBytes(changelogGzip)))) as MethodologyTapeEntry[],
  }));
}
