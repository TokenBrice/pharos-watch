import { writeFileSync } from "node:fs";
import { StablecoinMetaAssetSchema } from "@shared/lib/stablecoins/schema";
import { PER_COIN_SOURCE_DIR } from "../lib/stablecoin-catalog-sources";
import { assertCliUsage, parseStrictCliArgs, requireCliString, runDirectCli } from "../lib/cli-args.mjs";

export function buildStub(id: string, symbol: string, name: string, peg: string) {
  const stub = {
    id,
    name,
    symbol,
    oneLiner: `${name} is a proposed ${peg.toUpperCase()}-pegged stablecoin.`,
    flags: { backing: "rwa-backed", pegCurrency: peg.toUpperCase(), governance: "centralized" },
    status: "pre-launch",
  };
  const result = StablecoinMetaAssetSchema.safeParse(stub);
  assertCliUsage(result.success, result.error?.message ?? "Invalid stub");
  return stub;
}

export function runStub(argv: string[]) {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      id: { type: "string" },
      name: { type: "string" },
      symbol: { type: "string" },
      peg: { type: "string" },
      write: { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  if (values.help)
    return console.log(
      "scaffold:pre-launch-stub --id <id> --symbol <sym> --name <name> --peg <currency> [--write] [--json]\nDraft only. Defaults to centralized, RWA-backed. Verify classification and add primary evidence before use.",
    );
  const arg = (key: string) => requireCliString(values[key], "--" + key).trim();
  const stub = buildStub(arg("id"), arg("symbol"), arg("name"), arg("peg"));
  const path = `${PER_COIN_SOURCE_DIR}/${stub.id}.json`;
  const content = JSON.stringify(stub, null, 2);
  if (values.write) writeFileSync(path, content + "\n", { flag: "wx" });
  console.error(
    "Draft only. Verify backing and governance, add the dated announcement, link and milestone, and complete coupled registry files.",
  );
  console.log(values.json || !values.write ? content : "Created " + path);
}

runDirectCli(import.meta.url, () => runStub(process.argv.slice(2)));
