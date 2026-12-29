import { createHash, type Hash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";

import { PAGES_RELEASE_BUILD_ID_EXCLUSIONS } from "./scripts/lib/pages-release-data.mts";

const rechartsVendorPattern =
  /[\\/]node_modules[\\/](?:recharts|victory-vendor|d3-(?:array|color|ease|format|interpolate|path|scale|shape|time|time-format))[\\/]/;

/**
 * Next stamps its build ID into every exported page (the RSC `"b"` field) and
 * into the `/_next/static/<id>/` directory, so its default random ID makes an
 * identical rebuild replace the whole Pages artifact. Derive the ID from the
 * inputs that can change client JavaScript/CSS instead: application and shared
 * modules (including the generated data they bundle), build-time `fs` data, the
 * root build config, the lockfile and the environment Next inlines.
 */
export const BUILD_ID_INPUT_DIRECTORIES = ["shared", "src"] as const;
export const BUILD_ID_INPUT_FILES = [
  "next.config.ts",
  "package.json",
  "package-lock.json",
  "postcss.config.mjs",
  "tsconfig.json",
  "tsconfig.base.json",
] as const;
// The client import graph test verifies this list, including the per-coin dynamic imports.
// Server-only data additions do not change the build ID.
export const BUILD_ID_CLIENT_DATA: readonly string[] = [
  "data/logos.json",
  "shared/data/business-calendars/reviewed.ts",
  "shared/data/coverage-dispositions/redemption-coverage-dispositions.ts",
  "shared/data/depegs/brz-unverified-peak-event-ids.ts",
  "shared/data/safety-score-v9/chain-maturity-reviews-v1.ts",
  "shared/data/safety-score-v9/methodology-policy-candidate-v1.json",
  "shared/data/stablecoins/coins.client.detail",
  "shared/data/stablecoins/coins.client.list.generated.json",
  "shared/data/stablecoins/coins.compliance.generated.json",
  "shared/data/stablecoins/coins.telegram-mini-app.generated.json",
];
export const BUILD_ID_EXCLUDED_PATHS: readonly string[] = [...PAGES_RELEASE_BUILD_ID_EXCLUSIONS, "shared/lib/methodology-versions/tape.generated.json"];
/**
 * Read at build time by `src/lib/feature-flags.ts`, `src/lib/api-url.ts`,
 * `src/app/layout.tsx` and `src/lib/safety-grade-snapshot.ts`. Every
 * `NEXT_PUBLIC_*` variable is hashed by prefix, so a new flag needs no edit here.
 */
const BUILD_ID_ENV_KEYS = ["NODE_ENV", "PHAROS_PAGES_REPLAY"] as const;
/** Never bundled, so excluded instead of rotating the ID: tests, agent instructions and nested installs. */
const BUILD_ID_IGNORED_DIRECTORIES = new Set(["__tests__", "node_modules"]);
const BUILD_ID_IGNORED_FILE = /^AGENTS\.md$|\.(?:test|spec)\.[cm]?[jt]sx?$|\.d\.json\.ts$/u;
const BUILD_ID_LENGTH = 21; // Next's default nanoid length.

function isBuildIdExcluded(path: string): boolean {
  if (path === "shared/data") return true; // Hashed explicitly with data/ below.
  return BUILD_ID_EXCLUDED_PATHS.some((excluded) => path === excluded || path.startsWith(`${excluded}/`));
}

function hashBuildInputDirectory(hash: Hash, root: string, relative: string): void {
  const entries = readdirSync(join(root, relative), { withFileTypes: true })
    .filter((entry) => entry.isDirectory()
      ? !BUILD_ID_IGNORED_DIRECTORIES.has(entry.name)
      : !BUILD_ID_IGNORED_FILE.test(entry.name))
    .sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const path = `${relative}/${entry.name}`;
    if (isBuildIdExcluded(path)) continue;
    if (entry.isDirectory()) {
      hash.update(`directory:${path}\n`);
      hashBuildInputDirectory(hash, root, path);
    } else if (entry.isFile()) {
      hash.update(`file:${path}\n`);
      hash.update(readFileSync(join(root, path)));
      hash.update("\n");
    }
  }
}

/**
 * Fail closed: a missing input throws and fails the build; there is no random
 * fallback. Release identity stays the commit marker written by the Pages
 * release, and no marker, gate, skew or rollback path reads the build ID.
 */
