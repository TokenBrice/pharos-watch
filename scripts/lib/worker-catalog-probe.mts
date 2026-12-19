import type { Plugin } from "esbuild";
import { readFileSync } from "node:fs";

// Offline esbuild probes import the registry directly, outside a Worker event.
// Use the same Text module and verification path with the local bootstrap blob.
export const workerCatalogProbePlugin: Plugin = {
  name: "packed-catalog-text",
  setup(build) {
    build.onLoad({ filter: /[/\\]coins\.worker-full\.generated\.json$/ }, ({ path }) => ({
      contents: readFileSync(path, "utf8"), loader: "text",
    }));
    build.onLoad({ filter: /[/\\]full-stablecoin-catalog\.ts$/ }, ({ path }) => ({
      loader: "ts",
      contents: `${readFileSync(path, "utf8")}
        import { readFileSync } from "node:fs";
        await loadWorkerCatalogExtensions({ SAFETY_CAPTURE_ARCHIVE: {
          async get() {
            const blob = readFileSync("worker/.generated/catalog.jsonl.gz");
            return { size: blob.length, body: new Response(blob).body };
          },
        } });
      `,
    }));
  },
};
