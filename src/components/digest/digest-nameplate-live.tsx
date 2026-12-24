"use client";

import { DigestNameplate } from "@/components/digest/digest-nameplate";
import { useDigestLead } from "@/hooks/use-digest-lead";
import { getDigestModelLabel } from "@/lib/digest-model-label";
import type { DigestContentEntry } from "@shared/types/digest";

/**
 * Masthead edition picked by the same rule as the archive lead, so the issue
 * number, date, and model credit always describe the edition rendered below it.
 */
export function DigestNameplateLive({ initialLead }: { initialLead?: DigestContentEntry }) {
  const { editionNumber, editionDate, servedModel } = useDigestLead(initialLead);
  return (
    <DigestNameplate
      issueNumber={editionNumber ?? undefined}
      date={editionDate ?? undefined}
      author={servedModel ? getDigestModelLabel(servedModel) : undefined}
    />
  );
}
