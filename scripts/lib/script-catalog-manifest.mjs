// Explicit membership keeps a new npm script from silently inheriting read-only
// status. Effect and network describe capabilities. Mode describes the default.
const groups = [
  ["read-only", "none", "check", "routing-index", "agent:scripts agent:query"],
  ["remote-write", "remote", "dry-run", "mutation-safety", "publish:dataset-editions publish:social-previews register:telegram"],
  ["remote-write", "remote", "check", "daily-social-posters", "publish:daily-social"],
  ["local-write", "remote", "dry-run", "verified-worktree-bootstrap", "agent:worktree"],
  ["read-only", "none", "check", "local-workspace-preparation", "agent:doctor"],
  ["local-write", "none", "dry-run", "curation-audits", "v9:evidence"],
  ["remote-write", "remote", "check", "validation-command-index", "verify:mechanism-refresh-diff"],
  ["read-only", "none", "check", "validation-command-index", "check:safety-score-v9-data check:entity-registry check:design-docs check:review-registry-wiring"],
  ["read-only", "remote", "check", "worker-incident-evidence-and-status-profile", "ops:d1 check:cron-liveness check:remote-d1-schema"],
  ["read-only", "none", "check", "operator-cli-contract", "editorial:prompt editorial:scan validate:sidecar-candidate"],
  ["local-write", "remote", "write", "curation-audits", "pulse:fetch"],
  ["local-write", "none", "write", "curation-audits", "pulse:build safety-score-v9:mint-posture-queue"],
  ["read-only", "remote", "check", "curation-audits", "gate:runtime ops:due-sweep verify:coin-live"],
  ["local-write", "none", "check", "curation-audits", "check:addition"],
  ["local-write", "remote", "dry-run", "curation-audits", "funding:reconcile refresh:bridge-outsider-reach"],
  ["local-write", "none", "dry-run", "curation-audits", "changelog:collect scaffold:pre-launch-stub"],
  ["local-write", "local", "execute", "smoke-and-operations", "dev:next qa:a11y qa:visual"],
  ["local-write", "remote", "execute", "smoke-and-operations", "dev preview:agent"],
  ["read-only", "remote", "execute", "smoke-and-operations", "dev:proxy start serve:static-export"],
  ["local-write", "local", "check", "smoke-and-operations", `
    lighthouse:static smoke:static-export-ui validate:worker-smoke validate:worker-heavy-runtime-smoke`],
  ["local-write", "remote", "check", "pr-and-release-gates", `
    check:release check:pages-release check:worker-package validate:pages-smoke check:pr check:pr:static check:focused`],
  ["local-write", "none", "check", "pr-and-release-gates", `
    lint lint:changed lint:typed:changed typecheck typecheck:tests typecheck:tests:root typecheck:tests:worker typecheck:worker test test:pr test:watch
    test:v9-resource test:profile test:critical-contracts coverage:critical check:test-plan-parity`],
  ["read-only", "none", "check", "pr-and-release-gates", "lint:advisory"],
  ["local-write", "none", "write", "pr-and-release-gates", `
    test-timings:build measure:v9-resource calibrate:v9-resource`],
  ["local-write", "none", "write", "local-workspace-preparation", "agent:setup prepare"],
  ["local-write", "none", "write", "build-and-generated-artifacts", `
    bootstrap:generated bootstrap:generated:all bootstrap:generated:history bootstrap:generated:worker
    generated:compile-input methodology:sync postbuild build:world-map
    generate:safety-score-v9-evaluation-build generate:wrangler-crons logos:compact
    subset:fonts build:daily-social build:og-cemetery build:og-evergreen`],
  ["local-write", "remote", "write", "build-and-generated-artifacts", `
    build prebuild generated:post-refresh generated:write refresh:html-fixtures`],
  ["local-write", "remote", "write", "safety-score-map-refresh", "build:safety-score-map build:safety-score-map:monthly"],
  ["local-write", "remote", "check", "build-and-generated-artifacts", "check:generated-artifacts"],
  ["local-write", "remote", "write", "worker-incident-evidence-and-status-profile", `
    ops:d1-insights ops:worker-memory ops:night-watch-worker ops:worker-incidents`],
  ["read-only", "remote", "check", "worker-incident-evidence-and-status-profile", "ops:watch-worker-cron ops:cron-delivery"],
  ["read-only", "none", "check", "worker-incident-evidence-and-status-profile", "ops:worker-evidence-report"],
  ["read-only", "remote", "check", "smoke-and-operations", `
    test:smoke-api test:smoke-transport test:smoke-ops test:smoke-pages-assets test:smoke-ui test:smoke-ui:mobile
    check:cloudflare-account-state check:safe-browsing`],
  ["read-only", "remote", "check", "validation-command-index", `
    audit:deps check:dependency-audit verify:coingecko-ids check:remote-d1-baseline-ledger ci:failures`],
  ["local-write", "remote", "check", "curation-audits", `
    research:dwellir-rpc audit:coverage audit:price-source-depth audit:dependency-reconcile
    calibrate:ddrr check:registry-drift verify:detail-snapshot-sources verify:failure-scenarios`],
  ["read-only", "remote", "check", "curation-audits", "ops:dwellir-audit freeze-stablecoin audit:pricing-providers calibrate:yield-venue-risk check:assurance-freshness"],
  ["local-write", "remote", "write", "curation-audits", `
    candidates:annotations candidates:ai-summaries candidates:l2beat-bridge-routes ci:census`],
  ["local-write", "none", "check", "curation-audits", "curation:impact audit:mint-authority-review audit:source-independence backtest:stress-signals digest:curation"],
  ["local-write", "none", "write", "curation-audits", "scenarios:approve"],
  ["read-only", "none", "check", "curation-audits", "audit:mint-bridge-ownership audit:bridge-route-coverage"],
  ["local-write", "remote", "write", "web-vitals-analysis", "fetch:gsc-search-analytics analyze:web-vitals"],
  ["local-write", "remote", "check", "geo-citation-benchmark", "geo:benchmark"],
  ["local-write", "remote", "write", "safety-score-capture-time-replay", "safety-score-v9:live-withheld"],
  ["local-write", "none", "write", "safety-score-capture-time-replay", `
    report-cards:capture-fixed-input safety-score-v9:admit-receipt safety-score-v9:replay safety-score-v9:diff safety-score-v9:movers
    safety-score-v9:expiry-queue safety-score-v9:missing-data-registry safety-score-v9:curation-worklist`],
  ["read-only", "none", "check", "safety-score-capture-time-replay", "safety-score-v9:check-monotonicity safety-score-v9:anchor-gate"],
  ["local-write", "none", "check", "validation-command-index", "check:site-csp-sync"],
  ["read-only", "none", "check", "validation-command-index", `
    agent:route lint:typed typecheck:guards validate:worker-scheduled-smoke seo:check
    check:critical-coverage-completeness check:test-corpus-budget check:test-tier check:pages-artifact
    check:provider-resilience check:fetch-body-timeouts
    check:dex-census-provider-drift check:unused-code check:sensitive-page-copy check:homepage-health-copy
    check:script-entrypoints check:agent-skills check:architecture-boundaries check:structural
    check:cron-sync check:worker-config check:frozen-invariants check:verified-doc-links check:agent-guides
    check:doc-sync check:env-contract check:migrations check:cron-connections check:sql-safety check:d1-write-fencing check:stablecoin-data
    check:incident-review-keys check:new-asset-evidence-packet check:editorial-content check:failure-scenarios
    check:dependency-review-gaps check:build-size check:phishing-signatures check:feature-flag-inlining
    check:calendar-horizon check:html-fixture-age check:html-fixture-metadata check:runtime-reachability`],
];

