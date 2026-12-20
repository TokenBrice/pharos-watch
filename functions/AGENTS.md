# Pages Functions

- Keep browser and operator proxies same-origin. Production `functions/_site-data/` hosts require SITE_API_ORIGIN and forward SITE_API_SHARED_SECRET. Keep site-api.pharos.watch server-only.
- Align `functions/lib/ops-env.ts`, `functions/lib/site-api-env.ts` and `.env.example`. Never import `worker/src/`. For binding, deployment or transport changes check [deploy order](../docs/deployment-process.md#ci-deploy-sequence).
- For selector snapshots follow [sharing](../docs/screener-page.md#snapshot-sharing). Keep batching in `functions/lib/selector-canonical-snapshot.ts`.
- For safety maps read [serving](../docs/safety-score-map.md#serving) and test `functions/__tests__/safety-map-png.test.ts`.
- For browser security read [CSP posture](../docs/security-governance.md#csp-posture) and step 5 in `docs/incident-response/safe-browsing-flag.md`.
- Run `npm run check:env-contract`, plus `npm run check:site-csp-sync` for CSP and `npm run test:smoke-transport` for host routing.
