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

let decoded: readonly MethodologyDomain[] | undefined;

/** Only the tape projector needs release prose. Inflate once on first use, outside Worker startup. */
export function getMethodologyTapeDomains(): readonly MethodologyDomain[] {
  return decoded ??= domains.map(({ changelogGzip, ...lane }) => ({
    ...lane,
    changelog: JSON.parse(strFromU8(gunzipSync(base64ToBytes(changelogGzip)))) as MethodologyTapeEntry[],
  }));
}