// Key capabilities by basename. Membership and review deadlines stay with
// MANUAL_OPERATOR_SCRIPTS, so new runbook tools need an explicit classification.
const manualGroups = [
  ["local-write", "none", "check", "audit-dex-pricing-source-gaps refresh-independent-assurance-reports"],
  ["local-write", "none", "write", "qualify-worker-memory benchmark-worker-compatibility-date"],
  ["local-write", "remote", "write", "measure-protocol-api-mechanism-metrics audit-mint-burn-conservation-admission safety-score-movement-ledger"],
  ["local-write", "remote", "check", "export-safety-score-capture-archive"],
  ["read-only", "none", "check", "report-live-reserve-config-changes"],
  ["read-only", "remote", "check", "check-safety-score-attribution-evidence worker-status-profile"],
  ["remote-write", "remote", "dry-run", `
    offload-public-snapshots rebuild-blacklist-current-balances reconcile-blacklist-current-balances-from-kyc-rip
    reconcile-blacklist-events-from-kyc-rip record-depeg-input-corruption replay-blacklist-config-history yield-history-cleanup`],
];

const credentials = [
  ["export-safety-score-capture-archive measure-protocol-api-mechanism-metrics", "CLOUDFLARE_ACCOUNT_ID R2_MEASUREMENTS_ACCESS_KEY_ID R2_MEASUREMENTS_SECRET_ACCESS_KEY"],
  [`safety-score-movement-ledger export-safety-score-capture-archive offload-public-snapshots
    rebuild-blacklist-current-balances reconcile-blacklist-current-balances-from-kyc-rip reconcile-blacklist-events-from-kyc-rip
    record-depeg-input-corruption replay-blacklist-config-history yield-history-cleanup`, "Wrangler"],
  ["offload-public-snapshots", "CLOUDFLARE_ACCOUNT_ID R2_PUBLIC_SNAPSHOT_ARCHIVE_ACCESS_KEY_ID R2_PUBLIC_SNAPSHOT_ARCHIVE_SECRET_ACCESS_KEY"],
  ["worker-status-profile", "CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_D1_DATABASE_ID CLOUDFLARE_API_TOKEN"],
  ["audit-mint-burn-conservation-admission check-safety-score-attribution-evidence", "ALCHEMY_API_KEY DWELLIR_API_KEY"],
  ["check-safety-score-attribution-evidence", "DRPC_API_KEY"],
  ["rebuild-blacklist-current-balances", "ETHERSCAN_API_KEY ETHERSCAN_V2_API_KEY TRONGRID_API_KEY DRPC_API_KEY ALCHEMY_API_KEY"],
  ["reconcile-blacklist-events-from-kyc-rip", "ETHEREUM_RPC_URL"],
  ["replay-blacklist-config-history", "BLACKLIST_REPLAY_RPC_URL"],
  ["register:telegram", "TELEGRAM_BOT_TOKEN TELEGRAM_WEBHOOK_SECRET"],
  ["ci:census ci:failures", "GH_TOKEN"],
  ["dev dev:proxy serve:static-export start", "SITE_API_SHARED_SECRET"],
  ["ops:watch-worker-cron ops:night-watch-worker", "CF_ACCESS_CLIENT_ID CF_ACCESS_CLIENT_SECRET"],
  ["ops:worker-memory ops:worker-incidents ops:cron-delivery", "CLOUDFLARE_WORKERS_ANALYTICS_API_TOKEN CLOUDFLARE_ACCOUNT_ID"],
  ["geo:benchmark", "CLOUDFLARE_ZONE_ANALYTICS_READ"],
  ["ops:d1 check:remote-d1-schema", "CLOUDFLARE_ACCOUNT_ID"],
  ["ops:d1 check:remote-d1-schema ops:d1-insights ops:worker-incidents ops:cron-delivery check:remote-d1-baseline-ledger", "CLOUDFLARE_API_TOKEN"],
  ["publish:dataset-editions publish:social-previews", "CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_API_TOKEN R2_SOCIAL_PREVIEWS_ACCESS_KEY_ID R2_SOCIAL_PREVIEWS_SECRET_ACCESS_KEY"],
  ["publish:daily-social", "CLOUDFLARE_ACCOUNT_ID SAFETY_MAP_KV_TOKEN KV_NAMESPACE_ID"],
  ["publish:daily-social build:safety-score-map build:safety-score-map:monthly candidates:annotations candidates:ai-summaries calibrate:ddrr calibrate:yield-venue-risk check:registry-drift freeze-stablecoin", "PHAROS_API_KEY"],
  ["ops:dwellir-audit", "DWELLIR_TOKEN"],
  ["research:dwellir-rpc refresh:bridge-outsider-reach", "DWELLIR_API_KEY DRPC_API_KEY"],
  ["research:dwellir-rpc verify:failure-scenarios refresh:bridge-outsider-reach", "ALCHEMY_API_KEY"],
  ["test:smoke-api test:smoke-pages-assets validate:pages-smoke", "SMOKE_API_KEY"],
  ["test:smoke-ops", "OPS_SMOKE_CF_ACCESS_CLIENT_ID OPS_SMOKE_CF_ACCESS_CLIENT_SECRET"],
  ["check:cloudflare-account-state", "CLOUDFLARE_ACCOUNT_STATE_DRIFT_API_TOKEN"],
  ["check:safe-browsing", "GOOGLE_SAFE_BROWSING_API_KEY"],
  ["fetch:gsc-search-analytics", "GOOGLE_APPLICATION_CREDENTIALS"],
  ["analyze:web-vitals", "GA4_ACCESS_TOKEN GOOGLE_APPLICATION_CREDENTIALS CRUX_API_KEY"],
  ["geo:benchmark", "GA4_PROPERTY_ID GA4_ACCESS_TOKEN GOOGLE_APPLICATION_CREDENTIALS"],
];