export function nextBuildId(cwd: string = process.cwd(), env: Record<string, string | undefined> = process.env): string {
  const hash = createHash("sha256");
  hash.update("pharos-next-build-id:v1\n");
  const envKeys = [...BUILD_ID_ENV_KEYS, ...Object.keys(env).filter((key) => key.startsWith("NEXT_PUBLIC_"))].sort();
  for (const key of envKeys) hash.update(`env:${key}=${env[key] ?? ""}\n`);
  for (const name of BUILD_ID_INPUT_FILES) {
    hash.update(`config:${name}\n`);
    hash.update(readFileSync(resolve(cwd, name)));
  }
  for (const path of BUILD_ID_CLIENT_DATA) {
    hash.update(`client-data:${path}\n`);
    if (path === "shared/data/stablecoins/coins.client.detail") hashBuildInputDirectory(hash, cwd, path);
    else hash.update(readFileSync(join(cwd, path)));
  }
  for (const name of BUILD_ID_INPUT_DIRECTORIES) hashBuildInputDirectory(hash, cwd, name);
  return hash.digest("hex").slice(0, BUILD_ID_LENGTH);
}

const baseConfig: NextConfig = {
  agentRules: false,
  output: "export",
  trailingSlash: true,
  generateBuildId: () => nextBuildId(),
  transpilePackages: ["@pharos/contracts"],
  images: { unoptimized: true },
  reactStrictMode: true,
  outputFileTracingExcludes: {
    "*": [
      "public/**",
      "data/**",
      "shared/data/**",
      "docs/**",
      "scripts/**",
      "worker/**",
    ],
  },
  experimental: {
    agentUpgrade: false,
    serverMinification: false,
    optimizePackageImports: [
      "recharts",
      "lucide-react",
      "@tanstack/react-query",
    ],
  },
  webpack(config, { dev, isServer }) {
    if (!dev && process.env.PHAROS_DISABLE_WEBPACK_FS_CACHE === "1") {
      config.cache = false;
    }

    if (!isServer) {
      const splitChunks = config.optimization?.splitChunks;
      if (splitChunks && typeof splitChunks === "object") {
        splitChunks.cacheGroups = {
          ...(splitChunks.cacheGroups ?? {}),
          // Reuse the shared runtime, query registry, data, and Lucide runtime that webpack otherwise duplicates across route chunks.
          // DisclosurePanel has 20+ route consumers and otherwise ships a copy in each.
          pharosSharedRuntime: {
            test: /[\\/](?:src[\\/]components[\\/]disclosure-panel\.tsx$|(?:src[\\/]lib[\\/](?:api|api-meta-light|api-url|request)|shared[\\/]lib[\\/](?:api-freshness|api-endpoints[\\/]paths|format|data-surface-descriptors))\.ts$)/,
            name: "pharos-shared-runtime",
            chunks: "all",
            minChunks: 2,
            priority: 35,
            enforce: true,
            reuseExistingChunk: true,
          },
          // These small modules otherwise get copied into many lazy detail and
          // table chunks. Let webpack group by consumers to avoid eager imports.
          pharosDetailShared: {
            test: /[\\/](?:src[\\/](?:components[\\/]table[\\/].+\.tsx?|generated[\\/]stablecoin-static-data\.ts|hooks[\\/](?:use-live-yield-rankings|use-stale-query-health|use-url-state)\.ts|lib[\\/](?:api-query-(?:contract|polling)|api-query-domains[\\/].+|data-health|safety-score-reason-labels|url-state|entities[\\/]labels)\.ts)|shared[\\/](?:lib[\\/](?:genius|mica|public-hub-routes|relative-time|api-endpoints[\\/](?:datasets|definitions|dynamic|queries|selectors|status|validation))|types[\\/](?:chain-identity|peg|depeg-event-projection|reference-admission|fx-reference|price|mint-burn|report-cards-v9-projections|dependency-graph|dependency-scenarios|safety-score-v9-public-(?:causes|evidence-facts|witness-texts)))\.ts)$/,
            chunks: "all",
            minChunks: 2,
            priority: 35,
            enforce: true,
            reuseExistingChunk: true,
          },
          pharosApiQueries: {
            test: /[\\/]src[\\/](?:hooks[\\/]api-hooks|lib[\\/](?:api-query-descriptors|stablecoin-live-summary-query))\.ts$/,
            name: "pharos-api-queries",
            chunks: "all",
            minChunks: 2,
            priority: 35,
            enforce: true,
            reuseExistingChunk: true,
          },
          radixDialog: {
            test: /[\\/]node_modules[\\/]@radix-ui[\\/]react-dialog[\\/]/,
            name: "radix-dialog",
            chunks: "all",
            minChunks: 2,
            priority: 35,
            enforce: true,
            reuseExistingChunk: true,
          },
          radixPopover: {
            test: /[\\/]node_modules[\\/]@radix-ui[\\/]react-popover[\\/]/,
            name: "radix-popover",
            chunks: "all",
            minChunks: 2,
            priority: 35,
            enforce: true,
            reuseExistingChunk: true,
          },
          pharosLogoData: {
            test: /[\\/](?:logos|logo-variants\.generated)\.json$/,
            name: "logo-data",
            chunks: "all",
            priority: 40,
            enforce: true,
            reuseExistingChunk: true,
          },
          iconRuntime: {
            test: /[\\/]lucide-react[\\/]dist[\\/]esm[\\/](?!icons[\\/])/,
            name: "icon-runtime",
            chunks: "all",
            priority: 40,
            enforce: true,
            reuseExistingChunk: true,
          },
          // Keep generic store/React helpers out so non-chart consumers do not load Recharts.
          rechartsVendor: {
            test: rechartsVendorPattern,
            name: "recharts-vendor",
            chunks: "all",
            priority: 50,
            enforce: true,
            reuseExistingChunk: true,
          },
        };
      }
    }

    return config;
  },
};

