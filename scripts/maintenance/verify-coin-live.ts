import { existsSync } from "node:fs";
import { z } from "zod";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { isCanonicalStablecoinId } from "@shared/lib/stablecoin-id";
import { isObservedPrice } from "@shared/lib/pricing-source-policy";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { StablecoinDetailResponseSchema } from "@shared/types/supply";
import { HealthResponseSchema } from "@shared/types/status/public-health";
import { DEFAULT_MAINTENANCE_API_BASE_URL, buildMaintenanceApiRequest } from "../lib/maintenance-api";
import { assertCliUsage, parseStrictCliArgs, requireCliString, runDirectCli } from "../lib/cli-args.mjs";

export function evaluateLiveCoin(coin: string, data: { detail: unknown; card: unknown; health: unknown }) {
  const detail = StablecoinDetailResponseSchema.safeParse(data.detail).data;
  const status = HealthResponseSchema.shape.status.safeParse(
    z.object({ status: z.string() }).safeParse(data.health).data?.status,
  ).data;
  const card = z
    .object({
      projection: z.literal("detail"),
      coinId: z.literal(coin),
      cards: z.array(z.object({ id: z.literal(coin) })).length(1),
    })
    .safeParse(data.card);
  const supply = getCirculatingRawOrNull({ circulating: detail?.currentCirculatingUSD });
  const checks = {
    detail: Boolean(detail && (detail.tokens || detail.currentCirculatingUSD || detail.currentSupplyUnavailableReason)),
    price: Boolean(detail?.price && detail.price > 0 && isObservedPrice(detail)),
    supply:
      supply != null &&
      supply > 0 &&
      !detail?.currentSupplyUnavailableReason &&
      !detail?.currentSupplyRestored &&
      !detail?.currentSupplyExcludedChains,
    reportCard: card.success,
    status: status === "healthy",
  };
  return {
    checks,
    ok: Object.values(checks).every(Boolean),
    status: status ?? null,
    price: detail?.price ?? null,
    supply,
  };
}

export async function runLive(argv: string[]) {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      coin: { type: "string" },
      "api-origin": { type: "string" },
      "dry-run": { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  if (values.help)
    return console.log(
      "verify:coin-live --coin <id> [--api-origin <url>] [--dry-run] [--json]\nPHAROS_API_KEY is sent only to the production origin.",
    );
  const coin = requireCliString(values.coin, "--coin");
  assertCliUsage(isCanonicalStablecoinId(coin), "Invalid --coin");
  const origin = String(values["api-origin"] ?? DEFAULT_MAINTENANCE_API_BASE_URL);
  assertCliUsage(
    URL.canParse(origin) && /^https?:\/\//.test(origin) && new URL(origin).origin === origin.replace(/\/$/, ""),
    "Invalid --api-origin",
  );
  const urls = {
    detail: new URL(API_PATHS.stablecoinDetail(coin), origin).href,
    card: new URL(API_PATHS.reportCardsV9Detail(coin), origin).href,
    health: new URL(API_PATHS.health(), origin).href,
  };
  if (values["dry-run"])
    return console.log(values.json ? JSON.stringify({ coin, urls }) : Object.values(urls).join("\n"));
  const headers: Record<string, string> = {};
  if (new URL(origin).origin === DEFAULT_MAINTENANCE_API_BASE_URL) {
    if (existsSync(".env.local")) process.loadEnvFile(".env.local");
    Object.assign(
      headers,
      buildMaintenanceApiRequest(API_PATHS.stablecoinDetail(coin), process.env.PHAROS_API_KEY).headers,
    );
  }
  const errors: Record<string, string> = {};
  async function read(key: keyof typeof urls) {
    try {
      const response = await fetch(urls[key], { headers, redirect: "error", signal: AbortSignal.timeout(20000) });
      const body = await response.text();
      if (!response.ok || response.headers.has("Warning"))
        throw new Error("Unavailable or stale HTTP " + response.status);
      return JSON.parse(body) as unknown;
    } catch (error) {
      errors[key] = error instanceof Error ? error.message : String(error);
      return null;
    }
  }
  const [detail, card, health] = await Promise.all([read("detail"), read("card"), read("health")]);
  const report = evaluateLiveCoin(coin, { detail, card, health });
  if (values.json) console.log(JSON.stringify({ coin, urls, ...report, errors }));
  else {
    console.table(report.checks);
    if (!report.ok) console.error(errors);
  }
  if (!report.ok) process.exitCode = 1;
}

runDirectCli(import.meta.url, () => runLive(process.argv.slice(2)));