const supports = [
  ["agent:scripts", "--json --filter --effect --domain --credential --manual --all"],
  ["agent:query", "coin doc methodology depeg adapter --section --expand-proofs --diff --toc --version --coin --event --from --to --limit --json"],
  ["check:generated-artifacts generated:write bootstrap:generated bootstrap:generated:all bootstrap:generated:history bootstrap:generated:worker generated:compile-input generated:post-refresh prebuild generate:safety-score-v9-evaluation-build", "--json --dry-run --only --phase --build-lifecycle --continue-on-error"],
  ["check:generated-artifacts generated:write", "--changed --staged --base --fix"],
  ["check:generated-artifacts", "--integrity-only --require-fresh"],
  ["methodology:sync", "--accept-methodology-digest"],
  ["postbuild preview:agent qa:a11y qa:visual", "--dry-run --json"],
  ["publish:dataset-editions publish:social-previews register:telegram", "--dry-run --execute"],
  ["register:telegram", "--check"],
  ["check:assurance-freshness geo:benchmark", "--json"],
  ["publish:daily-social", "plan capture publish --dry-run"],
  ["agent:worktree", "--apply"],
  ["agent:doctor v9:evidence check:safety-score-v9-data check:entity-registry ops:d1 check:cron-liveness check:remote-d1-schema check:design-docs check:review-registry-wiring digest:curation safety-score-v9:curation-worklist editorial:prompt editorial:scan gate:runtime check:addition funding:reconcile refresh:bridge-outsider-reach changelog:collect ops:due-sweep scaffold:pre-launch-stub validate:sidecar-candidate verify:coin-live", "--json"],
  ["check:d1-write-fencing", "--rule --json"],
  ["v9:evidence", "--collection --input --batch --retire --dry-run --apply --rebuild show"],
  ["validate:sidecar-candidate", "--domain --file --merged"],
  ["digest:curation", "--execute"],
  ["ops:d1 check:remote-d1-schema refresh:bridge-outsider-reach", "--dry-run --execute"],
  ["funding:reconcile", "--execute"],
  ["scaffold:pre-launch-stub", "--write"],
  ["freeze-stablecoin ops:d1-insights ops:night-watch-worker", "--dry-run"],
  ["digest:curation check:site-csp-sync", "--write"],
  ["generate:wrangler-crons build:world-map logos:compact subset:fonts build:og-cemetery build:og-evergreen", "--check"],
  [`agent:route check:focused check:pr check:pr:static check:script-entrypoints check:unused-code
    check:architecture-boundaries check:agent-guides check:env-contract
    check:runtime-reachability check:stablecoin-data check:editorial-content ci:failures
    audit:mint-authority-review audit:mint-bridge-ownership audit:coverage audit:price-source-depth audit:source-independence
    calibrate:ddrr curation:impact ops:worker-evidence-report safety-score-v9:movers safety-score-v9:check-monotonicity`, "--json"],
];

