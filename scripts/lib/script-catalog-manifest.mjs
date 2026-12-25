// Explicit membership keeps a new npm script from silently inheriting read-only
// status. Effect and network describe capabilities. Mode describes the default.
const groups = [
  ["remote-write", "remote", "dry-run", "one-time-and-operator-tools", "ci:upsert-red-issue"],
  ["remote-write", "remote", "dry-run", "mutation-safety", "publish:dataset-editions publish:social-previews offload:public-snapshots"],
  ["remote-write", "remote", "check", "daily-social-posters", "publish:daily-social"],
  ["local-write", "remote", "dry-run", "verified-worktree-bootstrap", "agent:worktree"],
  ["read-only", "none", "check", "local-workspace-preparation", "agent:doctor agent:closure-check"],
  ["local-write", "none", "dry-run", "local-workspace-preparation", "agent:gc"],
  ["local-write", "none", "dry-run", "curation-audits", "v9:evidence"],
  ["remote-write", "remote", "check", "validation-command-index", "verify:mechanism-refresh-diff"],
  ["read-only", "none", "check", "validation-command-index", "check:safety-score-v9-data check:entity-registry check:design-docs check:review-registry-wiring"],
  ["read-only", "remote", "check", "worker-incident-evidence-and-status-profile", "ops:d1 check:cron-liveness check:remote-d1-schema"],
  ["local-write", "none", "write", "build-and-generated-artifacts", "generate:design-docs"],
  ["local-write", "remote", "write", "curation-audits", "measure:protocol-api-mechanism-metrics"],
  ["read-only", "none", "check", "operator-cli-contract", "editorial:prompt editorial:scan validate:sidecar-candidate"],
  ["local-write", "remote", "write", "curation-audits", "pulse:fetch"],
  ["local-write", "none", "write", "curation-audits", "pulse:build"],
  ["read-only", "remote", "check", "curation-audits", "gate:runtime ops:due-sweep verify:coin-live"],
  ["local-write", "none", "check", "curation-audits", "check:addition"],
  ["local-write", "remote", "dry-run", "curation-audits", "funding:reconcile refresh:bridge-outsider-reach"],
  ["local-write", "none", "dry-run", "curation-audits", "changelog:collect scaffold:pre-launch-stub"],
  ["local-write", "none", "dry-run", "operator-cli-contract", "tests:retire doc-ownership:edit"],
  ["local-write", "remote", "dry-run", "curation-audits", "refresh:assurance-reports"],
  ["local-write", "local", "execute", "smoke-and-operations", "dev:next qa:a11y qa:visual"],
  ["local-write", "remote", "execute", "smoke-and-operations", "dev preview:agent"],
  ["read-only", "remote", "execute", "smoke-and-operations", "dev:proxy start serve:static-export"],
  ["local-write", "local", "check", "smoke-and-operations", `
    lighthouse:static smoke:static-export-ui validate:worker-smoke validate:worker-heavy-runtime-smoke`],
  ["local-write", "remote", "check", "pr-and-release-gates", `
    check:release check:pages-release check:worker-package validate:pages-smoke check:pr check:pr:static check:focused`],
  ["local-write", "none", "check", "pr-and-release-gates", `
    lint lint:changed lint:typed:changed typecheck typecheck:tests typecheck:worker test test:pr test:watch
    test:v9-resource test:profile test:critical-contracts coverage:critical check:test-plan-parity`],
  ["local-write", "none", "write", "pr-and-release-gates", `
    test-timings:build measure:v9-resource qualify:worker-memory calibrate:v9-resource
    coverage:critical:update-baseline test-corpus:update`],
  ["local-write", "none", "write", "local-workspace-preparation", "agent:setup prepare"],
  ["local-write", "none", "write", "build-and-generated-artifacts", `
    bootstrap:generated bootstrap:generated:all bootstrap:generated:history bootstrap:generated:worker
    generated:compile-input postbuild build:world-map
    generate:safety-score-v9-evaluation-build generate:wrangler-crons logos:compact logos:cemetery-atlas
    subset:fonts build:daily-social build:og-cemetery build:og-evergreen`],
  ["local-write", "remote", "write", "build-and-generated-artifacts", `
    build prebuild generated:post-refresh generate:public-datasets refresh:html-fixtures sync:digests dependency-scenarios:compute`],
  ["local-write", "remote", "write", "safety-score-map-refresh", "build:safety-score-map build:safety-score-map:monthly"],
  ["local-write", "remote", "check", "build-and-generated-artifacts", "check:generated-artifacts"],
  ["local-write", "remote", "write", "worker-incident-evidence-and-status-profile", `
    ops:d1-insights ops:worker-memory ops:night-watch-worker ops:worker-incidents`],
  ["read-only", "remote", "check", "worker-incident-evidence-and-status-profile", "ops:watch-worker-cron ops:cron-delivery ops:worker-status-profile"],
  ["read-only", "remote", "check", "http-route-telemetry", "ops:http-telemetry"],
  ["local-write", "local", "write", "worker-incident-evidence-and-status-profile", "ops:benchmark-worker-compatibility"],
  ["read-only", "none", "check", "worker-incident-evidence-and-status-profile", "ops:worker-evidence-report"],
  ["read-only", "remote", "check", "smoke-and-operations", `
    test:smoke-api test:smoke-transport test:smoke-ops test:smoke-pages-assets test:smoke-ui test:smoke-ui:mobile
    check:cloudflare-account-state check:safe-browsing seo:live-smoke`],
  ["read-only", "remote", "check", "validation-command-index", `
    audit:deps check:dependency-audit verify:coingecko-ids check:remote-d1-baseline-ledger ci:failures`],
  ["local-write", "remote", "check", "curation-audits", `
    research:dwellir-rpc audit:coverage audit:price-source-depth audit:dependency-reconcile
    calibrate:ddrr check:registry-drift verify:detail-snapshot-sources verify:failure-scenarios`],
  ["read-only", "remote", "check", "curation-audits", "ops:dwellir-audit freeze-stablecoin audit:pricing-providers calibrate:yield-venue-risk check:assurance-freshness"],
  ["local-write", "remote", "write", "curation-audits", `
    candidates:annotations candidates:ai-summaries candidates:l2beat-bridge-routes
    audit:mint-burn-conservation-admission ci:census`],
  ["local-write", "none", "check", "curation-audits", "curation:impact audit:mint-authority-review audit:source-independence backtest:stress-signals digest:curation"],
  ["local-write", "none", "write", "curation-audits", "scenarios:approve"],
  ["read-only", "none", "check", "curation-audits", "audit:live-reserve-config-changes audit:mint-bridge-ownership audit:bridge-route-coverage"],
  ["local-write", "remote", "write", "web-vitals-analysis", "fetch:gsc-search-analytics analyze:web-vitals"],
  ["local-write", "remote", "check", "geo-citation-benchmark", "geo:benchmark"],
  ["read-only", "none", "check", "web-vitals-analysis", "analyze:gsc-coverage analyze:gsc-performance"],
  ["local-write", "remote", "write", "safety-score-capture-time-replay", "safety-score-v9:live-withheld"],
  ["read-only", "remote", "check", "safety-score-capture-time-replay", "safety-score-v9:attribution-evidence"],
  ["local-write", "none", "write", "safety-score-capture-time-replay", `
    report-cards:capture-fixed-input safety-score-v9:admit-receipt safety-score-v9:replay safety-score-v9:diff safety-score-v9:movers
    safety-score-v9:expiry-queue safety-score-v9:missing-data-registry safety-score-v9:curation-worklist safety-score-v9:sensitivity`],
  ["read-only", "none", "check", "safety-score-capture-time-replay", "safety-score-v9:check-monotonicity safety-score-v9:anchor-gate"],
  ["local-write", "none", "check", "validation-command-index", "check:doc-corpus-budget check:route-context-budgets check:site-csp-sync"],
  ["read-only", "none", "check", "validation-command-index", `
    agent:route lint:typed typecheck:guards validate:worker-scheduled-smoke seo:check
    check:critical-coverage-completeness check:test-corpus-budget check:test-tier check:pages-artifact
    check:provider-resilience check:fetch-body-timeouts check:inline-escape-comments check:cross-model-review
    check:dex-census-provider-drift check:unused-code check:sensitive-page-copy check:homepage-health-copy
    check:script-entrypoints check:cli-args-policy check:agent-skills check:architecture-boundaries check:structural
    check:cron-sync check:worker-config check:frozen-invariants check:verified-doc-links check:agent-guides
    check:doc-sync check:env-contract check:migrations check:cron-connections check:sql-safety check:d1-write-fencing check:stablecoin-data
    check:incident-review-keys check:new-asset-evidence-packet check:editorial-content check:failure-scenarios
    check:dependency-review-gaps check:build-size check:phishing-signatures check:feature-flag-inlining
    check:calendar-horizon check:html-fixture-age check:html-fixture-metadata check:runtime-reachability`],
];

