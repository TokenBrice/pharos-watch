#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { projectV9Detail } from "@shared/lib/report-cards-v9-projections";
import { toSiteDataPath } from "@shared/lib/site-data-lane";
import { ReportCardsV9TableResponseSchema } from "@shared/types/report-cards-v9-projections";
import { ReportCardsV9CurrentResponseSchema } from "@shared/types/report-cards-v9-current";
import { assertCliUsage, parseCliInteger, parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";
import { loadSafetyScoresReplay, V9_TABLE_PATH } from "../lib/safety-scores-replay";
import { createStaticExportServer } from "./serve-static-export";
import { shiftReplayTimestamps } from "./smoke-static-export-ui";

const USAGE = `Usage: npm run preview:agent -- [--port 4173] [--routes /,/status/] [--no-build] [--keep-alive] [--json]
Build and serve out/ with local fixture data until Ctrl+C. Use --no-build to reuse out/.
When the checked-in mirror is stale, building requires gh access to retained Pages data.
--dry-run or --check-only prints the plan without building or opening a port.`;
const HOST = "127.0.0.1";
const DEFAULT_ROUTES = ["/", "/stablecoin/usdt-tether/", "/stablecoin/usde-ethena/", "/methodology/", "/status/"];

export function previewRoutes(input: unknown) {
  if (input === undefined) return DEFAULT_ROUTES;
  const routes = String(input).split(",").map((part) => part.trim());
  for (const route of routes) {
    assertCliUsage(/^\/(?!\/)[^\\\s]*$/.test(route) && !route.split("/").includes(".."),
      "--routes must contain local paths starting with /");
  }
  return [...new Set(routes)];
}

export function parsePreviewOptions(argv: readonly string[]) {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      port: { type: "string" }, routes: { type: "string" }, json: { type: "boolean" },
      "no-build": { type: "boolean" }, "keep-alive": { type: "boolean" },
      "dry-run": { type: "boolean" }, "check-only": { type: "boolean" },
    },
  });
  if (values.help) return null;
  const port = parseCliInteger(values.port ?? 4173, { name: "--port", min: 1, max: 65535 });
  const urls = previewRoutes(values.routes).map((route) => `http://${HOST}:${port}${route}`);
  return { port, urls, build: !values["no-build"], dryRun: Boolean(values["dry-run"] || values["check-only"]), json: !!values.json };
}

export function requireExport() {
  if (!existsSync("out/index.html")) throw new Error("Missing out/index.html. Run npm run preview:agent to build the site first.");
}

// Keep both Next dev's /api rewrites and the built site's /_site-data requests
// on the same closed replay map. Unrecorded endpoints return a local 404.
export async function startReplay(port: number, nowSec = Math.floor(Date.now() / 1000)) {
  const replay = await loadSafetyScoresReplay();
  const fixtures = shiftReplayTimestamps(JSON.parse(
    await readFile(new URL("./static-export-replay/responses.json", import.meta.url), "utf8"),
  ) as Record<string, unknown>, nowSec);
  const v9 = ReportCardsV9CurrentResponseSchema.parse(fixtures[API_PATHS.reportCardsV9()]);
  for (const card of v9.cards) {
    fixtures[`${API_PATHS.reportCardsV9Detail(card.id)}&freshness=operands&payout=assets`] = projectV9Detail(v9, card.id);
  }
  // loadSafetyScoresReplay stamps this fixture with wall time, including in frozen captures.
  const table = ReportCardsV9TableResponseSchema.parse(JSON.parse(replay.get(V9_TABLE_PATH)!.file.toString("utf8")));
  fixtures[V9_TABLE_PATH] = {
    ...table, asOfSec: nowSec - 60, updatedAt: nowSec,
    publicationHealth: { ...table.publicationHealth, acceptedAtSec: nowSec, attemptedAtSec: nowSec },
  };
  for (const [path, value] of Object.entries(fixtures)) {
    const entry = { file: Buffer.from(JSON.stringify(value)), filePath: "responses.json" };
    replay.set(path, entry);
    replay.set(toSiteDataPath(path), entry);
  }
  const server = await createStaticExportServer({
    host: HOST, port, rootDir: resolve("out"), offlineReplay: replay, compression: "none",
  }).listen();
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing preview address");
  return {
    port: address.port, origin: `http://${HOST}:${address.port}`,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

runDirectCli(import.meta.url, async () => {
  const options = parsePreviewOptions(process.argv.slice(2));
  if (!options) return console.log(USAGE);
  if (!options.dryRun) {
    if (options.build) {
      // A stale committed mirror may only be replayed via the Pages lane's
      // trusted release-data acquisition, overlay and restoration.
      const { PUBLIC_DATASET_CURRENT_DATE, PUBLIC_DATASET_MAX_AGE_DAYS } = await import("../../src/lib/datasets/public-dataset-current");
      const ageDays = Math.floor((Date.now() - Date.parse(PUBLIC_DATASET_CURRENT_DATE)) / 86_400_000);
      const script = ageDays > PUBLIC_DATASET_MAX_AGE_DAYS ? "check:pages-artifact" : "build";
      if (script !== "build") console.error("Using the local Pages build with retained release data (requires gh access).");
      const result = spawnSync("npm", ["run", script], {
        stdio: ["inherit", 2, 2],
        env: {
          ...process.env, NEXT_PUBLIC_API_BASE: "", NEXT_PUBLIC_FORCE_SITE_DATA_PROXY: "true", NEXT_PUBLIC_GA_ID: "",
          PHAROS_DETAIL_SNAPSHOT_CHECK: "1", PHAROS_OG_EVERGREEN_MAP_ONLY: "1",
          PHAROS_PAGES_REPLAY: "", PHAROS_OG_RENDER_CHECK: "false",
          NODE_OPTIONS: process.env.NODE_OPTIONS || "--max-old-space-size=8192",
          PHAROS_NEXT_BUILD_CPUS: process.env.PHAROS_NEXT_BUILD_CPUS || "4",
        },
      });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(`npm run ${script} failed. For local development, use npm run dev -- --offline-replay.`);
    }
    requireExport();
    const replay = await startReplay(options.port);
    process.once("SIGINT", replay.close);
    process.once("SIGTERM", replay.close);
  }
  if (options.json) return console.log(JSON.stringify(options));
  console.log(options.dryRun ? `Preview plan (build: ${options.build})` : "Local preview · simulated data · Ctrl+C to stop");
  console.log(options.urls.join("\n"));
}, { label: "preview:agent", usage: USAGE });