function optionsFor(name, rules) {
  return rules.flatMap(([names, options]) => names.split(/\s+/).includes(name) ? options.split(" ") : []);
}

const aliases = [
  ["v9:evidence", "upsert retire renew review evidence gap classification incident overlay"],
  ["validate:sidecar-candidate", "reserves compliance mint-authority risk-review"],
  ["digest:curation", "weekly expiry renewal"],
  ["agent:scripts", "discovery find command credential"],
  ["agent:query", "coin context evidence doc toc methodology depeg adapter show"],
  ["ops:d1", "database sql query"],
  ["gate:runtime", "price supply market-cap"],
  ["agent:route", "ownership checks tests"],
];

function discovery(name, docAnchor) {
  const [prefix, topic] = name.split(/:(.+)/);
  const familyFirst = ["agent", "ops", "safety-score-v9", "report-cards", "pulse", "funding", "v9", "ci", "editorial"].includes(prefix);
  const action = familyFirst ? topic : prefix.split("-")[0];
  const domain = familyFirst ? prefix : topic ?? name.slice(name.indexOf("-") + 1);
  const words = [name, docAnchor, ...optionsFor(name, aliases)].join(" ");
  const tags = new Set(words.split(/[:\s]+/));
  if (/safety-score|v9|report-cards/.test(words)) tags.add("v9").add("safety-score");
  if (/d1|database/.test(words)) tags.add("d1");
  return { action, domain, aliases: [...tags] };
}

