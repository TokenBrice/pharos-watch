import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { isCanonicalStablecoinId } from "@shared/lib/stablecoin-id";
import {
  StablecoinMetaAssetSchema, StablecoinMetaSourceAssetSchema, STABLECOIN_SOURCE_DOMAIN_FIELDS,
  STABLECOIN_SOURCE_DOMAIN_SCHEMAS, STABLECOIN_SOURCE_DOMAIN_VALUES, type StablecoinSourceDomain,
} from "@shared/lib/stablecoins/schema";
import { GENERATED_ARTIFACT_REGISTRY } from "../lib/automation-registry.mjs";
import { assertCliUsage, parseStrictCliArgs, requireCliString, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { PER_COIN_SOURCE_DIR, resolveMintAuthorityProofs, STABLECOIN_DOMAIN_SOURCE_DIR } from "../lib/stablecoin-catalog-sources";

const USAGE = `validate:sidecar-candidate --domain ${STABLECOIN_SOURCE_DOMAIN_VALUES.join("|")} --file <path> [--merged] [--json]
--merged validates the candidate alongside the base coin and all other authored domains.`;

function readJson(path: string, optional = false) {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Read failed for ${path}: ${error}`, { cause: error });
  }
}

function mergeCandidate(domain: StablecoinSourceDomain, candidate: { id: string }, root: string) {
  const id = candidate.id;
  if (!isCanonicalStablecoinId(id)) throw new Error("Invalid asset ID");
  const base = StablecoinMetaSourceAssetSchema.parse(readJson(join(root, PER_COIN_SOURCE_DIR, id + ".json")));
  if (base.id !== id) throw new Error(`Base ID mismatch for ${id}`);
  const merged = { ...base };
  for (const key of STABLECOIN_SOURCE_DOMAIN_VALUES) {
    for (const field of STABLECOIN_SOURCE_DOMAIN_FIELDS[key]) {
      if (Object.hasOwn(base, field)) throw new Error(`${field} belongs in ${key}, not the base coin`);
    }
    if (key === domain) {
      Object.assign(merged, candidate);
      continue;
    }
    const data = readJson(join(root, STABLECOIN_DOMAIN_SOURCE_DIR, key, id + ".json"), true);
    if (data === undefined) continue;
    const patch = STABLECOIN_SOURCE_DOMAIN_SCHEMAS[key].parse(key === "mint-authority"
      ? resolveMintAuthorityProofs(data, join(root, STABLECOIN_DOMAIN_SOURCE_DIR)) : data);
    if (patch.id !== id) throw new Error(`${key} ID mismatch for ${id}`);
    Object.assign(merged, patch);
  }
  return StablecoinMetaAssetSchema.safeParse(merged);
}

export function validateSidecar(domain: StablecoinSourceDomain, input: unknown, merged = false, root = process.cwd()) {
  const candidate = STABLECOIN_SOURCE_DOMAIN_SCHEMAS[domain].safeParse(domain === "mint-authority"
    ? resolveMintAuthorityProofs(input, join(root, STABLECOIN_DOMAIN_SOURCE_DIR)) : input);
  const result = candidate.success && merged ? mergeCandidate(domain, candidate.data, root) : candidate;
  return {
    domain, merged,
    valid: result.success,
    errors: result.error?.issues.map((issue) => ({
      field: issue.path.join(".") || "(root)",
      reason: issue.message,
    })) ?? [],
  };
}

export function runSidecar(argv: string[]) {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      domain: { type: "string" }, file: { type: "string" }, merged: { type: "boolean" }, json: { type: "boolean" },
    },
  });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const domain = STABLECOIN_SOURCE_DOMAIN_VALUES.find((key) => key === values.domain);
  assertCliUsage(domain, "Invalid --domain");
  const file = requireCliString(values.file, "--file");
  const generated = GENERATED_ARTIFACT_REGISTRY.flatMap(({ outputPaths }) => outputPaths)
    .filter((output: string) => output.startsWith("shared/data/") && output.endsWith(".json"))
    .map((output: string) => basename(output));
  const resolvedBasename = existsSync(file) ? basename(realpathSync(file)) : null;
  assertCliUsage(!generated.includes(basename(file)) && (resolvedBasename === null || !generated.includes(resolvedBasename)),
    `Generated aggregate: ${file}. Use an authored per-asset shard or a standalone candidate`);
  const report = validateSidecar(domain, readJson(file), values.merged === true);
  console.log(values.json ? JSON.stringify(report) : report.valid ? "Valid sidecar"
    : report.errors.map((error) => error.field + " — " + error.reason).join("\n"));
  if (!report.valid) process.exitCode = 1;
}

runDirectCli(import.meta.url, () => runSidecar(process.argv.slice(2)), { label: "validate:sidecar-candidate", usage: USAGE });
