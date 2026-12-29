-- rollout-safety: backward-compatible
-- data-migration: reviewed
-- #2936: separate cleanup window only after the PR 4 Worker fleet has soaked.
DELETE FROM cache WHERE key IN (
  'dl-stablecoin-pools',
  'dex-defillama-pool-identities',
  'dex-defillama-curve-identities',
  'circuit:defillama-yields'
);