const credentials = [
  ["register:telegram", "TELEGRAM_BOT_TOKEN TELEGRAM_WEBHOOK_SECRET"],
  ["ci:census ci:failures ci:upsert-red-issue", "GH_TOKEN"],
  ["dev dev:proxy serve:static-export start", "SITE_API_SHARED_SECRET"],
  ["ops:watch-worker-cron ops:night-watch-worker", "CF_ACCESS_CLIENT_ID CF_ACCESS_CLIENT_SECRET"],
  ["ops:worker-memory ops:worker-incidents ops:cron-delivery", "CLOUDFLARE_WORKERS_ANALYTICS_API_TOKEN CLOUDFLARE_ACCOUNT_ID"],
  ["ops:http-telemetry geo:benchmark", "CLOUDFLARE_ZONE_ANALYTICS_READ"],
  ["ops:worker-status-profile ops:d1 check:remote-d1-schema dependency-scenarios:compute", "CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_D1_DATABASE_ID"],
  ["ops:d1 check:remote-d1-schema ops:d1-insights ops:worker-incidents ops:cron-delivery ops:worker-status-profile dependency-scenarios:compute offload:public-snapshots check:remote-d1-baseline-ledger", "CLOUDFLARE_API_TOKEN"],
  ["offload:public-snapshots", "CLOUDFLARE_ACCOUNT_ID R2_PUBLIC_SNAPSHOT_ARCHIVE_ACCESS_KEY_ID R2_PUBLIC_SNAPSHOT_ARCHIVE_SECRET_ACCESS_KEY"],
  ["publish:dataset-editions publish:social-previews", "CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_API_TOKEN R2_SOCIAL_PREVIEWS_ACCESS_KEY_ID R2_SOCIAL_PREVIEWS_SECRET_ACCESS_KEY"],
  ["publish:daily-social", "CLOUDFLARE_ACCOUNT_ID SAFETY_MAP_KV_TOKEN KV_NAMESPACE_ID"],
  ["publish:daily-social build:safety-score-map build:safety-score-map:monthly candidates:annotations candidates:ai-summaries calibrate:ddrr calibrate:yield-venue-risk check:registry-drift freeze-stablecoin", "PHAROS_API_KEY"],
  ["generate:public-datasets", "PUBLIC_DATASETS_API_KEY"],
  ["sync:digests", "DIGEST_API_KEY"],
  ["ops:dwellir-audit", "DWELLIR_TOKEN"],
  ["research:dwellir-rpc safety-score-v9:attribution-evidence refresh:bridge-outsider-reach", "DWELLIR_API_KEY DRPC_API_KEY"],
  ["research:dwellir-rpc safety-score-v9:attribution-evidence verify:failure-scenarios audit:mint-burn-conservation-admission refresh:bridge-outsider-reach", "ALCHEMY_API_KEY"],
  ["test:smoke-api test:smoke-pages-assets validate:pages-smoke", "SMOKE_API_KEY"],
  ["test:smoke-ops", "OPS_SMOKE_CF_ACCESS_CLIENT_ID OPS_SMOKE_CF_ACCESS_CLIENT_SECRET"],
  ["check:cloudflare-account-state", "CLOUDFLARE_ACCOUNT_STATE_DRIFT_API_TOKEN"],
  ["check:safe-browsing", "GOOGLE_SAFE_BROWSING_API_KEY"],
  ["fetch:gsc-search-analytics", "GOOGLE_APPLICATION_CREDENTIALS"],
  ["analyze:web-vitals", "GA4_ACCESS_TOKEN GOOGLE_APPLICATION_CREDENTIALS CRUX_API_KEY"],
  ["geo:benchmark", "GA4_PROPERTY_ID GA4_ACCESS_TOKEN GOOGLE_APPLICATION_CREDENTIALS"],
];

