import type { BlacklistStatusBucketKey } from "@shared/lib/blacklist-status-buckets";
import { FREEZE_STATUS_TAXONOMY } from "@shared/lib/classification/freeze";

export const FREEZEWATCH_BUCKET_LABELS: Record<BlacklistStatusBucketKey, string> = {
  yes: FREEZE_STATUS_TAXONOMY.direct.bucketLabel,
  upstream: FREEZE_STATUS_TAXONOMY.upstream.bucketLabel,
  possible: FREEZE_STATUS_TAXONOMY.possible.bucketLabel,
  no: FREEZE_STATUS_TAXONOMY["none-known"].bucketLabel,
};

export const FREEZEWATCH_BUCKET_DESCRIPTIONS: Record<BlacklistStatusBucketKey, string> = {
  yes: "Issuer or contract can freeze, block, or seize holder balances.",
  upstream: "No direct lock; backed by freezable collateral or parent assets.",
  possible: "Upgradeable or pausable admin controls without confirmed address freezing.",
  no: "No direct, upstream, or admin freeze path in reviewed model.",
};
