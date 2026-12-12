# Pharos — Stablecoin Analytics Dashboard

[![Live site](https://img.shields.io/badge/live-pharos.watch-0f766e)](https://pharos.watch)
[![Pull Request Checks](https://github.com/TokenBrice/pharos-watch/actions/workflows/pull-request-checks.yml/badge.svg)](https://github.com/TokenBrice/pharos-watch/actions/workflows/pull-request-checks.yml)
[![CodeQL](https://github.com/TokenBrice/pharos-watch/actions/workflows/codeql.yml/badge.svg)](https://github.com/TokenBrice/pharos-watch/actions/workflows/codeql.yml)
[![MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

Pharos is an open-source stablecoin intelligence dashboard covering active, pre-launch, frozen, retired, and methodology-only shadow assets. The dashboard requires no account and offers no trading or custody. Supporters can optionally connect a wallet to check eligibility and sign an API key claim.

Pharos is research infrastructure, not financial advice. Data can be delayed, incomplete, or degraded when upstream providers fail; public surfaces include freshness and status signals so users can judge whether a snapshot is current enough for their use case.

- **Use it:** [pharos.watch](https://pharos.watch)
- **API access:** [pharos.watch/api](https://pharos.watch/api/)
- **Methodology:** [pharos.watch/methodology](https://pharos.watch/methodology/)
- **Status:** [pharos.watch/status](https://pharos.watch/status/)
- **Discuss:** [GitHub Discussions](https://github.com/TokenBrice/pharos-watch/discussions)

![Pharos dashboard preview](https://pharos.watch/og/v2/image-ba5462f67eeed59513d80474286854de6ac70fe926ce442057cfb1dd30372477.png)

## What Pharos Tracks

- **Peg health:** 15-minute peg monitoring, Peg Score, depeg detection, direction tracking, and historical depeg timelines.
- **Issuer controls:** FreezeWatch covers freeze/blacklist, release, and seize or wipe events for supported issuer-controlled assets across major chains.
- **Liquidity quality:** DEX Liquidity Score combines pool TVL, volume, durability, pool quality, and pair diversity.
- **DEX price corroboration:** on-chain and aggregator DEX inputs — Curve, Uniswap, and Raydium among others — help suppress false depeg alerts.
- **Market structure:** USD, non-USD fiat, commodity, and CPI-linked stablecoin cohorts with chain and peg distribution views.
- **Risk context:** safety report cards, redemption backstops, dependency mapping, mint/burn flows, live reserves, and yield intelligence where coverage exists.
- **Lifecycle coverage:** upcoming stablecoins, frozen archives, and the Stablecoin Cemetery for retired or failed assets.
- **Public integration:** authenticated public API keys, OpenAPI/Postman artifacts, static dataset mirrors, and RSS feed routes.

## Data And Methodology

Pharos combines market, oracle, exchange, on-chain, DEX, reserve, issuer, and editorial sources behind a Cloudflare Worker. The frontend reads market data through Pharos. It can load Turnstile and Google Analytics directly when enabled.

The live source roster is rendered at [pharos.watch/about](https://pharos.watch/about/) from `DATA_SOURCE_GROUPS` in `src/lib/about-content.ts` rather than duplicated here. As anchor examples only, it spans market and aggregator data (DefiLlama, CoinGecko), exchange and oracle feeds (Kraken, Chainlink), on-chain, RPC, and DEX reads, FX and benchmark rate feeds, and protocol-specific reserve or redemption endpoints.

Reliability guardrails include:

- structural validation before cache publication
- compare-and-swap cache writes for concurrent sync safety
- source-specific circuit breakers and retry policy
- DEX price cross-validation before severe depeg publication
- BigInt-safe issuer-control amount handling
- cross-currency FX normalization for non-USD totals
- freshness metadata and status surfaces for public consumers

Start with:

- [About Pharos](https://pharos.watch/about/)
- [Methodology](https://pharos.watch/methodology/)
- [API reference](https://pharos.watch/api/reference/)
- [Documentation index](./docs/README.md)

## Repository Map

```text
src/          Next.js 16 static frontend, route pages, components, hooks
functions/    Cloudflare Pages Functions for same-origin site/ops proxying
shared/       Runtime-neutral data, types, endpoint registry, scoring helpers
worker/       Cloudflare Worker API, cron jobs, D1 persistence, admin routes
docs/         Verified product, architecture, methodology, and runbook docs
.github/      CI, security scanning, dependency policy, issue templates
```

Detailed architecture lives in [docs/architecture.md](./docs/architecture.md); route ownership and the agent workflow live in [docs/process/agent-start-here.md](./docs/process/agent-start-here.md).

## Local Development

Use Node 24 LTS. The repo pins the current release-parity version in [.nvmrc](./.nvmrc).

```bash
nvm use
npm ci
npm run dev
```

`npm run dev` starts Next.js and a local API proxy. The frontend shell needs no credentials. Without `SITE_API_SHARED_SECRET`, the proxy exits and Next.js forwards requests to the public API without authentication.

For live site data, set `SITE_API_SHARED_SECRET` in the environment or root `.env.local`. When the upstream Worker enforces site sessions (the default), the proxy also needs a matching `SITE_SESSION_SIGNING_KEY` to sign automation tokens.

Local Worker development also needs Cloudflare bindings and provider credentials.

```bash
cd worker
npx wrangler dev
```

For local tunnel or cross-origin `next dev` testing, set `NEXT_ALLOWED_DEV_ORIGINS=host1,host2` in `.env.local`; `next.config.ts` appends those hosts to the built-in dev allowlist.

Local Next.js and scripts that explicitly load credentials use the ignored root `.env.local`; [`.env.example`](./.env.example) is generated from the env contract and documents variable names plus non-secret defaults, never secret values. Check only whether a required name is present, and never print or copy its value. Worker runtime secrets remain in Cloudflare/Wrangler-managed bindings rather than local environment files.

For focused authoring checks, use [Testing: Smallest adequate check per area](./docs/testing.md#smallest-adequate-check-per-area).

Use `npm install` instead of `npm ci` only when intentionally changing dependencies.

## Contributing

Good public contribution lanes are data corrections, source coverage improvements, docs/API examples, bug reports, accessibility fixes, and small UI quality improvements that preserve the existing Pharos design language.

Read [CONTRIBUTING.md](./CONTRIBUTING.md) before opening a pull request; [ROADMAP.md](./ROADMAP.md) records the current directional priorities. Data corrections should include source links and timestamps. Feature ideas usually belong in [Discussions](https://github.com/TokenBrice/pharos-watch/discussions) before implementation.

## Security

Please do not report vulnerabilities in public issues. Use the private vulnerability reporting instructions in [SECURITY.md](./SECURITY.md).

## License

Pharos code, data and data exports are [MIT-licensed](./LICENSE). Editorial content, including profile prose, methodology and case studies, is licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), including when included in a Markdown export. Third-party material retains its original terms.