const supports = [
  ["agent:scripts", "--json --filter --effect --write-doc --check-doc"],
  ["check:generated-artifacts generated:write bootstrap:generated bootstrap:generated:all bootstrap:generated:history bootstrap:generated:worker generated:compile-input generated:post-refresh prebuild generate:safety-score-v9-evaluation-build", "--json --dry-run --only --phase --build-lifecycle --continue-on-error"],
  ["check:generated-artifacts generated:write", "--changed --staged --base --fix"],
  ["check:generated-artifacts", "--integrity-only"],
  ["postbuild preview:agent qa:a11y qa:visual ci:upsert-red-issue", "--dry-run --json"],
  ["publish:dataset-editions publish:social-previews register:telegram", "--dry-run --execute"],
  ["register:telegram", "--check"],
  ["migrate:stablecoin-sidecar", "--dry-run"],
  ["audit:dex-pricing-source-gaps audit:seo-render-budget check:assurance-freshness geo:benchmark", "--json"],
  ["offload:public-snapshots ci:upsert-red-issue", "--execute"],
  ["publish:daily-social", "plan capture publish --dry-run"],
  ["agent:worktree", "--apply"],
  ["agent:doctor agent:closure-check agent:gc v9:evidence check:safety-score-v9-data check:entity-registry ops:d1 check:cron-liveness check:remote-d1-schema generate:design-docs check:design-docs check:review-registry-wiring digest:curation safety-score-v9:curation-worklist editorial:prompt editorial:scan gate:runtime check:addition funding:reconcile refresh:bridge-outsider-reach changelog:collect ops:due-sweep scaffold:pre-launch-stub validate:sidecar-candidate verify:coin-live", "--json"],
  ["v9:evidence", "--dry-run --apply"],
  ["ops:d1 check:remote-d1-schema agent:gc digest:curation refresh:bridge-outsider-reach", "--dry-run --execute"],
  ["agent:closure-check", "--render-md"],
  ["funding:reconcile", "--execute"],
  ["scaffold:pre-launch-stub", "--write"],
  ["doc-ownership:edit sync:digests freeze-stablecoin ops:d1-insights ops:night-watch-worker ops:benchmark-worker-compatibility", "--dry-run"],
  ["doc-ownership:edit digest:curation tests:retire refresh:assurance-reports check:site-csp-sync", "--write"],
  ["sync:digests generate:public-datasets generate:wrangler-crons build:world-map logos:compact logos:cemetery-atlas subset:fonts build:og-cemetery build:og-evergreen", "--check"],
  [`agent:route check:focused check:pr check:pr:static check:script-entrypoints check:cli-args-policy check:unused-code
    check:architecture-boundaries check:doc-corpus-budget check:route-context-budgets check:agent-guides check:env-contract
    check:runtime-reachability check:stablecoin-data check:editorial-content check:cross-model-review ci:failures
    audit:mint-authority-review audit:mint-bridge-ownership audit:coverage audit:price-source-depth audit:source-independence
    calibrate:ddrr curation:impact ops:worker-evidence-report safety-score-v9:movers safety-score-v9:check-monotonicity`, "--json"],
];