function releaseTypeScriptConfig(): Partial<Pick<NextConfig, "typescript">> {
  return process.env.PHAROS_RELEASE_PR_TYPECHECKED === "1"
    ? { typescript: { ignoreBuildErrors: true } }
    : {};
}

function parseBuildCpus(): number | undefined {
  const raw = process.env.PHAROS_NEXT_BUILD_CPUS?.trim();
  if (!raw || !/^\d+$/u.test(raw)) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function shouldDisablePrerenderSourceMaps(): boolean {
  return process.env.CI === "true" || process.env.PHAROS_DISABLE_PRERENDER_SOURCE_MAPS === "1";
}

async function devRewrites() {
  // When SITE_API_SHARED_SECRET is configured in .env.local, route through
  // the local dev proxy (scripts/maintenance/dev-api-proxy.ts) which injects the secret
  // header — mimicking the production Pages Functions site-data proxy.
  // Without the secret, fall back to the direct (unauthenticated) rewrite.
  const configuredProxyPort = Number.parseInt(process.env.DEV_PROXY_PORT ?? "3001", 10);
  const proxyPort = process.env.SITE_API_SHARED_SECRET?.trim() && Number.isFinite(configuredProxyPort)
    ? configuredProxyPort
    : 0;
  return [
    {
      source: "/api/:path+",
      destination: proxyPort
        ? `http://127.0.0.1:${proxyPort}/api/:path*`
        : "https://api.pharos.watch/api/:path*",
    },
  ];
}

function devAllowedOrigins() {
  return [
    "ops.pharos.watch",
    "*.ngrok-free.app",
    "*.ngrok.app",
    ...(
      process.env.NEXT_ALLOWED_DEV_ORIGINS ?? ""
    )
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
  ];
}

export default function createNextConfig(phase: string): NextConfig {
  const buildCpus = parseBuildCpus();
  const config: NextConfig = {
    ...baseConfig,
    ...releaseTypeScriptConfig(),
    ...(shouldDisablePrerenderSourceMaps() ? { enablePrerenderSourceMaps: false } : {}),
    experimental: {
      ...baseConfig.experimental,
      ...(buildCpus !== undefined ? { cpus: buildCpus } : {}),
    },
    // Next leaves unset public vars uninlined; give dead-code elimination a literal off value.
    env: { NEXT_PUBLIC_PHAROS_SITE_SESSION_CHECK: process.env.NEXT_PUBLIC_PHAROS_SITE_SESSION_CHECK ?? "false" },
  };
  // The /api proxy is only useful in `next dev`.
  // Static exports rely on Cloudflare Pages `_redirects`, and leaving rewrites
  // enabled at build time triggers a noisy export warning from Next.js.
  if (phase === PHASE_DEVELOPMENT_SERVER) {
    return {
      ...config,
      allowedDevOrigins: devAllowedOrigins(),
      rewrites: devRewrites,
    };
  }

  return config;
}