export function manualScriptMetadata(path) {
  const name = path.split("/").at(-1).replace(/\.m?ts$|\.mjs$/, "");
  const group = manualGroups.find(([, , , names]) => names.split(/\s+/).includes(name));
  if (!group) throw new Error(`Missing manual script capabilities: ${path}`);
  const [effect, network, defaultMode] = group;
  const docAnchor = "one-time-and-operator-tools";
  return { effect, network, defaultMode, docAnchor, ...discovery(name, docAnchor),
    credentials: optionsFor(name, credentials), supports: [] };
}

export function scriptCatalogManifest() {
  const catalog = Object.create(null);
  function add(name, effect, network, defaultMode, docAnchor) {
    if (catalog[name]) throw new Error(`Duplicate script catalog entry: ${name}`);
    catalog[name] = { effect, network, defaultMode, docAnchor, ...discovery(name, docAnchor),
      credentials: optionsFor(name, credentials), supports: optionsFor(name, supports) };
  }
  for (const [effect, network, mode, anchor, names] of groups) {
    for (const name of names.trim().split(/\s+/)) add(name, effect, network, mode, anchor);
  }
  return catalog;
}

export function scriptCatalogErrors(scripts, catalog = scriptCatalogManifest()) {
  return [
    ...Object.keys(scripts).filter((name) => !Object.hasOwn(catalog, name)).map((name) => `Missing script catalog entry: ${name}`),
    ...Object.keys(catalog).filter((name) => !Object.hasOwn(scripts, name)).map((name) => `Orphan script catalog entry: ${name}`),
  ];
}