function optionsFor(name, rules) {
  return rules.flatMap(([names, options]) => names.split(/\s+/).includes(name) ? options.split(" ") : []);
}

export function scriptCatalogManifest(scripts) {
  const catalog = Object.create(null);
  function add(name, effect, network, defaultMode, docAnchor) {
    if (catalog[name]) throw new Error(`Duplicate script catalog entry: ${name}`);
    catalog[name] = { effect, network, defaultMode, docAnchor,
      credentials: optionsFor(name, credentials), supports: optionsFor(name, supports) };
  }
  for (const [effect, network, mode, anchor, names] of groups) {
    for (const name of names.trim().split(/\s+/)) add(name, effect, network, mode, anchor);
  }
  // These aliases are wired by the shared package owner.
  if (Object.hasOwn(scripts, "agent:scripts")) add("agent:scripts", "local-write", "none", "check", "routing-index");
  if (Object.hasOwn(scripts, "generated:write")) add("generated:write", "local-write", "remote", "write", "build-and-generated-artifacts");
  if (Object.hasOwn(scripts, "register:telegram")) add("register:telegram", "remote-write", "remote", "dry-run", "mutation-safety");
  if (Object.hasOwn(scripts, "audit:dex-pricing-source-gaps")) add("audit:dex-pricing-source-gaps", "local-write", "none", "check", "curation-audits");
  if (Object.hasOwn(scripts, "audit:redemption-registry-parity")) add("audit:redemption-registry-parity", "read-only", "none", "check", "curation-audits");
  if (Object.hasOwn(scripts, "audit:seo-render-budget")) add("audit:seo-render-budget", "read-only", "remote", "check", "web-vitals-analysis");
  if (Object.hasOwn(scripts, "safety-score-v9:mint-posture-queue")) add("safety-score-v9:mint-posture-queue", "local-write", "none", "write", "curation-audits");
  if (Object.hasOwn(scripts, "migrate:stablecoin-sidecar")) add("migrate:stablecoin-sidecar", "local-write", "none", "write", "one-time-and-operator-tools");
  return catalog;
}

export function scriptCatalogErrors(scripts, catalog = scriptCatalogManifest(scripts)) {
  return [
    ...Object.keys(scripts).filter((name) => !Object.hasOwn(catalog, name)).map((name) => `Missing script catalog entry: ${name}`),
    ...Object.keys(catalog).filter((name) => !Object.hasOwn(scripts, name)).map((name) => `Orphan script catalog entry: ${name}`),
  ];
}
