import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { isCanonicalStablecoinId } from "@shared/lib/stablecoin-id";
import { StablecoinMetaSourceAssetSchema } from "@shared/lib/stablecoins/schema";
import { isActiveStablecoinMeta } from "@shared/lib/stablecoins/status";
import { PER_COIN_SOURCE_DIR } from "../lib/stablecoin-catalog-sources";
import { assertCliUsage, parseStrictCliArgs, requireCliString, runDirectCli } from "../lib/cli-args.mjs";

export function additionPlan(coin: string, active: boolean, rasterChanged: boolean, observations?: string) {
  const plan = [
    ...(rasterChanged ? [["npm", "run", "logos:compact"]] : []),
    ["npm", "run", "bootstrap:generated"],
    ["node", "--import", "tsx", "scripts/maintenance/generate-llms-txt.ts"],
    ["npm", "run", "check:stablecoin-data"],
    ["npx", "vitest", "run", "shared/lib/__tests__/stablecoins.test.ts"],
    ["npm", "run", "typecheck:worker"],
    ["npm", "run", "check:generated-artifacts"],
  ];
  if (active)
    plan.push(
      [
        "npm",
        "run",
        "safety-score-v9:admit-receipt",
        "--",
        ...(observations
          ? ["--asset", coin, "--supply-observations", observations]
          : ["--verify", `.github/artifacts/new-asset-evidence-packet/${coin}.json`]),
      ],
      ["npm", "run", "check:new-asset-evidence-packet", "--", "--base=origin/main", "--working-tree", "--expect-asset", coin],
    );
  return plan;
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function runAddition(argv: string[]) {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      coin: { type: "string" },
      asset: { type: "string" },
      "dry-run": { type: "boolean" },
      json: { type: "boolean" },
      "supply-observations": { type: "string" },
    },
    conflicts: [["coin", "asset"]],
  });
  if (values.help)
    return console.log(
      "check:addition (--coin <id> | --asset <id>) [--dry-run] [--json] [--supply-observations <file>]\nActive additions verify the existing receipt or regenerate it from supplied observations. Review documented editorial gaps separately.",
    );
  const coin = requireCliString(values.coin ?? values.asset, "--coin or --asset");
  assertCliUsage(isCanonicalStablecoinId(coin), "Invalid --coin");
  const observations =
    values["supply-observations"] === undefined
      ? undefined
      : requireCliString(values["supply-observations"], "--supply-observations");
  const asset = StablecoinMetaSourceAssetSchema.parse(readJson(`${PER_COIN_SOURCE_DIR}/${coin}.json`));
  const active = isActiveStablecoinMeta(asset);
  assertCliUsage(
    asset.id === coin && (active || asset.status === "pre-launch"),
    "Expected matching active or pre-launch source",
  );
  assertCliUsage(active || !observations, "Pre-launch assets are exempt from receipts");
  const order = z.array(z.string()).parse(readJson("shared/data/stablecoins/canonical-order.json"));
  const logo = z.record(z.string(), z.string()).parse(readJson("data/logos.json"))[coin];
  const summaries = z.record(z.string(), z.unknown()).parse(readJson("data/ai-summaries.json"));
  const checks = {
    canonicalOrder: order.filter((id) => id === coin).length === 1,
    logo: Boolean(logo && existsSync("public" + logo)),
    summary: z.object({ text: z.string().trim().min(1) }).safeParse(summaries[coin]).success,
    oneLiner: Boolean(asset.oneLiner?.trim()),
  };
  const changed = Boolean(
    logo &&
    /\.(png|jpe?g|webp)$/i.test(logo) &&
    (execFileSync("git", ["status", "--porcelain", "--", "public" + logo], { encoding: "utf8" }).trim() ||
      execFileSync("git", ["diff", "--name-only", "origin/main...HEAD", "--", "public" + logo], {
        encoding: "utf8",
      }).trim()),
  );
  const plan = additionPlan(coin, active, changed, observations);
  const dryRun = Boolean(values["dry-run"]);
  const results = [];
  if (!dryRun && checks.canonicalOrder) {
    for (const [command, ...args] of plan) {
      const result = spawnSync(command, args, { stdio: ["inherit", values.json ? 2 : "inherit", "inherit"] });
      if (result.error) throw result.error;
      results.push({ command: [command, ...args], status: result.status });
      if (result.status !== 0) break;
    }
  }
  const ok = Object.values(checks).every(Boolean) && results.every((result) => result.status === 0);
  if (values.json) console.log(JSON.stringify({ coin, dryRun, checks, plan, results, ok }));
  else {
    console.table(checks);
    if (dryRun) console.log(plan.map((command) => command.join(" ")).join("\n"));
  }
  if (!dryRun && !ok) process.exitCode = 1;
}

runDirectCli(import.meta.url, () => runAddition(process.argv.slice(2)));
