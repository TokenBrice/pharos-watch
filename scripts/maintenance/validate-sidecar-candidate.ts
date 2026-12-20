import { readFileSync } from "node:fs";
import { STABLECOIN_SOURCE_DOMAIN_SCHEMAS } from "@shared/lib/stablecoins/schema";
import { assertCliUsage, parseStrictCliArgs, requireCliString, runDirectCli } from "../lib/cli-args.mjs";

export function validateSidecar(domain: "reserves" | "compliance" | "mint-authority", input: unknown) {
  const result = STABLECOIN_SOURCE_DOMAIN_SCHEMAS[domain].safeParse(input);
  return {
    domain,
    valid: result.success,
    errors:
      result.error?.issues.map((issue) => ({
        field: issue.path.join(".") || "(root)",
        reason: issue.message,
      })) ?? [],
  };
}

export function runSidecar(argv: string[]) {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      domain: { type: "string" },
      file: { type: "string" },
      json: { type: "boolean" },
    },
  });
  if (values.help)
    return console.log("validate:sidecar-candidate --domain reserves|compliance|mint-authority --file <path> [--json]");
  const { domain } = values;
  assertCliUsage(domain === "reserves" || domain === "compliance" || domain === "mint-authority", "Invalid --domain");
  const file = requireCliString(values.file, "--file");
  const report = validateSidecar(domain, JSON.parse(readFileSync(file, "utf8")));
  console.log(
    values.json
      ? JSON.stringify(report)
      : report.valid
        ? "Valid sidecar"
        : report.errors.map((error) => error.field + " — " + error.reason).join("\n"),
  );
  if (!report.valid) process.exitCode = 1;
}

runDirectCli(import.meta.url, () => runSidecar(process.argv.slice(2)));
